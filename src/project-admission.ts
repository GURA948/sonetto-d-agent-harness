import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { agentPreset, type AgentPreset } from './workbench-models.js';
import { teamTemplateConfiguration, type TeamTemplateConfiguration } from './team-template-config.js';

export const admissionUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const directoryDigest = /^[a-f0-9]{64}$/;
export const templateIdPattern = /^[a-z0-9-]{1,64}$/;
export const templateVersionPattern = /^[!-~]{1,128}$/;

export function pairedProjectActor(ownerId:string|undefined,token:string|undefined) {
  if (!token) return;
  return ownerId ? `user:${ownerId}` : `paired:${createHash('sha256').update(token).digest('hex').slice(0,16)}`;
}

type TemplateChoice = { id:string; expectedVersion:string };
export type AdmissionChoice = { template:TemplateChoice|null; preset?:AgentPreset };
type AdmissionCatalogSnapshot = TeamTemplateConfiguration & {contractVersion:1;roleIds:Record<string,string>};
export type AdmissionTemplate = { id:string; version:string; roles:Record<string,unknown>[]; defaultPreset?:AgentPreset;
  catalog?:AdmissionCatalogSnapshot };
export type FrozenAdmission = {
  version:1;
  state:'frozen';
  template:AdmissionTemplate|null;
  preset:AgentPreset;
  presetSource:'explicit'|'template'|'project';
};

function record(value:unknown): value is Record<string,unknown> {
  return value!==null && typeof value==='object' && !Array.isArray(value);
}

export function admissionChoice(value:unknown):AdmissionChoice {
  if (!record(value) || Object.keys(value).some(key=>key!=='template' && key!=='preset'))
    throw new AppError('invalid_session_admission');
  let template:TemplateChoice|null=null;
  if (value.template!==null) {
    if (!record(value.template) || Object.keys(value.template).length!==2 ||
        typeof value.template.id!=='string' || !templateIdPattern.test(value.template.id) ||
        typeof value.template.expectedVersion!=='string' || !templateVersionPattern.test(value.template.expectedVersion))
      throw new AppError('invalid_session_admission');
    template={id:value.template.id,expectedVersion:value.template.expectedVersion};
  }
  return value.preset===undefined ? {template} : {template,preset:agentPreset(value.preset)};
}

export function projectAdmissionView(snapshot:FrozenAdmission) {
  const {template,...configuration}=snapshot;
  return {...configuration,template:template && {id:template.id,version:template.version}};
}

export function readFrozenAdmission(value:string):FrozenAdmission {
  const snapshot:unknown=JSON.parse(value);
  if (!record(snapshot) || snapshot.version!==1 || snapshot.state!=='frozen' ||
      (snapshot.preset!=='standard' && snapshot.preset!=='minimal') ||
      (snapshot.presetSource!=='explicit' && snapshot.presetSource!=='template' && snapshot.presetSource!=='project'))
    throw new AppError('invalid_session_admission');
  const template=snapshot.template;
  if (template!==null && (!record(template) || typeof template.id!=='string' || !templateIdPattern.test(template.id) ||
      typeof template.version!=='string' || !templateVersionPattern.test(template.version) ||
      !Array.isArray(template.roles) || !template.roles.every(record) ||
      (template.defaultPreset!==undefined && template.defaultPreset!=='standard' && template.defaultPreset!=='minimal')))
    throw new AppError('invalid_session_admission');
  if (snapshot.presetSource==='template' && (!template || template.defaultPreset!==snapshot.preset) ||
      snapshot.presetSource==='project' && template?.defaultPreset!==undefined)
    throw new AppError('invalid_session_admission');
  const catalog=template?.catalog;
  if (catalog!==undefined) {
    if (!record(catalog) || Object.keys(catalog).length!==4 || catalog.contractVersion!==1 || !record(catalog.roleIds))
      throw new AppError('invalid_session_admission');
    const codes=(template!.roles as Record<string,unknown>[]).map(role=>role.code);
    const roleIds=Object.values(catalog.roleIds);
    if (roleIds.length!==codes.length || new Set(roleIds).size!==codes.length ||
        codes.some(code=>typeof code!=='string' || !Object.hasOwn(catalog.roleIds as object,code)) ||
        roleIds.some(id=>typeof id!=='string' || !admissionUuid.test(id))) throw new AppError('invalid_session_admission');
    teamTemplateConfiguration(catalog.groupAgents,catalog.workflow,new Set(roleIds as string[]));
  }
  return snapshot as FrozenAdmission;
}

export type WindowsProjectRegistration = {
  requestId:string;
  hostId:string;
  directoryKey:string;
  workspaceAffinity:string;
  title:string;
};

export function windowsProjectRegistration(value:Record<string,unknown>):WindowsProjectRegistration {
  const {requestId,hostId,directoryKey,workspaceAffinity,title}=value;
  if (Object.keys(value).length!==5 || typeof requestId!=='string' || !admissionUuid.test(requestId) ||
      typeof hostId!=='string' || !admissionUuid.test(hostId) ||
      typeof directoryKey!=='string' || !directoryDigest.test(directoryKey) ||
      typeof workspaceAffinity!=='string' || !directoryDigest.test(workspaceAffinity) ||
      typeof title!=='string' || !title.trim() || title!==title.trim() || title.length>120 || /[\u0000-\u001f\u007f]/u.test(title))
    throw new AppError('invalid_windows_project_registration');
  return {requestId,hostId,directoryKey,workspaceAffinity,title};
}

export type WindowsProjectMove = {
  requestId:string;
  hostId:string;
  project:string;
  expectedDirectoryKey:string;
  directoryKey:string;
  workspaceAffinity:string;
};

export function windowsProjectMove(value:Record<string,unknown>):WindowsProjectMove {
  const {requestId,hostId,project,expectedDirectoryKey,directoryKey,workspaceAffinity}=value;
  if (Object.keys(value).length!==6 || typeof requestId!=='string' || !admissionUuid.test(requestId) ||
      typeof hostId!=='string' || !admissionUuid.test(hostId) ||
      typeof project!=='string' || !project.startsWith('windows-') || !admissionUuid.test(project.slice(8)) ||
      typeof expectedDirectoryKey!=='string' || !directoryDigest.test(expectedDirectoryKey) ||
      typeof directoryKey!=='string' || !directoryDigest.test(directoryKey) ||
      typeof workspaceAffinity!=='string' || !directoryDigest.test(workspaceAffinity))
    throw new AppError('invalid_windows_project_move');
  return {requestId,hostId,project,expectedDirectoryKey,directoryKey,workspaceAffinity};
}

export function hiddenWindowsProjectSessions(db:DatabaseSync,actor?:string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_windows_projects'").get()) return [];
  return db.prepare(`WITH RECURSIVE hidden(id) AS (
    SELECT c.session FROM harness_chats c JOIN harness_windows_projects p ON p.project=c.project WHERE p.owner IS NOT ?
    UNION SELECT a.sessionId FROM harness_project_admissions a WHERE a.actor IS NOT ?
    UNION SELECT t.session FROM harness_project_tasks t JOIN hidden h ON h.id=t.root
    UNION SELECT f.child FROM harness_workbench_forks f JOIN hidden h ON h.id=f.sessionId
    UNION SELECT s.id FROM sessions s JOIN hidden h ON h.id=s.sourceSessionId
  ) SELECT id FROM hidden`).all(actor??null,actor??null).map(row=>String(row.id));
}
