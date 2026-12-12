# 0016 — Attached source trees

Status: accepted (0.18.0). Amends ADR-0015.

## Context

ADR-0015 gave the model `tug_read`, `tug_write` and `tug_edit` for scratch and managed
replicas. AOSP work needs a different shape: the source tree stays on one node, the controller
must not copy it, and the model should keep using the native `read`, `write`, `edit`, `glob`,
`grep` and `shell` names it already knows.

## Decision

An attached workspace is a third root kind beside managed and scratch. It is built from the
existing single-file `transfer.get`/`transfer.put` and `exec` methods plus a new optional
`workspace.attach@1` method. There is no directory, search, delete, rename or symlink protocol
method and no second transport.

The agent records `attached.json` under its own state directory. It never creates, owns, moves or
deletes the attached root. Every attached operation opens the root directory and checks its
identity from the descriptor. Attached paths are walked one component at a time with
`openat(..., O_NOFOLLOW)`; a symlink is reported as `PATH_UNSAFE` with its target and, when it
stays inside the root, a root-relative `resolved` path. The controller follows `resolved` exactly
once and never follows a local copy of a remote path. This descriptor walk, and invariants A1–A7
in `docs/design.md`, are attached-specific. Managed and scratch roots keep their existing
`safe_join`/`safe_directory` walk and their behavior is unchanged in 0.18.0.

`transfer.put` gains `expectedDigest`, `mode` and `createParents` for attached roots. An attached
overwrite requires the digest the caller read; it is published only while the stat tuple and
metadata still match. Hardlinks, foreign owners, special modes and non-preservable xattrs are
refused. Writes to one root are linearizable through `write.lock`; `attach.lock` keeps a running
exec or transfer alive against removal.

The plugin keeps the native tool names and delegates unchanged in every non-attached session.
For an attached session it routes each call with the pure function in `src/plugin/route.ts`:
paths under D or R go to Tug, everything else goes to the captured native executor. There is no
fallback to the other host and no configuration for the route. A session lookup or config error
fails closed when the project source is attached or the project file exists but cannot be parsed;
a clearly non-attached project delegates as before, even if an unrelated host registry is broken. `.opencode/**`, `opencode.json`,
`opencode.jsonc`, `AGENTS.md` and `CLAUDE.md` stay local metadata. `shell` routes by `workdir`;
the project shell and declared environment are used for the remote command.

Search does not hardcode a tool. `search.grep`, `search.glob` and `search.list` in the
human-edited project configuration provide whole-argv clauses; no clause means the model is told
to use the shell.

### Secondary roots (0.20.0, Slice 4)

An attachment may expose named secondary roots beside its primary root. Each is a **separate**
registry entry `<stateRoot>/<attachmentWorkspaceId>@<name>/attached.json` with
`kind:"attached-root"` and the same schema as the primary marker; the primary `attached.json` stays
byte-identical. The name and attachment come only from that directory name, split at its single
`@`. `hosts.json` carries the set as `attachments.<attachment>.roots.<name>`, and
`workspace.attach@2` sends it; the agent refuses a set that differs from its registry instead of
merging.

Resolution is root-local except for a symlink whose absolute target lands in another registered
root of the same attachment. The agent reports `PATH_UNSAFE` with `resolved` and, when that final
root is not the primary, `resolvedRoot`; the controller asks the secondary permission key and
retries exactly once with an explicit root. A hop to an unregistered path has no resolution.
`resolvedRoot` is absent for same-root and primary resolutions, so a primary-only payload stays
byte-identical. `cwd` remains in the primary root.

Every root is opened with `Root::open_checked` against its own identity and a replaced secondary
root is `ROOT_MISMATCH` for that root only. The attachment's `attach.lock` covers every root
against remove/remove-root; `write.lock` is per attachment. Overlap remains the existing
`WORKSPACE_ROOT_CONFLICT` because each root is an ordinary registry entry. `tug attach
add-root/accept-root/remove-root` are human-only; add/accept confirm one root and require the
primary identity to compare `Same`/`Renumbered`, remove-root deletes only the child state, and
`remove` deletes children first.

## Consequences

- The agent and controller stay protocol 1.3. An older agent refuses `workspace.attach` with
  `UNSUPPORTED_CAPABILITY`; there is no fallback and one connection attempt.
- Managed and scratch behavior is unchanged. The new transfer parameters are refused on those
  kinds.
- LSP, file watching, snapshot undo, worktrees and local file explorers do not exist for an
  attached project. Session revert does not restore remote files. These are documented
  limitations, not silent failures.
- `tug status` does not list local files shadowed by the attachment. The route still sends those
  paths to the remote tree; this is a reporting limitation, not a routing fallback.
- `patch` remains local-only; remote patches are refused until a later slice.
