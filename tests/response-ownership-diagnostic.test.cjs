'use strict';
// Actual diagnostic callback with explicit in-memory DOM doubles. This verifies
// projection/privacy only; Chromium selector behavior and live UI remain untested.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),ts=require('typescript');
const source=fs.readFileSync(path.join(__dirname,'../src/adapters/chatgpt-web/browser-worker.ts'),'utf8');
const tree=ts.createSourceFile('worker.ts',source,ts.ScriptTarget.Latest,true),callbacks=[];
function walk(n){if(ts.isFunctionDeclaration(n)&&n.name?.getText(tree)==='captureFailureResponseDom'){
 function find(x){if(ts.isCallExpression(x)&&x.expression.getText(tree)==='page.evaluate')callbacks.push(x.arguments[0].getText(tree));ts.forEachChild(x,find);}find(n);
}ts.forEachChild(n,walk);}walk(tree);assert.equal(callbacks.length,1);
const js=ts.transpileModule('const callback='+callbacks[0]+';', {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const secret='DO_NOT_CAPTURE_VALUES_OR_CONTENT_9c87';
class ElementDouble {
 constructor(parent=null,markers=[],tag='div'){this.parentElement=parent;this.tagName=tag.toUpperCase();this.attributes=new Map(markers.map(n=>[n,secret]));this.children=[];this.textContent=secret;this.classList={contains:()=>false};parent?.children.push(this);}
 hasAttribute(n){return this.attributes.has(n);}
 getAttribute(n){return this.attributes.get(n)??null;}
 getBoundingClientRect(){return {width:20,height:20};}
 matches(s){return s.split(',').some(part=>{const token=part.trim();const m=/^\[([^=\]]+)\]$/.exec(token);return m?this.hasAttribute(m[1]):token===this.tagName.toLowerCase();});}
 closest(s){for(let n=this;n;n=n.parentElement)if(n.matches(s))return n;return null;}
 querySelector(s){for(const child of this.children){if(child.matches(s))return child;const nested=child.querySelector(s);if(nested)return nested;}return null;}
}
const div=(parent,marker)=>new ElementDouble(parent,marker?[marker]:[]);
function deep(parent){for(let i=0;i<12;i++)parent=div(parent);return div(parent,'data-markdown-text-style');}
function inspect(candidates,alerts=[]){
 const document={querySelectorAll:s=>s.startsWith('main :is(')?candidates:s==='[role="alert"], [role="alertdialog"]'?alerts:[]};
 const style=()=>({display:'block',visibility:'visible',opacity:'1'});
 return new Function('document','getComputedStyle',js+'return callback({assistantSelector:".fixture-assistant",composerSelector:".fixture-composer",completionActionSelector:".fixture-copy",stopButtonSelector:".fixture-stop",structureOnly:true});')(document,style);
}
function rooted(){const main=new ElementDouble(null,[],'main'),conversation=div(main,'data-chatgpt-conversation-selection-target'),turn=div(conversation,'data-turn-key');return {main,conversation,turn};}
test('deep unmarked response ownership is projected beyond the eight-level sample',()=>{
 const {turn}=rooted(),leaf=deep(turn),node=inspect([leaf]).unmatchedStructure.nodes[0];
 assert.equal(node.ancestors.length,8);assert(!node.ancestors.some(n=>n.markers.includes('data-turn-key')));
 assert.deepEqual(node.ownership,{conversationRootPresent:true,keyedTurnPresent:true,keyedTurnInConversation:true,messageUnitPresent:false,messageUnitInKeyedTurn:null,insideUserBubble:false,messageUnitContainsUserBubble:null,insideStreamingStatus:false});
 assert.equal(node.ancestorSampleTruncated,true);
});
test('deep user bubble and user-unit sibling are not mislabelled as unmarked response',()=>{
 const {turn}=rooted(),unit=div(turn,'data-chatgpt-search-message-ids'),user=div(unit,'data-user-message-bubble');
 const nodes=inspect([deep(user),deep(unit)]).unmatchedStructure.nodes;
 assert.equal(nodes[0].ownership.insideUserBubble,true);assert.equal(nodes[1].ownership.insideUserBubble,false);
 for(const node of nodes){assert.equal(node.ownership.messageUnitPresent,true);assert.equal(node.ownership.messageUnitInKeyedTurn,true);assert.equal(node.ownership.messageUnitContainsUserBubble,true);}
});
test('keyless content, status and orphan keyed turns remain distinguishable',()=>{
 const {main,conversation,turn}=rooted(),status=div(turn,'data-streaming-response-status'),orphan=div(main,'data-turn-key');
 const nodes=inspect([deep(conversation),deep(status),deep(orphan)]).unmatchedStructure.nodes;
 assert.equal(nodes[0].ownership.keyedTurnPresent,false);assert.equal(nodes[0].ownership.keyedTurnInConversation,null);
 assert.equal(nodes[1].ownership.insideStreamingStatus,true);
 assert.equal(nodes[2].ownership.keyedTurnPresent,true);assert.equal(nodes[2].ownership.keyedTurnInConversation,false);
});
test('same anonymous limits and no values, text, URLs or HTML are emitted',()=>{
 const {turn}=rooted(),result=inspect(Array.from({length:105},()=>deep(turn)));
 assert.equal(result.unmatchedStructure.nodes.length,96);assert.equal(result.unmatchedStructure.truncated,true);
 assert(!JSON.stringify(result).includes(secret));assert(!('url' in result));assert(!('title' in result));
 for(const node of result.unmatchedStructure.nodes){assert.equal(node.ancestors.length,8);assert(node.ownership);assert(Object.values(node.ownership).every(v=>v===null||typeof v==='boolean'));}
});
test('shallow path reaching main is explicitly not truncated',()=>{
 const main=new ElementDouble(null,[],'main'),node=inspect([div(main,'data-markdown-text-style')]).unmatchedStructure.nodes[0];
 assert.equal(node.ancestorSampleTruncated,false);assert.equal(node.ancestors.length,1);assert.equal(node.ownership.conversationRootPresent,false);
});

test('missing-response diagnostics keep exact alert ownership without collecting error text or marker values',()=>{
 const {main,turn}=rooted(),unit=div(turn,'data-chatgpt-search-message-ids'),user=div(unit,'data-user-message-bubble');
 const insideUser=new ElementDouble(user,[],'aside'),owned=new ElementDouble(turn,[],'aside'),global=new ElementDouble(null,[],'aside');
 for(const n of [insideUser,owned,global])n.attributes.set('role','alert');
 const result=inspect(Array.from({length:150},()=>deep(main)),[insideUser,owned,global]);
 assert.equal(result.unmatchedStructure.nodes.length,96);assert.equal(result.unmatchedStructure.candidateCount,153);
 const alerts=result.unmatchedStructure.nodes.filter(n=>n.uiAlert);
 assert.equal(alerts.length,3);assert(alerts.every(n=>n.tag==='aside'));
 assert.equal(alerts[0].ownership.insideUserBubble,true);
 assert.equal(alerts[1].ownership.keyedTurnInConversation,true);assert.equal(alerts[1].ownership.insideUserBubble,false);
 assert.equal(alerts[2].ownership.conversationRootPresent,false);assert.equal(alerts[2].ownership.keyedTurnPresent,false);
 assert(!JSON.stringify(result).includes(secret));
});
