import { AppError } from './errors.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore, TurnRecord } from './state.js';

type Segment = { sessionId: string; cutoff: string; includeCut: number; cutUserOnly: number; revision: string };
type HistoryRow = TurnRecord & { position: string; replyContextVersion: string | null; editedAt: number | null; hidden: number; userOnly: boolean };
const inheritedSupersession = `NOT EXISTS (SELECT 1 FROM turn_supersessions e JOIN turns replacement ON replacement.id=e.replacement
  WHERE e.source=t.id AND (replacement.rowid<CAST(? AS INTEGER) OR (?=1 AND replacement.rowid=CAST(? AS INTEGER))))`;

function ancestorSegments(store: StateStore, sessionId: string): Segment[] {
    store.session(sessionId);
    const segments: Segment[] = [];
    const seen = new Set([sessionId]);
    let current = sessionId;
    const firstOwnTurn = store.db.prepare('SELECT CAST(MIN(rowid) AS TEXT) AS position FROM turns WHERE sessionId=?').get(sessionId) as { position: string | null };
    let ceiling = firstOwnTurn.position === null ? undefined : BigInt(firstOwnTurn.position);
    while (true) {
      const branch = store.db.prepare('SELECT parentSessionId,beforeTurnId,includeCut,cutUserOnly FROM conversation_branches WHERE sessionId=?').get(current) as
        { parentSessionId: string; beforeTurnId: string; includeCut: number; cutUserOnly: number } | undefined;
      if (!branch) break;
      if (seen.has(branch.parentSessionId) || seen.size >= 100 || ![0, 1].includes(branch.includeCut) ||
          ![0, 1].includes(branch.cutUserOnly) || (branch.cutUserOnly === 1 && branch.includeCut !== 1)) throw new AppError('branch_context_unavailable', 409);
      try { store.session(branch.parentSessionId); } catch { throw new AppError('branch_context_unavailable', 409); }
      const cutoff = store.db.prepare('SELECT CAST(rowid AS TEXT) AS position FROM turns WHERE id=? AND sessionId=?')
        .get(branch.beforeTurnId, branch.parentSessionId) as { position: string } | undefined;
      if (!cutoff) throw new AppError('branch_context_unavailable', 409);
      if (ceiling !== undefined && BigInt(cutoff.position) >= ceiling) throw new AppError('branch_context_unavailable', 409);
      ceiling = BigInt(cutoff.position);
      const revision = (store.db.prepare('SELECT CAST(COALESCE(MAX(seq),0) AS TEXT) AS revision FROM sync_changes WHERE sessionId=?')
        .get(branch.parentSessionId) as { revision: string }).revision;
      segments.push({ sessionId: branch.parentSessionId, cutoff: cutoff.position, includeCut: branch.includeCut, cutUserOnly: branch.cutUserOnly, revision });
      seen.add(branch.parentSessionId);
      current = branch.parentSessionId;
    }
    return segments;
}

/** Resolve only turns actually inherited by this branch, after validating the complete chain. */
export function inheritedTurnSession(store: StateStore, sessionId: string, turnId: string): string | undefined {
  return store.atomic(() => {
    const segments = ancestorSegments(store, sessionId);
    for (const segment of segments) {
      const row = store.db.prepare(`SELECT CAST(t.rowid AS TEXT) AS position FROM turns t WHERE t.id=? AND t.sessionId=?
        AND (t.rowid<CAST(? AS INTEGER) OR (?=1 AND t.rowid=CAST(? AS INTEGER))) AND ${inheritedSupersession}
        AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)`)
        .get(turnId, segment.sessionId, segment.cutoff, segment.includeCut, segment.cutoff,
          segment.cutoff, segment.includeCut, segment.cutoff) as { position: string } | undefined;
      if (row) return segment.cutUserOnly === 1 && row.position === segment.cutoff ? undefined : segment.sessionId;
    }
    return undefined;
  });
}

/** Read ancestor turns as read-only references, never as child-owned operations. */
export function inheritedHistory(store: StateStore, sessionId: string, before: bigint | undefined, limit: number, expectedRevision?: string) {
  return store.atomic(() => {
    const segments = ancestorSegments(store, sessionId);
    const revision = hashBytes(JSON.stringify([store.life.contextVersion(), segments]));
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new AppError('history_changed', 409);
    const rows: HistoryRow[] = [];
    for (const segment of segments) {
      if (rows.length > limit) break;
      const query = store.db.prepare(`SELECT t.*,CAST(t.rowid AS TEXT) AS position,c.version AS replyContextVersion,a.editedAt,
        EXISTS(SELECT 1 FROM memory_barriers b WHERE b.sourceTurnId=t.id) AS hidden
        FROM turns t LEFT JOIN turn_annotations a ON a.turnId=t.id LEFT JOIN turn_contexts c ON c.turnId=t.id
        WHERE t.sessionId=? AND a.deletedAt IS NULL AND (t.rowid<CAST(? AS INTEGER) OR (?=1 AND t.rowid=CAST(? AS INTEGER)))
        AND ${inheritedSupersession}
        AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)
        ${before === undefined ? '' : 'AND t.rowid<?'} ORDER BY t.rowid DESC LIMIT ?`);
      const found = query.all(segment.sessionId, segment.cutoff, segment.includeCut, segment.cutoff,
        segment.cutoff, segment.includeCut, segment.cutoff,
        ...(before === undefined ? [] : [before]), limit + 1 - rows.length) as unknown as Omit<HistoryRow, 'userOnly'>[];
      rows.push(...found.map((row) => ({ ...row, userOnly: segment.cutUserOnly === 1 && row.position === segment.cutoff })));
    }
    const allowReply = store.life.replyFilter();
    const selected = rows.slice(0, limit);
    const turns = selected.reverse().map((row) => {
      const retained = store.life.retainedTurnText(row, undefined, allowReply(row.replyContextVersion));
      return { id: row.id, sourceSessionId: row.sessionId, inherited: true as const, status: row.status,
        ...retained, ...(row.userOnly ? { reply: null } : {}), createdAt: row.createdAt };
    });
    return { turns, before: rows.length > limit ? selected[0]!.position : null, revision };
  });
}
