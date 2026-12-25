// The recurring failures check under Settings (Antigravity only).

// Off until the user turns it on: it reads every recent transcript, which
// nothing else in the pane does. The sidecar reads a batch per request, so
// the pane asks again until none are pending.
const FAILURE_CHECK_KEY = 'agy-ctx-failure-check';
const FAILURE_NEXT_MS = 100;
const FAILURE_COPIED_MS = 1_500;
const failureCheckBox = $('failure-check');
let failureTimer = 0;
// Bumped by every new check and by turning it off, so an older reply is dropped.
let failureGen = 0;

function failureCheckOn() {
  return window.sidecar?.host !== 'vscode' && storageGet(FAILURE_CHECK_KEY) === '1';
}

function setFailureStatus(text, failed = false) {
  const el = $('failure-status');
  el.textContent = text;
  el.classList.toggle('is-failed', failed);
}

function failureRow(f) {
  const day = new Date(f.lastMs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  // The date tells a failure that still happens from one already dealt with.
  const seen = `${f.count}× · last ${day}`;
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'failure-row';
  row.title = `${f.detail} Seen in ${f.sessions} sessions.\n\nClick to copy this rule for GEMINI.md or AGENTS.md:\n${f.rule}`;
  const name = document.createElement('span');
  name.className = 'failure-name';
  name.textContent = f.title;
  const meta = document.createElement('span');
  meta.className = 'failure-meta num';
  meta.textContent = seen;
  row.append(name, meta);
  row.addEventListener('click', async () => {
    let said = 'Rule copied';
    try {
      await window.navigator.clipboard.writeText(`- ${f.rule}\n`);
    } catch {
      said = 'Couldn’t copy';
    }
    meta.textContent = said;
    setTimeout(() => {
      meta.textContent = seen;
    }, FAILURE_COPIED_MS);
  });
  return row;
}

function renderFailures(data) {
  const list = $('failure-list');
  list.textContent = '';
  for (const f of data.failures) {
    const li = document.createElement('li');
    li.append(failureRow(f));
    list.append(li);
  }
  setFailureStatus(data.failures.length ? '' : `Nothing recurring in the last ${data.days} days.`);
}

async function checkFailures() {
  clearTimeout(failureTimer);
  failureGen += 1;
  if (!failureCheckOn()) return;
  const gen = failureGen;
  const ask = async () => {
    let data = null;
    try {
      const res = await apiFetch()('/api/failures', { method: 'GET' });
      if (res.ok) data = await res.json();
    } catch {
      // Reported below, like any other failed reply.
    }
    if (gen !== failureGen) return;
    if (!Array.isArray(data?.failures)) setFailureStatus('Couldn’t check past sessions.', true);
    else if (data.pending > 0) {
      setFailureStatus(`Checking ${data.sessions} sessions…`);
      failureTimer = setTimeout(ask, FAILURE_NEXT_MS);
    } else renderFailures(data);
  };
  await ask();
}

if (window.sidecar?.host !== 'vscode') {
  $('sec-failures').classList.remove('hidden');
  failureCheckBox.checked = failureCheckOn();
  failureCheckBox.addEventListener('change', () => {
    storageSet(FAILURE_CHECK_KEY, failureCheckBox.checked ? '1' : '0');
    $('failure-list').textContent = '';
    setFailureStatus(failureCheckBox.checked ? 'Checking…' : '');
    checkFailures();
  });
  // Opening Settings looks again: sessions grow while the pane is open.
  for (const id of ['tabbtn-settings', 'empty-settings']) $(id).addEventListener('click', checkFailures);
}
