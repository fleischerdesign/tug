/** Sidebar marks for sessions with live Tug jobs. Pure so the service stays testable. */

import { TERMINAL_STATES, type JobRecord } from './protocol.js';
import { commandLabel } from './records.js';

/** One mark per session, derived from the durable records. */
export interface SessionMark {
  readonly text: string;
}

/** The longest tooltip the host accepts. */
export const MARK_TEXT_MAX = 200;

/**
 * Live means queued, starting, running or cancel-requested. Terminal records never produce a
 * mark; their result is delivered by the normal session wake.
 */
export function marksFromRecords(records: readonly JobRecord[]): Map<string, SessionMark> {
  const bySession = new Map<string, JobRecord[]>();
  for (const job of records) {
    if (TERMINAL_STATES.has(job.state)) continue;
    const list = bySession.get(job.sessionID);
    if (list === undefined) bySession.set(job.sessionID, [job]);
    else list.push(job);
  }
  const marks = new Map<string, SessionMark>();
  for (const [sessionID, jobs] of bySession) {
    const hosts = [...new Set(jobs.map((job) => job.host.alias))];
    const text = jobs.length === 1
      ? `Tug: ${commandLabel(jobs[0]!.argv)} · ${hosts[0]}`
      : `Tug: ${jobs.length} jobs · ${hosts.join(', ')}`;
    marks.set(sessionID, { text: text.slice(0, MARK_TEXT_MAX) });
  }
  return marks;
}
