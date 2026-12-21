# Review 0001 · draft revision 3

Date: 2026-12-21. Independent reviewer (subagent of harneus-b), read-only, against the code
at `f6e91582`. Owner decisions in LOG.md were not reopened. Spot-checked by harneus-b:
the frozen-request rule (`runner.ts:69`, decision 0037:26), event text only for
attachment parts (`kernel/channels.ts:118-123`), the read and validation checks
(`inference.ts:47-49`, `session.ts:26`).

## Verified correct
The uses of the 8 KiB constant and their locations; one token per byte (`chat-request.ts:58-59`,
legacy `session.ts:60,65`); the scripted exclusion (`config.ts:66-68`, `index.ts:77-78`);
frames and the live queue at 1 MiB; the 16-item take; no 8 KiB dependency in acp-client
`src/native/`; the arithmetic for AC1 and AC5 under stage A.

## Blockers
- **B1** Stage B's "new recorded attempt" contradicts decision 0019 (one logical call
  freezes the request; at most two attempts; a failed call ends the turn) and 0037
  ("explicit upstream context rejections are terminal"). The rebuild must be a new
  model call (fresh build, capture, call ID and deadline), with amendments to 0019 and
  0037 named. Define "nothing run since", what a failed rebuild preflight records, and
  how the ratio is updated.
- **B2** The rebuild can resend a byte-identical payload (nothing trimmed, or the ratio
  is already 2), which 0002 forbids. Rebuild only if the result is smaller. Otherwise
  fail with `limit: "provider_context"`.
- **B3** Take sizing cannot work as written. Take runs in storage with a byte-only
  `IntakeLimit`, the kernel gets constant limits, and the static `SESSION_INTAKE_LIMITS`
  is also used by `initialIntakeHasParticipant`, `routineHeldChannels` and the
  routine-fire wake check. Convert the share to bytes at open and keep it fixed per
  session. Pass the same value to the routine paths. Say whether images count.
  "Legacy 16,384-token target" is ambiguous, because the input budget is 13,312.
- **B4** The read and validation paths reject what the spec admits:
  - `inference.ts:47-49` rejects a taken row larger than `maxInputBytes` or a total over
    the take limit, so the reported overflow is `required_storage`, not `limit: "input"`;
  - `session.ts:26` throws when admission exceeds take;
  - BUSINESS_RULES still says "one admitted item fits an empty intake batch";
  - `maxReadBytes` is a constant per session, so "grows per turn" changes the
    `InferenceStorageReads` semantics and the conformance suite (`test/conformance/storage.ts:102,135`).

  Fix: required rows are always read, and `maxReadBytes` becomes headroom for optional
  rows. Name the contract and conformance changes.

## Major
- **M1** Name the contract changes and decision records:
  - admission: `input_too_large` in `SendResult`, the kernel whitelist (`channels.ts:221`),
    the wire mapping (`server.ts:563`) and external notices, and `acceptItem` measuring
    encoded bytes. This amends 0026 ("reuse `invalid_input`", "measure UTF-8 bytes");
  - `ContextLimitFailure` `limit: "input"` and its parser;
  - a new estimator ID while still parsing the old one, plus a ratio field;
  - scripted `contextBudget` in `ManagedModel`;
  - model execution (B1);
  - the live queue (M3).
- **M2** Text-only inputs appear in `turn_started`/`turn_took` as IDs only, and history
  pages omit oversized records. The real risk is a take of up to 16 mixed-part items:
  with a 1M window the take share is about 2 MB, so `turn_took` and `readTracked`
  (`operator.ts:76`, `transfer_limit`) can exceed 1 MiB. Add an encoded cap on the taken
  total per boundary (for example 768 KiB), or make parts referenceable. Rewrite AC3.
- **M3** The live queue is locked at 1 MiB by 0019 and counts the in-flight item. Two
  600 KiB events fail the connection. Define a new bound (2 × frame, or always admit one
  event while draining) and test it.
- **M4** "Half the input budget" ignores instructions and tools. Two 30k inputs plus a
  70k offer overflow, and both are consumed even though each would fit alone. Subtract
  the fixed overhead, or fail only if a single input cannot fit. Define "too large by
  itself" and its precedence.
- **M5** Calibration: `requestBytes` includes base64 images, and `inputTokens` includes
  image tokens. Compute the ratio from text only, or skip image turns. Say which
  attempt's usage counts and that missing usage changes nothing.
- **M6** Stage A without stage B under-reserves. 4 bytes per token is no longer
  conservative, which 0001 and 0002 require, and 1,024 tokens of margin is about 0.8%.
  Add a proportional margin (for example `max(1024, 10%)`) or ship the rebuild with
  stage A. List the amended sentences of 0001 and 0002.

## Minor
- Define the canonical JSON encoder (`JSON.stringify`, quotes included) and the
  projection for mixed parts.
- The encoded check runs after the idempotency lookup, so an identical retry returns its
  receipt. This covers tool notices and external notices.
- Add a compatibility statement: no format change; older readers degrade or refuse.
- History stays capped by the 256 KiB read headroom, about 64k tokens, even on 1M
  windows. Intended?
- AC7 needs a fixture that can return a provider context failure (`scenario-file.ts:73-76`).
- AC8: `chatRequestSizer` needs a model ID for scripted.
- BUSINESS_RULES leaves out the read limit, the scripted budget and the live queue.
- Tests hard-code 8192 (`test/conformance/storage.ts:46`, `test/storage-sqlite.test.ts:345`).

## Nits
- "Why 8 KiB was chosen": 0026 predates the 0002 work.
- "Echoed in events and pages" holds only for attachment parts.
- 0026 says the limit is exposed in open metadata, but no code does this.
