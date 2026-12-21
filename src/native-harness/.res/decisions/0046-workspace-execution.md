# 0046 · Session workspace and execution port

## Problem

Recovered work needs the same directory as interactive work, including before a
host reconnects. Commands and edits must work in the standalone harness.

## Options

Use host terminal and file callbacks, inherit the server directory, or bind an
explicit session directory and run both tools through a harness execution port.

## Choice

An executable create or open may supply an absolute `cwd`. Store it before
recovery. Omission preserves the binding. A view open with a different path
fails with `invalid_state`. Report `workspace: { cwd, available }` when bound.
A missing directory permits open but causes a paired `workspace_unavailable`
before approval or execution. Without a binding, omit shell and edit. Describe
the directory and Bash syntax in tool definitions, leaving the prompt stable.

The execution port owns `run`, `read`, `writeAtomic` and `realpath`. The Linux
runner owns Bash and child cleanup, including bounded drain and cancellation.
The capability owns timeouts (foreground defaults to two minutes), matching,
serialization per resolved path and revalidation after approval. Write once by
flushing and renaming a sibling temporary file.

Children inherit the environment minus managed credential references and names
containing KEY, SECRET, TOKEN or PASSWORD. Agent `shell.keepEnv` lists names
that override only the latter filter. Commands have the harness user's access.

Open-time sizing depends on the stored path when a caller omits cwd. Let
storage resolve an optional intake factory against the effective binding
under ownership before recovery. A separate pre-open read could race another
owner. Command-only assembly needs just the run method of the same port.
The runner awaits asynchronous output consumers so slow storage applies
backpressure instead of accumulating the whole output in memory.

## Compatibility

Amends 0012 and 0015. Physical format 11 layers workspace and job data over
the previous base format. Older sessions have no binding. Older readers refuse
11. Keep the archive version and omit machine-local workspace state, so import
needs a new binding. All new open fields are optional.
