/**
 * The OpenChamber sidebar status section as data.
 *
 * OpenChamber validates this shape against `@openchamber/sdk`'s `guestStatusViewSchema` and drops
 * the whole section on a single mismatch, so the contract lives here: row ids are allocated once
 * per view, and every value that comes from configuration or a remote agent is fitted to the SDK
 * limit it will be validated against. The service only loads config, probes hosts and caches.
 */

import {
  GUEST_STATUS_CONTROL_LABEL_MAX,
  GUEST_STATUS_CONTROL_VALUE_MAX,
  GUEST_STATUS_VIEW_NOTE_MAX,
  GUEST_STATUS_VIEW_ROWS_MAX,
  GUEST_STATUS_VIEW_TEXT_MAX,
} from '@openchamber/sdk';
import type { GuestStatusRow, GuestStatusView } from '@openchamber/sdk';

import type { ReplicaState } from './status.js';
import type { RoutingStatus } from './plugin/native-contract.js';

/** One host as the status probe found it; `pool` is '' when the host has no pool detail. */
export type HostProbe =
  | {
    readonly alias: string;
    readonly ok: true;
    readonly state: ReplicaState;
    readonly pool: string;
  }
  | {
    readonly alias: string;
    readonly ok: false;
    readonly label: string;
    readonly message: string;
  };

export type StatusViewInput =
  | { readonly kind: 'no-directory' }
  | { readonly kind: 'config-failure'; readonly text: string; readonly tone: 'muted' | 'warning' }
  | {
    readonly kind: 'hosts';
    readonly fallbackLabel: string | null;
    /** The hosts this view shows, in config order; the caller keeps the host limit. */
    readonly probes: readonly HostProbe[];
    /** Allowed hosts left out of this view; 0 when every allowed host is shown. */
    readonly hidden: number;
    /** The plugin's native-override status; a degraded one gets its own warning row. */
    readonly routing?: RoutingStatus | null;
  };

/** The longest row id that the schema's `^[a-z][a-z0-9-]{0,39}$` admits. */
const ROW_ID_MAX = 40;
/** `host-` and `pool-` prefix one alias key; the key gets the rest. */
const KEY_MAX = ROW_ID_MAX - 'host-'.length;

/** Ids this module emits itself; reserved before any alias key is allocated. */
const FIXED_IDS = ['config', 'default', 'host-policy', 'limited', 'project', 'routing'] as const;

/** Cut to the zod limit; zod counts UTF-16 units, like `slice`. */
const fit = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * One key per shown alias, allocated before the probes so a host turning unreachable cannot move
 * another host's ids. The key is unique by construction, which makes `host-<key>` and
 * `pool-<key>` unique too: both prefixes are checked against the same set, and neither can equal
 * a fixed id.
 */
function allocateKeys(aliases: readonly string[]): string[] {
  const used = new Set<string>(FIXED_IDS);
  return aliases.map((alias) => {
    const stem = slug(alias).slice(0, KEY_MAX).replace(/-+$/, '') || 'host';
    let key = stem;
    for (let n = 2; used.has(`host-${key}`) || used.has(`pool-${key}`); n += 1) {
      const suffix = `-${n}`;
      key = `${stem.slice(0, KEY_MAX - suffix.length).replace(/-+$/, '') || 'host'}${suffix}`;
    }
    used.add(`host-${key}`);
    used.add(`pool-${key}`);
    return key;
  });
}

const note = (
  id: string,
  text: string,
  tone?: 'muted' | 'info' | 'warning' | 'error',
): GuestStatusRow => ({
  kind: 'note',
  id,
  text: fit(text, GUEST_STATUS_VIEW_NOTE_MAX),
  ...(tone === undefined ? {} : { tone }),
});

/**
 * The section for one view. A host row is `host-<key>` and its pool note `pool-<key>`; the alias
 * stays the visible label. `probes` is the shown set, so `rows` cannot exceed the schema limit.
 */
export function statusView(input: StatusViewInput): GuestStatusView {
  if (input.kind === 'no-directory') {
    return { rows: [note('project', 'Open a project to inspect its Tug hosts.', 'muted')] };
  }
  if (input.kind === 'config-failure') {
    return { rows: [note('config', input.text, input.tone)] };
  }

  const { probes, hidden } = input;
  const keys = allocateKeys(probes.map((probe) => probe.alias));
  const rows: GuestStatusRow[] = [];
  if (input.fallbackLabel !== null) {
    rows.push(note('default', `Default workspace: ${input.fallbackLabel} (no project selected).`, 'muted'));
  }
  if (probes.length === 0) {
    rows.push(note('host-policy', 'No configured host is allowed for workspace operations.', 'warning'));
  }
  probes.forEach((probe, index) => {
    const key = keys[index]!;
    const label = fit(probe.alias, GUEST_STATUS_CONTROL_LABEL_MAX) || 'host';
    if (probe.ok) {
      rows.push({
        kind: 'line',
        id: `host-${key}`,
        label,
        value: probe.state.label,
        dot: probe.state.tone,
        tooltip: probe.state.tooltip,
      });
      const remaining = probes.length - index - 1;
      const truncation = hidden > 0 ? 1 : 0;
      if (probe.pool !== '' && rows.length + 1 + remaining + truncation <= GUEST_STATUS_VIEW_ROWS_MAX) {
        rows.push(note(`pool-${key}`, probe.pool, 'muted'));
      }
    } else {
      rows.push({
        kind: 'line',
        id: `host-${key}`,
        label,
        value: fit(probe.label, GUEST_STATUS_CONTROL_VALUE_MAX) || 'Failed',
        dot: 'error',
        ...(probe.message === '' ? {} : { tooltip: fit(probe.message, GUEST_STATUS_VIEW_TEXT_MAX) }),
      });
    }
  });
  if (hidden > 0) {
    rows.push(
      note('limited', `Showing ${probes.length} of ${probes.length + hidden} hosts allowed for workspace operations.`, 'muted'),
    );
  }
  if (input.routing?.state === 'degraded') {
    const missing = input.routing.missing.length === 0 ? 'an override' : input.routing.missing.join(', ');
    rows.push(note('routing', `Routing degraded: ${missing} missing; attached sessions keep those tools local.`, 'warning'));
  }
  return { rows };
}
