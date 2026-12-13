/** Exhausted/cancelled publication of an already committed assistant record. */
export class AssistantPublicationError extends Error {
  constructor(readonly recordId: string, readonly attempts: number, cause: unknown, readonly cancelled = false) {
    super(`Assistant record ${recordId} could not be published after ${attempts} sent-marker attempt(s)${cancelled ? " (shutdown)" : ""}`, { cause });
    this.name = "AssistantPublicationError";
  }
}

function transientStorageError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  // Do not retry arbitrary failures based on message text or provider/network errors.
  return typeof code === "string" && /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(code);
}

function retryDelay(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = (retry: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve(retry);
    };
    const abort = () => finish(false);
    const timer = setTimeout(() => finish(true), 25);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** At most one 25ms backoff. No user prompt or provider execution is retried. */
export async function markForPublication<T>(recordId: string, write: (attempt: number) => Promise<T>, signal: AbortSignal): Promise<T> {
  try { return await write(1); }
  catch (firstError) {
    if (!transientStorageError(firstError)) throw new AssistantPublicationError(recordId, 1, firstError);
    if (!await retryDelay(signal)) throw new AssistantPublicationError(recordId, 1, firstError, true);
    try { return await write(2); }
    catch (error) { throw new AssistantPublicationError(recordId, 2, error); }
  }
}
