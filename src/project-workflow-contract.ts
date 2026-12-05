import { AppError } from './errors.js';
import { admissionUuid, directoryDigest } from './project-admission.js';

export type WorkflowSource={path:string;sha256:string;githubUrl?:string};
export type WorkflowQuestion={id:string;prompt:string;required:boolean};
export type WorkflowAnswer={questionId:string;value:string};
export type WorkflowProjection={
  runId:string;nodeId:string;collectQuestions:boolean;
  sources:{index:number;githubUrl:string;sha256:string}[];
  upstream:{nodeId:string;digest:string;summary:string;citations:{githubUrl:string;sha256:string}[]}[];
  replies:{nodeId:string;decision:'accepted'|'rejected';answers:WorkflowAnswer[]}[];
};

export function invalidWorkflow() { return new AppError('invalid_project_workflow'); }
export function workflowObject(value:unknown,keys:string[]) {
  if (!value || typeof value!=='object' || Array.isArray(value) ||
      Object.keys(value).length!==keys.length || keys.some(key=>!Object.hasOwn(value,key))) throw invalidWorkflow();
  return value as Record<string,unknown>;
}
export function workflowId(value:unknown) {
  if (typeof value!=='string' || !admissionUuid.test(value)) throw invalidWorkflow();
  return value;
}
export function workflowText(value:unknown,limit:number) {
  if (typeof value!=='string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value)>limit) throw invalidWorkflow();
  return value;
}
export function workflowNodeId(value:unknown) {
  if (typeof value!=='string' || !/^[a-z][a-z0-9-]{0,47}$/.test(value)) throw invalidWorkflow();
  return value;
}
export function workflowDigest(value:unknown) {
  if (typeof value!=='string' || !directoryDigest.test(value)) throw invalidWorkflow();
  return value;
}
export function workflowList<T>(value:unknown,max:number,parse:(value:unknown)=>T) {
  if (!Array.isArray(value) || value.length>max) throw invalidWorkflow();
  return value.map(parse);
}
export function githubSnapshotUrl(value:unknown) {
  const url=workflowText(value,600);
  if (!/^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/blob\/[0-9a-f]{40}\/[a-z0-9_.%/-]+$/i.test(url)) throw invalidWorkflow();
  const parsed=new URL(url);
  if (!/^\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/blob\/[0-9a-f]{40}\/[a-z0-9_.%/-]+$/i.test(parsed.pathname) ||
      parsed.pathname.split('/').slice(5).some(segment=>!segment)) throw invalidWorkflow();
  return parsed.href;
}
export function workflowQuestions(value:unknown,clean:(value:string)=>string) {
  const result=workflowList(value,8,raw=>{
    const {id,prompt,required}=workflowObject(raw,['id','prompt','required']);
    if (typeof required!=='boolean') throw invalidWorkflow();
    return {id:workflowNodeId(id),prompt:workflowText(clean(workflowText(prompt,700)),700),required};
  });
  if (!result.length || new Set(result.map(item=>item.id)).size!==result.length) throw invalidWorkflow();
  return result;
}
export function workflowAnswers(value:unknown,clean:(value:string)=>string) {
  const result=workflowList(value,12,raw=>{
    const {questionId,value}=workflowObject(raw,['questionId','value']);
    return {questionId:workflowQuestionId(questionId),value:workflowText(clean(workflowText(value,1500)),1500)};
  });
  if (new Set(result.map(item=>item.questionId)).size!==result.length) throw invalidWorkflow();
  return result;
}
export function workflowQuestionId(value:unknown) {
  if (typeof value!=='string' || !/^[a-z][a-z0-9-]{0,47}\.[a-z][a-z0-9-]{0,47}$/.test(value)) throw invalidWorkflow();
  return value;
}
export function workflowProjection(value:unknown):WorkflowProjection {
  const {runId,nodeId,collectQuestions,sources,upstream,replies}=workflowObject(value,
    ['runId','nodeId','collectQuestions','sources','upstream','replies']);
  if (typeof collectQuestions!=='boolean') throw invalidWorkflow();
  return {runId:workflowId(runId),nodeId:workflowNodeId(nodeId),collectQuestions,
    sources:workflowList(sources,8,raw=>{
      const {index,githubUrl,sha256}=workflowObject(raw,['index','githubUrl','sha256']);
      if (typeof index!=='number' || !Number.isInteger(index) || index<0 || index>=8) throw invalidWorkflow();
      return {index,githubUrl:githubSnapshotUrl(githubUrl),sha256:workflowDigest(sha256)};
    }),
    upstream:workflowList(upstream,32,raw=>{
      const {nodeId,digest,summary,citations}=workflowObject(raw,['nodeId','digest','summary','citations']);
      return {nodeId:workflowNodeId(nodeId),digest:workflowDigest(digest),summary:workflowText(summary,6000),
        citations:workflowList(citations,8,value=>{
          const {githubUrl,sha256}=workflowObject(value,['githubUrl','sha256']);
          return {githubUrl:githubSnapshotUrl(githubUrl),sha256:workflowDigest(sha256)};
        })};
    }),
    replies:workflowList(replies,32,raw=>{
      const {nodeId,decision,answers}=workflowObject(raw,['nodeId','decision','answers']);
      if (decision!=='accepted' && decision!=='rejected') throw invalidWorkflow();
      return {nodeId:workflowNodeId(nodeId),decision,answers:workflowAnswers(answers,value=>value)};
    })};
}
