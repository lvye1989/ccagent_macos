import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { composeDeck, inspectDeck } from "../services/powerpoint/compose.js";
import { buildSystemPrompt } from "../context/systemPrompt.js";
import { composePowerPointTool, inspectPowerPointTool } from "../tools/powerpointComposeTools.js";

const cwd = await mkdtemp(path.join(tmpdir(), "ccagent-compose-"));
try {
  const source = "source.pptx", output = "new.pptx", sourceFile = path.join(cwd, source);
  const theme = { ink: "0E1E30", body: "5F6F7C", background: "FFFFFF", accent: "BE9550", font_face: "微软雅黑" };
  const original = await composeDeck({ output_path: source, theme, slides: [
    { title: "A" }, { title: "B", items: [{ text: "Scope of work" }] }, { title: "C", items: [{ text: "Next step" }] },
  ] });
  await writeFile(sourceFile, original);
  const info = JSON.parse((await inspectPowerPointTool.call({ pages: [2] }, { cwd })).content as string);
  assert.equal(info.page_count, 3);
  assert.equal(info.authoring.next_tool, "ComposePowerPoint");
  assert.ok(info.authoring.guidance.includes("source_sha256") && info.authoring.guidance.includes("after_page"));
  // The same prompt builder runs without a scratch scope when temporary directory allocation fails.
  const promptWithoutScratch = (userQuery: string, presentationTask?: boolean) =>
    buildSystemPrompt({ cwd, userQuery, presentationTask, temporaryChat: true }).then(parts => parts.join("\n"));
  assert.ok((await promptWithoutScratch("背景".repeat(120) + "请扩充这份PPT")).includes("ComposePowerPoint"));
  assert.ok((await promptWithoutScratch("继续", true)).includes("ComposePowerPoint"), "resumed presentation context");
  assert.ok(!(await promptWithoutScratch("整理购物清单")).includes("Editable PowerPoint work:"));
  assert.deepEqual(info.theme, theme);
  assert.ok(info.slides[1].text.includes("Scope of work"));
  const parameters = { source_path: source, source_sha256: info.source_sha256, output_path: output };
  assert.ok((await composePowerPointTool.call({ ...parameters, source_sha256: "0".repeat(64), slides: [{ title: "Bad" }] }, { cwd })).isError);
  assert.ok((await composePowerPointTool.call({ ...parameters, slides: [{ title: "Bad", after_page: 4 }] }, { cwd })).isError);
  const result = await composePowerPointTool.call({ ...parameters, insert_after: 2, slides: [
    { title: "After B1", layout: "steps", items: [{ heading: "One", text: "First step" }, { text: "Second step" }] },
    { title: "Before A", after_page: 0 }, { title: "After C", after_page: 3 },
    { title: "After B2", layout: "columns", after_page: 2, items: [{ text: "Left" }, { text: "Right" }] },
  ] }, { cwd });
  assert.ok(!result.isError, String(result.content));
  const added = await readFile(path.join(cwd, output));
  assert.deepEqual(inspectDeck(added, []).map(s => s.title), ["Before A", "A", "B", "After B1", "After B2", "C", "After C"]);
  const initial = unzipSync(original), expanded = unzipSync(added);
  for (let i = 1; i <= 3; i++) assert.deepEqual(expanded["ppt/slides/slide" + i + ".xml"], initial["ppt/slides/slide" + i + ".xml"]);
  const page = strFromU8(expanded["ppt/slides/slide4.xml"]!);
  for (const value of Object.values(theme)) assert.ok(page.includes(value), value);
  assert.equal(Buffer.compare(await readFile(sourceFile), original), 0);
  assert.ok((await composePowerPointTool.call({ ...parameters, slides: [{ title: "Should not overwrite" }] }, { cwd })).isError);
  assert.ok((await composePowerPointTool.call({ ...parameters, output_path: source, overwrite: true,
    text_edits: [{ page: 2, find: "Scope of work", replace: "New scope" }, { page: 3, find: "Missing", replace: "" }] }, { cwd })).isError);
  assert.equal(Buffer.compare(await readFile(sourceFile), original), 0);
  const writers = await Promise.all(["Scope 1", "Scope 2"].map(replace =>
    composePowerPointTool.call({ ...parameters, output_path: source, overwrite: true, text_edits: [{ page: 2, find: "Scope of work", replace }] }, { cwd })));
  assert.equal(writers.filter(entry => !entry.isError).length, 1);
  assert.ok(inspectDeck(await readFile(sourceFile), [2])[1]!.text?.some(value => /^Scope [12]$/.test(value)));
  assert.deepEqual((await readdir(cwd)).sort(), [output, source].sort());

  for (const files of [expanded, unzipSync(await composeDeck({ output_path: output,
    slides: Array.from({ length: 20 }, (_, i) => ({ title: String(i + 1) })) }))]) {
    for (const part of strFromU8(files["[Content_Types].xml"]!).matchAll(/PartName="\/([^"]+)"/g)) assert.ok(files[part[1]!], part[1]);
  }
  // Put the same fraction in regular body text and in the repeated footer of pages 2–4.
  const fixture = unzipSync(await composeDeck({ output_path: source, slides: Array.from({ length: 4 }, (_, i) => ({
    title: "Original " + (i + 1), items: [{ text: "0" + (i + 1) + " / 04" }],
  })) }));
  for (let page = 2; page <= 4; page++) {
    const part = "ppt/slides/slide" + page + ".xml";
    const footer = '<p:sp><p:nvSpPr><p:cNvPr id="200" name="Footer"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
      + '<p:spPr><a:xfrm><a:off x="10000000" y="6400000"/><a:ext cx="900000" cy="200000"/></a:xfrm></p:spPr>'
      + '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>0' + page + ' / 04</a:t></a:r></a:p></p:txBody></p:sp>';
    fixture[part] = strToU8(strFromU8(fixture[part]!).replace("</p:spTree>", footer + "</p:spTree>"));
  }
  const additions = [{ title: "New content", after_page: 1, items: [{ text: "Body" }] }];
  const numbered = unzipSync(await composeDeck({ output_path: output, slides: additions }, zipSync(fixture)));
  assert.deepEqual(numbered["ppt/slides/slide1.xml"], fixture["ppt/slides/slide1.xml"]);
  for (let page = 2; page <= 4; page++) {
    const part = "ppt/slides/slide" + page + ".xml";
    const value = "0" + page + " / 04", before = strFromU8(fixture[part]!), last = before.lastIndexOf(value);
    assert.equal(strFromU8(numbered[part]!), before.slice(0, last) + "0" + (page + 1) + " / 05" + before.slice(last + value.length));
  }
  assert.ok(strFromU8(numbered["ppt/slides/slide5.xml"]!).includes("02 / 05"));
  const lastPart = "ppt/slides/slide4.xml";
  fixture[lastPart] = strToU8(strFromU8(fixture[lastPart]!).replace('x="10000000"', 'x="10012345"'));
  const ambiguous = unzipSync(await composeDeck({ output_path: output, slides: additions }, zipSync(fixture)));
  assert.deepEqual(ambiguous["ppt/slides/slide2.xml"], fixture["ppt/slides/slide2.xml"]);
  assert.ok(!strFromU8(ambiguous["ppt/slides/slide5.xml"]!).includes("02 / 05"));
  console.log("PowerPoint composition passed: discovery, source theme, native styles, ordered batch inserts, master manifest, content preservation, revision and concurrent write checks.");
} finally {
  await rm(cwd, { recursive: true, force: true });
}
