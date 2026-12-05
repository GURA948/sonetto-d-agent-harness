import { requestProjectAction } from './project-action.mjs';

export function feedbackInstruction(trial, enabled) {
  if (!trial && !enabled) return '';
  const report = enabled
    ? '用 report_harness_feedback 记录实际观察到的问题，写清预期、实际、任务或工具证据、是否阻塞和可复用的短键。不确定的原因如实说明。维护任务后台受理，然后继续当前工作。'
    : '看到确切问题时，向协调人报告预期、实际情况、可复查证据和阻塞。';
  return '\n\n'+(trial
    ? '当前在试用 Sonetto 和 Vertin 共用的 DSH Harness。照常完成用户的工作，留意工具报错、状态与实情不一致、压缩后丢失约束或恢复受阻。'
    : '日常工作中可以报告工具失败、状态误报、上下文遗漏和有实证的改进。')+' '+report;
}

export function addFeedbackTool(ctx, trace, output) {
  ctx.tools.register({
    name:'report_harness_feedback', description:'Record an observed Harness issue or evidence-based improvement for background maintenance. This returns immediately.',
    parameters:{type:'object',additionalProperties:false,required:['key','title','observed','expected','evidence','blocking'],properties:{
      key:{type:'string',minLength:4,maxLength:64,pattern:'^[a-z0-9][a-z0-9-]+$'},title:{type:'string',maxLength:140},
      observed:{type:'string',maxLength:1400},expected:{type:'string',maxLength:900},evidence:{type:'string',maxLength:1400},blocking:{type:'boolean'},
    }},output,
    async execute(details,exec) {
      const receipt=await requestProjectAction(trace,'reportFeedback',details,exec.signal);
      return {...receipt,queued:true};
    },
  });
}

