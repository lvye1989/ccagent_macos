import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { isPresentationExpansion } from "../context/presentationExpansion.js";
import { QueryEngine } from "../core/queryEngine.js";
import { composeDeck, inspectDeck } from "../services/powerpoint/compose.js";
import { composePowerPointTool, inspectPowerPointTool } from "../tools/powerpointComposeTools.js";
import { withTestAccount } from "./helpers/accountFixture.js";

const expand = "请为现有季度简报新增三页正文，保留原稿的图形文字。";
for (const text of [expand, "在当前的 PPT 中插入两页实施步骤。", "Extend the current deck with three slides; preserve the original charts."])
  assert.ok(isPresentationExpansion(text), text);
for (const text of ["如何给现有 PPT 增加两页？", "新建一份 12 页汇报 PPT。", "给现有 PPT 加两页图表。",
  "使用现有模板脚本给原稿 PPT 增补两页。", "请根据外部数据在现有 PPT 增加两页。", "Merge A and B into the existing deck and add a slide.",
  "How should I add slides to the current deck?", "Add slides to the current deck using data.xlsx.", "将已有简报转成 PDF。"])
  assert.equal(isPresentationExpansion(text), false, text);

type Action = string | { name: string; input: Record<string, unknown> };
type Step = { tools: "InspectPowerPoint" | "ComposePowerPoint" | "general" | "scoped"; action: Action };
await withTestAccount(async account => {
  const cwd = await mkdtemp(path.join(account.home, "presentation-expand-"));
  const source = "draft.pptx", added = "result.pptx";
  const draft = await composeDeck({ output_path: source, slides: [{ title: "Existing" }] });
  await writeFile(path.join(cwd, source), draft);
  const sha = createHash("sha256").update(draft).digest("hex");
  const inspect: Step = { tools: "InspectPowerPoint", action: { name: "InspectPowerPoint", input: {} } };
  const compose: Step = { tools: "ComposePowerPoint", action: { name: "ComposePowerPoint",
    input: { source_path: source, source_sha256: sha, output_path: added, slides: [{ title: "Added", items: [{ text: "Action" }] }] } } };
  const done: Step = { tools: "general", action: "Completed fixture." };
  let steps: Step[] = [], observed: string[][] = [], unexpected: string[] = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const tools = JSON.parse(data).tools.map((tool: { function: { name: string } }) => tool.function.name);
    const index = observed.push(tools) - 1;
    const action = steps[index]?.action;
    if (!action) unexpected.push("Unexpected request " + index);
    const delta = typeof action === "object" ? { tool_calls: [{ index: 0, id: "call" + index,
      type: "function", function: { name: action.name, arguments: JSON.stringify(action.input) } }] } : { content: action ?? "Stop." };
    const choice = { delta, finish_reason: typeof action === "object" ? "tool_calls" : "stop" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [choice] }) + "\n\ndata: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const address = server.address(); assert.ok(address && typeof address === "object");
    const model = "expansion-routing-fixture";
    await writeFile(path.join(account.home, "settings.json"), JSON.stringify({ disableAllHooks: true, mcpServers: {}, models: {
      [model]: { model, baseURL: "http://127.0.0.1:" + address.port + "/v1", apiKey: "fixture", protocol: "openai-chat" },
    } }));
    async function run(prompt: string, script: Step[], options: { deny?: boolean; scoped?: boolean } = {}) {
      steps = script; observed = []; unexpected = [];
      const engine = new QueryEngine({ model, permissionMode: "default", maxTurns: 6,
        sessionPermissionRules: { allow: options.deny ? ["InspectPowerPoint"] : ["InspectPowerPoint", "ComposePowerPoint"], deny: options.deny ? ["ComposePowerPoint"] : [] },
        toolContext: { cwd, ...(options.scoped ? { scopedTools: [inspectPowerPointTool, composePowerPointTool] } : {}) } });
      const task = engine.submitMessage(prompt);
      let next = await task.next();
      const settled: string[] = [], replies: string[] = [];
      while (!next.done) {
        const event = next.value;
        if (event.type === "tool_use_done") settled.push(event.name + (event.result.isError ? ":error" : ""));
        if (event.type === "assistant_message" && Array.isArray(event.message.content))
          for (const block of event.message.content) if (block.type === "text") replies.push(block.text);
        next = await task.next();
      }
      assert.equal(next.value.reason, "completed");
      assert.deepEqual(unexpected, []);
      assert.equal(observed.length, script.length);
      for (const [i, step] of script.entries()) {
        if (step.tools === "general") assert.ok(observed[i]!.includes("Read") && observed[i]!.includes("ComposePowerPoint"), String(observed[i]));
        else if (step.tools === "scoped") assert.deepEqual(new Set(observed[i]), new Set(["InspectPowerPoint", "ComposePowerPoint"]));
        else assert.deepEqual(observed[i], [step.tools]);
      }
      assert.deepEqual(replies, [script.at(-1)!.action]);
      return settled;
    }
    // A real OOXML draft and the actual tool dispatcher. No native Office or external provider.
    assert.deepEqual(await run(expand, [inspect, compose, done]), ["InspectPowerPoint", "ComposePowerPoint"]);
    assert.deepEqual(inspectDeck(await readFile(path.join(cwd, added)), []).map(s => s.title), ["Existing", "Added"]);
    assert.deepEqual(await run(expand, [inspect, done]), ["InspectPowerPoint"]); // two candidates now
    assert.deepEqual(await run(expand, [{ ...inspect, action: "Need a special layout." }, done]), []);
    assert.deepEqual(await run(expand, [{ ...inspect, action: { name: "Read", input: { file_path: "unused.js" } } }, done]), []);
    const named: Step = { ...inspect, action: { name: "InspectPowerPoint", input: { source_path: source } } };
    const deniedOutput: Step = { tools: "ComposePowerPoint", action: { name: "ComposePowerPoint",
      input: { source_path: source, source_sha256: sha, output_path: "denied.pptx", slides: [{ title: "Denied" }] } } };
    assert.deepEqual(await run(expand, [named, deniedOutput, done], { deny: true }), ["InspectPowerPoint", "ComposePowerPoint:error"]);
    await assert.rejects(readFile(path.join(cwd, "denied.pptx")), { code: "ENOENT" });
    assert.deepEqual(await run(expand, [named, { ...compose, action: "Need more inputs." }, done]), ["InspectPowerPoint"]);
    assert.deepEqual(await run(expand, [named, compose, done]), ["InspectPowerPoint", "ComposePowerPoint:error"]); // output exists
    await run(expand, [{ ...done, tools: "scoped" }], { scoped: true });
    await run("根据表格为现有 PPT 增加两页图表。", [done]);
    console.log("PowerPoint expansion routing passed: actual authoring, full-scope fallback, ambiguity, denials and scoped/custom requests.");
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
