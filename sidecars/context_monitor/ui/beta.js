// The idle refresh of the Compact status, and the Beta settings (opt-in agent features).

/** Time-dependent compact status (Cheap to compact turns on as the cache goes cold while idle). */
function refreshCompactStatus() {
  const snap = state.snapshot;
  if (state.compactSetting !== 'auto' || !snap?.hasData) return;
  renderCompactControl(snap.currentContext || 0, resolveLimit(snap), snap);
}

setInterval(() => {
  if (!document.hidden && state.snapshot?.hasData) {
    renderCacheTTL(state.snapshot);
    refreshCompactStatus();
    renderQuotaRow(state.snapshot);
    if (state.tab === 'cache') {
      renderCurveNowMarker(state.snapshot);
      if (state.curveHoverBinIdx == null && !state.curveHoverDot) {
        renderCurveDetail(state.snapshot);
      }
    }
  }
}, 1000).unref?.();

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    renderCacheTTL(state.snapshot);
    refreshCompactStatus();
    renderQuotaRow(state.snapshot);
    if (state.tab === 'cache' && state.snapshot?.hasData) {
      renderCurveNowMarker(state.snapshot);
    }
    poll();
  }
  schedulePoll();
});

// Beta: opt-in agent features, stored in the file the plugin's hooks read.
const betaChecks = [...document.querySelectorAll('.beta-check')];
const betaStatus = $('beta-status');

function setBetaStatus(text, failed = false) {
  if (!betaStatus) return;
  betaStatus.textContent = text || '';
  betaStatus.classList.toggle('is-failed', Boolean(failed));
}

function renderBeta(cfg) {
  let on = 0;
  for (const box of betaChecks) {
    box.checked = cfg?.[box.dataset.flag] === true;
    if (box.checked) on += 1;
  }
  $('beta-meta').textContent = `${on}/${betaChecks.length}`;
  $('beta-meta').title = `${on} of ${betaChecks.length} Beta features on`;
}

async function betaRequest(method, body) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const init =
    method === 'GET'
      ? { method }
      : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await f('/api/beta-config', init);
  if (!res.ok) throw new Error(`/api/beta-config: ${res.status}`);
  return res.json();
}

async function loadBeta() {
  try {
    renderBeta(await betaRequest('GET'));
    setBetaStatus('');
  } catch {
    setBetaStatus('Beta settings are unavailable in this host.', true);
  }
}

for (const box of betaChecks) {
  box.addEventListener('change', async () => {
    const want = box.checked === true;
    box.disabled = true;
    try {
      renderBeta(await betaRequest('POST', { [box.dataset.flag]: want }));
      setBetaStatus('');
    } catch {
      box.checked = !want;
      setBetaStatus('Could not save the Beta setting.', true);
    } finally {
      box.disabled = false;
    }
  });
}
