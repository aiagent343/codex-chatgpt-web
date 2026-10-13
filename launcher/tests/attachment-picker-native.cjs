'use strict';
// Synthetic local DOM only: exercise the actual worker method through real
// Playwright/CDP filechooser events. No browser credentials or remote upload.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {app,BrowserWindow,session,webContents}=require('electron');
const repo=path.resolve(__dirname,'../..'),out=process.argv[2],port=process.argv[3];
assert(out&&path.isAbsolute(out));assert.equal(port,'29743');
const save=(name,data)=>fs.writeFileSync(path.join(out,name),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const result={scope:'Synthetic Electron 41.7.1 / Playwright filechooser only, not remote upload or task acceptance',cases:[],errors:[],networkRequests:0};
for(const name of ['userData','sessionData','temp','crashDumps']){const dir=path.join(out,'data',name);fs.mkdirSync(dir,{recursive:true});app.setPath(name,dir);}
app.commandLine.appendSwitch('remote-debugging-address','127.0.0.1');app.commandLine.appendSwitch('remote-debugging-port',port);
app.commandLine.appendSwitch('disable-background-networking');
const guard=s=>{s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const blocked=d.url!=='about:blank';if(blocked)result.networkRequests++;cb({cancel:blocked});});};
app.on('session-created',guard);app.on('window-all-closed',()=>{});app.on('quit',(_e,code)=>save('native-quit.json',{at:new Date().toISOString(),exitCode:code}));
let win,browser,finished=false;
async function finish(error){if(finished)return;finished=true;clearTimeout(watchdog);if(error)result.errors.push(String(error.stack||error));
 try{if(browser)await browser.close();if(win&&!win.isDestroyed()){const closed=new Promise(r=>win.once('closed',r));win.close();await closed;}
 result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingWebContents=webContents.getAllWebContents().length;assert.equal(result.remainingWindows,0);assert.equal(result.remainingWebContents,0);
 }catch(e){result.errors.push(String(e));}result.at=new Date().toISOString();result.passed=result.cases.filter(c=>c.passed).length;result.status=result.errors.length?'FAIL':'PASS';save('native-result.json',result);app.quit();}
const watchdog=setTimeout(()=>void finish(Error('LOCAL_FIXTURE_40_SECOND_BOUND')),40000);
process.on('uncaughtException',finish);process.on('unhandledRejection',finish);
app.whenReady().then(async()=>{
 assert.equal(process.versions.electron,'41.7.1');guard(session.defaultSession);
 win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:'attachment-picker-regression',sandbox:true,contextIsolation:true,nodeIntegration:false}});
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());await win.loadURL('about:blank');
 const {chromium}=require(path.join(repo,'node_modules/playwright-core'));
 browser=await chromium.connectOverCDP('http://127.0.0.1:'+port);const pages=browser.contexts().flatMap(c=>c.pages());assert.equal(pages.length,1);const page=pages[0];
 const ts=require(path.join(repo,'node_modules/typescript'));
 const text=fs.readFileSync(path.join(repo,'src/adapters/chatgpt-web/browser-worker.ts'),'utf8'),tree=ts.createSourceFile('worker.ts',text,ts.ScriptTarget.Latest,true);
 const cls=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==='ChatGptBrowserWorker');const method=cls.members.find(n=>n.name?.getText(tree)==='attachFiles');
 const err=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==='ChatGptPromptAttachmentError');
 const js=ts.transpileModule(`${err.getText(tree)}\nclass Harness {${method.getText(tree)}}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const attach=new Function('chatGptPromptFilePayloads','CHATGPT_SEND_BUTTON_SELECTOR',js+';return Harness.prototype.attachFiles;')((_p,files)=>files,'#send');
 const file={name:'request.zip',mimeType:'application/zip',buffer:Buffer.from('synthetic\u0000payload\r\n中文')};
 const images=Array.from({length:9},(_,i)=>({name:`codex-input-image-${i+1}.png`,mimeType:'image/png',kind:'input-image',buffer:Buffer.from([137,80,78,71])}));
 for(const [name,legacy,files] of [['legacy',true,[file]],['modern-zip',false,[file]],['modern-computer-label',false,[file]],['modern-multiple',false,[file,{name:'image.png',mimeType:'image/png',buffer:Buffer.from([137,80,78,71])}]],['modern-button-tile',false,[file]],['modern-button-multiple',false,[file,{name:'image.png',mimeType:'image/png',buffer:Buffer.from([137,80,78,71])}]],['modern-button-quoted-image',false,[images[0]]],['modern-button-quoted-nine-images',false,[file,...images]]]){
  let chooserEvents=0;const onChooser=()=>chooserEvents++;page.on('filechooser',onChooser);
  await page.setContent('<form><textarea></textarea><button type="button" id="add">添加文件等内容</button><button type="button" id="send" disabled>send</button><div id="tiles"></div></form><button type="button" id="upload" hidden>添加照片和文件 从电脑上传</button>');
  if(name==='modern-computer-label')await page.locator('#upload').evaluate(el=>{el.textContent='添加照片和文件 从计算机上传';});
  await page.evaluate(({legacy,modernTile,quotedImages})=>{
   window.fixture={opens:0,uploads:0,changes:0,files:[]};
   function input(){const el=document.createElement('input');el.type='file';el.multiple=true;el.hidden=true;if(legacy)el.dataset.testid='upload-photos-input';document.body.append(el);
    el.addEventListener('change',async()=>{window.fixture.changes++;window.fixture.files=await Promise.all([...el.files].map(async f=>({name:f.name,mimeType:f.type,bytes:[...new Uint8Array(await f.arrayBuffer())]})));
     for(const f of el.files){const tile=document.createElement(modernTile?'button':'div');if(modernTile)tile.type='button';else tile.setAttribute('role','group');tile.setAttribute('aria-label',f.name);tile.textContent=f.name;document.querySelector('#tiles').append(tile);if(modernTile){const remove=document.createElement('button');remove.type='button';remove.setAttribute('aria-label',quotedImages&&f.type.startsWith('image/')?'移除“'+f.name+'”':'移除 '+f.name);document.querySelector('#tiles').append(remove);}}document.querySelector('#send').disabled=false;});return el;}
   document.querySelector('#add').onclick=()=>{window.fixture.opens++;document.querySelector('#upload').hidden=false;};
   document.querySelector('#upload').onclick=()=>{window.fixture.uploads++;input().click();};if(legacy)input();
  },{legacy,modernTile:name.startsWith('modern-button'),quotedImages:name.includes('quoted')});
  await attach.call({activeComposer:async()=>page.locator('textarea')},page,{images:[]},files,'context');
  const observed=await page.evaluate(()=>window.fixture);assert.deepEqual(observed.files,files.map(f=>({name:f.name,mimeType:f.mimeType,bytes:[...f.buffer]})));
  assert.equal(observed.changes,1);assert.equal(observed.opens,legacy?0:1);assert.equal(observed.uploads,legacy?0:1);assert.equal(chooserEvents,legacy?0:1);
  page.off('filechooser',onChooser);result.cases.push({name,passed:true,chooserEvents,changes:observed.changes,fileCount:files.length,bytesPreserved:true});
 }
 await page.setContent('<button aria-label="request.zip"></button><form><textarea></textarea><button aria-label="request.zip" hidden></button><button aria-label="request.zip.bak"></button><button aria-label="前缀 request.zip"></button><button aria-label="移除 request.zip.bak"></button></form>');
 const form=page.locator('textarea').locator('xpath=ancestor::form[1]');
 assert.equal(await form.getByRole('button',{name:'request.zip',exact:true}).filter({visible:true}).count(),0);
 assert.equal(await form.getByRole('button',{name:'移除 request.zip',exact:true}).filter({visible:true}).count(),0);
 await page.setContent('<button aria-label="移除“codex-input-image-1.png”"></button><form><textarea></textarea><button aria-label="移除“codex-input-image-1.png”" hidden></button><button aria-label="移除“codex-input-image-1.png.bak”"></button><button aria-label="移除“prefix codex-input-image-1.png”"></button></form>');
 const imageForm=page.locator('textarea').locator('xpath=ancestor::form[1]');
 assert.equal(await imageForm.getByRole('button',{name:'移除“codex-input-image-1.png”',exact:true}).filter({visible:true}).count(),0);
 result.exactVisibleComposerScopeNegativePassed=true;
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);
