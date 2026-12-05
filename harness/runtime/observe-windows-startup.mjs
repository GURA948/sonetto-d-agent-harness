import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const [planFile,...extra]=process.argv.slice(2);
if (!planFile || extra.length) throw Error('Use observe-windows-startup.mjs <plan.json>.');
const {origin,session,job,previousBoot,timeoutMs=30*60_000,expected}=JSON.parse(await readFile(planFile,'utf8'));
const endpoint=new URL(origin);
const id=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
if (endpoint.protocol!=='http:' || endpoint.hostname!=='127.0.0.1' ||
    !id.test(session) || !id.test(job) || !Number.isSafeInteger(previousBoot) || previousBoot<=0 ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs<=0 || (expected!==undefined && (typeof expected!=='string' || !expected)))
  throw Error('The plan needs a loopback origin, project session, queued desktop task, previous Windows boot and positive timeout.');

const output=planFile+'.observations.jsonl';
await writeFile(output,'',{flag:'wx',mode:0o600});
const started=Date.now();
const sessionPath='/v1/sessions/'+session+'/';
let observedBoot,lastError,lastPhase;

async function fetchView(name) {
  const response=await fetch(new URL(sessionPath+name,endpoint),{signal:AbortSignal.timeout(5000),redirect:'error'});
  if (!response.ok) throw Error(name+' returned HTTP '+response.status);
  return response.json();
}

async function record(phase,detail={}) {
  if (phase===lastPhase) return;
  const entry={at:Date.now(),phase,job,...detail};
  await appendFile(output,JSON.stringify(entry)+'\n');
  console.log(JSON.stringify(entry));
  lastPhase=phase;
}

await record('waiting-for-new-boot',{previousBoot});
while (Date.now()-started<timeoutMs) {
  let control,workbench;
  try {
    [control,workbench]=await Promise.all([fetchView('project-control'),fetchView('workbench')]);
    lastError=undefined;
  } catch (error) {
    lastError=error.message;
    await delay(1000);
    continue;
  }
  const task=workbench.turns.find(row=>row.id===job);
  const boot=control.windowsBoot;
  if (!task || ['failed','cancelled','interrupted'].includes(task.status)) {
    await record('task-unavailable',{status:task?.status});
    break;
  }
  if (boot?.bootedAt>previousBoot) {
    if (boot.consoleLoggedIn!==false || !Number.isSafeInteger(boot.reportedAt) || boot.reportedAt<started) {
      await record('prelogin-not-observed',{boot});
      break;
    }
    if (observedBoot!==undefined && observedBoot!==boot.bootedAt) {
      await record('boot-changed',{boot});
      break;
    }
    if (observedBoot===undefined) {
      if (task.status!=='queued' || control.windowsDesktop.ready || boot.desktopReadyAt!==null) {
        await record('queued-before-login-not-observed',{boot,status:task.status});
        break;
      }
      observedBoot=boot.bootedAt;
      await record('waiting-for-sign-in',{boot,status:task.status});
    }
    if (boot.desktopFirstJob && boot.desktopFirstJob!==job) {
      await record('different-desktop-task-claimed',{boot});
      break;
    }
    if (boot.desktopReadyAt!==null) await record(boot.desktopFirstJob ? 'original-task-claimed' : 'desktop-ready',{boot});
    if (task.status==='completed') {
      const matchingResults=expected===undefined ? [] : task.activity.filter(event=>
        event.kind==='tool' && event.ended && !event.failed && event.output?.includes(expected));
      if (task.executionAssistant!=='Vertin' || boot.desktopFirstJob!==job ||
          !Number.isSafeInteger(boot.desktopReadyAt) || !Number.isSafeInteger(boot.desktopFirstClaimedAt) ||
          boot.desktopReadyAt<boot.reportedAt ||
          boot.desktopFirstClaimedAt<boot.desktopReadyAt ||
          (expected!==undefined && (matchingResults.length!==1 || !task.final?.includes(expected)))) {
        await record('completion-unverified',{boot,executionAssistant:task.executionAssistant});
        break;
      }
      await record('completed',{boot,executionAssistant:task.executionAssistant});
      process.exit(0);
    }
  }
  await delay(1000);
}
if (Date.now()-started>=timeoutMs) await record('timed-out',{lastError});
process.exitCode=1;
