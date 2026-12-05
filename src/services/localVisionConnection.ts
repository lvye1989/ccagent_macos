type Env = Record<string, string>;
const dashScope = "https://dashscope.aliyuncs.com";
function origin(value?: string): string | undefined {
  try { return value ? new URL(value).origin : undefined; } catch { return undefined; }
}
function acceptsDashScopeKey(base: string, env: Env): boolean {
  const target = origin(base);
  if (!target) return false;
  const url = new URL(target);
  return target === origin(env.DASHSCOPE_BASE_URL) || (url.protocol === "https:" && !url.port &&
    (/^dashscope(?:-[a-z0-9-]+)?\.aliyuncs\.com$/.test(url.hostname) || url.hostname.endsWith(".maas.aliyuncs.com")));
}

export function resolveLocalVisionConnection(env: Env) {
  const protocol = env.QWEN_PROTOCOL || "openai-chat";
  const compatible = protocol === "openai-chat" || protocol === "openai-responses";
  const base = env.QWEN_BASE_URL || (compatible ? env.DASHSCOPE_BASE_URL || dashScope + "/compatible-mode/v1"
    : protocol === "ollama" ? "http://127.0.0.1:11434" : protocol === "gemini" ? "https://generativelanguage.googleapis.com/v1beta"
    : protocol === "anthropic" ? "https://api.anthropic.com" : "");
  const keyName = !env.QWEN_API_KEY && compatible && acceptsDashScopeKey(base, env) ? "DASHSCOPE_API_KEY" : "QWEN_API_KEY";
  return { protocol, base, keyName };
}

export function resolveLocalTtsConnection(env: Env) {
  const vision = resolveLocalVisionConnection(env);
  const base = env.DASHSCOPE_BASE_URL || (acceptsDashScopeKey(vision.base, env) ? vision.base : dashScope);
  const endpoint = env.DASHSCOPE_TTS_URL || (origin(base) || dashScope) + "/api/v1/services/audio/tts/SpeechSynthesizer";
  let keyName = "QWEN_TTS_API_KEY";
  if (!env.QWEN_TTS_API_KEY && acceptsDashScopeKey(endpoint, env)) {
    if (env.DASHSCOPE_API_KEY) keyName = "DASHSCOPE_API_KEY";
    else if (origin(vision.base) === origin(endpoint) && vision.keyName === "QWEN_API_KEY") keyName = "QWEN_API_KEY";
    else keyName = "DASHSCOPE_API_KEY";
  }
  return { endpoint, keyName };
}
