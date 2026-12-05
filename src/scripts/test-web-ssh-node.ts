/** Exercises the local app catalog and stdio path without SSH or real SSH Node state. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { accountHome } from "../platform/account.js";
import { startAccountFixture } from "./helpers/accountFixture.js";

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ccagent-ssh-node-web-")));
const workspace = path.join(root, "workspace");
const platformHome = path.join(root, "ccagent-home");
const sshNodeRoot = path.join(root, "SSH Node Fixture");
const sshNodeData = path.join(root, "SSH Node Workspace");
const stdio = path.join(sshNodeRoot, "app", "mcp", "stdio.cjs");
const exportPath = path.join(root, "ssh-node-mcp.json");
const callsPath = path.join(sshNodeData, "calls.ndjson");
const secret = "PRIVATE-SSH-NODE-WORKSPACE-DIAGNOSTICS";
const serverName = "app-ssh-node";
const id = "ssh-node";
const appRoute = "/api/apps/action";
const testRoute = "/api/apps/ssh-node/test";
const statusTool = "ssh_node_status";
const status = { runtime: { version: "0.0.1", host: secret, dataDirectory: sshNodeData }, localNodeId: "fixture-local", counts: { nodes: 3, workers: 2, connectedRemote: 1, runningTasks: 0 } };

await Promise.all([workspace, sshNodeData, path.dirname(stdio)].map((directory) => fs.mkdir(directory, { recursive: true })));
await fs.writeFile(stdio, `
const assert = require("node:assert/strict");
const fs = require("node:fs");
const readline = require("node:readline");
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(["--user-data-dir", sshNodeData, "--app-path", sshNodeRoot])});
assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
for (const key of ["SSH_NODE_BOOTSTRAP_DIR", "SSH_NODE_REVIEW", "SSH_NODE_SET_CODEX_PERMISSION"]) assert.equal(process.env[key], "");
const status = ${JSON.stringify(status)};
const callsPath = ${JSON.stringify(callsPath)};
const tools = [
  { name: "${statusTool}", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "ssh_node_connect", inputSchema: { type: "object" } },
];
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "ssh-node", version: "0.0.1" } };
  if (request.method === "tools/list") result = { tools };
  if (request.method === "tools/call") {
    fs.appendFileSync(callsPath, JSON.stringify(request.params) + "\\n");
    const failed = fs.existsSync(callsPath + ".fail");
    if (request.params.name !== "${statusTool}") throw new Error("Unexpected tool call");
    result = failed
      ? { isError: true, content: [{ type: "text", text: ${JSON.stringify(secret)} }] }
      : { structuredContent: status, content: [{ type: "text", text: JSON.stringify(status) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`);
const exported = { command: process.execPath, args: [stdio, "--user-data-dir", sshNodeData, "--app-path", sshNodeRoot], env: { ELECTRON_RUN_AS_NODE: "1" } };
const writeExport = (args = exported.args) => fs.writeFile(exportPath, JSON.stringify({ mcpServers: { [id]: { ...exported, args } } }));

const fixture = await startAccountFixture(platformHome);
const home = accountHome(platformHome, fixture.users[0]!.id);
const settings = path.join(home, "settings.json");
const existing = { sentinel: { keep: true }, mcpServers: { manual: { command: "fixture-disabled", enabled: false } } };
await fs.mkdir(home, { recursive: true });
await fs.writeFile(settings, JSON.stringify(existing));
const readSettings = async () => JSON.parse(await fs.readFile(settings, "utf8"));
const readCalls = async () => (await fs.readFile(callsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return "";
})).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

const reservation = createServer();
reservation.listen(0, "127.0.0.1"); await once(reservation, "listening");
const address = reservation.address(); assert(address && typeof address !== "string");
const { port } = address;
reservation.close(); await once(reservation, "close");
const origin = `http://127.0.0.1:${port}`;
const env: NodeJS.ProcessEnv = {
  ...process.env, CCAGENT_HOME: platformHome, CCAGENT_PLATFORM_HOME: platformHome, CCAGENT_SSH_NODE_MCP_CONFIG: exportPath,
  SSH_NODE_BOOTSTRAP_DIR: path.join(root, "unused-profile"), SSH_NODE_REVIEW: "1", SSH_NODE_SET_CODEX_PERMISSION: "fixture-invalid-override",
};
delete env.CCAGENT_AUTH_SESSION_FILE;
delete env.CCAGENT_ACCOUNT_ID;
delete env.CCAGENT_ENV_FILE;
delete env.CCAGENT_DESKTOP_TOKEN;
const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.resolve(import.meta.dirname, "../entrypoint/cli.ts"), "web", "--workspace", workspace, "--port", String(port)], {
  cwd: workspace, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
});
const stopped = once(child, "close");
let logs = "";
for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => { logs = (logs + String(chunk)).slice(-5000); });
let cookie = "";

function get(route: string, accountCookie = cookie) {
  return fetch(origin + route, { headers: { cookie: accountCookie }, signal: AbortSignal.timeout(95_000) });
}
function post(route: string, body: unknown, accountCookie = cookie) {
  return fetch(origin + route, { method: "POST", headers: { cookie: accountCookie, origin, "x-ccagent-web": "1", "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(95_000) });
}
async function login(index: number) {
  const response = await post("/api/account/login", { email: fixture.users[index]!.email, password: fixture.password }, "");
  assert.equal(response.status, 200, await response.text());
  const value = response.headers.get("set-cookie")?.split(";")[0]; assert(value);
  return value;
}
async function app(accountCookie = cookie) {
  const response = await get("/api/apps", accountCookie);
  assert.equal(response.status, 200);
  const catalog = await response.json() as { apps: { id: string; installed: boolean; state: string; tools: number }[] };
  const row = catalog.apps.find((item) => item.id === id); assert(row);
  return row;
}
async function expectState(state: string) {
  let row = await app();
  for (let attempt = 0; row.state === "pending" && row.state !== state && attempt < 60; attempt++) {
    await delay(100);
    row = await app();
  }
  assert.equal(row.state, state, logs);
  return row;
}

try {
  let healthy = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(logs);
    if (await get("/api/health").then((response) => response.ok, () => false)) { healthy = true; break; }
    await delay(100);
  }
  assert(healthy, logs);
  assert.equal((await post(testRoute, {})).status, 401);
  cookie = await login(0);
  assert.equal((await app()).state, "available");
  await writeExport([...exported.args, "--unexpected"]);
  assert.equal((await post(appRoute, { id, op: "install" })).ok, false);
  assert.deepEqual(await readSettings(), existing, "invalid export must preserve account settings");
  await writeExport();
  assert.equal((await post(appRoute, { id, op: "install", credentials: { command: "ignored" } })).ok, false);
  assert.deepEqual(await readSettings(), existing, "browser must not supply the SSH Node launch configuration");
  assert.equal((await post(appRoute, { id, op: "install" })).status, 200);
  assert.equal((await expectState("connected")).tools, 2);
  assert.deepEqual(await readCalls(), [], "tool discovery must not invoke a tool");

  const installed = await readSettings();
  assert.deepEqual(installed.sentinel, existing.sentinel);
  assert.deepEqual(installed.mcpServers.manual, existing.mcpServers.manual);
  assert.deepEqual(installed.mcpServers[serverName].args, exported.args);
  assert.equal(installed.mcpServers[serverName].env.ELECTRON_RUN_AS_NODE, exported.env.ELECTRON_RUN_AS_NODE);
  assert.deepEqual(installed.webAppConnections[id].secrets, []);
  assert.equal((await app(await login(1))).installed, false, "app connection belongs to the CCAGENT account");
  assert.equal((await post(appRoute, { id, op: "install" })).ok, false, "duplicate install must preserve the existing configuration");
  assert.deepEqual(await readSettings(), installed);

  assert.equal((await post(testRoute, { name: "ssh_node_connect", nodeId: "fixture-remote" })).ok, false);
  assert.deepEqual(await readCalls(), [], "the probe never forwards request parameters or selects another tool");
  const response = await post(testRoute, {});
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.version, "0.0.1");
  assert.equal(result.toolCount, 2);
  assert.equal(result.nodeCount, 3);
  assert.equal(result.connectedRemote, 1);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!JSON.stringify(result).includes("SSH Node Workspace"));
  assert.deepEqual(await readCalls(), [{ name: statusTool, arguments: {} }]);
  await fs.writeFile(callsPath + ".fail", "");
  const failed = await (await post(testRoute, {})).json();
  assert.equal(failed.ok, false, "a working handshake does not imply SSH Node responds to status calls");
  assert.ok(!JSON.stringify(failed).includes(secret));
  await fs.unlink(callsPath + ".fail");

  assert.equal((await post("/api/mcp/action", { name: serverName, op: "close" })).status, 200);
  assert.equal((await app()).state, "disabled");
  assert.equal((await post(testRoute, {})).ok, false);
  assert.equal((await readCalls()).length, 2);
  assert.equal((await post("/api/mcp/action", { name: serverName, op: "open" })).status, 200);
  await expectState("connected");
  assert.equal((await post(appRoute, { id, op: "uninstall" })).status, 200);
  assert.equal((await app()).state, "available");
  assert.deepEqual((await readSettings()).mcpServers, existing.mcpServers);
  assert.equal((await readSettings()).webAppConnections[id], undefined);
  assert.equal((await fs.stat(sshNodeData)).isDirectory(), true, "uninstall preserves SSH Node state files");
  console.log("SSH Node Web integration passed: authenticated catalog, stdio discovery and status, invalid requests, sanitized errors, account isolation, reconnect and uninstall.");
} finally {
  if (child.connected) child.send("ccagent:shutdown", () => {});
  const timeout = setTimeout(() => child.kill(), 6000);
  await stopped; clearTimeout(timeout);
  await fixture.close();
  assert.equal(path.dirname(root).toLowerCase(), (await fs.realpath(os.tmpdir())).toLowerCase());
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
