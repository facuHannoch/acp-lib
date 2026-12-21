import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashRunner } from "../src/runtime/execution/bash.ts";
import { createResultStore } from "../src/capabilities/tools/runtime/result-store.ts";
import { prepareShell, runShell, shellRefusal } from "../src/capabilities/tools/shell/index.ts";
import { TOOL_LIMITS } from "../src/capabilities/tools/runtime/functions.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bash-tool-"));
  mkdirSync(join(root, "a"));
  mkdirSync(join(root, "b"));
  const results = createResultStore(join(root, "results"), "s");
  let id = 0;
  async function run(command: string, cwd?: string, timeoutMs?: number) {
    const prepared = prepareShell(root, JSON.stringify({ command, cwd, timeoutMs }));
    if (!("args" in prepared)) throw Error(prepared.detail);
    expect(shellRefusal(root, prepared)).toBeUndefined();
    const answer = await runShell(bashRunner(), results, prepared.args,
      { channel: cwd ?? "main", invocationId: String(++id) }, TOOL_LIMITS.inlineBytes, new AbortController().signal);
    expect(Buffer.byteLength(answer.content)).toBeLessThanOrEqual(TOOL_LIMITS.inlineBytes);
    return { ...JSON.parse(answer.content), outcome: answer.outcome };
  }
  return { run, root, close() { results.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("Bash cwd stays local to concurrent invocations and nonzero exit returns both streams", async () => {
  const { run, root, close } = fixture();
  try {
    const [a, b] = await Promise.all([run("pwd; cd ..; printf error >&2; exit 13", "a"), run("pwd", join(root, "b"))]);
    expect(a).toMatchObject({ exit_code: 13, stdout: join(root, "a") + "\n", stderr: "error", outcome: { status: "succeeded" } });
    expect(b.stdout).toBe(join(root, "b") + "\n");
    expect((await run("pwd")).stdout).toBe(root + "\n");
    expect(readdirSync(root).sort()).toEqual(["a", "b"]);
    expect(await run("printf before; sleep 20", undefined, 150)).toMatchObject({
      stdout: "before", code: "tool_timeout", termination: "confirmed", outcome: { status: "interrupted" },
    });
  } finally { close(); }
});

test("shell checks the workspace even with absolute cwd and rejects malformed arguments", () => {
  expect(prepareShell("/tmp", '{"command":"pwd"}')).toMatchObject({ args: { timeoutMs: 120_000 } });
  for (const input of [{}, { command: " " }, { command: "x", cwd: "" }, { command: "x", timeoutMs: 1.1 },
    { command: "x", timeoutMs: 0 }, { command: "x", background: 1 }, { command: "x", env: {} }])
    expect(prepareShell("/tmp", JSON.stringify(input))).toMatchObject({ code: "invalid_arguments" });
  expect(shellRefusal("/dev/null", prepareShell("/dev/null", '{"command":"pwd","cwd":"/tmp"}'))).toMatchObject({ code: "workspace_unavailable" });
});

test("escaped output and concurrent streams retain head and tail, exact omissions and full bytes on disk", async () => {
  const { run, close } = fixture();
  try {
    const escaped = await run("printf 'START'; printf '%08000d' 0 | tr 0 '\\\\'; printf 'END'");
    expect(escaped.stdout).toStartWith("START");
    expect(escaped.stdout).toEndWith("END");
    const large = await run("printf first; printf '%0200000d' 0; printf last; { printf err; printf '%0200000d' 0; printf end; } >&2");
    expect(large.stdout).toStartWith("first");
    expect(large.stdout).toEndWith("last");
    expect(large.stderr).toStartWith("err");
    expect(large.stderr).toEndWith("end");
    expect(large.outcome.reference).toMatchObject({ source: "harness", resultId: large.result_id, bytes: 400015 });
    expect(readFileSync(large.path).length).toBe(400015);
    expect(large.stdout_omitted_bytes + Buffer.byteLength(large.stdout.replace("\n[… omitted …]\n", ""))).toBe(200009);
    expect(large.stderr_omitted_bytes + Buffer.byteLength(large.stderr.replace("\n[… omitted …]\n", ""))).toBe(200006);
    const quotes = await run("printf '%012000d' 0 | tr 0 '\"'");
    expect(readFileSync(quotes.path, "utf8")).toBe('"'.repeat(12000));
  } finally { close(); }
});
