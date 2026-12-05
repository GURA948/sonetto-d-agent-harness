import { requestProjectAction } from '../project-action.mjs';

const providerName = 'sonetto-approved-skills';
export const name = 'sonetto-role-skills';
export const inject = ['skills','tools'];

export function apply(ctx,{ catalog, trace, sessionId, developer }) {
  const candidates=(catalog ?? []).map(({ name,description,version })=>({
    name, description, locator:version, rank:0, source:'runtime', provider:providerName,
    invocation:{modelInvocable:true,userInvocable:false},
  }));
  ctx.skills.registerProvider(() => ({
    name:providerName,
    list:async () => candidates,
    async get(candidate,{ signal }) {
      const skill=await requestProjectAction(trace,'readHarnessSkill',
        {name:candidate.name,version:candidate.locator},signal ?? new AbortController().signal);
      return {...candidate,content:skill.content};
    },
  }));
  const output={schema:{type:'object'},render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]};
  function owns({ agent }) {
    if (agent?.session.id!==sessionId || (agent.session.header.delegationDepth ?? 0)>0 ||
      (agent.options.subagentDepth ?? 0)>0) throw Error('The current role owns Skill review and loading.');
  }
  ctx.tools.register({
    name:'propose_harness_skill',
    description:developer
      ? 'Draft a repeatable Skill backed by this project’s real successful tool evidence. Returns a draft receipt. Review appears with actual project delivery.'
      : 'Draft a repeatable Skill backed by this conversation’s real successful tool evidence. Immediately sends a nonblocking review to the original chat.',
    parameters:{type:'object',additionalProperties:false,required:['name','description','content','evidence'],
      properties:{
        name:{type:'string',maxLength:64,pattern:'^[a-z0-9]+(?:-[a-z0-9]+)*$'},
        description:{type:'string',maxLength:240},content:{type:'string',maxLength:10000},evidence:{type:'string',maxLength:800},
        scope:{type:'string',enum:developer ? ['project','shared'] : ['role','shared']},
      },
    },output,
    execute(input,exec) {
      owns(exec);
      return requestProjectAction(trace,'proposeHarnessSkill',input,exec.signal);
    },
  });
  if (candidates.length) ctx.tools.register({
    name:'read_harness_skill',
    description:'Load the current approved body of a Skill shown in the role’s Skill index.',
    parameters:{type:'object',additionalProperties:false,required:['name'],properties:{name:{type:'string',maxLength:64}}},output,
    async execute({name},exec) {
      owns(exec);
      const skill=await ctx.skills.get(name,{cwd:exec.agent.session.header.cwd,signal:exec.signal});
      if (!skill) throw Error('The approved Skill is unavailable for this role.');
      return {name:skill.name,content:skill.content};
    },
  });
}
