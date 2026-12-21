import type { McpServer } from "./mcp.ts";

/** Decisions 0016 and 0017: a validated portable session configuration.
 * Script files and credential environment variables are destination resources. */
export type ToolDecision = "allow" | "ask" | "deny";
/** Shell and edit ignore fallback and default to ask. Scoped result reads and
 * shell_job bypass policy. Decision 0047. */
export interface ToolPolicy {
  fallback: ToolDecision;
  mcp?: "allow" | "deny";
  /** Fingerprinted, default ask. Combine with edit and attachment path decisions by maximum restriction. */
  outsideWorkspace?: ToolDecision;
  tools: Record<string, ToolDecision>;
}
/** Opt-in request sizing for a managed Chat Completions model. Decision 0037. */
export interface ModelContextBudget {
  contextWindowTokens: number;
  outputReserveTokens?: number;
  maxOutputTokens?: number;
  estimationMarginTokens?: number;
  maxRequestBytes?: number;
}
/** Scripted requests use the same portable budget, with maxOutputTokens
 * affecting sizing only. The script supplies responses, never the profile. */
export type ManagedModel = { protocol: "scripted"; script: string; imageInput?: boolean; contextBudget?: ModelContextBudget }
  | { protocol: "openrouter"; model: string; apiKeyEnv: string; imageInput?: boolean; contextBudget?: ModelContextBudget }
  | { protocol: "openai-compatible"; providerId: string; model: string; baseUrl: string; contextBudget?: ModelContextBudget } & ({ credentialMode?: never; apiKeyEnv?: string } | { credentialMode: "relay"; apiKeyEnv?: never })
  | { protocol: "opencode-go"; model: string; apiKeyEnv?: string; contextBudget?: ModelContextBudget };

/** Both text-only managed sources use the same Chat Completions client. */
export type CompatibleModel = Extract<ManagedModel, { protocol: "openai-compatible" | "opencode-go" }>;
export const OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const OPENCODE_GO_KEY_ENV = "OPENCODE_API_KEY";
export function isCompatibleModel(model: ManagedModel | undefined): model is CompatibleModel {
  return model?.protocol === "openai-compatible" || model?.protocol === "opencode-go";
}
/** Decision 0035: independent portable web backends, with credential names only. */
export interface ExaSearchConfig { backend: "exa"; apiKeyEnv?: string; maxResults?: number; excerptBytes?: number; deadlineMs?: number }
export type WebFetchConfig = { backend: "exa"; apiKeyEnv?: string; deadlineMs?: number } | { backend: "http"; deadlineMs?: number };
export interface WebConfig { webSearch?: ExaSearchConfig; webFetch?: WebFetchConfig }
export interface ManagedConfig {
  /** Inherited names exempt from the secret-name filter. Managed credentials always stay excluded. */
  shell?: { keepEnv?: string[] };
  version: 1;
  limits?: { unattendedTurns?: number; mcpCallTimeoutMs?: number };
  mcpServers?: Record<string, McpServer>;
  system: string;
  model: ManagedModel;
  defaultPolicy: string;
  timelineTools?: boolean;
  webSearch?: ExaSearchConfig;
  webFetch?: WebFetchConfig;
  policies: Record<string, ToolPolicy>;
}

/** Immutable acceptance metadata. `explicit` records absence distinctly from
 * a named override. `inherited` is the deduplicated source-turn restriction
 * set for a notice; callers cannot supply it for a participant message. */
export interface ItemPolicy {
  explicit?: string;
  resolved: string;
  inherited: string[];
}

/** One request names one exact call; arguments are the original JSON text.
 * IDs are unique within the lifetime of a server and cannot authorize a
 * different request. Requests never survive restart as grants. */
export interface ApprovalRequest {
  /** Exact shell command and effective absolute working directory. */
  command?: string;
  cwd?: string;
  /** Shell execution lifetime. A null timeout means no per-call deadline. */
  background?: boolean;
  timeoutMs?: number | null;
  /** Determined after symlink resolution for path-checked operations. */
  outsideWorkspace?: boolean;
  /** Unified edit preview, at most 16 KiB. */
  diff?: string;
  diffTruncated?: boolean;
  requestId: string;
  channel: string;
  turnId: string;
  toolCallId: string;
  tool: string;
  arguments: string;
}
export type ApprovalAnswer = "allow_once" | "deny";
/** Optional initialize field. Only true declares this connection as the
 * approval consumer; callbacks must remain empty. */
export interface ApprovalInitialization { approval?: boolean }
export type ApprovalCloseReason = "approval_denied" | "approval_timeout" | "approval_unhandled"
  | "approval_disconnected" | "approval_cancelled_by_suspension"
  | "approval_cancelled_by_interrupt" | "approval_cancelled_by_stop"
  /** Decision 0021: the tool was revoked or removed, or its handler left, while the request was open. */
  | "tool_unavailable";

/** A skipped call records a paired tool result with this stable reason. */
export interface SkippedToolResult { ok: false; code: ApprovalCloseReason | "policy_denied" | "workspace_unavailable"; message: string }
