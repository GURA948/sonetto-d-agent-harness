import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { PROJECT_RENAME_COMMANDS, PROJECT_TITLE_STATE } from './project-session-rename.js';
import { initializeRoleExperienceSchema } from './project-role-experience.js';
import { initializeNoProjectRoles } from './no-project-role.js';
import { initializeWorkflowSchema } from './project-workflow.js';
import { initializeTeamWorkSchema } from './project-team-work.js';
import { initializeWorktreeForks } from './project-worktree-fork.js';
import { initializeLegacyDataSchema } from './project-legacy-data.js';

const queueCommandColumns=`commandId TEXT PRIMARY KEY,actor TEXT NOT NULL,sessionId TEXT NOT NULL,
  project TEXT NOT NULL,foregroundExecutionId TEXT NOT NULL,message TEXT NOT NULL,fingerprint TEXT NOT NULL,context TEXT NOT NULL,
  model TEXT,level TEXT,admittedAt INTEGER NOT NULL,admissionOrder INTEGER NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('queued','promoted','held','deleted')),turnId TEXT,
  kind TEXT NOT NULL DEFAULT 'sendText' CHECK(kind IN ('sendText','compact'))`;

function migrateQueueDeletedState(db:DatabaseSync) {
  db.exec('SAVEPOINT queue_deleted_state');
  try {
    const sql=db.prepare("SELECT sql FROM sqlite_master WHERE name='harness_queue_commands'").get()?.sql;
    if (typeof sql==='string' && !sql.includes("'deleted'")) db.exec(`
      DROP INDEX harness_queue_session;
      ALTER TABLE harness_queue_commands RENAME TO harness_queue_commands_before_delete;
      CREATE TABLE harness_queue_commands(${queueCommandColumns});
      INSERT INTO harness_queue_commands
        (rowid,commandId,actor,sessionId,project,foregroundExecutionId,message,fingerprint,context,model,level,admittedAt,admissionOrder,state,turnId)
        SELECT rowid,commandId,actor,sessionId,project,foregroundExecutionId,message,fingerprint,context,model,level,admittedAt,admissionOrder,state,turnId
        FROM harness_queue_commands_before_delete;
      DROP TABLE harness_queue_commands_before_delete;
      CREATE INDEX harness_queue_session ON harness_queue_commands(sessionId,state,admittedAt,admissionOrder);`);
    db.exec('RELEASE queue_deleted_state');
  } catch(error) {
    db.exec('ROLLBACK TO queue_deleted_state; RELEASE queue_deleted_state');
    throw error;
  }
}

export function initializeProjectChatSchema(db: DatabaseSync) {
  initializeWorktreeForks(db);
  initializeLegacyDataSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS harness_chats(project TEXT,assistant TEXT,session TEXT UNIQUE,PRIMARY KEY(project,assistant));
      CREATE TABLE IF NOT EXISTS harness_jobs(id TEXT PRIMARY KEY,project TEXT,assistant TEXT,mirror TEXT,lease TEXT,seq INTEGER,touched INTEGER);
      CREATE INDEX IF NOT EXISTS harness_jobs_mirror ON harness_jobs(mirror);
      CREATE TABLE IF NOT EXISTS harness_peer_jobs(child TEXT PRIMARY KEY,parent TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS harness_peer_parent ON harness_peer_jobs(parent);
      CREATE TABLE IF NOT EXISTS harness_job_scheduling(job TEXT PRIMARY KEY,priority INTEGER NOT NULL,
        placement TEXT NOT NULL,workload TEXT NOT NULL,executor TEXT);
      CREATE TABLE IF NOT EXISTS harness_job_checkpoints(job TEXT PRIMARY KEY,affinity TEXT NOT NULL,
        checkpoint TEXT,checkpointWorker TEXT,checkpointSeq INTEGER);
      CREATE TABLE IF NOT EXISTS harness_checkpoint_retries(job TEXT PRIMARY KEY,worker TEXT NOT NULL,seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_checkpoint_presence(project TEXT,assistant TEXT,affinity TEXT,lastSeen INTEGER,
        PRIMARY KEY(project,assistant,affinity));
      CREATE TABLE IF NOT EXISTS harness_checkpoint_candidates(assistant TEXT,maintenance TEXT,project TEXT,affinity TEXT,lastSeen INTEGER,
        PRIMARY KEY(assistant,maintenance,project,affinity));
      CREATE TABLE IF NOT EXISTS harness_portable_presence(project TEXT,assistant TEXT,lastSeen INTEGER,
        PRIMARY KEY(project,assistant));
      CREATE TABLE IF NOT EXISTS harness_portable_checkpoints(job TEXT PRIMARY KEY,source TEXT,affinity TEXT,payload TEXT);
      CREATE TABLE IF NOT EXISTS harness_edit_journals(job TEXT PRIMARY KEY,executor TEXT NOT NULL,affinity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_workbench_retry(sessionId TEXT NOT NULL,requestId TEXT NOT NULL,
        source TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(sessionId,requestId));
      CREATE TABLE IF NOT EXISTS ${PROJECT_TITLE_STATE}(sessionId TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),generation TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ${PROJECT_RENAME_COMMANDS}(commandId TEXT PRIMARY KEY NOT NULL,rootSessionId TEXT NOT NULL,
        project TEXT NOT NULL,sessionId TEXT NOT NULL,actor TEXT NOT NULL,expectedTitleVersion TEXT NOT NULL,
        titleVersion TEXT NOT NULL,titleDigest TEXT NOT NULL,disposition TEXT NOT NULL CHECK(disposition IN ('renamed','unchanged')),
        fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_workbench_stop_commands(commandId TEXT PRIMARY KEY,actor TEXT NOT NULL,
        sessionId TEXT NOT NULL,project TEXT NOT NULL,foregroundExecutionId TEXT NOT NULL,disposition TEXT NOT NULL
        CHECK(disposition IN ('stoppedByCommand','alreadyStopped','alreadyEnded','targetChanged')));
      CREATE TABLE IF NOT EXISTS harness_guide_jobs(job TEXT PRIMARY KEY,lease TEXT NOT NULL,session TEXT NOT NULL,
        project TEXT NOT NULL,instance TEXT NOT NULL,context TEXT NOT NULL,window TEXT,lastSeen INTEGER NOT NULL,
        closed INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS harness_guide_open ON harness_guide_jobs(closed,instance,lastSeen);
      CREATE TABLE IF NOT EXISTS harness_guide_commands(commandId TEXT PRIMARY KEY,job TEXT NOT NULL,actor TEXT NOT NULL,
        message TEXT NOT NULL,fingerprint TEXT NOT NULL,admittedAt INTEGER NOT NULL,state TEXT NOT NULL,attempted INTEGER NOT NULL DEFAULT 0,
        proof TEXT,eventSeq INTEGER,receiptSequence INTEGER);
      CREATE INDEX IF NOT EXISTS harness_guide_commands_job ON harness_guide_commands(job,state);
      CREATE TABLE IF NOT EXISTS harness_guide_queue_admissions(commandId TEXT PRIMARY KEY,
        admissionOrder INTEGER NOT NULL UNIQUE,context TEXT NOT NULL,model TEXT,level TEXT,notDispatchedSeq INTEGER);
      CREATE TABLE IF NOT EXISTS harness_queue_commands(${queueCommandColumns});
      CREATE INDEX IF NOT EXISTS harness_queue_session ON harness_queue_commands(sessionId,state,admittedAt,admissionOrder);
      CREATE TABLE IF NOT EXISTS harness_queue_admission_order(id INTEGER PRIMARY KEY CHECK(id=1),lastOrder INTEGER NOT NULL);
      INSERT OR IGNORE INTO harness_queue_admission_order VALUES(1,0);
      UPDATE harness_queue_admission_order SET lastOrder=max(lastOrder,
        (SELECT coalesce(max(admissionOrder),0) FROM harness_queue_commands),
        (SELECT coalesce(max(admissionOrder),0) FROM harness_guide_queue_admissions)) WHERE id=1;
      CREATE TABLE IF NOT EXISTS harness_queue_effective_order(commandId TEXT PRIMARY KEY NOT NULL,
        effectiveOrder INTEGER NOT NULL UNIQUE CHECK(effectiveOrder>0));
      CREATE TABLE IF NOT EXISTS harness_queue_item_edits(commandId TEXT PRIMARY KEY NOT NULL,revision INTEGER NOT NULL,
        text TEXT,lockId TEXT,editorId TEXT,clientId TEXT,generation TEXT,preemptStopId TEXT);
      CREATE TABLE IF NOT EXISTS harness_queue_order_revision(sessionId TEXT PRIMARY KEY NOT NULL,revision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_queue_stop_attempts(job TEXT NOT NULL,lease TEXT NOT NULL,
        actor TEXT NOT NULL,sessionId TEXT NOT NULL,project TEXT NOT NULL,context TEXT NOT NULL,generation TEXT,
        launchNonce TEXT NOT NULL UNIQUE,exited INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(job,lease));
      CREATE TABLE IF NOT EXISTS harness_queue_stop_batches(stopId TEXT PRIMARY KEY,job TEXT NOT NULL,lease TEXT NOT NULL,
        queueVersion TEXT NOT NULL UNIQUE,armed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS harness_queue_stop_members(stopId TEXT NOT NULL,commandId TEXT NOT NULL,PRIMARY KEY(stopId,commandId));
      CREATE INDEX IF NOT EXISTS harness_queue_stop_members_command ON harness_queue_stop_members(commandId,stopId);
      CREATE TABLE IF NOT EXISTS harness_queue_resume_commands(commandId TEXT PRIMARY KEY,stopId TEXT NOT NULL,
        expectedVersion TEXT NOT NULL,queueVersion TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_queue_delete_authority(id INTEGER PRIMARY KEY CHECK(id=1),secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_queue_send_now_commands(commandId TEXT PRIMARY KEY,sessionId TEXT NOT NULL,
        project TEXT NOT NULL,stopId TEXT NOT NULL,lease TEXT NOT NULL,launchNonce TEXT NOT NULL,
        autoDrain INTEGER NOT NULL,waitUntil INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('waitingForExit','ready','promoted','held')),turnId TEXT,
        reason TEXT CHECK(reason IN ('exitUnverified','scopeChanged')));
      CREATE UNIQUE INDEX IF NOT EXISTS harness_queue_send_now_active
        ON harness_queue_send_now_commands(sessionId) WHERE state IN ('waitingForExit','ready');
      CREATE TABLE IF NOT EXISTS harness_queue_mutation_commands(commandId TEXT PRIMARY KEY,kind TEXT NOT NULL,
        actor TEXT NOT NULL,sessionId TEXT NOT NULL,project TEXT NOT NULL,context TEXT NOT NULL,generation TEXT,
        queueItemId TEXT NOT NULL,fingerprint TEXT NOT NULL,receipt TEXT NOT NULL,decidedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_compaction_workers(project TEXT NOT NULL,affinity TEXT NOT NULL,
        generation TEXT,lastSeen INTEGER NOT NULL,model TEXT NOT NULL,level TEXT,PRIMARY KEY(project,affinity));
      CREATE TABLE IF NOT EXISTS harness_compaction_commands(commandId TEXT PRIMARY KEY,actor TEXT NOT NULL,sessionId TEXT NOT NULL,
        project TEXT NOT NULL,context TEXT NOT NULL,sourceTurnId TEXT NOT NULL,affinity TEXT NOT NULL,generation TEXT,
        nativeVersion TEXT NOT NULL,modelVersion TEXT NOT NULL,model TEXT,level TEXT,preset TEXT NOT NULL,observation TEXT NOT NULL,
        instance TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','running','applied','noop','unknown','notDispatched')),
        admittedAt INTEGER NOT NULL,claimedAt INTEGER,completedAt INTEGER,lease TEXT,launchNonce TEXT,
        isolated INTEGER NOT NULL DEFAULT 0,proof TEXT);
      CREATE INDEX IF NOT EXISTS harness_compaction_session ON harness_compaction_commands(sessionId,state,isolated);
      CREATE INDEX IF NOT EXISTS harness_compaction_dispatch ON harness_compaction_commands(project,affinity,generation,state,instance);
      CREATE TABLE IF NOT EXISTS harness_workbench_feedback(turnId TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_portable_undo(job TEXT,executor TEXT,affinity TEXT,state TEXT NOT NULL,
        PRIMARY KEY(job,executor));
      CREATE TABLE IF NOT EXISTS harness_rollback_jobs(job TEXT PRIMARY KEY,source TEXT NOT NULL,executor TEXT NOT NULL,affinity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_rollback_steps(job TEXT,executor TEXT,affinity TEXT NOT NULL,state TEXT NOT NULL,worker TEXT,seq INTEGER,
        PRIMARY KEY(job,executor));
      CREATE TABLE IF NOT EXISTS harness_feedback(key TEXT PRIMARY KEY,title TEXT NOT NULL,priority INTEGER NOT NULL,opened INTEGER NOT NULL,job TEXT);
      CREATE TABLE IF NOT EXISTS harness_feedback_observations(issue TEXT,source TEXT,observed TEXT,expected TEXT,evidence TEXT,
        PRIMARY KEY(issue,source));
      CREATE TABLE IF NOT EXISTS harness_feedback_retries(issue TEXT PRIMARY KEY,after INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_resource_hold(assistant TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS harness_resource_hold_seen(assistant TEXT PRIMARY KEY,lastSeen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_paused_projects(project TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS harness_control_turns(job TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS harness_project_managers(project TEXT PRIMARY KEY,assistant TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_agent_presets(project TEXT PRIMARY KEY,preset TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_job_models(job TEXT PRIMARY KEY,model TEXT,level TEXT);
      CREATE TABLE IF NOT EXISTS harness_managed_workspaces(project TEXT PRIMARY KEY,assistant TEXT NOT NULL,workspaceId TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS harness_user_selections(turn TEXT PRIMARY KEY,source TEXT,
        offset INTEGER CHECK(offset>=0),length INTEGER CHECK(length BETWEEN 1 AND 8000),digest TEXT,comment TEXT);
      CREATE TABLE IF NOT EXISTS harness_project_text_selections(turn TEXT PRIMARY KEY,version INTEGER NOT NULL CHECK(version=1),
        itemCount INTEGER NOT NULL CHECK(itemCount BETWEEN 1 AND 8),itemsDigest TEXT NOT NULL,
        plainFingerprint TEXT NOT NULL,selectionItems TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_project_tasks(root TEXT NOT NULL,request TEXT NOT NULL,
        session TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(root,request));
      CREATE TABLE IF NOT EXISTS harness_project_admissions(sessionId TEXT PRIMARY KEY NOT NULL,rootSessionId TEXT NOT NULL,
        actor TEXT NOT NULL,configuration TEXT,firstRequestId TEXT,originSessionId TEXT);
      CREATE TABLE IF NOT EXISTS harness_role_tasks(id TEXT PRIMARY KEY NOT NULL,actor TEXT NOT NULL,project TEXT NOT NULL,
        rootSession TEXT NOT NULL,sourceSession TEXT NOT NULL,sourceTurn TEXT NOT NULL,requestId TEXT NOT NULL,
        fingerprint TEXT NOT NULL,roleId TEXT NOT NULL,instanceId TEXT NOT NULL UNIQUE,attemptId TEXT NOT NULL UNIQUE,
        sessionId TEXT NOT NULL UNIQUE,jobId TEXT NOT NULL UNIQUE,description TEXT NOT NULL,configuration TEXT NOT NULL,
        UNIQUE(actor,sourceSession,requestId));
      CREATE TABLE IF NOT EXISTS harness_role_task_runs(job TEXT PRIMARY KEY NOT NULL,attemptId TEXT NOT NULL,worker TEXT NOT NULL,
        generation TEXT,authorizationRevision INTEGER NOT NULL,nativeSessionId TEXT NOT NULL UNIQUE,result TEXT,
        verified TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS harness_windows_projects(project TEXT PRIMARY KEY NOT NULL,owner TEXT NOT NULL,
        hostId TEXT NOT NULL,directoryKey TEXT NOT NULL,workspaceAffinity TEXT NOT NULL,title TEXT NOT NULL,
        rootSessionId TEXT NOT NULL UNIQUE,UNIQUE(owner,hostId,directoryKey));
      CREATE TABLE IF NOT EXISTS harness_windows_project_receipts(owner TEXT NOT NULL,requestId TEXT NOT NULL,
        fingerprint TEXT NOT NULL,project TEXT NOT NULL,PRIMARY KEY(owner,requestId));
      CREATE TABLE IF NOT EXISTS harness_workspace_provisioners(assistant TEXT PRIMARY KEY,seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_manager_forwards(job TEXT PRIMARY KEY,pending INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_live_inboxes(job TEXT PRIMARY KEY,lease TEXT NOT NULL,sealed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_live_inputs(id TEXT PRIMARY KEY,job TEXT NOT NULL,mirror TEXT NOT NULL,lease TEXT,settled INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS harness_live_inputs_job ON harness_live_inputs(job,settled);
      CREATE UNIQUE INDEX IF NOT EXISTS harness_live_inputs_mirror ON harness_live_inputs(mirror);
      CREATE TABLE IF NOT EXISTS harness_maintenance(assistant TEXT NOT NULL,id TEXT NOT NULL,
        state TEXT NOT NULL,PRIMARY KEY(assistant,id));
      CREATE UNIQUE INDEX IF NOT EXISTS harness_maintenance_active ON harness_maintenance(assistant) WHERE state='held';
      CREATE TABLE IF NOT EXISTS harness_maintenance_jobs(assistant TEXT NOT NULL,maintenance TEXT NOT NULL,
        job TEXT NOT NULL,PRIMARY KEY(assistant,maintenance,job));
      CREATE TABLE IF NOT EXISTS harness_maintenance_workers(assistant TEXT NOT NULL,maintenance TEXT NOT NULL,
        project TEXT NOT NULL,required INTEGER NOT NULL,seen INTEGER,PRIMARY KEY(assistant,maintenance,project));
      CREATE TABLE IF NOT EXISTS harness_maintenance_desktops(maintenance TEXT NOT NULL,project TEXT NOT NULL,
        required INTEGER NOT NULL,seen INTEGER,PRIMARY KEY(maintenance,project));
      CREATE TABLE IF NOT EXISTS harness_maintenance_retests(assistant TEXT NOT NULL,maintenance TEXT NOT NULL,source TEXT NOT NULL,
        session TEXT NOT NULL,project TEXT NOT NULL,instruction TEXT NOT NULL,affinity TEXT,turn TEXT,
        PRIMARY KEY(assistant,maintenance));
      CREATE TABLE IF NOT EXISTS harness_worker_generations(assistant TEXT PRIMARY KEY,generation TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_worker_stops(job TEXT NOT NULL,lease TEXT NOT NULL,evidence TEXT NOT NULL,
        PRIMARY KEY(job,lease));
      CREATE TABLE IF NOT EXISTS harness_presence(project TEXT,assistant TEXT,lastSeen INTEGER,lastReady INTEGER,
        PRIMARY KEY(project,assistant));
      CREATE TABLE IF NOT EXISTS harness_windows_boots(project TEXT,bootedAt INTEGER,reportedAt INTEGER,consoleLoggedIn INTEGER,
        executorReadyAt INTEGER,firstJob TEXT,firstClaimedAt INTEGER,PRIMARY KEY(project,bootedAt));
      CREATE TABLE IF NOT EXISTS harness_windows_desktop_boots(project TEXT,bootedAt INTEGER,readyAt INTEGER,
        firstJob TEXT,firstClaimedAt INTEGER,PRIMARY KEY(project,bootedAt));
      CREATE TABLE IF NOT EXISTS harness_activity(job TEXT,id TEXT,seq INTEGER,kind TEXT,name TEXT,input TEXT,output TEXT,
        failed INTEGER,started INTEGER,ended INTEGER,duration INTEGER,PRIMARY KEY(job,id));
      CREATE TABLE IF NOT EXISTS harness_worker_copy_enrollments(
        rootSessionId TEXT NOT NULL,machineDigest TEXT NOT NULL,project TEXT NOT NULL,enrollmentId TEXT NOT NULL UNIQUE,
        affinity TEXT NOT NULL,workspaceDigest TEXT NOT NULL,generation TEXT,confirmedAt INTEGER NOT NULL,
        rootVersion TEXT NOT NULL,PRIMARY KEY(rootSessionId,machineDigest));
      CREATE TABLE IF NOT EXISTS harness_workbench_file_artifacts(
        job TEXT NOT NULL,activityId TEXT NOT NULL,id TEXT NOT NULL UNIQUE,relativePath TEXT NOT NULL,
        size INTEGER NOT NULL,sha256 TEXT NOT NULL,executor TEXT NOT NULL,affinity TEXT NOT NULL,created INTEGER NOT NULL,
        outputHash TEXT NOT NULL,PRIMARY KEY(job,activityId));
      CREATE TABLE IF NOT EXISTS harness_completed_display_reasoning(
        turnId TEXT PRIMARY KEY,sessionId TEXT NOT NULL,project TEXT NOT NULL,role TEXT NOT NULL,
        pairing TEXT NOT NULL,sessionVersion TEXT NOT NULL,permissionRevision INTEGER NOT NULL,
        contextVersion TEXT NOT NULL,rowId TEXT NOT NULL,text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_desktop_tasks(job TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS harness_desktop_presence(project TEXT PRIMARY KEY,lastSeen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_secretary_projects(project TEXT PRIMARY KEY,goal TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_job_plan(job TEXT PRIMARY KEY,instruction TEXT NOT NULL,requestedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_plan_decisions(turn TEXT PRIMARY KEY,activity TEXT NOT NULL,
        requestId TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,decision TEXT NOT NULL,
        decidedAt INTEGER NOT NULL,feedback TEXT,followUpTurnId TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS harness_secretary_dispatches(
        source TEXT,request TEXT,turn TEXT UNIQUE,target TEXT UNIQUE,project TEXT,fingerprint TEXT,PRIMARY KEY(source,request));`);
  if (!db.prepare("PRAGMA table_info(harness_project_tasks)").all().some(column=>column.name==='planEnabled'))
    db.exec("ALTER TABLE harness_project_tasks ADD COLUMN planEnabled INTEGER NOT NULL DEFAULT 0");
  if (!db.prepare('PRAGMA table_info(harness_queue_item_edits)').all().some(column=>column.name==='preemptStopId'))
    db.exec('ALTER TABLE harness_queue_item_edits ADD COLUMN preemptStopId TEXT');
  initializeRoleExperienceSchema(db);
  initializeNoProjectRoles(db);
  initializeWorkflowSchema(db);
  initializeTeamWorkSchema(db);
  migrateQueueDeletedState(db);
  for (const [table,column,type] of [
    ['harness_queue_commands','kind',"TEXT NOT NULL DEFAULT 'sendText' CHECK(kind IN ('sendText','compact'))"],
    ['harness_queue_stop_attempts','nativeClaim','TEXT'],
    ['harness_queue_stop_attempts','nativeSessionId','TEXT'],
    ['harness_compaction_workers','queueVersion','INTEGER'],
    ['harness_compaction_commands','queued','INTEGER NOT NULL DEFAULT 0'],
    ['harness_compaction_commands','nativeSessionId','TEXT'],
    ['harness_compaction_commands','selectedStop','TEXT'],
    ['harness_compaction_commands','stopRequested','INTEGER NOT NULL DEFAULT 0'],
  ] as const) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(value=>value.name===column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  db.prepare('INSERT OR IGNORE INTO harness_queue_delete_authority VALUES(1,?)').run(randomBytes(32));
}

export function initializeProjectDeliverySchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS harness_delivery_plans(source TEXT PRIMARY KEY,project TEXT NOT NULL,
      jobs TEXT NOT NULL,summary TEXT NOT NULL,delivered INTEGER);
      CREATE TABLE IF NOT EXISTS harness_delivery_continuations(source TEXT PRIMARY KEY,instruction TEXT NOT NULL,
        turn TEXT UNIQUE,executor TEXT,affinity TEXT);
      CREATE TABLE IF NOT EXISTS harness_delivery_verifications(turn TEXT PRIMARY KEY,summary TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_external_deliveries(job TEXT PRIMARY KEY,source TEXT NOT NULL,receipt TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_phone_tasks(job TEXT PRIMARY KEY,state TEXT);
      CREATE TABLE IF NOT EXISTS harness_phone_presence(project TEXT PRIMARY KEY,ready INTEGER NOT NULL,seen INTEGER NOT NULL);`);
}

export function initializeProjectTeamSchema(db: DatabaseSync) {
  db.exec(`
      CREATE TABLE IF NOT EXISTS project_team_roles (
        project TEXT NOT NULL, code TEXT NOT NULL, version TEXT NOT NULL, name TEXT NOT NULL,
        instruction TEXT NOT NULL, toolTemplate TEXT NOT NULL, model TEXT NOT NULL,
        employeeId TEXT NOT NULL, requestId TEXT NOT NULL, fingerprint TEXT NOT NULL,
        createdAt INTEGER NOT NULL, PRIMARY KEY(project, code));
      CREATE UNIQUE INDEX IF NOT EXISTS project_team_role_request ON project_team_roles(project, requestId);
      CREATE TABLE IF NOT EXISTS project_team_tasks (
        requestId TEXT PRIMARY KEY, project TEXT NOT NULL, roleCode TEXT NOT NULL, issue TEXT NOT NULL,
        run TEXT NOT NULL, employeeId TEXT NOT NULL, employeeSessionId TEXT NOT NULL,
        previousSessionId TEXT, guraSessionId TEXT NOT NULL, turnId TEXT NOT NULL, workspaceId TEXT,
        fingerprint TEXT NOT NULL, mode TEXT NOT NULL, createdAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS project_team_reviews (
        project TEXT NOT NULL, issue TEXT NOT NULL, sha TEXT NOT NULL, decision TEXT NOT NULL,
        reason TEXT NOT NULL, reviewerCode TEXT NOT NULL, attemptId TEXT NOT NULL,
        abandoned INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL,
        PRIMARY KEY(project, issue, sha, decision));
      CREATE TABLE IF NOT EXISTS project_team_targets (project TEXT PRIMARY KEY, sha TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_team_deliveries (
        project TEXT NOT NULL, sha TEXT NOT NULL, source TEXT NOT NULL, receipt TEXT NOT NULL,
        PRIMARY KEY(project, sha));
    `);
}

export function initializeAssistantChatsSchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS harness_assistant_sides(
      session TEXT PRIMARY KEY, assistant TEXT NOT NULL, main TEXT NOT NULL, request TEXT NOT NULL,
      fingerprint TEXT NOT NULL, UNIQUE(assistant,request));
      CREATE TABLE IF NOT EXISTS harness_assistant_messages(
        targetTurn TEXT PRIMARY KEY, sourceTurn TEXT NOT NULL, sourceSession TEXT NOT NULL);`);
}

export function initializeHarnessSkillsSchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS harness_skill_reviews(
      id TEXT PRIMARY KEY,version TEXT NOT NULL,name TEXT NOT NULL,description TEXT NOT NULL,content TEXT NOT NULL,
      author TEXT NOT NULL,scope TEXT NOT NULL,project TEXT NOT NULL,originProject TEXT NOT NULL,sourceTurn TEXT NOT NULL,session TEXT NOT NULL,
      evidence TEXT NOT NULL,status TEXT NOT NULL,feedback TEXT);
    CREATE TABLE IF NOT EXISTS harness_skill_receipts(
      source TEXT, request TEXT, fingerprint TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(source,request));
    CREATE TABLE IF NOT EXISTS harness_skill_versions(
      version TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL,content TEXT NOT NULL,scope TEXT NOT NULL,project TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS harness_skill_active(
      scope TEXT,project TEXT,name TEXT,version TEXT NOT NULL,PRIMARY KEY(scope,project,name));`);
}

export function initializeModelUsageSchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS harness_model_requests(
      job TEXT NOT NULL, requestId TEXT NOT NULL, provider TEXT, model TEXT,
      inputTokens INTEGER NOT NULL DEFAULT 0, outputTokens INTEGER NOT NULL DEFAULT 0,
      cacheReadTokens INTEGER NOT NULL DEFAULT 0, cacheWriteTokens INTEGER NOT NULL DEFAULT 0,
      reasoningTokens INTEGER NOT NULL DEFAULT 0, totalTokens INTEGER NOT NULL DEFAULT 0,
      started INTEGER NOT NULL, ended INTEGER, failed INTEGER NOT NULL DEFAULT 0,
      localDate TEXT NOT NULL, PRIMARY KEY(job,requestId));
      CREATE INDEX IF NOT EXISTS harness_model_requests_job ON harness_model_requests(job);
      CREATE INDEX IF NOT EXISTS harness_model_requests_date ON harness_model_requests(localDate);`);
}

/** Install optional project tables without registering roles, reconciling jobs or claiming work. */
export function initializeProjectHarnessSchema(db: DatabaseSync) {
  initializeProjectChatSchema(db);
  initializeProjectDeliverySchema(db);
  initializeProjectTeamSchema(db);
  initializeAssistantChatsSchema(db);
  initializeHarnessSkillsSchema(db);
  initializeModelUsageSchema(db);
}
