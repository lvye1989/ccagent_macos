import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { openPowerPointBatch, type PowerPointBatchResult } from "../../tools/powerpointBatch.js";
import { maxFingerprintInput, slideSignatures, hasStaticRelationships } from "./version.js";

export interface PresentationReviewOptions {
  source: string;
  phase: "draft" | "final";
  scratchRoot: string;
  scopeId: string;
  signal?: AbortSignal;
  /** The calling foreground QueryEngine releases sessions when its task finishes. */
  managedLifetime?: boolean;
}

export interface PresentationReview extends Omit<PowerPointBatchResult, "presentationOpens"> {
  phase: PresentationReviewOptions["phase"];
  version: string;
  checkedPages: number[];
  changedPages: number[];
  presentationOpens: number;
  cacheHit: boolean;
  previewDir: string;
  /** Includes startup/teardown of this review's worker and the immutable snapshot. */
  elapsedMs?: { open: number; close: number; total: number };
}

type NativeSession = Awaited<ReturnType<typeof openPowerPointBatch>>;
type OpenSession = (source: string, options: { signal?: AbortSignal }) => Promise<Pick<NativeSession, "run" | "close">>;
interface Baseline {
  version: string;
  signatures?: string[];
  slideCount: number;
  widthPt: number;
  heightPt: number;
}
interface Version {
  hash: string;
  snapshot: string;
  cacheable: boolean;
  signatures?: string[];
  session?: Pick<NativeSession, "run" | "close">;
  cached?: { result: PresentationReview; artifacts: Map<string, string> };
}
interface WorkingDeck {
  scratch: string;
  tail: Promise<void>;
  version?: Version;
  idle?: NodeJS.Timeout;
  managed?: boolean;
}

const pathKey = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;
const pageNumbers = (n: number) => Array.from({ length: n }, (_, index) => index + 1);
export async function fileHash(file: string, signal?: AbortSignal) {
  const digest = createHash("sha256");
  for await (const buffer of createReadStream(file, { signal })) digest.update(buffer);
  return digest.digest("hex");
}
async function verifiedArtifact(file: string, staging: string, format: "png" | "pdf", signal?: AbortSignal) {
  if (pathKey(path.dirname(file)) !== pathKey(staging) || pathKey(await fs.realpath(file)) !== pathKey(file)) {
    throw new Error("PowerPoint returned an unexpected output location.");
  }
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size < 24) throw new Error(`PowerPoint produced an empty or incomplete ${format.toUpperCase()}.`);
  const handle = await fs.open(file, "r");
  try {
    const prefix = Buffer.alloc(24);
    await handle.read(prefix, 0, prefix.length, 0);
    if (format === "png" && !(prefix.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) &&
        prefix.toString("ascii", 12, 16) === "IHDR" && prefix.readUInt32BE(16) && prefix.readUInt32BE(20))) {
      throw new Error("PowerPoint produced an invalid PNG preview.");
    }
    if (format === "pdf") {
      const footer = Buffer.alloc(Math.min(stat.size, 1024));
      await handle.read(footer, 0, footer.length, stat.size - footer.length);
      if (prefix.toString("ascii", 0, 5) !== "%PDF-" || !footer.includes("%%EOF")) throw new Error("PowerPoint produced an incomplete PDF.");
    }
  } finally { await handle.close(); }
  return fileHash(file, signal);
}
async function release(version?: Version) {
  const session = version?.session;
  if (version) version.session = undefined;
  if (session) await session.close();
}

export class PresentationReviewer {
  private readonly working = new Map<string, WorkingDeck>();
  // No paths to temporary outputs or open PowerPoint objects survive task disposal. Only page digests
  // remain for a bounded set of session/source pairs, so a follow-up edit can still be checked locally.
  private readonly baselines = new Map<string, Baseline>();

  constructor(private readonly open: OpenSession = openPowerPointBatch, private readonly idleMs = 5 * 60_000) {}

  async review(options: PresentationReviewOptions): Promise<PresentationReview> {
    const started = performance.now();
    let openMs = 0, closeMs = 0;
    const closeSession = async (version?: Version) => {
      if (!version?.session) return;
      const from = performance.now();
      await release(version);
      closeMs += performance.now() - from;
    };
    const { phase, signal, scopeId } = options;
    signal?.throwIfAborted();
    const source = await fs.realpath(options.source);
    const scratch = await fs.realpath(options.scratchRoot);
    const baselineKey = JSON.stringify([scopeId, pathKey(source)]);
    const key = JSON.stringify([baselineKey, pathKey(scratch)]);
    let work = this.working.get(key);
    if (!work) { work = { scratch, tail: Promise.resolve() }; this.working.set(key, work); }
    const deck = work;
    if (options.managedLifetime) deck.managed = true;
    clearTimeout(deck.idle);
    const job = deck.tail.then(async () => {
      clearTimeout(deck.idle);
      signal?.throwIfAborted();
      const version = await fileHash(source, signal);
      if (deck.version?.hash !== version) {
        await closeSession(deck.version);
        deck.version = undefined;
        const area = await fs.mkdtemp(path.join(scratch, "powerpoint-"));
        const snapshot = path.join(area, "revision.pptx");
        await fs.copyFile(source, snapshot);
        if (await fileHash(snapshot, signal) !== version) throw new Error("The presentation changed while the review snapshot was being made. Retry the latest version.");
        const size = (await fs.stat(snapshot)).size;
        const signatures = size <= maxFingerprintInput ? slideSignatures(await fs.readFile(snapshot)) : undefined;
        const cacheable = Boolean(signatures) || await hasStaticRelationships(snapshot, signal);
        deck.version = { hash: version, snapshot, signatures, cacheable };
      }
      const current = deck.version;
      const previous = this.baselines.get(baselineKey);
      const sigs = current.signatures;
      const localized = sigs && previous?.signatures?.length === sigs.length;
      const changed = sigs && (localized
        ? pageNumbers(sigs.length).filter(page => sigs[page - 1] !== previous!.signatures![page - 1])
        : pageNumbers(sigs.length));

      let damagedCache = false;
      const cached = current.cached;
      if (current.cacheable && cached && (cached.result.phase === "final" || phase === "draft")) {
        const intact = await this.intact(cached, signal);
        if (intact) {
          if (await fileHash(source, signal) !== version) throw new Error("The presentation changed during cached verification. Review the latest version.");
          return { ...cached.result, phase, changedPages: changed ?? [], checkedPages: [], presentationOpens: 0, cacheHit: true,
            operationMs: { inspect: 0, png: 0, pdf: 0 } };
        }
        current.cached = undefined;
        damagedCache = true;
      }
      if (!damagedCache && phase === "draft" && changed?.length === 0 && previous) {
        return { phase, version, ...this.dimensions(previous), changedPages: [], checkedPages: [], slides: [],
          presentationOpens: 0, cacheHit: true, previewDir: path.dirname(current.snapshot) };
      }
      // Draft reviews use the thin change set. Final reviews always traverse the actual whole
      // current deck, including after an incremental draft on the same open snapshot.
      const selection = phase === "final" || !changed || damagedCache ? "all" : changed;
      const stage = await fs.mkdtemp(path.join(path.dirname(current.snapshot), "review-"));
      const pdf = phase === "final" ? path.join(stage, "presentation.pdf") : undefined;
      const opens = current.session ? 0 : 1;
      try {
        if (!current.session) {
          if (await fileHash(current.snapshot, signal) !== version) {
            deck.version = undefined;
            throw new Error("The private PowerPoint snapshot changed. Retry the original presentation.");
          }
          const from = performance.now();
          current.session = await this.open(current.snapshot, { signal });
          openMs += performance.now() - from;
        }
        const native = await current.session.run({ slides: selection, previewDir: stage, pdfPath: pdf, signal });
        const pages = selection === "all" ? pageNumbers(native.slideCount) : [...selection];
        if (!Number.isSafeInteger(native.slideCount) || native.slideCount <= 0 || (sigs && sigs.length !== native.slideCount) ||
            !Number.isFinite(native.widthPt) || !Number.isFinite(native.heightPt) || native.widthPt <= 0 || native.heightPt <= 0 ||
            native.slides.length !== pages.length || native.slides.some((slide, i) => slide.page !== pages[i])) {
          throw new Error("PowerPoint did not verify the requested pages of this presentation.");
        }
        const artifacts = new Map<string, string>();
        for (const slide of native.slides) {
          const expected = path.join(stage, `slide-${slide.page}.png`);
          if (!slide.previewPath || pathKey(expected) !== pathKey(slide.previewPath)) throw new Error("A PowerPoint preview belongs to the wrong page.");
          artifacts.set(expected, await verifiedArtifact(expected, stage, "png", signal));
        }
        if (pdf) {
          if (!native.pdfPath || pathKey(native.pdfPath) !== pathKey(pdf)) throw new Error("PowerPoint did not export the final PDF.");
          artifacts.set(pdf, await verifiedArtifact(pdf, stage, "pdf", signal));
        }
        if (await fileHash(source, signal) !== version) throw new Error("The presentation changed before verification finished. Review the latest version.");
        const result: PresentationReview = { ...native, phase, version, presentationOpens: opens, cacheHit: false,
          checkedPages: pages, changedPages: changed ?? pageNumbers(native.slideCount), previewDir: stage };
        current.cached = { result, artifacts };
        if (!result.slides.some(slide => slide.issues.some(issue => issue.severity === "error"))) {
          this.baselines.delete(baselineKey);
          this.baselines.set(baselineKey, { version, signatures: sigs, ...this.dimensions(result) });
          if (this.baselines.size > 96) this.baselines.delete(this.baselines.keys().next().value!);
        }
        if (phase === "final") await closeSession(current);
        return result;
      } catch (error) {
        await release(current).catch(() => {});
        throw error;
      }
    });
    const cleanup = job.finally(() => this.scheduleIdleRelease(deck));
    deck.tail = cleanup.then(() => {}, () => {});
    const result = await cleanup;
    return { ...result, elapsedMs: { open: openMs, close: closeMs, total: performance.now() - started } };
  }

  private scheduleIdleRelease(deck: WorkingDeck) {
    clearTimeout(deck.idle);
    const current = deck.version;
    if (deck.managed || !current?.session) return;
    deck.idle = setTimeout(() => {
      deck.tail = deck.tail.then(async () => {
        if (!deck.managed && current === deck.version) await release(current);
      }).catch(() => {});
    }, this.idleMs).unref();
  }

  /** A foreground submission has ended while background tools may still be using its scratch. */
  async idle(scratchRoot: string) {
    if (!this.working.size) return;
    const scratch = pathKey(await fs.realpath(scratchRoot).catch(() => path.resolve(scratchRoot)));
    for (const deck of this.working.values()) {
      if (pathKey(deck.scratch) !== scratch) continue;
      deck.managed = false;
      this.scheduleIdleRelease(deck);
    }
  }

  private dimensions(item: Pick<Baseline, "slideCount" | "widthPt" | "heightPt">) {
    return { slideCount: item.slideCount, widthPt: item.widthPt, heightPt: item.heightPt };
  }

  private async intact(cached: NonNullable<Version["cached"]>, signal?: AbortSignal) {
    try {
      for (const [file, hash] of cached.artifacts) {
        if (pathKey(await fs.realpath(file)) !== pathKey(file) || await fileHash(file, signal) !== hash) return false;
      }
      return true;
    } catch { signal?.throwIfAborted(); return false; }
  }

  async close(scratchRoot: string) {
    if (!this.working.size) return;
    const scratch = pathKey(await fs.realpath(scratchRoot).catch(() => path.resolve(scratchRoot)));
    const disposals: Promise<void>[] = [];
    for (const [key, deck] of this.working) {
      if (pathKey(deck.scratch) !== scratch) continue;
      clearTimeout(deck.idle);
      const disposed = deck.tail.then(async () => {
        clearTimeout(deck.idle);
        await release(deck.version);
        deck.version = undefined;
      });
      deck.tail = disposed.catch(() => {});
      const tail = deck.tail;
      disposals.push(disposed.finally(() => { if (deck.tail === tail) this.working.delete(key); }));
    }
    await Promise.all(disposals);
  }
}

const reviewer = new PresentationReviewer();
export const reviewPresentation = (options: PresentationReviewOptions): Promise<PresentationReview> => reviewer.review(options);
export const closePresentationReviews = (scratchRoot: string): Promise<void> => reviewer.close(scratchRoot);
export const idlePresentationReviews = (scratchRoot: string): Promise<void> => reviewer.idle(scratchRoot);
