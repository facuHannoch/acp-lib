import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelEvent } from "../src/client.ts";
import { createInProcessHarness } from "../src/testing.ts";
import { modelScenario } from "./helpers/scenario.ts";
import { spawnHarness } from "./helpers/stdio.ts";

for (const mode of ["default", "outside", "allow", "deny", "hidden", "absent", "missing", "stale", "retarget", "ambiguous"] as const)
  test("edit dispatch " + mode, async () => {
    const root = mkdtempSync(join(tmpdir(), "edit-protocol-"));
    const cwd = join(root, "work"), script = join(root, "script.jsonl");
    const outside = ["outside", "allow", "deny"].includes(mode);
    if (mode !== "missing") mkdirSync(cwd);
    const target = join(outside || mode === "missing" ? root : cwd, "text");
    const link = join(cwd, "alias");
    const original = mode === "ambiguous" ? "a a" : "a";
    writeFileSync(target, original);
    if (mode !== "missing") symlinkSync(target, link);
    writeFileSync(script, modelScenario([{ content: null, calls: [{ id: "edit1", name: "edit",
      arguments: { path: "alias", edits: [{ old: "a", new: "b" }] } }] }, { content: "done" }]));
    const harness = mode === "outside" ? spawnHarness({ home: root }) : createInProcessHarness({ home: root });
    const { client } = harness;
    const events: ChannelEvent["event"][] = [];
    try {
      await client.initialize({ protocolVersion: 1, host: { name: "edit-test", version: "0" }, callbacks: [],
        approval: true, subscription: { text: "final", tools: "full" } });
      await client.createSession({ sessionId: "s", cwd: mode === "absent" ? undefined : cwd, participants: [], channels: {},
        config: { version: 1, system: "test", model: { protocol: "scripted", script }, defaultPolicy: "main",
          policies: { main: { fallback: "deny", tools: outside ? { edit: "allow" } : mode === "hidden" ? { edit: "deny" } : {},
            ...(mode === "allow" || mode === "deny" ? { outsideWorkspace: mode } : {}) } } } });
      const end = Promise.withResolvers<void>();
      client.onChannelEvent(({ event }) => {
        events.push(event);
        if (event.type === "turn_ended") end.resolve();
        if (event.type === "approval_requested") {
          if (mode === "stale") writeFileSync(target, "another");
          if (mode === "retarget") {
            unlinkSync(link);
            writeFileSync(join(root, "other"), "a");
            symlinkSync("../other", link);
          }
          void client.respondApproval(event.requestId, "allow_once").catch(end.reject);
        }
      });
      await client.push({ channel: "a", item: { id: "m", sender: "u", kind: "user_message", content: [{ type: "text", text: "edit" }] } });
      await end.promise;
      const approvals = events.filter(e => e.type === "approval_requested");
      const ask = ["default", "outside", "stale", "retarget"].includes(mode);
      expect(approvals).toHaveLength(ask ? 1 : 0);
      if (ask) expect(approvals[0]).toMatchObject({ tool: "edit", outsideWorkspace: outside, diff: expect.stringContaining("@@"), diffTruncated: false });
      const call = events.filter(e => e.type === "tool_call").at(-1)!;
      const output = JSON.parse(call.output!);
      if (mode === "default" || mode === "outside" || mode === "allow") {
        expect(output).toMatchObject({ ok: true, outsideWorkspace: outside, diffTruncated: false });
        if (ask) expect(output.diff).toEqual(approvals[0]!.diff);
        expect(readFileSync(target, "utf8")).toBe("b");
      } else {
        expect(output.code).toBe(({ hidden: "policy_denied", deny: "policy_denied", absent: "tool_unavailable", missing: "workspace_unavailable",
          stale: "stale", retarget: "stale", ambiguous: "ambiguous" })[mode]);
        if (mode === "deny") expect(output.outsideWorkspace).toBe(true);
        if (mode === "retarget") expect(readFileSync(link, "utf8")).toBe("a");
        if (mode === "ambiguous") expect(output).toMatchObject({ match_count: 2, edit_index: 0 });
        expect(readFileSync(target, "utf8")).toBe(mode === "stale" ? "another" : original);
      }
    } finally { await harness.close(); rmSync(root, { recursive: true, force: true }); }
  }, 30000);
