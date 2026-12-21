# Input size and request sizing

Date: 2026-12-21

Status: Draft for review, revision 4.
Amends [bounded context](../0001-DESIGN/SPEC.md), the
[model-aware budget amendment](../0002-AMENDMENT-model-budget/SPEC.md) section
"Measuring and fitting a request",
[decision 0019](../../../decisions/0019-model-execution.md) (live queue),
[decision 0026](../../../decisions/0026-bounded-context.md) (admission) and
[decision 0037](../../../decisions/0037-managed-context-budget.md) (context
rejections). Attachment limits are unchanged.

Prompted by the [12-21 native harness gaps report](../../todos/12-21-REPORT-native-harness-gaps.md),
Gaps 2 and 3. The research is summarized [below](#reference-harnesses).

Revision 4 follows the [first review](reviews/0001-review.md). It copies what
OpenCode, Pi and Hermes do (no message limit, never truncate, shrink and retry
once on overflow) and redoes the storage read and take so they can be built.
What stays fixed is what makes the harness unique: the single timeline, parallel
conversations, durable pending inputs and policies.

## Problem

Native agents refuse anything over 8 KiB and run out of context early.

1. **One constant, three jobs.** `SESSION_INPUT_MAX_BYTES = 8 KiB`
   (`src/contracts/input-limits.ts`) bounds admission (`engine.ts` `accept`,
   `kernel/channels.ts`), the text taken at one inference boundary (`util/intake.ts`,
   `engine.ts` `boundaryPending`) and the required storage read
   (`state/storage/inference.ts:47-49`). `capabilities/context/session.ts:26` throws
   if admission exceeds take. The same constant bounds reminder text, timeline tool
   fields, and the CLI and web chat checks.
2. **The estimate counts one token per byte** (`capabilities/model/chat-request.ts:58-59`,
   legacy `session.ts:60,65`). Real tokenizers average about 4 bytes per token, so a
   128k-token window holds about 125 KB.
3. **Storage reads are capped at 256 KiB** whatever the window, so even a
   1M-token model sees at most about 64k tokens of history.
4. **The scripted model can't take a budget** (`config.ts:66-68`, `index.ts:77-78`),
   so offline tests can't offer the production tool set.

## Model

The harness runs models with windows from 16k to 1M tokens. Like OpenCode, Pi and
Hermes, it does not limit message size by model, never truncates input, and on
overflow shrinks and retries once before failing. The only fixed bound is what the
protocol can carry.

### 1. Admission: transport limit only

- An input's text is measured as `JSON.stringify(text)` in UTF-8 bytes, quotes
  included. For mixed parts, the text parts are summed; attachments keep their
  own 20 MiB limit.
- Over `MAX_INPUT_ENCODED_BYTES = 256 KiB`, the input is refused with the new
  `SendResult` code `input_too_large` and `{ maxBytes, actualBytes }`. Nothing is
  stored. The message points to file attachments.
- The idempotency lookup runs first, so a retried identical input returns its
  original receipt. The same check covers tool and external notices.
- The CLI and web chat check the same limit.
- Reminder and routine text and timeline tool string fields get their own named
  constants at 8 KiB. They aren't conversation inputs.

### 2. Frames and the live queue

- Events never embed the text of several inputs. `turn_started` and `turn_took`
  carry input IDs. Content is returned per input (history pages, `readTracked`),
  and one input always fits a frame because of the admission limit. Mixed-part
  inputs follow the same rule.
- The live queue always admits one event while it drains, whatever its size up
  to a frame. The 1 MiB bound applies to events queued behind it. This amends
  the 0019 queue rule. Two full-size events in a row no longer fail the
  connection.

### 3. Take: durable inputs, sized once per session

Taking pending inputs at a boundary is specific to this harness and stays.

- Inputs stay separate messages and are never concatenated. At most 16 per
  boundary.
- At open, the harness computes a **take allowance in bytes**:
  `(input budget − fixed overhead) / 2 × bytes per token`, where the fixed overhead
  is the estimated system prompt and tool offer at open. It stays fixed for the
  session, so storage keeps comparing bytes only. The same value is passed to the
  routine paths (`initialIntakeHasParticipant`, `routineHeldChannels`, the
  routine-fire check).
- Inputs are taken in order while their measured bytes fit the allowance, and
  always at least one. The rest wait for the next boundary.
- Images are not counted in take. They are sized at build.
- Without a profile, the input budget is the legacy 13,312 tokens
  (16,384 − 2,048 − 1,024).

### 4. Storage read: required rows always, history fills the rest

- The taken inputs and the open turn's rows are required and always read in full.
  The `maxInputBytes` and take-total checks in `inference.ts:47-49` and the
  `session.ts:26` invariant are removed.
- History is read newest first until the remaining token budget is used, measured
  with the same bytes-per-token ratio. `maxReadBytes` becomes this derived value
  instead of 256 KiB, computed at open. `maxReadRecords` and
  `maxSharedCandidates` stay as count caps.
- This changes `InferenceStorageReads` and the storage conformance suite.

### 5. Input that doesn't fit

- The harness never truncates or rewrites user input.
- Optional history is trimmed first, under the existing rules.
- If the required material alone exceeds the budget, the turn fails with
  `context_limit` before any provider request. When one taken input is larger
  than the budget left after the fixed overhead, the detail carries
  `limit: "input"` and that input's estimated tokens, so clients can say *this
  message* is too large for this model. Otherwise `limit` is `"required"`.
- The input is consumed by the failed turn, as with any `context_limit` today.

### 6. Token estimate

- Text is estimated as `ceil(bytes / ratio)`, starting at `BYTES_PER_TOKEN = 4`.
  Image accounting, `maxRequestBytes` and the 1,024-token margin are unchanged.
  The estimator gets a new ID; the old one is still parsed.
- **Calibration.** After a successful call with reported `usage.inputTokens`,
  the ratio for that session and model becomes text request bytes divided by
  reported tokens, clamped to 2–6. Calls with images are skipped, and missing
  usage changes nothing. The ratio is process state and never changes a request
  already built, so transient retries stay identical.
- A ratio fits better than "last usage plus new bytes" (Pi, OpenCode): this
  harness rebuilds each request from the timeline with trimmed history instead of
  appending.
- No proportional margin is added. The overflow retry below is the safety net, as
  in the reference harnesses.

### 7. Provider context overflow: shrink and retry once

- An explicit upstream context rejection still ends that model call, as 0037
  says. The call produced no output and ran no tools.
- The turn then makes **one new model call**: the ratio for this model drops to
  `min(current, rejected request bytes / context tokens)`, clamped to 2, and the
  request is rebuilt with its own call ID, capture and deadline. This amends 0037
  ("terminal for the call") to allow one follow-up call per turn.
- If the rebuilt request is not smaller than the rejected one, no call is sent
  and the turn fails with `context_limit` and `limit: "provider_context"`. A second
  rejection fails the same way.
- Transient retries inside a call are unchanged (0019).

### 8. Scripted model budget

- `{ protocol: "scripted", script }` accepts the same optional `contextBudget`, with
  the same validation, persistence and export, and a model ID for sizing.
- The budget comes from config, not from the scenario, so tests take the
  production path. `maxOutputTokens` only affects sizing.
- Scripted scenarios gain a record that returns a provider context rejection, for
  testing section 7.
- Without the field, behavior is unchanged.

## Contract changes and decisions

One new decision record, "Input admission and request sizing", covers:

- `SendResult` `input_too_large`, the kernel whitelist (`channels.ts:221`), the wire
  mapping (`server.ts:563`) and external notices; encoded measurement in
  `acceptItem` (amends 0026);
- the take allowance passed per session to storage and the routine paths;
- required rows always read and `maxReadBytes` derived (`InferenceStorageReads`,
  storage conformance);
- `ContextLimitFailure` `limit: "input" | "required" | "provider_context"` and its
  parser;
- the new estimator ID and ratio;
- the live-queue rule (amends 0019);
- the follow-up call after a context rejection (amends 0037);
- scripted `contextBudget` in `ManagedModel`.

The sentences in 0001 and 0002 that call the estimate deliberately conservative
are replaced by section 6.

**Compatibility.** No storage format change. Older clients that don't know
`input_too_large` treat it as a generic send failure. Sessions written by an
older harness open unchanged.

## Out of scope / follow-ups

- Saving an oversized input as a stored result the model reads with
  `read_tool_result`, as Hermes Desktop does past 50% of the window. It can reuse
  the harness result store from the
  [shell spec](../../shell-execution/0001-DESIGN/SPEC.md#long-output).
- Summarizing history before failing, as every reference harness does. The native
  harness only trims.

## Acceptance

1. **Large input.** With a 128k scripted profile, a 200 KiB log is accepted,
   taken and sent in one request alongside the full Hub fixture tool offer from
   0002.
2. **Transport limit.** An input over 256 KiB encoded, including one that is only
   large after escaping, is refused with `input_too_large` and both sizes. Nothing
   is stored, an identical retry of an accepted input returns its receipt, and the
   connection stays healthy.
3. **Frames.** Sixteen near-limit inputs, some with attachment parts, are taken
   and travel through events, history pages, `readTracked` and load over real
   acp-client stdio. Two full-size events in a row don't fail the connection.
4. **Take.** Inputs whose total exceeds the allowance are taken across
   boundaries, each exactly once and in order. Routine wakes use the same
   allowance.
5. **Too large for the model.** Without a profile, a 100 KiB input fails with
   `context_limit` and `limit: "input"`, and no provider request is sent.
6. **History.** On a 1M profile, history beyond 256 KiB is read and sent.
   Required rows larger than the old limits are read.
7. **Estimate.** The 0002 fixture estimates about a quarter of today's tokens.
   Golden contexts are updated. A reported `inputTokens` changes the next
   estimate for that model only, within 2–6; an image call changes nothing.
8. **Overflow.** A scripted context rejection leads to exactly one smaller
   follow-up call; a second rejection, or a rebuild that isn't smaller, fails with
   `limit: "provider_context"`. Transient retries resend the identical request.
9. **Scripted profiles.** They validate, reopen and export like other protocols.
10. **Unchanged.** Reminder text and timeline field limits stay at 8 KiB.

## Reference harnesses

Read from source on 2026-12-21: Codex `aa70f0b6`, OpenCode `2c04cb32`,
Pi `8c9aa787`, Hermes `c3af3039`.

| | Codex | OpenCode | Pi | Hermes |
|---|---|---|---|---|
| Per-message limit | 1M chars, typed error | none | none | none (transport 1–10 MB) |
| Large paste | UI placeholder, full text sent | same | same | CLI the same; Desktop saves a file and adds a tool stub past 50% of the window |
| Per-turn total | none | none | none | none |
| Queued inputs | separate messages | separate messages | separate messages | steers joined |
| Doesn't fit | compact, then provider error | compact, retry once, error | compact, retry once, error | compress, retry, error; "this message alone exceeds" |
| Input truncation | never | never | never | never |
| Token count | last usage + bytes/4 | last usage + chars/4 | last usage + chars/4 | last usage + bytes/4 |
