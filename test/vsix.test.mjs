import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

// Builds the real .vsix and checks the things Open VSX and the VS Code
// Marketplace have rejected before: zip extra fields, hidden files, and
// manifest assets that are missing or have no content type.

const repoDir = dirname(dirname(fileURLToPath(import.meta.url)));
const extDir = join(repoDir, 'vscode-extension');

function readZip(buf) {
  // End of central directory record: last 22+ bytes, signature 0x06054b50.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.notEqual(eocd, -1, 'zip end-of-central-directory record not found');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'bad central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);

    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    entries.push({
      name,
      centralExtraLen: extraLen,
      localExtraLen,
      read: () => (method === 8 ? inflateRawSync(raw) : Buffer.from(raw)).toString('utf8'),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test('packaged .vsix meets Open VSX and VS Code Marketplace requirements', () => {
  execFileSync(process.execPath, [join(extDir, 'scripts', 'package-vsix.mjs')], { stdio: 'pipe' });
  const pkg = JSON.parse(readFileSync(join(extDir, 'package.json'), 'utf8'));
  const entries = readZip(readFileSync(join(extDir, `${pkg.name}-${pkg.version}.vsix`)));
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

  // Identity matches package.json.
  assert.match(xml, new RegExp(`Id="${pkg.name}" Version="${pkg.version.replace(/\./g, '\\.')}" Publisher="${pkg.publisher}"`));
  assert.ok(byName.has(`extension/${pkg.main.replace(/^\.\//, '')}`), 'main entry point missing');
});
