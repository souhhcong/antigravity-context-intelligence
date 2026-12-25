// The History tab's All-session cost chart.

// Read when the section is opened: it needs every recent transcript, which
// the rest of the pane does not. The host reads a batch per request, so
// the pane asks again until none are pending.
const SPENDING_NEXT_MS = 50;
const SPENDING_MODELS = 3;
const spendingToggle = $('spending-toggle');
const spendingChart = $('spending-days');
/** The last complete reply. */
let spendingData = null;
/** The day whose sessions are listed; '' for all days. */
let spendingDate = '';
let spendingTimer = 0;
// Bumped by every new read and by closing the section, so an older reply is dropped.
let spendingGen = 0;

/** A YYYY-MM-DD day as local text (parsed by hand: Date would read it as UTC). */
function spendingDay(date, options) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, options);
}

/** What a day cost, one line per model, for its tooltip and for screen readers. */
function spendingLines(day, approx) {
  const lines = [
    `${spendingDay(day.date, { weekday: 'short', month: 'short', day: 'numeric' })}: ${day.cost > 0 ? `${approx}${fmtUsd(day.cost)}` : 'nothing spent'}`,
    ...day.models.slice(0, SPENDING_MODELS).map((m) => `${m.name}: ${approx}${fmtUsd(m.cost)}`),
  ];
  const rest = day.models.slice(SPENDING_MODELS).reduce((sum, m) => sum + m.cost, 0);
  if (rest > 0) lines.push(`Other models: ${approx}${fmtUsd(rest)}`);
  return lines;
}

/** A day's column. The whole of it is the hover and click target, not just the bar. */
function spendingColumn(day, max, approx) {
  const col = document.createElement('span');
  col.className = 'spend-col';
  col.title = spendingLines(day, approx).join('\n');
  const bar = document.createElement('span');
  bar.className = 'spend-bar';
  if (day.cost > 0) bar.style.height = `${Math.max(3, (day.cost / max) * 100)}%`;
  col.append(bar);
  col.addEventListener('click', () => pickSpendingDay(spendingDate === day.date ? '' : day.date));
  return col;
}

function spendingSession(s, approx) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'spend-session';
  const title = s.title || s.id.slice(0, 8);
  row.title = `${title}\nClick to open this session in the pane.`;
  const label = document.createElement('span');
  label.className = 'hog-label';
  label.textContent = title;
  const cost = document.createElement('span');
  cost.className = 'hog-tokens num';
  cost.textContent = `${approx}${fmtUsd(s.cost)}`;
  row.append(label, cost);
  row.addEventListener('click', () => {
    // The picker may not have listed it yet: give it the name shown here.
    if (s.title) state.sessionTitles.set(s.id, s.title);
    switchTab('overview');
    selectSession(s.id);
  });
  return row;
}

/** Show the sessions of one day, or of all days for ''. */
function pickSpendingDay(date) {
  const { days, sessions, estimated } = spendingData;
  const approx = estimated ? '~' : '';
  const idx = days.findIndex((d) => d.date === date);
  const day = days[idx];
  spendingDate = day ? date : '';
  spendingChart.classList.toggle('has-pick', Boolean(day));
  [...spendingChart.children].forEach((col, i) => col.classList.toggle('is-picked', i === idx));
  // 0 is all days, then one step per day.
  spendingChart.setAttribute('aria-valuenow', String(idx + 1));
  spendingChart.setAttribute('aria-valuetext', day ? spendingLines(day, approx).join(', ') : `All ${days.length} days`);
  $('spending-picked').textContent = day ? spendingLines(day, approx)[0] : 'Most expensive sessions';
  const list = $('spending-sessions');
  list.textContent = '';
  for (const s of day ? day.sessions : sessions) list.append(spendingSession(s, approx));
}

function renderSpending(data) {
  const max = Math.max(...data.days.map((d) => d.cost));
  const approx = data.estimated ? '~' : '';
  spendingData = data;
  spendingChart.textContent = '';
  $('spending-chart').classList.toggle('hidden', !(max > 0));
  $('spending-status').textContent = max > 0 ? '' : `No cost in the last ${data.days.length} days.`;
  $('spending-meta').textContent = max > 0 ? `${approx}${fmtUsd(data.total)} · ${data.days.length}d` : '';
  if (!(max > 0)) return;
  for (const day of data.days) spendingChart.append(spendingColumn(day, max, approx));
  spendingChart.setAttribute('aria-valuemax', String(data.days.length));
  $('spending-max').textContent = `${approx}${fmtUsd(max)}`;
  $('spending-from').textContent = spendingDay(data.days[0].date, { month: 'short', day: 'numeric' });
  pickSpendingDay(spendingDate);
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
spendingChart.addEventListener('keydown', (e) => {
  if (!spendingData || !(SCRUB_KEYS.has(e.key) || (e.key === 'Escape' && spendingDate))) return;
  e.preventDefault();
  const { days } = spendingData;
  const at = days.findIndex((d) => d.date === spendingDate) + 1;
  const next = e.key === 'Escape' ? 0 : stepIndex(days.length + 1, at, e.key);
  pickSpendingDay(next > 0 ? days[next - 1].date : '');
});
