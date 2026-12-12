# ADR-0017: protocol 1.4 clean break

Status: accepted (0.20.0). Supersedes the wire version of ADR-0009; the state and journal rules of
ADR-0009 remain in force.

## Context

0.19 pins protocol 1.3 exactly, and both sides already parse a capability name by cutting `@N` off
and checking only the name (`agent/src/session.rs`, the controller's `session.initialize`). That is
a guess, not a contract:

- the agent accepts `workspace.policy@9` if it provides `workspace.policy` at any version;
- the controller accepts either the unversioned or the versioned map key, so two spellings describe
  the same capability;
- a 0.20 controller that only changed capability semantics would complete the handshake of a 0.19
  agent and then act on a contract the agent does not implement.

0.20 adds moves that change the contract rather than only its content: the policy surface, the
matcher envelope, the plan token, secondary roots, the include policy and the surface table. They
build on a protocol version that can state *which exact contract* each peer speaks.

## Decision

### 1. Protocol 1.4, minor pinned exactly on both sides

The wire major stays 1; the minor becomes 4. Both the controller and the agent accept exactly
`1.4`. Any other minor is `UNSUPPORTED_PROTOCOL` after exactly one connection, with no fallback, no
reconnect and no workspace operation. A 0.19 peer is refused in both directions:

- a 0.20 controller refuses a 0.19 agent before it touches a workspace;
- a 0.20 agent refuses a 0.19 controller the same way.

The connection attempt is the whole negotiation. There is no legacy matcher, no contract switch and
no feature probe.

### 2. Capability versioning with exactly one spelling

- The controller's handshake `capabilities` array lists entries as `name@N`, for example
  `workspace.policy@2`.
- The agent's handshake `capabilities` map is an object keyed by the **unversioned** name with the
  integer version: `{"workspace.policy":2}`.
- There is no second spelling on either side. A versioned map key is invalid; an array entry
  without `@N` is invalid. A peer compares `name@N` against the advertised integer and refuses a
  missing capability or a different version with `UNSUPPORTED_CAPABILITY`.
- A capability version is a contract version, not the protocol minor. Advancing one capability does
  not change the minor, and the exact version is part of the handshake.

This slice implements the versioning and the one-spelling rule on both sides. It does not add any
new capability semantics.

### 3. Required and optional capabilities in 1.4

Mandatory at handshake:

- `workspace.replicas@1`
- `workspace.policy@2`
- `workspace.invariant@1`

`workspace.policy@2` is the 0.20 policy contract version. It is advertised from the first 1.4
slice as the foundation; Slice 3 adds the include policy and its wire fields. Before Slice 3 the
wire is excludes-only, as §7.3 of the spec states; an empty `only` keeps that shape.

Optional and never in a required list:

- `workspace.attach@2` — Slice 4 adds named secondary roots; an agent that advertises only `attach@1` serves the primary root and refuses configured secondary roots with `UNSUPPORTED_CAPABILITY`.
- Any capability added by a later 0.20.x.

A missing optional capability is `UNSUPPORTED_CAPABILITY` at the point of use ("upgrade
tug-agent"), never a fallback to another method or a local copy.

### 4. Matcher envelope derived from content (Slice 3, implemented)

The matcher envelope version is not a protocol number. It is derived from the content:

- matcher **v1** has no `only` field and stays byte-identical to 0.19. Its canonical JSON and
  digest do not change.
- matcher **v2** carries `only` and is emitted only when `only` is non-empty.
- Both parsers accept `{1,2}`. A v1 envelope that carries `only` is invalid; a v2 envelope without
  a non-empty `only` is invalid.

Slice 3 keeps the excludes-only envelope on v1: the fixture's v1 cases stay byte-for-byte
unchanged, and an empty `only` produces exactly the 0.19 AST and digest. A non-empty `only` appends
the field after `patterns`.

### 5. Plan token v3 (Slice 3, implemented)

The plan token is derived from the plan content:

- token **v2** is the 0.19 token (desired manifest, policy, ownership set).
- token **v3** is v2 plus `only`, sorted and unique. A v2 token presented by a v3 controller is
  `PLAN_STALE`, not silently accepted.
- Tokens live only between preview and apply; they are not persisted across connections.

Slice 3 emits v3 only. The prefix is part of the comparison, so every v2 token is stale even when
the rest of the payload would match.

### 6. Supervisor protocol 5

The detached supervisor protocol becomes 5 with the known set `{4,5}`.

- Only protocol 5 accepts new work.
- A live protocol-4 supervisor is a 0.19 supervisor. It is recognised, asked to drain once, and
  gets no new work; its running jobs are never grace-interrupted. The service leaves it in place
  instead of starting a second supervisor.
- Protocol 3 and 6 are not recognised at all: a live lock of one of those versions is not admitted
  and cannot be read as a 0.20 supervisor.

Background requests carry `only` from Slice 3 onward. The protocol-number change and the
compatibility rule were Slice 1; the request shape gained the optional `only` field in Slice 3,
and the protocol number stays 5.

### 7. Fallback for Slices 3 and 4

If a later slice cannot hold its gate for 0.20.0, 0.20.0 ships without advertising that
capability (or with `only` left empty), and a later 0.20.x enables it without a new protocol break.
Slice 3 held its gate; this fallback remains available for Slice 4.
The protocol minor stays 1.4. This is only possible for optional capabilities and for content that
is absent rather than half-served; the three mandatory capabilities are part of the 1.4 contract
and cannot be withheld. A mandatory capability that cannot ship would require another clean break,
not a silent downgrade.

## What the 1.4 break implements

- Protocol 1.4 and the exact minor pin on the agent and the controller.
- The required capability set, the required versions and the one-spelling rule on both sides.
- `workspace.policy@2` and `workspace.invariant@1` in the response map, `workspace.replicas@1`.
- `workspace.attach@2` checked by its unversioned map key.
- Supervisor protocol 5 with the known set `{4,5}`.
- The handshake fixture, the 0.19↔0.20 clean-break tests, and the 0.19 previous-binary CI job.
- Slice 3: matcher v2 with `only`, plan token v3, `only` in claims, transactions, previews,
  background requests and config, and the 0.20 policy surface behind `workspace.policy@2`.
- Slice 4: `workspace.attach@2` with named secondary attached roots, per-root identity and
  resolution, the `attachment@root` permission key, and the human add/accept/remove-root CLI.

## Consequences

- A mixed 0.19/0.20 pair fails immediately and visibly, in both directions, before any workspace
  is opened.
- The release slice completed at 0.20.0: `TUG_VERSION`, `package.json`, the agent, transport and
  extension manifests and their lockfiles are 0.20.0. The handshake fixture and the spec show the
  0.20.0 client version because that is the package version now built.
- Excludes-only projects, existing ownership grants and attached registrations are untouched.
  There is no state migration in this slice.
- A future breaking change must take the same shape: a minor bump, an explicit refusal on both
  sides, and a documented one-way upgrade path.
