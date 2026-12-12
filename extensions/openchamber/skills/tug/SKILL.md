---
name: tug
description: Run a command on a remote machine through Tug. Use when a build, test suite, or other command needs more CPU, memory, disk, or a different OS than this machine, or when the project is a Tug remote workspace.
---

# Tug

Tug runs one command on a machine that has the resources, while the session stays here. The
workspace is replicated first, so the command runs on the same bytes you see locally.

## Default path

- Use `tug_run` for the work. It scans the local checkout once, synchronizes when something
  changed, and executes the command there. Do not ask the user to run a Tug CLI command.
- Leave `host` unset (or `auto`) unless the user named a host. `host=auto` keeps the tagged hosts
  that pass the project filters, prefers a warm replica, then free space, and skips an unreachable
  host with its reason.
- Use `background: true` for a build or test that takes more than a couple of minutes. End the
  turn after the tool returns the job id; the terminal state wakes this session. Inspect a job
  with `tug_jobs` / `tug_job_status`, stop it with `tug_job_cancel`.
- Put the whole multi-step command in one `argv` (for example `bash -lc '...'`). A replica keeps
  files between runs, but shell state does not.

## First run in a project

- `CONFIG_MISSING` means the project has no local Tug file. Call `tug_init` with explicit
  `excludes`; it creates the project file from the existing host registry and never writes into
  the repository. Do not ask the user to edit JSON.
- `HOST_NOT_ALLOWED`, an empty host list, or no host at all is the one human step: the user adds
  and trusts the host in Tug settings. Say exactly that; do not try to register a host yourself.
- A git worktree of the same repository uses the same project file and gets its own workspace and
  replica pool. It does not need another `tug_init`.

## Remote workspace and attached source

- An attached project is not copied. Its native `read`, `write`, `edit`, `glob`, `grep` and
  `shell` already act on the remote tree; `tug_status` shows the attachment. Do not run a normal
  managed sync for it.
- For a managed workspace, `tug_status` shows replicas, the store and routing. A stale or missing
  derived replica heals on the next claim; only replica 0 can need `tug_recover`.

## Results

- Streams and the exit code come back with the run or the job record. For a file the command
  produced, use `tug_fetch` or `tug_download` after the claim is released; a file cannot be read
  while an exclusive job claim is active. Save it into the project so OpenChamber's Files/Changes
  can show it.
- Prefer a Tug tool over a local shell for anything the user asked to run remotely. The tool
  result carries the host, replica and sync state; a raw shell command would not.

The tool descriptions own the per-tool contract. This skill only names the flow between them.
