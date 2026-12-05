/** Offline UI behavior with simulated replies; this does not verify live third-party services. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { Window } from "happy-dom";
import { COMMON_APPS } from "../src/entrypoint/webApps.ts";
const window = new Window({ url: "http://catalog.test/", settings: { disableJavaScriptFileLoading: true, enableJavaScriptEvaluation: false, enableCSSFileLoading: false, enableImageFileLoading: false } });
window.document.write(await fs.readFile(new URL("../web/index.html", import.meta.url), "utf8"));
for (const key of ["window", "document", "localStorage", "Event", "KeyboardEvent", "HTMLElement"]) globalThis[key] = key === "window" ? window : window[key];
const savedInterval = globalThis.setInterval; globalThis.setInterval = () => 1;
const calls = [], messages = [];
let photoshopReply, releasePhotoshopTest, delayPhotoshopTest = false;
let comfyReply, releaseComfyTest, delayComfyTest = false;
let sketchupReply, releaseSketchupTest, delaySketchupTest = false;
let sshNodeReply, releaseSshNodeTest, delaySshNodeTest = false;
let apps = COMMON_APPS.map((app) => ({ ...app, state: "available", installed: false, tools: 0, googleConfigured: false, oauthConfigured: false }));
const api = async (route, options) => {
  const body = options?.body ? JSON.parse(options.body) : null; calls.push({ route, body });
  if (route === "/api/plugins") return { installed: [], available: [], marketplaces: [] };
  if (route === "/api/apps") return { apps: structuredClone(apps) };
  if (route === "/api/apps/action") {
    const app = apps.find((row) => row.id === body.id);
    if (body.op === "install") Object.assign(app, { installed: true, state: "pending", serverName: `app-${app.id}` });
    else Object.assign(app, { installed: false, state: "available", tools: 0 });
    return { apps: structuredClone(apps) };
  }
  if (route === "/api/mcp/action") {
    const app = apps.find((row) => row.serverName === body.name);
    app.state = body.op === "close" ? "disabled" : app.auth === "oauth" && body.op === "auth" ? "pending" : "connected";
    app.tools = app.state === "connected" ? 3 : 0;
    return {};
  }
  if (route === "/api/apps/photoshop/test") {
    if (delayPhotoshopTest) await new Promise((resolve) => { releasePhotoshopTest = resolve; });
    if (photoshopReply instanceof Error) throw photoshopReply;
    return structuredClone(photoshopReply);
  }
  if (route === "/api/apps/comfyui/test") {
    if (delayComfyTest) await new Promise((resolve) => { releaseComfyTest = resolve; });
    if (comfyReply instanceof Error) throw comfyReply;
    return structuredClone(comfyReply);
  }
  if (route === "/api/apps/sketchup/test") {
    if (delaySketchupTest) await new Promise((resolve) => { releaseSketchupTest = resolve; });
    if (sketchupReply instanceof Error) throw sketchupReply;
    return structuredClone(sketchupReply);
  }
  if (route === "/api/apps/ssh-node/test") {
    if (delaySshNodeTest) await new Promise((resolve) => { releaseSshNodeTest = resolve; });
    return structuredClone(sshNodeReply);
  }
  if (route === "/api/account/status") return { user: { id: "catalog-account" } };
  throw new Error(`Unexpected test route ${route}`);
};
const $ = (id) => document.getElementById(id);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const clickAction = (label) => { const button = [...$("plugin-dialog-actions").querySelectorAll("button")].find((item) => item.textContent === label); assert.ok(button, label); button.click(); };
const clickPhotoshopTest = (mode) => { const button = document.querySelector(`[data-photoshop-test="${mode}"]`); assert.ok(button, mode); button.click(); };
const clickComfyTest = () => { const button = document.querySelector('[data-comfyui-test="connection"]'); assert.ok(button, "ComfyUI connection test"); button.click(); };
const clickSketchupTest = () => { const button = document.querySelector('[data-sketchup-test="connection"]'); assert.ok(button, "SketchUp connection test"); button.click(); };
try {
  $("workspace-path").textContent = "C:\\fixture\\catalog-workspace";
  const { createPluginUI } = await import("../web/plugins.js");
  const pluginUI = createPluginUI({ api, toast: (message) => messages.push(message), navigate() {} });
  await pluginUI.open("plugins");
  assert.equal(document.querySelectorAll(".app-card").length, COMMON_APPS.length);
  assert.equal(document.querySelectorAll(".app-card img[src^='data:image/svg+xml,']").length, COMMON_APPS.length);
  for (const id of ["canva", "figma", "autocad"]) assert.ok(document.querySelector(`[data-app-id="${id}"] img[src^='data:image/svg+xml,']`), `${id} has a locally bundled icon`);
  document.querySelector('[data-app-id="github"]').click();
  assert.equal(document.activeElement, $("plugin-dialog-close"));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true }));
  assert.equal(document.activeElement.textContent, "安装并连接", "Modal keyboard focus wraps");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }));
  assert.equal(document.activeElement, $("plugin-dialog-close"));
  const secretInput = $("plugin-dialog-body").querySelector("input"); assert.equal(secretInput.type, "password");
  clickAction("安装并连接"); await flush(); assert.equal(calls.filter((call) => call.route === "/api/apps/action").length, 0);
  secretInput.value = "fixture-ui-token"; clickAction("安装并连接"); await flush();
  assert.equal(calls.find((call) => call.route === "/api/apps/action").body.credentials.token, "fixture-ui-token");
  assert.ok(!$("plugin-dialog-body").querySelector("input"));
  assert.ok($("installed-sidebar-list").textContent.includes("GitHub"));
  clickAction("重新检测"); await flush(); assert.match($("plugin-dialog-body").textContent, /已连接/);
  clickAction("断开连接"); await flush(); assert.match($("plugin-dialog-body").textContent, /已断开/);
  clickAction("卸载"); assert.match($("plugin-dialog-title").textContent, /卸载/);
  clickAction("确认卸载"); await flush(); assert.ok($("plugin-dialog-overlay").classList.contains("hidden"));
  assert.ok(!$("installed-sidebar-list").textContent.includes("GitHub"));

  document.querySelector('[data-app-id="photoshop"]').click();
  assert.equal($("plugin-dialog-body").querySelectorAll("input").length, 0, "Local Photoshop installation requests no API key or token");
  assert.match($("plugin-dialog-body").textContent, /社区开源桥接/);
  assert.match($("plugin-dialog-body").textContent, /纯云端 Web 需要本地连接器/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("获取令牌"));
  clickAction("安装并连接"); await flush();
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/action" && call.body.id === "photoshop").body, { id: "photoshop", op: "install", credentials: {} });
  assert.match(messages.at(-1), /测试连接/);
  assert.match($("plugin-dialog-body").textContent, /尚未执行实机测试/);
  clickAction("重新检测"); await flush();
  assert.match(document.querySelector('[data-app-id="photoshop"]').textContent, /MCP 已连接/);
  assert.match($("plugin-dialog-body").textContent, /Photoshop 是否可用需另行测试/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("测试通过"), "MCP connectivity alone must not claim live Photoshop success");

  photoshopReply = { ok: false, mode: "connection", message: "Photoshop 未运行（模拟回复）" }; delayPhotoshopTest = true;
  clickPhotoshopTest("connection");
  assert.match(document.querySelector(".app-test-result").textContent, /正在读取/);
  assert.ok([...document.querySelectorAll(".app-test-actions button, #plugin-dialog-actions button")].every((button) => button.disabled), "Pending test disables overlapping operations");
  releasePhotoshopTest(); await flush(); delayPhotoshopTest = false;
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/photoshop/test").body, { mode: "connection" });
  assert.match(document.querySelector(".app-test-error").textContent, /Photoshop 未运行/);
  assert.ok(!document.querySelector(".app-test-success"));

  photoshopReply = new Error("本地桥接连接被拒绝（模拟回复）");
  clickPhotoshopTest("connection"); await flush();
  assert.match(document.querySelector(".app-test-error").textContent, /本地桥接连接被拒绝/);

  photoshopReply = { ok: true, mode: "connection", message: "模拟连接结果", version: "27.2-fixture", toolCount: 3, documents: { count: 0, activeDocumentId: null } };
  clickPhotoshopTest("connection"); await flush();
  assert.match(document.querySelector(".app-test-success").textContent, /27\.2-fixture/);
  assert.match(document.querySelector(".app-test-success").textContent, /打开的文档：0 个/);
  assert.ok(!document.querySelector(".app-test-success").textContent.includes("activeDocumentId"), "Document summary omits internal document identifiers");
  assert.ok(!document.querySelector(".app-test-success").textContent.includes("PNG 文件"));

  const sampleReply = { ok: true, mode: "sample", message: "模拟导出结果", output: { png: "output/photoshop-mcp-tests/fixture/test.png", psd: "output/photoshop-mcp-tests/fixture/test.psd" }, reportPath: "output/photoshop-mcp-tests/fixture/report.json" };
  photoshopReply = sampleReply;
  clickPhotoshopTest("sample"); await flush();
  assert.deepEqual(calls.filter((call) => call.route === "/api/apps/photoshop/test").at(-1).body, { mode: "sample" });
  assert.match(document.querySelector(".app-test-success").textContent, /预览 PNG/);
  assert.match(document.querySelector(".app-test-success").textContent, /下载 PSD/);
  assert.match(document.querySelector(".app-test-success").textContent, /下载测试报告/);
  assert.ok(!document.querySelector(".app-test-success").textContent.includes("output/photoshop-mcp-tests/"), "Long output paths stay out of visible result text");
  const fileLinks = [...document.querySelectorAll(".app-test-file-link")];
  assert.equal(fileLinks.length, 3);
  for (const [index, link] of fileLinks.entries()) {
    const url = new URL(link.href);
    assert.equal(url.origin, "http://catalog.test");
    assert.equal(url.pathname, index === 0 ? "/api/files/content" : "/api/files/download");
    assert.equal(url.searchParams.get("path"), [sampleReply.output.png, sampleReply.output.psd, sampleReply.reportPath][index]);
    assert.equal(link.title, [sampleReply.output.png, sampleReply.output.psd, sampleReply.reportPath][index], "Full relative file path remains available in the link title");
    assert.equal(url.searchParams.get("workspace"), "C:\\fixture\\catalog-workspace");
    assert.equal(link.target, "_blank"); assert.equal(link.rel, "noopener noreferrer");
  }
  photoshopReply = { ok: true, mode: "sample", message: "模拟异常路径", output: { png: "output/other/test.png", psd: "output/photoshop-mcp-tests/../private.psd" }, reportPath: "javascript:alert(1)" };
  clickPhotoshopTest("sample"); await flush();
  assert.equal(document.querySelectorAll(".app-test-file-link").length, 0, "Foreign folders, traversal and schemes remain plain text");
  assert.match(document.querySelector(".app-test-success").textContent, /output\/other\/test\.png/);
  photoshopReply = sampleReply; clickPhotoshopTest("sample"); await flush();
  assert.equal(document.querySelectorAll(".app-test-file-link").length, 3);
  $("workspace-path").textContent = "C:\\fixture\\another-workspace"; await flush();
  assert.equal(document.querySelectorAll(".app-test-file-link").length, 0, "Switching workspace clears old file results");
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/);
  photoshopReply = sampleReply; delayPhotoshopTest = true; clickPhotoshopTest("sample");
  $("workspace-path").textContent = "C:\\fixture\\third-workspace"; await flush();
  releasePhotoshopTest(); await flush(); delayPhotoshopTest = false;
  assert.equal(document.querySelectorAll(".app-test-file-link").length, 0, "A reply from an earlier workspace is discarded");
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/);
  photoshopReply = { ok: false, mode: "sample", error: "<img src=x onerror=alert(1)>", output: { png: "should-not-appear.png" } };
  clickPhotoshopTest("sample"); await flush();
  assert.ok(document.querySelector(".app-test-error").textContent.includes("<img src=x onerror=alert(1)>"));
  assert.equal(document.querySelector(".app-test-error img"), null, "Provider error text is not rendered as HTML");
  assert.ok(!document.querySelector(".app-test-error").textContent.includes("should-not-appear.png"), "Failed tests do not present output as successful exports");
  clickAction("卸载");
  assert.match($("plugin-dialog-body").textContent, /本机 Photoshop、已有文档和导出的测试文件会保留/);
  clickAction("确认卸载"); await flush();
  assert.ok(!$("installed-sidebar-list").textContent.includes("Adobe Photoshop"));
  assert.equal(calls.filter((call) => call.route === "/api/apps/action" && call.body.id === "photoshop").at(-1).body.op, "uninstall");

  document.querySelector('[data-app-id="comfyui"]').click();
  assert.equal($("plugin-dialog-body").querySelectorAll("input").length, 3, "ComfyUI requests local configuration without secrets");
  assert.ok([...$("plugin-dialog-body").querySelectorAll("input")].every((input) => input.type === "text"));
  assert.equal(document.querySelector('input[name="localUrl"]').value, "http://127.0.0.1:8188");
  assert.equal(document.querySelector('input[name="mcpExecutable"]').value, "");
  assert.equal(document.querySelector('input[name="comfyExecutable"]').value, "");
  assert.match($("plugin-dialog-body").textContent, /无需填写 API Key/);
  assert.match($("plugin-dialog-body").textContent, /托管 CCAGENT 的同一台电脑/);
  assert.match($("plugin-dialog-body").textContent, /uvx.*0\.10\.0.*1\.18\.0/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("获取令牌"));
  document.querySelector('input[name="localUrl"]').value = " ";
  clickAction("安装并连接"); await flush();
  assert.match(messages.at(-1), /请填写本机 ComfyUI 地址/);
  assert.ok(!calls.some((call) => call.route === "/api/apps/action" && call.body.id === "comfyui"));
  document.querySelector('input[name="localUrl"]').value = " http://127.0.0.1:8188 ";
  document.querySelector('input[name="mcpExecutable"]').value = " C:\\Tools\\comfy-mcp.exe ";
  document.querySelector('input[name="comfyExecutable"]').value = " C:\\Tools\\comfy.exe ";
  clickAction("安装并连接"); await flush();
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/action" && call.body.id === "comfyui").body, {
    id: "comfyui", op: "install", credentials: { localUrl: "http://127.0.0.1:8188", mcpExecutable: "C:\\Tools\\comfy-mcp.exe", comfyExecutable: "C:\\Tools\\comfy.exe" },
  });
  assert.ok(!$("plugin-dialog-body").querySelector("input"));
  assert.match(messages.at(-1), /检查 ComfyUI 是否可用/);
  assert.match($("plugin-dialog-body").textContent, /尚未执行实机测试/);
  clickAction("重新检测"); await flush();
  assert.match(document.querySelector('[data-app-id="comfyui"]').textContent, /MCP 已连接/);
  assert.match($("plugin-dialog-body").textContent, /ComfyUI 是否正在运行需另行测试/);
  assert.ok(!document.querySelector(".app-test-success"));
  assert.equal(document.querySelectorAll(".app-test-actions button").length, 1, "ComfyUI offers a readonly test without generation actions");
  comfyReply = { ok: false, mcpConnected: true, serverRunning: false, toolCount: 13, message: "ComfyUI 未运行（模拟回复）" };
  delayComfyTest = true; clickComfyTest();
  assert.match(document.querySelector(".app-test-result").textContent, /正在读取本机 MCP/);
  assert.ok([...document.querySelectorAll(".app-test-actions button, #plugin-dialog-actions button")].every((button) => button.disabled));
  const comfyCallCount = calls.filter((call) => call.route === "/api/apps/comfyui/test").length;
  document.querySelector('[data-comfyui-test="connection"]').dispatchEvent(new Event("click"));
  assert.equal(calls.filter((call) => call.route === "/api/apps/comfyui/test").length, comfyCallCount, "Pending test ignores duplicate dispatch");
  releaseComfyTest(); await flush(); delayComfyTest = false;
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/comfyui/test").body, {});
  assert.match(document.querySelector(".app-test-error").textContent, /MCP 服务：已连接/);
  assert.match(document.querySelector(".app-test-error").textContent, /ComfyUI 服务：未确认运行/);
  assert.ok(!document.querySelector(".app-test-success"));
  comfyReply = new Error("本机 MCP 未连接（模拟回复）"); clickComfyTest(); await flush();
  assert.match(document.querySelector(".app-test-error").textContent, /本机 MCP 未连接/);
  comfyReply = { ok: true, mcpConnected: true, serverRunning: true, message: "模拟服务状态", toolCount: 13, version: "1.18.0", url: "http://127.0.0.1:8188", warning: "<img src=x onerror=alert(1)>" };
  clickComfyTest(); await flush();
  assert.match(document.querySelector(".app-test-success").textContent, /ComfyUI 连接测试通过/);
  assert.match(document.querySelector(".app-test-success").textContent, /ComfyUI 服务：正在运行/);
  assert.match(document.querySelector(".app-test-success").textContent, /comfy-cli 版本：1\.18\.0/);
  assert.ok(!document.querySelector(".app-test-success").textContent.includes("ComfyUI 版本"), "CLI version must not be presented as a ComfyUI version");
  assert.ok(document.querySelector(".app-test-success").textContent.includes("<img src=x onerror=alert(1)>"));
  assert.equal(document.querySelector(".app-test-success img"), null);
  const comfyLink = document.querySelector(".app-test-result a");
  assert.equal(comfyLink.href, "http://127.0.0.1:8188/"); assert.equal(comfyLink.target, "_blank"); assert.equal(comfyLink.rel, "noopener noreferrer");
  assert.match(comfyLink.textContent, /服务所在电脑/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("C:\\Tools"), "Executable paths stay out of result text");
  for (const url of ["https://127.0.0.1:8188", "http://127.0.0.2:8188", "http://localhost:0", "http://0x7f000001:8188", "http://comfy.example:8188", "http://127.0.0.1:8188/private", "http://user:secret@localhost:8188", "http://localhost:8188/?token=secret", "javascript:alert(1)"]) {
    comfyReply = { ...comfyReply, url }; clickComfyTest(); await flush();
    assert.equal(document.querySelector(".app-test-result a"), null, `Only root HTTP loopback URLs can be opened: ${url}`);
  }
  comfyReply = { ok: true, mcpConnected: true, serverRunning: false, message: "不一致的模拟回复", toolCount: 13 };
  clickComfyTest(); await flush(); assert.ok(!document.querySelector(".app-test-success"), "ok alone cannot prove the service is running");
  $("workspace-path").textContent = "C:\\fixture\\comfy-workspace"; await flush();
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/, "Workspace-scoped MCP config can invalidate an earlier readiness result");
  comfyReply = { ok: true, mcpConnected: true, serverRunning: true, message: "另一工作区的模拟服务状态", toolCount: 13 };
  delayComfyTest = true; clickComfyTest();
  $("workspace-path").textContent = "C:\\fixture\\next-comfy-workspace"; await flush();
  releaseComfyTest(); await flush(); delayComfyTest = false;
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/, "An earlier workspace's late ComfyUI reply is discarded");
  clickAction("断开连接"); await flush();
  assert.match($("plugin-dialog-body").textContent, /已断开/);
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/);
  clickAction("重新连接"); await flush();
  assert.match(document.querySelector('[data-app-id="comfyui"]').textContent, /MCP 已连接/);
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/);
  clickAction("卸载"); assert.match($("plugin-dialog-body").textContent, /本机 ComfyUI、模型和工作流会保留/);
  clickAction("确认卸载"); await flush();
  assert.ok(!$("installed-sidebar-list").textContent.includes("ComfyUI"));
  assert.equal(calls.filter((call) => call.route === "/api/apps/action" && call.body.id === "comfyui").at(-1).body.op, "uninstall");

  document.querySelector('[data-app-id="sketchup"]').click();
  assert.equal($("plugin-dialog-body").querySelectorAll("input").length, 2, "SketchUp requests local port and executable without secrets");
  assert.ok([...$("plugin-dialog-body").querySelectorAll("input")].every((input) => input.type === "text"));
  assert.equal(document.querySelector('input[name="port"]').value, "9876");
  assert.equal(document.querySelector('input[name="mcpExecutable"]').value, "");
  assert.match($("plugin-dialog-body").textContent, /无需填写 API Key/);
  assert.match($("plugin-dialog-body").textContent, /手动安装 RBZ 扩展/);
  assert.match($("plugin-dialog-body").textContent, /监听本机回环地址/);
  assert.match($("plugin-dialog-body").textContent, /纯云端 Web 需要本地连接器/);
  assert.match($("plugin-dialog-body").textContent, /uvx.*sketchup-mcp2 0\.4\.0.*Python 3\.10/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("获取令牌"));
  for (const port of ["", "0", "65536", "12.5", "9876;anything"]) {
    document.querySelector('input[name="port"]').value = port; clickAction("安装并连接"); await flush();
    assert.match(messages.at(-1), /1 至 65535/);
    assert.ok(!calls.some((call) => call.route === "/api/apps/action" && call.body.id === "sketchup"));
  }
  document.querySelector('input[name="port"]').value = " 9876 ";
  document.querySelector('input[name="mcpExecutable"]').value = " C:\\Tools\\sketchup-mcp2.exe ";
  clickAction("安装并连接"); await flush();
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/action" && call.body.id === "sketchup").body, {
    id: "sketchup", op: "install", credentials: { port: "9876", mcpExecutable: "C:\\Tools\\sketchup-mcp2.exe" },
  });
  assert.ok(!$("plugin-dialog-body").querySelector("input"));
  assert.match(messages.at(-1), /检查 SketchUp 是否可用/);
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/);
  clickAction("重新检测"); await flush();
  assert.match(document.querySelector('[data-app-id="sketchup"]').textContent, /MCP 已连接/);
  assert.match($("plugin-dialog-body").textContent, /SketchUp 与本机扩展是否可用需另行测试/);
  assert.equal(document.querySelectorAll(".app-test-actions button").length, 1, "SketchUp offers only the readonly connection test");
  assert.equal(document.querySelector('[data-sketchup-test="screenshot"]'), null, "No unsupported SketchUp screenshot test is offered");
  sketchupReply = { ok: false, mcpConnected: true, sketchupConnected: false, toolCount: 24, message: "SketchUp 扩展未连接（模拟回复）" };
  delaySketchupTest = true; clickSketchupTest();
  assert.match(document.querySelector(".app-test-result").textContent, /正在读取 SketchUp/);
  assert.ok([...document.querySelectorAll(".app-test-actions button, #plugin-dialog-actions button")].every((button) => button.disabled));
  const sketchupCallCount = calls.filter((call) => call.route === "/api/apps/sketchup/test").length;
  document.querySelector('[data-sketchup-test="connection"]').dispatchEvent(new Event("click"));
  assert.equal(calls.filter((call) => call.route === "/api/apps/sketchup/test").length, sketchupCallCount);
  releaseSketchupTest(); await flush(); delaySketchupTest = false;
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/sketchup/test").body, {});
  assert.match(document.querySelector(".app-test-error").textContent, /MCP 服务：已连接/);
  assert.match(document.querySelector(".app-test-error").textContent, /SketchUp 与本机扩展：未确认连接/);
  assert.ok(!document.querySelector(".app-test-success"));
  sketchupReply = new Error("本机 SketchUp 桥接连接被拒绝（模拟回复）"); clickSketchupTest(); await flush();
  assert.match(document.querySelector(".app-test-error").textContent, /本机 SketchUp 桥接连接被拒绝/);
  sketchupReply = { ok: true, mcpConnected: true, sketchupConnected: true, message: "模拟连接状态", toolCount: 24, version: "25.0.660", pluginVersion: "0.4.0", warning: "<img src=x onerror=alert(1)>" };
  clickSketchupTest(); await flush();
  assert.match(document.querySelector(".app-test-success").textContent, /SketchUp 连接测试通过/);
  assert.match(document.querySelector(".app-test-success").textContent, /SketchUp 版本：25\.0\.660/);
  assert.match(document.querySelector(".app-test-success").textContent, /Ruby 扩展版本：0\.4\.0/);
  assert.ok(document.querySelector(".app-test-success").textContent.includes("<img src=x onerror=alert(1)>"));
  assert.equal(document.querySelector(".app-test-success img"), null);
  assert.ok(!$("plugin-dialog-body").textContent.includes("C:\\Tools"));
  sketchupReply = { ...sketchupReply, sketchupConnected: false }; clickSketchupTest(); await flush();
  assert.ok(!document.querySelector(".app-test-success"), "ok alone cannot prove a real SketchUp connection");
  $("workspace-path").textContent = "C:\\fixture\\sketchup-workspace"; await flush();
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/);
  sketchupReply = { ...sketchupReply, sketchupConnected: true }; delaySketchupTest = true; clickSketchupTest();
  $("workspace-path").textContent = "C:\\fixture\\next-sketchup-workspace"; await flush();
  releaseSketchupTest(); await flush(); delaySketchupTest = false;
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/, "Earlier workspace's late SketchUp reply is discarded");
  clickSketchupTest(); await flush(); assert.ok(document.querySelector(".app-test-success"));
  clickAction("断开连接"); await flush();
  assert.match($("plugin-dialog-body").textContent, /已断开/);
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/);
  clickAction("重新连接"); await flush();
  assert.match(document.querySelector('[data-app-id="sketchup"]').textContent, /MCP 已连接/);
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行实机测试/);
  clickAction("卸载"); assert.match($("plugin-dialog-body").textContent, /本机 SketchUp、模型文件和已安装的 RBZ 扩展会保留/);
  clickAction("确认卸载"); await flush();
  assert.ok(!$("installed-sidebar-list").textContent.includes("SketchUp"));
  assert.equal(calls.filter((call) => call.route === "/api/apps/action" && call.body.id === "sketchup").at(-1).body.op, "uninstall");

  document.querySelector('[data-app-id="ssh-node"]').click();
  const sshNodeTestButton = () => document.querySelector('[data-ssh-node-test="connection"]');
  assert.equal($("plugin-dialog-body").querySelectorAll("input").length, 0);
  assert.equal(sshNodeTestButton(), null);
  clickAction("添加并连接"); await flush();
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/action" && call.body.id === "ssh-node").body, { id: "ssh-node", op: "install", credentials: {} });
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行连接测试/);
  sshNodeReply = { ok: false, message: "本机连接读取失败" };
  sshNodeTestButton().click(); await flush();
  assert.match(document.querySelector(".app-test-error").textContent, /本机连接读取失败/);
  sshNodeReply = { ok: true, message: "本机连接正常", toolCount: 12, version: "0.0.1", nodeCount: 1, connectedRemote: 0 };
  delaySshNodeTest = true;
  sshNodeTestButton().click();
  assert.ok(sshNodeTestButton().disabled);
  assert.equal(document.querySelector(".app-test-result").getAttribute("aria-busy"), "true");
  $("workspace-path").textContent = "C:\\fixture\\ssh-node-workspace"; await flush();
  releaseSshNodeTest(); await flush(); delaySshNodeTest = false;
  assert.match(document.querySelector(".app-test-result").textContent, /尚未执行连接测试/, "Earlier workspace's late SSH Node reply is discarded");
  sshNodeTestButton().click(); await flush();
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/ssh-node/test").body, {});
  assert.match(document.querySelector(".app-test-success").textContent, /SSH Node 版本：0\.0\.1/);
  assert.match(document.querySelector(".app-test-success").textContent, /已连接远程节点数：0/);
  clickAction("断开连接"); await flush();
  assert.ok(sshNodeTestButton().disabled);
  clickAction("重新连接"); await flush();
  assert.ok(!sshNodeTestButton().disabled);
  clickAction("卸载");
  assert.match($("plugin-dialog-body").textContent, /节点和凭据继续由本机 SSH Node 管理/);
  clickAction("确认卸载"); await flush();

  document.querySelector('[data-app-id="canva"]').click();
  assert.equal(document.querySelector('input[name="clientId"]').type, "password");
  assert.equal(document.querySelector('input[name="clientSecret"]').type, "password");
  assert.equal(document.querySelector('input[name="redirectUri"]').value, "http://127.0.0.1:53683/oauth/callback");
  assert.match($("plugin-dialog-body").textContent, /Canva 开发者平台/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("获取令牌"));
  clickAction("添加并连接"); await flush();
  assert.match(messages.at(-1), /同时填写 Canva/);
  assert.ok(!calls.some((call) => call.route === "/api/apps/action" && call.body.id === "canva"));
  document.querySelector('input[name="clientId"]').value = " fixture-canva-client ";
  document.querySelector('input[name="clientSecret"]').value = " fixture-canva-secret ";
  clickAction("添加并连接"); await flush();
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/action" && call.body.id === "canva").body, {
    id: "canva", op: "install", credentials: { clientId: "fixture-canva-client", clientSecret: "fixture-canva-secret", redirectUri: "http://127.0.0.1:53683/oauth/callback" },
  });
  assert.equal($("plugin-dialog-body").querySelectorAll("input").length, 0, "Canva client secrets disappear after installation");
  assert.match($("plugin-dialog-body").textContent, /待授权 \/ 连接中/);
  assert.match(messages.at(-1), /授权连接/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("fixture-canva-secret"));
  clickAction("授权连接"); await flush();
  assert.deepEqual(calls.filter((call) => call.route === "/api/mcp/action").at(-1).body, { name: "app-canva", op: "auth" });
  assert.match($("plugin-dialog-body").textContent, /待授权 \/ 连接中/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("连接状态：已连接"), "Starting browser authorization alone does not claim Canva connectivity");
  apps.find((app) => app.id === "canva").state = "failed";
  await pluginUI.open("plugins"); document.querySelector('[data-app-id="canva"]').click();
  assert.match($("plugin-dialog-body").textContent, /待授权 \/ 连接失败/);
  assert.match($("plugin-dialog-body").textContent, /点击‘授权连接’/);
  clickAction("重新检测"); await flush();
  assert.match($("plugin-dialog-body").textContent, /已连接/);
  clickAction("断开连接"); await flush(); assert.match($("plugin-dialog-body").textContent, /已断开/);
  assert.ok(![...$("plugin-dialog-actions").querySelectorAll("button")].some((button) => button.textContent === "授权连接"));
  clickAction("重新连接"); await flush();
  clickAction("卸载"); assert.match($("plugin-dialog-body").textContent, /远端资料不会删除/);
  clickAction("确认卸载"); await flush();
  assert.ok(!$("installed-sidebar-list").textContent.includes("Canva"));

  document.querySelector('[data-app-id="figma"]').click();
  assert.equal($("plugin-dialog-body").querySelectorAll("input").length, 1);
  assert.equal(document.querySelector('input[name="localUrl"]').value, "http://127.0.0.1:3845/mcp");
  assert.match($("plugin-dialog-body").textContent, /Figma 桌面版/);
  assert.match($("plugin-dialog-body").textContent, /读取设计上下文/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("获取令牌"));
  for (const url of ["", "https://127.0.0.1:3845/mcp", "http://remote.example:3845/mcp", "http://localhost:0/mcp", "http://0x7f000001:3845/mcp", "http://127.0.0.1:3845/", "http://user:secret@localhost:3845/mcp", "http://localhost:3845/mcp?token=secret", "javascript:alert(1)"]) {
    document.querySelector('input[name="localUrl"]').value = url; clickAction("添加并连接"); await flush();
    assert.match(messages.at(-1), /本机 Figma MCP 地址/);
    assert.ok(!calls.some((call) => call.route === "/api/apps/action" && call.body.id === "figma"));
  }
  document.querySelector('input[name="localUrl"]').value = " http://127.0.0.1:3845/mcp ";
  clickAction("添加并连接"); await flush();
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/action" && call.body.id === "figma").body, { id: "figma", op: "install", credentials: { localUrl: "http://127.0.0.1:3845/mcp" } });
  assert.ok(!document.querySelector(".app-test-actions"), "Figma does not promise a nonexistent separate readiness test");
  assert.ok(![...$("plugin-dialog-actions").querySelectorAll("button")].some((button) => button.textContent === "授权连接"), "Local Figma is not treated as an OAuth service");
  clickAction("重新检测"); await flush(); assert.match($("plugin-dialog-body").textContent, /MCP 已连接/);
  clickAction("断开连接"); await flush(); assert.match($("plugin-dialog-body").textContent, /已断开/);
  clickAction("重新连接"); await flush();
  clickAction("卸载"); assert.match($("plugin-dialog-body").textContent, /本机 Figma、设计文件/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("Photoshop"));
  clickAction("确认卸载"); await flush();
  assert.ok(!$("installed-sidebar-list").textContent.includes("Figma"));

  document.querySelector('[data-app-id="autocad"]').click();
  assert.equal($("plugin-dialog-body").querySelectorAll("input").length, 3);
  assert.equal(document.querySelector('input[name="workingDirectory"]').value, "");
  assert.equal(document.querySelector('input[name="progId"]').value, "AutoCAD.Application.25");
  assert.equal(document.querySelector('input[name="mcpExecutable"]').type, "text");
  assert.match($("plugin-dialog-body").textContent, /社区 AutoCAD MCP/);
  assert.match($("plugin-dialog-body").textContent, /uvx.*Python 3\.11/);
  assert.match($("plugin-dialog-body").textContent, /关闭自动启动和 Lisp/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("获取令牌"));
  clickAction("添加并连接"); await flush();
  assert.match(messages.at(-1), /专用 CAD 工作目录/);
  assert.ok(!calls.some((call) => call.route === "/api/apps/action" && call.body.id === "autocad"));
  document.querySelector('input[name="workingDirectory"]').value = " C:\\CAD 工作区 ";
  for (const progId of ["AutoCAD.Application", "Excel.Application.25", "AutoCAD.Application.25;anything", "AutoCAD.Application.25.1.1"]) {
    document.querySelector('input[name="progId"]').value = progId; clickAction("添加并连接"); await flush();
    assert.match(messages.at(-1), /有效的 AutoCAD COM 标识/);
    assert.ok(!calls.some((call) => call.route === "/api/apps/action" && call.body.id === "autocad"));
  }
  document.querySelector('input[name="progId"]').value = " AutoCAD.Application.23.1 ";
  document.querySelector('input[name="mcpExecutable"]').value = " C:\\Tools\\autocad-mcp.exe ";
  clickAction("添加并连接"); await flush();
  assert.deepEqual(calls.find((call) => call.route === "/api/apps/action" && call.body.id === "autocad").body, { id: "autocad", op: "install", credentials: { workingDirectory: "C:\\CAD 工作区", progId: "AutoCAD.Application.23.1", mcpExecutable: "C:\\Tools\\autocad-mcp.exe" } });
  assert.ok(!document.querySelector(".app-test-actions"), "AutoCAD only exposes implemented controls");
  assert.match(messages.at(-1), /准备本机运行环境/);
  apps.find((app) => app.id === "autocad").state = "failed";
  await pluginUI.open("plugins"); document.querySelector('[data-app-id="autocad"]').click();
  assert.match($("plugin-dialog-body").textContent, /请检查 AutoCAD 与 MCP 运行环境/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("实机测试会分别显示结果"), "AutoCAD does not point users to an unimplemented separate test");
  clickAction("重新检测"); await flush(); assert.match($("plugin-dialog-body").textContent, /MCP 已连接/);
  clickAction("断开连接"); await flush();
  clickAction("重新连接"); await flush();
  clickAction("卸载"); assert.match($("plugin-dialog-body").textContent, /AutoCAD、MCP 程序及 DWG \/ DXF 图纸会保留/);
  assert.ok(!$("plugin-dialog-body").textContent.includes("Photoshop"));
  clickAction("确认卸载"); await flush();
  assert.ok(!$("installed-sidebar-list").textContent.includes("AutoCAD"));

  const canvaApp = apps.find((app) => app.id === "canva");
  Object.assign(canvaApp, { url: "javascript:alert(1)", help: "https://user:secret@unsafe.example/", note: "<img src=x onerror=alert(1)>" });
  await pluginUI.open("plugins"); document.querySelector('[data-app-id="canva"]').click();
  assert.equal($("plugin-dialog-body").querySelectorAll("a").length, 0, "Catalog links reject unsafe schemes and URL credentials");
  assert.ok($("plugin-dialog-body").textContent.includes("<img src=x onerror=alert(1)>"));
  assert.equal($("plugin-dialog-body").querySelectorAll("img").length, 1, "Notes remain text, while the bundled brand icon remains an image");
  Object.assign(canvaApp, COMMON_APPS.find((app) => app.id === "canva"));
  await pluginUI.open("plugins");
  for (const id of ["canva", "figma", "autocad"]) {
    document.querySelector(`[data-app-id="${id}"]`).click();
    const links = [...$("plugin-dialog-body").querySelectorAll("a")]; assert.equal(links.length, 2);
    for (const link of links) { assert.equal(new URL(link.href).protocol, "https:"); assert.equal(link.target, "_blank"); assert.equal(link.rel, "noopener noreferrer"); assert.equal(link.referrerPolicy, "no-referrer"); }
  }

  document.querySelector('[data-app-id="google-drive"]').click(); clickAction("安装并连接"); await flush();
  assert.match(messages.at(-1), /同时填写/);
  $("plugin-dialog-body").querySelector("input").value = "discarded-client";
  $("plugin-dialog-close").click();
  assert.ok([...$("plugin-dialog-body").querySelectorAll("input")].every((input) => !input.value), "Closing clears credential fields");
  $("plugin-search-input").value = "日程"; $("plugin-search-input").dispatchEvent(new Event("input"));
  assert.equal(document.querySelectorAll(".app-card").length, 1);
  assert.ok(document.querySelector('[data-app-id="google-calendar"]'));
  $("plugin-search-input").value = ""; $("plugin-search-input").dispatchEvent(new Event("input"));
  $("plugin-tab-personal").click(); assert.equal(document.querySelectorAll(".app-card").length, 0);

  const { createHomePromotion, HOME_PROMOTION } = await import("../web/promotion.js");
  let idle = false, currentDate = new Date(2026, 10, 7, 10);
  const opts = { api, isIdle: () => idle, now: () => currentDate };
  let promotion = createHomePromotion(opts); await promotion.start();
  assert.equal(await promotion.tryShow(), false, "Busy/other views do not show promotion");
  idle = true;
  $("plugin-dialog-overlay").classList.remove("hidden"); assert.equal(await promotion.tryShow(), false, "Existing dialogs are respected");
  $("plugin-dialog-overlay").classList.add("hidden");
  $("home-input").focus(); assert.equal(await promotion.tryShow(), true);
  assert.equal(document.querySelector(".home-promotion-link").href, "https://nwin.cscec.com/");
  assert.equal(document.querySelector(".home-promotion-link").rel, "noopener noreferrer");
  assert.equal(document.querySelector(".home-promotion-link").target, "_blank");
  document.querySelector(".home-promotion-close").click();
  assert.equal($("home-promotion").open, false); assert.equal(document.activeElement, $("home-input"));
  assert.equal(await promotion.tryShow(), false, "One automatic display per day");
  promotion.destroy(); promotion = createHomePromotion(opts); await promotion.start();
  assert.equal(await promotion.tryShow(), false, "Reload keeps per-account daily cap");
  currentDate = new Date(2026, 10, 8, 10); assert.equal(await promotion.tryShow(), true); promotion.destroy();
  const blockedStorage = { getItem() { throw new Error("disabled"); }, setItem() { throw new Error("disabled"); } };
  promotion = createHomePromotion({ ...opts, storage: blockedStorage }); await promotion.start();
  assert.equal(await promotion.tryShow(), true); promotion.dismiss(); assert.equal(await promotion.tryShow(), false); promotion.destroy();
  promotion = createHomePromotion({ ...opts, campaign: { ...HOME_PROMOTION, url: "javascript:alert(1)" } }); await promotion.start(); assert.equal(await promotion.tryShow(), false); promotion.destroy();
  promotion = createHomePromotion({ ...opts, campaign: { ...HOME_PROMOTION, enabled: false } }); await promotion.start(); assert.equal(await promotion.tryShow(), false); promotion.destroy();
  console.log(`Offline app catalog UI: ${COMMON_APPS.length} icons, token/local installation, Canva client configuration/browser authorization/pending state, Figma loopback context connection, AutoCAD dedicated workspace configuration and preservation, safe catalog links, MCP state distinction, simulated Photoshop connection/export/error/busy replies, safe file links, workspace invalidation, ComfyUI and SketchUp forms/readonly readiness/error/busy/reconnect/uninstall, loopback links, filtering; promotion safe destination, focus, daily cap and idle gating passed. No live third-party connectivity was tested by this suite.`);
} finally { globalThis.setInterval = savedInterval; await window.happyDOM.close(); }
