import { createHash } from 'node:crypto';
import { parseLocalCalendar, resolveLocalInstant } from '@deepseek-ai/dsh-util-time';
import type { DeliveryMessage, DeliveryRecord } from './delivery.js';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';

export class ProjectNotifications {
  constructor(private readonly store: StateStore, private readonly now = Date.now) {}

  expiresAt(message: DeliveryMessage) {
    const time=parseLocalCalendar(message.date,`${message.expiryTime}:00`);
    return time.kind==='accepted' ? resolveLocalInstant(time.time,message.timeZone) ?? 0 : 0;
  }

  private source(message: DeliveryMessage) {
    if (message.kind!=='project' || !message.projectNotification) return;
    return this.store.db.prepare(`SELECT t.id,original.status,s.archived,phone.state AS phoneState,
      CASE WHEN external.receipt IS NOT NULL THEN 1 ELSE plan.delivered END AS delivered,
      EXISTS(SELECT 1 FROM harness_paused_projects p WHERE p.project=j.project) AS paused
      FROM harness_jobs j JOIN turns t ON (t.id=j.id OR t.id=j.mirror) JOIN turns original ON original.id=j.id JOIN sessions s ON s.id=t.sessionId
      LEFT JOIN harness_phone_tasks phone ON phone.job=t.id LEFT JOIN harness_delivery_plans plan ON plan.source=t.id
      LEFT JOIN harness_external_deliveries external ON external.job=j.id AND external.source=t.id
      WHERE t.id=? AND t.sessionId=? AND s.deletedAt IS NULL
        AND NOT EXISTS(SELECT 1 FROM turn_annotations a WHERE a.turnId=t.id AND a.deletedAt IS NOT NULL)`)
      .get(message.projectNotification.sourceTurnId,message.sessionId);
  }

  eligibility(row: DeliveryRecord, message: DeliveryMessage): 'eligible' | 'held' | 'expired' | 'cancelled' {
    if (!this.store.db.prepare('SELECT 1 FROM approval_installations WHERE id=?').get(row.deviceId)) return 'cancelled';
    if (this.expiresAt(message)<=this.now()) return 'expired';
    const source=this.source(message);
    if (!source) return 'cancelled';
    if (message.projectNotification!.type==='delivered') return source.status==='completed' && source.delivered!==null
      ? source.archived ? 'held' : 'eligible' : 'cancelled';
    if (source.status!=='queued' || source.phoneState!=='waiting') return 'cancelled';
    return source.paused || source.archived ? 'held' : 'eligible';
  }

  alert(deliveryId: string, message: DeliveryMessage) {
    return {deliveryId,kind:'project' as const,title:'Sonetto',body:message.projectNotification?.type==='needsAction'
      ? '有一项项目任务需要你操作。' : '项目结果已就绪。'};
  }

  read(deliveryId: string, authorization: string | undefined) {
    const bearer=/^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization??'')?.[1];
    const missing=()=>new AppError('project_notification_not_found',404);
    if (!bearer) throw missing();
    const hash=createHash('sha256').update(bearer).digest('hex');
    return this.store.atomic(()=>{
      const row=this.store.db.prepare(`SELECT o.messageId FROM delivery_outbox o JOIN delivery_messages m ON m.id=o.messageId
        JOIN approval_installations i ON i.id=o.deviceId WHERE o.id=? AND i.bearerHash=? AND o.attempts>0 AND m.kind='project'`).get(deliveryId,hash);
      if (!row) throw missing();
      const message=this.store.delivery.message(String(row.messageId)), source=this.source(message);
      if (!source || !message.projectNotification) throw missing();
      const {type,sourceTurnId}=message.projectNotification;
      return {deliveryId,type,sourceTurnId,sessionId:message.sessionId,status:source.status,
        needsAction:type==='needsAction' && source.status==='queued' && source.phoneState==='waiting' && !source.paused && !source.archived};
    });
  }
}
