"use strict";
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const ts=require('typescript');
const source=fs.readFileSync(path.join(__dirname,'../src/adapters/chatgpt-web/browser-worker.ts'),'utf8');
const tree=ts.createSourceFile('worker.ts',source,ts.ScriptTarget.Latest,true);
const transpile=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
function nodes(predicate){const found=[];function walk(n){if(predicate(n))found.push(n);ts.forEachChild(n,walk);}walk(tree);return found;}
function harness(rejectCapture=false){
  const branches=nodes(n=>ts.isIfStatement(n)&&n.expression.getText(tree)==='snapshot.responsePresent'&&n.elseStatement?.getText(tree).includes('domHealthTracker.update'));
  assert.equal(branches.length,1);const branch=branches[0].elseStatement.getText(tree);
  assert.match(branch,/captureFailureResponseDom\(page, true\)/,'Missing-response branch must collect anonymous structure before the terminal deadline');
  const classes=nodes(n=>ts.isClassDeclaration(n)&&n.name?.getText(tree)==='ChatGptTurnDomHealthTracker');assert.equal(classes.length,1);
  const health=transpile(classes[0].getText(tree).replace(/^export /,''));
  const log=[],captureCalls=[],clock={now:1000},page={fixture:true};
  const build=new Function('Date','page','captureFailureResponseDom','diagnostics',`${health}\nlet loggedCompletionWait=false;const sentAt=1000;const domHealthTracker=new ChatGptTurnDomHealthTracker(60000,500,750);return async function(running=false,sawRunning=false){${transpile(branch)}};`);
  const run=build({now:()=>clock.now},page,async(p,anonymous)=>{captureCalls.push({samePage:p===page,anonymous});if(rejectCapture)throw new Error('SECRET_DIAGNOSTIC_ERROR_MUST_NOT_BE_RECORDED');return {assistantCount:0,unmatchedStructure:{candidateCount:1,nodes:[]}};},{record:(checkpoint,details)=>log.push({checkpoint,details})});
  return {clock,run,log,captureCalls};
}
test('missing-response phase captures once at 30 seconds without depending on stop recognition',async()=>{
  const h=harness();await h.run(false,false);h.clock.now=30999;await h.run(false,false);assert.equal(h.log.length,0);
  h.clock.now=31000;await h.run(false,false);assert.equal(h.log.length,1);assert.equal(h.log[0].checkpoint,'response-unmatched-30s');assert.equal(h.log[0].details.running,false);assert.deepEqual(h.captureCalls,[{samePage:true,anonymous:true}]);
  // Generation observed before the first answer clears the missing-DOM timer.
  // Once generation stops, a fresh 60-second grace starts; the one-shot probe
  // must not be repeated while that existing grace is in effect.
  h.clock.now=45000;await h.run(true,true);assert.equal(h.log.length,1);
  h.clock.now=61000;await h.run(false,true);assert.equal(h.log.length,1);
  h.clock.now=120999;await h.run(false,true);assert.equal(h.log.length,1);
  h.clock.now=121000;await assert.rejects(h.run(false,true),/did not create a response DOM/);assert.equal(h.log.length,1);
});
test('anonymous probe failure is recorded without error text and is never retried',async()=>{
  const h=harness(true);await h.run(true,true);h.clock.now=31000;await h.run(true,true);assert.deepEqual(h.log[0].details.structure,{unavailable:true});assert(!JSON.stringify(h.log).includes('SECRET'));h.clock.now=40000;await h.run();assert.equal(h.captureCalls.length,1);
});
test('terminal DOM rejection precedes a late diagnostic and remains fail closed',async()=>{
  const h=harness();await h.run();h.clock.now=62000;await assert.rejects(h.run(),/did not create a response DOM/);assert.equal(h.captureCalls.length,0);
});
