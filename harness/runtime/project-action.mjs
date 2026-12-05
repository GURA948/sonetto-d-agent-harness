import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// A dispatch can await cancellation (6.5s), bind (30s) and task creation (6.5s).
export const teamDispatchTimeoutMs = 48_000;

export const PHONE_TEXT_ACTION = 'input.guarded_node_text';
const PHONE_TEXT_REQUEST_LIMIT = 32_768;
const PHONE_TEXT_IV_BYTES = 12;
const PHONE_TEXT_TAG_BYTES = 16;
const PHONE_TEXT_HEADER_BYTES = PHONE_TEXT_IV_BYTES + PHONE_TEXT_TAG_BYTES;

function sealPhoneText(id, payload) {
  const key = process.env.MUSE_HARNESS_PHONE_TEXT_KEY;
  if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw Error('phone_context_stale: 手机文本输入需要原项目 worker。');
  const request = Buffer.from(JSON.stringify(payload));
  if (request.length > PHONE_TEXT_REQUEST_LIMIT) throw Error('invalid_phone_request');
  const iv = randomBytes(PHONE_TEXT_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv);
  cipher.setAAD(Buffer.from(id));
  const data = Buffer.concat([cipher.update(request), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

export function openPhoneText(id, sealedText, key) {
  if (!key || typeof sealedText !== 'string' ||
      sealedText.length > Math.ceil((PHONE_TEXT_REQUEST_LIMIT + PHONE_TEXT_HEADER_BYTES) * 4 / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(sealedText))
    throw Error('invalid_phone_request');
  const bytes = Buffer.from(sealedText, 'base64url');
  const data = bytes.subarray(PHONE_TEXT_HEADER_BYTES);
  if (!data.length || data.length > PHONE_TEXT_REQUEST_LIMIT) throw Error('invalid_phone_request');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, PHONE_TEXT_IV_BYTES));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(bytes.subarray(PHONE_TEXT_IV_BYTES, PHONE_TEXT_HEADER_BYTES));
  const payload = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
  if (payload?.action !== PHONE_TEXT_ACTION) throw Error('invalid_phone_request');
  return payload;
}

export async function requestProjectAction(trace, operation, payload, signal) {
  signal.throwIfAborted();
  const id=randomUUID();
  const phone=operation==='muse_phone';
  // The tool runs in a separate Harness process and cannot know whether the target is a password field.
  const request = phone && payload?.action === PHONE_TEXT_ACTION ? { sealedText:sealPhoneText(id,payload) } : { payload };
  await appendFile(trace,JSON.stringify({event:phone?'project_phone':'project_action',id,operation,...request})+'\n');
  const until=Date.now()+(phone?155000 : operation==='assignTeamTask' ? teamDispatchTimeoutMs+4000 : 22_000);
  let confirmed=false;
  try {
    while (Date.now()<until) {
      signal.throwIfAborted();
      const receipt=await readFile(trace+'.'+id+'.receipt','utf8').catch(error=>{
        if (error.code!=='ENOENT') throw error;
      });
      if (receipt) {
        const result=JSON.parse(receipt);
        confirmed=true;
        if (!result.ok) throw Error(result.error);
        return result.value;
      }
      await delay(125,undefined,{signal});
    }
    throw Error(phone ? 'phone_result_unknown: 没有收到可信回执，请先核对状态，勿重试。'
      : 'The coordinator has not confirmed the request. Check the existing project receipt before trying again.');
  } finally {
    if (phone && !confirmed) await appendFile(trace,JSON.stringify({event:'project_phone_cancel',id})+'\n').catch(()=>{});
  }
}
