import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiler = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const plugins = ['runtime-policy', 'pilot-tool', 'qq-pilot-tool'];
const cli = 'apps/cli/lib/bin.js';
const sdk = 'packages/sdk/client/lib/index.js';
const packages = {
  cordis: 'vendor/cordis',
  'dsh-tools': 'packages/core/tools',
  'dsh-llm': 'packages/llm/llm',
  'dsh-system-prompt': 'packages/core/system-prompt',
  'dsh-tool-executor-native': 'packages/core/tool-executor-native',
  'dsh-mcp-manager': 'packages/mcp/mcp-manager',
};

function hash(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function requireFile(path, name) {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`missing ${name}: ${path}`);
  }
}

function compile(config, options = []) {
  const result = spawnSync(process.execPath, [compiler, '-p', config, ...options], {
    cwd: root, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`TypeScript failed for ${basename(config)} (exit ${result.status ?? result.signal})`);
}

async function build() {
  const configured = process.env.SONETTO_DSH_INSTALL?.trim();
  if (!configured) throw new Error('set SONETTO_DSH_INSTALL to the pinned compiled rc.5 assembly');
  const assembly = resolve(configured);
  const paths = {};
  const rc5 = {};
  for (const [name, dir] of Object.entries(packages)) {
    const file = `${dir}/lib/types/index.d.ts`;
    const full = join(assembly, file);
    requireFile(full, 'rc.5 declaration');
    paths[`@deepseek-ai/${name}`] = [full];
    rc5[file] = hash(full);
  }
  for (const file of [cli, sdk]) {
    const full = join(assembly, file);
    requireFile(full, 'rc.5 entry');
    rc5[file] = hash(full);
  }
  for (const dir of Object.values(packages)) {
    for (const entry of ['package.json', 'lib/index.js']) {
      const file = `${dir}/${entry}`;
      const full = join(assembly, file);
      requireFile(full, 'rc.5 package material');
      rc5[file] = hash(full);
    }
  }
  for (const entry of ['package.json', 'lib/index.js', 'cordis.patch.yml']) {
    const file = `packages/bundle/sdk-minimal/${entry}`;
    const full = join(assembly, file);
    requireFile(full, 'rc.5 Profile material');
    rc5[file] = hash(full);
  }
  requireFile(compiler, 'repository TypeScript');

  const output = join(root, 'build', 'connectors');
  mkdirSync(output, { recursive: true });
  const work = mkdtempSync(join(output, 'tmp-'));
  try {
    const candidate = join(work, 'candidate');
    const dist = join(candidate, 'dist');
    const plugin = join(work, 'plugin');
    const settings = join(root, 'tsconfig.json');
    compile(settings, ['--noEmitOnError', '--outDir', dist]);
    const { PINNED_DSH_BIN_SHA256, PINNED_RC5_SDK_SHA256 } = await import(
      pathToFileURL(join(dist, 'dsh-candidate-host.js')).href
    );
    if (rc5[cli] !== PINNED_DSH_BIN_SHA256 || rc5[sdk] !== PINNED_RC5_SDK_SHA256) {
      throw new Error('rc.5 CLI/SDK SHA-256 does not match the pins in DshCandidateHost');
    }

    const config = join(work, 'tsconfig.rc5.json');
    writeFileSync(config, JSON.stringify({
      extends: settings,
      compilerOptions: { noEmitOnError: true, outDir: plugin, typeRoots: [join(root, 'node_modules', '@types')], paths },
      include: plugins.map(name => join(root, 'src', 'connectors', name + '.ts')),
      exclude: [],
    }));
    compile(config);
    for (const shared of ['catalog.js', 'policy.js', 'pilot-contract.js', 'connector-offer.js']) {
      const entry = `connectors/${shared}`;
      if (hash(join(dist, entry)) !== hash(join(plugin, entry))) {
        throw new Error(`H and rc.5 emitted different ${entry}`);
      }
    }
    for (const name of plugins) {
      const entry = `connectors/${name}.js`;
      copyFileSync(join(plugin, entry), join(dist, entry));
    }
    copyFileSync(join(root, 'src', 'connectors', 'qq-pilot-model.mjs'), join(dist, 'connectors', 'qq-pilot-model.mjs'));
    const fixture = 'test/fixtures/hub-preview-model.mjs';
    mkdirSync(join(candidate, 'test', 'fixtures'), { recursive: true });
    copyFileSync(join(root, fixture), join(candidate, fixture));

    const files = {};
    const entries = readdirSync(dist, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name).slice(candidate.length + 1).replaceAll('\\', '/'));
    for (const file of [...entries, fixture].sort()) files[file] = hash(join(candidate, file));
    const typescript = JSON.parse(readFileSync(join(root, 'node_modules/typescript/package.json'), 'utf8')).version;
    const manifest = {
      node: process.versions.node, typescript,
      hLockSha256: hash(join(root, 'pnpm-lock.yaml')),
      rc5, files,
    };
    writeFileSync(join(candidate, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

    const published = join(output, basename(work).replace(/^tmp-/, 'run-'));
    renameSync(candidate, published);
    console.log(`Connector candidate: ${published}`);
    console.log(`Manifest SHA-256: ${hash(join(published, 'manifest.json'))}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  await build();
} catch (error) {
  console.error(`build:connectors: ${error.message}`);
  process.exitCode = 1;
}
