import type { HarnessResultStore } from "../../../contracts/tools.ts";
import type { RunOutcome } from "../../../contracts/execution.ts";
import type { ToolExecutionResult } from "../../../contracts/loop.ts";

type Stream = "stdout" | "stderr";
type Saved = Awaited<ReturnType<HarnessResultStore["write"]>>;

/** Retain at most the view size from each end, independent of command length. */
function preview(limit: number) {
  let bytes = 0, head = Buffer.alloc(0), tail = Buffer.alloc(0);
  return {
    append(chunk: Uint8Array) {
      bytes += chunk.length;
      if (head.length < limit) head = Buffer.concat([head, chunk.subarray(0, limit - head.length)]);
      tail = Buffer.from(Buffer.concat([tail, chunk.subarray(-limit)]).subarray(-limit));
    },
    view(size: number) {
      if (bytes <= size) return { text: head.toString(), omitted: 0 };
      const half = Math.floor(size / 2);
      const start = new TextDecoder("utf-8", { ignoreBOM: true }).decode(head.subarray(0, half), { stream: true });
      let index = tail.length - half;
      while (index < tail.length && (tail[index]! & 0xc0) === 0x80) index++;
      const end = tail.subarray(index).toString();
      return { text: start + "\n[… omitted …]\n" + end,
        omitted: Math.max(0, bytes - Buffer.byteLength(start) - Buffer.byteLength(end)) };
    },
  };
}

/** Delay file creation until output outgrows the inline view. Store both
 * streams in arrival order. Pipe backpressure keeps queued bytes bounded. */
export function commandOutput(store: HarnessResultStore, owner: { channel: string; invocationId: string },
  limit: number, signal: AbortSignal) {
  const streams = { stdout: preview(limit), stderr: preview(limit) };
  const pending: Uint8Array[] = [];
  let total = 0, writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let saving: Promise<Saved | undefined> | undefined;
  function spill() {
    const pipe = new TransformStream<Uint8Array, Uint8Array>();
    writer = pipe.writable.getWriter();
    saving = store.write(owner, pipe.readable, signal).catch(async () => {
      await pipe.readable.cancel().catch(() => {});
      return undefined;
    });
    // Submit the prefix before either pipe can append a later chunk.
    for (const chunk of pending.splice(0)) void writer.write(chunk).catch(() => {});
  }
  return {
    async output(name: Stream, data: Uint8Array) {
      streams[name].append(data);
      total += data.length;
      if (total <= limit) { pending.push(data.slice()); return; }
      if (!writer) spill();
      await writer!.write(data).catch(() => {});
    },
    async finish(result: RunOutcome): Promise<ToolExecutionResult> {
      const code = result.status === "exited" ? undefined : result.status === "timed_out" ? "tool_timeout"
        : result.status === "interrupted" ? "tool_interrupted" : "execution_uncertain";
      const metadata = result.status === "exited"
        ? { ok: true, exit_code: result.exitCode, ...(result.signal ? { signal: result.signal } : {}) }
        : { ok: false, code, ...result };
      function render(size: number, saved?: Saved) {
        const out = streams.stdout.view(size), err = streams.stderr.view(size);
        return JSON.stringify({ ...metadata, stdout: out.text, stderr: err.text,
          stdout_omitted_bytes: out.omitted, stderr_omitted_bytes: err.omitted,
          ...(saved ? { result_id: saved.reference.resultId, path: saved.path, bytes: saved.reference.bytes, expires_at: saved.reference.expiresAt } : {}) });
      }
      let content = render(limit);
      if (!writer && Buffer.byteLength(content) > limit) spill();
      if (writer) await writer.close().catch(() => {});
      const saved = await saving;
      if (writer && !saved) return { content: JSON.stringify({ ...metadata, ok: false, code: "result_store_failed",
        message: "The command ran but its full output could not be saved. Do not repeat the command automatically." }),
        outcome: { status: "failed", code: "result_store_failed" } };
      if (saved) {
        // Include JSON escaping and the path, ID and exit metadata in every measurement.
        let low = 0, high = limit;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (Buffer.byteLength(render(mid, saved)) <= limit) low = mid;
          else high = mid - 1;
        }
        content = render(low, saved);
      }
      return { content, outcome: { status: code ? "interrupted" : "succeeded", ...(code ? { code } : {}),
        ...(saved ? { reference: saved.reference } : {}) } };
    },
  };
}
