import type { AgentConversationId } from "../agent-ids.ts";
import type { InternalInferenceManager } from "../internal-inference/contracts.ts";
import type { PersistenceBackend } from "../persistence/backend.ts";
import type { ConversationRecoveryCheckpoint } from "./contracts.ts";
import type { ResolvedConversationCheckpointingConfig } from "./config.ts";
import { isConversationCheckpointDue } from "./config.ts";
import { CONVERSATION_CHECKPOINT_STRATEGY_ID } from "./strategy.ts";

/** Schedules rolling summaries without waiting for their provider execution. */
export class ConversationCheckpointCoordinator {
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(
    private readonly persistence: PersistenceBackend,
    private readonly inferences: InternalInferenceManager,
    private readonly config: ResolvedConversationCheckpointingConfig,
    private readonly isLiveInput: (conversationId: AgentConversationId, inputId: string) => boolean = () => true,
  ) {
    this.unsubscribe = inferences.subscribe((event) => {
      if (
        event.snapshot.purpose === "conversation_checkpoint"
        && event.snapshot.status === "completed"
        && event.snapshot.agentConversationId
      ) void this.afterCheckpointCompleted(
        event.rootId,
        event.snapshot.agentConversationId,
      ).catch(() => undefined);
    });
  }

  async latest(conversationId: AgentConversationId): Promise<ConversationRecoveryCheckpoint | null> {
    return await this.requireRepository().latest(conversationId);
  }

  async afterSuccessfulResponse(conversationId: AgentConversationId): Promise<void> {
    await this.scheduleIfDue(conversationId);
  }

  async request(conversationId: AgentConversationId): Promise<void> {
    await this.enqueueLatest(conversationId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
  }

  private async afterCheckpointCompleted(
    rootId: Parameters<InternalInferenceManager["getRun"]>[0],
    conversationId: AgentConversationId,
  ): Promise<void> {
    if (this.closed) return;
    const run = await this.inferences.getRun(rootId);
    const requestedThrough = run?.snapshot.requestedThroughSequence ?? 0;
    const coveredThrough = (await this.requireRepository().latest(conversationId))?.coveredSequence ?? 0;
    if (requestedThrough > coveredThrough) {
      await this.enqueueLatest(conversationId);
      return;
    }
    await this.scheduleIfDue(conversationId);
  }

  private async scheduleIfDue(conversationId: AgentConversationId): Promise<void> {
    if (this.closed || !this.config.enabled) return;
    const count = await this.requireRepository().successfulResponseCount(conversationId);
    if (!isConversationCheckpointDue(count, this.config)) return;
    await this.enqueueLatest(conversationId);
  }

  private async enqueueLatest(conversationId: AgentConversationId): Promise<void> {
    if (this.closed) return;
    const conversation = await this.persistence.conversations.get(conversationId);
    if (!conversation || conversation.deletedAt) return;
    const repository = this.requireRepository();
    let throughSequence = await repository.latestMessageSequence(conversationId);
    const previous = await repository.latest(conversationId);
    if (previous && previous.coveredSequence >= throughSequence) return;
    // Admission records can precede work that is still queued. Never summarize past
    // such an input: a later checkpoint must still be able to include it after delivery.
    let cursor: string | undefined;
    do {
      const page = await this.persistence.messages.list(conversationId, { afterSequence: previous?.coveredSequence ?? 0, throughSequence, limit: 500, ...(cursor ? { cursor } : {}) });
      const pending = page.messages.find(message => message.role === "user" && message.inputMessageId
        && this.isLiveInput(conversationId, message.inputMessageId)
        && ["queued", "received", "taken"].includes(message.deliveryStatus ?? "queued"));
      if (pending) { throughSequence = pending.sequence - 1; break; }
      cursor = page.nextCursor;
    } while (cursor);
    if (throughSequence < 1) return;
    if (previous && previous.coveredSequence >= throughSequence) return;
    await this.inferences.enqueue({
      purpose: "conversation_checkpoint",
      agentConversationId: conversationId,
      input: {
        strategyId: CONVERSATION_CHECKPOINT_STRATEGY_ID,
        version: 1,
        payload: { instruction: this.config.summaryInstruction },
      },
      ...(previous ? { sourceCheckpointId: previous.checkpointId } : {}),
      sourceFromSequence: previous?.coveredSequence ?? 0,
      sourceThroughSequence: throughSequence,
      requestedThroughSequence: throughSequence,
    });
  }

  private requireRepository() {
    const repository = this.persistence.recoveryCheckpoints;
    if (!repository) throw new Error("persistence does not support recovery checkpoints");
    return repository;
  }
}
