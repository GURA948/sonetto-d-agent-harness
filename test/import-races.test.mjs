import test from 'node:test';
import assert from 'node:assert/strict';
import {request,until} from './helpers.mjs';
import {campusFixture,csvInput} from './p2c-helpers.mjs';
import {loadTrialClient,openTrialDom,openSecondary} from './p1d-helpers.mjs';
import xlsx from 'node-xlsx';
import {csvRows} from '../dist/csv.js';
for(const change of ['file','worksheet','content','metadata']) test(`late preview cannot be confirmed after ${change} invalidation`,async t=>{
 const f=await campusFixture(t);f.chat.createSession({});const Client=await loadTrialClient();
 const captured=Promise.withResolvers(),release=Promise.withResolvers();let hold=true,confirmCalls=0;
 const client=new Client(async(path,init={})=>{const response=await request(f.api,init.method,path,init.body);if(path.endsWith('/confirm'))confirmCalls++;if(hold&&path.endsWith('/imports/preview')){hold=false;captured.resolve();await release.promise;}return {ok:response.status<400,status:response.status,json:async()=>response.body};});
 await client.refresh();const a=csvInput();const pending=client.previewImport(a.filename,a.content,a.metadata);await captured.promise;
 client.clearImportPreview();release.resolve();assert.equal(await pending,false);assert.equal(client.getSnapshot().importPreview,null);assert.equal(await client.confirmImport(),false);assert.equal(confirmCalls,0);assert.equal(f.imports.currentVersion(),null);
 const b={...a,filename:'另一份.csv',content:a.content.replace('fiction-a','fiction-new').replace('虚构纸桥,设计','虚构新表课程')};assert.equal(await client.previewImport(b.filename,b.content,b.metadata),true);assert.equal(await client.confirmImport(),true);assert.equal(f.imports.current().rows[0].id,'fiction-new');
});
for(const kind of ['file','worksheet','content'])test(`shipped picker invalidates pending preview when changing ${kind}`,async t=>{
 const f=await campusFixture(t);f.chat.createSession({});const captured=Promise.withResolvers(),release=Promise.withResolvers();let held=false;
 const dom=await openTrialDom(t,f.api,f.now,w=>{const fetch=w.fetch.bind(w);w.fetch=async(...args)=>{const response=await fetch(...args);if(!held&&args[0].endsWith('/imports/preview')){held=true;captured.resolve();await release.promise;}return response;};});
 const {document,click}=dom;const emit=(node,type)=>{const e=document.createEvent('Event');e.initEvent(type,true,true);node.dispatchEvent(e);};
 await until(()=>document.querySelector('.suggestions button')&&!document.querySelector('.suggestions button').disabled);await openSecondary(dom,'campus');
 const picker=await until(()=>document.querySelector('[aria-label="选择合成课表 CSV"]'));const a=csvInput();const bytes=xlsx.build([{name:'表A',data:csvRows(a.content).map(r=>r.cells)},{name:'表B',data:csvRows(a.content.replace('fiction-a','fiction-b-new')).map(r=>r.cells)}],{writeOptions:{bookType:'biff8'}});
 Object.defineProperty(picker,'files',{configurable:true,value:[{name:'虚构.xls',size:bytes.length,arrayBuffer:async()=>bytes}]});emit(picker,'change');const select=await until(()=>document.querySelector('[aria-label="选择 XLS 工作表"]'));select.value='0';emit(select,'change');await until(()=>document.querySelector('#csv-content'));emit(document.querySelector('.import-form'),'submit');await captured.promise;
 if(kind==='worksheet'){select.value='1';emit(select,'change');}else if(kind==='content'){const area=document.querySelector('#csv-content');Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(area,area.value.replace('fiction-a','fiction-content-new'));emit(area,'input');}else{Object.defineProperty(picker,'files',{value:[{name:'新表.csv',size:a.content.length,text:async()=>a.content.replace('fiction-a','fiction-file-new')}]});emit(picker,'change');}
 const expected=kind==='worksheet'?'fiction-b-new':kind==='content'?'fiction-content-new':'fiction-file-new';await until(()=>document.querySelector('#csv-content')?.value.includes(expected));release.resolve();await until(()=>!document.querySelector('.preview-import').disabled);assert.ok(!document.querySelector('.confirm-import'));assert.equal(f.imports.currentVersion(),null);
 emit(document.querySelector('.import-form'),'submit');await until(()=>document.querySelector('.confirm-import')&&!document.querySelector('.confirm-import').disabled);click(document.querySelector('.confirm-import'));await until(()=>f.imports.currentVersion());assert.equal(f.imports.current().rows[0].id,expected);
});
test('late authorized confirmation cannot replace a new draft',async t=>{const f=await campusFixture(t);f.chat.createSession({});const Client=await loadTrialClient(),captured=Promise.withResolvers(),release=Promise.withResolvers();const client=new Client(async(path,init={})=>{const response=await request(f.api,init.method,path,init.body);if(path.endsWith('/confirm')){captured.resolve();await release.promise;}return {ok:response.status<400,status:response.status,json:async()=>response.body};});await client.refresh();const a=csvInput();await client.previewImport(a.filename,a.content,a.metadata);const pending=client.confirmImport();await captured.promise;client.clearImportPreview();release.resolve();await pending;assert.equal(client.getSnapshot().importPreview,null);assert.equal(f.imports.current().rows[0].id,'fiction-a');});
test('synthetic Office sample bytes stay stable across wall-clock ticks',async t=>{const {sampleFiles}=await import('../dist/sample-files.js');t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-13T00:00:00Z')});const first=sampleFiles();t.mock.timers.tick(60000);assert.deepEqual(sampleFiles(),first);});
