import { AppError } from './errors.js';

const nodeIdPattern=/^[a-z][a-z0-9-]{0,47}$/;
const conditions=['succeeded','failed','accepted','rejected'] as const;
type Condition=typeof conditions[number];
type Dependency={nodeId:string;when:Condition};
type NodeBase={id:string;name:string;instruction:string;dependencies:Dependency[]};
export type TeamWorkflow={nodes:(NodeBase&({kind:'role';roleId:string}|{kind:'waitUser'}))[]};
export type TeamTemplateConfiguration={groupAgents:string;workflow:TeamWorkflow|null};

const invalid=()=>new AppError('invalid_team_template_configuration');

function record(value:unknown,keys:readonly string[]) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==keys.length ||
      keys.some(key=>!Object.hasOwn(value,key))) throw invalid();
  return value as Record<string,unknown>;
}

function text(value:unknown,limit:number,empty=false) {
  if (typeof value!=='string' || Buffer.byteLength(value)>limit || value.includes('\0') || (!empty && !value.trim())) throw invalid();
  return value;
}

function nodeId(value:unknown) {
  if (typeof value!=='string' || !nodeIdPattern.test(value)) throw invalid();
  return value;
}

function workflow(value:unknown,roles:ReadonlySet<string>):TeamWorkflow|null {
  if (value===null) return null;
  const {nodes}=record(value,['nodes']);
  if (!Array.isArray(nodes) || !nodes.length || nodes.length>32) throw invalid();
  const parsed:TeamWorkflow['nodes']=nodes.map(raw=>{
    const kind=raw?.kind;
    if (kind!=='role' && kind!=='waitUser') throw invalid();
    const item=record(raw,['id','kind','name','instruction','dependencies',...(kind==='role' ? ['roleId'] : [])]);
    if (!Array.isArray(item.dependencies) || item.dependencies.length>16) throw invalid();
    const dependencies=item.dependencies.map(rawDependency=>{
      const part=record(rawDependency,['nodeId','when']);
      if (!(conditions as readonly unknown[]).includes(part.when)) throw invalid();
      return {nodeId:nodeId(part.nodeId),when:part.when as Condition};
    });
    if (new Set(dependencies.map(dependency=>dependency.nodeId)).size!==dependencies.length) throw invalid();
    const base={id:nodeId(item.id),name:text(item.name,180),instruction:text(item.instruction,6000),dependencies};
    if (kind==='waitUser') return {...base,kind};
    if (typeof item.roleId!=='string' || !roles.has(item.roleId)) throw invalid();
    return {...base,kind,roleId:item.roleId};
  });
  const byId=new Map(parsed.map(node=>[node.id,node]));
  if (byId.size!==parsed.length) throw invalid();
  const complete=new Set<string>();
  const visiting=new Set<string>();
  const visit=(node:TeamWorkflow['nodes'][number])=>{
    if (complete.has(node.id)) return;
    if (visiting.has(node.id)) throw invalid();
    visiting.add(node.id);
    for (const dependency of node.dependencies) {
      const source=byId.get(dependency.nodeId);
      if (!source || (source.kind==='waitUser' ? dependency.when!=='accepted' && dependency.when!=='rejected'
        : dependency.when!=='succeeded' && dependency.when!=='failed')) throw invalid();
      visit(source);
    }
    visiting.delete(node.id);
    complete.add(node.id);
  };
  for (const node of parsed) visit(node);
  return {nodes:parsed};
}

export function teamTemplateConfiguration(groupAgents:unknown,rawWorkflow:unknown,roles:ReadonlySet<string>):TeamTemplateConfiguration {
  const group=text(groupAgents,24*1024,true);
  const parsed=workflow(rawWorkflow,roles);
  if (parsed && Buffer.byteLength(JSON.stringify(parsed))>32*1024) throw invalid();
  return {groupAgents:group,workflow:parsed};
}
