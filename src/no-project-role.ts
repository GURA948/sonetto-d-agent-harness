import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { admissionUuid, directoryDigest } from './project-admission.js';
import { hashBytes } from './safe-archive.js';

export const noProjectRoleScope='role_no_project' as const;
export const noProjectRoleLane='@secretaries';
export const noProjectRoleTable='harness_role_no_project';
export const noProjectExperienceTable='harness_role_no_project_experience';
// Compatibility encoding for the existing experience tables only.
export const noProjectExperienceKey='@role-no-project-v1';
export const noProjectInputTable='harness_role_no_project_inputs';
export const noProjectCutTable='harness_role_no_project_cuts';
export const noProjectArchiveReport='[非项目角色报告正文未随档移植]';
export const noProjectSourceMessage='[非项目角色任务]';
export type NoProjectTarget={assistantRole:'Vertin'|'Sonetto';kind:'main'|'side';mainSessionId:string;sessionId:string};
export type NoProjectInput={label:string;sha256:string};
export type NoProjectInputText=NoProjectInput&{text:string};
export type NoProjectExperienceChoice={version:1;readGeneral:boolean;collectCandidates:boolean};
export type NoProjectExperienceSelection=NoProjectExperienceChoice&{grantVersion:string|null};
export const noProjectExperienceScope=(actor:string,roleId:string)=>({actor,roleId,project:noProjectExperienceKey} as const);
export type NoProjectRow={job:string;actor:string;requestId:string;scopeKind:typeof noProjectRoleScope;
  assistantRole:NoProjectTarget['assistantRole'];kind:NoProjectTarget['kind'];inputs:string;historyOnly:number};

export function initializeNoProjectRoles(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${noProjectRoleTable}(job TEXT PRIMARY KEY NOT NULL,actor TEXT NOT NULL,
    requestId TEXT NOT NULL,scopeKind TEXT NOT NULL,assistantRole TEXT NOT NULL,kind TEXT NOT NULL,
    inputs TEXT NOT NULL,historyOnly INTEGER NOT NULL DEFAULT 0,UNIQUE(actor,requestId));
    CREATE TABLE IF NOT EXISTS ${noProjectInputTable}(job TEXT NOT NULL,ordinal INTEGER NOT NULL,text TEXT NOT NULL,
    PRIMARY KEY(job,ordinal));
    CREATE TABLE IF NOT EXISTS ${noProjectCutTable}(actor TEXT NOT NULL,requestId TEXT NOT NULL,fingerprint TEXT NOT NULL,
    receipt TEXT NOT NULL,PRIMARY KEY(actor,requestId));
    CREATE TABLE IF NOT EXISTS ${noProjectExperienceTable}(job TEXT PRIMARY KEY NOT NULL,
    readGeneral INTEGER NOT NULL CHECK(readGeneral IN (0,1)),collectCandidates INTEGER NOT NULL CHECK(collectCandidates IN (0,1)),
    grantVersion TEXT);`);
}

export function invalidNoProject() { return new AppError('invalid_no_project_role_task'); }

export function noProjectFields(value:unknown,keys:string[]) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==keys.length ||
      keys.some(key=>!Object.hasOwn(value,key))) throw invalidNoProject();
  return value as Record<string,unknown>;
}

export function noProjectExperienceChoice(value:unknown):NoProjectExperienceChoice {
  const {version,readGeneral,collectCandidates}=noProjectFields(value,['version','readGeneral','collectCandidates']);
  if (version!==1 || typeof readGeneral!=='boolean' || typeof collectCandidates!=='boolean' ||
      (!readGeneral && !collectCandidates)) throw invalidNoProject();
  return {version,readGeneral,collectCandidates};
}

export function storedNoProjectExperience(row:Record<string,unknown>):NoProjectExperienceSelection {
  if ((row.readGeneral!==0 && row.readGeneral!==1) || (row.collectCandidates!==0 && row.collectCandidates!==1)) throw invalidNoProject();
  const choice=noProjectExperienceChoice({version:1,readGeneral:row.readGeneral===1,collectCandidates:row.collectCandidates===1});
  const grantVersion=row.grantVersion;
  if (choice.readGeneral ? typeof grantVersion!=='string' || !admissionUuid.test(grantVersion) : grantVersion!==null)
    throw invalidNoProject();
  return {...choice,grantVersion:grantVersion as string|null};
}

function label(value:unknown) {
  if (typeof value!=='string' || !value.trim() || /[\x00-\x1f]/u.test(value) || Buffer.byteLength(value)>120)
    throw invalidNoProject();
  return value;
}

export function noProjectInputs(raw:unknown):NoProjectInputText[] {
  if (!Array.isArray(raw) || raw.length>4) throw invalidNoProject();
  let bytes=0;
  return raw.map(value=>{
    const {label:rawLabel,text}=noProjectFields(value,['label','text']);
    const name=label(rawLabel);
    if (typeof text!=='string' || !text.trim() || text.includes('\0') || (bytes+=Buffer.byteLength(text))>8192) throw invalidNoProject();
    return {label:name,sha256:hashBytes(text),text};
  });
}

export function projectedNoProjectInputs(raw:unknown):NoProjectInput[] {
  if (!Array.isArray(raw) || raw.length>4) throw invalidNoProject();
  return raw.map(value=>{
    const {label:name,sha256}=noProjectFields(value,['label','sha256']);
    if (typeof sha256!=='string' || !directoryDigest.test(sha256)) throw invalidNoProject();
    return {label:label(name),sha256};
  });
}

export function noProjectInputsCurrent(db:DatabaseSync,job:string,inputs:NoProjectInput[],allowed:(text:string)=>boolean) {
  const stored=db.prepare(`SELECT ordinal,text FROM ${noProjectInputTable} WHERE job=? ORDER BY ordinal`).all(job);
  return stored.length===inputs.length && stored.every(({ordinal,text},index)=>ordinal===index && typeof text==='string' &&
    hashBytes(text)===inputs[index]!.sha256 && allowed(text) && allowed(inputs[index]!.label));
}

export function noProjectFingerprint(target:NoProjectTarget,requestId:string,roleId:string,templateId:string,templateVersion:string,
  task:unknown,inputs:NoProjectInput[],experience?:NoProjectExperienceChoice) {
  return hashBytes(JSON.stringify([noProjectRoleScope,1,target.assistantRole,target.kind,target.mainSessionId,target.sessionId,
    requestId,roleId,templateId,templateVersion,task,inputs,...(experience ? [noProjectExperienceChoice({version:1,
      readGeneral:experience.readGeneral,collectCandidates:experience.collectCandidates})] : [])]));
}

export class NoProjectWorker {
  readonly epoch=randomUUID();
  private heartbeat=0;
  constructor(private readonly key:string,private readonly affinity:string) {}

  static configured(env:NodeJS.ProcessEnv) {
    const {SONETTO_ROLE_NO_PROJECT_KEY:key,SONETTO_ROLE_NO_PROJECT_AFFINITY:affinity}=env;
    return process.platform==='win32' && (env.MUSE_HOST==='127.0.0.1' || env.MUSE_HOST==='::1') &&
      key && affinity && directoryDigest.test(key) && directoryDigest.test(affinity)
      ? new NoProjectWorker(key,affinity) : undefined;
  }

  proves(value:unknown) {
    return typeof value==='string' && directoryDigest.test(value) &&
      timingSafeEqual(Buffer.from(value,'hex'),Buffer.from(this.key,'hex'));
  }
  matches(proof:unknown,affinity:unknown) { return affinity===this.affinity && this.proves(proof); }
  seen() { this.heartbeat=Date.now(); }
  ready() { return this.heartbeat>Date.now()-15000; }
}
