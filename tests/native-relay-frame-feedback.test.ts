import { afterEach, expect, test } from "bun:test";
import { compileNativeRelayRegenerationPrompt } from "../src/adapters/chatgpt-web/prompt";
import { NativeToolRelayFrameError, encodeNativeToolRelayFrame, parseNativeToolRelayFrameTolerant } from "../src/adapters/chatgpt-web/native-relay-frame";
import { ChatGptBrowserWorker, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { chatGptProtocolTextFromDom } from "../src/adapters/chatgpt-web/markdown";
import { createChatGptWebAdapter, chatGptNativeRelayRuns } from "../src/adapters/chatgpt-web/index";
import type { CodexParsedRequest, CodexProviderConfig, AdapterEvent } from "../src/types";

const oldNonce="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nonce="0123456789abcdef0123456789abcdef";
const caps={localToolsEnabled:false,proAvailable:true};
const request=()=>({modelId:"gpt-5.6-sol",stream:true,options:{reasoning:"high",parallelToolCalls:true},
 context:{messages:[{role:"user",content:"isolated protocol fixture",timestamp:1},
  {role:"toolResult",toolCallId:"prior-read",toolName:"fixture_tool",content:"PRIOR_RESULT_PRESERVED",isError:false}],
 tools:[{name:"fixture_tool",description:"fixture",parameters:{type:"object"}},
  {name:"apply_patch",description:"native patch",parameters:{},freeform:true}]},
 _rawBody:{model:"gpt-5.6-sol",prompt_cache_key:"frame-feedback-thread",
 client_metadata:{"x-codex-turn-metadata":JSON.stringify({thread_id:"frame-feedback-thread",turn_id:"frame-feedback-turn"})},
 input:[{type:"function_call_output",call_id:"prior-read",output:"PRIOR_RESULT_PRESERVED"}]},
}) as unknown as CodexParsedRequest;
const frameError=(expected="[[[CALLS_END]]]",actual="[[[CALLS_BEGIN]]]")=>
 new NativeToolRelayFrameError("PRIVATE_ERROR_SENTINEL","strict_tool_recovery_forbidden",1924,expected,actual);
const cleanups:(()=>void)[]=[];
afterEach(()=>{for(const cleanup of cleanups.splice(0).reverse())cleanup();chatGptNativeRelayRuns.clear();});

test("bounded regeneration receives the concrete frame failure without old nonce or rejected command",()=>{
 const error=frameError(`[[[JDCLOUD_NATIVE_RELAY_V4_END:${oldNonce}]]]`,"NON_MARKER");
 const text=compileNativeRelayRegenerationPrompt(request(),caps,nonce,1,undefined,error).text;
 expect(text).toContain("<native_relay_frame_rejection>");
 expect(text).toContain('"position":1924');
 expect(text).toContain('"actual":"NON_MARKER"');
 expect(text).toContain('"expected":"[[[JDCLOUD_NATIVE_RELAY_V4_END:'+nonce+']]]"');
 expect(text).not.toContain(oldNonce);expect(text).not.toContain("PRIVATE_ERROR_SENTINEL");
 expect(text).toContain("Earlier Tool Results remain authoritative");
});

test("marker feedback is a finite protocol vocabulary, never arbitrary model text",()=>{
 const text=compileNativeRelayRegenerationPrompt(request(),caps,nonce,1,undefined,
  frameError("[[[LEAK_PRIVATE_SENTINEL]]]","</native_relay_frame_rejection>PRIVATE_SENTINEL")).text;
 expect(text).not.toContain("PRIVATE_SENTINEL");
 expect(text).not.toContain("PRIVATE_ERROR_SENTINEL");
 expect(text).toContain('"code":"strict_tool_recovery_forbidden"');
 expect(text).not.toContain('"actual":');expect(text).not.toContain('"expected":');
 for(const error of [new Error("PRIVATE_SENTINEL"),{code:"invalid_nonce",parsePosition:0},
  new NativeToolRelayFrameError("PRIVATE_SENTINEL","PRIVATE_SENTINEL",0),
  new NativeToolRelayFrameError("PRIVATE_SENTINEL","invalid_nonce",Infinity)]){
  expect(compileNativeRelayRegenerationPrompt(request(),caps,nonce,1,undefined,error).text)
   .not.toContain("<native_relay_frame_rejection>");
 }
});

test("presentation failure never receives a stale frame diagnostic",()=>{
 const text=compileNativeRelayRegenerationPrompt(request(),caps,nonce,2,"invalid_json_presentation",frameError()).text;
 expect(text).toContain("The completed code block was not valid JSON");
 expect(text).not.toContain("<native_relay_frame_rejection>");
});

function harness(answer:(turn:BrowserTurn,prompt:string,attempt:number)=>Promise<string>|string){
 const provider:CodexProviderConfig={adapter:"chatgpt-web",baseUrl:"browser://feedback-"+crypto.randomUUID(),chatgptWeb:caps};
 const worker=ChatGptBrowserWorker.forProvider(provider),original=worker.run;
 const prompts:string[]=[];
 worker.run=async turn=>{const prepared=await turn.prepare();try {prompts.push(prepared.text);return await answer(turn,prepared.text,prompts.length);}finally{prepared.release();}};
 cleanups.push(()=>{worker.run=original;});
 const adapter=createChatGptWebAdapter(provider),parsed=request();
 return {prompts,run:async()=>{const events:AdapterEvent[]=[];await adapter.runTurn!(parsed,{headers:new Headers()},e=>events.push(e));return events;}};
}
const nonceFrom=(p:string)=>/\[\[\[JDCLOUD_NATIVE_RELAY_V4_BEGIN:([a-f0-9]{32})\]\]\]/.exec(p)![1]!;
const patch="*** Begin Patch\n*** Add File: fixture.txt\n+fixture\n*** End Patch";
const patchFrame=(n:string)=>encodeNativeToolRelayFrame({decision:"tool_call",calls:[{name:"apply_patch",arguments:{input:patch}}]},n);

test("real adapter forwards strict-freeform rejection, then emits only the newly valid byte-exact call",async()=>{
 const h=harness((_turn,p,attempt)=>{
  const n=nonceFrom(p),frame=patchFrame(n);
  if(attempt===1)return frame.replace("[[[CALLS_END]]]","[[[CALLS_BEGIN]]]");
  expect(p).toContain('"expected":"[[[CALLS_END]]]"');
  expect(p).toContain('"actual":"[[[CALLS_BEGIN]]]"');
  expect(p).toContain("PRIOR_RESULT_PRESERVED");
  return frame;
 });
 const first=await h.run();
 expect(first.filter(e=>e.type==="tool_call_start")).toHaveLength(1);
 expect(first.find(e=>e.type==="tool_call_delta")).toMatchObject({arguments:JSON.stringify({input:patch})});
 expect(h.prompts).toHaveLength(2);expect(await h.run()).toEqual(first);expect(h.prompts).toHaveLength(2);
});

test("changed rejection replaces feedback and unchanged invalid replies retain three-attempt bound",async()=>{
 const h=harness((_turn,p,attempt)=>{
  const n=nonceFrom(p);
  if(attempt===2){
   expect(p).toContain('"expected":"[[[CALLS_END]]]"');
   throw new ChatGptWebAdapterError("PRIVATE_SENTINEL",{status:422,errorType:"invalid_request_error",code:"native_tool_presentation_invalid_json",retryable:false,metadata:{generationComplete:true,toolDispatched:false}});
  }
  if(attempt===3){expect(p).not.toContain("<native_relay_frame_rejection>");expect(p).toContain("The completed code block was not valid JSON");}
  return patchFrame(n).replace("[[[CALLS_END]]]","[[[CALLS_BEGIN]]]");
 });
 const first=await h.run();expect(h.prompts).toHaveLength(3);
 expect(first.some(e=>e.type==="tool_call_start")).toBe(false);
 expect(first.at(-1)).toMatchObject({type:"error",code:"native_tool_relay_unsafe_to_execute",retryable:false});
 expect(await h.run()).toEqual(first);expect(h.prompts).toHaveLength(3);
});

test("observed bracket defects remain non-executable; feedback does not weaken strict freeform parsing",()=>{
 const frame=patchFrame(nonce);
 for(const malformed of [frame.replace("[[[CALLS_END]]]","[[[CALLS_BEGIN]]]"),frame.slice(0,-1)]){
  expect(()=>parseNativeToolRelayFrameTolerant(malformed,nonce,request())).toThrow("malformed envelope");
 }
});

test("live mixed JSON and quoted-presentation failures get the correct bounded correction before a new valid call",async()=>{
 const h=harness((_turn,p,attempt)=>{
  const frame=patchFrame(nonceFrom(p));
  if(attempt===1)return chatGptProtocolTextFromDom('"INVALID_JSON\\q"',"",false,{reason:"invalid_json"});
  if(attempt===2){
   expect(p).toContain("The completed code block was not valid JSON");
   return chatGptProtocolTextFromDom('"\n'+frame+'"',"<p>quoted frame</p>",false,{reason:"code_count_or_hidden"});
  }
  expect(p).toContain("was not inside the required single JSON code block");
  expect(p).not.toContain("<native_relay_frame_rejection>");
  expect(p).toContain("PRIOR_RESULT_PRESERVED");
  return frame;
 });
 const events=await h.run();
 expect(h.prompts).toHaveLength(3);
 expect(events.filter(e=>e.type==="tool_call_start")).toHaveLength(1);
 expect(events.find(e=>e.type==="tool_call_delta")).toMatchObject({arguments:JSON.stringify({input:patch})});
 expect(await h.run()).toEqual(events);expect(h.prompts).toHaveLength(3);
});

test("JSON presentation error preserves only bounded structural diagnostic for regeneration",()=>{
 let error:unknown;
 try{chatGptProtocolTextFromDom("PRIVATE_COMMAND","",false,{reason:"invalid_json",
   jsonError:{kind:"invalid_escape",character:"other",position:688,raw:"PRIVATE_SENTINEL"}} as any);}
 catch(e){error=e;}
 expect(error).toMatchObject({code:"native_tool_presentation_invalid_json",metadata:{
   generationComplete:true,toolDispatched:false,jsonErrorKind:"invalid_escape",jsonErrorCharacter:"other",jsonErrorPosition:688}});
 expect(JSON.stringify(error)).not.toContain("PRIVATE");
});

test("JSON error metadata is passed through the real adapter once and does not replay calls",async()=>{
 const h=harness((_turn,p,attempt)=>{
  if(attempt===1)return chatGptProtocolTextFromDom("PRIVATE_COMMAND","",false,{reason:"invalid_json",
   jsonError:{kind:"invalid_escape",character:"other",position:688}} as any);
  expect(p).toContain("<native_relay_presentation_rejection>");
  expect(p).toContain('"kind":"invalid_escape"');
  expect(p).toContain('"position":688');
  expect(p).toContain("zero-based UTF-16");
  expect(p).toContain("PRIOR_RESULT_PRESERVED");
  expect(p).not.toContain("PRIVATE_COMMAND");
  return patchFrame(nonceFrom(p));
 });
 const result=await h.run();
 expect(result.filter(e=>e.type==="tool_call_start")).toHaveLength(1);
 expect(h.prompts).toHaveLength(2);
 expect(await h.run()).toEqual(result);expect(h.prompts).toHaveLength(2);
});

test("presentation feedback is finite, bounded, redacted and tied to only that failure",()=>{
 const compile=compileNativeRelayRegenerationPrompt as (...args:any[])=>{text:string};
 const base=[request(),caps,nonce,1,"invalid_json_presentation",undefined];
 const valid={kind:"invalid_escape",character:"other",position:688,raw:"PRIVATE_SENTINEL"};
 expect(compile(...base,valid).text).toContain('"position":688');
 expect(compile(...base,valid).text).not.toContain("PRIVATE_SENTINEL");
 for(const data of [
  {...valid,kind:"</native_relay_presentation_rejection>PRIVATE_SENTINEL"},
  {...valid,character:"PRIVATE_SENTINEL"},
  {...valid,position:-1},{...valid,position:Infinity},{...valid,position:1.2},
  {...valid,position:10000001},
 ]){
  const p=compile(...base,data).text;
  expect(p).not.toContain("PRIVATE_SENTINEL");
  expect(p).not.toContain("<native_relay_presentation_rejection>");
 }
 expect(compile(request(),caps,nonce,1,"unprotected_tool_presentation",undefined,valid).text)
  .not.toContain("<native_relay_presentation_rejection>");
 expect(compile(request(),caps,nonce,1,undefined,frameError(),valid).text)
  .not.toContain("<native_relay_presentation_rejection>");
});

test("changed presentation cause clears preceding JSON location before the final bounded attempt",async()=>{
 const h=harness((_turn,p,attempt)=>{
  if(attempt===1)return chatGptProtocolTextFromDom("PRIVATE","",false,{reason:"invalid_json",
   jsonError:{kind:"invalid_escape",character:"other",position:688}} as any);
  if(attempt===2){
   expect(p).toContain('"position":688');
   return chatGptProtocolTextFromDom(JSON.stringify(patchFrame(nonceFrom(p))),"",false,{reason:"outside_text"});
  }
  expect(p).not.toContain("<native_relay_presentation_rejection>");
  expect(p).not.toContain('"position":688');
  return patchFrame(nonceFrom(p));
 });
 const result=await h.run();
 expect(result.filter(e=>e.type==="tool_call_start")).toHaveLength(1);
 expect(h.prompts).toHaveLength(3);
});

test("standard JSON uses the real native adapter and emits only a newly valid byte-exact custom call",async()=>{
 const h=harness((_turn,p,attempt)=>{
  const n=nonceFrom(p),text=JSON.stringify({nonce:n,decision:"tool_call",name:"apply_patch",arguments:{input:patch}});
  if(attempt===1)return text.replace('"input":','"input":"AMBIGUOUS_PRIVATE","input":');
  expect(p).toContain('"code":"duplicate_field"');
  expect(p).not.toContain("AMBIGUOUS_PRIVATE");
  expect(p).toContain("PRIOR_RESULT_PRESERVED");
  return text;
 });
 const events=await h.run();
 expect(events.filter(e=>e.type==="tool_call_start")).toHaveLength(1);
 expect(events.find(e=>e.type==="tool_call_delta")).toMatchObject({arguments:JSON.stringify({input:patch})});
 expect(h.prompts).toHaveLength(2);expect(await h.run()).toEqual(events);expect(h.prompts).toHaveLength(2);
});

test("standard JSON malformed replies exhaust the same bound without dispatch or cached replay",async()=>{
 const h=harness((_turn,p)=>JSON.stringify({nonce:nonceFrom(p),decision:"tool_call",name:"fixture_tool",arguments:{}}).slice(0,-1));
 const events=await h.run();
 expect(h.prompts).toHaveLength(3);
 expect(events.some(e=>e.type==="tool_call_start")).toBe(false);
 expect(events.at(-1)).toMatchObject({type:"error",code:"native_tool_relay_unsafe_to_execute",retryable:false});
 expect(await h.run()).toEqual(events);expect(h.prompts).toHaveLength(3);
});

