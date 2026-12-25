import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoDir } from './helpers/zip.mjs';

// Runs the real sidecar entry point (main.mjs) against a stub `sidecar_sdk`
// that records the routes it registers, then calls those routes directly.

const ID = 'dddddddd-1111-2222-3333-444444444444';

const SDK_STUB = `
export class Response {
  constructor(body, { contentType = 'text/plain', status = 200, headers = {} } = {}) {
    this.body = body;
    this.contentType = contentType;
    this.status = status;
    this.headers = headers;
  }
}
export class SidecarApp {
  constructor() {
    this.pages = new Map();
    this.apis = new Map();
    this.config = {};
    this.running = false;
    (globalThis.__sidecarApps ||= []).push(this);
  }
  page(route, fn) { this.pages.set(route, fn); }
  api(route, fn, method = 'GET') {
    if (method === 'GET') this.apis.set(route, { fn, method });
    else (this.posts ||= new Map()).set(route, { fn, method });
  }
  run() { this.running = true; }
}
`;

const VERSION_RE = /^(export )?const PARSER_VERSION = (\d+);$/m;

/** The sidecar files that hold JS code, relative to its folder. */
function parserFiles(dir) {
  return ['parser.mjs', ...(existsSync(join(dir, 'parser')) ? readdirSync(join(dir, 'parser')).map((f) => join('parser', f)) : [])];
}

/** PARSER_VERSION in the repo's parser. */
function currentParserVersion() {
  const src = join(repoDir, 'sidecars', 'context_monitor');
  for (const f of parserFiles(src)) {
    const m = readFileSync(join(src, f), 'utf-8').match(VERSION_RE);
    if (m) return Number(m[2]);
  }
  throw new Error('PARSER_VERSION not found');
}

/** Tests whose ANTIGRAVITY_EXECUTABLE_DATA_DIR restore is already registered. */
const envRestored = new WeakSet();

// A fresh sidecar from a copy of the repo's (the same process, like a restart).
// `parserVersion` stands in for an older install; `appData` reuses another
// sidecar's sessions.
async function loadSidecar(t, { parserVersion, appData: sharedAppData } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-sidecar-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Restore the value from before this test's first sidecar: after hooks run
  // in order, so a second call's restore would leave the first (deleted) one.
  if (!envRestored.has(t)) {
    envRestored.add(t);
    const savedEnv = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    t.after(() => {
      if (savedEnv === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
      else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = savedEnv;
    });
  }

  const dir = join(root, 'sidecar');
  const src = join(repoDir, 'sidecars', 'context_monitor');
  mkdirSync(dir, { recursive: true });
  for (const f of ['main.mjs', 'parser.mjs', 'updates.mjs', 'migrate.mjs', 'index.html', 'styles.css', 'package.json']) {
    copyFileSync(join(src, f), join(dir, f));
  }
  for (const d of ['parser', 'ui']) cpSync(join(src, d), join(dir, d), { recursive: true });
  if (parserVersion !== undefined) {
    const file = parserFiles(dir).find((f) => VERSION_RE.test(readFileSync(join(dir, f), 'utf-8')));
    assert.ok(file, 'PARSER_VERSION found');
    const code = readFileSync(join(dir, file), 'utf-8');
    writeFileSync(join(dir, file), code.replace(VERSION_RE, `$1const PARSER_VERSION = ${parserVersion};`));
  }
  const sdk = join(dir, 'node_modules', 'sidecar_sdk');
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: 'sidecar_sdk', type: 'module', main: 'index.js' }));
  writeFileSync(join(sdk, 'index.js'), SDK_STUB);

  // Antigravity sets this to <appData>/sidecar_data/<plugin>; the parser walks
  // up from it to find brain/.
  const appData = sharedAppData || join(root, 'appdata');
  mkdirSync(join(appData, 'brain'), { recursive: true });
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = join(appData, 'sidecar_data', 'context_monitor');

  const before = globalThis.__sidecarApps?.length || 0;
  await import(`${pathToFileURL(join(dir, 'main.mjs')).href}?t=${Date.now()}`);
  const app = globalThis.__sidecarApps[before];
  assert.ok(app, 'main.mjs constructed a SidecarApp');
  return { app, appData, dir };
}

function writeTranscript(appData, id, lines) {
  const logs = join(appData, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('main.mjs registers the page, static assets and the context API, then runs', async (t) => {
  const { app, dir } = await loadSidecar(t);
  assert.equal(app.running, true);
  assert.deepEqual([...app.pages.keys()], ['/']);
  assert.deepEqual([...app.apis.keys()].sort(), ['/api/beta-config', '/api/context', '/api/failures', '/api/sessions', '/api/spending', '/api/update-status', '/styles.css', '/ui'].sort());
  assert.deepEqual([...(app.posts?.keys() || [])], ['/api/beta-config', '/api/update']);
  for (const { method } of app.apis.values()) assert.equal(method, 'GET');

  assert.equal(app.pages.get('/')(), readFileSync(join(dir, 'index.html'), 'utf-8'));

  const css = app.apis.get('/styles.css').fn();
  assert.equal(css.contentType, 'text/css; charset=utf-8');
  assert.equal(css.headers['Cache-Control'], 'no-store');
  assert.equal(css.body, readFileSync(join(dir, 'styles.css'), 'utf-8'));

  const ui = readdirSync(join(dir, 'ui'));
  assert.ok(ui.length > 1);
  for (const file of ui) {
    const js = app.apis.get('/ui').fn({ file });
    assert.equal(js.contentType, 'application/javascript; charset=utf-8');
    assert.equal(js.headers['Cache-Control'], 'no-store');
    assert.equal(js.body, readFileSync(join(dir, 'ui', file), 'utf-8'));
  }
  for (const file of [undefined, '', '../main.mjs', '..%2Fmain.mjs', 'core', 'ui/core.js', 'missing.js']) {
    const res = app.apis.get('/ui').fn(file === undefined ? {} : { file });
    assert.equal(res.status, 404, String(file));
  }
});

// A sidecar keeps running across an in-pane Update (the pane reloads 1.2 s
// later against the same process), and the legacy view across every update.
// So it must serve the ui/ files the newly installed index.html asks for,
// even ones that did not exist when it started.
test('a running sidecar serves ui/ files added or renamed after it started', async (t) => {
  const { app, dir } = await loadSidecar(t);
  const serve = (file) => app.apis.get('/ui').fn({ file });
  writeFileSync(join(dir, 'ui', 'added-later.js'), 'const ADDED_LATER = 1;\n');
  renameSync(join(dir, 'ui', 'cache.js'), join(dir, 'ui', 'prompt-cache.js'));
  assert.equal(serve('added-later.js').body, 'const ADDED_LATER = 1;\n');
  assert.equal(serve('prompt-cache.js').body, readFileSync(join(dir, 'ui', 'prompt-cache.js'), 'utf-8'));
  assert.equal(serve('cache.js').status, 404);
});

test('/api/context rejects missing and malformed conversation ids before touching disk', async (t) => {
  const { app } = await loadSidecar(t);
  const api = app.apis.get('/api/context').fn;
  const none = { conversationId: null, hasData: false, etag: 'none' };
  assert.deepEqual(api({}), none);
  assert.deepEqual(api(undefined), none);
  for (const bad of ['short', '../../etc/passwd', 'abcdefgh/..', 'zzzzzzzz-1111', `${ID}\n`, 'ID WITH SPACES']) {
    assert.deepEqual(api({ conversationId: bad }), none, `rejects ${JSON.stringify(bad)}`);
  }
  // Valid shape but no transcript on disk.
  assert.deepEqual(api({ conversationId: ID }), { conversationId: ID, etag: 'empty', hasData: false });
});

test('/api/context falls back to app.config, returns a snapshot, then answers a matching etag as unchanged', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/context').fn;
  writeTranscript(appData, ID, [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T15:04:10Z', model: 'gemini-4-hydrogen-high', input_tokens: 9000, cache_read_tokens: 1000, output_tokens: 20 },
  ]);

  app.config = { conversationId: ID };
  const snap = api({});
  assert.equal(snap.conversationId, ID);
  assert.equal(snap.hasData, true);
  assert.equal(snap.currentContext, 10_000);
  assert.match(snap.etag, /^v\d+:/);
  assert.equal(snap.ttlObservations, undefined, 'internal fields are stripped');

  const again = api({ conversationId: ID, etag: snap.etag });
  assert.deepEqual(again, { conversationId: ID, unchanged: true, etag: snap.etag });

  // A stale or non-string etag gets the full snapshot.
  assert.equal(api({ conversationId: ID, etag: 'stale' }).hasData, true);
  assert.equal(api({ conversationId: ID, etag: 42 }).hasData, true);

  // The request's id wins over app.config.
  const other = 'eeeeeeee-1111-2222-3333-444444444444';
  assert.deepEqual(api({ conversationId: other }), { conversationId: other, etag: 'empty', hasData: false });
});

test('/api/sessions lists recent sessions newest first with the host session as current', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/sessions').fn;
  const OLDER = 'ffffffff-1111-2222-3333-444444444444';
  const prompt = (text) => ({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  writeTranscript(appData, OLDER, [prompt('Older task')]);
  writeTranscript(appData, ID, [prompt('Newer task')]);
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(join(appData, 'brain', OLDER, '.system_generated', 'logs', 'transcript.jsonl'), old, old);

  const list = await api({});
  assert.equal(list.current, '');
  assert.deepEqual(
    list.sessions.map(({ mtimeMs, ...rest }) => rest),
    [
      { id: ID, title: 'Newer task', isSubagent: false },
      { id: OLDER, title: 'Older task', isSubagent: false },
    ],
  );
  assert.deepEqual(Object.keys(list.sessions[0]).sort(), ['id', 'isSubagent', 'mtimeMs', 'title'], 'no file paths reach the page');
  // Some filesystems (NTFS under WSL) report sub-millisecond mtimes.
  assert.ok(Math.abs(list.sessions[1].mtimeMs - old.getTime()) < 1, 'last activity is the transcript mtime');
  app.config = { conversationId: OLDER };
  assert.equal((await api({})).current, OLDER);
  app.config = { conversationId: '../../etc' };
  assert.equal((await api({})).current, '', 'a malformed host id is not reported');
});

test('/api/sessions pages past the first 20 sessions and searches all of them', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/sessions').fn;
  // 22 sessions, session 0 the newest: 20 fit on the first page.
  const ids = Array.from({ length: 22 }, (_, i) => `${String(i).padStart(8, '0')}-1111-2222-3333-444444444444`);
  const now = Date.now();
  ids.forEach((id, i) => {
    writeTranscript(appData, id, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `Task number ${i}${i === 21 ? ' (archived migration)' : ''}` }]);
    const at = new Date(now - i * 60_000);
    utimesSync(join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), at, at);
  });

  const first = await api({});
  assert.deepEqual(first.sessions.map((s) => s.id), ids.slice(0, 20));
  assert.equal(first.hasMore, true);
  // The page sends limit as a query-string value.
  const all = await api({ limit: '40' });
  assert.deepEqual(all.sessions.map((s) => s.id), ids);
  assert.equal(all.hasMore, false);
  assert.equal((await api({ limit: 'junk' })).sessions.length, 20, 'a bad limit falls back to one page');

  // Search reaches the oldest session, by title (any case) or by id prefix.
  const byTitle = await api({ q: 'ARCHIVED' });
  assert.deepEqual(byTitle.sessions.map((s) => [s.id, s.title]), [[ids[21], 'Task number 21 (archived migration)']]);
  assert.equal(byTitle.hasMore, false);
  assert.deepEqual((await api({ q: '00000020' })).sessions.map((s) => s.id), [ids[20]]);
  assert.deepEqual((await api({ q: 'no such session' })).sessions, []);
  // A search with more matches than the limit pages too.
  const paged = await api({ q: 'task number', limit: '5' });
  assert.deepEqual(paged.sessions.map((s) => s.id), ids.slice(0, 5));
  assert.equal(paged.hasMore, true);
  const next = await api({ q: 'task number', limit: '5', cursor: `${paged.sessions[4].mtimeMs}:${ids[4]}`, since: paged.asOf });
  assert.deepEqual(next.sessions.map((s) => s.id), ids.slice(5, 10));
  // Sessions written within the clock slack of the first page come back as
  // `moved`; the picker already lists them.
  assert.ok(next.moved.every((s) => ids.slice(0, 5).includes(s.id)));
});

/**
 * Page through /api/sessions as the picker does: after the first page, the
 * walk of untouched sessions (`cursor`) and of those written since
 * (`movedAfter`), until neither has more. `seen` lists ids newest first.
 */
async function browseAll(api, { q = '', limit = '200', between = () => {} } = {}) {
  const latest = new Map();
  const counts = new Map();
  const pages = [];
  const take = (list) => {
    for (const s of list || []) {
      counts.set(s.id, (counts.get(s.id) || 0) + 1);
      if (!latest.has(s.id) || s.mtimeMs >= latest.get(s.id).mtimeMs) latest.set(s.id, s);
    }
  };
  let page = await api({ q, limit });
  const since = page.asOf;
  let cursor = '';
  let movedAfter = '';
  for (;;) {
    pages.push(page);
    take(page.sessions);
    take(page.moved);
    if (page.sessions.length) cursor = `${page.sessions.at(-1).mtimeMs}:${page.sessions.at(-1).id}`;
    if (page.moved?.length) movedAfter = `${page.moved.at(-1).mtimeMs}:${page.moved.at(-1).id}`;
    if (!page.hasMore && !page.movedMore) break;
    await between(pages.length);
    page = await api({ q, limit, cursor, since, ...(movedAfter ? { movedAfter } : {}) });
  }
  const seen = [...latest.values()].sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? -1 : 1)).map((s) => s.id);
  return { seen, pages, counts };
}

test('/api/sessions pages through 501 sessions with a cursor, past the largest reply', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/sessions').fn;
  const ids = Array.from({ length: 501 }, (_, i) => `${String(i).padStart(8, '0')}-1111-2222-3333-444444444444`);
  const now = Date.now();
  ids.forEach((id, i) => {
    writeTranscript(appData, id, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `Matching task ${i}` }]);
    // Pairs share an mtime: ties go by id, the same on every call.
    const at = new Date(now - 10_000 - Math.floor(i / 2) * 1000);
    utimesSync(join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), at, at);
  });

  // One reply holds at most 200; the cursor reaches the rest.
  assert.equal((await api({ limit: '1000' })).sessions.length, 200);
  for (const [q, limit] of [['', '200'], ['matching', '200'], ['', '7']]) {
    const { seen, pages, counts } = await browseAll(api, { q, limit });
    assert.deepEqual(seen, ids, `all 501 in order (q=${q}, limit=${limit})`);
    assert.ok([...counts.values()].every((n) => n === 1));
    assert.equal(pages.at(-1).hasMore, false);
  }
  const bad = await api({ cursor: 'junk', limit: '1' });
  assert.deepEqual(bad.sessions.map((s) => s.id), [ids[0]], 'a bad cursor starts at the top');
});

test('/api/sessions paging keeps a session that becomes active ahead of the cursor mid-browse', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/sessions').fn;
  const ids = Array.from({ length: 501 }, (_, i) => `${String(i).padStart(8, '0')}-1111-2222-3333-444444444444`);
  const file = (id) => join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const now = Date.now();
  ids.forEach((id, i) => {
    writeTranscript(appData, id, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `Task ${i}` }]);
    const at = new Date(now - 60_000 - i * 1000);
    utimesSync(file(id), at, at);
  });

  // After the first page of 20, session 35 (not listed yet) is written to and
  // sorts first; after the second, session 5 (listed) is too.
  const touch = (id) => appendFileSync(file(id), JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'more' }) + '\n');
  const { seen, pages } = await browseAll(api, {
    limit: '20',
    between: (n) => {
      if (n === 1) touch(ids[35]);
      if (n === 2) touch(ids[5]);
    },
  });
  assert.equal(pages[1].moved.map((s) => s.id).includes(ids[35]), true, 'the next page reports it');
  assert.equal(seen.length, 501, 'none skipped');
  // Newest first: 5 was written last, then 35.
  assert.deepEqual(seen.slice(0, 2), [ids[5], ids[35]]);
  assert.deepEqual(seen.slice(2), ids.filter((id) => id !== ids[35] && id !== ids[5]));
});

test('/api/sessions continues past 200 sessions written between pages, reporting each once', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/sessions').fn;
  const ids = Array.from({ length: 501 }, (_, i) => `${String(i).padStart(8, '0')}-1111-2222-3333-444444444444`);
  const file = (id) => join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const now = Date.now();
  ids.forEach((id, i) => {
    writeTranscript(appData, id, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `Task ${i}` }]);
    const at = new Date(now - 60_000 - i * 1000);
    utimesSync(file(id), at, at);
  });

  // After the first page of 20, 201 sessions not listed yet (100 to 300) are
  // written to, oldest first.
  const { seen, pages, counts } = await browseAll(api, {
    limit: '20',
    between: (n) => {
      if (n !== 1) return;
      // Read the clock now: creating the files above can take seconds on a
      // slow disk, and these writes come after the first page.
      const wroteAt = Date.now();
      for (let i = 100; i <= 300; i++) {
        const at = new Date(wroteAt + (i - 100) * 10);
        appendFileSync(file(ids[i]), JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'more' }) + '\n');
        utimesSync(file(ids[i]), at, at);
      }
    },
  });
  assert.equal(pages[1].moved.length, 200, 'one reply holds 200 of them');
  assert.equal(pages[1].movedMore, true);
  assert.deepEqual(pages[2].moved.map((s) => s.id), [ids[300]], 'the 201st follows');
  assert.equal(seen.length, 501, 'none skipped');
  assert.ok([...counts.values()].every((n) => n === 1), 'each reported once');
  assert.deepEqual(seen.slice(0, 201), ids.slice(100, 301).reverse());
});

test('/api/sessions pages report which listed sessions still exist and match, for the picker to drop the rest', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/sessions').fn;
  const ids = Array.from({ length: 30 }, (_, i) => `${String(i).padStart(8, '0')}-1111-2222-3333-444444444444`);
  const file = (id) => join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const now = Date.now();
  ids.forEach((id, i) => {
    writeTranscript(appData, id, [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `${i % 2 ? 'Odd' : 'Even'} task ${i}` }]);
    const at = new Date(now - 60_000 - i * 1000);
    utimesSync(file(id), at, at);
  });
  const odd = ids.filter((_, i) => i % 2);
  const first = await api({ q: 'odd', limit: '5' });
  assert.deepEqual(first.sessions.map((s) => s.id), odd.slice(0, 5));
  assert.equal(first.reached, undefined, 'a first page has nothing listed before it');
  const since = first.asOf;
  const cursorAt = (s) => `${s.mtimeMs}:${s.id}`;
  const second = await api({ q: 'odd', limit: '5', cursor: cursorAt(first.sessions.at(-1)), since });
  assert.deepEqual(second.reached, odd.slice(0, 5));

  // One listed match is deleted; another is renamed so it no longer matches.
  rmSync(join(appData, 'brain', odd[1]), { recursive: true, force: true });
  writeTranscript(appData, odd[7], [{ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Even now' }]);
  const third = await api({ q: 'odd', limit: '5', cursor: cursorAt(second.sessions.at(-1)), since });
  assert.deepEqual(third.sessions.map((s) => s.id), odd.slice(10, 15), 'paging carries on where it stood');
  assert.deepEqual(third.reached, odd.slice(0, 10).filter((id) => id !== odd[1] && id !== odd[7]));
  assert.deepEqual(third.moved, [], 'the renamed session is not sent as a match');
});

test('/api/sessions finds an uppercase id from any case, and lists and searches the title of a replaced transcript', async (t) => {
  const { app, appData } = await loadSidecar(t);
  const api = app.apis.get('/api/sessions').fn;
  const UPPER = 'ABCDEF44-1111-2222-3333-444444444444';
  const prompt = (text) => ({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: text });
  writeTranscript(appData, UPPER, [prompt('Original prompt')]);
  writeTranscript(appData, ID, [prompt('Something else')]);
  for (const q of ['ABCDEF44', 'abcdef44', 'AbCdEf']) {
    assert.deepEqual((await api({ q })).sessions.map((s) => s.id), [UPPER], `finds ${q}`);
  }
  assert.equal((await api({ q: 'original' })).sessions[0].title, 'Original prompt');

  // Replaced atomically (a new file renamed over it): a new inode and first prompt.
  const file = join(appData, 'brain', UPPER, '.system_generated', 'logs', 'transcript.jsonl');
  writeFileSync(`${file}.tmp`, JSON.stringify(prompt('Replacement prompt')) + '\n');
  renameSync(`${file}.tmp`, file);
  const listed = (await api({})).sessions.find((s) => s.id === UPPER);
  assert.equal(listed.title, 'Replacement prompt');
  assert.deepEqual((await api({ q: 'replacement' })).sessions.map((s) => s.id), [UPPER]);
  assert.deepEqual((await api({ q: 'original' })).sessions, []);

  // Rewritten in place (same inode), shorter, the same size, and longer,
  // each read again; also after the file has sat untouched long enough for
  // its title to be cached as settled, and with its mtime set back.
  const rewrite = async (text) => {
    const { mtime } = statSync(file);
    writeFileSync(file, JSON.stringify(prompt(text)) + '\n');
    utimesSync(file, mtime, mtime);
    const listed = (await api({})).sessions.find((s) => s.id === UPPER);
    assert.equal(listed.title, text, `listed as ${text}`);
    assert.deepEqual((await api({ q: text.toLowerCase() })).sessions.map((s) => s.id), [UPPER], `found as ${text}`);
  };
  await rewrite('Short');
  await rewrite('Shirt');
  await rewrite('A much longer opening prompt than before');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal((await api({ q: 'longer opening' })).sessions.length, 1, 'cached once settled');
  await rewrite('B much longer opening prompt than before');
  await rewrite('B much longer opening prompt than before, and then some');
  assert.deepEqual((await api({ q: 'a much longer' })).sessions, [], 'no stale title');
});

// The last parser version before delegation counted only delegated execution
// turns: it reported earlier planning turns as executor turns after a planner
// switch, so a panel holding one of its ETags must not be told "unchanged".
const PRE_FIX_PARSER_VERSION = 18;

test('/api/context answers an ETag from the pre-fix parser with the corrected delegation after a restart', async (t) => {
  const saved = { pricing: process.env.AGY_CTX_PRICING_FILE, usage: process.env.AGY_CTX_DISABLE_USAGE };
  t.after(() => {
    for (const [name, value] of [['AGY_CTX_PRICING_FILE', saved.pricing], ['AGY_CTX_DISABLE_USAGE', saved.usage]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const currentVersion = currentParserVersion();
  assert.ok(currentVersion > PRE_FIX_PARSER_VERSION, 'the delegation fix bumped PARSER_VERSION');

  const { app, appData } = await loadSidecar(t, { parserVersion: PRE_FIX_PARSER_VERSION });
  // Built-in prices, and no account usage in the ETag.
  process.env.AGY_CTX_PRICING_FILE = join(appData, 'no-pricing.json');
  process.env.AGY_CTX_DISABLE_USAGE = '1';
  const api = (data) => Promise.resolve(app.apis.get('/api/context').fn(data));

  // Opus plans, the user switches the planner to Neon, Neon delegates one turn to Hydrogen.
  const turn = (i, model, input, extra = {}) => ({
    step_index: i,
    type: 'PLANNER_RESPONSE',
    created_at: `2026-12-03T15:0${i}:00Z`,
    model,
    input_tokens: input,
    cache_read_tokens: 0,
    output_tokens: 0,
    ...extra,
  });
  const user = (i) => ({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' });
  writeTranscript(appData, ID, [
    user(0),
    turn(1, 'claude-opus-4-6', 200_000),
    user(2),
    turn(3, 'gemini-4-neon-high', 10_000, { tool_calls: [{ name: 'exit_plan_mode' }] }),
    turn(4, 'gemini-4-hydrogen-high', 32_000),
    user(5),
    turn(6, 'gemini-4-neon-high', 10_000),
  ]);

  const before = await api({ conversationId: ID });
  assert.match(before.etag, new RegExp(`^v${PRE_FIX_PARSER_VERSION}:`));

  // Update: Antigravity restarts the sidecar on the current parser; the transcript is unchanged.
  const restarted = await loadSidecar(t, { appData });
  const apiAfter = (data) => Promise.resolve(restarted.app.apis.get('/api/context').fn(data));

  const after = await apiAfter({ conversationId: ID, etag: before.etag });
  assert.equal(after.unchanged, undefined, 'the pre-fix ETag is not answered as unchanged');
  assert.equal(after.hasData, true);
  // Same transcript, sidecar state and prices: only the parser version changed the ETag.
  assert.equal(after.etag, before.etag.replace(`v${PRE_FIX_PARSER_VERSION}:`, `v${currentVersion}:`));
  const d = after.cost.delegation;
  assert.equal(d.executorTurns, 1, 'the earlier Opus planning turn is not execution');
  assert.deepEqual(d.executors, ['Gemini 4 Hydrogen']);
  assert.equal(d.orchestrator, 'Orchestrator (Gemini 4 Neon)');
  // 32K new input: $0.04 on Hydrogen vs $0.128 on Neon.
  assert.ok(Math.abs(d.saved - 0.088) < 1e-9, `${d.saved} ≈ 0.088 saved`);

  // The new parser's own ETag is still answered as unchanged.
  assert.deepEqual(await apiAfter({ conversationId: ID, etag: after.etag }), { conversationId: ID, unchanged: true, etag: after.etag });
});

// The last parser version before the cache-drop fix: it counted tokens the new
// request no longer sent as rebilled.
const PRE_CACHE_DROP_FIX_PARSER_VERSION = 21;

test('after an update restarts the sidecar, a poll with the pre-fix ETag gets the corrected cache-drop loss', async (t) => {
  // The parser before PR #57 counted the whole previous context (100K) as
  // rebilled on a shrink. An open pane keeps polling with that parser's ETag,
  // so the fixed parser must answer it with a full snapshot.
  assert.ok(currentParserVersion() > PRE_CACHE_DROP_FIX_PARSER_VERSION, 'the cache-drop fix bumped PARSER_VERSION');
  const { app, appData } = await loadSidecar(t, { parserVersion: PRE_CACHE_DROP_FIX_PARSER_VERSION });
  const api = app.apis.get('/api/context').fn;
  const planner = (step, sec, extra) => ({
    step_index: step,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: new Date(Date.parse('2026-12-04T10:00:00Z') + sec * 1000).toISOString(),
    model: 'gemini-4-hydrogen-high',
    output_tokens: 100,
    ...extra,
  });
  writeTranscript(appData, ID, [
    planner(0, 0, { input_tokens: 1_000, cache_read_tokens: 99_000 }),
    { step_index: 1, type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T10:01:00Z', content: 'x' },
    planner(2, 62, { input_tokens: 71_000, cache_read_tokens: 0 }),
  ]);

  const old = await api({ conversationId: ID });
  assert.match(old.etag, new RegExp(`^v${PRE_CACHE_DROP_FIX_PARSER_VERSION}:`));
  assert.deepEqual(await api({ conversationId: ID, etag: old.etag }), { conversationId: ID, unchanged: true, etag: old.etag });

  // Update: the sidecar restarts on the fixed parser.
  const fixedApi = (await loadSidecar(t, { appData })).app.apis.get('/api/context').fn;

  const poll = await fixedApi({ conversationId: ID, etag: old.etag });
  assert.notEqual(poll.unchanged, true, 'the pre-fix ETag must not be answered as unchanged');
  assert.notEqual(poll.etag, old.etag);
  assert.equal(poll.turns[1].compacted, false);
  assert.equal(poll.cache.busts.wastedTokens, 71_000);
  assert.deepEqual(await fixedApi({ conversationId: ID, etag: poll.etag }), { conversationId: ID, unchanged: true, etag: poll.etag });
});

test('/api/beta-config reads and saves the shared beta config file', async (t) => {
  const { app } = await loadSidecar(t);
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-beta-'));
  const saved = process.env.AGY_CTX_BETA_CONFIG;
  t.after(() => {
    if (saved === undefined) delete process.env.AGY_CTX_BETA_CONFIG;
    else process.env.AGY_CTX_BETA_CONFIG = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'beta.json');
  process.env.AGY_CTX_BETA_CONFIG = file;
  const get = app.apis.get('/api/beta-config').fn;
  const post = app.posts.get('/api/beta-config').fn;
  assert.equal(Object.values(get({})).filter(Boolean).length, 0, 'all off by default');
  const next = post({ runawayOutputAlert: true, conversationId: 'ignored' });
  assert.equal(next.runawayOutputAlert, true);
  assert.equal(next.conversationId, undefined);
  assert.equal(JSON.parse(readFileSync(file, 'utf-8')).runawayOutputAlert, true);
  assert.deepEqual(get({}), next);
});
