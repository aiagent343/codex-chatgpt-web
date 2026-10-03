"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {app,BrowserWindow,session,webContents}=require("electron");
const repo=path.resolve(__dirname,"../.."),outDir=process.argv[2];
assert(outDir&&path.isAbsolute(outDir),"Explicit isolated output required");
const save=(n,v)=>fs.writeFileSync(path.join(outDir,n),JSON.stringify(v,null,2)+"\n",{flag:"wx"});
const hash=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").toUpperCase();
const result={startedAt:new Date().toISOString(),scope:"Local synthetic DOM of observed turn markers; actual Launcher count/submission methods and Provider shared selector; no full Worker/model/UI",cases:[],errors:[],networkRequests:0};
let win,finished=false;
for(const n of ["userData","sessionData","crashDumps","temp"]){const dir=path.join(outDir,"data",n);fs.mkdirSync(dir,{recursive:true});app.setPath(n,dir);}
app.commandLine.appendSwitch("disable-background-networking");
function guard(s){s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const allow=d.url==="about:blank";if(!allow)result.networkRequests++;cb({cancel:!allow});});}
app.on("session-created",guard);
app.on("window-all-closed",()=>{});
app.on("quit",(_e,code)=>save("native-quit.json",{at:new Date().toISOString(),exitCode:code}));
async function finish(error){
 if(finished)return;finished=true;clearTimeout(watchdog);
 if(error)result.errors.push(String(error.stack||error));
 try{if(win&&!win.isDestroyed()){const closed=new Promise(r=>win.once("closed",r));win.close();await closed;}
 result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingWebContents=webContents.getAllWebContents().length;
 assert.equal(result.remainingWindows,0);assert.equal(result.remainingWebContents,0);}catch(e){result.errors.push(e.message);}
 result.completedAt=new Date().toISOString();result.passed=result.cases.filter(c=>c.passed).length;
 result.status=result.errors.length||result.cases.some(c=>!c.passed)?"FAIL":"PASS";save("native-result.json",result);app.quit();
}
const watchdog=setTimeout(()=>void finish(new Error("LOCAL_FIXTURE_25_SECOND_BOUND")),25000);
process.on("uncaughtException",e=>void finish(e));process.on("unhandledRejection",e=>void finish(e));

app.whenReady().then(async()=>{
 assert.equal(process.versions.electron,"41.7.1");guard(session.defaultSession);
 const hostFile=path.join(repo,"launcher/electron/browser-host.cjs"),sessionFile=path.join(repo,"src/chatgpt-session.ts"),workerFile=path.join(repo,"src/adapters/chatgpt-web/browser-worker.ts");
 result.scope="Synthetic observed DOM in actual Chromium; real Launcher smoke response expression and AST-extracted Provider responseDomSnapshot evaluate callback/shared selector. No full live smoke/Worker/model/ordinary UI.";
 result.sourceSha256={host:hash(hostFile),session:hash(sessionFile),worker:hash(workerFile)};
 const {BrowserHost}=require(hostFile),ts=require(path.join(repo,"node_modules/typescript/lib/typescript.js"));
 const transpile=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const transpiled=transpile(fs.readFileSync(sessionFile,"utf8"));assert.equal(/require\s*\(/.test(transpiled),false);
 const ex={};new Function("exports",transpiled)(ex);
 const selector=ex.CHATGPT_ASSISTANT_TURN_SELECTOR;assert.equal(typeof selector,"string");
 const workerSource=fs.readFileSync(workerFile,"utf8");
 const tree=ts.createSourceFile(workerFile,workerSource,ts.ScriptTarget.Latest,true);
 const methods=[];function visit(n){if(ts.isMethodDeclaration(n)&&n.name.getText(tree)==="responseDomSnapshot")methods.push(n);ts.forEachChild(n,visit);}visit(tree);assert.equal(methods.length,1);
 const evaluations=[];function find(n){if(ts.isCallExpression(n)&&n.expression.getText(tree)==="responseTurn.evaluate")evaluations.push(n);ts.forEachChild(n,find);}find(methods[0]);assert.equal(evaluations.length,1);
 const callback=transpile("const responseCallback = "+evaluations[0].arguments[0].getText(tree)+";");
 assert.equal(/require\s*\(/.test(callback),false);
 result.callbackSha256=crypto.createHash("sha256").update(callback).digest("hex").toUpperCase();
 win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:"local-response-regression",sandbox:true,contextIsolation:true,nodeIntegration:false}});
 win.webContents.setWindowOpenHandler(()=>({action:"deny"}));win.webContents.on("will-navigate",e=>e.preventDefault());await win.loadURL("about:blank");
 const expected="CODEX WEB GPT READY";
 const user='<div data-chatgpt-search-message-ids><div data-content-search-unit-key><div data-user-message-bubble><div>USER_MUST_NOT_LEAK</div><button role="status">USER_STATUS_MUST_NOT_LEAK</button></div></div></div>';
 const marked=content=>'<div data-chatgpt-search-message-ids data-content-search-unit-key style="display:contents"><div data-chatgpt-selection-message-id><div data-markdown-text-style>'+content+'</div></div></div>';
 const answer=marked('<p>'+expected+'</p>');
 const copy='<span data-state><button type="button" aria-label="复制">copy</button></span>';
 const group=(content,footer=copy,prefix=user)=>'<div data-turn-key><div data-content-search-turn-key>'+prefix+content+footer+'</div></div>';
 const conversation=html=>'<main><div data-chatgpt-conversation-selection-target>'+html+'</div></main>';
 const legacy=content=>'<article data-testid="conversation-turn-0" data-turn="assistant">'+content+'</article>';
 const legacyAnswer='<div class="markdown"><p>'+expected+'</p></div>';
 const legacyCopy='<button data-testid="copy-turn-action-button">copy</button>';
 const cases=[
  ["legacy-complete",legacy(legacyAnswer+legacyCopy),1,expected,true],
  ["legacy-nested",'<article data-testid="conversation-turn-1"><div data-message-author-role="assistant">'+legacyAnswer+legacyCopy+'</div></article>',1,expected,true],
  ["modern-complete",conversation(group(answer)),1,expected,true],
  ["modern-no-footer",conversation(group(answer,"")),1,expected,false],
  ["modern-hidden-footer",conversation(group(answer,'<div hidden>'+copy+'</div>')),1,expected,false],
  ["modern-user-copy",conversation(group(answer,"",user.replace('</div></div></div>',copy+'</div></div></div>'))),1,expected,false],
  ["modern-user-unit-after-answer",conversation(group(answer,user+copy.replace('aria-label="复制"','aria-label="not-copy"'),"")),1,expected,false],
  ["modern-code-copy-inside-renderer",conversation(group(marked('<p>'+expected+'</p><pre>'+copy+'</pre>'),"")),1,expected+"\ncopy",false],
  ["modern-code-copy-after-renderer",conversation(group(answer,'<pre>'+copy+'</pre>')),1,expected,false],
  ["modern-copy-before-answer",conversation(group(copy+answer,"")),1,expected,false],
  ["modern-other-turn-copy",conversation(group(answer)+group(answer,"")),2,expected,false],
  ["modern-copy-outside-turn",conversation(group(answer,"")+copy),1,expected,false],
  ["outside-conversation",'<main>'+group(answer)+'</main>',0,"",false],
  ["missing-message-unit",conversation(group('<div data-chatgpt-selection-message-id><div data-markdown-text-style>'+expected+'</div></div>',copy,"")),0,"",false],
  ["missing-selection-marker",conversation(group('<div data-chatgpt-search-message-ids><div data-markdown-text-style>'+expected+'</div></div>')),0,"",false],
  ["user-only-renderer",conversation(group("",copy,'<div data-chatgpt-search-message-ids><div data-user-message-bubble><div data-chatgpt-selection-message-id><div data-markdown-text-style>USER_MUST_NOT_LEAK</div></div></div></div>')),0,"",false],
  ["modern-two-footers",conversation(group(answer,copy+copy)),1,expected,false],
  ["dual-generation-one-turn",conversation('<div data-turn-key data-testid="conversation-turn-0" data-turn="assistant">'+legacyAnswer+legacyCopy+answer+copy+'</div>'),1,expected,true],
  ["modern-commentary-only",conversation(group('<div data-streaming-response-status>'+answer+'</div>')),1,"",false],
  ["modern-commentary-and-answer",conversation(group('<div data-streaming-response-status>'+marked('<p>COMMENTARY_ONLY</p>')+'</div>'+answer)),1,expected,true],
  ["modern-nested-renderer",conversation(group(marked('<div data-markdown-text-style><p>'+expected+'</p></div>'))),1,expected,true],
  ["modern-visible-stop",conversation(group(answer))+'<button data-testid="stop-button">stop</button>',1,expected,true,true],
  ["modern-busy",conversation(group(answer.replace('data-chatgpt-selection-message-id','data-chatgpt-selection-message-id aria-busy="true"'))),1,expected,false],
  ["modern-hidden-answer",conversation(group('<div hidden>'+answer+'</div>')),1,"",false],
  ["nested-keyed-turn-not-double-count",conversation('<div data-turn-key>'+group(answer)+'</div>'),1,expected,true],
  ["modern-no-legacy-markdown-fallback",conversation(group(answer+legacyAnswer)),1,expected,true],
 ];
 for(const [name,html,count,text,complete,stop=false]of cases){
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(html));
  const sentinel=new Error("RESPONSE_EXPRESSION_CAPTURED");let launcher=null;
  const host={show(){},waitForSurfaceReady:async()=>{},setState(){},logger:{info(){},error(){}},
   view:{webContents:{getURL:()=>"https://chatgpt.com/?temporary-chat=true",focus(){},insertText(){},
    executeJavaScript:async expression=>{launcher=await win.webContents.executeJavaScript(expression);throw sentinel;}}},
   waitForAuthenticated:async()=>{},selectHighEffort:async()=>({effort:"high"}),assistantTurnCount:async()=>0,userTurnCount:async()=>0,
   focusComposer:async()=>true,clearFocusedComposer:async()=>{},waitForComposerText:async()=>{},waitForSmokeSendButton:async()=>{},
   focusSmokeSendButton:async()=>true,pressTrustedBrowserKey:async()=>{},waitForSmokeSubmissionAccepted:async()=>({accepted:true})};
  try{await BrowserHost.prototype.runSmokeTest.call(host);throw new Error("Missing capture");}catch(e){if(e!==sentinel)throw e;}
  const provider=await win.webContents.executeJavaScript("(()=>{"+callback+"const roots=[...document.querySelectorAll("+JSON.stringify(selector)+")];return {count:roots.length,snapshot:roots.length?responseCallback(roots.at(-1),"+JSON.stringify(ex.CHATGPT_COMPLETION_ACTION_SELECTOR)+"):null};})()");
  const clean=s=>(s??"").replace(/\s+/g," ").trim();
  const snapshot=provider.snapshot;
  const checks={launcherCount:launcher.count===count,providerCount:provider.count===count,
   launcherText:clean(launcher.text)===clean(text),providerText:clean(snapshot?.visibleText)===clean(text),
   launcherCompletion:launcher.completionActionVisible===complete,providerCompletion:(snapshot?.completionActionVisible??false)===complete,
   launcherStop:launcher.stopVisible===stop,noUserLeak:!JSON.stringify(snapshot??{}).includes("USER_MUST_NOT_LEAK")&&!JSON.stringify(snapshot??{}).includes("USER_STATUS_MUST_NOT_LEAK"),
   commentaryExcluded:!(snapshot?.visibleText??"").includes("COMMENTARY_ONLY")};
  result.cases.push({name,checks,launcher,provider,passed:Object.values(checks).every(Boolean)});
 }
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);

