import { emptyUserSelection, readSelection, readTextSelections, resolveTextSelection, savedTextSelectionItems,
  textSelectionsFitMessage } from './project-selection.js';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { initializeProjectHarnessSchema } from './project-harness-schema.js';
import { worktreeForkIntents, worktreeSessions } from './project-worktree-fork.js';
import { StateStore } from './state.js';
import type { AppConfig } from './config.js';
import { FileService, type DeliveredFile } from './files.js';
import { AppError } from './errors.js';
import { strictFields } from './timetable-import.js';
import { shortText } from './life-state.js';
import { hashBytes, makeArchive, verifyArchive, ARCHIVE_LIMIT } from './safe-archive.js';
import { privateDirectory, readLocal, writePrivate } from './local-files.js';
import { escapeHtml } from './development-artifacts.js';
import { localCalendar } from './calendar.js';
import { APPROVAL_NOTIFICATION_KIND } from './approval-notifications.js';
import { subagentStopTables } from './project-subagent-stop.js';
import { storedQuote } from './chat-quote.js';
import { hiddenConnectorSessions } from './connectors/session-binding.js';
import { PROJECT_RENAME_COMMANDS, PROJECT_TITLE_STATE, projectTitleId } from './project-session-rename.js';
import { admissionUuid, directoryDigest, hiddenWindowsProjectSessions, pairedProjectActor, readFrozenAdmission,
  windowsProjectRegistration } from './project-admission.js';
import { initializePaperclipTeamSchema } from './paperclip-team.js';
import { assertTeamCatalogOwner, initializeTeamCatalogSchema, teamCatalogTables, validateTeamCatalogBackup } from './team-catalog.js';
import { ProjectRoleTasks, roleTaskExecutor, roleTaskRuns, roleTaskTable, validateRoleTaskBackup } from './project-role-tasks.js';
import { noProjectArchiveReport, noProjectCutTable, noProjectExperienceKey, noProjectExperienceTable, noProjectInputTable,
  noProjectRoleTable, projectedNoProjectInputs } from './no-project-role.js';
import { hasWorkflowRoleExperience, pauseRestoredWorkflows, validateWorkflowBackup, workflowTables } from './project-workflow.js';
import { teamWorkTables, validateTeamWorkBackup } from './project-team-work.js';
import { mergeRoleExperienceCuts, ProjectRoleExperience, roleExperienceItems, roleExperiencePrivacy, roleExperienceReads,
  roleExperienceTables, validateRoleExperienceBackup } from './project-role-experience.js';
import { closeRestoredNoProjectAccess, mergeRoleExperiencePolicy, roleExperiencePolicyPrivacy, roleExperiencePolicyTables, validateRoleExperiencePolicyBackup }
  from './project-role-experience-policy.js';
import { legacyDataReceipts, legacyDataTable, legacyDataTables, validateLegacyDataBackup } from './project-legacy-data.js';

type Row = Record<string, string | number | null>;
const WORKSPACE_TABLES = new Set(['development_tasks', 'development_writers', 'development_mock_runs']);
const RUNTIME_TABLE = 'conversation_runtime';
const LOCAL_INSTALLATIONS = 'approval_installations';
const MESSAGE_REQUESTS = 'message_requests';
const TEXT_SELECTIONS = 'harness_project_text_selections';
const ADMISSIONS = 'harness_project_admissions';
const WINDOWS_PROJECTS = 'harness_windows_projects';
const WINDOWS_PROJECT_RECEIPTS = 'harness_windows_project_receipts';
interface Snapshot { schemaVersion: 7|8|9|10|11|12|13|14|15|16|17|18|19|20; tables: Record<string, Row[]>; workspaceFiles: { path: string; entry: string }[]; settings: Record<string, unknown>; withheld: string[] }
const noProjectExperienceArchive=(tables:Snapshot['tables'])=>!!tables[noProjectExperienceTable]?.length ||
  [...roleExperienceTables,...roleExperiencePolicyTables].some(name=>tables[name]?.some(row=>row.project===noProjectExperienceKey));
const ADMISSION_TABLES = [ADMISSIONS,WINDOWS_PROJECTS,WINDOWS_PROJECT_RECEIPTS];
const hasPaperclipTables = (tables:Snapshot['tables'])=>Object.keys(tables).some(name=>name.startsWith('harness_product_team_'));
const hasRoleExperience = (tables:Snapshot['tables'])=>roleExperienceTables.some(table=>tables[table]?.length) ||
  tables[roleTaskTable]?.some(row=>JSON.parse(String(row.description)).experienceVersion===1);
const hasWorkflow = (tables:Snapshot['tables'])=>workflowTables.some(table=>tables[table]?.length) ||
  tables[roleTaskTable]?.some(row=>JSON.parse(String(row.description)).workflow);
export type ExportSelection = { kind: 'conversation'; sessionId: string; turnIds?: string[]; fileIds?: string[] } | { kind: 'project'; taskId: string };
export interface ArchiveRecord { id: string; kind: 'export' | 'backup'; version: string; privacyVersion: string; createdAt: number; dailyDate: string | null; payload: string }
export interface RestoreReceipt { id: string; createdAt: number; directory: string; counts: { conversations: number; turns: number; memories: number; files: number; tasks: number; tables: number }; message: string; needsLogin: string[]; paused: true; withheldCount: number }
const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2));
const safeRelative = (path: string) => path.length < 400 && !path.startsWith('/') && !/[\\:\x00-\x1f]/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !part.startsWith('.'));

function projectTitleScope(tables:Snapshot['tables']) {
  const sessions=new Map(tables.sessions!.filter(row=>row.deletedAt===null).map(row=>[row.id,row]));
  const roots=new Set(tables.harness_chats!.filter(row=>row.assistant==='Vertin' && row.project!=='@secretaries' &&
    sessions.has(row.session)).map(row=>row.session));
  const scope=new Set([...roots,...tables.harness_project_tasks!.filter(row=>row.state==='active' &&
    roots.has(row.root) && sessions.get(row.session)?.kind==='side').map(row=>row.session)]);
  const turns=new Map(tables.turns!.map(row=>[row.id,row]));
  const branches=new Map(tables.conversation_branches!.map(row=>[row.sessionId,row]));
  const descendants=new Map<Row[string],Row[string][]>();
  for (const fork of tables.harness_workbench_forks!) {
    const child=sessions.get(fork.child), branch=branches.get(fork.child), cut=turns.get(fork.turnId);
    if (typeof fork.sessionId!=='string' || typeof fork.child!=='string' || !child || !branch ||
        child.sourceSessionId!==fork.sessionId || child.sourceTurnId!==fork.turnId || cut?.sessionId!==fork.sessionId ||
        branch.parentSessionId!==fork.sessionId || branch.beforeTurnId!==fork.turnId ||
        branch.includeCut!==1 || branch.cutUserOnly!==0) continue;
    const children=descendants.get(fork.sessionId)??[];
    children.push(fork.child);
    descendants.set(fork.sessionId,children);
  }
  for (const parent of scope) for (const child of descendants.get(parent??null)??[]) scope.add(child);
  return scope;
}

function archivedTextSelections(tables: Snapshot['tables']) {
  const turns=new Map(tables.turns!.map((turn,position)=>[turn.id,{turn,position}]));
  const tasks=new Map(tables.harness_project_tasks!.map(task=>[task.session,task]));
  const sessions=new Map(tables.sessions!.map(session=>[session.id,session]));
  const roots=new Map(tables.harness_chats!.map(root=>[root.session,root]));
  const jobs=new Map(tables.harness_jobs!.map(job=>[job.id,job]));
  const requests=new Map(tables[MESSAGE_REQUESTS]!.map(request=>[request.turnId,request]));
  const legacy=new Map(tables.harness_user_selections!.map(ref=>[ref.turn,ref]));
  const finals=new Map(tables.harness_activity!.filter(row=>row.id==='final' && row.kind==='final').map(row=>[row.job,row]));
  const hidden=new Set([
    ...tables.turn_annotations!.filter(row=>row.editedAt!==null || row.deletedAt!==null).map(row=>row.turnId),
    ...tables.turn_supersessions!.flatMap(row=>[row.source,row.replacement]),
    ...tables.memory_barriers!.map(row=>row.sourceTurnId),
    ...tables.workspace_rewind_requests!.map(row=>row.job),
    ...tables.harness_control_turns!.map(row=>row.job),
    ...tables.harness_live_inputs!.flatMap(row=>[row.id,row.mirror]),
    ...tables.harness_job_plan!.map(row=>row.job),
    ...tables.harness_plan_decisions!.map(row=>row.followUpTurnId)
  ]);
  const accessible=(turn:Row,project:string)=>{
    const job=jobs.get(turn.id);
    return job?.mirror===null && job?.assistant==='Vertin' && job.project===project &&
      requests.get(turn.id)?.sessionId===turn.sessionId && !hidden.has(turn.id);
  };
  return (group:Row)=>{
    const target=turns.get(group.turn), marker=legacy.get(group.turn);
    const items=savedTextSelectionItems(group,requests.get(group.turn)?.fingerprint);
    const task=target && tasks.get(target.turn.sessionId), root=task && roots.get(task.root);
    if (!target || typeof target.turn.message!=='string' || !items || !marker || !emptyUserSelection(marker) ||
        task?.state!=='active' || root?.assistant!=='Vertin' || typeof root.project!=='string' || !accessible(target.turn,root.project)) return;
    const taskSession=sessions.get(task.session), rootSession=sessions.get(task.root);
    if (taskSession?.kind!=='side' || taskSession.sourceSessionId!==null || taskSession.archived!==0 ||
        taskSession.deletedAt!==null || rootSession?.archived!==0 || rootSession.deletedAt!==null) return;
    const resolved=[];
    for (const item of items) {
      const source=turns.get(item.source);
      if (!source || source.position>=target.position || source.turn.status!=='completed' ||
          source.turn.sessionId!==task.session || !accessible(source.turn,root.project)) return;
      const final=finals.get(item.source);
      const seq=item.role==='assistant' && typeof final?.seq==='number' && final.seq>0 ? final.seq : null;
      const body=item.role==='assistant' ? final?.input : source.turn.message;
      if (typeof body!=='string' || (item.role==='assistant' && seq===null)) return;
      const selection=resolveTextSelection(item,body,seq);
      if (!selection) return;
      resolved.push(selection);
    }
    return textSelectionsFitMessage(target.turn.message,resolved) ? items : undefined;
  };
}

/** Logical SQLite rows + immutable originals + workspace, with no runtime credentials or SQL from an archive. */
export class PortabilityService {
  private timer: NodeJS.Timeout | undefined;
  private dailyFailure: { date: string; code: string } | null = null;
  constructor(readonly store: StateStore, readonly config: Pick<AppConfig, 'workspaceDir' | 'briefing' | 'llm' | 'weather' | 'timetableFile' | 'monitorFixtureFile' | 'pairingToken' | 'ownerId'>, readonly files = new FileService(store), private readonly now = Date.now) {}
  private get pairedActor() {
    return pairedProjectActor(this.config.ownerId,this.config.pairingToken);
  }
  assertWindowsProjectBackupScope(actor?:string) {
    if (hiddenWindowsProjectSessions(this.store.db,actor).length) throw new AppError('windows_project_backup_scope',403);
    assertTeamCatalogOwner(this.store.db,actor);
  }
  privacyVersion(): string {
    const privacy:unknown[] = [this.store.life.contextVersion(), this.store.permissions.revision(),
      this.store.db.prepare('SELECT * FROM todo_deletions ORDER BY todoId').all()];
    const experience=roleExperiencePrivacy(this.store.db);
    if (experience) privacy.push(experience);
    const policy=roleExperiencePolicyPrivacy(this.store.db);
    if (policy) privacy.push(policy);
    const protectedSessions = hiddenConnectorSessions(this.store);
    // Older archive formats have no proof that they excluded protected history.
    return hashBytes(JSON.stringify(protectedSessions.size
      ? [...privacy, ['connector-protected', ...[...protectedSessions].sort()]] : privacy));
  }
  private clean(value: unknown): unknown {
    if (typeof value === 'string') return this.store.life.sanitize(this.store.life.protectedText(value)).replaceAll(resolve(this.config.workspaceDir), '@workspace');
    if (Array.isArray(value)) return value.map((entry) => this.clean(entry));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, this.clean(entry)]));
    return value;
  }
  private cleanRow(row: Row): Row {
    return Object.fromEntries(Object.entries(row).map(([key, value]) => {
      if (typeof value !== 'string') return [key, value];
      if (key === 'quoteRef') {
        const source = storedQuote(value);
        return [key, source ? JSON.stringify(source) : null];
      }
      if (['payload', 'preview'].includes(key)) {
        try { return [key, JSON.stringify(this.clean(JSON.parse(value)))]; } catch { throw new AppError('backup_data_invalid'); }
      }
      return [key, this.clean(value) as string];
    }));
  }
  private restoreRow(table: string, raw: Row, workspace: string): Row {
    if (table===TEXT_SELECTIONS) return raw; // references are verified and privacy-filtered as a whole
    if (table===legacyDataTable || table===legacyDataReceipts) return raw; // origin bytes and their SHA-256 stay verbatim
    if (workflowTables.some(name=>name===table)) return this.workflowStateRow(raw);
    if (roleExperienceTables.some(name=>name===table) || roleExperiencePolicyTables.some(name=>name===table)) return raw;
    if (teamCatalogTables.some(name=>name===table) || table===roleTaskRuns) return this.catalogStateRow(raw);
    if (table===roleTaskTable) return this.roleTaskStateRow(raw);
    const row = table===ADMISSIONS ? this.admissionBackupRow(raw) : this.cleanRow(raw);
    // Relocate structured paths and preserve literal @workspace text in user data.
    const remap = (path: unknown) => {
      if (typeof path !== 'string' || !/^@workspace[/\\]/.test(path)) throw new AppError('backup_data_invalid');
      const relativePath = path.slice('@workspace/'.length).replaceAll('\\', '/');
      if (!safeRelative(relativePath)) throw new AppError('backup_data_invalid');
      return join(workspace, relativePath);
    };
    if (WORKSPACE_TABLES.has(table)) {
      row.workspace = remap(row.workspace);
      if (table === 'development_mock_runs') {
        const payload = JSON.parse(String(row.payload));
        payload.workspace = remap(payload.workspace);
        if (payload.workspace !== row.workspace) throw new AppError('backup_data_invalid');
        row.payload = JSON.stringify(payload);
      }
    }
    return row;
  }
  private snapshotRow(table: string, raw: Row): Row {
    if (table===TEXT_SELECTIONS) return raw;
    if (table===legacyDataTable || table===legacyDataReceipts) return raw; // origin bytes and their SHA-256 stay verbatim
    if (workflowTables.some(name=>name===table)) return this.workflowStateRow(raw);
    if (roleExperienceTables.some(name=>name===table) || roleExperiencePolicyTables.some(name=>name===table)) return raw;
    if (teamCatalogTables.some(name=>name===table) || table===roleTaskRuns) return this.catalogStateRow(raw);
    if (table===roleTaskTable) return this.roleTaskStateRow(raw);
    if (table===ADMISSIONS) return this.admissionBackupRow(raw);
    const row = this.cleanRow(raw);
    if (!WORKSPACE_TABLES.has(table)) return row;
    if (typeof row.workspace !== 'string' || !/^@workspace[/\\]/.test(row.workspace)) throw new AppError('backup_data_invalid');
    row.workspace = row.workspace.replaceAll('\\', '/');
    if (table === 'development_mock_runs') {
      const payload = JSON.parse(String(row.payload));
      if (typeof payload.workspace !== 'string' || payload.workspace.replaceAll('\\', '/') !== row.workspace) throw new AppError('backup_data_invalid');
      payload.workspace = row.workspace;
      row.payload = JSON.stringify(payload);
    }
    return row;
  }
  private admissionBackupRow(row:Row) {
    if (typeof row.configuration!=='string') return row;
    const configuration=readFrozenAdmission(row.configuration);
    const template=configuration.template;
    if (template?.catalog) {
      this.catalogStateRow({template:row.configuration});
      return row;
    }
    if (template) configuration.template={...template,roles:this.clean(template.roles) as Record<string,unknown>[]};
    return {...row,configuration:JSON.stringify(configuration)};
  }
  private catalogStateRow(row:Row) {
    for (const value of [row.template,row.result]) {
      if (typeof value==='string' && this.store.life.sanitize(this.store.life.protectedText(value))!==value)
        throw new AppError('team_catalog_backup_conflict',409);
    }
    return row;
  }

  private roleTaskStateRow(row:Row) {
    this.catalogStateRow({template:row.configuration??null,result:row.description??null});
    return row;
  }
  private workflowStateRow(row:Row) {
    this.catalogStateRow({template:row.plan??null,result:row.payload??null});
    return row;
  }
  private schemas(db = this.store.db) {
    // Pairing-bound receipts do not travel in portable archives.
    const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('phone_installations','phone_write_journal','device_node_bindings','node_write_journal','node_scoped_write_origins','approval_hms_registrations','approval_hms_preferences','approval_push_revocations','turn_dsh_boundaries','turn_fork_requests','turn_fork_bindings','connector_session_bindings','connector_openbao_grants','harness_guardian_resume_commands','harness_workbench_stop_commands','harness_guide_jobs','harness_guide_commands','harness_guide_queue_admissions','harness_queue_commands','harness_queue_admission_order','harness_queue_effective_order','harness_queue_item_edits','harness_queue_order_revision','harness_queue_stop_attempts','harness_queue_stop_batches','harness_queue_stop_members','harness_queue_resume_commands','harness_queue_mutation_commands','harness_queue_send_now_commands','harness_queue_delete_authority','harness_compaction_workers','harness_compaction_commands','harness_completed_display_reasoning','harness_workbench_file_artifacts','harness_worker_copy_enrollments','${PROJECT_RENAME_COMMANDS}') ORDER BY name`).all() as { name: string }[]).map(({ name }) => name);
    const privateTables:readonly string[]=[roleExperienceReads,noProjectInputTable,worktreeForkIntents,'managed_plugin_market_operations',...subagentStopTables];
    return Object.fromEntries(names.filter(name=>!privateTables.includes(name)).map((name) => {
      if (!/^[a-z_]+$/.test(name)) throw new AppError('backup_schema_invalid');
      return [name, db.prepare(`PRAGMA table_info(${name})`).all() as unknown as { name: string; type: string; notnull: number }[]];
    }));
  }
  list() { return (this.store.db.prepare('SELECT * FROM portability_archives ORDER BY createdAt DESC,rowid DESC LIMIT 30').all() as unknown as ArchiveRecord[]).map((row) => this.archiveView(row)); }
  backupIssue() { return this.dailyFailure; }
  private archiveView(row: ArchiveRecord) {
    const available = row.privacyVersion === this.privacyVersion();
    return { id: row.id, kind: row.kind, version: row.version, createdAt: row.createdAt, dailyDate: row.dailyDate,
      details: available || !hiddenConnectorSessions(this.store).size ? JSON.parse(row.payload) as Record<string, unknown> : {},
      available, downloadUrl: `/v1/archives/${row.id}/download?version=${row.version}` };
  }
  private saveArchive(kind: ArchiveRecord['kind'], bytes: Buffer, details: Record<string, unknown>, dailyDate: string | null = null) {
    const id = randomUUID(), directory = privateDirectory(this.store.dataDir, ['archives']), version = hashBytes(bytes);
    writePrivate(join(directory, id), bytes);
    try {
      const row: ArchiveRecord = { id, kind, version, privacyVersion: this.privacyVersion(), createdAt: this.now(), dailyDate, payload: JSON.stringify(details) };
      this.store.db.prepare('INSERT INTO portability_archives VALUES(?,?,?,?,?,?,?)').run(id, kind, version, row.privacyVersion, row.createdAt, dailyDate, row.payload);
      return this.archiveView(row);
    } catch (error) { rmSync(join(directory, id), { force: true }); throw error; }
  }
  download(id: string, version: unknown) {
    this.assertWindowsProjectBackupScope(this.pairedActor);
    const row = this.store.db.prepare('SELECT * FROM portability_archives WHERE id=?').get(id) as unknown as ArchiveRecord | undefined;
    if (!row) throw new AppError('archive_not_found', 404);
    if (row.version !== version || row.privacyVersion !== this.privacyVersion()) throw new AppError('archive_stale', 409);
    const bytes = readLocal(privateDirectory(this.store.dataDir, ['archives']), id, ARCHIVE_LIMIT);
    if (hashBytes(bytes) !== row.version) throw new AppError('archive_checksum_failed');
    return { bytes, name: `muse-${row.kind}-${id.slice(0, 8)}.zip` };
  }
  export(raw: unknown) {
    this.assertWindowsProjectBackupScope(this.pairedActor);
    const value = strictFields(raw, ['selection']), selection = strictFields(value.selection, ['kind', 'sessionId', 'turnIds', 'fileIds', 'taskId']);
    if (!['conversation', 'project'].includes(String(selection.kind))) throw new AppError('invalid_export_scope');
    let taskId: string | undefined, sessionId: string, title: string;
    if (selection.kind === 'project') {
      if (Object.keys(selection).some((key) => !['kind', 'taskId'].includes(key)) || !this.files.development) throw new AppError('invalid_export_scope');
      const task = this.files.development.get(shortText(selection.taskId)); taskId = task.id; sessionId = task.sessionId; title = task.title;
    } else {
      if (Object.keys(selection).some((key) => !['kind', 'sessionId', 'turnIds', 'fileIds'].includes(key))) throw new AppError('invalid_export_scope');
      sessionId = shortText(selection.sessionId); title = this.store.session(sessionId).title;
    }
    const chosenIds = (field: unknown): Set<string> | undefined => {
      if (field === undefined) return undefined;
      if (!Array.isArray(field) || !field.length || field.length > 5000 || field.some((id) => typeof id !== 'string')) throw new AppError('invalid_export_scope');
      return new Set(field as string[]);
    };
    const turnIds = chosenIds(selection.turnIds), fileIds = chosenIds(selection.fileIds);
    return this.store.atomic(() => {
      const snapshot = this.store.life.ordinarySnapshot(sessionId), session = snapshot.sessions[0]!;
      const turns = session.turns.filter((turn) => !turnIds || turnIds.has(turn.id));
      if (turnIds && turns.length !== turnIds.size) throw new AppError('invalid_export_scope');
      const scopedFiles = taskId ? this.files.currentTaskFiles(taskId) : this.files.list(sessionId);
      const candidates = scopedFiles.filter((file) => fileIds ? fileIds.has(file.id) : !turnIds || (file.turnId !== null && turnIds.has(file.turnId)));
      if (fileIds && candidates.length !== fileIds.size) throw new AppError('invalid_export_scope');
      const output: Record<string, Buffer> = {}, originals: { file: DeliveredFile; path: string }[] = [], withheld: string[] = [];
      for (const file of candidates) {
        try { const content = this.files.get(file.id, file.version), path = `files/${file.id}.${file.name.split('.').at(-1)!.toLowerCase()}`; output[path] = content.bytes; originals.push({ file, path }); }
        catch (error) { if (!(error instanceof AppError) || error.code !== 'file_withheld') throw error; withheld.push(file.id); }
      }
      const links = (turnId?: string) => originals.filter(({ file }) => turnId ? file.turnId === turnId : !file.turnId).map(({ file, path }) => `<p><a href="${path}">${escapeHtml(String(this.clean(file.name)))}</a> · 原件 · ${file.version.slice(0, 12)}</p>`).join('');
      output['chat.html'] = Buffer.from(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(String(this.clean(title)))}</title><style>body{max-width:800px;margin:40px auto;padding:24px;font:17px/1.8 system-ui;color:#263d36;background:#f5f5f0}article{background:white;border-radius:16px;padding:24px;margin:20px 0}p{white-space:pre-wrap;overflow-wrap:anywhere}small{color:#6b7c72}</style><h1>${escapeHtml(String(this.clean(title)))}</h1><p>所选范围：${turnIds ? `${turns.length} 段交流` : '整个原对话'}；${originals.length} 份交付原件。临时聊天、已删除消息与已遗忘内容不在包中。</p>${turns.map((turn) => `<article id="turn-${turn.id}"><small>${new Date(turn.createdAt).toISOString()}</small><h2>你</h2><p>${escapeHtml(turn.message)}</p><h2>MUSE</h2><p>${escapeHtml(turn.reply ?? '这轮没有保留回复。')}</p>${links(turn.id)}</article>`).join('')}${links()}${withheld.length ? '<p>部分原件含已更正或遗忘的内容，未放入本包。</p>' : ''}</html>`);
      output['selection.json'] = jsonBytes({ selection, sessionId, turnIds: turns.map((turn) => turn.id), files: originals.map(({ file, path }) => ({ id: file.id, name: this.clean(file.name), version: file.version, path })), withheld });
      if (taskId) output['task.json'] = jsonBytes(this.clean(this.files.development!.detail(taskId)));
      const details = { selection, conversations: 1, turns: turns.length, files: originals.length, withheld: withheld.length };
      return this.saveArchive('export', makeArchive('export', output, details, this.now()), details);
    });
  }
  private snapshot(output: Record<string, Buffer>): Snapshot {
    let remaining = ARCHIVE_LIMIT;
    const pack = (entry: string, bytes: Buffer) => {
      if (Object.hasOwn(output, entry)) return;
      if (bytes.length > remaining) throw new AppError('archive_too_large', 413);
      remaining -= bytes.length;
      output[entry] = bytes;
    };
    const tables = Object.fromEntries(Object.keys(this.schemas()).map((name) => [name, name === LOCAL_INSTALLATIONS ? []
      : (this.store.db.prepare(`SELECT * FROM ${name}`).all() as Row[]).map((row) => this.snapshotRow(name, row))]));
    if (tables[roleExperienceItems]?.length) tables[roleExperienceItems]=new ProjectRoleExperience(this.store,
      text=>this.store.life.sanitize(this.store.life.protectedText(text))).archiveRows(tables[roleExperienceItems]);
    const [experiencePolicy]=roleExperiencePolicyTables;
    if (tables[experiencePolicy]?.length) tables[experiencePolicy]=new ProjectRoleExperience(this.store,
      text=>this.store.life.sanitize(this.store.life.protectedText(text))).archivePolicyRows(tables[experiencePolicy]);
    const liveSessions = new Set(tables.sessions!.filter((row) => row.deletedAt === null).map((row) => row.id));
    tables.conversation_branches = tables.conversation_branches!.filter((row) => liveSessions.has(row.sessionId));
    tables.sessions = tables.sessions!.map((row) => liveSessions.has(row.id)
      ? { ...row, carriedContent: this.store.life.conversationExcerpt(this.store.session(String(row.id))) }
      : { ...row, title: '[已删除会话]', carriedContent: null, sourceSessionId: null, sourceTurnId: null });
    for (const [name, rows] of Object.entries(tables)) if (name !== 'sessions' && rows.some((row) => Object.hasOwn(row, 'sessionId'))) tables[name] = rows.filter((row) => liveSessions.has(row.sessionId!));
    if (tables[PROJECT_TITLE_STATE]?.length) {
      const scope=projectTitleScope(tables);
      tables[PROJECT_TITLE_STATE]=tables[PROJECT_TITLE_STATE].filter(row=>scope.has(row.sessionId));
    }
    if (!tables[PROJECT_TITLE_STATE]?.length) delete tables[PROJECT_TITLE_STATE];
    if (tables.harness_user_selections) {
      const byTurn = new Map(tables.turns!.map(row => [row.id,row]));
      tables.harness_user_selections = tables.harness_user_selections.flatMap(row => {
        const target=byTurn.get(row.turn);
        if (!target || !liveSessions.has(target.sessionId)) return [];
        // Preserve that a reference was required so a resumed job cannot silently run
        // the plain message. A withheld source leaves no excerpt, comment or source ID.
        return [byTurn.has(row.source) && readSelection(this.store,String(target.sessionId),String(row.turn)) ?
          row : {turn:String(row.turn),source:null,offset:null,length:null,digest:null,comment:null}];
      });
    }
    const taskIds = new Set(tables.development_tasks!.map((row) => row.id)), subscriptionIds = new Set(tables.subscriptions!.map((row) => row.id)), browserIds = new Set(tables.browser_tasks!.map((row) => row.id));
    for (const [name, rows] of Object.entries(tables)) {
      if (name.startsWith('development_') && rows.some((row) => Object.hasOwn(row, 'taskId'))) tables[name] = rows.filter((row) => taskIds.has(row.taskId!));
      if (name === 'browser_transitions') tables[name] = rows.filter((row) => browserIds.has(row.taskId!));
      if (name === 'monitor_hits') tables[name] = rows.filter((row) => subscriptionIds.has(row.subscriptionId!));
    }
    tables.delivery_messages = tables.delivery_messages!.filter((row) => row.kind !== APPROVAL_NOTIFICATION_KIND);
    const turnIds = new Set(tables.turns!.map((row) => row.id)), messageIds = new Set(tables.delivery_messages.map((row) => row.id));
    for (const name of ['turn_memory_versions', 'turn_authorizations', 'turn_contexts']) tables[name] = tables[name]!.filter((row) => turnIds.has(row.turnId!));
    tables.operations = tables.operations!.filter((row) => turnIds.has(row.turnId!));
    const operations = new Set(tables.operations.map((row) => row.id)); tables.approvals = tables.approvals!.filter((row) => operations.has(row.operationId!));
    const projectMessages = new Set(tables.delivery_messages.filter(row=>row.kind==='project').map(row=>row.id));
    tables.delivery_outbox = tables.delivery_outbox!.filter((row) => messageIds.has(row.messageId!) &&
      (!projectMessages.has(row.messageId) || (typeof row.deviceId==='string' && row.deviceId.startsWith('sim-'))));
    const deliveries = new Set(tables.delivery_outbox.map((row) => row.id));
    tables.delivery_attempts = tables.delivery_attempts!.filter((row) => deliveries.has(row.deliveryId!)); tables.simulated_inbox = tables.simulated_inbox!.filter((row) => deliveries.has(row.id!));
    const events = new Set(tables.monitor_hits!.map((row) => row.eventId)); tables.monitor_events = tables.monitor_events!.filter((row) => events.has(row.id));
    const annotations = new Set(tables.turn_annotations!.filter((row) => row.deletedAt !== null).map((row) => row.turnId));
    const memorySources = new Set(tables.memory_barriers!.flatMap((row) => typeof row.sourceTurnId === 'string' ? [row.sourceTurnId] : []));
    const allowReply = this.store.life.replyFilter(), versions = new Map(tables.turn_contexts!.map((row) => [row.turnId, String(row.version)]));
    tables.turns = tables.turns!.map((row) => annotations.has(row.id) ? { ...row, message: '[已删除的消息]', reply: null }
      : { ...row, ...this.store.life.retainedTurnText({ id: String(row.id), message: String(row.message), reply: typeof row.reply === 'string' ? row.reply : null }, memorySources, allowReply(versions.get(row.id))) });
    if (tables[TEXT_SELECTIONS]?.length) {
      const verify=archivedTextSelections(tables);
      const sessionByTurn=new Map(tables.turns.map(row=>[row.id,String(row.sessionId)]));
      tables[TEXT_SELECTIONS]=tables[TEXT_SELECTIONS].filter(group=>{
        const items=verify(group), session=sessionByTurn.get(group.turn);
        return items && session && items.every(item=>this.clean(item.comment)===item.comment) &&
          readTextSelections(this.store,session,String(group.turn));
      });
    }
    if (!tables[TEXT_SELECTIONS]?.length) delete tables[TEXT_SELECTIONS];
    // Barriers retain source/version metadata; erased values are never packed as hidden history.
    tables.memory_barriers = tables.memory_barriers!.map((row) => ({ ...row, oldValue: null }));
    for (const name of ['development_leases', 'sync_changes', RUNTIME_TABLE]) tables[name] = [];
    const withheld: string[] = [];
    tables.delivered_files = tables.delivered_files!.filter((row) => {
      try { const file = this.files.get(String(row.id), row.version); pack(`files/${file.row.version}`, file.bytes); return true; }
      catch (error) { if (!(error instanceof AppError) || !['file_withheld', 'file_not_found'].includes(error.code)) throw error; withheld.push(`file:${row.id}`); return false; }
    });
    // A withheld original must not leave a dangling message-attachment link.
    const packedFiles = new Set(tables.delivered_files!.map((row) => row.id));
    const packedTurns = new Set(tables.turns!.map((row) => row.id));
    tables.message_attachments = tables.message_attachments!.filter((row) =>
      packedFiles.has(String(row.fileId)) && packedTurns.has(String(row.turnId)));
    const workspaceFiles: Snapshot['workspaceFiles'] = [];
    const root = privateDirectory(this.config.workspaceDir);
    const visit = (path: string) => {
      for (const child of readdirSync(path, { withFileTypes: true })) {
        const location = join(path, child.name), name = relative(root, location).split('\\').join('/');
        if (!safeRelative(name) || /(^|\/)(node_modules|credentials|auth\.json|secrets?)(\/|$)/i.test(name)) { withheld.push('workspace:private-or-cache'); continue; }
        if (child.isSymbolicLink()) throw new AppError('backup_unsafe_file');
        if (child.isDirectory()) { if (name.split('/').length > 20) throw new AppError('backup_unsafe_file'); visit(location); }
        else {
          if (workspaceFiles.length >= 500 || lstatSync(location).size > remaining) throw new AppError('archive_too_large', 413);
          const bytes = readLocal(root, name, remaining);
          if (!this.files.allowed(bytes, name)) { withheld.push(`workspace:${workspaceFiles.length}`); continue; }
          const entry = `workspace/file-${workspaceFiles.length}`; pack(entry, bytes); workspaceFiles.push({ path: name, entry });
        }
      }
    };
    visit(root);
    const settings = { model: this.config.llm.model, timeZone: this.config.briefing.timeZone, briefingTime: this.config.briefing.time,
      weatherProvider: this.config.weather.provider, weatherLocation: this.config.weather.location, weatherLatitude: this.config.weather.latitude, weatherLongitude: this.config.weather.longitude };
    // Synthetic source fixtures/configurations are needed even if configured outside the workspace.
    for (const [key, path] of [['timetable', this.config.timetableFile], ['monitor', this.config.monitorFixtureFile], ['weather', this.config.weather.fixtureFile]] as const) {
      const bytes = readLocal(dirname(path), basename(path)); if (!this.files.allowed(bytes, path)) throw new AppError('backup_data_invalid'); pack(`sources/${key}.json`, bytes);
    }
    this.archiveNoProjectRoles(tables);
    this.archiveNoProjectExperience(tables);
    const schemaVersion=legacyDataTables.some(name=>tables[name]?.length) ? 20 : tables[worktreeSessions]?.length ? 19 : noProjectExperienceArchive(tables) ? 18 : tables[noProjectRoleTable]?.length || tables[noProjectCutTable]?.length ? 17 :
      hasWorkflowRoleExperience(tables) ? 16 : teamWorkTables.some(name=>tables[name]?.length) ? 15 :
      roleExperiencePolicyTables.some(name=>tables[name]?.length) ? 14 : hasWorkflow(tables) ? 13 :
      hasRoleExperience(tables) ? 12 : tables[roleTaskRuns]?.length ? 11 : tables[roleTaskTable]?.length ? 10 : tables[teamCatalogTables[0]]?.length ? 9 :
      ADMISSION_TABLES.some(name=>tables[name]?.length) ? 8 : 7;
    if (schemaVersion<20) for (const name of legacyDataTables) delete tables[name];
    if (schemaVersion<19) delete tables[worktreeSessions];
    else {
      this.validateWorktreeLocations(tables);
      // A registered Git workspace can fork without enabling the team catalog.
      for (const name of teamCatalogTables) tables[name] ??= [];
    }
    if (schemaVersion<18) delete tables[noProjectExperienceTable];
    if (schemaVersion<17) for (const name of [noProjectRoleTable,noProjectCutTable]) delete tables[name];
    if (schemaVersion<15) for (const name of teamWorkTables) delete tables[name];
    if (schemaVersion<14) for (const name of roleExperiencePolicyTables) delete tables[name];
    if (schemaVersion<13) for (const name of workflowTables) delete tables[name];
    if (schemaVersion<12) for (const name of roleExperienceTables) delete tables[name];
    if (schemaVersion<11) delete tables[roleTaskRuns];
    if (schemaVersion<10) delete tables[roleTaskTable];
    if (schemaVersion<9) for (const name of teamCatalogTables) delete tables[name];
    if (schemaVersion===7) for (const name of ADMISSION_TABLES) delete tables[name];
    return { schemaVersion, tables, workspaceFiles, settings: this.clean(settings) as Record<string, unknown>, withheld };
  }
  backup(dailyDate: string | null = null) {
    return this.store.atomic(() => {
      this.assertWindowsProjectBackupScope(this.pairedActor);
      if (hiddenConnectorSessions(this.store).size) throw new AppError('connector_backup_unavailable', 409);
      const old = dailyDate ? this.store.db.prepare('SELECT * FROM portability_archives WHERE dailyDate=?').get(dailyDate) as unknown as ArchiveRecord | undefined : undefined;
      if (old && old.privacyVersion === this.privacyVersion()) return this.archiveView(old);
      const output: Record<string, Buffer> = {}, snapshot = this.snapshot(output); output['data/state.json'] = jsonBytes(snapshot);
      const details = { tables: Object.keys(snapshot.tables).length, conversations: snapshot.tables.sessions!.filter((row) => row.deletedAt === null).length, turns: snapshot.tables.turns!.length,
        memories: snapshot.tables.memory_facts!.filter((row) => row.status === 'active').length, files: snapshot.tables.delivered_files!.length, workspaceFiles: snapshot.workspaceFiles.length, tasks: snapshot.tables.development_tasks!.length, withheld: snapshot.withheld.length,
        explanation: '包含普通聊天、记忆版本、P1–P3 数据表、交付文件、工作区和可迁移设置。临时聊天、登录凭据及已遗忘内容不包含；恢复后工作暂停待核对。' };
      const archive = makeArchive('backup', output, details, this.now());
      // Replace an invalidated daily copy only after all current data has packed successfully.
      if (old) this.store.db.prepare('UPDATE portability_archives SET dailyDate=NULL WHERE id=?').run(old.id);
      return this.saveArchive('backup', archive, details, dailyDate);
    });
  }
  private mergeNoProjectCuts(target:StateStore) {
    const actor=this.pairedActor;
    if (!actor) return;
    const original=new ProjectRoleTasks(this.store,text=>this.store.life.sanitize(this.store.life.protectedText(text))).exportNoProjectCuts(actor);
    const task=target.db.prepare(`SELECT role.fingerprint, scope.job FROM ${roleTaskTable} role
      LEFT JOIN ${noProjectRoleTable} scope ON scope.job=role.jobId WHERE role.actor=? AND role.requestId=?`);
    const prior=target.db.prepare(`SELECT fingerprint FROM ${noProjectCutTable} WHERE actor=? AND requestId=?`);
    const add=target.db.prepare(`INSERT INTO ${noProjectCutTable} VALUES(?,?,?,?)`);
    for (const cut of original) {
      const rows=task.all(actor,cut.requestId);
      const known=prior.get(actor,cut.requestId);
      if (rows.some(row=>!row.job || row.fingerprint!==cut.fingerprint) || (known && known.fingerprint!==cut.fingerprint))
        throw new AppError('role_task_restore_conflict',409);
      if (!known && !rows.length) add.run(actor,cut.requestId,cut.fingerprint,cut.receipt);
    }
  }

  private archiveNoProjectRoles(tables:Snapshot['tables']) {
    const scopes=tables[noProjectRoleTable];
    if (!scopes?.length) return;
    const jobs=new Map(tables.harness_jobs!.map(row=>[row.id,row]));
    const turns=new Map(tables.turns!.map(row=>[row.id,row]));
    const runs=new Map(tables[roleTaskRuns]!.map(row=>[row.job,row]));
    const roles=new Map(tables[roleTaskTable]!.map(row=>[row.jobId,row]));
    const sessions=new Map(tables.sessions!.map(row=>[row.id,row]));
    for (const scope of scopes) {
      scope.historyOnly=1;
      const job=jobs.get(scope.job), turn=turns.get(scope.job), run=runs.get(scope.job);
      const role=roles.get(scope.job);
      if (!job || !turn || !role) throw new AppError('backup_data_invalid');
      job.lease=null;
      if (turn.status==='running' || turn.status==='queued') {
        turn.status='interrupted';
        turn.reply='非项目角色执行未随档恢复。';
      }
      if (run) {
        run.generation=null;
        run.worker='00000000-0000-4000-8000-000000000000';
        if (run.result && projectedNoProjectInputs(JSON.parse(String(scope.inputs))).length) {
          run.result=JSON.stringify({...JSON.parse(String(run.result)),summary:noProjectArchiveReport});
          turn.reply=noProjectArchiveReport;
          const session=sessions.get(role.sessionId);
          if (session) session.carriedContent=null;
        }
      }
    }
  }

  private archiveNoProjectExperience(tables:Snapshot['tables']) {
    for (const row of tables[roleExperienceItems]??[]) {
      if (row.project!==noProjectExperienceKey || row.state==='withdrawn') continue;
      Object.assign(row,{state:'withheld',content:null,appliesTo:null});
    }
    for (const row of tables[roleExperiencePolicyTables[0]]??[]) {
      if (row.project!==noProjectExperienceKey || row.kind!=='general') continue;
      const data=JSON.parse(String(row.data));
      const state=data.state==='withdrawn' || data.state==='rejected' ? data.state : 'needs_review';
      row.data=JSON.stringify({...data,state,content:null,appliesTo:null,reason:null,reviewReason:null});
    }
  }

  private validateSnapshot(files: Record<string, Buffer>): Snapshot {
    let snapshot: Snapshot; try { snapshot = JSON.parse(files['data/state.json']!.toString('utf8')) as Snapshot; } catch { throw new AppError('backup_data_invalid'); }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || ![7,8,9,10,11,12,13,14,15,16,17,18,19,20].includes(snapshot.schemaVersion) || !snapshot.tables || typeof snapshot.tables !== 'object' || Array.isArray(snapshot.tables) || !Array.isArray(snapshot.workspaceFiles) || !snapshot.settings || typeof snapshot.settings !== 'object' || !Array.isArray(snapshot.withheld) || snapshot.withheld.some((item) => typeof item !== 'string')) throw new AppError('backup_data_invalid');
    if ([noProjectRoleTable,noProjectCutTable].some(name=>Object.hasOwn(snapshot.tables,name)!==(snapshot.schemaVersion>=17)) ||
        Object.hasOwn(snapshot.tables,noProjectExperienceTable)!==(snapshot.schemaVersion>=18) ||
        Object.hasOwn(snapshot.tables,worktreeSessions)!==(snapshot.schemaVersion>=19) ||
        legacyDataTables.some(name=>Object.hasOwn(snapshot.tables,name)!==(snapshot.schemaVersion>=20)))
      throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion>=8 && (!Object.hasOwn(snapshot.tables,'harness_chats') ||
        ADMISSION_TABLES.some(name=>!Object.hasOwn(snapshot.tables,name)))) throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion>=9 && teamCatalogTables.some(name=>!Object.hasOwn(snapshot.tables,name))) throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion>=10 && !Object.hasOwn(snapshot.tables,roleTaskTable)) throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion>=11 && !Object.hasOwn(snapshot.tables,roleTaskRuns)) throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion>=12 && roleExperienceTables.some(name=>!Object.hasOwn(snapshot.tables,name))) throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion>=13 && workflowTables.some(name=>!Object.hasOwn(snapshot.tables,name))) throw new AppError('backup_data_invalid');
    if (roleExperiencePolicyTables.some(name=>snapshot.schemaVersion>=14 ? !Object.hasOwn(snapshot.tables,name) :
        Object.hasOwn(snapshot.tables,name))) throw new AppError('backup_data_invalid');
    if (teamWorkTables.some(name=>snapshot.schemaVersion>=15 ? !Object.hasOwn(snapshot.tables,name) :
        Object.hasOwn(snapshot.tables,name))) throw new AppError('backup_data_invalid');
    for (const table of [RUNTIME_TABLE, LOCAL_INSTALLATIONS, MESSAGE_REQUESTS, 'turn_contexts', 'timed_reminders', 'wake_rules', 'wake_occurrences', 'wake_source', 'wake_execution', 'conversation_branches', 'external_session_keys', 'session_model_selections', 'message_attachments', 'turn_supersessions', 'harness_workbench_forks', 'workspace_rewind_requests']) if (!Object.hasOwn(snapshot.tables, table)) snapshot.tables[table] = [];
    const schemas = this.schemas();
    // Project support is optional on the receiving installation. Derive its exact
    // schema from shipped DDL, independently of the enabled live services.
    const registry = new DatabaseSync(':memory:');
    try {
      initializeProjectHarnessSchema(registry);
      if (snapshot.schemaVersion>=9) initializeTeamCatalogSchema(registry);
      else for (const name of teamCatalogTables) delete schemas[name];
      const includesPaperclip=hasPaperclipTables(snapshot.tables);
      if (includesPaperclip) initializePaperclipTeamSchema(registry);
      else for (const name of Object.keys(schemas)) if (name.startsWith('harness_product_team_')) delete schemas[name];
      const projectSchemas = this.schemas(registry);
      if (Object.hasOwn(snapshot.tables, 'harness_chats')) {
        Object.assign(schemas, projectSchemas);
        for (const optional of ['harness_user_selections',TEXT_SELECTIONS,PROJECT_TITLE_STATE,roleTaskTable,roleTaskRuns,
          ...roleExperienceTables,...roleExperiencePolicyTables,...workflowTables,...teamWorkTables,...ADMISSION_TABLES,noProjectRoleTable,noProjectCutTable,
          noProjectExperienceTable,worktreeSessions,
          ...Object.keys(projectSchemas).filter(name=>name.startsWith('harness_product_team_'))])
          if (!Object.hasOwn(snapshot.tables,optional)) snapshot.tables[optional]=[];
        // Older formats keep their exact table set and never acquire the v20 ledger.
        if (snapshot.schemaVersion<20) for (const name of legacyDataTables) delete schemas[name];
      }
      else for (const name of Object.keys(projectSchemas)) delete schemas[name];
    } finally { registry.close(); }
    const installations = snapshot.tables[LOCAL_INSTALLATIONS];
    if (!Array.isArray(installations) || installations.length) throw new AppError('backup_data_invalid');
    if (Object.keys(snapshot.tables).sort().join(',') !== Object.keys(schemas).sort().join(',')) throw new AppError('backup_data_invalid');
    let rowCount = 0;
    for (const [name, columns] of Object.entries(schemas)) {
      const rows = snapshot.tables[name]; if (!Array.isArray(rows) || (rowCount += rows.length) > 100000) throw new AppError('backup_data_invalid');
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new AppError('backup_data_invalid');
        if (name === 'harness_project_tasks') {
          if (!Object.hasOwn(row, 'planEnabled')) row.planEnabled = 0;
          if (row.planEnabled !== 0 && row.planEnabled !== 1) throw new AppError('backup_data_invalid');
        }
        if (name === 'turns' && !Object.hasOwn(row, 'quoteRef')) row.quoteRef = null;
        if (name === 'turns' && !Object.hasOwn(row, 'replyReactionJson')) row.replyReactionJson = null;
        if (name === 'turns' && !Object.hasOwn(row, 'provider')) row.provider = null;
        if (name === 'turns' && !Object.hasOwn(row, 'model')) row.model = null;
        if (name === 'audit' && !Object.hasOwn(row, 'actor')) row.actor = 'system';
        if (Object.keys(row).sort().join(',') !== columns.map((col) => col.name).sort().join(',')) throw new AppError('backup_data_invalid');
        for (const column of columns) {
          const value = row[column.name];
          if (value !== null && (column.type === 'INTEGER' ? !Number.isSafeInteger(value) : typeof value !== 'string') || value === null && column.notnull) throw new AppError('backup_data_invalid');
          if (column.name === 'quoteRef' && typeof value === 'string' && !storedQuote(value)) throw new AppError('backup_data_invalid');
          if (typeof value === 'string' && ['payload', 'preview'].includes(column.name)) try { JSON.parse(value); } catch { throw new AppError('backup_data_invalid'); }
        }
      }
    }
    if ((snapshot.schemaVersion<19 && noProjectExperienceArchive(snapshot.tables)!==(snapshot.schemaVersion===18)) ||
        (snapshot.schemaVersion===19 && !snapshot.tables[worktreeSessions]?.length)) throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion<20 && legacyDataTables.some(name=>snapshot.tables[name]?.length) ||
        snapshot.schemaVersion===20 && !legacyDataTables.some(name=>snapshot.tables[name]?.length))
      throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion>=19) this.validateWorktreeLocations(snapshot.tables);
    if (snapshot.schemaVersion===20) {
      try { validateLegacyDataBackup(snapshot.tables,this.pairedActor); }
      catch (error) {
        if (error instanceof AppError && error.code==='windows_project_backup_scope') throw error;
        throw new AppError('backup_data_invalid');
      }
    }
    const sessions = new Map(snapshot.tables.sessions!.map(row => [row.id, row]));
    const turns = new Map(snapshot.tables.turns!.map(row => [row.id, row]));
    if (snapshot.schemaVersion>=9 &&
        (snapshot.schemaVersion<19 || teamCatalogTables.some(name=>snapshot.tables[name]!.length))) {
      try { validateTeamCatalogBackup(snapshot.tables,this.pairedActor); }
      catch (error) {
        if (error instanceof AppError && error.code==='team_catalog_scope') throw error;
        throw new AppError('backup_data_invalid');
      }
    }
    if (snapshot.schemaVersion<11 && snapshot.tables[roleTaskRuns]?.length) throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion<13 && workflowTables.some(table=>snapshot.tables[table]?.length)) throw new AppError('backup_data_invalid');
    if (snapshot.schemaVersion>=10) {
      try {
        validateRoleTaskBackup(snapshot.tables,this.pairedActor);
        if (snapshot.schemaVersion>=12) validateRoleExperienceBackup(snapshot.tables,this.pairedActor);
        else if (hasRoleExperience(snapshot.tables)) throw new AppError('backup_data_invalid');
        if (snapshot.schemaVersion>=13) validateWorkflowBackup(snapshot.tables,this.pairedActor,snapshot.schemaVersion>=16);
        else if (hasWorkflow(snapshot.tables)) throw new AppError('backup_data_invalid');
        if (snapshot.schemaVersion>=14) validateRoleExperiencePolicyBackup(snapshot.tables,this.pairedActor);
        if (snapshot.schemaVersion>=15) validateTeamWorkBackup(snapshot.tables,this.pairedActor);
      }
      catch (error) {
        if (error instanceof AppError && error.code==='role_task_backup_scope') throw error;
        throw new AppError('backup_data_invalid');
      }
    } else if (snapshot.tables[roleTaskTable]?.length || snapshot.tables.harness_jobs?.some(row=>row.assistant===roleTaskExecutor)) {
      throw new AppError('backup_data_invalid');
    }
    if (snapshot.tables[PROJECT_TITLE_STATE]?.length) {
      const scope=projectTitleScope(snapshot.tables), seen=new Set<string>();
      for (const row of snapshot.tables[PROJECT_TITLE_STATE]) {
        if (typeof row.sessionId!=='string' || !projectTitleId.test(row.sessionId) || !scope.has(row.sessionId) ||
            seen.has(row.sessionId) || typeof row.generation!=='string' || !projectTitleId.test(row.generation))
          throw new AppError('backup_data_invalid');
        seen.add(row.sessionId);
      }
    }
    if (snapshot.tables.harness_project_tasks) {
      const roots = new Map(snapshot.tables.harness_chats!.map(chat => [chat.session, chat]));
      const projects = new Map(snapshot.tables.harness_jobs!.map(job => [job.id, job.project]));
      const otherSides = new Set([...snapshot.tables.conversation_branches!.map(row => row.sessionId),
        ...snapshot.tables.harness_assistant_sides!.map(row => row.session)]);
      const tasks = new Map(snapshot.tables.harness_project_tasks.map(task => [task.session, task]));
      for (const task of tasks.values()) {
        if (roots.get(task.root)?.assistant !== 'Vertin' || roots.has(task.session) || otherSides.has(task.session) ||
            sessions.get(task.session)?.kind !== 'side' || !sessions.has(task.root) ||
            !['draft', 'active', 'discarded'].includes(String(task.state))) throw new AppError('backup_data_invalid');
      }
      this.validateProjectAdmissions(snapshot.tables,roots,tasks,turns);
      for (const ref of snapshot.tables.harness_user_selections!) {
        const target=turns.get(ref.turn), source=turns.get(ref.source);
        if (!target || !tasks.has(target.sessionId)) throw new AppError('backup_data_invalid');
        if (emptyUserSelection(ref)) continue;
        if (!source || source.id===target.id || target.sessionId!==source.sessionId ||
            typeof ref.offset!=='number' || ref.offset<0 || typeof ref.length!=='number' || ref.length<1 || ref.length>8000 ||
            typeof ref.digest!=='string' || !/^[0-9a-f]{64}$/.test(ref.digest) ||
            (typeof ref.comment==='string' && ref.comment.length>2000)) throw new AppError('backup_data_invalid');
      }
      if (snapshot.tables[TEXT_SELECTIONS]?.length) {
        const verify=archivedTextSelections(snapshot.tables), seen=new Set<string>();
        snapshot.tables[TEXT_SELECTIONS]=snapshot.tables[TEXT_SELECTIONS].filter(group=>{
          const items=verify(group);
          if (typeof group.turn!=='string' || seen.has(group.turn) || !items) throw new AppError('backup_data_invalid');
          seen.add(group.turn);
          return items.every(item=>this.clean(item.comment)===item.comment);
        });
      }
      for (const turn of turns.values()) {
        const task = tasks.get(turn.sessionId);
        if (task && projects.has(turn.id) && projects.get(turn.id) !== roots.get(task.root)?.project)
          throw new AppError('backup_data_invalid');
      }
    }
    const branches = new Map(snapshot.tables.conversation_branches!.map(row => [row.sessionId, row]));
    if (branches.size !== snapshot.tables.conversation_branches!.length) throw new AppError('backup_data_invalid');
    const checked = new Set<string | number | null>();
    for (const row of branches.values()) {
      const child = sessions.get(row.sessionId), parent = sessions.get(row.parentSessionId), cut = turns.get(row.beforeTurnId);
      if (!child || child.deletedAt !== null || !parent || row.sessionId === row.parentSessionId ||
        (row.includeCut !== 0 && row.includeCut !== 1) || (row.cutUserOnly !== 0 && row.cutUserOnly !== 1) ||
        (row.cutUserOnly === 1 && row.includeCut !== 1) ||
        (parent.deletedAt === null && (!cut || cut.sessionId !== row.parentSessionId))) throw new AppError('backup_data_invalid');
      const seen = new Set<string | number | null>();
      let current: Row | undefined = row;
      while (current && !checked.has(current.sessionId!)) {
        if (seen.has(current.sessionId!)) throw new AppError('backup_data_invalid');
        seen.add(current.sessionId!); current = branches.get(current.parentSessionId);
      }
      for (const id of seen) checked.add(id);
    }
    const paths = new Set<string>(), entries = new Set(['manifest.json', 'data/state.json', 'sources/timetable.json', 'sources/monitor.json', 'sources/weather.json']);
    for (const item of snapshot.workspaceFiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.entry !== 'string' || typeof item.path !== 'string' || !safeRelative(item.path) || paths.has(item.path) || !/^workspace\/file-\d+$/.test(item.entry) || entries.has(item.entry) || !files[item.entry]) throw new AppError('backup_data_invalid');
      paths.add(item.path); entries.add(item.entry);
    }
    for (const row of snapshot.tables.delivered_files!) {
      if (typeof row.version !== 'string' || !/^[a-f0-9]{64}$/.test(row.version) || !files[`files/${row.version}`] || hashBytes(files[`files/${row.version}`]!) !== row.version || files[`files/${row.version}`]!.length !== row.size) throw new AppError('backup_data_invalid');
      entries.add(`files/${row.version}`);
    }
    if (Object.keys(files).some((path) => !entries.has(path)) || [...entries].some((path) => !files[path])) throw new AppError('backup_data_invalid');
    return snapshot;
  }
  private validateWorktreeLocations(tables:Snapshot['tables']) {
    const invalid=()=>new AppError('backup_data_invalid');
    const markers=tables[worktreeSessions]!;
    const ownedRoots=new Set(tables[WINDOWS_PROJECTS]?.filter(row=>row.owner===this.pairedActor).map(row=>row.rootSessionId));
    const edges=new Map(tables.harness_workbench_forks!.map(row=>[row.child,row]));
    const branches=new Map(tables.conversation_branches!.map(row=>[row.sessionId,row]));
    const sessions=new Map(tables.sessions!.map(row=>[row.id,row]));
    const turns=new Map(tables.turns!.map(row=>[row.id,row]));
    const tasks=new Map(tables.harness_project_tasks?.filter(row=>row.state==='active').map(row=>[row.session,row.root]));
    const unique=new Map(markers.map(row=>[row.sessionId,row]));
    const origins=new Set<Row[string]|undefined>();
    if (unique.size!==markers.length || edges.size!==tables.harness_workbench_forks!.length) throw invalid();
    for (const marker of markers) {
      const child=sessions.get(marker.sessionId), fork=edges.get(marker.sessionId), branch=branches.get(marker.sessionId);
      if (!ownedRoots.has(marker.rootSessionId) || typeof marker.executionScopeId!=='string' ||
          !admissionUuid.test(marker.executionScopeId) || !child || child.deletedAt!==null ||
          !fork || fork.sessionId!==child.sourceSessionId || fork.turnId!==child.sourceTurnId ||
          turns.get(fork.turnId)?.sessionId!==fork.sessionId || !branch || branch.parentSessionId!==fork.sessionId ||
          branch.beforeTurnId!==fork.turnId || branch.includeCut!==1 || branch.cutUserOnly!==0) throw invalid();
      const inherited=unique.get(fork.sessionId);
      if (marker.origin===1) {
        if (origins.has(marker.executionScopeId) || inherited?.executionScopeId===marker.executionScopeId) throw invalid();
        origins.add(marker.executionScopeId);
      } else if (marker.origin!==0 || inherited?.executionScopeId!==marker.executionScopeId ||
          inherited.rootSessionId!==marker.rootSessionId) throw invalid();
      const visited=new Set<Row[string]>();
      let parent=fork.sessionId;
      while (parent!==marker.rootSessionId && tasks.get(parent)!==marker.rootSessionId) {
        if (typeof parent!=='string' || visited.has(parent) || !edges.has(parent)) throw invalid();
        visited.add(parent);
        parent=edges.get(parent)!.sessionId;
      }
    }
    if (markers.some(marker=>!origins.has(marker.executionScopeId))) throw invalid();
    // A same-directory descendant keeps the physical placement, even if a backup omits the live credentials.
    for (const fork of edges.values())
      if (unique.has(fork.sessionId) && !unique.has(fork.child) && sessions.get(fork.child)?.deletedAt===null) throw invalid();
  }
  private validateProjectAdmissions(tables:Snapshot['tables'],roots:Map<Row[string]|undefined,Row>,
    tasks:Map<Row[string]|undefined,Row>,turns:Map<Row[string]|undefined,Row>) {
    const owner=this.pairedActor;
    const invalid=()=>new AppError('backup_data_invalid');
    const projects=new Map(tables[WINDOWS_PROJECTS]!.map(row=>[row.project,row]));
    const windowsProjectKeys=new Set<string>();
    if (projects.size!==tables[WINDOWS_PROJECTS]!.length) throw invalid();
    for (const row of projects.values()) {
      if (row.owner!==owner) throw new AppError('windows_project_backup_scope',403);
      const root=roots.get(row.rootSessionId);
      if (typeof row.project!=='string' || !row.project.startsWith('windows-') || !admissionUuid.test(row.project.slice(8)) ||
          root?.project!==row.project || root.assistant!=='Vertin') throw invalid();
      try { windowsProjectRegistration({requestId:row.project.slice(8),hostId:row.hostId,directoryKey:row.directoryKey,
        workspaceAffinity:row.workspaceAffinity,title:row.title}); } catch { throw invalid(); }
      const key=JSON.stringify([row.owner,row.hostId,row.directoryKey]);
      if (windowsProjectKeys.has(key)) throw invalid();
      windowsProjectKeys.add(key);
    }
    for (const receipt of tables[WINDOWS_PROJECT_RECEIPTS]!) {
      if (!projects.has(receipt.project) || receipt.owner!==projects.get(receipt.project)?.owner ||
          !projectTitleId.test(String(receipt.requestId)) || !directoryDigest.test(String(receipt.fingerprint))) throw invalid();
    }
    const admissions=new Map(tables[ADMISSIONS]!.map(row=>[row.sessionId,row]));
    const branches=new Map(tables.harness_workbench_forks!.map(row=>[row.child,row.sessionId]));
    const receipts=new Map(tables[MESSAGE_REQUESTS]!.map(row=>[JSON.stringify([row.sessionId,row.requestId]),row]));
    if (admissions.size!==tables[ADMISSIONS]!.length) throw invalid();
    for (const row of admissions.values()) {
      if (row.actor!==owner) throw new AppError('windows_project_backup_scope',403);
      if (roots.get(row.rootSessionId)?.assistant!=='Vertin') throw invalid();
      const task=tasks.get(row.sessionId);
      if (row.originSessionId===null && (!task || task.root!==row.rootSessionId)) throw invalid();
      if (row.configuration===null) {
        if (task?.state!=='draft' || row.firstRequestId!==null || row.originSessionId!==null) throw invalid();
        continue;
      }
      try { readFrozenAdmission(String(row.configuration)); } catch { throw invalid(); }
      if (row.originSessionId===null) {
        const receipt=receipts.get(JSON.stringify([row.sessionId,row.firstRequestId]));
        if (task?.state!=='active' || !receipt || (receipt.turnId!==null && turns.get(receipt.turnId)?.sessionId!==row.sessionId)) throw invalid();
      } else {
        const origin=admissions.get(row.originSessionId);
        if (row.firstRequestId!==null || branches.get(row.sessionId)!==row.originSessionId ||
            (origin && (origin.configuration!==row.configuration || origin.rootSessionId!==row.rootSessionId))) throw invalid();
      }
    }
  }
  restore(raw: unknown): RestoreReceipt {
    this.assertWindowsProjectBackupScope(this.pairedActor);
    if (hiddenConnectorSessions(this.store).size) throw new AppError('connector_backup_unavailable', 409);
    const value = strictFields(raw, ['archiveBase64', 'decision']);
    if (value.decision !== 'restore_isolated' || typeof value.archiveBase64 !== 'string' || value.archiveBase64.length > ARCHIVE_LIMIT * 1.4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.archiveBase64)) throw new AppError('invalid_restore_request');
    // Every checksum, path, schema and file is validated before creating a destination.
    const verified = verifyArchive(Buffer.from(value.archiveBase64, 'base64'), 'backup'), snapshot = this.validateSnapshot(verified.files);
    const base = privateDirectory(this.store.dataDir, ['restore-tests']), id = randomUUID(), stage = join(base, `pending-${id}`), destination = join(base, `recovered-${id}`);
    let recovered: StateStore | undefined;
    try {
      mkdirSync(stage, { mode: 0o700 }); recovered = new StateStore(stage, this.now);
      const target = recovered;
      target.db.exec('PRAGMA foreign_keys=OFF');
      target.atomic(() => {
        if (snapshot.tables.harness_chats) initializeProjectHarnessSchema(target.db);
        if (snapshot.schemaVersion>=9) initializeTeamCatalogSchema(target.db);
        if (hasPaperclipTables(snapshot.tables)) initializePaperclipTeamSchema(target.db);
        for (const name of Object.keys(snapshot.tables)) target.db.prepare(`DELETE FROM ${name}`).run();
        for (const [name, rows] of Object.entries(snapshot.tables)) for (const rawRow of name === RUNTIME_TABLE ? [] : rows) {
          const row = this.restoreRow(name, rawRow, join(destination, 'workspace'));
          const keys = Object.keys(row); target.db.prepare(`INSERT INTO ${name}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`).run(...Object.values(row) as SQLInputValue[]);
        }
        if (snapshot.tables.harness_chats) {
          target.db.exec(`INSERT OR IGNORE INTO harness_paused_projects SELECT project FROM harness_chats;
            INSERT OR IGNORE INTO harness_paused_projects SELECT project FROM harness_jobs;
            UPDATE turns SET status='interrupted' WHERE status='running' AND id IN (SELECT id FROM harness_jobs UNION SELECT mirror FROM harness_jobs);
            UPDATE harness_jobs SET lease=NULL WHERE lease IS NOT NULL;`);
        }
        this.mergePrivacy(target);
        this.mergeMessageRequests(target);
        if (snapshot.tables.harness_chats) {
          this.mergeProjectAdmissions(target);
          this.mergeNoProjectCuts(target);
          mergeRoleExperienceCuts(this.store.db,target.db,this.pairedActor);
          mergeRoleExperiencePolicy(this.store.db,target.db,this.pairedActor);
          closeRestoredNoProjectAccess(target.db,this.pairedActor);
          const restoredExperience=new ProjectRoleExperience(target,text=>target.life.sanitize(this.store.life.protectedText(text)));
          restoredExperience.preserveDisputesFrom(new ProjectRoleExperience(this.store,
            text=>this.store.life.sanitize(this.store.life.protectedText(text))),this.pairedActor);
          restoredExperience.clearWithheldContent();
          pauseRestoredWorkflows(target.db,this.store.db);
        }
        if (snapshot.tables[TEXT_SELECTIONS]?.length) {
          const groups=target.db.prepare(`SELECT g.turn,t.sessionId FROM ${TEXT_SELECTIONS} g JOIN turns t ON t.id=g.turn`).all();
          for (const group of groups) if (!readTextSelections(target,String(group.sessionId),String(group.turn)))
            target.db.prepare(`DELETE FROM ${TEXT_SELECTIONS} WHERE turn=?`).run(group.turn!);
        }
        // The archive has product history only. A restored conversation starts a clean DSH runtime.
        target.db.exec('UPDATE sessions SET hasHistory=0');
        for (const session of target.db.prepare('SELECT * FROM sessions WHERE carriedContent IS NOT NULL AND deletedAt IS NULL').all() as unknown as ReturnType<StateStore['sessions']>) {
          target.db.prepare('UPDATE sessions SET carriedContent=? WHERE id=?').run(target.life.conversationExcerpt(session), session.id);
        }
        target.db.prepare('UPDATE sync_meta SET epoch=?').run(randomUUID()); target.db.exec('DELETE FROM sync_changes; DELETE FROM development_leases; DELETE FROM portability_archives;');
        target.db.prepare('INSERT OR REPLACE INTO recovery_settings VALUES(?,?)').run('application', JSON.stringify(snapshot.settings));
        target.db.prepare('INSERT OR REPLACE INTO recovery_settings VALUES(?,?)').run('paused', 'true');
        for (const scope of ['weather:configured', 'source:local-revision']) target.db.prepare('INSERT OR IGNORE INTO permissions VALUES(?,?,0,?)').run(scope, randomUUID(), this.now());
        for (const permission of target.permissions.list()) target.permissions.change(permission.scope, { version: permission.version, decision: 'revoke' });
        target.recover();
        const localNotices = 'SELECT o.id FROM delivery_outbox o JOIN delivery_messages m ON m.id=o.messageId WHERE m.kind=?';
        target.db.prepare(`DELETE FROM delivery_attempts WHERE deliveryId IN (${localNotices})`).run(APPROVAL_NOTIFICATION_KIND);
        target.db.prepare(`DELETE FROM simulated_inbox WHERE id IN (${localNotices})`).run(APPROVAL_NOTIFICATION_KIND);
        target.db.prepare('DELETE FROM delivery_outbox WHERE messageId IN (SELECT id FROM delivery_messages WHERE kind=?)').run(APPROVAL_NOTIFICATION_KIND);
        target.db.prepare('DELETE FROM delivery_messages WHERE kind=?').run(APPROVAL_NOTIFICATION_KIND);
        target.db.exec("UPDATE delivery_outbox SET status='cancelled',leaseUntil=NULL WHERE status IN ('pending','attempting','accepted'); UPDATE classroom_reminders SET enabled=0; UPDATE timed_reminders SET status='paused' WHERE status='scheduled'; DELETE FROM device_rule_bundles;");
        target.db.exec("UPDATE browser_tasks SET status='waiting_user',version=lower(hex(randomblob(16))),payload=json_set(payload,'$.lease',NULL,'$.reason','恢复后需重新核对站点并登录。') WHERE status!='cancelled';");
        target.db.exec("UPDATE development_tasks SET status='waiting_user',version=lower(hex(randomblob(16))),payload=json_set(payload,'$.summary','资料已恢复，任务暂停待核对。','$.blocker','执行器会话尚未验证续接，结果未知的动作不会重放。','$.nextStep','先核对已有文件与原会话，再明确继续。') WHERE status!='stopped';");
        target.db.exec("INSERT OR IGNORE INTO wake_source VALUES ('synthetic-revision',0,'baseline'); UPDATE wake_rules SET status='paused'; UPDATE wake_occurrences SET status='cancelled',reason='restored_paused' WHERE status='pending'; UPDATE wake_occurrences SET status='held',reason='restored_paused' WHERE status='received';");
        target.db.exec("UPDATE wake_occurrences SET status='unknown',reason='restored_paused' WHERE status='dispatching';");
      });
      target.db.exec('PRAGMA foreign_keys=ON');
      if ((target.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check !== 'ok' || target.db.prepare('PRAGMA foreign_key_check').all().length) throw new AppError('backup_data_invalid');
      const fileDir = privateDirectory(stage, ['files']), restoredFiles = new FileService(target);
      let withheldCount = snapshot.withheld.length;
      for (const row of target.db.prepare('SELECT * FROM delivered_files').all() as unknown as DeliveredFile[]) {
        const bytes = verified.files[`files/${row.version}`]!;
        if (!target.db.prepare(`SELECT 1 FROM sessions s WHERE s.id=? AND s.deletedAt IS NULL
          AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM turn_annotations a WHERE a.turnId=? AND a.deletedAt IS NOT NULL))`).get(row.sessionId, row.turnId, row.turnId)
          || !this.files.allowed(bytes, row.name) || !restoredFiles.allowed(bytes, row.name)) {
          target.db.prepare('DELETE FROM delivered_files WHERE id=?').run(row.id);
          withheldCount++;
          continue;
        }
        if (!existsSync(join(fileDir, row.version))) writePrivate(join(fileDir, row.version), bytes);
      }
      const workspace = privateDirectory(stage, ['workspace']);
      for (const file of snapshot.workspaceFiles) {
        const bytes = verified.files[file.entry]!;
        if (!this.files.allowed(bytes, file.path) || !restoredFiles.allowed(bytes, file.path)) { withheldCount++; continue; }
        const path = join(workspace, file.path); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writePrivate(path, bytes);
      }
      const sources = privateDirectory(stage, ['sources']);
      for (const key of ['timetable', 'monitor', 'weather']) writePrivate(join(sources, `${key}.json`), jsonBytes(this.clean(JSON.parse(verified.files[`sources/${key}.json`]!.toString('utf8')))));
      const count = (table: string, where = '') => Number((target.db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get() as { n: number }).n);
      const receipt: RestoreReceipt = { id, createdAt: this.now(), directory: `restore-tests/recovered-${id}`,
        counts: { conversations: count('sessions', 'WHERE deletedAt IS NULL'), turns: count('turns'), memories: count('memory_facts', "WHERE status='active'"), files: count('delivered_files'), tasks: count('development_tasks'), tables: Object.keys(snapshot.tables).length },
        message: '资料已恢复到独立测试目录。打开副本后，可以接着已有聊天继续。任务、提醒和未确认投递已暂停，先核对已有结果再决定继续。', needsLogin: ['备份不含登录凭据。需要使用站点账号或 Codex 等执行器时，请重新登录并核对原会话。'], paused: true, withheldCount };
      writePrivate(join(stage, 'restore-info.json'), jsonBytes(receipt));
      recovered.close(); recovered = undefined;
      // Reopen the fully written copy to check migrations/readable memory before atomic publication.
      const readable = new StateStore(stage, this.now);
      try { readable.life.memoryView(); readable.sessions(); }
      finally { readable.close(); }
      renameSync(stage, destination);
      try { this.store.db.prepare('INSERT INTO restore_receipts VALUES(?,?,?)').run(id, receipt.createdAt, JSON.stringify(receipt)); }
      catch (error) { rmSync(destination, { recursive: true, force: true }); throw error; }
      return receipt;
    } catch (error) { recovered?.close(); rmSync(stage, { recursive: true, force: true }); if (error instanceof AppError) throw error; throw new AppError('restore_failed', 400); }
  }
  private mergeMessageRequests(target: StateStore) {
    // Restoring an older copy cannot turn a later accepted request back into an unsubmitted one.
    const tombstone = target.db.prepare(`INSERT INTO message_requests(sessionId,requestId,turnId,fingerprint)
      SELECT ?,?,NULL,NULL WHERE EXISTS(SELECT 1 FROM sessions WHERE id=? AND deletedAt IS NULL)
      ON CONFLICT(sessionId,requestId) DO UPDATE SET turnId=NULL,fingerprint=NULL
      WHERE message_requests.turnId IS NOT NULL AND message_requests.turnId IS NOT ?`);
    for (const row of this.store.db.prepare('SELECT sessionId,requestId,turnId FROM message_requests').all() as Row[]) {
      tombstone.run(row.sessionId!, row.requestId!, row.sessionId!, row.turnId!);
    }
  }
  private mergeProjectAdmissions(target:StateStore) {
    if (!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(ADMISSIONS)) return;
    const accepted=this.store.db.prepare(`SELECT a.*,t.request,t.fingerprint FROM ${ADMISSIONS} a
      JOIN harness_project_tasks t ON t.session=a.sessionId AND t.root=a.rootSessionId
      WHERE a.configuration IS NOT NULL AND a.firstRequestId IS NOT NULL AND t.state='active' AND a.actor=?`)
      .all(this.pairedActor??null) as Row[];
    const draft=target.db.prepare(`SELECT 1 FROM ${ADMISSIONS} a
      JOIN harness_project_tasks t ON t.session=a.sessionId AND t.root=a.rootSessionId
      JOIN sessions s ON s.id=t.session AND s.deletedAt IS NULL
      WHERE a.sessionId=? AND a.rootSessionId=? AND a.actor=? AND t.request=? AND t.fingerprint=?
      AND a.configuration IS NULL AND t.state='draft'`);
    for (const row of accepted) {
      if (!draft.get(row.sessionId!,row.rootSessionId!,row.actor!,row.request!,row.fingerprint!)) continue;
      const saved=this.admissionBackupRow(row);
      // Merge the lock and the message tombstone, without replaying a job the old archive did not contain.
      target.db.prepare(`UPDATE ${ADMISSIONS} SET configuration=?,firstRequestId=? WHERE sessionId=?`)
        .run(saved.configuration!,saved.firstRequestId!,row.sessionId!);
      target.db.prepare("UPDATE harness_project_tasks SET state='active' WHERE session=?").run(row.sessionId!);
    }
  }
  private mergePrivacy(target: StateStore) {
    // Keep the latest known version of each fact; an equally recent forgotten record wins.
    const facts = this.store.db.prepare('SELECT * FROM memory_facts').all() as Row[];
    let revision = target.life.revision();
    for (const row of facts) {
      const archived = target.life.memory(String(row.key));
      if (archived && (archived.version === row.version || archived.updatedAt > Number(row.updatedAt)
        || (archived.updatedAt === row.updatedAt && archived.status === 'forgotten' && row.status !== 'forgotten'))) continue;
      target.db.prepare('INSERT INTO memory_revisions(key,action,at) VALUES(?,?,?)').run(row.key!, row.status === 'forgotten' ? 'forget' : 'write', this.now()); revision = target.life.revision();
      target.db.prepare('INSERT OR REPLACE INTO memory_facts VALUES(?,?,?,?,?,?,?,?,?,?)').run(row.key!, row.value!, row.status!, row.version!, revision, row.sourceSessionId!, row.sourceTurnId!, row.updatedAt!, row.expiresAt!, row.scope!);
    }
    for (const row of this.store.db.prepare('SELECT * FROM memory_barriers').all() as Row[]) target.db.prepare('INSERT INTO memory_barriers(key,oldValue,sourceTurnId,at) VALUES(?,?,?,?)').run(row.key!, row.oldValue!, row.sourceTurnId!, row.at!);
    for (const row of this.store.db.prepare('SELECT id,deletedAt,version FROM sessions WHERE deletedAt IS NOT NULL').all() as Row[]) target.db.prepare('UPDATE sessions SET deletedAt=?,version=?,carriedContent=NULL WHERE id=?').run(row.deletedAt!, row.version!, row.id!);
    for (const row of this.store.db.prepare('SELECT * FROM turn_annotations').all() as Row[]) {
      const archived = target.db.prepare('SELECT editedAt,deletedAt FROM turn_annotations WHERE turnId=?').get(row.turnId!) as Row | undefined;
      // Deletion has no undelete operation. A later edit of a live copy cannot revive the deleted turn.
      if (archived?.deletedAt != null && (row.deletedAt === null || Number(archived.deletedAt) > Number(row.deletedAt))) continue;
      if (row.deletedAt === null && Number(archived?.editedAt ?? 0) > Number(row.editedAt ?? 0)) continue;
      target.db.prepare('INSERT OR REPLACE INTO turn_annotations VALUES(?,?,?,?)').run(row.turnId!, row.version!, row.editedAt!, row.deletedAt!);
      if (row.deletedAt !== null) target.db.prepare("UPDATE turns SET message='[已删除的消息]',reply=NULL WHERE id=?").run(row.turnId!);
      else {
        const latest = this.store.db.prepare('SELECT message,reply,status,updatedAt FROM turns WHERE id=?').get(row.turnId!) as Row | undefined;
        if (latest) target.db.prepare('UPDATE turns SET message=?,reply=?,status=?,updatedAt=? WHERE id=?').run(latest.message!, latest.reply!, latest.status!, latest.updatedAt!, row.turnId!);
      }
    }
    for (const row of this.store.db.prepare('SELECT * FROM todo_deletions').all() as Row[]) {
      target.db.prepare('INSERT OR REPLACE INTO todo_deletions VALUES(?,?,?)').run(row.todoId!, row.version!, row.deletedAt!);
      target.db.prepare("UPDATE todos SET title='[已删除的待办]',status='cancelled' WHERE id=?").run(row.todoId!);
    }
    const memorySources = new Set((target.db.prepare('SELECT DISTINCT sourceTurnId FROM memory_barriers WHERE sourceTurnId IS NOT NULL').all() as unknown as { sourceTurnId: string }[]).map((row) => row.sourceTurnId));
    const allowReply = target.life.replyFilter();
    for (const row of target.db.prepare(`SELECT t.id,t.message,t.reply,c.version AS contextVersion FROM turns t JOIN sessions s ON s.id=t.sessionId
      LEFT JOIN turn_contexts c ON c.turnId=t.id
      LEFT JOIN turn_annotations a ON a.turnId=t.id WHERE s.deletedAt IS NULL AND a.deletedAt IS NULL`).all() as unknown as { id: string; message: string; reply: string | null; contextVersion: string | null }[]) {
      const { message, reply } = target.life.retainedTurnText(row, memorySources, allowReply(row.contextVersion));
      if (message !== row.message || reply !== row.reply) target.db.prepare('UPDATE turns SET message=?,reply=? WHERE id=?').run(message, reply, row.id);
    }
  }
  receipts(): RestoreReceipt[] { return (this.store.db.prepare('SELECT payload FROM restore_receipts ORDER BY createdAt DESC LIMIT 20').all() as { payload: string }[]).map(({ payload }) => JSON.parse(payload) as RestoreReceipt); }
  tick() { return this.backup(localCalendar(this.now(), this.config.briefing.timeZone).date); }
  start() {
    if (this.timer) return;
    const attempt = () => {
      try { this.tick(); this.dailyFailure = null; }
      catch (error) { this.dailyFailure = { date: localCalendar(this.now(), this.config.briefing.timeZone).date, code: error instanceof AppError ? error.code : 'backup_failed' }; }
    };
    attempt();
    this.timer = setInterval(attempt, 60_000);
    this.timer.unref();
  }
  close() { clearInterval(this.timer); this.timer = undefined; }
}
