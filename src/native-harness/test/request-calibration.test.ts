import { expect, test } from "bun:test";
import { bindModelAttempt } from "../src/capabilities/model/attempt.ts";
import { sessionRequestSizing } from "../src/capabilities/model/chat-request.ts";
import { openRouterAttempt } from "../src/capabilities/model/openrouter-stream.ts";
import type { ContextBudgetMeasurement } from "../src/contracts/context.ts";
import type { ModelRequest } from "../src/contracts/model-execution.ts";
import { createSession } from "../src/index.ts";
import { ask } from "./helpers/session.ts";

test("calibration is local to the open model, bounded and frozen per build", () => {
  const metadata = (id: string) => ({ id, channel: "a", filename: "a.png", mediaType: "image/png", bytes: 10, sha256: "0".repeat(64) });
  const create = (model: string) => sessionRequestSizing(model, false, { contextWindowTokens: 128_000 }, metadata);
  const sizing = create("first"), other = create("second");
  const frozen = sizing.sizeRequest([]);
  const messages = [{ role: "user" as const, content: "café" }];
  const measure = () => sizing.sizeRequest([])(messages);
  sizing.calibrate(messages, 735, 200);
  expect(measure()).toMatchObject({ bytesPerToken: 3.675, estimatedInputTokens: Math.ceil(measure().requestBytes / 3.675) });
  sizing.calibrate(messages, 1);
  sizing.calibrate(messages, 1, 0);
  const image: ModelRequest["messages"] = [{ role: "user", content: "", parts: [{ type: "attachment", id: "image" }] }];
  const imageSize = sizing.sizeRequest([])(image);
  expect(imageSize.estimatedInputTokens).toBeGreaterThan(4096);
  sizing.calibrate(image, imageSize.requestBytes, 10000);
  expect(measure()).toMatchObject({ bytesPerToken: 3.675 });
  sizing.calibrate(messages, 500, 1000);
  expect(measure()).toMatchObject({ bytesPerToken: 2 });
  sizing.calibrate(messages, 500, 1);
  expect(measure()).toMatchObject({ bytesPerToken: 6 });
  for (const untouched of [frozen, other.sizeRequest([]), create("first").sizeRequest([])])
    expect(untouched(messages)).toMatchObject({ bytesPerToken: 4 });
});

for (const configured of [false, true]) test(`successful usage changes the next channel's estimate (profile: ${configured})`, async () => {
  const requests: ModelRequest[] = [], captures: ContextBudgetMeasurement[] = [];
  const contextBudget = configured ? { contextWindowTokens: 128_000, maxOutputTokens: 1 } : undefined;
  const model = bindModelAttempt(async () => { throw new Error("expected reserved attempt"); }, {
    scripted: true, create: () => async function* (request) {
      requests.push(request);
      if (requests.length === 1) yield { type: "usage", usage: { inputTokens: 100_000 } };
      yield { type: "response", response: { role: "assistant", content: "whole scripted answer", calls: [], stopReason: "complete" } };
    },
  });
  const session = createSession({ systemPrompt: "system", config: { version: 1, system: "system",
    model: { protocol: "scripted", script: "fixture", contextBudget }, defaultPolicy: "open",
    policies: { open: { fallback: "allow", tools: {} } } },
    captureContext: capture => captures.push(capture.budget!),
    configureTurn: () => ({ model, tools: [], executeTool: async () => "unused" }) });
  try {
    session.start();
    for (const channelId of ["a", "b", "a"])
      expect(await ask(session, { channelId, participantId: "p", text: "test" })).toBe("whole scripted answer");
    expect(requests.map(request => request.bytesPerToken)).toEqual([4, 2, 2]);
    expect(requests[0]!.contextBudget).toEqual(contextBudget);
    for (const [index, budget] of captures.entries()) {
      expect(budget.contextWindowTokens).toBe(configured ? 128_000 : 16_384);
      expect(budget.estimatedInputTokens).toBe(Math.ceil(budget.requestBytes / requests[index]!.bytesPerToken!));
    }
  } finally { session.stop("done"); }
});

test("adapter token preflight honors a frozen ratio without changing the wire", async () => {
  let sent = 0;
  const attempt = openRouterAttempt("fixture", "model", (async (_url, _init) => {
    sent++;
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
  }) as typeof fetch);
  const run = (bytesPerToken: number) => Array.fromAsync(attempt({ bytesPerToken, tools: [],
    contextBudget: { contextWindowTokens: 4072 }, messages: [{ role: "user", content: "x".repeat(3000) }],
  }, new AbortController().signal));
  expect(await run(2)).toMatchObject([{ type: "failure", contextFailure: { limit: "input_tokens", budget: { bytesPerToken: 2 } } }]);
  expect((await run(4)).at(-1)?.type).toBe("response");
  expect(sent).toBe(1);
});

test("overflow lowers only future builds against the full model window", () => {
  const sizing = sessionRequestSizing("fixture", false, { contextWindowTokens: 16000 }, () => undefined);
  const frozen = sizing.sizeRequest([]);
  const next = () => sizing.sizeRequest([])([]);
  sizing.rejected(52000);
  expect(next()).toMatchObject({ bytesPerToken: 3.25 });
  sizing.rejected(61000);
  expect(next()).toMatchObject({ bytesPerToken: 3.25 });
  sizing.rejected(12000);
  expect(next()).toMatchObject({ bytesPerToken: 2 });
  expect(frozen([])).toMatchObject({ bytesPerToken: 4 });
});
