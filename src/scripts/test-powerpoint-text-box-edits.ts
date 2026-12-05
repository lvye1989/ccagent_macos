import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import { composeDeck } from "../services/powerpoint/compose.js";
import { composePowerPointTool } from "../tools/powerpointComposeTools.js";

const cwd = await mkdtemp(path.join(tmpdir(), "ccagent-text-box-"));
try {
  const source = "source.pptx", output = "result.pptx", part = "ppt/slides/slide1.xml";
  const files = unzipSync(await composeDeck({ output_path: source, slides: [{ title: "One" }, { title: "Two" }] }));
  const shape = (id: number, text: string) => '<p:sp><p:nvSpPr><p:cNvPr id="' + id +
    '" name="Text 48"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>' +
    "<a:xfrm><a:off x='100000' y='200000'/><a:ext cx='2395210'\r\n cy='219456'/></a:xfrm></p:spPr>" +
    '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>' + text + '</a:t></a:r></a:p></p:txBody></p:sp>';
  const target = shape(50, "Text &amp; mixed 字形");
  const slide = "\uFEFF" + '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    '<p:cSld><p:spTree>\r\n' + shape(49, "Other text") + target + shape(51, " ") +
    '<p:grpSp>' + shape(52, "Grouped") + '</p:grpSp>' +
    shape(53, "Rotated").replace("<a:xfrm>", '<a:xfrm rot="90000">') +
    shape(54, "Locked").replace('<p:cNvSpPr txBox="1"/>', '<p:cNvSpPr><a:spLocks noResize="1"/></p:cNvSpPr>') +
    shape(55, "Duplicate 1") + shape(55, "Duplicate 2") + '</p:spTree></p:cSld></p:sld>';
  files[part] = strToU8(slide);
  const sourceBytes = Buffer.from(zipSync(files));
  await writeFile(path.join(cwd, source), sourceBytes);
  const base = { source_path: source, source_sha256: createHash("sha256").update(sourceBytes).digest("hex"), output_path: output };
  const edit = { page: 1, shape_id: 50, height_pt: 24 };
  const fail = async (input: unknown) => {
    const result = await composePowerPointTool.call(input as Record<string, unknown>, { cwd });
    assert.ok(result.isError, JSON.stringify(input));
    assert.deepEqual(await readdir(cwd), [source]);
    assert.deepEqual(await readFile(path.join(cwd, source)), sourceBytes);
  };
  await fail({ ...base, source_sha256: undefined, text_box_edits: [edit] });
  await fail({ ...base, source_sha256: "0".repeat(64), text_box_edits: [edit] });
  await fail({ output_path: output, text_box_edits: [edit] });
  for (const invalid of [{ ...edit, shape_id: 99 }, { ...edit, page: 3 }, { ...edit, width_pt: 995 },
    { ...edit, height_pt: 0 }, { ...edit, height_pt: undefined }, ...[51, 52, 53, 54, 55].map(shape_id => ({ ...edit, shape_id }))])
    await fail({ ...base, text_box_edits: [invalid] });
  await fail({ ...base, text_box_edits: [edit, { ...edit, shape_id: 51 }] });
  await fail({ ...base, text_box_edits: [edit, edit] });

  for (const [dimensions, replacement] of [
    [{ height_pt: 24 }, target.replace("cy='219456'", "cy='304800'")],
    [{ width_pt: 198.5 }, target.replace("cx='2395210'", "cx='2520950'")],
  ] as const) {
    const result = await composePowerPointTool.call({ ...base, overwrite: true,
      text_box_edits: [{ page: 1, shape_id: 50, ...dimensions }] }, { cwd });
    assert.ok(!result.isError, String(result.content));
    assert.equal(JSON.parse(String(result.content)).text_box_edits, 1);
    const edited = unzipSync(await readFile(path.join(cwd, output)));
    assert.deepEqual(Object.keys(edited).sort(), Object.keys(files).sort());
    for (const [name, bytes] of Object.entries(files))
      assert.deepEqual(edited[name], name === part ? strToU8(slide.replace(target, replacement)) : bytes, name);
  }
  const mixed = await composePowerPointTool.call({ ...base, overwrite: true, text_box_edits: [edit],
    slides: [{ title: "Inserted", after_page: 0 }] }, { cwd });
  assert.ok(!mixed.isError, String(mixed.content));
  assert.deepEqual(unzipSync(await readFile(path.join(cwd, output)))[part],
    strToU8(slide.replace(target, target.replace("cy='219456'", "cy='304800'"))));
  assert.deepEqual(await readFile(path.join(cwd, source)), sourceBytes);
  console.log("PowerPoint text box edits passed: SHA, page and ID, byte preservation, dimension guards, insertion order and atomic failures.");
} finally {
  await rm(cwd, { recursive: true, force: true });
}
