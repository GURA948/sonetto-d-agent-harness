/**
 * Session-scoped read of one admitted message attachment.
 *
 * Identity is the DSH attachment id (`sha256:<hex>`). Ownership comes from the
 * product's own `turn_attachments` index: the attachment must appear in a
 * non-deleted turn of the requested session. The stored object is re-hashed and
 * length-checked before any byte leaves the process.
 *
 * The object layout is the DSH attachment-local store under `<DSH_HOME>/attachments/v1`
 * (`objects/<sha[0:2]>/<sha>`), as resolved by the host's `imageHostPath`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StateStore } from './state.js';
import { AppError } from './errors.js';
import { hashBytes } from './safe-archive.js';

export interface AttachmentContent {
  bytes: Buffer;
  mediaType: string;
  name: string;
}

interface AttachmentRow {
  attachmentId: string;
  name: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
}

const ATTACHMENT_ID = /^sha256:[0-9a-f]{64}$/;

export function readSessionAttachment(store: StateStore, dshHome: string, sessionId: string, attachmentId: string): AttachmentContent {
  if (!ATTACHMENT_ID.test(attachmentId)) throw new AppError('attachment_not_in_session', 404);
  const row = store.db.prepare(`SELECT a.* FROM turn_attachments a
    JOIN turns t ON t.id = a.turnId
    JOIN sessions s ON s.id = t.sessionId
    WHERE a.attachmentId = ? AND t.sessionId = ? AND s.deletedAt IS NULL
      AND NOT EXISTS (SELECT 1 FROM turn_annotations WHERE turnId = a.turnId AND deletedAt IS NOT NULL)
    ORDER BY a.ordinal, a.rowid LIMIT 1`).get(attachmentId, sessionId) as AttachmentRow | undefined;
  if (!row) throw new AppError('attachment_not_in_session', 404);

  const sha = attachmentId.slice('sha256:'.length);
  const path = join(dshHome, 'attachments', 'v1', 'objects', sha.slice(0, 2), sha);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new AppError('attachment_not_found', 404);
    if (code === 'EACCES' || code === 'EPERM') throw new AppError('attachment_withheld', 409);
    throw error;
  }
  if (bytes.byteLength !== row.bytes || hashBytes(bytes) !== sha) throw new AppError('attachment_changed', 409);
  return { bytes, mediaType: row.mediaType, name: row.name };
}