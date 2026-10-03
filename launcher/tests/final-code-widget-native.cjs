"use strict";
// Synthetic regression from the redacted 2026-10-01 DOM structure, not original HTML.
// Actual responseDomSnapshot callback runs in Chromium; actual Markdown module runs in Node.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {app,BrowserWindow,session,webContents}=require("electron");
const out=process.argv[2],repo=path.resolve(__dirname,"../..");
assert(out&&path.isAbsolute(out));
const save=(n,v)=>fs.writeFileSync(path.join(out,n),JSON.stringify(v,null,2)+"\n",{flag:"wx"});
const result={startedAt:new Date().toISOString(),scope:"Offline actual Chromium callback + actual serializer; synthetic DOM, no model/business/UI acceptance",cases:[],errors:[],networkRequests:0};
for(const name of ["userData","sessionData","crashDumps","temp"]){const p=path.join(out,"data",name);fs.mkdirSync(p,{recursive:true});app.setPath(name,p);}
app.commandLine.appendSwitch("disable-background-networking");
function guard(s){s.setPermissionRequestHandler((_w,_p,cb)=>cb(false));s.setPermissionCheckHandler(()=>false);s.webRequest.onBeforeRequest((d,cb)=>{const allowed=d.url==="about:blank";if(!allowed)result.networkRequests++;cb({cancel:!allowed});});}
let win,finished=false;
app.on("session-created",guard);app.on("window-all-closed",()=>{});
app.on("quit",(_e,exitCode)=>save("quit.json",{at:new Date().toISOString(),exitCode}));
async function finish(error){
 if(finished)return;finished=true;clearTimeout(timer);
 if(error)result.errors.push(String(error.stack||error));
 try{if(win&&!win.isDestroyed()){const closed=new Promise(resolve=>win.once("closed",resolve));win.close();await closed;}
 result.remainingWindows=BrowserWindow.getAllWindows().length;result.remainingWebContents=webContents.getAllWebContents().length;
 assert.equal(result.remainingWindows,0);assert.equal(result.remainingWebContents,0);}catch(e){result.errors.push(e.message);}
 result.completedAt=new Date().toISOString();result.passed=result.cases.filter(x=>x.passed).length;
 result.status=result.errors.length||result.cases.some(x=>!x.passed)?"FAIL":"PASS";save("result.json",result);app.quit();
}
const timer=setTimeout(()=>void finish(new Error("LOCAL_FIXTURE_30_SECOND_BOUND")),30000);
process.on("uncaughtException",e=>void finish(e));process.on("unhandledRejection",e=>void finish(e));
app.whenReady().then(async()=>{
 assert.equal(process.versions.electron,"41.7.1");guard(session.defaultSession);
 const ts=require(path.join(repo,"node_modules/typescript/lib/typescript.js"));
 const file=path.join(repo,"src/adapters/chatgpt-web/browser-worker.ts"),source=fs.readFileSync(file,"utf8");
 result.workerSha256=crypto.createHash("sha256").update(source).digest("hex");
 const tree=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true),calls=[];
 function visit(n){if(ts.isMethodDeclaration(n)&&n.name.getText(tree)==="responseDomSnapshot"){
   function find(x){if(ts.isCallExpression(x)&&x.expression.getText(tree)==="responseTurn.evaluate")calls.push(x);ts.forEachChild(x,find);}find(n);
 }ts.forEachChild(n,visit);}visit(tree);assert.equal(calls.length,1);
 const callback=ts.transpileModule("const responseCallback="+calls[0].arguments[0].getText(tree)+";",{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 assert(!/require\s*\(/.test(callback));
 const {chatGptHtmlToMarkdown,chatGptProtocolTextFromDom}=require(path.join(out,"markdown.cjs"));
 win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{partition:"final-widget-regression",sandbox:true,contextIsolation:true,nodeIntegration:false}});
 win.webContents.setWindowOpenHandler(()=>({action:"deny"}));win.webContents.on("will-navigate",e=>e.preventDefault());await win.loadURL("about:blank");
 const nonce="0123456789abcdef0123456789abcdef";
 const begin="[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:"+nonce+"]]][[[DECISION_FINAL]]][[[FINAL_BEGIN:"+nonce+"]]]";
 const end="[[[FINAL_END:"+nonce+"]]][[[JDCLOUD_NATIVE_RELAY_V4_END:"+nonce+"]]]";
 const tick=String.fromCharCode(96);
 const sample='标题："文本往返"\n路径：C:\\样本\\alpha\\beta.txt\n字段：左\t右\n';
 const special='\tleading  \nA\\_B C:\\n\\t "quoted" & <x>\n'+tick.repeat(3)+'\n'+tick.repeat(4)+'\n尾行\n\n';
 const escape=s=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
 const code=(text,split=false)=>'<code class="fixture-code">'+(split?text.split("\n").map(x=>"<span>"+escape(x)+"</span>").join("\n"):escape(text))+'</code>';
 const widget=(text,opts={})=>'<div><div data-markdown-copy data-theme data-search-result-target>'
  +'<div data-markdown-copy><svg></svg><div>'+ (opts.label||"纯文本")+'</div><div><button>复制</button></div></div>'
  +'<div dir="ltr">'+code(text,opts.split)+'</div></div></div>';
 const cases=[
  {name:"observed-non-pre-widget",body:widget(sample),text:sample,normalized:true},
  {name:"highlight-spans-and-special-literals",body:widget(special,{split:true,label:"代码"}),text:special,normalized:true},
  {name:"list-nested-widget",body:"<ul><li>文件"+widget(sample)+"</li></ul>",text:sample,normalized:true,list:true},
  {name:"standard-pre-control",body:"<pre><code>"+escape(sample)+"</code></pre>",text:sample,plainPre:true},
  {name:"inline-code-control",body:"<p>before <code>A\\_B and  x</code> after</p>",expected:"before "+tick+"A\\_B and x"+tick+" after"},
  {name:"normal-whitespace-not-code-block",body:widget(sample).replace('class="fixture-code"','style="white-space:normal"'),unchanged:true},
  {name:"missing-widget-identity",body:widget(sample).replace(" data-theme",""),unchanged:true},
  {name:"two-codes-ambiguous",body:widget(sample).replace("</code>","</code><code>other</code>"),unchanged:true},
  {name:"extra-body-prose",body:widget(sample).replace("<code","body-prose<code"),unchanged:true},
  {name:"extra-widget-prose",body:widget(sample).replace("<div dir","widget-prose<div dir"),unchanged:true},
  {name:"hidden-code",body:widget(sample).replace('class="fixture-code"','class="fixture-code" style="display:none"'),unchanged:true},
  {name:"nonempty-hidden-code-span",body:widget(sample).replace("</code>",'<span hidden>HIDDEN</span></code>'),unchanged:true},
  {name:"unexpected-header-prose-element",body:widget(sample).replace("<svg></svg>","<p>prose</p>"),unchanged:true},
  {name:"empty-hidden-span",body:widget(sample).replace("</code>",'<span hidden></span></code>'),text:sample,normalized:true},
 ];
 for(const item of cases){
  const frameHtml="<p>"+begin+"</p>"+item.body+"<p>"+end+"</p>";
  const captured=await win.webContents.executeJavaScript("(()=>{"+callback+"document.body.innerHTML='<style>.fixture-code,.fixture-code span{white-space:pre}</style><article id=\"turn\" data-turn-key><div data-chatgpt-search-message-ids><div data-chatgpt-selection-message-id><div data-markdown-text-style></div></div></div><button aria-label=\"复制\">copy</button></article>';document.querySelector('[data-markdown-text-style]').innerHTML="+JSON.stringify(frameHtml)+";const original=document.body.innerHTML;const snapshot=responseCallback(document.querySelector('#turn'),'button[aria-label=\"复制\"]');return {snapshot,unchanged:document.body.innerHTML===original,originalHtml:document.querySelector('[data-markdown-text-style]').innerHTML};})()");
  let error=null;const snap=captured.snapshot,markdown=chatGptProtocolTextFromDom(snap.protocolText,snap.fullHtml,snap.toolFrameProtected,snap.toolFramePresentation);
  try{
   assert(captured.unchanged,"must not mutate page DOM");assert.equal(snap.toolFrameProtected,false);assert(snap.completionActionVisible);
   assert(markdown.includes(begin)&&markdown.includes(end),"protocol markers unchanged");
   if(item.normalized||item.plainPre){
    assert(!markdown.includes("纯文本")&&!markdown.includes("\n代码\n"),"toolbar must not leak");
    const restored=item.list?markdown.replace(/^  /gm,""):markdown;
    assert(restored.includes(item.text),"code text LF/TAB/backslash/trailing newlines lost");
    assert(snap.fullHtml.includes("<pre><code>"),"normalized PRE not present");
    assert(snap.markdownSegments.some(s=>s.html.includes("<pre><code>")),"stream segment differs from full response");
   }
   if(item.unchanged)assert.equal(snap.fullHtml,captured.originalHtml,"ambiguous/unrecognized markup must be preserved");
   if(item.expected)assert(markdown.includes(item.expected),"inline-code control changed");
  }catch(e){error=e.message;}
  result.cases.push({name:item.name,passed:!error,error,markdown,pageDomUnchanged:captured.unchanged});
 }
 const toolFrame="[[[JDCLOUD_NATIVE_RELAY_V4_BEGIN:"+nonce+"]]][[[DECISION_TOOL_CALL]]][[[CALLS_BEGIN]]][[[CALLS_END]]][[[JDCLOUD_NATIVE_RELAY_V4_END:"+nonce+"]]]";
 const protectedCapture=await win.webContents.executeJavaScript("(()=>{"+callback+"const root=document.querySelector('[data-markdown-text-style]');root.innerHTML='<pre><code></code></pre>';root.querySelector('code').textContent="+JSON.stringify(JSON.stringify(toolFrame))+";return responseCallback(document.querySelector('#turn'),'button[aria-label=\"复制\"]');})()");
 const toolPass=protectedCapture.toolFrameProtected&&chatGptProtocolTextFromDom(protectedCapture.protocolText,protectedCapture.fullHtml,true)===toolFrame;
 result.cases.push({name:"protected-tool-protocol-unchanged",passed:toolPass});
 const verifier=begin+'<ZLP_VERIFY nonce="'+nonce+'"><RESULT>PASS</RESULT></ZLP_VERIFY>'+end;
 result.cases.push({name:"verifier-protocol-unchanged",passed:chatGptProtocolTextFromDom(verifier,"irrelevant")===verifier});
 assert.equal(result.networkRequests,0);await finish();
}).catch(finish);

