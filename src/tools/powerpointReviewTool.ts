import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileHash, reviewPresentation } from "../services/powerpoint/review.js";
import { getCCAgentHome, getToolTempRoot, taskScratchScope } from "../utils/paths.js";
import { prepareToolTempEnvironment } from "../utils/toolTemp.js";
import { commitOutput, resolveInputFile, resolveOutputFile } from "./documentConversionRuntime.js";
import { recordPresentationReview } from "./powerpointDelivery.js";
import type { Tool } from "./Tool.js";

async function publishPdf(pdf: string, destination: string, cwd: string, overwrite: boolean, signal?: AbortSignal) {
  const target = await resolveOutputFile(destination, cwd, [".pdf"], true);
  const existingDigest = await fileHash(target, signal).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existingDigest) {
    if (existingDigest === await fileHash(pdf, signal)) return target;
    if (!overwrite) throw new Error("PDF already exists. Choose another output_path or set overwrite=true.");
  }
  // Stage on the destination filesystem. The verified private PDF remains available for retry.
  const staged = path.join(path.dirname(target), ".ccagent-" + randomUUID() + ".pdf");
  try {
    await copyFile(pdf, staged, constants.COPYFILE_EXCL);
    signal?.throwIfAborted();
    await commitOutput(staged, target, overwrite);
    return target;
  } finally {
    await rm(staged, { force: true }).catch(() => {});
  }
}

export const powerpointReviewTool: Tool = {
  name: "ReviewPowerPoint",
  description: "Check a .pptx in PowerPoint. Draft renders affected pages. Final checks all slides and exports the PDF. Reports text overflow with shape IDs, positions and excerpts, plus potential text overlaps. Use these findings to fix issues without a separate PowerPoint inspection script.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      source_path: { type: "string", description: "Workspace .pptx path." },
      phase: { type: "string", enum: ["draft", "final"] },
      output_path: { type: "string", description: "Optional final PDF destination." },
      overwrite: { type: "boolean", default: false },
    },
    required: ["source_path", "phase"],
  },
  isEnabled: () => process.platform === "win32",
  isReadOnly: () => false,
  async call(input, context) {
    try {
      if (input.phase !== "draft" && input.phase !== "final") throw new Error("phase must be draft or final.");
      if (typeof input.source_path !== "string") throw new Error("source_path must be a .pptx file.");
      if (input.output_path !== undefined && (input.phase !== "final" || typeof input.output_path !== "string" || !input.output_path.trim())) {
        throw new Error("output_path must be a PDF destination for a final review.");
      }
      if (input.overwrite !== undefined && typeof input.overwrite !== "boolean") throw new Error("overwrite must be boolean.");
      const source = await resolveInputFile(input.source_path, context.cwd, [".pptx"], "source_path");
      const scratch = taskScratchScope.getStore();
      if (scratch) await scratch.assertAvailable();
      else await prepareToolTempEnvironment();
      context.abortSignal?.throwIfAborted();
      recordPresentationReview(source);
      const result = await reviewPresentation({
        source, phase: input.phase, scratchRoot: getToolTempRoot(), signal: context.abortSignal,
        managedLifetime: Boolean(scratch && !context.notificationOwnerSessionId),
        scopeId: JSON.stringify([getCCAgentHome(), context.notificationOwnerSessionId ?? context.sessionId ?? getToolTempRoot()]),
      });
      const issues = result.slides.flatMap(slide => slide.issues.map(issue => ({ ...issue, page: slide.page })));
      const blocking = issues.filter(issue => issue.severity === "error");
      const native = result.operationMs;
      const elapsed = result.elapsedMs;
      const lines = [
        "PowerPoint " + input.phase + " review of " + source, "Version SHA-256: " + result.version,
        "Slide count: " + result.slideCount + ". Reviewed in this call: " + (result.checkedPages.join(", ") || "none (cached)") + ".",
        "Changes since the previous review: " + (result.changedPages.join(", ") || "none") + ".",
        "New presentation opens: " + result.presentationOpens + ".",
        ...(native && elapsed ? [`Review timings (ms): total=${Math.round(elapsed.total)}, worker/document open=${Math.round(elapsed.open)}, inspect=${Math.round(native.inspect)}, PNG export=${Math.round(native.png)}, PDF export=${Math.round(native.pdf)}, close=${Math.round(elapsed.close)}.`] : []),
        ...(result.slides.some(slide => slide.previewPath) ? ["Temporary rendered previews: " + result.previewDir] : []),
        "Checks: " + blocking.length + " errors, " + (issues.length - blocking.length) + " warnings.",
        ...(result.slides.length && result.slides.every(slide => slide.overlapTextCount !== undefined)
          ? [`Text overlaps: ${issues.filter(issue => issue.code === "text_overlap").length} reported pairs among ${result.slides.reduce((sum, slide) => sum + (slide.overlapTextCount ?? 0), 0)} visible horizontal top-level text frames on the reviewed pages. Group children, table cells and rotated text are excluded from this overlap check.`]
          : []),
      ];
      const ordered = [...blocking, ...issues.filter(issue => issue.severity === "warning")];
      for (const issue of ordered.slice(0, 45)) lines.push("Page " + issue.page + " [" + issue.severity + "] " + issue.shape + ": " + issue.detail);
      if (ordered.length > 45) lines.push((ordered.length - 45) + " further findings.");
      if (blocking.length) {
        if (blocking.some(issue => issue.code === "text_overflow")) lines.push("For an editable top-level text box, use ComposePowerPoint on this version with source_sha256 above and text_box_edits [{page, shape_id, height_pt or width_pt}]. Set the absolute box size in points to fit the measured text and margins. Then review the edited version.");
        return { content: lines.join("\n"), isError: true, presentationNeedsRepair: true };
      }
      if (input.phase === "final") {
        if (await fileHash(source, context.abortSignal) !== result.version) throw new Error("The presentation changed during the review. Review the current revision before delivery.");
        if (typeof input.output_path === "string") {
          if (!result.pdfPath) throw new Error("The final review did not produce a PDF.");
          const publishStarted = performance.now();
          const destination = await publishPdf(result.pdfPath, input.output_path, context.cwd, input.overwrite === true, context.abortSignal);
          lines.push("Delivered PDF: " + destination, "PDF publication (ms): " + Math.round(performance.now() - publishStarted) + ".");
        }
        recordPresentationReview(source, result.version);
        lines.push("Final review covers all " + result.slideCount + " slides in this exact version.");
      }
      return { content: lines.join("\n") };
    } catch (error) {
      return { content: "PowerPoint review failed: " + (error instanceof Error ? error.message : String(error)), isError: true };
    }
  },
};
