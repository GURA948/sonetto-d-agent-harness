import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../team-system/project-tools.mjs';

test('employee tool surface reads only its assigned Skill snapshot', async () => {
  function employee(config) {
    const registered = new Map();
    const tools = { register: tool => registered.set(tool.name, tool), guard: check => checkName = check };
    let checkName;
    apply({ inject: (_names, setup) => setup({ tools }) }, { workspace: '.', ...config });
    return { registered, allows: name => checkName({ name }) === undefined };
  }
  const developer = employee({ skills: { 'verify-result': 'Frozen v1', 'format-report': 'Format the report' } });
  assert.deepEqual(developer.registered.get('read_team_skill').parameters.properties.name.enum, ['verify-result', 'format-report']);
  assert.equal(developer.allows('read_team_skill'), true);
  assert.equal(developer.allows('project_write'), false);
  assert.equal(developer.allows('delegate_subagent'), false);
  const read = developer.registered.get('read_team_skill');
  assert.deepEqual(await read.execute({ name: 'verify-result' }), { result: 'Frozen v1' });
  await assert.rejects(read.execute({ name: 'unmounted' }), /not assigned/);
  const optedIn = employee({
    skills: { 'verify-result': 'Frozen user version' },
    defaultSkills: { 'verify-result': { body: 'Frozen shipped version' } },
  });
  const attached = optedIn.registered.get('read_team_skill');
  const shipped = optedIn.registered.get('project_skill');
  assert.deepEqual(await attached.execute({ name: 'verify-result' }), { result: 'Frozen user version' });
  assert.deepEqual(await shipped.execute({ id: 'verify-result' }), { result: 'Frozen shipped version' });
  assert.deepEqual(await shipped.execute({ id: 'verify-result' }), { result: 'This skill was already loaded in the current turn.' });
  await assert.rejects(shipped.execute({ id: 'unmounted' }), /unavailable/);
  assert.equal(developer.allows('project_skill'), false);

  const reviewer = employee({});
  assert.equal(reviewer.registered.has('read_team_skill'), false);
  assert.equal(reviewer.allows('read_team_skill'), false);
});
