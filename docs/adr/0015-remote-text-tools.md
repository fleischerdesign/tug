# ADR-0015: Managed tree writes stay with sync; remote text tools are scratch only

**Status:** accepted. Introduces `tug_read`, `tug_write` and `tug_edit` without a protocol or agent
change (protocol 1.3 stays).

## Context

Tug has two remote modes. A project workspace is a managed tree: the controller scans the local
checkout, `sync` publishes a manifest and the agent materializes it, and the managed tree has one
writer. A per-session scratch space is an unmanaged root with no source tree and no manifest; it
serves remote command execution outside any project.

Agents need to read, write and edit text in that scratch space without a local checkout. The
temptation is to let those tools write a managed replica too, or to add byte-range reads and
compare-and-swap semantics to the agent. Both would turn `sync` into one writer among several and
require a protocol change. Protocol 1.3 must keep working against 0.16.x agents.

## Decision

1. **`sync` is the only writer of the managed tree.** `tug_write` and `tug_edit` have no `target`
   field and publish only into the session scratch space. `putRemoteBytes` has no `unmanaged`
   switch in its type, so a managed write cannot be requested through it. `tug_read` accepts an
   explicit `target: "workspace"|"scratch"`: a project chat must not silently read the replica when
   scratch was meant.
2. **The agent protocol is unchanged.** The tools use the existing `transfer.put`/`transfer.get`
   frames, the existing atomic publish (temporary file at mode 0600, fsync, rename or no-clobber
   hard link) and the existing scratch/claim locks. No frame, parameter, capability or agent code
   changes. Controller-only error codes (`TOO_LARGE`, `NOT_TEXT`, `NO_MATCH`, `AMBIGUOUS_MATCH`,
   `CONTENT_CHANGED`) never cross the wire and are not added to the protocol error catalog.
3. **Text is UTF-8 without NUL.** A read decodes with `TextDecoder('utf-8', {fatal: true,
   ignoreBOM: true})`; `ignoreBOM` is mandatory because the default silently drops a leading BOM.
   A BOM stays at offset 0 and an exact replacement only touches it when `oldString` contains it.
   A file above 8 MiB is refused with `TOO_LARGE` before its bytes are collected; `transfer.get`
   has no byte range, so there is no partial tail. A read returns at most 64 Ki characters, 2000
   lines by default, cut at a line boundary.
4. **An edit is one exact replacement, not a compare-and-swap.** `tug_edit` reads the file through
   `transfer.get` (the collected bytes are re-hashed against the agent's digest), applies exactly
   one literal occurrence of `oldString`, and publishes the result with `overwrite: true`. No fuzzy
   or whitespace matching and no `replaceAll` in v1. The content basis is therefore the
   digest-verified bytes plus one replacement. The published target is always either the previous
   or the new content, never partial; an abort before the commit request leaves it unchanged;
   after the commit request the agent may still publish. The file is published at mode 0600, so an
   edited 0755 script becomes 0600. Tug's own writes to one path serialize in this plugin process
   through `withRemotePathLock`; different paths never block each other. The optional
   `expectedDigest` refuses a file that changed before the edit (`CONTENT_CHANGED`, nothing
   written), but the whole operation is **not** a compare-and-swap: a foreign process writing
   between the read and the publish wins (last writer wins). The edit result's snippet contains the
   changed text and marks elisions with `…`, capped at 2 KiB.
5. **Permissions.** `tug_read` asks `tug.read` with the endpoint identity, root, path and replica.
   `tug_write` and `tug_edit` share `tug.write` with the endpoint identity, root and path; an edit's
   metadata adds the old and new previews (1024 characters each), byte counts and expected digest.
   Validation happens before the prompt, the permission is asked before connecting, and no
   connection is held across the prompt.

## Consequences

- A project chat can read a replica but can never write it except through `sync`; the one-writer
  guarantee and the ownership model stay intact.
- Scratch text operations work without a project, a local checkout or a manifest, and against an
  unmodified 0.16.x agent.
- A model-facing read is bounded (64 Ki characters, 2000 lines, 8 MiB) and points at `tug_run`
  head/tail/grep or `tug_download` for larger content.
- The edit guarantee is honest about its limit: Tug serializes its own writes in one process, but a
  foreign writer can still race the read and publish. Callers that need stronger protection pass
  `expectedDigest` and accept the residual race.
- Uploads and text writes publish at mode 0600 (an edited 0755 script becomes 0600); the agent
  enforces the root boundary and refuses symlinks and missing parents with `PATH_UNSAFE`.

## Alternatives rejected

- **Write managed replicas from the text tools.** It would create a second writer beside `sync`,
  bypass the manifest and ownership model, and make the next sync look like drift.
- **Add a byte-range read or a compare-and-swap frame to the agent.** A protocol change for one
  controller feature; 0.17.0 must work against 0.16.x agents.
- **Fuzzy or whitespace-tolerant matching.** It hides a model's wrong copy of the file and makes
  the content basis unpredictable.
- **`replaceAll` in v1.** Ambiguity is a safety problem; one occurrence keeps the result reviewable.
