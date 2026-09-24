const test = require('node:test');
const assert = require('node:assert/strict');
const { assertRecoveryServiceReadiness } = require('../electron/recovery-service-readiness.cjs');
const now = 1_789_548_000_000;
function fixture() {
  // Shape captured from real packaged candidate and supported-restore health.
  // Timestamps/PIDs are deterministic test values, not a live service claim.
  const p = { service: 'codex-chatgpt-web', status: 'ok', shutdown_state: 'idle', startup_mode: 'recovery-dependency',
    pid: 4242, uptime: 10, accepting_turns: false, provider_ready: false, model_turns_ready: false,
    catalog_ready: false, model_catalog_tool_capable: false, successful_model_catalog_requests: 0,
    last_model_catalog_http_status: null, active_http_turns: 0, active_browser_turns: 0,
    active_native_relay_turns: 0, cached_native_relay_runs: 0 };
  const w = { service: 'codex-web-workbench', status: 'degraded', startupMode: 'recovery-dependency',
    pid: 4242, uptime: 10, acceptingTurns: false, executionAuthority: 'app_server', appServerMode: 'execution_authority',
    activeTurns: 0, activeMissions: 0, activeRecoveries: 0, staleLeases: 0, orphanAttempts: 0 };
  const sample = { observedAtMs: now - 2, providerHttpStatus: 200, workbenchHttpStatus: 200, provider: p, workbench: w };
  return { health: { samples: [sample, structuredClone(sample)] }, handoff: {
    status: 'DEFERRED_PENDING_LIVE_BROWSER_RECOVERY', requestCount: 0, servicePid: 4242, serviceCreatedAtMs: now - 10_000 } };
}
test('passive readiness preserves false task capability and does not grant production permission', () => {
  const f=fixture(),before=structuredClone(f);
  const result=assertRecoveryServiceReadiness(f.health,f.handoff,now);
  assert.equal(result.productionPermission,false);assert.equal(result.liveBrowserVerified,false);assert.deepEqual(f,before);
});
const mutations = {
  'missing health': f=>{f.health=null;},
  'missing handoff': f=>{f.handoff=null;},
  'normal release cannot claim passive handoff': f=>{f.handoff.status='COMPLETED';},
  'warmup already sent': f=>{f.handoff.requestCount=1;},
  'handoff PID mismatch': f=>{f.handoff.servicePid=4243;},
  'missing creation time': f=>{delete f.handoff.serviceCreatedAtMs;},
  'one sample only': f=>{f.health.samples.pop();},
  'stale sample': f=>{f.health.samples[0].observedAtMs=now-30001;},
  'future sample': f=>{f.health.samples[0].observedAtMs=now+1;},
  'time reversal': f=>{f.health.samples[1].observedAtMs=now-3;},
  'provider HTTP failure': f=>{f.health.samples[0].providerHttpStatus=503;},
  'workbench HTTP failure': f=>{f.health.samples[0].workbenchHttpStatus=500;},
};
for(const [field,value] of Object.entries({service:'other',status:'degraded',startup_mode:'normal',pid:4243,uptime:NaN,accepting_turns:true,provider_ready:true,model_turns_ready:true,catalog_ready:true,model_catalog_tool_capable:true,successful_model_catalog_requests:1,last_model_catalog_http_status:200,active_http_turns:1,active_browser_turns:1,active_native_relay_turns:1,cached_native_relay_runs:1})) {
  mutations['provider '+field]=f=>{f.health.samples[1].provider[field]=value;};
}
for(const [field,value] of Object.entries({service:'other',status:'ok',startupMode:'normal',pid:4243,uptime:0,acceptingTurns:true,executionAuthority:'other',appServerMode:'other',activeTurns:1,activeMissions:1,activeRecoveries:1,staleLeases:1,orphanAttempts:1})) {
  mutations['workbench '+field]=f=>{f.health.samples[1].workbench[field]=value;};
}
mutations['missing false is not false']=f=>{delete f.health.samples[0].provider.accepting_turns;};
mutations['string false is not false']=f=>{f.health.samples[0].workbench.acceptingTurns='false';};
for(const [name,mutate] of Object.entries(mutations))test('passive readiness rejects '+name,()=>{
  const f=fixture();mutate(f);assert.throws(()=>assertRecoveryServiceReadiness(f.health,f.handoff,now),{code:'recovery_service_readiness_unproved'});
});
