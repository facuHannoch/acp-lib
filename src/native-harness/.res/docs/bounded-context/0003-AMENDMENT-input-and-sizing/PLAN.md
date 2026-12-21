# Input size and request sizing · implementation plan

Date: 2026-12-21

Status: Proposed. [Spec](SPEC.md), revision 4.

Branch `aiagent/harneus-b-input-sizing` from the approved spec commit, in its own
worktree. Each milestone ends with focused tests, `bun run typecheck`, an entry in
the [log](LOG.md) and a review before the next one starts. Contract changes land
first and separately (AGENTS.md). Paths are relative to `src/native-harness/`.

## M0 · Contract and decision

- Write decision 0045, "Input admission and request sizing", amending 0019 (live
  queue), 0026 (admission) and 0037 (one follow-up call after a context
  rejection). Mark the amended sentences in 0001 and 0002.
- Change the contracts only:
  - `contracts/input-limits.ts`: `MAX_INPUT_ENCODED_BYTES`, separate 8 KiB
    constants for reminders and timeline fields, the take allowance type;
  - `SendResult` `input_too_large` with `{ maxBytes, actualBytes }`;
  - `ContextLimitFailure` `limit: "input" | "required" | "provider_context"`;
  - `InferenceStorageReads`: required rows always read, derived `maxReadBytes`;
  - the new estimator ID beside the old one;
  - scripted `contextBudget` in `ManagedModel`.
- Update the storage conformance suite (`test/conformance/storage.ts`) to the new
  read rules, and the tests that hard-code 8192.
- **Review gate:** the decision and contract diff, before any implementation.

## M1 · Estimate and scripted budget

Smallest step, and it unlocks offline tests with real profiles.

- `capabilities/model/chat-request.ts` and the legacy build: ratio estimate at 4
  bytes per token, new estimator ID, ratio shown in the inspector.
- Calibration as process state per session and model, from text-only calls.
- `util/config.ts` and `index.ts:77-79`: accept `contextBudget` for scripted, with
  a model ID for sizing.
- Update golden contexts. Tests: AC7, AC9.

## M2 · Take and storage read

- At open, compute the take allowance in bytes and the derived history read
  bound (`capabilities/context/session.ts`); remove the `session.ts:26` invariant.
- `util/intake.ts`, `state/storage/engine.ts` (`boundaryPending`,
  `initialIntakeHasParticipant`, `routineHeldChannels`, the routine-fire check):
  take by the session allowance.
- `state/storage/inference.ts`: required rows always read, history newest first
  up to the derived bound.
- Pass the conformance suite from M0. Tests: AC4, AC6.

## M3 · Admission, frames and the live queue

Two commits, because admission touches the kernel and frames touch interfaces.

- Kernel and storage: encoded measurement in `acceptItem` after the idempotency
  lookup, `input_too_large` (`kernel/channels.ts`, `engine.ts` `accept`).
- Interfaces: wire mapping (`interfaces/protocol/server.ts`), events carry input
  IDs, per-input content in history pages and `readTracked`, the live queue
  always admits one event (`live-queue.ts`). CLI (`interfaces/cli/chat.ts`) and
  web chat (`interfaces/web-chat/server.ts`) use the new limit. Reminders and
  timeline tools use their own constants.
- Tests: AC2, AC3 (harness stdio), AC10.

## M4 · Input too large and provider overflow

- `limit: "input"` and `"required"` in the request builder (AC5).
- After an explicit context rejection, one new model call with the lowered ratio,
  sent only if smaller; otherwise `provider_context` (`capabilities/model/runner.ts`
  and the turn loop, under the amended 0037).
- Scripted scenario record for a provider context rejection
  (`contracts/scenario.ts`, scenario file parsing).
- Tests: AC5, AC8.

## M5 · acp-client and end to end

- acp-client `src/native/`: map `input_too_large` to a clear error for its
  consumers; no 8 KiB checks remain there (verified in review 0001).
- Real stdio from acp-client (`test/native/`): AC1 with the Hub fixture tool
  offer and a 200 KiB log, AC3 through acp-client.
- Live run in the Hub with a real model: send a large log to a native agent,
  check the request in the inspector, and record the reported usage against the
  estimate.
- Update BUSINESS_RULES from Proposed to shipped with code locations, the README
  and WORK.md.
