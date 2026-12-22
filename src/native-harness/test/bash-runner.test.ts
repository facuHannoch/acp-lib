import { expect, test } from "bun:test";
import { bashRunner } from "../src/runtime/execution/bash.ts";
import type { RunRequest } from "../src/contracts/execution.ts";

const runner = bashRunner();
const request = (command: string, options: Partial<RunRequest> = {}): RunRequest => ({
  command, invocationId: "1:c", channel: "a", cwd: "/tmp", background: false,
  signal: new AbortController().signal, output() {}, ...options,
});
async function run(input: RunRequest, execution = runner) {
  const launch = await execution.run(input);
  if (!launch.ok) throw new Error(launch.message);
  return launch.settled;
}

test("runner filters credential references before keepEnv and preserves ordinary inherited variables", async () => {
  const execution = bashRunner({
    version: 1, system: "", model: { protocol: "openrouter", model: "m", apiKeyEnv: "PROVIDER" },
    defaultPolicy: "main", policies: {}, webSearch: { backend: "exa" },
    mcpServers: { a: { transport: "stdio", command: "a", args: [], env: { A: { env: "STDIO" } } },
      b: { transport: "http", endpoint: "https://example.test", headers: { auth: { env: "HTTP_AUTH" } } } },
    shell: { keepEnv: ["PROVIDER", "GH_TOKEN", "EXA_API_KEY", "STDIO", "HTTP_AUTH"] },
  }, { PATH: "/usr/bin", ORDINARY: "yes", GH_TOKEN: "kept", PROVIDER: "hidden", EXA_API_KEY: "hidden",
    OTHER_TOKEN: "hidden", STDIO: "hidden", HTTP_AUTH: "hidden", PRIVATE_KEY: "hidden", PASSWORD: "hidden", A_SECRET: "hidden" });
  let output = "";
  expect(await run(request("env", { output(_, chunk) { output += Buffer.from(chunk); } }), execution)).toMatchObject({ exitCode: 0 });
  expect(output).toContain("GH_TOKEN=kept");
  expect(output).toContain("PATH=/usr/bin");
  expect(output).toContain("ORDINARY=yes");
  expect(output).not.toContain("hidden");
});

test("runner forwards complete Git config groups and drops incomplete ones", async () => {
  for (const count of ["1", "2"]) {
    const execution = bashRunner(undefined, {
      PATH: "/usr/bin", GIT_CONFIG_COUNT: count, GIT_CONFIG_KEY_0: "harnessfixture.marker",
      GIT_CONFIG_VALUE_0: "inherited",
    });
    let output = "";
    const result = await run(request(
      count === "1" ? "git config --get harnessfixture.marker" : 'git --version && env',
      { output(_, chunk) { output += Buffer.from(chunk); } },
    ), execution);
    expect(result).toMatchObject({ exitCode: 0 });
    if (count === "1") expect(output.trim()).toBe("inherited");
    else expect(output).not.toContain("GIT_CONFIG_");
  }
});

for (const mode of ["timeout", "interrupt", "exit"] as const) test(`group cleanup on ${mode} even with a child holding the pipe`, async () => {
  const abort = new AbortController();
  let text = "";
  const command = "sleep 30 & echo $!; " + (mode === "exit" ? "exit 17" : "trap '' TERM; wait");
  const result = await run(request(command, { timeoutMs: mode === "timeout" ? 150 : 3000, signal: abort.signal,
    output(_, chunk) { text += Buffer.from(chunk); if (mode === "interrupt") abort.abort(); } }));
  expect(result).toEqual(mode === "exit" ? { status: "exited", exitCode: 17 } :
    { status: mode === "timeout" ? "timed_out" : "interrupted", termination: "confirmed" });
  expect(text.trim()).toMatch(/^\d+$/);
  expect(() => process.kill(Number(text), 0)).toThrow();
});

test("pre-abort and invalid launch directory never acknowledge a process", async () => {
  expect(await runner.run(request("true", { signal: AbortSignal.abort() }))).toMatchObject({ ok: false, code: "tool_interrupted" });
  expect(await runner.run(request("true", { cwd: "/dev/null" }))).toMatchObject({ ok: false, code: "launch_failed" });
});

test("a TERM-resistant command is killed after the grace period", async () => {
  let pid = "";
  const outcome = await run(request("trap '' TERM; echo $$; while :; do sleep 1; done", {
    timeoutMs: 200, output(_, chunk) { pid += Buffer.from(chunk); },
  }));
  expect(outcome).toMatchObject({ status: "timed_out", termination: "confirmed" });
  expect(pid.trim()).toMatch(/^\d+$/);
  expect(() => process.kill(Number(pid), 0)).toThrow();
});

for (const background of [false, true]) test(`abrupt owner loss terminates group (background=${background})`, async () => {
  const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
  const root = mkdtempSync("/tmp/job-owner-");
  const script = `
    import { bashRunner } from ${JSON.stringify(new URL("../src/runtime/execution/bash.ts", import.meta.url).pathname)};
    const run = await bashRunner().run({ channel: "a", invocationId: "1:x", background: ${background},
      command: "echo ready; sleep 0.8; touch survived", cwd: ${JSON.stringify(root)}, signal: new AbortController().signal,
      output() { console.log("ready"); } });
    await run.settled;`;
  const owner = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  try {
    const ready = await owner.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("ready");
    owner.kill("SIGKILL");
    await owner.exited;
    await Bun.sleep(1100);
    expect(existsSync(root + "/survived")).toBe(false);
  } finally {
    owner.kill();
    rmSync(root, { recursive: true, force: true });
  }
});
