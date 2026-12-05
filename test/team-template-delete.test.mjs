import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { startServer } from '../dist/server.js';
import { startService } from '../dist/service-lifecycle.js';
import { fixture } from './helpers.mjs';

test('paired template and role deletion hides the items, rejects unknown ids and keeps created project copies', async t => {
  const { config, store, cleanup } = await fixture(t);
  const owner = 'o'.repeat(43), adapterToken = 'a'.repeat(64);
  const project = 'Existing project';
  const tokenFile = join(config.dataDir, 'adapter-token');
  await writeFile(tokenFile, adapterToken);
  const roles = [
    { key:'reviewer', code:'dev-reviewer', name:'Reviewer', purpose:'Check SHA', instructions:'Review the SHA',
      toolTemplate:'review', modelStrategy:'inherit', model:null, reasoningLevel:null },
    { key:'helper', code:'dev-helper', name:'Helper', purpose:'Assist', instructions:'Assist the developer',
      toolTemplate:'readonly', modelStrategy:'inherit', model:null, reasoningLevel:null },
  ];
  const dev = { id:'dev', version:'template-v1', builtin:false, roles };
  const builtin = { id:'video', version:'video-v1', builtin:true, roles:[
    { ...roles[0], code:'video-reviewer' },{ ...roles[0], key:'custom-reviewer', code:'custom-reviewer' },
    { ...roles[0], key:'legacy-catalog-key', code:'catalog-reviewer', preset:true },
  ] };
  const existing = { roles:[{ slug:'existing-reviewer', name:'Original', description:'Check SHA',
    mode:'review', model:'', version:'original-version', agentId:randomUUID() }] };
  const requests = [];
  let roleDeleteUnavailable = true;
  const adapter = createServer(async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type':'application/json' });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };
    if (req.headers.authorization !== 'Bearer ' + adapterToken) return reply(401, { error:'unauthorized' });
    const content = Buffer.concat(await Array.fromAsync(req));
    const data = content.length ? JSON.parse(content) : undefined;
    requests.push({ method:req.method, path:req.url, data });
    if (req.url === '/v1/team/templates' && req.method === 'GET') return reply(200, { templates:[dev,builtin] });
    if (req.url === '/v1/team/templates/video' && req.method === 'GET') return reply(200,builtin);
    if (req.url === '/v1/team/templates/video/roles' && req.method === 'POST') {
      const added = { ...roles[0], key:data.code, code:data.code, name:data.name };
      builtin.roles.push(added);
      return reply(201, added);
    }
    if (req.url === '/v1/team/templates/video/roles/new-reviewer' && req.method === 'PUT') return reply(200,builtin);
    if (req.url === '/v1/team/templates/video/roles/custom-reviewer' && req.method === 'DELETE') {
      builtin.roles = builtin.roles.filter(role=>role.code!=='custom-reviewer');
      return reply(200,{deleted:true,templateId:'video',code:'custom-reviewer'});
    }
    if (req.url === '/v1/team/templates/dev' && req.method === 'GET') return reply(200, dev);
    if (req.method === 'DELETE' && ['/v1/team/templates/dev', '/v1/team/templates/dev/roles/dev-reviewer'].includes(req.url)) {
      if (req.url.endsWith('/dev-reviewer') && roleDeleteUnavailable) {
        roleDeleteUnavailable = false;
        return reply(503, { error:'operation_incomplete' });
      }
      res.writeHead(501, { 'content-type':'text/html' });
      return res.end('<p>Unsupported method (DELETE)</p>');
    }
    if (req.url.endsWith('/roles')) return reply(200, existing);
    if (req.url.endsWith('/role-settings')) return reply(200, { roles:existing.roles, projection:existing });
    if (req.url === '/v1/projects/Templated%20project' && req.method === 'PUT') {
      const { templateRoles, ...binding } = data;
      return reply(200, { sonetto:{ projectId:'Templated project', ...binding } });
    }
    return reply(404, { error:'not_found' });
  });
  await new Promise(resolve => adapter.listen(0, '127.0.0.1', resolve));
  cleanup(() => new Promise(resolve => adapter.close(resolve)));
  const env = { MUSE_HARNESS_PROJECT:project, MUSE_HARNESS_VERTIN_TOKEN:randomUUID(), MUSE_HARNESS_SONETTO_TOKEN:randomUUID(),
    MUSE_PAPERCLIP_ADAPTER_URL:'http://127.0.0.1:' + adapter.address().port, MUSE_PAPERCLIP_TOKEN_FILE:tokenFile };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  cleanup(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const projectChat = ProjectHarnessChat.configured(store, env);
  const { sessions } = projectChat.ensureProject(project);
  const chat = new ConversationService(store, { close:async()=>{}, run:()=>{ throw Error('unused'); } }, createLogger());
  const server = await startService(async () => () => startServer({ ...config, port:0, pairingToken:owner }, chat));
  cleanup(() => server.stop());
  const base = 'http://127.0.0.1:' + server.server.address().port;
  const call = async (path, method = 'GET', data, token = owner) => {
    const response = await fetch(base + path, { method,
      headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json' },
      ...(data === undefined ? {} : { body:JSON.stringify(data) }) });
    const text = await response.text();
    return { status:response.status, body:text ? JSON.parse(text) : undefined };
  };
  const team = '/v1/sessions/' + sessions.Sonetto + '/workbench/team';

  // Freeze a project copy before the template is deleted.
  const worker = env.MUSE_HARNESS_VERTIN_TOKEN;
  assert.equal((await call('/v1/harness/projects', 'POST', { project:'Templated project', templateId:'dev' }, worker)).status, 200);
  const copied = store.db.prepare('SELECT snapshot FROM harness_product_team_seed WHERE project=?').get('Templated project');
  assert.equal(JSON.parse(String(copied.snapshot)).roles.length, 2);
  assert.ok(JSON.parse(String(copied.snapshot)).roles.every(role=>!Object.hasOwn(role,'preset')));
  const templates = (await call(team + '/templates')).body.templates;
  assert.deepEqual(templates.flatMap(template=>template.roles.map(role=>[role.code,role.preset])),
    [['dev-reviewer',false],['dev-helper',false],['video-reviewer',true],['custom-reviewer',false],['catalog-reviewer',true]]);
  const before = [await call(team + '/roles'), await call(team + '/role-settings')];
  assert.equal((await call(team + '/templates/dev', 'POST', { requestId:randomUUID(), code:'unexpected-role' })).status, 404);
  for (const path of ['/templates/video','/templates/video/roles/video-reviewer','/templates/video/roles/catalog-reviewer'])
    assert.deepEqual(await call(team+path,'DELETE'),{status:409,body:{error:'builtin_protected'}});
  assert.deepEqual(await call(team+'/templates/video/roles/custom-reviewer','DELETE'),
    {status:200,body:{deleted:true,templateId:'video',code:'custom-reviewer'}});
  assert.equal(store.db.prepare('SELECT count(*) AS count FROM harness_product_team_role_deletions').get().count,0);

  assert.equal((await call(team + '/templates/dev/roles/dev-reviewer', 'DELETE', undefined, 'bad')).status, 401);
  assert.equal((await call(team + '/templates/dev/roles/dev-reviewer', 'DELETE', undefined, '')).status, 401);
  assert.equal((await call(team + '/templates/dev/roles/dev-reviewer', 'DELETE')).status, 503);
  assert.equal((await call(team + '/templates')).body.templates[0].roles.length, 2);

  assert.deepEqual(await call(team + '/templates/dev/roles/dev-reviewer', 'DELETE'),
    { status:200, body:{ deleted:true, templateId:'dev', code:'dev-reviewer' } });
  assert.deepEqual(await call(team + '/templates/dev/roles/dev-reviewer', 'DELETE'),
    { status:404, body:{ error:'team_role_not_found' } });
  assert.equal((await call(team + '/templates/dev/roles/missing-role', 'DELETE')).body.error, 'team_role_not_found');
  let listed = (await call(team + '/templates')).body.templates;
  assert.deepEqual(listed.map(template => [template.id, template.roles.map(role => role.code)]),
    [['dev', ['dev-helper']],['video',['video-reviewer','catalog-reviewer']]]);
  assert.deepEqual([await call(team + '/roles'), await call(team + '/role-settings')], before);

  assert.equal((await call(team + '/templates/dev', 'DELETE', undefined, 'bad')).status, 401);
  assert.deepEqual(await call(team + '/templates/dev', 'DELETE'), { status:200, body:{ deleted:true, templateId:'dev' } });
  assert.deepEqual(await call(team + '/templates/dev', 'DELETE'), { status:404, body:{ error:'team_template_not_found' } });
  listed = (await call(team + '/templates')).body.templates;
  assert.deepEqual(listed.map(template=>template.id), ['video']);
  assert.equal((await call(team + '/templates/dev')).status, 404);
  assert.equal((await call('/v1/harness/projects', 'POST', { project:'Fresh project', templateId:'dev' }, worker)).body.error,
    'team_template_not_found');
  assert.equal(JSON.parse(String(store.db.prepare('SELECT snapshot FROM harness_product_team_seed WHERE project=?')
    .get('Templated project').snapshot)).roles.length, 2, 'the frozen project copy must survive template deletion');
  assert.ok(requests.some(row => row.method === 'DELETE' && row.path === '/v1/team/templates/dev'));
  assert.ok(requests.some(row => row.method === 'DELETE' && row.path === '/v1/team/templates/dev/roles/dev-reviewer'));
  assert.deepEqual([await call(team + '/roles'), await call(team + '/role-settings')], before);

  const created = await call(team + '/templates/video/roles', 'POST', {
    requestId:randomUUID(), code:'new-reviewer', name:'New reviewer', purpose:'Check SHA',
    instruction:'Review the SHA', toolTemplate:'review', model:'gateway-default',
  });
  assert.equal(created.status,201);
  assert.equal(created.body.preset,false);
  const edited = await call(team + '/templates/video/roles/new-reviewer','PUT',{
    expectedVersion:builtin.version, instructions:'Verify the SHA', modelStrategy:'inherit', model:null, reasoningLevel:null,
  });
  assert.equal(edited.status,200);
  assert.deepEqual(edited.body.roles.map(role=>role.preset),[true,true,false]);

});
