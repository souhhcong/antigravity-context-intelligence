import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearParserCaches } from '../sidecars/context_monitor/parser/state.mjs';
import { parserCacheStats, readTranscriptSteps } from '../sidecars/context_monitor/parser/transcript.mjs';
import { listRecentConversations } from '../sidecars/context_monitor/parser/sessions.mjs';
import { analyzeTranscriptSteps, parseTranscript } from '../sidecars/context_monitor/parser/analyze.mjs';
import { readContextSnapshot } from '../sidecars/context_monitor/parser/snapshot.mjs';

// Deterministic PRNG so failures reproduce.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fullSteps(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t);
      if (o && typeof o === 'object') out.push(o);
    } catch {
      // torn
    }
  }
  return out;
}

/** A realistic session: tool bursts, a model switch, an effort switch, a checkpoint, harness messages, non-ASCII. */
function sessionLines() {
  const lines = [];
  let step = 0;
  let ctx = 12_000;
  let t = Date.parse('2026-12-01T10:00:00Z');
  const at = (ms) => new Date((t += ms)).toISOString();
  const user = (text) => lines.push({ step_index: step++, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  const planner = (model, calls = [], extra = {}) => {
    const cached = Math.round(ctx * 0.9);
    lines.push({
      step_index: step++,
      type: 'PLANNER_RESPONSE',
      created_at: at(20_000),
      model,
      input_tokens: ctx - cached,
      cache_read_tokens: cached,
      output_tokens: 300,
      thinking: 'Überlegung — 思考 '.repeat(20),
      content: 'ok',
      tool_calls: calls,
      ...extra,
    });
  };
  const result = (chars) => lines.push({ step_index: step++, type: 'TOOL_RESULT', created_at: at(1_000), content: 'é'.repeat(chars) });

  user('Refactor the parser — schnell ✨');
  planner('gemini-4-hydrogen-high', [{ name: 'view_file', args: { AbsolutePath: '"/src/parser.mjs"' } }, { name: 'grep_search', args: { Query: 'foo' } }]);
  result(9_000);
  result(400);
  for (let i = 0; i < 6; i++) {
    ctx += 4_000;
    planner('gemini-4-hydrogen-high', [{ name: 'run_command', args: { CommandLine: `npm test -- ${i}`, toolSummary: 'Run tests' } }]);
    result(3_000 + i * 500);
  }
  lines.push({ step_index: step++, type: 'SYSTEM_MESSAGE', content: 'harness note' });
  ctx += 2_000;
  planner('gemini-4-hydrogen-low', [{ name: 'edit_file', args: { TargetFile: '"/src/app.js"', Patch: 'x'.repeat(800) } }]);
  result(100);
  ctx += 1_000;
  planner('claude-sonnet-4-5', [{ name: 'call_mcp_tool', args: { ServerName: 'db', ToolName: 'query' } }]);
  result(6_000);
  lines.push({ step_index: step++, type: 'CHECKPOINT', status: 'DONE', created_at: at(5_000), output_tokens: 2_500, content: 'summary' });
  ctx = 9_000;
  user('continue');
  planner('gemini-4-hydrogen-high', [{ name: 'read_url_content', args: { Url: 'https://example.com/ü' } }]);
  result(2_000);
  ctx += 2_500;
  planner('gemini-4-hydrogen-high');
  return lines;
}

function tmpTranscript(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-incr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'transcript.jsonl');
}

test('incremental reads equal a full parse at every byte-level growth step (torn lines, multibyte splits)', (t) => {
  clearParserCaches();
  const path = tmpTranscript(t);
  const bytes = Buffer.from(sessionLines().map((l) => JSON.stringify(l)).join('\r\n') + '\n', 'utf-8');
  writeFileSync(path, '');
  const rand = rng(42);
  let written = 0;
  let checks = 0;
  while (written < bytes.length) {
    // Mix tiny chunks (splitting lines and UTF-8 sequences) with large ones.
    const size = rand() < 0.5 ? 1 + Math.floor(rand() * 7) : 1 + Math.floor(rand() * 4_000);
    const next = Math.min(bytes.length, written + size);
    appendFileSync(path, bytes.subarray(written, next));
    written = next;
    const stat = statSync(path);
    const text = readFileSync(path, 'utf-8');
    const incr = readTranscriptSteps(path, stat);
    assert.deepEqual(incr, fullSteps(text), `steps differ at byte ${written}`);
    if (checks++ % 7 === 0 || written === bytes.length) {
      assert.deepEqual(
        analyzeTranscriptSteps(incr, stat.size, stat.mtimeMs),
        parseTranscript(text, stat.size, stat.mtimeMs),
        `snapshot differs at byte ${written}`,
      );
    }
  }
  const stats = parserCacheStats();
  assert.ok(stats.incrementalReads > stats.fullReads * 10, `mostly incremental: ${JSON.stringify(stats)}`);
  // Sanity: the fixture exercises the interesting paths.
  const snap = parseTranscript(bytes.toString('utf-8'));
  assert.ok(snap.turns.some((x) => x.cacheEvent === 'model_switch'));
  assert.ok(snap.turns.some((x) => x.compacted));
  assert.ok(snap.compactionCount >= 1);
});

test('incremental reader falls back to a full parse on truncation, rewrite and file replacement', (t) => {
  clearParserCaches();
  const path = tmpTranscript(t);
  const lines = sessionLines().map((l) => JSON.stringify(l));
  writeFileSync(path, lines.slice(0, 10).join('\n') + '\n');
  readTranscriptSteps(path);
  assert.deepEqual(parserCacheStats(), { fullReads: 1, incrementalReads: 0, siblingParses: 0, lineCacheEntries: 1 });

  appendFileSync(path, lines.slice(10, 14).join('\n') + '\n');
  assert.deepEqual(readTranscriptSteps(path), fullSteps(readFileSync(path, 'utf-8')));
  assert.equal(parserCacheStats().incrementalReads, 1);

  // Truncation (e.g. the log was reset).
  truncateSync(path, 200);
  assert.deepEqual(readTranscriptSteps(path), fullSteps(readFileSync(path, 'utf-8')));
  assert.equal(parserCacheStats().fullReads, 2);

  // In-place rewrite of the same length + appended growth: the bytes before
  // the committed offset changed, so the cache must not be trusted.
  writeFileSync(path, lines.slice(0, 6).join('\n') + '\n');
  readTranscriptSteps(path);
  // (Transcripts are append-only, so only the head and the bytes just before
  // the committed offset are checked; this edit lands in that window.)
  const rewritten = Buffer.from(lines.slice(0, 6).join('\n') + '\n');
  rewritten[rewritten.length - 3] = rewritten[rewritten.length - 3] === 0x41 ? 0x42 : 0x41;
  writeFileSync(path, Buffer.concat([rewritten, Buffer.from(lines.slice(6, 8).join('\n') + '\n')]));
  const before = parserCacheStats().fullReads;
  assert.deepEqual(readTranscriptSteps(path), fullSteps(readFileSync(path, 'utf-8')));
  assert.equal(parserCacheStats().fullReads, before + 1);

  // Atomic replace (new inode) with a longer file sharing the same prefix.
  const tmp = `${path}.new`;
  writeFileSync(tmp, lines.join('\n') + '\n');
  renameSync(tmp, path);
  const before2 = parserCacheStats().fullReads;
  assert.deepEqual(readTranscriptSteps(path), fullSteps(readFileSync(path, 'utf-8')));
  assert.equal(parserCacheStats().fullReads, before2 + 1);

  // Empty file: nothing cached, nothing returned.
  writeFileSync(path, '');
  assert.deepEqual(readTranscriptSteps(path), []);
});

test('an in-place mid-file edit is caught, with or without an append after it', (t) => {
  clearParserCaches();
  const path = tmpTranscript(t);
  const lines = sessionLines().map((l) => JSON.stringify(l));
  const base = Buffer.from(lines.slice(0, 12).join('\n') + '\n');
  writeFileSync(path, base);
  readTranscriptSteps(path);

  // Same-length edit in the middle of the file (far from head and tail), then growth.
  const edited = Buffer.from(base);
  const mid = Math.floor(base.length / 2) + 10;
  const replacement = edited[mid] === 0x41 ? 0x42 : 0x41;
  assert.notEqual(edited[mid], 0x0a, 'fixture: not a line break');
  edited[mid] = replacement;
  writeFileSync(path, Buffer.concat([edited, Buffer.from(lines.slice(12, 14).join('\n') + '\n')]));
  let before = parserCacheStats().fullReads;
  assert.deepEqual(readTranscriptSteps(path), fullSteps(readFileSync(path, 'utf-8')));
  assert.equal(parserCacheStats().fullReads, before + 1, 'mid-file edit + append re-parses in full');

  // Same size but modified since the last read: a rewrite, even if the
  // changed bytes miss every anchor.
  const now = readFileSync(path);
  const quarter = Math.floor(now.length / 3) + 5;
  now[quarter] = now[quarter] === 0x41 ? 0x42 : 0x41;
  writeFileSync(path, now);
  const st = statSync(path);
  utimesSync(path, st.atime, new Date(st.mtimeMs + 5_000));
  before = parserCacheStats().fullReads;
  assert.deepEqual(readTranscriptSteps(path), fullSteps(readFileSync(path, 'utf-8')));
  assert.equal(parserCacheStats().fullReads, before + 1, 'same-size rewrite re-parses in full');

  // Untouched: still incremental.
  appendFileSync(path, lines[14] + '\n');
  before = parserCacheStats().fullReads;
  readTranscriptSteps(path);
  assert.equal(parserCacheStats().fullReads, before);
});

test('in a file under 1 MiB, a same-length edit that misses every anchor is still caught', (t) => {
  clearParserCaches();
  const path = tmpTranscript(t);
  const lines = sessionLines().map((l) => JSON.stringify(l));
  const base = Buffer.from(lines.slice(0, 12).join('\n') + '\n');
  assert.ok(base.length < 1 << 20);
  writeFileSync(path, base);
  readTranscriptSteps(path);
  // Between the 1/8 and 2/8 anchors, clear of the head and tail signatures.
  let pos = Math.floor((base.length * 3) / 16);
  while (base[pos] === 0x0a) pos += 1;
  assert.ok(pos > 256 && pos < base.length - 256);
  const edited = Buffer.from(base);
  edited[pos] = edited[pos] === 0x41 ? 0x42 : 0x41;
  writeFileSync(path, Buffer.concat([edited, Buffer.from(lines[12] + '\n')]));
  const before = parserCacheStats().fullReads;
  assert.deepEqual(readTranscriptSteps(path), fullSteps(readFileSync(path, 'utf-8')));
  assert.equal(parserCacheStats().fullReads, before + 1);
  // Unchanged prefix + append: still incremental.
  appendFileSync(path, lines[13] + '\n');
  readTranscriptSteps(path);
  assert.equal(parserCacheStats().fullReads, before + 1);
});

test('closed sibling sessions are summarised once, not re-parsed on every active-session refresh', (t) => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-sib-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = join(root, 'antigravity');
  const write = (id, lines, append = false) => {
    const logs = join(appDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const file = join(logs, 'transcript.jsonl');
    const body = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    if (append) appendFileSync(file, body);
    else writeFileSync(file, body);
  };
  const lines = sessionLines();
  const active = 'aaaaaaaa-0000-0000-0000-000000000001';
  const siblings = ['bbbbbbbb-0000-0000-0000-000000000002', 'cccccccc-0000-0000-0000-000000000003'];
  for (const id of siblings) write(id, lines);
  write(active, lines.slice(0, 8));

  const first = readContextSnapshot(active, { appDataDirs: [appDir] });
  assert.equal(first.hasData, true);
  assert.equal(parserCacheStats().siblingParses, 2);

  for (let i = 8; i < 14; i++) {
    write(active, [lines[i]], true);
    const snap = readContextSnapshot(active, { appDataDirs: [appDir] });
    assert.notEqual(snap.etag, first.etag);
  }
  const stats = parserCacheStats();
  assert.equal(stats.siblingParses, 2, 'siblings parsed only once');
  assert.equal(stats.fullReads, 1, 'active session parsed in full only once');
  assert.ok(stats.incrementalReads >= 5);

  // The etag fast path still answers before any read.
  const last = readContextSnapshot(active, { appDataDirs: [appDir] });
  const reads = parserCacheStats().incrementalReads + parserCacheStats().fullReads;
  assert.deepEqual(readContextSnapshot(active, { etag: last.etag, appDataDirs: [appDir] }), {
    conversationId: active,
    unchanged: true,
    etag: last.etag,
  });
  assert.equal(parserCacheStats().incrementalReads + parserCacheStats().fullReads, reads);
});

test('a sibling time budget serves the active session first and learns siblings a batch per call', (t) => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = join(root, 'antigravity');
  const write = (id, lines) => {
    const logs = join(appDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  const lines = sessionLines();
  const active = 'aaaaaaaa-0000-0000-0000-000000000001';
  const siblings = ['bbbbbbbb-0000-0000-0000-000000000002', 'cccccccc-0000-0000-0000-000000000003', 'dddddddd-0000-0000-0000-000000000004'];
  for (const id of siblings) write(id, lines);
  write(active, lines.slice(0, 10));

  // Reference: the default (unbudgeted) call learns from every sibling at once.
  const full = readContextSnapshot(active, { appDataDirs: [appDir] });
  assert.equal(full.learningPending, 0);
  assert.equal(parserCacheStats().siblingParses, 3);
  clearParserCaches();

  // Cold load with no budget left: the active session only, nothing else parsed.
  const cold = readContextSnapshot(active, { appDataDirs: [appDir], siblingBudgetMs: 0 });
  assert.equal(cold.hasData, true);
  assert.equal(cold.currentContext, full.currentContext);
  assert.equal(cold.learningPending, 3);
  assert.equal(parserCacheStats().siblingParses, 0);

  // Each later poll learns at least one more sibling, and the etag moves so
  // a client holding the old one gets the refined snapshot.
  let etag = cold.etag;
  let snap = cold;
  for (let pending = 2; pending >= 0; pending--) {
    snap = readContextSnapshot(active, { etag, appDataDirs: [appDir], siblingBudgetMs: 0 });
    assert.notEqual(snap.unchanged, true);
    assert.notEqual(snap.etag, etag);
    assert.equal(snap.learningPending, pending);
    etag = snap.etag;
  }
  assert.equal(parserCacheStats().siblingParses, 3, 'each sibling parsed once');
  assert.deepEqual(snap.compactionPlan, full.compactionPlan);
  assert.deepEqual(snap.cache.ttl, full.cache.ttl);
  assert.equal(snap.etag, full.etag);

  // Fully learned: back to the cheap unchanged answer.
  assert.deepEqual(readContextSnapshot(active, { etag, appDataDirs: [appDir], siblingBudgetMs: 0 }), {
    conversationId: active,
    unchanged: true,
    etag,
  });
});

test('the sibling budget counts from the start of the call, so a slow active parse uses it up', (t) => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-budget-clock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = join(root, 'antigravity');
  const write = (id, lines) => {
    const logs = join(appDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  const one = sessionLines();
  // An active transcript that takes well over 1 ms to parse.
  const big = Array.from({ length: 150 }, (_, r) => one.map((l) => ({ ...l, step_index: r * one.length + l.step_index }))).flat();
  const active = 'aaaaaaaa-0000-0000-0000-000000000001';
  write('bbbbbbbb-0000-0000-0000-000000000002', one);
  write(active, big);

  const cold = readContextSnapshot(active, { appDataDirs: [appDir], siblingBudgetMs: 1 });
  assert.equal(cold.hasData, true);
  assert.equal(parserCacheStats().siblingParses, 0, 'no sibling parsed after the active parse spent the budget');
  assert.equal(cold.learningPending, 1);

  // The next (cached) call still makes progress.
  const warm = readContextSnapshot(active, { etag: cold.etag, appDataDirs: [appDir], siblingBudgetMs: 1 });
  assert.equal(parserCacheStats().siblingParses, 1);
  assert.equal(warm.learningPending, 0);
});

/**
 * A history that fills cross-session learning's whole selection: 40 older
 * transcripts over the 256 KB "large" bar plus the 40 most recent small ones
 * (`smallAgesMs`, newest first). Returns a writer for more sessions.
 */
function largeHistory(t, smallAgesMs) {
  const root = mkdtempSync(join(tmpdir(), 'agy-large-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = join(root, 'antigravity');
  const now = Date.now();
  const id = (n) => `${n.toString(16).padStart(8, '0')}-0000-0000-0000-000000000000`;
  const write = (n, { kb = 0, ageMs = null } = {}) => {
    const logs = join(appDir, 'brain', id(n), '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const file = join(logs, 'transcript.jsonl');
    const lines = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\nTask ${n} ${'x'.repeat(kb * 1024)}\n</USER_REQUEST>` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now - 600_000).toISOString(), model: 'gemini-4-neon-high', input_tokens: 1_000, cache_read_tokens: 20_000, output_tokens: 100 },
    ];
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    if (ageMs != null) utimesSync(file, new Date(now - ageMs), new Date(now - ageMs));
    return { id: id(n), file };
  };
  for (let i = 0; i < 40; i++) write(0x1000 + i, { kb: 260, ageMs: 3_600_000 + i * 1000 });
  const small = smallAgesMs.map((ageMs, i) => write(0x2000 + i, { ageMs }));
  return { appDir, write, small };
}

test('a large history reuses sibling learning on every new turn instead of re-parsing it', (t) => {
  clearParserCaches();
  // The active session plus 39 small ones: the selection's full 80 transcripts.
  const { appDir, small } = largeHistory(t, Array.from({ length: 40 }, (_, i) => i * 1000));
  const active = small[0];

  const first = readContextSnapshot(active.id, { appDataDirs: [appDir] });
  assert.equal(first.learningPending, 0);
  assert.equal(parserCacheStats().siblingParses, 79);
  for (let step = 2; step < 4; step++) {
    appendFileSync(active.file, JSON.stringify({ step_index: step, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 500, cache_read_tokens: 21_000, output_tokens: 50 }) + '\n');
    readContextSnapshot(active.id, { appDataDirs: [appDir] });
    assert.equal(parserCacheStats().siblingParses, 79, `turn ${step}: unchanged siblings are not re-parsed`);
  }

  // Budgeted: one sibling per poll until learning finishes, each parsed once.
  clearParserCaches();
  let snap = readContextSnapshot(active.id, { appDataDirs: [appDir], siblingBudgetMs: 0 });
  assert.equal(snap.learningPending, 79);
  for (let pending = 78; pending >= 0; pending--) {
    snap = readContextSnapshot(active.id, { etag: snap.etag, appDataDirs: [appDir], siblingBudgetMs: 0 });
    assert.equal(snap.learningPending, pending);
  }
  assert.equal(parserCacheStats().siblingParses, 79);
  assert.equal(readContextSnapshot(active.id, { etag: snap.etag, appDataDirs: [appDir], siblingBudgetMs: 0 }).unchanged, true);
});

test('with the learning cache full, a new session costs one parse, not a re-parse of the whole history', (t) => {
  clearParserCaches();
  // An older small session outside the selection is open, so the cache holds
  // the 80 selected siblings plus the active one.
  const { appDir, write, small } = largeHistory(t, Array.from({ length: 41 }, (_, i) => 10_000 + i * 1000));
  const active = small[40];

  readContextSnapshot(active.id, { appDataDirs: [appDir] });
  assert.equal(parserCacheStats().siblingParses, 80);
  write(0x3000);
  readContextSnapshot(active.id, { appDataDirs: [appDir] });
  assert.equal(parserCacheStats().siblingParses, 81, 'only the new session is parsed');
  readContextSnapshot(active.id, { appDataDirs: [appDir] });
  assert.equal(parserCacheStats().siblingParses, 81);
});

test('viewed sessions re-entering a full learning cache reuse their analysis instead of evicting other siblings', (t) => {
  // Unbudgeted (the sidecar) and budgeted (CLI, hooks, extension) callers.
  for (const siblingBudgetMs of [Infinity, 0]) {
    clearParserCaches();
    const { appDir, write, small } = largeHistory(t, [0, ...Array.from({ length: 39 }, (_, i) => 100_000 + i * 1000)]);
    const [active, ...older] = small;
    // Every older session but the oldest is viewed, so its snapshot is cached.
    // The oldest is only ever a sibling: it comes back below with just its
    // learning entry (the one spare slot the cache keeps it in), which
    // switching to a session the cache lacks must not evict.
    for (const s of older.slice(0, -1)) readContextSnapshot(s.id, { appDataDirs: [appDir] });
    readContextSnapshot(active.id, { appDataDirs: [appDir] });
    assert.equal(parserCacheStats().siblingParses, 79);

    // 39 newer sessions push the older ones out of the selection...
    const recent = Array.from({ length: 39 }, (_, i) => write(0x3000 + i, { ageMs: 10_000 + i * 1000 }));
    readContextSnapshot(active.id, { appDataDirs: [appDir] });
    assert.equal(parserCacheStats().siblingParses, 79 + 39);

    // ...and archiving them brings the older ones back. Switching to one of
    // them, every selected sibling's analysis is already known.
    for (const r of recent) rmSync(join(appDir, 'brain', r.id), { recursive: true, force: true });
    const back = readContextSnapshot(older[0].id, { appDataDirs: [appDir], siblingBudgetMs });
    assert.equal(back.learningPending, 0, `budget ${siblingBudgetMs}`);
    assert.equal(parserCacheStats().siblingParses, 79 + 39, `budget ${siblingBudgetMs}: no unchanged sibling is re-parsed`);
  }
});

test('a subagent-detection budget reads a batch per call and converges on excluding the child', (t) => {
  clearParserCaches();
  const root = mkdtempSync(join(tmpdir(), 'agy-sub-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = join(root, 'antigravity');
  const PARENT = 'aaaaaaaa-0000-0000-0000-00000000000a';
  const CHILD = 'cccccccc-0000-0000-0000-00000000000c';
  const write = (id, lines, ageMs) => {
    const logs = join(appDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const file = join(logs, 'transcript.jsonl');
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const at = new Date(Date.now() - ageMs);
    utimesSync(file, at, at);
  };
  const user = (text) => ({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  write(PARENT, [
    user('Parent'),
    { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 10, tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Checker' } }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{\n  "conversationId": "${CHILD}"\n}` },
  ], 60_000);
  for (let i = 0; i < 3; i++) write(`dddddddd-0000-0000-0000-00000000000${i}`, [user(`Other ${i}`)], 30_000 - i * 1000);
  write(CHILD, [user('Child')], 0);

  // Unbudgeted: the child is excluded at once.
  assert.notEqual(listRecentConversations({ appDataDirs: [appDir], limit: 1 })[0].id, CHILD);
  clearParserCaches();

  // Budget 0: one unseen transcript per call, newest first, until the parent is read.
  const picks = [];
  for (let i = 0; i < 6; i++) picks.push(listRecentConversations({ appDataDirs: [appDir], limit: 1, budgetMs: 0 })[0].id);
  assert.equal(picks[0], CHILD, 'cold: the parent has not been read yet');
  assert.notEqual(picks[picks.length - 1], CHILD, 'converges once the parent is read');
});

function assertAllFinite(value, path = 'snapshot') {
  if (typeof value === 'number') {
    if (path.endsWith('.maxMs')) return; // the open-ended >15m bin is Infinity by design
    assert.ok(Number.isFinite(value), `${path} is ${value}`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => assertAllFinite(v, `${path}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertAllFinite(v, `${path}.${k}`);
  }
}

test('fuzz: malformed, truncated and out-of-order JSONL never throws or yields NaN/Infinity', () => {
  const rand = rng(1234);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const weirdNum = () =>
    pick([0, 1, -1, -5_000, 12_345, 1e9, 2 ** 53, 1.5, '1000', null, true, [], {}, 'NaN', undefined, 1e308]);
  const weirdStr = () => pick(['', 'x', '2026-12-01T10:00:00Z', 'not a date', '9999-99-99', 42, null, {}, '\u0000', 'é'.repeat(50)]);
  const types = ['USER_INPUT', 'PLANNER_RESPONSE', 'PLANNER_RESPONSE', 'PLANNER_RESPONSE', 'CHECKPOINT', 'TOOL_RESULT', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE', 'WHATEVER', 42, null];
  const models = ['gemini-4-neon-high', 'gemini-4-hydrogen-low', 'claude-sonnet-4-5', '', null, 7, '-high', 'x'.repeat(300)];
  const tools = ['view_file', 'run_command', 'exit_plan_mode', 'enter_plan_mode', 'edit_file', 'call_mcp_tool', 'search_web', null, 5];

  for (let round = 0; round < 300; round++) {
    const n = Math.floor(rand() * 60);
    const out = [];
    for (let i = 0; i < n; i++) {
      const r = rand();
      if (r < 0.07) {
        out.push(pick(['{', '}', '[1,2]', '"str"', 'null', '123', '{"type":"PLANNER_RESPONSE","input_tokens":', 'ÿþ', '{"a":1e999}', '{"input_tokens":1e999,"type":"PLANNER_RESPONSE"}', '{"cache_read_tokens":-1e999,"type":"PLANNER_RESPONSE","output_tokens":1e999}']));
        continue;
      }
      const step = {
        step_index: rand() < 0.8 ? Math.floor(rand() * 100) : weirdNum(),
        type: pick(types),
        created_at: rand() < 0.8 ? new Date(Date.UTC(2026, 11, 1) + Math.floor(rand() * 7_200_000) - 3_600_000).toISOString() : weirdStr(),
        model: pick(models),
        input_tokens: rand() < 0.8 ? Math.floor(rand() * 300_000) : weirdNum(),
        cache_read_tokens: rand() < 0.8 ? Math.floor(rand() * 300_000) : weirdNum(),
        output_tokens: rand() < 0.8 ? Math.floor(rand() * 5_000) : weirdNum(),
        status: pick(['DONE', 'RUNNING', undefined, 3]),
        content: rand() < 0.7 ? 'c'.repeat(Math.floor(rand() * 5_000)) : weirdStr(),
        thinking: rand() < 0.5 ? 't'.repeat(Math.floor(rand() * 2_000)) : weirdStr(),
        source: pick([undefined, undefined, 'USER_EXPLICIT', 'MODEL']),
        media: rand() < 0.1 ? pick([[1, 2], 'x', null]) : undefined,
        tool_calls:
          rand() < 0.6
            ? Array.from({ length: Math.floor(rand() * 4) }, () =>
                rand() < 0.9 ? { name: pick(tools), args: rand() < 0.8 ? { Path: weirdStr(), CommandLine: weirdStr(), StartLine: weirdNum() } : weirdStr() } : weirdStr(),
              )
            : weirdStr(),
      };
      let line = JSON.stringify(step);
      if (rand() < 0.05) line = line.slice(0, Math.floor(rand() * line.length)); // torn line mid-file
      out.push(line);
    }
    const text = out.join(rand() < 0.5 ? '\n' : '\r\n') + (rand() < 0.5 ? '\n' : '');
    let snap;
    assert.doesNotThrow(() => {
      snap = parseTranscript(text, text.length, rand() < 0.5 ? 0 : Date.now());
    }, `round ${round}`);
    assertAllFinite(snap, `round ${round}`);
    assert.ok(snap.currentContext >= 0, `round ${round}: negative context`);
  }
});
