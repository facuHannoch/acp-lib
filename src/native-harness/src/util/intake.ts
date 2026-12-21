import { MIN_BYTES_PER_TOKEN } from "../contracts/context.ts";
import { LEGACY_INTAKE_LIMITS } from "../contracts/input-limits.ts";

export const LEGACY_WINDOW = { contextTokens: 16_384, outputReserveTokens: 2048, estimationMarginTokens: 1024 };
export const LEGACY_POLICY_BYTES = (LEGACY_WINDOW.contextTokens - LEGACY_WINDOW.outputReserveTokens
  - LEGACY_WINDOW.estimationMarginTokens) * MIN_BYTES_PER_TOKEN;

/** Convert once at the lowest calibration ratio. The first pending item can
 * still advance by itself when fixed overhead leaves no room for a batch. */
export function intakeLimits(inputBudgetTokens: number, overheadTokens: number) {
  const remaining = Math.max(0, inputBudgetTokens - overheadTokens);
  const maxReadBytes = Math.min(Number.MAX_SAFE_INTEGER, remaining * MIN_BYTES_PER_TOKEN);
  return {
    maxTakenItems: LEGACY_INTAKE_LIMITS.maxTakenItems,
    maxTakenTextBytes: Math.floor(remaining / 2 * MIN_BYTES_PER_TOKEN),
    maxReadBytes,
    maxPolicyBytes: Math.min(Number.MAX_SAFE_INTEGER, inputBudgetTokens * MIN_BYTES_PER_TOKEN),
  };
}
