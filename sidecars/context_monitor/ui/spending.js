// The History tab's All-session cost chart.

// Read when the section is opened: it needs every recent transcript, which
// the rest of the pane does not. The host reads a batch per request, so
// the pane asks again until none are pending.
const SPENDING_NEXT_MS = 50;
const SPENDING_MODELS = 3;
const spendingToggle = $('spending-toggle');
let spendingTimer = 0;
// Bumped by every new read and by closing the section, so an older reply is dropped.
let spendingGen = 0;

/** A YYYY-MM-DD day as local text (parsed by hand: Date would read it as UTC). */
function spendingDay(date, options) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, options);
}

function spendingBar(day, max, approx) {
  const li = document.createElement('li');
  li.className = 'spend-day';
  const lines = [
    `${spendingDay(day.date, { weekday: 'short', month: 'short', day: 'numeric' })}: ${day.cost > 0 ? `${approx}${fmtUsd(day.cost)}` : 'nothing spent'}`,
    ...day.models.slice(0, SPENDING_MODELS).map((m) => `${m.name}: ${approx}${fmtUsd(m.cost)}`),
  ];
  const rest = day.models.slice(SPENDING_MODELS).reduce((sum, m) => sum + m.cost, 0);
  if (rest > 0) lines.push(`Other models: ${approx}${fmtUsd(rest)}`);
  // The whole column is the hover target, not just the bar.
  const col = document.createElement('span');
  col.className = 'spend-col';
  col.title = lines.join('\n');
  col.setAttribute('role', 'img');
  col.setAttribute('aria-label', lines.join(', '));
  const bar = document.createElement('span');
  bar.className = 'spend-bar';
  if (day.cost > 0) bar.style.height = `${Math.max(3, (day.cost / max) * 100)}%`;
  col.append(bar);
  li.append(col);
  return li;
}

function renderSpending(data) {
  const list = $('spending-days');
  const max = Math.max(...data.days.map((d) => d.cost));
  const approx = data.estimated ? '~' : '';
  list.textContent = '';
  $('spending-chart').classList.toggle('hidden', !(max > 0));
  $('spending-status').textContent = max > 0 ? '' : `No cost in the last ${data.days.length} days.`;
  $('spending-meta').textContent = max > 0 ? `${approx}${fmtUsd(data.total)} · ${data.days.length}d` : '';
  if (!(max > 0)) return;
  for (const day of data.days) list.append(spendingBar(day, max, approx));
  $('spending-max').textContent = `${approx}${fmtUsd(max)}`;
  $('spending-from').textContent = spendingDay(data.days[0].date, { month: 'short', day: 'numeric' });
}

async function readSpending() {
  clearTimeout(spendingTimer);
  spendingGen += 1;
  if (spendingToggle.getAttribute('aria-expanded') !== 'true') return;
  const gen = spendingGen;
  // A chart already on screen stays until the new numbers are in.
  $('spending-status').textContent = $('spending-chart').classList.contains('hidden') ? 'Reading past sessions…' : '';
  const ask = async () => {
    let data = null;
    try {
      const res = await apiFetch()('/api/spending', { method: 'GET' });
      if (res.ok) data = await res.json();
    } catch {
      // Reported below, like any other failed reply.
    }
    // Leaving the tab stops the reading; coming back starts it again.
    if (gen !== spendingGen || state.tab !== 'history') return;
    if (!Array.isArray(data?.days)) $('spending-status').textContent = 'Couldn’t read past sessions.';
    else if (data.pending > 0) spendingTimer = setTimeout(ask, SPENDING_NEXT_MS);
    else renderSpending(data);
  };
  await ask();
}

// The extension reads every Antigravity app's sessions; the sidecar only its own app's.
if (window.sidecar?.host === 'vscode') {
  spendingToggle.title = 'Estimated cost of all Antigravity sessions on this computer, subagents included, at the prices the Cost section uses.';
}
spendingToggle.addEventListener('click', readSpending);
// Coming back to the tab reads again: sessions grow while the pane is open.
$('tabbtn-history').addEventListener('click', readSpending);
