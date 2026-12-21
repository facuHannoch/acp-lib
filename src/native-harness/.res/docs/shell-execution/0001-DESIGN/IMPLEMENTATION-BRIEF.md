# Shell tool implementation brief

Status: Proposed. Updated 2026-12-21 for [spec](SPEC.md) revision 4. The
milestones, files and merge order are in the [plan](PLAN.md); this brief gives
the shape of the code.

## Behavior to reproduce

- OpenCode and Pi for the tools: foreground calls wait, background calls return a
  job ID and notify the conversation when they settle, a call can set its own
  timeout, and long output is saved to a file with head and tail shown.
- Pi for the separation of tool and runner: the tool is registered
  independently of the runner, and the runner is bound at assembly.
- The harness owns the runner and the result store. Nothing goes through
  acp-client `terminal/*`, `fs/*` or host function callbacks.

## Code shape

Paths are relative to `src/native-harness/`.

| Area | Placement |
| --- | --- |
| Contracts | Workspace, execution port (`run`, `read`, `writeAtomic`, `realpath`), job records, `shell_job`, `ResultReference.source`, policy fields under `src/contracts/`. |
| Runner | `src/runtime/execution/`: Bash spawn, process group, timeouts, cleanup, environment filtering and `shell.keepEnv`. |
| Tools | `src/capabilities/tools/shell/` (schema, validation, output view, jobs) and `src/capabilities/tools/edit/`. |
| Result store | Harness file store and `readResult` routing and `pattern` in `src/capabilities/tools/runtime/`. |
| Policy | Default ask, fallback ignored, exempt tools, `outsideWorkspace` in `src/governance/policy/resolve.ts`. |
| Workspace | Protocol in `src/interfaces/protocol/server.ts`, storage table in `src/state/storage/`, CLI `--cwd`. |
| Lifecycle | Generic resource hooks for suspension, deletion, stop and replacement; the kernel doesn't know about jobs. |
| Assembly | Registration, offer and dispatch in `src/index.ts`, following the checked web tool registration. |

Use the existing approval and invocation records. Run approved arguments once.
A lost response or unknown outcome never relaunches a command.
