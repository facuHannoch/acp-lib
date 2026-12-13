import type { ReminderService } from "./native/reminders/service.ts";
import type { NativeMeteringRecovery } from "./metering/native/durability.ts";
import type { AgentConversationId, AgentSessionId } from "./agent-ids.ts";
import type { Adapter } from "./adapters.ts";
import type { AgentMode } from "./controller.ts";
import type { NewConversationRecord, ParticipantRef, PersistenceJsonValue } from "./persistence/backend.ts";
import type { AgentSessionPromptResult } from "./agent-conversation-contracts.ts";
import type { CombinedMessage } from "./steering/contracts.ts";
import type { ResponseMessage } from "./types.ts";
import type { OperationMeteringRecord } from "./metering/record.ts";
import type { AgentSessionMeteringState } from "./metering/state.ts";
import type { IdentityDeliveryReceipt } from "./identity.ts";
import type { OperationStalledError } from "./operations/errors.ts";
import type {
  ProviderAttachmentCommitAcknowledgement,
  ProviderAttachmentState,
} from "./persistence/provider-attachment.ts";
import type { MediaCapabilities } from "./media/acp.ts";
import type { MessagePart, ResolvedPart } from "./media/parts.ts";
import type { Attachment } from "./types.ts";

export interface OwnedPromptInput {
  /** Stable admission time, captured before asynchronous input resolution. */
  readonly timestamp?: string;
  readonly operationId: string;
  readonly agentSessionId: AgentSessionId;
  readonly agentConversationId: AgentConversationId;
  readonly targetProviderContextId?: string;
  readonly participantId?: string;
  readonly consumerMetadata?: PersistenceJsonValue;
  /** Present when several messages were combined into this one prompt: each is recorded as sent. */
  readonly parts?: readonly CombinedMessage[];
  readonly text: string;
  readonly messageParts?: readonly MessagePart[];
  readonly attachments?: readonly Attachment[];
  /** What the parts are resolved against: the working directory, and what the agent accepts. */
  readonly mediaContext?: {
    readonly cwd: string;
    readonly capabilities?: MediaCapabilities;
    readonly degraded?: boolean;
  };
}

interface OwnedPromptTurnMessages {
  /** The turn's input message IDs in cause order, including messages taken after it began. */
  readonly messageIds: readonly string[];
  /**
   * When each message that ended before the turn did (the next message or a tool call began)
   * received its last text, in order. Those messages are completed at these times; the rest take
   * the turn's outcome.
   */
  readonly messageEnds?: readonly string[];
}

export interface OwnedPromptPreparation {
  /** The parts to send: the user's, wrapped with the provider-only text (identity, out-of-band). */
  readonly providerParts?: readonly ResolvedPart[];
  readonly participant?: ParticipantRef;
  /** Every participant of a combined prompt, in order. `participant` is the first. */
  readonly participants?: readonly ParticipantRef[];
  readonly identityDeliveryReceipt?: IdentityDeliveryReceipt;
}

export interface OwnedPromptCompleted extends OwnedPromptInput, OwnedPromptTurnMessages {
  readonly result: AgentSessionPromptResult;
  readonly identityDeliveryReceipt?: IdentityDeliveryReceipt;
  readonly providerAttachment: ProviderAttachmentState;
}

export interface OwnedRecordCommitResult {
  /** Content committed; these failures concern subsequent publication only. */
  readonly publicationErrors?: readonly unknown[];
}

export interface OwnedPromptCommitResult extends OwnedRecordCommitResult {
  readonly providerAttachment?: ProviderAttachmentCommitAcknowledgement;
}

/** @internal Indicates that the local prompt commit succeeded but a follow-up hook failed. */
export class OwnedPromptPostCommitError extends Error {
  constructor(
    readonly commit: OwnedPromptCommitResult,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "OwnedPromptPostCommitError";
  }
}

export interface OwnedPromptFailed extends OwnedPromptInput, OwnedPromptTurnMessages {
  readonly messages: readonly ResponseMessage[];
  readonly error: unknown;
}

/** @internal Agent-owned persistence and identity boundary for a conversation turn. */
export interface AgentConversationOwnerLifecycle {
  readonly reminders?: ReminderService;
  readonly nativeMetering?: NativeMeteringRecovery;
  operationFailed?(input: { readonly operationId: string; readonly error: OperationStalledError }): Promise<void>;
  recoverInPlace?(error: unknown): Promise<void>;
  admitPrompt?(input: OwnedPromptInput): Promise<void>;
  releaseInput?(id: string): void;
  acknowledgeAssistantMessage?(id: string, status: "received" | "seen"): Promise<import("./persistence/backend.ts").AssistantAcknowledgementResult>;
  getAssistantMessageDeliveryStatus?(id: string): Promise<import("./persistence/backend.ts").AssistantDeliveryState>;
  recordMessageStatus?(id: string, status: import("./message-status.ts").MessageStatus): Promise<void>;
  beforePrompt(input: OwnedPromptInput): Promise<OwnedPromptPreparation>;
  /** The participant that history imported from an adopted provider session is attributed to. */
  importParticipant?(): Promise<ParticipantRef>;
  afterPrompt(input: OwnedPromptCompleted): Promise<OwnedPromptCommitResult | void>;
  promptFailed(input: OwnedPromptFailed): Promise<OwnedRecordCommitResult | void>;
  /** Durably commit one normalized operation record and its bounded next state. */
  meteringRecorded?(record: OperationMeteringRecord): Promise<void>;
  /** Persist a bounded state change that did not itself mint an operation record. */
  meteringStateChanged?(state: AgentSessionMeteringState): Promise<void>;
  /** Resolve an agent-scoped route for a cross-adapter transition. */
  resolveAdapter?(adapterId: string): Adapter;
  /** Commit the newly active provider route before it becomes observable in memory. */
  transitionActivated?(input: {
    readonly transitionId: string;
    readonly agentConversationId: AgentConversationId;
    readonly internalSessionId: string;
    readonly adapterId: string;
    readonly mode: AgentMode;
    readonly model?: string;
    readonly activatedAt: string;
  }): Promise<void>;
  /** Append a typed non-message runtime observation under the owner's capture policy. */
  record?(record: NewConversationRecord, parts?: readonly ResolvedPart[]): Promise<OwnedRecordCommitResult | void>;
}
