# ADR-0018: `host=auto` derives from facts

**Status:** accepted (0.20.0)

## Context

`host=auto` selected the first registry entry that matched tags and `allow`. That is deterministic
but blind: an unreachable machine could win, a host with a warm replica was not preferred, and a
full filesystem was invisible. At the same time `doctor` reported only paths and versions, so an
operator could not see that the state root sat on NFS, where `flock`, `(dev,ino)` identity and the
stat cache are not reliable.

Both are diagnostic facts, not a new scheduling layer. The wire protocol stays 1.4: `doctor`
gains additive fields and a warning, and no new mandatory capability is introduced.

## Decision

### Doctor facts

`doctor` reports the identity state root and the workspace state root as
`{path, fsType, network, writable, freeBytes, totalBytes}`. On Linux `fsType` comes from
`statfs.f_type`; on macOS from `statfs.f_fstypename`. Known types are named; anything else is
`unknown` and is never guessed. `warnings` is an array of `{code, path, fsType, message}`. Protocol
1.4 defines one code, `STATE_FS_NETWORK`, for `nfs`, `nfs4`, `cifs`, `smb`, `9p`, `fuse.sshfs` and
`afpfs`. Both roots can be the same path; the warning is deduplicated by path. A failed stat call
reports `writable:false` and zero bytes rather than failing the report.

`tug doctor` prints protocol, agent version, os/arch, both paths, types, free/total and warnings.
`--json` returns the full per-host payloads. Exit code 8 means at least one warning; otherwise 0.
The standalone `tug-agent doctor` prints the same payload from the same function. `doctor` is not a
handshake contract: additive fields are allowed under protocol 1.4.

### Selection

`auto` applies only to `tug run` (CLI) and `tug_run` (tool). Every other command keeps an explicit
host, and `--host auto` there remains a usage error. Candidates are still filtered first by
`requires`, `allow` and `tags`. Among them:

1. **Reachability.** Every candidate is probed in parallel with a short per-host budget (5 s).
   Unreachable hosts are skipped and their reasons collected. The SSH `ConnectTimeout` is
   parameterized for the probe; normal connections keep the previous value.
2. **Warm replica.** When the caller already knows the desired manifest digest, a reachable host
   with any replica at that digest wins.
3. **Free space.** Otherwise the host with the largest `replica.rootFreeBytes` wins; without a
   replica or capacity, the doctor state-root facts are the fallback.
4. **Registry order.** Ties and missing facts fall back to registry order.

The selection is deterministic. There is no load balancer, no scheduling queue and no host-wide
quota. If every candidate is unreachable, the existing unreachable error path is used; its message
and details name every candidate and reason. No new error code is invented.

The digest is never obtained with a second scan. A foreground `tug run` that scans for its normal
sync scans once, then selects the host, then reuses that prepared scan for the sync and execution.
`sync=never` and `sync=plan` have no prepared scan and therefore select by reachability and space.
The background path with a prepared scan passes the same digest. A provisional connection may be
used to compile the matcher and scan; the matcher AST is portable across protocol-1.4 agents.

`tug_hosts` probes every listed host read-only and adds `reachable`, `reason`, `agent`, `state`,
`space` and `selected`. A failed probe never removes a host from the list. `selected` uses the same
rule, without a desired digest. The CLI `tug hosts` stays registry-only and byte-identical unless
`--probe` is given; without `--probe` it performs no network operation.

## Consequences

- A warm host is preferred without an extra scan; a full host loses to a healthy one; a dead host
  cannot win merely by being first in the registry.
- Operators see the state-root filesystem and get a warning before relying on a network filesystem,
  but nothing is blocked or rewritten.
- `tug_hosts` becomes a read-only live view, while `tug hosts` remains cheap unless asked to probe.
- Explicit hosts keep their exact previous path: no probe, no reselection, no new fields.

## Alternatives rejected

- **A new scheduler or load balancer.** It would add state and failure modes beyond diagnostics.
- **Probing before every command.** It would slow explicit operations and change established
  behavior for no benefit.
- **A second scan just for selection.** The existing run scan already produces the digest.
- **Refusing a network filesystem.** The warning is advisory; the operator decides.
- **Inventing an fsType for an unknown magic.** `unknown` is the honest answer.
