import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { accountHome } from "../platform/account.js";
import { officialRole } from "../platform/gatewayClient.js";
import { loadEnv } from "../utils/loadEnv.js";
import { handleCustomization } from "../entrypoint/webCustomization.js";
import { loadProfiles, resolveProfile, resolveModelRole } from "../services/api/providers/profile.js";
import { resolveVisionProfile } from "../services/vision/analyzeImage.js";
import { createAdapter } from "../tools/webSearch/adapters.js";
import { envMain, envVision, saveLocalServices, localServicesView, localModelRuntime, clearLocalModelRuntime } from "../services/localModelServices.js";
import { updateUserSettings } from "../utils/settings.js";
import { getAnthropicClientForProfile, requestOutputTokens } from "../services/api/client.js";
import { prepareRequest } from "../services/api/providers/providerStream.js";
import { localModelOptions } from "../services/localModelOptions.js";
import type { OfficialServiceRoute } from "../platform/serviceState.js";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "ccagent-env-model-")));
const savedEnvironment = { ...process.env };
const cwd = path.join(root, "workspace");
const calls: { url: string; key?: string; model: string; apiKey?: string }[] = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ url: req.url!, key: req.headers.authorization, model: request.model, ...(req.headers["x-api-key"] ? { apiKey: String(req.headers["x-api-key"]) } : {}) });
  if (req.url === "/v1/messages") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "mock", type: "message", role: "assistant", model: request.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta: object, reason: string | null) => "data: " + JSON.stringify({
    id: "local-fixture", object: "chat.completion.chunk", model: request.model,
    choices: [{ index: 0, delta, finish_reason: reason }],
  }) + "\n\n";
  res.end(chunk({ role: "assistant", content: "OK" }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
});
try {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const account = accountHome(root, "alice"), otherAccount = accountHome(root, "bob");
  Object.assign(process.env, { CCAGENT_HOME: account, CCAGENT_ACCOUNT_ID: "alice", CCAGENT_PLATFORM_HOME: root,
    CCAGENT_ENV_FILE: path.join(otherAccount, ".env"), OPENROUTER_API_KEY: "other-account-key" });
  await Promise.all([account, otherAccount, cwd].map(dir => mkdir(dir, { recursive: true })));
  const file = path.join(account, ".env"), otherFile = path.join(otherAccount, ".env");
  await writeFile(otherFile, "DEEPSEEK_API_KEY=other-account-secret");
  await updateUserSettings({ model: "previous", defaultModel: "previousDefault" });
  const empty = await localServicesView(cwd);
  assert.deepEqual(empty.envFiles, [file]); assert.equal(empty.writable, true);
  await assert.rejects(saveLocalServices(cwd, { enabled: true, envFile: otherFile }), /只能选择/);
  await assert.rejects(saveLocalServices(cwd, { enabled: true }), /API Key/);
  await writeFile(file, [
    "CCAGENT_MAIN_PROTOCOL=openai-chat", "CCAGENT_MAIN_MODEL=fixture-test", "CCAGENT_MAIN_BASE_URL=" + base + "/v1",
    "CCAGENT_MAIN_API_KEY=local-fixture-secret", "QWEN_MODEL=vision-model", "QWEN_API_KEY=vision-fixture-secret",
    "WEB_SEARCH_ADAPTER=bocha", "bocha_API_KEY=search-fixture-secret",
  ].join("\n"));
  const context = { workspace: cwd, defaultModel: "previous" };
  const active = await handleCustomization("local-services", "POST", { enabled: true }, context);
  assert(!JSON.stringify(active).includes("fixture-secret"));
  assert.equal(process.env.OPENROUTER_API_KEY, undefined);
  assert.equal(await officialRole("search"), null); assert.equal((await createAdapter(envMain)).name, "bocha");
  assert.equal((await resolveProfile(envMain, cwd)).apiKey, "local-fixture-secret");
  assert.equal((await resolveProfile("ccagent:previous-route", cwd)).id, envMain);
  assert.equal((await resolveProfile("previous", cwd)).id, envMain);
  assert.deepEqual(Object.keys((await loadProfiles(cwd)).profiles), [envMain, envVision]);
  const activeView = await localServicesView(cwd);
  assert.equal(activeView.services.find(service => service.id === "main")?.endpoint, base + "/v1");
  assert.equal(activeView.services.find(service => service.id === "imageGeneration")?.source, "official");
  assert.equal(await resolveModelRole(["image"], cwd), envVision);
  assert.equal((await resolveVisionProfile(cwd))?.apiKey, "vision-fixture-secret");
  assert.equal((await loadProfiles(cwd)).defaultModel, envMain);
  assert.deepEqual(await handleCustomization("model-test", "POST", { id: envMain }, context), { ok: true, reply: "OK" });
  assert.deepEqual(calls, [{ url: "/v1/chat/completions", model: "fixture-test", key: "Bearer local-fixture-secret" }]);
  await writeFile(file, "CCAGENT_MAIN_PROTOCOL=ollama\nCCAGENT_MAIN_MODEL=qwen-local\nCCAGENT_MAIN_BASE_URL=" + base);
  await loadEnv();
  const ollama = await resolveProfile(envMain, cwd);
  assert.equal(ollama.baseURL, base + "/v1"); assert.equal(ollama.provider, "ollama"); assert.equal(ollama.apiKey, undefined);
  assert.equal(await resolveVisionProfile(cwd), null);
  assert.equal((await localServicesView(cwd)).services.find(service => service.id === "decision")?.ready, false);
  await writeFile(file, "DEEPSEEK_MODEL=deepseek-test\nDEEPSEEK_API_KEY=deepseek-fixture-secret");
  await loadEnv(); assert.equal((await resolveProfile(envMain)).apiKey, "deepseek-fixture-secret");
  await writeFile(file, ["ANTHROPIC_MODEL=test-messages", "ANTHROPIC_BASE_URL=" + base, "ANTHROPIC_AUTH_TOKEN=selected-bearer",
    "GEMINI_API_KEY=unrelated", "CCAGENT_MAIN_MAX_TOKENS=123", "CCAGENT_MAIN_CONTEXT_WINDOW=456"].join("\n"));
  await loadEnv();
  const messagesProfile = await resolveProfile(envMain);
  assert.equal(messagesProfile.contextWindow, 456); assert.equal(messagesProfile.maxTokens, 123);
  assert.equal(requestOutputTokens(messagesProfile, 1000), 123); assert.equal(requestOutputTokens(messagesProfile, 7), 7);
  await getAnthropicClientForProfile(messagesProfile).messages.create({ model: messagesProfile.model, max_tokens: 1, messages: [{ role: "user", content: "test" }] });
  assert.deepEqual(calls.at(-1), { url: "/v1/messages", key: "Bearer selected-bearer", model: "test-messages" });
  const request = { model: envMain, messages: [{ role: "user" as const, content: "test" }] };
  for (const [prefix, model, key, protocol, suffix] of [
    ["OPENAI", "fixture-openai", "openai-fixture", "openai-chat", "/chat/completions"],
    ["GEMINI", "fixture-gemini", "gemini-fixture", "gemini", "/models/fixture-gemini:streamGenerateContent?alt=sse"],
    ["CCAGENT_MAIN", "fixture-responses", "responses-fixture", "openai-responses", "/responses"],
  ] as const) {
    await writeFile(file, [prefix + "_MODEL=" + model, prefix + "_BASE_URL=" + base, prefix + "_API_KEY=" + key, prefix + "_PROTOCOL=" + protocol].join("\n"));
    await loadEnv();
    const activeProfile = await resolveProfile(envMain), next = prepareRequest(activeProfile, request);
    assert.equal(activeProfile.protocol, protocol); assert.equal(next.url, base + suffix);
    assert.equal(next.headers[protocol === "gemini" ? "x-goog-api-key" : "authorization"], protocol === "gemini" ? key : "Bearer " + key);
  }
  await writeFile(file, "OPENAI_MODEL=test\nOPENAI_API_KEY=openai-fixture\nCCAGENT_MAIN_MAX_TOKENS=999\nCCAGENT_MAIN_CONTEXT_WINDOW=123");
  await loadEnv();
  assert.equal((await localServicesView(cwd)).services[0]?.source, "fallback");
  assert.equal((await resolveProfile(envMain)).id, "previous", "An uncovered main model restores the preceding route");
  await saveLocalServices(cwd, { enabled: false }); assert.equal(localModelRuntime(), undefined);
  const state = JSON.parse(await readFile(path.join(account, "settings.json"), "utf8"));
  assert.equal(state.model, "previous"); assert.equal(state.defaultModel, "previousDefault");
  assert.equal(state.localModelServices, undefined); await assert.rejects(resolveProfile(envMain), /不可用/);
  const options = localModelOptions([
    { id: "chat-route", name: "账户主模型", upstreamModel: "upstream-v1", provider: "deepseek", service: "chat", protocol: "openai-chat",
      limits: { maxOutputTokens: 2000, contextWindow: 64000 } },
    { id: "mixed-up", name: "无效组合", upstreamModel: "bad", service: "vision", protocol: "dashscope-tts" },
    { id: "image-route", name: "已开放的生图", upstreamModel: "gpt-image-2-5-flare-text-to-image", provider: "kie", service: "image", protocol: "kie-images" },
  ] as OfficialServiceRoute[]);
  assert.deepEqual(options.main![0]?.values, { CCAGENT_MAIN_MODEL: "upstream-v1", CCAGENT_MAIN_BASE_URL: "https://api.deepseek.com", CCAGENT_MAIN_PROTOCOL: "openai-chat",
    CCAGENT_MAIN_MAX_TOKENS: "2000", CCAGENT_MAIN_CONTEXT_WINDOW: "64000" });
  assert(!Object.values(options).flat().some(item => item.id === "mixed-up"));
  assert.equal(options.imageGeneration!.length, 4); assert.equal(options.imageGeneration!.filter(item => !item.disabled).length, 1);
  assert.equal(options.imageGeneration![0]?.id, "image-route");
  // Existing application dotenv files stay read-only. A user can configure
  // missing auxiliary roles in an account-owned overlay without copying keys.
  const canonical = path.join(cwd, "app.env"), original = "OPENAI_MODEL=from-existing\nOPENAI_API_KEY=saved-fixture\n";
  await writeFile(canonical, original); await updateUserSettings({ env: { CCAGENT_ENV_FILE: canonical } });
  const overlay = { op: "configure", envFile: canonical, values: { QWEN_MODEL: "new-vision", QWEN_API_KEY: "overlay-secret" } };
  const view = await saveLocalServices(cwd, overlay);
  assert(view.usesAccountOverrides && view.services.find(s => s.id === "image")?.ready);
  assert(!JSON.stringify(view).includes("overlay-secret")); assert.equal(await readFile(canonical, "utf8"), original);
  await saveLocalServices(cwd, { enabled: true, envFile: canonical });
  assert.equal((await resolveProfile(envMain)).apiKey, "saved-fixture");
  assert.equal((await resolveVisionProfile(cwd))?.apiKey, "overlay-secret");
  await saveLocalServices(cwd, { enabled: false });
  for (const [protocol, apiKey, expectedBase] of [
    ["ollama", "", "http://127.0.0.1:11434/v1"],
    ["gemini", "gemini-vision", "https://generativelanguage.googleapis.com/v1beta"],
    ["anthropic", "anthropic-vision", "https://api.anthropic.com"],
    ["openai-chat", "", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
  ]) {
    await writeFile(file, ["OPENAI_MODEL=main", "OPENAI_API_KEY=main-key", "DASHSCOPE_API_KEY=shared-tts-only", "QWEN_MODEL=vision",
      "QWEN_PROTOCOL=" + protocol, "QWEN_API_KEY=" + apiKey].join("\n"));
    await saveLocalServices(cwd, { enabled: true, envFile: file });
    const vision = await resolveVisionProfile(cwd);
    assert.equal(vision?.baseURL, expectedBase);
    assert.equal(vision?.apiKey, apiKey || (protocol === "openai-chat" ? "shared-tts-only" : undefined));
    assert.equal(localModelRuntime()?.voice.key, "shared-tts-only");
    await saveLocalServices(cwd, { enabled: false });
  }
  await writeFile(file, "OPENAI_MODEL=main\nOPENAI_API_KEY=main-key\nQWEN_MODEL=vision\nQWEN_BASE_URL=https://third-party.example/v1\nDASHSCOPE_API_KEY=private-tts-only");
  await saveLocalServices(cwd, { enabled: true, envFile: file });
  assert.equal(await resolveVisionProfile(cwd), null); assert.equal(localModelRuntime()?.voice.key, "private-tts-only");
  console.log("Local model configuration, scoped credentials, role dispatch and real HTTP model call passed.");
} finally {
  clearLocalModelRuntime();
  for (const key of Object.keys(process.env)) if (!(key in savedEnvironment)) delete process.env[key];
  Object.assign(process.env, savedEnvironment);
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
}
