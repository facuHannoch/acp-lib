import type { ConditionalStopParams, ConditionalStopResult, ReminderSessionEvent } from "../contracts/reminders.ts";
import type { ClientTransport, Methods, DurableMethods, InitializeParams, CreateParams, PushParams } from "../contracts/protocol.ts";
import type { EventSink, SessionEventSink } from "../contracts/events.ts";
import { createHash } from "node:crypto";
import type { FunctionCall, FunctionResult, ResultPage, ResultRead } from "../contracts/tools.ts";
import type { WorkerApprovalReader } from "../contracts/worker-approvals.ts";
import { MAX_FRAME_BYTES } from "./protocol/framing.ts";

/** A typed failure a function handler reports to the model (decision 0021). */
export class FunctionError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = "FunctionError"; }
}
/** Runs one authorized call. `signal` aborts when the harness stops waiting
 * (deadline, interrupt, stop): the answer is then ignored. Throw
 * `FunctionError` for a typed failure. Return `{ preview, reference }` for a
 * result the handler stored itself. */
export type FunctionHandler = (call: FunctionCall, signal: AbortSignal) => Promise<FunctionResult> | FunctionResult;
export type ResultReader = (read: ResultRead) => Promise<ResultPage> | ResultPage;

type Calls = Methods & DurableMethods;

export class HarnessClientError extends Error {
  constructor(public readonly code: string, message: string, public readonly expectedOffset?: number,
    public readonly maxBytes?: number, public readonly actualBytes?: number) { super(message); this.name = "HarnessClientError"; }
}

/**
 * Typed host API. A `cancelled` error from `request()` or `modelCalls()` means
 * the caller stopped waiting. The harness may already have applied the request.
 * Aborting sends no cancellation frame.
 */
export class HarnessClient {
  private nextId = 0;
  private closed = false;
  private terminalError = new HarnessClientError("closed", "Client closed");
  private unsubscribeClose = () => {};
  private readonly listeners = new Set<EventSink>();
  private readonly sessionListeners = new Set<SessionEventSink>();
  private readonly wakeListeners = new Set<(event: ReminderSessionEvent) => void>();
  private unsubscribeSession = () => {};
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly unsubscribe: () => void;
  private unsubscribeCallbacks = () => {};
  private functionHandler: FunctionHandler | undefined;
  private workerApprovalReader?: WorkerApprovalReader;
  private resultReader: ResultReader | undefined;
  /** Calls being handled, by invocation ID, so a cancellation reaches the right one. */
  private readonly running = new Map<string, AbortController>();
  constructor(private readonly transport: ClientTransport, private readonly timeoutMs = 30000) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Request timeout must be positive");
    this.unsubscribe = transport.subscribe(message => {
      if ("method" in message) {
        for (const listener of this.listeners) { try { listener(structuredClone(message.params)); } catch { /* Consumer isolation. */ } }
      } else {
        if (message.id === null) return;
        const waiting = this.waiting.get(message.id);
        if (!waiting) return;
        if ("error" in message) waiting.reject(new HarnessClientError(message.error.data.code, message.error.message, message.error.data.expectedOffset,
          message.error.data.maxBytes, message.error.data.actualBytes));
        else waiting.resolve(message.result);
      }
    });
    this.unsubscribeSession = transport.subscribeSession?.(message => {
      const event = message.params;
      if (event.type === "reminders_due") {
        for (const listener of this.wakeListeners) { try { listener(structuredClone(event)); } catch { /* Consumer isolation. */ } }
        return;
      }
      for (const listener of this.sessionListeners) { try { listener(structuredClone(event)); } catch { /* Consumer isolation. */ } }
    }) ?? (() => {});
    this.unsubscribeCallbacks = transport.subscribeCallbacks?.(message => {
      if (message.method === "functions/cancel") { this.running.get(message.params.invocationId)?.abort(new Error(message.params.reason)); return; }
      const answer = (work: () => Promise<unknown>, signal?: AbortSignal) => {
        // Each handler runs in its own task. The answer carries the request's
        // ID, so concurrent calls cannot be mixed up. Nothing is sent for a
        // call the harness already cancelled.
        void (async () => work())().then(result => {
          if (signal?.aborted) return;
          if (new TextEncoder().encode(JSON.stringify(result ?? null)).length > MAX_FRAME_BYTES - 1024) throw new FunctionError("result_too_large", "The result does not fit one protocol frame; store it and return a reference");
          transport.respond?.({ jsonrpc: "2.0", id: message.id, result });
        }).catch(error => {
          if (signal?.aborted) return;
          const code = typeof (error as { code?: unknown })?.code === "string" && (error as { code: string }).code ? (error as { code: string }).code : "handler_failed";
          try { transport.respond?.({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error), data: { code } } }); } catch { /* Connection closed. */ }
        });
      };
      if (message.method === "results/read") {
        const reader = this.resultReader;
        answer(async () => { if (!reader) throw new FunctionError("result_unavailable", "This host stores no results"); return reader(message.params); });
        return;
      }
      if (message.method === "context/worker-approvals/read") {
        answer(async () => {
          try { return this.workerApprovalReader?.(message.params) ?? []; }
          catch { return []; }
        });
        return;
      }
      const names = message.params.policyNames;
      if (!Array.isArray(names) || names.some(name => typeof name !== "string" || !name.trim() || name === "__legacy_allow")
        || new Set(names).size !== names.length) {
        answer(async () => { throw new FunctionError("invalid_params", "Expected unique configured policy names"); });
        return;
      }
      const handler = this.functionHandler, control = new AbortController(), id = message.params.invocationId;
      this.running.set(id, control);
      answer(async () => {
        try { if (!handler) throw new FunctionError("handler_missing", "This host serves no functions"); return await handler(message.params, control.signal); }
        finally { if (this.running.get(id) === control) this.running.delete(id); }
      }, control.signal);
    }) ?? (() => {});
    this.unsubscribeClose = transport.onClose(error => {
      if (this.closed) return;
      this.terminalError = new HarnessClientError("transport_closed", error?.message ?? "Transport closed");
      this.close();
    });
  }
  request<K extends keyof Calls>(method: K, params: Calls[K]["params"], signal?: AbortSignal): Promise<Calls[K]["result"]> {
    if (this.closed) return Promise.reject(this.terminalError);
    const cancelled = () => new HarnessClientError("cancelled", `Request cancelled: ${method}`);
    if (signal?.aborted) return Promise.reject(cancelled());
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const finish = () => {
        if (!this.waiting.delete(id)) return false;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        return true;
      };
      const fail = (error: unknown) => { if (finish()) reject(error); };
      const abort = () => fail(cancelled());
      const timer = setTimeout(() => fail(new HarnessClientError("timeout", `Request timed out: ${method}`)), this.timeoutMs);
      this.waiting.set(id, { reject: fail, resolve: value => { if (finish()) resolve(value as Calls[K]["result"]); } });
      signal?.addEventListener("abort", abort, { once: true });
      try { this.transport.send({ jsonrpc: "2.0", id, method, params }); }
      catch (error) { fail(error); }
    });
  }
  initialize(params: InitializeParams = { protocolVersion: 1, host: { name: "harness-client", version: "0" }, callbacks: [], subscription: { text: "final", tools: "full" } }) {
    return this.request("initialize", params);
  }
  createSession(params: CreateParams) { return this.request("session/create", params); }
  beginAttachment(params: Calls["attachment/begin"]["params"]) { return this.request("attachment/begin", params); }
  attachmentStatus(params: Calls["attachment/status"]["params"]) { return this.request("attachment/status", params); }
  writeAttachment(params: Calls["attachment/write"]["params"]) { return this.request("attachment/write", params); }
  finalizeAttachment(params: Calls["attachment/finalize"]["params"]) { return this.request("attachment/finalize", params); }
  abortAttachment(params: Calls["attachment/abort"]["params"]) { return this.request("attachment/abort", params); }
  readAttachment(params: Calls["attachment/read"]["params"]) { return this.request("attachment/read", params); }
  /** Decision 0021. Serve `functions/call` requests. Set before `initialize`
   * advertises handler names. One handler routes by `call.handler`. */
  serveFunctions(handler: FunctionHandler, reader?: ResultReader) { this.functionHandler = handler; this.resultReader = reader; }
  serveWorkerApprovals(answerTool: string, reader: WorkerApprovalReader, signal?: AbortSignal) {
    this.workerApprovalReader = reader;
    return this.request("context/worker-approvals/serve", { answerTool }, signal);
  }
  tools() { return this.request("session/tools", {}); }
  revokeTool(name: string) { return this.request("tool/revoke", { name }); }
  restoreTool(name: string) { return this.request("tool/restore", { name }); }
  enableTool(name: string) { return this.request("tool/enable", { name }); }
  removeTool(name: string) { return this.request("tool/remove", { name }); }
  toolInvocation(invocationId: string) { return this.request("session/tool-invocation", { invocationId }); }
  toolInvocations(turn: string) { return this.request("session/tool-invocations", { turn }); }
  validateConfig(config: unknown) { return this.request("config/validate", { config }); }
  respondApproval(requestId: string, decision: "allow_once" | "deny") { return this.request("approval/respond", { requestId, decision }); }
  /** Open an existing session. The returned view precedes every live event
   * for work the session recovers; callers reconcile their own records with it. */
  openSession(params: Calls["session/open"]["params"]) { return this.request("session/open", params); }
  observeChannel(params: Calls["channel/observe"]["params"]) { return this.request("channel/observe", params); }
  reconcileChannel(params: Calls["channel/reconcile"]["params"]) { return this.request("channel/reconcile", params); }
  channelMessages(params: Calls["channel/messages"]["params"]) { return this.request("channel/messages", params); }
  timeline(params: Calls["session/timeline"]["params"] = {}) { return this.request("session/timeline", params); }
  notify(params: Calls["channel/notify"]["params"]) { return this.request("channel/notify", params); }
  status() { return this.request("session/status", {}); }
  modelCalls(params: Calls["session/model-calls"]["params"] = {}, signal?: AbortSignal) { return this.request("session/model-calls", params, signal); }
  readMessage(params: Calls["session/message/read"]["params"]) { return this.request("session/message/read", params); }
  /** Resolves once the session is cleanly suspended: active iterations have
   * finished and every unfinished turn is checkpointed. May take as long as a
   * running tool; pass a longer client timeout for long tools. */
  suspend() { return this.request("session/suspend", {}); }
  /** Explicit: a loaded suspended session runs nothing until this is called. */
  resume() { return this.request("session/resume", {}); }
  /** Immediate: cancels inference and tools and reports active turns interrupted. */
  changeReminder(params: Calls["reminder/change"]["params"]) { return this.request("reminder/change", params); }
  getReminder(params: Calls["reminder/get"]["params"]) { return this.request("reminder/get", params); }
  listReminders(params: Calls["reminder/list"]["params"] = {}) { return this.request("reminder/list", params); }
  stopIfIdle(params: ConditionalStopParams = { ifIdle: true }): Promise<ConditionalStopResult> {
    return this.request("session/stop", params as unknown as Calls["session/stop"]["params"]) as unknown as Promise<ConditionalStopResult>;
  }
  onReminderWake(listener: (event: ReminderSessionEvent) => void) {
    this.wakeListeners.add(listener);
    return () => { this.wakeListeners.delete(listener); };
  }
  stop() { return this.request("session/stop", {}); }
  /** Write the session's archive to a path the harness can reach. */
  exportTo(path: string) { return this.request("session/export", { to: { type: "path", path } }); }
  /** Import an archive file the harness can reach, as a new session. */
  importFrom(path: string, sessionId?: string) { return this.request("session/import", { from: { type: "path", path }, ...(sessionId === undefined ? {} : { sessionId }) }); }
  /** Fetch the archive bytes over the connection in bounded chunks. The bytes
   * are checked against the length and SHA-256 the harness reported. */
  async exportArchive(): Promise<Uint8Array> {
    const { bytes, sha256, transferId } = await this.request("session/export", { to: { type: "transfer" } });
    const archive = new Uint8Array(bytes);
    try {
      for (let offset = 0, eof = bytes === 0; !eof;) {
        const chunk = await this.request("transfer/read", { transferId: transferId!, offset });
        const part = Buffer.from(chunk.data, "base64");
        // No progress and no end means the bytes are not there: fail rather
        // than ask for the same offset forever.
        if ((!part.length && !chunk.eof) || offset + part.length > bytes) throw new HarnessClientError("invalid_archive", `Archive transfer ended at ${offset} of ${bytes} bytes`);
        archive.set(part, offset); offset += part.length; eof = chunk.eof;
      }
    } finally { await this.request("transfer/close", { transferId: transferId! }).catch(() => {}); }
    if (createHash("sha256").update(archive).digest("hex") !== sha256) throw new HarnessClientError("invalid_archive", "Received archive does not match its SHA-256");
    return archive;
  }
  /** Send archive bytes over the connection in bounded chunks, then import them as a new session. */
  async importArchive(archive: Uint8Array, sessionId?: string) {
    const { transferId, limits } = await this.request("transfer/open", { bytes: archive.length, sha256: createHash("sha256").update(archive).digest("hex") });
    try {
      for (let offset = 0; offset < archive.length; offset += limits.chunkBytes)
        await this.request("transfer/write", { transferId, offset, data: Buffer.from(archive.subarray(offset, offset + limits.chunkBytes)).toString("base64") });
    } catch (error) { await this.request("transfer/close", { transferId }).catch(() => {}); throw error; }
    return this.request("session/import", { from: { type: "transfer", transferId }, ...(sessionId === undefined ? {} : { sessionId }) });
  }
  /** Resolves when the input is accepted (Received), never with a reply. Follow
   * `turn_started`/`turn_took` for the item ID to find the turn that took it. */
  push(params: PushParams) { return this.request("channel/push", params); }
  createChannel(params: Calls["channel/create"]["params"]) { return this.request("channel/create", params); }
  editChannel(params: Calls["channel/edit"]["params"]) { return this.request("channel/edit", params); }
  suspendChannel(params: Calls["channel/suspend"]["params"]) { return this.request("channel/suspend", params); }
  resumeChannel(params: Calls["channel/resume"]["params"]) { return this.request("channel/resume", params); }
  deleteChannel(params: Calls["channel/delete"]["params"]) { return this.request("channel/delete", params); }
  withdrawItem(params: Calls["channel/withdraw"]["params"]) { return this.request("channel/withdraw", params); }
  interruptTurn(params: Calls["channel/interrupt"]["params"]) { return this.request("channel/interrupt", params); }
  idle() { return this.request("session/idle", {}); }
  onChannelEvent(listener: EventSink) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  onSessionEvent(listener: SessionEventSink) { this.sessionListeners.add(listener); return () => { this.sessionListeners.delete(listener); }; }
  close() {
    if (this.closed) return;
    this.closed = true; this.unsubscribe(); this.unsubscribeSession(); this.unsubscribeCallbacks(); this.unsubscribeClose(); this.transport.close();
    // The harness no longer waits for anything this connection was handling.
    for (const control of this.running.values()) control.abort(this.terminalError);
    this.running.clear(); this.listeners.clear(); this.sessionListeners.clear(); this.wakeListeners.clear();
    for (const pending of this.waiting.values()) pending.reject(this.terminalError);
  }
}
