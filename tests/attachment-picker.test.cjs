"use strict";
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const ts=require('typescript');
const source=fs.readFileSync(path.join(__dirname,'../src/adapters/chatgpt-web/browser-worker.ts'),'utf8');
const tree=ts.createSourceFile('worker.ts',source,ts.ScriptTarget.Latest,true);
const worker=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==='ChatGptBrowserWorker');
const method=worker.members.find(n=>n.name?.getText(tree)==='attachFiles');
const errorClass=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==='ChatGptPromptAttachmentError');
const transpile=s=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const build=new Function('chatGptPromptFilePayloads','CHATGPT_SEND_BUTTON_SELECTOR','Date','setTimeout',
  transpile(`${errorClass.getText(tree)}\nclass AttachmentHarness { ${method.getText(tree)} }`)+ ';return AttachmentHarness.prototype.attachFiles;');
const file={name:'request.zip',mimeType:'application/zip',buffer:Buffer.from('synthetic fixture only')};
function harness(o={}){
  const target=o.image?{name:'codex-input-image-1.png',mimeType:'image/png',kind:'input-image',buffer:Buffer.from([137,80,78,71])}:file;
  const calls=[],payloads=[target],clock={now:0};let chooserResolve,chooserReject,clicked=false;
  const chooserPending=new Promise((resolve,reject)=>{chooserResolve=resolve;chooserReject=reject;});
  // A pending promise without a listener never rejects unless the chooser route installs it.
  const chooser={setFiles:async files=>{assert(clicked);assert.strictEqual(files,payloads);calls.push('chooserSet');if(o.setFail)throw Error('set failed');}};
  const filter=x=>({filter:options=>{assert.deepEqual(options,{visible:true});return x;}});
  const menu={click:async options=>{assert.equal(options.timeout,20000);calls.push('uploadClick');clicked=true;if(o.clickFail)throw Error('click failed');if(o.timeout)chooserReject(Error('chooser timeout'));else chooserResolve(chooser);}};
  const form={
    getByRole:(role,options)=>{
      if(role==='button'&&options.name==='添加文件等内容'){assert.deepEqual(options,{name:'添加文件等内容',exact:true});return filter({click:async options=>{assert.equal(options.timeout,20000);calls.push('menuOpen');if(o.ambiguous)throw Error('strict mode violation');}});}
      const modern=role==='button'&&options.name===target.name,remove=role==='button'&&options.name==='移除 '+target.name;
      const quotedRemove=role==='button'&&options.name==='移除“'+target.name+'”';
      assert(role==='group'||modern||remove||quotedRemove);assert.equal(options.exact,true);
      if(role==='group')assert.equal(options.name,target.name);
      const unavailable=o.tileFail||((remove||quotedRemove)&&(o.removeFail||(o.quotedImage?!quotedRemove:quotedRemove)));
      const locator={
        isVisible:async()=>modern&&!!o.modernTile,
        unavailable,
        waitFor:async options=>{assert.deepEqual(options,{state:'visible',timeout:60000});calls.push(remove||quotedRemove?'removeTile':'tile');if(unavailable||(!modern&&!remove&&!quotedRemove&&o.modernTile))throw Error('tile missing');},
        or:other=>{if(remove||quotedRemove)return {waitFor:async options=>{assert.deepEqual(options,{state:'visible',timeout:60000});calls.push('removeTile');if(unavailable&&other.unavailable)throw Error('tile missing');}};return {filter:options=>{assert.deepEqual(options,{visible:true});return {waitFor:async options=>{assert.deepEqual(options,{state:'visible',timeout:60000});calls.push('tile');if(o.tileFail)throw Error('tile missing');}};}};},
      };return locator;
    },
    locator:selector=>{assert.equal(selector,'SEND_SELECTOR');return filter({isEnabled:async()=>{calls.push('sendCheck');return !o.disabled;}});},
  };
  const input={count:async()=>o.legacy?1:0,waitFor:async()=>{calls.push('legacyWait');if(!o.legacy)throw Error('legacy input absent');},setInputFiles:async files=>{assert.strictEqual(files,payloads);calls.push('legacySet');}};
  const page={
    locator:selector=>{if(selector==='input[data-testid="upload-photos-input"]')return input;assert.equal(selector,'[role="alert"]');return {allInnerTexts:async()=>['fixture rejection']};},
    getByRole:(role,options)=>{assert.equal(role,'button');assert.equal(options.exact,true);const label=o.uploadLabel??'添加照片和文件 从电脑上传';assert(typeof options.name==='string'?options.name===label:options.name.test(label),'unrecognized upload label');return filter(menu);},
    waitForEvent:(event,options)=>{assert.equal(event,'filechooser');assert.deepEqual(options,{timeout:20000});calls.push('listen');return chooserPending;},
  };
  const fn=build(()=>{calls.push('payloadValidation');if(o.invalid)throw Error('attachment capacity exceeded');return o.empty?[]:payloads;},'SEND_SELECTOR',{now:()=>clock.now},fn=>{clock.now+=60001;fn();});
  const run=()=>fn.call({activeComposer:async()=>{calls.push('composer');return {locator:selector=>{assert.equal(selector,'xpath=ancestor::form[1]');return form;}};}},page,{images:[]},payloads,'context');
  return {run,calls,expire:()=>chooserReject(Error('chooser timeout'))};
}
test('empty payload does not touch UI',async()=>{const h=harness({empty:true});await h.run();assert.deepEqual(h.calls,['payloadValidation']);});
test('capacity failure precedes any composer mutation',async()=>{const h=harness({invalid:true});await assert.rejects(h.run(),/capacity/);assert.deepEqual(h.calls,['payloadValidation']);});
test('legacy upload remains direct and checked',async()=>{const h=harness({legacy:true});await h.run();assert.deepEqual(h.calls,['payloadValidation','composer','legacyWait','legacySet','tile','sendCheck']);});
test('observed modern menu registers chooser before exactly one click and sets unchanged payload once',async()=>{const h=harness();await h.run();assert.deepEqual(h.calls,['payloadValidation','composer','menuOpen','listen','uploadClick','chooserSet','tile','sendCheck']);});
test('ambiguous composer control fails closed without chooser or file set',async()=>{const h=harness({ambiguous:true});await assert.rejects(h.run(),/strict/);assert(!h.calls.includes('listen'));assert(!h.calls.includes('chooserSet'));});
test('chooser timeout never falls back to another upload',async()=>{const h=harness({timeout:true});await assert.rejects(h.run(),/chooser timeout/);assert.equal(h.calls.filter(x=>x==='uploadClick').length,1);assert(!h.calls.includes('chooserSet'));});
test('click rejection is joined with pending chooser before returning, never setting files',async()=>{const h=harness({clickFail:true});let settled=false;const result=h.run().then(()=>{settled=true;},e=>{settled=true;return e;});await new Promise(r=>setImmediate(r));assert.equal(settled,false);h.expire();const error=await result;assert.match(error.message,/click failed/);assert(!h.calls.includes('chooserSet'));});
test('file selection failure is not replayed',async()=>{const h=harness({setFail:true});await assert.rejects(h.run(),/set failed/);assert.equal(h.calls.filter(x=>x==='chooserSet').length,1);assert(!h.calls.includes('tile'));});
test('missing exact tile preserves context attachment error and prevents readiness success',async()=>{const h=harness({tileFail:true});await assert.rejects(h.run(),e=>e.name==='ChatGptPromptAttachmentError'&&e.attachmentKind==='context'&&/fixture rejection/.test(e.message));assert(!h.calls.includes('sendCheck'));});
test('disabled send preserves bounded failure after accepted tile',async()=>{const h=harness({disabled:true});await assert.rejects(h.run(),e=>e.name==='ChatGptPromptAttachmentError'&&/ready to send/.test(e.message));assert(h.calls.includes('tile'));assert.equal(h.calls.filter(x=>x==='chooserSet').length,1);});
test('observed calculation-machine Chinese label registers one chooser and sets bytes once',async()=>{const h=harness({uploadLabel:'添加照片和文件 从计算机上传'});await h.run();assert.equal(h.calls.filter(x=>x==='chooserSet').length,1);});
test('unknown upload labels remain rejected, not substring-matched',async()=>{for(const label of ['添加照片和文件 从云端上传','伪造 添加照片和文件 从计算机上传','添加照片和文件 从计算机上传并共享']){const h=harness({uploadLabel:label});await assert.rejects(h.run(),/unrecognized upload label/);assert(!h.calls.includes('chooserSet'));}});



test('observed modern filename button plus exact remove control is accepted before send readiness',async()=>{const h=harness({modernTile:true});await h.run();assert(h.calls.includes('removeTile'));assert.equal(h.calls.filter(x=>x==='chooserSet').length,1);});
test('modern filename button without matching remove control fails closed',async()=>{const h=harness({modernTile:true,removeFail:true});await assert.rejects(h.run(),e=>e.name==='ChatGptPromptAttachmentError');assert(!h.calls.includes('sendCheck'));});

test('observed image-specific curly-quoted remove label is accepted without another upload',async()=>{const h=harness({image:true,modernTile:true,quotedImage:true});await h.run();assert(h.calls.includes('removeTile'));assert(h.calls.includes('sendCheck'));assert.equal(h.calls.filter(x=>x==='chooserSet').length,1);});
test('image still requires its exact matching remove label',async()=>{const h=harness({image:true,modernTile:true,quotedImage:true,removeFail:true});await assert.rejects(h.run(),e=>e.name==='ChatGptPromptAttachmentError');assert(!h.calls.includes('sendCheck'));});
test('quoted label is not broadened to non-image context attachments',async()=>{const h=harness({modernTile:true,quotedImage:true});await assert.rejects(h.run(),e=>e.name==='ChatGptPromptAttachmentError');assert(!h.calls.includes('sendCheck'));});

