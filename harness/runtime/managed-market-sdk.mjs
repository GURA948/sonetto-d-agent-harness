import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bootMarketProfile, checkedMarketProfile, marketConfig, marketLock,
  marketMutationPresent } from './managed-market-profile.mjs';

const [profileId,patch,preset]=process.argv.slice(2);
const config=await marketConfig();
if (!config || config.profileId!==profileId || !['standard','minimal'].includes(preset) || !process.env.DSH_HOME)
  throw Error('market_authority_changed');
const release=await marketLock(config,false);
let runtime;
try {
  if (await marketMutationPresent(config)) throw Error('market_profile_unconfirmed');
  const snapshot=await checkedMarketProfile(config);
  const finishStartup=await marketLock(config,true,true);
  try { runtime=await bootMarketProfile(snapshot,{patches:[patch]}); }
  finally { await finishStartup(); }
  const state=runtime.ctx.get('profileContext');
  const selected=snapshot.inventory.filter(x=>x.selected).map(x=>x.bundleId);
  const liveNames=new Set([...runtime.ctx.loader.entries()].filter(entry=>entry.fiber?.uid!=null).map(entry=>entry.options.name));
  if (selected.every(name=>state.startedBundles.includes(name) && liveNames.has(name))) {
    const directory=join(config.root,'mounted');
    await mkdir(directory,{recursive:true});
    const generation=randomUUID();
    const path=join(directory,generation+'.tmp');
    await writeFile(path,JSON.stringify({profileId,inventoryRevision:snapshot.inventoryRevision,generation,preset,
      bundles:selected,observedAt:Date.now()}));
    await rename(path,join(directory,snapshot.inventoryRevision+'.json'));
  }
} catch (error) {
  try { await runtime?.shutdown.shutdown(1); }
  finally { await release(); }
  throw error;
}
// The SDK owns stdin/stdio shutdown. The kernel also releases this shared guard if it exits abruptly.
process.once('beforeExit',()=>{ void release(); });
