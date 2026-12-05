import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { withFileTransaction, writeJsonAtomically } from "../utils/fileTransaction.js";
import { mergeEnv } from "../utils/mergeEnv.js";
import { getCCAgentHome, getCCAgentPath } from "../utils/paths.js";
import { resolveLocalVisionConnection, resolveLocalTtsConnection } from "../services/localVisionConnection.js";

export interface LocalServiceField {
  name: string;
  label: string;
  type: "text" | "url" | "password" | "select" | "number";
  options?: string[];
  placeholder?: string;
}

const protocols = ["openai-chat", "openai-responses", "anthropic", "gemini", "ollama"];
export const localServiceFields: Record<string, LocalServiceField[]> = {
  main: [
    { name: "CCAGENT_MAIN_PROTOCOL", label: "主模型协议", type: "select", options: protocols },
    { name: "CCAGENT_MAIN_MODEL", label: "主模型 ID", type: "text" },
    { name: "CCAGENT_MAIN_BASE_URL", label: "主模型 API 地址", type: "url" },
    { name: "CCAGENT_MAIN_API_KEY", label: "主模型 API Key", type: "password" },
    { name: "CCAGENT_MAIN_MAX_TOKENS", label: "单次最大输出（token）", type: "number" },
    { name: "CCAGENT_MAIN_CONTEXT_WINDOW", label: "上下文窗口（token）", type: "number" },
    { name: "DEEPSEEK_PROTOCOL", label: "DeepSeek 协议（沿用已有配置）", type: "select", options: ["openai-chat", "openai-responses"] },
    { name: "DEEPSEEK_MODEL", label: "DeepSeek 模型 ID", type: "text" },
    { name: "DEEPSEEK_BASE_URL", label: "DeepSeek API 地址", type: "url" },
    { name: "DEEPSEEK_API_KEY", label: "DeepSeek API Key", type: "password" },
    { name: "OPENAI_MODEL", label: "OpenAI 模型 ID", type: "text" },
    { name: "OPENAI_BASE_URL", label: "OpenAI API 地址", type: "url" },
    { name: "OPENAI_API_KEY", label: "OpenAI API Key", type: "password" },
    { name: "ANTHROPIC_MODEL", label: "Anthropic 模型 ID", type: "text" },
    { name: "ANTHROPIC_BASE_URL", label: "Anthropic API 地址", type: "url" },
    { name: "ANTHROPIC_API_KEY", label: "Anthropic API Key", type: "password" },
    { name: "ANTHROPIC_AUTH_TOKEN", label: "Anthropic Bearer Token", type: "password" },
    { name: "GEMINI_MODEL", label: "Gemini 模型 ID", type: "text" },
    { name: "GEMINI_BASE_URL", label: "Gemini API 地址", type: "url" },
    { name: "GEMINI_API_KEY", label: "Gemini API Key", type: "password" },
  ],
  image: [
    { name: "QWEN_PROTOCOL", label: "视觉模型协议", type: "select", options: protocols },
    { name: "QWEN_MODEL", label: "支持图片输入的模型 ID", type: "text" },
    { name: "QWEN_BASE_URL", label: "视觉模型 API 地址", type: "url" },
    { name: "QWEN_API_KEY", label: "视觉模型 API Key", type: "password" },
    { name: "DASHSCOPE_BASE_URL", label: "DashScope 共享 API 地址", type: "url" },
    { name: "DASHSCOPE_API_KEY", label: "DashScope 共享 API Key", type: "password" },
  ],
  decision: [
    { name: "JEV_MODEL", label: "Jev 决策模型 ID", type: "text", placeholder: "~typesafe/jev-latest" },
    { name: "OPENROUTER_API_KEY", label: "OpenRouter API Key", type: "password" },
    { name: "JEV_BASE_URL", label: "OpenRouter Decisions 接口地址", type: "url" },
  ],
  search: [
    { name: "WEB_SEARCH_ADAPTER", label: "联网搜索服务", type: "select", options: ["tavily", "bocha", "bing", "api"] },
    { name: "TAVILY_API_KEY", label: "Tavily API Key", type: "password" },
    { name: "bocha_API_KEY", label: "博查 API Key", type: "password" },
  ],
  voice: [
    { name: "QWEN_TTS_MODEL", label: "DashScope 语音合成模型 ID", type: "text" },
    { name: "QWEN_TTS_VOICE", label: "音色 ID", type: "text" },
    { name: "DASHSCOPE_API_KEY", label: "DashScope 共享 API Key", type: "password" },
    { name: "DASHSCOPE_TTS_URL", label: "语音合成接口地址", type: "url" },
    { name: "QWEN_TTS_API_KEY", label: "语音合成专用 API Key", type: "password" },
  ],
  liveTranslate: [
    { name: "QWEN_LIVETRANSLATE_MODEL", label: "实时语音翻译模型 ID", type: "text" },
    { name: "DASHSCOPE_API_KEY", label: "DashScope 共享 API Key", type: "password" },
    { name: "DASHSCOPE_WORKSPACE_ID", label: "DashScope 业务空间 ID", type: "text" },
  ],
};
const fields = new Map(Object.values(localServiceFields).flat().map(field => [field.name, field]));
const maxFileBytes = 1024 * 1024;
type Values = Record<string, string>;

function validateValues(input: unknown): Values {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("请提交需要更新的字段。");
  const updates: Values = {};
  for (const [name, raw] of Object.entries(input)) {
    const field = fields.get(name);
    if (!field) throw new Error("含有未开放的环境变量。");
    if (raw === null) { updates[name] = ""; continue; }
    if (typeof raw !== "string" || /[\x00-\x1f\x7f]/u.test(raw) || raw.length > 8192) throw new Error("字段值应为单行文本。");
    const value = raw.trim();
    if (!value) continue;
    if (field.options && !field.options.includes(value)) throw new Error(`请选择受支持的${field.label}。`);
    if (field.type === "number" && (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value)))) throw new Error(`${field.label}须为正整数。`);
    if (field.type === "text" && !/^[\w.@~:/-]{1,200}$/u.test(value)) throw new Error(`请填写有效的${field.label}。`);
    if (name === "JEV_MODEL" && !/^~?typesafe\/jev[-/]/i.test(value)) throw new Error("请使用 OpenRouter Jev 模型 ID。");
    if (field.type === "url") {
      const url = URL.parse(value);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("API 地址须为不含凭据和查询参数的 HTTP(S) 地址。");
      if (name === "JEV_BASE_URL" && (url.protocol !== "https:" || !(url.hostname === "openrouter.ai" || url.hostname.endsWith(".openrouter.ai")))) throw new Error("Jev 接口须使用 OpenRouter 的 HTTPS 地址。");
    }
    updates[name] = value;
  }
  if (!Object.keys(updates).length) throw new Error("请先填写需要更新的字段。");
  return updates;
}

// When a shared key is already present, switching endpoint origins requires
// explicitly entering the key for the new destination in this request.
function credentialDestinations(env: Values) {
  const defaultUrl = (protocol: string) => protocol === "anthropic" ? "https://api.anthropic.com" : protocol === "gemini" ? "https://generativelanguage.googleapis.com" : protocol === "ollama" ? "http://127.0.0.1:11434" : "https://api.openai.com";
  const vision = resolveLocalVisionConnection(env), tts = resolveLocalTtsConnection(env);
  return [
    [env.CCAGENT_MAIN_BASE_URL || defaultUrl(env.CCAGENT_MAIN_PROTOCOL || ""), "CCAGENT_MAIN_API_KEY"],
    [env.DEEPSEEK_BASE_URL || "https://api.deepseek.com", "DEEPSEEK_API_KEY"],
    [env.OPENAI_BASE_URL || "https://api.openai.com", "OPENAI_API_KEY"],
    [env.ANTHROPIC_BASE_URL || "https://api.anthropic.com", "ANTHROPIC_API_KEY"],
    [env.ANTHROPIC_BASE_URL || "https://api.anthropic.com", "ANTHROPIC_AUTH_TOKEN"],
    [env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com", "GEMINI_API_KEY"],
    [vision.base, vision.keyName], [tts.endpoint, tts.keyName],
    [env.JEV_BASE_URL || "https://openrouter.ai", "OPENROUTER_API_KEY"],
  ] as const;
}

function validateMerged(current: Values, updates: Values): Values {
  const next = { ...current, ...updates };
  if (next.CCAGENT_MAIN_MAX_TOKENS && next.CCAGENT_MAIN_CONTEXT_WINDOW && Number(next.CCAGENT_MAIN_MAX_TOKENS) > Number(next.CCAGENT_MAIN_CONTEXT_WINDOW)) {
    throw new Error("单次最大输出不能超过上下文窗口。");
  }
  const before = credentialDestinations(current);
  for (const [index, [endpoint, key]] of credentialDestinations(next).entries()) {
    if (next[key] && !updates[key] && URL.parse(before[index]![0])?.origin !== URL.parse(endpoint)?.origin) {
      throw new Error(`服务地址将变更，请同时填写新服务的 ${key}，或清除此项。`);
    }
  }
  return next;
}
async function privateText(file: string): Promise<string> {
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
  if (info && (!info.isFile() || info.nlink !== 1 || info.size > maxFileBytes)) throw new Error("模型配置必须是 1 MB 以内的普通文件。");
  return info ? readFile(file, "utf8") : "";
}
async function overrideFile(source: string, create: boolean): Promise<string | undefined> {
  const dir = getCCAgentPath("local-service-overrides");
  if (create) await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  const actual = await realpath(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT" && !create) return undefined; throw error; });
  if (!actual) return undefined;
  if (path.relative(path.join(await realpath(getCCAgentHome()), path.basename(dir)), actual) !== "") throw new Error("账户模型配置目录无效。");
  const id = createHash("sha256").update(process.platform === "win32" ? source.toLowerCase() : source).digest("hex");
  return path.join(dir, id + ".json");
}
async function readOverrides(file: string): Promise<Values> {
  const contents = await privateText(file);
  if (!contents) return {};
  let saved;
  try { saved = JSON.parse(contents); }
  catch { throw new Error("账户中的模型补充配置无效。"); }
  if (!saved || Array.isArray(saved) || typeof saved !== "object" || Object.entries(saved).some(([name, val]) => !fields.has(name) || typeof val !== "string")) {
    throw new Error("账户中的模型补充配置无效。");
  }
  return saved;
}
export async function readModelEnvOverrides(source: string, raw?: Values): Promise<Values> {
  if (source === getCCAgentPath(".env")) return {};
  const file = await overrideFile(source, false);
  const overrides = file ? await readOverrides(file) : {};
  if (!raw || !Object.keys(overrides).length) return overrides;
  // A source can acquire new keys or change suppliers after the user saved an
  // override. Inherit its credential only for an origin authorized by the source.
  const allowed = credentialDestinations(raw);
  for (const [target, key] of credentialDestinations({ ...raw, ...overrides })) {
    if (raw[key] && !Object.hasOwn(overrides, key) && !allowed.some(([url, name]) => name === key && URL.parse(url)?.origin === URL.parse(target)?.origin)) {
      overrides[key] = "";
    }
  }
  return overrides;
}

// Bind an account-only credential to the endpoint selected when it was entered.
// A later edit to a shared project file must not redirect that private key.
const endpointFieldsForKey: Record<string, string[]> = {
  CCAGENT_MAIN_API_KEY: ["CCAGENT_MAIN_BASE_URL", "CCAGENT_MAIN_PROTOCOL"],
  DEEPSEEK_API_KEY: ["DEEPSEEK_BASE_URL", "DEEPSEEK_PROTOCOL"],
  OPENAI_API_KEY: ["OPENAI_BASE_URL"],
  ANTHROPIC_API_KEY: ["ANTHROPIC_BASE_URL"], ANTHROPIC_AUTH_TOKEN: ["ANTHROPIC_BASE_URL"],
  GEMINI_API_KEY: ["GEMINI_BASE_URL"], OPENROUTER_API_KEY: ["JEV_BASE_URL"],
  QWEN_API_KEY: ["QWEN_BASE_URL", "QWEN_PROTOCOL", "DASHSCOPE_BASE_URL", "DASHSCOPE_TTS_URL"],
  DASHSCOPE_API_KEY: ["QWEN_BASE_URL", "QWEN_PROTOCOL", "DASHSCOPE_BASE_URL", "DASHSCOPE_TTS_URL"],
  QWEN_TTS_API_KEY: ["DASHSCOPE_BASE_URL", "DASHSCOPE_TTS_URL", "QWEN_BASE_URL", "QWEN_PROTOCOL"],
};

/** For external files the caller supplies the server-validated source and its parsed base values. */
export async function configureAccountModelEnv(input: { envFile?: unknown; values?: unknown; baseValues?: Values }): Promise<void> {
  const file = getCCAgentPath(".env");
  if (typeof input.envFile !== "string" || !path.isAbsolute(input.envFile) || !(await lstat(getCCAgentHome())).isDirectory()) throw new Error("账户或来源目录无效。");
  const updates = validateValues(input.values);
  if (input.envFile !== file) {
    if (!input.baseValues) throw new Error("请选择当前账户允许的来源文件。");
    const target = (await overrideFile(input.envFile, true))!;
    await withFileTransaction(target, async () => {
      const previous = await readOverrides(target);
      const merged = validateMerged({ ...input.baseValues, ...previous }, updates);
      const next = { ...previous, ...updates };
      for (const [key, names] of Object.entries(endpointFieldsForKey)) {
        if (updates[key]) for (const name of names) next[name] = merged[name] ?? "";
      }
      await writeJsonAtomically(target, next);
    });
    return;
  }
  await withFileTransaction(file, async () => {
    const previous = await privateText(file);
    const current = dotenv.parse(previous), next = validateMerged(current, updates);
    const text = mergeEnv(previous, updates);
    const verified = dotenv.parse(text);
    if (Buffer.byteLength(text) > maxFileBytes || Object.keys(verified).length !== Object.keys(next).length || Object.entries(next).some(([name, value]) => verified[name] !== value)) {
      throw new Error("无法完整保留当前文件的字段，请在本机直接编辑该 .env。");
    }
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, text, { flag: "wx", mode: 0o600 });
      if (await privateText(file) !== previous) throw new Error("模型配置已被修改，请重新读取后保存。");
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
  });
}
