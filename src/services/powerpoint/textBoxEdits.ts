import { strToU8 } from "fflate";
import { z } from "zod";

const p = "http://schemas.openxmlformats.org/presentationml/2006/main";
const a = "http://schemas.openxmlformats.org/drawingml/2006/main";
const emuPerPoint = 12700;
export const textBoxEditSchema = z.object({
  page: z.number().int().positive(),
  shape_id: z.number().int().positive().max(0xffffffff),
  width_pt: z.number().positive().max(4032).optional(),
  height_pt: z.number().positive().max(4032).optional(),
}).strict();
type TextBoxEdit = z.infer<typeof textBoxEditSchema>;

function child(parent: Element | null, ns: string, name: string) {
  const matches = Array.from(parent?.childNodes ?? []).filter(n => n.nodeType === 1 &&
    (n as Element).namespaceURI === ns && (n as Element).localName === name);
  return matches.length === 1 ? matches[0] as Element : null;
}

function coordinate(node: Element, name: string) {
  const value = node.getAttribute(name);
  return value && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
}

/** Use the located attribute's raw span; serializing a slide can also rewrite unrelated XML. */
export function resizeTextBoxes(bytes: Uint8Array, doc: Document, edits: TextBoxEdit[], slideWidth: number, slideHeight: number) {
  const raw = new TextDecoder().decode(bytes);
  const lines = [0];
  for (const newline of raw.matchAll(/\r\n|\r|\n/g)) lines.push(newline.index + newline[0].length);
  const replacements: { start: number; length: number; text: string }[] = [];
  const ids = Array.from(doc.getElementsByTagNameNS(p, "cNvPr"));
  const tree = child(child(doc.documentElement, p, "cSld"), p, "spTree");
  const used = new Set<number>();
  for (const edit of edits) {
    const where = "Source page " + edit.page + ", shape ID " + edit.shape_id + ": ";
    if (used.has(edit.shape_id)) throw new Error(where + "duplicate text_box_edits target.");
    used.add(edit.shape_id);
    if (edit.width_pt === undefined && edit.height_pt === undefined) throw new Error(where + "supply width_pt or height_pt in points.");
    const matches = ids.filter(node => coordinate(node, "id") === edit.shape_id);
    const nv = matches[0]?.parentNode as Element | undefined;
    const shape = nv?.parentNode as Element | undefined;
    if (matches.length !== 1 || !tree || nv?.namespaceURI !== p || nv.localName !== "nvSpPr" ||
        shape?.namespaceURI !== p || shape.localName !== "sp" || shape.parentNode !== tree)
      throw new Error(where + "expected one top-level editable text shape. Use the current ReviewPowerPoint page and shape ID.");
    const text = child(shape, p, "txBody");
    const locks = child(child(nv, p, "cNvSpPr"), a, "spLocks");
    if (!text || !Array.from(text.getElementsByTagNameNS(a, "t")).some(run => run.textContent?.trim()) ||
        ["noResize", "noTextEdit"].some(name => /^(true|1)$/.test(locks?.getAttribute(name) ?? "")))
      throw new Error(where + "the shape is empty or locked for text or size edits.");
    const transform = child(child(shape, p, "spPr"), a, "xfrm");
    const offset = child(transform, a, "off"), extent = child(transform, a, "ext");
    if (!extent || !offset || (transform!.hasAttribute("rot") && coordinate(transform!, "rot") % 21600000 !== 0))
      throw new Error(where + "an explicit unrotated text-box transform is required.");
    const x = coordinate(offset, "x"), y = coordinate(offset, "y");
    const width = edit.width_pt === undefined ? coordinate(extent, "cx") : Math.round(edit.width_pt * emuPerPoint);
    const height = edit.height_pt === undefined ? coordinate(extent, "cy") : Math.round(edit.height_pt * emuPerPoint);
    if (!(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= slideWidth && y + height <= slideHeight))
      throw new Error(where + "requested dimensions must be positive and fit within the slide at the existing position.");
    for (const [name, specified, size] of [["cx", edit.width_pt, width], ["cy", edit.height_pt, height]] as const) {
      if (specified === undefined) continue;
      const attr = extent.getAttributeNode(name) as (Attr & { lineNumber: number; columnNumber: number }) | null;
      const line = attr && lines[attr.lineNumber - 1];
      const start = attr && line != null ? line + attr.columnNumber - 1 : -1;
      const quote = raw[start];
      if (!attr || !/^\d+$/.test(attr.value) || (quote !== "'" && quote !== '"') || !raw.startsWith(quote + attr.value + quote, start))
        throw new Error(where + "could not safely locate the explicit XML dimensions.");
      replacements.push({ start: start + 1, length: attr.value.length, text: String(size) });
    }
  }
  let updated = raw;
  for (const edit of replacements.sort((left, right) => right.start - left.start))
    updated = updated.slice(0, edit.start) + edit.text + updated.slice(edit.start + edit.length);
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "\uFEFF" : "";
  return strToU8(bom + updated);
}
