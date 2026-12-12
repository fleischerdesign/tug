# Test coverage

The ledger for [`edge-cases.md`](edge-cases.md). Rust tests run with `cargo test`; the controller
tests run with `npm test` and need `TUG_AGENT_BIN` pointing at the built agent. The clean-break
migration suite skips when `TUG_AGENT_PREV_BIN` names a v0.12.x agent; the 1.4 pair test uses the
same variable with a v0.19.x agent. Both prove refusals, not compatibility.

## Covered

| Area | IDs | Test |
|---|---|---|
| Framing, limits | PROTO-01, PROTO-06 | `agent/src/frame.rs` tests |
| Handshake, version, capabilities and pre-init | PROTO-03, PROTO-04, PROTO-05, PROTO-09 | `agent/src/session.rs` tests, `test/unit/client.test.js`, `protocol/fixtures/handshake.json` |
| JSON-RPC envelopes | — | `agent/src/rpc.rs` tests |
| Manifest digest, path validation | SYNC-05 | `agent/src/model.rs` tests |
| Exclude matcher (v1 excludes; v2 adds `only`) | SYNC-04 | `agent/src/model.rs` tests |
| Plan, commit, idempotence | SYNC-01, SYNC-02 | `agent/src/sync.rs` tests |
| Two controllers, lease release on death | WS-03 | `test/integration/failure.test.js` |
| Recovery after a dead controller | FAIL-01 | `test/integration/failure.test.js` |
| Crash during apply, forward recovery | SYNC-08 | `test/integration/failure.test.js` |
| Disk full during apply, forward recovery | FAIL-02 | `test/integration/failure.test.js` |
| Plan digest and blob corruption refusals | SYNC-06, SYNC-07 | `test/integration/failure.test.js` |
| Spool backpressure | EXEC-06 | `agent/src/exec.rs` buffer test |
| Generation precondition | WS-04 | `agent/src/sync.rs` tests |
| Exec output, exit code | EXEC-01, EXEC-02 | `agent/src/exec.rs`, `session.rs` tests |
| Timeout, cancel | EXEC-03, EXEC-04 | `agent/src/exec.rs` tests |
| Disconnect cancels the process group | EXEC-07 | `test/integration/protocol.test.js`, `agent/src/exec.rs` |
| Credit-controlled streams | EXEC-06 | `session.rs` pump tests |
| Artifact stream and digest | ART-01, ART-02 | `session.rs`, `test/integration/protocol.test.js` |
| Controller end-to-end | CTL-02, CTL-04 | `test/integration/protocol.test.js`, `test/integration/pool.test.js` |
| Manifest digest path-byte order | CTL-01 | `test/unit/workspace.test.js`, `test/integration/pool.test.js` |
| One claim across sync+exec, supplied-claim lifecycle | CTL-05 | `test/unit/operations.test.js`, `test/integration/pool.test.js` |
| True concurrency across two sessions | CTL-06 | `test/integration/pool.test.js` |
| Affinity and preview target | CTL-07 | `test/integration/pool.test.js` |
| Desired-state plan token and invalidation | CTL-08 | `test/unit/operations.test.js`, `test/integration/pool.test.js` |
| Background preparation order and pin failure | CTL-13 | `test/unit/background.test.js` |
| Pin TTL, unpin after start/failure/cancel/shutdown, supervisor fallback unpin | CTL-14 | `test/unit/background.test.js`, `test/unit/supervisor.test.js` |
| Exhaustion backoff, 10-minute window, cancel during backoff, no retry for other errors | CTL-15 | `test/unit/supervisor.test.js` |
| GC references, pins, journals, shared lock | CTL-16 | `agent/src/store.rs` tests, `test/integration/pool.test.js` |
| Scratch upload/download through the unmanaged open | CTL-17 | `test/integration/pool.test.js` |
| Host pool policy defaults, caps and rejection | HOST-12 | `test/unit/config.test.js` |
| Host pool policy reaches `replica.claim` and the supervisor request | HOST-12 | `test/unit/operations.test.js`, `test/unit/supervisor.test.js` |
| Reflink-or-copy: bytes, mode, distinct inode, blob integrity, monotonic mtime | SYNC-24 | `agent/src/sync.rs` tests |
| Transport stderr in an initialize failure | PROTO-08 | `test/unit/client.test.js` |
| GC duration parsing, dry-run default, CLI flags, pool summary and status shape | CTL-19 | `test/unit/status.test.js`, `test/unit/cli.test.js`, `test/unit/plugin.test.js` |
| Replica addressing, ambiguous read, stale replica 0, old agent | CTL-20 | `test/integration/pool.test.js` |
| Never-idle derived creation, background never pin/publication | CTL-21 | `test/integration/pool.test.js`, `test/integration/pin-lifecycle.test.js`, `test/integration/legacy-state.test.js` |
| Baseline recovery, store completion, adopt and old state-data load | CTL-22 | `test/integration/legacy-state.test.js`, `agent/src/stat.rs`, `agent/src/sync.rs` |
| Fresh-connection store ops and real unpin on cancel/shutdown/deadline | CTL-23 | `test/integration/pin-lifecycle.test.js`, `agent/src/session.rs` |
| Scratch state migration and CLI scratch fetch | CTL-24 | `test/integration/legacy-state.test.js`, `agent/src/session.rs`, `test/unit/cli.test.js` |
| Supervisor protocol-4 lock/discovery coexistence with protocol 5; 3 and 6 unrecognised | CTL-25 | `test/unit/health.test.js`, `test/unit/supervisor.test.js`, `test/unit/supervised.test.js`, `test/unit/iroh-transport.test.js` |
| Cancel during start attempt | CTL-26 | `test/unit/supervisor.test.js` |
| Materialization policy | CTL-27 | `test/unit/operations.test.js`, `test/unit/background.test.js` |
| Release retry, stable CLI owner, claim-probe race | CTL-28 | `test/unit/operations.test.js`, `test/integration/pool.test.js` |
| Never snapshot materialization and ghost deletion | CTL-29 | `test/integration/pin-lifecycle.test.js` |
| Stale-baseline content hashing | CTL-30 | `test/integration/legacy-state.test.js`, `agent/src/stat.rs` |
| Protocol-4 drain handover while protocol 5 runs new work | CTL-31 | `test/unit/supervised.test.js`, `test/unit/iroh-transport.test.js` |
| iroh host configuration, endpoint identity and helper argv | CTL-50 | `test/unit/iroh-transport.test.js` |
| iroh durable records, StartRequest shape and stub E2E | CTL-51 | `test/unit/iroh-transport.test.js` |
| Running job actual replica and output schemas | CTL-32 | `test/integration/pool.test.js`, `test/unit/plugin.test.js` |
| Old-agent explicit replica, unpin logging, lowered-cap visibility, read guarantees | CTL-33 | `test/integration/pool.test.js`, `test/unit/background.test.js`, `agent/src/pool.rs` |
| Commit hashing without a baseline, corrupt stat rebuild, corrupt authoritative files | CTL-34 | `test/integration/legacy-state.test.js`, `agent/src/sync.rs` |
| Metadata-only adoption and generation/manifest pair | CTL-35 | `test/integration/pin-lifecycle.test.js`, `agent/src/sync.rs` |
| Never materialization exclude filtering | CTL-36 | `test/integration/pin-lifecycle.test.js` |
| Deepest-first delete ordering | CTL-37 | `test/integration/legacy-state.test.js`, `agent/src/sync.rs` |
| Protocol-4 drain retry after a failed write | CTL-38 | `test/unit/supervised.test.js` |
| Same-replica/foreground never materialization policy and empty-digest skip | CTL-39 | `test/integration/pin-lifecycle.test.js`, `test/unit/operations.test.js` |
| Derived heal keeps untracked files for corrupt stat, wipes authoritative corruption; an unrecorded root is retained | CTL-40 | `agent/src/pool.rs`, `test/integration/pool.test.js`, `test/integration/recovery-safety.test.js` |
| Opportunistic claim-time idle eviction and release refresh | POOL-12 | `agent/src/pool.rs`, `test/integration/pool.test.js` |
| Root-only derived slot detection, counting, creation skip and `RECOVERY_REQUIRED` cause; empty slot keeps exhaustion | POOL-15, WS-16 | `agent/src/pool.rs` tests, `test/integration/recovery-safety.test.js` |
| Eviction hold without a birth time, without a recorded identity and for an adopted origin | POOL-16, INV-20 | `agent/src/pool.rs` tests, `test/integration/recovery-safety.test.js` |
| Adoption over a journal without state is refused with both paths | WS-17 | `agent/src/pool.rs` test, `test/integration/recovery-safety.test.js` |
| Claim identity recheck against sweep/recreation | CTL-41 | `agent/src/pool.rs`, `test/integration/pool.test.js` |
| Adopted-workspace foreground never, verifyOnly and SYNC_REQUIRED | CTL-42 | `test/integration/legacy-state.test.js`, `test/unit/operations.test.js` |
| Trash reclamation and failed-state-rename undo leaving other candidates intact | POOL-13 | `agent/src/pool.rs` tests |
| Policy-bound exec (a workspace exec is `sync=never`), refused without the project policy | EXEC-11 | `test/integration/exec-policy.test.js`, `test/integration/legacy-state.test.js` |
| Excluded untracked content survives adopted, created and background execs | EXEC-13 | `test/integration/exec-policy.test.js`, `test/unit/plugin-exec-policy.test.js`, `test/unit/cli.test.js` |
| A sync-less `OWNERSHIP_REQUIRED` is non-grantable and redirects to a sync | EXEC-14 | `test/integration/exec-policy.test.js`, `test/unit/operations.test.js` |
| Bun/Node scan conformance over both module roots | RUNTIME-01 | `test/integration/runtime-conformance.test.js` |
| Download inactivity watchdog and absolute budget, digest/size unchanged | XFR-10 | `test/unit/client.test.js` (`stream watchdogs`), `test/unit/operations.test.js` (`downloadFile uses the download watchdogs and still verifies size and digest`) |
| Local transfer paths resolve to their real path before authorization; final destination symlinks stay refused | XFR-11 | `test/unit/operations.test.js` (`transfer path policy`), `test/unit/plugin.test.js` (canonical source/target descriptors) |
| Native override routing status, `tug_status.routing` and the status-section warning | CTL-55 | `test/unit/attached-tools-output.test.js` (`attached routing status`), `test/unit/status-view.test.js`, `test/unit/routing-status.test.js`, `test/unit/plugin.test.js` |
| Latest OpenCode/OpenChamber contract check (daily, dispatch, release) | CTL-56 | `scripts/check-contract.mjs` |
| Interrupted claim idle accounting | POOL-14 | `agent/src/pool.rs` |
| Damaged replicas remain selectable and heal; corrupt c0 manifest is STORE_CORRUPT when reached | CTL-43 | `agent/src/pool.rs` tests |
| Replica list reports recovery only for human causes; live and self-healing journals are `state` | WS-15 | `agent/src/pool.rs` tests, `test/integration/recovery-safety.test.js` |
| verifyOnly drift with a missing blob is STORE_CORRUPT; with the blob it repairs | CTL-44 | `test/integration/legacy-state.test.js` |
| Begin modes noop/known/entries | CTL-09 | `test/unit/operations.test.js`, `test/integration/pool.test.js` |
| Scratch claim-less execution | CTL-10 | `test/integration/pool.test.js` |
| Clean-break refusal of removed agent fields and a 0.19 agent | CTL-11 | `test/integration/migration.test.js`, `test/integration/clean-break.test.js`, `test/integration/protocol-1.4.test.js` |
| v0.12 agent refused after one connection; v0.12 journal `STATE_TOO_OLD` untouched; 0.12 state data adopted; derived journal not wiped | CTL-45 | `test/integration/migration.test.js` with `TUG_AGENT_PREV_BIN` |
| v0.19 agent refused once; 0.19 controller handshake refused by the 1.4 agent | CTL-57 | `test/integration/protocol-1.4.test.js` with `TUG_AGENT_PREV_BIN` |
| One tool-surface table: unique rows, drift-checked refusals, status list, descriptions and attached instruction | CTL-58 | `test/unit/surface.test.js`, `test/unit/plugin.test.js` |
| Pool exhaustion holders, no retry | CTL-12 | `test/integration/pool.test.js` |
| Config validation | — | `test/unit/config.test.js` |
| Attached shell argv prefix, config mapping and the one background cross-root retry | SHELL-01…SHELL-03 | `test/unit/config.test.js`, `test/unit/attached-tools-output.test.js` |
| Agent fallback PATH and request-environment precedence | EXEC-16 | `agent/src/exec.rs` |
| Doctor state-root facts, fsType/network mapping and the fixed network warning | DOCT-01…DOCT-03 | `agent/src/fsinfo.rs`, `test/unit/operations.test.js`, `test/unit/cli.test.js` |
| `host=auto` reachability/warm/space selection, parallel probes and `tug_hosts` live facts | SEL-10…SEL-13 | `test/unit/hosts-resolve.test.js`, `test/unit/plugin.test.js`, `test/unit/cli.test.js` |
| Project self-init, equivalent remote spellings and `from` recovery | PROJ-05…PROJ-14 | `test/unit/config.test.js`, `test/unit/plugin.test.js`, `test/unit/cli.test.js` |
| Repository subtree sources: identity, upward search, bindings, worktrees, validation, sync root and descriptor/status output | PROJ-15…PROJ-20 | `test/unit/config.test.js`, `test/unit/plugin.test.js`, `test/unit/cli.test.js`, `test/integration/subtree.test.js` |
| `tug.own` split; strict deny blocks the ownership grant | — | `test/unit/plugin.test.js` |
| OpenChamber `ownWork` lineage and ancestor job access | — | `test/unit/session-access.test.js`, `test/unit/jobs.test.js` |
| Path validation | — | `test/unit/paths.test.js` |
| Plugin surface | — | `test/unit/plugin.test.js` |
| Host selection by registry, allowlist and tags | SEL-01…SEL-08 | `test/unit/config.test.js` |
| Explicit project files, CONFIG_MISSING and checkout identity | WS-07…WS-10 | `test/unit/config.test.js` |
| Host operation allowances | HOST-01, HOST-02 | `test/unit/config.test.js` |
| Supervisor version handover policy | HOST-03 | `test/unit/health.test.js` |
| Draining supervisor defers replacement | HOST-08 | `test/unit/health.test.js` |
| Read-only probes, lease binding, cwd safety | CTX-01…CTX-05 | `test/integration/protocol.test.js`, `test/unit/operations.test.js`, `test/unit/run.test.js` |
| Read-only preview, no journal, absent base | SYNC-11 | `test/integration/protocol.test.js`, `test/unit/operations.test.js` |
| Plan approval binds host, agent and source content | SYNC-12 | `test/unit/operations.test.js` |
| No-op apply keeps the generation | SYNC-13 | `test/integration/protocol.test.js` |
| One root per workspace id, nested and concurrent process opens | WS-11 | `test/integration/protocol.test.js` |
| Protocol 1.0 is refused before mutation | PROTO-07 | `agent/src/session.rs` tests |
| Approved root and base manifest are checked before provisioning | SYNC-14 | `src/protocol/operations.ts`, `agent/src/workspace.rs` |
| CLI mutation flags are fail-closed | CLI-01 | `test/unit/cli.test.js` |
| Draining supervisor is not available for new jobs | HOST-09 | `test/unit/supervised.test.js` |
| Read-only open never provisions | WS-12 | `test/integration/protocol.test.js` |
| Empty host allowlist and policy preservation | HOST-04…HOST-06 | `test/unit/config.test.js` |
| Upload/download permission paths | XFR-06, XFR-07 | `test/unit/plugin.test.js` |
| Supervisor drain refuses new claims | HOST-07 | `test/unit/supervisor.test.js` |
| Scratch and single-file transfer | CTX-06, XFR-01…XFR-05 | `test/unit/scratch.test.js`, `test/integration/protocol.test.js`, `test/unit/jobs.test.js`, `test/unit/supervised.test.js` |
| Default workspace for projectless chats | PROJ-01…PROJ-04, SEL-09 | `test/unit/config.test.js`, `test/unit/cli.test.js`, `test/unit/service.test.js` |
| Detached job store, locks, retention | — | `test/unit/job-store.test.js` |
| Supervisor state machine, queue, recovery, shutdown | — | `test/unit/supervisor.test.js` |
| Plugin half, notifications, cancel, fallback | — | `test/unit/supervised.test.js` |
| Service launcher, restart after supervisor death | — | `test/unit/service-supervisor.test.js` |
| 200k benchmark | FAIL-04 | `bench/workspace.mjs`, see `docs/benchmarks.md` |
| Large artifact (5 MiB, multi-frame) | — | `test/integration/protocol.test.js` |
| Manifest larger than one control frame | SYNC-15 | `test/integration/protocol.test.js` |
| Approved first apply provisions and commits | SYNC-16 | `test/integration/protocol.test.js` |
| Generated lease ids cannot collide | WS-13 | `test/integration/protocol.test.js` |
| File/directory/symlink transitions complete through one delete pass | SYNC-17 | `agent/src/sync.rs` tests |
| CLI rejects --sync/positionals/duplicates | CLI-02 | `test/unit/cli.test.js` |
| --apply=false never falls back to auto | CLI-03 | `test/unit/cli.test.js` |
| A non-empty unmanaged directory is `OWNERSHIP_REQUIRED`, not a recursive replacement | SYNC-18 | `agent/src/sync.rs` tests |
| Adopt M0 consent and post-adopt foreign paths | INV-01 | `agent/src/sync.rs` tests, `test/integration/invariant.test.js` |
| Durable per-matcher grant, canonical digest and fixture | INV-02 | `agent/src/sync.rs`, `agent/src/ownership.rs` tests, `test/unit/operations.test.js` |
| Created-root sweep and excluded/mount retention | INV-03, INV-11 | `agent/src/sync.rs` tests |
| Policy-removal overwrite and conservative missing policy | INV-04 | `agent/src/sync.rs` tests |
| Legacy state defaults to adopted | INV-05 | `agent/src/sync.rs` tests |
| Path-based classification: recycled inode, hardlink, rename | INV-06 | `agent/src/sync.rs` tests |
| Stat-cache independence of ownership classification | INV-07 | `agent/src/sync.rs` tests |
| Folded alias is never deleted; alias children match managed names | INV-08 | `agent/src/sync.rs` tests |
| Name probe, `NAME_COLLISION`, exact `Foo`/`foo`, preview hint vs claim probe | INV-09 | `agent/src/sync.rs`, `agent/src/probe.rs`, `agent/src/session.rs` tests, `test/integration/protocol.test.js` |
| File/directory/symlink type transitions | INV-10 | `agent/src/sync.rs` tests |
| Pure sweep deepest-first, replaced delete vs overwrite, retained directory, idempotent resume, mount, excluded walk | INV-11 | `agent/src/sync.rs` tests |
| `.tug-tmp-*` stays an ordinary name: foreign sweep in a created root, managed path survives, non-empty temp dir entered for a transition, adopted root needs the grant | INV-27 | `sync::tests::a_created_root_sweeps_a_stray_tug_temporary_as_foreign`, `sync::tests::managed_tug_temporary_names_are_ordinary_manifest_paths`, `sync::tests::a_temporary_directory_is_entered_for_a_directory_to_file_transition`, `sync::tests::an_adopted_root_needs_a_grant_for_a_foreign_tug_temporary` |
| Only invariant sweeps; claim/lease keep verify/repair; `ever_synced` keeps a command's output | INV-12 | `agent/src/session.rs` tests, `test/integration/invariant.test.js` |
| Root identity mismatch and unrecorded root retention | INV-13 | `agent/src/sync.rs` tests, `agent/src/pool.rs` tests |
| `tug workspaces own` list/dry-run/`--yes` | INV-14 | `test/unit/cli.test.js` |
| `workspace.list` managed/scratch/unreadable; `workspace.remove` plan, adopted/created/scratch rules, identity guards, retained orphans and rename rollback | WS-18…WS-25 | `agent/src/admin.rs` tests, `session::tests::workspace_list_and_remove_default_to_a_dry_run`, `test/unit/cli.test.js`, `test/unit/operations.test.js` |
| Non-UTF-8, special file and non-preserving rejection | INV-15 | `agent/src/sync.rs` tests |
| Full NFD and case folding | INV-16 | `agent/src/probe.rs` tests |
| Legacy lease keeps the file and succeeds without a sweep | INV-17 | `agent/src/session.rs` test, `test/integration/invariant.test.js` |
| One lease cannot start two jobs | EXEC-09 | `test/integration/protocol.test.js` |
| Lock loss stops supervisor claims | HOST-10 | `test/unit/supervisor.test.js` |
| Boolean false is an opt-out, not consent | CLI-04 | `test/unit/cli.test.js` |
| Ownership is rechecked before the remote start | HOST-11 | `src/protocol/operations.ts`, `src/supervisor/core.ts` |
| Symlink apply, symlinked parent refused | SYNC-10 | `agent/src/sync.rs` symlink tests |
| Journal identity without ctime; hardlinked siblings update, delete and are overwritten | SYNC-25, SYNC-26 | `agent/src/sync.rs`, `agent/src/stat.rs` tests |
| Crash mid-write with hardlinked siblings recovers | SYNC-27 | `agent/src/sync.rs` test, `test/integration/strategy-d.test.js` |
| Directory birth-time identity, post-commit adoption and a recreated desired directory | SYNC-28, SYNC-29, INV-19, INV-20 | `agent/src/sync.rs`, `agent/src/stat.rs` tests, `test/integration/recovery-safety.test.js` |
| Root identity classes, consent digest, journal/schema-3 remap and list preference | INV-13, INV-21, INV-22, INV-23 | `agent/src/workspace.rs`, `agent/src/sync.rs`, `agent/src/pool.rs` tests, `test/integration/recovery-safety.test.js` |
| Replica-0 consent through workspace.lease and `--accept-root` CLI parsing | INV-22 | `test/integration/recovery-safety.test.js`, `test/unit/cli.test.js`, `test/unit/operations.test.js` |
| Consent drops the journal ownership grant before resume (claim and lease paths) | INV-22 | `pool::tests::reaccept_root_clears_the_journal_grant`, `pool::tests::claim_consent_clears_the_journal_grant_before_resume`, `session::tests::workspace_lease_consent_clears_the_journal_grant` |
| Consent clears a state grant with no journal; workspace.lease txnId must name the journal | INV-24 | `pool::tests::no_journal_consent_clears_a_state_grant`, `session::tests::workspace_lease_requires_the_journal_txn_id` |
| Recover with acceptRoot and no journal names the sync form | INV-21 | `test/unit/operations.test.js` |
| Unresumable journal wins over root consent in replica.list; first materialization with a mismatched journal root is reported | INV-23 | `pool::tests::an_unresumable_journal_wins_over_root_consent_in_the_list`, `pool::tests::a_first_materialization_with_a_replaced_journal_root_is_reported` |
| acceptRoot rejected with plan/planToken | — | `test/unit/operations.test.js`, `test/unit/cli.test.js` |
| Root identity includes birth time; a reused inode is retained | INV-13 | `agent/src/pool.rs` test |
| Claim contention, affinity, holders, exhaustion | POOL-01…POOL-03 | `agent/src/pool.rs` tests |
| Stale c0 skipped by pool; explicit/no-alternative recovery; recovery lock | POOL-04, POOL-10, POOL-11 | `agent/src/pool.rs` tests, `test/integration/failure.test.js` |
| Claim-time eviction of idle created derived replicas with a strong identity only; held/0/weak identities survive; untracked removed | POOL-05, POOL-16 | `agent/src/pool.rs` tests, `test/integration/pool.test.js` |
| Recovery lock maps to replica 0 | POOL-06 | `agent/src/pool.rs`, `agent/src/session.rs` tests |
| Read-only replica list and liveness labels | POOL-07, WS-14 | `agent/src/pool.rs` tests |
| Pool policy persistence | POOL-08 | `agent/src/pool.rs` test |
| Manifest publish/load/corrupt fallback | STORE-01 | `agent/src/store.rs` tests |
| GC references, pins, journals, shared lock | STORE-02…STORE-04 | `agent/src/store.rs` tests |
| Legacy manifest backfill | STORE-05 | `agent/src/store.rs` test |
| Begin modes: noop, known, entries | SYNC-19 | `agent/src/session.rs` test |
| Drift detection and repair, stat cache | SYNC-20, SYNC-21 | `agent/src/pool.rs`, `agent/src/stat.rs` tests |
| Monotonic apply mtimes | SYNC-22 | `agent/src/pool.rs` test |
| Replica-targeted read-only preview | SYNC-23 | `agent/src/session.rs` test |
| Unmanaged scratch registration and claim-less exec | WS-31 | `agent/src/session.rs` test |
| Claim-covered exec and manifest precondition | EXEC-10 | `agent/src/session.rs` test |
| `exec.start` reports `repaired` as distinct paths (including a recreated empty directory and a transient engine+verify rewrite) and passes `sweepSkipped` through; later execs repair only | EXEC-12 | `session::tests::exec_start_reports_repair_and_sweep_skips`, `session::tests::exec_start_counts_a_restored_empty_directory`, `session::tests::exec_start_counts_a_restored_transition_once` |
| Artifact read from a derived replica | XFR-08 | `agent/src/session.rs` test |
| Managed transfers/artifacts hold the shared claim; an open upload blocks a claim until `stream.end` | XFR-09 | `session::tests::a_managed_claim_refuses_transfers_and_artifact_reads`, `session::tests::a_managed_transfer_get_holds_the_shared_claim_until_spooled`, `session::tests::a_managed_upload_holds_the_shared_claim_until_stream_end` |
| Clean break: 0.12 agent refused once, 0.12 journal `STATE_TOO_OLD`, old state adopted | MIG-01…MIG-04 | `test/integration/migration.test.js` with `TUG_AGENT_PREV_BIN` |
| Removed wire fields and one-contract claim/begin refusals | CB-01 | `test/integration/clean-break.test.js` |
| Transition repair, grant/refusal, crash matrix, blocked mandatory, root mismatch, exec filtering, per-pair alias | INV-03…INV-20 | `test/integration/strategy-d.test.js`, `agent/src/sync.rs` tests |
| Scratch TTL, origin/identity ownership, scratch lock, legacy adoption, statvfs preflight | WS-27 | `session::tests::scratch_ttl_sweeps_created_roots_but_keeps_adopted_roots`, `session::tests::a_running_scratch_job_blocks_removal_and_keeps_its_entry`, `test/unit/operations.test.js` |
| Scratch TTL never selects a directory with managed markers; adoption/reopen removes a stale marker | WS-27 | `workspace::tests::scratch_ttl_skips_directories_with_managed_markers`, `workspace::tests::a_managed_open_removes_a_stale_scratch_marker_once_state_is_durable` |
| Crashed `.remove-*` state and its root trash are collected by the next scratch open | WS-27 | `workspace::tests::an_unmanaged_open_collects_crashed_remove_leftovers` |
| A transfer.get holds its shared scratch lock until the file is spooled | WS-27 | `session::tests::a_transfer_get_holds_the_scratch_lock_until_the_file_is_spooled` |
| Optional workspace sizes with a shared walk budget | WS-28 | `admin::tests::size_walks_respect_the_entry_budget_and_do_not_follow_symlinks`, `test/unit/cli.test.js` |
| Removal plan under the lock, size walk outside it | WS-29 | `admin::tests::remove_measures_deleted_bytes_outside_the_registry_lock` |
| Removal guard treats a shared transfer/artifact holder as busy | WS-30 | `session::tests::workspace_remove_refuses_an_open_managed_upload` |
| Plan metrics, exposed paths and byte-order top prefixes | SYNC-30 | `agent/src/sync.rs` `plan_metrics_*` tests |
| Controller source report: special bits, special files, non-UTF-8 names, U+FFFD | SYNC-31 | `test/unit/workspace.test.js` |
| Include policy: outside paths untouched, narrowing, widening grant, matcher v2, plan token v3 | ONLY-01, ONLY-02 | `agent/src/model.rs` tests, `test/integration/only-policy.test.js`, `test/integration/matcher.test.js`, `test/unit/operations.test.js`, `test/unit/config.test.js`, `test/unit/attached-config.test.js` |
| Explicit replica eviction and CLI plan/apply | CTL-48, POOL-17 | `agent/src/admin.rs` `evict_*` tests, `test/unit/cli.test.js` |
| Advisory commit growth and replica capacity | CTL-49 | `session::tests::a_commit_records_advisory_growth_and_capacity`, `pool::tests::growth_does_not_recreate_a_removed_workspace` |
| Controller scan cache format, identity and file store | SCAN-02, SCAN-07, SCAN-08 | `test/unit/scan-cache.test.js` |
| Scan cache wiring: hits, racy, unstable, skew, verify, roots, failures, concurrency | SCAN-01, SCAN-03…SCAN-06, SCAN-09…SCAN-12, SCAN-16 | `test/integration/scan-cache.test.js` |
| `TUG_SCAN_CACHE` adapter policy | SCAN-14 | `test/unit/cli.test.js`, `test/unit/plugin.test.js` |
| Node/Bun scan-cache cross-read | SCAN-13 | `test/integration/runtime-conformance.test.js` |
| `runWorkspace` with the cache end to end | SCAN-15 | `test/integration/scan-cache.test.js` |
| Supervisor admission per host/workspace key and first-attempt retry window | CTL-46 | `test/unit/supervisor.test.js` |
| Policy save read-modify-write | CTL-47 | `pool::tests::a_policy_save_does_not_erase_a_concurrent_replica0_release` |
| Current-root journals never block startup; a Fleet state root refuses | MIG-05 | `agent/src/migrate.rs` tests, `test/integration/journal-startup.test.js` |
| Stat cache schema and survival across agent starts | MIG-06 | `agent/src/stat.rs`, `agent/src/migrate.rs` tests, `test/integration/stat-cache-startup.test.js` |
| One local scan per run (prepared scan, scan counters, phase timings) | CTL-52 | `test/unit/prepared-scan.test.js`, `test/unit/timing.test.js`, `test/unit/cli.test.js` |
| Claimed job process-group cleanup before the claim is free; scratch unchanged; setsid escape | EXEC-15 | `agent/src/exec.rs` tests, `test/integration/process-group.test.js` |
| Process drift diagnostic in status with its own permission | CTL-53 | `test/unit/processes.test.js`, `test/unit/cli.test.js`, `test/unit/plugin.test.js` |
| A claimed replica refuses a transfer read (artifact-under-claim is deferred) | ART-04 | `test/integration/artifact-claim.test.js` |

## Planned (the failure suite)

| IDs | Why not yet |
|---|---|
| WS-06 | Need a permission test |
| SYNC-09 | Two controllers mutating one replica (claim contention covers the selection side) |
| EXEC-05, EXEC-08 | Environment isolation test, crash-unknown |
| ART-03, CTL-03 | Artifact refusals, SSH argv unit test |
| FAIL-04, FAIL-05 | Large-workspace gate, traversal attacks (partial: path validation) |

## Output, logs and search (0.19.0)

| Area | IDs | Test |
|---|---|---|
| Bounded head/tail capture, marker and UTF-8 boundary | EXEC-06 | `test/unit/output.test.js`, `test/unit/exec-output.test.js` |
| Supervisor full logs, log states, retention/budget and bounded reads | JOB-07 | `test/unit/output.test.js`, `test/unit/job-store.test.js`, `test/unit/supervisor.test.js`, `test/unit/supervised.test.js`, `test/unit/job-status.test.js` |
| No attached controller deadline; timeout + 60 s grace | EXEC-03, EXEC-04, EXEC-07 | `test/unit/attached-exec-timeout.test.js` |
| Streaming grep/glob/listing cap, cancel, partial timeout | EXEC-06, FAIL-03 | `test/unit/attached-search.test.js` |
| Slow flood, 400 s no-timeout command and 600k search | EXEC-06, FAIL-03 | `test/slow/*.test.js` with `TUG_SLOW=1` |
| Attached background job through the supervisor, reload survival and bounded log reads | JOB-08, JOB-09, JOB-10 | `test/unit/attached-supervisor.test.js`, `test/unit/attached-plugin-supervisor.test.js`, `test/unit/attached-job-registry.test.js`, `test/unit/job-status.test.js`, `test/unit/supervisor.test.js` |
| Secondary attached roots: separate registrations, per-root identity, set mismatch, overlap, remove order | ATT-01 | `agent/src/session.rs` tests, `test/integration/attached-roots.test.js` |
| Cross-root symlink resolution, `resolvedRoot`, secondary permission key and one retry | ATT-02 | `agent/src/session.rs` tests, `test/integration/attached-roots.test.js`, `test/unit/attached-tools-output.test.js`, `test/unit/surface.test.js` |

## Additional references

These rows complete the ID ledger. They are not hand-counted; `npm run check:ledger` validates that
every edge-case ID appears here and that every referenced test path or Rust test function exists.

| Area | IDs | Test |
|---|---|---|
| Client-side sequence gap (server check covered) | PROTO-02 | `agent/src/session.rs` sequence validation; client gap case planned |
| Handshake fixtures for required capabilities | PROTO-05 | `protocol/fixtures/handshake.json` |
| Root guard | WS-01 | `agent/src/workspace.rs` |
| Unmanaged root refusal without adopt | WS-02 | `agent/src/session.rs` test |
| Stale and held journals do not block derived replicas | WS-05 | `test/integration/failure.test.js`, `agent/src/pool.rs` test |
| Permission modes are documented and checked by inspection | WS-06 | planned |
| Excluded directories are never entered during the sweep | SYNC-03 | `agent/src/sync.rs` test |
| Plan/commit under two controllers | SYNC-09 | planned |
| Environment isolation | EXEC-05 | planned |
| Crash leaves `unknown` | EXEC-08 | planned |
| Artifact refusals | ART-03 | planned |
| Fixed SSH argv validation | CTL-03 | `test/unit/transport-seam.test.js` |
| Excluded local paths are a documented policy | CTL-18 | `docs/config.md` |
| Pre-0.16 scratch root adoption | CTL-54 | `test/unit/operations.test.js`, `test/integration/scratch-root-adoption.test.js` |
| Reserved `.managed-legacy` workspace id | WS-26 | `agent/src/admin.rs` test, `test/unit/config.test.js` |
| Background job survives an OpenCode runtime restart | JOB-01 | live gate + `test/unit/supervised.test.js` |
| Old running record is interrupted, never resumed | JOB-02 | `test/unit/supervisor.test.js` |
| A new plugin instance can cancel an old job | JOB-03 | `test/unit/supervised.test.js` |
| Terminal job produces one resuming notification | JOB-04 | `test/unit/supervised.test.js` |
| Closing the session kills the remote process group | JOB-05 | `test/integration/protocol.test.js` |
| Runtime-bound fallback without the service | JOB-06 | `test/unit/supervised.test.js` |
| Spool mode and no environment in job records | JOB-07 | `test/unit/job-store.test.js` |
| A claim covers sync plus exec and rejects a second job | POOL-09 | `agent/src/session.rs` test, `test/integration/protocol.test.js` |
| Recover consent names the sync form when no journal exists | INV-25 | `test/unit/operations.test.js`, `test/unit/cli.test.js` |
| Unresumable journal wins over root consent | INV-26 | `agent/src/pool.rs` tests |
| Output flood stays bounded | FAIL-03 | planned |
| Symlink traversal is refused | FAIL-05 | partial: path validation |

## Rule

A new claim arrives with its test in the same commit. A planned row is a defect with a name, not a
promise in prose.

## Attached source (0.18.0)

- `agent/src/fsat.rs`: regular leaf, leaf/parent symlink with resolved, absolute-inside, alias
  spelling of a root, escape, dangling, 41-hop loop, FIFO, missing leaf/parent, create-parents.
- `agent/src/session.rs`: registration, status/list/remove keeping the root, missing registration,
  attached put with parents and mode, attached exec with `fchdir` cwd.
- `test/unit/attached-route.test.js`: relative/D/R routing, metadata exceptions, normalization,
  sibling `D2`, realpath alias, mixed command boundaries, patch split.
- `test/unit/attached-config.test.js`: source resolution, search clauses and flags, unknown
  attachment, invalid tokens, init guard, attachment add/remove.
- `test/unit/error-catalog.test.js`: every code the agent constructs exists in
  `protocol/errors.json`, with no duplicate catalog entry.
- `test/unit/attached-fallback.test.js`: a session lookup failure and a malformed project
  config are rethrown instead of delegating to the native executor; metadata exceptions rewrite
  `R/AGENTS.md` to `D/AGENTS.md` for read, write and edit.
- `test/unit/attached-route.test.js`: shell operators (`<`, `>`, `$(`, `;`, backticks) match a
  project path without a whitespace boundary.
- `test/unit/attached-config.test.js`: a symlinked project directory is resolved before the
  home/filesystem-root guard.
- `agent/src/session.rs` attached tests: missing root never created; reaccept consent digest;
  overlap both directions; remove busy; exec cwd symlink; hardlink/special-mode refusal; foreign
  write between hash and publish; pending replay; attached params refused on scratch; one of two
  same-digest connections wins; user xattr copy; replay unlinks a pre-overwrite temp and a
  link-before-unlink temp; a second session skips a live upload's journal; a parent replaced
  during the stream is refused.
- Manual E2E (2026-12-11, `hom-wrk-01` over SSH): wrapper `read`, `write`, `edit`, `glob`,
  `grep`, `shell` (foreground and background), `patch` refusal, local delegation, `tug_read`,
  `tug_write`, `tug_download`, `tug_fetch`, `tug_run`, binary `NOT_TEXT`, and kill-mid-put replay.
- Manual AOSP gate (2026-12-11, `/home/philipp/dev/a1b1/lineage`): linkfile edit, 0755 mode,
  foreign-save `CONTENT_CHANGED`, two-client CAS, mount-swap `ROOT_MISMATCH`, 2.78 GB image
  digest, `grep` over `frameworks/`, and `workspace.remove` busy during a shell.

## Slow tier (`TUG_SLOW=1`)

- `test/slow/output-flood.test.js`: 200 MB foreground and background output stays memory-bounded;
  the supervisor log size and SHA-256 match the bytes.
- `test/slow/sleep.test.js`: a real 400 s command is not cut by a controller wall clock in the
  foreground or as a supervisor job.
- `test/slow/search-600k.test.js`: the attached grep/glob caps stop a 600k-file tree quickly and
  cancel the remote scan while keeping the controller RSS bounded.
- `test/slow/download-stall.test.js`: a local fake agent sends one DATA chunk and then goes silent;
  the real 120 s `DOWNLOAD_IDLE_TIMEOUT_MS` raises `TRANSFER_STALLED`, removes the partial
  temporary file and lets the caller close the client.
