import type { EditArgs } from "../../../contracts/execution.ts";

export const maxFileBytes = 1024 * 1024;
export interface Problem { code: string; message: string; edit_index?: number; match_count?: number }

function occurrences(text: string, needle: string) {
  let first = -1, count = 0, cursor = 0;
  while ((cursor = text.indexOf(needle, cursor)) !== -1) {
    if (!count++) first = cursor;
    cursor += needle.length;
  }
  return { first, count, end: first + needle.length };
}

// Compare whole lines only. Keep offsets in the original file, so normalization
// cannot touch whitespace outside the selected lines.
function relaxed(text: string, old: string, newline: string) {
  const trim = (line: string) => {
    let start = 0, end = line.length;
    while (start < end && (line[start] === " " || line[start] === "\t")) start++;
    while (end > start && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
    return line.slice(start, end);
  };
  const lines = text.split(newline);
  const normalized = lines.map(trim);
  const wanted = old.split(newline).map(trim).join("\n");
  const suffix = old.endsWith(newline) ? "" : "\n";
  const needle = "\n" + wanted + suffix;
  const haystack = "\n" + normalized.join("\n") + "\n";
  let count = 0, first = -1, end = -1;
  for (let cursor = 0; (cursor = haystack.indexOf(needle, cursor)) !== -1; cursor++) {
    if (count++) continue;
    let line = 0, offset = 0;
    first = 0;
    while (offset < cursor) {
      offset += normalized[line]!.length + 1;
      first += lines[line++]!.length + newline.length;
    }
    end = first;
    const parts = old.split(newline);
    for (let i = 0; i < parts.length; i++) {
      if (i) end += newline.length;
      if (i < parts.length - 1 || suffix) end += lines[line++]!.length;
    }
  }
  return { first, count, end };
}

export function replace(original: string | undefined, edits: EditArgs["edits"]):
  { text: string; whitespace_tolerant: boolean } | Problem {
  const newline = original?.match(/\r?\n/)?.[0] ?? edits[0]!.new.match(/\r?\n/)?.[0] ?? "\n";
  let text = original, tolerant = false;
  for (const [edit_index, edit] of edits.entries()) {
    const old = edit.old.replace(/\r?\n/g, newline);
    const value = edit.new.replace(/\r?\n/g, newline);
    const large = { code: "file_too_large", message: "Edited file would exceed 1 MiB.", edit_index };
    if (!old) {
      if (text !== undefined) return { code: "invalid_arguments", message: "Empty old requires a missing file.", edit_index };
      text = value;
    } else {
      const absent = { code: "not_found", message: "Read the file and supply matching text.", edit_index };
      if (text === undefined) return absent;
      const exact = occurrences(text, old);
      const match = exact.count ? exact : relaxed(text, old, newline);
      if (!match.count) return absent;
      if (match.count > 1 && !(exact.count && edit.replaceAll))
        return { code: "ambiguous", message: "Supply more context to select one match.", edit_index, match_count: match.count };
      if (!exact.count) tolerant = true;
      if (match.count > 1) {
        // Check expansion before allocating the replacement.
        if (Buffer.byteLength(text) + match.count * (Buffer.byteLength(value) - Buffer.byteLength(old)) > maxFileBytes) return large;
        text = text.replaceAll(old, () => value);
      } else text = text.slice(0, match.first) + value + text.slice(match.end);
    }
    if (Buffer.byteLength(text) > maxFileBytes) return large;
  }
  return { text: text!, whitespace_tolerant: tolerant };
}
