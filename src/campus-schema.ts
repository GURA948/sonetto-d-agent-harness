import type { StateStore } from './state.js';

/** Schema 4 is additive. One SQLite commit owns messages, source events and outbox. */
export function initializeCampus(store: StateStore): void {
  store.atomic(() => store.db.exec(`
    CREATE TABLE IF NOT EXISTS timed_reminders (
      id TEXT PRIMARY KEY,sessionId TEXT NOT NULL REFERENCES sessions(id),title TEXT NOT NULL,dueAt INTEGER NOT NULL,
      timeZone TEXT NOT NULL,version TEXT NOT NULL,status TEXT NOT NULL,requestKey TEXT NOT NULL,sourceTurnId TEXT,
      createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,messageId TEXT,UNIQUE(sessionId,requestKey));
    CREATE TABLE IF NOT EXISTS timetable_imports (
      id TEXT PRIMARY KEY, version TEXT NOT NULL, baseVersion TEXT, preview TEXT NOT NULL,
      confirmedAt INTEGER, confirmedSessionId TEXT REFERENCES sessions(id));
    CREATE TABLE IF NOT EXISTS timetable_current (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version TEXT);
    INSERT OR IGNORE INTO timetable_current VALUES(1,NULL);
    CREATE TABLE IF NOT EXISTS reminder_proposals (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), sourceTurnId TEXT,
      requestKey TEXT NOT NULL, version TEXT NOT NULL, payload TEXT NOT NULL, acceptedId TEXT, createdAt INTEGER NOT NULL,
      UNIQUE(sessionId,requestKey));
    CREATE TABLE IF NOT EXISTS classroom_reminders (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), version TEXT NOT NULL,
      payload TEXT NOT NULL, enabled INTEGER NOT NULL, confirmedAt INTEGER NOT NULL, consentTurnId TEXT,
      proposalId TEXT NOT NULL REFERENCES reminder_proposals(id));
    CREATE TABLE IF NOT EXISTS quiet_settings (singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS device_rule_bundles (id TEXT PRIMARY KEY, deviceId TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS arrival_events (
      id TEXT PRIMARY KEY, deviceId TEXT NOT NULL, bundleId TEXT NOT NULL, reminderId TEXT NOT NULL,
      occurredAt INTEGER NOT NULL, receivedAt INTEGER NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS delivery_messages (
      id TEXT PRIMARY KEY, stableKey TEXT NOT NULL UNIQUE, sessionId TEXT NOT NULL REFERENCES sessions(id),
      kind TEXT NOT NULL, payload TEXT NOT NULL, createdAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS delivery_outbox (
      id TEXT PRIMARY KEY, messageId TEXT NOT NULL REFERENCES delivery_messages(id), deviceId TEXT NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, nextAttemptAt INTEGER NOT NULL,
      leaseUntil INTEGER, attemptId TEXT, acceptedAt INTEGER, confirmedAt INTEGER, readAt INTEGER,
      mode TEXT, UNIQUE(messageId,deviceId));
    CREATE INDEX IF NOT EXISTS delivery_due ON delivery_outbox(status,nextAttemptAt);
    CREATE TABLE IF NOT EXISTS delivery_attempts (
      id TEXT PRIMARY KEY, deliveryId TEXT NOT NULL REFERENCES delivery_outbox(id), startedAt INTEGER NOT NULL,
      finishedAt INTEGER, status TEXT NOT NULL, mode TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS simulated_inbox (
      id TEXT PRIMARY KEY REFERENCES delivery_outbox(id), deviceId TEXT NOT NULL,
      payload TEXT NOT NULL, mode TEXT NOT NULL, acceptedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS approval_installations (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id),
      bearerHash TEXT NOT NULL UNIQUE, optedInAt INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS approval_installations_session ON approval_installations(sessionId);
    CREATE TABLE IF NOT EXISTS approval_hms_registrations (
      deviceId TEXT PRIMARY KEY REFERENCES approval_installations(id) ON DELETE CASCADE,
      version TEXT NOT NULL, keyTag TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE, sealedToken BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS approval_hms_preferences (
      deviceId TEXT PRIMARY KEY REFERENCES approval_installations(id) ON DELETE CASCADE,
      version TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));
    CREATE TABLE IF NOT EXISTS approval_push_revocations (bearerHash TEXT PRIMARY KEY NOT NULL);
  `));
}
