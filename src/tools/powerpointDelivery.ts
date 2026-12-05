import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { marked } from "marked";
import { fileHash } from "../services/powerpoint/review.js";
import { taskScratchScope } from "../utils/paths.js";
import type { TaskScratch } from "../utils/toolTemp.js";
import { resolveInputFile } from "./documentConversionRuntime.js";
import { ensureRealPathInsideAllowedRoots } from "./pathUtils.js";

// Only a successful final native review can issue a receipt for the exact delivered bytes.
// Scope it to the task so an unrelated chat can't satisfy another chat's delivery check.
const reviews = new WeakMap<TaskScratch, Map<string, string | undefined>>();

export function recordPresentationReview(source: string, reviewedVersion?: string): void {
  const scratch = taskScratchScope.getStore();
  if (!scratch) return;
  let files = reviews.get(scratch);
  if (!files) reviews.set(scratch, files = new Map());
  files.set(source, reviewedVersion);
}

export async function unverifiedPresentationLinks(
  text: string, cwd: string, startedAt: number, pending: ReadonlySet<string>, wrotePresentation: boolean, signal?: AbortSignal,
): Promise<{ source: string; version: string }[]> {
  const scratch = taskScratchScope.getStore();
  if (!pending.size && !/\.pptx\b/i.test(text)) return [];
  const links = new Set(pending);
  const declaredOutputs = new Set<string>();
  marked.walkTokens(marked.lexer(text), token => {
    if (token.type !== "link") return;
    try {
      const target = /^file:/i.test(token.href) ? fileURLToPath(token.href) : decodeURIComponent(token.href);
      if (path.extname(target).toLowerCase() === ".pptx" && !/^(?:\w+:\/\/|[\\/]{2})/.test(target)) {
        links.add(target);
        // An overwrite/copy can preserve both Windows timestamps. A delivered file then still needs a receipt.
        if (!/参考|来源|模板|\b(?:reference|source|template)\b/i.test(token.text) &&
            (wrotePresentation || /已交付|交付文件|最终稿|定稿|\b(?:delivered|deliverable|final (?:deck|presentation))\b/i.test(text))) declaredOutputs.add(target);
      }
    } catch { /* Remote or malformed URLs are not local delivery candidates. */ }
  });
  const receipts = scratch && reviews.get(scratch);
  const missing = new Map<string, { source: string; version: string }>();
  for (const link of links) {
    // Existing reference material can be linked in an answer without becoming a new deliverable.
    const source = await resolveInputFile(link, cwd, [".pptx"], "source_path").catch(() => undefined);
    if (!source) {
      const local = path.resolve(cwd, link);
      const relative = path.relative(cwd, local);
      if (pending.has(link) || (relative && !path.isAbsolute(relative) && relative !== ".." &&
          !relative.startsWith(".." + path.sep) && await ensureRealPathInsideAllowedRoots(local, cwd).then(() => true, () => false))) {
        missing.set(local, { source: local, version: "unavailable" });
      }
      continue;
    }
    const info = await stat(source);
    if (!pending.has(link) && !declaredOutputs.has(link) && !receipts?.has(source) && Math.max(info.mtimeMs, info.birthtimeMs) < startedAt) continue;
    const version = await fileHash(source, signal);
    if (receipts?.get(source) !== version) missing.set(source, { source, version });
  }
  return [...missing.values()];
}
