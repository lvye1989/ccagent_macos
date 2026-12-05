/** Exercise the final-delivery guard through QueryEngine with a local model and a scoped review tool. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { QueryEngine } from "../core/queryEngine.js";
import { projectTurnEvent, type ExecutionEvent } from "../session/execution.js";
import { fileHash } from "../services/powerpoint/review.js";
import { recordPresentationReview } from "../tools/powerpointDelivery.js";
import { powerpointReviewTool } from "../tools/powerpointReviewTool.js";
import type { Tool } from "../tools/Tool.js";
import { withTestAccount } from "./helpers/accountFixture.js";

interface Action {
  name: string;
  input: Record<string, unknown>;
}
const filename = "季度 简报.pptx";
const link = "[下载简报](./" + encodeURIComponent(filename) + ")";
const delivery = "已交付。" + link;
const author = (version: string): Action => ({ name: "BuildPresentationFixture", input: { version } });
const finalReview: Action = { name: "ReviewPowerPoint", input: { source_path: filename, phase: "final" } };
const nativeTestFile = process.env.CCAGENT_TEST_NATIVE_PPTX;

await withTestAccount(async account => {
  const workspace = await realpath(await mkdtemp(path.join(account.home, "presentation-delivery-")));
  const source = path.join(workspace, filename);
  await writeFile(path.join(workspace, "reference.pptx"), "existing reference");
  const model = "local-presentation-delivery-fixture";
  let actions: Array<string | Action> = [];
  let call = 0;
  const fixtureErrors: unknown[] = [];
  const supplier = createServer(async (req, res) => {
    try {
      const responses = req.url === "/v1/responses";
      if (!responses) assert.equal(req.url, "/v1/chat/completions");
      let json = "";
      for await (const chunk of req) json += chunk;
      const body = JSON.parse(json);
      assert.ok(body.tools.some((tool: { name?: string; function?: { name: string } }) => (tool.name ?? tool.function?.name) === "ReviewPowerPoint"));
      const action = actions[call++];
      assert.ok(action, "The engine made an unexpected model request");
      if (responses) {
        const events = typeof action === "string" ? [{ type: "response.output_text.delta", delta: action }] : [
          { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "fixture-" + call, name: action.name } },
          { type: "response.function_call_arguments.delta", output_index: 0, delta: JSON.stringify(action.input) },
        ];
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end([...events, { type: "response.completed", response: { status: "completed" } }].map(item => "data: " + JSON.stringify(item) + "\n\n").join(""));
        return;
      }
      const delta = typeof action === "string" ? { content: action } : { tool_calls: [{
        index: 0, id: "fixture-" + call, type: "function", function: { name: action.name, arguments: JSON.stringify(action.input) },
      }] };
      const choice = { delta, finish_reason: typeof action === "string" ? "stop" : "tool_calls" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [choice] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      fixtureErrors.push(error);
      res.writeHead(400); res.end("Unexpected fixture request");
    }
  });
  supplier.listen(0, "127.0.0.1");
  await once(supplier, "listening");
  const address = supplier.address();
  assert.ok(address && typeof address === "object");
  const digests: string[] = [];
  let controller: AbortController;
  const build: Tool = {
    name: "BuildPresentationFixture", description: "Write a small test artifact of a specific revision.",
    inputSchema: { type: "object", properties: { version: { type: "string" } }, required: ["version"] },
    isReadOnly: () => false, isEnabled: () => true,
    async call(input) {
      assert.equal(typeof input.version, "string");
      if (input.version === "native" && nativeTestFile) await copyFile(nativeTestFile, source);
      else await writeFile(source, String(input.version));
      return { content: "Saved " + filename };
    },
  };
  const review: Tool = {
    name: "ReviewPowerPoint", description: "Verify the exact revision and record the final review.",
    inputSchema: { type: "object", properties: { source_path: { type: "string" }, phase: { type: "string" } } },
    isReadOnly: () => false, isEnabled: () => true,
    async call(input) {
      assert.equal(input.phase, "final");
      const reviewedPath = path.resolve(workspace, String(input.source_path));
      const version = await fileHash(reviewedPath);
      digests.push(version);
      const bytes = await readFile(reviewedPath, "utf8");
      if (bytes === "bad-layout") return { content: "Page 2: overflow", isError: true, presentationNeedsRepair: true };
      if (bytes === "cancel") controller.abort();
      if (bytes !== "no-receipt") recordPresentationReview(reviewedPath, version);
      return { content: "Verified every page of " + filename };
    },
  };

  async function check(prompt: string, script: Array<string | Action>, options: {
    deniesReview?: boolean; blocked?: boolean; cancelled?: boolean; reviews: number; dispatches?: number; restarts: number; responses?: boolean; native?: boolean;
  }) {
    actions = script; call = 0; digests.length = 0;
    const journal: ExecutionEvent[] = [];
    controller = new AbortController();
    const engine = new QueryEngine({
      model: options.responses ? model + "-responses" : model,
      permissionMode: "default",
      sessionPermissionRules: { allow: [build.name], deny: options.deniesReview ? [review.name] : [] },
      toolContext: { cwd: workspace, sessionId: "delivery-fixture", scopedTools: [build, options.native ? powerpointReviewTool : review], abortSignal: controller.signal,
        recordExecutionEvent: async event => { journal.push(event); } },
    });
    const task = engine.submitMessage(prompt);
    const errors: string[] = [], committed: string[] = [];
    let restarts = 0;
    let next = await task.next();
    while (!next.done) {
      const event = next.value;
      if (event.type === "error") errors.push(event.error.message);
      if (event.type === "stream_restart" && event.reason === "presentation_review") restarts++;
      if (event.type === "assistant_message" && Array.isArray(event.message.content)) {
        for (const block of event.message.content) if (block.type === "text") committed.push(block.text);
      }
      next = await task.next();
    }
    assert.deepEqual(fixtureErrors, []);
    assert.equal(call, script.length, prompt);
    assert.equal(digests.length, options.reviews, prompt);
    const reason = options.cancelled ? "aborted" : options.blocked ? "delivery_review_failed" : "completed";
    assert.equal(next.value.reason, reason, prompt + " " + errors.join(", "));
    assert.equal(journal.reduce((outcome, event) => projectTurnEvent(outcome, event, "delivery-fixture"), {} as ReturnType<typeof projectTurnEvent>).reason, reason);
    assert.equal(journal.filter(event => event.phase === "tool_start" && event.toolName === review.name).length,
      options.dispatches ?? options.reviews);
    if (options.native) {
      const report = journal.find(event => event.phase === "tool_result" && event.toolName === review.name)?.result?.content;
      assert.equal(typeof report, "string");
      assert.ok(String(report).includes("Version SHA-256: " + await fileHash(source)));
      assert.match(String(report), /Final review covers all [1-9]\d* slides in this exact version/);
      assert.match(String(report), /New presentation opens: 1\./);
      console.log(String(report).split("\n").filter(line => /^(Slide count:|New presentation opens:|Checks:|Final review covers)/.test(line)).join("\n"));
    }
    assert.equal(restarts, options.restarts, prompt);
    if (options.blocked || options.cancelled) {
      if (options.blocked) assert.match(errors.join("\n"), /PowerPoint.*核查/);
      assert.deepEqual(committed, [], "A blocked delivery must never enter the assistant transcript");
    } else {
      assert.deepEqual(errors, []);
      assert.deepEqual(committed, [script.at(-1)], "Deliver the verified answer exactly once");
    }
  }

  try {
    const profile = { model, baseURL: "http://127.0.0.1:" + address.port + "/v1", apiKey: "fixture-only" };
    await writeFile(path.join(account.home, "settings.json"), JSON.stringify({ disableAllHooks: true, mcpServers: {},
      models: { [model]: { ...profile, protocol: "openai-chat" }, [model + "-responses"]: { ...profile, protocol: "openai-responses" } } }));
    await check("生成季度简报并交付", [author("v1"), delivery], { reviews: 1, restarts: 1 });
    await check("全稿核查后给我 PPT", [author("v2"), finalReview, delivery], { reviews: 1, restarts: 0 });
    await check("修正后核查并给我新版", [author("v3"), finalReview, author("v4"), delivery],
      { reviews: 2, restarts: 1 });
    assert.notEqual(digests[0], digests[1], "The two verified versions must have different bytes");
    await check("告诉我已有参考稿在哪里", ["[原有参考稿](./reference.pptx)"], { reviews: 0, restarts: 0 });
    await check("生成报告，如果无法核查请说明", [author("v5"), delivery],
      { deniesReview: true, blocked: true, reviews: 0, restarts: 1 });
    await check("生成并核查一份汇报稿", [author("bad-layout"), delivery, "已完成并交付。"],
      { blocked: true, reviews: 1, restarts: 2 });
    await check("有排版问题请自动修正并交付", [author("bad-layout"), delivery, author("fixed"), delivery], { reviews: 2, restarts: 2 });
    await check("核查结果必须对应当前版本", [author("no-receipt"), delivery], { blocked: true, reviews: 1, restarts: 1 });
    await check("取消核查", [author("cancel"), delivery], { cancelled: true, reviews: 1, restarts: 1 });
    await check("通过 Responses 生成 PPT", [author("responses"), delivery], { responses: true, reviews: 1, restarts: 1 });
    if (nativeTestFile) await check("交付真实 PowerPoint 并核查全稿", [author("native"), delivery],
      { native: true, reviews: 0, dispatches: 1, restarts: 1 });
    const missing = "[下载已完成的最终稿](./missing-report.pptx)";
    await check("制作并交付最终汇报，确认链接可以打开", [author("v7"), missing],
      { blocked: true, reviews: 0, dispatches: 1, restarts: 1 });
    console.log("PASS automatic final review, exact revision reuse, edited and repaired decks, existing references, denied or cancelled checks, failed receipts, missing outputs, Responses and journal recovery.");
  } finally {
    supplier.closeAllConnections();
    await new Promise<void>(resolve => supplier.close(() => resolve()));
  }
});
