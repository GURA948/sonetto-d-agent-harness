import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { admissionUuid } from './project-admission.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';

export const legacyDataTable = 'harness_legacy_data';
export const legacyDataReceipts = 'harness_legacy_data_receipts';
export const legacyDataTables = [legacyDataTable, legacyDataReceipts] as const;
export const legacyDataStates = ['pending', 'classified', 'rejected'] as const;
export const legacyDataVersion = 1 as const;
const CONTENT_LIMIT = 32 * 1024;
const APPLIES_LIMIT = 360;
const PATH_LIMIT = 512;
const SOURCE_COUNT_LIMIT = 32;
const SHA = /^[0-9a-f]{64}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
type Row = Record<string, unknown>;

export type LegacyDataState = typeof legacyDataStates[number];
export type LegacyClassification = { subject: string; condition: string; mode: 'standard' | 'exception'; reason: string };
export type LegacyDataSource = {
  sourcePath: string;
  sourceSha256: string;
  content: string;
  appliesTo: string | null;
  roleId: string | null;
  classification: LegacyClassification | null;
};
export type LegacyDataChange =
  | { action: 'import'; requestId: string; entries: LegacyDataSource[] }
  | { action: 'classify'; requestId: string; id: string; expectedVersion: string; roleId: string;
      classification: LegacyClassification };
export type LegacyDataRecord = {
  id: string; project: string; rootSessionId: string; sourcePath: string; sourceSha256: string; content: string;
  appliesTo: string | null; roleId: string | null; classification: LegacyClassification | null; state: LegacyDataState;
  version: string; revision: number; createdAt: number; updatedAt: number;
};

export function initializeLegacyDataSchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${legacyDataTable}(
      id TEXT PRIMARY KEY NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,rootSessionId TEXT NOT NULL,
      sourcePath TEXT NOT NULL,sourceSha256 TEXT NOT NULL,content TEXT NOT NULL,appliesTo TEXT,roleId TEXT,
      classification TEXT,
      state TEXT NOT NULL CHECK(state IN ('pending','classified','rejected')),
      version TEXT NOT NULL,revision INTEGER NOT NULL,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,
      UNIQUE(owner,project,sourcePath,sourceSha256));
    CREATE INDEX IF NOT EXISTS legacy_data_scope ON ${legacyDataTable}(owner,project,createdAt,id);
    CREATE TABLE IF NOT EXISTS ${legacyDataReceipts}(owner TEXT NOT NULL,requestId TEXT NOT NULL,
      fingerprint TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(owner,requestId));`);
}

const invalid = () => new AppError('invalid_legacy_data');
const notFound = () => new AppError('legacy_data_not_found', 404);
const requestConflict = () => new AppError('legacy_data_request_conflict', 409);
const sourceConflict = () => new AppError('legacy_data_source_conflict', 409);
const versionConflict = () => new AppError('legacy_data_version_conflict', 409);

function strict(value: unknown, keys: readonly string[]): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
      keys.some(key => !Object.hasOwn(value, key))) throw invalid();
  return value as Row;
}
function requestId(value: unknown) {
  if (typeof value !== 'string' || !admissionUuid.test(value)) throw invalid();
  return value;
}
function sourceSha(value: unknown) {
  if (typeof value !== 'string' || !SHA.test(value)) throw invalid();
  return value;
}
function safeSourcePath(value: unknown) {
  if (typeof value !== 'string' || value.length < 1 || value.length > PATH_LIMIT || value.includes('\0') ||
      /^[/\\]/.test(value) || /^[A-Za-z]:/.test(value) || value.split(/[\\/]/).includes('..')) throw invalid();
  return value;
}
function content(value: unknown) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > CONTENT_LIMIT) throw invalid();
  return value;
}
function appliesTo(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.includes('\0')) throw invalid();
  const text = value.trim();
  if (!text || Buffer.byteLength(text, 'utf8') > APPLIES_LIMIT) throw invalid();
  return text;
}
function slug(value: unknown) {
  if (typeof value !== 'string' || !SLUG.test(value)) throw invalid();
  return value;
}
function reason(value: unknown) {
  if (typeof value !== 'string' || value.includes('\0')) throw invalid();
  const text = value.trim();
  if (!text || Buffer.byteLength(text, 'utf8') > 500) throw invalid();
  return text;
}
export function legacyClassification(value: unknown): LegacyClassification {
  const item = strict(value, ['subject', 'condition', 'mode', 'reason']);
  if (item.mode !== 'standard' && item.mode !== 'exception') throw invalid();
  return { subject: slug(item.subject), condition: slug(item.condition), mode: item.mode, reason: reason(item.reason) };
}
function roleId(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !admissionUuid.test(value)) throw invalid();
  return value;
}
function equalClassification(raw: unknown, expected: LegacyClassification | null) {
  if (raw === null) return expected === null;
  if (typeof raw !== 'string' || expected === null) return false;
  try {
    const saved = JSON.parse(raw) as LegacyClassification;
    return saved.subject === expected.subject && saved.condition === expected.condition &&
      saved.mode === expected.mode && saved.reason === expected.reason;
  } catch { return false; }
}
function source(value: unknown): LegacyDataSource {
  const item = strict(value, ['sourcePath', 'sourceSha256', 'content',
    ...(value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'appliesTo') ? ['appliesTo'] : []),
    ...(value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'roleId') ? ['roleId'] : []),
    ...(value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'classification') ? ['classification'] : [])]);
  const sourcePath = safeSourcePath(item.sourcePath), sourceSha256 = sourceSha(item.sourceSha256),
    body = content(item.content);
  if (hashBytes(body) !== sourceSha256) throw invalid();
  const role = roleId(item.roleId),
    classified = item.classification === undefined || item.classification === null ? null : legacyClassification(item.classification);
  if (classified && !role) throw invalid();
  return { sourcePath, sourceSha256, content: body, appliesTo: appliesTo(item.appliesTo), roleId: role, classification: classified };
}

export function legacyDataChange(value: unknown): LegacyDataChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  if (Object.hasOwn(value, 'action')) {
    const item = strict(value, ['action', 'requestId', 'id', 'expectedVersion', 'roleId', 'subject', 'condition', 'mode', 'reason']);
    if (item.action !== 'classify') throw invalid();
    return { action: 'classify', requestId: requestId(item.requestId), id: requestId(item.id),
      expectedVersion: sourceSha(item.expectedVersion), roleId: requestId(item.roleId),
      classification: legacyClassification({ subject: item.subject, condition: item.condition, mode: item.mode, reason: item.reason }) };
  }
  const item = strict(value, ['requestId', 'entries']);
  if (!Array.isArray(item.entries) || item.entries.length < 1 || item.entries.length > SOURCE_COUNT_LIMIT) throw invalid();
  return { action: 'import', requestId: requestId(item.requestId), entries: item.entries.map(source) };
}

export function legacyDataFingerprint(change: LegacyDataChange, scope: { project: string; root: string }) {
  return change.action === 'classify'
    ? hashBytes(JSON.stringify(['sonetto-legacy-data-classify-v1', scope.project, scope.root, change.id, change.expectedVersion,
      change.roleId, change.classification.subject, change.classification.condition, change.classification.mode, change.classification.reason]))
    : hashBytes(JSON.stringify(['sonetto-legacy-data-import-v1', scope.project, scope.root, change.entries.map(entry => [entry.sourcePath,
      entry.sourceSha256, entry.content, entry.appliesTo, entry.roleId, entry.classification &&
        [entry.classification.subject, entry.classification.condition, entry.classification.mode, entry.classification.reason]])]));
}

function state(value: unknown): LegacyDataState {
  if (typeof value !== 'string' || !(legacyDataStates as readonly string[]).includes(value)) throw invalid();
  return value as LegacyDataState;
}
function recordView(raw: Row): LegacyDataRecord {
  const classification = raw.classification === null ? null : legacyClassification(JSON.parse(String(raw.classification)));
  return {
    id: String(raw.id), project: String(raw.project), rootSessionId: String(raw.rootSessionId),
    sourcePath: String(raw.sourcePath), sourceSha256: String(raw.sourceSha256), content: String(raw.content),
    appliesTo: raw.appliesTo === null ? null : String(raw.appliesTo),
    roleId: raw.roleId === null ? null : String(raw.roleId), classification, state: state(raw.state),
    version: String(raw.version), revision: Number(raw.revision), createdAt: Number(raw.createdAt), updatedAt: Number(raw.updatedAt),
  };
}
function sameSource(raw: Row, entry: LegacyDataSource) {
  return raw.content === entry.content && (raw.roleId === null ? null : String(raw.roleId)) === entry.roleId &&
    equalClassification(raw.classification, entry.classification);
}

/** Explicit, owner-scoped ledger for legacy records. It is not a model context or role-experience source. */
export class ProjectLegacyData {
  constructor(private readonly store: StateStore) {}
  private scope(actor: string, root: string, project: string) {
    const row = this.store.db.prepare(`SELECT project FROM harness_windows_projects
      WHERE owner=? AND project=? AND rootSessionId=?`).get(actor, project, root);
    if (!row) throw notFound();
    return { actor, project, root };
  }
  private receipt(actor: string, request: string) {
    return this.store.db.prepare(`SELECT fingerprint,result FROM ${legacyDataReceipts}
      WHERE owner=? AND requestId=?`).get(actor, request) as { fingerprint: string; result: string } | undefined;
  }
  private static replay(prior: { fingerprint: string; result: string } | undefined, fingerprint: string,
    scope: { project: string; root: string }) {
    if (!prior) return;
    if (prior.fingerprint !== fingerprint) throw requestConflict();
    const result = JSON.parse(prior.result) as Record<string, unknown>;
    if (!ProjectLegacyData.withinScope(result, scope)) throw notFound();
    return result;
  }
  private static withinScope(result: Record<string, unknown>, scope: { project: string; root: string }) {
    const records = Array.isArray(result.records) ? result.records : result.record === undefined ? [] : [result.record];
    return records.length > 0 && records.every(record => record !== null && typeof record === 'object' &&
      (record as Record<string, unknown>).project === scope.project &&
      (record as Record<string, unknown>).rootSessionId === scope.root);
  }
  private row(id: string, scope: { actor: string; project: string }) {
    return this.store.db.prepare(`SELECT * FROM ${legacyDataTable} WHERE id=? AND owner=? AND project=?`)
      .get(id, scope.actor, scope.project) as Row | undefined;
  }
  private saveReceipt(actor: string, request: string, fingerprint: string, result: object) {
    this.store.db.prepare(`INSERT INTO ${legacyDataReceipts} VALUES(?,?,?,?)`)
      .run(actor, request, fingerprint, JSON.stringify(result));
  }
  private read(scope: { actor: string; project: string; root: string }, params: URLSearchParams) {
    const keys = [...params.keys()];
    const id = params.get('id'), request = params.get('requestId');
    if (params.getAll('project').length !== 1 || keys.some(key => !['project', 'id', 'requestId'].includes(key)) ||
        params.getAll('id').length > 1 || params.getAll('requestId').length > 1 || (id !== null && request !== null))
      throw invalid();
    if (id !== null) {
      const record = this.row(requestId(id), scope);
      if (!record) throw notFound();
      return { version: legacyDataVersion, record: recordView(record) };
    }
    if (request !== null) {
      const prior = this.receipt(scope.actor, requestId(request));
      if (!prior) throw notFound();
      const result = JSON.parse(prior.result) as Record<string, unknown>;
      if (!ProjectLegacyData.withinScope(result, scope)) throw notFound();
      return result;
    }
    const records = this.store.db.prepare(`SELECT * FROM ${legacyDataTable}
      WHERE owner=? AND project=? ORDER BY createdAt,id`).all(scope.actor, scope.project) as Row[];
    return { version: legacyDataVersion, records: records.map(recordView) };
  }
  private import(scope: { actor: string; project: string; root: string },
    change: Extract<LegacyDataChange, { action: 'import' }>) {
    return this.store.atomic(() => {
      const fingerprint = legacyDataFingerprint(change, scope),
        replayed = ProjectLegacyData.replay(this.receipt(scope.actor, change.requestId), fingerprint, scope);
      if (replayed) return replayed;
      const records: LegacyDataRecord[] = [];
      const bySource = this.store.db.prepare(`SELECT * FROM ${legacyDataTable}
        WHERE owner=? AND project=? AND sourcePath=? ORDER BY createdAt,id`);
      const byId = this.store.db.prepare(`SELECT * FROM ${legacyDataTable} WHERE id=?`);
      const insert = this.store.db.prepare(`INSERT INTO ${legacyDataTable} VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      const now = Date.now();
      for (const entry of change.entries) {
        const existing = bySource.all(scope.actor, scope.project, entry.sourcePath) as Row[];
        if (existing.length > 1) throw sourceConflict();
        if (existing[0]) {
          if (String(existing[0].sourceSha256) !== entry.sourceSha256 || !sameSource(existing[0], entry)) throw sourceConflict();
          records.push(recordView(existing[0]));
          continue;
        }
        const id = randomUUID(), classified = !!entry.roleId && entry.classification !== null;
        insert.run(id, scope.actor, scope.project, scope.root, entry.sourcePath, entry.sourceSha256, entry.content,
          entry.appliesTo, entry.roleId, entry.classification === null ? null : JSON.stringify(entry.classification),
          classified ? 'classified' : 'pending', randomBytes(32).toString('hex'), 0, now, now);
        records.push(recordView(byId.get(id) as Row));
      }
      const result = { version: legacyDataVersion, records };
      this.saveReceipt(scope.actor, change.requestId, fingerprint, result);
      return result;
    });
  }
  private classify(scope: { actor: string; project: string; root: string },
    change: Extract<LegacyDataChange, { action: 'classify' }>) {
    return this.store.atomic(() => {
      const fingerprint = legacyDataFingerprint(change, scope),
        replayed = ProjectLegacyData.replay(this.receipt(scope.actor, change.requestId), fingerprint, scope);
      if (replayed) return replayed;
      const current = this.row(change.id, scope);
      if (!current) throw notFound();
      if (current.version !== change.expectedVersion) throw versionConflict();
      this.store.db.prepare(`UPDATE ${legacyDataTable} SET roleId=?,classification=?,state='classified',version=?,
        revision=revision+1,updatedAt=? WHERE id=? AND owner=? AND project=? AND version=?`)
        .run(change.roleId, JSON.stringify(change.classification), randomBytes(32).toString('hex'), Date.now(),
          change.id, scope.actor, scope.project, change.expectedVersion);
      const result = { version: legacyDataVersion, record: recordView(this.row(change.id, scope) as Row) };
      this.saveReceipt(scope.actor, change.requestId, fingerprint, result);
      return result;
    });
  }
  /** GET reads the ledger; POST imports or applies one CAS classification. */
  legacyData(actor: string, root: string, project: string, params: URLSearchParams, change?: unknown) {
    if (typeof project !== 'string' || !project || project.length > 200) throw invalid();
    const scope = this.scope(actor, root, project);
    if (change === undefined) return this.read(scope, params);
    if (params.size !== 1 || params.get('project') !== project) throw invalid();
    const parsed = legacyDataChange(change);
    return parsed.action === 'import' ? this.import(scope, parsed) : this.classify(scope, parsed);
  }
}

export function validateLegacyDataBackup(tables: Record<string, Record<string, unknown>[]>, actor: string | undefined) {
  const invalid: () => never = () => { throw new AppError('backup_data_invalid'); };
  const projects = new Map((tables.harness_windows_projects ?? []).map(row => [String(row.project), row]));
  const ids = new Set<string>(), keys = new Set<string>(), paths = new Map<string, string>(),
    saved = new Map<string, Record<string, unknown>>();
  for (const row of tables[legacyDataTable] ?? []) {
    if (row.owner !== actor) throw new AppError('windows_project_backup_scope', 403);
    const project = projects.get(String(row.project));
    if (!project || project.owner !== actor || project.rootSessionId !== row.rootSessionId ||
        typeof row.id !== 'string' || !admissionUuid.test(row.id) || ids.has(row.id) ||
        typeof row.project !== 'string' || typeof row.rootSessionId !== 'string' ||
        typeof row.sourcePath !== 'string' || !isSafeSourcePath(row.sourcePath) ||
        typeof row.sourceSha256 !== 'string' || !SHA.test(row.sourceSha256) ||
        typeof row.content !== 'string' || Buffer.byteLength(row.content, 'utf8') > CONTENT_LIMIT ||
        hashBytes(row.content) !== row.sourceSha256 ||
        (row.appliesTo !== null && (typeof row.appliesTo !== 'string' || Buffer.byteLength(row.appliesTo, 'utf8') > APPLIES_LIMIT)) ||
        (row.roleId !== null && (typeof row.roleId !== 'string' || !admissionUuid.test(row.roleId))) ||
        typeof row.version !== 'string' || !SHA.test(row.version) ||
        !Number.isSafeInteger(row.revision) || Number(row.revision) < 0 ||
        !Number.isSafeInteger(row.createdAt) || !Number.isSafeInteger(row.updatedAt) || Number(row.updatedAt) < Number(row.createdAt))
      invalid();
    const state = row.state;
    let classification: LegacyClassification | null = null;
    if (row.classification !== null) {
      if (typeof row.classification !== 'string') invalid();
      try { classification = legacyClassification(JSON.parse(String(row.classification))); } catch { invalid(); }
    }
    if (state === 'classified' ? !row.roleId || !classification :
        (state !== 'pending' && state !== 'rejected') || classification !== null) invalid();
    const sourceKey = JSON.stringify([row.owner, row.project, row.sourcePath, row.sourceSha256]);
    if (keys.has(sourceKey)) invalid();
    keys.add(sourceKey);
    const pathKey = JSON.stringify([row.owner, row.project, row.sourcePath]);
    const priorSha = paths.get(pathKey);
    if (priorSha !== undefined && priorSha !== row.sourceSha256) invalid();
    paths.set(pathKey, String(row.sourceSha256));
    ids.add(row.id);
    saved.set(row.id, row);
  }
  const requests = new Set<string>();
  for (const row of tables[legacyDataReceipts] ?? []) {
    if (row.owner !== actor) throw new AppError('windows_project_backup_scope', 403);
    if (typeof row.requestId !== 'string' || !admissionUuid.test(row.requestId) || requests.has(row.requestId) ||
        typeof row.fingerprint !== 'string' || !SHA.test(row.fingerprint) || typeof row.result !== 'string') invalid();
    let result: unknown;
    try { result = JSON.parse(String(row.result)); } catch { invalid(); }
    if (!result || typeof result !== 'object' || Array.isArray(result) || (result as { version?: unknown }).version !== 1) invalid();
    const parsed = result as { records?: unknown; record?: unknown };
    const rows = Array.isArray(parsed.records) ? parsed.records : parsed.record === undefined ? [] : [parsed.record];
    if (!rows.length) invalid();
    for (const record of rows) {
      const target = record as Record<string, unknown> | null;
      const project = target && typeof target === 'object' ? projects.get(String(target.project)) : undefined;
      const stored = target && typeof target === 'object' ? saved.get(String(target.id)) : undefined;
      if (!project || project.owner !== actor || project.rootSessionId !== target!.rootSessionId ||
          !stored || stored.project !== target!.project || stored.rootSessionId !== target!.rootSessionId) invalid();
    }
    requests.add(row.requestId);
  }
}

function isSafeSourcePath(value: string) {
  return value.length >= 1 && value.length <= PATH_LIMIT && !value.includes('\0') &&
    !/^[/\\]/.test(value) && !/^[A-Za-z]:/.test(value) && !value.split(/[\\/]/).includes('..');
}