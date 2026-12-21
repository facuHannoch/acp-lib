import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readlink, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { ExecutionPort } from "../../contracts/execution.ts";

function failure(error: unknown) {
  return { ok: false as const, code: "file_error", message: "File operation failed (" +
    ((error as NodeJS.ErrnoException).code ?? "unknown") + ")." };
}

// Follow links before interpreting "..", including dangling links whose
// destination is to be created. realpath alone requires an existing target.
async function canonical(path: string, signal: AbortSignal) {
  const pending = path.split("/").reverse();
  let current = "/", links = 0;
  while (pending.length) {
    signal.throwIfAborted();
    const part = pending.pop()!;
    if (!part || part === ".") continue;
    if (part === "..") { current = dirname(current); continue; }
    const candidate = join(current, part);
    const info = await lstat(candidate).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info?.isSymbolicLink()) {
      if (++links > 40) throw new Error("Too many symbolic links");
      const target = await readlink(candidate, { encoding: "buffer" });
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(target);
      if (isAbsolute(text)) current = "/";
      pending.push(...text.split("/").reverse());
    } else {
      if (pending.length && info && !info.isDirectory()) throw new Error("Expected a directory");
      current = candidate;
    }
  }
  return current;
}

export const fileOperations: Pick<ExecutionPort, "realpath" | "read" | "writeAtomic"> = {
  async realpath(path, signal) {
    try { return { ok: true, value: await canonical(path, signal) }; }
    catch (error) { signal.throwIfAborted(); return failure(error); }
  },
  async read(path, maxBytes, signal) {
    signal.throwIfAborted();
    const tooLarge = { ok: false as const, code: "file_too_large", message: "File exceeds the edit size limit." };
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile()) return { ok: false, code: "invalid_arguments", message: "Expected a regular file." };
        if (info.size > maxBytes) return tooLarge;
        const bytes = Buffer.alloc(maxBytes + 1);
        let length = 0;
        while (length <= maxBytes) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
          if (!bytesRead) return { ok: true, value: { bytes: bytes.subarray(0, length), mode: info.mode & 0o7777 } };
          length += bytesRead;
        }
        return tooLarge;
      } finally { await file.close(); }
    } catch (error) {
      signal.throwIfAborted();
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { ok: true, value: undefined } : failure(error);
    }
  },
  async writeAtomic(path, bytes, mode, signal) {
    const parent = dirname(path);
    const temp = join(parent, ".edit-" + randomUUID());
    const stale = { ok: false as const, code: "stale", message: "The target path changed." };
    try {
      if (await canonical(path, signal) !== path) return stale;
      if (mode === undefined) await mkdir(parent, { recursive: true });
      const file = await open(temp, "wx", mode === undefined ? 0o666 : 0o600);
      try {
        try {
          await file.writeFile(bytes, { signal });
          if (mode !== undefined) await file.chmod(mode);
          await file.sync();
        } finally { await file.close(); }
        if (await canonical(path, signal) !== path) return stale;
        signal.throwIfAborted();
        await rename(temp, path);
        // The rename already committed. Some filesystems reject directory sync.
        try {
          const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY);
          try { await directory.sync(); } finally { await directory.close(); }
        } catch {}
        return { ok: true, value: undefined };
      } finally { await unlink(temp).catch(() => {}); }
    } catch (error) { signal.throwIfAborted(); return failure(error); }
  },
};
