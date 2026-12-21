import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, readdirSync, unlinkSync } from "node:fs";
import { mkdir, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { HarnessResultStore } from "../../../contracts/tools.ts";
import { CallbackFailure } from "./functions.ts";

const retentionMs = 7 * 24 * 60 * 60 * 1000;
const fileName = /^(\d+)-[a-f0-9]{64}\.out$/;
const expired = () => new CallbackFailure("result_expired", "Stored output has expired. The original outcome is unchanged.");

/** The directory belongs to one session. A reference alone, even if imported
 * from an archive, cannot select another invocation's file or supply a path. */
export function createResultStore(directory: string, sessionId: string, now = Date.now): HarnessResultStore & { close(): void } {
  const root = resolve(directory);
  const pathFor = (owner: { channel: string; invocationId: string }, id: string, expires: number) => {
    const key = createHash("sha256").update(JSON.stringify([sessionId, owner.channel, owner.invocationId, id])).digest("hex");
    return join(root, `${expires}-${key}.out`);
  };

  // Sweep interrupted writes too. One unreferenced timer per active store,
  // rescheduled for the earliest expiry, with a catch-up scan on restart.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Infinity, closed = false;
  function schedule(at: number) {
    if (closed || at >= due) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(sweep, Math.min(retentionMs, Math.max(1, at - now())));
    timer.unref();
  }
  function sweep() {
    due = Infinity;
    if (closed || !existsSync(root)) return;
    try {
      for (const file of readdirSync(root)) {
        const match = fileName.exec(file);
        if (!match) continue;
        const expiry = Number(match[1]);
        if (expiry > now()) schedule(expiry);
        else {
          try { unlinkSync(join(root, file)); }
          catch { schedule(now() + 60_000); }
        }
      }
    } catch { schedule(now() + 60_000); }
  }
  sweep();

  return {
    close() { closed = true; clearTimeout(timer); },
    async write(owner, output, signal) {
      signal.throwIfAborted();
      const expires = now() + retentionMs;
      const resultId = `${expires}-${randomUUID()}`;
      const path = pathFor(owner, resultId, expires);
      await mkdir(root, { recursive: true, mode: 0o700 });
      const file = await open(path, "wx", 0o600);
      let bytes = 0;
      try {
        try {
          for await (const chunk of output instanceof Uint8Array ? [output] : output) {
            signal.throwIfAborted();
            await file.writeFile(chunk);
            bytes += chunk.byteLength;
          }
          await file.sync();
          signal.throwIfAborted();
        } finally { await file.close(); }
      } catch (error) {
        await unlink(path).catch(() => {});
        throw error;
      }
      schedule(expires);
      return { path, reference: { source: "harness", resultId, bytes, retention: "durable", expiresAt: new Date(expires).toISOString() } };
    },
    async read(request, signal) {
      signal.throwIfAborted();
      const { resultId, offset, length } = request;
      const expires = Number(resultId.split("-", 1)[0]);
      if (!Number.isSafeInteger(expires)) throw new CallbackFailure("result_not_found", "Unknown stored result.");
      if (expires <= now()) throw expired();
      const path = pathFor(request, resultId, expires);
      try {
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await file.stat();
          if (!info.isFile()) throw new Error("Invalid result file");
          const buffer = Buffer.alloc(Math.max(0, Math.min(length, info.size - offset)));
          const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
          signal.throwIfAborted();
          const eof = offset + bytesRead >= info.size;
          // A split UTF-8 character belongs to the following byte page.
          const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(0, bytesRead), { stream: !eof });
          return { text, eof, totalBytes: info.size };
        } finally { await file.close(); }
      } catch {
        signal.throwIfAborted();
        if (expires <= now()) throw expired();
        throw new CallbackFailure("result_unavailable", "Stored output is unavailable in this session.");
      }
    },
  };
}
