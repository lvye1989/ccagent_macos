import type { ContentBlock, Usage } from "../../types/message.js";
import type { StreamResult } from "./streaming.js";

/** A length-limited turn has no executable calls, even if an earlier call
 * happens to contain valid JSON. Keep its text and usage for continuation. */
export function assembleStreamResult(content: ContentBlock[], usage: Usage, stopReason: string): StreamResult {
  const kept = stopReason === "max_tokens" ? content.filter(block => block.type !== "tool_use") : content;
  return {
    assistantMessage: { role: "assistant", content: kept },
    usage,
    stopReason,
    ...(kept.length < content.length ? { discardedToolCalls: true } : {}),
  };
}
