import assert from 'node:assert/strict';
import test from 'node:test';
import { CommandService } from '../dist/command-service.js';
import { activeTurn, fakeExecutor, fixture, request } from './helpers.mjs';
import { portabilityFixture } from './p4a-helpers.mjs';

test('permission writes require exact decisions and malformed values leave an existing approval untouched', async (t) => {
  const { api, store } = await portabilityFixture(t);
  const { session } = activeTurn(store);
  const scope = 'command:workspace';
  const before = store.permissions.get(scope);
  const approval = store.ask(store.createOperation(session.id, 'synthetic-decision', 'restricted').id, 60_000);
  const path = `/v1/permissions/${scope}`;
  const write = (decision, version = before.version) => request(api, 'POST', path, { version, decision });

  for (const decision of [['grant'], ['revoke'], 'GRANT', ' revoke ', 1, null]) {
    const response = await write(decision);
    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'explicit_permission_decision_required');
  }
  assert.deepEqual(store.permissions.get(scope), before);
  assert.deepEqual(store.permissions.audit(), []);
  assert.deepEqual({ ...store.approval(approval.id) }, approval);

  const revoked = await write('revoke');
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.granted, 0);
  assert.notEqual(revoked.body.version, before.version);
  assert.equal(store.approval(approval.id).status, 'cancelled');
  assert.equal((await write('grant')).body.error, 'permission_stale');
  assert.equal((await write(['grant'], revoked.body.version)).status, 409);
  const granted = await write('grant', revoked.body.version);
  assert.equal(granted.status, 200);
  assert.equal(granted.body.granted, 1);
  assert.equal(store.approval(approval.id).status, 'cancelled');
  assert.deepEqual(store.permissions.audit().map((row) => row.action), ['grant', 'revoke']);
});

test('revoked scope refuses legacy binding and blocks even an ordinary command admitted after revocation', async (t) => {
  const { config, store } = await fixture(t);
  assert.equal(store.permissions.check('command', 'legacy-cross-machine', 'cross_machine:demo'), false);
  const scope = 'command:workspace';
  store.permissions.change(scope, { version: store.permissions.get(scope).version, decision: 'revoke' });
  assert.equal(store.permissions.check('command', 'preexisting', scope), false);
  assert.throws(() => store.permissions.bind('command', 'new', scope), { code: 'permission_revoked' });

  const { session, turn } = activeTurn(store);
  store.permissions.assertTurn(turn.id);
  const executor = fakeExecutor(), commands = new CommandService(config, store, executor);
  const result = await commands.execute({ command: 'pwd' }, session.id, 'synthetic-read', new AbortController().signal,
    () => assert.fail('a revoked scope must not reach approval'));
  assert.equal(result.status, 'blocked');
  assert.equal(executor.calls.length, 0);
  assert.equal(store.operations(turn.id)[0].status, 'blocked');
});
