import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { posix } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import { Unzip, UnzipInflate, unzipSync } from "fflate";

const maxPackageBytes = 192 * 1024 * 1024;
export const maxFingerprintInput = 96 * 1024 * 1024;

function hex(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function parseXml(data: Uint8Array) {
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(data);
  if (/<!DOCTYPE/i.test(xml)) throw new Error("Unsupported XML declaration.");
  return new DOMParser({ errorHandler: () => { throw new Error("Invalid package XML."); } }).parseFromString(xml, "application/xml");
}

// Large decks can still reuse a byte-identical final export. Read only OPC relationships without
// inflating the large video, audio or image parts that made a full set of page digests impractical.
class RelationshipInflater extends UnzipInflate {
  private readonly include: boolean;
  constructor(name: string) { super(); this.include = name.endsWith(".rels"); }
  override push(data: Uint8Array, final: boolean) {
    if (this.include) super.push(data, final);
    else if (final) this.ondata(null, new Uint8Array(), true);
  }
}

export async function hasStaticRelationships(file: string, signal?: AbortSignal): Promise<boolean> {
  const seen = new Set<string>();
  let total = 0;
  try {
    const zip = new Unzip(entry => {
      if (seen.size >= 20000 || seen.has(entry.name)) throw new Error("Unsupported package index.");
      seen.add(entry.name);
      const metadata = entry.name.endsWith(".rels");
      if (metadata && (entry.originalSize ?? 0) > 2 * 1024 * 1024) throw new Error("Oversized relationship list.");
      const chunks: Uint8Array[] = [];
      entry.ondata = (error, data, final) => {
        if (error) throw error;
        if (!metadata) return;
        total += data.byteLength;
        if (total > 16 * 1024 * 1024) throw new Error("Too much relationship metadata.");
        chunks.push(data);
        if (!final) return;
        const doc = parseXml(Buffer.concat(chunks));
        if (doc.documentElement.localName !== "Relationships") throw new Error("Invalid relationship list.");
        for (const el of Array.from(doc.getElementsByTagNameNS("*", "Relationship"))) {
          const mode = el.getAttribute("TargetMode");
          if (mode === "External" && el.getAttribute("Type")?.endsWith("/hyperlink")) continue;
          if ((mode && mode !== "Internal") || !el.getAttribute("Target") || /^\w+:|^[\\/]{2}/.test(el.getAttribute("Target")!)) {
            throw new Error("Rendering can depend on mutable external resources.");
          }
        }
      };
      entry.start();
    });
    zip.register(RelationshipInflater);
    for await (const chunk of createReadStream(file, { signal })) zip.push(chunk);
    zip.push(new Uint8Array(), true);
    return seen.has("[Content_Types].xml") && seen.has("_rels/.rels") && seen.has("ppt/_rels/presentation.xml.rels");
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

/** Undefined means that page-level reuse cannot be proven; the native reviewer then checks all pages. */
export function slideSignatures(bytes: Uint8Array): string[] | undefined {
  if (bytes.length > maxFingerprintInput) return undefined;
  try {
    let expanded = 0;
    const names = new Set<string>();
    const files = unzipSync(bytes, { filter(entry) {
      if (entry.name.endsWith("/")) return false;
      expanded += entry.originalSize;
      if (expanded > maxPackageBytes || names.size >= 20000 || names.has(entry.name)) throw new Error("Unsupported package size or duplicate part.");
      names.add(entry.name);
      return true;
    } });
    const parse = (name: string) => {
      const data = files[name];
      if (!data || data.length > 12 * 1024 * 1024) throw new Error("Missing or too large XML part.");
      return parseXml(data);
    };
    const relationsName = (part: string) => posix.join(posix.dirname(part), "_rels", posix.basename(part) + ".rels");
    type Relationship = { id: string; type: string; part: string };
    const graph = new Map<string, Relationship[]>();
    const relations = (part: string): Relationship[] => {
      const seen = graph.get(part);
      if (seen) return seen;
      const name = relationsName(part);
      const edges: Relationship[] = [];
      if (names.has(name)) {
        const document = parse(name);
        if (document.documentElement.localName !== "Relationships") throw new Error("Invalid relationship list.");
        for (const el of Array.from(document.getElementsByTagNameNS("*", "Relationship"))) {
          const type = el.getAttribute("Type")?.split("/").pop() ?? "";
          if (el.getAttribute("TargetMode") === "External") {
            if (type !== "hyperlink") throw new Error("Linked external content cannot be fingerprinted.");
            continue;
          }
          const id = el.getAttribute("Id");
          const target = decodeURIComponent((el.getAttribute("Target") ?? "").split("#")[0]);
          const dest = target.startsWith("/") ? posix.normalize(target).slice(1) : posix.join(posix.dirname(part), target);
          if (!id || !target || !names.has(dest)) throw new Error("Unresolved OPC relationship.");
          edges.push({ id, type, part: dest });
        }
      }
      graph.set(part, edges);
      return edges;
    };
    const presentation = "ppt/presentation.xml";
    const ids = parse(presentation).getElementsByTagNameNS("*", "sldIdLst");
    if (ids.length !== 1) return undefined;
    const links = new Map(relations(presentation).filter(edge => edge.type === "slide").map(edge => [edge.id, edge.part]));
    const slides = Array.from(ids[0].childNodes).filter((node): node is Element => node.nodeType === 1).map(node => {
      if (node.localName !== "sldId") throw new Error("Unexpected slide index.");
      const rel = Array.from(node.attributes).find(attr => attr.localName === "id" && attr.namespaceURI?.endsWith("/relationships"));
      const part = rel && links.get(rel.value);
      if (!part) throw new Error("Missing slide part.");
      return part;
    });
    if (!slides.length || new Set(slides).size !== slides.length) return undefined;

    const owned = new Set<string>();
    const hashes = new Map<string, string>();
    const digestParts = (parts: Set<string>) => {
      const digest = createHash("sha256");
      for (const name of [...parts].sort()) {
        let hash = hashes.get(name);
        if (!hash) { hash = hex(files[name]); hashes.set(name, hash); }
        digest.update(name).update("\0").update(hash).update("\0");
      }
      return digest.digest("hex");
    };
    const pageDigests = slides.map(slide => {
      const seen = new Set<string>();
      const queue = [slide];
      while (queue.length) {
        const part = queue.pop()!;
        if (seen.has(part)) continue;
        seen.add(part);
        const metadata = relationsName(part);
        if (names.has(metadata)) seen.add(metadata);
        for (const edge of relations(part)) {
          // Masters enumerate all associated layouts, including siblings that this slide never uses.
          // Notes also link back to their slide; internal slide hyperlinks reference a destination only.
          if (edge.type === "slide" || (part.startsWith("ppt/slideMasters/") && edge.type === "slideLayout")) continue;
          queue.push(edge.part);
        }
      }
      for (const part of seen) owned.add(part);
      return digestParts(seen);
    });
    // Keep unknown/global parts conservative: canvas, embedded fonts, content types, presentation order, etc.
    const globalParts = new Set([...names].filter(name => !owned.has(name) &&
      !/^docProps\/(?:core\.xml|app\.xml|thumbnail\.[^/]+)$/.test(name)));
    // Presentation-level resources (for example table styles or an embedded font) remain global
    // even when an individual slide also references the same part through its own relationships.
    const globals = relations(presentation).filter(edge => !["slide", "slideMaster", "notesMaster"].includes(edge.type))
      .map(edge => edge.part);
    const visited = new Set<string>();
    while (globals.length) {
      const part = globals.pop()!;
      if (visited.has(part)) continue;
      visited.add(part);
      globalParts.add(part);
      const rels = relationsName(part);
      if (names.has(rels)) globalParts.add(rels);
      for (const edge of relations(part)) globals.push(edge.part);
    }
    const globalDigest = digestParts(globalParts);
    return pageDigests.map(digest => hex(globalDigest + digest));
  } catch {
    return undefined;
  }
}
