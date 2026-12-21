import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "../src/index.ts";
import { createResultStore } from "../src/capabilities/tools/runtime/result-store.ts";
import { readResult, runFunction, TOOL_LIMITS } from "../src/capabilities/tools/runtime/functions.ts";
import { parseCatalog, readToolResultDefinition } from "../src/capabilities/tools/runtime/catalog.ts";
import { createSqliteStorageAdapter } from "../src/state/storage/sqlite.ts";
import type { FunctionExecutor, ResultReference } from "../src/contracts/tools.ts";
import type { ManagedConfig } from "../src/contracts/config-permissions.ts";
import type { StorageSnapshot } from "../src/contracts/storage.ts";

const signal = new AbortController().signal;
const owner = { channel: "a", invocationId: "1:produce" };
const fixture = { name: "shell", description: "fixture", parameters: { type: "object" }, keepLatestWhole: true };
const config: ManagedConfig = { version: 1, system: "fixture", model: { protocol: "scripted", script: "fixture" },
  defaultPolicy: "limited", policies: { limited: { fallback: "deny", tools: { shell: "allow", read_tool_result: "deny" } } } };

test("without a host, shell offers the exempt reader and persisted output survives reopening", async () => {
  const root = mkdtempSync(join(tmpdir(), "stored-output-"));
  const identity = { sessionId: "s", compatibilityKey: "k" };
  const adapter = createSqliteStorageAdapter(join(root, "db"));
  const directory = join(root, "results");
  const contents = "zero\nAb.c\nabc\nab.c\nAB.C\n" + "𝒜".repeat(6000);
  let resultId = "", path = "", time = Date.now();
  const open = (mode: "create" | "open") => {
    const opened = adapter.open({ mode, identity, config, cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const storage = opened.value;
    const results = createResultStore(directory, identity.sessionId, () => time);
    let args: Record<string, unknown> | undefined;
    const offers: string[][] = [];
    const seen: string[] = [];
    const session = createSession({ config, systemPrompt: config.system, storage, results, staticTools: [fixture],
      configureTurn(turn) {
        let first = true;
        return {
          tools: [fixture],
          async model(messages, tools) {
            const last = messages.at(-1);
            if (last?.role === "tool") seen.push(last.content);
            offers.push(tools.map(t => t.name));
            if (!first) return { role: "assistant", content: "done", calls: [] };
            first = false;
            return { role: "assistant", content: null, calls: [args
              ? { name: "read_tool_result", id: "read", arguments: JSON.stringify(args) }
              : { name: "shell", id: "produce", arguments: "{}" }] };
          },
          async executeTool(call, signal) {
            const saved = await results.write({ channel: turn.channelId, invocationId: `${turn.turnId}:${call.id}` },
              Buffer.from(contents), signal!);
            resultId = saved.reference.resultId;
            path = saved.path;
            return { content: JSON.stringify({ result_id: resultId, path, preview: contents.slice(0, 3000) }), outcome: { status: "succeeded", reference: saved.reference } };
          },
        };
      },
    });
    session.start();
    return {
      offers,
      async run(channel: string, read?: Record<string, unknown>) {
        args = read && { result_id: resultId, ...read };
        const done = Promise.withResolvers<void>();
        const off = session.subscribe(e => {
          if (e.event.type === "turn_ended") done.resolve();
          if (e.event.type === "approval_requested") done.reject(new Error("unexpected approval"));
        });
        session.agent.send({ channelId: channel, participantId: "user", text: "run" });
        await done.promise;
        off();
        const message = session.snapshot().timeline.findLast(e => e.message.role === "tool")?.message;
        if (message?.role !== "tool") throw Error("missing result");
        expect(seen.at(-1)).toBe(message.content);
        expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(TOOL_LIMITS.readBytes);
        return JSON.parse(message.content);
      },
      close() { session.stop("done"); storage.close(); results.close(); },
    };
  };
  let rig = open("create");
  try {
    await rig.run("a");
    expect(rig.offers[0]).toEqual(["shell", "read_tool_result"]);
    expect(readToolResultDefinition.keepLatestWhole).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(contents);
    rig.close();
    rig = open("open");
    expect(await rig.run("a", { offset: 5, length: 4 })).toMatchObject({ text: "Ab.c", next_offset: 9 });
    expect(await rig.run("b", {})).toMatchObject({ code: "result_forbidden" });
    const query = { pattern: "ab.c", ignore_case: true, length: 8 };
    expect(await rig.run("a", query)).toEqual({ ok: true, matches: [{ line: 2, text: "Ab.c" }, { line: 4, text: "ab.c" }], next_offset: 5 });
    expect(await rig.run("a", { ...query, offset: 5 })).toEqual({ ok: true, matches: [{ line: 5, text: "AB.C" }] });
    expect(await rig.run("a", { ...query, offset: 0 })).toMatchObject({ code: "invalid_arguments" });
    expect(await rig.run("a", { result_id: path })).toMatchObject({ code: "result_not_found" });
    const page = await rig.run("a", {});
    expect(Buffer.byteLength(page.text)).toBeGreaterThan(16_000);
    expect(page.text).not.toContain("�");
    expect(page.next_offset).toBe(Buffer.byteLength(page.text));
    rig.close();
    time += 7 * 86400_000;
    rig = open("open");
    expect(existsSync(path)).toBe(false);
    expect(await rig.run("a", {})).toMatchObject({ code: "result_expired" });
  } finally { rig.close(); rmSync(root, { recursive: true, force: true }); }
}, 20000);

test("streamed output is scoped by session, channel and invocation, and aborted writes leave no file", async () => {
  const root = mkdtempSync(join(tmpdir(), "result-scope-"));
  const store = createResultStore(root, "one"), other = createResultStore(root, "two");
  const abort = new AbortController();
  async function* chunks(cancel = false) {
    yield Buffer.from("first ");
    if (cancel) abort.abort();
    yield Buffer.from("last");
  }
  try {
    await expect(store.write(owner, chunks(true), abort.signal)).rejects.toThrow();
    expect(readdirSync(root)).toEqual([]);
    const saved = await store.write(owner, chunks(), signal);
    expect(readFileSync(saved.path, "utf8")).toBe("first last");
    const request = { ...owner, resultId: saved.reference.resultId, offset: 0, length: 10 };
    expect(await store.read(request, signal)).toEqual({ text: "first last", totalBytes: 10, eof: true });
    for (const wrong of [{ channel: "b" }, { invocationId: "2:produce" }])
      await expect(store.read({ ...request, ...wrong }, signal)).rejects.toMatchObject({ code: "result_unavailable" });
    await expect(other.read(request, signal)).rejects.toMatchObject({ code: "result_unavailable" });
  } finally { store.close(); other.close(); rmSync(root, { recursive: true, force: true }); }
});

test("host callbacks cannot claim harness ownership and legacy references support literal matches across byte pages", async () => {
  const full = "x".repeat(16381) + "\nA.B\naxb\na.b";
  const reference: ResultReference = { source: "harness", resultId: "id", retention: "temporary", bytes: full.length };
  const executor: FunctionExecutor = {
    async call() { return { preview: "x", reference }; },
    async read({ offset, length }) { return { text: full.slice(offset, offset + length), totalBytes: full.length, eof: offset + length >= full.length }; },
  };
  const result = await runFunction({ executor, signal, limits: TOOL_LIMITS, registration: { ...fixture, name: "host", handler: "host", group: "fixed" },
    request: { ...owner, sessionId: "s", turnId: "1", tool: "host", handler: "host", policyNames: [], arguments: {} } });
  expect(result.outcome.reference?.source).toBe("host");
  delete reference.source;
  const view = { timeline: [{ channelId: "a", turnId: 1, message: { role: "tool", callId: "produce", outcome: { reference } } }] } as StorageSnapshot;
  const page = await readResult({ view, channel: "a", executor, limits: TOOL_LIMITS, signal,
    arguments: JSON.stringify({ result_id: "id", pattern: "a.b", ignore_case: true }) });
  expect(JSON.parse(page.content)).toEqual({ ok: true, matches: [{ line: 2, text: "A.B" }, { line: 4, text: "a.b" }] });
  for (const name of ["shell", "edit", "shell_job", "read_tool_result"])
    expect(() => parseCatalog({ catalog: [{ name }] }, [])).toThrow("already used");
});

test("escaped byte pages reconstruct output and matching lines resume without duplicates", async () => {
  const root = mkdtempSync(join(tmpdir(), "result-pages-"));
  const store = createResultStore(root, "s");
  try {
    const text = ('x"\\\t\u0001𝒜\r\n' + 'no\n').repeat(1600);
    const { reference } = await store.write(owner, Buffer.from(text), signal);
    const view = { timeline: [{ channelId: owner.channel, turnId: 1, message: { role: "tool", callId: "produce", outcome: { reference } } }] } as StorageSnapshot;
    const page = async (args: object) => {
      const value = await readResult({ view, results: store, executor: undefined, channel: owner.channel, limits: TOOL_LIMITS, signal,
        arguments: JSON.stringify({ result_id: reference.resultId, ...args }) });
      expect(value.outcome.status).toBe("succeeded");
      expect(Buffer.byteLength(value.content)).toBeLessThanOrEqual(TOOL_LIMITS.readBytes);
      return JSON.parse(value.content);
    };
    let full = "";
    while (Buffer.byteLength(full) < reference.bytes) {
      const result = await page({ offset: Buffer.byteLength(full) });
      expect(result.text.length).toBeGreaterThan(0);
      full += result.text;
      expect(result.next_offset).toBe(result.eof ? undefined : Buffer.byteLength(full));
    }
    expect(full).toBe(text);
    const numbers: number[] = [];
    let offset = 1;
    do {
      const result = await page({ pattern: "𝒜", offset });
      for (const match of result.matches) {
        expect(match.text).toBe('x"\\\t\u0001𝒜');
        numbers.push(match.line);
      }
      if (result.next_offset !== undefined) expect(result.next_offset).toBeGreaterThan(offset);
      offset = result.next_offset;
    } while (offset !== undefined);
    expect(numbers).toEqual(Array.from({ length: 1600 }, (_, i) => i * 2 + 1));
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
