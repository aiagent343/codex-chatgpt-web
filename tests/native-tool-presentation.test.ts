import { expect, test } from "bun:test";
import { compileChatGptWebPrompt, compileNativeRelayRegenerationPrompt,
  compileNativeRelayFreeformInputCorrectionPrompt, compileNativeRelayPowerShellSyntaxCorrectionPrompt } from "../src/adapters/chatgpt-web/prompt";
import { parseNativeToolRelayFrame, encodeNativeToolRelayFrame } from "../src/adapters/chatgpt-web/native-relay-frame";
import { chatGptProtocolTextFromDom } from "../src/adapters/chatgpt-web/markdown";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { readFileSync } from "node:fs";
import type { CodexParsedRequest } from "../src/types";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
const nonce="0123456789abcdef0123456789abcdef";
const parsed={modelId:CHATGPT_WEB_MODEL_ID,context:{messages:[],tools:[{name:"shell_command",description:"Fixture",parameters:{type:"object"}},{name:"apply_patch",parameters:{},freeform:true}]},options:{toolChoice:"auto",parallelToolCalls:true}} as unknown as CodexParsedRequest;
const capabilities={localToolsEnabled:false,proAvailable:true};
test("initial and correction prompts carry one strict JSON object, not escaped arguments twice",()=>{
 const prompts=[compileChatGptWebPrompt(parsed,capabilities,undefined,true,nonce),
  compileNativeRelayRegenerationPrompt(parsed,capabilities,nonce,1),
  compileNativeRelayFreeformInputCorrectionPrompt(parsed,capabilities,nonce,1),
  compileNativeRelayPowerShellSyntaxCorrectionPrompt(parsed,capabilities,nonce,1)];
 for(const {text} of prompts){
  const matches=[...text.matchAll(/~~~~~~~~json\n([^\n]+)\n~~~~~~~~/g)];
  expect(matches).toHaveLength(1);
  const frame=matches[0]![1]!;
  expect(typeof JSON.parse(frame)).toBe("object");
  const decision=parseNativeToolRelayFrame(frame,nonce,parsed);
  expect(decision).toMatchObject({type:"tool_calls",requests:[{arguments:{command:'Get-Date | ForEach-Object {\r\n\t$_.ToString("yyyy-MM-dd HH:mm:ss")\r\n}'}}]});
  expect(text).toContain("single JSON object");
  expect(text).toContain("Do not encode the whole object as a string");
  expect(text).not.toContain("Do not use Markdown fences.");
  expect(text).not.toContain("Do not return JSON, Markdown, a code fence");
 }
});
test("unprotected raw tool frames are never executable through the DOM serialization boundary",()=>{
 const frame=encodeNativeToolRelayFrame({decision:"tool_call",calls:[{name:"shell_command",arguments:{command:"Write-Output $x.Name"}}]},nonce);
 expect(()=>chatGptProtocolTextFromDom(frame,"<p>"+frame+"</p>",false)).toThrow("refusing potentially altered command text");
 let error: unknown;
 try { chatGptProtocolTextFromDom(frame,"<p>"+frame+"</p>",false,{reason:'code_count_or_hidden'}); }
 catch (caught) { error=caught; }
 expect(error).toBeInstanceOf(ChatGptWebAdapterError);
 expect(error).toMatchObject({code:'native_tool_presentation_unprotected',status:422,retryable:false,
   metadata:{generationComplete:true,toolDispatched:false}});
 expect(JSON.stringify(error)).not.toContain('Write-Output');
 expect(chatGptProtocolTextFromDom(frame,"<pre><code></code></pre>",true)).toBe(frame);
});
test("every initial and correction example preserves a separate Windows workdir after exactly one JSON decode",()=>{
 const prompts=[compileChatGptWebPrompt(parsed,capabilities,undefined,true,nonce),
  compileNativeRelayRegenerationPrompt(parsed,capabilities,nonce,1),
  compileNativeRelayFreeformInputCorrectionPrompt(parsed,capabilities,nonce,1),
  compileNativeRelayPowerShellSyntaxCorrectionPrompt(parsed,capabilities,nonce,1)];
 for(const {text} of prompts){
  const blocks=[...text.matchAll(/~~~~~~~~json\n([^\n]+)\n~~~~~~~~/g)];
  expect(blocks).toHaveLength(1);
  const presentation=blocks[0]![1]!;
  expect(parseNativeToolRelayFrame(presentation,nonce,parsed)).toMatchObject({
   type:"tool_calls",requests:[{arguments:{workdir:"C:\\example\\new\\tools"}}]});
  expect(presentation).toContain(String.raw`C:\\example\\new\\tools`);
  expect(text).toContain("every string value, including command, workdir, path and input");
  expect(text).toContain("Standard JSON string escaping applies once");
  expect(text).toContain("syntax-only; do not copy its command or path into the task");
 }
});
test("non-command string escaping is exact and malformed workdir presentation stays non-executable",()=>{
 const args={command:"Get-Date",workdir:String.raw`F:\onedrive\文档\new\tools`,input:'quotes " \\ tab\t\r\n'};
 const frame=encodeNativeToolRelayFrame({decision:"tool_call",calls:[{name:"shell_command",arguments:args}]},nonce);
 const encoded=JSON.stringify(frame);
 expect(parseNativeToolRelayFrame(JSON.parse(encoded),nonce,parsed)).toMatchObject({type:"tool_calls",requests:[{arguments:args}]});
 const malformed=encoded.replace(String.raw`F:\\onedrive`,String.raw`F:\onedrive`);
 expect(malformed).not.toBe(encoded);
 expect(()=>JSON.parse(malformed)).toThrow();
 let error:unknown;
 try {chatGptProtocolTextFromDom(malformed,"<pre><code></code></pre>",false,{reason:"invalid_json"});}
 catch(caught){error=caught;}
 expect(error).toMatchObject({code:"native_tool_presentation_invalid_json",metadata:{toolDispatched:false}});
});
test("ordinary FINAL retains its Markdown path without requiring tool presentation",()=>{
 const frame=encodeNativeToolRelayFrame({decision:"final",content:"plain answer"},nonce);
 expect(chatGptProtocolTextFromDom(frame,"<p>"+frame+"</p>",false)).toBe(frame);
});
test("quoted tool frames outside a code block retain the presentation failure, not invalid nonce",()=>{
 const frame=encodeNativeToolRelayFrame({decision:"tool_call",calls:[{name:"shell_command",arguments:{command:"PRIVATE_REJECTED_COMMAND"}}]},nonce);
 // Live trace nr-c58c51ac4d2d-frame-r1: zero CODE elements and a leading
 // quote rendered in a separate paragraph. Never decode or admit that text.
 for(const raw of [JSON.stringify(frame), '"\n'+frame+'"']){
  let error:unknown;
  try {chatGptProtocolTextFromDom(raw,"<p>quoted frame</p>",false,{reason:"code_count_or_hidden"});}
  catch(caught){error=caught;}
  expect(error).toBeInstanceOf(ChatGptWebAdapterError);
  expect(error).toMatchObject({code:"native_tool_presentation_unprotected",metadata:{generationComplete:true,toolDispatched:false}});
  expect(JSON.stringify(error)).not.toContain("PRIVATE_REJECTED_COMMAND");
 }
 const final=encodeNativeToolRelayFrame({decision:"final",content:'Example: "'+frame+'"'},nonce);
 expect(chatGptProtocolTextFromDom(final,"<p>"+final+"</p>",false)).toContain("[[[DECISION_FINAL]]]");
});
test("JSON presentation rejection retains its cause before nonce parsing without exposing text",()=>{
 const raw='JSON  "PRIVATE_SENTINEL\\q"';
 let error: unknown;
 try { chatGptProtocolTextFromDom(raw,'<pre><code>PRIVATE_SENTINEL</code></pre>',false,{reason:'invalid_json'}); }
 catch (caught) { error=caught; }
 expect(error).toBeInstanceOf(ChatGptWebAdapterError);
 expect(error).toMatchObject({code:'native_tool_presentation_invalid_json',status:422,retryable:false,
  metadata:{generationComplete:true,toolDispatched:false}});
 expect(JSON.stringify(error)).not.toContain('PRIVATE_SENTINEL');
});
test("JSON presentation correction states the failing layer without giving task answers",()=>{
 const prompt=compileNativeRelayRegenerationPrompt(parsed,capabilities,nonce,1,'invalid_json_presentation').text;
 expect(prompt).toContain('The completed code block was not valid JSON');
 expect(prompt).toContain('before nonce or tool-schema parsing');
 expect(prompt).not.toContain('preceding native tool decision completed but did not satisfy the nonce-framed relay grammar');
 expect(prompt).toContain('Do not guess or repair the rejected text');
});
test("JSON presentation outcome is supplied by the completed worker boundary",()=>{
 const worker=readFileSync(new URL('../src/adapters/chatgpt-web/browser-worker.ts',import.meta.url),'utf8');
 const completion=worker.indexOf('if (completionTracker.update({');
 const serializer=worker.indexOf('finalText = chatGptProtocolTextFromDom(',completion);
 expect(serializer).toBeGreaterThan(completion);
 expect(worker.slice(serializer,worker.indexOf(');',serializer))).toContain('snapshot.toolFramePresentation');
 const frame=encodeNativeToolRelayFrame({decision:'tool_call',calls:[{name:'shell_command',arguments:{command:'Get-Date'}}]},nonce);
 expect(chatGptProtocolTextFromDom(frame,'',true,{reason:'protected'})).toBe(frame);
});

test("native JSON object examples demonstrate escaped multiline control characters",()=>{
 const prompts=[compileChatGptWebPrompt(parsed,capabilities,undefined,true,nonce),
  compileNativeRelayRegenerationPrompt(parsed,capabilities,nonce,1),
  compileNativeRelayFreeformInputCorrectionPrompt(parsed,capabilities,nonce,1),
  compileNativeRelayPowerShellSyntaxCorrectionPrompt(parsed,capabilities,nonce,1)];
 for(const {text} of prompts){
  const blocks=[...text.matchAll(/~~~~~~~~json\n([^\n]+)\n~~~~~~~~/g)];
  expect(blocks).toHaveLength(1);
  const literal=blocks[0]![1]!;
  const decision=parseNativeToolRelayFrame(literal,nonce,parsed);
  if(decision.type!=="tool_calls") throw new Error("Expected syntax-only example tool decision");
  const command=decision.requests[0]!.arguments!.command;
  expect(command).toBe('Get-Date | ForEach-Object {\r\n\t$_.ToString("yyyy-MM-dd HH:mm:ss")\r\n}');
  expect(literal).toContain(String.raw`\r\n\t`);
  expect(literal).not.toMatch(/[\r\n\t]/);
  expect(literal).toBe(JSON.stringify(JSON.parse(literal)));
  expect(text).toContain("syntax-only; do not copy its command or path into the task");
 }
});

