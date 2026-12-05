import { AppError } from './errors.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';

type UserSelection = {kind:'projectUserSelection';source:string;text:string;comment?:string};
type TextSelectionRole = 'user'|'assistant';
type TextSelectionSource = {source:string;sourceVersion:string};
type SelectionExcerpt = {text:string;comment?:string};
type TextSelection = TextSelectionSource & SelectionExcerpt & {role:TextSelectionRole};
type TextSelections = {kind:'projectTextSelections';version:1;items:TextSelection[]};
export type ProjectSelection = UserSelection|TextSelections;
type SavedSelection = {source:string|null;offset:number;length:number;digest:string;comment:string|null};
type TextSelectionDigest = TextSelectionSource & {role:TextSelectionRole;digest:string;commentDigest:string|null};
type SavedTextSelection = TextSelectionDigest & {offset:number;length:number;comment:string|null};
type SafeText = (text:string)=>string;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const limits = { items:8, text:8000, totalText:16000, comment:2000, instruction:16384 };
const invalidQuote = ()=>new AppError('project_quote_unsupported',422);
const unavailableQuote = ()=>new AppError('project_quote_unavailable',409);
const record = (value: unknown): value is Record<string,unknown> =>
  !!value && typeof value==='object' && !Array.isArray(value);
const fields = (data:Record<string,unknown>,allowed:readonly string[]) => Object.keys(data).every(key=>allowed.includes(key));
const validRole = (value: unknown): value is TextSelectionRole => value==='user' || value==='assistant';
const validText = (value: unknown): value is string =>
  typeof value==='string' && !!value.trim() && value.length<=limits.text && !value.includes('\0');
const validComment = (value: unknown): value is string =>
  typeof value==='string' && value.length<=limits.comment && !value.includes('\0');
const scrub = (store:StateStore): SafeText =>
  text=>store.life.sanitize(store.life.protectedText(text));
const textDigest = (text:string) => hashBytes(JSON.stringify(text));
const selectionDigests = (item:TextSelection): TextSelectionDigest => ({
  role:item.role,source:item.source,sourceVersion:item.sourceVersion,digest:textDigest(item.text),
  commentDigest:item.comment===undefined ? null : textDigest(item.comment)
});

export function projectSelection(value: unknown): ProjectSelection {
  if (!record(value)) throw invalidQuote();
  if (value.kind==='projectTextSelections') {
    if (value.version!==1 || !fields(value,['kind','version','items']) || !Array.isArray(value.items) ||
        !value.items.length || value.items.length>limits.items) throw invalidQuote();
    const items=value.items.map((item): TextSelection => {
      if (!record(item) || !fields(item,['role','source','sourceVersion','text','comment']) ||
          !validRole(item.role) || typeof item.source!=='string' || !uuid.test(item.source) ||
          typeof item.sourceVersion!=='string' || !digest.test(item.sourceVersion) || !validText(item.text) ||
          (item.comment!==undefined && !validComment(item.comment))) throw invalidQuote();
      return {role:item.role,source:item.source,sourceVersion:item.sourceVersion,text:item.text,
        ...(item.comment!==undefined ? {comment:item.comment} : {})};
    });
    if (items.reduce((length,item)=>length+item.text.length,0)>limits.totalText) throw invalidQuote();
    return {kind:'projectTextSelections',version:1,items};
  }
  if (value.kind!=='projectUserSelection' || typeof value.source!=='string' || !uuid.test(value.source) ||
      !validText(value.text) || (value.comment!==undefined && !validComment(value.comment)) ||
      !fields(value,['kind','source','text','comment'])) throw invalidQuote();
  return {kind:'projectUserSelection',source:value.source,text:value.text,
    ...(value.comment!==undefined ? {comment:value.comment} : {})};
}

export function projectSelectionFingerprint(plain:string,selection?:ProjectSelection) {
  if (!selection) return plain;
  return selection.kind==='projectUserSelection'
    ? hashBytes(JSON.stringify([plain,selection.source,selection.text,selection.comment??null]))
    : textSelectionsFingerprint(plain,selection.items.map(selectionDigests));
}

function textSelectionsFingerprint(plain:string,items:readonly TextSelectionDigest[]) {
  return hashBytes(JSON.stringify([plain,'projectTextSelections',1,items.map(item=>
    [item.role,item.source,item.sourceVersion,item.digest,item.commentDigest])]));
}

// Resolve only a completed user submission owned by this independent task. A
// user-facing row number or text match in a neighbouring task grants no access.
export function selectableMessage(store:StateStore,session:string,source:string) {
  const row=store.db.prepare(`SELECT t.id,t.message FROM turns t JOIN sessions s ON s.id=t.sessionId
    JOIN harness_project_tasks pt ON pt.session=s.id JOIN sessions root ON root.id=pt.root
    JOIN harness_jobs j ON j.id=t.id AND j.mirror IS NULL
    JOIN message_requests r ON r.turnId=t.id AND r.sessionId=t.sessionId
    WHERE t.id=? AND t.sessionId=? AND t.status='completed' AND pt.state='active'
    AND s.archived=0 AND s.deletedAt IS NULL AND root.archived=0 AND root.deletedAt IS NULL
    AND NOT EXISTS(SELECT 1 FROM turn_annotations a WHERE a.turnId=t.id AND (a.editedAt IS NOT NULL OR a.deletedAt IS NOT NULL))
    AND NOT EXISTS(SELECT 1 FROM turn_supersessions e WHERE e.source=t.id OR e.replacement=t.id)
    AND NOT EXISTS(SELECT 1 FROM memory_barriers b WHERE b.sourceTurnId=t.id)`).get(source,session);
  if (!row || typeof row.message!=='string') return;
  const safe=store.life.sanitize(store.life.protectedText(row.message));
  if (safe===row.message) return safe;
}

export function selectionInstruction(message:string,selections:readonly SelectionExcerpt[]) {
  return message+'\n\n# userselect:\n```userselect\n'+JSON.stringify(selections.map(({text,comment})=>({text,
    ...(comment!==undefined?{comment}:{})})))+'\n```';
}

export function textSelectionsFitMessage(message:string,selections:readonly SelectionExcerpt[]) {
  return Buffer.byteLength(selectionInstruction(message,selections))<=limits.instruction;
}

export function saveSelection(store:StateStore,session:string,turn:string,selection:UserSelection) {
  if (!textSelectionsFitMessage(store.turn(turn).message,[selection])) throw invalidQuote();
  const message=selectableMessage(store,session,selection.source);
  const offset=uniqueOffset(message,selection.text);
  if (offset<0) throw unavailableQuote();
  store.db.prepare('INSERT INTO harness_user_selections(turn,source,offset,length,digest,comment) VALUES(?,?,?,?,?,?)')
    .run(turn,selection.source,offset,selection.text.length,hashBytes(selection.text),selection.comment??null);
}

export function readSelection(store:StateStore,session:string,turn:string) {
  const saved=store.db.prepare(`SELECT q.source,q.offset,q.length,q.digest,q.comment
    FROM harness_user_selections q JOIN turns t ON t.id=q.turn
    WHERE t.id=? AND t.sessionId=? AND NOT EXISTS(
      SELECT 1 FROM turn_annotations a WHERE a.turnId=t.id AND (a.editedAt IS NOT NULL OR a.deletedAt IS NOT NULL))
    AND NOT EXISTS(SELECT 1 FROM harness_project_text_selections g WHERE g.turn=t.id)
    AND NOT EXISTS(SELECT 1 FROM memory_barriers b WHERE b.sourceTurnId=t.id)`).get(turn,session) as SavedSelection|undefined;
  if (!saved?.source) return;
  const message=selectableMessage(store,session,saved.source);
  const text=message?.slice(saved.offset,saved.offset+saved.length);
  if (!text || hashBytes(text)!==saved.digest) return;
  return {source:saved.source,text,...(saved.comment===null?{}:{comment:store.life.sanitize(store.life.protectedText(saved.comment))})};
}

function uniqueOffset(body:string|undefined,text:string) {
  const offset=body?.indexOf(text)??-1;
  return offset>=0 && body!.indexOf(text,offset+1)===-1 ? offset : -1;
}

const ordinaryTask = `FROM harness_project_tasks pt JOIN sessions s ON s.id=pt.session
  JOIN sessions root ON root.id=pt.root JOIN harness_chats c ON c.session=root.id AND c.assistant='Vertin'
  WHERE pt.session=? AND pt.state='active' AND s.kind='side' AND s.sourceSessionId IS NULL
  AND s.archived=0 AND s.deletedAt IS NULL AND root.archived=0 AND root.deletedAt IS NULL
  AND NOT EXISTS(SELECT 1 FROM connector_session_bindings b WHERE b.sessionId IN (s.id,root.id))`;

export function projectTextSelectionEnabled(store:StateStore,session:string) {
  return !!store.db.prepare('SELECT 1 '+ordinaryTask).get(session);
}

function ordinaryTextTurn(store:StateStore,session:string,turn:string) {
  return store.db.prepare(`SELECT t.message,t.status,t.rowid AS position,r.fingerprint,final.input AS modelText,final.seq AS modelSeq
    FROM turns t JOIN harness_jobs j ON j.id=t.id AND j.mirror IS NULL AND j.assistant='Vertin'
    JOIN message_requests r ON r.turnId=t.id AND r.sessionId=t.sessionId
    LEFT JOIN harness_activity final ON final.job=t.id AND final.id='final' AND final.kind='final'
    WHERE t.id=? AND t.sessionId=? AND j.project=(SELECT c.project ${ordinaryTask})
    AND NOT EXISTS(SELECT 1 FROM turn_annotations a WHERE a.turnId=t.id AND (a.editedAt IS NOT NULL OR a.deletedAt IS NOT NULL))
    AND NOT EXISTS(SELECT 1 FROM turn_supersessions e WHERE e.source=t.id OR e.replacement=t.id)
    AND NOT EXISTS(SELECT 1 FROM memory_barriers b WHERE b.sourceTurnId=t.id)
    AND NOT EXISTS(SELECT 1 FROM workspace_rewind_requests w WHERE w.job=t.id)
    AND NOT EXISTS(SELECT 1 FROM harness_control_turns h WHERE h.job=t.id)
    AND NOT EXISTS(SELECT 1 FROM harness_live_inputs i WHERE i.id=t.id OR i.mirror=t.id)
    AND NOT EXISTS(SELECT 1 FROM harness_job_plan p WHERE p.job=t.id)
    AND NOT EXISTS(SELECT 1 FROM harness_plan_decisions p WHERE p.followUpTurnId=t.id)`).get(turn,session,session);
}

export function textSelectionSourceVersion(role:TextSelectionRole,source:string,seq:number|null,body:string) {
  return hashBytes(JSON.stringify([role,source,seq,body]));
}

export function selectableTextSources(store:StateStore,session:string,source:string,clean=scrub(store)) {
  const row=ordinaryTextTurn(store,session,source);
  if (row?.status!=='completed') return;
  const candidate=(role:TextSelectionRole,text:unknown,seq:number|null)=>{
    if (typeof text!=='string' || !text.trim() || clean(text)!==text) return;
    return {descriptor:{source,sourceVersion:textSelectionSourceVersion(role,source,seq,text)},text,seq};
  };
  const modelSeq=typeof row.modelSeq==='number' && Number.isSafeInteger(row.modelSeq) && row.modelSeq>0 ? row.modelSeq : null;
  return {position:Number(row.position),user:candidate('user',row.message,null),
    assistant:modelSeq===null ? undefined : candidate('assistant',row.modelText,modelSeq)};
}

function textSelectionKey(item:SavedTextSelection) {
  return JSON.stringify([item.role,item.source,item.offset,item.length]);
}

export function emptyUserSelection(row:Record<string,unknown>) {
  return row.source===null && row.offset===null && row.length===null && row.digest===null && row.comment===null;
}

export function savedTextSelectionItems(row:Record<string,unknown>,requestFingerprint:unknown) {
  if (row.version!==1 || typeof row.selectionItems!=='string' || typeof row.itemCount!=='number' ||
      !Number.isSafeInteger(row.itemCount) || row.itemCount<1 || row.itemCount>limits.items ||
      typeof row.plainFingerprint!=='string' || !digest.test(row.plainFingerprint) ||
      row.selectionItems.length>limits.instruction*6 || hashBytes(row.selectionItems)!==row.itemsDigest) return;
  let items:unknown;
  try { items=JSON.parse(row.selectionItems); } catch { return; }
  if (!Array.isArray(items) || items.length!==row.itemCount) return;
  const saved:SavedTextSelection[]=[];
  for (const item of items as unknown[]) {
    if (!record(item) || !fields(item,['role','source','sourceVersion','offset','length','digest','comment','commentDigest']) ||
        !validRole(item.role) || typeof item.source!=='string' || !uuid.test(item.source) ||
        typeof item.sourceVersion!=='string' || !digest.test(item.sourceVersion) ||
        typeof item.offset!=='number' || !Number.isSafeInteger(item.offset) || item.offset<0 ||
        typeof item.length!=='number' || !Number.isSafeInteger(item.length) || item.length<1 || item.length>limits.text ||
        typeof item.digest!=='string' || !digest.test(item.digest) || (item.comment!==null && !validComment(item.comment)) ||
        (item.comment===null ? item.commentDigest!==null
          : typeof item.commentDigest!=='string' || !digest.test(item.commentDigest))) return;
    saved.push({role:item.role,source:item.source,sourceVersion:item.sourceVersion,offset:item.offset,
      length:item.length,digest:item.digest,comment:item.comment,commentDigest:item.commentDigest as string|null});
  }
  // The original nonce receipt also commits to the group's size and order.
  if (saved.reduce((total,item)=>total+item.length,0)>limits.totalText ||
      new Set(saved.map(textSelectionKey)).size!==saved.length ||
      textSelectionsFingerprint(row.plainFingerprint,saved)!==requestFingerprint) return;
  return saved;
}

export function resolveTextSelection(item:SavedTextSelection,body:string,seq:number|null): TextSelection|undefined {
  if (item.sourceVersion!==textSelectionSourceVersion(item.role,item.source,seq,body)) return;
  const text=body.slice(item.offset,item.offset+item.length);
  if (text.length!==item.length || !validText(text) || uniqueOffset(body,text)!==item.offset ||
      textDigest(text)!==item.digest) return;
  return {role:item.role,source:item.source,sourceVersion:item.sourceVersion,text,
    ...(item.comment!==null ? {comment:item.comment} : {})};
}

export function saveTextSelections(store:StateStore,session:string,turn:string,selection:TextSelections,plainFingerprint:string,clean:SafeText) {
  const items=selection.items.map(item=>({...item,...(item.comment!==undefined ? {comment:clean(item.comment)} : {})}));
  const target=ordinaryTextTurn(store,session,turn);
  if (!target || typeof target.message!=='string') throw unavailableQuote();
  if (items.some(item=>item.comment!==undefined && !validComment(item.comment)) ||
      !textSelectionsFitMessage(target.message,items)) throw invalidQuote();
  const saved=items.map((item,index):SavedTextSelection=>{
    const source=selectableTextSources(store,session,item.source,clean), body=source?.[item.role];
    const offset=uniqueOffset(body?.text,item.text);
    if (!source || source.position>=Number(target.position) || body?.descriptor.sourceVersion!==item.sourceVersion || offset<0)
      throw unavailableQuote();
    return {...selectionDigests(selection.items[index]!),offset,length:item.text.length,comment:item.comment??null};
  });
  if (new Set(saved.map(textSelectionKey)).size!==saved.length) throw unavailableQuote();
  const payload=JSON.stringify(saved);
  // The blank legacy row keeps older workers and edit/retry guards fail-closed.
  store.db.prepare('INSERT INTO harness_user_selections(turn) VALUES(?)').run(turn);
  store.db.prepare('INSERT INTO harness_project_text_selections VALUES(?,?,?,?,?,?)')
    .run(turn,1,saved.length,hashBytes(payload),plainFingerprint,payload);
}

export function readTextSelections(store:StateStore,session:string,turn:string,clean=scrub(store)) {
  const row=store.db.prepare(`SELECT g.version,g.itemCount,g.itemsDigest,g.plainFingerprint,g.selectionItems,q.source,q.offset,q.length,q.digest,q.comment
    FROM harness_project_text_selections g JOIN harness_user_selections q ON q.turn=g.turn WHERE g.turn=?`).get(turn);
  if (!row || !emptyUserSelection(row)) return;
  const target=ordinaryTextTurn(store,session,turn), saved=savedTextSelectionItems(row,target?.fingerprint);
  if (!target || typeof target.message!=='string' || !saved) return;
  const items:TextSelection[]=[];
  for (const item of saved) {
    if (item.comment!==null && clean(item.comment)!==item.comment) return;
    const source=selectableTextSources(store,session,item.source,clean), body=source?.[item.role];
    if (!source || source.position>=Number(target.position) || !body) return;
    const selection=resolveTextSelection(item,body.text,body.seq);
    if (!selection) return;
    items.push(selection);
  }
  if (textSelectionsFitMessage(target.message,items)) return items;
}

export function hasProjectSelection(store:StateStore,turn:string) {
  return !!store.db.prepare('SELECT 1 FROM harness_user_selections WHERE turn=? UNION ALL SELECT 1 FROM harness_project_text_selections WHERE turn=? LIMIT 1')
    .get(turn,turn);
}
