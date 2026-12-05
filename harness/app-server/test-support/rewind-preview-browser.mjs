import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// The actual file-summary component, schema-projected header and real bound stdio preview
// are supplied by the integration test. Only the legacy apply compatibility gate uses a fixture.
export async function startRewindBrowser(t,native,executablePath) {
  const {build}=createRequire(join(native,'package.json'))('esbuild');
  const {chromium}=createRequire(join(native,'packages/desktop/package.json'))('playwright-core');
  const entry=`import React from 'react';
import {createRoot} from 'react-dom/client';
import {ZCodeIntlProvider} from '@/i18n/IntlProvider';
import {ConversationFileSummaryPanel} from '@/v4/ConversationFileSummaryPanel';
import {pendingCommandRegistry} from '@/v4/pendingCommandRegistry';
const root=createRoot(document.getElementById('root'));
window.renderPanel=(header,sessionId,legacy,managed=false,workspacePath="/workspace")=>{
 const context={workspacePath,sessionId,theme:'dark',previewFileRewind:async target=>{
   const value=await window.query(target);window.received=value;return value;
 },...(managed?{applyManagedFileRewind:async(target,managedPreviewId)=>{
   const commandId=crypto.randomUUID(),payload={target,managedPreviewId};
   const envelope={sessionId,commandId,clientId:"chromium",issuedAt:Date.now(),workspace:{workspacePath},type:"applyFileRewind",payload};
   pendingCommandRegistry.record(envelope,{workspace:{workspacePath}});
   const ack=await window.applyCommand(commandId,payload);
   pendingCommandRegistry.applyAck(envelope,ack);return ack;
 },recoverFileRewind:target=>pendingCommandRegistry.readFileRewind(sessionId,workspacePath,undefined,target,window.receipts)}:{}),...(legacy?{applyFileRewind:async()=>{window.applied++;return {status:'accepted',result:{type:'applyFileRewind',applied:!window.stockFailure,preview:window.received,response:'Stock undo was refused'}};}}:{})};
 root.render(<ZCodeIntlProvider initialLocale="zh-CN"><ConversationFileSummaryPanel header={header} context={context}/></ZCodeIntlProvider>);
};`;
  const bundle=await build({stdin:{contents:entry,resolveDir:native,loader:'tsx'},absWorkingDir:native,
    tsconfig:join(native,'packages/ui/tsconfig.json'),jsx:'automatic',bundle:true,write:false,
    format:'iife',platform:'browser',alias:{'@':join(native,'packages/ui/src')},
    define:{'process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},
    loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl','.ttf':'empty','.woff2':'empty'},logLevel:'silent'});
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox','--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await browser.newPage({offline:true});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('http://localhost/preview',route=>route.fulfill({contentType:'text/html',body:'<main id="root"></main>'}));
  const reload=async()=>{
    await page.goto('http://localhost/preview');
    await page.addScriptTag({content:bundle.outputFiles[0].text});
  };
  await reload();
  let read,applyCommand,receipts;
  await page.exposeFunction("applyCommand",(...args)=>applyCommand(...args));
  await page.exposeFunction("receipts",(...args)=>receipts(...args));
  await page.exposeFunction('query',target=>read(target));
  return {
    async managed({row,id,workspace,preview,apply,query,cold=false,open=true}) {
      if(cold) await reload();
      read=preview; applyCommand=apply; receipts=query;
      await page.evaluate(([row,id,ws])=>{window.received=null;window.renderPanel(row,id,false,true,ws)},[row,id,workspace]);
      if(open) await page.getByRole('button',{name:'查看撤销预览',exact:true}).click();
    },
    async safe(){await page.waitForFunction(()=>Boolean(window.received?.managedPreviewId));return page.evaluate(()=>window.received);},
    async refuseStock(){
      await page.evaluate(()=>{window.stockFailure=true});
      const dialog=page.getByRole('dialog');
      await dialog.getByRole('button',{name:'撤销文件',exact:true}).click();
      await dialog.getByText('Stock undo was refused',{exact:true}).waitFor();
      await page.evaluate(()=>{window.stockFailure=false;window.applied=0});
    },
    async confirm(){await page.getByRole('dialog').getByRole('button',{name:'撤销文件',exact:true}).click();},
    async status(text){try{await page.getByRole('status').filter({hasText:text}).waitFor();}catch{assert.fail(JSON.stringify({text,errors,page:await page.locator('body').innerText()}));}},
    async noStatus(){assert.equal(await page.getByRole('status').count(),0);},
    async open(row,sessionId,callback,legacy=false){
      read=callback;
      await page.evaluate(([row,id,legacy])=>{window.received=null;window.applied=0;window.renderPanel(row,id,legacy);},[row,sessionId,legacy]);
      const button=page.getByRole('button',{name:legacy?'撤销':'查看撤销预览',exact:true});
      await button.focus();
      if(legacy) await button.press('Enter'); else await button.click();
      await page.getByRole('dialog').waitFor();
    },
    async finish(legacy=false){
      await page.waitForFunction(()=>window.received);
      const preview=await page.evaluate(()=>window.received);
      const dialog=page.getByRole('dialog');
      for(const item of [...preview.safeFiles,...preview.unsafeFiles])
        await dialog.getByText(item.path,{exact:true}).waitFor();
      const apply=dialog.getByRole('button',{name:'撤销文件',exact:true});
      if(legacy) {
        await apply.click();
        assert.equal(await page.evaluate(()=>window.applied),1);
      } else {
        assert.equal(await apply.count(),0);
        for(const file of preview.safeFiles) await dialog.getByText(file.action==='restore'?'恢复原内容':'删除新建文件',{exact:true}).first().waitFor();
        await dialog.getByRole('button',{name:'关闭',exact:true}).first().click();
        assert.equal(await page.evaluate(()=>window.applied),0);
      }
      await dialog.waitFor({state:'hidden'});
      assert.deepEqual(errors,[]);
      return preview;
    },
  };
}
