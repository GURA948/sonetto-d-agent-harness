import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ApprovalNotifications } from '../dist/approval-notifications.js';
import { ConversationService } from '../dist/conversation.js';
import { DeliveryWorker } from '../dist/delivery.js';
import { DevelopmentService } from '../dist/development.js';
import { DshHost } from '../dist/dsh-host.js';
import { FileService } from '../dist/files.js';
import { HOUYUTING } from '../dist/fixtures/houyuting.js';
import { HmsApprovalPush } from '../dist/hms-approval-push.js';
import { createLogger } from '../dist/logger.js';
import { MockDevelopmentExecutor } from '../dist/mock-development-executor.js';
import { PortabilityService } from '../dist/portability.js';
import { makeArchive, verifyArchive } from '../dist/safe-archive.js';
import { startServer } from '../dist/server.js';
import { StateStore } from '../dist/state.js';
import { fixture, stdioAllowed, until } from './helpers.mjs';

test('opt-in approval notifications carry only opaque IDs to a local channel and resolve the original approval over HTTP', { timeout: 90000 }, async (t) => {
  if (!await stdioAllowed(t)) return;
  let time = Date.now();
  const now = () => time;
  const { config, store: initial, cleanup } = await fixture(t, { MUSE_PORT: '0', MUSE_WEATHER_PROVIDER: 'unavailable' }, now);
  let store = initial, host, chat, tasks, pairing, worker, server, origin;
  const signalsSeen = new Map(), attempts = [], accepted = new Map();
  let loseFirstReply, rejectAll, pauseDevice, markPaused, resumeSend, hms;
  const channel = {
    async send(deviceId, payload, transport) {
      if (hms) return hms.send(deviceId, payload, transport);
      const { expiresAt, signal } = transport;
      assert.deepEqual(Object.keys(payload).sort(), ['body', 'deliveryId', 'title']);
      assert.deepEqual({ title: payload.title, body: payload.body }, { title: 'Sonetto', body: '有一项操作需要你决定。' });
      assert.ok(expiresAt > now(), 'provider gets no expired request');
      attempts.push({ deviceId, payload, expiresAt });
      signalsSeen.set(payload.deliveryId, signal);
      if (deviceId === rejectAll) throw new Error('transient fake provider failure');
      if (deviceId === pauseDevice) {
        markPaused();
        await new Promise((resolve) => { resumeSend = resolve; });
      }
      signal.throwIfAborted();
      // A real provider adapter must deduplicate a retry after an ambiguous acceptance.
      if (!accepted.has(payload.deliveryId)) accepted.set(payload.deliveryId, payload);
      if (deviceId === loseFirstReply) {
        loseFirstReply = undefined;
        throw new Error('fake provider accepted then lost the response');
      }
      return { status: 'accepted' };
    },
  };
  async function start() {
    store.recover();
    tasks = new DevelopmentService(store, config, [new MockDevelopmentExecutor(store, now, 500)], [], now);
    pairing = new ApprovalNotifications(store, now);
    worker = new DeliveryWorker(store.delivery, undefined, now, channel);
    host = new DshHost(config);
    chat = new ConversationService(store, host, createLogger([], () => {}));
    await host.start();
    server = await startServer(config, chat, undefined, undefined, undefined, undefined, worker, undefined, undefined, tasks);
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  async function close() {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server = undefined;
    await worker?.close();
    await tasks?.close();
    await chat?.close();
  }
  cleanup(async () => { resumeSend?.(); await close(); if (store !== initial) store.close(); });
  async function request(path, { body, bearer } = {}) {
    const headers = bearer ? { Authorization: `Bearer ${bearer}` } : {};
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin });
    const r = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() };
  }
  const notices = (sample) => store.db.prepare(`SELECT o.* FROM delivery_outbox o JOIN delivery_messages m ON o.messageId=m.id
    WHERE m.kind='approval_notification' AND m.stableKey=? ORDER BY o.rowid`)
    .all(`approval:${sample.approval.id}:${sample.approval.version}`);
  const noticePath = (id) => `/v1/device/approval-notifications/${id}`;
  const decision = (sample, action) => request(`/v1/approvals/${sample.approval.id}`,
    { body: { sessionId: sample.sessionId, version: sample.approval.version, decision: action } });
  async function prepare(count = 1, failEnqueue = false) {
    const session = await request('/v1/sessions', { body: { kind: 'side', title: '候雨亭审批通知演练' } });
    assert.equal(session.status, 201);
    const devices = Array.from({ length: count }, () => pairing.provision(session.body.id, 'opt_in'));
    const posted = await request(`/v1/sessions/${session.body.id}/messages`, { body: { message: '/dev start houyuting' } });
    assert.equal(posted.status, 202);
    const path = `/v1/turns/${posted.body.id}`;
    await until(async () => { const { body } = await request(path); return body.status === 'completed' && body.sample; }, 15000);
    await tasks.tick();
    time += 1000;
    if (failEnqueue) store.db.exec(`CREATE TEMP TRIGGER blocked_approval_notice BEFORE INSERT ON delivery_outbox
      WHEN EXISTS (SELECT 1 FROM delivery_messages WHERE id=NEW.messageId AND kind='approval_notification')
      BEGIN SELECT RAISE(ABORT,'synthetic outbox failure'); END`);
    await tasks.tick();
    if (failEnqueue) {
      assert.equal((await request(path)).body.sample.approval, null);
      assert.equal(store.db.prepare('SELECT count(*) n FROM approvals WHERE sessionId=?').get(session.body.id).n, 0);
      assert.equal(store.db.prepare('SELECT count(*) n FROM delivery_messages WHERE sessionId=?').get(session.body.id).n, 0);
      store.db.exec('DROP TRIGGER blocked_approval_notice');
      await tasks.tick();
    }
    const { body: { sample } } = await request(path);
    assert.equal(sample.approval.canApprove, true);
    return { sample, devices };
  }

  await start();
  assert.equal((await request('/v1/device/approval-notifications', { body: { decision: 'opt_in' } })).status, 404);
  assert.equal(notices((await prepare(0)).sample).length, 0);
  const { sample, devices: [phone, tablet] } = await prepare(2, true);
  const remote = pairing.provision(store.createSession().id, 'opt_in');
  assert.equal(notices(sample).length, 2);
  const [first, second] = notices(sample);
  assert.equal(store.delivery.message(first.messageId).approvalNotification.expiresAt, sample.approval.expiresAt);
  assert.equal(sample.approval.expiresAt - now(), HOUYUTING.approval.expiresAfterSimulatedSeconds * 1000);
  assert.deepEqual(new Set([first.deviceId, second.deviceId]), new Set([phone.deviceId, tablet.deviceId]));
  assert.notEqual(first.id, second.id);
  await tasks.tick();
  assert.deepEqual(notices(sample).map((row) => row.id), [first.id, second.id]);
  const withoutProvider = new DeliveryWorker(store.delivery, undefined, now);
  await withoutProvider.tick();
  await withoutProvider.close();
  assert.equal(notices(sample).every((row) => row.attempts === 0), true);
  const forPhone = notices(sample).find((row) => row.deviceId === phone.deviceId);
  loseFirstReply = phone.deviceId;
  await worker.tick();
  assert.equal(store.delivery.record(forPhone.id).status, 'pending');
  assert.equal(accepted.has(forPhone.id), true);
  // The server controller can restart between ambiguous acceptance and the bounded retry.
  await close();
  initial.close();
  store = new StateStore(config.dataDir, now);
  await start();
  time += 1000;
  await worker.tick();
  assert.deepEqual(attempts.filter((entry) => entry.deviceId === phone.deviceId).map(({ payload, expiresAt }) => [payload.deliveryId, expiresAt]),
    [[forPhone.id, sample.approval.expiresAt], [forPhone.id, sample.approval.expiresAt]]);
  assert.equal(accepted.size, 2);
  assert.equal(notices(sample).every((row) => row.status === 'accepted'), true);
  const beforeSettle = attempts.length;
  time += 35_000;
  await worker.tick();
  assert.equal(attempts.length, beforeSettle, 'a known accepted notice is not sent again');
  const locator = await request(noticePath(forPhone.id), { bearer: phone.bearer });
  assert.equal(locator.status, 200);
  assert.equal(locator.body.approvalId, sample.approval.id);
  assert.equal(locator.body.approvalVersion, sample.approval.version);
  const deepLink = new URL(locator.body.href, origin);
  assert.equal(deepLink.pathname, `/approvals/${sample.approval.id}`);
  assert.equal(deepLink.searchParams.get('sessionId'), sample.sessionId);
  assert.equal(deepLink.searchParams.get('sourceTurnId'), sample.sourceTurnId);
  assert.equal(locator.body.canApprove, true);
  const originalPath = join(config.dataDir, 'files', sample.artifact.version);
  const originalBytes = Buffer.from(HOUYUTING.artifact.original);
  const damagedBytes = Buffer.from(originalBytes);
  damagedBytes[0] ^= 1;
  writeFileSync(originalPath, damagedBytes);
  try {
    const unusable = await request(noticePath(forPhone.id), { bearer: phone.bearer });
    assert.equal(unusable.status, 200);
    assert.deepEqual(unusable.body, { ...locator.body, canApprove: false });
  } finally { writeFileSync(originalPath, originalBytes); }
  assert.equal((await request(noticePath(forPhone.id))).status, 404);
  assert.equal((await request(noticePath(forPhone.id), { bearer: tablet.bearer })).status, 404);
  assert.equal((await request(noticePath(forPhone.id), { bearer: remote.bearer })).status, 404);
  assert.equal((await request(`/v1/deliveries/${forPhone.id}?sessionId=${sample.sessionId}`)).status, 404);
  assert.ok(!(await request('/v1/deliveries')).body.deliveries.some(({ id }) => id === forPhone.id));
  assert.equal((await decision(sample, 'approve')).body.receipt.approvalId, sample.approval.id);
  const openedAfterAction = await request(noticePath(forPhone.id), { bearer: phone.bearer });
  assert.equal(openedAfterAction.body.href, locator.body.href);
  assert.equal(openedAfterAction.body.operationStatus, 'succeeded');
  assert.equal(openedAfterAction.body.canApprove, false);

  const denied = await prepare();
  assert.equal((await decision(denied.sample, 'deny')).body.operation.status, 'denied');
  const beforeDenial = attempts.length;
  await worker.tick();
  assert.equal(notices(denied.sample)[0].status, 'cancelled');
  assert.equal(attempts.length, beforeDenial);

  const expiredBeforeSend = await prepare();
  time = expiredBeforeSend.sample.approval.expiresAt;
  await worker.tick();
  assert.equal(notices(expiredBeforeSend.sample)[0].status, 'expired');
  assert.equal(attempts.length, beforeDenial);

  const beforeExpiry = await prepare();
  await worker.tick();
  const expirationId = notices(beforeExpiry.sample)[0].id;
  time = beforeExpiry.sample.approval.expiresAt;
  const expired = await request(noticePath(expirationId), { bearer: beforeExpiry.devices[0].bearer });
  assert.equal(expired.body.approvalStatus, 'expired');
  assert.equal(expired.body.operationStatus, 'expired');
  assert.equal(expired.body.canApprove, false);

  // Use the real vendor channel with synthetic responses. No external account or phone participates.
  const push = await prepare(2);
  const hmsSettings = {
    clientId: '123456789', clientSecret: 'synthetic-hms-client-secret', pushToken: 'synthetic-hms-device-token',
  };
  const pushPackets = [];
  const oauth = () => Response.json({ access_token: 'synthetic-hms-oauth', expires_in: 3600, token_type: 'Bearer' });
  hms = new HmsApprovalPush({ ...hmsSettings, installationId: push.devices[0].deviceId }, async (url, init) => {
    if (new URL(url).hostname === 'oauth-login.cloud.huawei.com') return oauth();
    pushPackets.push(JSON.parse(init.body));
    if (pushPackets.length === 1) throw new TypeError('synthetic reply lost');
    return Response.json({ code: '80000000', requestId: 'synthetic-accepted' });
  }, now);
  const [hmsNotice, otherNotice] = notices(push.sample);
  await worker.tick();
  assert.equal(store.delivery.record(hmsNotice.id).status, 'pending');
  assert.equal(store.delivery.record(otherNotice.id).status, 'cancelled');
  time += 1000;
  await worker.tick();
  assert.equal(store.delivery.record(hmsNotice.id).status, 'accepted');
  assert.deepEqual(pushPackets.map(({ message }) => message.android.notification.tag), [hmsNotice.id, hmsNotice.id]);
  assert.deepEqual(pushPackets.map(({ message }) => message.token), [[hmsSettings.pushToken], [hmsSettings.pushToken]]);
  assert.equal(Number.parseInt(pushPackets[0].message.android.ttl) - Number.parseInt(pushPackets[1].message.android.ttl), 1);
  assert.equal((await request(noticePath(hmsNotice.id), { bearer: push.devices[0].bearer })).body.approvalId, push.sample.approval.id);
  assert.equal((await request(noticePath(hmsNotice.id), { bearer: push.devices[1].bearer })).status, 404);
  time += 1000;
  await worker.tick();
  assert.equal(pushPackets.length, 2);

  const damagedBeforeClaim = await prepare();
  const priorCalls = attempts.length;
  assert.equal(damagedBeforeClaim.sample.artifact.version, sample.artifact.version);
  hms = undefined;
  writeFileSync(originalPath, damagedBytes);
  try {
    await worker.tick();
    const [cancelled] = notices(damagedBeforeClaim.sample);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.attempts, 0);
    assert.equal(attempts.length, priorCalls);
  } finally { writeFileSync(originalPath, originalBytes); }

  for (const closeDuringOAuth of ['deny', 'opt_out', 'expire', 'damage']) {
    const beforeAuth = await prepare();
    const authenticating = new Promise((resolve) => { markPaused = resolve; });
    let actualPush = 0;
    hms = new HmsApprovalPush({ ...hmsSettings, installationId: beforeAuth.devices[0].deviceId }, async (url) => {
      if (new URL(url).hostname !== 'oauth-login.cloud.huawei.com') {
        actualPush++;
        return Response.json({ code: '80000000' });
      }
      markPaused();
      await new Promise((resolve) => { resumeSend = resolve; });
      return oauth();
    }, now);
    const run = worker.tick();
    await authenticating;
    if (closeDuringOAuth === 'deny') assert.equal((await decision(beforeAuth.sample, 'deny')).status, 200);
    else if (closeDuringOAuth === 'opt_out') pairing.optOut(beforeAuth.devices[0].deviceId);
    else if (closeDuringOAuth === 'expire') time = beforeAuth.sample.approval.expiresAt;
    else writeFileSync(originalPath, damagedBytes);
    try {
      resumeSend();
      await run;
    } finally {
      if (closeDuringOAuth === 'damage') writeFileSync(originalPath, originalBytes);
    }
    assert.equal(actualPush, 0, 'a change while awaiting OAuth must stop the provider push');
    assert.equal(notices(beforeAuth.sample)[0].status, closeDuringOAuth === 'expire' ? 'expired' : 'cancelled');
  }
  t.diagnostic('HMS replay used one stable tag and a shorter TTL. Denial, device opt-out, expiry and original damage during OAuth sent zero push requests.');
  hms = undefined;

  const withdrawn = await prepare();
  const waiting = new Promise((resolve) => { markPaused = resolve; });
  pauseDevice = withdrawn.devices[0].deviceId;
  const active = worker.tick();
  await waiting;
  const lateId = notices(withdrawn.sample)[0].id;
  pairing.optOut(pauseDevice);
  resumeSend();
  await active;
  pauseDevice = undefined;
  assert.equal(store.delivery.record(lateId).status, 'cancelled');
  assert.equal((await request(noticePath(lateId), { bearer: withdrawn.devices[0].bearer })).status, 404);

  const abandoned = await prepare();
  rejectAll = abandoned.devices[0].deviceId;
  for (const delay of [0, 1000, 2000, 10_000]) { time += delay; await worker.tick(); }
  const final = notices(abandoned.sample)[0];
  assert.equal(final.status, 'cancelled');
  assert.equal(final.attempts, 3);
  assert.ok(attempts.filter(({ deviceId }) => deviceId === rejectAll).every(({ payload }) => payload.deliveryId === final.id));

  const revoked = await prepare(2);
  pairing.optOut(revoked.devices[1].deviceId);
  await worker.tick();
  const acceptedNotice = notices(revoked.sample).find(({ status }) => status === 'accepted');
  assert.ok(acceptedNotice);
  const pending = await prepare();
  const grants = (await request('/v1/permissions')).body.permissions;
  const grant = grants.find(({ scope }) => scope === 'development:local');
  assert.equal((await request('/v1/permissions/development:local', { body: { version: grant.version, decision: 'revoke' } })).status, 200);
  await worker.tick();
  assert.equal(notices(pending.sample)[0].status, 'cancelled');
  const stale = await request(noticePath(acceptedNotice.id), { bearer: revoked.devices[0].bearer });
  assert.equal(stale.body.approvalStatus, 'cancelled');
  assert.equal(stale.body.canApprove, false);

  const portability = new PortabilityService(store, config, new FileService(store, tasks, now), now);
  const archive = portability.backup(), { bytes } = portability.download(archive.id, archive.version);
  const contents = verifyArchive(bytes, 'backup').files;
  const parsed = JSON.parse(contents['data/state.json'].toString('utf8')), archived = parsed.tables;
  assert.deepEqual(archived.approval_installations, []);
  assert.ok(!archived.delivery_messages.some(({ kind }) => kind === 'approval_notification'));
  assert.ok(!archived.delivery_outbox.some(({ id }) => id === acceptedNotice.id));
  assert.ok(!archived.delivery_attempts.some(({ deliveryId }) => deliveryId === acceptedNotice.id));
  assert.equal(contents['data/state.json'].includes(revoked.devices[0].bearer), false);
  assert.ok(!contents['data/state.json'].includes(hmsSettings.clientSecret));
  assert.ok(!contents['data/state.json'].includes(hmsSettings.pushToken));
  delete contents['manifest.json'];
  const restoreArchive = () => {
    contents['data/state.json'] = Buffer.from(JSON.stringify(parsed));
    return portability.restore({ archiveBase64: makeArchive('backup', contents, {}, now()).toString('base64'), decision: 'restore_isolated' });
  };
  archived.approval_installations = [{ id: 'forged' }];
  assert.throws(restoreArchive, /backup_data_invalid/);
  delete archived.approval_installations;
  const recovered = restoreArchive();
  const copy = new StateStore(join(config.dataDir, recovered.directory), now);
  try {
    assert.equal(copy.db.prepare('SELECT count(*) AS n FROM approval_installations').get().n, 0);
    assert.equal(copy.db.prepare("SELECT count(*) AS n FROM delivery_messages WHERE kind='approval_notification'").get().n, 0);
    assert.throws(() => new ApprovalNotifications(copy, now).read(forPhone.id, `Bearer ${phone.bearer}`), /approval_notification_not_found/);
  } finally { copy.close(); }

  // A delivered notice's bearer does not get a projection after its original conversation is deleted.
  const deletion = (await request(`/v1/sessions/${sample.sessionId}/deletion`)).body;
  assert.equal((await request(`/v1/sessions/${sample.sessionId}/delete`, { body: { version: deletion.version, decision: 'delete_and_cancel' } })).status, 200);
  assert.equal((await request(noticePath(forPhone.id), { bearer: phone.bearer })).status, 404);
  assert.ok(signalsSeen.has(acceptedNotice.id));
});
