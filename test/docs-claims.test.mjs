// Pins the factual claims in README.md, docs/MANUAL.md and vscode-extension/README.md
// to the code, so prose that drifts from the implementation fails CI instead of
// silently misleading users (and agents) who read it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPACTION_ROI_WINDOW } from '../sidecars/context_monitor/parser/trackers.mjs';
import { BETA_FLAGS, BETA_HOOK_FLAGS, betaConfigPath } from '../sidecars/context_monitor/parser/beta.mjs';
import { HEAVY_SUBAGENT_START, LONG_SUBAGENT_TURNS } from '../sidecars/context_monitor/parser/subagents.mjs';
import {
  HEAVY_CONTEXT_TOKENS,
  HEAVY_GROWTH_PER_TURN,
  NUDGE_PREFIX,
  QUOTA_PRESSURE_REMAINING,
  RUNAWAY_OUTPUT_TOKENS,
  parseTuiSlashCommand,
} from '../hooks/context-hooks.mjs';
import { PLUGIN_NAME, REPO_URL } from '../sidecars/context_monitor/updates.mjs';
import { LEGACY_PLUGIN_NAME } from '../sidecars/context_monitor/migrate.mjs';
import { uiScripts } from './helpers/dom.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(repo, p), 'utf8');
// The parser's entry point and every module under parser/.
const PARSER_FILES = ['sidecars/context_monitor/parser.mjs', ...readdirSync(join(repo, 'sidecars/context_monitor/parser')).map((f) => `sidecars/context_monitor/parser/${f}`)];
const json = (p) => JSON.parse(read(p));
const DOCS = ['README.md', 'docs/MANUAL.md', 'vscode-extension/README.md'];
const readme = read('README.md');
const manual = read('docs/MANUAL.md');
const extReadme = read('vscode-extension/README.md');
// The pane's scripts, joined (index.html loads them in this order).
const uiJs = uiScripts().map(({ code }) => code).join('\n');
const extPkg = json('vscode-extension/package.json');

const headingSlugs = (markdown) => {
  const counts = new Map();
  const slugs = new Set();
  for (const [, raw] of markdown.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = raw
      .trim()
      .toLowerCase()
      .replace(/`([^`]*)`/g, '$1')
      .replace(/[^\p{L}\p{N} -]/gu, '')
      .replace(/ /g, '-');
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    slugs.add(n ? `${base}-${n}` : base);
  }
  return slugs;
};

const tok = (s) => {
  const m = /^(\d+(?:\.\d+)?)([KM])$/.exec(s);
  assert.ok(m, `not a token size: ${s}`);
  return Number(m[1]) * (m[2] === 'M' ? 1_000_000 : 1_000);
};
const arrayConst = (name) => {
  const m = new RegExp(`const ${name} = (?:new Set\\()?\\[([^\\]]*)\\]`).exec(uiJs);
  assert.ok(m, `no ui/ script declares ${name} any more`);
  return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '').replace(/_/g, '')).filter(Boolean);
};

test('repo paths and anchors referenced in docs exist', () => {
  for (const file of DOCS) {
    const base = dirname(join(repo, file));
    const text = read(file);
    const refs = new Set();
    for (const [, href] of text.matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      const [relPath, anchor] = href.split('#');
      const target = relPath ? join(base, relPath) : join(repo, file);
      refs.add(target);
      if (anchor && target.endsWith('.md')) {
        assert.ok(existsSync(target), `${file} references missing path ${relative(repo, target)}`);
        assert.ok(headingSlugs(readFileSync(target, 'utf8')).has(anchor), `${file} references missing anchor #${anchor} in ${relative(repo, target)}`);
      }
    }
    for (const [, p] of text.matchAll(/`((?:\.github|cli|docs|sidecars|skills|bench|hooks|vscode-extension|assets|test)\/[^`*\s]+)`/g)) refs.add(join(repo, p));
    for (const [, p] of text.matchAll(/`(hooks\.json|plugin\.json)`/g)) refs.add(join(repo, p));
    for (const [, p] of text.matchAll(/node ((?:cli|vscode-extension|sidecars)\/\S+\.m?js)/g)) refs.add(join(repo, p));
    assert.ok(refs.size > 0, `${file}: found no path references; did the extraction break?`);
    for (const p of refs) assert.ok(existsSync(p), `${file} references missing path ${relative(repo, p)}`);
  }
});

test('settings and commands named in the extension README are contributed by package.json', () => {
  const props = Object.keys(extPkg.contributes.configuration.properties);
  const mentioned = new Set([...extReadme.matchAll(/antigravityContextMonitor\.\w+/g)].map((m) => m[0]));
  assert.ok(mentioned.size > 0);
  for (const key of mentioned) assert.ok(props.includes(key), `README mentions unknown setting ${key}`);

  const select = extPkg.contributes.commands.find((c) => c.command === 'antigravityContextMonitor.selectSession');
  const titleKey = /^%(.+)%$/.exec(select.title)?.[1];
  const title = titleKey ? json('vscode-extension/package.nls.json')[titleKey] : select.title;
  assert.ok(title, `missing English label for ${select.title}`);
  assert.ok(extReadme.includes(`**${title}** (\`${select.icon}\`)`), 'session switcher title/icon drifted');
  assert.ok(readme.includes(`**${extPkg.displayName}**`), 'root README search name != extension displayName');
  assert.ok(extReadme.includes(`# ${extPkg.displayName}`));
  const id = `${extPkg.publisher}.${extPkg.name}`;
  for (const text of [readme, extReadme]) {
    for (const [, used] of text.matchAll(/--install-extension (\w[\w-]*\.[\w-]+)(?=\s)/g)) assert.equal(used, id);
  }
});

test('release versions agree across manifests', () => {
  const versions = {
    'plugin.json': json('plugin.json').version,
    'vscode-extension/package.json': extPkg.version,
    'sidecars/context_monitor/package.json': json('sidecars/context_monitor/package.json').version,
  };
  assert.equal(new Set(Object.values(versions)).size, 1, `versions drifted: ${JSON.stringify(versions)}`);
});

test('install paths and slash commands in docs use the plugin id agy installs under', () => {
  // agy installs to plugins/<plugin.json name> and namespaces skills as /<name>:<skill>,
  // whatever the repository is called, so docs and the updater must agree with it.
  const id = json('plugin.json').name;
  assert.equal(PLUGIN_NAME, id, 'updates.mjs PLUGIN_NAME drifted from plugin.json name');
  assert.equal(json('plugin.json').repository, REPO_URL);
  assert.ok(readme.includes(`agy plugin install ${REPO_URL}`), 'README install URL drifted from REPO_URL');
  let paths = 0;
  let commands = 0;
  for (const file of [...DOCS, 'skills/context-intelligence/SKILL.md', 'skills/tui/SKILL.md']) {
    const text = read(file);
    for (const [, dir] of text.matchAll(/~\/\.gemini\/config\/plugins\/([\w.-]+)\//g)) {
      paths++;
      assert.equal(dir, id, `${file} names install folder ${dir}`);
    }
    for (const [, ns] of text.matchAll(/(?<![\w/])\/([\w.-]+):tui\b/g)) {
      commands++;
      // The manual's migration note names the old command it replaces.
      if (file === 'docs/MANUAL.md' && ns === LEGACY_PLUGIN_NAME) continue;
      assert.equal(ns, id, `${file} names slash command /${ns}:tui`);
    }
  }
  assert.ok(paths > 0 && commands > 0, 'found no install paths or /<id>:tui commands; did the extraction break?');
  assert.equal(parseTuiSlashCommand(`/${id}:tui`).matched, true, 'PreInvocation hook does not intercept /<id>:tui');
  assert.equal(parseTuiSlashCommand(`/${LEGACY_PLUGIN_NAME}:tui`).matched, true, 'the old command stopped working');
  assert.ok(manual.includes(`agy plugin uninstall ${LEGACY_PLUGIN_NAME}`), 'the manual no longer explains the move from the old id');
  // An old copy's Update checks the version in its own folder, which an install
  // under the new id never changes. The manual must quote what released
  // v1.3.2-v1.4.1 updaters then say (fixed text: those builds can't change).
  assert.ok(
    manual.includes('`agy finished, but the installed version is still v<old version>. Try again.`'),
    'the manual must say what the old Update button reports across the rename',
  );
});

test('"zero npm dependencies": no manifest declares any, and code imports only node: builtins or host APIs', () => {
  for (const p of ['vscode-extension/package.json', 'sidecars/context_monitor/package.json']) {
    const pkg = json(p);
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      assert.deepEqual(Object.keys(pkg[field] ?? {}), [], `${p} declares ${field}`);
    }
  }
  const HOST_APIS = new Set(['sidecar_sdk', 'vscode']);
  const walk = (dir) =>
    readdirSync(join(repo, dir)).flatMap((n) => {
      const p = join(dir, n);
      if (n === 'node_modules') return [];
      return statSync(join(repo, p)).isDirectory() ? walk(p) : /\.(m?js|cjs)$/.test(n) ? [p] : [];
    });
  for (const file of [...walk('cli'), ...walk('sidecars'), ...walk('skills'), ...walk('bench'), ...walk('hooks'), ...walk('vscode-extension')]) {
    const src = read(file);
    const specs = [
      ...src.matchAll(/^\s*import\s[^'"]*?from\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g),
      ...src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((m) => m[1]);
    for (const s of specs) {
      const ok = s.startsWith('node:') || s.startsWith('.') || HOST_APIS.has(s);
      assert.ok(ok, `${file} imports non-builtin package "${s}" (README promises zero npm dependencies)`);
    }
  }
});

test('"zero outbound network requests": parser, sidecar and extension host load no network modules', () => {
  const files = [
    'cli/shared.mjs',
    'cli/statusline.mjs',
    'cli/tui.mjs',
    'cli/launch-tui.mjs',
    ...PARSER_FILES,
    'sidecars/context_monitor/main.mjs',
    'skills/context-intelligence/scripts/inspect.mjs',
    'bench/run-bench.mjs',
    'hooks/context-hooks.mjs',
    'vscode-extension/extension.cjs',
  ];
  const NET = /['"]node:(?:https?|http2|net|tls|dgram|dns)['"]|\bglobalThis\.fetch\b|\bnew WebSocket\b|\bXMLHttpRequest\b/;
  for (const f of files) assert.doesNotMatch(read(f), NET, `${f} reaches for the network`);
  // The webview's only fetch() is served by the extension host over postMessage.
  for (const f of PARSER_FILES) assert.doesNotMatch(read(f), /(?<![.\w])fetch\(/, f);
});

test('the opt-in update check is the one network request, and the manual says how it works', () => {
  const sidecarDir = 'sidecars/context_monitor';
  const NET = /(?<![.\w])fetch\(|\bglobalThis\.fetch\b|['"]node:(?:https?|http2|net|tls|dgram|dns)['"]/;
  const netFiles = [...readdirSync(join(repo, sidecarDir)), ...readdirSync(join(repo, sidecarDir, 'parser')).map((f) => `parser/${f}`)]
    .filter((f) => /\.m?js$/.test(f))
    .filter((f) => NET.test(read(`${sidecarDir}/${f}`)));
  assert.deepEqual(netFiles, ['updates.mjs'], 'only updates.mjs may reach the network');
  const updates = read(`${sidecarDir}/updates.mjs`);
  const section = /### Updating\r?\n([\s\S]*?)\r?\n## /.exec(manual)?.[1] || '';
  assert.match(updates, /LATEST_RELEASE_API = 'https:\/\/api\.github\.com\/repos\/[^']+\/releases\/latest'/);
  // On by default; unchecking stores '0' and the pane stops asking the sidecar.
  assert.match(uiJs, /storageGet\(UPDATE_CHECK_KEY\) !== '0'/);
  assert.ok(section.includes('on by default') && section.includes('Uncheck it'), 'manual says the check is on by default');
  assert.match(uiJs, /if \(!updatesSupported \|\| !updateCheckOn\(\)\) return null;/);

  const hours = Number(/CHECK_TTL_MS = (\d+) \* 3_600_000/.exec(updates)?.[1]);
  const app = Number(/UPDATE_RECHECK_MS = (\d+) \* 3_600_000/.exec(uiJs)?.[1]);
  assert.equal(app, hours, 'pane re-check interval matches the sidecar cache');
  assert.ok(section.includes(`every ${hours} hours`), 'manual states the check interval');
  assert.ok(section.includes('**Check for updates**') && read(`${sidecarDir}/index.html`).includes('>Check for updates<'));
  assert.ok(updates.includes("['plugin', 'install', releaseInstallUrl(") && section.includes('re-runs `agy plugin install`'));
  assert.ok(section.includes('`git pull`') && updates.includes('git pull'));
  // Versions before the updater can't learn about it; the manual tells them to reinstall once.
  const firstUpdaterBelow = /\*\*On v(\d+\.\d+\.\d+) or earlier\?\*\* Those versions have no update check/.exec(section)?.[1];
  assert.ok(firstUpdaterBelow, 'manual has the one-time manual update note');
  assert.ok(section.includes('running the install command above again'));
  assert.ok(readme.includes(`plugin install ${/REPO_URL = '([^']+)'/.exec(updates)[1]}`), 'README install command matches REPO_URL');
});

test('category list in the manual matches the UI', () => {
  const m = /across ((?:\*\*[^*]+\*\*[^*]*?)+)with linked/.exec(manual);
  assert.ok(m, 'category sentence not found in manual');
  const named = [...m[1].matchAll(/\*\*([^*]+)\*\*/g)].map((x) => x[1]).sort();
  const ui = [...uiJs.matchAll(/cat: '\w+', label: '([^']+)'/g)].map((x) => x[1]);
  assert.deepEqual(named, [...ui, 'Free space'].sort());
  assert.match(extReadme, new RegExp(`\\b${ui.length}-category breakdown`));
});

test('context ceiling and Compact alert presets in the manual match the pane', () => {
  const ceilings = /fixed ceilings \(([^)]*)\)/.exec(manual)[1].match(/`([^`]+)`/g).map((s) => tok(s.slice(1, -1)));
  assert.deepEqual(ceilings, arrayConst('LIMIT_PRESETS').map(Number));

  const presets = arrayConst('COMPACT_PRESETS');
  const tokens = presets.filter((p) => /^\d+$/.test(p)).map(Number);
  const pcts = presets.filter((p) => p.startsWith('pct:')).map((p) => Number(p.slice(4)));
  const [, tLo, tHi, pLo, pHi] = /token \(`(\w+)`–`(\w+)`\) or percentage \(`(\d+)%`–`(\d+)%`\)/.exec(manual);
  assert.equal(tok(tLo), Math.min(...tokens));
  assert.equal(tok(tHi), Math.max(...tokens));
  assert.equal(Number(pLo), Math.min(...pcts));
  assert.equal(Number(pHi), Math.max(...pcts));
});

test('numeric thresholds quoted in the manual match parser constants', () => {
  assert.match(manual, new RegExp(`in the ${COMPACTION_ROI_WINDOW} turns after compacting`));
  assert.match(manual, new RegExp(`inherited context of ${HEAVY_SUBAGENT_START / 1000}K\\+ or run ${LONG_SUBAGENT_TURNS}\\+ turns`));
  const parser = PARSER_FILES.map(read).join('\n');
  const maxSub = /const MAX_SUBAGENTS = (\d+);/.exec(parser)?.[1];
  assert.ok(maxSub && manual.includes(`Rollups past ${maxSub} children`));
  const cap = /const MAX_TARGET_SHARE = ([\d.]+);/.exec(parser)?.[1];
  assert.ok(cap && manual.includes(`capped at ${Math.round(Number(cap) * 100)}% of the window`));
});

test('the manual Beta table matches the flags, UI labels, hook events and thresholds', () => {
  const section = /## Beta Features \(opt-in\)([\s\S]*?)\n## /.exec(manual)?.[1];
  assert.ok(section, 'Beta section not found in manual');
  const rows = [...section.matchAll(/^\| ([^|]+?) \| `(\w+)` \| (.+?) \| (.+?) \|$/gm)].map((m) => ({
    label: m[1],
    flag: m[2],
    hook: m[3],
    what: m[4],
  }));
  assert.deepEqual(rows.map((r) => r.flag), [...BETA_FLAGS]);
  assert.match(section, new RegExp(`All ${['zero', 'one', 'two', 'three', 'four', 'five', 'six'][BETA_FLAGS.length]} are \\*\\*off by default`));

  // Labels are the checkbox labels in the side pane, in the same order.
  const html = read('sidecars/context_monitor/index.html');
  const ui = [...html.matchAll(/data-flag="(\w+)">\s*<span class="beta-name">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(ui, rows.map((r) => [r.flag, r.label]));
  assert.match(html, new RegExp(`id="beta-meta"[^>]*>0/${BETA_FLAGS.length}<`));
  assert.ok(/id="tabbtn-settings"[^>]*>Settings</.test(html), 'Settings has its own tab');
  assert.ok(/<span class="sec-title">Beta<\/span><span id="beta-meta"/.test(html), 'Beta is a group under Settings');
  assert.ok(section.includes('**Settings → Beta**'), 'manual points to Settings → Beta');

  for (const r of rows) {
    const event = Object.entries(BETA_HOOK_FLAGS).find(([, flags]) => flags.includes(r.flag))?.[0];
    if (event) assert.ok(r.hook.startsWith(`\`${event}\``), `${r.flag} runs on ${event}`);
    else assert.equal(r.hook, '—');
  }
  const hooks = JSON.parse(read('hooks.json'));
  const spec = Object.values(hooks)[0];
  const matcher = spec.PreToolUse[0].matcher;
  assert.ok(rows.find((r) => r.flag === 'duplicateReadGuard').hook.includes(`(\`${matcher.replace('|', '\\|')}\`)`));

  const what = Object.fromEntries(rows.map((r) => [r.flag, r.what]));
  assert.match(what.runawayOutputAlert, new RegExp(`${RUNAWAY_OUTPUT_TOKENS / 1000}K\\+ tokens`));
  assert.match(what.heavyContextSubagentNudge, new RegExp(`${HEAVY_CONTEXT_TOKENS / 1000}K\\+ context growing ${HEAVY_GROWTH_PER_TURN / 1000}K\\+ per turn`));
  assert.match(what.quotaPressureNudge, new RegExp(`${Math.round(QUOTA_PRESSURE_REMAINING * 100)}% or less`));
  assert.ok(section.includes(`\`${NUDGE_PREFIX}\``));

  // The tooltips quote the same thresholds.
  assert.ok(html.includes(`adds ${RUNAWAY_OUTPUT_TOKENS / 1000}K+ tokens`));
  assert.ok(html.includes(`context is ${HEAVY_CONTEXT_TOKENS / 1000}K+`));
  assert.ok(html.includes(`${Math.round(QUOTA_PRESSURE_REMAINING * 100)}% or less`));

  // Config location and override.
  assert.equal(betaConfigPath({ env: {}, home: '~' }).replace(/\\/g, '/'), '~/.gemini/context-monitor-beta.json');
  assert.ok(section.includes('`~/.gemini/context-monitor-beta.json`') && section.includes('`AGY_CTX_BETA_CONFIG`'));
});
