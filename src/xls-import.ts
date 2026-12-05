import { Worker } from 'node:worker_threads';
import { AppError } from './errors.js';
import { strictFields } from './timetable-import.js';
export interface XlsSheets { sheets: { name: string; content: string }[] }
type XlsWorkerResult = { ready: true } | { error: true } | XlsSheets;
const startupLimitMs = 15_000;
const parseLimitMs = 5_000;
let active = false;
/** Bounded worker, not an OS security sandbox. Never accepts filesystem paths. */
export async function extractXls(raw: unknown): Promise<XlsSheets> {
  const input = strictFields(raw, ['filename', 'base64', 'synthetic']);
  if (input.synthetic !== true) throw new AppError('synthetic_data_required');
  if (typeof input.filename !== 'string' || input.filename.length > 120 || !/\.xls$/i.test(input.filename) || /[/\\]/.test(input.filename)) throw new AppError('invalid_xls');
  if (typeof input.base64 !== 'string' || input.base64.length > 699052 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.base64)) throw new AppError('invalid_xls');
  const bytes = Buffer.from(input.base64, 'base64');
  if (bytes.length > 524288 || bytes.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') throw new AppError('invalid_xls');
  if (active) throw new AppError('xls_busy', 429);
  active = true;
  let worker: Worker | undefined;
  try {
    return await new Promise<XlsSheets>((resolve, reject) => {
      const parser = worker = new Worker(new URL('./xls-import-worker.js', import.meta.url),
        { resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 } });
      const timeOut = () => {
        parser.removeAllListeners('message');
        reject(new AppError('xls_timeout', 503));
      };
      let timer = setTimeout(timeOut, startupLimitMs);
      const unavailable = () => { clearTimeout(timer); reject(new AppError('xls_unavailable', 503)); };
      parser.once('message', (startup: XlsWorkerResult) => {
        clearTimeout(timer);
        if (!('ready' in startup)) { unavailable(); return; }
        timer = setTimeout(timeOut, parseLimitMs);
        parser.once('message', (result: XlsWorkerResult) => {
          clearTimeout(timer);
          if ('sheets' in result) resolve(result);
          else reject(new AppError('invalid_xls'));
        });
        parser.postMessage(bytes);
      });
      parser.once('error', unavailable);
      parser.once('exit', unavailable);
    });
  } finally {
    try { await worker?.terminate(); }
    finally { active = false; }
  }
}
