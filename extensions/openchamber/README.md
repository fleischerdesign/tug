# Tug OpenChamber extension

This folder is a complete OpenChamber extension package. It uses only public OpenChamber SDK and OpenCode plugin APIs.

## Install

Prerequisites on the machine Tug connects to:

- `ssh` and `git` on `PATH`.
- `tug-agent` on the SSH user's `PATH` (release binary or `cargo install --path agent`).
- A writable replica root.

Then:

- In OpenChamber: Settings → Extensions → install this folder, the release
  `tug-extension-<version>.zip`, or the Git repository subdirectory
  `extensions/openchamber`.
- Approve the local service (`ssh`, `git`) and the OpenCode plugin permission. The extension appears
  as `tug`.
- In OpenCode without OpenChamber: install the `@fleischerdesign/tug` npm package and add
  `@fleischerdesign/tug/plugin` to the plugin list.

The extension contributes the Tug OpenCode plugin, native tool cards/tables, a guided host and
project panel, a session-aware Work Status section, sidebar marks for live jobs, and an agent
skill. It is a normal runtime extension, does not patch OpenChamber or OpenCode, and does not
require Nix.

## Configuration

Hosts are machine-level and shared by projects. A project selects aliases and owns its excludes:

```text
$XDG_CONFIG_HOME/tug/
  hosts.json
  workspaces/<project-id>.json
```

Use the panel's host form (SSH or iroh, tags, `allow`, pool limits) and project form; it writes the
same files as `tug init` and never the repository. The host form scans the SSH host key, shows its
SHA-256 fingerprint and whether that key is already pinned for this host and port in any
`known_hosts` file ssh reports, and offers *Trust this host* only for a key that is not pinned or
revoked. Trust pins on a single click once the fingerprint is shown; the service rescans and
refuses with a clear error if the host no longer offers that fingerprint, so it cannot pin a key
the user did not see. The service reads every `userknownhostsfile` and `globalknownhostsfile` path
that `ssh -G` reports (including `~/.ssh/known_hosts2` and `/etc/ssh/ssh_known_hosts`), and writes
only to the first user file. The scan uses the `HostName` that `ssh -G` resolves (the name ssh
connects to), while the known_hosts check, the pinned line and the `ssh-keygen -R` hint use
`HostKeyAlias` when set, the name ssh looks the key up under. A `HostKeyAlias` is stored without a
port, so the alias alone is used even on a non-default port. Without an alias the spec is the host
for port 22 and `[host]:port` otherwise. Canonical `[host]:port` pins win; on a non-default port
OpenSSH consults a bare host pin only when that canonical lookup has no entry, and Tug resolves the
same effective pin. Within a tier ssh considers the offered keys in its configured
`HostKeyAlgorithms` preference order: in the canonical tier the first candidate whose type is
pinned decides, and in the bare tier only an exact pin of the first candidate counts, so Tug does
the same (verified against a live sshd on a non-default port). CA and revoked markers also apply
to the bare host on a non-default port.

A changed host key is refused: when the effective pin for this host and port is not one of the
offered keys, including a different key type, the panel names the pinned type, fingerprint and
known_hosts host field and offers no *Trust*, and the service rejects the write. Pinning a new key
type is therefore refused while any key is pinned; a rekey or type change needs the old entry
removed first. When the pinned field is literal, remove it with `ssh-keygen -R '<that field>'` on
the machine that runs the service, then Check again; wildcard, negated, quoted and hashed fields
need a manual edit of the known_hosts file. A conflict that came from the bare-host fallback is
reported separately: that pin applies to the default port, Tug will not add a second pin, and the
entry must be edited or removed by hand only if it really is the same service. Keys marked
`@revoked` are refused as well. A host whose trust comes from `@cert-authority` or
`KnownHostsCommand`, whose ssh config sets `ProxyJump`/`ProxyCommand`, or whose `HostName`/
`HostKeyAlias` is not a usable known_hosts name cannot be verified by Tug: Check names the reason
and Trust is refused. After a write Tug re-reads all reported known_hosts files and only reports
success when the key is actually pinned for the lookup host.
Removing a host and renaming an alias use an in-page two-step confirmation: the first click arms
the action and names the host (or `old → new` alias), a second click after a short delay and within
five seconds performs it, and any other click cancels. The frame is sandboxed without
`allow-modals`, so it uses no native dialog such as `confirm()`. Raw JSON remains under
*Advanced*. `tug_init` can create the project file from the existing registry without a new target.
The panel refuses a stale save and a host removal that another project still selects. The agent
runs work through the tools; `tug_run` synchronizes first when needed, so there is no user-facing
sync toggle. A chat without a project uses OpenChamber's
internal chat-data directory; the status section then uses the configured default workspace
(`tug default <project-dir>`) and names it, or shows “no project selected” when none is set. A real
unconfigured project gets a short hint that the legacy `tug.json` is not required.

The Work Status section is a frame, so it knows the chat's session. It shows the pool rows and the
jobs of that session, plus its child sessions' jobs when the `sessions` capability is granted. The
empty state with no host opens the panel; with hosts but no project it names `tug_init`, which the
agent can run. A sidebar mark shows one live job per session; it disappears when the job ends.

## Agent workflow

- `tug_init` creates the missing project file from the existing host registry; it never writes the
  repository or registry and never adopts a replica.
- `tug_run` is the normal execution tool: it synchronizes, runs, and returns a compact result.
- `tug_hosts` lists aliases and tags; `tug_run` accepts `host: "auto"` with tags.
- `tug_jobs` lists the session's background jobs; `tug_job_status` and `tug_job_cancel` inspect
  and cancel them. The agent ends its turn while a background job runs; the terminal record wakes
  the owning session.
- `tug_sync` remains for explicit plan/apply review and destructive changes.
- `tug_run` with `sync: "never"` is the low-level no-sync variant. The model-facing `tug_exec`
  tool was removed in 0.16.3; the CLI keeps `tug exec` as an alias.
- The packaged skill describes the flow between tools (first run, `host=auto`, background,
  worktrees, attached source, artifacts); each tool description keeps its own contract.
- A git worktree of the same repository shares the project file and gets its own workspace and
  replica pool; it needs no second `tug_init`.
- Attached sources are registered with the human-only `tug attach` commands and listed in the
  panel. They are never copied or synchronized.

## Background jobs

`tug_run` accepts `background: true`. It returns a `jobId` and the agent can end
its turn. When the job reaches a terminal state, the plugin uses OpenCode's official
`session.synthetic` API with `resume: true` to wake the same session. `tug_jobs`,
`tug_job_status` and `tug_job_cancel` list, inspect and cancel those jobs. A terminal job whose
notification was not delivered is re-notified once after a plugin restart.

The extension service launches a **detached local supervisor** with the app runtime. It owns the
SSH connection and writes atomic records under `~/.local/state/tug`; the plugin writes
start and cancel requests and reads the records. An OpenCode runtime restart, plugin unload or
location eviction therefore leaves the job running, and the new plugin instance resumes the session
when it finishes. The supervisor has no listener and no new credential. It uses the app runtime
(Bun or Electron-as-Node), so no system `node` is required.

If the service is not approved or not running, background jobs fall back to the runtime-bound
implementation and report `supervised: false`; there, an OpenCode restart interrupts the job. Very
long runtime-bound jobs need a project `experimental.location_idle_timeout` large enough for the
expected duration, or `false`.

An OpenChamber service stop or machine reboot removes the supervisor; the next plugin run marks the
job `interrupted` and the remote agent kills its process group when the SSH session closes. The
state directory is `0700` and its files are `0600`; request files carry environment values only
until the supervisor claims them. `TUG_SUPERVISOR=off` disables the detached path explicitly.

## Security

- `tug_init` asks `tug.init` before writing the project file; a denial leaves no file.
- `tug_run` evaluates `tug.run` and OpenCode `shell` permissions for the exact remote argv.
- `tug_sync` apply, the `tug.own` ownership grant and `tug_recover` use dedicated actions. A
  strict user can allow `tug.sync` but deny `tug.own`.
- `tug_fetch` evaluates `edit` and, outside the project, `external_directory`.
- Status and sync planning are read-only.
- A configured SSH host is a trust declaration; permissions are not a remote sandbox.
- 0.21.0 adds the `sessions` capability, sidebar `marks`, the packaged `skills`, and
  `ssh-keyscan`/`ssh-keygen` to the service's declared `exec` scope. That is one re-approval; until
  it is granted the extension is inactive and the plugin stays out of the managed OpenCode config.
- The host-key flow never accepts a key silently: the panel shows the scanned SHA-256 fingerprint,
  offers no *Trust* button for a key already pinned for this host and port, and only the *Trust this
  host* click appends it to the first user `known_hosts` file. The service rescans before writing
  and refuses when the fingerprint differs from the one the user saw. It reads every
  `known_hosts` file ssh reports, so a pin in a system file counts. It resolves canonical
  `[host]:port` pins before the bare-host fallback, in ssh's `HostKeyAlgorithms` candidate order,
  refuses any different effective pin including a different key type, any key listed as `@revoked`
  (also bare on non-default ports), and any host
  whose trust is CA-managed (`@cert-authority`, also bare) or command-managed
  (`KnownHostsCommand`). `ProxyJump`/`ProxyCommand` configurations and unusable
  `HostName`/`HostKeyAlias` values are refused because Tug cannot tell which name or machine ssh
  will use. A bare-pin conflict is not given an `ssh-keygen -R` hint because that entry belongs to
  the default port. After appending, it re-reads every reported file and fails unless the key is
  pinned for the lookup host. Removing the old entry is required before a rekey or type change can
  be pinned.
- Known follow-ups: `known_hosts` writes are append-only rather than symlink-aware/atomic rewrites,
  and hashed-vs-plain line normalisation is not attempted. With an explicitly configured
  `HostKeyAlgorithms` list ssh does not reorder candidates by pinned type; `ssh -G` output does
  not distinguish that from the default list, so the probe can report a later pinned type as
  known while ssh presents the first configured type and refuses (nothing is written, and the
  live probe still fails).
- A panel or Work Status service does not inherit `SSH_AUTH_SOCK`. An SSH probe can therefore fail
  while an agent job, whose request carries the socket, succeeds. The panel reports the probe
  separately and does not block the host on it.

## Surfaces and limits

- The Work Status section runs only while the panel is shown and the section is expanded. Marks
  cover the ambient view and are not drawn in VS Code, on the phone, or in isolated spaces.
- Marks cover jobs the detached supervisor owns; a job started while the service was unavailable
  lives in plugin storage and has no mark.
- The panel is a convenience over the CLI. `--id` binding, `scope:"name"`, `--adopt`,
  `--accept-root`, workspace removal and agent installation stay CLI-only.
- Both guest surfaces inherit the host's light/dark theme tokens (`--oc-*`) and rem type scale;
  they set no fixed pixel text sizes. The panel and Work Status frame scroll when the host clamps
  their height.

## Build

From the repository root:

```sh
npm ci
npm run build
```

The build refreshes `panel/main.js`, `service/main.js`, and `plugin/dist`. Commit those built assets so folder and Git installs work without running a build inside OpenChamber.
