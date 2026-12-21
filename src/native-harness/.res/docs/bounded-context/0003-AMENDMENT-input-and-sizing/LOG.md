# Input size and request sizing · log

## 2026-12-21 01:39 (UTC-3) · harneus-b · spec drafting

- Revision 1 derived the admission limit from the model budget. Dropped after
  checking Codex, OpenCode, Pi and Hermes from source: only Codex has a message
  limit, and it relies on a fixed model catalog.
- Revision 2: no limit tied to the model, transport limit only, take sized to the
  context, `context_limit` with `limit: "input"` when one input cannot fit.
- RP decision: transport limit of 256 KiB of JSON-encoded text per input accepted.
  Rationale: about 64k tokens or 2,500 log lines, well below the 1 MiB frame.
  Larger content goes as an attachment.

## 2026-12-21 01:41 (UTC-3) · harneus-b

- RP decision: the token estimate ships in two stages. Stage A switches to 4 bytes
  per token. Stage B adds calibration from provider usage and the single rebuild.

## 2026-12-21 02:04 (UTC-3) · harneus-b

- RP decision: fold the separate input-size, scripted-budget
  (0004-MODIFICATIONS) and token-estimate (0005-AMENDMENT) drafts into this one
  amendment. They amend the same implemented design and depend on each other. The
  0004 and 0005 numbers were never committed and are not reused.
- PLAN not written yet.

## 2026-12-21 (UTC-3) · harneus-b · review 0001 and revision 4

[Review 0001](reviews/0001-review.md) found four blockers. The RP asked for one
consistent model that copies the reference harnesses rather than adding limits,
and allowed redoing implementation code. Only the single timeline, parallel
conversations and policies are fixed. RP approved rewriting the spec on that model.

How each finding is handled:

- B1, B2: the overflow retry is a new model call with its own ID and deadline,
  amending 0037 and leaving 0019's call rules alone. It is sent only if smaller;
  otherwise `limit: "provider_context"`. The ratio drops to the observed bound.
- B3: the take allowance is converted to bytes once at open, after subtracting
  the fixed overhead (also M4), and passed to the routine paths.
- B4: required rows are always read; `maxReadBytes` is derived from the budget
  at open (also the minor on the 64k-token history cap). The `session.ts:26`
  invariant and the stale BUSINESS_RULES sentence go.
- M1: contract changes listed; one new decision record named.
- M2, M3: events carry input IDs, content goes per input, and the live queue
  always admits one event. No per-boundary encoded cap.
- M5: calibration skips image calls and missing usage.
- M6: no proportional margin; the retry is the safety net, as in the reference
  harnesses. Stage A and stage B now ship together.
- Minors: encoder, idempotency order, compatibility, the scripted rejection
  fixture and model ID applied. Hard-coded 8192 tests are a PLAN item.

PLAN not written yet.
