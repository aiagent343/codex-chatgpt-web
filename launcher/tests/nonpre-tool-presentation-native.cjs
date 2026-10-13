"use strict";
// Synthetic shapes derived from redacted nr-bfcc742ace65-frame-r2 diagnostics.
// Runs the real responseDomSnapshot callback, serializer and strict parser offline.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {app,BrowserWindow,session,webContents}=require('electron');
const out=process.argv[2],repo=path.resolve(__dirname,'../..');assert(out&&path.isAbsolute(out));
const save=(n,v)=>fs.writeFileSync(path.join(out,n),JSON.stringify(v,null,2)+'\n',{flag:'wx'});
const result={startedAt:new Date().toISOString(),scope:'Offline actual Chromium callback and strict protocol parser; synthetic DOM; no live model or business execution',cases:[],errors:[],networkRequests:0};
for(const n of ['userData','sessionData','crashDumps','temp']){const p=path.join(out,'data',n);fs.mkdirSync(p,{recursive:true});app.setPath(n,p);}
app.commandLine.appendSwitch('disable-background-networking');
function guard(s){s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const allowed=d.url==='about:blank';if(!allowed)result.networkRequests++;cb({cancel:!allowed});});}
let win,finished=false;app.on('session-created',guard);app.on('window-all-closed',()=>{});app.on('quit',(_e,exitCode)=>save('quit.json',{at:new Date().toISOString(),exitCode}));
async function finish(error){if(finished)return;finished=true;clearTimeout(timer);if(error)result.errors.push(String(error.stack||error));
 try{if(win&&!win.isDestroyed()){const closed=new Promise(r=>win.once('closed',r));win.close();await closed;}result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingWebContents=webContents.getAllWebContents().length;assert.equal(result.remainingWindows,0);assert.equal(result.remainingWebContents,0);}catch(e){result.errors.push(e.message);}
 result.completedAt=new Date().toISOString();result.passed=result.cases.filter(c=>c.passed).length;result.status=result.errors.length||result.cases.some(c=>!c.passed)?'FAIL':'PASS';save('result.json',result);app.quit();}
const timer=setTimeout(()=>void finish(new Error('LOCAL_FIXTURE_30_SECOND_BOUND')),30000);process.on('uncaughtException',e=>void finish(e));process.on('unhandledRejection',e=>void finish(e));
app.whenReady().then(async()=>{
 assert.equal(process.versions.electron,'41.7.1');guard(session.defaultSession);
 const ts=require(path.join(repo,'node_modules/typescript/lib/typescript.js')),file=path.join(repo,'src/adapters/chatgpt-web/browser-worker.ts'),source=fs.readFileSync(file,'utf8');
 result.workerSha256=crypto.createHash('sha256').update(source).digest('hex');const tree=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true),calls=[];
 function visit(n){if(ts.isMethodDeclaration(n)&&n.name.getText(tree)==='responseDomSnapshot'){function find(x){if(ts.isCallExpression(x)&&x.expression.getText(tree)==='responseTurn.evaluate')calls.push(x);ts.forEachChild(x,find);}find(n);}ts.forEachChild(n,visit);}visit(tree);assert.equal(calls.length,1);
 const callback=ts.transpileModule('const responseCallback='+calls[0].arguments[0].getText(tree)+';',{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;assert(!/require\s*\(/.test(callback));
 const {chatGptProtocolTextFromDom}=require(path.join(out,'markdown.cjs')),{encodeNativeToolRelayFrame,parseNativeToolRelayFrame}=require(path.join(out,'native-relay-frame.cjs'));
 const nonce='0123456789abcdef0123456789abcdef',args={command:'Write-Output $x.Name\r\n\tC:\\new\\tools "中文"',workdir:'F:\\样本\\new\\tools'};
 const parsed={context:{messages:[],tools:[{name:'shell_command',parameters:{type:'object'}}]},options:{toolChoice:'auto'}};
 const frame=encodeNativeToolRelayFrame({decision:'tool_call',calls:[{name:'shell_command',arguments:args}]},nonce),json=JSON.stringify(frame);
 const object=JSON.stringify({nonce,decision:'tool_call',name:'shell_command',arguments:args});
 const escape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
 const widget=(content=json)=>'<div data-markdown-copy data-theme><div data-markdown-copy><svg><path></path></svg><div>JSON</div><div><button aria-label="复制"><svg><path></path></svg></button></div></div><div dir="ltr"><code class="literal"><span>'+escape(content)+'</span></code></div></div>';
 const cases=[
  {name:'native-json-object-widget',html:widget(object),protected:true,expectedText:object},
  {name:'native-json-object-pre',html:'<pre><code>'+escape(object)+'</code></pre>',protected:true,expectedText:object},
  {name:'native-json-object-chinese-header',html:widget(object).replace('<div>JSON</div>','<div>代码</div>'),protected:true,expectedText:object},
  {name:'native-json-object-highlight',html:widget(object).replace('shell_command','shell</span><span>_command'),protected:true,expectedText:object},
  {name:'native-json-object-hidden',html:widget(object).replace('class="literal"','class="literal" hidden')},
  {name:'native-json-object-outside-prose',html:widget(object)+'<p>extra command</p>'},
  {name:'native-json-object-two-blocks',html:widget(object)+widget(object)},
  {name:'native-json-object-ordinary-prose',html:'<p>'+escape(object)+'</p>'},
  {name:'native-json-object-duplicate-members-preserved-for-rejection',html:widget(object.replace('"command":','"command":"first","command":')),protected:true,rejectTool:true},
  {name:'native-json-object-nonce-not-repaired',html:widget(object),protected:true,rejectNonce:true},
  {name:'native-json-object-malformed',html:widget(object.slice(0,-1)),reason:'invalid_json'},
  {name:'native-json-object-trailing-candidate',html:widget(object+object),reason:'invalid_json'},
  {name:'observed-div-code-json-widget',html:widget(),protected:true},
  // nr-a6cf6b48ebed: an owned generic code toolbar is localized as 代码.
  // The label is presentation only; JSON decoding and semantic checks still apply.
  {name:'observed-owned-chinese-code-header',html:widget().replace('<div>JSON</div>','<div>代码</div>'),protected:true},
  {name:'owned-chinese-code-header-pre',html:widget().replace('<div>JSON</div>','<div>代码</div>').replace('<div dir="ltr">','<pre>').replace('</code></div>','</code></pre>'),protected:true},
  {name:'owned-chinese-code-header-sprite',html:widget().replace('<div>JSON</div>','<div>代码</div>').replace('<svg><path></path></svg>','<svg aria-hidden="true"><use href="#code"></use></svg>'),protected:true},
  {name:'standalone-chinese-code-label',html:'<p>代码</p>'+widget()},
  {name:'chinese-code-header-with-prose',html:widget().replace('<div>JSON</div>','<div>代码 EXTRA</div>')},
  {name:'chinese-code-header-invalid-json',html:widget(json.replace('Write-Output','BAD\\q')).replace('<div>JSON</div>','<div>代码</div>'),reason:'invalid_json'},
  {name:'chinese-code-header-wrong-nonce',html:widget().replace('<div>JSON</div>','<div>代码</div>'),protected:true,rejectNonce:true},
  {name:'quoted-envelope-without-code-stays-rejected',html:'<p>'+escape(json)+'</p>'},
  {name:'legacy-pre-code',html:'<pre><code>'+escape(json)+'</code></pre>',protected:true},
  {name:'pre-code-owned-json-header',html:widget().replace('<div dir="ltr">','<pre>').replace('</code></div>','</code></pre>'),protected:true},
  {name:'legacy-widget-optional-search-marker',html:widget().replace('data-theme','data-theme data-search-result-target'),protected:true},
  {name:'highlight-span-boundary',html:widget().replace('JDCLOUD_NATIVE','JDCLOUD</span><span>_NATIVE'),protected:true},
  {name:'inline-code-not-widget',html:'<p><code>'+escape(json)+'</code></p>'},
  {name:'normal-whitespace',html:widget().replace('class="literal"','style="white-space:normal"')},
  {name:'missing-widget-theme',html:widget().replace(' data-theme','')},
  {name:'hidden-code',html:widget().replace('class="literal"','class="literal" hidden')},
  {name:'hidden-nonempty-span',html:widget().replace('</code>','<span hidden>HIDDEN</span></code>')},
  {name:'unexpected-code-element',html:widget().replace('<span>','<b>').replace('</span>','</b>')},
  {name:'two-code-elements',html:widget().replace('</code>','</code><code>other</code>')},
  {name:'second-hidden-code',html:widget()+'<code hidden>other</code>'},
  {name:'outside-prose',html:widget()+'<p>do this too</p>'},
  {name:'standalone-json-label',html:'<p>JSON</p>'+widget()},
  {name:'body-prose',html:widget().replace('<code','EXTRA<code')},
  {name:'widget-prose',html:widget().replace('<div dir','EXTRA<div dir')},
  {name:'unexpected-header-element',html:widget().replace('<div>JSON</div>','<p>JSON</p>')},
  {name:'wrong-header-label',html:widget().replace('<div>JSON</div>','<div>OTHER</div>')},
  {name:'invalid-json-is-not-repaired',html:widget(json.replace('Write-Output','BAD\\q')),reason:'invalid_json'},
  {name:'trailing-json-content',html:widget(json+' extra'),reason:'invalid_json'},
  {name:'wrong-nonce-remains-parser-error',html:widget(),protected:true,rejectNonce:true},
  {name:'invalid-tool-name-remains-parser-error',html:widget(JSON.stringify(encodeNativeToolRelayFrame({decision:'tool_call',calls:[{name:'not_exposed',arguments:args}]},nonce))),protected:true,rejectTool:true},
 ];
 win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:'nonpre-tool-regression',sandbox:true,contextIsolation:true,nodeIntegration:false}});win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());await win.loadURL('about:blank');
 for(const c of cases){let error=null,captured;
  try{captured=await win.webContents.executeJavaScript('(()=>{'+callback+'document.body.innerHTML=\'<style>.literal,.literal span{white-space:pre}</style><article id="turn" data-turn-key><div data-chatgpt-search-message-ids><div data-chatgpt-selection-message-id><div data-markdown-text-style></div></div></div><button aria-label="复制">copy</button></article>\';document.querySelector("[data-markdown-text-style]").innerHTML='+JSON.stringify(c.html)+';const before=document.body.innerHTML;const snapshot=responseCallback(document.querySelector("#turn"),\'button[aria-label="复制"]\');return {snapshot,unchanged:document.body.innerHTML===before};})()');
   const s=captured.snapshot;assert(captured.unchanged);assert(s.completionActionVisible);assert.equal(s.toolFrameProtected,!!c.protected);
   if(c.reason)assert.equal(s.toolFramePresentation.reason,c.reason);
   const parse=()=>parseNativeToolRelayFrame(chatGptProtocolTextFromDom(s.protocolText,s.fullHtml,s.toolFrameProtected,s.toolFramePresentation),c.rejectNonce?'a'.repeat(32):nonce,parsed);
   if(c.protected&&!c.rejectNonce&&!c.rejectTool){assert.equal(s.protocolText,c.expectedText||frame);assert.deepEqual({...parse().requests[0].arguments},args);}else assert.throws(parse);
  }catch(e){error=e.message;}
  result.cases.push({name:c.name,passed:!error,error,presentation:captured?.snapshot.toolFramePresentation,pageDomUnchanged:captured?.unchanged});
 }
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);
