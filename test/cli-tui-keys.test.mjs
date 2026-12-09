// Turning raw stdin reads into keys. One behavior per test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeyReader, decodeKey, ESCAPE_TIMEOUT_MS, PARTIAL_SEQUENCE_TIMEOUT_MS, splitKeys } from '../cli/tui.mjs';

/** @param {Parameters<typeof splitKeys>[0]} buf */
const keysOf = (buf) => splitKeys(buf).keys;

test('splitKeys keeps a single key as one key', () => {
  assert.deepEqual(splitKeys('q'), { keys: ['q'], rest: '' });
  assert.deepEqual(keysOf('\x1b[B'), ['\x1b[B']);
  assert.deepEqual(keysOf(Buffer.from('\x1b[6~')), ['\x1b[6~']);
});

test('splitKeys separates arrow keys that arrive in one read', () => {
  assert.deepEqual(keysOf('\x1b[B\x1b[B\r').map(decodeKey), ['down', 'down', 'enter']);
});

test('splitKeys separates SS3 arrows and Shift-Tab from plain keys', () => {
  assert.deepEqual(keysOf('\x1bOA2\x1b[Zq').map(decodeKey), ['up', '2', 'shift+tab', 'q']);
});

test('splitKeys keeps Meta (Escape-prefixed) keys together and decodeKey ignores them', () => {
  assert.deepEqual(keysOf('\x1bq\x1b 2'), ['\x1bq', '\x1b ', '2']);
  assert.deepEqual(keysOf('\x1bq\x1b 2').map(decodeKey), ['', '', '2']);
  assert.deepEqual(keysOf('\x1b\x03'), ['\x1b\x03'], 'Meta+Ctrl-C is not Ctrl-C');
  assert.deepEqual(keysOf('\x1bé'), ['\x1bé']);
});

test('splitKeys keeps Meta with an arrow (ESC ESC [ A) as one ignored key', () => {
  assert.deepEqual(keysOf('\x1b\x1b[Aq'), ['\x1b\x1b[A', 'q']);
  assert.equal(decodeKey('\x1b\x1b[A'), '');
});

test('decodeKey ignores escape sequences it has no binding for', () => {
  assert.equal(decodeKey('\x1b[1;5A'), '', 'Ctrl+Up');
  assert.equal(decodeKey('\x1b[15~'), '', 'F5');
  assert.equal(decodeKey('\x1bOP'), '', 'F1');
});

test('splitKeys keeps a parameterized SS3 key (F13 as ESC O 2 P) as one ignored key', () => {
  assert.deepEqual(keysOf('\x1bO2P2'), ['\x1bO2P', '2']);
  assert.deepEqual(keysOf('\x1bO1;2Aq').map(decodeKey), ['', 'q']);
  assert.equal(decodeKey('\x1bO2P'), '');
});

test('splitKeys holds back a key that the read cut short', () => {
  assert.deepEqual(splitKeys('2\x1b'), { keys: ['2'], rest: '\x1b' });
  assert.deepEqual(splitKeys('\x1b['), { keys: [], rest: '\x1b[' });
  assert.deepEqual(splitKeys('j\x1b[1;'), { keys: ['j'], rest: '\x1b[1;' });
  assert.deepEqual(splitKeys('\x1bO'), { keys: [], rest: '\x1bO' });
  assert.deepEqual(splitKeys('\x1bO2'), { keys: [], rest: '\x1bO2' });
  assert.deepEqual(splitKeys('\x1b\x1b['), { keys: [], rest: '\x1b\x1b[' });
});

test('splitKeys with flush hands back whatever arrived as keys', () => {
  assert.deepEqual(splitKeys('\x1b', { flush: true }), { keys: ['\x1b'], rest: '' });
  assert.deepEqual(splitKeys('\x1b[', { flush: true }).keys.map(decodeKey), ['']);
  assert.deepEqual(splitKeys('\x1b[1;', { flush: true }).keys.map(decodeKey), ['']);
  assert.deepEqual(splitKeys('\x1bO', { flush: true }).keys.map(decodeKey), ['']);
  assert.deepEqual(splitKeys('\x1bO2', { flush: true }).keys.map(decodeKey), [''], 'the modifier digit is not a tab key');
  assert.deepEqual(splitKeys('\x1b\x1b', { flush: true }).keys.map(decodeKey), ['']);
});

test('splitKeys reads a bracket that cannot continue a CSI as Meta+[ then its own key', () => {
  assert.deepEqual(keysOf('\x1b[\x03'), ['\x1b[', '\x03']);
  assert.deepEqual(keysOf('\x1bO\r'), ['\x1bO', '\r']);
});

test('splitKeys treats CRLF from a paste as one Enter', () => {
  assert.deepEqual(keysOf('s\r\n').map(decodeKey), ['s', 'enter']);
});

test('splitKeys keeps non-ASCII characters whole', () => {
  assert.deepEqual(keysOf('é😀'), ['é', '😀']);
});

test('splitKeys returns nothing for an empty read', () => {
  assert.deepEqual(splitKeys(''), { keys: [], rest: '' });
  assert.deepEqual(splitKeys(null), { keys: [], rest: '' });
});

/** A key reader with a manual clock: `fire()` runs the pending timer. */
function manualReader() {
  /** @type {string[][]} */
  const batches = [];
  /** @type {{ fn: () => void, ms: number } | null} */
  let pending = null;
  const reader = createKeyReader((keys) => batches.push(keys.map(decodeKey)), {
    setTimer: /** @type {any} */ ((/** @type {() => void} */ fn, /** @type {number} */ ms) => (pending = { fn, ms })),
    clearTimer: /** @type {any} */ (() => (pending = null)),
  });
  return {
    reader,
    batches,
    get timerMs() {
      return pending?.ms ?? null;
    },
    fire() {
      const p = pending;
      pending = null;
      p?.fn();
    },
  };
}

test('key reader joins an arrow split across two reads', () => {
  const r = manualReader();
  r.reader.push(Buffer.from('\x1b['));
  assert.deepEqual(r.batches, [], 'nothing yet: not an Escape');
  assert.equal(r.timerMs, PARTIAL_SEQUENCE_TIMEOUT_MS);
  r.reader.push(Buffer.from('B'));
  assert.deepEqual(r.batches, [['down']]);
  assert.equal(r.timerMs, null, 'the timer is cancelled once the key completes');
});

test('key reader joins an arrow split right after its Escape', () => {
  const r = manualReader();
  r.reader.push('\x1b');
  assert.equal(r.timerMs, ESCAPE_TIMEOUT_MS);
  r.reader.push('[B');
  assert.deepEqual(r.batches, [['down']]);
});

test('key reader joins a parameterized SS3 key split across reads', () => {
  const r = manualReader();
  r.reader.push('\x1bO2');
  assert.deepEqual(r.batches, []);
  assert.equal(r.timerMs, PARTIAL_SEQUENCE_TIMEOUT_MS);
  r.reader.push('P');
  assert.deepEqual(r.batches, [['']]);
});

test('key reader reports a lone Escape once nothing follows it', () => {
  const r = manualReader();
  r.reader.push('\x1b');
  assert.deepEqual(r.batches, []);
  r.fire();
  assert.deepEqual(r.batches, [['escape']]);
});

test('key reader drops a partial sequence that never completes', () => {
  const r = manualReader();
  r.reader.push('j\x1b[1;');
  assert.deepEqual(r.batches, [['j']]);
  r.fire();
  assert.deepEqual(r.batches, [['j'], ['']]);
  r.reader.push('q');
  assert.deepEqual(r.batches.at(-1), ['q'], 'the next key stands on its own');
});

test('key reader keeps a UTF-8 character split across reads whole', () => {
  const r = manualReader();
  const bytes = Buffer.from('é');
  r.reader.push(bytes.subarray(0, 1));
  r.reader.push(bytes.subarray(1));
  assert.deepEqual(r.batches, [['é']]);
});

test('key reader dispose cancels a pending Escape', () => {
  const r = manualReader();
  r.reader.push('\x1b');
  r.reader.dispose();
  assert.equal(r.timerMs, null);
});
