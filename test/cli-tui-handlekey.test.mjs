// handleKey branches the older bundled tests don't reach. One behavior per test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState, handleKey, renderFrame } from '../cli/tui.mjs';
import { stripAnsi } from '../cli/shared.mjs';
import { FIXED_NOW_MS, SAMPLE_CONV_C, sampleSnapshot, sampleSpending } from './helpers/tui-samples.mjs';

function withSample(tab = 'overview') {
  const state = createInitialState({ color: false, tab });
  state.rawSnapshot = sampleSnapshot();
  state.snapshot = state.rawSnapshot;
  return state;
}

/** @param {ReturnType<typeof createInitialState>} state */
function plainFrame(state, cols = 80, rows = 24) {
  return stripAnsi(renderFrame(state, cols, rows, { nowMs: FIXED_NOW_MS }).join('\n'));
}

test('help overlay closes on Escape, ?, q and Enter without quitting', () => {
  for (const key of ['escape', '?', 'q', 'enter']) {
    const state = withSample();
    handleKey(state, '?');
    const res = handleKey(state, key);
    assert.equal(state.overlay, null, key);
    assert.equal(res.quit, false, key);
  }
});

test('help overlay ignores other keys, tab switches included', () => {
  const state = withSample();
  handleKey(state, '?');
  const res = handleKey(state, '3');
  assert.equal(state.overlay, 'help');
  assert.equal(state.tab, 'overview');
  assert.equal(res.needsRender, false);
});

test('r forces a refresh by clearing the etag', () => {
  const state = withSample();
  state.etag = 'x|1';
  const res = handleKey(state, 'r');
  assert.deepEqual(res, { quit: false, needsRefresh: true, needsRender: true });
  assert.equal(state.etag, '');
  assert.equal(state.statusFlash, 'Refreshed');
});

test('an empty key does nothing and keeps the status flash', () => {
  const state = withSample();
  state.statusFlash = 'Saved';
  assert.deepEqual(handleKey(state, ''), { quit: false, needsRefresh: false, needsRender: false });
  assert.equal(state.statusFlash, 'Saved');
});

test('Overview scrolls by line and page and never above the top', () => {
  const state = withSample('overview');
  handleKey(state, 'pagedown');
  handleKey(state, 'j');
  assert.equal(state.overviewScroll, 6);
  handleKey(state, 'k');
  handleKey(state, 'pageup');
  assert.equal(state.overviewScroll, 0);
  handleKey(state, 'up');
  assert.equal(state.overviewScroll, 0);
  handleKey(state, 'end');
  assert.equal(state.overviewScroll, 9999);
  handleKey(state, 'home');
  assert.equal(state.overviewScroll, 0);
});

test('History scrolls by line and page and never above the top', () => {
  const state = withSample('history');
  handleKey(state, 'pagedown');
  handleKey(state, 'down');
  assert.equal(state.historyScroll, 6);
  handleKey(state, 'pageup');
  handleKey(state, 'k');
  handleKey(state, 'k');
  assert.equal(state.historyScroll, 0);
});

test('History scrubs right and to the end, stopping at the last turn', () => {
  const state = withSample('history');
  handleKey(state, 'home');
  handleKey(state, 'l');
  assert.equal(state.selectedTurnIdx, 1);
  handleKey(state, 'end');
  handleKey(state, 'right');
  assert.equal(state.selectedTurnIdx, 3);
});

test('History m cycles model filters and back to all models', () => {
  const state = withSample('history');
  handleKey(state, 'm');
  handleKey(state, 'm');
  assert.equal(state.historyModelFilter, 'Gemini 4 Hydrogen');
  handleKey(state, 'm');
  assert.equal(state.historyModelFilter, null);
});

test('History with no turns ignores scrub keys and says so', () => {
  const state = withSample('history');
  state.snapshot = { ...state.snapshot, turns: [] };
  assert.equal(handleKey(state, 'left').needsRender, false);
  assert.equal(state.selectedTurnIdx, null);
  assert.match(plainFrame(state), /No recorded turns yet\./);
});

test('Cache scrubs bins and scrolls, clamped to the bin list', () => {
  const state = withSample('cache');
  handleKey(state, 'end');
  const last = state.selectedBinIdx;
  handleKey(state, 'right');
  assert.equal(state.selectedBinIdx, last);
  handleKey(state, 'h');
  assert.equal(state.selectedBinIdx, last - 1);
  handleKey(state, 'home');
  assert.equal(state.selectedBinIdx, 0);
  handleKey(state, 'pagedown');
  handleKey(state, 'j');
  handleKey(state, 'up');
  assert.equal(state.cacheScroll, 5);
  handleKey(state, 'pageup');
  assert.equal(state.cacheScroll, 0);
});

test('Cache m cycles per-model views and resets the scroll', () => {
  const state = withSample('cache');
  state.cacheScroll = 3;
  handleKey(state, 'm');
  assert.equal(state.cacheModelIdx, 1);
  assert.equal(state.cacheScroll, 0);
  handleKey(state, 'm');
  assert.equal(state.cacheModelIdx, 0);
});

test('Cache falls back to the session-wide survival when there are no per-model views', () => {
  const state = withSample('cache');
  state.snapshot = { ...state.snapshot, cache: { ...state.snapshot.cache, models: [] } };
  assert.equal(handleKey(state, 'm').needsRender, false, 'one model: nothing to cycle');
  assert.match(plainFrame(state), /Cache survival +Orchestrator · Hydrogen/);
});

test('Cache without survival data says so', () => {
  const state = withSample('cache');
  state.snapshot = { ...state.snapshot, cache: { ...state.snapshot.cache, models: [], survival: null } };
  assert.match(plainFrame(state), /No cache survival observations yet\./);
});

test('Settings cursor wraps from the top to the last beta feature', () => {
  const state = withSample('settings');
  handleKey(state, 'up');
  assert.ok(state.settingsCursor > 3);
  handleKey(state, 'j');
  assert.equal(state.settingsCursor, 0);
});

test('Settings arrow keys on a beta feature do not toggle it', () => {
  const state = withSample('settings');
  state.settingsCursor = 3;
  let saved = 0;
  const res = handleKey(state, 'right', { onSaveBetaConfig: () => (saved += 1) });
  assert.equal(saved, 0);
  assert.equal(res.needsRender, false);
});

test('Settings shows a failed beta save instead of flipping the box', () => {
  const state = withSample('settings');
  state.settingsCursor = 3;
  handleKey(state, ' ', {
    onSaveBetaConfig: () => {
      throw new Error('EACCES: permission denied');
    },
  });
  assert.equal(state.statusFlash, 'Save failed: EACCES: permission denied');
  assert.deepEqual(state.betaConfig, {});
});

test('Settings keeps the stored values a save returns', () => {
  const state = withSample('settings');
  handleKey(state, 'enter', { onSaveCliConfig: () => ({ limit: '256000' }) });
  assert.equal(state.cliConfig.limit, '256000', 'the saved value wins over the cycled one');
});

test('c opens the cost of all sessions: arrows pick a day, Enter pins one of its sessions', () => {
  const state = withSample();
  let reads = 0;
  handleKey(state, 'c', { onReadCost: () => (reads += 1) });
  assert.equal(reads, 1);
  assert.match(plainFrame(state), /Reading past sessions…/);
  assert.equal(handleKey(state, 'enter').needsRefresh, false, 'nothing to pin yet');

  state.spending = sampleSpending();
  assert.match(plainFrame(state), /Last 14 days: ~\$105\.00/);
  handleKey(state, 'end');
  handleKey(state, 'right');
  assert.match(plainFrame(state), /Dec 14: ~\$2\.00/);
  handleKey(state, 'left');
  assert.match(plainFrame(state), /Dec 13: ~\$40\.00/);
  handleKey(state, 'down');
  handleKey(state, 'down');
  const res = handleKey(state, 'enter');
  assert.deepEqual(res, { quit: false, needsRefresh: true, needsRender: true });
  assert.equal(state.pinnedConvId, SAMPLE_CONV_C);
  assert.equal(state.overlay, null);
});

test('the cost overlay closes on Escape, c and q without quitting, and opens on all days again', () => {
  for (const key of ['escape', 'c', 'q']) {
    const state = withSample();
    state.spending = sampleSpending();
    handleKey(state, 'c');
    handleKey(state, 'end');
    assert.equal(handleKey(state, key).quit, false, key);
    assert.equal(state.overlay, null, key);
    handleKey(state, 'c');
    assert.equal(state.costDay, 0, key);
  }
});

test('the cost overlay says so when nothing was spent', () => {
  const state = withSample();
  handleKey(state, 'c');
  const { days } = sampleSpending();
  state.spending = { pending: 0, estimated: false, total: 0, sessions: [], days: days.map((d) => ({ ...d, cost: 0, sessions: [] })) };
  assert.match(plainFrame(state), /No cost in the last 14 days\./);
});
