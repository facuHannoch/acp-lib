# Review 0002 · input sizing revision 4, shell revision 3, both plans

Date: 2026-12-21. Independent reviewer (subagent of harneus-b), read-only, at
`0250e2cd`. Covers both work items; the same file is in
[input sizing reviews](../../../bounded-context/0003-AMENDMENT-input-and-sizing/reviews/0002-review.md).
Spot-checked by harneus-b: X-B1 (`session.ts:55-56`), S-M1 (`attachments.ts:32`),
H-M2 (`index.ts:143`), H-M4 (`server.ts:323-327`).

## Cross-spec

- **X-B1** Tool results over 2048 bytes are cut to 2 KiB unless required or
  timeline results (`capabilities/context/session.ts:55-56`). Only the latest
  web/MCP exchange is required (`state/storage/inference.ts:73-90`). The shell
  head-and-tail view and each `read_tool_result` page lose their tail. Make the
  latest shell/`read_tool_result` exchange required; assign the change to one plan.
- **X-M1** Both plans edit `src/index.ts`, `interfaces/protocol/server.ts`,
  `state/storage/engine.ts`, `contracts/config-permissions.ts`, `util/config.ts`,
  `test/conformance/storage.ts`, BUSINESS_RULES, README, WORK.md and acp-client
  `src/native/`. Land both M0 contract diffs on one shared base first; give shared
  files one owner or a merge order.

## 0003 Input and sizing

- **S-M1** Mixed-part inputs stay at 8 KiB (`contracts/attachments.ts:32`,
  `util/attachment-input.ts:33`, decision 0033:37). AC3 can't exist today. Amend
  0033 or rewrite §1 and AC3.
- **S-M2** The take allowance is frozen at 4 bytes/token, but calibration can drop
  the ratio to 2; a full take plus overhead then overflows with `required`. Size
  at ratio 2 or recompute.
- **S-M3** "Tool offer at open" is undefined; the offer is built per inference
  (`index.ts:135-146`).
- **S-M4** `routineHeldChannels` runs in `refreshReminderWake` and `recover()` at
  storage open (`engine.ts:257-260, 322, 360, 400`), the routine-fire check at
  `engine.ts:869`, plus `reminder-archive.ts:103`; the kernel gets static
  `CONTEXT_LIMITS` (`index.ts:285`). Add a storage open option carrying the
  allowance in M0.
- **S-M5** `channel/reconcile` returns up to 100 items and throws `transfer_limit`
  over ~1 MiB (`interfaces/protocol/operator.ts:64, 69, 76`). Page it or mark
  oversized items omitted like history pages (:111-115).
- **S-M6** Existing `ContextLimitFailure` is `required_storage | provider_context |
  input_tokens | request_bytes` and the parser checks `chat-completions-utf8-v1`
  (`contracts/context.ts:68-88`). List the surviving variants, `input` fields and
  parser compatibility.
- **S-M7** Open-turn rows are optional and trimmable today (`inference.ts:96-113`).
  Making them required means a long turn can only fail. List required rows and
  whether the 64-record cap applies.
- **S-M8** PLAN M4 changes `contracts/scenario.ts`, not in M0.
- Minor: PLAN M3 commit 1 touches kernel and storage; the overflow follow-up lives
  in the infer closure `index.ts:244-283`, not the runner; "context tokens" in §7
  undefined; legacy path emits no detail today (`session.ts:36, 66`); take
  measures raw UTF-8 vs admission JSON-encoded; `maxReadBytes` fixed at ratio 4;
  mixed text is stored joined with `"\n"` (`engine.ts:529`).

## Shell execution

- **H-M1** BUSINESS_RULES says ~50 KB view "within the inline limit", which is
  16,384 bytes (`contracts/tools.ts:122`, `functions.ts:6`). Pick one.
- **H-M2** `read_tool_result` goes through `toolDecision` and the fallback
  (`resolve.ts:23`, `index.ts:143, 171`); "no approval" needs an exemption, and
  dispatch `reader = !!catalog` (`index.ts:153`) must change.
- **H-M3** Background jobs lack contracts: `ChannelNotice` has no item ID
  (`contracts/agent.ts:13-19`), `ExternalNotice` needs `policyNames`, job records,
  lifecycle hooks and job tool names. Add to M0.
- **H-M4** A repeat `session/open` on an open session is a view only and rejects
  runtime material (`server.ts:323-327`). Define a repeat open with a different
  `cwd`, clearing, and export/import.
- **H-M5** Host-supplied command variables have no field, storage rule or
  milestone, but AC7 tests them.
- Minor: name the target storage and archive versions (`engine.ts:236-245`,
  `archive.ts:91`); `ResultReference` expiry and producer marker
  (`contracts/tools.ts:59-62`) belong in M0; define `pattern`; the file path
  bypasses channel scoping, state it; add `shell`/`edit` to reserved names
  (`index.ts:110`); `outsideWorkspace` in `policyFingerprint` (`resolve.ts:30-37`);
  fix the handoff section and brief before handoff; missing directory is a
  dispatch error, not protocol; AC6 tool parts have no milestone; AC9 "no web
  calls" can't fail; `start --resume` from another directory rebinds silently;
  split PLAN M3 commits per extension point.
