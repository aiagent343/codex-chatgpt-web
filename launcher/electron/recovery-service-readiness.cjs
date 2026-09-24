// A passive recovery service is intentionally not ready to accept model turns.
// This validates transport/owner/history handoff, never production permission.
function assertRecoveryServiceReadiness(value, handoff, nowMs = Date.now()) {
  const reject = () => {
    const error = new Error('Passive recovery service health does not match its verified startup handoff');
    error.code = 'recovery_service_readiness_unproved';
    throw error;
  };
  const need = condition => { if (!condition) reject(); };
  need(value && handoff?.status === 'DEFERRED_PENDING_LIVE_BROWSER_RECOVERY'
    && handoff.requestCount === 0 && Number.isSafeInteger(handoff.servicePid) && handoff.servicePid > 0
    && Number.isFinite(handoff.serviceCreatedAtMs) && handoff.serviceCreatedAtMs > 0
    && Array.isArray(value.samples) && value.samples.length === 2);
  let previous = null;
  for (const sample of value.samples) {
    const p = sample?.provider, w = sample?.workbench;
    need(Number.isSafeInteger(sample?.observedAtMs) && sample.observedAtMs <= nowMs
      && nowMs - sample.observedAtMs <= 30_000
      && sample.providerHttpStatus === 200 && sample.workbenchHttpStatus === 200
      && p?.service === 'codex-chatgpt-web' && w?.service === 'codex-web-workbench'
      && p.status === 'ok' && p.shutdown_state === 'idle' && w.status === 'degraded'
      && p.startup_mode === 'recovery-dependency' && w.startupMode === 'recovery-dependency'
      && p.pid === handoff.servicePid && w.pid === handoff.servicePid
      && Number.isFinite(p.uptime) && p.uptime >= 0 && Number.isFinite(w.uptime) && w.uptime >= 0
      && p.accepting_turns === false && p.provider_ready === false && p.model_turns_ready === false
      && p.catalog_ready === false && p.model_catalog_tool_capable === false
      && p.successful_model_catalog_requests === 0 && p.last_model_catalog_http_status === null
      && w.acceptingTurns === false && w.executionAuthority === 'app_server'
      && w.appServerMode === 'execution_authority');
    for (const field of ['active_http_turns', 'active_browser_turns', 'active_native_relay_turns', 'cached_native_relay_runs']) {
      need(p[field] === 0);
    }
    for (const field of ['activeTurns', 'activeMissions', 'activeRecoveries', 'staleLeases', 'orphanAttempts']) {
      need(w[field] === 0);
    }
    if (previous) need(sample.observedAtMs >= previous.observedAtMs
      && p.uptime >= previous.provider.uptime && w.uptime >= previous.workbench.uptime);
    previous = sample;
  }
  return Object.freeze({ status: 'PASSIVE_RECOVERY_SERVICE_VERIFIED', productionPermission: false,
    liveBrowserVerified: false, servicePid: handoff.servicePid, serviceCreatedAtMs: handoff.serviceCreatedAtMs });
}
module.exports = { assertRecoveryServiceReadiness };
