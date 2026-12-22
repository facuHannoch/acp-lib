# 0047 · Workspace tool permissions

## Problem

Applying legacy allow fallbacks would give a newly bound session unattended
command and file access. A relative path can also resolve outside the workspace.

## Options

Require separate enablement, inherit fallback, or ask unless explicitly named.
Check shell syntax for paths or apply path rules only to resolved file operations.

## Choice

Amend 0016. Resolve `shell` and `edit` by name with default ask, ignoring
fallback. Include `outsideWorkspace` (default ask) in the policy fingerprint.
For edits and attachment source or destination paths outside the resolved
workspace, combine it with the tool decision using the stricter rule. Resolve
symlinks before checking and writing. Shell commands can access arbitrary
paths and receive no path policy check.

Validate availability and arguments before one approval. Include the exact
command, resolved directory, background flag and effective timeout for shell
(null for no per-call deadline), the outside marker for file operations
and the same bounded unified diff for edit as in its result (16 KiB maximum,
flag clipping). Recheck before dispatch. A stale edit fails without writing.
Preserve the invocation and paired result rules of 0021.

Reserve `shell`, `edit`, `shell_job` and `read_tool_result` against catalog use.
The latter two are exempt from policy and restricted to the calling channel.

The runner inherits Git's `GIT_CONFIG_COUNT` and indexed
`GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` pairs as a group. The indexed key
names are exempt from the name filter. If the group is incomplete or any
required member is a harness credential reference, the runner drops the group.

## Compatibility

Existing configs need no new fields. Even legacy allow asks for shell and edit.
Fallback deny cannot hide scoped reads or job controls. Approval fields are
additive. Catalogs using reserved names must rename those entries.
