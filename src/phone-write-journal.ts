import type { StateStore } from './state.js';

export type PhoneWriteResolution = 'device_acknowledged' | 'operator_executed' | 'operator_not_executed';
export type PendingPhoneWrite = { id: string; createdAt: number };

export interface PhoneWriteJournal {
  pending(): PendingPhoneWrite | undefined;
  nodeWritesPending?(): boolean;
  begin(id: string): void;
  finish(id: string, resolution: PhoneWriteResolution): boolean;
}

/** Single primary bridge. Store only a synthetic command ID and state; never params or screenshots. */
export class SqlitePhoneWriteJournal implements PhoneWriteJournal {
  constructor(private readonly store: StateStore, private readonly now = Date.now) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS phone_write_journal (
        id TEXT PRIMARY KEY, slot INTEGER NOT NULL DEFAULT 1 CHECK(slot=1),
        createdAt INTEGER NOT NULL, resolvedAt INTEGER,
        resolution TEXT CHECK(resolution IN ('device_acknowledged','operator_executed','operator_not_executed'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS phone_single_pending_write ON phone_write_journal(slot) WHERE resolution IS NULL;
    `);
  }
  pending(): PendingPhoneWrite | undefined {
    return this.store.db.prepare('SELECT id,createdAt FROM phone_write_journal WHERE resolution IS NULL').get() as PendingPhoneWrite | undefined;
  }
  /** On downgrade, a node's unresolved write cannot be adopted by the old global dispatcher. */
  nodeWritesPending(): boolean {
    return Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='node_write_journal'").get() &&
      this.store.db.prepare("SELECT 1 FROM node_write_journal WHERE state IN ('pending','sent','unknown') LIMIT 1").get());
  }
  begin(id: string): void {
    // StateStore uses synchronous=FULL. A committed unresolved record precedes transport.
    this.store.atomic(() => {
      if (this.nodeWritesPending()) throw new Error('node_write_unresolved');
      this.store.db.prepare('INSERT INTO phone_write_journal(id,createdAt) VALUES(?,?)').run(id, this.now());
    });
  }
  finish(id: string, resolution: PhoneWriteResolution): boolean {
    return this.store.atomic(() => Number(this.store.db.prepare(
      'UPDATE phone_write_journal SET resolution=?,resolvedAt=? WHERE id=? AND resolution IS NULL',
    ).run(resolution, this.now(), id).changes) === 1);
  }
}
