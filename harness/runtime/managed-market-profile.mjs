import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Lock, lock, tryLock } from '@lickle/lock';

const require = createRequire(import.meta.url);
export const installAnchor = require.resolve('@deepseek-ai/dsh/package.json');
const dsh = createRequire(installAnchor);
const marketBundle = createRequire(dsh.resolve('@deepseek-ai/dsh-experimental-plugin-market-bundle/package.json'));
const load = (request, from = dsh) => import(pathToFileURL(from.resolve(request)).href);
export const dshMarket = () => marketBundle.resolve('@deepseek-ai/dsh-plugin-market');
export const dshManager = () => dsh.resolve('@deepseek-ai/dsh-plugin-manager');
export const baseBundle = '@deepseek-ai/dsh-sdk-minimal';
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const id = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const packageName = /^(?:@[a-z0-9][a-z0-9._-]{0,49}\/)?[a-z0-9][a-z0-9._-]{0,99}$/;
export const versionId = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const integrity = /^sha512-[A-Za-z0-9+/]{86}==$/;
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
const validKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
const canonicalUrl = (value, registry) => {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname)) ||
      (registry && !url.pathname.endsWith('/'))) throw Error('market_invalid_source');
  return url.href;
};

export async function marketConfig(expectedRoot, expectedDigest) {
  const file = process.env.SONETTO_DSH_MARKET_CONFIG;
  if (process.platform !== 'win32' || !file) return null;
  if (process.version !== 'v24.14.0' || !isAbsolute(file)) throw Error('market_runtime_unavailable');
  const { SystemRoot } = process.env;
  if (!SystemRoot || !isAbsolute(SystemRoot)) throw Error('market_runtime_unavailable');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 128 * 1024) throw Error('market_invalid_config');
  const bytes = await readFile(file);
  if (expectedDigest && hash(bytes)!==expectedDigest) throw Error('market_authority_changed');
  const config = JSON.parse(bytes);
  if (!validKeys(config,['version','hostId','profileRoot','sources']) || config.version !== 1 ||
      !/^[a-zA-Z0-9_-]{16,128}$/.test(config.hostId) || typeof config.profileRoot !== 'string' ||
      !isAbsolute(config.profileRoot) || expectedRoot && !samePath(resolve(config.profileRoot),resolve(expectedRoot)) ||
      !Array.isArray(config.sources) || !config.sources.length || config.sources.length > 10) throw Error('market_invalid_config');
  const root = resolve(config.profileRoot);
  if (!samePath(await realpath(dirname(root)),dirname(root)) || !samePath(dirname(resolve(file)),dirname(root)))
    throw Error('market_invalid_config');
  const ids = new Set(), approved = new Map();
  for (const source of config.sources) {
    if (!validKeys(source,['id','title','index','registry','approved']) || typeof source.id !== 'string' ||
        !id.test(source.id) || ids.has(source.id) || typeof source.title !== 'string' || !source.title.trim() ||
        source.title.length > 100 || !Array.isArray(source.approved) || source.approved.length > 100)
      throw Error('market_invalid_source');
    ids.add(source.id);
    source.index = canonicalUrl(source.index,false);
    source.registry = canonicalUrl(source.registry,true);
    for (const entry of source.approved) {
      if (!validKeys(entry,['name','version','integrity']) || typeof entry.name !== 'string' || !packageName.test(entry.name) ||
          entry.name.startsWith('@deepseek-ai/') || typeof entry.version !== 'string' || !versionId.test(entry.version) ||
          typeof entry.integrity !== 'string' || !integrity.test(entry.integrity) || approved.has(entry.name+'@'+entry.version))
        throw Error('market_invalid_approval');
      approved.set(entry.name+'@'+entry.version,entry);
    }
  }
  const resources = dirname(dirname(process.execPath));
  const pnpm = join(resources,'pm','pnpm','pnpm.cjs');
  const shim = join(resources,'pm','npm-shim');
  if (!samePath(process.execPath,join(resources,'node','node.exe')) ||
      hash(await readFile(pnpm)) !== 'c603fa18759d4c4d7d7170c9b79cf33304d0d07c8ce73d9a6ed06679a5ba662b' ||
      hash(await readFile(join(shim,'npm','bin','npm-cli.js'))) !== '3ce7cba6f5128dd5f54c98b6a5036b0f850496878cc2e21044b675fe3c594e3e' ||
      !(await lstat(join(shim,'npm.cmd'))).isFile() || !(await lstat(join(dirname(pnpm),'worker.js'))).isFile())
    throw Error('market_runtime_unavailable');
  return {...config,root,approved,pnpm,shim,SystemRoot,profileId:hash(JSON.stringify([config.hostId,root.toLowerCase()]))};
}

export async function marketLock(config, exclusive, startup=false) {
  await mkdir(config.root,{recursive:true});
  if (!samePath(await realpath(config.root),config.root)) throw Error('market_invalid_config');
  const fd = await open(join(config.root,startup?'startup.lock':'profile.lock'),'a+');
  try {
    const mode=exclusive ? Lock.Exclusive : Lock.Shared;
    const guard = startup ? await lock(fd,mode,{timeout:10000,pollMs:100}) : await tryLock(fd,mode);
    if (!guard) throw Error('market_profile_busy');
    return async () => { try { await guard.drop(); } finally { await fd.close(); } };
  } catch (error) {
    await fd.close();
    throw error;
  }
}

const optional = file => readFile(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
const yaml = dsh.resolve('@deepseek-ai/dsh-app-boot/package.json');
export async function checkedMarketProfile(config) {
  const directory = join(config.root,'profile');
  const manifestBytes = await optional(join(directory,'package.json'));
  const lockBytes = await optional(join(directory,'pnpm-lock.yaml'));
  const manifest = manifestBytes ? JSON.parse(manifestBytes) : {};
  const deps = Object.entries(manifest.dependencies ?? {});
  const bundles = manifest.dsh?.profile?.bundles ?? [baseBundle];
  if (!Array.isArray(bundles) || !bundles.includes(baseBundle) || new Set(bundles).size !== bundles.length ||
      bundles.some(name => name !== baseBundle && !deps.some(([dep]) => dep === name))) throw Error('market_profile_invalid');
  const lock = lockBytes ? createRequire(yaml)('js-yaml').load(lockBytes.toString()) : {};
  const graph = Object.keys(lock?.packages ?? {});
  // pnpm prepends the profile's .bin directory before forwarding commands to npm.
  // This profile loads Cordis bundles only, so no package owns a management executable.
  const bins=await readdir(join(directory,'node_modules','.bin')).catch(error=>{
    if (error.code!=='ENOENT') throw error;
    return [];
  });
  if (bins.length) throw Error('market_profile_invalid');
  for (const [name,version] of deps) {
    const coordinate = name+'@'+version;
    const approved = config.approved.get(coordinate);
    if (!approved || lock?.packages?.[coordinate]?.resolution?.integrity !== approved.integrity ||
        !graph.includes(coordinate)) throw Error('market_profile_invalid');
    const artifact = JSON.parse(await readFile(join(directory,'node_modules',name,'package.json'),'utf8'));
    if (artifact.name !== name || artifact.version !== version || !leafBundle(artifact)) throw Error('market_profile_invalid');
  }
  if (graph.length !== deps.length) throw Error('market_profile_invalid');
  const inventory = deps.map(([bundleId,version])=>({bundleId,version,selected:bundles.includes(bundleId)}))
    .sort((a,b)=>a.bundleId.localeCompare(b.bundleId));
  return { directory, inventory, inventoryRevision: hash(JSON.stringify([inventory,lockBytes && hash(lockBytes)])) };
}

export function leafBundle(manifest) {
  return Boolean(manifest.dsh?.bundle) && !manifest.directories?.bin && ['dependencies','optionalDependencies',
    'peerDependencies','bundleDependencies','bundledDependencies','scripts','bin'].every(key=>!Object.keys(manifest[key]??{}).length);
}

export const mutationFile = config => join(config.root,'market-mutation.json');
export async function marketMutationPresent(config) { return Boolean(await optional(mutationFile(config))); }

export async function bootMarketProfile(snapshot, { admin=false, patches, packageManager } = {}) {
  const { initProfile, loadProfileDirectory } = await load('@deepseek-ai/dsh-app-boot');
  const { createLaunchEnvironmentSnapshot } = await load('@deepseek-ai/dsh-launch-environment');
  const { runProfile } = await load('@deepseek-ai/dsh/profile-boot',require);
  initProfile(snapshot.directory,[baseBundle]);
  const profile = loadProfileDirectory('dsh',snapshot.directory,installAnchor);
  if (admin) {
    profile.layers = profile.layers.filter(layer=>layer.packageName === baseBundle);
    profile.patches = [];
    if (profile.layers.length !== 1) throw Error('market_profile_invalid');
  }
  return runProfile({environment:createLaunchEnvironmentSnapshot([{source:'process',values:process.env}]),
    profile:'sdk-minimal',resolvedProfile:{profile,installAnchor},patchFiles:patches,args:[],packageManager});
}
