import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const extDir = dirname(__dirname);
const repoDir = dirname(extDir);

execFileSync(process.execPath, [join(__dirname, 'sync-shared.mjs')], { stdio: 'inherit' });

const pkg = JSON.parse(readFileSync(join(extDir, 'package.json'), 'utf-8'));
const vsixName = `${pkg.name}-${pkg.version}.vsix`;
const outPath = join(extDir, vsixName);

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

const stageDir = mkdtempSync(join(tmpdir(), 'agy-vsix-'));
try {
  const extStage = join(stageDir, 'extension');
  cpSync(extDir, extStage, {
    recursive: true,
    filter: (src) => {
      if (src === outPath || src.endsWith('.vsix')) return false;
      const rel = src.slice(extDir.length);
      if (rel === '/scripts' || rel.startsWith('/scripts/')) return false;
      if (rel.split('/').some((part) => part.startsWith('.'))) return false;
      return true;
    },
  });
  cpSync(join(repoDir, 'LICENSE'), join(extStage, 'LICENSE.txt'));

  writeFileSync(join(stageDir, '[Content_Types].xml'), contentTypesXml);
  writeFileSync(join(stageDir, 'extension.vsixmanifest'), vsixManifest);

  rmSync(outPath, { force: true });
  execFileSync('zip', ['-rqXD', outPath, '[Content_Types].xml', 'extension.vsixmanifest', 'extension'], {
    cwd: stageDir,
    stdio: 'inherit',
  });
  console.log(`Packaged ${outPath}`);
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}
