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
  // Unmarked public intermediate text counts as a response, never as a final answer.
  ["missing-message-unit",conversation(group('<div data-chatgpt-selection-message-id><div data-markdown-text-style>'+expected+'</div></div>',copy,"")),1,"",false],
  ["missing-selection-marker",conversation(group('<div data-chatgpt-search-message-ids><div data-markdown-text-style>'+expected+'</div></div>')),1,expected,true],
  ["observed-unmarked-code-reply",conversation(group('<div data-chatgpt-search-message-ids data-content-search-unit-key><div><div><div data-markdown-text-style><pre><code>'+expected+'</code></pre></div></div></div></div>')),1,expected,true],
  ["unmarked-growing-reply",conversation(group('<div data-chatgpt-search-message-ids><div data-markdown-text-style>GROWING_REPLY</div></div>',"")),1,"GROWING_REPLY",false],
  ["unmarked-user-unit-sibling-markdown",conversation(group("",copy,'<div data-chatgpt-search-message-ids><div data-user-message-bubble>user</div><div data-markdown-text-style>USER_MUST_NOT_LEAK</div></div>')),1,"",false],
  ["unmarked-user-bubble-nested-unit",conversation(group("",copy,'<div data-user-message-bubble><div data-chatgpt-search-message-ids><div data-markdown-text-style>USER_MUST_NOT_LEAK</div></div></div>')),0,"",false],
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
  ["unmarked-intermediate-only",conversation(group('<div><div data-markdown-text-style>PUBLIC_PROGRESS</div></div>',"")),1,"",false],
  ["unmarked-intermediate-with-copy-not-final",conversation(group('<div data-markdown-text-style>PUBLIC_PROGRESS</div>')),1,"",false],
  ["unmarked-intermediate-and-final",conversation(group('<div data-markdown-text-style>PUBLIC_PROGRESS</div>'+answer)),1,expected,true],
  ["unmarked-user-unit-sibling-not-progress",conversation(group('',copy,'<div data-chatgpt-search-message-ids><div data-user-message-bubble>user</div><div data-markdown-text-style>USER_MUST_NOT_LEAK</div></div>')),1,"",false],
  ["unmarked-hidden-not-progress",conversation(group('<div hidden><div data-markdown-text-style>HIDDEN_MUST_NOT_LEAK</div></div>',"")),1,"",false],
  ["unmarked-outside-turn-not-progress",conversation(group(answer))+'<div data-markdown-text-style>OUTSIDE_MUST_NOT_LEAK</div>',1,expected,true],
  ["unmarked-user-descendant-not-progress",conversation(group('<div data-markdown-text-style><div data-user-message-bubble>USER_MUST_NOT_LEAK</div></div>',"")),1,"",false],
  ["unmarked-mixed-answer-wrapper-not-progress",conversation(group('<div data-markdown-text-style>OUTSIDE_MUST_NOT_LEAK'+answer+'</div>')),1,expected,true],
  ["unmarked-intermediate-nested",conversation(group('<div data-markdown-text-style><div data-markdown-text-style>PUBLIC_PROGRESS</div></div>',"")),1,"",false],
  ["unmarked-intermediate-status-wrapper",conversation(group('<div role="status"><div data-markdown-text-style>PUBLIC_PROGRESS</div></div>',"")),1,"",false],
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
   commentaryExcluded:!(snapshot?.visibleText??"").includes("COMMENTARY_ONLY"),
   unmarkedProgress:name.startsWith("unmarked-intermediate") ? snapshot?.traceBlocks.some(b=>b.kind==="status"&&b.text==="PUBLIC_PROGRESS")===true : true,
   noDuplicateProgress:(snapshot?.traceBlocks.filter(b=>b.text==="PUBLIC_PROGRESS").length??0)<=1,
   noUnownedProgress:!JSON.stringify(snapshot??{}).includes("HIDDEN_MUST_NOT_LEAK")&&!JSON.stringify(snapshot??{}).includes("OUTSIDE_MUST_NOT_LEAK"),
   noProgressInProtocol:!(snapshot?.protocolText??"").includes("PUBLIC_PROGRESS")};
  result.cases.push({name,checks,launcher,provider,passed:Object.values(checks).every(Boolean)});
 }
 // Reproduce the saved owned JSON toolbar shape with a text-free SVG USE icon.
 // The live diagnostic redacts the unlisted SVG child's name; this is a bounded
 // shape reproduction, not a claim that its exact DOM was retained.
 const nonce="0123456789abcdef0123456789abcdef";
 const frame=`[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:${nonce}]]][[[DECISION_TOOL_CALL]]]LOSSLESS_FIXTURE_$_中文\\\\path\n`;
 const literal=JSON.stringify(frame);
 const icon='<svg aria-hidden="true"><use href="#fixture-icon"></use></svg>';
 const toolbar=(decoration=icon)=>'<div data-markdown-copy>'+decoration+'<div>JSON</div><div><button aria-label="copy">'+decoration+'</button></div></div>';
 const widget=(header=toolbar(),body='<div><pre><code>'+literal+'</code></pre></div>')=>'<div data-markdown-copy data-theme="fixture">'+header+body+'</div>';
 const presentationCases=[
  ['owned-svg-use-pre',widget(),true],
  ['owned-svg-use-preformatted',widget(toolbar(),'<div dir="ltr"><code style="white-space:pre">'+literal+'</code></div>'),true],
  ['existing-svg-path-pre',widget(toolbar('<svg><path d="M0 0"></path></svg>')),true],
  ['svg-use-with-text',widget(toolbar('<svg aria-hidden="true"><use href="#fixture">EXTRA</use></svg>')),false],
  ['svg-use-not-decorative',widget(toolbar('<svg><use href="#fixture"></use></svg>')),false],
  ['html-use-not-svg',widget(toolbar('<use></use>')),false],
  ['svg-foreign-object',widget(toolbar('<svg aria-hidden="true"><foreignObject><div></div></foreignObject></svg>')),false],
  ['json-prose-outside-widget',widget()+'<p>JSON</p>',false],
  ['prose-in-widget-body',widget(toolbar(),'<div><p>EXTRA</p><pre><code>'+literal+'</code></pre></div>'),false],
  ['second-hidden-code',widget()+'<code hidden>'+literal+'</code>',false],
  ['invalid-json-literal',widget(toolbar(),'<pre><code>"invalid\\q"</code></pre>'),false],
 ];
 for(const [name,content,protectedExpected]of presentationCases){
  await win.webContents.executeJavaScript('document.body.innerHTML='+JSON.stringify(conversation(group(marked(content)))));
  const snapshot=await win.webContents.executeJavaScript('(()=>{'+callback+'return responseCallback(document.querySelector('+JSON.stringify(selector)+'),'+JSON.stringify(ex.CHATGPT_COMPLETION_ACTION_SELECTOR)+');})()');
  const checks={protection:snapshot.toolFrameProtected===protectedExpected,lossless:!protectedExpected||snapshot.protocolText===frame,ownedCompletion:snapshot.completionActionVisible===true};
  result.cases.push({name:'json-toolbar-'+name,checks,presentation:snapshot.toolFramePresentation,passed:Object.values(checks).every(Boolean)});
 }
 // Wire real Chromium-extracted response text into the unchanged real watchdog.
 const stallFile=path.join(repo,"src/adapters/chatgpt-web/stall-supervisor.ts"),stall={};
 new Function("exports","require",transpile(fs.readFileSync(stallFile,"utf8")))(stall,require);
 let mono=0;const clock={now:()=>mono,wallNow:()=>Date.parse("2026-10-06T00:00:00Z")+mono};
 const supervisor=new stall.ProgressAwareBrowserTurnSupervisor(stall.resolveBrowserTurnTimeoutProfile("high"),clock);
 supervisor.activate();const progress=[];let growing="";
 for(let i=0;i<5;i++){
  mono+=100000;growing+="reply chunk ";
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(conversation(group('<div data-chatgpt-search-message-ids><div data-markdown-text-style>'+growing+'</div></div>',""))));
  const snapshot=await win.webContents.executeJavaScript("(()=>{"+callback+"return responseCallback(document.querySelector("+JSON.stringify(selector)+"),"+JSON.stringify(ex.CHATGPT_COMPLETION_ACTION_SELECTOR)+");})()");
  assert.equal(snapshot.completionActionVisible,false);
  supervisor.observe({visibleText:snapshot.visibleText,reasoningText:"",generationState:"GENERATING",completionEvidence:""});
  assert.equal(supervisor.evaluate().type,"continue");progress.push({elapsedMs:mono,chars:snapshot.visibleText.length,state:supervisor.currentState()});
 }
 mono+=180000;assert.equal(supervisor.evaluate().type,"diagnostic_probe");
 mono+=15000;assert.equal(supervisor.evaluate().type,"confirmed_stall");
 result.progressIntegration={passed:true,progress,stopsWhenProgressActuallyCeases:true,simulatedClock:true,realModelRequests:0};
 // The failure receipt had public Markdown outside message-id units. Exercise that
 // shape through the real reader and unchanged watchdog, with a simulated clock.
 mono=0;const thinking=new stall.ProgressAwareBrowserTurnSupervisor(stall.resolveBrowserTurnTimeoutProfile("high"),clock);
 thinking.activate();let reasoning="";const thinkingProgress=[];
 for(let i=0;i<5;i++){
  mono+=100000;reasoning+="observable progress ";
  const html=conversation(group('<div><div data-markdown-text-style>'+reasoning+'</div></div>',""));
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(html));
  const snapshot=await win.webContents.executeJavaScript("(()=>{"+callback+"const root=document.querySelector("+JSON.stringify(selector)+");return root?responseCallback(root,"+JSON.stringify(ex.CHATGPT_COMPLETION_ACTION_SELECTOR)+"):null;})()");
  assert(snapshot,"Public intermediate response must be found before final message units exist");
  assert.equal(snapshot.visibleText,"");assert.equal(snapshot.protocolText,"");assert.equal(snapshot.completionActionVisible,false);
  thinking.observe({visibleText:snapshot.visibleText,reasoningText:snapshot.traceBlocks.map(b=>`${b.kind}:${b.text}`).join("\n"),generationState:"GENERATING",completionEvidence:""});
  assert.equal(thinking.evaluate().type,"continue");thinkingProgress.push(thinking.currentSnapshot());
 }
 mono+=180000;assert.equal(thinking.evaluate().type,"diagnostic_probe");
 mono+=15000;assert.equal(thinking.evaluate().type,"confirmed_stall");
 result.unmarkedProgressIntegration={passed:true,progress:thinkingProgress,unchangedTimeout:true,stopsWhenProgressActuallyCeases:true,simulatedClock:true};
 // Reuse the actual anonymous diagnostic callback in Chromium for deep ownership
 // boundaries (not an exact saved-page replay). No message text/IDs may escape.
 const diagnosticFunctions=[];function findDiagnostic(n){if(ts.isFunctionDeclaration(n)&&n.name?.getText(tree)==="captureFailureResponseDom")diagnosticFunctions.push(n);ts.forEachChild(n,findDiagnostic);}findDiagnostic(tree);assert.equal(diagnosticFunctions.length,1);
 const diagnosticCalls=[];function findDiagnosticCall(n){if(ts.isCallExpression(n)&&n.expression.getText(tree)==="page.evaluate")diagnosticCalls.push(n);ts.forEachChild(n,findDiagnosticCall);}findDiagnosticCall(diagnosticFunctions[0]);assert.equal(diagnosticCalls.length,1);
 const diagnosticCallback=transpile("const diagnosticCallback="+diagnosticCalls[0].arguments[0].getText(tree)+";");
 const secret="DO_NOT_CAPTURE_DEEP_VALUE",deep='<div>'.repeat(12)+'<p>'+secret+'</p>'+'</div>'.repeat(12);
 const anonymousChecks=[];
 for(const [kind,content]of [["owned",deep],["user",'<div data-chatgpt-search-message-ids><div data-user-message-bubble>'+deep+'</div></div>'],["user-unit-sibling",'<div data-chatgpt-search-message-ids><div data-user-message-bubble>user</div>'+deep+'</div>']]){
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(conversation(group(content,"",""))));
  const captured=await win.webContents.executeJavaScript("(()=>{"+diagnosticCallback+"return diagnosticCallback("+JSON.stringify({assistantSelector:selector,composerSelector:ex.CHATGPT_COMPOSER_SELECTOR,completionActionSelector:ex.CHATGPT_COMPLETION_ACTION_SELECTOR,stopButtonSelector:ex.CHATGPT_STOP_BUTTON_SELECTOR,structureOnly:true})+");})()");
  assert.equal(captured.assistantCount,0);assert(!JSON.stringify(captured).includes(secret));
  const node=captured.unmatchedStructure.nodes.find(n=>n.tag==="p");assert(node);assert.equal(node.ancestors.length,8);assert.equal(node.ancestorSampleTruncated,true);
  assert.equal(node.ownership.keyedTurnInConversation,true);assert.equal(node.ownership.insideUserBubble,kind==="user");assert.equal(node.ownership.messageUnitContainsUserBubble,kind==="owned"?null:true);
  anonymousChecks.push({kind,passed:true,ownership:node.ownership});
 }
 result.deepOwnershipIntegration={passed:true,cases:anonymousChecks,noContentCaptured:true,syntheticChromium:true};
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);

