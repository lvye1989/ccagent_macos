import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { textOverlapWarnings, type PowerPointReviewOptions } from "../tools/powerpointBatch.js";
import { powerPointBatchScript } from "../tools/powerpointBatchScript.js";
import { PresentationReviewer } from "../services/powerpoint/review.js";
import { slideSignatures } from "../services/powerpoint/version.js";

const bounds = (id: number, x: number, y: number) => ({ id, label: "Text " + id, excerpt: "caption " + id, x, y, width: 50, height: 20 });
const collision = textOverlapWarnings([bounds(9, 30, 6), bounds(4, 0, 0)]);
assert.equal(collision.length, 1);
assert.equal(collision[0]!.severity, "warning");
assert.match(collision[0]!.detail, /20.0 × 14.0 pt.*ID 4 "caption 4".*ID 9 "caption 9".*x=30.0, y=6.0/);
assert.deepEqual(textOverlapWarnings([bounds(1, 0, 0), bounds(2, 48, 0), bounds(3, 0, 18), bounds(4, 110, 0)]), []);
assert.equal(textOverlapWarnings(Array.from({ length: 14 }, (_, i) => bounds(i, 0, 0))).at(-1)?.code, "text_overlap_limit");
if (process.platform === "win32") {
  // Feed shape doubles to the production traversal. No desktop PowerPoint or paid model needed.
  const functions = powerPointBatchScript.slice(0, powerPointBatchScript.indexOf("$app = $null"));
  const fixture = functions + `
$widthPt = 1000; $heightPt = 600
$audit = @{ issues = [Collections.Generic.List[object]]::new(); textBounds = [Collections.Generic.List[object]]::new(); textFrames = 0 }
$shape = @{ Id=48; Name='Text 48'; Type=17; Visible=-1; Left=10; Top=12; Width=60; Height=15; Rotation=0; HasTable=0; HasTextFrame=-1;
  TextFrame=@{ HasText=-1; Orientation=1; TextRange=@{ Text='Invoice balance'; BoundLeft=12; BoundTop=14; BoundWidth=50; BoundHeight=19 } } }
Inspect-Shape $shape $shape.Name $true $audit
$shape.Visible=0; Inspect-Shape $shape 'hidden' $true $audit
$shape.Visible=-1; $shape.Rotation=30; Inspect-Shape $shape 'rotated' $true $audit
$shape.Rotation=0; $shape.HasTextFrame=0; Inspect-Shape $shape 'decoration' $true $audit
$shape.HasTextFrame=-1; $shape.TextFrame.TextRange.Text=' '; Inspect-Shape $shape 'blank' $true $audit
[Console]::WriteLine((ConvertTo-Json $audit -Depth 6 -Compress))`;
  const audited = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(fixture, "utf16le").toString("base64")], { windowsHide: true, encoding: "utf8" }));
  assert.equal(audited.issues.length, 1);
  assert.match(audited.issues[0].detail, /ID 48, box x=10[.,]0 y=12[.,]0.*text "Invoice balance".*Text bounds/);
  assert.deepEqual(audited.textBounds, [{ id: 48, label: "Text 48", excerpt: "Invoice balance", x: 12, y: 14, width: 50, height: 19 }]);
}
console.log("PASS actionable text locators, substantial same-page text overlaps, excluded artwork, and bounded diagnostic volume");

const relNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
function relationships(entries: [string, string][]) {
  return '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    entries.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${relNamespace}/${type}" Target="${target}"/>`).join("") + "</Relationships>";
}
const parts: Record<string, string> = {
  "[Content_Types].xml": "<Types/>",
  "_rels/.rels": relationships([["officeDocument", "ppt/presentation.xml"]]),
  "ppt/presentation.xml": `<p:presentation xmlns:p="presentation" xmlns:r="${relNamespace}"><p:sldIdLst><p:sldId r:id="rId1"/><p:sldId r:id="rId2"/><p:sldId r:id="rId3"/></p:sldIdLst></p:presentation>`,
  "ppt/_rels/presentation.xml.rels": relationships([["slide", "slides/slide7.xml"], ["slide", "slides/slide2.xml"], ["slide", "slides/slide5.xml"]]),
  "ppt/slides/slide7.xml": "<slide>Page one</slide>",
  "ppt/slides/slide2.xml": "<slide>Page two</slide>",
  "ppt/slides/slide5.xml": "<slide>Page three</slide>",
  "ppt/slides/_rels/slide7.xml.rels": relationships([["slideLayout", "../slideLayouts/layout1.xml"], ["image", "../media/logo.png"]]),
  "ppt/slides/_rels/slide2.xml.rels": relationships([["slideLayout", "../slideLayouts/layout1.xml"], ["image", "../media/logo.png"]]),
  "ppt/slides/_rels/slide5.xml.rels": relationships([["slideLayout", "../slideLayouts/layout2.xml"]]),
  "ppt/slideLayouts/layout1.xml": "Layout 1",
  "ppt/slideLayouts/layout2.xml": "Layout 2",
  "ppt/slideLayouts/_rels/layout1.xml.rels": relationships([["slideMaster", "../slideMasters/master.xml"]]),
  "ppt/slideLayouts/_rels/layout2.xml.rels": relationships([["slideMaster", "../slideMasters/master.xml"]]),
  "ppt/slideMasters/master.xml": "Master",
  "ppt/slideMasters/_rels/master.xml.rels": relationships([["slideLayout", "../slideLayouts/layout1.xml"], ["slideLayout", "../slideLayouts/layout2.xml"], ["theme", "../theme/theme.xml"]]),
  "ppt/theme/theme.xml": "Theme",
  "ppt/media/logo.png": "Logo",
  "ppt/presProps.xml": "Global",
};
const archive = (changes: Record<string, string> = {}) => zipSync(Object.fromEntries(
  Object.entries({ ...parts, ...changes }).map(([key, value]) => [key, strToU8(value)])));
const base = slideSignatures(archive())!;
assert.equal(base.length, 3);
const mutations: Array<[string, number[]]> = [
  ["ppt/slides/slide5.xml", [3]], ["ppt/media/logo.png", [1, 2]], ["ppt/slideLayouts/layout2.xml", [3]],
  ["ppt/slideMasters/master.xml", [1, 2, 3]], ["ppt/theme/theme.xml", [1, 2, 3]], ["ppt/presProps.xml", [1, 2, 3]],
];
for (const [part, pages] of mutations) {
  const next = slideSignatures(archive({ [part]: parts[part] + " changed" }))!;
  assert.deepEqual(next.flatMap((hash, i) => hash === base[i] ? [] : [i + 1]), pages, part);
}
assert.equal(slideSignatures(archive({ "ppt/slides/_rels/slide7.xml.rels": relationships([["image", "../not-here.png"]]) })), undefined);
assert.equal(slideSignatures(new Uint8Array([1, 2, 3])), undefined);
console.log("PASS actual page order and transitive image/layout/master/theme dependencies, global changes and unresolved-package fallback");

const baseDir = await fs.realpath(os.tmpdir());
const dir = await fs.mkdtemp(path.join(baseDir, "ccagent-slide-review-"));
const source = path.join(dir, "演示 文稿.pptx");
const scratch = path.join(dir, "task");
await fs.mkdir(scratch);
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cYK0AAAAASUVORK5CYII=", "base64");
const pdf = Buffer.from("%PDF-1.6\n%Page render fixture\n%%EOF\n");
const operations: Array<readonly number[] | "all"> = [];
let opens = 0, closes = 0, damage = false, changeDuringRun = false;
const openTestSession = async (snapshot: string) => {
  assert.notEqual(snapshot, source);
  const content = await fs.readFile(snapshot);
  opens++;
  let closed = false;
  return { async close() { if (!closed) closes++; closed = true; },
    async run(options: PowerPointReviewOptions) {
      assert.ok(!closed);
      assert.deepEqual(await fs.readFile(snapshot), content);
      operations.push(options.slides);
      const pages = options.slides === "all" ? [1, 2, 3] : options.slides;
      const slides = [];
      for (const page of pages) {
        const previewPath = path.join(options.previewDir, `slide-${page}.png`);
        await fs.writeFile(previewPath, image);
        slides.push({ page, shapeCount: 1, textFrames: 1, issues: [], previewPath });
      }
      if (options.pdfPath) await fs.writeFile(options.pdfPath, damage ? "broken" : pdf);
      if (changeDuringRun) await fs.writeFile(source, archive({ "ppt/slides/slide7.xml": "Written while native review was active" }));
      return { slideCount: 3, widthPt: 960, heightPt: 540, presentationOpens: 1 as const, slides, pdfPath: options.pdfPath,
        operationMs: { inspect: 1, png: 2, pdf: options.pdfPath ? 3 : 0 } };
    } };
};
const reviewer = new PresentationReviewer(openTestSession);
const check = (phase: "draft" | "final", scopeId = "account/session", scratchRoot = scratch) =>
  reviewer.review({ phase, scopeId, scratchRoot, source });
try {
  await fs.writeFile(source, archive());
  const concurrent = await Promise.all([check("draft"), check("draft")]);
  assert.deepEqual(concurrent.filter(result => !result.cacheHit).map(result => result.checkedPages), [[1, 2, 3]]);
  assert.deepEqual(concurrent.filter(result => result.cacheHit).map(result => result.checkedPages), [[]]);
  assert.equal(opens, 1);
  await fs.writeFile(source, archive({ "ppt/slides/slide5.xml": "Page three edit" }));
  const local = await check("draft");
  assert.deepEqual(local.checkedPages, [3]); assert.equal(opens, 2); assert.equal(closes, 1);
  const final = await check("final");
  assert.deepEqual(final.checkedPages, [1, 2, 3]); assert.equal(final.presentationOpens, 0);
  assert.equal(opens, 2); assert.equal(closes, 2); assert.deepEqual(await fs.readFile(final.pdfPath!), pdf);
  const repeatFinal = await check("final");
  assert.equal(repeatFinal.cacheHit, true); assert.deepEqual(repeatFinal.checkedPages, []);
  assert.deepEqual(final.operationMs, { inspect: 1, png: 2, pdf: 3 });
  assert.deepEqual(repeatFinal.operationMs, { inspect: 0, png: 0, pdf: 0 });
  assert.equal(repeatFinal.elapsedMs?.open, 0);
  assert.equal(repeatFinal.elapsedMs?.close, 0);
  assert.deepEqual(operations, [[1, 2, 3], [3], "all"]);
  console.log("PASS serialized drafts and actual pre-delivery full review share one open per live revision; duplicate final reuses verified files");

  await fs.writeFile(final.pdfPath!, "damaged cached PDF");
  damage = true;
  await assert.rejects(check("final"), /incomplete PDF/i);
  damage = false; assert.deepEqual((await check("final")).checkedPages, [1, 2, 3]);
  await reviewer.close(scratch);
  const nextScratch = path.join(dir, "next-task"); await fs.mkdir(nextScratch);
  await fs.writeFile(source, archive({ "ppt/slides/slide5.xml": "Page three edit", "ppt/slides/slide2.xml": "Follow-up on page two" }));
  assert.deepEqual((await check("draft", "account/session", nextScratch)).checkedPages, [2]);
  assert.deepEqual((await check("draft", "different/session", nextScratch)).checkedPages, [1, 2, 3]);
  console.log("PASS stale files are regenerated and incomplete exports rejected; follow-up reuses page digests after scratch disposal without crossing sessions");
  changeDuringRun = true;
  await assert.rejects(check("final", "account/session", nextScratch), /changed before verification finished/i);
  await reviewer.close(nextScratch);
  console.log("PASS concurrent edits to the source prevent delivery of obsolete results");
  changeDuringRun = false;
  const lifetime = new PresentationReviewer(openTestSession, 15);
  const args = { source, scratchRoot: scratch, scopeId: "lifetime", managedLifetime: true };
  const pause = () => new Promise<void>(resolve => setTimeout(resolve, 65));
  try {
    await lifetime.review({ ...args, phase: "draft" });
    const managedOpens = opens, managedCloses = closes;
    await pause();
    assert.equal(closes, managedCloses);
    assert.equal((await lifetime.review({ ...args, phase: "final" })).presentationOpens, 0);
    assert.equal(opens, managedOpens);
    await fs.writeFile(source, archive({ "ppt/slides/slide5.xml": "New draft" }));
    await lifetime.review({ ...args, phase: "draft" });
    const backgroundCloses = closes;
    await lifetime.idle(scratch);
    await pause();
    assert.equal(closes, backgroundCloses + 1);
    console.log("PASS foreground lifetime spans idle periods; transfer to background releases its open snapshot once");

    await fs.writeFile(source, archive({ "ppt/presentation.xml": "<p:unknown xmlns:p='presentation'/>" }));
    await lifetime.review({ ...args, phase: "final" });
    assert.equal((await lifetime.review({ ...args, phase: "final" })).cacheHit, true);
    await fs.writeFile(source, archive({ "ppt/slides/_rels/slide2.xml.rels": '<Relationships><Relationship Id="ext" Type="image" TargetMode="External" Target="https://example.com/chart.png"/></Relationships>' }));
    await lifetime.review({ ...args, phase: "final" });
    assert.equal((await lifetime.review({ ...args, phase: "final" })).cacheHit, false);
    console.log("PASS byte-identical package with static dependencies can reuse a final when page signatures are unavailable; linked external content triggers a fresh review");
  } finally { await lifetime.close(scratch); }
} finally {
  await reviewer.close(scratch);
  assert.equal(path.dirname(dir), baseDir);
  await fs.rm(dir, { recursive: true, force: true });
}
