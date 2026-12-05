// Reports this Windows host to the paired backend (POST /v1/hosts/online).
// Runs at boot/logon before the workbench is opened; the receipt is the evidence
// that the server side saw this host online for this boot.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, uptime } from 'node:os';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const settingsPath = process.argv[2] ?? process.env.SONETTO_WORKBENCH_SETTINGS;
const receiptPath = process.argv[3] ?? process.env.SONETTO_HOST_ONLINE_RECEIPT;
const keyPath = process.argv[4] ?? process.env.SONETTO_HOST_ONLINE_KEY ??
  (receiptPath ? resolve(dirname(resolve(receiptPath)), 'host-online-key.json') : null);
if (!settingsPath) {
  console.error('Pass the workbench settings JSON path.');
  process.exit(2);
}
const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
const origin = new URL(settings.origin);
if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1') {
  console.error('Host online report requires the loopback project service.');
  process.exit(2);
}
function pairingToken() {
  if (process.env.SONETTO_WORKBENCH_PAIRING_TOKEN) return process.env.SONETTO_WORKBENCH_PAIRING_TOKEN;
  const envFile = process.env.SONETTO_BACKEND_ENV;
  if (!envFile) return '';
  try {
    const line = readFileSync(envFile, 'utf8').split(/\r?\n/).find((item) => item.startsWith('MUSE_PAIRING_TOKEN='));
    return line ? line.slice('MUSE_PAIRING_TOKEN='.length).trim() : '';
  } catch {
    return '';
  }
}
function machineGuid() {
  try {
    const output = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
      encoding: 'utf8', windowsHide: true,
    });
    const match = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{36})/.exec(output);
    return match ? match[1].toLowerCase() : '';
  } catch {
    return '';
  }
}
const host = 'win-' + (machineGuid() || hostname().toLowerCase());
// 同一台机器同一次开机用同一个 onlineAt：脚本重试时后端按 host+onlineAt 返回原回执。
const bootAt = new Date(Math.round((Date.now() - uptime() * 1000) / 1000) * 1000).toISOString();
let onlineAt = bootAt;
const token = pairingToken();
if (!token) {
  console.error('Pairing token unavailable; set SONETTO_BACKEND_ENV or SONETTO_WORKBENCH_PAIRING_TOKEN.');
  process.exit(2);
}
// 同一次开机沿用同一 requestId。键文件与回执分开保存：回执丢失或被轮换时，
// 请求键仍然稳定，后端按 requestId 返回原回执而不是 409 冲突。
let requestId = null;
try {
  const previous = JSON.parse(readFileSync(keyPath, 'utf8'));
  const previousAt = typeof previous.onlineAt === 'string' ? new Date(previous.onlineAt).getTime() : NaN;
  // 键文件属于本次开机：时间落在开机时刻到当前之间（含首次 409 后回落到“此刻”的那次）。
  const sameBoot = Number.isFinite(previousAt) &&
    previousAt >= new Date(bootAt).getTime() - 2_000 && previousAt <= Date.now() + 2_000;
  if (previous.host === host && sameBoot) {
    if (typeof previous.onlineAt === 'string') onlineAt = previous.onlineAt;
    if (previous.requestId) requestId = previous.requestId;
  }
} catch { /* 本次开机还没有请求键 */ }
if (!requestId) {
  requestId = randomUUID();
  mkdirSync(dirname(resolve(keyPath)), { recursive: true });
  writeFileSync(resolve(keyPath), JSON.stringify({ host, onlineAt, requestId }, null, 2) + '\n', 'utf8');
}
const response = await fetch(new URL('/v1/hosts/online', origin), {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  body: JSON.stringify({ host, onlineAt, requestId }),
});
let body = await response.json().catch(() => ({}));
let status = response.status;
// 回执文件丢失/轮换后用新 requestId 重试会拿到 host_online_conflict：
// 同一 host+onlineAt 已有回执时，先按精确查询找回服务器上的那一条；旧后端
// 没有 onlineAt 查询时再退回“该主机最新回执”比对。
if (status === 409) {
  const exact = new URL('/v1/hosts/online', origin);
  exact.searchParams.set('host', host);
  exact.searchParams.set('onlineAt', onlineAt);
  const exactResponse = await fetch(exact, {
    headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  let found = null;
  if (exactResponse?.ok)
    found = (await exactResponse.json().catch(() => ({}))).receipt ?? null;
  if (!found) {
    const latest = await fetch(new URL('/v1/hosts/online?host=' + encodeURIComponent(host), origin), {
      headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (latest?.ok) found = (await latest.json().catch(() => ({}))).receipt ?? null;
  }
  if (found && new Date(found.onlineAt).getTime() === new Date(onlineAt).getTime()) {
    body = { receipt: found, replayed: true, adopted: true };
    status = 200;
  }
}
// 本机请求键与服务器回执同时丢失时，用当前时刻再报一次；宁可多一条真实回执，
// 也不能让这次开机在服务器侧缺席。
if (status === 409) {
  const retryAt = new Date().toISOString();
  const retryId = randomUUID();
  const retry = await fetch(new URL('/v1/hosts/online', origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ host, onlineAt: retryAt, requestId: retryId }),
  });
  const retryBody = await retry.json().catch(() => ({}));
  if (retry.ok) {
    onlineAt = retryAt;
    writeFileSync(resolve(keyPath), JSON.stringify({ host, onlineAt: retryAt, requestId: retryId }, null, 2) + '\n', 'utf8');
    body = { ...retryBody, fallbackAt: retryAt };
    status = 200;
  } else {
    body = retryBody;
    status = retry.status;
  }
}
const receipt = { host, onlineAt, requestId, sentAt: Date.now(), status, ...body };
if (receiptPath) {
  mkdirSync(dirname(resolve(receiptPath)), { recursive: true });
  writeFileSync(resolve(receiptPath), JSON.stringify(receipt, null, 2) + '\n', 'utf8');
}
console.log(JSON.stringify({ host, onlineAt, status, replayed: body.replayed ?? null,
  adopted: body.adopted ?? null, receiptId: body.receipt?.id ?? null }));
if (status !== 200) process.exitCode = 1;
