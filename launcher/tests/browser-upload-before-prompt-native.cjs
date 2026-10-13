'use strict';
// Local synthetic UI; no ChatGPT session, credentials, network, or semantic task.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {app,BrowserWindow,session,webContents}=require('electron');
const repo=path.resolve(__dirname,'../..'),out=process.argv[2],sourcePath=process.argv[3];
assert(out&&path.isAbsolute(out));assert(sourcePath&&path.isAbsolute(sourcePath));
const save=(n,v)=>fs.writeFileSync(path.join(out,n),JSON.stringify(v,null,2)+'\n',{flag:'wx'});
const result={scope:'Actual product attachment and prompt methods, synthetic Electron UI only',sourcePath,cases:[],errors:[],networkRequests:0};
for(const name of ['userData','sessionData','temp','crashDumps']){const dir=path.join(out,'data',name);fs.mkdirSync(dir,{recursive:true});app.setPath(name,dir);}
app.commandLine.appendSwitch('remote-debugging-address','127.0.0.1');app.commandLine.appendSwitch('remote-debugging-port','29743');app.commandLine.appendSwitch('disable-background-networking');
const guard=s=>{s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const blocked=d.url!=='about:blank';if(blocked)result.networkRequests++;cb({cancel:blocked});});};
app.on('session-created',guard);app.on('window-all-closed',()=>{});app.on('quit',(_e,exitCode)=>save('quit.json',{at:new Date().toISOString(),exitCode}));
let win,browser,finished=false;
async function finish(error){if(finished)return;finished=true;clearTimeout(watchdog);if(error)result.errors.push(String(error.stack||error));try{if(browser)await browser.close();if(win&&!win.isDestroyed()){const closed=new Promise(r=>win.once('closed',r));win.close();await closed;}result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingWebContents=webContents.getAllWebContents().length;assert.equal(result.remainingWindows,0);assert.equal(result.remainingWebContents,0);}catch(e){result.errors.push(String(e));}result.at=new Date().toISOString();result.passed=result.cases.length;result.status=result.errors.length?'FAIL':'PASS';save('result.json',result);app.quit();}
const watchdog=setTimeout(()=>void finish(Error('LOCAL_FIXTURE_50_SECOND_BOUND')),50000);process.on('uncaughtException',finish);process.on('unhandledRejection',finish);
app.whenReady().then(async()=>{
 assert.equal(process.versions.electron,'41.7.1');guard(session.defaultSession);
 win=new BrowserWindow({show:false,width:940,height:600,webPreferences:{partition:'q30-local-upload',sandbox:true,contextIsolation:true,nodeIntegration:false}});win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());await win.loadURL('about:blank');
 const {chromium}=require(path.join(repo,'node_modules/playwright-core'));browser=await chromium.connectOverCDP('http://127.0.0.1:29743');const pages=browser.contexts().flatMap(c=>c.pages());assert.equal(pages.length,1);const page=pages[0];
 const ts=require(path.join(repo,'node_modules/typescript')),text=fs.readFileSync(sourcePath,'utf8'),tree=ts.createSourceFile('worker.ts',text,ts.ScriptTarget.Latest,true),cls=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==='ChatGptBrowserWorker');
 const names=['attachFiles','attachTransportPlan','attachPrompt','insertPromptText'],methods=names.map(name=>cls.members.find(n=>n.name?.getText(tree)===name).getText(tree)),err=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==='ChatGptPromptAttachmentError');
 const js=ts.transpileModule(`${err.getText(tree)}\nclass Harness {${methods.join('\n')}}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const Harness=new Function('chatGptPromptFilePayloads','CHATGPT_SEND_BUTTON_SELECTOR','CHATGPT_PROMPT_INSERT_CHUNK_CHARS',js+';return Harness;')((p,files=[])=>[...files,...p.images],'#send',16000);
 const worker=new Harness();worker.activeComposer=async()=>page.locator('textarea');worker.assertPromptAttached=async(_p,expected)=>assert.equal(await page.locator('textarea').inputValue(),expected);
 for(const roleButton of [false,true]){
  let choosers=0;const onChooser=()=>choosers++;page.on('filechooser',onChooser);
  await page.setContent('<form><textarea></textarea><button type="button" id="add">添加文件等内容</button><button type="button" id="send" disabled>send</button><div id="tiles"></div></form><div id="menu" hidden><div id="slot"></div></div><div id="overlay" hidden style="position:fixed;inset:0;z-index:5;background:#fff"></div>');
  await page.evaluate(roleButton=>{
   window.fixture={opens:0,activations:0,changes:0,keys:0,files:[],textEvents:0};const menu=document.querySelector('#menu'),upload=document.createElement(roleButton?'div':'button');upload.id='upload';upload.setAttribute('role','button');upload.tabIndex=0;if(!roleButton)upload.type='button';upload.textContent='添加照片和文件 从计算机上传';document.querySelector('#slot').append(upload);
   document.querySelector('#add').onclick=()=>{window.fixture.opens++;menu.hidden=false;};
   menu.onkeydown=e=>{if(e.key==='Enter'){window.fixture.keys++;e.preventDefault();e.stopPropagation();menu.hidden=true;}};
   document.querySelector('textarea').oninput=()=>{window.fixture.textEvents++;if(document.querySelector('textarea').value.length>1000)document.querySelector('#overlay').hidden=false;};
   upload.onclick=()=>{window.fixture.activations++;const el=document.createElement('input');el.type='file';el.multiple=true;el.hidden=true;document.body.append(el);el.onchange=async()=>{window.fixture.changes++;window.fixture.files=await Promise.all([...el.files].map(async f=>({name:f.name,mimeType:f.type,bytes:[...new Uint8Array(await f.arrayBuffer())]})));for(const f of el.files){for(const name of [f.name,f.type.startsWith('image/')?'移除“'+f.name+'”':'移除 '+f.name]){const b=document.createElement('button');b.type='button';b.setAttribute('aria-label',name);b.textContent=name;document.querySelector('#tiles').append(b);}}document.querySelector('#send').disabled=false;menu.hidden=true;};el.click();};
  },roleButton);
  const files=[{name:'context.zip',mimeType:'application/zip',kind:'context',buffer:Buffer.from('context bytes')}],images=[{name:'page-1.png',mimeType:'image/png',kind:'input-image',buffer:Buffer.from([137,80,78,71])},{name:'page-2.png',mimeType:'image/png',kind:'input-image',buffer:Buffer.from([137,80,78,71,0])}],prompt={images},plan={files,composerText:'long 中文 text\n'.repeat(1500),tier:'zip'};
  await worker.attachTransportPlan(page,prompt,plan,false,{capture:async()=>{},record:()=>{}});
  const actual=await page.evaluate(()=>window.fixture);assert.equal(choosers,1);assert.equal(actual.opens,1);assert.equal(actual.activations,1);assert.equal(actual.changes,1);assert.equal(actual.keys,0);assert.deepEqual(actual.files,[...files,...images].map(f=>({name:f.name,mimeType:f.mimeType,bytes:[...f.buffer]})));assert.equal(await page.locator('textarea').inputValue(),plan.composerText);
  for(const f of [...files,...images])assert.equal(await page.locator('form').getByRole('button',{name:f.name,exact:true}).count(),1);
  page.off('filechooser',onChooser);result.cases.push({name:roleButton?'role-button':'native-button',passed:true,choosers,bytesPreserved:true,attachmentsRemainAfterLongPrompt:true,textChars:plan.composerText.length});
 }
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);
