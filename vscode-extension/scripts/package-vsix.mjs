import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const extDir = dirname(__dirname);
const repoDir = dirname(extDir);

const pkg = JSON.parse(readFileSync(join(extDir, 'package.json'), 'utf-8'));
const vsixName = `${pkg.name}-${pkg.version}.vsix`;
// `--out-dir <dir>` writes the package elsewhere (tests use a temp dir so
// they never leave a .vsix in the working tree).
const outDirArg = process.argv.indexOf('--out-dir');
const outDir = outDirArg >= 0 && process.argv[outDirArg + 1] ? process.argv[outDirArg + 1] : extDir;
const outPath = join(outDir, vsixName);

function escXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || '';

const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".cjs" ContentType="application/javascript" />
  <Default Extension=".mjs" ContentType="application/javascript" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".html" ContentType="text/html" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".txt" ContentType="text/plain" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
`;

const vsixManifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escXml(pkg.name)}" Version="${escXml(pkg.version)}" Publisher="${escXml(pkg.publisher)}" />
    <DisplayName>${escXml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${escXml(pkg.description)}</Description>
    <Tags>${escXml((pkg.keywords || []).join(','))}</Tags>
    <Categories>${escXml((pkg.categories || []).join(','))}</Categories>
    <GalleryFlags>${pkg.preview ? 'Public Preview' : 'Public'}</GalleryFlags>
    <License>extension/LICENSE.txt</License>
    ${pkg.icon ? `<Icon>extension/${escXml(pkg.icon)}</Icon>
    ` : ''}<Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escXml(pkg.engines?.vscode || '^1.85.0')}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace" />
${repoUrl ? `      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${escXml(repoUrl)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${escXml(repoUrl)}" />
` : ''}${pkg.homepage ? `      <Property Id="Microsoft.VisualStudio.Services.Links.Learn" Value="${escXml(pkg.homepage)}" />
` : ''}${pkg.bugs?.url ? `      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="${escXml(pkg.bugs.url)}" />
` : ''}${pkg.galleryBanner?.color ? `      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="${escXml(pkg.galleryBanner.color)}" />
` : ''}${pkg.galleryBanner?.theme ? `      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="${escXml(pkg.galleryBanner.theme)}" />
` : ''}    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
${pkg.icon ? `    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${escXml(pkg.icon)}" Addressable="true" />
` : ''}  </Assets>
</PackageManifest>
`;

// Files under vscode-extension/ that ship, as POSIX paths relative to it.
// Skips build scripts, hidden files/folders (tool caches), and built packages.
export function listPackageFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const abs = join(dir, ent.name);
      const rel = relative(rootDir, abs).split(sep).join('/');
      if (rel === 'scripts' || rel.endsWith('.vsix')) continue;
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) out.push(rel);
    }
  };
  walk(rootDir);
  return out.sort();
}

// Minimal zip writer (no external `zip`, so it also runs on Windows). Entries
// carry no extra fields and no directory records, which Open VSX requires, and
// a fixed timestamp so the same inputs always produce the same package.
export function buildZip(entries) {
  const DOS_TIME = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
  const FLAG_UTF8 = 0x0800;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = deflateRawSync(data, { level: 9 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

function isMain() {
  if (!process.argv[1]) return false;
  const norm = (p) => realpathSync(p).toLowerCase();
  try {
    return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  execFileSync(process.execPath, [join(__dirname, 'sync-shared.mjs')], { stdio: 'inherit' });
  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml) },
    { name: 'extension.vsixmanifest', data: Buffer.from(vsixManifest) },
    ...listPackageFiles(extDir).map((rel) => ({
      name: `extension/${rel}`,
      data: readFileSync(join(extDir, ...rel.split('/'))),
    })),
    { name: 'extension/LICENSE.txt', data: readFileSync(join(repoDir, 'LICENSE')) },
  ];
  rmSync(outPath, { force: true });
  writeFileSync(outPath, buildZip(entries));
  console.log(`Packaged ${outPath}`);
}
