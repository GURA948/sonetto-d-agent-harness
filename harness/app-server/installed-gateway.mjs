// Runs inside the bundled Host. The expected manifest digest comes from the Host build.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export const gatewayFiles = Object.freeze(['managed-closures.mjs', 'native-catalog.mjs', 'project-bound-stdio.mjs',
  'project-gateway.bundle.mjs', 'project-topic-bridge.mjs', 'server.mjs', 'template-create.json', 'template-frame.json']);

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function directory(path) {
  if (!lstatSync(path).isDirectory()) throw Error('sonetto.workbench.gateway_directory_invalid');
  return path;
}

function regularBytes(path) {
  const stat=lstatSync(path);
  if (!stat.isFile() || stat.nlink!==1) throw Error('sonetto.workbench.gateway_file_invalid');
  return readFileSync(path);
}

export function gatewayManifest(resources, platform, arch) {
  const root=directory(join(resources,'sonetto'));
  const app=directory(join(root,'app-server'));
  const entries=readdirSync(app).sort();
  if (entries.length!==gatewayFiles.length || entries.some((name,i)=>name!==gatewayFiles[i]))
    throw Error('sonetto.workbench.gateway_files_invalid');
  return {version:1,component:'project-app-server',platform,arch,files:Object.fromEntries(
    gatewayFiles.map(name=>[name,sha256(regularBytes(join(app,name)))]))};
}

export function resolveInstalledGateway(resources, expectedDigest, platform=process.platform, arch=process.arch) {
  if (!resources || !isAbsolute(resources) || !/^[a-f0-9]{64}$/.test(expectedDigest))
    throw Error('sonetto.workbench.gateway_pin_invalid');
  directory(resources);
  const root=directory(join(resources,'sonetto'));
  if (readdirSync(root).sort().join('/')!=='app-server/gateway-manifest.json')
    throw Error('sonetto.workbench.gateway_files_invalid');
  const bytes=regularBytes(join(root,'gateway-manifest.json'));
  if (sha256(bytes)!==expectedDigest) throw Error('sonetto.workbench.gateway_pin_mismatch');
  const actual=gatewayManifest(resources,platform,arch);
  if (bytes.toString()!==JSON.stringify(actual)+'\n') throw Error('sonetto.workbench.gateway_payload_mismatch');
  return join(realpathSync(root),'app-server','server.mjs');
}

// The installed desktop owns session storage externally even while setup is incomplete.
// Keep a revision of the exact binding used to open the Host; changing it requires a new Host.
export function installedBindingRevision(file, env) {
  const invalid=()=>new Error('sonetto.workbench.setup_required');
  try {
    if (!file || !isAbsolute(file) || file!==env.SONETTO_FUSED_PROJECT || file!==env.SONETTO_WORKBENCH_BINDING ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(env.SONETTO_WORKBENCH_PAIRING_TOKEN ?? '')) throw invalid();
    const bytes=regularBytes(file);
    if (env.SONETTO_INSTALLED_BINDING_SHA256 && sha256(bytes)!==env.SONETTO_INSTALLED_BINDING_SHA256) throw invalid();
    const config=JSON.parse(bytes);
    const origin=new URL(config.origin);
    if (origin.origin!==config.origin || origin.protocol!=='http:' || origin.hostname!=='127.0.0.1' ||
        Object.hasOwn(config,'pairingToken') || !isAbsolute(config.workspace) ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(config.session) ||
        !config.project?.trim() || !config.model?.trim()) throw invalid();
    return {revision:sha256(Buffer.concat([bytes,Buffer.from([0]),Buffer.from(env.SONETTO_WORKBENCH_PAIRING_TOKEN)])),
      origin:origin.origin, session:config.session, project:config.project};
  } catch { throw invalid(); }
}

export async function confirmInstalledPairing(binding, token) {
  try {
    for await (const rows of installedDirectory(binding.origin,token)) {
      if (rows.some(s=>s.id===binding.session && s.projectId===binding.project && s.canonicalRole==='Vertin' &&
          s.projectChat && !s.archived && !s.sourceSessionId && !s.projectTask)) return;
    }
  } catch { /* Invalid pairing and invalid directory both close admission. */ }
  throw Error('sonetto.workbench.pairing_unconfirmed');
}

export async function* installedDirectory(origin, token) {
  const url=new URL('/v1/sessions?directory=1&limit=200',origin);
  const seen=new Set();
  const signal=AbortSignal.timeout(8000);
  for(let page=0;page<100;page++) {
    const response=await fetch(url,{redirect:'error',signal,headers:{authorization:'Bearer '+token}});
    if (!response.ok) throw Error('directory_unavailable');
    const {directoryVersion,sessions,nextCursor}=await response.json();
    if (directoryVersion!==1 || !Array.isArray(sessions) || sessions.length>200) throw Error('invalid_directory');
    yield sessions;
    if (nextCursor===null) return;
    if (typeof nextCursor!=='string' || !nextCursor || nextCursor.length>2048 || seen.has(nextCursor)) throw Error('invalid_directory');
    seen.add(nextCursor);
    url.searchParams.set('cursor',nextCursor);
  }
  throw Error('directory_limit');
}
