import { expect, test } from "bun:test";
import { openRouterAttempt } from "../src/capabilities/model/openrouter-stream.ts";
import { createSession } from "../src/index.ts";
import { bindModelAttempt } from "../src/capabilities/model/attempt.ts";
import { scenarioAttempt } from "../src/capabilities/model/scenario-attempt.ts";
import { parseScenario } from "../src/capabilities/model/scenario-file.ts";
import type { ModelRequest } from "../src/contracts/model-execution.ts";
import type { ContextBudgetMeasurement } from "../src/contracts/context.ts";
import { ask, turnsEnd } from "./helpers/session.ts";

const reject = { failure: { kind: "invalid_request", message: "overflow", contextFailure: { limit: "provider_context" } } };
const transient = { failure: { kind: "transient", message: "unavailable" } };
const history = { content: "history-" + "h".repeat(17_000) };
const answer = { content: "done" };
const input = { channelId: "a", participantId: "user", text: "x".repeat(10_000), itemId: "active" };
const seed = { channelId: "a", participantId: "user", text: "seed" };
const failed = { type: "turn_ended", outcome: "failed", error: "context_limit", contextFailure: { limit: "provider_context" } };

function fixture(records: object[], contextWindowTokens?: number, tool = async () => "ok") {
  const scenario = parseScenario(Buffer.from([{ type: "scenario", version: 1, name: "overflow" },
    ...records.map(record => ({ type: "model", ...record }))].map(value => JSON.stringify(value)).join("\n")));
  const requests: ModelRequest[] = [], budgets: ContextBudgetMeasurement[] = [], calls: string[] = [];
  const model = bindModelAttempt(async () => { throw Error("missing binding"); }, {
    scripted: true, settings: { retryDelayMs: 1 }, create: step => scenarioAttempt(scenario, "a", step!, request => requests.push(request)),
  });
  const session = createSession({ systemPrompt: "test", config: { version: 1, system: "test", model: {
    protocol: "scripted", script: "fixture", ...(contextWindowTokens ? { contextBudget: { contextWindowTokens } } : {}),
  }, defaultPolicy: "open", policies: { open: { fallback: "allow", tools: {} } } },
    captureContext: capture => budgets.push(capture.budget!), observeModelCall: (_, __, id) => calls.push(id),
    configureTurn: () => ({ model, tools: [{ name: "echo", parameters: {}, description: "echo" }], executeTool: tool }) });
  session.start();
  return { session, requests, budgets, calls };
}

for (const window of [undefined, 18000]) test("a smaller follow-up is a new call with frozen transient attempts, window " + window, async () => {
  const { session, requests, budgets, calls } = fixture([history, reject, transient, answer], window);
  try {
    await ask(session, seed);
    expect(await ask(session, input)).toBe("done");
    expect(calls).toHaveLength(3);
    expect(new Set(calls).size).toBe(3);
    expect(budgets).toHaveLength(3);
    expect(budgets[2]!.requestBytes).toBeLessThan(budgets[1]!.requestBytes);
    expect(requests[2]!.bytesPerToken).toBe(Math.max(2, budgets[1]!.requestBytes / (window ?? 16384)));
    expect(requests[2]!.takenItemIds).toEqual(["active"]);
    expect(requests[2]!.messages.at(-1)).toEqual(requests[1]!.messages.at(-1));
    expect(requests[3]).toEqual(requests[2]);
    expect(session.snapshot().modelCalls.slice(1)).toMatchObject([
      { outcome: "failed", attempts: [{ outcome: "invalid_request" }] },
      { outcome: "succeeded", attempts: [{ outcome: "transient_failure" }, { outcome: "succeeded" }] },
    ]);
  } finally { session.stop("done"); }
});

for (const mode of ["unchanged", "cannot fit", "second rejection"] as const) test("provider_context on " + mode, async () => {
  const second = mode === "second rejection";
  const { session, requests, budgets } = fixture(second ? [history, reject, reject, answer] : [reject, answer]);
  try {
    if (second) await ask(session, seed);
    const ended = turnsEnd(session);
    await expect(ask(session, mode === "cannot fit" ? { ...input, text: "x".repeat(30000) } : input)).rejects.toThrow("context_limit");
    expect((await ended.done).at(-1)!.event).toMatchObject(failed);
    expect(requests).toHaveLength(second ? 3 : 1);
    expect(budgets).toHaveLength(requests.length);
    expect(session.snapshot().modelCalls).toHaveLength(requests.length);
  } finally { session.stop("done"); }
});

for (const suspend of [false, true]) test("a tool continuation cannot grant another follow-up, suspended " + suspend, async () => {
  const toolCall = { content: null, calls: [{ id: "echo", name: "echo", arguments: {} }], usage: { inputTokens: 1 } };
  let release!: () => void, started!: () => void;
  const dispatched = new Promise<void>(resolve => { started = resolve; });
  const result = new Promise<string>(resolve => { release = () => resolve("result"); });
  const { session, requests } = fixture([history, reject, toolCall, reject, answer], undefined, async () => { started(); return result; });
  try {
    await ask(session, seed);
    const ended = turnsEnd(session);
    expect(session.agent.send(input).accepted).toBe(true);
    await dispatched;
    const pending = suspend ? session.channels.suspend("a") : undefined;
    release();
    if (pending) {
      expect((await pending).ok).toBe(true);
      expect(session.channels.resume("a").ok).toBe(true);
    }
    expect((await ended.done).at(-1)!.event).toMatchObject(failed);
    expect(requests).toHaveLength(4);
    expect(requests[3]!.bytesPerToken).toBe(6);
  } finally { release(); session.stop("done"); }
});

for (const partial of [false, true]) test("provider wire overflow only retries before output, partial " + partial, async () => {
  const bodies: string[] = [];
  const error = { error: { code: "context_length_exceeded", message: "maximum context length" } };
  const frame = (content: string) => "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\n";
  const fetcher = (async (_, init) => {
    bodies.push(String(init?.body));
    if (bodies.length === 2) return partial
      ? new Response(frame("draft") + "data: " + JSON.stringify(error) + "\n\n")
      : Response.json(error, { status: 400 });
    return new Response(frame("done"));
  }) as typeof fetch;
  const model = bindModelAttempt(async () => { throw Error("missing binding"); }, {
    scripted: false, create: () => openRouterAttempt("fixture", "fixture", fetcher),
  });
  const session = createSession({ systemPrompt: "test", config: { version: 1, system: "test", model: {
    protocol: "openrouter", model: "fixture", apiKeyEnv: "TEST", contextBudget: { contextWindowTokens: 16384 },
  }, defaultPolicy: "open", policies: { open: { fallback: "allow", tools: {} } } },
    configureTurn: () => ({ model, tools: [], executeTool: async () => "unused" }) });
  try {
    session.start();
    await ask(session, { ...seed, text: history.content });
    if (partial) {
      await expect(ask(session, input)).rejects.toThrow("context_limit");
      expect(bodies).toHaveLength(2);
    } else {
      expect(await ask(session, input)).toBe("done");
      expect(bodies).toHaveLength(3);
      expect(Buffer.byteLength(bodies[2]!)).toBeLessThan(Buffer.byteLength(bodies[1]!));
      expect(bodies[2]).toContain(input.text);
    }
  } finally { session.stop("done"); }
});
