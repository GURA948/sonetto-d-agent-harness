import type { StateStore } from './state.js';

/** Additive schema 5. Source evidence, matches and their outbox share the existing commit. */
export function initializeFollowup(store: StateStore): void {
  store.atomic(() => store.db.exec(`
    CREATE TABLE IF NOT EXISTS monitor_proposals (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), requestKey TEXT NOT NULL,
      version TEXT NOT NULL, payload TEXT NOT NULL, acceptedId TEXT, UNIQUE(sessionId,requestKey));
    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), version TEXT NOT NULL,
      status TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS monitor_events (
      id TEXT PRIMARY KEY, sourceId TEXT NOT NULL, eventKey TEXT NOT NULL, payload TEXT NOT NULL,
      UNIQUE(sourceId,eventKey));
    CREATE TABLE IF NOT EXISTS monitor_hits (
      id TEXT PRIMARY KEY, subscriptionId TEXT NOT NULL REFERENCES subscriptions(id),
      eventId TEXT NOT NULL REFERENCES monitor_events(id), payload TEXT NOT NULL,
      UNIQUE(subscriptionId,eventId));
    CREATE TABLE IF NOT EXISTS browser_tasks (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), version TEXT NOT NULL,
      status TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS browser_transitions (
      seq INTEGER PRIMARY KEY, taskId TEXT NOT NULL REFERENCES browser_tasks(id),
      status TEXT NOT NULL, at INTEGER NOT NULL);
    PRAGMA user_version=5;
  `));
}
