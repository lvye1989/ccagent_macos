import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { build, Platform, Arch } from 'electron-builder';
import { releasePolicy, signedManifest } from './release-policy.mjs';
import { createRequire } from 'node:module';
const { verifierEnvironment } = createRequire(import.meta.url)('../desktop/updates.cjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'output', 'desktop');
const stage = path.join(output, 'app'), backend = path.join(output, 'backend'), cache = path.join(output, 'cache'), assets = path.join(output, 'assets');
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const nodeVersion = '24.22.2';
const nodeSha256 = 'ca1bff5d8ead13c9f2ea404a176db46bd430704d5b5113734049fa365e7799e2';
const policy = await releasePolicy(process.argv.slice(2), process.env);
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('This release script builds Windows x64 on Windows x64.');
// Never accept a development-shell TLS bypass in downloaded release assets.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
process.env.NODE_USE_SYSTEM_CA = '1';
if (policy.development) {
  delete process.env.CSC_LINK; delete process.env.WIN_CSC_LINK;
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
}
// Detect a running development payload before removing either staging directory.
try { const handle = await fs.open(path.join(backend, 'runtime', 'node.exe'), 'r+'); await handle.close(); }
catch (error) { if (error.code !== 'ENOENT') throw new Error('内置 Node 文件正在使用或无法更新。请先退出使用 output/desktop/backend 的测试应用，再重新打包；当前测试载荷未更改。'); }
await fs.mkdir(cache, { recursive: true });
async function resetStage(target) {
  const resolved = path.resolve(target);
  if (![stage, backend].map(p => path.resolve(p)).includes(resolved) || path.dirname(resolved) !== path.resolve(output)) throw new Error('Unsafe staging path');
  await fs.rm(resolved, { recursive: true, force: true });
  await fs.mkdir(resolved, { recursive: true });
}
async function copy(relative, destination = backend) {
  const target = path.resolve(destination, relative);
  if (!target.startsWith(path.resolve(destination) + path.sep)) throw new Error('Invalid release file');
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(path.join(root, relative), target);
}
const archiveName = `node-v${nodeVersion}-win-x64.zip`, archive = path.join(cache, archiveName);
const hashFile = async filename => createHash('sha256').update(await fs.readFile(filename)).digest('hex');
if (await hashFile(archive).catch(() => '') !== nodeSha256) {
  console.log(`Downloading verified Node.js ${nodeVersion} runtime from nodejs.org…`);
  const response = await fetch(`https://nodejs.org/dist/v${nodeVersion}/${archiveName}`, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`Node runtime download failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== nodeSha256) throw new Error('Node runtime checksum mismatch');
  await fs.writeFile(archive, bytes);
}
const nodeFolder = path.join(cache, `node-v${nodeVersion}-win-x64`);
if (!await fs.stat(path.join(nodeFolder, 'node.exe')).catch(() => null)) {
  const unpacking = await fs.mkdtemp(path.join(cache, 'node-unpack-'));
  try {
    execFileSync('tar.exe', ['-xf', archive, '-C', unpacking], { windowsHide: true, stdio: 'inherit' });
    const extracted = path.join(unpacking, path.basename(nodeFolder));
    if (!(await fs.stat(path.join(extracted, 'node.exe'))).isFile()) throw new Error('The extracted Node runtime has no node.exe');
    await fs.rm(nodeFolder, { recursive: true, force: true });
    await fs.rename(extracted, nodeFolder);
  } finally {
    await fs.rm(unpacking, { recursive: true, force: true });
  }
}
await resetStage(stage); await resetStage(backend);
// Use the npm package's explicit resource list, never recursively copy the repo.
const payload = ['plugin-api.mjs', 'dist/ccagent.js', 'dist/charts.js', ...pkg.files.filter(name => name.startsWith('web/') || name.startsWith('rhino/')), 'LICENSE', '.env.example'];
for (const relative of payload) await copy(relative);
await fs.cp(path.join(root, 'dist', 'whiteboard'), path.join(backend, 'dist', 'whiteboard'), { recursive: true });
await fs.cp(nodeFolder, path.join(backend, 'runtime'), { recursive: true, filter: source => !['install_tools.bat', 'node_etw_provider.man'].includes(path.basename(source)) });
const runtimeVersion = execFileSync(path.join(backend, 'runtime', 'node.exe'), ['--version'], { windowsHide: true, encoding: 'utf8' }).trim();
if (runtimeVersion !== 'v' + nodeVersion) throw new Error('Unexpected bundled runtime');
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'desktop-assets.ps1'), '-Destination', assets], { windowsHide: true, stdio: 'inherit' });
await fs.mkdir(path.join(stage, 'desktop'), { recursive: true });
const desktopFiles = ['main.cjs', 'runtime.cjs', 'prerequisites.cjs', 'updates.cjs', 'update-manifest.cjs', 'verified-installer.ps1', 'preload.cjs', 'welcome.html', 'welcome.css', 'welcome.js'];
for (const filename of desktopFiles) await copy('desktop/' + filename, stage);
await fs.writeFile(path.join(stage, 'desktop', 'release-keys.json'), JSON.stringify(policy.keys, null, 2));
await fs.copyFile(path.join(assets, 'icon.ico'), path.join(stage, 'desktop', 'icon.ico'));
await copy('LICENSE', stage);
await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'ccagent-desktop', version: pkg.version, private: true, description: 'CCAGENT AI 桌面工作区', author: 'CCAGENT', license: 'MIT', main: 'desktop/main.cjs' }, null, 2));
const license = 'CCAGENT Windows 桌面版\r\n\r\n本应用按 MIT 许可证提供，许可证全文见下方。\r\n\r\n使用准备：\r\n1. Windows 10 / Server 2016 或更高版本，x64 架构。安装包自带 Node.js、npm / npx 和浏览器内核。\r\n2. 首次启动先检查环境；Git Bash、Python、LibreOffice 按功能需要安装，可跳过可选组件后登录。\r\n3. 官方服务使用人民币预付余额，按公开成本、实际用量和 1.3 倍率结算；也可使用自己的供应商或本地模型配置。\r\n4. 部分 MCP 与专业软件工具需要额外宿主程序或库，请按具体工具说明配置。\r\n5. 升级和卸载保留用户配置与工作文件；删除配置请另行手动处理。\r\n6. 工具按应用权限规则执行，开始任务前请确认工作范围。\r\n\r\n' + await fs.readFile(path.join(root, 'LICENSE'), 'utf8');
await fs.writeFile(path.join(assets, 'license.txt'), '\ufeff' + license, 'utf8');
// Include notices for all installed build/runtime dependencies. This intentionally
// over-includes notices rather than omit a bundled transitive dependency license.
const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
const notices = [];
for (const relative of Object.keys(lock.packages)) {
  if (!relative.startsWith('node_modules/')) continue;
  const dir = path.join(root, relative);
  const info = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8').catch(() => '{}'));
  const files = (await fs.readdir(dir).catch(() => [])).filter(name => /^(licen[sc]e|copying|notice)(\.|$)/i.test(name));
  for (const name of files) {
    const text = await fs.readFile(path.join(dir, name), 'utf8').catch(() => '');
    if (text) notices.push(`\n===== ${info.name || relative} ${info.version || ''} / ${name} =====\n${text}`);
  }
}
await fs.writeFile(path.join(backend, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n'));
const manifest = { version: pkg.version, nodeVersion, nodeArchiveSha256: nodeSha256, builtAt: new Date().toISOString(), releaseMode: policy.development ? 'development' : 'signed',
  environmentGuideVersion: 1, platform: 'win32', architecture: 'x64', minimumWindowsMajor: 10, desktop: [], payload: [] };
for (const filename of desktopFiles) manifest.desktop.push({ path: 'desktop/' + filename, sha256: await hashFile(path.join(stage, 'desktop', filename)) });
for (const relative of payload) manifest.payload.push({ path: relative, sha256: await hashFile(path.join(backend, relative)) });
await fs.writeFile(path.join(backend, 'desktop-manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`Prepared desktop payload: ${payload.length} application files, Node.js ${nodeVersion}, credentials/configuration excluded.`);
if (process.argv.includes('--prepare-only')) process.exit(0);
const artifacts = await build({ projectDir: stage, targets: Platform.WINDOWS.createTarget(process.argv.includes('--dir') ? ['dir'] : ['nsis'], Arch.x64), config: {
  appId: 'pro.ccagent.desktop', productName: 'CCAGENT', copyright: 'CCAGENT contributors · MIT',
  forceCodeSigning: !policy.development,
  directories: { output: path.join(output, 'release'), buildResources: assets },
  asar: true, npmRebuild: false, compression: 'normal', electronVersion: pkg.devDependencies.electron,
  asarUnpack: ['desktop/verified-installer.ps1'],
  electronFuses: { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false, enableEmbeddedAsarIntegrityValidation: true, onlyLoadAppFromAsar: true },
  files: ['package.json', 'desktop/**', 'LICENSE'],
  extraResources: [{ from: backend, to: 'backend', filter: ['**/*'] }],
  electronLanguages: ['en-US', 'zh-CN'],
  win: { icon: path.join(assets, 'icon.ico'), executableName: 'CCAGENT', target: ['nsis'], requestedExecutionLevel: 'asInvoker', signAndEditExecutable: true, artifactName: 'CCAGENT-Setup-${version}-${arch}.${ext}' },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true, allowElevation: true, perMachine: false, selectPerMachineByDefault: false,
    installerLanguages: ['zh_CN', 'en_US'], language: '2052', displayLanguageSelector: false,
    createDesktopShortcut: 'always', createStartMenuShortcut: true, shortcutName: 'CCAGENT', runAfterFinish: true, deleteAppDataOnUninstall: false,
    include: path.join(root, 'desktop', 'installer.nsh'), license: path.join(assets, 'license.txt'),
    installerSidebar: path.join(assets, 'sidebar.bmp'), uninstallerSidebar: path.join(assets, 'sidebar.bmp'), installerHeader: path.join(assets, 'header.bmp'),
    uninstallDisplayName: 'CCAGENT ${version}', packElevateHelper: true,
  },
  publish: null,
} });
console.log('Desktop build completed:', artifacts);
if (!policy.development) {
  const installer = artifacts.find(file => file.endsWith('.exe') && path.basename(file).startsWith('CCAGENT-Setup-'));
  if (!installer) throw new Error('Formal release installer missing');
  const sha256 = await hashFile(installer), size = (await fs.stat(installer)).size;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'desktop', 'verified-installer.ps1'), '-Installer', installer, '-Sha256', sha256, '-CertificateSha256', policy.certificate], { windowsHide: true, stdio: 'inherit', env: verifierEnvironment() });
  const update = signedManifest(policy, { version: pkg.version, artifactName: path.basename(installer), size, sha256 });
  await fs.writeFile(installer + '.manifest.json', JSON.stringify(update, null, 2));
}
if (process.argv.includes('--copy-desktop')) {
  const desktop = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('Desktop')"], { windowsHide: true, encoding: 'utf8' }).trim();
  const installer = artifacts.find(file => file.endsWith('.exe') && path.basename(file).startsWith('CCAGENT-Setup-'));
  if (!installer) throw new Error('Installer artifact not found');
  const target = path.join(desktop, path.basename(installer));
  await fs.copyFile(installer, target);
  const hash = await hashFile(target);
  await fs.writeFile(target + '.sha256', `${hash}  ${path.basename(target)}\n`);
  console.log(`Installer copied to desktop: ${target}\nSHA256: ${hash}`);
}
