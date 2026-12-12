# ADR-0019: shell argv prefix

**Status:** accepted (0.20.0)

## Context

An attached project runs the native `shell` command through the controller. The historical
`shell` field (`bash|sh|dash|zsh`) fixed the interpreter and always appended `-c`. Projects with a
login shell or an extra interpreter flag had no way to express that, and hard-coding a shell string
would make the permission descriptor and the executed argv disagree.

## Decision

A project may set `shellArgv: string[]` instead of `shell`. The command is appended as the **last**
argument and stays one argument: `[...shellArgv, command]`. The default is `["bash","-c"]`. The
legacy `shell` scalar remains a byte-compatible alias and maps to `[shell,"-c"]`; setting both is
`config-invalid`. Validation requires a non-empty array of non-NUL strings with a non-empty first
element; later arguments may be empty. No shell parsing, glob expansion or `-c` requirement is
introduced.

Only the attached native shell uses the prefix. Managed `tug_run` and `tug exec` keep their free
`argv` and never apply `shellArgv` implicitly. The controller permission descriptor and metadata
carry the same `[...shellArgv, command]` that is executed. The background cross-root workdir retry
adds the secondary root and resolved cwd to that same argv and asks again with the secondary
permission key; it does not retry for a missing `resolved`, another code or a second hop.

## Consequences

- A project can use a login shell (`["bash","-lc"]`) without changing the permission model or the
  agent protocol.
- Existing `shell` projects keep their exact behavior; `tug init` still writes `shell`.
- A custom prefix is visible in status, hosts and the panel when it differs from the default.
- Managed execution remains an explicit argv and does not silently grow a shell layer.

## Alternatives rejected

- **Parse a shell string.** It would create a second command language and make the permission
  descriptor diverge from the executed argv.
- **Apply the prefix to managed `tug_run`.** Its argv is already explicit; an implicit shell would
  change byte-identical behavior.
- **Keep both `shell` and `shellArgv` authoritative.** Two sources would disagree after one edit.
