import { lstat, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { bootMarketProfile, checkedMarketProfile, dshManager, dshMarket, leafBundle, marketConfig,
  marketLock, marketMutationPresent, mutationFile, packageName, versionId } from './managed-market-profile.mjs';

const version = 1;
const maxIndexBytes = 8*1024*1024;
const reply = (request, status, fields={}) => ({version,operationId:request.operationId,status,...fields});
const text = value => typeof value === 'string' ? value.slice(0,240) : '';

function listing(source, entry) {
  const entryId = entry.name;
  return {sourceId:source.id,entryId,title:text(entry.title?.en ?? entry.title) || entryId,
    description:text(entry.description?.en ?? entry.description),
    versions:(entry.versions ?? []).filter(row=>typeof row.version==='string' && versionId.test(row.version)).slice(0,100)
      .map(row=>({version:row.version,installable:installable(source,entryId,row)}))};
}

function installable(source, name, row) {
  return source.approved.some(item=>item.name===name && item.version===row.version) &&
    row.install?.spec === name+'@'+row.version && row.install?.registry === source.registry &&
    row.compatibility?.compatible !== false;
}

async function metadata(source, bundle) {
  const url = new URL(encodeURIComponent(bundle.name)+'/'+bundle.version,source.registry);
  try {
    const result = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(5000)});
    if (!result.ok || !result.body) return false;
    const reader=result.body.getReader(), parts=[];
    let size=0;
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.length;
      if (size>128*1024) { await reader.cancel(); return false; }
      parts.push(value);
    }
    const data=JSON.parse(Buffer.concat(parts));
    const tarball=new URL(data.dist?.tarball);
    return data.name===bundle.name && data.version===bundle.version && data.dist.integrity===bundle.integrity &&
      tarball.origin===url.origin && tarball.href.startsWith(source.registry) && leafBundle(data);
  } catch { return false; }
}

async function operation(config, snapshot, manager, market, input) {
  const reject = reason => reply(input,'rejected',{reason,inventoryRevision:snapshot.inventoryRevision});
  if (await marketMutationPresent(config)) return reply(input,'unknown',{reason:'market_profile_unconfirmed'});
  if (input.inventoryRevision!==snapshot.inventoryRevision) return reject('market_revision_conflict');
  const name=input.action==='install' ? input.entryId : input.bundleId;
  const existing=snapshot.inventory.find(row=>row.bundleId===name);
  if (existing && existing.version!==input.version) return reject('market_version_conflict');
  let run;
  if (input.action==='install') {
    const source=config.sources.find(row=>row.id===input.sourceId);
    const approved=source?.approved.find(row=>row.name===name && row.version===input.version);
    const entry=approved && await market.entry(source.index,name);
    const row=entry?.versions?.find(item=>item.version===input.version);
    if (!row || !installable(source,name,row)) return reject('market_package_not_approved');
    if (existing?.selected) return reply(input,'applied',{changed:false,inventoryRevision:snapshot.inventoryRevision});
    if (!await metadata(source,approved)) return reject('market_registry_metadata_rejected');
    const inspected=await manager.inspect(row.install.spec,{registry:source.registry});
    if (inspected.status!=='accepted' || inspected.kind!=='registry' || !inspected.bundle ||
        inspected.name!==name || inspected.version!==input.version) return reject('market_package_inspection_rejected');
    run=()=>manager.installBundle(row.install.spec,{requestId:input.operationId,saveExact:true,enabled:true,registry:source.registry});
  } else {
    if (!existing) return reply(input,'applied',{changed:false,inventoryRevision:snapshot.inventoryRevision});
    run=()=>manager.removeBundle(name);
  }
  const confirmation=await open(mutationFile(config),'wx');
  try {
    await confirmation.writeFile(JSON.stringify({operationId:input.operationId,inventoryRevision:snapshot.inventoryRevision}));
    await confirmation.sync();
  } finally { await confirmation.close(); }
  try {
    const operationResult=await run();
    const current=await checkedMarketProfile(config);
    const item=current.inventory.find(row=>row.bundleId===name);
    if (typeof operationResult.packageResult?.exitCode==='number' && operationResult.packageResult.exitCode!==0 &&
        current.inventoryRevision===snapshot.inventoryRevision) {
      await rm(mutationFile(config));
      return reject('market_package_failed');
    }
    if (operationResult.packageResult?.exitCode!==0 || (input.action==='install' ? item?.selected!==true : item!==undefined))
      throw Error('market_package_unconfirmed');
    const result=reply(input,'applied',{changed:true,application:'restart-required',inventoryRevision:current.inventoryRevision});
    const directory=join(config.root,'receipts');
    await mkdir(directory,{recursive:true});
    const saved=await open(join(directory,input.operationId+'.json'),'wx');
    try {
      await saved.writeFile(JSON.stringify({input,result}));
      await saved.sync();
    } finally { await saved.close(); }
    await rm(mutationFile(config));
    return result;
  } catch { return reply(input,'unknown',{reason:'market_package_unconfirmed'}); }
}

async function execute(config, input) {
  const {kind}=input;
  let release;
  try { release=await marketLock(config,kind==='change'); }
  catch (error) {
    if (kind==='change' && error.message==='market_profile_busy')
      return reply(input,'rejected',{reason:'market_profile_busy'});
    throw error;
  }
  let runtime;
  try {
    if (kind==='change' && await marketMutationPresent(config))
      return reply(input,'unknown',{reason:'market_profile_unconfirmed'});
    const snapshot=await checkedMarketProfile(config);
    const selected=config.sources.find(source=>source.id===input.sourceId);
    if (input.sourceId!==undefined && !selected)
      return kind==='change' ? reply(input,'rejected',{reason:'market_source_not_found'}) : {error:'market_source_not_found'};
    const source=selected ?? config.sources[0];
    const management=join(config.root,'management'), temporary=join(management,'tmp');
    await mkdir(temporary,{recursive:true});
    const npmrc=join(management,'npmrc'), global=join(management,'global-npmrc');
    await writeFile(npmrc,'ignore-scripts=true\n');
    await writeFile(global,'');
    // Proxy credentials belong to the catalog helper, outside the package manager environment and logs.
    const {HTTP_PROXY:_http,HTTPS_PROXY:_https,NO_PROXY:_bypass,...packageBase}=process.env;
    const packageEnv={...packageBase, NPM_CONFIG_USERCONFIG:npmrc,NPM_CONFIG_GLOBALCONFIG:global,
      npm_config_store_dir:join(config.root,'store'),npm_config_manage_package_manager_versions:'false',
      npm_config_verify_deps_before_run:'false',npm_config_registry:source.registry,npm_config_ignore_scripts:'true',
      npm_config_audit:'false',npm_config_fund:'false',npm_config_fetch_retries:'0',npm_config_update_notifier:'false',
      PATH:[config.shim,dirname(process.execPath),join(config.SystemRoot,'System32')].join(';'),
      SONETTO_DSH_PM_NODE:process.execPath};
    const patch=join(management,`admin-${process.pid}.json`);
    await writeFile(patch,JSON.stringify([{id:'llm-deepseek',disabled:true},{id:'sdk-app-startup',disabled:true},
      {id:'sdk-jsonrpc-server',disabled:true},{insert:[
        {id:'plugin-manager',name:dshManager(),config:{registry:source.registry,fallbackRegistries:[],inspectTimeoutMs:5000,idleTimeoutMs:12000}},
        {id:'plugin-market',name:dshMarket(),config:{indexes:[source.index],fetchTimeoutMs:5000,maxBytes:maxIndexBytes}},
      ]}]));
    try {
      const finishStartup=await marketLock(config,true,true);
      try {
        runtime=await bootMarketProfile(snapshot,{admin:true,patches:[patch],
          packageManager:{command:process.execPath,args:[config.pnpm],env:packageEnv}});
      } finally { await finishStartup(); }
      const manager=runtime.ctx.get('pluginManager'), market=runtime.ctx.get('pluginMarket');
      const inventory=(await manager.listBundles()).filter(row=>row.installed);
      if (snapshot.inventory.some(row=>!inventory.some(actual=>actual.name===row.bundleId && actual.version===row.version &&
          Boolean(actual.enabled)===row.selected))) throw Error('market_profile_invalid');
      const scope={version,profileId:config.profileId};
      if (kind==='change') return {...scope,...await operation(config,snapshot,manager,market,input)};
      if (kind==='entry') {
        const entry=await market.entry(source.index,input.entryId);
        return entry && packageName.test(entry.name) ? {...scope,entry:listing(source,entry)} : {error:'market_entry_not_found'};
      }
      const page=input.page ?? 0;
      const search=await market.search(source.index,{query:input.query,sort:{kind:'index'},offset:page*30,limit:30});
      return {...scope,inventoryRevision:snapshot.inventoryRevision,inventory:snapshot.inventory,
        sources:config.sources.map(({id,title})=>({sourceId:id,title})),sourceId:source.id,page,
        entries:(search.entries ?? []).filter(entry=>packageName.test(entry.name)).map(entry=>listing(source,entry)),
        total:search.total ?? 0,...await mountStatus(config,snapshot)};
    } finally {
      try { await runtime?.shutdown.shutdown(0); }
      finally { await rm(patch,{force:true}); }
    }
  } finally { await release(); }
}

async function mountStatus(config,snapshot) {
  if (await marketMutationPresent(config)) return {application:'unconfirmed'};
  try {
    const mount=JSON.parse(await readFile(join(config.root,'mounted',snapshot.inventoryRevision+'.json'),'utf8'));
    if (mount.profileId===config.profileId && mount.inventoryRevision===snapshot.inventoryRevision &&
        JSON.stringify(mount.bundles)===JSON.stringify(snapshot.inventory.filter(x=>x.selected).map(x=>x.bundleId)))
      return {application:'observed-loaded',mount};
  } catch { /* A new revision can be observed only by an actual SDK start. */ }
  const hasChanged=await lstat(join(config.root,'receipts')).then(stat=>stat.isDirectory(),()=>false);
  return {application: snapshot.inventory.length || hasChanged ? 'restart-required' : 'unobserved'};
}

const [input]=await once(process,'message');
let response;
try {
  const config=await marketConfig(process.env.SONETTO_DSH_MARKET_EXPECTED_ROOT,process.env.SONETTO_DSH_MARKET_CONFIG_SHA256);
  response=config && config.profileId===input.profileId
    ? input.kind==='probe' ? {version,profileId:config.profileId} : await execute(config,input)
    : {error:'market_authority_changed'};
} catch { response={error:'market_runtime_unavailable'}; }
process.send(response,()=>process.disconnect());
