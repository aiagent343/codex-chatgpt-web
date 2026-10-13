"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {pathToFileURL}=require("node:url");
const ts=require("typescript"),jsxRuntime=require("react/jsx-runtime");
const root=path.resolve(__dirname,"..");
function compile(file) {
 const output=ts.transpileModule(fs.readFileSync(file,"utf8"),{
  fileName:file,compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX},
  reportDiagnostics:true,transformers:{before:[context=>{
   const visit=node=>{
    if(ts.isPropertyAccessExpression(node)&&ts.isMetaProperty(node.expression)
     &&node.expression.keywordToken===ts.SyntaxKind.ImportKeyword&&node.expression.name.text==="meta"&&node.name.text==="url")
     return context.factory.createStringLiteral(pathToFileURL(file).href);
    return ts.visitEachChild(node,visit,context);
   };return source=>ts.visitNode(source,visit);
  }]}
 });assert.deepEqual(output.diagnostics.filter(d=>d.category===ts.DiagnosticCategory.Error),[]);
 return output.outputText;
}
const renderer=compile(path.join(root,"src/App.tsx"));
const translationExports={};
vm.runInNewContext(compile(path.join(root,"src/i18n.ts")),{exports:translationExports});
function render(browser,language,surface="BrowserSurface") {
 const calls=[],before=JSON.stringify(browser),copy=translationExports.copyFor(language);
 const api=new Proxy({}, {get(_target,name){return async (...args)=>{
  calls.push({name,args});
  assert.ok(["showBrowser","openModelBrowser","openLogin"].includes(name),"Unexpected IPC: "+String(name));
 };}});
 const deny=()=>{throw new Error("UNADMITTED_SIDE_EFFECT");};
 const modules={react:{useState:value=>[value,deny],useRef:value=>({current:value}),
  useEffect:deny,useLayoutEffect:deny,useCallback:deny,useMemo:deny},
  "react/jsx-runtime":jsxRuntime,"motion/react":{},"./i18n":translationExports,
  "./icons":{Icon:()=>null},"./auth-confirmation":{runSingleFlight:deny}};
 const context=vm.createContext({exports:{},URL,Error,window:{codexWebLauncher:api},
  require(name){assert.ok(Object.hasOwn(modules,name),name);return modules[name];}});
 // Run the complete production component with fake IPC only. No copied handler,
 // renderer/browser process, network request, credentials or authentication action.
 vm.runInContext(renderer,context);
 context.fixtureProps={browser,copy,browserSlotRef:deny,setError:deny,snapshot:{state:{},buildIdentity:{sourceCommit:"a".repeat(40),buildId:"b".repeat(64)}}};
 assert.ok(["BrowserSurface","SetupSurface"].includes(surface));
 const tree=vm.runInContext(surface+"(fixtureProps)",context);
 const expanded=node=>{
  if(Array.isArray(node))return node.map(expanded);
  if(!node||typeof node!=="object")return node;
  if(typeof node.type==="function")return expanded(node.type(node.props));
  return {...node,props:{...node.props,children:expanded(node.props.children)}};
 };
 const result=expanded(tree),nodes=[];
 const visit=node=>{
  if(Array.isArray(node))node.forEach(visit);
  else if(node&&typeof node==="object"){nodes.push(node);visit(node.props?.children);}
 };visit(result);
 const texts=node=>{
  if(typeof node==="string")return node;
  if(Array.isArray(node))return node.map(texts).join("");
  return node&&typeof node==="object"?texts(node.props?.children):"";
 };
 const empty=nodes.find(n=>n.props?.className==="browser-empty");
 if(surface==="BrowserSurface")assert.ok(empty);
 const buttons=nodes.filter(n=>n.type==="button");
 const primary=buttons.find(n=>n.props.className==="button-primary");
 if(surface==="BrowserSurface")assert.ok(primary);
 assert.equal(JSON.stringify(browser),before,"Presentation must not fabricate auth or readiness state");
 assert.deepEqual(calls,[],"Rendering must not retry, login or send any IPC");
 return {copy,calls,before,browser,nodes,empty,primary,texts,title:texts(nodes.find(n=>n.type==="h1"))};
}
function sample(mode,state,authenticated=false) {
 return {browserMode:mode,authState:state,authenticated,manualAuthSafeMode:true,status:state==="AUTH_CHECK_FAILED"?"error":"idle",
  visible:false,loading:false,canGoBack:false,canGoForward:false,tabs:[],url:"chrome-error://chromewebdata/"};
}
for(const language of ["zh-CN","en"])for(const mode of ["ELECTRON_EMBEDDED","SYSTEM_CHROME"]) {
 for(const source of ['backend_response','page_readback','readiness_helper',undefined]) {
  test(`${language} ${mode}: setup preserves challenge evidence ${source} without calling it sign-out`,()=>{
   const r=render({...sample(mode,'AUTH_CHALLENGE_REQUIRED'),challengeSource:source},language,'SetupSurface');
   const row=r.nodes.find(n=>n.props?.className==='setup-row');
   assert.ok(row);assert.ok(r.texts(row).includes(r.copy.authChallengeTitle));
   assert.ok(r.texts(row).includes(source==='backend_response'?r.copy.authBackendChallenge
    :source==='page_readback'?r.copy.authChallengeRequired:r.copy.authChallengeUnknown));
   assert.ok(!r.texts(row).includes(r.copy.stepAccount));
  });
  test(`${language} ${mode}: challenge evidence ${source} does not imply signed-out or force a completion click`,async()=>{
   const r=render({...sample(mode,'AUTH_CHALLENGE_REQUIRED'),challengeSource:source},language);
   assert.equal(r.title,r.copy.authChallengeTitle);
   const message=source==='backend_response'?r.copy.authBackendChallenge
    :source==='page_readback'?r.copy.authChallengeRequired:r.copy.authChallengeUnknown;
   assert.ok(r.texts(r.empty).includes(message));
   assert.ok(!r.texts(r.empty).includes(r.copy.stepAccount));
   const banner=r.nodes.find(n=>n.props?.className==='manual-auth-banner is-challenge');
   assert.ok(r.texts(banner).includes(message));
   assert.equal(r.texts(r.primary),mode==='SYSTEM_CHROME'?r.copy.openModelBrowser:r.copy.showBrowser);
   await r.primary.props.onClick();
   assert.deepEqual(r.calls.map(c=>c.name),[mode==='SYSTEM_CHROME'?'openModelBrowser':'showBrowser']);
   assert.equal(JSON.stringify(r.browser),r.before);
  });
 }
 test(`${language} ${mode}: failed usability check is not a sign-in request`,async()=>{
  const r=render(sample(mode,"AUTH_CHECK_FAILED"),language);
  assert.equal(r.title,language==="zh-CN"?"ChatGPT 可用性检查失败":"ChatGPT availability check failed");
  assert.ok(r.texts(r.empty).includes(r.copy.authCheckFailed));
  assert.ok(!r.texts(r.empty).includes(r.copy.stepAccount));
  assert.equal(r.texts(r.primary),mode==="SYSTEM_CHROME"?r.copy.openModelBrowser:r.copy.showBrowser);
  await r.primary.props.onClick();
  assert.equal(r.calls.length,1);
  assert.equal(r.calls[0].name,mode==="SYSTEM_CHROME"?"openModelBrowser":"showBrowser");
  assert.equal(JSON.stringify(r.browser),r.before);
 });
 test(`${language} ${mode}: confirmed signed-out keeps the existing user login action`,async()=>{
  const r=render(sample(mode,"MANUAL_AUTH_REQUIRED"),language);
  assert.equal(r.title,r.copy.stepAccount);
  assert.equal(r.texts(r.primary),mode==="SYSTEM_CHROME"?r.copy.openModelBrowser:r.copy.signIn);
  await r.primary.props.onClick();
  assert.equal(r.calls.length,1);
  assert.equal(r.calls[0].name,mode==="SYSTEM_CHROME"?"openModelBrowser":"openLogin");
  assert.equal(JSON.stringify(r.browser),r.before);
 });
 test(`${language} ${mode}: authenticated idle presentation remains unchanged`,()=>{
  const r=render(sample(mode,"AUTH_READY",true),language);
  assert.equal(r.title,r.copy.noActiveTask);
  assert.equal(r.texts(r.primary),mode==="SYSTEM_CHROME"?r.copy.openModelBrowser:r.copy.openChatgpt);
 });
}

