import { HarnessClientError } from "../native-harness/src/client.ts";

/** A definitive refusal before the harness saved a message. Counts refer to
 * UTF-8 bytes after JSON encoding, including quotes and escapes. */
export class NativeInputTooLargeError extends HarnessClientError {
  declare readonly code: "input_too_large";
  declare readonly maxBytes: number;
  declare readonly actualBytes: number;
  constructor(maxBytes: number, actualBytes: number) {
    super("input_too_large", `Native input is ${actualBytes} encoded bytes. The limit is ${maxBytes} bytes. Shorten the message or send the content as a file attachment.`,
      undefined, maxBytes, actualBytes);
    this.name = "NativeInputTooLargeError";
  }
}

export function submissionError(error: unknown) {
  if (error instanceof HarnessClientError && error.code === "input_too_large"
    && error.maxBytes !== undefined && error.actualBytes !== undefined)
    return new NativeInputTooLargeError(error.maxBytes, error.actualBytes);
  return error;
}

export type HarnessUnavailableCode = "not_running" | "failed" | "stopped" | "open_timeout" | "start_failed" | "reopen_failed";

/** The harness cannot currently be used. The code identifies which lifecycle condition prevented it. */
export class HarnessUnavailableError extends Error {
  readonly code: HarnessUnavailableCode;

  constructor(message: string, options?: { cause?: unknown; code?: HarnessUnavailableCode }) {
    super(message, options);
    this.name = "HarnessUnavailableError";
    this.code = options?.code ?? "failed";
  }
}

/** The running harness lacks a capability required by this integration. */
export class HarnessIncompatibleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessIncompatibleError";
  }
}

export function pendingRetirementError(channel: string): HarnessClientError {
  return new HarnessClientError("channel_retired", `Channel ${channel} is pending retirement`);
}

export const codeOf = (error: unknown): string | undefined => error instanceof HarnessClientError ? error.code : undefined;
/** The request's outcome is unknown: it may or may not have been applied. */
export const ambiguous = (error: unknown) => { const code = codeOf(error); return code === "timeout" || code === "transport_closed" || code === "closed"; };

export function terminalStartupError(error: unknown): error is Error {
  return error instanceof HarnessIncompatibleError || (error instanceof Error && "code" in error &&
    (error.code === "invalid_config" || error.code === "reminder_batch_retry_exhausted" || error.code === "relay_cleanup_unconfirmed"));
}
