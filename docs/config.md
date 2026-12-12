# Configuration

Tug keeps machine definitions and project settings separate:

```text
$XDG_CONFIG_HOME/tug/
  hosts.json                 # machines: SSH or iroh targets and tags, shared by projects
  workspaces/<project-id>.json   # project requirements, roots and excludes
  defaults.json              # optional: project used by projectless chats
```

`XDG_CONFIG_HOME` defaults to `~/.config`. `TUG_CONFIG_DIR` or `--config-dir` can override the
root. Nothing is written to the repository.

## Host registry

`hosts.json` contains connection data only. A host is reusable across projects.

```json
{
  "version": 1,
  "hosts": {
    "workstation": { "ssh": "philipp@10.10.100.20", "port": 22, "tags": ["linux", "gpu"] },
    "notebook": { "ssh": "philipp@10.10.100.30" }
  }
}
```

| Key | Type | Meaning |
|---|---|---|
| `version` | `1` | configuration format |
| `hosts.<alias>.ssh` | `user@host` | required for an SSH entry; absent when `transport` is used |
| `hosts.<alias>.port` | integer | SSH only; default 22 |
| `hosts.<alias>.transport` | object | iroh endpoint; mutually exclusive with `ssh`/`port`, see below |
| `hosts.<alias>.tags` | string[] | optional capabilities such as `linux`, `gpu`, `large`; lowercase identifiers, at most 20 |
| `hosts.<alias>.allow` | string[] | optional operations: `workspace`, `scratch`, `transfer`, `attach`; omitted means all, an explicit empty array denies all |
| `hosts.<alias>.maxReplicas` | integer | optional pool size, 1–16, default 4; a larger value is a configuration error, never clamped |
| `hosts.<alias>.replicaIdleHours` | integer | optional idle eviction age for derived replicas, 1–8760, default 168 (7 days) |

Tags are how an agent selects a machine without a UI choice: `tug_hosts` lists them, and
`tug_run` accepts `host: "auto"` plus required tags. `auto` first keeps only hosts that pass
`requires`/`allow`/`tags`, then probes them in parallel (5 s each), prefers a reachable host with a
replica at the desired manifest digest, then the largest `replica.rootFreeBytes` at the workspace
root (doctor state-root facts as fallback), then registry order.
`tug_hosts` reports the live `reachable`/`reason`/`agent`/`state`/`space` facts and the same
`selected` rule; `tug hosts --probe` shows the same values without changing the registry-only
default. A state root on `nfs`, `nfs4`, `cifs`, `smb`, `9p`, `fuse.sshfs` or `afpfs` produces a
`STATE_FS_NETWORK` warning in `doctor`; it is advisory. See
[ADR-0018](adr/0018-host-auto-derives-from-facts.md). Tags describe capability; they are not
authorization. `allow` is controller-side policy: a host can be scratch-only or transfer-only
without becoming a sync target. The operations are independent: `workspace` covers sync, status and
workspace execution; `scratch` covers scratch execution/status; `transfer` covers upload and
download. A host that may only receive files therefore needs `transfer`, while a scratch-only host
needs `scratch` and, for uploads, `transfer`. It is not a sandbox — an allowed `exec` still runs with
the remote user's full rights. Omitting `allow` keeps the compatibility default of every operation; an
explicit empty array denies every operation.

The registry must define at least one host. Unknown keys are an error. File mode is `0600`.
`maxReplicas` and `replicaIdleHours` are the defaults every controller claim carries to
`replica.claim`. `maxReplicas` is a hard
bound: values above 16 are rejected, never silently reduced. `replicaIdleHours` is the default
eviction age; a caller may override it per claim (`idleMs`). Eviction is opportunistic at claim
time, never a background timer: idle counts from the last recorded claim or release, held replicas
and replica 0 are skipped, and an evicted replica tree (including untracked files) is removed. If
the agent is killed before it records a release, the claim time remains the last record, so the
replica can become eligible sooner than a full idle period after the job ended; a dropped transport
connection ends in EOF and records the release normally. Replicas above a lowered cap are evicted
by the same claim-time sweep. Leftover trash from an interrupted sweep is reclaimed by a later
sweep.

### iroh endpoints

A host can use the iroh QUIC transport instead of SSH. The entry carries a `transport` object and
must not also carry `ssh` or `port`; a mixed entry is a configuration error.

```json
{
  "version": 1,
  "hosts": {
    "edge": {
      "transport": {
        "kind": "iroh",
        "nodeId": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "relay": "https://relay.example/",
        "addrs": ["203.0.113.7:41641", "[2001:db8::7]:41641"]
      },
      "tags": ["linux"],
      "allow": ["workspace", "transfer"],
      "maxReplicas": 4,
      "replicaIdleHours": 168
    },
    "direct": {
      "transport": {
        "kind": "iroh",
        "nodeId": "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
        "relay": "disabled",
        "addrs": ["203.0.113.7:41641"]
      }
    }
  }
}
```

| Key | Type | Meaning |
|---|---|---|
| `hosts.<alias>.transport.kind` | `"iroh"` | required when `ssh` is absent; the only other kind is the SSH shorthand |
| `hosts.<alias>.transport.nodeId` | 64 hex characters | required endpoint id; input is lowercased, anything else is rejected |
| `hosts.<alias>.transport.relay` | `n0` \| `disabled` \| http(s) URL | optional; default `n0`. `disabled` means no relay and no discovery, direct UDP only |
| `hosts.<alias>.transport.addrs` | string[] | optional direct UDP hints, `ip:port` with IPv4 or bracketed IPv6 |

`nodeId` is the endpoint identity: plan tokens, supervisor admission and endpoint-bound approvals
use `iroh:<nodeId>`. `relay` and `addrs` are routing hints only; changing them never invalidates a
plan token or an admission key. A host that changes between SSH and iroh is a different target and
needs `tug init --force`.

The controller runs a per-session `tug-iroh` helper that bridges one QUIC stream to the agent's
stdio. Resolve it from `TUG_IROH_BIN` (a relative value is resolved against the working
directory), otherwise from `tug-iroh` on `PATH`; there is no SSH fallback. The controller key is
`TUG_IROH_KEY`, otherwise `<TUG_STATE_DIR or ~/.local/state/tug>/iroh.key`.

```bash
tug init --host edge --node 0123…cdef --relay disabled --addr 203.0.113.7:41641
tug init --host edge --node 0123…cdef --tag linux --root /srv/tug
```

The host-registration form of `tug init` accepts either `--ssh`/`--port` or
`--node`/`--relay`/`--addr`, never both. `--addr` may be repeated. The self-init form (`--host
<existing alias>` without a target, or
`--requires`/`--from`/`--excludes`) is described under project identity below.

## Attached sources

A host registry entry may expose named attached trees:

```json
"hosts": {
  "worker": {
    "ssh": "user@worker",
    "allow": ["workspace", "transfer", "attach"],
    "attachments": {
      "aosp": {
        "root": "/srv/aosp",
        "roots": { "out": "/fast/aosp-out", "ccache": "/fast/ccache" }
      }
    }
  }
}
```

The primary `root` and every secondary `roots.<name>` are absolute and remote. `tug attach add
<host> <name> <root>` records the primary; `tug attach add-root <host> <name> <root-name> <root>`
records one secondary. Each root is a separate agent registration with its own identity, and
`tug attach accept-root <host> <name> <root-name> --digest <consentDigest>` re-accepts only that
root. `tug attach remove-root <host> <name> <root-name>` removes only the registration. `tug attach
remove <host> <name>` removes the secondary registrations first and then the attachment; none of
these commands touches a remote root. `tug attach list` prints the primary and every secondary as
`<alias>:<attachment> <root>` and `<alias>:<attachment>@<root-name> <root>`.

The name set is the source of truth: `workspace.attach@2` sends the configured names and paths and
the agent refuses a set that differs from its registry, never merging it. A project with configured
secondary roots needs an agent that advertises `workspace.attach@2`; a 1.4 agent that advertises
only `@1` is used for the primary root but refuses secondary roots with `UNSUPPORTED_CAPABILITY`.
Upgrading the agent does not change a primary-only project's `attached.json`, approvals or routing.

Secondary roots are registered human-only, like the primary. Each must be a real directory and
must not overlap any managed, scratch or attached registration (equality, parent/child or a
sibling root of the same attachment): the registration is `WORKSPACE_ROOT_CONFLICT`. A replaced or
renamed secondary root reports `ROOT_MISMATCH` for that root alone; operations on the primary and
other roots keep working. `attach.lock` on the attachment protects every root against a concurrent
remove/remove-root; `write.lock` is per attachment.

A project selects one attached tree instead of managed host roots. The values below are examples only, not product defaults: `env.PATH` and the `rg`/`find` search clauses describe one project's choice, and Tug ships no built-in tools or PATH value.

```json
{
  "version": 1,
  "name": "aosp",
  "source": { "kind": "attached", "host": "worker", "attachment": "aosp" },
  "env": { "PATH": "/usr/bin:/bin" },
  "shell": "bash",
  "search": {
    "grep": { "argv": ["rg", "--null", "--line-number", "--no-heading", "--color=never", "-e", "{pattern}"],
              "include": ["--glob", "{include}"], "path": ["--", "{path}"], "noMatchExit": 1,
              "literal": ["-F"], "caseInsensitive": ["-i"] },
    "glob": { "argv": ["rg", "--files", "--null"], "pattern": ["--glob", "{pattern}"], "path": ["--", "{path}"],
              "hidden": ["--hidden"] },
    "list": { "argv": ["find", "{path}", "-maxdepth", "1", "-print0"] }
  }
}
```

An attached project refuses `excludes`, `roots` and `scope`. The local directory D must be empty
apart from `.opencode/`, `opencode.json`, `opencode.jsonc`, `AGENTS.md` and `CLAUDE.md`, not home
or `/` after resolving symlinks, and equal the remote root or be disjoint from it. Search clauses are whole argv elements;
`{pattern}`, `{path}` and `{include}` are substituted only as complete elements. `literal`,
`caseInsensitive` and `hidden` carry only tool flags for the matching native option; a wrapper
refuses the option when the clause does not declare it. There are no built-in tool names: without
a clause the wrapper tells the model to use the shell. The `env` map, including `env.PATH`, is the
complete environment of the remote shell: without `env.PATH` the shell has no PATH, and the host's
shell may substitute its own fallback. `rg` and `find` above are examples; the host must actually
provide the binaries a clause names.

The attached `grep`, `glob` and directory-listing wrappers parse NUL records while the remote
command is still running. They stop adding records at cap+1, send `exec.cancel`, and keep draining
to `stream.end`; the result carries `truncated:true` and `reason:"cap"`. A 16 MiB backstop and the
existing 60 s search budget do the same and report `reason:"cap"` or `reason:"timeout"`; a timeout
returns the partial result instead of an error. Results are in traversal order, not the native
mtime order. A 0 exit is not required after a cancellation.

`tug status` does not report local files shadowed by the attached tree. Paths under D still route
to the attachment; the omission is reporting-only. A path under a configured secondary root routes
to that root, and every result names both host and root. The permission key is
`tug:<alias>/<attachment>/<rel>` for the primary root and
`tug:<alias>/<attachment>@<root>/<rel>` for a secondary root; the root itself is `.`. A symlink
that leaves one root is followed only when it lands in another registered root of the same
attachment: the agent reports `PATH_UNSAFE` with `resolved` and `resolvedRoot`, and the wrapper
asks again with the secondary key before following exactly once. A symlink to any other place stays
`PATH_UNSAFE` without `resolved`. `resolvedRoot` is absent for a same-root resolution and for the
primary root, so a primary-only path payload is unchanged. The native `patch` tool is refused for remote
paths; use `write`/`edit` or the shell.

A session lookup or config failure fails closed only when the project source is attached, or when
the project file exists but cannot be parsed (so its source is unknown). A clearly non-attached
project delegates to the native tools as before, even when an unrelated host registry is broken.

In an attached project `tug_read`, `tug_write`, `tug_download` and `tug_fetch` with
`target:"workspace"` address the attachment rather than a replica; `tug_run` with
`target:"workspace"` executes there. `tug_sync` and `tug_recover` are refused. A native `shell`
with `background:true` starts an attached background job and returns its id; fetch the output with
`tug_job_status`.

The plugin's tool surface table (`src/plugin/surface.ts`) is the authoritative list of which tool
is allowed in which root, target, host-allowlist and capability context, and of the stable code and
alternative when it is refused. `tug_status.surface` returns the complete, stably sorted table;
`tug status --json` includes the same field. The attached-session instruction, the tool description
summary lines and the plugin-level refusals are generated from those rows. A later slice adds its
rows there, not as a new handler-local refusal.

### AOSP build tree (example)

The following is an example, not a default. An AOSP checkout keeps its build environment in the
project `env` map, because a remote shell starts with exactly that environment, and searches skip
the generated trees with static clause elements.

```json
{
  "version": 1,
  "name": "aosp",
  "source": { "kind": "attached", "host": "worker", "attachment": "aosp" },
  "env": {
    "PATH": "/usr/bin:/bin",
    "JAVA_HOME": "/usr/lib/jvm/java-21-openjdk-amd64",
    "USER": "builder",
    "LC_ALL": "C.UTF-8",
    "CCACHE_DIR": "/srv/ccache",
    "CCACHE_BASEDIR": "/srv/aosp",
    "USE_CCACHE": "1",
    "OUT_DIR": "out"
  },
  "shell": "bash",
  "search": {
    "grep": { "argv": ["rg", "--null", "--line-number", "--no-heading", "--color=never",
                       "--glob", "!out/**", "--glob", "!.repo/**", "-e", "{pattern}"],
              "include": ["--glob", "{include}"], "path": ["--", "{path}"], "noMatchExit": 1,
              "literal": ["-F"], "caseInsensitive": ["-i"] },
    "glob": { "argv": ["rg", "--files", "--null", "--glob", "!out/**", "--glob", "!.repo/**"],
              "pattern": ["--glob", "{pattern}"], "path": ["--", "{path}"],
              "hidden": ["--hidden"] },
    "list": { "argv": ["find", "{path}", "-maxdepth", "1", "-print0"] }
  }
}
```

`out/` and `.repo/` are skipped by these search clauses only; an attached project has no
`excludes` list, and the wrappers never delete or rewrite the remote tree. A build is one shell
call: `background:true` returns a job id immediately, `timeout` is the remote command's own budget
in milliseconds, and `tug_job_status` returns output without waiting for the build to finish. The
command below is an example for that host; `m` and `soong_ui` read the environment above.

```json
{
  "command": "source build/envsetup.sh && lunch aosp_arm64-trunk_staging-userdebug && m -j\"$(nproc)\"",
  "background": true,
  "timeout": 14400000
}
```

The project's `AGENTS.md` can repeat the operational rules for the model. This snippet is an
example, not a Tug file:

```markdown
- This project is attached. `read`, `write`, `edit`, `glob`, `grep` and `shell` address the remote
  tree; other absolute paths are local to the controller.
- Read a file before editing it. If a write or edit returns `CONTENT_CHANGED`, read it again and
  retry from the fresh digest instead of forcing the old content.
- Start long builds (`m`, `ninja`, `soong_ui`) as one `shell` call with `background:true` and a
  generous `timeout`; check `tug_job_status` instead of keeping the turn open.
- The build environment is the project `env` map. Change it in the project file, not inside the
  build command, so every step sees the same `JAVA_HOME`, `USER`, `LC_ALL`, `CCACHE_*` and
  `OUT_DIR`.
```

## Project configuration

Machines belong to the host registry, not to a project. A project describes what it needs and owns
its excludes and optional replica-root overrides.

A project file is **required**. Without one the controller reports `CONFIG_MISSING` (the wire code
is `CONFIG_MISSING`); run `tug init` in the project or call the `tug_init` tool. There is no
synthesized project and no default exclude list. The panel's editor view is the exception: it opens
a default project form with the existing host registry so the first save can create the project
file without dropping hosts other projects use.

`tug init` and `tug_init` write `workspaces/<project-id>.json` and never the repository. A fresh
project with no existing host registry keeps the plain `name` scope. A
project initialized over an existing host registry, or with
`--scope checkout`, stores `scope: "checkout"`: the settings file is shared by clones, but each
checkout computes its own workspace id and root. That id is
`defaultWorkspaceName + "-" + first 10 hex characters of SHA-256(projectId + NUL + canonical root)`,
the same identity the removed derived view used, so existing state is found again. `--scope name`
is the explicit opt-in to one shared replica id across checkouts. An existing explicit scope is
preserved; a later panel save cannot silently switch it. The panel's save path creates the project
file when it is missing.

`tug init --host <existing-alias>` (without `--ssh`/`--node`), `--requires`, `--from`,
`--excludes`, `--only`, `--subtree` and `--id` are the self-init form. It selects from the existing
host registry, writes no `hosts.json` and never adopts a replica. `--subtree` roots the project at a
repository-relative directory; `--id` binds an explicit 32-hex project identity (both are described
below). The `tug_init` tool exposes the same selection as `requires`, `hosts`, `excludes`, `only`,
`from` and `subtree`; it has no `ssh`/`node`/`root`/`name`/`scope`/`force`/`directory`/`id`
property.

```json
{
  "version": 1,
  "name": "my-project",
  "requires": ["linux"],
  "roots": {
    "notebook": "/home/philipp/replicas/my-project"
  },
  "excludes": ["target/", "node_modules/", ".direnv/"],
  "env": {},
  "shell": "bash"
}
```

| Key | Type | Meaning |
|---|---|---|
| `name` | `^[a-z0-9][a-z0-9._-]*$` | display/name identity; a name-scoped file also uses it as replica id |
| `scope` | `name` \| `checkout` | optional; `checkout` keeps replica id per working tree while settings stay shared |
| `hosts` | string[] | optional allowlist; omitted means every host in the registry |
| `requires` | string[] | optional capabilities; a host must carry every listed tag |
| `roots` | object | optional per-host replica roots; under `checkout` scope each value is a **base** and the checkout workspace id is appended |
| `excludes` | string[] | baseline rsync-compatible patterns, relative to the workspace root |
| `only` | string[] | optional anchored include prefixes, relative to the workspace root |
| `env` | object | environment variables passed to remote commands |
| `shell` | string | legacy alias: `bash`, `sh`, `dash` or `zsh`; maps to `shellArgv` as `[shell,"-c"]` |
| `shellArgv` | string[] | argv prefix for the attached native `shell`; default `["bash","-c"]`; mutually exclusive with `shell` |
| `source` | object | optional `{kind:"attached",…}` or `{kind:"subtree",path}` source; absent means the repository root |

`shellArgv` is the argv prefix used by the attached native `shell`: the command is appended as the
last argument, so `["bash","-lc"]` runs `bash -lc <command>`. The array must have at least one
element; the first element must be non-empty, every element must be a string without NUL, and later
empty arguments are allowed. `shell` and `shellArgv` are mutually exclusive; the legacy `shell`
value maps to `[shell,"-c"]`, and neither key means `["bash","-c"]`. `tug init` continues to write
`shell`, so an untouched project file stays byte-identical. Managed `tug_run`/`tug exec` keep their
free `argv`; `shellArgv` applies only to the attached native shell and is carried into that
command's permission metadata. See [ADR-0019](adr/0019-shell-argv-prefix.md).

Host selection is the intersection of the two optional filters:

1. Start with `hosts` when present, otherwise with every registry host.
2. Keep only hosts that carry every tag in `requires`.
3. At least one host must remain.

`hosts` is an escape hatch, not the normal way to describe a project. It is useful when a project
must run on one specific machine. An explicit alias must exist in the registry and must satisfy
`requires`; an empty array is an error (omit the key to use every host). `roots` may only name a
host that survives the selection. `requires` is the preferred restriction: it says what the work
needs, so a machine added later with the same tags becomes eligible without editing the project.

`tug init` registers the machine globally and writes no `hosts` allowlist for a new project, so
the project follows the registry. `tug init` in a project that already has an allowlist adds the
named machine to it.

Adding a host to the registry extends every project without an allowlist; a project with one is
unchanged. Removing a host is refused while another project names it in `hosts` or `roots`;
implicit projects simply follow the remaining registry. Changing a tag is a global capability
change: a project whose `requires` no longer matches any host fails with an error naming the
missing tags.

Unknown keys are an error.

## Project identity

The project settings file is keyed by `sha256(remote.origin.url without .git)`, so clones and
worktrees share the same local project settings. Without a git remote, the canonical workspace path
is used. Moving a non-git directory therefore creates a new settings identity. A checkout-scoped
workspace id also includes the canonical checkout path, so two checkouts never share a replica by
accident. A file written by the panel, `tug init` or `tug_init` over an existing host registry
records `scope: "checkout"` and keeps that guarantee. An explicit `tug init --scope name` file uses
its `name` and remains opt-in sharing.

The remote URL is a grouping heuristic, not a global repository identity: SSH and HTTPS spellings of
the same repository do not share settings, and identical relative URLs can collide. A change to
`origin` changes the settings identity; a move with the same `origin` keeps the settings but not the
checkout-scoped workspace id.

### Repository subtree sources

A project may select a subtree of its repository instead of the toplevel:

```json
{
  "version": 1,
  "name": "api",
  "scope": "checkout",
  "source": { "kind": "subtree", "path": "services/api" },
  "excludes": ["target/"],
  "env": {},
  "shell": "bash"
}
```

The effective workspace root, `dir`, is `<toplevel>/<path>`; excludes, `only`, scanning, status,
sync and relative tool paths are all relative to that root. `source.path` must be relative to the
git toplevel, non-empty, and use canonical POSIX spelling: no leading or trailing `/`, no `.`, `..`
or empty segment, no backslash. It must name an existing directory when the project is loaded, and its real path must stay inside
the repository; a symlink that escapes the toplevel is refused.
`source.kind` is a discriminator: `subtree` and `attached` cannot be combined, and an unknown kind,
an empty path or a file is `config-invalid`. A subtree project requires a git checkout; without one
`tug init --subtree` is refused and loading such a project is `config-invalid`.

The identity is `H(remote || "\0" || subpath)`, where `remote` is the normalized origin URL
without `.git` and `subpath` is the canonical POSIX path below the toplevel. Without a git remote it
is `H(realpath(<toplevel>/<path>))`. A project without `source` keeps the previous identity
`H(remote)` or `H(realpath)`; existing project files and ids are unchanged. The workspace id still
adds the canonical root, so two worktrees of the same repository share the project file but get
different checkout-scoped ids and replica pools. `scope: "name"` shares the workspace id as before.

Lookup walks upward from the session directory to the git toplevel, inclusive. At each directory it
checks, in order:

1. an explicit human binding at `<configDir>/bindings/<sha256(realpath)>` with content
   `{"version":1,"projectId":"<32hex>"}`;
2. the computed id for that directory (`H(remote)` at the toplevel, `H(remote || "\0" || subpath)`
   below it, or `H(realpath)` without a remote).

The nearest directory with an existing project file wins. A session in the repository root therefore
finds the root project, a session in `services/api/src` finds a project rooted at `services/api`, and
a session in a sibling subtree does not find it. Without git there is no upward search: only the
exact directory is checked, first with its binding and then with `H(realpath)`.

`tug init --subtree <path>` resolves the path against the git toplevel (not the current directory)
and creates the subtree project. `tug init --id <32hex>` writes the binding and uses that identity
instead of the computed one; it is the only writer of `bindings/` and never writes into the
repository. An explicit id that would shadow an existing computed project or a different binding is
refused with `config-invalid`; no file is overwritten silently. `--subtree` and `--id` cannot be
combined with `--attach`, `--from` or the host-registration form (`--ssh`/`--node` and related
flags); the CLI reports `usage`. The `tug_init` tool has `subtree` but no `id`, so binding an
arbitrary identity stays a human decision.

Subtree and `only` are different tools: a subtree **re-roots** the tree, so `../shared` outside it is
not reachable, while `only` keeps the repository layout and hides prefixes inside the managed root.

### Self-init and recovery

`tug_init` (and `tug init` with an existing alias, or
`--from`/`--requires`/`--excludes`/`--subtree`) creates the missing project file from the local
host registry. It never writes the repository, never changes `hosts.json` and never adopts an
unmanaged replica. The sources are, in order:

1. `from`: a previous remote URL or a 32-hex project id. Its settings are copied to the new project
   id; the source is never moved or deleted. A name-scoped source is refused by the tool; the CLI
   may copy it with `--force`.
2. An equivalent spelling of the current `remote.origin.url`: `https://H/P`, `https://H/P.git`,
   `git@H:P`, `git@H:P.git`, `ssh://git@H[:22]/P` and `ssh://git@H[:22]/P.git`. Exactly one
   existing project file is copied. More than one is refused with the ids listed.
3. A fresh project. It is created only with an explicit `excludes` list (`[]` is allowed); Tug
   never invents a default.

A `--subtree` creation follows the fresh path and additionally writes `source:{kind:"subtree",
path}` and roots the project at that subtree. `--id` is the CLI-only explicit identity for the same
directory; the tool never sets it.

The new file is always `scope: "checkout"`, named from the effective workspace directory, and
carries no `roots` or `rootBase`. A copied project keeps its requirements, host filter, excludes, environment
and shell; per-host replica roots belong to the old identity and are not inherited. The host list
is the explicit `hosts`/`requires` selection when given, otherwise the project follows the whole
registry. An unknown alias or tag is an error. The create is exclusive: mode `0600`, a temporary
file linked into place, and concurrent calls produce one `created: true` and one `created: false`.

The tool asks for the dedicated `tug.init` permission before writing; a denial leaves no file. An
existing project file is returned unchanged and asks for no permission. `tug_init` creates the
project beside a stray legacy file; loading configuration refuses that file until the project
exists. An OpenChamber internal chat directory is refused and points to scratch.

Use `--scope name` when a team intentionally wants one identity across checkouts. That remains a
human-only CLI decision, as do host registration, retargeting, `allow`/pool limits, `--adopt`,
`--accept-root`, `tug default` and `--force`.

## Default workspace for projectless chats

OpenChamber can open a chat without a project. Its location is then an internal chat-data
directory, not a repository. Tug uses `defaults.json` for that case:

```json
{
  "version": 1,
  "directory": "/home/philipp/dev/nixfiles"
}
```

```bash
tug default /home/philipp/dev/nixfiles   # set it
tug default                              # show it
tug default --clear                      # remove it
```

The default is a real project directory; Tug loads that project's normal split configuration.
It is consulted **only** for OpenChamber internal chat directories. A real project without Tug
configuration is `CONFIG_MISSING` until `tug init` or `tug_init`; it never borrows another project.
`tug_hosts` and `tug_jobs` also work in a projectless chat without a default.

## Scratch and ad-hoc transfers

A projectless chat can run without any workspace by selecting an explicit scratch target. Scratch is
a private remote directory per session, not a replica:

```text
~/.cache/tug/scratch/<session-hash>
```

It has no source tree and no normal sync lifecycle. On a replica-pool agent it is registered with
`workspace.open {unmanaged:true}`, so it has no state directory, manifest or journal; an old agent
keeps the previous managed empty-workspace registration. If a pre-0.13 agent created managed state
for the same `scratch-` id and root, the first unmanaged open converts it once by renaming the state
directory to `<id>.managed-legacy` and removing its `state.json` marker. A non-scratch id is never
converted. A controller that finds a pre-0.16 entry registered at any
`<...>/scratch/<digest>` root adopts that registered root instead of failing: an old unmanaged
`scratch.json` entry opens there, and an old managed entry converts once on the same open; the
agent's registry decides the root. New scratch ids use `~/.cache/tug/scratch/<hash>`. Upload a file into scratch, run a command there, then download the result. The same `scratch` id is stable for the session. A command may still access absolute paths
such as `/tmp`; scratch is the safe default working directory, not a sandbox. The agent's
`transfer.put` is a root-relative file write; "uploads only into scratch" is enforced by the CLI and
plugin, not by a separate agent identity. Scratch persists until its directory and agent state are
removed; there is no automatic quota or garbage collection in this release.

```text
tug upload ./report.md --host workstation --to report.md
tug run --scratch --host workstation -- python report.py
tug download result.json --host workstation --dest ./result.json --scratch
```

Transfers are limited to one regular file. Directories, symlinks, devices, FIFOs and sockets are
refused. Each transfer verifies a SHA-256 digest, writes atomically, does not overwrite by default,
and streams in bounded memory. Uploads are accepted only for scratch; downloads can read scratch or
an existing replica. A workspace read names one replica: pass `replicaId`/`--replica`, or let the
controller use the only replica. With more than one replica and no id the read is refused with
`REPLICA_REQUIRED` and the replica list instead of silently reading replica 0. A transfer into a replica root is outside the sync manifest and therefore not
tracked by the next workspace sync.

On the local side a transfer path is authorized and opened by its real path: a symlinked parent,
including the OS's own `/var` and `/tmp` aliases, resolves to the canonical directory, and the
permission descriptor, `expectedTarget` and the file actually opened all use that canonical path.
A source symlink resolves to the canonical regular file; a symlink at the final **destination**
component is still `PATH_UNSAFE`. The parent `dev`/`ino` binding and the pre-write recheck remain
the protection against a redirect between approval and write, and they now bind the real parent.
The remote rules above are unchanged: the agent still refuses a remote path that traverses or ends
in a symlink.

The workspace's `status`, `sync plan`, `sync inspect`/recovery inspection and `fetch` paths are
read-only. A plan is a read-only preview, works even before the first apply, and never writes a
transaction journal. On a host without a replica these paths report that it does not exist; they
never create a root or a state entry. `sync apply`, an upload and an explicit `run` create the
replica.

## Resolution order

1. the split project configuration above, keyed by the project id
2. for an OpenChamber internal chat directory only: the default project from `defaults.json`

`--config` and `TUG_CONFIG` were removed in 0.19 and fail at startup. So does every `FLEET_*`
environment variable; unset it and use the `TUG_*` spelling.

## Legacy workspace files

`tug.json` and `fleet.json` are no longer read. When no split project file exists and either file is
present in the project root, loading reports `config-legacy` and names the file. The hint is built
from the legacy file's first host but the file is never loaded: run `tug init --host <alias>` when
the host is already in the registry, or `tug init --host <alias> --ssh <user@host>` (plus `--root`
when the legacy file records one), then delete the file. `tug init` itself creates the split project
beside the legacy file; after that the legacy file is ignored, so deleting it is only cleanup.

No settings migrate automatically. A set `TUG_CONFIG`, `--config` or any `FLEET_*` variable is a
startup error, not a fallback.

The OpenChamber panel saves the split format locally and never writes to the repository. It loads
both documents independently, so a new project keeps the existing host registry and a project with a
missing host remains editable. A save carries the revision it loaded; a stale save is refused instead
of overwriting a concurrent change. Removing a host that another project names in `hosts` or `roots`
is refused. The host list shows whether a project follows the whole registry or an allowlist, which
hosts are eligible for its `requires`, and which explicit entries need attention.

## Excludes

Patterns use the rsync subset the agent implements:

| Pattern | Matches |
|---|---|
| `target/` | any directory named `target`, at any depth |
| `/dist` | `dist` at the workspace root only |
| `*.log` | basenames at any depth |
| `build/**` | the `build` directory itself and everything below it, at any depth |
| `**/tmp/` | any directory named `tmp` at any depth, including the directory itself |

`dir/**` matches the directory `dir` itself, not only its children. That is the agent's semantics
and the reason the controller evaluates the agent's compiled AST instead of a second matcher:
`build/**` excludes the entry `build` (a directory) and `build/x`, and also `pkg/build`.

A call may add patterns (`--exclude`, or `excludes` on the tool). The union is used for that
transaction and stored with the replica, so the next `exec`/`status` judges it against the set it
was synced with. Nothing is guessed from the project type; a plan names generated output it is about
to replicate, and the caller decides.

The agent is the single compiler: the controller asks it for the AST (`policy.compile`), scans
with a direct port of the agent's evaluator, and binds the plan token (`tug-plan-v3`, including
`matcherDigest` and `only`) to that AST. The agent recompiles the raw excludes and include prefixes
at `sync.begin` and refuses a different digest as `POLICY_MISMATCH` before any journal. There is no
controller-side matcher in protocol 1.4.

Patterns are compiled before `tug init` or a panel save writes the project. An invalid exclusion
is refused instead of producing a configuration the tools reject on the next read.

## Include only

`only` narrows a managed workspace to a list of anchored, literal path prefixes:

```json
{"excludes": ["target/"], "only": ["/services/api", "/docs/public"]}
```

| Prefix | Manages |
|---|---|
| `/services/api` | `services/api` itself, everything below it, and its ancestors (`services`) |
| `/docs/public/` | the same, with the trailing slash ignored |
| `/資料/ログ` | byte-exact UTF-8; `é` composed and decomposed are different prefixes |

Each prefix starts with `/`; a trailing `/` is stripped. `.`, `..`, empty segments, NUL and the
glob characters `*`, `?`, `[`, `]`, `\` are refused, and `/` alone is refused: an empty `only`
means the unrestricted tree. Entries are validated before a project is written, then deduplicated
and sorted by UTF-8 bytes. At most 4096 prefixes are accepted; each is limited to 64 segments and
4096 bytes. `tug init --only /services/api,/docs/public` writes the list; the project file
round-trips it unchanged.

A path is replicated only when it is inside a prefix or is an ancestor of one, and no exclude
matches it. Excludes always win, so `{"only": ["/services/api"], "excludes": ["secret/"]}` keeps
`services/api/secret` on the host and out of the replica. A path outside `only` is treated like an
excluded path: it is never written, deleted, repaired or entered, and it is not reported as
foreign.

Narrowing `only` behaves like adding an exclude: paths that leave the managed set are dropped from
the replica manifest but are **not** deleted, and a later scan does not enter them. Widening it
exposes the local paths that already exist on the replica; the plan reports them in `metrics.exposed`
and in the foreign list as `overwrite`, and the apply needs the same ownership grant as a lifted
exclusion (`grantOwnership`/`tug.own`). A grant is bound to the compiled matcher digest, which
covers both `excludes` and `only`, so changing the include set retires the old grant. An attached
project refuses a non-empty `only`, just as it refuses `excludes`.

An excluded path stays out of **every** remote replica, even when it exists in the local checkout.
That is deliberate: a pattern such as `.env`, `*.pem` or a local secrets directory keeps the file
off the node. An excluded entry is removed from the transaction's managed manifest before planning,
so it is never written or deleted; a local value already present on a replica survives (including
during background or foreground `sync:"never"`). A command must therefore not depend on an
excluded file being present in the replica; the omission is policy, not a sync gap. Include the
value through the host's `env` or a declared secret when the command genuinely needs it.

A workspace `tug exec` (the CLI alias of `tug run --sync never`, and `tug_run` with
`sync: "never"`) is a `run sync=never`: the claim carries the project's excludes, verifies and
repairs the committed manifest filtered by them, and never touches an excluded path. A changed
exclusion takes effect on the next exec. A managed exec without the project sync policy is refused
with `INVALID_REQUEST` before any claim.

### Ownership grants

Ownership is not a project setting. A replica that Tug created owns its whole non-excluded area,
so ordinary new paths need no consent. An adopted replica owns only what it recorded at adoption
plus paths that do not exist; anything that appeared later is foreign, and a sync plans it as a
delete or overwrite. Removing an exclusion can expose an existing local value to an overwrite on
any replica.

`tug_sync`/`tug sync` without a grant reports `OWNERSHIP_REQUIRED` and lists the paths; it never
deletes or overwrites them. `tug_sync` has a `grantOwnership` flag, and `tug workspaces own`
plans, lists and then grants with `--yes`. On the tool path, `grantOwnership: true` asks for
`tug.sync` and then a separate `tug.own` approval whose descriptor carries the matcher digest,
foreign digest, count and sample paths from a read-only plan; the apply reuses that plan token. A
strict user can therefore allow `tug.sync` but deny `tug.own`, which blocks the grant. The grant is
durable per compiled matcher: later foreign paths under the same excludes are covered, while a
different exclusion set needs a new consent. A policy change whose ownership set is empty needs no
grant. Every 1.3 sync consults this; there is no plain claim or lease sync path. Excluded and mount
paths are never swept, and a directory that still holds retained content is reported as retained
instead of being scheduled for deletion. A delete path that changes between the plan and the commit
is reported as `sweepSkipped`; an ownership overwrite that was replaced is a recoverable
`PLAN_MISMATCH` instead of writing over the replacement.

## Replica root

The default is `~/.cache/tug/<project-name>`. A per-project `roots` entry overrides it
for one host.

The root must be a dedicated directory. The agent refuses `/`, system directories, the node's home
and any path with fewer than two segments, because commit deletes paths.

## Agent path

`TUG_AGENT_PATH` (default `tug-agent`) or `--agent-path` names the binary on an SSH node. It must
be found in the SSH user's `PATH` or given as an absolute path without spaces. An iroh connector
fixes the agent argv and environment itself; the controller does not choose the agent path for an
iroh host.

## Scan cache

The controller can cache the SHA-256 digest of regular files it has already hashed for a scan root,
so a warm run does not read unchanged file content again. The cache is advisory and **on by default**
since 0.16.5.

| `TUG_SCAN_CACHE` | Behaviour |
|---|---|
| unset, `on`, or any other value | load and save the cache; a cached digest is used only when the file's identity matches |
| `off` | no cache; the scan is the 0.16.3 scan |
| `verify` | use the cache and hash every file; mismatches are reported and the fresh digest is used |

The directory is `<TUG_STATE_DIR or ~/.local/state/tug>/scan-cache/v1/`, one file per real scan-root
path. It is owner-only (`0700` for the directory, `0600` for the files), checksummed, never read
through a symlink and discarded whole on any validation failure. It is safe to delete at any time;
the next scan rebuilds it. It is not written into the repository and is not shared by different
worktrees (the key is the real path). A cache failure never fails or changes a run.
`TUG_SCAN_CACHE=verify` hashes every file even on a hit and is the trust check for a rollout; `off`
is the revert to the 0.16.3 scan. The counters are in `tug run --json` and `tug_run` metadata
(`scan.cache`, `scan.saved`, `scan.hits`, `scan.hashed`, `scan.verifyMismatches`).
