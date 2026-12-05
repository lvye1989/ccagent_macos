import type { OfficialServiceRoute } from "../platform/serviceState.js";
import { kieImageModels } from "../platform/kieImageModels.js";

export interface LocalModelOption {
  id: string; name: string; provider: string; model: string; protocol: string;
  source: "catalog" | "preset"; values: Record<string, string>; disabled?: boolean; requiresEndpoint?: boolean;
}
type CatalogEntry = Pick<OfficialServiceRoute, "id" | "name" | "provider" | "service" | "protocol" | "upstreamModel"> & Partial<Pick<OfficialServiceRoute, "limits">>;
const directBases: Record<string, string> = {
  deepseek: "https://api.deepseek.com", qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1", dashscope: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  openai: "https://api.openai.com/v1", openrouter: "https://openrouter.ai/api/v1",
};
const builtins: CatalogEntry[] = [
  { service: "chat", id: "deepseek-flash", name: "DeepSeek Flash", protocol: "openai-chat", provider: "deepseek", upstreamModel: "deepseek-flash" },
  { service: "chat", id: "qwen-plus", name: "Qwen Plus", protocol: "openai-chat", provider: "qwen", upstreamModel: "qwen-plus" },
  { service: "vision", id: "qwen-omni", name: "Qwen Omni", protocol: "openai-chat", provider: "qwen", upstreamModel: "qwen3.8-omni-flash" },
  { service: "decision", id: "jev", name: "Jev Decisions", protocol: "jev-decisions", provider: "openrouter", upstreamModel: "~typesafe/jev-latest" },
  { service: "search", id: "tavily", name: "Tavily", protocol: "tavily", provider: "tavily", upstreamModel: "tavily-search" },
  { service: "search", id: "bocha", name: "博查", protocol: "bocha", provider: "bocha", upstreamModel: "bocha-search" },
  { service: "voice", id: "qwen-tts", name: "Qwen TTS", protocol: "dashscope-tts", provider: "qwen", upstreamModel: "qwen-audio-3.1-tts-flash" },
  ...kieImageModels.map(([upstreamModel, name]) => ({ id: upstreamModel, name, service: "image" as const, protocol: "kie-images" as const, provider: "kie", upstreamModel })),
];

export function localModelOptions(routes: OfficialServiceRoute[]): Record<string, LocalModelOption[]> {
  const options: Record<string, LocalModelOption[]> = { main: [], image: [], decision: [], search: [], voice: [], liveTranslate: [], imageGeneration: [] };
  function add(route: CatalogEntry, source: LocalModelOption["source"]) {
    const model = route.upstreamModel, provider = route.provider ?? "", { protocol, service } = route;
    if (!model) return;
    const base = Object.hasOwn(directBases, provider) ? directBases[provider] : undefined;
    let role: string, values: Record<string, string>, requiresEndpoint = false;
    if ((protocol === "openai-chat" || protocol === "openai-responses") && (service === "chat" || service === "vision")) {
      role = service === "chat" ? "main" : "image";
      const prefix = service === "chat" ? "CCAGENT_MAIN" : "QWEN";
      values = { [prefix + "_MODEL"]: model, [prefix + "_PROTOCOL"]: protocol, [prefix + "_BASE_URL"]: base || "" };
      if (role === "main" && route.limits) {
        values.CCAGENT_MAIN_MAX_TOKENS = String(route.limits.maxOutputTokens);
        values.CCAGENT_MAIN_CONTEXT_WINDOW = String(route.limits.contextWindow);
      }
      requiresEndpoint = !base;
    } else if (service === "decision" && protocol === "jev-decisions" && /^~?typesafe\/jev[-/]/i.test(model)) {
      role = "decision"; values = { JEV_MODEL: model, JEV_BASE_URL: "https://openrouter.ai/api/alpha/decisions" };
    } else if (service === "search" && (protocol === "tavily" || protocol === "bocha")) {
      role = "search"; values = { WEB_SEARCH_ADAPTER: protocol };
    } else if (service === "voice" && protocol === "dashscope-tts") {
      role = "voice"; values = { QWEN_TTS_MODEL: model, DASHSCOPE_TTS_URL: "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer" };
    } else if (service === "image" && protocol === "kie-images" && kieImageModels.some(([id]) => id === model)) {
      role = "imageGeneration"; values = {};
    } else return;
    const target = options[role]!;
    if (source === "preset" && target.some(row => row.model === model && (role === "imageGeneration" || row.provider === provider) && row.protocol === protocol)) return;
    target.push({ id: source === "catalog" ? route.id : "preset:" + route.id, name: route.name, provider, model, protocol, source, values,
      ...(requiresEndpoint ? { requiresEndpoint } : {}), ...(role === "imageGeneration" && source === "preset" ? { disabled: true } : {}) });
  }
  for (const route of routes) add(route, "catalog");
  for (const route of builtins) add(route, "preset");
  options.search!.push({ id: "preset:bing", name: "Bing 网页搜索", provider: "bing", model: "bing", protocol: "bing", source: "preset", values: { WEB_SEARCH_ADAPTER: "bing" } });
  options.liveTranslate!.push({ id: "preset:live-translate", name: "Qwen 实时翻译", provider: "qwen", model: "qwen3.8-livetranslate-flash-realtime", protocol: "DashScope Realtime", source: "preset",
    values: { QWEN_LIVETRANSLATE_MODEL: "qwen3.8-livetranslate-flash-realtime" } });
  return options;
}
