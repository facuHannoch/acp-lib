import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelEvent } from "../src/client.ts";
import { createInProcessHarness } from "../src/testing.ts";
import { modelScenario } from "./helpers/scenario.ts";
import { spawnHarness } from "./helpers/stdio.ts";

for (const mode of ["approved", "missing", "removed", "absent", "denied", "invalid", "background", "timed"] as const)
  test(`shell dispatch: ${mode}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "shell-gate-"));
    const cwd = join(root, "work");
    const subdir = join(cwd, "sub");
    const marker = join(root, "ran");
    if (mode !== "missing") mkdirSync(subdir, { recursive: true });
    const background = mode === "background" || mode === "timed";
    const script = join(root, "script.jsonl");
    const command = `printf x >> '${marker}'; printf '%025000d' 0; printf END; printf error >&2; exit 5`;
    writeFileSync(script, modelScenario([{ content: null, calls: [{ id: "cmd", name: "shell",
      arguments: { command, cwd: "sub", background,
        ...(mode === "invalid" ? { timeoutMs: -1 } : mode === "timed" ? { timeoutMs: 1200 } : {}) } }] }, { content: "done" }]));
    const harness = mode === "approved" ? spawnHarness({ home: root }) : createInProcessHarness({ home: root });
    const { client } = harness;
    const events: ChannelEvent["event"][] = [];
    try {
      await client.initialize({ protocolVersion: 1, host: { name: "shell-test", version: "0" }, callbacks: [],
        approval: true, subscription: { text: "final", tools: "full" } });
      await client.createSession({ sessionId: "s", cwd: mode === "absent" ? undefined : cwd, participants: [], channels: {},
        config: { version: 1, system: "test", model: { protocol: "scripted", script }, defaultPolicy: "main",
          policies: { main: { fallback: "allow", tools: mode === "denied" ? { shell: "deny" } : {} } } } });
      const end = Promise.withResolvers<void>();
      client.onChannelEvent(({ event }) => {
        events.push(event);
        if (event.type === "turn_ended") end.resolve();
        if (event.type === "approval_requested") {
          if (mode === "removed") rmSync(cwd, { recursive: true });
          void client.respondApproval(event.requestId, background ? "deny" : "allow_once").catch(end.reject);
        }
      });
      await client.push({ channel: "a", item: { id: "m", sender: "u", kind: "user_message", content: [{ type: "text", text: "run" }] } });
      await end.promise;
      const approvals = events.filter(e => e.type === "approval_requested");
      if (mode === "approved" || mode === "removed" || background) {
        expect(approvals).toHaveLength(1);
        expect(approvals[0]).toMatchObject({ command, cwd: subdir, tool: "shell", background,
          timeoutMs: mode === "timed" ? 1200 : background ? null : 120000 });
      } else expect(approvals).toHaveLength(0);
      const calls = events.filter(e => e.type === "tool_call");
      if (mode === "approved") {
        expect(readFileSync(marker, "utf8")).toBe("x");
        expect(calls.map(e => e.status)).toEqual(["started", "completed"]);
        const output = JSON.parse(calls[1]!.output!);
        expect(output).toMatchObject({ exit_code: 5, stderr: "error", bytes: 25008 });
        expect(output.stdout).toEndWith("END");
        expect(readFileSync(output.path).length).toBe(25008);
        expect((await client.toolInvocation("1:cmd")).invocation.reference).toMatchObject({ source: "harness", resultId: output.result_id });
      } else {
        expect(existsSync(marker)).toBe(false);
        expect(calls.map(e => e.status)).toEqual(["skipped"]);
        expect(JSON.parse(calls[0]!.output!).code).toBe(background ? "approval_denied" : mode === "denied" ? "policy_denied" : mode === "invalid" ? "invalid_arguments"
          : mode === "absent" ? "tool_unavailable" : "workspace_unavailable");
      }
    } finally { await harness.close(); rmSync(root, { recursive: true, force: true }); }
  }, 15000);
