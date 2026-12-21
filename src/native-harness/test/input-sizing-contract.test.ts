import { expect, test } from "bun:test";
import { parseContextLimitFailure } from "../src/contracts/context.ts";
import { ATTACHMENT_LIMITS } from "../src/contracts/attachments.ts";
import { MAX_INPUT_ENCODED_BYTES } from "../src/contracts/input-limits.ts";

const parse = (detail: unknown) => parseContextLimitFailure(`context_limit:${JSON.stringify(detail)}`);

test("plain and mixed inputs share the encoded text limit", () => {
  expect(MAX_INPUT_ENCODED_BYTES).toBe(256 * 1024);
  expect(ATTACHMENT_LIMITS.inputBytes).toBe(MAX_INPUT_ENCODED_BYTES);
  expect(ATTACHMENT_LIMITS.fileBytes).toBe(20 * 1024 * 1024);
});

test("single input failures retain the item and safe token counts only", () => {
  const detail = { limit: "input", itemId: "a", estimatedTokens: 25000, budget: 13000 } as const;
  expect(parse({ ...detail, text: "private" })).toEqual(detail);
  for (const invalid of [{ itemId: "" }, { estimatedTokens: 1.5 }, { budget: -1 }, { budget: "13000" }])
    expect(parse({ ...detail, ...invalid })).toBeUndefined();
});

test("durable context failures retain legacy measurements and bounded fractional ratios", () => {
  const legacy = { estimator: "chat-completions-utf8-v1", contextWindowTokens: 16384,
    outputReserveTokens: 2048, estimationMarginTokens: 1024, inputBudgetTokens: 13312,
    estimatedInputTokens: 15000, toolDefinitionBytes: 300, requestBytes: 15000, maxRequestBytes: 14000 } as const;
  const current = { ...legacy, estimator: "chat-completions-utf8-v2" } as const;
  for (const limit of ["input_tokens", "request_bytes"] as const) {
    for (const budget of [legacy, ...[2, 3.75, 6].map(bytesPerToken => ({ ...current, bytesPerToken }))])
      expect(parse({ limit, budget })).toEqual({ limit, budget });
    for (const bytesPerToken of [undefined, "4", 1, 7])
      expect(parse({ limit, budget: { ...current, bytesPerToken } })).toBeUndefined();
    expect(parse({ limit, budget: { ...legacy, estimator: "unknown" } })).toBeUndefined();
  }
});
