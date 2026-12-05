import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { powerPointBatchScript } from "./powerpointBatchScript.js";

export interface PowerPointIssue {
  code: string;
  shape: string;
  severity: "warning" | "error";
  detail: string;
}

export interface PowerPointSlideReview {
  page: number;
  shapeCount: number;
  textFrames: number;
  issues: PowerPointIssue[];
  previewPath?: string;
  /** Number of visible, horizontal top-level text bounds compared for overlap. */
  overlapTextCount?: number;
}

interface TextBounds {
  id: number; label: string; excerpt: string;
  x: number; y: number; width: number; height: number;
}

/** Compares rendered text, so overlapping empty text boxes and decorative artwork
 * do not create findings. Rotated or nested frames have incomparable coordinates. */
export function textOverlapWarnings(bounds: TextBounds[]): PowerPointIssue[] {
  const ordered = [...bounds].sort((a, b) => a.x - b.x);
  const findings: PowerPointIssue[] = [];
  for (const [i, left] of ordered.entries()) {
    for (let j = i + 1; j < ordered.length; j++) {
      const right = ordered[j]!;
      if (right.x >= left.x + left.width - 4) break;
      const width = Math.min(left.x + left.width, right.x + right.width) - right.x;
      const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
      if (width <= 4 || height <= 4 ||
          width * height < 0.15 * Math.min(left.width * left.height, right.width * right.height)) continue;
      // Dense layouts can have thousands of overlapping pairs. Bound the diagnostic
      // volume and explicitly tell callers if the sample is incomplete.
      if (findings.length === 45) {
        findings.push({ code: "text_overlap_limit", severity: "warning", shape: "Slide",
          detail: "More overlapping text pairs were found on this page. Only the first 45 are listed." });
        return findings;
      }
      findings.push({ code: "text_overlap", severity: "warning", shape: left.label + " / " + right.label,
        detail: `Rendered text bounds intersect by ${width.toFixed(1)} × ${height.toFixed(1)} pt: ID ${left.id} "${left.excerpt}" and ID ${right.id} "${right.excerpt}" at x=${right.x.toFixed(1)}, y=${Math.max(left.y, right.y).toFixed(1)} pt. Inspect the preview if unintended.` });
    }
  }
  return findings;
}

export interface PowerPointBatchResult {
  slideCount: number;
  widthPt: number;
  heightPt: number;
  presentationOpens: 1;
  slides: PowerPointSlideReview[];
  pdfPath?: string;
  /** Mutually exclusive native operations, measured inside the PowerPoint worker. */
  operationMs?: { inspect: number; png: number; pdf: number };
}

interface WorkerOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PowerPointReviewOptions extends WorkerOptions {
  slides: readonly number[] | "all";
  previewDir: string;
  pdfPath?: string;
  /** Native operations can also be timed independently against the same fixtures. */
  operations?: { inspect?: boolean; render?: boolean };
}

export interface PowerPointBatchSession {
  run(options: PowerPointReviewOptions): Promise<PowerPointBatchResult>;
  close(): Promise<void>;
}

/** sourcePath is an immutable private copy provided by the review coordinator. */
export async function openPowerPointBatch(sourcePath: string, options: WorkerOptions = {}): Promise<PowerPointBatchSession> {
  options.signal?.throwIfAborted();
  if (process.platform !== "win32") throw new Error("Native PowerPoint review requires Windows and Microsoft PowerPoint.");
  if (!path.isAbsolute(sourcePath) || path.extname(sourcePath).toLowerCase() !== ".pptx") {
    throw new Error("PowerPoint review requires an absolute .pptx snapshot path.");
  }
  const command = Buffer.from(powerPointBatchScript, "utf16le").toString("base64");
  const child = spawn(process.env.CCAGENT_POWERSHELL?.trim() || "powershell.exe",
    ["-NoLogo", "-NoProfile", "-STA", "-NonInteractive", "-EncodedCommand", command],
    { stdio: "pipe", windowsHide: true });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let active: { resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined;
  let closing = false;
  let exited = false;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
  const stopped = new Promise<void>(resolve => {
    child.once("close", code => {
      exited = true;
      lines.close();
      active?.reject(new Error(`PowerPoint review worker exited (${code ?? "signal"}).${stderr ? " " + stderr.trim() : ""}`));
      resolve();
    });
  });
  child.once("error", error => active?.reject(error));
  child.stdin.on("error", (error: Error) => active?.reject(error));
  lines.on("line", (line: string) => {
    if (!active) return;
    try {
      const reply = JSON.parse(line) as { ok: boolean; data?: unknown; error?: string };
      if (!reply.ok) throw new Error(reply.error || "PowerPoint review failed.");
      active.resolve(reply.data);
    } catch (error) {
      active.reject(error instanceof Error ? error : new Error(String(error)));
    }
  });

  function close(): Promise<void> {
    if (!closing && !exited) {
      closing = true;
      child.stdin.end();
      // The script observes EOF between slides/shapes and closes its own document.
      // A stuck COM server must never cause other open PowerPoint documents to be killed.
      const grace = setTimeout(() => child.kill(), 15_000);
      grace.unref();
      void stopped.then(() => clearTimeout(grace));
    }
    return stopped;
  }
  async function request<T>(input: object, settings: WorkerOptions): Promise<T> {
    settings.signal?.throwIfAborted();
    if (closing || exited) throw new Error("PowerPoint review session is closed.");
    if (active) throw new Error("A PowerPoint review request is already running.");
    const timeoutMs = settings.timeoutMs ?? options.timeoutMs ?? 180_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid PowerPoint review timeout.");
    const cancel = () => {
      active?.reject(new Error("PowerPoint review was canceled."));
      void close();
    };
    const timeout = setTimeout(() => {
      active?.reject(new Error(`PowerPoint review timed out after ${timeoutMs} ms.`));
      void close();
    }, timeoutMs);
    settings.signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await new Promise<T>((resolve, reject) => {
        active = { resolve: value => resolve(value as T), reject };
        child.stdin.write(JSON.stringify(input) + "\n", "utf8");
      });
    } catch (error) {
      void close();
      throw error;
    } finally {
      active = undefined;
      clearTimeout(timeout);
      settings.signal?.removeEventListener("abort", cancel);
    }
  }

  try {
    await request({ sourcePath }, options);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    async run(review) {
      if (!path.isAbsolute(review.previewDir) || (review.pdfPath && !path.isAbsolute(review.pdfPath))) {
        throw new Error("PowerPoint review output paths must be absolute.");
      }
      if (review.slides !== "all" && (!Array.isArray(review.slides) ||
        review.slides.some(page => !Number.isSafeInteger(page) || page < 1))) {
        throw new Error("Slides must be positive, one-based page numbers.");
      }
      const result = await request<Omit<PowerPointBatchResult, "slides"> & {
        slides: (PowerPointSlideReview & { textBounds: TextBounds[] })[];
      }>({
        slides: review.slides === "all" ? "all" : [...new Set(review.slides)],
        previewDir: review.previewDir, pdfPath: review.pdfPath,
        inspect: review.operations?.inspect !== false, render: review.operations?.render !== false,
      }, review);
      const slides = result.slides.map(({ textBounds, ...slide }) => review.operations?.inspect === false ? slide : {
        ...slide, overlapTextCount: textBounds.length, issues: [...slide.issues, ...textOverlapWarnings(textBounds)],
      });
      return { ...result, slides };
    },
    close,
  };
}

export async function runPowerPointBatch(options: PowerPointReviewOptions & { sourcePath: string }): Promise<PowerPointBatchResult> {
  const session = await openPowerPointBatch(options.sourcePath, options);
  try { return await session.run(options); } finally { await session.close(); }
}
