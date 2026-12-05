import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closePresentationReviews, fileHash, reviewPresentation } from "../src/services/powerpoint/review.js";

// Each sample opens its own immutable copy. Final checks and per-slide previews
// run exactly as in the application, including export of one full-deck PDF.
const [filename, count = "3"] = process.argv.slice(2);
if (!filename || !/^[1-9]$/.test(count)) throw new Error("Usage: tsx scripts/benchmark-powerpoint-stages.ts SOURCE.pptx [1-9 samples]");
const source = await fs.realpath(filename);
const sourceHash = await fileHash(source);
const parent = await fs.realpath(os.tmpdir());
const root = await fs.mkdtemp(path.join(parent, "ccagent-native-stages-"));
let expectedPreviews: string[] | undefined;
try {
  for (let i = 1; i <= Number(count); i++) {
    const scratch = path.join(root, String(i));
    await fs.mkdir(scratch);
    try {
      const result = await reviewPresentation({ source, scratchRoot: scratch, scopeId: scratch, phase: "final" });
      assert.equal(result.version, sourceHash);
      assert.equal(result.presentationOpens, 1);
      assert.equal(result.checkedPages.length, result.slideCount);
      assert.ok(result.pdfPath && result.elapsedMs && result.operationMs);
      const previews = await Promise.all(result.slides.map(slide => fileHash(slide.previewPath!)));
      if (expectedPreviews) assert.deepEqual(previews, expectedPreviews);
      else expectedPreviews = previews;
      const { total, open, close } = result.elapsedMs;
      const { inspect, png, pdf } = result.operationMs;
      const other = total - open - close - inspect - png - pdf;
      assert.ok(other >= -1, "Native stage times must fit within elapsed wall time");
      const errors = result.slides.flatMap(slide => slide.issues).filter(issue => issue.severity === "error").length;
      const warnings = result.slides.flatMap(slide => slide.issues).filter(issue => issue.severity === "warning").length;
      console.log(JSON.stringify({ run: i, sha256: sourceHash, slides: result.slideCount, errors, warnings,
        pdfBytes: (await fs.stat(result.pdfPath)).size,
        ms: { total, open, inspect, png, pdf, close, other } }));
    } finally { await closePresentationReviews(scratch); }
  }
  assert.equal(await fileHash(source), sourceHash);
} finally {
  const owned = await fs.realpath(root);
  assert.equal(path.dirname(owned), parent);
  assert.match(path.basename(owned), /^ccagent-native-stages-[\w-]+$/);
  await fs.rm(owned, { recursive: true, force: true });
}
