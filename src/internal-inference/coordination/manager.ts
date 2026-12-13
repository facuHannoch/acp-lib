import { OperationStalledError } from "../../operations/errors.ts";
import type { OperationActivity } from "../../operations/contracts.ts";
import { randomUUID } from "node:crypto";
import type { AgentSessionId } from "../../agent-ids.ts";
import type { ConversationRecord, PersistenceBackend, PersistenceJsonValue } from "../../persistence/backend.ts";
import { conversationErrorDetailsFromError } from "../../persistence/error-records.ts";
import type { OperationMeteringRecord } from "../../metering/record.ts";
import { SubscriptionHub } from "../../observation/subscription-hub.ts";
import { createInternalInferenceId } from "../ids.ts";
import type {
  EnqueueInternalInferenceRequest,
  InternalInference,
  InternalInferenceEvent,
  InternalInferenceId,
  InternalInferenceManager,
  InternalInferenceMeteringOperation,
  InternalInferenceListOptions,
  InternalInferenceRun,
  InternalInferenceSnapshot,
  InternalInferenceSnapshotPage,
  InternalInferenceStrategy,
} from "../contracts.ts";
import type { ResolvedInternalInferenceConfig } from "../config.ts";
import type { InternalInferenceRepository } from "../persistence/repository.ts";
import type {
  InternalInferenceAttemptRecord,
  InternalInferenceChainRecord,
} from "../persistence/records.ts";
import { InternalInferenceStrategyRegistry } from "../strategy/registry.ts";
import { AttemptHandle, RunHandle, snapshotOf } from "./handles.ts";

export interface DefaultInternalInferenceManagerConfig {
  readonly agentSessionId: AgentSessionId;
  readonly repository: InternalInferenceRepository;
  readonly persistence: PersistenceBackend;
  readonly runtime: NonNullable<ResolvedInternalInferenceConfig["runtime"]>;
  readonly settings: ResolvedInternalInferenceConfig;
  readonly strategies: readonly InternalInferenceStrategy[];
  readonly resolveAdapterId: (
    requestedAdapterId: string | undefined,
    agentConversationId: EnqueueInternalInferenceRequest["agentConversationId"],
  ) => string | Promise<string>;
  readonly beginMetering?: (
    attempt: InternalInferenceSnapshot,
    session: { readonly internalSessionId: string; readonly model: string | null },
  ) => Promise<InternalInferenceMeteringOperation | null>;
  readonly meteringRecords?: import("../../persistence/backend.ts").MeteringRecordRetention;
  /**
   * What a conversation persists, asked for before an attempt about that conversation runs. A failure here
   * fails the attempt through the normal retry rules; nothing is written under the Agent's defaults.
   */
  readonly resolveConversationWrites?: (
    agentConversationId: NonNullable<InternalInferenceSnapshot["agentConversationId"]>,
  ) => Promise<import("../contracts.ts").ConversationWritePolicy>;
  readonly pollIntervalMs?: number;
  /**
   * Observe canonical records appended by a strategy's completion, after the transaction
   * that wrote them commits and the completion handles have been updated. Failure is
   * diagnostic and cannot fail/retry the completed inference. The Agent uses this to publish artifacts
   * (such as conversation-checkpoint `native_action` records) through the same committed
   * record stream as every other Agent-owned record.
   */
  readonly onCommittedRecords?: (records: readonly ConversationRecord[]) => void | Promise<void>;
  /** Diagnostics only: failures here cannot change an already committed inference outcome. */
  readonly onPostCommitError?: (failure: {
    readonly internalInferenceId: InternalInferenceId;
    readonly rootInternalInferenceId: InternalInferenceId;
    readonly stage: "publication" | "pruning" | "metering_cleanup";
    readonly recordIds: readonly string[];
    readonly error: unknown;
  }) => void;
}

/** Agent-scoped durable scheduler. Purpose-specific artifact transactions remain strategies' responsibility. */
export class DefaultInternalInferenceManager implements InternalInferenceManager {
  private readonly hub = new SubscriptionHub<InternalInferenceEvent>();
  private readonly registry: InternalInferenceStrategyRegistry;
  private readonly workerId = `iiw-${randomUUID()}`;
  private readonly operationSources = new Map<InternalInferenceId, () => OperationActivity>();
  private readonly attempts = new Map<InternalInferenceId, AttemptHandle>();
  private readonly runs = new Map<InternalInferenceId, RunHandle>();
  private readonly active = new Map<InternalInferenceId, {
    abort: AbortController;
    leaseToken: string;
    attempt: InternalInferenceAttemptRecord;
    metering: InternalInferenceMeteringOperation | null;
    /** Set by `execute`; cleared there, or by `close` when it fences an execution that never ends. */
    heartbeat?: ReturnType<typeof setInterval>;
    committed?: boolean;
  }>();
  private readonly fenced = new Set<InternalInferenceId>();
  private readonly pollIntervalMs: number;
  private timer?: ReturnType<typeof setTimeout>;
  private pumping = false;
  private closed = false;
  private eventSequence = 0;

  constructor(private readonly config: DefaultInternalInferenceManagerConfig) {
    this.registry = new InternalInferenceStrategyRegistry(config.strategies);
    this.pollIntervalMs = config.pollIntervalMs ?? 250;
    this.wake();
  }

  subscribe(listener: (event: InternalInferenceEvent) => void): () => void {
    return this.hub.subscribe(listener);
  }

  async enqueue(request: EnqueueInternalInferenceRequest): Promise<InternalInferenceRun> {
    this.assertOpen();
    const strategy = this.registry.require(request.purpose, request.input.strategyId, request.input.version);
    strategy.validatePayload(request.input.payload);
    const adapterId = await this.config.resolveAdapterId(
      request.adapterId,
      request.agentConversationId,
    );
    const id = createInternalInferenceId();
    const persisted = await this.config.repository.enqueue({
      internalInferenceId: id,
      agentSessionId: this.config.agentSessionId,
      ...(request.agentConversationId ? { agentConversationId: request.agentConversationId } : {}),
      purpose: request.purpose,
      adapterId,
      ...(request.executionProfileId ? { executionProfileId: request.executionProfileId } : {}),
      input: request.input,
      ...(request.sourceCheckpointId ? { sourceCheckpointId: request.sourceCheckpointId } : {}),
      ...(request.sourceFromSequence === undefined ? {} : { sourceFromSequence: request.sourceFromSequence }),
      ...(request.sourceThroughSequence === undefined ? {} : { sourceThroughSequence: request.sourceThroughSequence }),
      ...(request.requestedThroughSequence === undefined
        ? {}
        : { requestedThroughSequence: request.requestedThroughSequence }),
      ...(request.metadata ? { metadata: request.metadata } : {}),
    });
    const run = this.ownRun(persisted.chain, persisted.attempt);
    this.wake();
    return run;
  }

  async getAttempt(id: InternalInferenceId): Promise<InternalInference | null> {
    const record = await this.config.repository.getAttempt(id);
    return record ? this.ownAttempt(record) : null;
  }

  async getRun(rootId: InternalInferenceId): Promise<InternalInferenceRun | null> {
    const chain = await this.config.repository.getChain(rootId);
    if (!chain) return null;
    const activeId = chain.activeInternalInferenceId ?? rootId;
    const attempt = await this.config.repository.getAttempt(activeId);
    if (!attempt) return null;
    return this.ownRun(chain, attempt);
  }

  async list(options: InternalInferenceListOptions = {}): Promise<InternalInferenceSnapshotPage> {
    const page = await this.config.repository.list(options);
    return Object.freeze({
      attempts: Object.freeze(page.attempts.map((record) => snapshotOf(record))),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    });
  }

  async cancel(rootId: InternalInferenceId, reason?: string): Promise<void> {
    const current = await this.config.repository.getChain(rootId);
    if (current?.activeInternalInferenceId) {
      this.active.get(current.activeInternalInferenceId)?.abort.abort();
    }
    const chain = await this.config.repository.cancel(rootId, reason);
    await this.refreshChain(chain);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const execution of this.active.values()) if (!execution.committed) execution.abort.abort();
    const deadline = Date.now() + this.config.settings.shutdownGraceMs;
    while (this.active.size && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
    }
    for (const [id, execution] of this.active) {
      this.fenced.add(id);
      // A fenced execution may never reach its own `finally` (a runtime that ignores abort), so
      // its heartbeat must stop here: persistence closes after this and a later beat would fail.
      if (execution.heartbeat) clearInterval(execution.heartbeat);
      execution.metering?.settled();
      if (execution.committed) continue;
      const canRetry = execution.attempt.attemptNumber < this.config.settings.retry.maxAttempts;
      await this.config.repository.fail({
        internalInferenceId: id,
        workerId: this.workerId,
        leaseToken: execution.leaseToken,
        error: "agent shutdown interrupted internal inference",
        failureCode: "shutdown_interrupted",
        ...(canRetry ? { retry: { internalInferenceId: createInternalInferenceId() } } : {}),
      }).catch(() => undefined);
    }
    this.hub.clear();
  }

  private wake(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.pump();
    }, 0);
  }

  private async pump(): Promise<void> {
    if (this.closed || this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed) {
        const recovered = await this.config.repository.recoverExpired({
          retryInternalInferenceId: createInternalInferenceId(),
          maxAttempts: this.config.settings.retry.maxAttempts,
        });
        if (!recovered) break;
        this.publishAttempt(recovered);
        await this.refreshRun(recovered.rootInternalInferenceId);
      }
      while (!this.closed && this.active.size < this.config.settings.maxConcurrency) {
        const leaseToken = randomUUID();
        const claimed = await this.config.repository.claimNext({
          workerId: this.workerId,
          leaseToken,
          leaseDurationMs: this.config.settings.leaseDurationMs,
        });
        if (!claimed) break;
        const abort = new AbortController();
        this.active.set(claimed.attempt.internalInferenceId, {
          abort,
          leaseToken,
          attempt: claimed.attempt,
          metering: null,
        });
        this.publishAttempt(claimed.attempt);
        void this.execute(claimed.attempt, abort, leaseToken).catch(() => {});
      }
    } finally {
      this.pumping = false;
      if (!this.closed) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.pump();
        }, this.pollIntervalMs);
      }
    }
  }

  private async execute(
    attempt: InternalInferenceAttemptRecord,
    abort: AbortController,
    leaseToken: string,
  ): Promise<void> {
    let metering: InternalInferenceMeteringOperation | null = null;
    let meteringRecord: OperationMeteringRecord | null = null;
    let writes: import("../contracts.ts").ConversationWritePolicy | undefined;
    let committed: {
      attempt: InternalInferenceAttemptRecord;
      chain: InternalInferenceChainRecord;
      records: readonly ConversationRecord[];
    };
    const heartbeat = setInterval(() => {
      if (this.fenced.has(attempt.internalInferenceId)) {
        clearInterval(heartbeat);
        return;
      }
      void this.config.repository.heartbeat(
        attempt.internalInferenceId,
        this.workerId,
        leaseToken,
        this.config.settings.leaseDurationMs,
      );
    }, this.config.settings.heartbeatIntervalMs);
    const active = this.active.get(attempt.internalInferenceId);
    if (active) active.heartbeat = heartbeat;
    try {
      try {
        const strategy = this.registry.require(
          attempt.purpose,
          attempt.input.strategyId,
          attempt.input.version,
        );
        this.publishProgress(attempt.internalInferenceId, "preparing_input");
        if (attempt.agentConversationId && this.config.resolveConversationWrites) {
          writes = await this.config.resolveConversationWrites(attempt.agentConversationId);
        }
        const payload = strategy.validatePayload(attempt.input.payload);
        const prepared = await strategy.prepare({
          attempt: snapshotOf(attempt),
          persistence: this.config.persistence,
          signal: abort.signal,
        }, payload);
        this.publishProgress(attempt.internalInferenceId, "starting_harness");
        const result = await this.config.runtime.run({
          internalInferenceId: attempt.internalInferenceId,
          purpose: attempt.purpose,
          agentSessionId: attempt.agentSessionId,
          ...(attempt.agentConversationId ? { agentConversationId: attempt.agentConversationId } : {}),
          adapterId: attempt.adapterId,
          prompt: prepared.prompt,
          ...(prepared.cwd ? { cwd: prepared.cwd } : {}),
          ...(prepared.metadata ? { metadata: prepared.metadata } : {}),
        }, abort.signal, {
          operationChanged: (source) => {
            if (source) this.operationSources.set(attempt.internalInferenceId, source);
            else this.operationSources.delete(attempt.internalInferenceId);
            this.publishProgress(attempt.internalInferenceId, "prompting");
          },
          stageChanged: (stage) => this.publishProgress(attempt.internalInferenceId, stage),
          sessionStarted: async (session) => {
            metering = await this.config.beginMetering?.(snapshotOf(attempt), session) ?? null;
            const active = this.active.get(attempt.internalInferenceId);
            if (active) active.metering = metering;
          },
        });
        // Custom runtimes may omit the early lifecycle notification. They lose metering
        // preflight, but their completed provider work must still be accounted for.
        if (!metering && this.config.beginMetering) {
          metering = await this.config.beginMetering(snapshotOf(attempt), {
            internalSessionId: result.internalSessionId,
            model: result.model,
          });
          const active = this.active.get(attempt.internalInferenceId);
          if (active) active.metering = metering;
        }
        if (this.fenced.has(attempt.internalInferenceId)) return;
        this.publishProgress(attempt.internalInferenceId, "persisting_result");
        const openedMetering = metering as InternalInferenceMeteringOperation | null;
        meteringRecord = openedMetering
          ? await openedMetering.close({ outcome: "completed", result })
          : null;
        if (this.fenced.has(attempt.internalInferenceId)) return;
        // Canonical records a strategy appends here are buffered and published only after
        // the transaction commits; a rollback must leave them unobserved.
        const appended: ConversationRecord[] = [];
        committed = await this.config.persistence.transaction(async (persistence) => {
          const completion = await strategy.complete({
            attempt: snapshotOf(attempt),
            persistence,
            onRecordAppended: (record) => appended.push(record),
            ...(writes ? { appendRecord: (record) => writes!.appendRecord(persistence, record) } : {}),
          }, result);
          if (this.fenced.has(attempt.internalInferenceId)) {
            throw new Error("internal inference was fenced during completion");
          }
          if (meteringRecord && attempt.agentConversationId) {
            await persistence.metering.commit({
              agentConversationId: attempt.agentConversationId,
              record: meteringRecord,
              meteringRecords: writes?.meteringRecords ?? this.config.meteringRecords ?? "all",
            });
          } else if (meteringRecord) {
            await persistence.metering.commitAgent({
              agentSessionId: attempt.agentSessionId,
              record: meteringRecord,
              meteringRecords: writes?.meteringRecords ?? this.config.meteringRecords ?? "all",
            });
          }
          const completed = await persistence.internalInferences!.complete({
            internalInferenceId: attempt.internalInferenceId,
            workerId: this.workerId,
            leaseToken,
            completion,
            ...(result.model ? { model: result.model } : {}),
            internalSessionId: result.internalSessionId,
            ...(meteringRecord
              ? { meteringOperationId: meteringRecord.operationId }
              : completion.meteringOperationId
                ? { meteringOperationId: completion.meteringOperationId }
                : {}),
          });
          const chain = await persistence.internalInferences!.getChain(attempt.rootInternalInferenceId);
          if (!chain) throw new Error("completed internal inference has no chain");
          return { attempt: completed, chain, records: appended };
        });
      } catch (error) {
        if (this.fenced.has(attempt.internalInferenceId)) return;
        const openedMetering = metering as InternalInferenceMeteringOperation | null;
        if (openedMetering && !meteringRecord) {
          const cancelled = abort.signal.aborted || error instanceof OperationStalledError;
          meteringRecord = await openedMetering.close({ outcome: cancelled ? "cancelled" : "error", error })
            .catch(() => null);
        }
        if (this.closed && abort.signal.aborted) {
          await this.recordShutdownInterruption(attempt, leaseToken, error, meteringRecord, writes?.meteringRecords);
        } else {
          await this.recordFailure(attempt, leaseToken, error, meteringRecord, writes?.meteringRecords);
        }
        return;
      }

      // The transaction is authoritative. Settle both handles before observing its records.
      const execution = this.active.get(attempt.internalInferenceId);
      if (execution) execution.committed = true;
      clearInterval(heartbeat);
      this.ownRun(committed.chain, committed.attempt);
      this.publishAttempt(committed.attempt);
      // Restoration barriers protect the transaction, not subsequent event delivery.
      const completedMetering = metering as InternalInferenceMeteringOperation | null;
      metering = null;
      if (execution) execution.metering = null;
      try { completedMetering?.settled(); }
      catch (error) { this.reportPostCommitError(committed.attempt, "metering_cleanup", [], error); }
      try {
        if (committed.records.length > 0) await this.config.onCommittedRecords?.(committed.records);
      } catch (error) {
        this.reportPostCommitError(committed.attempt, "publication", committed.records, error);
      }
      // close() can fence a slow observer and allow persistence to close while it finishes.
      if (!this.fenced.has(attempt.internalInferenceId)) {
        try { await this.pruneTerminal(); }
        catch (error) { this.reportPostCommitError(committed.attempt, "pruning", [], error); }
      }
    } finally {
      this.operationSources.delete(attempt.internalInferenceId);
      clearInterval(heartbeat);
      (metering as InternalInferenceMeteringOperation | null)?.settled();
      this.active.delete(attempt.internalInferenceId);
      this.wake();
    }
  }

  private reportPostCommitError(
    attempt: InternalInferenceAttemptRecord,
    stage: "publication" | "pruning" | "metering_cleanup",
    records: readonly ConversationRecord[],
    error: unknown,
  ): void {
    try {
      this.config.onPostCommitError?.({
        internalInferenceId: attempt.internalInferenceId,
        rootInternalInferenceId: attempt.rootInternalInferenceId,
        stage,
        recordIds: records.map(record => record.recordId),
        error,
      });
    } catch {
      // Diagnostics cannot become operation authority.
    }
  }

  private async recordShutdownInterruption(
    attempt: InternalInferenceAttemptRecord,
    leaseToken: string,
    error: unknown,
    meteringRecord: OperationMeteringRecord | null,
    retention?: import("../../persistence/backend.ts").MeteringRecordRetention,
  ): Promise<void> {
    const canRetry = attempt.attemptNumber < this.config.settings.retry.maxAttempts;
    await this.config.persistence.transaction(async (persistence) => {
      if (meteringRecord && attempt.agentConversationId) {
        await persistence.metering.commit({
          agentConversationId: attempt.agentConversationId,
          record: meteringRecord,
          meteringRecords: retention ?? this.config.meteringRecords ?? "all",
        });
      } else if (meteringRecord) {
        await persistence.metering.commitAgent({
          agentSessionId: attempt.agentSessionId,
          record: meteringRecord,
          meteringRecords: retention ?? this.config.meteringRecords ?? "all",
        });
      }
      await persistence.internalInferences!.fail({
        internalInferenceId: attempt.internalInferenceId,
        workerId: this.workerId,
        leaseToken,
        error: error instanceof Error ? error.message : "agent shutdown interrupted internal inference",
        failureCode: "shutdown_interrupted",
        ...(canRetry ? { retry: { internalInferenceId: createInternalInferenceId() } } : {}),
      });
    });
  }

  private async recordFailure(
    attempt: InternalInferenceAttemptRecord,
    leaseToken: string,
    error: unknown,
    meteringRecord: OperationMeteringRecord | null,
    retention?: import("../../persistence/backend.ts").MeteringRecordRetention,
  ): Promise<void> {
    const strategy = this.registry.get(attempt.purpose, attempt.input.strategyId, attempt.input.version);
    const disposition = strategy?.classifyError(error) ?? { kind: "terminal" as const, code: "unknown_strategy" };
    const failureDetails = conversationErrorDetailsFromError(error);
    const canRetry = disposition.kind === "retryable"
      && attempt.attemptNumber < this.config.settings.retry.maxAttempts;
    const delay = retryDelay(this.config.settings.retry.backoffMs, attempt.attemptNumber);
    const failed = await this.config.persistence.transaction(async (persistence) => {
      if (meteringRecord && attempt.agentConversationId) {
        await persistence.metering.commit({
          agentConversationId: attempt.agentConversationId,
          record: meteringRecord,
          meteringRecords: retention ?? this.config.meteringRecords ?? "all",
        });
      } else if (meteringRecord) {
        await persistence.metering.commitAgent({
          agentSessionId: attempt.agentSessionId,
          record: meteringRecord,
          meteringRecords: retention ?? this.config.meteringRecords ?? "all",
        });
      }
      return await persistence.internalInferences!.fail({
        internalInferenceId: attempt.internalInferenceId,
        workerId: this.workerId,
        leaseToken,
        error: error instanceof Error ? error.message : String(error),
        failureCode: disposition.code,
        ...(failureDetails ? { resultMetadata: failureDetails as PersistenceJsonValue } : {}),
        ...(canRetry
          ? {
              retry: {
                internalInferenceId: createInternalInferenceId(),
                nextAttemptAt: new Date(Date.now() + delay).toISOString(),
              },
            }
          : {}),
      });
    });
    this.publishAttempt(failed);
    await this.refreshRun(attempt.rootInternalInferenceId);
    if (!canRetry) await this.pruneTerminal();
  }

  private ownAttempt(record: InternalInferenceAttemptRecord): AttemptHandle {
    let handle = this.attempts.get(record.internalInferenceId);
    if (!handle) {
      handle = new AttemptHandle(
        record,
        (reason) => this.cancel(record.rootInternalInferenceId, reason),
        () => this.operationSources.get(record.internalInferenceId)?.() ?? null,
      );
      this.attempts.set(record.internalInferenceId, handle);
    } else handle.update(record);
    return handle;
  }

  private ownRun(chain: InternalInferenceChainRecord, attempt: InternalInferenceAttemptRecord): RunHandle {
    const ownedAttempt = this.ownAttempt(attempt);
    let run = this.runs.get(chain.rootInternalInferenceId);
    if (!run) {
      run = new RunHandle(chain, ownedAttempt, (reason) => this.cancel(chain.rootInternalInferenceId, reason));
      this.runs.set(chain.rootInternalInferenceId, run);
    } else run.update(chain, ownedAttempt);
    return run;
  }

  private publishAttempt(record: InternalInferenceAttemptRecord): void {
    const handle = this.ownAttempt(record);
    const event: InternalInferenceEvent = {
      kind: "changed",
      sequence: ++this.eventSequence,
      inferenceId: record.internalInferenceId,
      rootId: record.rootInternalInferenceId,
      revision: record.revision,
      snapshot: handle.snapshot,
    };
    handle.emit(event);
    this.hub.emit(event);
  }

  private publishProgress(id: InternalInferenceId, stage: InternalInferenceSnapshot["stage"]): void {
    const handle = this.attempts.get(id);
    if (!handle) return;
    handle.setStage(stage);
    const snapshot = handle.snapshot;
    const event: InternalInferenceEvent = {
      kind: "changed",
      sequence: ++this.eventSequence,
      inferenceId: id,
      rootId: snapshot.rootId,
      revision: snapshot.revision,
      snapshot,
    };
    handle.emit(event);
    this.hub.emit(event);
  }

  private async refreshRun(rootId: InternalInferenceId): Promise<void> {
    const chain = await this.config.repository.getChain(rootId);
    if (chain) await this.refreshChain(chain);
  }

  private async refreshChain(chain: InternalInferenceChainRecord): Promise<void> {
    const id = chain.activeInternalInferenceId ?? chain.rootInternalInferenceId;
    const attempt = await this.config.repository.getAttempt(id);
    if (attempt) this.ownRun(chain, attempt).update(chain, this.ownAttempt(attempt));
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("internal inference manager is closed");
  }

  private async pruneTerminal(): Promise<void> {
    const retention = this.config.settings.retention;
    if (retention !== "all") await this.config.repository.pruneTerminal(retention.retain);
  }
}

function retryDelay(backoff: readonly number[], attemptNumber: number): number {
  if (!backoff.length) return 0;
  return backoff[Math.min(attemptNumber - 1, backoff.length - 1)] ?? 0;
}
