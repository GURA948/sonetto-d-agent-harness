import { initializeProjectDeliverySchema } from './project-harness-schema.js';
import { addCalendarDays, localCalendar } from './calendar.js';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const phoneKey = (job: string) => 'project:phone:'+job;
const requiredJobs = `SELECT value AS job FROM json_each(p.jobs)
  UNION SELECT child FROM harness_peer_jobs WHERE parent=p.source`;

export class ProjectDelivery {
  constructor(private readonly store: StateStore, private readonly timeZone: string, private readonly pushDevice?: string) {
    initializeProjectDeliverySchema(store.db);
  }
  private notice(stableKey: string, sourceTurnId: string, type: 'needsAction' | 'delivered', title: string, text: string) {
    const source = this.store.turn(sourceTurnId);
    this.store.delivery.enqueueProject({ kind:'project', stableKey, sessionId:source.sessionId, title,text,timeZone:this.timeZone,
      date:addCalendarDays(localCalendar(Date.now(),this.timeZone).date,7),expiryTime:'00:00',projectNotification:{type,sourceTurnId} },this.pushDevice);
  }
  approvedTeam(project: string, job: string, source: string, receipt: string, artifact: string, sha: string) {
    const text = this.store.life.protectedText(`已批准并交付 ${artifact}\nSHA ${sha}\n交付回执 ${receipt}`);
    // A project may deliver more than once from the same source turn when a
    // delivered generation is followed by another team task. Keep one latest
    // external-delivery pointer per job; every receipt remains in team history
    // and gets its own delivery message.
    this.store.db.prepare(`INSERT INTO harness_external_deliveries VALUES(?,?,?)
      ON CONFLICT(job) DO UPDATE SET source=excluded.source, receipt=excluded.receipt`).run(job,source,receipt);
    this.notice('project:team:'+receipt,source,'delivered',project+' · 项目交付',text);
    const mirror = this.store.db.prepare('SELECT mirror FROM harness_jobs WHERE id=?').get(job)?.mirror;
    this.store.db.prepare("UPDATE turns SET reply=substr(coalesce(reply,'')||?,-24000),updatedAt=? WHERE id IN (?,?)")
      .run('\n\n'+text,Date.now(),job,mirror??null);
  }
  plan(project: string, data: Record<string,unknown>, clean: (text: string) => string, canResume = false) {
    const {source,jobs,summary,afterTasks} = data;
    if (typeof source !== 'string' || !idPattern.test(source) || !Array.isArray(jobs) || jobs.length > 64 ||
        jobs.some(job => typeof job !== 'string' || !idPattern.test(job)) || typeof summary !== 'string' || !summary.trim() || summary.length>1200)
      throw new AppError('invalid_project_delivery');
    if (afterTasks!==undefined && (!canResume || typeof afterTasks!=='string' || !afterTasks.trim() ||
        afterTasks.length>1600 || afterTasks.includes('\0'))) throw new AppError('invalid_delivery_continuation');
    const required = [...new Set<string>([...jobs,source])].sort();
    const rows = this.store.db.prepare(`SELECT j.id FROM json_each(?) required JOIN harness_jobs j ON j.id=required.value
      JOIN turns t ON t.id=j.id JOIN sessions s ON s.id=t.sessionId WHERE j.project=? AND s.deletedAt IS NULL
      AND NOT EXISTS(SELECT 1 FROM turn_annotations d WHERE d.turnId=t.id AND d.deletedAt IS NOT NULL)`)
      .all(JSON.stringify(required),project);
    if (rows.length !== required.length) throw new AppError('invalid_project_delivery');
    const safe = clean(summary.trim());
    const instruction = typeof afterTasks==='string' ? clean(afterTasks.trim()) : null;
    const prior = this.store.db.prepare(`SELECT p.jobs,p.summary,c.instruction FROM harness_delivery_plans p
      LEFT JOIN harness_delivery_continuations c ON c.source=p.source WHERE p.source=?`).get(source);
    if (prior && (prior.jobs!==JSON.stringify(required) || prior.summary!==safe || prior.instruction!==instruction))
      throw new AppError('project_delivery_already_registered',409);
    if (!prior) {
      this.store.db.prepare('INSERT INTO harness_delivery_plans VALUES(?,?,?,?,NULL)').run(source,project,JSON.stringify(required),safe);
      if (instruction) this.store.db.prepare('INSERT INTO harness_delivery_continuations(source,instruction) VALUES(?,?)').run(source,instruction);
    }
    this.complete(project);
    return this.store.db.prepare('SELECT source,delivered FROM harness_delivery_plans WHERE source=?').get(source);
  }
  pendingContinuation(project: string, executor: string, affinity: string) {
    return this.store.db.prepare(`SELECT p.source,c.instruction,t.sessionId FROM harness_delivery_continuations c
      JOIN harness_delivery_plans p ON p.source=c.source JOIN turns t ON t.id=p.source JOIN sessions s ON s.id=t.sessionId
      JOIN harness_jobs job ON job.id=p.source JOIN harness_job_checkpoints workspace ON workspace.job=job.id
      LEFT JOIN harness_job_scheduling placement ON placement.job=job.id
      WHERE p.project=? AND c.turn IS NULL AND p.delivered IS NULL AND t.status='completed'
        AND s.archived=0 AND s.deletedAt IS NULL AND coalesce(placement.executor,job.assistant)=? AND workspace.affinity=?
        AND NOT EXISTS(SELECT 1 FROM turns live WHERE live.sessionId=t.sessionId AND live.status IN ('running','queued'))
        AND NOT EXISTS (SELECT 1 FROM (${requiredJobs}) required LEFT JOIN turns step ON step.id=required.job
          LEFT JOIN sessions owner ON owner.id=step.sessionId LEFT JOIN turn_annotations d ON d.turnId=step.id
          WHERE step.id IS NULL OR step.status IN ('queued','running') OR owner.deletedAt IS NOT NULL OR d.deletedAt IS NOT NULL)
      ORDER BY c.rowid LIMIT 1`).get(project,executor,affinity);
  }
  continuationResults(source: string) {
    return this.store.db.prepare(`WITH required AS (
        SELECT value AS job FROM harness_delivery_plans p,json_each(p.jobs) WHERE p.source=?
        UNION SELECT child FROM harness_peer_jobs WHERE parent=?
      ) SELECT t.id,t.status,coalesce(a.output,substr(t.reply,-750)) AS reply FROM required
      JOIN turns t ON t.id=required.job LEFT JOIN harness_activity a ON a.job=t.id AND a.id='final'
      WHERE t.id<>? ORDER BY t.status='completed',t.rowid LIMIT 8`)
      .all(source,source,source).map(row=>({...row,reply:String(row.reply??'').slice(0,750)}));
  }
  confirmContinuation(turn: string, summary: unknown, clean: (text: string) => string) {
    const continuation=this.store.db.prepare('SELECT source FROM harness_delivery_continuations WHERE turn=?').get(turn);
    if (!continuation || typeof summary!=='string'||!summary.trim()||summary.length>1200||summary.includes('\0'))
      throw new AppError('invalid_delivery_verification');
    const safe=clean(summary.trim());
    const existing=this.store.db.prepare('SELECT summary FROM harness_delivery_verifications WHERE turn=?').get(turn);
    if (existing && existing.summary!==safe) throw new AppError('delivery_verification_already_confirmed',409);
    this.store.db.prepare('INSERT OR IGNORE INTO harness_delivery_verifications VALUES(?,?)').run(turn,safe);
    return {source:continuation.source,verified:true};
  }
  complete(project: string) {
    const ready = this.store.db.prepare(`SELECT p.source,coalesce(verification.summary,p.summary) AS summary,p.jobs,j.mirror,c.turn AS continuation
      FROM harness_delivery_plans p
      JOIN turns origin ON origin.id=p.source JOIN sessions s ON s.id=origin.sessionId
      JOIN harness_jobs j ON j.id=p.source
      LEFT JOIN harness_delivery_continuations c ON c.source=p.source
      LEFT JOIN harness_delivery_verifications verification ON verification.turn=c.turn
      WHERE p.project=? AND p.delivered IS NULL AND s.deletedAt IS NULL
      AND (c.source IS NULL OR verification.turn IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM (${requiredJobs} UNION SELECT c.turn WHERE c.turn IS NOT NULL
        UNION SELECT child FROM harness_peer_jobs WHERE parent=c.turn) required LEFT JOIN turns t ON t.id=required.job
        LEFT JOIN sessions owner ON owner.id=t.sessionId LEFT JOIN turn_annotations d ON d.turnId=t.id
        WHERE t.id IS NULL OR t.status!='completed' OR owner.deletedAt IS NOT NULL OR d.deletedAt IS NOT NULL)`).all(project);
    for (const plan of ready) {
      const source = String(plan.source);
      const results=this.store.db.prepare(`SELECT coalesce(a.output,substr(t.reply,-360)) AS reply
        FROM (SELECT value AS job FROM json_each(?) UNION SELECT child FROM harness_peer_jobs WHERE parent=?
          UNION SELECT ? WHERE ? IS NOT NULL UNION SELECT child FROM harness_peer_jobs WHERE parent=?) required
        JOIN turns t ON t.id=required.job
        LEFT JOIN harness_activity a ON a.job=t.id AND a.id='final'
        ORDER BY t.id<>?,t.id<>?,t.rowid LIMIT 4`)
        .all(plan.jobs!,source,plan.continuation??null,plan.continuation??null,plan.continuation??null,plan.continuation??null,source);
      const outputs=results.filter(row=>typeof row.reply==='string'&&row.reply.trim())
        .map(row=>String(row.reply).trim().slice(0,360));
      const text=String(plan.summary)+(outputs.length?'\n\n已完成的任务回执\n'+outputs.join('\n\n'):'');
      this.notice('project:delivered:'+source,source,'delivered',project+' · 项目交付',text);
      this.store.db.prepare(`UPDATE turns SET reply=substr(coalesce(reply,'')||?,-24000),updatedAt=? WHERE id IN (?,?)`)
        .run('\n\n项目交付已汇总。\n'+text,Date.now(),source,plan.mirror??null);
      this.store.db.prepare('UPDATE harness_delivery_plans SET delivered=? WHERE source=?').run(Date.now(),source);
    }
  }
  phoneReport(project: string, ready: boolean, publish: (job: string, text: string) => void) {
    this.store.db.prepare(`INSERT INTO harness_phone_presence VALUES(?,?,?)
      ON CONFLICT(project) DO UPDATE SET ready=excluded.ready,seen=excluded.seen`).run(project,Number(ready),Date.now());
    this.refreshPhone(project,publish);
  }
  refreshPhone(project: string, publish: (job: string, text: string) => void) {
    if (this.store.db.prepare('SELECT 1 FROM harness_paused_projects WHERE project=?').get(project)) return;
    const {ready,seen} = this.store.db.prepare('SELECT ready,seen FROM harness_phone_presence WHERE project=?').get(project) ?? {};
    if (typeof seen !== 'number' || Date.now()-seen>=30000) return;
    const stage = ready===1 ? 'ready' : 'waiting';
    const jobs = this.store.db.prepare(`SELECT p.job,p.state FROM harness_phone_tasks p
      JOIN harness_jobs j ON j.id=p.job JOIN turns t ON t.id=j.id JOIN sessions s ON s.id=t.sessionId
      WHERE j.project=? AND t.status='queued' AND s.deletedAt IS NULL
      AND NOT EXISTS (SELECT 1 FROM turn_annotations d WHERE d.turnId=t.id AND d.deletedAt IS NOT NULL)`).all(project);
    let noticePending = this.store.db.prepare(`SELECT 1 FROM delivery_messages m JOIN delivery_outbox o ON o.messageId=m.id
      JOIN harness_jobs j ON j.id=json_extract(m.payload,'$.projectNotification.sourceTurnId')
      JOIN turns t ON t.id=j.id WHERE m.kind='project' AND json_extract(m.payload,'$.projectNotification.type')='needsAction'
      AND j.project=? AND t.status='queued' AND o.status NOT IN ('cancelled','expired') LIMIT 1`).get(project)!==undefined;
    for (const {job,state} of jobs) {
      if (state!==stage) this.store.db.prepare('UPDATE harness_phone_tasks SET state=? WHERE job=?').run(stage,job!);
      if (ready===1) {
        if (state==='waiting') publish(String(job),'Vertin · 手机已连接，原任务可继续');
        if (state==='waiting') this.closePhoneNotice(String(job));
      } else {
        if (state!==stage) publish(String(job),'Vertin · 请把手机连接到 Windows 并开启调试，任务会自动接着做');
        const key = phoneKey(String(job));
        if (!noticePending && !this.store.db.prepare('SELECT 1 FROM delivery_messages WHERE stableKey=?').get(key)) {
          this.notice(key,String(job),'needsAction',project+' · 等待连接手机','请把手机连接到 Windows 并开启调试。任务会自动接着做。');
          noticePending = true;
        }
      }
    }
  }
  closePhoneNotice(job: string) {
    this.store.db.prepare(`UPDATE delivery_outbox SET status='cancelled',leaseUntil=NULL WHERE status IN ('pending','attempting','accepted')
      AND messageId IN (SELECT id FROM delivery_messages WHERE stableKey=?)`).run(phoneKey(job));
  }
}
