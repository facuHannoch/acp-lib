import type { ResultMatches, ResultPage } from "../../../contracts/tools.ts";

type FetchPage = (offset: number, length: number) => Promise<ResultPage>;
const bytes = (text: string) => Buffer.byteLength(text);

/** Stop before splitting a code point, accounting for escaped JSON as well
 * as the requested number of raw output bytes. */
function prefix(text: string, raw: number, encoded: number) {
  let end = 0;
  for (const character of text) {
    raw -= bytes(character);
    encoded -= bytes(JSON.stringify(character)) - 2;
    if (raw < 0 || encoded < 0) break;
    end += character.length;
  }
  return text.slice(0, end);
}

export function bytePage(page: ResultPage, offset: number, length: number, limit: number) {
  const envelope = { ok: true, text: "", total_bytes: page.totalBytes, eof: false, next_offset: Number.MAX_SAFE_INTEGER };
  const text = prefix(page.text, length, limit - bytes(JSON.stringify(envelope)));
  const eof = page.eof && text.length === page.text.length;
  if (!text && !eof) return;
  return JSON.stringify({ ok: true, text, total_bytes: page.totalBytes, eof, ...(!eof ? { next_offset: offset + bytes(text) } : {}) });
}

/** Search via the existing byte port for both producers. Keep only the
 * displayable prefix and enough overlap to match across chunk boundaries,
 * even for output with no newline. */
export async function matchingLines(read: FetchPage, pattern: string, ignoreCase: boolean, start: number,
  length: number, limit: number, chunkSize: number) {
  const fold = (s: string) => ignoreCase ? s.toLowerCase() : s;
  const needle = fold(pattern);
  const matches: ResultMatches["matches"] = [];
  let remaining = limit - bytes(JSON.stringify({ ok: true, matches, next_offset: Number.MAX_SAFE_INTEGER }));
  let line = 1, offset = 0, head = "", overlap = "", found = false, pending = false;
  function consume(part: string) {
    pending = true;
    if (line < start) return;
    if (head.length < limit) head += part.slice(0, limit - head.length);
    if (!found) {
      const text = overlap + fold(part);
      found = text.includes(needle);
      overlap = needle.length > 1 ? text.slice(1 - needle.length) : "";
    }
  }
  function finish() {
    if (found) {
      const overhead = bytes(JSON.stringify({ line, text: "" })) + (matches.length ? 1 : 0);
      const value = head.endsWith("\r") ? head.slice(0, -1) : head;
      const text = prefix(value, length, remaining - overhead);
      if (remaining < overhead || (matches.length && (length <= 0 || text !== value))) return false;
      if (!text && value) return false;
      const match = { line, text };
      remaining -= bytes(JSON.stringify(match)) + (matches.length ? 1 : 0);
      length -= bytes(text);
      matches.push(match);
    }
    head = overlap = "";
    pending = found = false;
    line++;
    return true;
  }
  function more() {
    return matches.length ? JSON.stringify({ ok: true, matches, next_offset: line }) : undefined;
  }
  for (;;) {
    const page = await read(offset, chunkSize);
    const parts = page.text.split("\n");
    const tail = parts.pop()!;
    for (const part of parts) {
      consume(part);
      if (!finish()) return more();
    }
    if (tail) consume(tail);
    if (page.eof) {
      if (pending && !finish()) return more();
      return JSON.stringify({ ok: true, matches });
    }
    if (!page.text) return;
    offset += bytes(page.text);
  }
}
