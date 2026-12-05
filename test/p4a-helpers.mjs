import { supervisionFixture } from './p3a-helpers.mjs';
import { FileService } from '../dist/files.js';
import { PortabilityService } from '../dist/portability.js';
import { SyncService } from '../dist/sync.js';
import { apiHandler } from '../dist/server.js';
export async function portabilityFixture(t) {
  const f = await supervisionFixture(t), files = new FileService(f.store, f.development, f.now), portability = new PortabilityService(f.store, f.config, files, f.now), sync = new SyncService(f.store, f.chat, f.now);
  return { ...f, files, portability, sync, api: apiHandler(f.config, f.chat, f.briefings, f.timetable, undefined, f.reminders, f.worker, f.monitors, f.browsers, f.development, files, portability, sync) };
}
