"use strict";
// Runs only against local synthetic documents, using the production evaluate callback.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {app,BrowserWindow,session,webContents}=require("electron");
const repo=path.resolve(__dirname,"../.."),outDir=process.argv[2];
assert(outDir&&path.isAbsolute(outDir),"Explicit isolated output required");
const save=(n,v)=>fs.writeFileSync(path.join(outDir,n),JSON.stringify(v,null,2)+"\n",{flag:"wx"});
const hash=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").toUpperCase();
const result={startedAt:new Date().toISOString(),scope:"Anonymous failure-structure diagnostic callback, synthetic Chromium DOM only; not model/UI acceptance",cases:[],errors:[],networkRequests:0};
let win,finished=false;
for(const n of ["userData","sessionData","crashDumps","temp"]){const dir=path.join(outDir,"data",n);fs.mkdirSync(dir,{recursive:true});app.setPath(n,dir);}
app.commandLine.appendSwitch("disable-background-networking");
function guard(s){s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const allow=d.url==="about:blank";if(!allow)result.networkRequests++;cb({cancel:!allow});});}
app.on("session-created",guard);app.on("window-all-closed",()=>{});
app.on("quit",(_e,code)=>save("native-quit.json",{at:new Date().toISOString(),exitCode:code}));
async function finish(error){
 if(finished)return;finished=true;clearTimeout(watchdog);if(error)result.errors.push(String(error.stack||error));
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
 const sessionFile=path.join(repo,"src/chatgpt-session.ts"),workerFile=path.join(repo,"src/adapters/chatgpt-web/browser-worker.ts");
 result.sourceSha256={session:hash(sessionFile),worker:hash(workerFile)};
 const ts=require(path.join(repo,"node_modules/typescript/lib/typescript.js"));
 const transpile=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const ex={},compiledSession=transpile(fs.readFileSync(sessionFile,"utf8"));assert(!/require\s*\(/.test(compiledSession));new Function("exports",compiledSession)(ex);
 const source=fs.readFileSync(workerFile,"utf8"),tree=ts.createSourceFile(workerFile,source,ts.ScriptTarget.Latest,true),functions=[];
 function visit(n){if(ts.isFunctionDeclaration(n)&&n.name?.getText(tree)==="captureFailureResponseDom")functions.push(n);ts.forEachChild(n,visit);}visit(tree);assert.equal(functions.length,1);
 const calls=[];function find(n){if(ts.isCallExpression(n)&&n.expression.getText(tree)==="page.evaluate")calls.push(n);ts.forEachChild(n,find);}find(functions[0]);assert.equal(calls.length,1);
 const callback=transpile("const callback="+calls[0].arguments[0].getText(tree)+";");assert(!/require\s*\(/.test(callback));
 const args={assistantSelector:ex.CHATGPT_ASSISTANT_TURN_SELECTOR,completionActionSelector:ex.CHATGPT_COMPLETION_ACTION_SELECTOR,composerSelector:ex.CHATGPT_COMPOSER_SELECTOR,stopButtonSelector:ex.CHATGPT_STOP_BUTTON_SELECTOR};
 win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:"failure-structure-regression",sandbox:true,contextIsolation:true,nodeIntegration:false}});
 win.webContents.setWindowOpenHandler(()=>({action:"deny"}));win.webContents.on("will-navigate",e=>e.preventDefault());await win.loadURL("about:blank");
 const secret="DO_NOT_CAPTURE_VALUE_9f29",modern='<div data-chatgpt-conversation-selection-target="'+secret+'"><div data-turn-key="'+secret+'"><div data-chatgpt-search-message-ids="'+secret+'"><div data-markdown-text-style="'+secret+'"><p id="'+secret+'" class="'+secret+'" aria-label="'+secret+'">'+secret+'</p></div></div></div></div>';
 const fixtures=[
  ["unmatched-modern-has-anonymous-ancestry",'<main>'+modern+'</main>',r=>r.assistantCount===0&&r.unmatchedStructure?.nodes.some(n=>n.markers.includes("data-markdown-text-style")&&n.ancestors.some(a=>a.markers.includes("data-turn-key")))],
  ["fallback-no-content-or-attribute-values",'<main>'+modern+'</main>',r=>r.unmatchedStructure&&!JSON.stringify(r.unmatchedStructure).includes(secret)],
  ["matched-legacy-no-fallback",'<main><article data-testid="conversation-turn-0" data-turn="assistant"><p>answer</p></article></main>',r=>r.assistantCount===1&&r.unmatchedStructure===null],
  ["hidden-only-empty",'<main><div hidden>'+modern+'</div></main>',r=>r.unmatchedStructure?.nodes.length===0],
  ["composer-excluded",'<main><div contenteditable="true">'+modern+'</div><textarea>'+secret+'</textarea></main>',r=>r.unmatchedStructure?.nodes.length===0],
  ["outside-main-excluded",modern,r=>r.unmatchedStructure?.nodes.length===0],
  ["empty-document",'',r=>r.unmatchedStructure?.nodes.length===0],
  ["bounded-last-96",'<main>'+Array.from({length:220},(_,i)=>'<p data-turn-key="'+i+'">'+"x".repeat(i+1)+'</p>').join('')+'</main>',r=>r.unmatchedStructure?.nodes.length===96&&r.unmatchedStructure.nodes.at(-1).textChars===220&&r.unmatchedStructure.truncated===true],
  ["ancestry-bounded-8",'<main>'+"<div>".repeat(20)+'<p>'+secret+'</p>'+"</div>".repeat(20)+'</main>',r=>r.unmatchedStructure?.nodes[0]?.ancestors.length===8],
  ["display-contents-ancestor-markers",'<main>'+modern.replace('data-turn-key="','style="display:contents" data-turn-key="')+'</main>',r=>r.unmatchedStructure?.nodes.some(n=>n.tag==="p"&&n.ancestors.some(a=>a.markers.includes("data-turn-key")))],
  ["no-arbitrary-role-values",'<main><p role="'+secret+'" data-message-author-role="'+secret+'">text</p></main>',r=>r.unmatchedStructure&&!JSON.stringify(r.unmatchedStructure).includes(secret)],
 ];
 for(const [name,html,check]of fixtures){
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(html));
  const observed=await win.webContents.executeJavaScript("(()=>{"+callback+"return callback("+JSON.stringify(args)+");})()");
  result.cases.push({name,passed:Boolean(check(observed)),assistantCount:observed.assistantCount,unmatchedStructure:observed.unmatchedStructure??null});
 }
 const privateHtml='<main>'+modern+'<button aria-label="停止" data-private="'+secret+'">'+secret+'</button><textarea>'+secret+'</textarea></main>';
 const anonymousFixtures=[
  ["anonymous-full-result-no-values",privateHtml,r=>!JSON.stringify(r).includes(secret)&&!('url' in r)&&!('title' in r)&&!('composer' in r)&&!('assistants' in r)],
  ["anonymous-translated-stop-miss-visible",privateHtml,r=>r.stopCandidateCount===1&&r.stopSelectorVisibleCount===0&&r.stopCandidates[0].legacyStop===false],
  ["anonymous-stop-legacy-recognized",'<main><button data-testid="stop-button">'+secret+'</button></main>',r=>r.stopCandidateCount===1&&r.stopSelectorVisibleCount===1&&r.stopCandidates[0].legacyStop===true],
  ["modern-composer-stop-recognized",'<main><form data-chatgpt-composer><button aria-label="停止"></button></form></main>',r=>r.stopCandidateCount===1&&r.stopSelectorVisibleCount===1],
  ["modern-composer-stop-hidden-excluded",'<main><form data-chatgpt-composer><button aria-label="停止" hidden></button></form></main>',r=>r.stopCandidateCount===0&&r.stopSelectorVisibleCount===0],
  ["modern-composer-stop-exact-label-only",'<main><form data-chatgpt-composer><button aria-label="停止共享"></button><button aria-label="停止生成"></button></form></main>',r=>r.stopSelectorVisibleCount===0],
  ["modern-stop-outside-composer-not-authority",'<main><article><button aria-label="停止"></button></article></main>',r=>r.stopCandidateCount===1&&r.stopSelectorVisibleCount===0],
  ["anonymous-stop-hidden-excluded",'<main><button aria-label="停止" hidden>'+secret+'</button></main>',r=>r.stopCandidateCount===0],
  ["anonymous-stop-bounded-16",'<main>'+('<button aria-label="停止">'+secret+'</button>').repeat(30)+'</main>',r=>r.stopCandidateCount===30&&r.stopCandidates.length===16&&r.stopCandidatesTruncated],
  ["anonymous-stop-ancestry-bounded-8",'<main>'+"<div>".repeat(20)+'<button aria-label="停止">'+secret+'</button>'+"</div>".repeat(20)+'</main>',r=>r.stopCandidates[0].ancestors.length===8],
  ["anonymous-matched-no-message-text",'<main><article data-testid="conversation-turn-0" data-turn="assistant"><p>'+secret+'</p></article></main>',r=>r.assistantCount===1&&r.unmatchedStructure===null&&!JSON.stringify(r).includes(secret)],
 ];
 for(const [name,html,check]of anonymousFixtures){
  await win.webContents.executeJavaScript("document.body.innerHTML="+JSON.stringify(html));
  const observed=await win.webContents.executeJavaScript("(()=>{"+callback+"return callback("+JSON.stringify({...args,structureOnly:true})+");})()");
  result.cases.push({name,passed:Boolean(check(observed)),observed});
 }
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);
