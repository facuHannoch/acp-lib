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

## 2026-12-21 (UTC-3) · harneus-b · review 0002 and revision 5

[Review 0002](reviews/0002-review.md) covered both work items. RP decisions:

- Mixed-part inputs get the same 256 KiB text limit (amends 0033).
- Parallel implementation: cod1 implements this plan, cod2 the shell plan,
  harneus-b reviews gates. This M0 lands first on `aiagent/harneus-b`; cod1
  merges first in shared files, cod2 rebases. Decision 0045 reserved.

Applied: take allowance and history read at the minimum ratio of 2 (S-M2);
fixed overhead is the largest offer across configured policies (S-M3); the
allowance is a storage open option reaching every take path (S-M4); reconcile
marks oversized items omitted (S-M5); context-limit variants listed (S-M6);
only taken inputs required (S-M7); scenario contract moved to M0 (S-M8);
`keepLatestWhole` generalizes the web/MCP rule for the shell (X-B1); minors
applied, including M3 split into kernel, storage and interface commits.

## 2026-12-21 13:44 (UTC-3) · cod1 · M0 contracts

- Decision 0045 and amended 0001/0002. Added encoded admission and receipt
  errors, open-time intake and inference read contracts, tool retention,
  reconcile omissions, v2 ratio diagnostics, scripted profiles and rejections.
  Retained the deprecated 8 KiB symbol for callers migrating in M2/M3.
- Focused Bun run (input-sizing-contract, attachment-input, storage-memory,
  storage-sqlite and model-context-budget) reported 109 pass, 0 fail.
  Six are expected failures under test.failing, covering read bytes, count
  and intake on both adapters. Remove the marker when M2 implements 0045.
  Rechecked the three parser/limit tests after narrowing fixture types.
  bun run typecheck passed. Awaiting review before M1.

## 2026-12-21 13:48 (UTC-3) · cod1 · M0 review fixes

- Only newly taken rows bypass the record cap. The one-record fixture still
  overflows because its two policies exceed the independent policy cap.
  Added a direct policy assertion. Documented the legacy web/MCP default,
  the byte formulas in 0045 and invalid_request for scripted context rejection.
- M1 must strip keepLatestWhole from tool definitions before Chat Completions
  serialization and sizing. Verify equal wire bytes with and without the flag.
- M3 must replace validateMixedParts' raw part and tag count with admission
  of the JSON-encoded joined projection after retry lookup. Raising inputBytes
  already affects direct storage callers. The kernel still passes 8 KiB.
  Make StorageError discriminate input_too_large with both counts when
  updating engine.ts Fail and failure(), which currently retain only code
  and message. Require both counts through the kernel and RPC mapping.
- Focused five-file suite reported 109 pass, 0 fail (six expected failures
  pending M2), 1298 assertions. bun run typecheck and git diff --check passed.

## 2026-12-21 13:52 (UTC-3) · cod1 · M0 dependency boundary

- Removed the runtime import and inputBytes alias from attachments.ts.
  The mixed-input validator uses MAX_INPUT_ENCODED_BYTES directly from
  input-limits.ts. Its measurement logic remains scheduled for M3.
- Boundaries and focused suite reported 110 pass, 0 fail across six files
  including six expected M2 failures. Retested boundaries and attachment
  input after typing the 200 KiB fixture. Typecheck and diff checks passed.

## 2026-12-21 13:57 (UTC-3) · cod1 · M1 prerequisite contract

- Added optional ModelRequest.bytesPerToken to decision 0045 and the frozen
  request contract. The adapter's second preflight and retries must use the
  ratio from the build even when a concurrent channel updates calibration.
  It stays out of portable configuration and provider request captures.
- Boundaries, input-sizing-contract, model-context-budget and model-stream-adapter
  passed (13 tests), including structuredClone and byte-identical bodies and
  captures for OpenRouter and compatible requests. Typecheck and diff checks
  passed. Awaiting review before dependent changes.

## 2026-12-21 14:04 (UTC-3) · cod1 · M1 estimate and scripted budget

- After 11625d3b approval, 30eeaefd switched Chat Completions text sizing
  to ceil(bytes / ratio), stripped keepLatestWhole from provider tools and
  returned input usage only from the committed attempt. The body and capture
  checks include shell and read_tool_result on both provider paths.
- c4d80474 validates scripted profiles like other managed profiles. The stdio
  test verifies saved config after sidecar removal, reopen and export.
- e2909113 uses the same estimator for the legacy and explicit budgets, with
  scripted-fixture as the scripted sizing ID. The open binds one model and
  shares calibration across its channels. Missing or zero input usage and
  image requests leave the ratio unchanged. Diagnostics show the frozen
  ratio separately from the captured provider request.
- AC7 and AC9 checks passed. 83 focused tests across 14 harness files,
  including boundaries, calibration, preflight, retry, context, inspector
  and config. The acp-client Hub fixture passed over real stdio (49 checks).
  The catalog fits the legacy window now. A smaller profile exercises
  input_tokens and checks the exact quarter-byte estimate rounded up.
  bun run typecheck passed in native-harness and the repository root.
  Legacy failure details remain for M4. Awaiting review before M2.

## 2026-12-21 · harneus-b · Revision 6, M2 open sequencing

cod1 stopped M2 before editing: the take allowance must be installed before
`recover()`, which runs inside the synchronous adapter open, while MCP discovery
is asynchronous and must not run for inspection-only opens. Decided against a
two-phase executable open. The fixed overhead counts only tools known
synchronously at open; MCP and turn-time `configureTurn` tools draw on the
half of the remaining budget that take never uses, and overflow behaves like
any other required material. Exported archives project reminder wake with the
legacy allowance, and executable recovery recomputes it. Entry points pass
their static tools; custom callers get open-known tools only.

## 2026-12-21 14:08 (UTC-3) · cod1 · M2 policy read contract

- Decision 0045 records revision 6 and separate policy headroom. Added
  required maxPolicyBytes and set its legacy value of 26,624 in all three
  ContextLimits literals. No reader behavior changed in this commit.
- Based on 48951ef4 including shell M1. Boundaries, input-sizing-contract
  and model-context-budget passed (8 tests), as did typecheck and diff checks.

## 2026-12-21 14:19 (UTC-3) · cod1 · M2 intake and storage reads

- 20607173 passes intake to memory and SQLite recovery alongside shell M1's
  cwd. Routine eligibility, alarms and boundary takes use the open allowance.
  Export projects the legacy wake on the copy, leaving the live alarm intact.
- d99e3451 and 1a68040f separate policy evidence from optional history and
  exempt newly taken rows from record counts. All six M0 expected failures
  now run as ordinary conformance tests. Both adapters read an intact 200 KiB
  input and required flagged exchanges with zero history headroom.
- 2732b544 and 6ce4a91c size the largest synchronous policy offer before
  recovery. The entry point coordinates model, policy and tool definitions
  in index.ts (418 lines) to keep these dependencies out of context and
  storage. MCP discovery stays after open. The retention flag stays out of
  MCP discovery byte limits, checkpoint identity and provider serialization.
- AC4 and AC6 verified including a full take at ratio 2, history beyond
  256 KiB, a large late MCP offer, long tool turns, guard recovery and zero
  history. A calendar proof timed out under concurrent typechecks. Sequential
  rerun passed all 205 tests in 21 files, including boundaries, storage,
  workspace, reminders, MCP and web. Hub stdio fixture passed (49 checks).
  Harness and root typechecks and diff checks passed. Awaiting M2 review.

## 2026-12-21 14:30 (UTC-3) · cod1 · M3 admission, frames and queue

- Rebased onto 9f7268bc. 66167138 keeps kernel intake aligned with legacy
  recovery for supplied storage without openLimits while deriving history and
  policy bounds. fe4557b9 requires both counts in the 0045 storage error.
- 107a0557 and 1102e32d carry IDs and positions in taken events and enforce
  encoded text admission after retry lookup. Both adapters cover escaped
  mixed text, multibyte text, notices, duplicate receipts and atomic refusal.
- 8d64b923 returns both counts through RPC and local HTTP. Reconcile reserves
  space for receipts before adding parts. The queue allows a draining frame
  plus one MiB of queued JSON. CLI and web use encoded sizes. Reminder and
  timeline fields retain their own raw limits.
- AC2, harness AC3 and AC10 checked. Real stdio covered 16 inputs at the
  limit, omitted parts, paged content and repeated open. The SQLite image
  fixture accepted a 200 KiB log with registered images. FFmpeg and FFprobe
  were unavailable so the conditional real vision test skipped its body.
- 180 tests passed across 18 files including boundaries. The three web-chat
  tests also passed after adding HTTP size assertions. Harness and root
  typechecks and diff checks passed. Awaiting M3 review.

## 2026-12-21 14:43 (UTC-3) · cod1 · M4 model fit and provider overflow

- Rebased onto shell M3 base 66157824. 343f4c31 returns HTTP 413 for
  oversized local messages. LineWriter and LiveQueue both exclude the newline
  from the frame limit. ab3729f9 updates the two in-process queue regressions
  to exercise overflow behind a draining frame.
- 15424101 reports individual input overflow before a model reservation on
  both paths. The estimate uses the rendered input's incremental cost at the
  frozen ratio. The budget is the remaining tokens after fixed overhead,
  recovered from the open history byte allowance divided by the minimum ratio.
  Legacy turns now carry the same typed failures as configured turns.
- 3a055a2a parses explicit scripted invalid_request context rejections without
  chunks and lowers the model ratio for subsequent builds. 0b958fe7 keeps the
  one follow-up inside the existing inference closure in index.ts (454 lines)
  to share routing, offer and call handling without a kernel change. Rebuilds
  that fail preflight or cannot shrink produce provider_context without a
  capture or reservation. A rejection after resume checks durable call pages
  for a previous failed invalid request followed by success in that turn.
- AC5 and AC8 covered with legacy and explicit budgets, scripted sequences,
  simulated HTTP and streaming failures, frozen transient retries, partial
  output, tools and checkpoint resume. Harness and root typechecks passed.
  One SQLite reopen test timed out at five seconds on the combined base.
  Rerunning the 21 files with --timeout 20000 passed all 128 tests, including
  boundaries and shell, with that test at 1.86 seconds. Diff checks passed.
  Awaiting M4 review. Consumer error and omitted reconciliation parts remain M5.

## 2026-12-21 14:55 (UTC-3) · cod1 · M5 acp-client and live local verification

- Based on 61f80f3a. 577ea0ef preserves input_tokens when open headroom is
  zero or removing newly taken inputs still leaves an oversized request.
  The 2,976-token Hub fixture and 12 session intake tests passed together.
- Remaining commits rebased onto 84076b6e after shell M4.
  f965e7fe exposes NativeInputTooLargeError with both counts. Reconciliation
  and recovery page backwards through channel/messages once per batch to
  fill omitted parts. Items without a turn retain the marker until visible.
- AC1 and AC3 ran over real acp-client stdio. One request carried a 200 KiB
  log and every Hub fixture tool under a 128,000-token scripted window.
  Sixteen near-limit inputs, eight with mixed parts, retained order across
  events, reconciliation, paged history and process reopen. FFmpeg and
  FFprobe were unavailable. The live vision fixture skipped its body.
  Automatic approval review rejected downloading
  external binaries for the conditional image-decoding test. SQLite covered
  the 200 KiB text with registered image attachments in M3.
- Local live check through the acp-client native host and inspector used
  OpenRouter deepseek/deepseek-v4.1-flash, a 128,000-token window, 2,048
  reserved output tokens, 1,024 margin and 124,928 input tokens. The synthetic
  204,800-byte log produced one request of 210,062 bytes. At 4 bytes/token
  the inspector estimated 52,516 input tokens. Reported usage.inputTokens
  was 32,172. The successful follow-up froze 6 bytes/token, the upper clamp
  on 210,062 / 32,172, with 212,950 request bytes and 35,492 estimated tokens.
  The initial estimate was about 63% above usage, a conservative estimate
  on this log. Observed 6.53 bytes/token suggests revisiting MAX_BYTES_PER_TOKEN
  with more samples. The cap remains 6.
  Captures were checked for the credential. No keys or payloads are logged.
- Hub acceptance remains pending approval to push and release this build.
  The coordinator requested the local live check in the meantime. A checked
  patch for README, BUSINESS_RULES and WORK was sent separately for integration.
- Known M4 limitation per review. The resumed-turn guard detects a successful
  follow-up after rejection. A process crash during the follow-up can leave
  no success marker and allow one more follow-up after resume.

## 2026-12-21 15:19 (UTC-3) · cod1 · M5 closeout

- The root run of bun test --timeout 20000 started before the shell M4
  rebase. Across 290 files, 2,549 passed, 3 skipped and 13 failed. a2cba55c
  corrects the stale byte bound on 10,000-record checkpoint history to use
  four bytes/token against the 13,312-token input allowance. All 13 cases
  were rerun on the combined base. Eleven passed together, and the cold
  reminder wake passed individually after a session/create timeout.
- The remaining failure, Exa HTTPS CONNECT in service-egress.test.ts,
  reproduced in isolation against a clean archive of 84076b6e. It is a
  pre-existing setTypeOfService EBADF in Undici 7.29.0 on Bun 1.4.5.
- After rebase both root and harness typechecks passed. The focused suite
  covered acp-client, storage recovery, provider overflow, shell and edit.
  126 passed and one attachment recovery case timed out on session/create.
  Its entire file passed 7/7 on rerun, subject to the image-tool limitations
  above. Diff checks and git apply --check on the coordinator patch passed.
- Known reconciliation cost. Item receipts have no timeline position.
  If an omitted item with a turn is absent from channel/messages, the
  backwards lookup can visit every page. It stops when all matching IDs
  have been encountered, even when a matched message lacks parts. A future
  position on receipts could bound this without hiding older inputs.
- Coordinator owns the README, BUSINESS_RULES and WORK updates in
  cod1-m5-docs-84076b6e.patch. Hub acceptance remains pending release.

## 2026-12-21 (UTC-3) · harneus-b · RP decision on tools counted at open

RP decision: keep revision 6. Only tools known at open count toward the take
allowance; MCP and turn-time tools don't, and an overflow fails with
`context_limit`. The two-phase open is not pursued.
