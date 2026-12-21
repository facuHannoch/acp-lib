import type { ContextLimits, ContextTurnOutcome, InferenceRead, InferenceStorageReads } from "../../contracts/context.ts";
import type { TimelineEntry } from "../../contracts/storage.ts";

/** Charge the serialized message, the UTF-8 bytes of variable entry fields,
 * and a fixed allowance for scalar fields and record framing. */
export const entryOverhead = 128;
export const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

export interface ContextRow {
  seq: number;
  bytes: number;
  textBytes?: number;
  kind: "input" | "assistant" | "other";
}

export interface ContextRows {
  contextTurnStart(channelId: string, turnId: number): number | undefined;
  contextTrigger(turnId: number): ContextRow | undefined;
  contextPreviousResponse(turnId: number): number;
  contextInputs(turnId: number, after: number, limit: number): ContextRow[];
  /** Active-turn mixed inputs remain required through tool calls and resume. */
  contextAttachmentInputs(turnId: number, limit: number): ContextRow[];
  contextActive(turnId: number, limit: number): ContextRow[];
  contextLocal(channelId: string, before: number, limit: number): ContextRow[];
  contextRecent(before: number, limit: number, legacy?: boolean): ContextRow[];
  contextShared(channelId: string, candidates: number): ContextRow[];
  contextPolicies(turnId: number, limit: number, bytes: number): { names: string[]; bytes: number } | undefined;
  contextUnfinished(turnId: number, maxBytes: number): { outcome: ContextTurnOutcome; bytes: number } | undefined;
  contextEntry(seq: number): TimelineEntry;
  contextHistoricalEntry(seq: number): TimelineEntry;
}

export function validReadLimits(limits: ContextLimits): boolean {
  return [limits.maxReadRecords, limits.maxSharedCandidates, limits.maxTakenItems]
    .every(n => Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER)
    && Number.isSafeInteger(limits.maxPolicyBytes) && limits.maxPolicyBytes > 0
    && Number.isSafeInteger(limits.maxReadBytes) && limits.maxReadBytes >= 0;
}

/** Required bodies are read in full. Only optional history consumes the byte
 * allowance, and newly taken inputs use their own boundary count. */
export function readInference(rows: ContextRows, input: Parameters<InferenceStorageReads["readInferenceContext"]>[0],
  turnStart: number): InferenceRead | { code: "context_limit" } {
  const { channelId, turnId, limits } = input;
  const { maxReadRecords, maxReadBytes, maxSharedCandidates } = limits;
  const overflow = { code: "context_limit" } as const;
  const trigger = rows.contextTrigger(turnId);
  const latest = rows.contextPreviousResponse(turnId);
  const taken = rows.contextInputs(turnId, latest, limits.maxTakenItems + 1);
  if (taken.length > limits.maxTakenItems) return overflow;
  // A newly taken attachment or trigger is still just one exempt row.
  const scanLimit = maxReadRecords + taken.length;
  const attachmentInputs = rows.contextAttachmentInputs(turnId, scanLimit + 1);
  const requiredRows = [...new Map([...(trigger ? [trigger] : []), ...taken, ...attachmentInputs].map(row => [row.seq, row])).values()]
    .sort((a, b) => a.seq - b.seq);
  let records = scanLimit - requiredRows.length;
  if (records < 0) return overflow;
  const policies = rows.contextPolicies(turnId, maxReadRecords, limits.maxPolicyBytes);
  if (!policies) return overflow;

  let bytes = maxReadBytes;
  function charge(group: readonly ContextRow[], reserveRecords = 0, reserveBytes = 0) {
    const cost = group.reduce((total, row) => total + row.bytes, 0);
    if (group.length > records - reserveRecords || cost > bytes - reserveBytes) return false;
    records -= group.length;
    bytes -= cost;
    return true;
  }
  const required = requiredRows.map(row => rows.contextEntry(row.seq));
  const bySeq = new Map(required.map(entry => [entry.seq, entry]));
  const takenItemIds = taken.map(row => bySeq.get(row.seq)!.itemId!);
  const requiredSeqs = new Set(requiredRows.map(row => row.seq));

  // Direct storage callers retain legacy continuation behavior. An explicit
  // list, even an empty one, comes from the session's tool definitions.
  if (latest) {
    const assistant = rows.contextEntry(latest);
    const retain = (name: string) => input.keepLatestWhole?.includes(name)
      ?? (name === "web_search" || name === "web_fetch" || name.startsWith("mcp__"));
    if (assistant.message.role === "assistant" && assistant.message.calls.some(call => retain(call.name))) {
      const suffix = rows.contextActive(turnId, scanLimit + 1);
      const first = suffix.find(row => row.seq === latest);
      if (!first) return overflow;
      const callIds = new Set(assistant.message.calls.map(call => call.id));
      const resultRows = suffix.filter(row => row.seq > latest && row.kind === "other");
      const resultEntries = resultRows.map(row => rows.contextEntry(row.seq)).filter(entry => entry.message.role === "tool" && callIds.has(entry.message.callId));
      const ids = new Set(resultEntries.map(entry => entry.message.role === "tool" ? entry.message.callId : ""));
      if (ids.size !== callIds.size || resultEntries.length !== callIds.size) return overflow;
      const groupRows = [first, ...resultRows.filter(row => resultEntries.some(entry => entry.seq === row.seq))];
      if (groupRows.length > records) return overflow;
      records -= groupRows.length;
      required.push(assistant, ...resultEntries);
      for (const row of groupRows) requiredSeqs.add(row.seq);
    }
  }

  // The newest bounded suffix can start with orphaned tool results. Start a
  // group only at an assistant row and verify its entire result set after load.
  const groups: ContextRow[][] = [];
  let exchange: ContextRow[] | undefined;
  if (records && bytes) for (const row of rows.contextActive(turnId, scanLimit).reverse()) {
    if (requiredSeqs.has(row.seq)) continue;
    if (row.kind === "assistant") { exchange = [row]; groups.push(exchange); }
    else if (row.kind === "other") exchange?.push(row);
    else if (!requiredSeqs.has(row.seq)) groups.push([row]);
  }
  const optionalTurn: TimelineEntry[] = [];
  for (const group of groups.reverse()) {
    if (!charge(group)) continue;
    const entries = group.map(row => rows.contextEntry(row.seq));
    const first = entries[0]!.message;
    if (first.role === "assistant") {
      const results = new Set(entries.slice(1).flatMap(({ message }) => message.role === "tool" ? [message.callId] : []));
      if (results.size !== entries.length - 1 || results.size !== first.calls.length || first.calls.some(call => !results.has(call.id))) continue;
    }
    optionalTurn.push(...entries);
  }

  const localHistory: TimelineEntry[] = [], sharedHistory: TimelineEntry[] = [];
  if (records && bytes) {
    const local = rows.contextLocal(channelId, turnStart, maxReadRecords);
    const shared = rows.contextShared(channelId, maxSharedCandidates).slice(0, maxReadRecords);
    // Reserve room for a recent shared exchange even when a long local
    // transcript can fill every record slot. Return unused space to local.
    let reserveRecords = 0, reserveBytes = 0;
    const sharedSlots = records > 1 ? Math.max(1, Math.floor(records / 3)) : 0;
    for (const row of shared) {
      if (reserveRecords === sharedSlots) break;
      if (reserveBytes + row.bytes > Math.floor(bytes / 3)) continue;
      reserveRecords++;
      reserveBytes += row.bytes;
    }
    const deferred: ContextRow[] = [];
    for (const row of local) {
      if (charge([row], reserveRecords, reserveBytes))
        localHistory.push(rows.contextHistoricalEntry(row.seq));
      else deferred.push(row);
    }
    for (const row of shared) if (charge([row])) sharedHistory.push(rows.contextHistoricalEntry(row.seq));
    for (const row of deferred) if (charge([row])) localHistory.push(rows.contextHistoricalEntry(row.seq));
  }
  const unfinished: ContextTurnOutcome[] = [];
  const historicalTurns = new Set([...localHistory, ...sharedHistory].sort((a, b) => b.seq - a.seq).map(row => row.turnId));
  for (const id of historicalTurns) {
    if (!records || !bytes) break;
    const record = rows.contextUnfinished(id, bytes);
    if (!record) continue;
    bytes -= record.bytes;
    records--;
    unfinished.push(record.outcome);
  }
  const order = (a: TimelineEntry, b: TimelineEntry) => a.seq - b.seq;
  return { required: required.sort(order), optionalTurn: optionalTurn.sort(order), localHistory: localHistory.sort(order),
    sharedHistory: sharedHistory.sort(order), unfinished, takenItemIds, policyNames: policies.names };
}
