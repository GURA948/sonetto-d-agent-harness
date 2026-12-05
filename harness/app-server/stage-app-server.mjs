// Stages the managed app-server runtime into one directory: the app-server entry, catalog, both
// templates, the bound stdio transport + topic bridge, and the fixed sibling gateway bundle built
// from the same source/checkout. Source and test files are intentionally not staged.
// Callers must pass explicit { source, destination, checkout }; there is no implicit fallback.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { gatewayFiles, gatewayManifest, sha256 } from './installed-gateway.mjs';

export const RUNTIME_FILES = gatewayFiles.filter(name=>name!=='project-gateway.bundle.mjs');
const BUILDER = 'build-project-gateway.mjs';

// Only the managed runtime inputs are required; an incompatible override fails early with names.
export function missingAppServerRuntime(source) {
  const src = resolve(source);
  return [...RUNTIME_FILES, BUILDER].filter((name) => !existsSync(join(src, name)))
    .map((name) => join(src, name));
}

export async function stageAppServer({ source, destination, checkout } = {}) {
  if (!source || !destination || !checkout) {
    throw Error('stageAppServer requires { source, destination, checkout }');
  }
  const missing = missingAppServerRuntime(source);
  if (missing.length) throw Error('Missing app-server runtime file(s): ' + missing.join(', '));
  const src = resolve(source);
  const dest = resolve(destination);
  const { buildProjectGateway } = await import(pathToFileURL(join(src, BUILDER)).href);
  mkdirSync(dest, { recursive: true });
  const bundle = join(dest, 'project-gateway.bundle.mjs');
  await buildProjectGateway({ checkout: resolve(checkout), outfile: bundle }); // same source/checkout version
  for (const name of RUNTIME_FILES) copyFileSync(join(src, name), join(dest, name));
  return { destination: dest, bundle, files: [...RUNTIME_FILES, 'project-gateway.bundle.mjs'] };
}

/** Create an immutable candidate under resources/sonetto, then publish it in one rename. */
export async function stageInstalledGateway({source,resources,checkout,platform,arch}) {
  if (!isAbsolute(resources) || !['win32','linux'].includes(platform) || !['x64','arm64'].includes(arch))
    throw Error('Expected absolute resources directory and explicit target platform/architecture');
  mkdirSync(resources,{recursive:true});
  const destination=join(resources,'sonetto');
  if (existsSync(destination)) throw Error('Installed gateway staging destination already exists');
  const scratch=mkdtempSync(join(resources,'.sonetto-stage-'));
  try {
    const root=join(scratch,'sonetto');
    await stageAppServer({source,destination:join(root,'app-server'),checkout});
    const bytes=JSON.stringify(gatewayManifest(scratch,platform,arch))+'\n';
    writeFileSync(join(root,'gateway-manifest.json'),bytes,{flag:'wx'});
    renameSync(root,destination);
    return sha256(bytes);
  } finally { rmSync(scratch,{recursive:true,force:true}); }
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [resources,checkout,platform,arch]=process.argv.slice(2);
  console.log(await stageInstalledGateway({source:import.meta.dirname,resources,checkout,platform,arch}));
}
