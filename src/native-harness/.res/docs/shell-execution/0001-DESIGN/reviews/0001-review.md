# Review 0001 · revision 2

Date: 2026-12-21. Independent reviewer (subagent of harneus-b), read-only, against the code
at `f6e91582`. Owner decisions in LOG.md were not reopened. Spot-checked by harneus-b:
B1 (`runtime/functions.ts:118-121`, `index.ts:141-143`), B2 (`cli/serve.ts:10` default
`~/.harness`), B3 (`governance/policy/resolve.ts:23`).

## Blockers
- **B1** `read_tool_result` always reads through the host `FunctionExecutor`, and is
  offered only with a host catalog. Retained shell output would need acp-client, which
  contradicts self-sufficiency. Add a harness-local result source, offer the read tool
  whenever shell is offered, and route reads by producer. Amend decisions 0021 and 0042.
- **B2** Env filtering is hygiene, not a boundary. A same-user child can read
  `/proc/$PPID/environ`, the harness home (`~/.harness`, SQLite, config) and `agent.sock`.
  State that the in-process runner is for trusted deployments only. Acceptance 3 needs a
  separate UID or container. Reword acceptance 7 as hygiene.
- **B3** `toolDecision` uses `policy.fallback` for unnamed tools, and legacy and CLI
  configs fall back to `allow`. Every such agent would get unapproved shell and edit as
  soon as a `cwd` is sent. Require explicit enablement, as MCP (`mcp: "allow"`) and web
  tools (config) do.

## Major
- **M1** `outside_workspace` does not fit `ToolPolicy { fallback, mcp?, tools }`. As a
  tool key it would resolve to the fallback, not `ask`. Add a typed field, for example
  `outsideWorkspace?`, defaulting to ask. Combine it most-restrictive with one approval,
  include it in the fingerprint, and amend 0016.
- **M2** `ApprovalRequest` has only `tool` and `arguments`. The resolved directory, the
  outside marker and the edit diff need fields and a decision record, bounded to fit a frame.
- **M3** An approved edit diff can go stale before it is applied. Keep a hash taken at
  approval, compare it at dispatch, and fail with `file_changed`.
- **M4** Atomicity and concurrency: write a temp file, fsync and rename; serialize edits
  per resolved path; recheck the hash or mtime before the rename.
- **M5** Paths: realpath the workspace and the target (or the nearest existing parent),
  so a symlink cannot escape the gate. Write through to the resolved target. Reject
  non-regular files. Define the mode for new files.
- **M6** A repeat `session/open` on an already-open session rejects changes
  (`server.ts:313-319`). A different `cwd` there should be `invalid_state`, and rebinding
  should need an executable open. Add a way to clear it (`cwd: null`). Running jobs keep
  their launch directory. Results record resolved absolute paths.
- **M7** Persisting the workspace needs a schema change and an archive version bump. A
  workspace is machine-specific, so it is not portable config. Name the load-view field
  (for example `workspace: { cwd, available }`), define export and import, and amend
  0012 and 0015.
- **M8** The implementation handoff checkpoints and the brief are still shell-only,
  deployment-selected and callback-based (brief :11-13, :21, :43). Add checkpoints for
  the workspace (contract first), env and edit.
- **M9** "Runner and execution environment" still says the deployment selects a
  separate environment. Reduce it to: the first runner is local and same-user; other
  environments come later.
- **M10** The runner contract is process-only, so edit "through the same runner" has no
  contract. Add file operations to the execution port, or say edit uses harness `fs` at
  first. Decide placement: `runtime/execution/` per ARCHITECTURE, or the shell capability.
- **M11** Host-passed command env has no protocol field and no storage rule. The
  credential denylist misses implicit defaults (`OPENROUTER_API_KEY`, `OPENCODE_API_KEY`,
  `EXA_API_KEY`), MCP env and header refs. Without a launcher, the harness inherits
  acp-client's whole `process.env`. Consider a `shell.env` mapping like MCP's. Name proxy
  vars, `SSH_AUTH_SOCK`, `GIT_*`, `TZ`, `LC_*` as host opt-ins. Revisit `HOME`.
- **M12** Name the contract changes and decision records: protocol `cwd` and the load
  field, command env, approval fields, the policy field, enablement, storage and archive,
  the execution port, the local result source, the system prompt, and reserved names
  (`shell`/`edit` at `index.ts:110`).

## Minor
- **m1** `load-instructions.ts:5-7` keeps the harness prompt short and stable, with tool
  guidance in tool definitions. A per-session path changes the prompt. Put it in the
  tool descriptions or justify it, and add golden acceptance.
- **m2** Matching tiers (exact first; ambiguity from exact matches only; replace the span
  verbatim), CRLF/BOM/trailing newline/non-UTF-8 handling, and invalid-argument cases.
- **m3** BUSINESS_RULES has no rows for the edit size limit, the 2-minute default or
  deployment limits. The diff needs a bounding mechanism.
- **m4** Edit cancellation (abort before rename means nothing written) and how
  `deadlineMs` relates to `timeoutMs`.
- **m5** A stored workspace that is missing should not offer tools, or should report
  `available: false`.
- **m6** ACP agents get `config.cwd ?? process.cwd()` (`src/client.ts:438,492`). With a
  different harness launcher, `conversationDefaults.cwd` may not exist there.
  `host-config.cwd` is not the workspace. `additionalDirectories` could add roots.
- **m7** The CLI default applies to `start`, not `serve --stdio`. `start --resume` from
  another directory would silently rebind.
- **m8** Acceptance 9 uses an inside-workspace case, and a scripted "no web calls" cannot
  fail. Move it to the workspace check or a live eval, and add `cwd: ".."` and a symlink
  escape.
- **m9** The outside check covers only `cwd`; `cat ../x` passes. State the limitation.
- **m10** Do attachment tools fall under `outside_workspace`?

## Nits
- The gaps report still recommends ACP `terminal/*`. Mark it superseded.
- LOG cites `src/agent.ts:308`, which is the internal-inference config. The ACP `cwd` is
  at `src/client.ts:438/492`.
- Keep design decisions and implementation progress under separate LOG headings.

## Claims about other harnesses
- Codex's workspace-write is an OS sandbox (isolation), not an approval prompt.
- OpenCode's current docs show `external_directory` allowed by default. It also covers
  directories inferred from shell commands.
- Suggested wording: "similar to Claude Code's working-directory prompts; Codex enforces
  this with a sandbox; OpenCode exposes `external_directory`."
