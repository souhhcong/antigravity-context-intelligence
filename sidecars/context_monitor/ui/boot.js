// Hover tooltips, the test hooks, the host's push and refresh events, and the first poll. Loads last.

// Hover tooltips for the selectable controls. Webview hosts (Antigravity's
// side pane, the browser preview) don't reliably draw native `title`
// tooltips, so these show their title in an in-page tooltip. The title moves to
// data-tip while shown, so the native one never doubles it, and comes back
// on leave unless the app set a new one in the meantime.
const tip = document.createElement('div');
tip.setAttribute('id', 'cm-tip');
tip.className = 'cm-tip';
tip.setAttribute('role', 'tooltip');
tip.hidden = true;
document.body.appendChild(tip);
let tipEl = null;
let tipTimer = 0;
let tipWatch = 0;

function tipText(el) {
  const fresh = el.getAttribute('title');
  if (fresh) {
    el.dataset.tip = fresh;
    el.removeAttribute('title');
  }
  return el.dataset.tip || '';
}

function placeTip() {
  if (!tipEl) return;
  const r = tipEl.getBoundingClientRect();
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const t = tip.getBoundingClientRect();
  const left = Math.max(6, Math.min(r.left + r.width / 2 - t.width / 2, vw - t.width - 6));
  const below = r.bottom + 6;
  const top = below + t.height > vh - 6 && r.top - t.height - 6 > 6 ? r.top - t.height - 6 : below;
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function showTip(el) {
  const text = tipText(el);
  if (!text) return;
  tip.textContent = text;
  tip.hidden = false;
  // The title is gone while the tooltip shows, so screen readers get it from there.
  el.setAttribute('aria-describedby', 'cm-tip');
  placeTip();
  // Titles that change while hovered (live countdowns) update in place.
  clearInterval(tipWatch);
  tipWatch = setInterval(() => {
    if (tipEl !== el) return;
    if (el.getAttribute('title')) {
      tip.textContent = tipText(el);
      placeTip();
    }
  }, 500);
}

function hideTip() {
  clearTimeout(tipTimer);
  clearInterval(tipWatch);
  tipEl?.removeAttribute('aria-describedby');
  if (tipEl && !tipEl.getAttribute('title') && tipEl.dataset.tip) {
    tipEl.setAttribute('title', tipEl.dataset.tip);
  }
  tipEl = null;
  tip.hidden = true;
}

document.addEventListener('mouseover', (e) => {
  // Context limit, Compact alert, TTL window and their menu options, the recurring failures, and the cost chart's days.
  const el = e.target?.closest?.('[title], [data-tip]');
  if (el && !el.closest('.limit-btn, .limit-opt, .failure-row, .spend-col')) {
    hideTip();
    return;
  }
  if (el === tipEl) return;
  hideTip();
  if (!el) return;
  if (!el.getAttribute('title') && !el.dataset.tip) return;
  tipEl = el;
  tipText(el);
  tipTimer = setTimeout(() => showTip(el), 350);
});
document.addEventListener('mouseout', (e) => {
  if (tipEl && !(e.relatedTarget && tipEl.contains?.(e.relatedTarget))) hideTip();
});
// Clicking a recurring failure copies a rule that only its tooltip shows, so
// keyboard focus shows it too.
document.addEventListener('focusin', (e) => {
  const el = e.target?.closest?.('.failure-row');
  if (!el?.matches(':focus-visible')) return;
  hideTip();
  tipEl = el;
  tipTimer = setTimeout(() => showTip(el), 350);
});
for (const type of ['mousedown', 'keydown', 'blur']) {
  window.addEventListener?.(type, hideTip, true);
}
window.addEventListener?.('scroll', () => {
  // Focusing a row can scroll it into view: its tooltip is still to come.
  if (tip.hidden && tipEl && tipEl === document.activeElement) return;
  hideTip();
}, true);

// Test-only seam: the node:test harness passes a hooks object in; browsers never do.
if (window.__agyCtxTestHooks && typeof window.__agyCtxTestHooks === 'object') {
  Object.assign(window.__agyCtxTestHooks, {
    state,
    poll,
    applySnapshot,
    render,
    renderChart,
    renderTurnDetail,
    renderSurvivalChart,
    renderCurveDetail,
    niceAxisMax,
    fmtAxisTok,
    estimateTurnsLeft,
    turnsToTarget,
    wasteHintText,
    wasteWhereText,
    jumpToTurn,
    buildHistoryCardSvg,
    buildCacheCardSvg,
    exportCard,
    CARD_PALETTES,
    mapGapToX,
    SURVIVAL_BANDS,
    loadBeta,
    checkUpdates,
    requestSessions,
    selectSession,
    showMoreSessions,
    runPluginUpdate,
    resolveAutoLimit,
    showTip,
    hideTip,
  });
}

// Host events are subscribed here, after every file has loaded: a push that
// arrived while later files were still loading would reach functions not yet
// defined. One that arrives before this is not lost: the poll below fetches.
window.sidecar?.onRefresh?.(() => {
  state.etag = '';
  poll();
  requestSessions();
});

if (hostPushes) {
  window.sidecar.onSnapshot((data) => {
    state.contextSeq += 1;
    try {
      applySnapshot(data);
    } catch {
      // Keep last good render if a pushed snapshot fails to render.
    }
  });
}

poll().then(schedulePoll);
requestSessions();
loadBeta();
checkUpdates(false);
