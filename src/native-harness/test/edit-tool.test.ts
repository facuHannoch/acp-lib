import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EditArgs, ExecutionPort } from "../src/contracts/execution.ts";
import { prepareEdit } from "../src/capabilities/tools/edit/index.ts";
import { fileOperations } from "../src/runtime/execution/files.ts";

const port: ExecutionPort = { ...fileOperations, async run() { throw new Error("unexpected command"); } };
const signal = new AbortController().signal;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "edit-"));
  const cwd = join(root, "work"), file = join(cwd, "text");
  mkdirSync(cwd);
  const prepare = (edits: EditArgs["edits"], path = "text", ask = false, runner = port) =>
    prepareEdit(runner, cwd, JSON.stringify({ path, edits }), 16384, () => ask ? "ask" : "allow", signal);
  const apply = async (...args: Parameters<typeof prepare>) => {
    const plan = await prepare(...args);
    if (plan.problem) return plan.problem;
    return JSON.parse((await plan.execute!(signal)).content);
  };
  return { root, cwd, file, prepare, apply, [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

test("ordered edits preserve CRLF, mode and literal replacement strings, and failure is atomic", async () => {
  using f = fixture();
  writeFileSync(f.file, "one\r\ntwo two\r\n");
  chmodSync(f.file, 0o751);
  expect(await f.apply([{ old: "one", new: "1" }, { old: "two", new: "2" }])).toMatchObject({
    code: "ambiguous", edit_index: 1, match_count: 2 });
  expect(readFileSync(f.file, "utf8")).toBe("one\r\ntwo two\r\n");
  const result = await f.apply([{ old: "two", new: "$&", replaceAll: true }, { old: "one\n$&", new: "1\n2" }], f.file);
  expect(result).toMatchObject({ ok: true, whitespace_tolerant: false, outsideWorkspace: false });
  expect(result.diff).toContain("@@ -1,2 +1,2 @@\n-one\r\n-two two\r\n+1\r\n+2 $&\r\n");
  expect(readFileSync(f.file, "utf8")).toBe("1\r\n2 $&\r\n");
  expect(statSync(f.file).mode & 0o777).toBe(0o751);
  expect(readdirSync(f.cwd)).toEqual(["text"]);
});

test("only unique indentation and trailing space differences can relax matching", async () => {
  using f = fixture();
  writeFileSync(f.file, "head\n a b \n\tc\nend\n");
  expect(await f.apply([{ old: "a  b", new: "x" }])).toMatchObject({ code: "not_found", edit_index: 0 });
  expect(await f.apply([{ old: "   a b\n c  \n", new: "x\n" }])).toMatchObject({ whitespace_tolerant: true });
  expect(readFileSync(f.file, "utf8")).toBe("head\nx\nend\n");
  writeFileSync(f.file, " x");
  expect(await f.apply([{ old: "x\n", new: "y" }])).toMatchObject({ code: "not_found" });
  writeFileSync(f.file, " x\n\tx\n");
  expect(await f.apply([{ old: "  x", new: "y", replaceAll: true }])).toMatchObject({ code: "ambiguous", match_count: 2 });
});

test("create through dangling links, honor link before .., and reject empty old on an existing file", async () => {
  using f = fixture();
  mkdirSync(join(f.root, "outside", "sub"), { recursive: true });
  symlinkSync("../outside/sub", join(f.cwd, "link"));
  symlinkSync("link/../new/file", f.file);
  expect(await f.apply([{ old: "", new: "a" }, { old: "a", new: "b" }])).toMatchObject({ ok: true, outsideWorkspace: true });
  expect(readFileSync(join(f.root, "outside/new/file"), "utf8")).toBe("b");
  expect(await f.apply([{ old: "", new: "c" }])).toMatchObject({ code: "invalid_arguments", edit_index: 0 });
  expect(existsSync(join(f.cwd, "new"))).toBe(false);
});

test("typed binary and size failures include invalid UTF-8 and bounded replaceAll expansion", async () => {
  using f = fixture();
  const edits = [{ old: "a", new: "aa", replaceAll: true }];
  for (const byte of [0, 255]) {
    writeFileSync(f.file, Buffer.from([97, byte]));
    expect((await f.apply(edits)).code).toBe("binary_file");
  }
  for (const size of [1048577, 1048576]) {
    writeFileSync(f.file, "a".repeat(size));
    expect((await f.apply(edits)).code).toBe("file_too_large");
    expect(statSync(f.file).size).toBe(size);
  }
});

test("preview and result share a UTF-8 and JSON bounded diff", async () => {
  using f = fixture();
  const plan = await f.prepare([{ old: "", new: '😃"'.repeat(15000) }], "text", true);
  expect(plan.approval?.diffTruncated).toBe(true);
  expect(plan.approval?.diff.isWellFormed()).toBe(true);
  const result = await plan.execute!(signal);
  expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(16384);
  expect(JSON.parse(result.content)).toMatchObject(plan.approval!);
});

test("concurrent channels using path aliases serialize the entire read / write", async () => {
  using f = fixture();
  writeFileSync(f.file, "ab");
  symlinkSync("text", join(f.cwd, "alias"));
  let active = 0, peak = 0;
  const runner: ExecutionPort = { ...port, async read(...args) {
    peak = Math.max(peak, ++active);
    await Bun.sleep(20);
    return port.read(...args);
  }, async writeAtomic(...args) { const result = await port.writeAtomic(...args); active--; return result; } };
  const results = await Promise.all(["a", "b"].map((old, i) =>
    f.apply([{ old, new: old.toUpperCase() }], i ? "alias" : "text", false, runner)));
  expect(results.map(result => result.ok)).toEqual([true, true]);
  expect(peak).toBe(1);
  expect(readFileSync(f.file, "utf8")).toBe("AB");
});
