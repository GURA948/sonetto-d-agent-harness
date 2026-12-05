// Builds harness/app-server/project-gateway.ts into a standalone ESM bundle that the
// app-server and the workbench integration gate can import directly. The caller names the
// frozen checkout and the output file; esbuild, the V4 protocol schema and the upstream
// projection snapshot all come from that checkout. project-surface and project-projection
// stay on the workbench copies so both transports share one projection implementation.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

export async function buildProjectGateway({ checkout, outfile } = {}) {
  if (!checkout || !outfile) throw Error('buildProjectGateway requires { checkout, outfile }');
  const root = resolve(checkout);
  const require = createRequire(join(root, 'node_modules/'));
  const { build } = require('esbuild');
  const here = import.meta.dirname;
  const workbench = join(here, '..', 'workbench');
  const output = resolve(outfile);
  // The gateway reuses the frozen protocol validators and adds its managed Send Now fields.
  const entry = [
    'export { openProjectHost, queueSendNowIntentSchema, sessionAdmissionChoiceSchema, managedAssistantSchemas, managedPluginMarketSchemas, commandAckSchema, commandsQueryParamsSchema, commandsQueryResultSchema }',
    "  from './project-gateway.ts';",
    'export { PROTOCOL_V4_LIMITS, parseCommandEnvelope,',
    '  v4AttachmentBeginParamsSchema, v4AttachmentBeginResultSchema, v4AttachmentChunkParamsSchema, v4AttachmentChunkResultSchema,',
    '  v4AttachmentCommitParamsSchema, v4AttachmentCommitResultSchema, v4AttachmentAbortParamsSchema, v4AttachmentAbortResultSchema,',
    '  v4AttachmentReadParamsSchema, v4AttachmentReadResultSchema,',
    '  v4ConversationSubscribeParamsSchema, sessionsIndexSnapshotSchema, sessionsIndexReconcileParamsSchema, sessionsIndexReconcileResultSchema,',
    '  v4ConversationFileRewindPreviewParamsSchema, v4ConversationFileRewindPreviewResultSchema,',
    '  v4ConversationFileChangesParamsSchema, v4ConversationFileChangesResultSchema,',
    '  v4ConversationRowsRangeParamsSchema, v4ConversationRowsRangeResultSchema,',
    '  v4ConversationPlansParamsSchema, v4ConversationPlansResultSchema }',
    "  from '@zcode/shared/zcode-protocol-v4';",
    'export { zcodeRuntimeCapabilitiesSchema, zcodeRuntimeCapabilitiesParamsSchema,',
    '  zcodeSessionListParamsSchema, zcodeSessionListResultSchema }',
    "  from '@zcode/shared/zcode-protocol';",
  ].join('\n');
  await build({
    stdin: { contents: entry, resolveDir: here, sourcefile: 'project-gateway-entry.ts', loader: 'ts' },
    bundle: true, platform: 'node', format: 'esm', target: 'node22',
    absWorkingDir: here, logLevel: 'silent', outfile: output,
    plugins: [{
      name: 'project-gateway-aliases',
      setup(b) {
        b.onResolve({ filter: /^project-surface$/ }, () => ({ path: join(workbench, 'project-surface.mjs') }));
        b.onResolve({ filter: /^project-projection$/ }, () => ({ path: join(workbench, 'project-projection.mjs') }));
        b.onResolve({ filter: /^fused-upstream-projection$/ }, () => ({ path: join(root,
          'apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/projection-state.ts') }));
        b.onResolve({ filter: /^@zcode\/shared\/zcode-protocol-v4$/ }, () => ({ path: join(root,
          'packages/shared/src/zcode-protocol-v4/index.ts') }));
        b.onResolve({ filter: /^@zcode\/shared\/zcode-protocol$/ }, () => ({ path: join(root,
          'packages/shared/src/zcode-protocol/index.ts') }));
        b.onResolve({ filter: /^zod$/ }, () => ({ path: join(root, 'node_modules/zod/index.js') }));
      },
    }],
  });
  return output;
}
