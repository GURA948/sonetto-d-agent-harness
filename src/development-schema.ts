import type { StateStore } from './state.js';

/** Additive schema 6. Tasks, instructions, evidence and notifications share one commit owner. */
export function initializeDevelopment(store: StateStore): void {
  store.atomic(() => store.db.exec(`
    CREATE TABLE IF NOT EXISTS development_tasks (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), workspace TEXT NOT NULL,
      engine TEXT NOT NULL, status TEXT NOT NULL, version TEXT NOT NULL, requestKey TEXT NOT NULL,
      payload TEXT NOT NULL, UNIQUE(sessionId,requestKey));
    CREATE TABLE IF NOT EXISTS development_writers (
      workspace TEXT PRIMARY KEY, taskId TEXT NOT NULL UNIQUE REFERENCES development_tasks(id));
    CREATE TABLE IF NOT EXISTS development_instructions (
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES development_tasks(id), requestKey TEXT NOT NULL,
      revision INTEGER NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
      UNIQUE(taskId,requestKey), UNIQUE(taskId,revision));
    CREATE TABLE IF NOT EXISTS development_events (
      seq INTEGER PRIMARY KEY, taskId TEXT NOT NULL REFERENCES development_tasks(id),
      eventKey TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(taskId,eventKey));
    CREATE TABLE IF NOT EXISTS development_artifacts (
      taskId TEXT NOT NULL REFERENCES development_tasks(id), version TEXT NOT NULL,
      payload TEXT NOT NULL, PRIMARY KEY(taskId,version));
    CREATE TABLE IF NOT EXISTS development_decisions (
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES development_tasks(id),
      artifactVersion TEXT NOT NULL, targetRevision TEXT NOT NULL, decision TEXT NOT NULL,
      at INTEGER NOT NULL, UNIQUE(taskId,artifactVersion,targetRevision,decision));
    CREATE TABLE IF NOT EXISTS development_trials (
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES development_tasks(id), version TEXT NOT NULL,
      targetRevision TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(taskId,version,targetRevision));
    CREATE TABLE IF NOT EXISTS development_leases (
      taskId TEXT PRIMARY KEY REFERENCES development_tasks(id), owner TEXT NOT NULL, untilAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS development_mock_runs (threadId TEXT PRIMARY KEY, workspace TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
    PRAGMA user_version=6;
  `));
}
