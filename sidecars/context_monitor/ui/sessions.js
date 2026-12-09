// Popover menus (limit, Compact, cache TTL) and the session picker.

// Popover menus (limit, autocompact, and cache TTL)
const limitBtn = $('limit-btn');
const limitMenu = $('limit-menu');
const compactBtn = $('compact-btn');
const compactMenu = $('compact-menu');
const ttlBtn = $('ttl-btn');
const ttlMenu = $('ttl-menu');
const ttlMultiBtn = $('ttl-multi-btn');
const ttlMultiMenu = $('ttl-multi-menu');
const sessionBar = $('session-bar');
const sessionBtn = $('session-btn');
const sessionMenu = $('session-menu');
const sessionList = $('session-list');
const sessionSearch = $('session-search');

function closeMenus() {
  limitMenu.classList.add('hidden');
  limitBtn.setAttribute('aria-expanded', 'false');
  compactMenu.classList.add('hidden');
  compactBtn.setAttribute('aria-expanded', 'false');
  ttlMenu.classList.add('hidden');
  ttlBtn.setAttribute('aria-expanded', 'false');
  ttlMultiMenu.classList.add('hidden');
  ttlMultiBtn.setAttribute('aria-expanded', 'false');
  if (!sessionMenu.classList.contains('hidden')) resetSessionBrowse();
  sessionMenu.classList.add('hidden');
  sessionBtn.setAttribute('aria-expanded', 'false');
}

function wireTtlPopover(btn, menu) {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = menu.classList.contains('hidden');
    closeMenus();
    if (opening) {
      menu.classList.remove('hidden');
      btn.setAttribute('aria-expanded', 'true');
      updateTtlMenuUI();
    }
  });
  menu.addEventListener('click', (e) => {
    const opt = e.target.closest('.limit-opt');
    if (!opt) return;
    saveTtlSetting(opt.dataset.ttl || 'auto');
    closeMenus();
    if (state.rawSnapshot) render(state.rawSnapshot);
  });
}
wireTtlPopover(ttlBtn, ttlMenu);
wireTtlPopover(ttlMultiBtn, ttlMultiMenu);

limitBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const opening = limitMenu.classList.contains('hidden');
  closeMenus();
  if (opening) {
    limitMenu.classList.remove('hidden');
    limitBtn.setAttribute('aria-expanded', 'true');
    updateLimitMenuUI();
  }
});
limitMenu.addEventListener('click', (e) => {
  const opt = e.target.closest('.limit-opt');
  if (!opt) return;
  saveLimitSetting(opt.dataset.limit || 'auto');
  closeMenus();
  if (state.rawSnapshot) render(state.rawSnapshot);
});

compactBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const opening = compactMenu.classList.contains('hidden');
  closeMenus();
  if (opening) {
    compactMenu.classList.remove('hidden');
    compactBtn.setAttribute('aria-expanded', 'true');
    updateCompactMenuUI();
  }
});
compactMenu.addEventListener('click', (e) => {
  const opt = e.target.closest('.limit-opt');
  if (!opt) return;
  saveCompactSetting(opt.dataset.compact || 'off');
  closeMenus();
  if (state.rawSnapshot) render(state.rawSnapshot);
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.limit-wrap, .session-wrap')) {
    closeMenus();
  }
});

// ---- Session picker -------------------------------------------------------
// Lists recent sessions (GET /api/sessions) and lets the pane track one of
// them instead of the session the host hands it. The sidecar keeps the
// choice here and asks /api/context for that id; a host that answers with
// `pinned` (the VS Code extension) keeps it itself and is told via POST.
// The list starts at the newest SESSION_PAGE sessions; "Show more" asks for
// the next page (after the last one listed, so any number of sessions can
// be reached) and the search box searches every session by title or id.
// Hosts without the route never show the picker.

const SESSION_NAV = '.session-opt, .session-more';
const SESSION_SEARCH_DEBOUNCE_MS = 150;
let sessionSearchTimer = null;

function fmtAgo(ms) {
  const d = Date.now() - Number(ms);
  if (!Number.isFinite(d)) return '';
  if (d < 60_000) return 'just now';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h ago`;
  return `${Math.floor(d / 86_400_000)}d ago`;
}

/** The session "Follow current session" tracks: the host's own id, else the one the server reported. */
function followedConv() {
  if (state.hostPinsSession) return state.hostConvId;
  return window.sidecar?.conversationId || params.get('conversationId') || state.hostConvId;
}

/** A session's title: from the list, else as last seen (it may be off the current page), else its id prefix. */
function sessionTitle(id) {
  if (!id) return '';
  return state.sessions.find((s) => s.id === id)?.title || state.sessionTitles.get(id) || id.slice(0, 8);
}

function renderSessionPicker() {
  const picked = state.pickedConv;
  const kind = $('session-kind');
  kind.textContent = picked ? 'Pinned' : 'Current';
  kind.classList.toggle('pinned', Boolean(picked));
  $('session-label').textContent = sessionTitle(picked || state.resolvedConvId || followedConv()) || 'Current session';
  sessionBtn.title = picked
    ? 'Tracking a session you chose. Pick "Follow current session" to go back.'
    : 'Following the current session. Click to track another one.';
  if (!sessionMenu.classList.contains('hidden')) renderSessionMenu();
}

function sessionOption(id, title, meta, active) {
  const opt = document.createElement('button');
  opt.type = 'button';
  opt.className = active ? 'session-opt active' : 'session-opt';
  opt.setAttribute('role', 'menuitemradio');
  opt.setAttribute('aria-checked', String(active));
  opt.dataset.session = id;
  const titleEl = document.createElement('span');
  titleEl.className = 'session-opt-title';
  titleEl.textContent = title;
  const metaEl = document.createElement('span');
  metaEl.className = 'session-opt-meta';
  metaEl.textContent = meta;
  opt.append(titleEl, metaEl);
  return opt;
}

const navKey = (el) => (el.classList.contains('session-more') ? '#more' : el.dataset.session || '');

function renderSessionMenu() {
  // A refresh can land while the user is moving through the open menu:
  // keep keyboard focus on the same entry (or the one now in its place,
  // which after "Show more" is the first newly listed session).
  const focused = sessionList.contains(document.activeElement) ? document.activeElement.closest?.(SESSION_NAV) : null;
  const focusedKey = focused ? navKey(focused) : null;
  const focusedIdx = focused ? [...sessionList.querySelectorAll(SESSION_NAV)].indexOf(focused) : -1;
  sessionList.innerHTML = '';
  const current = followedConv();
  sessionList.append(
    sessionOption('', 'Follow current session', current ? sessionTitle(current) : 'Whichever session is open', !state.pickedConv),
  );
  const sep = document.createElement('div');
  sep.className = 'session-sep';
  sep.setAttribute('role', 'separator');
  sessionList.append(sep);
  for (const s of state.sessions) {
    const meta = [fmtAgo(s.mtimeMs), s.isSubagent ? 'subagent' : '', s.id === current ? 'current' : ''].filter(Boolean).join(' · ');
    sessionList.append(sessionOption(s.id, s.title || s.id.slice(0, 8), meta, s.id === state.pickedConv));
  }
  // While a new search's first page loads, the rows are still the last
  // search's: say so, and offer no paging for them.
  const searching = state.sessionsListQuery !== state.sessionsQuery;
  if (searching || (!state.sessions.length && state.sessionsListQuery)) {
    const none = document.createElement('div');
    none.className = 'session-none';
    none.textContent = searching ? 'Searching…' : 'No sessions match';
    sessionList.append(none);
  }
  if ((state.sessionsHasMore || state.sessionsMovedMore) && !searching) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'session-more';
    more.setAttribute('role', 'menuitem');
    more.textContent = state.sessionsListQuery ? 'Show more matches' : 'Show older sessions';
    sessionList.append(more);
  }
  if (focusedKey === null) return;
  const opts = [...sessionList.querySelectorAll(SESSION_NAV)];
  const target = opts.find((o) => navKey(o) === focusedKey) || opts[Math.min(focusedIdx, opts.length - 1)] || sessionBtn;
  target.focus?.();
}

/** Keep only well-formed entries, and remember their titles. */
function sessionEntries(data) {
  const list = data.sessions.filter((s) => s && typeof s.id === 'string');
  for (const s of list) if (s.title) state.sessionTitles.set(s.id, s.title);
  return list;
}

const cursorOf = (s) => `${s.mtimeMs}:${s.id}`;
const newestFirst = (a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Merge sessions into the list by id, a newer write replacing what is
 * shown for one already listed, and keep it newest first. Returns the ones
 * not listed before.
 */
function mergeSessions(entries) {
  const byId = new Map(state.sessions.map((s) => [s.id, s]));
  const added = [];
  for (const s of entries) {
    const prev = byId.get(s.id);
    if (!prev) added.push(s);
    if (!prev || s.mtimeMs >= prev.mtimeMs) byId.set(s.id, s);
  }
  state.sessions = [...byId.values()].sort(newestFirst);
  return added;
}

/** Take in a reply's `moved` sessions and move that walk's cursor on. Returns those not listed before. */
function mergeMoved(data) {
  const moved = Array.isArray(data.moved) ? sessionEntries({ sessions: data.moved }) : [];
  if (moved.length) state.sessionsMovedAfter = cursorOf(moved.at(-1));
  state.sessionsMovedMore = data.movedMore === true;
  return mergeSessions(moved);
}

/** What every reply says about the host: its current session and, in VS Code, the pin. */
function applySessionHost(data) {
  state.hostConvId = typeof data.current === 'string' ? data.current : '';
  if (typeof data.pinned === 'string') {
    state.hostPinsSession = true;
    state.pickedConv = data.pinned;
  }
  state.sessionsLoaded = true;
  sessionBar.classList.remove('hidden');
}

/**
 * Apply a reply from /api/sessions to the list: `replace` (a first page for
 * `query`, starting a new browse), `page` (the next page after the walks'
 * cursors) or `reconcile` (only the sessions written since, merged in by id
 * where they now belong, so a refresh keeps the loaded rows). Both drop
 * the rows the reply's `reached` leaves out. Returns the sessions it
 * listed that were not before: the page's own first.
 */
function applySessions(data, { mode = 'replace', query = state.sessionsQuery } = {}) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.sessions)) return [];
  applySessionHost(data);
  const fresh = sessionEntries(data);
  let added = [];
  state.sessionsGen += 1;
  if (mode === 'replace') {
    state.sessions = [...fresh].sort(newestFirst);
    added = state.sessions;
    state.sessionsListQuery = query;
    state.sessionsSince = Number.isFinite(data.asOf) ? data.asOf : null;
    state.sessionsCursor = fresh.length ? cursorOf(fresh.at(-1)) : '';
    state.sessionsMovedAfter = '';
    state.sessionsMovedMore = false;
  } else {
    // Drop listed rows the host no longer has among those the walks
    // passed: deleted, or (a new title) no longer matching the search.
    if (Array.isArray(data.reached)) {
      const still = new Set(data.reached);
      state.sessions = state.sessions.filter((s) => still.has(s.id));
    }
    // A page of untouched sessions: none can already be listed.
    if (fresh.length) state.sessionsCursor = cursorOf(fresh.at(-1));
    added = mergeSessions(fresh);
    added = added.concat(mergeMoved(data));
  }
  state.sessionsHasMore = data.hasMore === true;
  renderSessionPicker();
  // A sidecar that knows the current session only from its own config
  // reports it here: load it now rather than wait for the next poll.
  if (!state.hostPinsSession && currentConv() !== state.convId) {
    state.etag = '';
    poll();
  }
  return added;
}

/** One request's URL (see pageSessionChoices for the parameters). */
function sessionsUrl({ limit, query, cursor = '', since = null, movedAfter = '' }) {
  const q = new URLSearchParams();
  q.set('limit', String(limit));
  if (query) q.set('q', query);
  if (cursor) q.set('cursor', cursor);
  if (since !== null) q.set('since', String(since));
  if (movedAfter) q.set('movedAfter', movedAfter);
  return `/api/sessions?${q.toString()}`;
}

/** The URL for `limit` more sessions on from where the list's walks stand. */
function continueUrl(limit) {
  return sessionsUrl({
    limit,
    query: state.sessionsListQuery,
    cursor: state.sessionsCursor,
    since: state.sessionsSince,
    movedAfter: state.sessionsMovedAfter,
  });
}

/** Fetch /api/sessions; null for a host without the route or a failed request. */
async function fetchSessions(url, init) {
  try {
    // No deadline: nothing waits on this, and a newer request supersedes it.
    const res = await apiFetch()(url, init);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    // Keep the last list; a host without the route keeps the picker hidden.
    return null;
  }
}

/**
 * Refresh the list (GET, or POST a new pin) for the search typed. With only
 * the first page loaded it is loaded again; once more pages are, only the
 * sessions written since are asked for and merged in by id, so the loaded
 * pages and where paging stands are kept. A reply overtaken by a newer
 * refresh is dropped, and one overtaken by a page only updates the host.
 */
async function requestSessions(pinned) {
  const run = refreshSessions(pinned);
  state.sessionsRefreshing = run;
  try {
    await run;
  } finally {
    if (state.sessionsRefreshing === run) state.sessionsRefreshing = null;
  }
}

async function refreshSessions(pinned) {
  const seq = ++state.sessionsSeq;
  const gen = state.sessionsGen;
  const query = state.sessionsQuery;
  const init =
    pinned === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned }) };
  const reconcile = state.sessionsLimit > SESSION_PAGE && query === state.sessionsListQuery && state.sessionsSince !== null;
  const data = await fetchSessions(reconcile ? continueUrl(0) : sessionsUrl({ limit: SESSION_PAGE, query }), init);
  if (!data || seq !== state.sessionsSeq) return;
  if (!reconcile) applySessions(data, { mode: 'replace', query });
  else if (gen === state.sessionsGen && query === state.sessionsListQuery) applySessions(data, { mode: 'reconcile' });
  else if (data && typeof data === 'object') {
    applySessionHost(data);
    renderSessionPicker();
  }
}

/** Back to the first page of all sessions (the menu opens and closes on it). */
function resetSessionBrowse() {
  clearTimeout(sessionSearchTimer);
  sessionSearch.value = '';
  state.sessionsQuery = '';
  state.sessionsLimit = SESSION_PAGE;
}

async function selectSession(id) {
  closeMenus();
  sessionBtn.focus?.();
  if (id === state.pickedConv) return;
  state.pickedConv = id;
  renderSessionPicker();
  if (state.hostPinsSession) await requestSessions(id);
  state.etag = '';
  await poll();
}

/**
 * Load the next page, for the search the rows match (none while another
 * search's first page loads), and the sessions written since. Keyboard
 * focus in the list (on the "Show more" row) moves to the first session it
 * adds, so the new entries are next rather than back above the row.
 */
async function showMoreSessions() {
  // A refresh in flight (the one opening the menu starts) would replace
  // the list under the page: carry on from what it brings instead.
  if (state.sessionsRefreshing) await state.sessionsRefreshing;
  const query = state.sessionsListQuery;
  if (query !== state.sessionsQuery || !(state.sessionsHasMore || state.sessionsMovedMore)) return;
  if (sessionMenu.classList.contains('hidden')) return;
  const seq = ++state.sessionsMoreSeq;
  const gen = state.sessionsGen;
  const data = await fetchSessions(continueUrl(SESSION_PAGE), { method: 'GET' });
  // Dropped if overtaken by another page or a refresh, if the search
  // changed, or if the menu closed meanwhile.
  const stale = seq !== state.sessionsMoreSeq || gen !== state.sessionsGen || query !== state.sessionsQuery;
  if (!data || stale || sessionMenu.classList.contains('hidden')) return;
  const hadFocus = sessionList.contains(document.activeElement);
  state.sessionsLimit += SESSION_PAGE;
  const added = applySessions(data, { mode: 'page' });
  if (!hadFocus || !added.length) return;
  [...sessionList.querySelectorAll('.session-opt')].find((o) => o.dataset.session === added[0].id)?.focus?.();
}

sessionBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const opening = sessionMenu.classList.contains('hidden');
  closeMenus();
  if (!opening) return;
  resetSessionBrowse();
  renderSessionMenu();
  sessionMenu.classList.remove('hidden');
  sessionBtn.setAttribute('aria-expanded', 'true');
  sessionSearch.focus?.();
  // Refresh in the background; the open menu re-renders when it lands.
  requestSessions();
});
sessionMenu.addEventListener('click', (e) => {
  if (e.target.closest?.('.session-more')) {
    showMoreSessions();
    return;
  }
  const opt = e.target.closest?.('.session-opt');
  if (opt) selectSession(opt.dataset.session || '');
});
sessionSearch.addEventListener('input', () => {
  clearTimeout(sessionSearchTimer);
  sessionSearchTimer = setTimeout(() => {
    const q = String(sessionSearch.value || '').trim();
    if (q === state.sessionsQuery) return;
    state.sessionsQuery = q;
    state.sessionsLimit = SESSION_PAGE;
    renderSessionMenu();
    requestSessions();
  }, SESSION_SEARCH_DEBOUNCE_MS);
});
// Focus reaching anything outside the open picker closes it, leaving focus
// there (its Escape key would be out of reach): Tab or Shift+Tab out of it,
// including focus wrapping around through the browser, and focus leaving
// the pane altogether (in VS Code, to the workbench around the webview,
// which only the pane's window sees as a blur). Focus moving within it, or
// dropped to the page by a re-render, keeps it open.
document.addEventListener('focusin', (e) => {
  if (sessionMenu.classList.contains('hidden') || sessionBtn.parentElement.contains(e.target)) return;
  closeMenus();
});
window.addEventListener?.('blur', (e) => {
  // The window's own blur only (an element's does not bubble up to here).
  if (e?.target?.nodeType || sessionMenu.classList.contains('hidden')) return;
  closeMenus();
});
// Keys work from the button, the search box and inside the open menu.
sessionBtn.parentElement.addEventListener('keydown', (e) => {
  if (sessionMenu.classList.contains('hidden')) return;
  if (e.key === 'Escape') {
    closeMenus();
    sessionBtn.focus?.();
    return;
  }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault?.();
  const opts = [...sessionList.querySelectorAll(SESSION_NAV)];
  const i = opts.indexOf(e.target.closest?.(SESSION_NAV));
  const down = e.key === 'ArrowDown';
  const next = i < 0 ? (down ? 0 : opts.length - 1) : (i + (down ? 1 : opts.length - 1)) % opts.length;
  opts[next]?.focus?.();
});
