import { readFile, writeFile } from 'node:fs/promises';

export const name = 'project-pause-at-boundary';

export function apply(ctx, { request, reached, session }) {
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const pause = await readFile(request,'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (!pause) return next();
    if (agent.session.id === session) await writeFile(reached,pause,{mode:0o600});
    agent.cancel({kind:'hook',reason:'Project paused at a completed step'});
    return {kind:'reject'};
  });
}
