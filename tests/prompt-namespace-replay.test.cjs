// Fixed Node 24: actual parser/schema/prompt modules. No provider, browser, network or tools run.
// Loader follows tests/responses-batch-terminal-parity.test.cjs; persistence IO is denied.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { createRequire, stripTypeScriptTypes } = require('node:module');
const root = path.resolve(__dirname, '..');
const localRequire = createRequire(path.join(root, 'package.json'));

async function main() {
  assert.equal(process.versions.node, '24.19.0');
  assert(process.argv[2], 'A unique run identity is required');
  const denyIO = name => () => { throw new Error('Unexpected persistence IO: ' + name); };
  const context = vm.createContext({
    Buffer, TextEncoder, TextDecoder, console,
    process: { env: {}, platform: 'win32' },
    setTimeout: denyIO('timer'), clearTimeout: denyIO('clearTimer'),
  });
  const cache = new Map();
  const hashes = {};
  function external(specifier) {
    if (cache.has(specifier)) return cache.get(specifier);
    let exports;
    if (specifier === 'node:crypto') exports = crypto;
    else if (specifier === 'node:path') exports = path;
    else if (specifier === 'node:fs') exports = Object.fromEntries(Object.keys(fs).map(name => [name, denyIO(name)]));
    else if (specifier === 'node:os') exports = { homedir: denyIO('homedir'), tmpdir: denyIO('tmpdir') };
    else if (specifier === 'zod/v4') exports = localRequire(specifier);
    else throw new Error('Unexpected external dependency: ' + specifier);
    const names = Object.keys(exports);
    const module = new vm.SyntheticModule(names, function() {
      for (const name of names) this.setExport(name, exports[name]);
    }, { context, identifier: specifier });
    cache.set(specifier, module);
    return module;
  }
  async function load(file) {
    if (cache.has(file)) return cache.get(file);
    assert(file.startsWith(path.join(root, 'src') + path.sep));
    const source = fs.readFileSync(file, 'utf8');
    hashes[path.relative(root, file)] = crypto.createHash('sha256').update(source).digest('hex');
    const module = new vm.SourceTextModule(stripTypeScriptTypes(source, {mode:'transform',sourceUrl:file}), {context,identifier:file});
    cache.set(file, module);
    await module.link((specifier, owner) => {
      if (!specifier.startsWith('.')) return external(specifier);
      let resolved = path.resolve(path.dirname(owner.identifier), specifier);
      if (!path.extname(resolved)) resolved += '.ts';
      return load(resolved);
    });
    return module;
  }
  const parser = await load(path.join(root, 'src/responses/parser.ts'));
  await parser.evaluate();
  const prompt = await load(path.join(root, 'src/adapters/chatgpt-web/prompt.ts'));
  await prompt.evaluate();
  const ids = ['call_reference_local', 'call_reference_archive', 'call_reference_plain'];
  const scopes = ['mcp__local', 'mcp__archive', undefined];
  const expected = ['mcp__local__read_fixture', 'mcp__archive__read_fixture', 'read_fixture'];
  const payloads = ['local evidence\r\nline 2', 'archive evidence\nline 2', 'plain evidence'];
  const argumentsList = [{path:'local.txt'}, {path:'archive.txt'}, {path:'plain.txt'}];
  const tool = {type:'function',name:'read_fixture',description:'Read only',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}};
  const body = {
    model:'gpt-5.6-sol',stream:true,reasoning:{effort:'high'},
    tools:[{type:'namespace',name:scopes[0],tools:[tool]},{type:'namespace',name:scopes[1],tools:[tool]},tool],
    input:[
      {role:'user',content:'Compare the already-returned evidence.'},
      ...scopes.map((namespace,i)=>({type:'function_call',call_id:ids[i],name:'read_fixture',...(namespace?{namespace}:{}),arguments:JSON.stringify(argumentsList[i])})),
      ...ids.map((call_id,i)=>({type:'function_call_output',call_id,output:payloads[i]})),
    ],
  };
  const parsed = parser.namespace.parseRequest(body);
  const parsedCalls = parsed.context.messages.filter(m=>m.role==='assistant').flatMap(m=>m.content).filter(p=>p.type==='toolCall');
  const parsedResults = parsed.context.messages.filter(m=>m.role==='toolResult');
  assert.equal(JSON.stringify(parsedCalls.map(c=>c.namespace??null)), JSON.stringify(scopes.map(x=>x??null)));
  assert.equal(JSON.stringify(parsedResults.map(c=>c.toolNamespace??null)), JSON.stringify(scopes.map(x=>x??null)));
  const compiled = prompt.namespace.compileChatGptWebPrompt(parsed,{localToolsEnabled:false,proAvailable:true},undefined,true,'0123456789abcdef0123456789abcdef');
  const encoded = compiled.text.split('<codex_context_json>\n')[1].split('\n</codex_context_json>')[0];
  const envelope = JSON.parse(encoded);
  const calls = envelope.messages.filter(m=>m.role==='assistant').flatMap(m=>m.content).filter(p=>p.type==='tool_call');
  const results = envelope.messages.filter(m=>m.role==='tool_result');
  const observed = {inventory:envelope.tools.map(t=>t.name),historyCalls:calls.map(c=>c.name),historyResults:results.map(r=>r.tool_name),callIds:calls.map(c=>c.id),resultIds:results.map(r=>r.tool_call_id),contents:results.map(r=>r.content)};
  console.log(JSON.stringify({identity:process.argv[2],node:process.version,scope:'offline actual parser -> browser-bound prompt namespace projection; no model compatibility claim',hashes,observed}));
  assert.deepEqual(observed.inventory, expected);
  assert.deepEqual(observed.callIds, ids);
  assert.deepEqual(observed.resultIds, ids);
  assert.deepEqual(observed.contents, payloads);
  assert.deepEqual(calls.map(c=>c.arguments), argumentsList);
  assert.deepEqual(observed.historyCalls, expected, 'History call names must match declared qualified wire names');
  assert.deepEqual(observed.historyResults, expected, 'History result names must match originating qualified wire names');
  console.log('PASS: qualified identity preserved for two same-leaf namespaces and a plain tool; IDs/arguments/results unchanged');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
