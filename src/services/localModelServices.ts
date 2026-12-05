import path from "node:path";
import { lstat, readFile, realpath } from "node:fs/promises";
import dotenv from "dotenv";
import { isProjectTrusted } from "../config/globalState.js";
import { getCCAgentHome, getUserSettingsPath } from "../utils/paths.js";
import { readJsonSettingsFile, updateUserSettings } from "../utils/settings.js";
import { getPlatformAccountClient, getPlatformHome } from "../platform/account.js";
import { normalizeOllamaBaseURL } from "./ollama.js";
import { DEFAULT_MODEL } from "./api/providers/modelConfig.js";
import type { ModelProfile } from "./api/providers/profile.js";
import { configureAccountModelEnv, localServiceFields, readModelEnvOverrides } from "../platform/localServiceEditor.js";
import { resolveLocalVisionConnection, resolveLocalTtsConnection } from "./localVisionConnection.js";
import { localModelOptions } from "./localModelOptions.js";
import type { OfficialRole, OfficialServiceRoute } from "../platform/serviceState.js";

export const envMain = "env:main";
export const envVision = "env:vision";
type Env = Record<string, string>;
type Preferences = { envFile: string; previousModel?: string; previousDefaultModel?: string };
type Settings = { localModelServices?: Preferences; model?: string; defaultModel?: string; env?: Record<string, string> };
type Service = { id: string; label: string; protocol: string; model: string; ready: boolean; variables: string[]; detail: string; endpoint?: string; source?: "official" | "fallback"; routeId?: string };

const mainVariables = ["CCAGENT_MAIN_MODEL", "CCAGENT_MAIN_PROTOCOL", "CCAGENT_MAIN_BASE_URL", "CCAGENT_MAIN_API_KEY"];
const deepSeekVariables = ["DEEPSEEK_MODEL", "DEEPSEEK_PROTOCOL", "DEEPSEEK_BASE_URL", "DEEPSEEK_API_KEY"];
const otherMainVariables = ["OPENAI_MODEL", "OPENAI_BASE_URL", "OPENAI_API_KEY", "ANTHROPIC_MODEL", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_MODEL", "GEMINI_BASE_URL", "GEMINI_API_KEY"];
const mainLimits = ["CCAGENT_MAIN_MAX_TOKENS", "CCAGENT_MAIN_CONTEXT_WINDOW"] as const;
const visionVariables = ["QWEN_MODEL", "QWEN_PROTOCOL", "QWEN_BASE_URL", "QWEN_API_KEY", "DASHSCOPE_BASE_URL", "DASHSCOPE_API_KEY"];
const searchVariables = ["WEB_SEARCH_ADAPTER", "TAVILY_API_KEY", "bocha_API_KEY", "BOCHA_API_KEY", "WEB_SEARCH_API_KEY"];
const voiceVariables = ["QWEN_TTS_MODEL", "QWEN_TTS_VOICE", "QWEN_TTS_API_KEY", "DASHSCOPE_API_KEY", "QWEN_API_KEY", "DASHSCOPE_TTS_URL", "DASHSCOPE_BASE_URL", "QWEN_BASE_URL"];
const decisionVariables = ["JEV_MODEL", "OPENROUTER_API_KEY", "JEV_BASE_URL"];
const translateVariables = ["QWEN_LIVETRANSLATE_MODEL", "DASHSCOPE_API_KEY", "DASHSCOPE_WORKSPACE_ID"];
// Native auxiliary adapters already consume these variables. Override only those
// inputs in this account's worker, including clearing absent credentials.
const auxiliaryVariables = Array.from(new Set([...visionVariables, ...searchVariables, ...voiceVariables, ...decisionVariables, ...translateVariables]));
let active: { home: string; main?: ModelProfile; vision?: ModelProfile; previousMain?: string; voice: { endpoint: string; key?: string }; overrides: ReadonlySet<string> } | undefined;
let pendingRefresh: Promise<void> = Promise.resolve();
const before = new Map<string, string | undefined>();
let published: { revision: string; home: string; routes: OfficialServiceRoute[] } | undefined;

export function clearLocalModelRuntime(): void {
  for (const [key, value] of before) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  before.clear();
  active = undefined;
}

export function localModelRuntime() {
  return active?.home === getCCAgentHome() ? active : undefined;
}

export function effectiveModelHandle(handle: string): string {
  const local = localModelRuntime();
  if (local?.main && handle !== envVision) return envMain;
  if (local && handle === envMain) return local.previousMain ?? DEFAULT_MODEL;
  return handle;
}

export function hasLocalOverride(role: OfficialRole): boolean {
  return localModelRuntime()?.overrides.has(role) === true;
}

async function readSettings(strict = true): Promise<Settings> {
  const settings = await readJsonSettingsFile<Settings>(getUserSettingsPath());
  if (settings.parseError) {
    if (strict) throw new Error("请修复账户设置文件后重试。");
    return {};
  }
  return settings.raw ?? {};
}
function within(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}
function permittedLocation(file: string): boolean {
  const base = getPlatformHome();
  return !within(path.join(base, "accounts"), file) || within(getCCAgentHome(), file);
}
async function candidates(settings: Settings, cwd: string): Promise<string[]> {
  const result = [path.join(getCCAgentHome(), ".env")];
  // Shared desktop servers can host multiple signed-in accounts. Only an
  // account's own settings can opt that account into an external key file.
  const explicit = settings.env?.CCAGENT_ENV_FILE || (!process.env.CCAGENT_ACCOUNT_ID ? process.env.CCAGENT_ENV_FILE : undefined);
  if (explicit) result.unshift(path.resolve(settings.env?.CCAGENT_ENV_FILE ? getCCAgentHome() : cwd, explicit));
  // A previously chosen project must still be trusted. A browser path alone
  // never establishes authority to read a file or another account's settings.
  const workspaces = [cwd];
  const saved = settings.localModelServices?.envFile;
  if (saved && path.isAbsolute(saved) && path.basename(saved) === ".env") workspaces.push(path.dirname(saved));
  for (const workspace of new Set(workspaces)) {
    const file = path.join(workspace, ".env");
    if (permittedLocation(file) && !result.includes(file) && await isProjectTrusted(workspace)
        && await lstat(file).then(s => s.isFile(), () => false)) result.push(file);
  }
  return [...new Set(result)].filter(permittedLocation);
}

async function valuesAt(file: string): Promise<Env> {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw new Error("无法读取所选 .env。");
  });
  if (!stat) return {};
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) {
    throw new Error("请选择普通 .env 文件，大小须在 1 MB 以内。");
  }
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if ((await lstat(dir)).isSymbolicLink()) throw new Error(".env 所在目录不能通过符号链接跳转。");
  }
  const [canonical, base, own] = await Promise.all([file, getPlatformHome(), getCCAgentHome()].map(value => realpath(value)));
  if (within(path.join(base!, "accounts"), canonical!) && !within(own!, canonical!)) throw new Error("不能使用其他账户的模型配置。");
  const raw = dotenv.parse(await readFile(file));
  const values = file === path.join(getCCAgentHome(), ".env") ? raw : { ...raw, ...await readModelEnvOverrides(file, raw) };
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()]));
}

function profile(id: string, model: string, protocol: string, endpoint: string, key: string, env: Env): { profile?: ModelProfile; detail: string } {
  if (!model || !/^[\w.@~:/-]{1,200}$/.test(model) || Object.entries(env).some(([name, value]) => /key|token|secret|password/i.test(name) && model === value)) {
    return { detail: "请填写模型 ID。" };
  }
  if (!["openai-chat", "openai-responses", "anthropic", "gemini", "ollama"].includes(protocol)) return { detail: "请选择受支持的协议。" };
  try {
    const baseURL = protocol === "ollama" ? normalizeOllamaBaseURL(endpoint || undefined) : endpoint || (protocol === "anthropic" ? "https://api.anthropic.com" : "");
    const url = baseURL ? new URL(baseURL) : null;
    if (url && (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (key && baseURL.includes(key)))) return { detail: "服务地址须为不含凭据或查询参数的 HTTP(S) 地址。" };
    if (protocol === "ollama" && key) return { detail: "本地 Ollama 协议无需 API Key。有鉴权的服务请选择对应的对话协议。" };
    const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!key && protocol !== "ollama" && !loopback) return { detail: "请填写此服务自己的 API Key，或配置本机免鉴权的服务地址。" };
    return { profile: { id, model, environmentModel: true, protocol: protocol === "ollama" ? "openai-chat" : protocol as ModelProfile["protocol"],
      ...(baseURL ? { baseURL } : {}), ...(protocol === "ollama" ? { provider: "ollama" } : {}),
      ...(key ? { apiKey: key } : protocol === "anthropic" ? { apiKey: "not-required" } : {}) }, detail: "已识别配置，可在模型设置中测试连接。" };
  } catch { return { detail: "请检查服务地址。" }; }
}

function safeEndpoint(value: string | undefined, env: Env): string | undefined {
  const url = URL.parse(value || "");
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
  const endpoint = url.origin + url.pathname;
  if (Object.entries(env).some(([key, secret]) => /key|token|secret|password/i.test(key) && secret && endpoint.includes(secret))) return;
  return endpoint;
}

function describe(env: Env) {
  const generic = mainVariables.some(name => env[name]);
  // Keep provider credentials, default URL, and protocol in the same tuple.
  // No key is borrowed from a second provider, even if the chosen key is absent.
  const deepseek = { model: env.DEEPSEEK_MODEL || "deepseek-flash", protocol: env.DEEPSEEK_PROTOCOL || "openai-chat",
    base: env.DEEPSEEK_BASE_URL || "https://api.deepseek.com", key: env.DEEPSEEK_API_KEY };
  const providers = [
    ...(env.DEEPSEEK_MODEL || env.DEEPSEEK_API_KEY ? [deepseek] : []),
    { model: env.OPENAI_MODEL, protocol: "openai-chat", base: env.OPENAI_BASE_URL, key: env.OPENAI_API_KEY },
    { model: env.ANTHROPIC_MODEL, protocol: "anthropic", base: env.ANTHROPIC_BASE_URL, key: env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN },
    { model: env.GEMINI_MODEL, protocol: "gemini", base: env.GEMINI_BASE_URL, key: env.GEMINI_API_KEY },
  ].filter(option => !!option.model);
  const selected = generic ? { model: env.CCAGENT_MAIN_MODEL, protocol: env.CCAGENT_MAIN_PROTOCOL || "openai-chat",
    base: env.CCAGENT_MAIN_BASE_URL, key: env.CCAGENT_MAIN_API_KEY } : providers.find(option => option.key) ?? providers[0] ?? deepseek;
  const main = profile(envMain, selected.model || "", selected.protocol, selected.base || "", selected.key || "", env);
  if (main.profile) {
    if (!generic && selected.protocol === "anthropic" && selected.model === env.ANTHROPIC_MODEL && selected.key === env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY) {
      main.profile.anthropicBearer = true;
    }
    const [maxTokens, contextWindow] = mainLimits.map(name => env[name] ? Number(env[name]) : undefined);
    if ([maxTokens, contextWindow].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 1)) ||
        (maxTokens !== undefined && contextWindow !== undefined && maxTokens > contextWindow)) {
      main.profile = undefined;
      main.detail = "输出上限和上下文窗口须为正整数，输出上限不能超过上下文窗口。";
    } else {
      if (maxTokens) main.profile.maxTokens = maxTokens;
      if (contextWindow) main.profile.contextWindow = contextWindow;
    }
  }
  const { protocol: visionProtocol, base: visionBase, keyName: visionKey } = resolveLocalVisionConnection(env);
  const vision = profile(envVision, env.QWEN_MODEL || "", visionProtocol, visionBase, env[visionKey] || "", env);
  const tts = resolveLocalTtsConnection(env);
  const voice = { endpoint: tts.endpoint, key: env[tts.keyName] };
  const anthropicSearch = main.profile?.protocol === "anthropic" && (!main.profile.baseURL || new URL(main.profile.baseURL).hostname === "api.anthropic.com");
  const automaticSearch = env.TAVILY_API_KEY || env.WEB_SEARCH_API_KEY ? "tavily" : env.BOCHA_API_KEY || env.bocha_API_KEY ? "bocha" : anthropicSearch ? "anthropic" : "bing";
  const adapter = env.WEB_SEARCH_ADAPTER?.toLowerCase();
  const search = adapter && adapter !== "auto" ? adapter : automaticSearch;
  const readySearch = (search === "bing" && adapter === "bing") || (search === "tavily" && Boolean(env.TAVILY_API_KEY || env.WEB_SEARCH_API_KEY)) || (search === "bocha" && Boolean(env.BOCHA_API_KEY || env.bocha_API_KEY)) || (["api", "anthropic"].includes(search) && Boolean(anthropicSearch));
  const safeLabel = (value: string) => /^[\w.@~:/-]{1,200}$/.test(value) && !Object.entries(env).some(([k,v]) => /key|secret|token|password/i.test(k) && v === value) ? value : "";
  const services: Service[] = [
    { id: "main", label: "主对话与工具执行", protocol: safeLabel(selected.protocol), model: safeLabel(selected.model || ""), ready: !!main.profile, variables: [...mainVariables, ...mainLimits, ...deepSeekVariables, ...otherMainVariables], detail: main.detail },
    { id: "image", label: "读图与电脑截图理解", protocol: safeLabel(visionProtocol), model: vision.profile?.model || safeLabel(env.QWEN_MODEL || ""), ready: !!vision.profile, variables: visionVariables, detail: vision.profile ? "请使用支持图片输入的模型。" : vision.detail },
    { id: "decision", label: "工具审批与决策", protocol: "OpenRouter Decisions", model: safeLabel(env.JEV_MODEL && /^~?typesafe\/jev[-/]/i.test(env.JEV_MODEL) ? env.JEV_MODEL : "~typesafe/jev-latest"), ready: !!env.OPENROUTER_API_KEY, variables: decisionVariables, detail: "工具审批、搜索重排和 Workfriend 使用 Jev，功能开关仍生效。" },
    { id: "search", label: "网页搜索", protocol: "搜索适配器", model: safeLabel(search), ready: readySearch, variables: searchVariables, detail: "Tavily、博查需要对应 Key。Bing 网页搜索免 Key。" },
    { id: "voice", label: "语音合成", protocol: "DashScope HTTP TTS", model: safeLabel(env.QWEN_TTS_MODEL || "qwen-audio-3.1-tts-flash"), ready: !!voice.key, variables: voiceVariables, detail: "Workfriend 语音交付使用语音合成模型。" },
    { id: "liveTranslate", label: "实时语音翻译", protocol: "DashScope Realtime", model: safeLabel(env.QWEN_LIVETRANSLATE_MODEL || "qwen3.8-livetranslate-flash-realtime"), ready: !!env.DASHSCOPE_API_KEY, variables: translateVariables, detail: "供已安装的实时翻译技能使用，需要该服务的访问权限。" },
  ];
  const endpoints = [main.profile?.baseURL, vision.profile?.baseURL, env.JEV_BASE_URL || "https://openrouter.ai/api/alpha/decisions",
    search === "tavily" ? "https://api.tavily.com/search" : search === "bocha" ? "https://api.bochaai.com/v1/web-search" : undefined,
    voice.endpoint];
  endpoints.forEach((endpoint, index) => { services[index]!.endpoint = safeEndpoint(endpoint, env); });
  return { main: main.profile, vision: vision.profile, voice, services };
}

export async function localServicesView(cwd: string, requestedFile?: unknown) {
  const settings = await readSettings(), files = await candidates(settings, cwd);
  const saved = settings.localModelServices?.envFile;
  const existing = await Promise.all(files.map(file => lstat(file).then(s => s.isFile(), () => false)));
  const initial = requestedFile ?? (saved && files.includes(saved) ? saved : undefined) ?? files.find((_, index) => existing[index]) ?? files[0];
  if (typeof initial !== "string" || !files.includes(initial)) throw new Error("只能选择当前账户或已授权工作区的 .env 文件。");
  let selected = initial;
  let values: Env = {}, sourceError = "";
  try { values = await valuesAt(selected); } catch { sourceError = "无法安全读取此 .env，请检查文件或选择其他来源。"; }
  if (!requestedFile && !saved && !describe(values).services.some(service => service.ready)) {
    for (const [index, file] of files.entries()) {
      if (file === selected || !existing[index]) continue;
      const candidate = await valuesAt(file).catch(() => null);
      if (!candidate || !describe(candidate).services.some(service => service.ready)) continue;
      selected = file;
      values = candidate;
      sourceError = "";
      break;
    }
  }
  const { services } = describe(values);
  if (sourceError) { services[0]!.ready = false; services[0]!.detail = sourceError; }
  if (saved && !files.includes(saved) && !requestedFile) services[0]!.detail = "先前使用的 .env 已不可用。请重新选择并应用配置。";
  const localOverrides = services.filter(service => service.ready).map(service => service.id);
  const imageService: Service = { id: "imageGeneration", label: "图像生成与编辑", protocol: "", source: "official",
    model: "", ready: false, variables: [], detail: "使用账户的云端图像路由。" };
  let catalogRoutes: OfficialServiceRoute[] = [];
  const mainCloudRoute = settings.localModelServices?.previousModel ?? settings.localModelServices?.previousDefaultModel ?? settings.model ?? settings.defaultModel;
  let cloudRoutes: Partial<Record<string, OfficialServiceRoute>> = {};
  if (process.env.CCAGENT_ACCOUNT_ID) {
    const { readServiceBinding } = await import("../platform/serviceState.js");
    const binding = await readServiceBinding().catch(() => null);
    if (binding && binding.configuration.origin === (await getPlatformAccountClient()).origin) {
      const { designImageRoutes } = await import("./images/designImageProvider.js");
      catalogRoutes = published?.home === getCCAgentHome() && published.revision === binding.configuration.revision ? published.routes : binding.configuration.routes;
      const routes = designImageRoutes(catalogRoutes);
      const selected = routes.find(route => route.id === binding.configuration.roles.imageGeneration) ?? routes[0];
      if (selected) { imageService.protocol = "官方 KIE Images"; imageService.model = selected.name; imageService.routeId = selected.id; imageService.ready = true; }
      for (const role of ["main", "image", "decision", "search", "voice"] as const) {
        if (role !== "main" && !binding.configuration.auxiliaryEnabled) continue;
        const id = role === "main" && mainCloudRoute?.startsWith("ccagent:") ? mainCloudRoute.slice("ccagent:".length) : binding.configuration.roles[role];
        cloudRoutes[role] = binding.configuration.routes.find(route => route.id === id);
      }
    }
  }
  for (const service of services) {
    if (service.ready) continue;
    const route = cloudRoutes[service.id];
    service.source = "fallback";
    service.ready = Boolean(route);
    service.protocol = route?.protocol ?? "";
    service.model = route?.name ?? "";
    service.endpoint = undefined;
    if (route && !sourceError) service.detail = "此功能沿用账户的云端配置。";
  }
  services.push(imageService);
  const configuredVariables = [...new Set(Object.values(localServiceFields).flat().map(field => field.name))].filter(key => !!values[key]);
  return { enabled: Boolean(settings.localModelServices), activeFile: saved, envFile: selected, envFiles: files, services, localOverrides, mainHandle: envMain,
    writable: !sourceError && (selected === path.join(getCCAgentHome(), ".env") || existing[files.indexOf(selected)] === true),
    usesAccountOverrides: selected !== path.join(getCCAgentHome(), ".env"), fields: localServiceFields, configuredVariables, modelOptions: localModelOptions(catalogRoutes) };
}

export async function saveLocalServices(cwd: string, input: Record<string, unknown>) {
  const settings = await readSettings();
  if (input.op === "preview") return localServicesView(cwd, input.envFile);
  if (input.op === "refresh-catalog") {
    const { refreshOfficialImageCatalog } = await import("../platform/gatewayClient.js");
    const snapshot = await refreshOfficialImageCatalog();
    published = { home: getCCAgentHome(), revision: snapshot.configuration.revision, routes: snapshot.publishedRoutes };
    return localServicesView(cwd, input.envFile);
  }
  if (input.op === "select-image-route") {
    if (typeof input.id !== "string" || !input.id.trim()) throw new Error("请选择已开放的图像路由。");
    const { saveOfficialServices } = await import("../platform/gatewayClient.js");
    await saveOfficialServices({ selectImageRoute: input.id });
    return localServicesView(cwd, input.envFile);
  }
  if (input.op === "configure") {
    const current = await localServicesView(cwd, input.envFile);
    if (!current.writable) throw new Error("请先创建所选择的外部 .env 文件。");
    await configureAccountModelEnv({ envFile: current.envFile, values: input.values, baseValues: await valuesAt(current.envFile) });
    await refreshLocalModelRuntime(cwd);
    return localServicesView(cwd, input.envFile);
  }
  if (typeof input.enabled !== "boolean") throw new Error("请选择要使用的模型来源。");
  if (input.enabled) {
    const view = await localServicesView(cwd, input.envFile);
    if (!view.localOverrides.length) throw new Error("请在 .env 中配置至少一项模型地址或 API Key。");
    const pref: Preferences = settings.localModelServices ?? { envFile: view.envFile, previousModel: settings.model, previousDefaultModel: settings.defaultModel };
    await updateUserSettings({ localModelServices: { ...pref, envFile: view.envFile },
      ...(settings.model === envMain ? { model: pref.previousModel } : {}),
      ...(settings.defaultModel === envMain ? { defaultModel: pref.previousDefaultModel } : {}) });
  } else if (settings.localModelServices) {
    const previous = settings.localModelServices;
    await updateUserSettings({ localModelServices: undefined, ...(settings.model === envMain ? { model: previous.previousModel } : {}),
      ...(settings.defaultModel === envMain ? { defaultModel: previous.previousDefaultModel } : {}) });
  }
  await refreshLocalModelRuntime(cwd);
  return localServicesView(cwd);
}

export function refreshLocalModelRuntime(cwd: string): Promise<void> {
  // Apply snapshots in order when multiple requests share one worker.
  const refresh = pendingRefresh.then(() => loadLocalModelRuntime(cwd));
  pendingRefresh = refresh.catch(() => {});
  return refresh;
}

async function loadLocalModelRuntime(cwd: string): Promise<void> {
  const settings = await readSettings(false);
  if (!settings.localModelServices) { clearLocalModelRuntime(); return; }
  const file = settings.localModelServices.envFile;
  const allowed = (await candidates(settings, cwd)).includes(file);
  // Revocation or removal fails closed without disabling unrelated settings APIs.
  const values = allowed ? await valuesAt(file).catch(() => ({} as Env)) : {};
  const { main, vision, voice, services } = describe(values);
  clearLocalModelRuntime();
  for (const key of auxiliaryVariables) {
    // On Windows the two documented spellings of the Bocha key share a slot.
    if (process.platform === "win32" && key === "bocha_API_KEY") continue;
    before.set(key, process.env[key]);
    const value = key === "BOCHA_API_KEY" ? values[key] || values.bocha_API_KEY : values[key];
    if (value) process.env[key] = value; else delete process.env[key];
  }
  const previous = settings.localModelServices;
  active = { home: getCCAgentHome(), main, vision, voice, previousMain: previous.previousModel ?? previous.previousDefaultModel,
    overrides: new Set(services.filter(service => service.ready).map(service => service.id)) };
}
