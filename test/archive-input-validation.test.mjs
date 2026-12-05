import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { makeArchive, verifyArchive, readZip, hashBytes } from '../dist/safe-archive.js';
import { AppError } from '../dist/errors.js';
import { portabilityFixture } from './p4a-helpers.mjs';
import { request } from './helpers.mjs';

const controlled = (error) => error instanceof AppError && error.status === 400;
const packManifest = (manifest) => zipSync({ 'manifest.json': Buffer.from(JSON.stringify(manifest)), 'data.txt': Buffer.from('synthetic') });
const manifest = () => ({ format: 'muse-local', version: 1, kind: 'backup', createdAt: 1, details: {}, entries: [{ path: 'data.txt', size: 9, sha256: hashBytes('synthetic') }] });

test('archive validation: malformed manifest top-level values are controlled errors', () => {
  for (const value of [null, false, 5, 'text', [], { ...manifest(), details: [] }, { ...manifest(), details: 'text' }]) {
    assert.throws(() => verifyArchive(packManifest(value), 'backup'), controlled);
  }
});

test('archive validation: malformed entry paths, sizes and hashes are rejected without TypeError', () => {
  for (const entry of [null, [], false, { path: null }, { path: {} }, { path: 1 },
    { ...manifest().entries[0], size: -1 }, { ...manifest().entries[0], size: 9.5 },
    { ...manifest().entries[0], size: '9' }, { ...manifest().entries[0], sha256: null },
    { ...manifest().entries[0], sha256: 'not-a-hash' }]) {
    assert.throws(() => verifyArchive(packManifest({ ...manifest(), entries: [entry] }), 'backup'), controlled);
  }
  assert.equal(verifyArchive(packManifest(manifest()), 'backup').manifest.entries.length, 1);
});

test('restore HTTP: malformed snapshot shapes return 400 before staging and preserve live data', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  f.store.createTurn(session.id, 'synthetic retained content');
  const backup = f.portability.backup();
  const content = readZip(f.portability.download(backup.id, backup.version).bytes);
  delete content['manifest.json'];
  const original = JSON.parse(content['data/state.json']);
  const variants = [null, [], false, { ...original, tables: [] }, { ...original, tables: 'text' },
    { ...original, settings: [] }, { ...original, settings: 'text' },
    { ...original, withheld: [null] }, { ...original, withheld: [{}] },
    { ...original, workspaceFiles: [null] }, { ...original, workspaceFiles: [{ path: 'synthetic.txt', entry: {} }] }];
  for (const snapshot of variants) {
    const archive = makeArchive('backup', { ...content, 'data/state.json': Buffer.from(JSON.stringify(snapshot)) }, {}, f.now());
    const result = await request(f.api, 'POST', '/v1/restores', { archiveBase64: archive.toString('base64'), decision: 'restore_isolated' });
    assert.equal(result.status, 400, JSON.stringify(snapshot));
    assert.doesNotMatch(JSON.stringify(result.body), /TypeError|stack|Cannot read/);
    assert.equal(f.store.turns(session.id)[0].message, 'synthetic retained content');
    assert.equal(f.portability.receipts().length, 0);
    assert.equal(existsSync(join(f.config.dataDir, 'restore-tests')), false);
  }
  for (const value of [null, { ...manifest(), entries: [{ path: null }] }]) {
    const result = await request(f.api, 'POST', '/v1/restores', { archiveBase64: Buffer.from(packManifest(value)).toString('base64'), decision: 'restore_isolated' });
    assert.equal(result.status, 400);
    assert.equal(existsSync(join(f.config.dataDir, 'restore-tests')), false);
  }
});
