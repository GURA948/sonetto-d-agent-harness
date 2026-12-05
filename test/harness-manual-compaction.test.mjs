import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const entry = fileURLToPath(new URL('../harness/run.mjs', import.meta.url));
const model = 'fixture-local-compact';
const summary = 'SUMMARY_ONLY_RIVER_QUAY';
const kept = 'Retained tail answer.';
const contextVersion = 'a'.repeat(64);

test('explicit Vertin worker compact flushes the original SDK session and reopens it', { timeout: 45000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'harness-manual-compaction-'));
  const workspace = join(root, 'workspace');
  const nativeRoot = join(root, 'native');
  await mkdir(workspace);
  const exchanges = [];
  let holdSummary;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer local-test-key');
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      assert.equal(body.model, model);
      const text = JSON.stringify(body.messages);
      const compact = text.includes('You are now acting as a compaction engine');
      exchanges.push({ compact, text, messages:body.messages });
      if (compact && holdSummary) {
        holdSummary();
        return;
      }
      const frame = (delta, finish_reason) => 'data: '+JSON.stringify({
        id:'manual-compaction-fixture', object:'chat.completion.chunk', created:1, model,
        choices:[{index:0,delta,finish_reason}],
      })+'\n\n';
      const reply = compact ? summary : text.includes('OLD_SURFACE_ONLY') && text.includes('SECOND_SURFACE_ONLY') ? kept : 'Fixture answer.';
      res.writeHead(200, {'content-type':'text/event-stream'});
      res.end(frame({role:'assistant',content:reply},null)+frame({},'stop')+'data: [DONE]\n\n');
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive:true, force:true });
  });

  const session = randomUUID();
  function worker(job, previousJob, args, overrides = {}) {
    const parent = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'PATHEXT']
      .filter(key => process.env[key]).map(key => [key,process.env[key]]));
    const child = spawn(process.execPath,[entry,...args],{
      stdio:['ignore','pipe','pipe','ipc'], windowsHide:true,
      env:{...parent, HOME:root, TMPDIR:root, TEMP:root, TMP:root, DSH_TELEMETRY:'0',
        MUSE_LLM_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1',
        MUSE_LLM_API_KEY:'local-test-key', MUSE_LLM_MODEL:model, MUSE_HARNESS_SESSION_ROOT:nativeRoot,
        MUSE_HARNESS_SESSION_CLAIM:JSON.stringify({session,job,version:contextVersion,previousJob,
          requirePrevious:previousJob!==null,peerHistory:[],...overrides}),
      },
    });
    let stdout='', stderr='', portion='';
    child.stdout.setEncoding('utf8').on('data',chunk=>{
      stdout+=chunk;
      const lines=(portion+chunk).split('\n');
      portion=lines.pop();
      if (child.connected && lines.some(line=>JSON.parse(line).inputIdle)) child.send({sealed:true});
    });
    child.stderr.setEncoding('utf8').on('data',chunk=>{ stderr+=chunk; });
    t.after(()=>{ if (child.exitCode===null && child.signalCode===null) child.kill(); });
    const finished = Promise.all([once(child,'exit'),once(child.stdout,'end'),once(child.stderr,'end')])
      .then(([[code,signal]])=>({
        code, signal, stderr, rows:stdout.trim() ? stdout.trim().split('\n').map(line=>JSON.parse(line)) : [],
      }));
    return {child, finished};
  }
  async function ordinary(job, prior, text) {
    const outcome = await worker(job,prior,['Vertin',workspace,text,'--chat-events']).finished;
    assert.equal(outcome.code,0,outcome.stderr);
    assert.equal(outcome.rows.at(-1).status,'completed');
    return outcome.rows.find(row=>row.nativeSession).nativeSession;
  }

  const first = randomUUID(), previous = randomUUID();
  const passage = ' candidate lighthouse valley shoreline'.repeat(80);
  const original = await ordinary(first,null,'OLD_SURFACE_ONLY'+passage);
  assert.deepEqual(await ordinary(previous,first,'SECOND_SURFACE_ONLY'+passage),{id:original.id,resumed:true});
  assert.equal(exchanges.filter(exchange=>exchange.compact).length,0);
  const scope = createHash('sha256').update(JSON.stringify(['Vertin',await realpath(workspace),session])).digest('hex');
  const sessions = join(nativeRoot,scope,'dsh','sessions');
  const [bucket] = await readdir(sessions);
  const log = join(sessions,bucket,original.id,'session.v4.jsonl');
  const events = async () => (await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const originalEvents = await events();
  const manualArgs = ['--manual-compaction','Vertin',workspace];
  const action = randomUUID();
  const attempt = await worker(action,previous,manualArgs).finished;
  assert.equal(attempt.code,0,JSON.stringify({
    stderr:attempt.stderr,
    lifecycle:(await events()).slice(originalEvents.length).map(({type,seq})=>({type,seq})),
  }));
  const [{manualCompaction:receipt}] = attempt.rows;
  assert.equal(attempt.rows.length,1);
  assert.equal(receipt.outcome,'applied');
  assert.equal(receipt.commandId,action);
  assert.equal(receipt.sessionId,original.id);
  const saved = await events();
  assert.deepEqual(saved.slice(0,originalEvents.length),originalEvents);
  const delta = saved.slice(originalEvents.length);
  const find = type => delta.find(event=>event.type===type);
  assert.equal(find('command/run').data.commandId,receipt.sdkCommandId);
  assert.equal(find('command/done').data.sourceEventSeq,receipt.summarySeq);
  assert.equal(find('compaction/start').data.turn,null);
  assert.deepEqual(find('compaction/summary').data.summary,[{type:'text',text:summary}]);
  assert.equal(find('compaction/end').data.sourceCommandId,receipt.sdkCommandId);
  assert.equal(find('user/message').data.source.kind,'compact-checkpoint');
  assert.equal(find('user/message').surfaceOp.op,'replace');
  assert.equal(delta.filter(event=>event.type==='user/message').length,1);
  assert.equal(find('turn/start'),undefined);
  assert.equal(exchanges.filter(exchange=>exchange.compact).length,1);
  assert.ok(exchanges.at(-1).messages.every(({content})=>content!=='/compact'));

  const repeat = await worker(action,previous,manualArgs).finished;
  assert.equal(repeat.code,0,repeat.stderr);
  assert.deepEqual(repeat.rows,[{manualCompaction:receipt}]);
  assert.deepEqual(await events(),saved);
  assert.equal(exchanges.filter(exchange=>exchange.compact).length,1);
  assert.ok((await worker(action,first,manualArgs).finished).code);
  assert.ok((await worker(randomUUID(),randomUUID(),manualArgs).finished).code);
  assert.ok((await worker(randomUUID(),previous,['--manual-compaction','Sonetto',workspace]).finished).code);
  assert.equal(exchanges.length,3);

  const next = randomUUID();
  assert.deepEqual(await ordinary(next,previous,'NEXT_ORDINARY_TURN'),{id:original.id,resumed:true});
  assert.match(exchanges.at(-1).text,new RegExp(summary));
  assert.match(exchanges.at(-1).text,/Retained tail answer/);
  assert.doesNotMatch(exchanges.at(-1).text,/OLD_SURFACE_ONLY|SECOND_SURFACE_ONLY/);
  assert.ok(exchanges.at(-1).messages.every(({content})=>content!=='/compact'));
  assert.equal((await readdir(dirname(log))).filter(name=>name==='session.v4.jsonl').length,1);
  assert.equal((await readdir(sessions)).length,1);

  const interrupted = randomUUID();
  const entered = Promise.withResolvers();
  holdSummary = entered.resolve;
  const pending = worker(interrupted,next,manualArgs);
  await Promise.race([entered.promise,pending.finished.then(result=>{ throw Error(result.stderr || 'SDK summary did not start'); })]);
  if (process.platform==='win32') pending.child.disconnect();
  else pending.child.kill('SIGTERM');
  const lost = await pending.finished;
  assert.ok(lost.code || lost.signal);
  assert.deepEqual(lost.rows,[]);
  const unconfirmed = await worker(interrupted,next,manualArgs).finished;
  assert.ok(unconfirmed.code);
  assert.match(unconfirmed.stderr,/original manual compaction outcome is unknown/);
  assert.deepEqual(unconfirmed.rows,[]);
  assert.equal(exchanges.filter(exchange=>exchange.compact).length,2);
});
