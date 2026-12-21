/** Machine-local binding. Availability reflects directory existence at view time. */
export interface WorkspaceView { cwd: string; available: boolean }

/** Model input. Resolve relative cwd against the session workspace for this call only. */
export interface ShellArgs {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  background?: boolean;
}

/** Ordered replacements on a single file. Empty old creates a missing file. */
export interface EditArgs {
  path: string;
  edits: { old: string; new: string; replaceAll?: boolean }[];
}

/** Validated invocation. Timeout starts at launch. A background signal belongs
 * to the session resource manager and remains live after turn completion. */
export interface RunRequest {
  invocationId: string;
  channel: string;
  command: string;
  cwd: string;
  background: boolean;
  timeoutMs?: number;
  signal: AbortSignal;
  /** Drain both streams through settlement. Await writes to bound queued output. */
  output(stream: "stdout" | "stderr", bytes: Uint8Array): void | Promise<void>;
}

/** Nonzero exit is a command outcome. Report uncertain cleanup explicitly. */
export type RunOutcome =
  | { status: "exited"; exitCode: number | null; signal?: string }
  | { status: "timed_out" | "interrupted"; termination: "confirmed" | "uncertain" }
  | { status: "uncertain" };

/** Launch acknowledgment precedes settlement. Abort requests process group cleanup. */
export type RunLaunch =
  | { ok: false; code: string; message: string }
  | { ok: true; settled: Promise<RunOutcome> };

/** File operations distinguish expected failures from adapter faults. */
export type FileResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

/** Decision 0046. One environment for commands and edits. Paths are absolute. */
export interface ExecutionPort {
  run(request: RunRequest): Promise<RunLaunch>;
  /** Read at most the allowed size, preserving mode. Missing files return undefined. */
  read(path: string, maxBytes: number, signal: AbortSignal): Promise<FileResult<{ bytes: Uint8Array; mode: number } | undefined>>;
  /** Create missing parents, flush a sibling temporary file and rename once. */
  writeAtomic(path: string, bytes: Uint8Array, mode: number | undefined, signal: AbortSignal): Promise<FileResult<void>>;
  /** Resolve symlinks including in ancestors of a missing target. */
  realpath(path: string, signal: AbortSignal): Promise<FileResult<string>>;
}

/** Available with shell. Resolve IDs only within the calling session and channel. */
export interface ShellJobArgs { id: string; action: "status" | "output" | "cancel" }

/** Format 11. Persist before launch. Commit settlement before sending an
 * ExternalNotice with itemId job:<id> and the original policyNames. Recover
 * nonterminal records as uncertain without repeating the invocation. */
export type ShellJobRecord = {
  id: string;
  channel: string;
  turnId: number;
  callId: string;
  policyNames: readonly string[];
  command: string;
  cwd: string;
  output?: import("./tools.ts").HarnessResultReference;
} & (
  | { state: "launching" | "running" }
  | { state: "terminal"; outcome: RunOutcome | { status: "failed"; code: string }; noticePending: boolean }
);

/** Deliver only after terminal commit. Retry with the same identity and
 * policy names until accepted by the originating channel. */
export type JobCompletionNotice = import("./agent.ts").ExternalNotice & {
  itemId: `job:${string}`;
};

/** Fence launches synchronously before awaiting cleanup. A pending suspension
 * stays fenced through confirmation. Resume re-enables delivery of pending
 * notices without restarting terminated resources. Omitted channel means all. */
export interface ResourceLifecycle {
  suspend(channel?: string): Promise<"confirmed" | "pending">;
  resume(channel?: string): void;
  deleteChannel(channel: string): Promise<void>;
  stop(reason: "stop" | "replacement"): Promise<void>;
}
