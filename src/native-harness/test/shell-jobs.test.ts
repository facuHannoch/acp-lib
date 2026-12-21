import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "../src/index.ts";
import { createResultStore } from "../src/capabilities/tools/runtime/result-store.ts";
import { createMemoryStorageAdapter } from "../src/state/storage/memory.ts";
import { createSqliteStorageAdapter } from "../src/state/storage/sqlite.ts";
import type { ExecutionPort, RunOutcome, RunRequest, ShellJobRecord } from "../src/contracts/execution.ts";
import type { ManagedConfig } from "../src/contracts/config-permissions.ts";
import { ask, turnsEnd } from "./helpers/session.ts";

const config: ManagedConfig = { version: 1, system: "test", model: { protocol: "scripted", script: "fixture" },
  defaultPolicy: "main", policies: { main: { fallback: "deny", tools: { shell: "allow", shell_job: "deny" } } } };
const exited = { status: "exited", exitCode: 0 } as const;
const interrupted = { status: "interrupted", termination: "confirmed" } as const;

function rig(sqlite = false, run?: ExecutionPort["run"]) {
  const root = mkdtempSync(join(tmpdir(), "shell-jobs-"));
  const adapter = sqlite ? createSqliteStorageAdapter(join(root, "state")) : createMemoryStorageAdapter();
  const identity = { sessionId: "session", compatibilityKey: "test" };
  const results = createResultStore(join(root, "results"), identity.sessionId);
  const launches: { request: RunRequest; finish(outcome: RunOutcome): void }[] = [];
  const blocked = Promise.withResolvers<void>(), inference = Promise.withResolvers<void>();
  const seen: string[] = [];
  function open(mode: "create" | "open") {
    const opened = adapter.open({ identity, mode, config, cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const storage = opened.value;
    const session = createSession({ config, systemPrompt: config.system, storage, results,
      execution: { run: run ?? (async request => {
        const wait = Promise.withResolvers<RunOutcome>();
        launches.push({ request, finish: wait.resolve });
        await request.output("stdout", Buffer.from("partial output"));
        return { ok: true, settled: wait.promise };
      }) },
      configureTurn() {
        return { tools: [], async executeTool() { throw new Error("unexpected dispatch"); },
          async model(messages, tools) {
            const last = messages.at(-1)!;
            seen.push(last.content ?? "");
            if (last.role === "user" && last.content?.startsWith("Participant:")) {
              const text = last.content.split("\n\n").at(-1)!;
              if (text === "park") {
                inference.resolve(); await blocked.promise;
                return { role: "assistant", content: null, calls: [{ id: "probe", name: "shell_job",
                  arguments: JSON.stringify({ id: "unknown", action: "status" }) }] };
              }
              if (text === "wait") { inference.resolve(); await blocked.promise; }
              else {
                const { name, args } = JSON.parse(text);
                expect(tools.some(tool => tool.name === name)).toBe(true);
                return { role: "assistant", content: null, calls: [{ name, id: "call", arguments: JSON.stringify(args) }] };
              }
            }
            return { role: "assistant", content: "done", calls: [] };
          } };
      },
    });
    session.start();
    return { session, storage };
  }
  let current = open("create");
  const send = (channelId: string, text: string) => ask(current.session, { channelId, participantId: "u", text });
  async function call(channel: string, name: string, args: object) {
    await send(channel, JSON.stringify({ name, args }));
    const last = current.session.snapshot().timeline.findLast(row => row.channelId === channel && row.message.role === "tool")?.message;
    if (last?.role !== "tool") throw Error("missing paired result");
    return JSON.parse(last.content);
  }
  return {
    get session() { return current.session; }, launches, seen, inference, blocked, send, results,
    launch: (channel: string) => call(channel, "shell", { command: "test", background: true }),
    control: (channel: string, id: string, action: string) => call(channel, "shell_job", { id, action }),
    read: (channel: string, result_id: string, offset?: number, length?: number) =>
      call(channel, "read_tool_result", { result_id, offset, length }),
    records() {
      const rows = current.storage.workspaceRecords!.all();
      if (!rows.ok) throw Error(rows.error.message);
      return rows.value.map(value => JSON.parse(value) as ShellJobRecord);
    },
    restart() { current.storage.close(); current = open("open"); },
    async [Symbol.asyncDispose]() {
      for (const launch of launches) launch.finish(interrupted);
      current.session.stop("test");
      await current.session.releaseResources?.("stop");
      current.storage.close(); results.close(); rmSync(root, { recursive: true, force: true });
    },
  };
}

async function until(condition: () => boolean) {
  const end = performance.now() + 5000;
  while (!condition() && performance.now() < end) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

test("job outlives the turn, scopes live reads, and wakes an idle owner after committing its outcome", async () => {
  await using r = rig();
  const { id } = await r.launch("a");
  expect(r.session.agent.idle()).toBe(true);
  expect(r.launches[0]!.request.timeoutMs).toBeUndefined();
  expect(await r.control("a", id, "status")).toMatchObject({ state: "running" });
  for (const action of ["cancel", "output", "status"]) expect((await r.control("b", id, action)).code).toBe("job_not_found");
  const { result_id } = await r.control("a", id, "output");
  expect((await r.read("a", result_id)).text).toBe("partial output");
  expect((await r.read("b", result_id)).code).toBe("result_forbidden");
  const done = turnsEnd(r.session);
  r.launches[0]!.finish(exited);
  await done.done;
  expect(r.records()[0]).toMatchObject({ id, state: "terminal", noticePending: false, outcome: exited });
  expect(r.session.snapshot().items.at(-1)).toMatchObject({ itemId: "job:" + id, channelId: "a", inheritedPolicyNames: ["main"] });
  expect(JSON.parse(r.seen.at(-1)!.split("\n").at(-1)!)).toMatchObject({ id, result_id, outcome: exited });
  expect((await r.control("a", id, "cancel")).outcome).toEqual(exited);
});

test("completion enters an active turn at its next inference and receipt retry never relaunches", async () => {
  await using r = rig();
  const { id } = await r.launch("a");
  const original = r.session.agent.notifyExternal;
  let deliveries = 0;
  r.session.agent.notifyExternal = notice => {
    expect(r.records()[0]?.state).toBe("terminal");
    const receipt = original(notice);
    if (++deliveries === 1) throw Error("lost receipt");
    return receipt;
  };
  const waiting = r.send("a", "wait");
  await r.inference.promise;
  r.launches[0]!.finish(exited);
  await until(() => deliveries === 2);
  r.blocked.resolve();
  await waiting;
  expect(JSON.parse(r.seen.at(-1)!.split("\n").at(-1)!)).toMatchObject({ id });
  expect(r.session.snapshot().items.filter(item => item.itemId === "job:" + id)).toHaveLength(1);
  expect(r.records()[0]).toMatchObject({ noticePending: false });
  expect(r.launches).toHaveLength(1);
});

for (const scope of ["channel", "session"]) test(scope + " suspension waits for cleanup and resume delivers the held notice", async () => {
  await using r = rig();
  const { id } = await r.launch("a");
  if (scope === "channel") await r.launch("b");
  const pending = scope === "channel" ? r.session.channels.suspend("a") : r.session.suspend();
  expect(r.launches[0]!.request.signal.aborted).toBe(true);
  if (scope === "channel") expect(r.launches[1]!.request.signal.aborted).toBe(false);
  expect(await Promise.race([pending, Bun.sleep(20).then(() => "pending")])).toBe("pending");
  expect(scope === "channel" ? r.session.status().channels[0]?.lifecycle : r.session.status().execution).toBe("suspending");
  r.launches[0]!.finish(interrupted);
  expect((await pending).ok).toBe(true);
  expect(r.records()[0]).toMatchObject({ state: "terminal", noticePending: true, outcome: interrupted });
  const wake = turnsEnd(r.session);
  expect((scope === "channel" ? r.session.channels.resume("a") : r.session.resume()).ok).toBe(true);
  await wake.done;
  expect(r.session.snapshot().items.at(-1)?.itemId).toBe("job:" + id);
  expect(r.launches.filter(entry => entry.request.channel === "a")).toHaveLength(1);
});

for (const sqlite of [false, true]) test("unfinished job recovers captured output and an uncertain notice " + sqlite, async () => {
  await using r = rig(sqlite);
  const { id } = await r.launch("a");
  r.restart();
  await until(() => r.session.snapshot().items.some(item => item.itemId === "job:" + id));
  const status = await r.control("a", id, "output");
  expect(status).toMatchObject({ state: "terminal", outcome: { status: "uncertain" }, bytes: 14 });
  expect((await r.read("a", status.result_id)).text).toBe("partial output");
  expect(r.launches).toHaveLength(1);
});

test("a launch racing idle-to-suspending is tracked before the runner acknowledges it", async () => {
  const started = Promise.withResolvers<RunRequest>(), release = Promise.withResolvers<void>();
  let runs = 0;
  await using r = rig(false, async request => {
    runs++;
    started.resolve(request);
    await release.promise;
    return { ok: true, settled: Promise.resolve(interrupted) };
  });
  const turn = r.launch("a");
  const request = await started.promise;
  expect(r.records()[0]).toMatchObject({ state: "launching", channel: "a", command: "test" });
  const pending = r.session.channels.suspend("a");
  expect(request.signal.aborted).toBe(true);
  release.resolve();
  expect((await pending).ok).toBe(true);
  expect(r.records()[0]).toMatchObject({ outcome: interrupted, noticePending: true });
  expect(r.session.channels.resume("a").ok).toBe(true);
  await turn;
  expect(runs).toBe(1);
});

test("uncertain cleanup holds the fence and stop releases suspension waiters", async () => {
  await using r = rig();
  await r.launch("a");
  const pending = r.session.channels.suspend("a");
  r.launches[0]!.finish({ status: "interrupted", termination: "uncertain" });
  await until(() => r.records()[0]?.state === "terminal");
  expect(r.session.status().channels[0]?.lifecycle).toBe("suspending");
  expect(r.session.channels.resume("a").ok).toBe(false);
  r.session.stop("shutdown");
  expect(await pending).toMatchObject({ ok: false, error: { code: "stopped" } });
});

for (const operation of ["delete", "stop", "replacement"] as const) test(operation + " cancels an idle channel's job", async () => {
  await using r = rig();
  await r.launch("a");
  if (operation === "delete") expect(r.session.channels.delete("a").ok).toBe(true);
  else if (operation === "stop") r.session.stop("shutdown");
  const release = operation === "delete" ? undefined : r.session.releaseResources!(operation);
  expect(r.launches[0]!.request.signal.aborted).toBe(true);
  r.launches[0]!.finish(interrupted);
  await release;
  await until(() => r.records()[0]?.state === "terminal");
  expect(r.session.snapshot().items.filter(item => item.itemId.startsWith("job:"))).toHaveLength(0);
});

test("shell_job cancel waits for the real Bash group and final output", async () => {
  const { bashRunner } = await import("../src/runtime/execution/bash.ts");
  const bash = bashRunner();
  await using r = rig(false, request => bash.run({ ...request, command: "echo ready; exec sleep 20" }));
  const { id } = await r.launch("a");
  await until(() => r.records()[0]?.state === "running");
  const cancelled = await r.control("a", id, "cancel");
  expect(cancelled).toMatchObject({ state: "terminal", outcome: interrupted });
  const output = await r.control("a", id, "output");
  expect((await r.read("a", output.result_id)).text).toContain("ready");
});

test("stop interrupts a provisional checkpoint while the job still holds suspension", async () => {
  await using r = rig();
  await r.launch("a");
  const waiting = r.send("a", "park").catch(() => "stopped");
  await r.inference.promise;
  const pending = r.session.channels.suspend("a");
  r.blocked.resolve();
  await until(() => r.session.status().channels[0]?.activeTurn?.status === "suspended");
  expect(r.session.status().channels[0]?.lifecycle).toBe("suspending");
  const stopped = r.session.stop("test");
  expect(stopped.channels[0]?.activeTurn).toBeUndefined();
  expect((await pending).ok).toBe(false);
  await waiting;
});

test("typed launch failures never return a job ID or send completion", async () => {
  await using r = rig(false, async () => ({ ok: false, code: "launch_failed", message: "launch failed" }));
  const result = await r.launch("a");
  expect(result.code).toBe("launch_failed");
  expect(result.id).toBeUndefined();
  expect(r.records()[0]).toMatchObject({ state: "terminal", noticePending: false, outcome: { status: "failed", code: "launch_failed" } });
  expect(r.session.snapshot().items).toHaveLength(1);
});

test("live reads see bytes on disk before the job writer publishes the new count", async () => {
  await using r = rig();
  const begin = r.results.begin!;
  const visible = Promise.withResolvers<void>(), publish = Promise.withResolvers<void>();
  r.results.begin = async owner => {
    const file = await begin(owner);
    const reference = { ...file.reference };
    return { ...file, reference, async append(chunk) {
      await file.append(chunk);
      // Hold the append continuation exactly where the OS write has become
      // readable but the reference still describes the previous chunk.
      if (reference.bytes) { visible.resolve(); await publish.promise; }
      reference.bytes = file.reference.bytes;
    } };
  };
  const { id } = await r.launch("a");
  const { result_id, bytes } = await r.control("a", id, "output");
  const append = r.launches[0]!.request.output("stdout", Buffer.from("abcdefgh"));
  try {
    await visible.promise;
    for (let i = 0; i < 6; i += 2) {
      expect(await r.read("a", result_id, bytes + i, 2)).toMatchObject({
        ok: true, text: "abcdefgh".slice(i, i + 2), total_bytes: bytes + 8, eof: false,
      });
    }
  } finally { publish.resolve(); await append; }
});
