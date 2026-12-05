import { apiHandler } from '../dist/server.js';
import { DevelopmentService } from '../dist/development.js';
import { MockDevelopmentExecutor } from '../dist/mock-development-executor.js';
import { followupFixture } from './p2d-helpers.mjs';

export async function supervisionFixture(t, options = {}) {
  const f = await followupFixture(t);
  const adapter = options.adapter?.(f) ?? new MockDevelopmentExecutor(f.store, f.now, 1000);
  const development = new DevelopmentService(f.store, f.config, [adapter], options.secrets ?? [], f.now);
  f.cleanup(() => development.close());
  return { ...f, adapter, development, advance: (ms = 1100) => f.setNow(f.now() + ms),
    api: apiHandler(f.config, f.chat, f.briefings, f.timetable, undefined, f.reminders, f.worker, f.monitors, f.browsers, development) };
}
export const startInput = (sessionId, patch = {}) => ({ sessionId, requestKey: 'synthetic-task', workspace: 'paper-star', title: '虚构纸星清单', instruction: '完成虚构纸星清单并给我试用。', decision: 'start_synthetic', ...patch });
export const taskDecision = (task, decision) => ({ sessionId: task.sessionId, artifactVersion: task.artifactVersion, targetRevision: task.targetRevision, decision });
