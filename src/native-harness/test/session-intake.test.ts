import { readToolResultDefinition } from "../src/capabilities/tools/runtime/catalog.ts";
import { createMemoryStorageAdapter } from "../src/state/storage/memory.ts";
import { expect, test } from "bun:test";
import { createSession, sessionOpenLimits } from "../src/index.ts";
import { bindModelAttempt } from "../src/capabilities/model/attempt.ts";
import { chatRequestSizer } from "../src/capabilities/model/chat-request.ts";
import { composeSystemPrompt } from "../src/capabilities/context/load-instructions.ts";
import type { ManagedConfig } from "../src/contracts/config-permissions.ts";
import type { ContextCapture } from "../src/contracts/context.ts";
import type { Message, ToolDefinition } from "../src/contracts/loop.ts";
import { ask, turnsEnd } from "./helpers/session.ts";

const config = (contextWindowTokens = 16_384): ManagedConfig => ({
  version: 1, system: "test", model: { protocol: "scripted", script: "test", contextBudget: { contextWindowTokens } },
  defaultPolicy: "open", policies: { open: { fallback: "allow", tools: {}, mcp: "allow" } },
});
const tool = (name: string, length: number): ToolDefinition => ({ name, parameters: {}, description: "x".repeat(length) });
const input = { channelId: "a", participantId: "user" };
const answer = { role: "assistant" as const, content: "done", calls: [] };

test("open uses the largest single policy offer at two bytes/token including static and host definitions", () => {
  const settings = config();
  settings.policies = {
    open: { fallback: "deny", tools: { small: "ask" } },
    wider: { fallback: "deny", tools: { large: "allow", host: "allow" } },
  };
  const large = tool("large", 2000), host = tool("host", 3000);
  const limits = sessionOpenLimits({ systemPrompt: settings.system, config: settings, staticTools: [large, tool("small", 1000)],
    catalog: { catalog: [{ ...host, handler: "handler", group: "fixed" }] } });
  const expected = chatRequestSizer("scripted-fixture", false, settings.model.contextBudget!, undefined, 2)([large, host, readToolResultDefinition])([
    { role: "system", content: composeSystemPrompt(settings.system) },
  ]);
  const remaining = 13_312 - expected.estimatedInputTokens;
  expect(limits).toMatchObject({ maxTakenTextBytes: remaining, maxTakenItems: 16, maxReadBytes: remaining * 2, maxPolicyBytes: 26_624 });
});

test("open sizes the scoped shell tools once and only with an allowed shell", () => {
  const settings = config();
  const shell = { ...tool("shell", 200), keepLatestWhole: true };
  const job = tool("shell_job", 100);
  const edit = tool("edit", 300);
  const options = { systemPrompt: settings.system, config: settings, staticTools: [shell, job, edit] };
  settings.policies = { open: { fallback: "deny", tools: { shell: "allow" } } };
  const expected = chatRequestSizer("scripted-fixture", false, settings.model.contextBudget!, undefined, 2)(
    [shell, job, edit, readToolResultDefinition])([{ role: "system", content: composeSystemPrompt(settings.system) }]);
  expect(sessionOpenLimits(options).maxTakenTextBytes).toBe(13_312 - expected.estimatedInputTokens);
  expect(sessionOpenLimits({ ...options, catalog: { catalog: [] } })).toEqual(sessionOpenLimits(options));
  settings.policies.open!.tools.shell = "deny";
  expect(sessionOpenLimits(options)).toEqual(sessionOpenLimits({ ...options, staticTools: [edit] }));
  settings.policies.open!.tools.edit = "deny";
  expect(sessionOpenLimits(options)).toEqual(sessionOpenLimits({ ...options, staticTools: [] }));
});

test("a full take fits after calibration, and later inputs advance once in FIFO order", async () => {
  const options = { systemPrompt: "test", config: config(), staticTools: [tool("known", 2000)] };
  const { maxTakenTextBytes: allowance } = sessionOpenLimits(options);
  const captures: ContextCapture[] = [];
  const model = bindModelAttempt(async () => answer, { scripted: true, create: () => async function* () {
    yield { type: "usage", usage: { inputTokens: 100_000 } };
    yield { type: "response", response: { ...answer, stopReason: "complete" } };
  } });
  const session = createSession({ ...options, captureContext: capture => captures.push(capture),
    configureTurn: () => ({ model, tools: options.staticTools, executeTool: async () => "unused" }) });
  try {
    session.start();
    await ask(session, { ...input, text: "warmup" });
    const ended = turnsEnd(session);
    const first = "é".repeat(Math.floor(allowance / 4));
    const second = "x".repeat(allowance - Buffer.byteLength(first));
    for (const [id, text] of [first, second, "third"].entries())
      expect(session.agent.send({ ...input, itemId: String(id), text }).accepted).toBe(true);
    await ended.done;
    expect(captures.slice(1).map(c => c.context.takenItemIds)).toEqual([["0", "1"], ["2"]]);
    expect(captures[1]!.budget).toMatchObject({ bytesPerToken: 2 });
    expect(captures[1]!.context.messages.slice(-2).map(m => m.content)).toEqual([
      'Participant: "user"\n\n' + first, 'Participant: "user"\n\n' + second,
    ]);
    expect(session.snapshot().items.map(i => i.milestone)).toEqual(Array(4).fill("seen"));
  } finally { session.stop("done"); }
});

test("an oversized discovered MCP offer leaves intake unchanged and fails at build", async () => {
  const options = { systemPrompt: "test", config: config() };
  const { maxTakenTextBytes } = sessionOpenLimits(options);
  const definition = tool("mcp__fixture__78", 60_000);
  const session = createSession({ ...options, mcpTools: new Map([[definition.name, { definition, available: () => true,
    accepts: () => true, call: async () => ({ content: "unused" }) }]]),
    configureTurn: () => ({ tools: [], model: async () => answer, executeTool: async () => "unused" }) });
  try {
    const ended = turnsEnd(session);
    for (const id of ["a", "b"])
      expect(session.agent.send({ ...input, itemId: id, text: "x".repeat(Math.floor(maxTakenTextBytes / 2)) }).accepted).toBe(true);
    session.start();
    const events = await ended.done;
    expect(events.find(e => e.event.type === "turn_started")?.event).toMatchObject({ items: ["a", "b"] });
    expect(events.at(-1)?.event).toMatchObject({ error: "context_limit", contextFailure: { limit: "input_tokens" } });
    expect(session.snapshot().modelCalls).toEqual([]);
  } finally { session.stop("done"); }
});

test("zero optional history still reads a policy and advances an oversized head alone", async () => {
  const options = { systemPrompt: "test", config: config(), staticTools: [tool("large", 30_000)] };
  expect(sessionOpenLimits(options)).toMatchObject({ maxReadBytes: 0, maxTakenTextBytes: 0 });
  const batches: (readonly string[])[] = [];
  const session = createSession({ ...options, captureContext: c => batches.push(c.context.takenItemIds),
    configureTurn: () => ({ tools: options.staticTools, model: async () => answer, executeTool: async () => "unused" }) });
  try {
    const ended = turnsEnd(session);
    for (const itemId of ["one", "two"]) session.agent.send({ ...input, itemId, text: "fits at four" });
    session.start();
    await ended.done;
    expect(batches).toEqual([["one"], ["two"]]);
  } finally { session.stop("done"); }
});

test("1M profile reads and sends more than 256 KiB of optional history", async () => {
  let last = "";
  const session = createSession({ systemPrompt: "test", config: config(1_000_000), configureTurn: () => ({
    tools: [], executeTool: async () => "unused", model: async messages => {
      last = messages[1]!.content!;
      return { ...answer, content: "H".repeat(150_000) };
    },
  }) });
  try {
    session.start();
    for (const text of ["first", "second", "third"]) await ask(session, { ...input, text });
    expect(Buffer.byteLength(last)).toBeGreaterThan(256 * 1024);
    expect(last).toContain("first");
    expect(last).toContain("second");
  } finally { session.stop("done"); }
});

test("flagged latest tool results remain whole while a long active turn trims older exchanges", async () => {
  const result = "z".repeat(12_000) + "tail";
  const requests: (readonly Message[])[] = [];
  const session = createSession({ systemPrompt: "test", configureTurn: () => ({
    tools: [{ ...tool("large", 4), keepLatestWhole: true }], executeTool: async () => result,
    model: async messages => {
      requests.push(messages);
      if (requests.length > 8) return answer;
      return { role: "assistant", content: "a".repeat(2000), calls: [{ id: String(requests.length), name: "large", arguments: "{}" }] };
    },
  }) });
  try {
    session.start();
    expect(await ask(session, { ...input, text: "tools" })).toBe("done");
    expect(requests).toHaveLength(9);
    for (const [index, request] of requests.slice(1).entries())
      expect(request.at(-1)).toMatchObject({ role: "tool", callId: String(index + 1), content: result });
    expect(requests.at(-1)!.filter(m => m.role === "tool").length).toBeLessThan(8);
  } finally { session.stop("done"); }
});

test("supplied storage without openLimits keeps legacy intake when derived history is zero", async () => {
  const settings = { ...config(), limits: { unattendedTurns: 1 } };
  const opened = createMemoryStorageAdapter().open({ mode: "create", identity: { sessionId: "custom", compatibilityKey: "k" }, config: settings });
  if (!opened.ok) throw new Error(opened.error.message);
  const storage = opened.value;
  const tools = [tool("large", 30_000)];
  const batches: ContextCapture[] = [];
  const session = createSession({ systemPrompt: "test", storage, staticTools: tools, captureContext: c => batches.push(c),
    configureTurn: () => ({ tools, model: async () => answer, executeTool: async () => "unused" }) });
  try {
    expect(session.channels.create({ channelId: "a" }).ok).toBe(true);
    session.start();
    const notice = (itemId: string) => session.agent.notifyExternal({ channelId: "a", itemId, text: "notice", policyNames: ["open"] });
    const spent = turnsEnd(session);
    expect(notice("first").accepted).toBe(true);
    await spent.done;
    const next = turnsEnd(session);
    expect(notice("queued").accepted).toBe(true);
    expect(session.agent.send({ ...input, itemId: "reset", text: "participant" }).accepted).toBe(true);
    expect(storage.readReadyChannels()).toMatchObject({ ok: true, value: { channels: ["a"] } });
    expect(session.agent.idle()).toBe(false);
    await next.done;
    expect(batches[1]!.context.takenItemIds).toEqual(["queued", "reset"]);
    expect(batches[1]!.context.messages[1]!.content).not.toContain("done");
  } finally { session.stop("done"); storage.close(); }
});

for (const configured of [false, true]) test(`one oversized input is consumed with token detail before any call (profile: ${configured})`, async () => {
  const options = { systemPrompt: "test", config: configured ? config(24000) : undefined };
  const limits = sessionOpenLimits(options);
  const session = createSession({ ...options, configureTurn: () => ({
    model: async () => answer, tools: [], executeTool: async () => "unused",
  }) });
  try {
    session.start();
    const ended = turnsEnd(session);
    const text = "x".repeat(100 * 1024);
    expect(session.agent.send({ ...input, itemId: "large", text }).accepted).toBe(true);
    const last = (await ended.done).at(-1)!.event;
    expect(last).toMatchObject({ type: "turn_ended", outcome: "failed", error: "context_limit",
      contextFailure: { limit: "input", itemId: "large", budget: limits.maxReadBytes / 2 } });
    if (last.type !== "turn_ended" || last.contextFailure?.limit !== "input") throw Error("missing detail");
    expect(last.contextFailure.estimatedTokens).toBeGreaterThanOrEqual(text.length / 4);
    expect(session.snapshot().items[0]).toMatchObject({ milestone: "taken", text });
    expect(session.snapshot().modelCalls).toEqual([]);
    expect(await ask(session, { ...input, text: "next" })).toBe("done");
  } finally { session.stop("done"); }
});

for (const late of [false, true]) test(`fixed offer overflow preserves input_tokens for a tiny prompt (late: ${late})`, async () => {
  const settings = config(12000);
  settings.model.contextBudget = { contextWindowTokens: 12000, outputReserveTokens: 8000 };
  const tools = [tool("large", 16000)];
  const options = { systemPrompt: "test", config: settings, staticTools: late ? [] : tools };
  if (!late) expect(sessionOpenLimits(options).maxReadBytes).toBe(0);
  const session = createSession({ ...options, configureTurn: () => ({ tools, model: async () => answer, executeTool: async () => "unused" }) });
  try {
    session.start();
    const ended = turnsEnd(session);
    expect(session.agent.send({ ...input, text: "Check the catalog." }).accepted).toBe(true);
    expect((await ended.done).at(-1)?.event).toMatchObject({ error: "context_limit",
      contextFailure: { limit: "input_tokens", budget: { inputBudgetTokens: 2976 } } });
    expect(session.snapshot().modelCalls).toEqual([]);
  } finally { session.stop("done"); }
});
