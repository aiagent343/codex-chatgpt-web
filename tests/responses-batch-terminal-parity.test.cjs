// Fixed Node 24, actual bridge modules; no browser, HTTP server, model or tool execution.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { stripTypeScriptTypes } = require('node:module');
const root = path.resolve(__dirname, '..');

async function main() {
  const context = vm.createContext({
    Buffer, TextEncoder, TextDecoder, ReadableStream, Response, AbortController,
    console, crypto, setTimeout, clearTimeout, setInterval, clearInterval,
    process: { env: {}, platform: 'linux' },
  });
  const cache = new Map();
  async function load(file) {
    if (cache.has(file)) return cache.get(file);
    const module = new vm.SourceTextModule(stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'transform', sourceUrl: file }), { context, identifier: file });
    cache.set(file, module);
    await module.link(async (specifier, owner) => {
      if (specifier === 'node:crypto') {
        const key = 'node:crypto';
        if (!cache.has(key)) cache.set(key, new vm.SyntheticModule(['createHash', 'createHmac', 'randomBytes', 'randomUUID'], function () {
          for (const name of ['createHash', 'createHmac', 'randomBytes', 'randomUUID']) this.setExport(name, crypto[name]);
        }, { context }));
        return cache.get(key);
      }
      assert(specifier.startsWith('.'), 'Unexpected external module: ' + specifier);
      let resolved = path.resolve(path.dirname(owner.identifier), specifier);
      if (!path.extname(resolved)) resolved += '.ts';
      assert(resolved.startsWith(path.join(root, 'src') + path.sep));
      return load(resolved);
    });
    return module;
  }
  const bridge = await load(path.join(root, 'src/bridge.ts'));
  await bridge.evaluate();
  const { buildResponseJSON, bridgeToResponsesSSE } = bridge.namespace;
  const observations = [];
  const checks = [
    { name: 'provider_eof', events: [{ type: 'text_delta', text: 'partial answer' }], reason: 'adapter_eof' },
    { name: 'provider_content_filter', events: [{ type: 'text_delta', text: 'partial answer' }, { type: 'done', stopReason: 'content_filter' }], reason: 'content_filter' },
  ];
  for (const sample of checks) {
    async function* streamEvents() { yield* sample.events; }
    const stream = await new Response(bridgeToResponsesSSE(streamEvents(), 'chatgpt-web', undefined, undefined, undefined, undefined, 0)).text();
    const terminal = stream.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6))).find(e => e.type === 'response.incomplete');
    assert.equal(terminal?.response.incomplete_details.reason, sample.reason, 'Existing streaming reference');
    const batch = buildResponseJSON(sample.events, 'chatgpt-web');
    const compact = buildResponseJSON(sample.events, 'chatgpt-web', { compaction: true });
    observations.push({ name: sample.name, streamStatus: terminal.response.status, batchStatus: batch.status, batchReason: batch.incomplete_details?.reason ?? null, compactItems: compact.output.filter(i => i.type === 'compaction').length });
  }
  console.log(JSON.stringify({ identity: process.argv[2], observations }));
  for (const observation of observations) {
    assert.equal(observation.batchStatus, 'incomplete', observation.name);
    assert.equal(observation.batchReason, checks.find(x => x.name === observation.name).reason);
    assert.equal(observation.compactItems, 0, 'Partial context must not replace history');
  }
  const complete = buildResponseJSON([{ type:'text_delta', text:'complete' }, {type:'done',stopReason:'stop'}], 'chatgpt-web');
  assert.equal(complete.status, 'completed');
  const failed = buildResponseJSON([{type:'error', message:'original failure'}], 'chatgpt-web');
  assert.equal(failed.status, 'failed');
  const tool = buildResponseJSON([{type:'tool_call_start',id:'call_reference',name:'read_file'}, {type:'tool_call_delta',arguments:'{"path":"example.txt"}'}, {type:'tool_call_end'}, {type:'done',stopReason:'tool_use'}], 'chatgpt-web');
  assert.equal(tool.status, 'completed');
  assert.equal(tool.output[0].call_id, 'call_reference');
  assert.equal(tool.output[0].arguments, '{"path":"example.txt"}');
  console.log('PASS: batch terminal contract matches stream; ordinary final/tool/error preserved');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
