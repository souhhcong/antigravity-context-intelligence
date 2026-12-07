import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

export const repoDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const extDir = join(repoDir, 'vscode-extension');

/**
 * Read a zip archive without external tools. Each entry exposes its raw header
 * fields plus `data()`, which inflates it and verifies the CRC.
 */
export function readZip(buf) {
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
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, `bad local header for ${name}`);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    const data = () => {
      const out = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
      assert.equal(crc32(out), crc, `CRC mismatch for ${name}`);
      return out;
    };
    entries.push({
      name,
      flags,
      method,
      centralExtraLen: extraLen,
      localExtraLen,
      data,
      read: () => data().toString('utf8'),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

let cachedVsix = null;

/** Build the real .vsix with the packaging script and return its path and package.json. */
export function buildVsix() {
  if (cachedVsix) return cachedVsix;
  const outDir = mkdtempSync(join(tmpdir(), 'agy-vsix-'));
  process.once('exit', () => rmSync(outDir, { recursive: true, force: true }));
  execFileSync(process.execPath, [join(extDir, 'scripts', 'package-vsix.mjs'), '--out-dir', outDir], { stdio: 'pipe' });
  const pkg = JSON.parse(readFileSync(join(extDir, 'package.json'), 'utf8'));
  cachedVsix = { pkg, vsixPath: join(outDir, `${pkg.name}-${pkg.version}.vsix`) };
  return cachedVsix;
}

/** Unpack a .vsix the way VS Code installs it: the `extension/` folder becomes the install dir. */
export function installVsix(vsixPath, installDir) {
  for (const e of readZip(readFileSync(vsixPath))) {
    if (!e.name.startsWith('extension/')) continue;
    const dest = join(installDir, ...e.name.slice('extension/'.length).split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, e.data());
  }
}
