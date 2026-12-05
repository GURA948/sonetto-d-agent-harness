import { randomUUID } from 'node:crypto';
import type { StateStore } from './state.js';

export const TEAM_CATALOG_SCOPES={gura:'harness:team-catalog:gura',sonetto:'harness:team-catalog:sonetto',
  vertin:'harness:team-catalog:vertin'} as const;
export type TeamCatalogActor=keyof typeof TEAM_CATALOG_SCOPES;
export function isTeamCatalogScope(scope:string) {
  return (Object.values(TEAM_CATALOG_SCOPES) as string[]).includes(scope);
}

export const PERMISSION_SCOPES = {
  'command:workspace': '本地工作目录命令',
  'development:local': '本地虚构开发任务',
  'weather:configured': '读取已配置地点的天气',
  'source:local-revision': '读取已登记文件的版次',
  'site:fixture-price': '虚构商品来源',
  'site:fixture-codex': '虚构发言来源',
  'site:browser-demo': '虚构浏览器站点',
  'cross_machine:demo': '跨机演练（实际跨机执行未启用）',
  [TEAM_CATALOG_SCOPES.gura]:'允许 Gura 管理小组模板',
  [TEAM_CATALOG_SCOPES.sonetto]:'允许 Sonetto 管理小组模板',
  [TEAM_CATALOG_SCOPES.vertin]:'允许 Vertin 管理小组模板',
} as const;

/** Schema 7 is additive. Database triggers catch writes from both HTTP and the Host. */
export function initializePortability(store: StateStore): void {
  store.atomic(() => {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS permissions (scope TEXT PRIMARY KEY, version TEXT NOT NULL, granted INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS permission_audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, version TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS work_authorizations (ownerType TEXT NOT NULL, ownerId TEXT NOT NULL, scope TEXT NOT NULL, version TEXT NOT NULL, memoryRevision INTEGER NOT NULL, PRIMARY KEY(ownerType,ownerId,scope));
      CREATE TABLE IF NOT EXISTS turn_authorizations (turnId TEXT PRIMARY KEY, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS delivered_files (id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), turnId TEXT, taskId TEXT, name TEXT NOT NULL, kind TEXT NOT NULL, version TEXT NOT NULL, size INTEGER NOT NULL, createdAt INTEGER NOT NULL, sourceVersion TEXT, UNIQUE(sessionId,taskId,name,version));
      CREATE TABLE IF NOT EXISTS message_attachments (
        id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), turnId TEXT NOT NULL REFERENCES turns(id),
        fileId TEXT NOT NULL REFERENCES delivered_files(id), ordinal INTEGER NOT NULL, createdAt INTEGER NOT NULL,
        UNIQUE(turnId,fileId));
      CREATE INDEX IF NOT EXISTS idx_message_attachments_session_turn ON message_attachments(sessionId,turnId);
      CREATE TABLE IF NOT EXISTS portability_archives (id TEXT PRIMARY KEY, kind TEXT NOT NULL, version TEXT NOT NULL, privacyVersion TEXT NOT NULL, createdAt INTEGER NOT NULL, dailyDate TEXT UNIQUE, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS restore_receipts (id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT NOT NULL, entityId TEXT NOT NULL, sessionId TEXT, action TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_sync_changes_session_seq ON sync_changes(sessionId,seq);
      CREATE TABLE IF NOT EXISTS turn_annotations (turnId TEXT PRIMARY KEY, version TEXT NOT NULL, editedAt INTEGER, deletedAt INTEGER);
      CREATE TABLE IF NOT EXISTS turn_supersessions (
        source TEXT PRIMARY KEY REFERENCES turns(id), replacement TEXT NOT NULL UNIQUE REFERENCES turns(id), CHECK(source<>replacement));
      CREATE TABLE IF NOT EXISTS harness_workbench_forks (
        sessionId TEXT NOT NULL REFERENCES sessions(id), requestId TEXT NOT NULL,
        turnId TEXT NOT NULL REFERENCES turns(id), child TEXT NOT NULL UNIQUE REFERENCES sessions(id),
        PRIMARY KEY(sessionId,requestId));
      CREATE TABLE IF NOT EXISTS workspace_rewind_requests (
        job TEXT PRIMARY KEY REFERENCES turns(id), sessionId TEXT NOT NULL REFERENCES sessions(id),
        requestId TEXT NOT NULL, source TEXT NOT NULL REFERENCES turns(id),
        phase TEXT NOT NULL CHECK(phase IN ('preview','apply')), previewId TEXT NOT NULL,
        targets TEXT NOT NULL, fingerprint TEXT, receipt TEXT, UNIQUE(sessionId,requestId));
      CREATE INDEX IF NOT EXISTS workspace_rewind_source ON workspace_rewind_requests(source);
      CREATE TABLE IF NOT EXISTS message_requests (
        sessionId TEXT NOT NULL REFERENCES sessions(id), requestId TEXT NOT NULL,
        turnId TEXT UNIQUE REFERENCES turns(id), fingerprint TEXT,
        PRIMARY KEY(sessionId,requestId), CHECK ((turnId IS NULL) = (fingerprint IS NULL)));
      CREATE TRIGGER IF NOT EXISTS message_requests_after_turn_delete_insert AFTER INSERT ON turn_annotations
        WHEN NEW.deletedAt IS NOT NULL BEGIN
          UPDATE message_requests SET turnId=NULL,fingerprint=NULL WHERE turnId=NEW.turnId;
        END;
      CREATE TRIGGER IF NOT EXISTS message_requests_after_turn_delete_update AFTER UPDATE OF deletedAt ON turn_annotations
        WHEN NEW.deletedAt IS NOT NULL BEGIN
          UPDATE message_requests SET turnId=NULL,fingerprint=NULL WHERE turnId=NEW.turnId;
        END;
      CREATE TRIGGER IF NOT EXISTS message_requests_after_session_delete AFTER UPDATE OF deletedAt ON sessions
        WHEN NEW.deletedAt IS NOT NULL BEGIN
          UPDATE message_requests SET turnId=NULL,fingerprint=NULL WHERE sessionId=NEW.id;
        END;
      CREATE TABLE IF NOT EXISTS todo_deletions (todoId TEXT PRIMARY KEY, version TEXT NOT NULL, deletedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS recovery_settings (key TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation_runtime (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id), runtimeId TEXT NOT NULL UNIQUE, contextVersion TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_contexts (turnId TEXT PRIMARY KEY, version TEXT NOT NULL);
    `);
    store.db.prepare('INSERT OR IGNORE INTO sync_meta VALUES(1,?)').run(randomUUID());
    const restored = store.db.prepare("SELECT 1 FROM recovery_settings WHERE key='paused' AND payload='true'").get();
    for (const scope of Object.keys(PERMISSION_SCOPES)) if (!isTeamCatalogScope(scope))
      store.db.prepare('INSERT OR IGNORE INTO permissions VALUES(?,?,?,?)').run(scope, randomUUID(), restored || scope.startsWith('cross_machine:') ? 0 : 1, Date.now());
    for (const [table, id, session] of [['sessions', 'id', 'id'], ['turns', 'id', 'sessionId'], ['todos', 'id', 'sessionId'], ['delivery_messages', 'id', 'sessionId'], ['development_tasks', 'id', 'sessionId'], ['delivered_files', 'id', 'sessionId'], ['wake_rules', 'id', 'sessionId'], ['wake_occurrences', 'id', 'sessionId']] as const) {
      for (const [operation, alias] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']] as const) store.db.exec(`
        CREATE TRIGGER IF NOT EXISTS sync_${table}_${operation} AFTER ${operation} ON ${table} BEGIN
          INSERT INTO sync_changes(entity,entityId,sessionId,action) VALUES('${table}',${alias}.${id},${alias}.${session},'${operation === 'DELETE' ? 'delete' : 'upsert'}'); END;
      `);
    }
    for (const [table, key, base] of [['turn_annotations', 'turnId', 'turns'], ['todo_deletions', 'todoId', 'todos']] as const) {
      for (const operation of ['INSERT', 'UPDATE']) store.db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_${operation} AFTER ${operation} ON ${table} BEGIN
        INSERT INTO sync_changes(entity,entityId,sessionId,action) VALUES('${base}',NEW.${key},(SELECT sessionId FROM ${base} WHERE id=NEW.${key}),'delete'); END;`);
    }
    store.db.exec('PRAGMA user_version=7');
  });
}
