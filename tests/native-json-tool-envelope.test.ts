import { expect, test } from "bun:test";
import { parseNativeToolRelayFrame, parseNativeToolRelayFrameTolerant } from "../src/adapters/chatgpt-web/native-relay-frame";
import { chatGptProtocolTextFromDom } from "../src/adapters/chatgpt-web/markdown";
import { compileChatGptWebPrompt, compileNativeRelayRegenerationPrompt } from "../src/adapters/chatgpt-web/prompt";
import type { CodexParsedRequest } from "../src/types";

const nonce = "0123456789abcdef0123456789abcdef";
const parsed = { modelId: "gpt-5.6-sol", context: { messages: [], tools: [
  {name:"shell_command",parameters:{type:"object"}},
  {name:"apply_patch",parameters:{},freeform:true},
  {name:"inspect",namespace:"mcp__fixture",parameters:{type:"object"}},
] }, options: {toolChoice:"auto",parallelToolCalls:true} } as unknown as CodexParsedRequest;
const args = {command:'Write-Output $_.Name\r\n\t"中文"',workdir:String.raw`C:\new\tools`,nested:[null,true,1,{literal:"[[[OBJECT_END]]]"}]};
const wire = (name="shell_command", argumentsValue:unknown=args) => JSON.stringify({nonce,decision:"tool_call",name,arguments:argumentsValue});
const patch = "*** Begin Patch\n*** Add File: fixture.txt\n+safe offline fixture\n*** End Patch";

test("single JSON tool envelope preserves native values and freeform bytes",()=>{
  expect(parseNativeToolRelayFrame(wire(),nonce,parsed)).toMatchObject({type:"tool_calls",requests:[{wireName:"shell_command",arguments:args}]});
  expect(parseNativeToolRelayFrame(wire("apply_patch",{input:patch}),nonce,parsed)).toMatchObject({type:"tool_calls",requests:[{wireName:"apply_patch",freeform:true,input:patch}]});
  expect(parseNativeToolRelayFrame(wire("mcp__fixture__inspect",{path:String.raw`C:\new\tools`}),nonce,parsed)).toMatchObject({type:"tool_calls",requests:[{wireName:"mcp__fixture__inspect"}]});
});

test("strict JSON retains nonce, duplicate-field, complete-response and semantic boundaries",()=>{
  const invalid = [
    wire().replace(nonce,"a".repeat(32)), wire().replace('"nonce":','"unexpected":'),
    wire().slice(0,-1), wire()+wire(), wire()+" prose", JSON.stringify(wire()),
    wire().replace('"name":','"nonce":"'+nonce+'","name":'),
    wire().replace('"command":','"command":"first","command":'),
    wire().replace('"command":','"comm\\u0061nd":"first","command":'),
    wire().replace('"nested":','"nested":1,"nested":'),
    wire("not_advertised"),wire("apply_patch",{input:""}),wire("apply_patch",{input:[patch]}),
    wire("shell_command",{command:"[string omitted]"}),wire("shell_command",null),
    wire().replace('"nested":','"extra":1e999,"nested":'),
    JSON.stringify({nonce,decision:"final",content:"not a tool envelope"}),
    JSON.stringify({nonce,decision:"tool_call",name:"shell_command",arguments:args,calls:[]}),
  ];
  for (const text of invalid) {
    expect(()=>parseNativeToolRelayFrame(text,nonce,parsed)).toThrow();
    expect(()=>parseNativeToolRelayFrameTolerant(text,nonce,parsed)).toThrow();
  }
});

test("single JSON retains nesting, scalar and size budgets before native admission",()=>{
  let value:unknown=0; for(let i=0;i<70;i++) value=[value];
  for(const a of [{value},{value:Array(4100).fill(0)},{value:"x".repeat(2_000_001)}]) {
    expect(()=>parseNativeToolRelayFrame(wire("shell_command",a),nonce,parsed)).toThrow();
  }
  const exact={"__proto__":"literal",constructor:"literal",value:'quote " slash \\ tab\t null\u0000'};
  expect(parseNativeToolRelayFrame(wire("shell_command",exact),nonce,parsed)).toMatchObject({type:"tool_calls",requests:[{arguments:exact}]});
});

test("parallel calls and tool choice still belong to the native harness",()=>{
  const text=JSON.stringify({nonce,decision:"tool_calls",calls:[{name:"shell_command",arguments:args},{name:"apply_patch",arguments:{input:patch}}]});
  expect(parseNativeToolRelayFrame(text,nonce,parsed).type).toBe("tool_calls");
  expect(()=>parseNativeToolRelayFrame(text,nonce,{...parsed,options:{...parsed.options,parallelToolCalls:false}})).toThrow();
  expect(()=>parseNativeToolRelayFrame(wire(),nonce,{...parsed,options:{...parsed.options,toolChoice:"none"}})).toThrow();
});

test("JSON tool objects require protected completed code presentation",()=>{
  expect(()=>chatGptProtocolTextFromDom(wire(),"<p>unprotected</p>",false)).toThrow("refusing potentially altered command text");
  expect(chatGptProtocolTextFromDom(wire(),"<pre><code></code></pre>",true)).toBe(wire());
});

test("initial and regeneration request native JSON arguments without nested marker language",()=>{
  for(const prompt of [compileChatGptWebPrompt(parsed,{localToolsEnabled:false,proAvailable:true},undefined,true,nonce),
    compileNativeRelayRegenerationPrompt(parsed,{localToolsEnabled:false,proAvailable:true},nonce,1)]) {
    const blocks=[...prompt.text.matchAll(/~~~~~~~~json\n([\s\S]*?)\n~~~~~~~~/g)];
    expect(blocks).toHaveLength(1);
    const text=blocks[0]![1]!;
    expect(typeof JSON.parse(text)).toBe("object");
    expect(parseNativeToolRelayFrame(text,nonce,parsed).type).toBe("tool_calls");
    expect(prompt.text).not.toContain("STRING_RAW");
    expect(prompt.text).not.toContain("ARGUMENTS_BEGIN");
    expect(prompt.text).toContain("single JSON object");
  }
});
