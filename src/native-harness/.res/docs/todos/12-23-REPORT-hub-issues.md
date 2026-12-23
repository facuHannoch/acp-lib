# Hub issues found by Native Harness Labs (2026-12-23)

Prepared by harneus-b for the Hub owners. These issues live in the Hub repo
(`agents`), not in acp-client or the native harness. None of them blocks current
work. The evidence comes from labs cycles 001–005. The Hub was on port 3404, `agents` build
`4360e7f6`, with acp-client 0.13.16-e-alpha.1 and native harness `7e6c7c39`.
Digests are in `native-harness-labs/cycles/00N/DIGEST.md`.

## 1. A failed queued message is never reported to its sender (labs F11)

**Seen.** In cycle 004 case 011 (`nat-t2-h`, session `ags-26672f2d`), native
turns 9 and 10 failed because a model reply hit the output limit. Hub
`chat_queue_items` 6402c116 and ee9b82f7 were marked failed at 20:45:15 UTC with
`AgentSessionOperationError: native turn 9 failed: output_limit`. The sender, a
driver agent, got no message and kept waiting. This happened twice, so no work was
saved.

**Library side.** acp-client rejects the prompt with a typed error
(`NativeTurnError`, outcome `failed`, message `native turn N failed: output_limit`),
and metering records `outcome: "error"` for the operation. The Hub receives the
error; it just doesn't pass it on. A separate acp-client change will also write a
conversation error record for failed turns.

**Requested Hub behavior.**
- When a queued item for an agent fails, send the sender a notice. Include the
  target, the queue item, a short reason (for example `output_limit`,
  `context_limit`, `provider_failure`, `interrupted`), and whether a retry is safe.
- Use the sender's normal delivery path (inbox), and never resend the original
  message automatically.
- If several items fail in the same turn, send one notice that lists them all.
- Keep diagnostics to names and codes; never include prompt text or environment
  values.

**Acceptance.** Make a native target fail a turn on purpose (a scripted
`output_limit`). The sender receives exactly one notice naming the item and the
reason. Nothing is resent, and the queue item stays failed.

## 2. False withdrawal causes a message to be resent (Hub side of labs F02)

**Seen.** In cycle 002 case 006 (harness `762f98b8`), a stale "resume" input
reached the model again after the target had already handled it. Read-only analysis
(cod1) found:
- in four queue items, the first dispatch had no operation ID;
- the Hub marked each "withdrawn before delivery" about 2–4 s after the harness had
  already taken the input;
- the Hub then sent the same queue item again with a fresh client ID.

So the replay came from the Hub, not from a client retry. In one case the Hub also
recorded the prompt ID as the operation ID, instead of the native turn ID.

**Status.** It didn't recur in cycle 003, where both inputs were linked to native
turn 13 within about 250 ms. acp-client now announces `message_delivered` with
the native turn ID and `via: "backend_take"`. The Hub logic that caused it is still
there:
- it infers a withdrawal when no operation ID was reported;
- its leader check assumes `turnId === ownId`, so a waiting steer that later heads
  a new native turn is treated as a non-leader.

**Proposed fix (cod1).**
- Capture the handle ID on every dispatch, and buffer events until the handle
  exists.
- Match `turn_started` to the dispatch through `cause.messageIds`, and
  `message_delivered` through its message IDs and real turn ID.
- Treat `via: "backend_take"` as delivered.
- Mark an item withdrawn only on a confirmed withdrawal. With neither a delivery
  nor a withdrawal, mark it uncertain and never resend.

**Acceptance (five regression cases).**
1. An event arrives before the handle exists.
2. A steer is taken by the backend into a running native turn.
3. A waiting steer heads the next native turn.
4. A withdrawal is confirmed.
5. No evidence arrives either way, so the item is uncertain and not resent.

## 3. Deployment hygiene (no code change)

- **Old Hub processes.** PIDs 587118 (port 3405) and 2325728 (port 3409) still run
  an old, since-deleted `agents` binary.
- **Stale acp-client in the main checkout.** The main `agents` checkout
  (`~/q/apps/libs/agents`) still has acp-client 0.13.14e-alpha.2 in
  `node_modules`, while `package.json` pins 0.13.16. A build from that checkout
  bundled the old client, and cycle 002 ran on it by mistake. Reinstall before the
  next build, and check the bundle for `message_boundary` and `backend_take`.

## Related, not yet a Hub request

Native agents currently announce no ACP config options, so the Hub's runtime
controls are empty for them. acp-client and the harness will add this first (labs
F14, reasoning effort). The Hub's existing per-session controls
(`identityRuntimeProjection`) should then show the options with no Hub change.
Showing options before a native agent starts is a later optimization.
