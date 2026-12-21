import type { Message, ToolCall, ExecuteTurnTool, ToolDefinition } from "./loop.ts";
import type { LoopEvent } from "./events.ts";
import type { StorageResult, StoredTurn, TimelineEntry } from "./storage.ts";

/** Effective limits for one session. Bytes refer to UTF-8 text or serialized
 * records as documented by the relevant operation. */
export interface ContextLimits {
  /** Encoded admission bound only. Never revalidate accepted rows on read. */
  readonly maxInputBytes: number;
  readonly maxTakenTextBytes: number;
  readonly maxTakenItems: number;
  /** Optional history only. Zero disables history without restricting policy reads. */
  readonly maxReadBytes: number;
  /** Full input budget × MIN_BYTES_PER_TOKEN before fixed overhead. */
  readonly maxPolicyBytes: number;
  readonly maxReadRecords: number;
  readonly maxSharedCandidates: number;
  readonly contextTokens: number;
  readonly outputReserveTokens: number;
  readonly estimationMarginTokens: number;
}

/** Historical failure evidence associated with selected history. */
export type ContextTurnOutcome = Pick<StoredTurn, "channelId" | "turnId" | "state">;

/** Detached inputs for one build, all read at the StorageResult revision.
 * Each record list is ordered by timeline sequence. Merge required and optional
 * turn records by sequence before rendering them. Taken inputs, trigger,
 * active attachment inputs and required tool exchanges are read in full.
 * Newly taken rows never count against maxReadRecords, even when they are
 * the trigger or contain attachments. Each remaining trigger, active
 * attachment input and required exchange row counts once. Return context_limit
 * if these rows exceed the cap or complete policy evidence cannot fit. */
export interface InferenceRead {
  readonly required: readonly TimelineEntry[];
  readonly optionalTurn: readonly TimelineEntry[];
  readonly localHistory: readonly TimelineEntry[];
  readonly sharedHistory: readonly TimelineEntry[];
  readonly unfinished: readonly ContextTurnOutcome[];
  /** Newly taken items in boundary order, including those taken before resume. */
  readonly takenItemIds: readonly string[];
  /** Complete policy provenance of the turn, independent of prompt trimming. */
  readonly policyNames: readonly string[];
}

/** Read newly taken inputs outside the record, history byte and take bounds.
 * As in InferenceRead, other required rows consume record slots before optional
 * history, newest first. Other open-turn rows remain trimmable. Independently,
 * both reads require all policy names within maxReadRecords and maxPolicyBytes. */
export interface InferenceStorageReads {
  readInferencePolicies(turnId: number, limits: ContextLimits): StorageResult<readonly string[] | { readonly code: "context_limit" }>;
  readInferenceContext(input: { channelId: string; turnId: number; limits: ContextLimits;
    /** Require the latest exchange whole if it calls any listed tool.
     * Omission preserves web_search, web_fetch and names starting with mcp__.
     * An explicit list replaces that default, including an empty list. */
    keepLatestWhole?: readonly string[] }):
    StorageResult<InferenceRead | { readonly code: "context_limit" }>;
}

/** Optional diagnostics for an assembled request. */
export interface ContextCapture {
  context: InferenceContext;
  estimatedInputBytes: number;
  budget?: ContextBudgetMeasurement;
  /** Sequence numbers of selected and trimmed candidates from the bounded read. */
  records: { included: number[]; trimmed: number[] };
  omitted: { active: number; local: number; shared: number };
}

/** A frozen request uses one ratio across all transient retries. */
export const LEGACY_ESTIMATOR = "chat-completions-utf8-v1";
export const REQUEST_ESTIMATOR = "chat-completions-utf8-v2";
export const BYTES_PER_TOKEN = 4;
export const MIN_BYTES_PER_TOKEN = 2;
export const MAX_BYTES_PER_TOKEN = 6;

/** V1 durable measurements predate calibrated text sizing. */
export type ContextBudgetMeasurement = (
  | { estimator: typeof LEGACY_ESTIMATOR }
  | { estimator: typeof REQUEST_ESTIMATOR; bytesPerToken: number }
) & {
  contextWindowTokens: number;
  outputReserveTokens: number;
  estimationMarginTokens: number;
  inputBudgetTokens: number;
  estimatedInputTokens: number;
  toolDefinitionBytes: number;
  requestBytes: number;
  maxRequestBytes: number;
}

export type ContextLimitFailure =
  /** One taken input alone exceeds the token budget after fixed overhead. */
  | { limit: "input"; itemId: string; estimatedTokens: number; budget: number }
  | { limit: "required_storage" | "provider_context" }
  | { limit: "input_tokens" | "request_bytes"; budget: ContextBudgetMeasurement };

/** The provider adapter prepares the fixed request fields once per tool offer. */
export type ContextRequestSizer = (tools: readonly ToolDefinition[]) =>
  (messages: readonly Message[]) => ContextBudgetMeasurement;

export function parseContextLimitFailure(reason: string): ContextLimitFailure | undefined {
  if (!reason.startsWith("context_limit:")) return;
  try {
    const value = JSON.parse(reason.slice("context_limit:".length));
    if (value?.limit === "required_storage" || value?.limit === "provider_context") return { limit: value.limit };
    if (value?.limit === "input") {
      const { itemId, estimatedTokens, budget } = value;
      if (typeof itemId !== "string" || !itemId.trim() || !Number.isSafeInteger(estimatedTokens)
        || !Number.isSafeInteger(budget) || budget < 0 || estimatedTokens <= budget) return;
      return { limit: "input", itemId, estimatedTokens, budget };
    }
    if (!["input_tokens", "request_bytes"].includes(value?.limit)) return;
    const { estimator, bytesPerToken } = value.budget ?? {};
    if (estimator !== LEGACY_ESTIMATOR && estimator !== REQUEST_ESTIMATOR) return;
    if (estimator === REQUEST_ESTIMATOR && (!Number.isFinite(bytesPerToken)
      || bytesPerToken < MIN_BYTES_PER_TOKEN || bytesPerToken > MAX_BYTES_PER_TOKEN)) return;
    const fields = ["contextWindowTokens", "outputReserveTokens", "estimationMarginTokens", "inputBudgetTokens",
      "estimatedInputTokens", "toolDefinitionBytes", "requestBytes", "maxRequestBytes"] as const;
    if (fields.some(key => !Number.isSafeInteger(value.budget[key]) || value.budget[key] < 0)) return;
    const budget = Object.fromEntries(fields.map(key => [key, value.budget[key]])) as Omit<ContextBudgetMeasurement, "estimator">;
    return { limit: value.limit, budget: estimator === LEGACY_ESTIMATOR
      ? { ...budget, estimator } : { ...budget, estimator, bytesPerToken } };
  } catch { return; }
}

/** One provider-neutral request. A retry reuses this capture. */
export interface InferenceContext {
  readonly sessionId: string;
  readonly channelId: string;
  readonly turnId: number;
  readonly timelineRevision: number;
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
  readonly fixedToolCount?: number;
  readonly privateApprovalContext?: true;
  /** Only original input items represented in this request may get receipts. */
  readonly representedItemIds: readonly string[];
  readonly takenItemIds: readonly string[];
}

/** Size failures happen before reserving a model call or attempt. */
export type ContextBuildResult = { readonly ok: true; readonly value: InferenceContext }
  | { readonly ok: false; readonly code: "context_limit"; readonly message: string; readonly detail?: ContextLimitFailure };

/** Attributed agent experience; system instructions are configuration, not events. */
export interface ContextEntry {
  seq: number;
  at: string;
  channelId: string;
  turnId: number;
  from: string;
  kind?: "participant_message" | "channel_notice" | "external_notice";
  /** Optional host-supplied external attribution. */
  externalSource?: string;
  sourceChannelId?: string;
  message: Message;
}

/** Read-only projection of the storage timeline. Values never alias stored
 * records. Listeners run after a commit that changed the timeline. */
export interface SharedContextStore {
  snapshot(): ContextEntry[];
  subscribe(listener: () => void): () => void;
}

/** Turn-scoped operations available to the execution loop. */
export interface TurnContext {
  append(message: Message): void;
  /** The sole dispatch boundary. It records dispatch before invoking the tool,
   * invokes before publishing started to prevent reentrant cancellation, and
   * returns a paired skipped result for denial or closed approval. A test
   * barrier resolves before the last cancellation check. */
  dispatchTool(call: ToolCall, execute: ExecuteTurnTool): Promise<{ content: string; dispatched: boolean;
    /** Decision 0021: recorded with the paired result of a dispatched call. */
    outcome?: import("./tools.ts").ToolOutcome; usage?: import("./web.ts").WebResultUsage }>;
  /** Take pending inbox items (messages and notices) into this turn. */
  drainNotices?(): void;
  finish?(): boolean;
  emit?(event: LoopEvent): void;
  /** Decision 0013. Throwing from append means the turn was fenced (stopped or
   * ended); the loop must not continue. The members below mirror TurnPort. */
  confirm?(milestone: "delivered" | "seen"): void;
  checkpoint?(): boolean;
  signal?: AbortSignal;
}
