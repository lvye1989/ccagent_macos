import { posix } from "node:path";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { strToU8, unzipSync, zipSync, type Unzipped } from "fflate";
import pptxgen from "pptxgenjs";
import { z } from "zod";
import { resizeTextBoxes, textBoxEditSchema } from "./textBoxEdits.js";

const coordinateUnit = 914400;
// The published package's ESM and CJS entry points use different default interop.
const PptxGenJS = typeof pptxgen === "function" ? pptxgen : pptxgen.default;
const p = "http://schemas.openxmlformats.org/presentationml/2006/main";
const a = "http://schemas.openxmlformats.org/drawingml/2006/main";
const r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
const ct = "http://schemas.openxmlformats.org/package/2006/content-types";
const mainPart = "ppt/presentation.xml", mainRels = "ppt/_rels/presentation.xml.rels";
export const maxSourceBytes = 96 * 1024 * 1024;
const textField = (max: number) => z.string().trim().min(1).max(max);
const color = z.string().regex(/^[0-9a-fA-F]{6}$/);
const themeSchema = z.object({ ink: color, accent: color, body: color, background: color, font_face: textField(80) }).strict();
type DeckTheme = z.infer<typeof themeSchema>;
const defaultTheme: DeckTheme = { ink: "183743", accent: "166B74", body: "284450", background: "FAFCFC", font_face: "Microsoft YaHei" };
const newSlide = z.object({
  title: textField(120), subtitle: textField(200).optional(),
  layout: z.enum(["list", "columns", "steps", "title"]).optional(),
  items: z.array(z.object({ heading: textField(75).optional(), text: textField(400) }).strict()).max(6).optional(),
  after_page: z.number().int().nonnegative().optional(),
}).strict();
export const composeSchema = z.object({
  output_path: textField(2000), source_path: textField(2000).optional(), source_sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  overwrite: z.boolean().optional(), insert_after: z.number().int().nonnegative().optional(), slides: z.array(newSlide).max(150).optional(),
  theme: themeSchema.partial().optional(),
  text_edits: z.array(z.object({ page: z.number().int().positive(), find: textField(1000), replace: z.string().max(1000) }).strict()).max(100).optional(),
  text_box_edits: z.array(textBoxEditSchema).max(100).optional(),
}).strict();
type SlideSpec = z.infer<typeof newSlide>;
export type ComposeInput = z.infer<typeof composeSchema>;

function xml(bytes: Uint8Array | undefined, locate = false) {
  if (!bytes || bytes.length > 12 * 1024 * 1024) throw new Error("Missing or oversized PowerPoint XML part.");
  const text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("Unsupported PowerPoint XML declaration.");
  return new DOMParser({ ...(locate ? { locator: {} } : {}), errorHandler: () => { throw new Error("Invalid PowerPoint XML."); } }).parseFromString(text, "application/xml");
}
const serialize = (doc: Document) => strToU8(new XMLSerializer().serializeToString(doc));

function removeUnusedMasterOverrides(files: Unzipped, types: Document): boolean {
  // Some PptxGenJS releases declare one slide master per slide while writing a single master.
  const missing = Array.from(types.getElementsByTagNameNS(ct, "Override")).filter(el => {
    const name = el.getAttribute("PartName") ?? "";
    return /^\/ppt\/slideMasters\/slideMaster\d+\.xml$/.test(name) && !files[name.slice(1)];
  });
  if (!missing.length) return false;
  const names = new Set(missing.map(el => el.getAttribute("PartName")!.slice(1)));
  for (const [name, bytes] of Object.entries(files)) {
    if (!name.startsWith("ppt/") || !name.endsWith(".rels")) continue;
    const origin = name.replace(/\/_rels\//, "/").slice(0, -5);
    for (const el of Array.from(xml(bytes).getElementsByTagNameNS(rels, "Relationship"))) {
      if (el.getAttribute("Type") === r + "/slideMaster" && names.has(internalPart(origin, el)))
        throw new Error("A referenced slide master is missing from the source presentation.");
    }
  }
  for (const el of missing) types.documentElement.removeChild(el);
  return true;
}

function unpack(bytes: Uint8Array): Unzipped {
  if (bytes.length > maxSourceBytes) throw new Error("Source exceeds 96 MB.");
  let size = 0;
  const names = new Set<string>();
  return unzipSync(bytes, { filter(part) {
    if (part.name.endsWith("/")) return false;
    size += part.originalSize;
    if (names.size >= 20000 || size > 200 * 1024 * 1024 || names.has(part.name) ||
        /(?:^|\/)\.\.(?:\/|$)|^\/|\\/.test(part.name)) throw new Error("Unsupported presentation package.");
    names.add(part.name);
    return true;
  } });
}
function internalPart(base: string, link: Element): string {
  const target = link.getAttribute("Target");
  if (!target || link.getAttribute("TargetMode") === "External" || /[:\\?#]/.test(target)) throw new Error("Unsupported external presentation part.");
  const part = target.startsWith("/") ? target.slice(1) : posix.normalize(posix.join(posix.dirname(base), target));
  if (!part.startsWith("ppt/")) throw new Error("Invalid presentation relationship.");
  return part;
}
function readDeck(bytes: Uint8Array) {
  const files = unpack(bytes);
  const presentation = xml(files[mainPart]), relations = xml(files[mainRels]);
  const byId = new Map(Array.from(relations.getElementsByTagNameNS(rels, "Relationship")).map(node => [node.getAttribute("Id"), node]));
  const list = presentation.getElementsByTagNameNS(p, "sldIdLst")[0];
  if (!list) throw new Error("The presentation has no supported slide order.");
  const ids = Array.from(list.getElementsByTagNameNS(p, "sldId"));
  const parts = ids.map(id => {
    const link = byId.get(id.getAttributeNS(r, "id"));
    if (!link || link.getAttribute("Type") !== r + "/slide") throw new Error("Invalid slide relationship.");
    const part = internalPart(mainPart, link);
    if (!files[part]) throw new Error("Slide missing from the presentation.");
    return part;
  });
  const canvas = presentation.getElementsByTagNameNS(p, "sldSz")[0];
  const width = Number(canvas?.getAttribute("cx")) / coordinateUnit, height = Number(canvas?.getAttribute("cy")) / coordinateUnit;
  if (!(width >= 1 && width <= 56 && height >= 1 && height <= 56)) throw new Error("Unsupported slide dimensions.");
  return { files, presentation, relations, list, ids, parts, width, height, byId };
}

function sourceTheme(deck: ReturnType<typeof readDeck>): DeckTheme {
  const colors = new Map<string, string>();
  const themePart = Object.keys(deck.files).find(name => /^ppt\/theme\/theme\d+\.xml$/.test(name));
  if (themePart) {
    const scheme = xml(deck.files[themePart]).getElementsByTagNameNS(a, "clrScheme")[0];
    for (const node of Array.from(scheme?.childNodes ?? [])) {
      if (node.nodeType !== 1) continue;
      const element = node as Element;
      const value = element.getElementsByTagNameNS(a, "srgbClr")[0]?.getAttribute("val") ?? element.getElementsByTagNameNS(a, "sysClr")[0]?.getAttribute("lastClr");
      if (value && /^[A-F0-9]{6}$/i.test(value)) colors.set(element.localName, value);
    }
  }
  const readColor = (element?: Element) => {
    if (!element) return undefined;
    const value = element.getElementsByTagNameNS(a, "srgbClr")[0]?.getAttribute("val");
    if (value && /^[A-F0-9]{6}$/i.test(value)) return value;
    const token = element.getElementsByTagNameNS(a, "schemeClr")[0]?.getAttribute("val") ?? "";
    return colors.get(({ tx1: "dk1", tx2: "dk2", bg1: "lt1", bg2: "lt2" } as Record<string, string>)[token] ?? token);
  };
  const samples: Partial<DeckTheme>[] = [];
  // Body slides are more representative than a deck's cover or closing slide.
  for (const part of deck.parts.slice(deck.parts.length > 1 ? 1 : 0, 10)) {
    const doc = xml(deck.files[part]);
    const background = readColor(doc.getElementsByTagNameNS(p, "bg")[0]);
    const shapes = Array.from(doc.getElementsByTagNameNS(p, "sp")).slice(0, 16);
    const runs = shapes.map(s => s.getElementsByTagNameNS(a, "rPr")[0]).filter(Boolean);
    const title = runs.reduce<Element | undefined>((best, run) =>
      !best || Number(run.getAttribute("sz")) > Number(best.getAttribute("sz")) ? run : best, undefined);
    const font = title && (title.getElementsByTagNameNS(a, "ea")[0] || title.getElementsByTagNameNS(a, "latin")[0])?.getAttribute("typeface");
    const ink = readColor(title);
    const titleIndex = title ? runs.indexOf(title) : -1;
    const accent = runs.slice(0, titleIndex).map(readColor).find(value => value && value !== ink && value !== background) ??
      shapes.slice(0, 3).map(shape => readColor(shape.getElementsByTagNameNS(p, "spPr")[0])).find(value => value && value !== ink && value !== background);
    samples.push({ ink, accent, body: readColor(runs[titleIndex + 1]), background, font_face: font && !font.startsWith("+") ? font : undefined });
  }
  const result = { ...defaultTheme, ink: colors.get("dk1") ?? defaultTheme.ink, accent: colors.get("accent1") ?? defaultTheme.accent,
    background: colors.get("lt1") ?? defaultTheme.background };
  for (const key of Object.keys(result) as (keyof DeckTheme)[]) {
    const counts = new Map<string, number>();
    for (const sample of samples) { const value = sample[key]; if (value) counts.set(value, (counts.get(value) ?? 0) + 1); }
    const mostCommon = [...counts].sort((left, right) => right[1] - left[1])[0];
    if (mostCommon) result[key] = mostCommon[0];
  }
  return result;
}

function outline(deck: ReturnType<typeof readDeck>, pages: number[]) {
  if (pages.some(page => page > deck.parts.length)) throw new Error("Requested page is outside the presentation.");
  return deck.parts.map((part, i) => {
    const doc = xml(deck.files[part]);
    const shapes = Array.from(doc.getElementsByTagNameNS(p, "sp")).map(shape => {
      const runs = Array.from(shape.getElementsByTagNameNS(a, "t")).map(el => el.textContent ?? "").filter(Boolean);
      const placeholder = shape.getElementsByTagNameNS(p, "ph")[0]?.getAttribute("type");
      const size = Math.max(0, ...Array.from(shape.getElementsByTagNameNS(a, "rPr")).slice(0, 100).map(el => Number(el.getAttribute("sz")) || 0));
      return { runs, rank: placeholder === "title" || placeholder === "ctrTitle" ? Infinity : size };
    }).filter(shape => shape.runs.length);
    const title = shapes.reduce((best, current) => !best || current.rank > best.rank ? current : best, undefined as typeof shapes[number] | undefined);
    return { page: i + 1, title: title?.runs.join("").slice(0, 140) ?? "",
      ...(pages.includes(i + 1) ? { text: shapes.flatMap(shape => shape.runs).slice(0, 100).map(value => value.slice(0, 500)) } : {}) };
  });
}
export function inspectDeck(bytes: Uint8Array, pages: number[]) { return outline(readDeck(bytes), pages); }
export function inspectPresentation(bytes: Uint8Array, pages: number[]) {
  const deck = readDeck(bytes);
  return { theme: sourceTheme(deck), slides: outline(deck, pages) };
}

// Synchronize manually typed page fractions only when the deck itself proves the convention.
// Other bottom labels, body ratios, fields and ambiguous duplicate placements are left intact.
function updatePageNumbers(deck: ReturnType<typeof readDeck>, order: string[], contentAdditions: Set<string>) {
  const { parts, files, width, height } = deck;
  type Match = { index: number; text: string };
  const patterns = new Map<string, Map<string, Match | null>>();
  const fraction = /^(\s*)(\d{1,4})(\s*[/／]\s*)(\d{1,4})(\s*)$/;
  const shapes = (doc: Document) => Array.from(doc.getElementsByTagNameNS(p, "sp"));
  for (const [page, part] of parts.entries()) {
    shapes(xml(files[part])).forEach((shape, index) => {
      if ((shape.parentNode as Element | null)?.localName !== "spTree" || shape.getElementsByTagNameNS(a, "fld").length) return;
      const runs = shape.getElementsByTagNameNS(a, "t");
      const value = runs.length === 1 ? runs[0]!.textContent ?? "" : "";
      const match = fraction.exec(value);
      if (!match || Number(match[2]) !== page + 1 || Number(match[4]) !== parts.length) return;
      const offset = shape.getElementsByTagNameNS(a, "off")[0], extent = shape.getElementsByTagNameNS(a, "ext")[0];
      if (!offset || !extent) return;
      const coordinates = [offset.getAttribute("x"), offset.getAttribute("y"), extent.getAttribute("cx"), extent.getAttribute("cy")];
      const [x, y, w, h] = coordinates.map(value => Number(value) / coordinateUnit);
      if (!(x! >= 0 && y! >= .86 * height && w! > 0 && w! <= .35 * width && h! > 0 && h! <= .1 * height && y! + h! <= 1.01 * height)) return;
      const key = JSON.stringify([...coordinates, match[1], match[3], match[5]]);
      const group = patterns.get(key) ?? new Map<string, Match | null>();
      group.set(part, group.has(part) ? null : { index, text: value });
      patterns.set(key, group);
    });
  }
  const majorities = [...patterns.values()].filter(group => group.size >= Math.max(3, Math.floor(parts.length / 2) + 1) && [...group.values()].every(Boolean));
  if (majorities.length !== 1) return;
  const group = majorities[0]!, [samplePart, sample] = [...group][0]!;
  const template = shapes(xml(files[samplePart]))[sample!.index]!;
  // Cloning is safe only for self-contained text shapes. Source updates need no new relationships.
  const cloneSafe = !template.getElementsByTagNameNS("*", "extLst").length && !template.getElementsByTagNameNS(p, "ph").length &&
    ![template, ...Array.from(template.getElementsByTagName("*"))].some(node => Array.from(node.attributes).some(attr => attr.namespaceURI === r));
  let pad = 1;
  for (const match of group.values()) {
    const digits = fraction.exec(match!.text)![2]!;
    if (digits.startsWith("0")) pad = Math.max(pad, digits.length);
  }
  for (const [current, part] of order.entries()) {
    const original = group.get(part);
    if (!original && (!cloneSafe || !contentAdditions.has(part))) continue;
    const doc = xml(files[part], !!original);
    const shape = original ? shapes(doc)[original.index]! : doc.importNode(template, true) as Element;
    const run = shape.getElementsByTagNameNS(a, "t")[0]!;
    const format = fraction.exec(run.textContent!)!;
    const denominator = String(order.length).padStart(format[4]!.startsWith("0") ? format[4]!.length : 1, "0");
    const updated = format[1]! + String(current + 1).padStart(pad, "0") + format[3]! + denominator + format[5]!;
    if (original) {
      // Preserve the exact source XML outside this text run, including newlines in all other shapes.
      const raw = new TextDecoder().decode(files[part]);
      const { lineNumber, columnNumber } = run as Element & { lineNumber: number; columnNumber: number };
      const lines = /\r\n|\r|\n/g;
      let lineStart = 0;
      for (let i = 1; i < lineNumber && lines.exec(raw); i++) lineStart = lines.lastIndex;
      const start = lineStart + columnNumber - 1;
      const tag = "<" + run.tagName + ">", content = tag + original.text + "</" + run.tagName + ">";
      if (raw.startsWith(content, start)) {
        const textStart = start + tag.length;
        const bom = files[part]![0] === 0xef && files[part]![1] === 0xbb && files[part]![2] === 0xbf ? "\uFEFF" : "";
        files[part] = strToU8(bom + raw.slice(0, textStart) + updated + raw.slice(textStart + original.text.length));
        continue;
      }
    }
    run.textContent = updated;
    if (!original) {
      const latest = Array.from(doc.getElementsByTagNameNS(p, "cNvPr")).reduce((n, e) => Math.max(n, Number(e.getAttribute("id")) || 0), 0);
      const properties = shape.getElementsByTagNameNS(p, "cNvPr")[0]!;
      properties.setAttribute("id", String(latest + 1)); properties.setAttribute("name", "Page number");
      doc.getElementsByTagNameNS(p, "spTree")[0]!.appendChild(shape);
    }
    files[part] = serialize(doc);
  }
}

// Geometry is generated once locally. Only titles and content go through the model.
async function renderSlides(slides: SlideSpec[], width: number, height: number, theme: DeckTheme) {
  const deck = new PptxGenJS();
  deck.defineLayout({ name: "Content", width, height }); deck.layout = "Content";
  deck.title = slides[0]?.title ?? ""; deck.author = "CCAGENT";
  deck.theme = { headFontFace: theme.font_face, bodyFontFace: theme.font_face };
  const margin = width * .065, inner = width - 2 * margin;
  const { accent, ink, body, background } = theme;
  const scale = Math.min(width / 13.333, height / 7.5);
  for (const spec of slides) {
    const slide = deck.addSlide();
    const items = spec.items ?? [], layout = spec.layout ?? (items.length ? "list" : "title");
    if (layout === "title" && items.length || layout !== "title" && !items.length) throw new Error("Content slides need items; use title layout for a divider without items.");
    if (layout === "columns" && items.length > 3) throw new Error("Use two or three items for a columns slide.");
    slide.background = { color: layout === "title" ? ink : background };
    const textbox = (value: string, x: number, y: number, w: number, h: number, font: number, color: string, bold = false) =>
      slide.addText(value, { x, y, w, h, fontFace: theme.font_face, fontSize: font * scale, color, bold, margin: 0, fit: "shrink", valign: "middle" });
    const rect = (x: number, y: number, w: number, h: number, color: string) =>
      slide.addShape(deck.ShapeType.rect, { x, y, w, h, line: { color, transparency: 100 }, fill: { color } });
    if (layout === "title") {
      rect(margin, height * .27, width * .085, height * .012, accent);
      textbox(spec.title, margin, height * .35, inner, height * .22, 38, background, true);
      if (spec.subtitle) textbox(spec.subtitle, margin, height * .61, inner, height * .13, 19, background);
      continue;
    }
    rect(margin, height * .042, width * .072, height * .006, accent);
    textbox(spec.title, margin, height * .06, inner, height * .15, 29, ink, true);
    if (spec.subtitle) textbox(spec.subtitle, margin, height * .21, inner, height * .085, 15, body);
    const top = (spec.subtitle ? .335 : .245) * height, available = height * .92 - top;
    if (layout === "columns") {
      const gap = width * .025, cell = (inner - gap * (items.length - 1)) / items.length;
      items.forEach((item, i) => {
        const x = margin + i * (cell + gap);
        rect(x, top, cell, height * .009, accent);
        if (item.heading) textbox(item.heading, x, top + .06 * height, cell, available * .21, 21, accent, true);
        textbox(item.text, x, top + (item.heading ? available * .33 : available * .08), cell, available * (item.heading ? .64 : .88), 18, body);
      });
    } else {
      const row = available / items.length;
      items.forEach((item, i) => {
        const y = top + i * row;
        if (i) slide.addShape(deck.ShapeType.line, { x: margin, y, w: inner, h: 0, line: { color: body, transparency: 75, width: .6 * scale } });
        if (layout === "steps") textbox(String(i + 1), margin, y + row * .1, width * .052, row * .8, 20, accent, true);
        const x = margin + (layout === "steps" ? width * .068 : 0), used = x - margin;
        if (item.heading) {
          const label = inner * .28;
          textbox(item.heading, x, y + row * .08, label - width * .012, row * .83, 18, accent, true);
          textbox(item.text, x + label, y + row * .08, inner - label - used, row * .83, 17, body);
        } else textbox(item.text, x, y + row * .08, inner - used, row * .83, 18, body);
      });
    }
  }
  return new Uint8Array(await deck.write({ outputType: "uint8array", compression: true }) as Uint8Array);
}

export async function composeDeck(input: ComposeInput, bytes?: Uint8Array): Promise<Uint8Array> {
  const slides = input.slides ?? [], edits = input.text_edits ?? [], boxEdits = input.text_box_edits ?? [];
  if (!slides.length && !edits.length && !boxEdits.length) throw new Error("Supply slides, text_edits or text_box_edits.");
  if (!bytes) {
    if (edits.length || boxEdits.length || input.insert_after !== undefined || slides.some(s => s.after_page !== undefined)) throw new Error("Insertion positions and edits require a source presentation.");
    const generated = await renderSlides(slides, 13.333333, 7.5, { ...defaultTheme, ...input.theme });
    const files = unpack(generated), types = xml(files["[Content_Types].xml"]);
    if (!removeUnusedMasterOverrides(files, types)) return generated;
    files["[Content_Types].xml"] = serialize(types);
    return zipSync(files, { level: 4 });
  }
  const deck = readDeck(bytes), { files, parts, ids } = deck;
  if (Object.keys(files).some(name => name.startsWith("_xmlsignatures/"))) throw new Error("Cannot modify a digitally signed source.");
  const types = xml(files["[Content_Types].xml"]);
  if ((slides.length || edits.length) && removeUnusedMasterOverrides(files, types)) files["[Content_Types].xml"] = serialize(types);
  const byPart = new Map<string, typeof boxEdits>();
  for (const edit of boxEdits) {
    const part = parts[edit.page - 1];
    if (!part || parts.indexOf(part) !== parts.lastIndexOf(part)) throw new Error("Expected a unique source slide for page " + edit.page + ".");
    const group = byPart.get(part) ?? [];
    group.push(edit);
    byPart.set(part, group);
  }
  for (const [part, group] of byPart) {
    const original = files[part]!;
    files[part] = resizeTextBoxes(original, xml(original, true), group, Math.round(deck.width * coordinateUnit), Math.round(deck.height * coordinateUnit));
  }
  for (const edit of edits) {
    const part = parts[edit.page - 1];
    if (!part) throw new Error("No such source page: " + edit.page);
    const doc = xml(files[part]);
    const matches = Array.from(doc.getElementsByTagNameNS(a, "t")).filter(node => node.textContent === edit.find);
    if (matches.length !== 1) throw new Error("Text edit must match one exact text run on source page " + edit.page + ". Use InspectPowerPoint with pages to see the current text.");
    matches[0]!.textContent = edit.replace; files[part] = serialize(doc);
  }
  if (slides.length) {
    if (!parts.length) throw new Error("Cannot inherit a layout from an empty source.");
    if (deck.presentation.getElementsByTagNameNS("*", "sectionLst").length) throw new Error("Sectioned decks require a section-aware authoring workflow.");
    const additions = readDeck(await renderSlides(slides, deck.width, deck.height, { ...sourceTheme(deck), ...input.theme }));
    const reserved = new Set(Array.from(types.getElementsByTagNameNS(ct, "Override")).map(el => el.getAttribute("PartName")));
    let partNumber = 0, relNumber = 0;
    let slideId = ids.reduce((max, el) => Math.max(max, Number(el.getAttribute("id")) || 0), 255);
    const newRelationships = () => deck.relations.createElementNS(rels, "Relationship");
    const partsById = new Map(ids.map((id, i) => [id.getAttribute("id"), parts[i]!]));
    const contentAdditions = new Set<string>();
    for (const [i, slide] of slides.entries()) {
      const after = slide.after_page ?? input.insert_after ?? parts.length;
      if (!Number.isInteger(after) || after < 0 || after > parts.length) throw new Error("after_page must identify a boundary in the original deck (0 to " + parts.length + ").");
      const reference = parts[Math.max(0, after - 1)]!;
      const refRels = xml(files[posix.join(posix.dirname(reference), "_rels", posix.basename(reference) + ".rels")]);
      const inherited = Array.from(refRels.getElementsByTagNameNS(rels, "Relationship")).find(el => el.getAttribute("Type") === r + "/slideLayout");
      if (!inherited) throw new Error("No inherited slide layout found.");
      const layout = internalPart(reference, inherited);
      if (!files[layout]) throw new Error("Missing source slide layout.");
      let part: string;
      do { part = "ppt/slides/slide" + (++partNumber) + ".xml"; } while (files[part] || reserved.has("/" + part));
      let relId: string;
      do { relId = "rId" + (++relNumber); } while (deck.byId.has(relId));
      const rel = newRelationships(); rel.setAttribute("Id", relId); rel.setAttribute("Type", r + "/slide"); rel.setAttribute("Target", posix.relative("ppt", part));
      deck.relations.documentElement.appendChild(rel);
      if (++slideId >= 2147483648) throw new Error("Slide identifier range exhausted.");
      const id = deck.presentation.createElementNS(p, "p:sldId"); id.setAttribute("id", String(slideId)); id.setAttributeNS(r, "r:id", relId);
      deck.list.insertBefore(id, ids[after] ?? null);
      partsById.set(String(slideId), part);
      if (slide.items?.length) contentAdditions.add(part);
      const override = types.createElementNS(ct, "Override"); override.setAttribute("PartName", "/" + part);
      override.setAttribute("ContentType", "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"); types.documentElement.appendChild(override);
      // Locally generated shapes have no external content or notes. Reconnect only the layout.
      const slideDoc = xml(additions.files[additions.parts[i]!]);
      slideDoc.documentElement.setAttribute("showMasterSp", "0");
      files[part] = serialize(slideDoc);
      const slideRels = xml(strToU8('<Relationships xmlns="' + rels + '"/>'));
      const layoutRel = slideRels.createElementNS(rels, "Relationship"); layoutRel.setAttribute("Id", "rId1");
      layoutRel.setAttribute("Type", r + "/slideLayout"); layoutRel.setAttribute("Target", posix.relative("ppt/slides", layout));
      slideRels.documentElement.appendChild(layoutRel); files["ppt/slides/_rels/" + posix.basename(part) + ".rels"] = serialize(slideRels);
    }
    const order = Array.from(deck.list.getElementsByTagNameNS(p, "sldId")).map(id => partsById.get(id.getAttribute("id"))!);
    updatePageNumbers(deck, order, contentAdditions);
    files[mainPart] = serialize(deck.presentation); files[mainRels] = serialize(deck.relations); files["[Content_Types].xml"] = serialize(types);
    if (files["docProps/app.xml"]) {
      const app = xml(files["docProps/app.xml"]), count = app.getElementsByTagNameNS("*", "Slides")[0];
      if (count) { count.textContent = String(parts.length + slides.length); files["docProps/app.xml"] = serialize(app); }
    }
  }
  return zipSync(files, { level: 4 });
}
