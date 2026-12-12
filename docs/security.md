# Security

## Trust boundary

```
controller (session host)                     node
┌──────────────────────────┐   transport    ┌──────────────────────────┐
│ canonical tree, secrets  │ ─────────────▶ │ replica, executed commands│
└──────────────────────────┘ ◀───────────── └──────────────────────────┘
```

The node is **semi-trusted**: it receives a copy of the workspace and every command you run there.
Anything in the tree — including `.env` files and fixtures — is readable by the SSH user (or the
connector user) on the node. The agent has no inbound listener and no credential store; SSH's sshd,
or the optional iroh `tug-connector`, is the door.

**Arbitrary execution is the real capability.** The agent runs commands as its Unix user, so it can
already read that user's browser profiles, display session and devices. Capability grants added
later (screen, input, browser) are **audit and accident prevention**, not a sandbox. A real sandbox
would need a separate identity and a broker; v1 does not pretend to have one.

## Transport and handshake

- SSH: public-key only; `BatchMode=yes`; host keys verified with `StrictHostKeyChecking=yes`.
- iroh: TLS 1.3 with mutual raw public keys; the controller pins the node endpoint ID, the node
  allowlists controller endpoint IDs, the default is deny, and there is no shared secret or
  trust-on-first-use.
- No PTY; protocol bytes on stdout, logs on stderr.
- The remote command is a fixed argv: `ssh … -- host <agent-path> stdio` for SSH, and `tug-agent
  stdio` for the connector. The SSH agent path is validated against a safe character set before it
  becomes part of the command, and a target whose user or host starts with `-` is refused.
- The handshake reports protocol, agent version, installation id and capabilities; a required
  capability the agent lacks aborts the session. A capability is advertised only after its handler
  exists. Read-only planning negotiates `workspace.preview`; protocol 1.4 is required, so any
  other version is refused at the handshake instead of failing after a journal exists.

## Files and paths

Attached roots use an attached-specific descriptor walk: `openat(O_NOFOLLOW)` per component, no
`..`, a leaf type check and an identity check from the held root fd. Managed and scratch keep
their existing `safe_join`/`safe_directory` walk. The agent never
traverses or replaces a symlink; it reports `PATH_UNSAFE {reason:"symlink", target, resolved?}`
and the controller follows a root-contained `resolved` exactly once. An attached write is
digest-bound and metadata-preserving or refused. The attached root is never owned or deleted by
Tug; `workspace.remove` stages only state directories.

A link may cross from one registered root of the same attachment into another. The agent reports
`PATH_UNSAFE {resolved, resolvedRoot}` only when the final hop lands in a registered root; the
controller asks the permission question again with `tug:<endpoint>/<attachment>@<root>/<rel>`
before its single retry. A hop to any unregistered location, a dangling link or a loop has no
`resolved`. Every root is opened with its own `Root::open_checked`, so a replaced secondary root is
`ROOT_MISMATCH` for that root and cannot take the primary root down. `attach.lock` on the
attachment is shared by every exec and transfer on every root; remove and remove-root take it
exclusively. `write.lock` is per attachment.

Native-name wrappers use `tug:<endpoint>/<attachment>/<rel>` for the primary root,
`tug:<endpoint>/<attachment>@<root>/<rel>` for a secondary root, and `tug.run` plus the exact
`shell` command for remote execution, matching `tug_run`. The attached native shell executes
`[...shellArgv, command]`, and its `tug.run`/`shell` descriptor and metadata carry that same argv;
the single cross-root workdir retry rechecks both with the secondary key before starting again. Registration, re-acceptance and removal
of every root are human-only CLI operations; no model-facing tool key exists for them.



- Every path is relative, `..`-free and NUL-free before it crosses the boundary.
- The agent resolves paths segment by segment with no-follow checks; a symlink parent is
  `PATH_UNSAFE`.
- Files are written to a temporary name in the destination directory, `fsync`ed and renamed; no
  partial file is visible under a final name.
- The root guard refuses `/`, system directories, the home directory and paths with fewer than two
  segments, because commit deletes managed paths. Roots are canonicalized before use; a registry
  lock serializes reservation, and one real root may be bound to only one workspace id, including
  no nested roots. The approved root and base manifest are checked under that lock before a state
  directory is created, so a changed approval cannot provision first.
- `workspace.open` and `sync.inspect` have read-only forms that never create a root, state directory
  or journal. Status, plan, recovery inspection and artifact download use them.
- `tug_init` writes only the local project file, exclusively linked with mode `0600`; it never writes
  the repository or `hosts.json`, never adopts a replica and never registers a host. Its permission
  descriptor carries environment variable names, never values. An existing project file is
  returned without a permission question.

## Controller scan cache

The advisory scan cache is controller-local state under `<TUG_STATE_DIR or
~/.local/state/tug>/scan-cache/v1/`. It stores only relative manifest paths and file identities with
their SHA-256 digests; it never stores agent state, a manifest or a secret. The directory is `0700`
and files are `0600`; a cache file is opened with `O_NOFOLLOW`, must be a regular file owned by the
current user, and is discarded whole on any header, root, order, count, size or checksum mismatch.
The cache is keyed by the scan root's real path, so it is not shared between worktrees.

A cache failure is a miss, never a failed run: load and save errors, an unreadable `/proc`-free
scan, a symlinked directory, a corrupt or oversized file and a rejected `fstat` all degrade to an
uncached scan. A cached digest is used only when the current `lstat` identity matches exactly
`(dev, ino, mode, size, mtimeMs, ctimeMs)`; an entry is recorded only when both timestamps are older
than scan start minus 3 s and the opened descriptor still matches the walk's `lstat`. This is the
same assumption as the agent stat cache: a content or metadata change advances ctime on the
filesystem clock, the controller clock does not go backwards, and the filesystem clock is within
about one second. Residual risk remains on network filesystems with a skewed clock and for mmap
writers that do not update times until writeback. `TUG_SCAN_CACHE=off` disables the cache (it is on
by default since 0.16.5); `verify` hashes every file on every scan and reports a non-zero
`verifyMismatches`, so a rollout can be audited without trusting the cache.

## Execution

- `argv` only; no shell mode, so no word splitting or metacharacter expansion from the controller.
- `env_clear` plus `HOME`, the node PATH (the agent process PATH, never the controller PATH), `LANG`,
  `TZ` and declared variables; the controller environment (tokens, proxies, `OPENCODE_*`) is not inherited.
- A new session and process-group termination; timeouts escalate `SIGTERM` → `SIGKILL`.
- Output is bounded by credits and an 8 MiB spool per stream.

## State and audit

- Workspace state is `0700`; files `0600`.
- The lease is a kernel `flock`: it disappears with the process, so a crash cannot leave a lock.
  `sync.commit`, `sync.abort` and `sync.recover` require the lease that owns the transaction; the
  journal records its lease id, and a release is refused while a transaction or job is still
  active. The agent generates the lease id; a client-supplied operation id cannot collide across
  workspaces. A journal without a live owner needs an explicit recovery lease. `ttlMs` is advisory:
  a lease lives with its connection, so a long accepted job cannot lose its fence halfway through.
  Metadata reads and the short journal/manifest publish sections share a registry lock, so a reader
  never sees a generation from one commit with a manifest from another. The lock does not cover the
  whole file-tree apply; a process that changes the replica outside Tug can still force recovery. Recovery publishes
  `baseGeneration + 1`, so a crash after the state rename replays idempotently.
- A read-only plan is an in-memory preview. It creates no journal, so a cancelled preview cannot
  leave `RECOVERY` behind.
- Job records and the transaction journal are written before the effect and updated after it.
  `unknown` is recorded, never rewritten to a guess.

## Detached jobs

- The OpenChamber extension service launches one local supervisor per user with the app runtime. It
  is a child process with a minimal environment: `HOME`, `PATH`, the temp directory, the SSH agent
  socket and Tug's own paths. The service token and the host's other secrets are not passed.
- The supervisor and the plugin exchange atomic JSON files under
  `~/.local/state/tug`; there is no listener, port or new token. Directories are
  `0700`, files `0600`, and the supervisor log excludes argv and environment values.
- A start request contains the environment the agent approved for that one job. It is deleted as
  soon as the supervisor claims it; the durable job record keeps the argv and output tails, never the
  environment.
- The `tug.run` / `shell` approvals are evaluated before the request is written. The supervisor
  executes only that approved argv; it is not a second policy engine.
- Plan tokens and supervisor admission bind the endpoint identity (`ssh:port` or
  `iroh:<nodeId>`). Endpoint-bound approvals always carry the endpoint and never identify a
  machine by the alias alone; where the pattern includes the alias, it is an additional
  discriminator.
- A supervisor of another version is drained, not killed: it stops claiming new requests, finishes
  accepted work and exits; the successor starts afterwards. During drain it is alive but not
  advertised for new jobs, so the plugin falls back instead of spooling into a closed window. An older supervisor without drain
  support is reported as `restart required` instead of pretending a safe handover. A supervisor
  crash, an OpenChamber service stop or a machine reboot is reported as `interrupted`. The remote
  agent kills its process group when the transport session closes, so the interruption does not
  leave an orphan. A detached job does not survive a machine reboot.

## What is not protected

- A malicious node can lie about what it ran and what it produced. SHA-256 proves byte identity,
  not honest computation.
- The canonical tree crosses the wire under the transport's encryption only (SSH or iroh TLS 1.3);
  it is not encrypted at rest on the node.
- Commands run with the remote user's full privileges. Use a dedicated user if that matters.
- Secrets inside the workspace are replicated. Exclude them or keep them out of the tree.
- OpenCode permissions are policy checks, not a sandbox. The policy-driven tool actions are
  `tug.init`, `tug.sync`, `tug.own`, `tug.run`, `tug.read`, `tug.write`, `tug.recover`,
  `tug.job.cancel`, `tug.gc`, `tug.processes`, `tug.upload` and `tug.download`; `shell`, `read`,
  `edit` and `external_directory` remain the standard host permissions. `tug_init` asks `tug.init`
  with the project id, canonical root, project file, source, selected hosts and endpoint
  identities, requires, excludes and environment variable names only; a denial leaves no file.
  `tug_run` evaluates a host/cwd/env-key descriptor under `tug.run` and the exact argv under
  `shell`; execution-sensitive environment overrides must be declared in the project
  configuration. `tug_upload` evaluates the canonical source under `read`, `external_directory`
  and `tug.upload`; `tug_download` evaluates the same canonical local target under `edit`,
  `external_directory` and `tug.download`. `tug_read` asks `tug.read` with the endpoint identity,
  root, path and replica. `tug_write` and `tug_edit` ask `tug.write` with the endpoint identity,
  root and path; an edit adds the old and new previews (1024 characters each), byte counts and
  expected digest. Both text writes are scratch-only and publish at mode 0600 (an edited 0755
  script becomes 0600); the managed tree keeps `sync` as its only writer. An edit's content basis
  is the digest-verified `transfer.get` bytes plus one replacement. The published target is always
  either the previous or the new content, never partial; an abort before the commit request leaves
  it unchanged; after the commit request the agent may still publish. The edit result's snippet
  contains the changed text and marks elisions with `…`, capped at 2 KiB. Tug's own writes to one
  path serialize in this process. It is not a compare-and-swap: a foreign process writing between
  the read and the publish wins (last writer wins). `tug_fetch`
  canonicalizes the final local path and evaluates it under `edit` and `external_directory`.
  `tug_status` with `processes: true` asks `tug.processes` before it connects. `tug_sync` apply
  asks `tug.sync`; an ownership grant additionally asks `tug.own` with the read-only plan's
  matcher digest, foreign digest, count and sample paths, so allowing `tug.sync` does not imply
  consent to delete or overwrite foreign paths. `tug_recover` and `tug.job.cancel` use dedicated
  actions. Planning never adopts a directory; `adopt` is CLI-only. 0.16.3 removed the model-facing
  `tug_exec` tool; the `tug.exec` descriptor is kept so saved approvals stay inert, and the CLI
  `tug exec` alias has no OpenCode permission layer. Human-only operations have no model-facing
  permission key: host registry add/retarget/allow/pool limits, `--adopt`, `--accept-root`,
  `tug default`, `scope: "name"` and `--force`. A trusted user can set
  `permissionDefaultMode: auto` or explicit allow rules; strict users keep the asks.
- `allow` is controller policy, not an agent sandbox. The agent's transfer handler writes below the
  workspace root it was given; "uploads only into scratch" follows from the controller choosing the
  scratch root, not from a second agent-side identity. Every upload and text write publishes at
  mode 0600, and the agent refuses a symlink or a missing parent with `PATH_UNSAFE`; a read maps a
  missing path to `NOT_FOUND`. `tug init` refuses to rebind an existing registry alias to another
  SSH target without `--force`.
- Scratch is host access, not isolation. A scratch command runs as the agent's user and can read and
  write any replica, including managed ones. Claims coordinate Tug operations; they do not confine
  commands. A process started in a replica root outside a claim is outside the model and may be
  cleaned up or overwritten by the next claim.
- The agent refuses a non-directory entry over a real directory that is not in the managed
  manifest, before any recursive delete; an unexpected type is `UNSUPPORTED_METADATA`.
- Transfer permissions bind the canonical path plus the opened source `dev/ino` (upload) or the
  destination parent `dev/ino` (download). A download refuses a missing destination parent and
  re-checks the parent immediately before writing. Node exposes no `openat`; a path component
  swapped between the final check and the syscall remains an OS-level TOCTOU window. This is path
  policy, not an inode sandbox; hardlinks remain readable aliases of the same inode.
- The detached supervisor runs with the user's full privileges, like the extension service and the
  OpenCode plugin. It is inside the same trust boundary, not a sandbox.
- Without the extension service (the npm-only plugin path), background jobs stay in the OpenCode
  plugin runtime and a restart interrupts them; the tool reports `supervised: false`.

## Dependency audit

CI runs `cargo audit` against `agent/Cargo.lock` and `transport/Cargo.lock`. A vulnerability fails
the job (and the release gate); the advisory warnings accepted at 0.19.0 are:

- `chrono 0.4.45` is unmaintained (RUSTSEC-2026-0543). It arrives through the transport's iroh
  stack; there is no maintained replacement in that tree. It is used only for timestamps, not for
  security decisions.
- `serde 1.0.229` and its `serde_core`/`serde_derive` crates are yanked, and `pin-project-lite
  0.2.18` is yanked. A yanked version is not a vulnerability; the lockfile keeps a reproducible
  build until the parent crates move.
- `serde_json` was upgraded from 1.0.154 to 1.0.157 for RUSTSEC-2026-0649, -0650 and -0659 in both
  lockfiles when 0.19.0 was cut.

A new advisory that changes these entries is a release blocker, not an accepted warning.

## Reporting

The agent is a stdio process with no listener and no credential store; the optional iroh connector
is a node service, and its trust boundary is in [connector.md](connector.md). A vulnerability is a
way to execute something the caller did not ask for, read outside the workspace, escape the root
guard or exhaust the agent. Report privately to the maintainer.
