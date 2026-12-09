// The plugin's update check, banner and in-pane Update (Antigravity only).

// Update check for the Antigravity plugin, on unless the user unchecks
// "Check for updates" under Settings. The IDE extension's host updates it
// from the Marketplace / Open VSX, so it hides all of this.
const UPDATE_CHECK_KEY = 'agy-ctx-update-check';
const UPDATE_DISMISS_KEY = 'agy-ctx-update-dismissed';
const UPDATE_RECHECK_MS = 6 * 3_600_000;
const UPDATE_RELOAD_MS = 1_200;
const UPDATE_RESTART_POLL_MS = 1_000;
const UPDATE_PROBE_TIMEOUT_MS = 4_000;
const UPDATE_RESTART_DEADLINE_MS = 120_000;
// While the old sidecar says agy is still installing, keep waiting up to
// agy's own 180s limit plus a margin, however many probes that takes.
const UPDATE_INSTALL_DEADLINE_MS = 240_000;
const UPDATE_INSTALLING_TRIES = 240;
const UPDATE_RESTART_TRIES = 60;
// agy gets 180s to install; past this the POST is treated as lost.
const UPDATE_POST_TIMEOUT_MS = 200_000;
// A sidecar that is up, idle and still on the old version this many times
// in a row restarted without the new release landing.
const UPDATE_STALE_ANSWERS = 3;
// A sidecar that answers /api/context but not /api/update-status this many
// times in a row predates the update check (one just starting may briefly 404).
const UPDATE_LEGACY_ANSWERS = 3;
const updatesSupported = window.sidecar?.host !== 'vscode';
const updateCheckBox = $('update-check');
const updateStatusEl = $('update-status');
const updateBanner = $('update-banner');
const updateBannerText = $('update-banner-text');
const updateBtn = $('update-btn');
const updateSettingsBtn = $('update-settings-btn');
let updateInfo = null;
let updateBusy = false;
let updateTimer = 0;
// Bumped whenever the check is turned off or on, so a check that was in
// flight at the time can't render over the newer state.
let updateCheckGen = 0;
// Set when a failed update left a sidecar that hasn't checked GitHub yet:
// the next click asks it to look before installing.
let updateNeedsRecheck = false;

function updateCheckOn() {
  return storageGet(UPDATE_CHECK_KEY) !== '0';
}

// fetch() rejects with a bare TypeError ("Failed to fetch", "Load failed")
// when the sidecar is gone, e.g. Antigravity restarted it mid-click.
function unreachable(err) {
  return err instanceof TypeError || /failed to fetch|load failed|networkerror|timed out/i.test(String(err?.message || err));
}
const SIDECAR_GONE = 'Couldn’t reach the Context sidecar. Reopen the pane, then retry.';

// Antigravity proxies the pane's requests to the sidecar, so while the
// sidecar is down (restarting) the proxy answers 502/503/504 instead of the
// connection dropping.
function sidecarDown(res) {
  return Boolean(res) && res.status >= 500;
}

function updateFetch(path, method = 'GET', body = {}) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  return f(path, method === 'GET' ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/** Rejects with a TypeError ("timed out", read as unreachable) after `ms`. */
function withTimeout(promise, ms) {
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TypeError('timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The same release, prerelease included (as the sidecar's sameVersion). */
function sameVersion(a, b) {
  return Boolean(a && b) && String(a).trim().replace(/^v/, '') === String(b).trim().replace(/^v/, '');
}

// One probe while waiting for a restart, body included: never hangs longer
// than the timeout. Resolves to { res, info } (info null for non-JSON).
function probe(path) {
  return withTimeout(
    (async () => {
      const res = await updateFetch(path);
      let info = null;
      if (res.ok) {
        try {
          info = await res.json();
        } catch {
          info = null;
        }
      }
      return { res, info };
    })(),
    UPDATE_PROBE_TIMEOUT_MS,
  );
}

async function updateRequest(path, method = 'GET', body) {
  const res = await updateFetch(path, method, body);
  if (sidecarDown(res)) throw Object.assign(new Error(`${path}: ${res.status}`), { sidecarDown: true });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  const json = await res.json();
  if (!json || typeof json !== 'object' || !('current' in json)) throw new Error(`${path}: unexpected reply`);
  return json;
}

function setUpdateStatus(text, failed = false) {
  if (!updateStatusEl) return;
  updateStatusEl.textContent = text || '';
  updateStatusEl.classList.toggle('is-failed', Boolean(failed));
}

function showBanner(text, { failed = false, button = true, canUpdate = true, title = '' } = {}) {
  if (!updateBanner) return;
  updateBannerText.textContent = text;
  updateBanner.classList.toggle('is-failed', failed);
  updateBtn.hidden = !button;
  updateBtn.disabled = !canUpdate || updateBusy;
  if (title) updateBtn.setAttribute('title', title);
  else updateBtn.removeAttribute('title');
  updateBanner.classList.remove('hidden');
}

function hideBanner() {
  updateBanner?.classList.add('hidden');
}

// The Settings row keeps the release actionable after the banner is
// dismissed, and spells out why a linked install can't update itself.
function renderSettingsUpdate(info) {
  if (!updateSettingsBtn) return;
  const show = Boolean(info?.updateAvailable) && updateCheckOn();
  updateSettingsBtn.hidden = !show;
  if (!show) return;
  updateSettingsBtn.textContent = `Update to v${info.latest}`;
  updateSettingsBtn.disabled = !info.canUpdate || updateBusy;
}

function renderUpdate(info) {
  updateInfo = info;
  renderSettingsUpdate(info);
  if (!info || !updateCheckOn()) {
    if (!updateBusy) hideBanner();
    setUpdateStatus('');
    return;
  }
  if (info.error) setUpdateStatus(info.error, true);
  else if (info.updateAvailable) {
    const why = info.canUpdate ? '' : ` ${info.reason || 'This copy can’t update itself.'}`;
    setUpdateStatus(`v${info.current} installed · v${info.latest} available.${why}`);
  } else if (info.latest) setUpdateStatus(`v${info.current} · up to date`);
  else setUpdateStatus(`v${info.current}`);
  // An update in progress owns the banner until it settles.
  if (updateBusy) return;
  if (info.updateAvailable && storageGet(UPDATE_DISMISS_KEY) !== info.latest) {
    showBanner(`Context Intelligence v${info.latest} is available`, {
      canUpdate: info.canUpdate,
      title: info.canUpdate ? `Runs agy plugin install to update from v${info.current}` : info.reason || '',
    });
  } else {
    hideBanner();
  }
}

async function checkUpdates(force = false) {
  clearTimeout(updateTimer);
  if (!updatesSupported || !updateCheckOn()) return null;
  const gen = updateCheckGen;
  let info = null;
  let failure = '';
  try {
    info = await updateRequest(`/api/update-status${force ? '?force=1' : ''}`);
  } catch (err) {
    failure = unreachable(err) || err?.sidecarDown ? SIDECAR_GONE : 'Update check is unavailable in this host.';
  }
  // Turned off (or on again) while this was in flight: a newer state owns the UI.
  if (gen !== updateCheckGen || !updateCheckOn()) return updateInfo;
  if (failure) {
    if (!updateBusy) {
      renderUpdate(null);
      setUpdateStatus(failure, true);
    }
  } else if (!updateBusy) {
    renderUpdate(info);
  }
  updateTimer = setTimeout(() => checkUpdates(false), UPDATE_RECHECK_MS);
  return updateInfo;
}

// Antigravity restarts the sidecar as soon as agy replaces the plugin, which
// can drop the /api/update request before it answers. So a lost connection
// mid-update means "restarting": wait for the sidecar to come back and ask
// it which version is now installed. Each probe is bounded, and so is the
// whole wait.
async function awaitRestart(previous, target) {
  const start = Date.now();
  let deadline = start + UPDATE_RESTART_DEADLINE_MS;
  let tries = 0;
  let installing = 0;
  let stale = 0;
  let legacy = 0;
  while (tries < UPDATE_RESTART_TRIES && installing < UPDATE_INSTALLING_TRIES && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, UPDATE_RESTART_POLL_MS));
    let res;
    let info;
    try {
      // local=1: the installed version only, never a GitHub round trip.
      ({ res, info } = await probe('/api/update-status?local=1'));
    } catch (err) {
      tries += 1;
      legacy = 0;
      if (unreachable(err)) continue;
      return { ok: false, error: `Update failed: ${err?.message || err}` };
    }
    if (sidecarDown(res)) {
      tries += 1;
      legacy = 0;
      continue;
    }
    if (res.status === 404) {
      tries += 1;
      // Either the proxy has no sidecar to send to yet, or the sidecar is
      // back as a build without the update check (a release from before
      // it), which can't say its version. Only a running sidecar answers
      // /api/context, and a new one may answer it a moment before its
      // update route, so ask a few times before giving up on the version.
      let up = false;
      try {
        up = (await probe('/api/context')).res.ok;
      } catch {
        up = false;
      }
      legacy = up ? legacy + 1 : 0;
      if (legacy >= UPDATE_LEGACY_ANSWERS) {
        return { ok: false, restartLost: true, error: `Context Intelligence restarted, but it can’t report its version, so v${target} isn’t confirmed. Reopen the pane to check.` };
      }
      continue;
    }
    legacy = 0;
    // Anything but a version payload (a proxy 401, an HTML page) says
    // nothing about which build is running: keep waiting within the budget.
    if (!res.ok || !info || typeof info.current !== 'string') {
      tries += 1;
      continue;
    }
    // Still installing in the old sidecar: keep waiting while agy may run.
    if (info?.updating) {
      installing += 1;
      stale = 0;
      deadline = Math.max(deadline, start + UPDATE_INSTALL_DEADLINE_MS);
      continue;
    }
    tries += 1;
    // The old sidecar finished the attempt and said how it went.
    if (info?.lastUpdate && info.lastUpdate.ok === false) return { ...info, ok: false, error: info.lastUpdate.error };
    const now = info?.current;
    if (now && now !== previous) {
      if (sameVersion(now, target)) return { ...info, ok: true, current: now };
      return { ...info, ok: false, error: `v${now} is installed instead of v${target}. Check for updates, then try again.` };
    }
    stale += 1;
    if (stale >= UPDATE_STALE_ANSWERS) {
      return { ...(info || {}), ok: false, error: `The update didn’t install. Still on v${previous}.` };
    }
  }
  return { ok: false, restartLost: true, error: 'Context Intelligence didn’t come back after updating. Reopen the pane.' };
}

async function runPluginUpdate() {
  if (updateBusy || !updateInfo?.canUpdate || !updateInfo?.updateAvailable) return null;
  updateBusy = true;
  renderSettingsUpdate(updateInfo);
  const previous = updateInfo.current;
  const target = updateInfo.latest;
  showBanner(`Updating to v${target}…`, { button: true, canUpdate: false });
  if (updateNeedsRecheck) {
    let fresh = null;
    try {
      fresh = await withTimeout(updateRequest('/api/update-status?force=1'), UPDATE_PROBE_TIMEOUT_MS * 4);
    } catch {
      fresh = null;
    }
    // The check itself failed (GitHub down, rate limited): it says nothing
    // about the release, so keep the one we know and keep Retry.
    const checked = fresh && fresh.latest && !fresh.error ? fresh : null;
    if (checked) updateNeedsRecheck = false;
    // Nothing to install any more, or a different release than the one
    // offered: show that instead of installing.
    if (!checked || !checked.updateAvailable || !checked.canUpdate || !sameVersion(checked.latest, target)) {
      updateBusy = false;
      if (checked) renderUpdate(checked);
      else {
        showBanner(fresh?.error || SIDECAR_GONE, { failed: true });
        updateBtn.textContent = 'Retry';
        renderSettingsUpdate(updateInfo);
      }
      return fresh;
    }
  }
  let result = null;
  try {
    result = await withTimeout(updateRequest('/api/update', 'POST', { expected: target }), UPDATE_POST_TIMEOUT_MS);
  } catch {
    // Our sidecar always answers /api/update with a 200 and a JSON result, so
    // anything else (a dropped connection, a proxy error page) means it went
    // away mid-request: Antigravity restarts it as soon as agy replaces the
    // plugin. The version it comes back with says whether the update landed.
    showBanner(`Installing v${target}… Context Intelligence is restarting.`, { button: false });
    result = await awaitRestart(previous, target);
  }
  updateBusy = false;
  // Success means the release the pane offered is what's installed now.
  if (result.ok && sameVersion(result.current, target)) {
    showBanner(`Updated to v${result.current}. Reloading…`, { button: false });
    setUpdateStatus(`v${result.current} · up to date`);
    if (updateSettingsBtn) updateSettingsBtn.hidden = true;
    setTimeout(() => window.location?.reload?.(), UPDATE_RELOAD_MS);
  } else {
    const error = result.ok ? `v${result.current || '?'} is installed instead of v${target}. Check for updates, then try again.` : result.error;
    // The sidecar's reply carries its current view of the release (say, a
    // newer one appeared): adopt it, so the next click asks for that one.
    // A freshly restarted sidecar hasn't looked yet (latest null): keep the
    // release the pane already knows, so Retry stays.
    if (result && 'current' in result && 'updateAvailable' in result && !result.latest) updateNeedsRecheck = true;
    if (result && 'current' in result && 'updateAvailable' in result && result.latest) {
      updateInfo = { ...updateInfo, ...result };
      delete updateInfo.ok;
      delete updateInfo.error;
      renderUpdate(updateInfo);
    }
    const retry = updateInfo?.updateAvailable && updateInfo.latest !== target ? `Update to v${updateInfo.latest}` : 'Retry';
    showBanner(error || 'Update failed.', {
      failed: true,
      button: !result.restartLost && Boolean(updateInfo?.updateAvailable),
      canUpdate: Boolean(updateInfo?.canUpdate),
    });
    updateBtn.textContent = retry;
    renderSettingsUpdate(updateInfo);
  }
  return result;
}

if (!updatesSupported) {
  $('sec-updates')?.remove();
  updateBanner?.remove();
} else {
  $('sec-updates')?.classList.remove('hidden');
  if (updateCheckBox) {
    updateCheckBox.checked = updateCheckOn();
    updateCheckBox.addEventListener('change', () => {
      updateCheckGen += 1;
      storageSet(UPDATE_CHECK_KEY, updateCheckBox.checked ? '1' : '0');
      if (updateCheckBox.checked) {
        setUpdateStatus('Checking…');
        checkUpdates(true);
      } else {
        clearTimeout(updateTimer);
        renderUpdate(null);
      }
    });
  }
  const startUpdate = () => {
    updateBtn.textContent = 'Update';
    runPluginUpdate();
  };
  updateBtn?.addEventListener('click', startUpdate);
  updateSettingsBtn?.addEventListener('click', startUpdate);
  $('update-dismiss')?.addEventListener('click', () => {
    if (updateInfo?.latest) storageSet(UPDATE_DISMISS_KEY, updateInfo.latest);
    hideBanner();
  });
}
