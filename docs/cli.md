# CLI

```
tug init --host <alias> --ssh <user@host> [--port N] [--root PATH] [--name NAME] [--scope name|checkout] [--tag a,b] [--force]
tug init --host <alias> --node <hex64> [--relay n0|disabled|https://...] [--addr ip:port]...
           [--root PATH] [--name NAME] [--scope name|checkout] [--tag a,b] [--force]
tug init [--host <existing alias>] [--requires a,b] [--from URL|project-id] [--excludes pat,pat] [--only /prefix,/prefix] [--force]
tug init [--host <existing alias>] --subtree <repo-path> [--id <32hex>] [--excludes pat,pat] [--only /prefix,/prefix]
tug init --id <32hex> [--host <existing alias>]
tug default [<project-dir>] [--clear] [--json]
tug doctor [--host <alias>] [--agent-path PATH] [--json]
tug hosts [--tag a,b] [--probe] [--json]
tug status --host <alias> [--processes] [--json]
tug recover --host <alias> [--abort] [--accept-root sha256:...] [--json]
tug sync --host <alias> (--plan | --apply) [--exclude pat,pat] [--adopt] [--replica N] [--accept-root N:sha256:...] [--plan-token TOKEN]
tug workspaces list --host <alias> [--sizes] [--json]
tug workspaces remove <workspaceId> --host <alias> [--yes] [--json]
tug workspaces evict <workspaceId> --replica <k> --host <alias> [--yes] [--json]
tug workspaces own --host <alias> [--replica N] [--exclude pat,pat] [--yes] [--json]
tug run [--host <alias|auto>] [--tag a,b] [--cwd PATH] [--env K=V,...] [--timeout SEC]
          [--sync auto|never|plan|apply] [--exclude pat,pat] [--scratch] [--json] -- <command…>
tug exec --host <alias> [--cwd PATH] [--env K=V,...] [--timeout SEC] [--scratch] [--json] -- <command…>
tug fetch --host <alias> --dest <dir> [--replica N] [--overwrite] [--scratch] -- <path>
tug upload <local-path> --host <alias> --to <remote-path> [--scratch] [--overwrite]
tug download <remote-path> --host <alias> --dest <local-path> [--replica N] [--scratch] [--overwrite]
tug gc --host <alias> [--apply] [--min-age <duration>] [--json]
```

Every command opens one transport session (SSH by default, iroh for an iroh host), performs one
operation and closes it. `TUG_AGENT_PATH`
overrides the agent binary name. Every command accepts `--config-dir <dir>`; the default is
`$XDG_CONFIG_HOME/tug`.

`tug init --host <alias> --ssh <user@host>` (or `--node <hex64>`) registers the host and writes the
project configuration under the local XDG directory, never into the repository. A project without a
file is `CONFIG_MISSING`; run `tug init` in the project or call the `tug_init` tool before using
sync, exec or a managed workspace. `tug init` is also the explicit way to add a host or create
overrides. The host registry is reusable by every project. A project can restrict hosts with
`requires` or an explicit `hosts` allowlist. A host's `allow` field is controller policy for the
operations `workspace`, `scratch` and `transfer`; omitted means all and an explicit empty array
denies all. Tags remain suitability, not authorization. Selecting an alias that already exists
keeps its SSH target and its policy; `--force` replaces the target but preserves the policy.

The self-init form needs no target: `tug init --host <existing-alias>` selects an alias that is
already in the registry, and `--requires`/`--excludes`/`--only`/`--from`/`--subtree`/`--id` may be
used without `--host`. It writes only the project file, never `hosts.json`, and never adopts a
replica. `--from` copies a previous remote URL or 32-hex project id; the source remains in place. A
fresh project needs `--excludes` (use `--excludes ""` for an empty list); Tug never invents a
default. `--only` narrows the managed tree to anchored literal prefixes (use `--only ""` for the
unrestricted tree). An equivalent remote spelling of the current `origin` is found automatically and
its settings copied. The written file is always `scope: "checkout"` and carries no per-host roots. A
name-scoped `from` source is refused unless `--force` is given. `tug init` creates the split project
beside a stray legacy `tug.json`/`fleet.json`; loading configuration refuses that file until the
project exists. An OpenChamber internal chat directory is refused; use scratch or open a project.
The tool form (`tug_init`) has the same selection but no `--ssh`, `--node`, `--root`,
`--name`, `--scope`, `--force`, `--id` or directory argument.

`tug init --subtree <path>` roots the project at `<toplevel>/<path>`: the path is resolved against
the git toplevel, not the current directory, and the written project carries
`source:{kind:"subtree",path}`. The identity is `H(remote without .git || NUL || subpath)` (or
`H(realpath)` without a remote), and lookup walks from the session directory up to the git toplevel
so the nearest project file wins. A subtree path that resolves outside the repository is refused.
Without git, `--subtree` is refused. `--subtree` cannot be
combined with `--attach`, `--from` or `--ssh`/`--node`; the CLI reports `usage`.

`tug init --id <32hex>` binds an explicit project identity for this directory:
`<configDir>/bindings/<sha256(realpath)>` contains `{"version":1,"projectId":"<32hex>"}`. Lookup
consults that binding before the computed id and finds it in the bound directory and below. It is a
human-only operation and cannot be combined with `--attach`, `--from` or host registration. A
different existing binding or a project already using the computed id is a clear `config-invalid`
conflict; nothing is silently overwritten. `--id` may be combined with `--subtree` to bind the
subtree root. `tug_init` never sets an explicit id.

A subtree and `only` are not interchangeable: a subtree re-roots the tree (so `../shared` is not
reachable), while `only` keeps the layout and hides prefixes inside the managed root.
`--scope name` creates one shared replica identity; the default for a project initialized over an
existing host registry is `checkout`, and a fresh project with no existing host registry uses its
`name` unless `--scope checkout` is passed. `checkout` keeps the historical workspace identity
`defaultWorkspaceName + 10-hex digest of projectId+root`, so state created by the old derived view
is found again. A former derived project no longer excludes `.git/` or `.direnv/` implicitly after
`tug init`; list the excludes and include prefixes the remote tree needs. A second `tug init` that would change an
existing project's recorded `name` or `scope` is refused with `config-invalid` unless `--force` is
passed; adding or selecting hosts stays allowed. `--workspace-file` was removed in 0.19 and fails
with `config-legacy`. `--tag` adds host capabilities such as `linux,gpu`; `tug hosts` lists them
and `tug run` can select a host by tags. For a subtree project `tug hosts --json` includes
`subtree` and the effective `root`; the human output adds `subtree<TAB><path><TAB><root>`.

`tug default <project-dir>` sets the project that Tug uses when OpenChamber opens a chat without
a project. The value lives in `defaults.json`; it is not written into the repository and is not a
`project.json`. `tug default` shows it, `tug default --clear` removes it. `tug_hosts` still lists
the global registry when no default is set.

## Attached source

```sh
tug attach add <host> <attachment> <absolute-remote-root> [--digest <consent>]
tug attach add-root <host> <attachment> <root-name> <absolute-remote-root>
tug attach accept-root <host> <attachment> <root-name> --digest <consent>
tug attach remove-root <host> <attachment> <root-name>
tug attach list
tug attach accept <host> <attachment> --digest <consent>
tug attach remove <host> <attachment>
tug init --attach <host>:<attachment>
```

`tug attach add` writes the primary tree to the host registry and registers it on the agent.
`add-root` confirms only one named secondary root and requires the primary identity to compare
`Same`/`Renumbered`; it takes the attachment's `attach.lock` exclusively and reports
`WORKSPACE_BUSY` while an exec or transfer runs. `accept-root` re-accepts an
`Unverifiable`/`Replaced` secondary identity with the consent digest for that root. `remove-root`
deletes only the secondary state entry. `remove` deletes every secondary entry first, then the
attachment; neither form touches a remote root. `remove` and `add-root` also refuse overlap with
any managed, scratch or attached registration as `WORKSPACE_ROOT_CONFLICT`. `list` prints the
primary and each secondary as `<alias>:<attachment> <root>` and
`<alias>:<attachment>@<root-name> <root>`. `tug init --attach` binds the current empty project
directory to the tree and writes a project with `source:{kind:"attached"}`. These commands are
human-only; no model-facing tool key exists for them.

## Run

`tug run` is the normal agent path. It scans the local checkout once, synchronizes the workspace
when it changed (default `--sync auto`), then executes that snapshot. `--sync plan` only plans and
exits 6 without running a command when the replica would change; `--sync never` is the low-level
escape hatch when the caller knows the replica is current.
A never run claims an existing replica only (`createDerived:false`), using owner affinity then most
recent use, so it cannot land in a fresh empty derived tree; replica 0 still serves an adopted or
never-synced workspace. Without a declared `env.PATH`, a managed exec uses the agent fallback
`/usr/local/bin:/usr/bin:/bin`; a request/project `PATH` replaces it completely. `LANG=C.UTF-8`
and `TZ=UTC` are fallback defaults and are overridden the same way. A background `sync:"never"` job does no source scan/upload: it pins the
current committed snapshot and the supervisor materializes it under the current policy on whichever
replica it claims, deleting managed files that are not in the pinned set. Entries excluded by the
current policy are removed from that materialized manifest and are never written or deleted, so a
local excluded value survives; the run manifest is the pin minus excludes. A created replica's
non-excluded untracked paths are swept by the invariant; excluded, mount and
retained-content paths remain. A metadata-only difference (same content/mode/link, different source mtime) adopts the pinned
manifest at the same generation; a real change bumps it. The run and exec text output includes `replica N`, and `--json` includes
`replicaId` (plus `generation`/`manifestDigest` for exec). The OpenCode tool `tug_run` has the same
semantics and returns a structured result, including the sync summary. `tug exec` is the CLI alias
of `tug run --sync never` and also claims existing replicas only; the model-facing `tug_exec` tool
was removed in 0.16.3, so a session that still calls it gets OpenCode's unknown-tool error.

`tug run --json` carries two additive measurement objects; no existing key changes:

```json
{
  "timings": {
    "matcherCompile": 2, "scanWalk": 4, "scanHash": 9, "scanCacheLoad": 1,
    "scanCacheSave": 2, "claimAcquire": 12, "syncBegin": 5, "entriesUpload": 3,
    "plan": 2, "commit": 8, "execStartRtt": 14, "command": 830, "release": 1,
    "total": 891
  },
  "scan": {
    "scans": 1, "files": 42, "hashed": 0, "bytesHashed": 0,
    "walkMs": 4.1, "hashMs": 0, "hits": 42, "racy": 0, "unstable": 0,
    "clockSkew": 0, "verifyMismatches": 0, "cache": "loaded",
    "saved": "unchanged", "loadMs": 4.2, "saveMs": 0
  }
}
```

All values are milliseconds except `scan.scans`, `scan.files`, `scan.hashed`, `scan.bytesHashed`,
`scan.hits`, `scan.racy`, `scan.unstable`, `scan.clockSkew` and `scan.verifyMismatches`.
`scan.scans` is `1` for a normal run; a value above `1` means the tree was walked again and is a
regression. `timings.command` is the span from the accepted start to the terminal state and includes
stream collection. `timings.release` is the claim release. `scanCacheLoad` and `scanCacheSave` are
the advisory cache load and save/GC times; they are `0` when the cache is off or a save is skipped.
`TUG_TIMINGS=1` writes the same numbers to stderr as `tug: timings: …` and `tug: scan: …`; they
never appear on stdout unless `--json` asks for them.

`scan.cache` is `off`, `absent`, `loaded`, `discarded:<reason>` or `unavailable:<reason>`;
`scan.saved` is `off`, `unchanged`, `written`, `skipped:<reason>` or `failed:<code>`. On a warm
`on` run `hits` equals `files`, `hashed` and `bytesHashed` are `0`, `cache` is `loaded`,
`saved` is `unchanged` and `scanCacheSave` is `0`. A cold run reports `absent`/`written` and hashes
every file. `hashed` counts real reads only. `racy` and `unstable` count misses that were not
stored (too new, or the opened descriptor no longer matched); `verifyMismatches` is non-zero only
under `TUG_SCAN_CACHE=verify`, where every file is hashed and a stale cached digest is replaced by
the fresh one without changing the manifest. See [config.md](config.md#scan-cache) for the
environment variable and cache location.

`TUG_SCAN_CACHE` selects the cache mode (on by default since 0.16.5). `off` disables the advisory
cache for every command that scans the local tree: `tug run`, `tug sync` (`--plan` and `--apply`),
`tug workspaces own` and the matching tools; `verify` adds the per-file audit; any other value
behaves like `on`. `--sync never` and `tug exec` do not scan and therefore ignore it.

`tug run --host auto --tag linux -- cargo test` keeps every configured host carrying the requested
tags and every other filter, then probes those candidates in parallel with a 5 s budget. It prefers
a reachable host with a replica at the desired manifest digest, then the largest
`replica.rootFreeBytes` at the workspace root (doctor state-root facts as fallback), then registry
order. An unreachable candidate is skipped; when every candidate is
unreachable the error names each alias and reason. For a run that scans, the one normal scan is
prepared first and reused, so selection adds no second scan; `sync=never`/`sync=plan` select by
reachability and space. Explicit `--host <alias>` is unchanged and performs no probe. Other
commands keep explicit hosts; `--host auto` there is a usage error. The tool `tug_run` follows the
same rule when its `host` is absent or `auto`.

`--scratch` selects a private remote-only space for the current directory and shared config; the
OpenCode plugin keys scratch by session instead. It has no source and no sync; `run`, `exec`,
`fetch`, `status` and `hosts` accept it. Uploads always land in scratch. A download with
`--scratch` reads that space; without it, the project replica is used. Transfers handle one regular
file, verify a SHA-256 digest, stream without loading the file into memory and refuse to overwrite
unless `--overwrite` is given. A download or fetch from a workspace with more than one replica
requires `--replica N`; the text output names the replica. With exactly one replica the id may be
omitted. Old agents have only replica 0. `fetch --scratch` reads the same unmanaged scratch space
as upload/exec, including migration of old managed scratch state.

`--config` and `TUG_CONFIG` were removed in 0.19 and fail at startup, as does every `FLEET_*`
environment variable; unset the old name. `--config-dir` with the split `hosts.json` and
`workspaces/<project-id>.json` files is the only configuration override.

Flag values are fail-closed: `--apply=false` is an error, not a fallback to auto, `--plan-token`
needs a token, `tug sync` rejects `--sync`/positionals, duplicate flags are refused, and `--sync`
cannot be combined with `--plan`/`--apply`. `tug sync --plan`, `tug status`, recovery
inspection and `tug fetch` are read-only: they never
create a replica root, state entry or transaction journal. A plan works before the first apply. It
prints a `plan-token`. The token is `tug-plan-v3:` over
`{workspaceId, hostIdentity, root, sorted unique excludes, sorted unique only, matcherDigest,
foreignDigest, desiredManifestDigest}`. `matcherDigest` is the agent's compiled AST digest and is empty only on the
deprecated 0.12 path. `foreignDigest` is the plan's ownership set, empty when the agent has no
invariant. It binds the desired state, the host/root and the approved ownership set; it
intentionally does not bind an agent installation or a generation. `tug sync --apply
--plan-token TOKEN` refuses a different desired state with `PLAN_STALE`, including any
`tug-plan-v2:` token, and checks the approval before provisioning; an invariant apply re-previews the ownership set and refuses a different one
after the real plan. The OpenCode tools expose the same token. `adopt` remains a separate
`tug sync --apply` operator action; `--plan --adopt` previews M0 minus M_new read-only, while
normal runs never adopt an existing unmanaged directory and the model-facing tool cannot request it.

An adopted replica owns the paths it recorded at adoption plus paths that do not exist. A path that
appears later, or a removed exclusion that would overwrite an existing path, needs an explicit
grant. `tug sync --apply` without a grant reports `OWNERSHIP_REQUIRED` with the list; `tug
workspaces own` plans, prints the same list, and grants it only with `--yes`. `--replica N` prefers
a specific replica for both the plan and the apply. The grant is durable per compiled matcher:
later foreign paths under the same policy need no new consent. A created replica owns its whole
non-excluded area and needs no grant.

Every scan reports what the source tree could not represent. The CLI prints a warning line when
paths carry setuid/setgid/sticky bits (the bits are dropped, the content is replicated) or when a
FIFO, socket, device or non-UTF-8 name is present (it is not replicated; a non-UTF-8 name is shown
as `hex:<bytes>`). This is report-only and never fails the plan; `--json` carries the same `source`
object in the sync summary.

## Workspace administration

`tug workspaces list --host <alias>` reads the agent's workspace state root. It prints one row
per managed or scratch entry: id, kind, state, origin, replica count and root. `--json` returns the
same fields plus per-replica state and any retained cause. The call is read-only: it creates no
state, lock file or replica. It takes no claim; its only lock is a momentary shared, non-blocking
probe of a claim file. Shared probes do not conflict with each other, and a claim acquisition that
collides with one retries briefly, so a probe cannot fail a claim or a recovery lease. A probe
during a genuinely held claim shows `HELD`/`SYNCING`, and the next call sees the settled state.
`--sizes` walks each listed root without following symlinks or crossing mounts, sharing one
1,000,000-entry budget across the response; a root that hits the budget or cannot be walked reports
`complete:false`. The walk holds no claim or registry lock. `--json` includes every `size` object.

`tug workspaces evict <workspaceId> --replica <k> --host <alias>` plans one derived replica's
eviction from the root the list reports, then repeats the request with `dryRun:false` only when
`--yes` is present. It refuses replica 0, an unknown replica, a root mismatch, a held claim, an
unfinished journal or a symlinked `.tug`/state container. A free replica that is not Tug-owned
(or whose root identity is weak) reports `evicted:false` with `reason:"not-owned"` or
`"weak-root-identity"`; a root-only or already-staged slot reports `"root-only"` or `"unknown"`. The
plan prints the root, any reason and the planned bytes; a plan that the apply would evict reports
`evicted:false, wouldEvict:true`, and one that would not reports the reason. `--yes` with
`evicted:false` exits non-zero.
The agent stages the root to `<root>.tug/trash` and the state to `replicas/.trash-*`, measures
`deletedBytes` after the registry lock is released, and deletes outside it. There is no force path.

`tug workspaces remove <workspaceId> --host <alias>` first requests a dry run and prints the plan:
the state directory, replica 0's root and every derived replica root, whether the root is kept and
why (`rootIdentity`), and every retained replica with its reason. The root comes from the list
result when present; the agent falls back to the stored root when it is omitted. The command takes
only the id. If the id is not listed, the CLI still calls the agent
so a crashed state tombstone can be collected; root trash needs a registered root and is never
guessed. When the id was absent from the list, the agent is called with `expectUnknown:true`; a
registration that appeared between the list and the call is `PLAN_STALE` and nothing moves.
Nothing is deleted until the same command is run with `--yes`. `--yes` is the only
execution switch; there is no `--dry-run` flag. The plan refuses a root mismatch, a held claim, an
unfinished journal, or a symlinked/non-directory `.tug`/`.tug/replicas`/`.tug/trash` or
state `replicas` directory. Derived replicas and the state directory
are deleted; replica 0's tree is deleted only when Tug created it and its recorded identity still
matches; an adopted root is kept. A derived root is deleted only with the same proof idle eviction requires: loadable
state and manifest, `origin:created`, a recorded birth time and a matching real directory. A second
remove reports `removed:false` and succeeds. The dry run is advisory. `--yes` asks the agent to
plan and execute again, and the agent's execution plan is authoritative: a change since the dry run
is refused or reported by the agent, not silently applied to the stale plan. `--json` prints the
same plan fields; an unknown id prints `removed:false, reason:"unknown"` as JSON, and `--yes`
collects its crashed `.remove-<id>@<stamp>` state tombstone.

Removing a scratch entry takes its exclusive `scratch.lock`; a running transfer or claim-less job
makes the command `WORKSPACE_BUSY`, so a job is never removed underneath. A scratch root is deleted
only when the entry was created by Tug (`origin:"created"`), recorded a birth time and still
matches that identity; an `adopted` or legacy root is kept and only unregistered. Scratch entries
also expire after 168 h idle (`lastUsedAt`, falling back to `createdAt`) on a later unmanaged open;
the same lock and root proof apply. A managed `adopt:true` open of an id that still has
`scratch.json` writes `state.json` beside it and makes the entry managed.

## Garbage collection

`tug gc` reports unreferenced blobs and manifests in a host's store. It is a dry run unless
`--apply` is given. `--min-age` accepts a duration such as `30m`, `1h` or `7d`; without it the
agent's seven-day default grace applies. The agent skips the run while a sync holds the store lock.
Pins, replica manifests, journals and transaction source manifests are references and are never
deleted.

```
$ tug gc --host workstation --min-age 7d
my-project@workstation: would delete 12 blob(s), 34816000 byte(s), 3 manifest(s)

$ tug gc --host workstation --apply
my-project@workstation: deleted 12 blob(s), 34816000 byte(s), 3 manifest(s)
```

`tug status --json` includes `poolSupported`, `maxReplicas`, `idleMs`, `replicas` and `store` for
a pool agent; the human line prints a `pool:` detail row. An old agent reports no pool rather than
failing status. It also reports the effective workspace root as `root` and, for a subtree project,
the repository-relative path as `subtree`; the human output prints
`subtree: <path> (root <absolute root>)`.

In an attached project `tug status` does not probe a managed root. It reports `kind: "attached"`,
`state: "ATTACHED"`, the remote root, `rootIdentity`, the identity comparison and the free/total
space. `--json` carries the same object. A non-default attached shell prefix is shown as
`shellArgv` in the same status view; the attached native shell runs `[...shellArgv, command]`
(default `["bash","-c"]`). `--processes` is not applicable and reports
`processes: unavailable (attached projects have no replica pool)` while status still exits 0.

`tug status --processes` reads the host's `/proc` through one fixed unmanaged `exec.start` and joins
the result with the replica pool. A process whose cwd or open file lies in a replica whose claim is
`FREE` is reported as unclaimed, which is the drift this release fixes for claimed jobs. The scan is
best effort and needs the host to allow `scratch`; a host that forbids scratch, an unreadable
`/proc` or a killed scan reports `processes: unavailable` instead of failing the status. The text
line prints the counts and every unclaimed row. `--json` adds:

```json
{
  "processes": {
    "available": true,
    "reason": null,
    "scanned": 12,
    "truncated": false,
    "unclaimed": [{ "pid": 4242, "replicaId": 0, "state": "FREE", "path": "/srv/app/src" }],
    "claimed": [],
    "stale": [],
    "unknown": []
  }
}
```

`claimed` holds `HELD`/`SYNCING` replicas, `stale` a `STALE` replica, and `unknown` a path without a
listed replica. One row per pid and replica is kept (the cwd when the process had one). An orphan
inside a held replica cannot be told apart from that replica's own job without job pids; claimed
jobs no longer leave one behind. The scan does not run when `--processes` is absent and the JSON key
is then omitted.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | success |
| 1 | the remote command failed (its own exit code is preserved when it fits 1–125) |
| 2 | usage error |
| 3 | configuration error |
| 4 | transport or protocol error (SSH, iroh, handshake, host key, capability) |
| 5 | lease busy or recovery required |
| 6 | replica state: generation mismatch, plan mismatch, blob, recovery, `STATE_TOO_OLD`, `STATE_TOO_NEW`, internal agent error; also `tug run --sync plan` when changes are pending |

## Sync

```
$ tug sync --host workstation --plan
plan 4 change(s) sha256:9f2c…
  add     src/main.rs
  update  Cargo.lock
  delete  src/old.rs

$ tug sync --host workstation --apply --exclude target/
generation 7 sha256:41ab…
```

`--plan` never mutates: it computes an in-memory preview and writes no journal. The approval binds
the resolved root and base manifest, not only the configured root string. `--apply` commits
and prints the new generation; a no-op apply keeps the generation unchanged. `--adopt` takes over an
existing unmanaged directory; without it the agent refuses. It is deliberately CLI-only.

An ownership gate looks like this:

```
$ tug workspaces own --host workstation
foreign 2 path(s) need a grant
  delete    local-notes.txt
  overwrite generated/config.json
not granted; run again with --yes to grant exactly this list

$ tug workspaces own --host workstation --yes
foreign 2 path(s) need a grant
  delete    local-notes.txt
  overwrite generated/config.json
granted; generation 8 sha256:7c1e…
```

The list is always printed before the grant; `--yes` alone never grants a set the operator did not
see. `--json` reports the same entries plus `foreignDigest`, `ownershipRequired` and `granted`.

## Exec

```
$ tug exec --host workstation -- cargo test --all-features
   Compiling …
test result: ok. 42 passed
exit 0
```

- `--` separates the command; argv boundaries are preserved.
- `--timeout` defaults to the job's own timeout at the agent (none if omitted; the controller waits).
- stdout and stderr are streamed and printed; `--json` adds the job record.

`tug exec` is the CLI alias of `tug run --sync never`: the claim carries the project's
excludes, verifies and repairs the committed manifest filtered by them, and never touches an
excluded path. A changed exclusion takes effect on the next exec. A managed exec without the
project sync policy is refused with `INVALID_REQUEST` before any claim.

## Long jobs

Use `tug_run`/`shell` with `background: true` when the command should stay attached to Tug: Tug
keeps the job record, streams bounded output, and reports the terminal state through
`tug_job_status`. The detached supervisor survives a plugin or extension reload; it does not
survive an OpenChamber/app restart, and an attached or managed background job ends with its
supervisor. A long build is a good fit when the output matters to the session and the job can be
inspected with `tug_job_status`.

Use a **detached** job, outside Tug, when the work must outlive OpenChamber or when it needs no Tug
tracking: for example `systemd-run --user --unit=tug-build …` or
`setsid nohup ./build.sh >build.log 2>&1 &`. Start such a job from `shell`/`tug_run` if the launch
itself is short, then read the log with the native `read`, `tug_read` or `tug_download`. Tug
deliberately does not track a detached process: it has no job id, no cancellation and no terminal
state from Tug. This is a deliberate boundary, not a missing guarantee.

## Fetch

```
$ tug fetch --host workstation --dest ./out -- target/release/app
fetched ./out/app (4.1 MB) sha256:…
```

The digest is verified against the agent's report before the file is written. The destination
parent directory must already exist; this lets the permission bind the directory that is actually
used.

## Doctor

```sh
tug doctor --host workstation
tug doctor --host workstation --json
```

`tug doctor` prints the protocol, agent version, os/arch, the identity and workspace state paths,
their `fsType`, `network` and `writable` flags, free/total bytes and every warning. A network state
root (`nfs`, `nfs4`, `cifs`, `smb`, `9p`, `fuse.sshfs`, `afpfs`) produces a
`STATE_FS_NETWORK` warning; the command then exits 8. Without a warning it exits 0. `--json` prints
`{node, hosts:[{alias, …full doctor result}]}`. The standalone `tug-agent doctor` prints the same
result object from the same agent function. These fields are additive under protocol 1.4; a client
that does not know them ignores them.

## Hosts

`tug hosts` without flags is still the registry-only view and performs no network operation.
`--probe` adds one read-only doctor probe per listed host, in parallel and bounded by the same 5 s
per-host budget. The text output adds reachability, agent version/os/arch, state-root filesystem
and free/total bytes; `--json` carries `reachable`, `reason`, `agent`, `state`, `space` and
`selected`. A failed probe leaves the row in place. `selected` uses the `host=auto` rule without a
desired digest. `--tag` still filters and reports the selected alias; without `--probe` selection
remains registry order.

## Status

```
$ tug status --host workstation
my-project: generation 7 sha256:41ab…
```

`my-project` is the project name; the selected host is `workstation`.

`RECOVERY` appears when an interrupted transaction needs resolution. `tug recover --host <alias>`
inspects the journal and completes an interrupted apply. `--abort` is only valid before apply has
started; the agent refuses it once an apply needs forward recovery.

Recovery also reports every replica that needs a human, with its id and cause, for example
`replica 1: ROOT_MISMATCH: …`. A live `SYNCING` replica and a `STALE` replica that heals under its
next claim are not blocked and do not prevent `READY`. A workspace with a human-blocked derived
replica is not `READY`; when replica 0 has no journal there is nothing for `tug recover` to
resume, but the blocked lines and the non-READY status remain. `--json` carries the same list as
`blocked:[{replicaId,root,code,message}]`.

An `Unverifiable` root reports a `consentDigest` in `tug recover` and `tug status --json`.
Accept a derived replica with
`tug sync --host <alias> --apply --accept-root <replicaId>:<digest>`. For replica 0 with a
journal, use `tug recover --host <alias> --accept-root <digest>`; for replica 0 without a
journal, use `tug sync --host <alias> --apply --accept-root 0:<digest>`. `tug recover
--accept-root` without a journal is an `INVALID_REQUEST` that names the sync form. `--accept-root`
sets the preferred replica; a conflicting `--replica` is a usage error, and `--accept-root`
cannot be combined with `--plan` or `--plan-token`. A wrong digest is
`PLAN_STALE` and writes nothing. `Replaced` and `Missing` roots carry no digest and are never
accepted; move the authoritative files aside deliberately per `SPEC` §7.7 instead.
