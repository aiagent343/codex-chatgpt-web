"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {app,BrowserWindow,session,webContents}=require("electron");
const out=process.argv[2];assert(out&&path.isAbsolute(out));
const repo=path.resolve(__dirname,"../..");
const save=(n,v)=>fs.writeFileSync(path.join(out,n),JSON.stringify(v,null,2)+"\n",{flag:"wx"});
const result={startedAt:new Date().toISOString(),scope:"Offline synthetic DOM, actual responseDomSnapshot callback in Chromium; no model/tool execution",cases:[],errors:[],networkRequests:0};
for(const n of ["userData","sessionData","crashDumps","temp"]){const d=path.join(out,"data",n);fs.mkdirSync(d,{recursive:true});app.setPath(n,d);}
app.commandLine.appendSwitch("disable-background-networking");
function guard(s){s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const ok=d.url==="about:blank";if(!ok)result.networkRequests++;cb({cancel:!ok});});}
let win,finished=false;
app.on("session-created",guard);app.on("window-all-closed",()=>{});
app.on("quit",(_e,exitCode)=>save("quit.json",{at:new Date().toISOString(),exitCode}));
async function finish(e){if(finished)return;finished=true;clearTimeout(timer);if(e)result.errors.push(String(e.stack||e));
try{if(win&&!win.isDestroyed()){const closed=new Promise(r=>win.once("closed",r));win.close();await closed;}assert.equal(BrowserWindow.getAllWindows().length,0);assert.equal(webContents.getAllWebContents().length,0);}catch(e){result.errors.push(e.message);}
result.completedAt=new Date().toISOString();result.passed=result.cases.filter(x=>x.passed).length;save("observations.json",result);app.quit();}
const timer=setTimeout(()=>void finish(new Error("LOCAL_FIXTURE_30_SECOND_BOUND")),30000);
process.on("uncaughtException",e=>void finish(e));process.on("unhandledRejection",e=>void finish(e));
app.whenReady().then(async()=>{
assert.equal(process.versions.electron,"41.7.1");guard(session.defaultSession);
const ts=require(path.join(repo,"node_modules/typescript/lib/typescript.js"));
const file=path.join(repo,"src/adapters/chatgpt-web/browser-worker.ts"),source=fs.readFileSync(file,"utf8");
result.sourceSha256=crypto.createHash("sha256").update(source).digest("hex");
const tree=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true),methods=[];
function visit(n){if(ts.isMethodDeclaration(n)&&n.name.getText(tree)==="responseDomSnapshot")methods.push(n);ts.forEachChild(n,visit);}visit(tree);assert.equal(methods.length,1);
const calls=[];function find(n){if(ts.isCallExpression(n)&&n.expression.getText(tree)==="responseTurn.evaluate")calls.push(n);ts.forEachChild(n,find);}find(methods[0]);assert.equal(calls.length,1);
const callback=ts.transpileModule("const responseCallback="+calls[0].arguments[0].getText(tree)+";",{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
assert.equal(/require\s*\(/.test(callback),false);
win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:"json-diagnostic-fixture",sandbox:true,contextIsolation:true,nodeIntegration:false}});
win.webContents.setWindowOpenHandler(()=>({action:"deny"}));win.webContents.on("will-navigate",e=>e.preventDefault());await win.loadURL("about:blank");
const nonce="0123456789abcdef0123456789abcdef";
const frame="[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:"+nonce+"]]][[[DECISION_TOOL_CALL]]][[[CALLS_BEGIN]]][[[CALLS_END]]][[[JDCLOUD_NATIVE_RELAY_V4_END:"+nonce+"]]]";
const escaped=JSON.stringify(frame+' $_.Name C:\\fixture\\n "quoted" \n\t\r');
const cases=[
{name:"exact-json-string",text:JSON.stringify(frame),protected:true},
{name:"escaped-control-and-windows-path",text:escaped,protected:true},
{name:"literal-lf",text:'"private_A\nprivate_B"',kind:"control_character",character:"line_feed",position:10},
{name:"literal-tab",text:'"private_A\tprivate_B"',kind:"control_character",character:"tab",position:10},
{name:"literal-cr",text:'"private_A\rprivate_B"',kind:"control_character",character:"carriage_return",position:10},
{name:"bad-escape",text:'"private_A\\q"',kind:"invalid_escape",character:"other",position:11},
{name:"bad-unicode",text:'"private_A\\u12x4"',kind:"invalid_unicode_escape",character:"other",position:14},
{name:"inner-unescaped-quote",text:'"private_A"private_B"',kind:"trailing_content",character:"other",position:11},
{name:"unterminated",text:'"private_A',kind:"unterminated_string",character:"end_of_input",position:10},
{name:"arbitrary-invalid-token-redaction",text:"PRIVATE_SECRET_SENTINEL",kind:"unknown",character:"unknown"},
{name:"valid-object-not-a-frame",text:'{"PRIVATE_SECRET_SENTINEL":"value"}',reason:"not_tool_frame"},
{name:"extra-json-value",text:JSON.stringify(frame)+' ""',kind:"trailing_content",character:"quote",position:JSON.stringify(frame).length+1},
{name:"outside-prose",text:JSON.stringify(frame),outside:true,reason:"outside_text"},
{name:"split-span-valid",text:JSON.stringify(frame),split:true,protected:true}
];
for(const item of cases){
const data={...item};
const snapshot=await win.webContents.executeJavaScript("(()=>{"+callback+"const item="+JSON.stringify(data)+";document.body.innerHTML='<article id=\"turn\" data-turn-key><div data-chatgpt-search-message-ids><div data-chatgpt-selection-message-id><div data-markdown-text-style><div data-markdown-copy><div data-markdown-copy>JSON</div><div><pre><code></code></pre></div></div></div></div></div><button aria-label=\"复制\">copy</button></article>';const code=document.querySelector('code');if(item.split){for(const char of item.text){const span=document.createElement('span');span.textContent=char;code.append(span);}}else code.textContent=item.text;if(item.outside){document.querySelector('[data-markdown-text-style]').append('prose');}return responseCallback(document.querySelector('#turn'),'button[aria-label=\"复制\"]');})()");
let passed=true,error=null;
try{
assert.equal(snapshot.toolFrameProtected,!!item.protected);
if(item.protected){assert.equal(snapshot.protocolText,JSON.parse(item.text));assert.equal(snapshot.toolFramePresentation.reason,"protected");assert.equal(snapshot.toolFramePresentation.jsonError,undefined);}
else if(item.reason){assert.equal(snapshot.toolFramePresentation.reason,item.reason);assert.equal(snapshot.toolFramePresentation.jsonError,undefined);}
else{assert.equal(snapshot.toolFramePresentation.reason,"invalid_json");assert.deepEqual(snapshot.toolFramePresentation.jsonError,{kind:item.kind,character:item.character,...(item.position!==undefined?{position:item.position}:{})});}
const metadata=JSON.stringify(snapshot.toolFramePresentation);assert(!metadata.includes("private_A")&&!metadata.includes("PRIVATE_SECRET_SENTINEL"));
}catch(e){passed=false;error=e.message;}
result.cases.push({name:item.name,passed,error,presentation:snapshot.toolFramePresentation,protected:snapshot.toolFrameProtected});
}
assert.equal(result.networkRequests,0);await finish();
}).catch(finish);

