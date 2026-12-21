# Input size and request sizing · implementation plan

Date: 2026-12-21

Status: Proposed. [Spec](SPEC.md), revision 5. Implementer: cod1.

Branch `aiagent/harneus-b-input-sizing` from the approved spec commit, in its own
worktree. Each milestone ends with focused tests, `bun run typecheck`, an entry in
the [log](LOG.md) and a review before the next one starts. Contract changes land
first and separately (AGENTS.md). Paths are relative to `src/native-harness/`.

## M0 · Contract and decision

- Write decision 0045, "Input admission and request sizing", amending 0019 (live
  queue), 0026 (admission), 0033 (mixed-part text) and 0037 (one follow-up call
  after a context rejection). Mark the amended sentences in 0001 and 0002.
- Change the contracts only:
  - `contracts/input-limits.ts`: `MAX_INPUT_ENCODED_BYTES`, separate 8 KiB
    constants for reminders and timeline fields, the take allowance type;
  - `ATTACHMENT_LIMITS.inputBytes` replaced by the same limit;
  - `SendResult` `input_too_large` with `{ maxBytes, actualBytes }`;
  - `ContextLimitFailure` `input` variant, parser accepting both estimator IDs;
  - `InferenceStorageReads`: taken inputs always read, derived `maxReadBytes`;
  - the take allowance as a storage open option;
  - `keepLatestWhole` on tool definitions;
  - `channel/reconcile` omitted items;
  - the new estimator ID beside the old one;
  - scripted `contextBudget` in `ManagedModel`;
  - the scripted provider context rejection record (`contracts/scenario.ts`).
- Update the storage conformance suite (`test/conformance/storage.ts`) to the new
  read rules, and the tests that hard-code 8192.
- **Shared base.** Land this M0 on `aiagent/harneus-b` first. The shell M0 rebases
  on it, and both M1s start from the combined base. Files both plans touch
  (`src/index.ts`, `interfaces/protocol/server.ts`, `state/storage/engine.ts`,
  `contracts/config-permissions.ts`, `util/config.ts`, `test/conformance/storage.ts`,
  acp-client `src/native/`): cod1 merges first in each milestone pair, cod2 rebases.
  BUSINESS_RULES, README and WORK.md are edited only by harneus-b.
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

- At open, compute the take allowance and the derived history read bound at the
  minimum ratio (`capabilities/context/session.ts`); remove the `session.ts:26`
  invariant. Pass the allowance to storage before `recover()` and to the kernel.
- `util/intake.ts`, `state/storage/engine.ts` (`boundaryPending`,
  `initialIntakeHasParticipant`, `routineHeldChannels`, the routine-fire check),
  `reminder-archive.ts`: take by the session allowance.
- `state/storage/inference.ts`: taken inputs always read, history newest first
  up to the derived bound, open-turn rows still optional.
- `keepLatestWhole` replaces the web/MCP special case (`inference.ts:73-90`,
  `session.ts:55-56`).
- Pass the conformance suite from M0. Tests: AC4, AC6.

## M3 · Admission, frames and the live queue

Three commits, one per area (AGENTS.md): kernel, storage, interfaces.

- Kernel: `input_too_large` in the send-result whitelist (`kernel/channels.ts:221`).
- Storage: encoded measurement in `acceptItem` after the idempotency lookup,
  mixed-part text at the new limit (`engine.ts` `accept`,
  `util/attachment-input.ts`).
- Interfaces: wire mapping (`interfaces/protocol/server.ts`), events carry input
  IDs, reconcile omitted items (`operator.ts`), the live queue always admits one
  event (`live-queue.ts`). CLI (`interfaces/cli/chat.ts`) and
  web chat (`interfaces/web-chat/server.ts`) use the new limit. Reminders and
  timeline tools use their own constants.
- Tests: AC2, AC3 (harness stdio), AC10.

## M4 · Input too large and provider overflow

- `limit: "input"` and `"required"` in the request builder (AC5).
- The `input` variant from the legacy and profile builders.
- After an explicit context rejection, one new model call with the lowered ratio,
  sent only if smaller; otherwise `provider_context`. Orchestrated in the infer
  closure (`src/index.ts:244-283`) under the amended 0037; the kernel is not
  touched.
- Scripted client support for the rejection record defined in M0 (scenario file
  parsing).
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
