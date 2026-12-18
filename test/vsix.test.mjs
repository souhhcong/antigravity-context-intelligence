import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { buildVsix, readZip, repoDir } from './helpers/zip.mjs';

// Builds the real .vsix and checks the things Open VSX and the VS Code
// Marketplace have rejected before: zip extra fields, hidden files, and
// manifest assets that are missing or have no content type.

test('packaged .vsix meets Open VSX and VS Code Marketplace requirements', () => {
  const { pkg, vsixPath } = buildVsix();
  const entries = readZip(readFileSync(vsixPath));
  const byName = new Map(entries.map((e) => [e.name, e]));

  // Open VSX: "zip entries with potentially harmful extra fields".
  for (const e of entries) {
    assert.equal(e.centralExtraLen, 0, `${e.name} has a central-directory extra field`);
    assert.equal(e.localExtraLen, 0, `${e.name} has a local extra field`);
  }

  // No directory entries, hidden files, or build-only files.
  for (const e of entries) {
    assert.ok(!e.name.endsWith('/'), `directory entry ${e.name}`);
    assert.ok(!e.name.split('/').some((part) => part.startsWith('.')), `hidden file ${e.name}`);
    assert.ok(!e.name.startsWith('extension/scripts/'), `build script ${e.name}`);
    assert.ok(!e.name.endsWith('.vsix'), `nested package ${e.name}`);
  }

  // Every file needs a content type, or the Marketplace treats it as missing.
  const types = byName.get('[Content_Types].xml');
  assert.ok(types, '[Content_Types].xml missing');
  const typed = new Set([...types.read().matchAll(/Extension="\.?([^"]*)"/g)].map((m) => m[1]));
  for (const e of entries) {
    if (e.name === '[Content_Types].xml') continue;
    const ext = extname(e.name).slice(1);
    assert.ok(ext && typed.has(ext), `${e.name} has no content type`);
  }

  // Every path the manifest points to must be in the package.
  const manifest = byName.get('extension.vsixmanifest');
  assert.ok(manifest, 'extension.vsixmanifest missing');
  const xml = manifest.read();
  const refs = [
    ...[...xml.matchAll(/Path="([^"]+)"/g)].map((m) => m[1]),
    ...[...xml.matchAll(/<(?:Icon|License)>([^<]+)</g)].map((m) => m[1]),
  ];
  assert.ok(refs.includes('extension/package.json'), 'manifest asset missing');
  for (const ref of refs) {
    assert.ok(byName.has(ref), `manifest references ${ref}, which is not in the package`);
  }

  // Without GalleryFlags=Public the VS Code Marketplace lists the extension as private.
  assert.match(xml, /<GalleryFlags>Public( Preview)?<\/GalleryFlags>/, 'manifest marks the extension Public');

  // Identity matches package.json.
  assert.match(xml, new RegExp(`Id="${pkg.name}" Version="${pkg.version.replace(/\./g, '\\.')}" Publisher="${pkg.publisher}"`));
  assert.ok(byName.has(`extension/${pkg.main.replace(/^\.\//, '')}`), 'main entry point missing');

  // Every manifest placeholder ships with both an English fallback and a Vietnamese label.
  const locales = {};
  for (const [locale, name] of [['en', 'package.nls.json'], ['vi', 'package.nls.vi.json']]) {
    const entry = byName.get(`extension/${name}`);
    assert.ok(entry, `${name} missing from .vsix`);
    locales[locale] = JSON.parse(entry.read());
  }
  const packedManifest = JSON.parse(byName.get('extension/package.json').read());
  const keys = [];
  function collect(value) {
    if (typeof value === 'string') {
      const match = value.match(/^%([\w.]+)%$/);
      if (match) keys.push(match[1]);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(collect);
    }
  }
  collect(packedManifest.contributes);
  assert.ok(keys.length > 0, 'no localized contribution labels found');
  for (const locale of ['en', 'vi']) {
    assert.deepEqual(Object.keys(locales[locale]).sort(), [...new Set(keys)].sort());
    for (const key of keys) assert.ok(locales[locale][key]?.trim(), `${locale}: missing label ${key}`);
  }
  assert.equal(locales.en['view.name'], 'Context');
  assert.equal(locales.vi['view.name'], 'Ngữ cảnh');

  // These are copyable code samples and field names, not translated prose.
  const pricingLiterals = (locale) =>
    Array.from(locales[locale]['config.modelPricing'].matchAll(/`([^`]+)`/g), ([, literal]) => literal).sort();
  const englishPricingLiterals = pricingLiterals('en');
  const pricingExample = englishPricingLiterals.find((literal) => literal.startsWith('{'));
  assert.ok(pricingExample, 'English model pricing needs a JSON example');
  assert.doesNotThrow(() => JSON.parse(pricingExample), 'model pricing example needs valid JSON');
  assert.deepEqual(pricingLiterals('vi'), englishPricingLiterals, 'Vietnamese model pricing code literals drifted');

  // Synced sidecar/asset copies inside the .vsix match their source files byte-for-byte.
  for (const [src, entryName] of [
    ['sidecars/context_monitor/parser.mjs', 'extension/shared/parser.mjs'],
    ...readdirSync(join(repoDir, 'sidecars', 'context_monitor', 'parser')).map((f) => [`sidecars/context_monitor/parser/${f}`, `extension/shared/parser/${f}`]),
    ['sidecars/context_monitor/index.html', 'extension/media/index.html'],
    ['sidecars/context_monitor/styles.css', 'extension/media/styles.css'],
    ...readdirSync(join(repoDir, 'sidecars', 'context_monitor', 'ui')).map((f) => [`sidecars/context_monitor/ui/${f}`, `extension/media/ui/${f}`]),
    ['assets/logo.svg', 'extension/media/logo.svg'],
  ]) {
    const entry = byName.get(entryName);
    assert.ok(entry, `${entryName} missing from .vsix`);
    assert.ok(entry.data().equals(readFileSync(join(repoDir, src))), `${entryName} in .vsix drifted from ${src}`);
  }
});
