import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { composeDeck, composeSchema, inspectPresentation, maxSourceBytes } from "../services/powerpoint/compose.js";
import { fileHash } from "../services/powerpoint/review.js";
import { assertApplicationProtection } from "../permissions/applicationProtection.js";
import { commitOutput, resolveInputFile, resolveOutputFile } from "./documentConversionRuntime.js";
import type { Tool } from "./Tool.js";

async function sourceFile(name: string, cwd: string, signal?: AbortSignal) {
  const file = await resolveInputFile(name, cwd, [".pptx"], "source_path");
  if ((await stat(file)).size > maxSourceBytes) throw new Error("Source exceeds 96 MB.");
  const bytes = await readFile(file, { signal });
  return { file, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export const inspectPowerPointTool: Tool = {
  name: "InspectPowerPoint",
  description: "Read slide titles, theme colors and font, page count and source_sha256 without opening PowerPoint. Omit source_path to discover workspace decks (a single candidate is inspected directly). Optionally request exact slide text on up to 6 specific pages.",
  inputSchema: { type: "object", additionalProperties: false, properties: {
    source_path: { type: "string" }, pages: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 6 },
  } },
  isReadOnly: () => true, isEnabled: () => true,
  async call(input, context) {
    try {
      const { source_path, pages } = z.object({ source_path: z.string().min(1).optional(), pages: z.array(z.number().int().positive()).max(6).default([]) }).strict().parse(input);
      let name = source_path;
      if (!name) {
        const entries = await readdir(context.cwd, { withFileTypes: true });
        const decks = entries.filter(entry => entry.isFile() && !entry.name.startsWith("~$") && /\.pptx$/i.test(entry.name)).map(entry => entry.name).sort();
        if (decks.length !== 1) return { content: JSON.stringify({ decks: decks.slice(0, 50), total: decks.length }) };
        name = decks[0]!;
      }
      const source = await sourceFile(name, context.cwd, context.abortSignal);
      const result = inspectPresentation(source.bytes, pages);
      return { content: JSON.stringify({ source_path: source.file, source_sha256: source.sha256, page_count: result.slides.length, ...result,
        authoring: {
          next_tool: "ComposePowerPoint",
          guidance: "The SHA above identifies the file just read and theme describes its colors and font. If this is the requested source for an ordinary expansion, pass source_path and source_sha256 above, the desired output_path, and all new slides [{after_page, title, items:[{text}]}] together in your next ComposePowerPoint call. The renderer preserves existing slides and applies the source theme. Choose a custom workflow for a requested chart, graphic, or design these layouts cannot express.",
        },
      }) };
    } catch (error) { return { content: "PowerPoint inspection failed: " + (error instanceof Error ? error.message : String(error)), isError: true }; }
  },
};

const schema = z.toJSONSchema(composeSchema, { target: "draft-7" });
delete schema.$schema;
export const composePowerPointTool: Tool = {
  name: "ComposePowerPoint",
  description: "Create or extend an editable .pptx using compact slide content. Batch new slides in one call with title, optional subtitle/layout and short items ({heading?,text}). For a relevant deck use InspectPowerPoint's source_path and source_sha256. Existing slides are preserved and new slides inherit colors and font; theme can override ink, accent, body, background (six hex digits) and font_face. Each slide's after_page refers to an original 1-based page (0 prepends); insert_after supplies a default, otherwise append. Insertions at one boundary retain input order. text_edits replace exact unique text runs. For native text overflow use text_box_edits with the reviewed source_sha256, page, shape_id and absolute width_pt or height_pt. This resizes only that editable box at its existing position. Use ReviewPowerPoint final with output_path for PDF and full checks.",
  inputSchema: schema as Tool["inputSchema"],
  isReadOnly: () => false, isEnabled: () => true,
  async call(raw, context) {
    try {
      const input = composeSchema.parse(raw);
      const source = input.source_path ? await sourceFile(input.source_path, context.cwd, context.abortSignal) : undefined;
      if (source && source.sha256 !== input.source_sha256?.toLowerCase()) throw new Error("Read the current source_sha256 with InspectPowerPoint before editing.");
      if (!source && input.source_sha256) throw new Error("source_sha256 requires source_path.");
      await assertApplicationProtection("ComposePowerPoint", { output_path: input.output_path }, context);
      const output = await resolveOutputFile(input.output_path, context.cwd, [".pptx"], input.overwrite === true);
      context.abortSignal?.throwIfAborted();
      const result = await composeDeck(input, source?.bytes);
      const staged = path.join(path.dirname(output), ".ccagent-" + randomUUID() + ".pptx");
      try {
        await writeFile(staged, result, { flag: "wx", signal: context.abortSignal });
        const release = await lockfile.lock(output, { realpath: false, lockfilePath: output + ".ccagent-compose.lock", retries: { retries: 8, minTimeout: 10, maxTimeout: 100 } });
        try {
          if (source && source.sha256 !== await fileHash(source.file, context.abortSignal)) throw new Error("Source changed while composing. Inspect the new revision first.");
          context.abortSignal?.throwIfAborted();
          await commitOutput(staged, output, input.overwrite === true);
        } finally { await release(); }
      } finally { await rm(staged, { force: true }).catch(() => {}); }
      return { content: JSON.stringify({ output_path: output, sha256: createHash("sha256").update(result).digest("hex"),
        added: input.slides?.length ?? 0, text_edits: input.text_edits?.length ?? 0, text_box_edits: input.text_box_edits?.length ?? 0 }) };
    } catch (error) { return { content: "PowerPoint composition failed: " + (error instanceof Error ? error.message : String(error)), isError: true }; }
  },
};
