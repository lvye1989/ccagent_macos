/** End-to-end scratch lifecycle in a real QueryEngine, using local account and model fixtures. */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { QueryEngine } from "../core/queryEngine.js";
import { bashTool } from "../tools/bashTool.js";
import { powerShellTool } from "../tools/powerShellTool.js";
import { fileWriteTool } from "../tools/fileWriteTool.js";
import { fileReadTool } from "../tools/fileReadTool.js";
import type { Tool } from "../tools/Tool.js";
import { createTaskScratch, inTaskScratch, prepareToolTempEnvironment } from "../utils/toolTemp.js";
import { loginForTest } from "./helpers/accountFixture.js";

const temp = await fs.realpath(os.tmpdir());
const base = await fs.mkdtemp(path.join(temp, "ccagent-task-scratch-"));
const workspace = path.join(base, "workspace"), inputs = path.join(workspace, "originals");
await fs.mkdir(inputs, { recursive: true });
const original = path.join(inputs, "existing.txt");
await fs.writeFile(original, "USER_INPUT");
const existingPreview = path.join(workspace, "preview", "page-01.png");
await fs.mkdir(path.dirname(existingPreview)); await fs.writeFile(existingPreview, "USER_PREVIEW");
const account = await loginForTest(path.join(base, "profile"));
const scratchFiles = new Map<string, string>(), fixtureErrors: unknown[] = [];
const deliveredCards: string[] = [];
const profile = "scratch-fixture";
const windows = process.platform === "win32";
const shell = windows ? powerShellTool : bashTool;
const shellCommand = windows
  ? "$p = Join-Path $env:TEMP 'probe.txt'; [IO.File]::WriteAllText($p, 'PROCESS_DATA'); Write-Output ('PROCESS_FILE=' + $p)"
  : 'p="$TMPDIR/probe.txt"; printf %s PROCESS_DATA > "$p"; printf "PROCESS_FILE=%s\\n" "$p"';
const exists = async (file: string) => fs.access(file).then(() => true, () => false);
let notifyHeld!: () => void;
const held = new Promise<void>(resolve => { notifyHeld = resolve; });
const cardTool: Tool = {
  name: "PublishFixture", description: "Expose an existing test result as a file card",
  inputSchema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
  isReadOnly: () => true, isEnabled: () => true,
  async call(input, context) {
    assert.ok(typeof input.file === "string" && context.onModelExport);
    await context.onModelExport(input.file, context.cwd);
    return { content: "Card delivered." };
  },
};

function respond(res: ServerResponse, content: string, tool?: { name: string; input: object; id: string }) {
  const delta = tool
    ? { tool_calls: [{ index: 0, id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] }
    : { content };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
}
const supplier = createServer(async (req, res) => {
  try {
    assert.equal(req.url, "/v1/chat/completions");
    let raw = ""; for await (const bytes of req) raw += bytes;
    const { messages } = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
    const lastUser = messages.map(message => message.role).lastIndexOf("user");
    const task = messages[lastUser]?.content;
    if (task === "answer_without_files") return respond(res, "Plain text answer.");
    assert.ok(task && ["held", "resume", "success", "failure", "linked", "swapped", "retained", "card", "workspace_card", "silent_card",
      "question", "missing_delivery", "finish_question"].includes(task));
    const results = messages.slice(lastUser + 1).filter(message => message.role === "tool");
    if (task === "resume" || task === "finish_question") {
      const saved = scratchFiles.get(task === "resume" ? "held" : "question")!;
      assert.ok(messages.slice(0, lastUser).some(message => message.role === "tool" && message.content.includes(saved)));
      if (!results.length) return respond(res, "", { id: task + "-read", name: "Read", input: { file_path: saved } });
      assert.match(results[0]!.content, /PROCESS_DATA/);
      if (task === "resume") return respond(res, "Verified the work saved before Stop.");
      if (results.length === 1) return respond(res, "", { id: "clarified-write", name: "Write", input: { file_path: "clarified.txt", content: "CLARIFIED" } });
      return respond(res, "[Verified delivery](./clarified.txt)");
    }
    if (!results.length) return respond(res, "", { id: task + "-shell", name: shell.name, input: { command: shellCommand } });
    const file = /PROCESS_FILE=([^\r\n]+?probe\.txt)/.exec(results[0]!.content)?.[1];
    assert.ok(file && path.isAbsolute(file), "The real shell must return its task-owned temp file");
    const relative = path.relative(base, file);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "Scratch must be inside the isolated test profile");
    assert.equal(await fs.readFile(file, "utf8"), "PROCESS_DATA");
    scratchFiles.set(task, file);
    if (task === "held") {
      res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders(); notifyHeld(); return;
    }
    if (task === "failure") {
      res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "Fixture model refused" } })); return;
    }
    if (task === "question") return respond(res, "Which source should I verify before delivering?");
    if (task === "missing_delivery") return respond(res, "Could not finish [the report](./missing-output.pdf).");
    if (task === "linked") {
      await fs.symlink(inputs, path.join(path.dirname(file), "link-to-originals"), windows ? "junction" : "dir");
      await fs.link(original, path.join(path.dirname(file), "linked-input.txt"));
      return respond(res, "[Verified result](./delivery.txt)");
    }
    if (task === "swapped") {
      const allocated = path.dirname(file);
      await fs.rename(allocated, allocated + "-saved");
      await fs.symlink(inputs, allocated, windows ? "junction" : "dir");
      return respond(res, "[Checked report](./delivery.txt)");
    }
    if (task === "retained") return respond(res, "Requested deliverable: " + file);
    if (task === "card") {
      if (results.length === 1) return respond(res, "", { id: "card-publish", name: cardTool.name, input: { file } });
      return respond(res, "Your file is attached.");
    }
    if (task === "workspace_card" || task === "silent_card") {
      const destination = path.join(workspace, task + ".txt");
      if (results.length === 1) return respond(res, "", { id: task + "-write", name: "Write", input: { file_path: destination, content: "PUBLISHED" } });
      if (results.length === 2) return respond(res, "", { id: task + "-publish", name: cardTool.name, input: { file: destination } });
      assert.equal(results.length, 3);
      return respond(res, task === "workspace_card" ? "Done." : "");
    }
    if (results.length === 1) return respond(res, "", { id: task + "-write", name: "Write", input: { file_path: "delivery.txt", content: "FINAL_OUTPUT" } });
    return respond(res, "[Verified result](./delivery.txt)");
  } catch (error) {
    fixtureErrors.push(error);
    if (!res.headersSent) res.writeHead(400);
    res.end("Scratch fixture rejected an unexpected request");
  }
});
supplier.listen(0, "127.0.0.1"); await once(supplier, "listening");
const address = supplier.address(); assert.ok(address && typeof address !== "string");
const engine = (sessionId: string) => new QueryEngine({ model: profile, permissionMode: "full",
  toolContext: { cwd: workspace, sessionId, scopedTools: [shell, fileWriteTool, fileReadTool, cardTool],
    onModelExport: async file => { deliveredCards.push(file); } } });
async function run(task: string, owner = engine(task)) {
  const gen = owner.submitMessage(task); let next = await gen.next();
  while (!next.done) next = await gen.next();
  assert.deepEqual(fixtureErrors, []);
  return next.value.reason;
}
const pending = engine("held");
let stopped: Promise<string | undefined> | undefined;
try {
  await fs.writeFile(path.join(account.home, "settings.json"), JSON.stringify({ disableAllHooks: true, mcpServers: {},
    models: { [profile]: { protocol: "openai-chat", model: profile, baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture-only" } } }));
  stopped = run("held", pending);
  await Promise.race([held, stopped.then(() => { throw new Error("Interrupted task ended before reaching its held request"); })]);
  assert.equal(await run("success"), "completed");
  assert.notEqual(scratchFiles.get("held"), scratchFiles.get("success"));
  assert.equal(await exists(scratchFiles.get("success")!), false);
  assert.equal(await fs.readFile(scratchFiles.get("held")!, "utf8"), "PROCESS_DATA");
  assert.equal(await fs.readFile(path.join(workspace, "delivery.txt"), "utf8"), "FINAL_OUTPUT");
  assert.equal(await fs.readFile(original, "utf8"), "USER_INPUT");
  assert.equal(await fs.readFile(existingPreview, "utf8"), "USER_PREVIEW");
  console.log("PASS completing a foreground task removes its shell scratch while preserving the deliverable, original inputs and a concurrent task");

  assert.equal(pending.interrupt(), true); assert.equal(await stopped, "aborted");
  assert.equal(await exists(scratchFiles.get("held")!), true);
  assert.equal(await run("resume", pending), "completed");
  assert.equal(await run("failure"), "model_error");
  assert.equal(await exists(scratchFiles.get("failure")!), true);
  console.log("PASS aborted and failed tasks keep their process files for inspection or continuation");

  const clarification = engine("question");
  assert.equal(await run("question", clarification), "completed");
  assert.equal(await fs.readFile(scratchFiles.get("question")!, "utf8"), "PROCESS_DATA");
  assert.equal(await run("finish_question", clarification), "completed");
  assert.equal(await fs.readFile(path.join(workspace, "clarified.txt"), "utf8"), "CLARIFIED");
  assert.equal(await exists(scratchFiles.get("question")!), false);
  assert.equal(await run("missing_delivery"), "completed");
  assert.equal(await exists(scratchFiles.get("missing_delivery")!), true);
  console.log("PASS a question or missing deliverable keeps drafts, and later verified delivery cleans the retained task directory");

  assert.equal(await run("linked"), "completed");
  assert.equal(await fs.readFile(original, "utf8"), "USER_INPUT");
  assert.equal(await exists(scratchFiles.get("linked")!), false);
  assert.equal(await run("swapped"), "completed");
  assert.equal(await fs.readFile(original, "utf8"), "USER_INPUT");
  assert.equal(await fs.readFile(path.join(path.dirname(scratchFiles.get("swapped")!) + "-saved", "probe.txt"), "utf8"), "PROCESS_DATA");
  assert.equal(await run("retained"), "completed");
  assert.equal(await fs.readFile(scratchFiles.get("retained")!, "utf8"), "PROCESS_DATA");
  assert.equal(await run("card"), "completed");
  assert.deepEqual(deliveredCards, [scratchFiles.get("card")!]);
  assert.equal(await fs.readFile(deliveredCards[0]!, "utf8"), "PROCESS_DATA");
  console.log("PASS cleanup protects linked user files and retains deliverables referenced by final replies or exported file cards");
  for (const task of ["workspace_card", "silent_card"]) {
    assert.equal(await run(task), "completed");
    const destination = path.join(workspace, task + ".txt");
    assert.equal(deliveredCards.at(-1), destination);
    assert.equal(await fs.readFile(destination, "utf8"), "PUBLISHED");
    assert.equal(await exists(scratchFiles.get(task)!), false, task + ": the workspace file card delivers the result without a text link");
  }
  console.log("PASS publishing a workspace file card can retire task scratch after a short or empty final reply");

  const leased = await createTaskScratch(workspace), leasedFile = path.join(leased.root, "worker-stage.txt");
  await fs.writeFile(leasedFile, "ACTIVE");
  let release!: () => void;
  const job = leased.withLease(() => new Promise<void>(resolve => { release = resolve; }));
  assert.equal(await leased.cleanup("[Delivered](./delivery.txt)"), "retained");
  assert.equal(await fs.readFile(leasedFile, "utf8"), "ACTIVE");
  release(); await job;
  assert.equal(await leased.cleanup("[Delivered](./delivery.txt)"), "removed");
  assert.equal(await exists(leased.root), false);
  console.log("PASS active background work holds its process files until the lease is released");

  const tempRoot = path.join(account.home, "tmp"), savedRoot = path.join(account.home, "tmp-fixture-backup");
  await fs.rename(tempRoot, savedRoot);
  try {
    await fs.writeFile(tempRoot, "FIXTURE_BLOCKS_MKDIR");
    const gen = engine("no-directory").submitMessage("answer_without_files");
    let next = await gen.next(), warned = false;
    while (!next.done) {
      if (next.value.type === "notice" && next.value.title === "过程文件清理不可用") warned = true;
      next = await gen.next();
    }
    assert.equal(next.value.reason, "completed"); assert.ok(warned);
    assert.equal(await fs.readFile(tempRoot, "utf8"), "FIXTURE_BLOCKS_MKDIR");
    assert.deepEqual(fixtureErrors, []);
  } finally { await fs.rm(tempRoot, { force: true }); await fs.rename(savedRoot, tempRoot); }
  console.log("PASS unavailable task storage emits a notice while an ordinary text response still completes");

  const alias = path.join(base, "home-alias"), savedHome = process.env.CCAGENT_HOME;
  await fs.symlink(account.home, alias, windows ? "junction" : "dir");
  process.env.CCAGENT_HOME = alias;
  try {
    const scratch = await createTaskScratch(workspace);
    async function* readFromShellTemp() {
      const env = await prepareToolTempEnvironment(), file = path.join(env.TEMP!, "alias.txt");
      await fs.writeFile(file, "CANONICAL_RESULT");
      yield await fileReadTool.call({ file_path: file }, { cwd: workspace });
    }
    for await (const result of inTaskScratch(scratch, readFromShellTemp())) {
      assert.notEqual(result.isError, true); assert.match(String(result.content), /CANONICAL_RESULT/);
    }
    assert.equal(await scratch.cleanup("[Delivered](./delivery.txt)"), "removed");
  } finally {
    if (savedHome === undefined) delete process.env.CCAGENT_HOME; else process.env.CCAGENT_HOME = savedHome;
    await fs.unlink(alias);
  }
  console.log("PASS file tools can verify canonical shell temp paths when the account home is opened via a directory alias");
} finally {
  pending.interrupt(); supplier.closeAllConnections();
  await stopped?.catch(() => {}); await new Promise<void>(resolve => supplier.close(() => resolve()));
  await account.close();
  assert.equal(path.dirname(base), temp); assert.match(path.basename(base), /^ccagent-task-scratch-/);
  await fs.rm(base, { recursive: true, force: true });
}
