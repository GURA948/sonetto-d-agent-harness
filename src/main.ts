import { TimedReminderService } from './timed-reminders.js';
import { randomBytes } from 'node:crypto';
import { loadConfig } from './config.js';
import { DshHost } from './dsh-host.js';
import { createLogger } from './logger.js';
import { ownerActor, startServer } from './server.js';
import { ConversationService } from './conversation.js';
import { StateStore } from './state.js';
import { prepareDirectories } from './workspace.js';
import { acquireController, ControllerLeaseError } from './controller-lease.js';
import { MorningBriefingService } from './briefing.js';
import { TimetableService } from './timetable.js';
import { WeatherService } from './weather.js';
import { TemporaryModel } from './temporary-model.js';
import { TimetableImportService } from './timetable-import.js';
import { ReminderService } from './reminders.js';
import { DeliveryWorker } from './delivery.js';
import { HmsApprovalPush } from './hms-approval-push.js';
import { HmsApprovalRegistry, HMS_APPROVAL_REGISTRY_UNAVAILABLE } from './hms-approval-registry.js';
import { MonitoringService } from './monitoring.js';
import { BrowserTakeoverService } from './browser-takeover.js';
import { openOrdinaryBrowserModel } from './browser/ordinary-browser-model.js';
import { BrowserOwnerTransport } from './browser/browser-owner-ws.js';
import { FixtureMonitorSource } from './monitor-source.js';
import { DevelopmentService } from './development.js';
import { FileService } from './files.js';
import { PortabilityService } from './portability.js';
import { startService } from './service-lifecycle.js';
import { WakeSourceWorker } from './wake-source.js';
import { openConnectorPilot } from './connectors/pilot.js';
import { AppError } from './errors.js';

async function main(): Promise<void> {
  const config = { ...loadConfig(), phoneToolToken: randomBytes(32).toString('base64url') };
  const checkOnly = process.argv.includes('--check');
  const browserOwner = !checkOnly && config.ordinaryChromiumPath && config.pairingToken
    ? ownerActor(config, `Bearer ${config.pairingToken}`) : undefined;
  const browserToolToken = browserOwner ? randomBytes(32).toString('base64url') : undefined;
  const secrets = [browserToolToken || '', config.llm.apiKey || '', process.env.MUSE_LLM_API_KEY || '', process.env.DEEPSEEK_API_KEY || '',
    config.hmsApprovalPush?.clientSecret || '', config.hmsApprovalPush?.pushToken || '',
    config.hmsRegisteredApprovalPush?.clientSecret || '', config.hmsRegisteredApprovalPush?.registrationKey || '',
    config.hmsProjectPush?.clientSecret || '', config.hmsProjectPush?.pushToken || '', config.phoneToolToken, config.pairingToken || ''];
  const logger = createLogger(secrets);
  const shutdown = new AbortController();
  const requestStop = () => shutdown.abort();
  const signals = ['SIGINT', 'SIGTERM'] as const;
  if (!checkOnly) for (const signal of signals) process.on(signal, requestStop);

  try {
    const service = await startService(async (resources) => {
      const own = <T extends { close(): void | Promise<void> }>(resource: T): T =>
        resources.adopt(resource, (owned) => owned.close());

      await prepareDirectories(config);
      own(await acquireController(config.dataDir));
      if (shutdown.signal.aborted) return;
      const store = own(new StateStore(config.dataDir));
      const { hmsRegisteredApprovalPush: registered } = config;
      const registry = registered && HmsApprovalRegistry.open(store, registered.registrationKey, registered.clientId);
      if (registered && !registry) logger.error(HMS_APPROVAL_REGISTRY_UNAVAILABLE);
      // Controller ownership proves that the previous process cannot still dispatch a task.
      store.db.exec('DELETE FROM development_leases');
      store.recover();

      const openBrowsers = () => own(new BrowserTakeoverService(store, undefined, undefined, undefined, undefined, config.ordinaryChromiumPath));
      const modelBrowsers = browserOwner ? openBrowsers() : undefined;
      const browserModel = modelBrowsers && browserOwner && browserToolToken
        ? own(await openOrdinaryBrowserModel(modelBrowsers, browserOwner, browserToolToken, config.turnTimeoutMs)) : undefined;
      const host = new DshHost(config, undefined, !checkOnly, browserModel?.environment);
      let chat: ConversationService | undefined;
      let temporaryModel: TemporaryModel | undefined;
      resources.defer(async () => {
        if (!chat) {
          try { await host.close(); }
          finally { await temporaryModel?.close(); }
          return;
        }
        try { await chat.close(); }
        catch (error) {
          // Chat closes Host first; if that fails, still stop the temporary model and drain its queue.
          try { await temporaryModel?.close(); }
          finally { await chat.settled(); }
          throw error;
        }
      });
      const connector = await openConnectorPilot(config, store);
      if (connector) own(connector);
      await host.start();
      logger.info('dsh.ready', { provider: config.llm.provider });
      if (checkOnly) {
        await host.check();
        logger.info('dsh.check_passed', { provider: config.llm.provider });
        return;
      }
      if (shutdown.signal.aborted) return;

      temporaryModel = new TemporaryModel(config);
      chat = new ConversationService(store, host, logger, secrets, temporaryModel, config.imageInput, connector, browserModel);
      // Register the delivery consumer before its producers so it closes after them.
      let approvalChannel = !registered && config.hmsApprovalPush ? new HmsApprovalPush(config.hmsApprovalPush) : undefined;
      if (registered && registry) {
        const { registrationKey: _registrationKey, ...application } = registered;
        approvalChannel = new HmsApprovalPush({ ...application, tokenForRecipient: id => registry.tokenForRecipient(id) });
      }
      const projectPush = config.hmsProjectPush && {installation:config.hmsProjectPush.installationId,channel:new HmsApprovalPush(config.hmsProjectPush)};
      const delivery = own(new DeliveryWorker(store.delivery, undefined, Date.now, approvalChannel, projectPush));
      const development = own(new DevelopmentService(store, config, undefined, secrets, Date.now, config.briefing.timeZone));
      const browsers = modelBrowsers ?? openBrowsers();
      const browserTransport = config.ordinaryChromiumPath ? own(new BrowserOwnerTransport(browsers, header => ownerActor(config, header))) : undefined;
      const monitors = own(new MonitoringService(store, config.briefing.timeZone, new FixtureMonitorSource(config.monitorFixtureFile), secrets));
      const timedReminders = own(new TimedReminderService(store, config.briefing.timeZone));
      const timetable = new TimetableService(config.timetableFile, config.briefing.timeZone, secrets, new TimetableImportService(store, secrets), () => store.life.todos(), () => timedReminders.list());
      const reminders = new ReminderService(store, config.briefing.timeZone, secrets);
      const weather = new WeatherService(config.weather, undefined, secrets);
      const briefings = own(new MorningBriefingService(config, store, timetable, weather, logger, secrets));
      const files = new FileService(store, development);
      const portability = own(new PortabilityService(store, config, files));
      const wakeSources = own(new WakeSourceWorker(store, config, Date.now, host));

      for (const worker of [portability, development, browsers, monitors, briefings, timedReminders, wakeSources, delivery]) {
        if (shutdown.signal.aborted) return;
        await worker.start();
      }
      return async () => {
        const server = await startServer(config, chat, briefings, timetable, weather, reminders, delivery, monitors, browsers, development, files, portability);
        browserTransport?.attach(server);
        return server;
      };
    }, shutdown.signal);
    if (!service) return;

    try {
      if (!shutdown.signal.aborted) {
        const address = service.server.address();
        logger.info('app.ready', { host: config.host, port: typeof address === 'object' ? address?.port : config.port });
        await new Promise<void>((resolve) => shutdown.signal.addEventListener('abort', () => resolve(), { once: true }));
      }
    } finally {
      try {
        await service.stop();
        logger.info('app.stopped');
      } catch {
        logger.error('app.shutdown_failed');
        process.exitCode = 1;
      }
    }
  } finally {
    if (!checkOnly) for (const signal of signals) process.off(signal, requestStop);
  }
}

void main().catch((error: unknown) => {
  // Do not serialize raw SDK, provider or configuration errors here.
  const connectorConfig = error instanceof AppError && ['connector_qq_config_required', 'connector_qq_local_credential_required',
    'connector_synthetic_config_required', 'connector_rc5_assembly_required'].includes(error.code);
  createLogger().error(error instanceof ControllerLeaseError || connectorConfig ? error.code : 'app.failed');
  process.exitCode = 1;
});
