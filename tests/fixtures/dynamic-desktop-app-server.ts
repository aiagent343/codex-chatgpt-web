// Offline stdio protocol fixture only: no model request or real desktop launch.
export {};
if (Bun.argv.includes("--version")) { console.log("codex-cli 0.146.1"); process.exit(0); }
const send=(message:unknown)=>console.log(JSON.stringify(message));
const reader=Bun.stdin.stream().getReader(),decoder=new TextDecoder();let buffered="",missingCompletion=false;
const item={id:"call-dynamic-1",type:"dynamicToolCall",tool:"desktop_open_application",namespace:null,
  arguments:{path:"E:\\XM\\terminal64.exe"}};
for (;;) {
  const {done,value}=await reader.read();if(done) break;buffered+=decoder.decode(value,{stream:true});
  for (;;) {
    const end=buffered.indexOf("\n");if(end<0) break;const line=buffered.slice(0,end).trim();buffered=buffered.slice(end+1);if(!line) continue;
    const m=JSON.parse(line);
    if(m.method==="initialize") send({id:m.id,result:{userAgent:"codex_cli_rs/0.146.1"}});
    if(m.method==="thread/start") {
      if(m.params.dynamicTools?.[0]?.name!==item.tool) throw Error("dynamic tool missing");
      send({id:m.id,result:{thread:{id:"dynamic-thread-1"}}});
    }
    if(m.method==="turn/start") {
      missingCompletion=m.params.input[0].text.includes("fixture-omit-completion");
      send({id:m.id,result:{turn:{id:"dynamic-turn-1",status:"inProgress",items:[]}}});
      send({method:"turn/started",params:{threadId:"dynamic-thread-1",turn:{id:"dynamic-turn-1",status:"inProgress",items:[]}}});
      send({method:"item/started",params:{threadId:"dynamic-thread-1",turnId:"dynamic-turn-1",item:{...item,status:"inProgress"}}});
      send({id:91,method:"item/tool/call",params:{threadId:"dynamic-thread-1",turnId:"dynamic-turn-1",callId:item.id,
        tool:item.tool,namespace:null,arguments:item.arguments}});
    }
    if(m.id===91&&m.result) {
      if(!missingCompletion) send({method:"item/completed",params:{threadId:"dynamic-thread-1",turnId:"dynamic-turn-1",
        item:{...item,status:m.result.success?"completed":"failed",...m.result}}});
      // Deliberately no serverRequest/resolved: reproduce the fixed CLI's live dynamic-tool sequence.
      send({method:"turn/completed",params:{threadId:"dynamic-thread-1",turn:{id:"dynamic-turn-1",status:"completed",items:[],error:null}}});
    }
  }
}
