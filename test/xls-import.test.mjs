import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import xlsx from 'node-xlsx';
import {extractXls} from '../dist/xls-import.js';
import {CSV_COLUMNS} from '../dist/timetable-import.js';
import {csvRows} from '../dist/csv.js';
import {request} from './helpers.mjs';
import {campusFixture,csvInput} from './p2c-helpers.mjs';
const rows=[ [...CSV_COLUMNS], ['fiction-a','虚构纸桥,"设计',5,'1-4','1-2','08:00','09:40','虚构星河楼','A-103'] ];
function input(sheets=[{name:'虚构明细',data:rows}]) { const bytes=xlsx.build(sheets,{writeOptions:{bookType:'biff8'}}); assert.equal(bytes.subarray(0,8).toString('hex'),'d0cf11e0a1b11ae1'); return {filename:'合成.xls',base64:bytes.toString('base64'),synthetic:true}; }
test('actual BIFF8 XLS preserves Chinese, times and quoting across explicit preview and confirmation',async t=>{
 const f=await campusFixture(t),session=f.chat.createSession({});
 const result=await request(f.api,'POST','/v1/timetable/imports/xls',input()); assert.equal(result.status,200);
 assert.deepEqual(csvRows(result.body.sheets[0].content).map(r=>r.cells),rows.map(r=>r.map(String)));
 assert.equal(f.reminders.imports.currentVersion(),null);
 const preview=(await request(f.api,'POST','/v1/timetable/imports/preview',{...csvInput(),filename:'合成.xls.csv',content:result.body.sheets[0].content})).body;
 assert.equal(preview.canConfirm,true);assert.equal(f.reminders.imports.currentVersion(),null);
 assert.equal((await request(f.api,'POST',`/v1/timetable/imports/${preview.id}/confirm`,{sessionId:session.id,version:preview.version,decision:'confirm'})).status,200);
 assert.equal((await f.timetable.query('today')).lessons[0].name,'虚构纸桥,"设计');
});
test('multiple worksheets are returned separately without silently selecting or combining',async()=>{
 const result=await extractXls(input([{name:'第一表',data:rows},{name:'第二表',data:[...rows.slice(0,1),['fiction-b','虚构二号',5,'1','1','10:00','11:00','虚构楼','']]}]));
 assert.deepEqual(result.sheets.map(r=>r.name),['第一表','第二表']);assert.ok(!result.sheets[0].content.includes('fiction-b'));
});
test('XLS startup gets its own deadline and a stalled parser is retryable',async()=>{
 const moduleUrl=new URL('../dist/xls-import.js',import.meta.url).href;
 for (const stage of ['startup','parse']) {
  const hook=`import {registerHooks} from 'node:module';
   registerHooks({load(url,context,next) {
    const loaded=next(url,context);
    if (!url.endsWith('/xls-import-worker.js')) return loaded;
    const original=String(loaded.source);
    const source=${JSON.stringify(stage)}==='startup'
     ? 'await new Promise(resolve=>setTimeout(resolve,5300));\\n'+original
     : original.replace('const workbook = Buffer.from(input);', 'setInterval(()=>{},1000); return;');
    return {...loaded,source};
   }});`;
  const script=`import {extractXls} from ${JSON.stringify(moduleUrl)};
   try {
    const result=await extractXls(${JSON.stringify(input())});
    console.log(result.sheets[0].name);
   } catch (error) { console.log(JSON.stringify({code:error.code,status:error.status})); }`;
  const {stdout}=await promisify(execFile)(process.execPath,[
   '--import','data:text/javascript,'+encodeURIComponent(hook),'--eval',script,
  ],{timeout:30000});
  if (stage==='startup') assert.equal(stdout.trim(),'虚构明细');
  else assert.deepEqual(JSON.parse(stdout),{code:'xls_timeout',status:503});
 }
});
test('XLS rejects corrupt, disguised, oversize and structural limits without retaining input',async()=>{
 const valid=input();
 for(const bad of [{...valid,synthetic:false},{...valid,filename:'../a.xls'},{...valid,base64:'!!!!'}, {...valid,base64:Buffer.from('csv not xls').toString('base64')},{...valid,base64:Buffer.from(valid.base64,'base64').subarray(0,100).toString('base64')},{...valid,base64:Buffer.alloc(524289).toString('base64')}]) await assert.rejects(extractXls(bad));
 for(const sheets of [[{name:'too many',data:Array.from({length:202},()=>rows[0])}],[{name:'wide',data:[Array(10).fill('x')]}],Array.from({length:17},(_,i)=>({name:String(i),data:rows}))]) await assert.rejects(extractXls(input(sheets)));
 assert.equal((await extractXls(valid)).sheets.length,1);
});
test('sparse late rows cannot be silently truncated by parser row limits',async()=>{const data=[...rows];data[300]=rows[1];await assert.rejects(extractXls(input([{name:'稀疏明细',data}])));});
test('parallel parsing is bounded; invalid grid header remains an unconfirmable preview',async t=>{
 const pending=extractXls(input());await assert.rejects(extractXls(input()),e=>e.code==='xls_busy');await pending;
 const f=await campusFixture(t);const parsed=await extractXls(input([{name:'网格',data:[['星期一','星期二'],['虚构语文','虚构数学']]}]));
 const preview=(await request(f.api,'POST','/v1/timetable/imports/preview',{...csvInput(),content:parsed.sheets[0].content})).body;assert.equal(preview.canConfirm,false);assert.equal(f.reminders.imports.currentVersion(),null);
});
test('shipped XLS picker requires explicit sheet choice, then editable preview and confirmation',async t=>{
 const {openTrialDom,openSecondary}=await import('./p1d-helpers.mjs');const {until}=await import('./helpers.mjs');
 const f=await campusFixture(t);f.chat.createSession({});const {document,click}=await openTrialDom(t,f.api,f.now);
 await until(()=>document.querySelector('.suggestions button')&&!document.querySelector('.suggestions button').disabled);await openSecondary({document,click},'campus');
 const picker=await until(()=>document.querySelector('[aria-label="选择合成课表 CSV"]'));const bytes=Buffer.from(input().base64,'base64');
 Object.defineProperty(picker,'files',{value:[{name:'虚构.xls',size:bytes.length,arrayBuffer:async()=>bytes}]});
 const emit=(node,type)=>{const e=document.createEvent('Event');e.initEvent(type,true,true);node.dispatchEvent(e);};emit(picker,'change');
 const select=await until(()=>document.querySelector('[aria-label="选择 XLS 工作表"]'));
 assert.ok(!document.querySelector('#csv-content'));assert.equal(document.querySelector('.preview-import').disabled,true);assert.equal(f.imports.currentVersion(),null);
 select.value='0';emit(select,'change');await until(()=>document.querySelector('#csv-content')?.value.includes('fiction-a'));
 emit(document.querySelector('.import-form'),'submit');await until(()=>document.querySelector('.confirm-import')&&!document.querySelector('.confirm-import').disabled);
 assert.equal(f.imports.currentVersion(),null);click(document.querySelector('.confirm-import'));await until(()=>f.imports.currentVersion());assert.match(document.querySelector('.import-preview').textContent,/虚构纸桥/);
});
