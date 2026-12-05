import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { StateStore } from './state.js';

/** Separate from the general browser/model pairing token: this credential only opens the phone WebSocket. */
export interface PhoneInstallationVerifier {
  authenticate(credential: string): string | undefined;
  isActive(id: string): boolean;
}

const pattern = /^spt1\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
const digest = (credential: string) => createHash('sha256').update('sonetto-phone-installation\0').update(credential).digest();

/** Possession of this credential identifies a registered installation; it is not an owner decision or app attestation. */
export class PhoneInstallations implements PhoneInstallationVerifier {
  constructor(private readonly store: StateStore, private readonly now: () => number = Date.now) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS phone_installations (
      id TEXT PRIMARY KEY, credentialHash BLOB NOT NULL, createdAt INTEGER NOT NULL, revokedAt INTEGER
    )`);
  }

  provision(): { id: string; credential: string } {
    const id = randomUUID(), credential = `spt1.${id}.${randomBytes(32).toString('base64url')}`;
    this.store.db.prepare('INSERT INTO phone_installations(id,credentialHash,createdAt) VALUES(?,?,?)')
      .run(id, digest(credential), this.now());
    return { id, credential };
  }

  authenticate(credential: string): string | undefined {
    const id = pattern.exec(credential)?.[1];
    if (!id) return;
    const row = this.store.db.prepare('SELECT credentialHash FROM phone_installations WHERE id=? AND revokedAt IS NULL').get(id) as
      { credentialHash: Uint8Array } | undefined;
    if (!row) return;
    const actual = digest(credential), expected = Buffer.from(row.credentialHash);
    return expected.length === actual.length && timingSafeEqual(actual, expected) ? id : undefined;
  }

  isActive(id: string): boolean {
    return Boolean(this.store.db.prepare('SELECT 1 FROM phone_installations WHERE id=? AND revokedAt IS NULL').get(id));
  }

  revoke(id: string): boolean {
    return Number(this.store.db.prepare('UPDATE phone_installations SET revokedAt=? WHERE id=? AND revokedAt IS NULL')
      .run(this.now(), id).changes) === 1;
  }
}
