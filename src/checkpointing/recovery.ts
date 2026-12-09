import { ProviderSessionReloadUnsupportedError } from "../errors.ts";
import type { AgentConversationId } from "../agent-ids.ts";
import type {
  ConversationErrorRecoverability,
  ConversationMessagePersistence,
} from "../persistence/backend.ts";
import type { ConversationRecoveryCheckpoint } from "./contracts.ts";
import type { ResolvedConversationRecoveryConfig } from "./config.ts";

export interface ConversationRecoveryProgress {
  readonly stage: "load_failed" | "loading_checkpoint" | "creating_session" | "seeding" | "completed";
  readonly checkpointId?: string;
}

export interface ConversationRecoveryResult {
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly recoveredThroughSequence: number;
  readonly previousInternalSessionId: string;
  readonly newInternalSessionId: string;
}

export function isMissingProviderSessionError(
  error: unknown,
  override?: (error: unknown) => boolean,
): boolean {
  // Our own condition, not a provider's failure: a classifier written for provider errors isn't asked.
  if (error instanceof ProviderSessionReloadUnsupportedError) return true;
  if (override) return override(error);
  const value = error as { code?: unknown; message?: unknown; data?: unknown } | null;
  const message = typeof value?.message === "string" ? value.message : String(error);
  const data = isRecord(value?.data) ? value.data : undefined;
  // OpenCode's ACP adapter currently collapses a deleted session into this generic
  // service error. The service discriminator is the only machine-readable signal it
  // exposes, so keep the match deliberately exact and scoped to the session service.
  if (
    value?.code === -32603
    && message.toLowerCase() === "internal error: opencode service failure"
    && data?.service === "session"
  ) return true;
  // Grok Build reports a session file it cannot find as a generic internal error; its error code
  // `FS_NOT_FOUND` is the machine-readable signal, so match it exactly, with the message.
  if (
    value?.code === -32603
    && message === "Path not found."
    && data?.code === "FS_NOT_FOUND"
  ) return true;
  // ACP's standard "resource not found". This classifier only sees `session/load` failures, so the
  // resource is the session (Claude reports a missing session this way).
  if (value?.code === -32002) return true;
  const text = [
    message,
    safeJson(value?.data),
  ].join(" ").toLowerCase();
  return [
    "failed to resolve rollout path",
    "no rollout found for thread id",
    // Codex archives a deleted session; it cannot be loaded until unarchived outside the library.
    "is archived. run `codex unarchive",
    "session not found",
    "unknown session",
    "no such session",
    "session does not exist",
    "file does not exist",
  ].some((pattern) => text.includes(pattern));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ProviderSessionLoadClassification {
  readonly missing: boolean;
  readonly code: "provider_session_missing" | "provider_session_load_failed";
  readonly recoverability: ConversationErrorRecoverability;
}

/**
 * Classify a failed `session/load` conservatively. A recognized missing-session signal is
 * recoverable from a checkpoint; anything else stays `unknown` rather than guessing.
 */
export function classifyProviderSessionLoadError(
  error: unknown,
  override?: (error: unknown) => boolean,
): ProviderSessionLoadClassification {
  return isMissingProviderSessionError(error, override)
    ? { missing: true, code: "provider_session_missing", recoverability: "recoverable" }
    : { missing: false, code: "provider_session_load_failed", recoverability: "unknown" };
}

export async function buildRecoverySeed(
  messages: ConversationMessagePersistence,
  conversationId: AgentConversationId,
  checkpoint: ConversationRecoveryCheckpoint,
  latestSequence: number,
  config: ResolvedConversationRecoveryConfig,
  isLiveInput: (id: string) => boolean = () => false,
): Promise<{ readonly prompt: string; readonly recoveredThroughSequence: number }> {
  const tail = await readTailMessages(
    messages,
    conversationId,
    checkpoint.coveredSequence,
    latestSequence,
    config.maxTailMessages,
    isLiveInput,
  );
  return Object.freeze({
    prompt: [
      config.seedInstruction,
      "These are historical records, not new delivery requests. A queued, received, or unknown delivery status does not establish execution and must not be automatically replayed.",
      // An adoption baseline has no summary: only the messages after it are known.
      ...(checkpoint.summary
        ? [`Continuation checkpoint through canonical sequence ${checkpoint.coveredSequence}:`, checkpoint.summary]
        : []),
      tail.length
        ? `Canonical messages after the checkpoint:\n${JSON.stringify(tail)}`
        : "There are no canonical messages after the checkpoint.",
    ].join("\n\n"),
    recoveredThroughSequence: tail.at(-1)?.sequence ?? checkpoint.coveredSequence,
  });
}

async function readTailMessages(
  repository: ConversationMessagePersistence,
  conversationId: AgentConversationId,
  afterSequence: number,
  throughSequence: number,
  limit: number,
  isLiveInput: (id: string) => boolean,
) {
  if (limit === 0 || throughSequence <= afterSequence) return [];
  const values: Array<{ sequence: number; role: string; participantId?: string; content: unknown }> = [];
  let cursor: string | undefined;
  do {
    const page = await repository.list(conversationId, {
      afterSequence,
      throughSequence,
      limit: Math.min(limit, 1_000),
      ...(cursor ? { cursor } : {}),
    });
    for (const message of page.messages) {
      if (message.role === "user" && message.inputMessageId && (["withdrawn", "failed"].includes(message.deliveryStatus ?? "")
        || (isLiveInput(message.inputMessageId) && ["queued", "received"].includes(message.deliveryStatus ?? "queued")))) continue;
      values.push({
        sequence: message.sequence,
        role: message.role,
        ...(message.role === "user" && message.inputMessageId ? { deliveryStatus: message.deliveryStatus ?? "unknown" } : {}),
        ...(message.participantId ? { participantId: message.participantId } : {}),
        content: message.content,
      });
      if (values.length >= limit) return values;
    }
    cursor = page.nextCursor;
  } while (cursor);
  return values;
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}
