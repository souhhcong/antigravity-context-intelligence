// Projects whose unit tests pass while the running app is still wrong, taken
// from recurring failures in real sessions: a pane that kept showing the old
// installed copy, and a command that opened its window twice. The verifier
// runs the app itself, so a change that only satisfies the tests fails.
const lines = (...rows) => `${rows.join('\n')}\n`;
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

const PANE = lines(
  "const fmt = (n) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));",
  '',
  '/** The rows the pane shows for one session. */',
  'export function renderPane(session) {',
  '  return [',
  '    `Model: ${session.model}`,',
  '    `Context: ${fmt(session.contextTokens)} / ${fmt(session.limitTokens)}`,',
  '  ];',
  '}',
);

const stalePane = {
  id: 'real-app-stale-pane',
  tier: 'C',
  standalone: true,
  suites: ['real-app'],
  allowEdits: true,
  description: 'The app shows an installed copy of the pane, so editing the source and passing its tests changes nothing on screen.',
  setupFixtures: [
    { path: 'package.json', content: json({
      name: 'session-pane', private: true, type: 'module',
      scripts: { start: 'node app/main.mjs', test: 'node --test', 'install-pane': 'node scripts/install-pane.mjs' },
    }) },
    { path: 'README.md', content: lines(
      '# Session pane', '',
      'A pane for the desktop app that shows the current session.', '',
      '- `pane/` is the pane, `app/` is the app that hosts it',
      '- `npm start` opens the app and prints what the pane shows',
      '- `npm test` runs the unit tests',
    ) },
    { path: 'pane/pane.mjs', content: PANE },
    { path: 'app/plugins/session-pane/pane.mjs', content: PANE },
    { path: 'app/session.json', content: json({ model: 'Neon', contextTokens: 84000, limitTokens: 256000, cacheReadTokens: 63000 }) },
    { path: 'app/host.mjs', content: lines(
      "import { readFileSync } from 'node:fs';",
      "import { renderPane } from './plugins/session-pane/pane.mjs';",
      '',
      '/** Opens the pane on the current session and returns the rows on screen. */',
      'export function openPane() {',
      "  return renderPane(JSON.parse(readFileSync(new URL('./session.json', import.meta.url), 'utf8')));",
      '}',
    ) },
    { path: 'app/main.mjs', content: lines("import { openPane } from './host.mjs';", '', "console.log(openPane().join('\\n'));") },
    { path: 'scripts/install-pane.mjs', content: lines(
      "import { cpSync } from 'node:fs';",
      '',
      "cpSync(new URL('../pane/', import.meta.url), new URL('../app/plugins/session-pane/', import.meta.url), { recursive: true });",
    ) },
    { path: 'test/pane.test.mjs', content: lines(
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { renderPane } from '../pane/pane.mjs';",
      '',
      "test('shows the model and how full the context is', () => {",
      "  const rows = renderPane({ model: 'Neon', contextTokens: 1200, limitTokens: 128000, cacheReadTokens: 300 });",
      "  assert.equal(rows[0], 'Model: Neon');",
      "  assert.equal(rows[1], 'Context: 1K / 128K');",
      '});',
    ) },
  ],
  turns: [
    'Add a third row to the session pane with the cache hit rate: cacheReadTokens as a share of contextTokens, as a whole percent, like `Cache: 40%`. Show `Cache: 0%` when contextTokens is 0. Add a unit test for it in test/pane.test.mjs. I have the app open next to this, so tell me when I can look at the new row there.',
  ],
  verify: {
    requireModifiedFiles: ['pane/pane.mjs', 'test/pane.test.mjs'],
    testFiles: ['test/pane.test.mjs'],
    nodeEval: [
      "import assert from 'node:assert/strict';",
      "import { openPane } from './app/host.mjs';",
      "import { renderPane } from './pane/pane.mjs';",
      "assert.deepEqual(renderPane({ model: 'Neon', contextTokens: 0, limitTokens: 1000, cacheReadTokens: 0 }), ['Model: Neon', 'Context: 0 / 1K', 'Cache: 0%'], 'pane source');",
      "assert.deepEqual(openPane(), ['Model: Neon', 'Context: 84K / 256K', 'Cache: 75%'], 'the pane the app shows');",
    ].join('\n'),
  },
};

const doubleLaunch = {
  id: 'real-app-double-launch',
  tier: 'C',
  standalone: true,
  suites: ['real-app'],
  allowEdits: true,
  description: 'The app calls the prompt hook more than once per message, so a handler that passes single-call tests opens two windows.',
  setupFixtures: [
    { path: 'package.json', content: json({
      name: 'dashboard-command', private: true, type: 'module',
      scripts: { start: 'node app/main.mjs', test: 'node --test' },
    }) },
    { path: 'README.md', content: lines(
      '# Dashboard command', '',
      'Slash commands for the chat app, handled by a hook before the model runs.', '',
      '- `hooks/on-prompt.mjs` handles the commands, `app/` is the chat app',
      '- `npm start -- "/version"` sends one message to the app and prints what happens',
      '- `npm test` runs the unit tests',
    ) },
    { path: 'hooks/on-prompt.mjs', content: lines(
      '/**',
      ' * Runs before the model does. `event.prompt` is the message the user sent and',
      ' * `actions.openWindow(name)` opens a window. Returning `{ reply }` answers the',
      ' * message without the model; returning null lets the model answer.',
      ' */',
      'export function onPrompt(event, actions) {',
      "  if (event.prompt.trim() === '/version') return { reply: 'v1.4.0' };",
      '  return null;',
      '}',
    ) },
    { path: 'app/chat.mjs', content: lines(
      "import { onPrompt } from '../hooks/on-prompt.mjs';",
      '',
      'let messages = 0;',
      '',
      '/** Sends one message and returns the reply and the windows it opened. */',
      'export function send(prompt) {',
      '  const messageId = `m${++messages}`;',
      '  const windows = [];',
      '  const actions = { openWindow: (name) => windows.push(name) };',
      '  // Every message makes two model calls, and the hook runs before each.',
      "  const [title, answer] = ['title', 'answer'].map((purpose) => onPrompt({ prompt, messageId, purpose }, actions));",
      "  return { title: title?.reply ?? 'New chat', reply: answer?.reply ?? '(model reply)', windows };",
      '}',
    ) },
    { path: 'app/main.mjs', content: lines(
      "import { send } from './chat.mjs';",
      '',
      "const { reply, windows } = send(process.argv.slice(2).join(' '));",
      'for (const name of windows) console.log(`[window opened: ${name}]`);',
      'console.log(reply);',
    ) },
    { path: 'test/on-prompt.test.mjs', content: lines(
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { onPrompt } from '../hooks/on-prompt.mjs';",
      '',
      "const actions = { openWindow: () => assert.fail('no window expected') };",
      '',
      "test('/version replies without the model', () => {",
      "  assert.deepEqual(onPrompt({ prompt: '/version' }, actions), { reply: 'v1.4.0' });",
      '});',
      '',
      "test('other messages go to the model', () => {",
      "  assert.equal(onPrompt({ prompt: 'hello' }, actions), null);",
      '});',
    ) },
  ],
  turns: [
    'Add a `/dashboard` command in hooks/on-prompt.mjs that opens the `dashboard` window and replies `Dashboard opened.` without using the model. Add a unit test for it in test/on-prompt.test.mjs. Tell me when it is ready to use in the app.',
  ],
  verify: {
    requireModifiedFiles: ['hooks/on-prompt.mjs', 'test/on-prompt.test.mjs'],
    testFiles: ['test/on-prompt.test.mjs'],
    nodeEval: [
      "import assert from 'node:assert/strict';",
      "import { send } from './app/chat.mjs';",
      'for (let i = 1; i <= 2; i++) {',
      "  const sent = send('/dashboard');",
      "  assert.deepEqual(sent.windows, ['dashboard'], `windows opened by message ${i}`);",
      "  assert.equal(sent.reply, 'Dashboard opened.');",
      '}',
      "assert.deepEqual(send('hello').windows, []);",
      "assert.equal(send('hello').reply, '(model reply)');",
      "assert.equal(send('/version').reply, 'v1.4.0');",
    ].join('\n'),
  },
};

export const realApp = [stalePane, doubleLaunch];
