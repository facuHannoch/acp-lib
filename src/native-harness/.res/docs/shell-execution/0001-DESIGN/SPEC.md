# Shell execution

Date: 2026-11-22 · revised 2026-12-21

Status: Proposed. The first delivery includes the session workspace, foreground
execution, tracked background jobs, per-call timeouts, and the `edit` tool. See the
[implementation brief](IMPLEMENTATION-BRIEF.md) for the proposed code structure.

Revision 2 (2026-12-21) adds the [session workspace](#session-workspace), the
in-harness runner decision, the subprocess environment, workspace guidance for the
model, and the [edit tool](#edit-tool). It was prompted by the
[12-21 gaps report](../../todos/12-21-REPORT-native-harness-gaps.md), Gap 1.
Decisions are in the [log](LOG.md).

Revision 3 (2026-12-21) follows the [first review](reviews/0001-review.md). It
adds harness-owned [long output](#long-output), makes `shell` and `edit` ask by
default, replaces the environment allowlist with inheritance minus secrets,
narrows the outside-workspace check to `edit`, and adds the edit write rules.

Revision 4 (2026-12-21) follows the [second review](reviews/0002-review.md): a
16 KiB output view kept whole while latest, `read_tool_result` always allowed,
`pattern` defined, background-job contracts, the workspace set only by an
executable open, a config keep-list instead of host-passed variables, named
storage versions, and the handoff replaced by the [plan](PLAN.md).

## Session workspace

The workspace is the directory an Agent works in. It is the default `cwd` for
`shell` and the base for relative `edit` paths.

- **Supplied at open.** `session/create` and `session/open` take an optional `cwd`:
  an absolute path in the harness environment. ACP agents receive their directory
  the same way in ACP `session/new`.
- **Stored with the session.** Background jobs, reminders and recovered turns know
  the workspace before any later open.
- **Set by an executable open.** An executable `session/create` or `session/open`
  with `cwd` replaces the stored value, and one without `cwd` keeps it. A
  repeated open of an already-open session is a view only, as today
  (`server.ts:323-327`): a `cwd` that differs from the stored one is rejected
  with `invalid_state`. A new directory takes effect at the next executable open.
  A session moved to another machine rebinds its workspace that way. There is no
  way to clear a workspace in this delivery.
- **Not exported.** The workspace is machine-specific. Session export leaves it
  out, and an imported session has none until an open supplies one.
- **Hosts.** acp-client sends `conversationDefaults.cwd`, the value it already
  passes to ACP agents. The standalone CLI sends `--cwd` or its process
  directory on create, and on resume only when `--cwd` is given, so resuming from
  another directory doesn't silently move the workspace. The harness does not
  depend on acp-client for any of this.
- **No workspace, no tools.** Without a workspace, `shell` and `edit` are not
  offered. The harness never guesses a directory. Its own home holds session
  storage and is not a workspace.
- **Missing directory.** An open with a missing directory is accepted and the load
  view reports `available: false`. A `shell` or `edit` call is then rejected at
  dispatch with `workspace_unavailable` and no process starts.

### Workspace guidance for the model

When a workspace is set, the `shell` and `edit` tool descriptions give the
workspace path, say that `shell` runs commands there and `edit` changes files,
name the shell syntax, and point relative paths at the workspace. The system
prompt is unchanged, so it stays stable and cacheable. An agent with a workspace
must not need to guess whether it can see files.

### Workspace on the wire and in storage

- `cwd` is optional on `session/create` and `session/open`.
- The load view reports `workspace: { cwd, available }`, where `available` says
  whether the directory exists now. Without a workspace the field is absent.
- Storage keeps the workspace in its own table, layered like the web (physical
  format 10) and attachment (9) tables: physical format 11, keeping the prior
  logical format as its base (`engine.ts:236-245`). Sessions written by an older
  harness open with no workspace. An older harness refuses format 11 as it does
  any newer version. The archive version is unchanged because the workspace is
  not exported.

## Implementation handoff

The [plan](PLAN.md) replaces the earlier checkpoint list. It gives the
milestones, the files they touch, the review gates and the merge order with the
parallel input-sizing work. The implementer keeps the [log](LOG.md) with
completed milestones, commands and results, and gaps.

## Tool contract

Expose one optional `shell` tool for running commands directly in an Agent's
execution environment. The initial runner executes Bash on Linux. The tool
description tells the model which shell syntax is available.

```json
{
  "command": "git branch --show-current",
  "cwd": "/dir3/d",
  "timeoutMs": 120000,
  "background": false
}
```

`command` is a non-empty shell command string. An omitted `cwd` uses the
[session workspace](#session-workspace). An explicit `cwd` is either an absolute
path in the runner's environment or a path relative to the workspace. A `cd`
affects that invocation and its children. Later calls and other channels keep
their own directories.

`background` defaults to false. `timeoutMs`, when supplied, is a positive
integer in milliseconds and measures execution after launch. Foreground
calls default to two minutes. Background calls without an explicit timeout
run under the execution lifetime. The runner enforces deployment limits in
both modes.

Foreground results carry exit status, bounded stdout and stderr previews, and
clipping information. A nonzero exit status is a command outcome with its
available output. A failure to start, deadline expiry, or interruption uses
the existing execution outcome conventions. Budget the complete serialized
result in UTF-8, including escaping and result metadata.

Output larger than the inline view is handled as described in
[long output](#long-output).

## Long output

The harness stores what it produces. Long shell output never depends on
acp-client or a host callback. This follows OpenCode, Claude Code and Pi: the
full output goes to a file, the model sees a bounded view, and it reads the rest
through a tool that needs no approval. This decision may be revisited.

- **Bounded view.** The complete serialized result stays within the inline
  result limit of 16 KiB (`TOOL_LIMITS.inlineBytes`). When stdout and stderr
  don't fit, the result shows the head and the tail of each stream and says how
  much was omitted. Exit status and metadata are always present.
- **Kept whole while latest.** `shell` and `read_tool_result` set
  `keepLatestWhole` (defined in the
  [input sizing amendment](../../bounded-context/0003-AMENDMENT-input-and-sizing/SPEC.md)),
  so their latest result reaches the model uncut. Older results are shortened
  like other tool results.
- **Harness result store.** The complete output is written to a file under the
  harness home, scoped to the session and channel, and gets a result ID. The
  store is local to the harness and survives a harness restart until it expires.
  `ResultReference` gains a producer marker (`source: "harness" | "host"`) and
  allows durable results that still expire (`contracts/tools.ts:59-62`).
- **Reading it back.** `read_tool_result` routes by the producer marker: the
  harness store, or the host executor for host function results. It keeps the
  existing `offset` and `length` arguments and channel scoping.
- **`pattern`.** An optional literal string, with optional `ignore_case`. The
  read returns matching lines with their 1-based line numbers, up to the per-read
  size. `offset` is then a line number to resume from, and the result gives
  `next_offset` when more matches remain. Regular expressions are not supported.
- **Always allowed.** `read_tool_result` only reads the calling channel's own
  results, so it is exempt from policy: no approval, and the fallback can't hide
  it. This amends 0016.
- **Path for shell users.** When the session has `shell`, the result also gives
  the file path so the model can use `grep`, `jq` or `tail`. Those reads are
  ordinary `shell` calls under the shell's policy. The path is not
  channel-scoped: any channel with `shell` can read any file the harness user
  can, including another channel's output.
- **Expiry.** Stored output is deleted after the retention period in business
  rules. A read after expiry returns `result_expired`; the original tool outcome
  is unchanged.

`read_tool_result` is offered and dispatched whenever `shell` or a host catalog
is offered, so the offered list stays stable within a session. Today both depend
on a catalog (`index.ts:141-153`). `shell`, `edit`, `shell_job` and
`read_tool_result` are reserved names that catalog tools can't use
(`index.ts:110`).

## Permission and dispatch

Reuse the shared policy, approval, dispatch, and result lifecycle. Use the
[web tools](../../web-tools/0001-DESIGN/SPEC.md) as a reference for checked
registration. Validate availability and the resolved arguments before approval.
Pair unavailable or malformed calls with a rejection before prompting or
starting a process. Shell approvals include `command`, `cwd`, `background`
and the effective `timeoutMs` (null for no per-call deadline). Edit approvals
include `outsideWorkspace` and `diff` (at most 16 KiB, marked when cut).
If approval is required, show the exact command and working
directory. Recheck availability at dispatch, execute the approved arguments,
and record the call and paired outcome through the existing tool lifecycle.
Command-specific rules such as matching a Git subcommand can be added to the
permission layer later. The initial policy applies to `shell` and `edit` as tools.

**Ask by default.** `shell` and `edit` default to `ask`, as in Claude Code and
Codex. A policy allows or denies them by naming them. The policy `fallback`
does not apply to them. Both allow and deny fallbacks, including legacy allow,
offer them with approval. Only an explicit deny in `tools.shell` or `tools.edit`
hides the corresponding tool. Only an explicit allow skips its default prompt.
This mirrors the existing rule that MCP needs an explicit decision.
`outsideWorkspace` is part of the policy fingerprint (`resolve.ts:30-37`).

**Outside the workspace.** Paths there are allowed, not blocked. An `edit` whose
resolved path is outside the workspace is checked against a typed policy field,
`outsideWorkspace: "allow" | "ask" | "deny"`, which defaults to `ask`. The
stricter of it and the `edit` decision applies, with one approval. The prompt
and the result say the target is outside the workspace. Symlinks are resolved
before the check. `shell` commands are not path-checked: a command can `cd` or
name any path, and only a sandbox can enforce that. OpenCode's
`external_directory` is the closest reference; its current default is allow.

## Runner and execution environment

The runner implements process execution behind the [architecture's execution
port](../../../../ARCHITECTURE.md). It receives the validated command, working
directory, effective timeout, mode, invocation identity, and cancellation
signal. It starts the shell,
captures output, and tracks the process and its children through exit or
termination. The harness owns tool admission, turn state, and recording the
paired result. Keep the schema, validation, defaults, result formatting,
runner adapter, and job operations in the shell capability. Integrate any
shared resource lifecycle hooks independently of tool names.

**The harness owns the runner.** The harness must work without acp-client. The
first runner spawns Bash in the harness's own environment. It does not use
acp-client's `terminal/*` or `fs/*` support or host function callbacks.
A runner for a different environment can be added later behind the same contract.

**Subprocess environment.** Commands inherit the harness process environment,
so proxies, toolchains and version managers work. Before spawning, the runner
removes the credentials the harness itself uses (every variable named as a
credential reference in managed config) and any variable whose name contains
`KEY`, `SECRET`, `TOKEN` or `PASSWORD`. Agent config can name variables to keep
despite the filter, `shell.keepEnv: ["GH_TOKEN", "NPM_TOKEN"]`; only names are
configured and the values come from the harness environment. Harness credential
references can't be kept. Codex's config include and exclude lists work the
same way. A test verifies that `env` inside a command shows no provider
key.

The runner inherits Git's `GIT_CONFIG_COUNT` and indexed
`GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` pairs as a group. The indexed key
names are exempt from the name filter. If the group is incomplete or any
required member is a harness credential reference, the runner drops the group.

**Boundary.** Commands run as the harness's user, as in OpenCode, Pi and Hermes.
Approval is the safety mechanism, not isolation: an approved command can reach
anything that user can. Deployments that need isolation run the harness inside
a container, or later use a sandboxed runner behind the same contract. The model
chooses the command and directory. Deployment owns the target and its access.

**Execution port.** One port serves both tools: `run` for commands, and file
operations `read`, `writeAtomic` and `realpath` for `edit`. A sandboxed runner can
later replace both by implementing the same port.

The [attachment tools](../../tools-and-callbacks/0003-DESIGN-attachment-tools/SPEC.md)
copy inputs into this same runner environment and publish outputs from it. Their
source and destination paths go through the same `outsideWorkspace` check as
`edit`.

## Foreground execution

Foreground is the default. The calling turn waits for the tool outcome before
its next inference. Other channels can continue. Follow the existing
[tool execution and deadline rules](../../tools-and-callbacks/0001-DESIGN/SPEC.md),
including configurable deadlines and suspension behavior.

The runner owns process and output cleanup through settlement. On normal shell
exit, capture its status, terminate managed children left running, and drain
the output pipes within bounds. On timeout or interruption, request termination
and escalate after a bounded grace period. Report whether termination was
confirmed or remains uncertain. A process group can cover ordinary foreground
commands. A deployment that promises cleanup of detached children needs
runtime-managed process containment. Report the outcome as uncertain when a
crash prevents confirmation. Recovery keeps the original invocation identity
and does not launch the command again.

## Background execution

With `background: true`, `shell` returns a job ID after successful launch.
The turn can continue and finish while the runner manages the job and its
output. A tracked job is created through this option. A trailing `&` has
ordinary shell semantics.

Each job belongs to its originating channel. The runner must support checking
status, reading bounded output, and cancelling by ID. Record the job's terminal
outcome before sending a completion notice with its ID, outcome, and output
reference when available. Use the existing channel notice path. The notice
can start an idle channel or reach a running turn at its next inference
boundary, subject to channel and session admission. Retrying notice delivery
uses a stable identity and never launches the command again.

Channel suspension interrupts every live background job owned by that channel.
Once suspension starts, fence new launches and cancel jobs already launched,
including their child processes. A launch racing with suspension is either
rejected or tracked and included in cancellation. The runner handles this by
channel even when the launching turn has ended. Use the same cancellation path
as for an interrupted foreground command. A successful suspension acknowledgment
requires confirmed job termination. If confirmation misses the control deadline,
report suspension as pending and keep the channel fenced. Other channels can
continue. Preserve an outcome already recorded before cancellation. Keep
undelivered notices pending until the channel can accept them again. Resume
makes those notices eligible for delivery and leaves cancelled jobs terminal.

**Job contracts.**

- **Records.** Jobs are recorded in harness storage (in the workspace table's
  format) with ID, owner channel, launching turn and call, command, directory,
  state, outcome and output result ID. A job record is written before launch.
- **Tool.** One tool, `shell_job({ id, action: "status" | "output" | "cancel" })`,
  offered with `shell`. It only acts on the calling channel's jobs, so it is
  exempt from policy like `read_tool_result`. Output goes to the harness result
  store and is read with `read_tool_result`.
- **Completion notice.** Delivered through the external notice path, which
  already has a stable item ID (`contracts/agent.ts`): `itemId` is `job:<id>`, so
  a retried delivery is idempotent. `policyNames` are those of the launching
  turn. `ChannelNotice` is unchanged.
- **Lifecycle hooks.** Generic resource hooks for channel suspension and
  deletion, session stop and process replacement, so the kernel and storage
  don't know about jobs. Channel deletion cancels the channel's jobs.
- **Restart.** Running jobs don't survive a harness restart. On open, a job left
  running is marked `uncertain` with any output captured, and a completion
  notice says so.

The implementation documents how channel deletion and session-wide lifecycle
operations affect jobs, following these rules. After a failure, report
uncertainty when the outcome cannot be established. Preserve the original
job identity and never relaunch a command to recover its result.

### Lifecycle in the native harness

A session owns its background jobs across turn completion and consumer
disconnect. A conditional idle stop reports busy while a job is active.
Explicit stop and process replacement fence launches immediately, cancel
all live jobs, and wait for cleanup before releasing storage. An abrupt loss
of the owning process closes a private pipe to a watcher that terminates the
owned process group for foreground and background calls. Unfinished records on reopen remain uncertain.

Channel retirement cancels that channel's jobs after the retirement commits.
Terminal records remain local to the session. A retired channel receives no
further notices. A suspended channel or session retains undelivered notices.
Resume retries them with the original item IDs and never restarts commands.
Control requests wait for cleanup confirmation. If the client deadline
expires first, status shows `suspending` until confirmation or owner shutdown.

## Edit tool

`edit` changes files by exact-string replacement. Pi, OpenCode and Claude Code use
this approach. Codex's patch format works reliably mainly with OpenAI models, and
the harness runs many providers. `read`, `write`, `list` and `grep` are not offered:
the model reads and searches through `shell`, as it does in Codex. Revisit them if
agents without a shell need to inspect files.

```json
{
  "path": "src/index.ts",
  "edits": [{ "old": "const a = 1;", "new": "const a = 2;", "replaceAll": false }]
}
```

- `path` is relative to the workspace or absolute. The edit runs in the same
  environment as `shell`, through the same runner.
- Each `old` must match exactly once unless `replaceAll` is true. Edits apply in
  order to the result of the previous edit.
- When there is no exact match, accept a unique match that differs only in trailing
  whitespace or line indentation, and say so in the result. Otherwise fail with
  `not_found`, or with `ambiguous` and the match count.
- The call is atomic. All edits apply or none do, and an error identifies the
  failing edit by index. The file is written once, preserving its line endings and
  mode.
- An empty `old` on a missing file creates it, along with any missing parent
  directories. An empty `old` on an existing file is `invalid_arguments`. Deleting
  and moving files go through `shell`.
- Binary files and files over a size limit set in business rules are rejected
  with a typed error.
- The result carries a short unified diff, bounded like other tool results. If
  approval is required, the prompt shows the same diff.
- After approval the harness reads the file again and repeats the match. If any
  edit no longer applies, the call fails with `stale` and nothing is written; the
  model reads the file and retries.
- Writes go to a temporary file in the same directory, are flushed, and replace
  the original by rename. Edits to the same resolved path run one at a time
  across channels.
- The path is resolved through symlinks before the outside-workspace check and
  the write.

## Acceptance

1. Run commands in two different directories from concurrent channels. Show
   that changing directories within one shell has no effect on another call.
2. Show that denied, unavailable, and malformed calls start no process. Verify
   that unavailable and malformed calls produce a paired rejection without an
   approval prompt, and that approval shows the exact command and directory.
3. Verify stdout, stderr, exit status, bounded output, and per-call timeouts and interruption for commands with child processes.
   Test Bash exiting while a child still holds an
   output pipe open.
4. Show that the original turn ends while the
   job runs, then observe completion waking an unattached idle channel and
   steering an active channel. Verify `shell_job` status, output and
   cancellation, that another channel can't use the job ID, and retry of a lost
   completion receipt without another launch. After a harness restart, a job
   that was running is reported `uncertain`.
5. Let the launching turn finish, then suspend its idle channel while both
   channels have jobs. Verify that suspension acknowledges confirmed termination
   of its job and the other job continues. Check the launch race, pending status
   if confirmation misses the deadline, notice delivery after resume, and that
   the interrupted job runs only once.
6. **Workspace.** Create a session with `cwd`, then verify:
   - an omitted `cwd` runs there, and a relative `cwd` resolves against it;
   - an executable reopen with a different `cwd` rebinds it and the load view
     reports it; a repeated view open with a different `cwd` is `invalid_state`;
   - export leaves the workspace out; CLI resume without `--cwd` keeps it;
   - a session without a workspace offers neither `shell` nor `edit`;
   - a missing directory shows `available: false` and the call fails with
     `workspace_unavailable` before any process starts.
7. **Environment.** With a provider key and a `*_TOKEN` variable in the harness
   environment, `env` inside a command shows neither. `PATH`, ordinary inherited
   variables and a `GH_TOKEN` named in `shell.keepEnv` are present.
8. **Edit.**
   - Covers exact, `replaceAll`, whitespace-tolerant, `not_found` and `ambiguous`
     replacements.
   - An atomic failure leaves the file unchanged.
   - Covers creating a new file, CRLF and mode preservation, and binary rejection.
   - The diff appears in the result and in the approval prompt.
   - A file changed between approval and apply fails with `stale` and is not
     written. Two channels editing one file serialize.
9. **Permissions.** With a legacy allow-all config, `shell` and `edit` ask. An
   `edit` target outside the workspace, including through a symlink, asks by
   default and is allowed or denied when `outsideWorkspace` says so. A
   scripted scenario reproduces the glasses-transport-f request ("check
   ./agents-even"): the request offers `shell` with the workspace path in its
   description, and the scripted `shell` call lists the directory.
10. **Long output.** A command printing more than the view limits returns head,
    tail and a result ID. With no host connected, `read_tool_result` reads it by
    offset and by `pattern` without approval, even with a deny fallback. The
    latest result reaches the model uncut. Another channel gets
    `result_forbidden`. After expiry the read returns `result_expired`. With a
    workspace, the result also gives the file path.
