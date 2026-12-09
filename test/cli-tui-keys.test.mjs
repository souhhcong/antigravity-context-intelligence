// Turning raw stdin reads into keys. One behavior per test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeKey, splitKeys } from '../cli/tui.mjs';

test('splitKeys keeps a single key as one key', () => {
  assert.deepEqual(splitKeys('q'), ['q']);
  assert.deepEqual(splitKeys('\x1b[B'), ['\x1b[B']);
  assert.deepEqual(splitKeys(Buffer.from('\x1b[6~')), ['\x1b[6~']);
});

test('splitKeys separates arrow keys that arrive in one read', () => {
  assert.deepEqual(splitKeys('\x1b[B\x1b[B\r').map(decodeKey), ['down', 'down', 'enter']);
});

test('splitKeys separates SS3 arrows and Shift-Tab from plain keys', () => {
  assert.deepEqual(splitKeys('\x1bOA2\x1b[Zq').map(decodeKey), ['up', '2', 'shift+tab', 'q']);
});

test('splitKeys reads a lone Escape followed by a key as two keys', () => {
  assert.deepEqual(splitKeys('\x1bq').map(decodeKey), ['escape', 'q']);
});

test('splitKeys treats CRLF from a paste as one Enter', () => {
  assert.deepEqual(splitKeys('s\r\n').map(decodeKey), ['s', 'enter']);
});

test('splitKeys keeps non-ASCII characters whole', () => {
  assert.deepEqual(splitKeys('é😀'), ['é', '😀']);
});

test('splitKeys returns nothing for an empty read', () => {
  assert.deepEqual(splitKeys(''), []);
  assert.deepEqual(splitKeys(null), []);
});
