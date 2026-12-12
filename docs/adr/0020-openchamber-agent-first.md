# ADR-0020: agent-first OpenChamber surface

**Status:** accepted (0.21.0). Amends ADR-0004 (the extension is a panel as well as a plugin) and
uses the public OpenChamber extension SDK described in ADR-0017's 2.8 host.

## Context

Tug is only useful when the agent uses it. A person must be able to see what the fleet is doing and
change the few settings that are theirs, but no setting, panel or click may be a prerequisite for
an agent run. The 0.20 extension had a rail panel that edited two JSON documents and a host-drawn
Work Status section. A host-drawn section receives only `directory` and `locale`; it cannot show
the jobs of the chat it sits in. Adding `sessions` and `marks` to the manifest changes the approval
list once, so those changes belong in one release, not drip-fed.

OpenChamber 2.8 offers a frame-based Work Status section, sidebar marks, agent skills, and a
sessions capability for projects, worktrees and session parents. A frame section gets the same
sandbox, directory, session, grants and service as a panel. Marks need a service with
`keepRunning`; they live only as long as that process.

## Decision

### One human step

Registering and trusting a host is the only step that remains human: the host registry, the SSH
host key and the `tug-agent` installation. The panel owns that step. Everything else is the
agent's job with the existing tools:

- `CONFIG_MISSING` → `tug_init` with explicit excludes (the `tug.init` permission still asks).
- host choice → `host=auto` and host tags, not a name in the prompt.
- a git worktree of the same repository uses the same project file and gets its own workspace and
  pool; no second `tug_init`.
- recovery → `tug_recover`; background results → the normal session wake.

A surface may replace a person-only operation when the click is the consent (add a host, trust a
fingerprint, cancel a job, inspect recovery, run GC dry). It never answers an agent's permission
request, never sets an allow/auto policy, and never starts a run without an owning session.

### Surfaces

- **Rail panel — setup and trust.** Hosts with doctor facts and a guided add flow (SSH or iroh,
  tags, `allow`, pool limits), a fingerprint check and known-hosts trust after confirmation; the
  project form (host selection, `requires`, `excludes`, `only`, env names, shell) with a read-only
  plan preview; attachments and the default workspace are listed. Raw JSON remains under
  *Advanced*.
- **Work Status frame — this chat.** Pool and host rows, the jobs of this session, and the jobs of
  its child sessions when `sessions` is granted; a child row opens its session. Empty states point
  to the panel when no host exists and name `tug_init` when only the project file is missing.
- **Sidebar marks — ambient.** One mark per session with a live Tug job, derived from the
  supervisor's records. A mark disappears when the job terminates; the wake message carries the
  result.
- **Tool cards — results.** The per-call result keeps its host, replica and sync state. Artifacts
  stay `tug_fetch`/`tug_download` after the claim is released; the project's Files/Changes show
  them.
- **Skills — the agent's flow.** The skill names the sequence between tools (first run, worktree,
  background, attached source, artifacts); the tool descriptions keep the per-tool contract.

Not built: a fleet store in extension storage, a second configuration owner, UI execution of
agent permission prompts, a wake path through `waits` or `sessionControl`, runs from file/diff
actions, and a separate jobs page. A later full-screen page is reserved for fleet-wide prune once
Tug has `workspaces prune`.

### Approval bundle

0.21.0 adds `capabilities: ["sessions"]`, `marks: true`, `skills: "skills"`, and
`ssh-keyscan`/`ssh-keygen` to the service's `exec` scope. That is one re-approval. The status
section moves from host-drawn `source` to the frame `entry` without a new capability; the frame
keeps the previous rows and adds the session jobs.

### Host facts

The status frame gets the viewed chat's session from the UI store; `listSessions` synthesizes
`parentId` for `operator-child` and `workflow-agent` sessions from metadata, and worktree sessions
are enumerated with their project. The plugin writes its resolved configuration directory to the
runtime pointer and the service reads it, so `TUG_CONFIG_DIR` set only for OpenCode still points
both at the same files. A panel or Work Status service does not inherit `SSH_AUTH_SOCK`; an SSH
probe may fail while the agent's job path works. The panel reports that separately and trusts a
host key from a `ssh-keyscan` fingerprint, not by silently accepting it.

## Consequences

- Re-approval takes the plugin out of the managed config until the user approves the new list; the
  release notes say so.
- The Work Status frame runs only while the section is shown and expanded; marks cover the ambient
  view. Marks and the frame are not available in VS Code, mobile, or isolated spaces.
- The panel is a convenience over the CLI, not a second implementation: it calls the same config
  core and keeps the stale-save revision check. `--id` binding, `scope:"name"`, `--adopt`,
  `--accept-root`, workspace removal and agent installation stay CLI-only.
- A service that cannot see the SSH agent can still show job records and scan host keys; the run
  path, which carries the agent socket through the plugin request, is unaffected.
