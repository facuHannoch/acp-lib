// One unified hunk with up to three unchanged lines on either side.
// Keep line terminators for the no-final-newline marker and CRLF changes.
function lines(text: string) { return text.match(/[^\n]*\n|[^\n]+$/g) ?? []; }

export function preview(path: string, before: string | undefined, after: string, limit: number,
  outsideWorkspace: boolean, whitespace_tolerant: boolean) {
  const base = { ok: true, outsideWorkspace, whitespace_tolerant };
  let diff = "", remaining = limit - Buffer.byteLength(JSON.stringify({ ...base, diff, diffTruncated: false }));
  let raw = 16 * 1024, diffTruncated = false;
  function add(line: string) {
    const length = Buffer.byteLength(line), encoded = Buffer.byteLength(JSON.stringify(line)) - 2;
    if (length <= raw && encoded <= remaining) {
      diff += line; raw -= length; remaining -= encoded;
    } else {
      diffTruncated = true;
      for (const char of line) {
        raw -= Buffer.byteLength(char);
        remaining -= Buffer.byteLength(JSON.stringify(char)) - 2;
        if (raw < 0 || remaining < 0) break;
        diff += char;
      }
    }
  }
  if (before !== after) {
    const a = lines(before ?? ""), b = lines(after);
    let start = 0, tail = 0;
    while (start < a.length && a[start] === b[start]) start++;
    while (tail < Math.min(a.length, b.length) - start && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
    const from = Math.max(0, start - 3), omit = Math.max(0, tail - 3);
    const range = (length: number) => (length ? from + 1 : 0) + "," + (length - omit - from);
    const name = JSON.stringify(path);
    add("--- " + (before === undefined ? "/dev/null" : name) + "\n+++ " + name + "\n");
    if (!diffTruncated && (a.length || b.length)) add("@@ -" + range(a.length) + " +" + range(b.length) + " @@\n");
    function block(prefix: string, source: string[], first: number, end: number) {
      for (let i = first; i < end && !diffTruncated; i++) {
        const line = source[i]!;
        add(prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"));
      }
    }
    block(" ", a, from, start);
    block("-", a, start, a.length - tail);
    block("+", b, start, b.length - tail);
    block(" ", b, b.length - tail, b.length - omit);
  }
  return { ...base, diff, diffTruncated };
}
