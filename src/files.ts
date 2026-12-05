import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { MessageAttachmentRecord, StateStore } from './state.js';
import type { DevelopmentService } from './development.js';
import { AppError } from './errors.js';
import { detectFile, FILE_MIMES, officePreview, type FileKind, type PreviewContent } from './file-preview.js';
import { hashBytes, readZip } from './safe-archive.js';
import { privateDirectory, readLocal, writePrivate } from './local-files.js';
import { shortText } from './life-state.js';
import { strictFields } from './timetable-import.js';
import { sampleFiles } from './sample-files.js';

export interface DeliveredFile { id: string; sessionId: string; turnId: string | null; taskId: string | null; name: string; kind: FileKind; version: string; size: number; createdAt: number; sourceVersion: string | null }
export class FileService {
  constructor(readonly store: StateStore, readonly development?: DevelopmentService, private readonly now = Date.now) {}
  directory() { return privateDirectory(this.store.dataDir, ['files']); }
  /** Inspect OOXML members as well as raw bytes, so compression cannot hide a forgotten value. */
  allowed(bytes: Buffer, name = ''): boolean {
    const safe = (text: string) => this.store.life.sanitize(this.store.life.protectedText(text)) === text;
    if (!safe(bytes.toString('utf8'))) return false;
    if (/\.(docx|xlsx|pptx)$/i.test(name)) try { return Object.values(readZip(bytes, 8 * 1024 * 1024, 300)).every((file) => safe(file.toString('utf8'))); } catch { return false; }
    return true;
  }
  add(input: { sessionId: string; name: string; bytes: Buffer; turnId?: string; taskId?: string; sourceVersion?: string }): DeliveredFile {
    this.store.session(input.sessionId);
    const name = shortText(input.name, 120);
    if (/[\\/:<>"|?*]/.test(name) || name.startsWith('.') || input.bytes.length < 2 || input.bytes.length > 4 * 1024 * 1024) throw new AppError('invalid_file');
    if (input.turnId && this.store.turn(input.turnId).sessionId !== input.sessionId) throw new AppError('file_source_mismatch');
    if (input.taskId && this.development?.get(input.taskId).sessionId !== input.sessionId) throw new AppError('file_source_mismatch');
    if (!this.allowed(input.bytes, name) || this.store.life.protectedText(name) !== name) throw new AppError('file_withheld', 409);
    const kind = detectFile(name, input.bytes), version = hashBytes(input.bytes), path = join(this.directory(), version);
    return this.store.atomic(() => {
      try { writePrivate(path, input.bytes); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (hashBytes(readLocal(this.directory(), version)) !== version) throw new AppError('file_changed', 409);
      }
      const old = this.list(input.sessionId).find((row) => row.version === version && row.name === name && row.taskId === (input.taskId ?? null) && row.turnId === (input.turnId ?? null));
      if (old) {
        // A new delivery can reuse the same immutable original bytes.
        if (input.sourceVersion && old.sourceVersion !== input.sourceVersion) {
          this.store.db.prepare('UPDATE delivered_files SET sourceVersion=? WHERE id=?').run(input.sourceVersion, old.id);
          return { ...old, sourceVersion: input.sourceVersion };
        }
        return old;
      }
      const row: DeliveredFile = { id: randomUUID(), sessionId: input.sessionId, turnId: input.turnId ?? null, taskId: input.taskId ?? null, name, kind, version, size: input.bytes.length, createdAt: this.now(), sourceVersion: input.sourceVersion ?? null };
      this.store.db.prepare('INSERT INTO delivered_files VALUES(?,?,?,?,?,?,?,?,?,?)').run(row.id, row.sessionId, row.turnId, row.taskId, row.name, row.kind, row.version, row.size, row.createdAt, row.sourceVersion);
      return row;
    });
  }
  list(sessionId?: string, taskId?: string): DeliveredFile[] {
    if (sessionId) this.store.session(sessionId);
    return this.store.db.prepare(`SELECT f.* FROM delivered_files f JOIN sessions s ON s.id=f.sessionId WHERE s.deletedAt IS NULL
      AND (f.turnId IS NULL OR f.turnId NOT IN (SELECT turnId FROM turn_annotations WHERE deletedAt IS NOT NULL)) ${sessionId ? 'AND f.sessionId=?' : ''} ${taskId ? 'AND f.taskId=?' : ''} ORDER BY f.rowid`).all(...(sessionId ? [sessionId] : []), ...(taskId ? [taskId] : [])) as unknown as DeliveredFile[];
  }
  private attachmentView(row: MessageAttachmentRecord) {
    return { ...row, previewUrl: `/v1/files/${row.fileId}/preview?version=${row.version}`,
      contentUrl: `/v1/files/${row.fileId}/content?version=${row.version}`,
      downloadUrl: `/v1/files/${row.fileId}/download?version=${row.version}` };
  }

  /** Link a delivered file to one exact message; the file keeps its session ownership. */
  linkMessageAttachment(sessionId: string, turnId: string, fileId: string) {
    return this.attachmentView(this.store.linkMessageAttachment(sessionId, turnId, fileId));
  }

  messageAttachments(sessionId: string, turnId?: string) {
    if (turnId) {
      const turn = this.store.turn(turnId);
      if (turn.sessionId !== sessionId || this.store.db.prepare('SELECT 1 FROM turn_annotations WHERE turnId=? AND deletedAt IS NOT NULL').get(turnId)) {
        throw new AppError('turn_not_found', 404);
      }
    }
    const rows = turnId ? this.store.messageAttachmentsForTurn(turnId) : this.store.messageAttachmentsForSession(sessionId);
    return rows.map((row) => this.attachmentView(row));
  }

  /** Read one attachment only after proving it is linked to this exact turn. */
  attachmentForTurn(turnId: string, fileId?: string) {
    const rows = this.store.messageAttachmentsForTurn(turnId);
    const row = fileId ? rows.find((item) => item.fileId === fileId) : rows.length === 1 ? rows[0] : undefined;
    if (!row) throw new AppError(fileId ? 'attachment_not_found' : 'attachment_choice_required', 404);
    return row;
  }

  currentTaskFiles(id: string): DeliveredFile[] {
    if (!this.development) throw new AppError('not_found', 404);
    const task = this.development.get(id);
    this.store.permissions.assertScope('development:local');
    if (!task.artifactVersion || !['awaiting_acceptance', 'confirmed'].includes(task.status) || !this.development.trials(id).some((trial) => trial.version === task.artifactVersion && trial.targetRevision === task.targetRevision)) throw new AppError('development_trial_not_ready', 409);
    const files = this.list(task.sessionId, id).filter((file) => file.sourceVersion === task.artifactVersion);
    if (!files.length) throw new AppError('development_trial_not_ready', 409);
    return files;
  }
  get(id: string, version: unknown) {
    const row = this.store.db.prepare(`SELECT f.* FROM delivered_files f JOIN sessions s ON s.id=f.sessionId
      WHERE f.id=? AND s.deletedAt IS NULL AND NOT EXISTS (
        SELECT 1 FROM turn_annotations WHERE turnId=f.turnId AND deletedAt IS NOT NULL
      )`).get(id) as DeliveredFile | undefined;
    if (!row) throw new AppError('file_not_found', 404);
    if (row.version !== version) throw new AppError('file_version_stale', 409);
    let bytes: Buffer;
    try { bytes = readLocal(privateDirectory(this.store.dataDir, ['files'], false), row.version); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new AppError('file_not_found', 404);
      if (code === 'EACCES' || code === 'EPERM') throw new AppError('file_withheld', 409);
      throw error;
    }
    if (hashBytes(bytes) !== row.version || bytes.length !== row.size) throw new AppError('file_changed', 409);
    if (!this.allowed(bytes, row.name)) throw new AppError('file_withheld', 409);
    return { row, bytes, mime: FILE_MIMES[row.kind] };
  }
  preview(id: string, version: unknown) {
    const { row, bytes } = this.get(id, version);
    let content: PreviewContent;
    try {
      if (['docx', 'xlsx', 'pptx'].includes(row.kind)) content = officePreview(bytes, row.kind as 'docx' | 'xlsx' | 'pptx');
      else if (row.kind === 'text') content = { mode: 'document', paragraphs: [bytes.toString('utf8')], message: '文字预览，原件按原字节保留。' };
      else if (['pdf', 'png', 'jpeg'].includes(row.kind)) content = { mode: 'native', message: row.kind === 'pdf' ? '由浏览器显示 PDF。若这里打不开，可下载同一版本的原件。' : '图片预览。原件按原字节保留。' };
      else throw new AppError('preview_unavailable');
    } catch { content = { mode: 'unavailable', message: '这份文件暂时无法在这里预览。你仍可以下载同一版本的原件查看。' }; }
    return { file: row, content, downloadUrl: `/v1/files/${id}/download?version=${row.version}`, contentUrl: `/v1/files/${id}/content?version=${row.version}` };
  }
  samples(raw: unknown) {
    const value = strictFields(raw, ['sessionId', 'turnId', 'decision']); if (value.decision !== 'create_samples') throw new AppError('synthetic_data_required');
    return sampleFiles().map((file) => this.add({ sessionId: shortText(value.sessionId), ...file, ...(value.turnId ? { turnId: shortText(value.turnId) } : {}) }));
  }
  async captureTask(id: string, version: string, targetRevision: string) {
    const development = this.development;
    if (!development) throw new AppError('not_found', 404);
    const originals = await Promise.all([development.deliveredFile(id, version, targetRevision, false), development.deliveredFile(id, version, targetRevision, true)]);
    return this.store.atomic(() => {
      this.store.permissions.assertWork('development', id, 'development:local');
      const current = development.get(id);
      if (current.artifactVersion !== version || current.targetRevision !== targetRevision || !['awaiting_acceptance', 'confirmed'].includes(current.status)) throw new AppError('development_artifact_stale', 409);
      return originals.map((file) => this.add({ sessionId: current.sessionId, taskId: id, name: file.name, bytes: Buffer.from(file.content), sourceVersion: version }));
    });
  }
}
