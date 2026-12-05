import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCCAgentHome, getToolTempRoot, taskScratchScope } from "./paths.js";

type CleanupResult = "removed" | "referenced" | "retained" | "awaiting_delivery";
export interface TaskScratch {
  readonly root: string;
  readonly inUse: boolean;
  withLease<T>(operation: () => Promise<T>): Promise<T>;
  assertAvailable(): Promise<void>;
  cleanup(finalText: string, exportedFiles?: readonly string[]): Promise<CleanupResult>;
}

export function withTaskScratchLease<T>(operation: () => Promise<T>): Promise<T> {
  const scratch = taskScratchScope.getStore();
  return scratch ? scratch.withLease(operation) : operation();
}

export function inTaskScratch<T, R, N>(scratch: TaskScratch, iterator: AsyncGenerator<T, R, N>): AsyncGenerator<T, R, N> {
  return {
    next: (...args: [] | [N]) => taskScratchScope.run(scratch, () => iterator.next(...args)),
    return: value => taskScratchScope.run(scratch, () => iterator.return(value)),
    throw: error => taskScratchScope.run(scratch, () => iterator.throw(error)),
    [Symbol.asyncIterator]() { return this; },
    async [Symbol.asyncDispose]() { await taskScratchScope.run(scratch, () => iterator.return(undefined as R)); },
  };
}

async function directoryIdentity(dir: string) {
  const info = await fs.lstat(dir, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(dir, await fs.realpath(dir)) !== "") {
    throw new Error("CCAGENT task scratch directory was redirected.");
  }
  return { dev: info.dev, ino: info.ino, birth: info.birthtimeNs };
}

type DirectoryIdentity = Awaited<ReturnType<typeof directoryIdentity>>;
function sameDirectory(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  // On filesystems without a creation time, Node may report the mutable ctime instead.
  return a.dev === b.dev && a.ino === b.ino && (a.ino !== 0n || a.birth === b.birth && a.birth !== 0n);
}

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

async function deliveryStatus(answer: string, exportedFiles: readonly string[], root: string, device: bigint, project?: string): Promise<"delivered" | "referenced" | "awaiting_delivery"> {
  // The unique directory name survives absolute paths, Markdown, file URLs, and alternate separators.
  const decoded = answer.replace(/(?:%[\da-f]{2})+/gi, run => {
    try { return decodeURIComponent(run); } catch { return run; }
  });
  const lower = decoded.toLowerCase();
  if (lower.includes(path.basename(root).toLowerCase()) || /(?:\$env:|\$\{?|%)(?:CCAGENT_TMPDIR|TMPDIR|TEMP|TMP)\b/i.test(decoded)) return "referenced";
  const delivered = new Set<string>();
  const projectRoot = project && await fs.realpath(project).catch(() => undefined);
  const candidates = exportedFiles.map(file => ({ file, native: true }));
  // A project link may be a symlink back into scratch. Conversely, a valid project
  // link explicitly delivers its own file even if a staging copy has the same name.
  for (const match of answer.matchAll(/\]\((?:<([^>\n]+)>|([^)\n]+))\)/g)) {
    candidates.push({ file: (match[1] ?? match[2]!).trim(), native: false });
  }
  for (const { file, native } of candidates) {
    let candidate = file;
    try {
      if (/^file:/i.test(candidate)) candidate = fileURLToPath(candidate);
      else if (!native) candidate = decodeURIComponent(candidate);
    } catch { continue; }
    if (candidate.includes("\0") || /^\w+:\/\/|^[\\/]{2}/.test(candidate)) continue;
    if (!path.isAbsolute(candidate) && !project) continue;
    const actual = await fs.realpath(path.resolve(project ?? root, candidate)).catch(() => undefined);
    if (!actual) continue;
    if (within(root, actual)) return "referenced";
    if ((native || projectRoot && within(projectRoot, actual)) && (await fs.stat(actual)).isFile()) {
      delivered.add(path.basename(candidate).toLowerCase());
    }
  }

  // Preserve a result named only by its filename when it could still reside in scratch.
  async function mentionsFile(dir: string): Promise<boolean> {
    if ((await directoryIdentity(dir)).dev !== device) throw new Error("Unexpected task scratch mount.");
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      const name = item.name.toLowerCase();
      if (!delivered.has(name) && path.extname(name) && lower.includes(name)) return true;
      if (item.isDirectory() && !item.isSymbolicLink() && await mentionsFile(path.join(dir, item.name))) return true;
    }
    return false;
  }
  if (/\.[\p{L}\d]/u.test(decoded) && await mentionsFile(root)) return "referenced";
  if (delivered.size || (await fs.readdir(root)).every(name => name === ".ccagent-owner")) return "delivered";
  return "awaiting_delivery";
}

/** Remove entries in the detached private tree. Unlink links themselves and stay on the same device. */
async function removeTree(dir: string, expected: DirectoryIdentity): Promise<void> {
  const verifyDirectory = async () => {
    if (!sameDirectory(await directoryIdentity(dir), expected)) throw new Error("CCAGENT task scratch changed during cleanup.");
  };
  await verifyDirectory();
  for (const name of await fs.readdir(dir)) {
    await verifyDirectory();
    const entry = path.join(dir, name);
    const info = await fs.lstat(entry, { bigint: true });
    if (info.isDirectory() && !info.isSymbolicLink()) {
      if (info.dev !== expected.dev) throw new Error("CCAGENT task scratch contains a mounted directory.");
      await removeTree(entry, { dev: info.dev, ino: info.ino, birth: info.birthtimeNs });
    }
    else await fs.unlink(entry);
  }
  await verifyDirectory();
  await fs.rmdir(dir);
}

export async function createTaskScratch(project?: string): Promise<TaskScratch> {
  const home = getCCAgentHome();
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const parent = path.join(await fs.realpath(home), "tmp");
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const parentId = await directoryIdentity(parent);
  const root = await fs.mkdtemp(path.join(parent, "task-"));
  const rootId = await directoryIdentity(root);
  const nonce = randomUUID();
  const marker = ".ccagent-owner";
  await fs.writeFile(path.join(root, marker), nonce, { flag: "wx", mode: 0o600 });
  let cleanup: Promise<CleanupResult> | undefined;
  let activeLeases = 0;

  async function verify(dir: string) {
    const parentNow = await directoryIdentity(parent);
    const now = await directoryIdentity(dir);
    if (path.dirname(dir) !== parent || !sameDirectory(parentNow, parentId) || !sameDirectory(now, rootId)) {
      throw new Error("CCAGENT task scratch directory was replaced.");
    }
    const ownerFile = path.join(dir, marker);
    const info = await fs.lstat(ownerFile);
    if (!info.isFile() || info.nlink !== 1 || info.size !== nonce.length || await fs.readFile(ownerFile, "utf8") !== nonce) {
      throw new Error("CCAGENT task scratch ownership could not be verified.");
    }
  }

  async function retire(finalText: string, exportedFiles: readonly string[]): Promise<CleanupResult> {
    if (!finalText.trim() && !exportedFiles.length) return "awaiting_delivery";
    const detached = path.join(parent, ".cleanup-" + randomUUID());
    let moved = false;
    try {
      await verify(root);
      const evidence = await deliveryStatus(finalText, exportedFiles, root, rootId.dev, project);
      if (evidence !== "delivered") return evidence;
      await verify(root);
      // Moving the directory first prevents a late writer at the original pathname
      // from adding files while cleanup walks it. Recheck the actual object moved.
      await fs.rename(root, detached);
      moved = true;
      await verify(detached);
      await removeTree(detached, rootId);
      return "removed";
    } catch {
      if (moved) {
        try {
          const missing = await fs.lstat(root).then(() => false, (e: NodeJS.ErrnoException) => e.code === "ENOENT");
          if (missing && sameDirectory(await directoryIdentity(parent), parentId) && sameDirectory(await directoryIdentity(detached), rootId)) {
            await fs.rename(detached, root);
          }
        } catch { /* Keep any surviving entries when another process changes their path or identity. */ }
      }
      return "retained";
    }
  }

  return {
    root,
    get inUse() { return activeLeases > 0; },
    async withLease(operation) {
      if (cleanup) throw new Error("CCAGENT task scratch has already been finalized.");
      activeLeases++;
      try { return await operation(); } finally { activeLeases--; }
    },
    async assertAvailable() {
      if (cleanup) throw new Error("CCAGENT task scratch has already been finalized.");
      await verify(root);
    },
    cleanup(finalText, exportedFiles = []) {
      if (activeLeases > 0) return Promise.resolve("retained");
      return cleanup ??= retire(finalText, exportedFiles).then(result => {
        if (result === "awaiting_delivery") cleanup = undefined;
        return result;
      });
    },
  };
}

/**
 * Select the task's private temp directory and return environment
 * variables for a shell subprocess. These values intentionally win over
 * inherited and settings-provided TEMP variables: otherwise a command can
 * create a file that the next file-tool call is forbidden to inspect.
 */
export async function prepareToolTempEnvironment(): Promise<Record<string, string>> {
  const root = getToolTempRoot();
  const scratch = taskScratchScope.getStore();
  if (scratch) await scratch.assertAvailable();
  else await fs.mkdir(root, { recursive: true });
  return {
    CCAGENT_TMPDIR: root,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
  };
}
