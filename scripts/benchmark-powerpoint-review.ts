// Run with npx tsx scripts/benchmark-powerpoint-review.ts <pptx> <report.json> <page> <old text> <new text>.
// Requires Windows desktop PowerPoint and Poppler pdftoppm. All presentations opened are private copies.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { openPowerPointBatch } from "../src/tools/powerpointBatch.js";

const execFileAsync = promisify(execFile);
const [inputArg, reportArg, pageArg, oldText, newText] = process.argv.slice(2);
if (!inputArg || !reportArg || !oldText || !newText || oldText === newText) {
  throw new Error("Expected presentation, report, changed slide index, old text and replacement text.");
}
assert.equal(process.platform, "win32");
const changedPage = Number(pageArg);
assert.ok(Number.isSafeInteger(changedPage) && changedPage > 0);
const source = await fs.realpath(inputArg);
const reportPath = path.resolve(reportArg);
assert.equal(path.extname(source).toLowerCase(), ".pptx");
assert.equal(path.extname(reportPath).toLowerCase(), ".json");
const temp = await fs.realpath(os.tmpdir());
const root = await fs.mkdtemp(path.join(temp, "ccagent-ppt-benchmark-"));
const v1 = path.join(root, "v1.pptx"), v2 = path.join(root, "v2.pptx");
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const sourceHash = sha256(await fs.readFile(source));
const elapsed = (start: number) => Math.round((performance.now() - start) * 10) / 10;

async function powershell(script: string, env: Record<string, string> = {}) {
  const command = Buffer.from("$ErrorActionPreference='Stop'\n" + script, "utf16le").toString("base64");
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", command],
    { windowsHide: true, env: { ...process.env, ...env } });
  return stdout.trim();
}

async function prepareFixture() {
  await fs.copyFile(source, v1);
  await fs.copyFile(v1, v2);
  await powershell(`
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip=[IO.Compression.ZipFile]::Open($env:PPT_BENCH_COPY,'Update')
    try {
      $part=$zip.GetEntry(('ppt/slides/slide'+$env:PPT_BENCH_PAGE+'.xml'))
      $stream=$part.Open()
      try {
        $reader=[IO.StreamReader]::new($stream,[Text.Encoding]::UTF8,$true,1024,$true)
        try {$raw=$reader.ReadToEnd()} finally {$reader.Dispose()}
        if ([regex]::Matches($raw,[regex]::Escape($env:PPT_BENCH_OLD)).Count -ne 1) {throw 'Expected precisely one occurrence of the edited text on the selected slide'}
        $bytes=[Text.Encoding]::UTF8.GetBytes($raw.Replace($env:PPT_BENCH_OLD,$env:PPT_BENCH_NEW))
        $stream.Position=0
        $stream.SetLength(0)
        $stream.Write($bytes,0,$bytes.Length)
      } finally {$stream.Dispose()}
    } finally {$zip.Dispose()}
  `, { PPT_BENCH_COPY: v2, PPT_BENCH_PAGE: pageArg, PPT_BENCH_OLD: oldText, PPT_BENCH_NEW: newText });
}

// Ignore PNG timestamp/metadata and deflate encoding. Both paths use the same PowerPoint exporter.
async function pngRaster(file: string) {
  const png = await fs.readFile(file);
  assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a");
  let pos = 8;
  const data: Buffer[] = [];
  while (pos < png.length) {
    const length = png.readUInt32BE(pos);
    const kind = png.toString("ascii", pos + 4, pos + 8);
    if (kind === "IDAT") data.push(png.subarray(pos + 8, pos + 8 + length));
    pos += length + 12;
  }
  assert.ok(data.length);
  return sha256(Buffer.concat([png.subarray(16, 29), inflateSync(Buffer.concat(data))]));
}

async function pdfRasters(file: string, runDir: string): Promise<string[]> {
  const out = path.join(runDir, "pdf-comparison");
  await fs.mkdir(out);
  await execFileAsync("pdftoppm", ["-r", "72", file, path.join(out, "page")], { windowsHide: true });
  const pages = (await fs.readdir(out)).map(name => {
    const match = /^page-(\d+)\.ppm$/.exec(name);
    assert.ok(match, name);
    return { name, num: Number(match[1]) };
  }).sort((a, b) => a.num - b.num);
  return Promise.all(pages.map(async ({name, num}, i) => {
    assert.equal(num, i + 1);
    return sha256(await fs.readFile(path.join(out, name)));
  }));
}

type Stage = "initialDraft" | "editedDraft" | "finalDelivery";
type Slide = { page: number; shapeCount: number; textFrames: number; issues: unknown[]; previewPath?: string };
type Stats = { phase: Stage; milliseconds: number; opens: number; inspected: number[]; rendered: number[] };
type Evidence = { png: string[]; findings: unknown[]; pdf: string[] };
type Sample = { mode: "split" | "batched"; stages: Stats[]; milliseconds: number; opens: number; inspectedCount: number; renderedCount: number };
let reference: Evidence | undefined;
let referenceInitial: string[] | undefined;
let allPages: number[] = [];
const samples: Sample[] = [];
const cliStartedAt = new Date().toISOString();

async function recordSample(mode: Sample["mode"]) {
  const service = mode === "batched" ? await import("../src/services/powerpoint/review.js") : undefined;
  const dir = await fs.mkdtemp(path.join(root, mode + "-"));
  const scratch = path.join(dir, "scratch");
  const input = path.join(dir, "review.pptx");
  await fs.mkdir(scratch);
  await fs.copyFile(v1, input);
  const stages: Stats[] = [];
  let finalEvidence: Evidence | undefined;
  try {
    for (const phase of ["initialDraft", "editedDraft", "finalDelivery"] as const) {
      if (phase === "editedDraft") await fs.copyFile(v2, input);
      const preview = path.join(dir, phase);
      await fs.mkdir(preview);
      const final = phase === "finalDelivery";
      const splitPdf = final ? path.join(preview, "delivery.pdf") : undefined;
      let inspected: Slide[], rendered: Slide[], pdf: string | undefined, opens: number;
      const start = performance.now();
      if (mode === "split") {
        const renderWorker = await openPowerPointBatch(input);
        try {
          const result = await renderWorker.run({slides: "all", previewDir: preview, pdfPath: splitPdf, operations: { inspect: false }});
          rendered = result.slides;
        } finally { await renderWorker.close(); }
        const auditWorker = await openPowerPointBatch(input);
        try {
          const result = await auditWorker.run({slides: "all", previewDir: preview, operations: { render: false }});
          inspected = result.slides;
        } finally { await auditWorker.close(); }
        opens = 2;
        pdf = splitPdf;
      } else {
        const result = await service!.reviewPresentation({source: input, scratchRoot: scratch, scopeId: path.basename(dir), phase: final ? "final" : "draft"});
        inspected = result.slides.filter(s => result.checkedPages.includes(s.page));
        rendered = inspected;
        opens = result.presentationOpens;
        pdf = result.pdfPath;
        if (final) await service!.closePresentationReviews(scratch);
      }
      const milliseconds = elapsed(start);
      const checked = inspected.map(s => s.page).sort((a,b) => a-b);
      const drawn = rendered.map(s => s.page).sort((a,b) => a-b);
      if (!allPages.length) allPages = Array.from({ length: checked.length }, (_,i) => i + 1);
      assert.deepEqual(checked, mode === "batched" && phase === "editedDraft" ? [changedPage] : allPages);
      assert.deepEqual(drawn, checked);
      const stage = { phase, milliseconds, opens, inspected: checked, rendered: drawn };
      stages.push(stage);
      console.log(mode, phase, milliseconds, "ms,", opens, "opens,", checked.length, "pages");
      const raster = await Promise.all(rendered.toSorted((a,b) => a.page-b.page).map(s => {
        assert.ok(s.previewPath);
        return pngRaster(s.previewPath);
      }));
      if (phase === "initialDraft") {
        if (referenceInitial) assert.deepEqual(raster, referenceInitial);
        else referenceInitial = raster;
      }
      if (final) {
        assert.ok(pdf);
        const findings = inspected.toSorted((a,b) => a.page-b.page).map(s => ({
          page: s.page, shapes: s.shapeCount, textFrames: s.textFrames, issues: s.issues,
        }));
        const pdfPixels = await pdfRasters(pdf, dir);
        assert.equal(pdfPixels.length, allPages.length);
        assert.deepEqual(allPages.filter(i => referenceInitial![i-1] !== raster[i-1]), [changedPage]);
        finalEvidence = { png: raster, findings, pdf: pdfPixels };
      }
    }
  } finally {
    if (service) await service.closePresentationReviews(scratch);
  }
  assert.ok(finalEvidence);
  if (!reference) reference = finalEvidence;
  else assert.deepEqual(finalEvidence, reference, "Final per-page review records or rendered outputs differed");
  const summary = { mode, stages, milliseconds: Math.round(stages.reduce((sum, s) => sum+s.milliseconds,0)*10)/10,
    opens: stages.reduce((sum,s) => sum+s.opens,0), inspectedCount: stages.reduce((sum,s) => sum+s.inspected.length,0),
    renderedCount: stages.reduce((sum,s) => sum+s.rendered.length,0) };
  assert.equal(summary.opens, mode === "split" ? 6 : 2);
  samples.push(summary);
}

try {
  await prepareFixture();
  const officeVersion = await powershell(`$exe=(Get-Item 'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\POWERPNT.EXE').GetValue(''); (Get-Item -LiteralPath $exe).VersionInfo.FileVersion`);
  const warmup = path.join(root, "warmup");
  await fs.mkdir(warmup);
  const worker = await openPowerPointBatch(v1);
  try { await worker.run({slides: [1], previewDir: warmup, pdfPath: path.join(warmup,"warm.pdf")}); }
  finally { await worker.close(); }
  for (const mode of ["split", "batched", "batched", "split"] as const) await recordSample(mode);
  const mean = (mode: Sample["mode"]) => samples.filter(s => s.mode === mode).reduce((sum, s) => sum + s.milliseconds, 0) / 2;
  const beforeMs = Math.round(mean("split")), afterMs = Math.round(mean("batched"));
  assert.equal(sha256(await fs.readFile(source)), sourceHash);
  const result = {
    startedAt: cliStartedAt, completedAt: new Date().toISOString(), platform: os.version(), osRelease: os.release(),
    node: process.version, powerPoint: officeVersion, deck: path.basename(source), originalSha256: sourceHash, editedSha256: sha256(await fs.readFile(v2)),
    slideCount: allPages.length, edit: {page: changedPage, before: oldText, after: newText},
    methodology: {
      order: "AB/BA with fresh per-run cache, separate private input/output directories, and a discarded one-slide render/check plus PDF warm-up before measurement",
      before: "Reconstruction of the two separate PowerPoint opens in the observed application workflow: export all slide PNGs (and PDF at delivery), then reopen to inspect all slides. Uses the same native renderer and checks as the new workflow.",
      after: "Application reviewPresentation service with draft, changed draft, then final delivery on unchanged edited bytes. Includes opening/closing PowerPoint and all service version detection and staging.",
      excludes: "PPTX authoring, artificial one-slide edit, model/network/approvals, run setup and independent comparison of results.",
    },
    samples, average: {beforeMs, afterMs, savedMs: beforeMs-afterMs, reductionPercent: Math.round(1000*(beforeMs-afterMs)/beforeMs)/10},
    verified: { originalUnchanged: true, changedRasterPages: [changedPage], finalSlidePngsIdentical: true, finalPdfRasterIdenticalAtDpi: 72,
      finalReviewFindingsIdentical: true, finalPdfPageCount: reference!.pdf.length, finalSlidePngDigests: reference!.png, finalPdfPageDigests: reference!.pdf },
  };
  await fs.mkdir(path.dirname(reportPath), {recursive: true});
  await fs.writeFile(reportPath, JSON.stringify(result, null, 2) + "\n","utf8");
  console.log("Verified benchmark", JSON.stringify(result.average), reportPath);
} finally {
  const canonical = await fs.realpath(root);
  assert.equal(path.dirname(canonical), temp);
  assert.match(path.basename(canonical), /^ccagent-ppt-benchmark-[\w-]+$/);
  await fs.rm(canonical, {recursive: true, force: true});
}
