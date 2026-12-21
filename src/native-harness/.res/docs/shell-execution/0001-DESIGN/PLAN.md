# Shell execution · implementation plan

Date: 2026-12-21

Status: Proposed. [Spec](SPEC.md), revision 3.

Branch `aiagent/harneus-b-shell` from the approved spec commit, in its own
worktree. Each milestone ends with focused tests, `bun run typecheck`, an entry in
the [log](LOG.md) and a review before the next one starts. Contract changes land
first and separately (AGENTS.md). Paths are relative to `src/native-harness/`.
This plan replaces the checkpoint list in the spec's "Implementation handoff"
section and the scope of [IMPLEMENTATION-BRIEF.md](IMPLEMENTATION-BRIEF.md).

## M0 · Freeze the contract

The open review items were settled by the RP on 2026-12-21 (see the
[log](LOG.md)); the spec has the answers. M0 turns them into decision records,
contracts only:

- workspace, execution port (`run`, `read`, `writeAtomic`, `realpath`) and the
  storage version bump (new);
- `shell` and `edit` default to ask and ignore the fallback, `outsideWorkspace`
  for `edit` and attachment tools, approval request fields (amends 0016);
- harness result store and `read_tool_result` with `pattern`, offered with
  `shell` (amends 0021).

Reserved decision numbers: 0046–0048. Update the spec handoff section and the
implementation brief to this plan.
**Review gate:** decisions and contract diff.

## M1 · Session workspace

- Protocol and storage: accept, store and report `cwd`; the latest open wins
  from the next model call; typed error for a missing directory
  (`interfaces/protocol/server.ts`, `state/storage/`).
- CLI `--cwd` (`interfaces/cli/`).
- acp-client: send `conversationDefaults.cwd` when it creates or opens a native
  session (`src/agent.ts:175`, `src/native/`).
- Tests: AC6 apart from the tool parts, storage migration.

## M2 · Harness result store

Independent of the shell; testable with a fixture tool.

- File store under the harness home, scoped to session and channel, with
  expiry (`state/` or `capabilities/tools/runtime/`).
- `readResult` reads the harness store first and the host executor for host
  functions; `pattern` returns matching lines with numbers
  (`capabilities/tools/runtime/functions.ts`).
- Offer `read_tool_result` with `shell` or a catalog (`src/index.ts` `offer`).
- Tests: AC10 without the shell, expiry and channel scoping.

## M3 · Foreground shell

- Runner in `runtime/execution/`: spawn Bash in the workspace, process group,
  timeout and interruption cleanup, environment inherited minus credentials and
  secret-looking names.
- Tool in `capabilities/tools/shell/`: schema, validation, head-and-tail view,
  full output into the M2 store, path in the result.
- Policy in `governance/policy/resolve.ts`: default ask, fallback ignored.
- Spec handoff checkpoints 1 and 2. Tests: AC1–AC3, AC7, AC10.

## M4 · Edit tool

- `capabilities/tools/edit/`: exact and whitespace-tolerant matching, atomic
  all-or-nothing, temp file and rename, per-path lock, symlink resolution,
  re-match after approval (`stale`), diff in result and approval.
- `outsideWorkspace` in the policy and the approval prompt.
- Tests: AC8, AC9.

## M5 · Background jobs

- Spec handoff checkpoints 3 and 4: job ownership by channel, inspection,
  cancellation, completion notices with stable identity, suspension and runner
  replacement.
- Tests: AC4, AC5.

## M6 · Integration and end to end

- Real stdio from acp-client (`test/native/`): workspace from
  `conversationDefaults.cwd`, an approval for `shell`, an `edit` outside the
  workspace, long output read back with no host executor.
- Scripted scenario for glasses-transport-f ("check ./agents-even").
- Live run in the Hub: a native agent with a real model works in a checked-out
  repository, reads, edits and runs tests, with approvals going through the Hub.
- Update BUSINESS_RULES from Proposed to shipped, the README and WORK.md.
