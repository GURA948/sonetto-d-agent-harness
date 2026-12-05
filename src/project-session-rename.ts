import { randomUUID } from 'node:crypto';
import { hiddenConnectorSessions } from './connectors/session-binding.js';
import { AppError } from './errors.js';
import { shortText } from './life-state.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';

export const PROJECT_TITLE_STATE = 'harness_session_title_state';
export const PROJECT_RENAME_COMMANDS = 'harness_workbench_rename_commands';
export const projectTitleId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const titleVersionPattern = /^[0-9a-f]{64}$/;

export type RenameDirectoryRow = {
  id: string; title: string; version: string; parentSessionId: string | null; visibility: 'active' | 'archived' | 'deleted';
  createdAt: number; updatedAt: number; status: string | null;
};
type TitleSource = 'default' | 'generated' | 'custom';
type TitleProof = { title: string; titleSource: TitleSource; titleVersion: string };
type RenameReceipt = {
  version: 1; rootSessionId: string; sessionId: string; commandId: string; expectedTitleVersion: string;
  titleVersion: string; titleDigest: string; disposition: 'renamed' | 'unchanged';
};
type RenameRow = Omit<RenameReceipt, 'version'> & { actor: string; project: string; fingerprint: string };
type RenameAddress = { actor:string; rootSessionId:string; project:string; sessionId:string; commandId:string };
const unavailable = () => new AppError('project_session_rename_not_found',404);
const conflict = () => new AppError('project_session_rename_request_conflict',409);

export function projectSessionTitles(store:StateStore, root:string, index:readonly RenameDirectoryRow[], actor:string, target?:string) {
  const hidden=hiddenConnectorSessions(store,actor), rootRow=index.find(row=>row.id===root);
  if (!rootRow || rootRow.visibility!=='active' || hidden.has(root)) return new Map<string,TitleProof>();
  const directory=new Map(index.map(row=>[row.id,row]));
  const candidates=target===undefined?index:index.filter(row=>row.id===target);
  const generations=store.db.prepare(`SELECT sessionId,generation FROM ${PROJECT_TITLE_STATE}
    WHERE sessionId IN (SELECT value FROM json_each(?))`).all(JSON.stringify(candidates.map(row=>row.id)));
  const bySession=new Map(generations.map(row=>[row.sessionId,row.generation]));
  const proofs=new Map<string,TitleProof>();
  for (const row of candidates) {
    if (row.visibility!=='active') continue;
    const ancestry=new Map<string,string>([[root,rootRow.version]]);
    const seen=new Set<string>();
    let ancestor:RenameDirectoryRow|undefined=row;
    while (ancestor && ancestor.visibility==='active' && !hidden.has(ancestor.id) && !seen.has(ancestor.id)) {
      ancestry.set(ancestor.id,ancestor.version);
      seen.add(ancestor.id);
      if (ancestor.parentSessionId===null) break;
      ancestor=directory.get(ancestor.parentSessionId);
    }
    if (!ancestor || ancestor.parentSessionId!==null || hidden.has(ancestor.id) || ancestor.visibility!=='active') continue;
    const generation=bySession.get(row.id)??null;
    const title=store.life.sanitize(store.life.protectedText(row.title));
    const titleSource=generation?'custom':row.id===root?'default':'generated';
    const titleVersion=hashBytes(JSON.stringify(['projectSessionTitle',1,[...ancestry],row.title,title,generation]));
    proofs.set(row.id,{title,titleSource,titleVersion});
  }
  return proofs;
}

function commandRow(store:StateStore,address:RenameAddress) {
  return store.db.prepare(`SELECT * FROM ${PROJECT_RENAME_COMMANDS} WHERE commandId=?`).get(address.commandId) as RenameRow|undefined;
}

function matched(row:RenameRow,address:RenameAddress) {
  return row.actor===address.actor && row.rootSessionId===address.rootSessionId &&
    row.project===address.project && row.sessionId===address.sessionId;
}

function receipt(row:RenameRow): RenameReceipt {
  const {rootSessionId,sessionId,commandId,expectedTitleVersion,titleVersion,titleDigest,disposition}=row;
  return {version:1,rootSessionId,sessionId,commandId,expectedTitleVersion,titleVersion,titleDigest,disposition};
}

export function projectSessionRename(
  store:StateStore,address:RenameAddress,current:()=>TitleProof|undefined,raw?:Record<string,unknown>,
) {
  return store.atomic(()=>{
    const before=current();
    if (!before) throw unavailable();
    const previous=commandRow(store,address);
    if (raw===undefined) return {receipt:previous && matched(previous,address)?receipt(previous):null};
    const invalid=()=>new AppError('invalid_project_session_title',422);
    if (raw.version!==1 || typeof raw.expectedTitleVersion!=='string' || !titleVersionPattern.test(raw.expectedTitleVersion) ||
        Object.keys(raw).some(key=>!['version','expectedTitleVersion','title'].includes(key))) throw invalid();
    let title:string;
    try { title=shortText(raw.title,80); } catch { throw invalid(); }
    const expectedTitleVersion=raw.expectedTitleVersion;
    const titleDigest=hashBytes(JSON.stringify(title));
    const fingerprint=hashBytes(JSON.stringify([1,address.rootSessionId,address.project,address.sessionId,expectedTitleVersion,titleDigest]));
    if (previous) {
      if (!matched(previous,address) || previous.fingerprint!==fingerprint) throw conflict();
      return {receipt:receipt(previous)};
    }
    if (store.life.sanitize(store.life.protectedText(title))!==title) throw invalid();
    if (before.titleVersion!==expectedTitleVersion) throw new AppError('project_session_title_stale',409);
    let titleVersion=before.titleVersion;
    const disposition=before.title===title?'unchanged':'renamed';
    if (disposition==='renamed') {
      store.db.prepare('UPDATE sessions SET title=? WHERE id=?').run(title,address.sessionId);
      store.db.prepare(`INSERT INTO ${PROJECT_TITLE_STATE}(sessionId,generation) VALUES(?,?)
        ON CONFLICT(sessionId) DO UPDATE SET generation=excluded.generation`).run(address.sessionId,randomUUID());
      const after=current();
      if (!after) throw unavailable();
      titleVersion=after.titleVersion;
    }
    const row={...address,expectedTitleVersion,titleVersion,titleDigest,disposition,fingerprint} satisfies RenameRow;
    store.db.prepare(`INSERT INTO ${PROJECT_RENAME_COMMANDS}
      (commandId,rootSessionId,project,sessionId,actor,expectedTitleVersion,titleVersion,titleDigest,disposition,fingerprint)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(address.commandId,address.rootSessionId,address.project,address.sessionId,
      address.actor,expectedTitleVersion,titleVersion,titleDigest,disposition,fingerprint);
    return {receipt:receipt(row)};
  });
}
