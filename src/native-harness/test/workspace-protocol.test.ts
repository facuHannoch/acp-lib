import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInProcessHarness } from "../src/testing.ts";

const config = {
  version: 1 as const, system: "Test system",
  model: { protocol: "scripted" as const, script: new URL("./fixtures/echo-scenario.jsonl", import.meta.url).pathname },
  defaultPolicy: "default", policies: { default: { fallback: "allow" as const, tools: {} } },
};

test("create, view and executable reopen distinguish missing, changed and omitted workspaces", async () => {
  const home = mkdtempSync(join(tmpdir(), "workspace-protocol-"));
  const cwd = join(home, "missing");
  const params = { sessionId: "test", config };
  const create = { ...params, participants: [], channels: {} };
  let harness = createInProcessHarness({ home });
  try {
    await harness.client.initialize();
    for (const invalid of ["", "relative", "/bad\0path", null]) {
      await expect(harness.client.createSession({ ...create, cwd: invalid as string })).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect((await harness.client.createSession({ ...create, cwd })).workspace).toEqual({ cwd, available: false });
    mkdirSync(cwd);
    expect((await harness.client.openSession({ ...params, cwd })).workspace).toEqual({ cwd, available: true });
    await expect(harness.client.openSession({ ...params, cwd: home })).rejects.toMatchObject({ code: "invalid_state" });
    expect((await harness.client.openSession(params)).workspace?.cwd).toBe(cwd);
    await harness.close();
    harness = createInProcessHarness({ home });
    await harness.client.initialize();
    expect((await harness.client.openSession({ ...params, cwd: home })).workspace).toEqual({ cwd: home, available: true });
    await harness.close();
    harness = createInProcessHarness({ home });
    await harness.client.initialize();
    expect((await harness.client.openSession(params)).workspace).toEqual({ cwd: home, available: true });
  } finally {
    await harness.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a fresh view-only endpoint cannot rebind a workspace when a channel policy is missing", async () => {
  const home = mkdtempSync(join(tmpdir(), "workspace-view-"));
  const sessionId = "view";
  let harness = createInProcessHarness({ home });
  try {
    await harness.client.initialize();
    await harness.client.createSession({ sessionId, config, cwd: home, participants: [], channels: {} });
    await harness.client.createChannel({ channel: "a", policy: "default" });
    await harness.close();

    harness = createInProcessHarness({ home });
    await harness.client.initialize();
    const incompatible = { ...config, defaultPolicy: "other", policies: { other: config.policies.default } };
    await expect(harness.client.openSession({ sessionId, config: incompatible, cwd: join(home, "changed") }))
      .rejects.toMatchObject({ code: "invalid_state" });
    expect((await harness.client.openSession({ sessionId, config: incompatible })).workspace?.cwd).toBe(home);
    expect((await harness.client.status()).execution).toBe("incompatible");
    await harness.close();

    harness = createInProcessHarness({ home });
    await harness.client.initialize();
    expect((await harness.client.openSession({ sessionId, config })).workspace?.cwd).toBe(home);
  } finally {
    await harness.close();
    rmSync(home, { recursive: true, force: true });
  }
});
