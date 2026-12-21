# Shell execution · implementation plan

Date: 2026-12-21

Status: Proposed. [Spec](SPEC.md), revision 4. Implementer: cod2.

Branch `aiagent/harneus-b-shell` from the approved spec commit, in its own
worktree. Each milestone ends with focused tests, `bun run typecheck`, an entry in
the [log](LOG.md) and a review before the next one starts. Contract changes land
first and separately (AGENTS.md). Paths are relative to `src/native-harness/`.
The [implementation brief](IMPLEMENTATION-BRIEF.md) gives the code shape.
The input-sizing work (cod1) runs in parallel; see the merge order in M0.

## M0 · Freeze the contract

The open review items were settled by the RP on 2026-12-21 (see the
[log](LOG.md)); the spec has the answers. M0 turns them into decision records,
contracts only. Reserved decision numbers: 0046–0048.

- **Workspace and execution (new):** `cwd` on create and open, the load view
  field, `workspace_unavailable`, storage format 11, the execution port (`run`,
  `read`, `writeAtomic`, `realpath`), `shell.keepEnv` in agent config.
- **Policy (amends 0016):** `shell` and `edit` default to ask and ignore the
  fallback; `read_tool_result` and `shell_job` are exempt; `outsideWorkspace` for
  `edit` and attachment tools, in the policy fingerprint; approval request fields;
  reserved names.
- **Results and jobs (amends 0021):** `ResultReference.source` and durable
  expiring results; `read_tool_result` routing, `pattern`, offered with `shell`;
  job records, `shell_job`, completion through external notices with
  `itemId: job:<id>`, generic lifecycle hooks.

`keepLatestWhole` is defined in the input-sizing M0; shell only sets it.

**Merge order.** The input-sizing M0 lands on `aiagent/harneus-b` first; this M0
rebases on it, and both M1s start from the combined base. In files both plans
touch, cod1 merges first in each milestone and cod2 rebases. BUSINESS_RULES,
README and WORK.md are edited only by harneus-b.

**Review gate:** decisions and contract diff.

## M1 · Session workspace

- Storage: workspace table and format 11, older sessions open without one, export
  leaves it out (`state/storage/`).
- Protocol: accept `cwd` on executable create and open, `invalid_state` for a
  different `cwd` on a view open, `workspace: { cwd, available }` in the load view
  (`interfaces/protocol/server.ts`). Separate commit from storage.
- CLI `--cwd`, sent on resume only when given (`interfaces/cli/`).
- `shell.keepEnv` config parsing (`util/config.ts`).
- acp-client: send `conversationDefaults.cwd` when it creates or opens a native
  session (`src/agent.ts:175`, `src/native/`).
- Tests: AC6 apart from the tool parts, storage format upgrade.

## M2 · Harness result store

Independent of the shell; testable with a fixture tool.

- File store under the harness home, scoped to session and channel, with
  expiry (`state/` or `capabilities/tools/runtime/`).
- `readResult` routes by `ResultReference.source`; `pattern` as specified
  (`capabilities/tools/runtime/functions.ts`).
- Offer and dispatch `read_tool_result` with `shell` or a catalog, exempt from
  policy (`src/index.ts` `offer` and dispatch, `governance/policy/resolve.ts`).
- Set `keepLatestWhole` on `read_tool_result`.
- Tests: AC10 without the shell, expiry and channel scoping.

## M3 · Foreground shell

- Runner in `runtime/execution/`: spawn Bash in the workspace, process group,
  timeout and interruption cleanup, environment inherited minus credentials and
  secret-looking names.
- Tool in `capabilities/tools/shell/`: schema, validation, head-and-tail view,
  full output into the M2 store, path in the result.
- Policy in `governance/policy/resolve.ts`: default ask, fallback ignored.
- Separate commits for runner, tool and policy (one area each, AGENTS.md).
- Tests: AC1–AC3, AC6 tool parts, AC7, AC10, and a child process that holds an
  output pipe after Bash exits.

## M4 · Edit tool

- `capabilities/tools/edit/`: exact and whitespace-tolerant matching, atomic
  all-or-nothing, temp file and rename, per-path lock, symlink resolution,
  re-match after approval (`stale`), diff in result and approval.
- `outsideWorkspace` in the policy and the approval prompt.
- Tests: AC8, AC9.

## M5 · Background jobs

- Job records, `shell_job`, completion notices through the external notice path,
  generic lifecycle hooks for suspension, deletion, stop and replacement,
  `uncertain` after restart.
- Tests: AC4, AC5.

## M6 · Integration and end to end

- Real stdio from acp-client (`test/native/`): workspace from
  `conversationDefaults.cwd`, an approval for `shell`, an `edit` outside the
  workspace, long output read back with no host executor.
- Scripted scenario for glasses-transport-f ("check ./agents-even").
- Live run in the Hub: a native agent with a real model works in a checked-out
  repository, reads, edits and runs tests, with approvals going through the Hub.
- Update BUSINESS_RULES from Proposed to shipped, the README and WORK.md.
