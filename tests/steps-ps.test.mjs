// ==============================================================================
// steps-ps.test.mjs —— 第 2 层：install.ps1 各步骤函数的单元测试
//
// 用 lib.mjs 的 runLibrary 点号加载仓库副本里的 install.ps1（环境变量
// DEV_CONFIG_INSTALL_LIBRARY=1，只定义常量与函数、不执行安装），在 Linux 容器
// 里直接调用各步骤函数；有副作用的操作（下载、注册字体、通知系统）用同名
// 替身函数替换并记录调用。没有 pwsh（以及造 zip 用的 python3）时整组跳过。
//
// body 的开头要先给 $script:RepoRoot / $script:InstallHome / $script:DryRun
// 赋值：点号加载后 Main 没有运行，这些变量还是空的。
// Write-DevFatal 是 throw，body 里用 try { ... } catch { ... } 捕获后输出 JSON
// （统一加 RESULT 前缀，便于从输出里取）。
// ==============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  makeTmp,
  copyRepo,
  runLibrary,
  run,
  hasCommand,
  isWindows,
} from './lib.mjs';

// 没有 pwsh 时整组跳过；造测试用 zip 需要 python3（zipfile 模块）
const SKIP_NO_PWSH = hasCommand('pwsh') ? false : '未安装 pwsh，跳过';
const SKIP_NO_PYTHON3 = hasCommand('python3') ? false : '未安装 python3，跳过';
const SKIP_FONT = SKIP_NO_PWSH || SKIP_NO_PYTHON3;
// 步骤 tools 的用例靠 bash 假 mise（按 shebang 执行），Windows 上跑不了
const SKIP_TOOLS = SKIP_NO_PWSH || (isWindows ? 'Windows 上跑不了 bash 假 mise，跳过' : false);

// Maple Mono NF CN 的四个标准字重与注册表值名（与 install.ps1 的
// $script:FontFiles 一致）
const FONT_FILES = [
  'MapleMono-NF-CN-Regular.ttf',
  'MapleMono-NF-CN-Italic.ttf',
  'MapleMono-NF-CN-Bold.ttf',
  'MapleMono-NF-CN-BoldItalic.ttf',
];
const FONT_REG_NAMES = [
  'Maple Mono NF CN (TrueType)',
  'Maple Mono NF CN Italic (TrueType)',
  'Maple Mono NF CN Bold (TrueType)',
  'Maple Mono NF CN Bold Italic (TrueType)',
];

// makeZip 里每个文件的占位内容前缀（zip 内文件内容 = 前缀 + 文件名）
const ZIP_CONTENT_PREFIX = 'dev-config test zip data: ';

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

// 建立一套测试现场：临时目录 + 仓库副本 + 干净 home
function setup() {
  const tmp = makeTmp();
  const repo = copyRepo(path.join(tmp, 'repo'));
  const home = path.join(tmp, 'home');
  mkdirSync(home);
  return { tmp, repo, home };
}

// 用 python3 zipfile（ZIP_STORED）造一个小压缩包，返回其真实 SHA256
function makeZip(zipPath, fileNames) {
  const script = [
    'import sys, zipfile',
    "zf = zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_STORED)",
    'for name in sys.argv[2:]:',
    `    zf.writestr(name, ('${ZIP_CONTENT_PREFIX}' + name).encode())`,
    'zf.close()',
  ].join('\n');
  const r = run('python3', ['-I', '-c', script, zipPath, ...fileNames]);
  assert.equal(r.status, 0, `python3 造压缩包失败:\n${r.stderr}`);
  return createHash('sha256').update(readFileSync(zipPath)).digest('hex');
}

// runLibrary 的 body 前导：点号加载后 Main 没有运行，先赋值脚本变量
function libPreamble(repo, home, lines = '') {
  return `
$script:RepoRoot = '${realpathSync(repo)}'
$script:InstallHome = '${home}'
$script:DryRun = $false
${lines}`;
}

// 定义替身（返回值类型用 List 计数，避免函数作用域里重新赋值丢失）
const STUB_DEFS = `
$regCalls = [System.Collections.Generic.List[string]]::new()
$invokeCalls = [System.Collections.Generic.List[string]]::new()
function Register-DevFont { param([string]$Name, [string]$Path) $regCalls.Add("$Name|$Path") }
function Invoke-DevFontChange { param([string[]]$FontPath) $invokeCalls.Add(($FontPath -join ';')) }
`;

// 从输出里取 RESULT 行的 JSON
function parseResult(stdout) {
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, `输出里没有 RESULT 行:\n${stdout}`);
  return JSON.parse(line.slice('RESULT '.length));
}

// Windows 上 junction/symlink 的 readlinkSync 结果可能带 \\?\ 前缀，比较前去掉
function stripLinkPrefix(p) {
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

// 路径是否存在（链接也算，含悬空链接）
function pathExistsAny(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 步骤 font：Add-DevFont
// ---------------------------------------------------------------------------

// 1. 哈希不匹配：致命错误、FontDir 未创建、使用者给的字体包原样还在
test('步骤 font：哈希不匹配时报错且不安装', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const zip = path.join(tmp, 'font.zip');
  makeZip(zip, FONT_FILES);
  const before = readFileSync(zip);
  const fontDir = path.join(tmp, 'fonts');
  const body = libPreamble(repo, home, `
try {
    Add-DevFont -FontDir '${fontDir}' -ArchivePath '${zip}' -ExpectedSha256 '${'0'.repeat(64)}'
    Write-Output 'RESULT NO_ERROR'
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message } | ConvertTo-Json -Compress))
}
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.ok(result.caught.includes('校验失败'), `异常消息应含「校验失败」: ${result.caught}`);
  assert.ok(!existsSync(fontDir), 'FontDir 不应被创建');
  assert.ok(readFileSync(zip).equals(before), '使用者给的字体包应原样还在');
});

// 2. 正常安装（带 -Register，用替身记录调用）：四个文件复制、注册调用与
//    通知调用符合预期
test('步骤 font：正常安装并注册（替身记录调用）', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const zip = path.join(tmp, 'font.zip');
  const sha = makeZip(zip, FONT_FILES);
  const fontDir = path.join(tmp, 'fonts');
  const body = libPreamble(repo, home, `
${STUB_DEFS}
try {
    Add-DevFont -FontDir '${fontDir}' -ArchivePath '${zip}' -ExpectedSha256 '${sha}' -Register
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message } | ConvertTo-Json -Compress))
    return
}
Write-Output ('RESULT ' + (@{ regCalls = $regCalls; invokeCalls = $invokeCalls } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);

  // 四个文件被复制到 FontDir
  for (const f of FONT_FILES) {
    assert.ok(existsSync(path.join(fontDir, f)), `应复制 ${f}`);
    assert.equal(
      readFileSync(path.join(fontDir, f), 'utf8'),
      ZIP_CONTENT_PREFIX + f,
      `${f} 的内容应来自压缩包`,
    );
  }
  // 替身 Register-DevFont 被调用 4 次，值名与路径符合预期
  const expectedReg = FONT_FILES.map(
    (f, i) => `${FONT_REG_NAMES[i]}|${path.join(fontDir, f)}`,
  );
  assert.deepEqual(result.regCalls, expectedReg, 'Register-DevFont 的调用应与预期一致');
  // Invoke-DevFontChange 被调用 1 次，参数是四个目标的完整路径
  assert.equal(result.invokeCalls.length, 1, 'Invoke-DevFontChange 应恰好被调用 1 次');
  assert.deepEqual(
    result.invokeCalls[0].split(';'),
    FONT_FILES.map((f) => path.join(fontDir, f)),
    'Invoke-DevFontChange 应收到四个目标的完整路径',
  );
});

// 3. 四个文件都已存在：即使 -ArchivePath 指向不存在的文件也不报错，
//    输出「已安装，跳过」，替身没有被调用
test('步骤 font：四个文件都已存在时跳过', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const fontDir = path.join(tmp, 'fonts');
  mkdirSync(fontDir, { recursive: true });
  for (const f of FONT_FILES) writeFileSync(path.join(fontDir, f), 'existing');
  const body = libPreamble(repo, home, `
${STUB_DEFS}
try {
    Add-DevFont -FontDir '${fontDir}' -ArchivePath '${path.join(tmp, 'no-such.zip')}'
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message } | ConvertTo-Json -Compress))
    return
}
Write-Output ('RESULT ' + (@{ regCount = $regCalls.Count; invokeCount = $invokeCalls.Count } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(r.stdout.includes('已安装，跳过'), `stdout 应包含 已安装，跳过:\n${r.stdout}`);
  const result = parseResult(r.stdout);
  assert.equal(result.regCount, 0, '替身 Register-DevFont 不应被调用');
  assert.equal(result.invokeCount, 0, '替身 Invoke-DevFontChange 不应被调用');
});

// 4. 压缩包缺少一个文件：消息含「缺少」，FontDir 里一个文件都没有
test('步骤 font：压缩包缺少文件时不安装任何字体', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const zip = path.join(tmp, 'font.zip');
  const sha = makeZip(zip, FONT_FILES.slice(0, 3)); // 缺 BoldItalic
  const fontDir = path.join(tmp, 'fonts');
  const body = libPreamble(repo, home, `
try {
    Add-DevFont -FontDir '${fontDir}' -ArchivePath '${zip}' -ExpectedSha256 '${sha}'
    Write-Output 'RESULT NO_ERROR'
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message } | ConvertTo-Json -Compress))
}
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.ok(result.caught.includes('缺少'), `异常消息应含「缺少」: ${result.caught}`);
  assert.ok(
    !existsSync(fontDir) || readdirSync(fontDir).length === 0,
    'FontDir 里不应有任何文件',
  );
});

// 5. -DryRun：没有任何目录被创建，计划行齐全
test('步骤 font：-DryRun 只打印计划', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const fontDir = path.join(tmp, 'fonts');
  const body = libPreamble(repo, home, `
$script:DryRun = $true
Add-DevFont -FontDir '${fontDir}' -Register
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(!existsSync(fontDir), '不应创建字体目录');
  assert.ok(!existsSync(path.join(home, 'AppData')), '不应创建 AppData 目录');
  for (const text of ['下载', '校验 SHA256', '安装字体', '注册字体']) {
    assert.ok(r.stdout.includes(text), `stdout 应包含 ${text}:\n${r.stdout}`);
  }
});

// 6. 部分已存在：预先放好两个文件，另外两个被复制，已存在的输出「已存在，跳过」
test('步骤 font：部分已存在时只复制缺失的', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const zip = path.join(tmp, 'font.zip');
  const sha = makeZip(zip, FONT_FILES);
  const fontDir = path.join(tmp, 'fonts');
  mkdirSync(fontDir, { recursive: true });
  writeFileSync(path.join(fontDir, FONT_FILES[0]), 'existing-regular');
  writeFileSync(path.join(fontDir, FONT_FILES[1]), 'existing-italic');
  const body = libPreamble(repo, home, `
${STUB_DEFS}
try {
    Add-DevFont -FontDir '${fontDir}' -ArchivePath '${zip}' -ExpectedSha256 '${sha}'
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message } | ConvertTo-Json -Compress))
    return
}
Write-Output ('RESULT ' + (@{ regCount = $regCalls.Count; invokeCount = $invokeCalls.Count } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  assert.equal(
    (r.stdout.match(/已存在，跳过/g) ?? []).length,
    2,
    `已存在的两个文件应各输出一次 已存在，跳过:\n${r.stdout}`,
  );
  assert.ok(r.stdout.includes('已安装字体'), `stdout 应包含 已安装字体:\n${r.stdout}`);
  // 已存在的两个文件原样保留，另外两个来自压缩包
  assert.equal(readFileSync(path.join(fontDir, FONT_FILES[0]), 'utf8'), 'existing-regular');
  assert.equal(readFileSync(path.join(fontDir, FONT_FILES[1]), 'utf8'), 'existing-italic');
  assert.equal(
    readFileSync(path.join(fontDir, FONT_FILES[2]), 'utf8'),
    ZIP_CONTENT_PREFIX + FONT_FILES[2],
  );
  assert.equal(
    readFileSync(path.join(fontDir, FONT_FILES[3]), 'utf8'),
    ZIP_CONTENT_PREFIX + FONT_FILES[3],
  );
  const result = parseResult(r.stdout);
  assert.equal(result.regCount, 0, '不带 -Register 时替身 Register-DevFont 不应被调用');
  assert.equal(result.invokeCount, 0, '不带 -Register 时替身 Invoke-DevFontChange 不应被调用');
});

// 7. 不带 -Register：文件被复制，替身没有被调用
test('步骤 font：不带 -Register 时文件被复制、注册替身不被调用', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const zip = path.join(tmp, 'font.zip');
  const sha = makeZip(zip, FONT_FILES);
  const fontDir = path.join(tmp, 'fonts');
  const body = libPreamble(repo, home, `
${STUB_DEFS}
try {
    Add-DevFont -FontDir '${fontDir}' -ArchivePath '${zip}' -ExpectedSha256 '${sha}'
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message } | ConvertTo-Json -Compress))
    return
}
Write-Output ('RESULT ' + (@{ regCount = $regCalls.Count; invokeCount = $invokeCalls.Count } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  for (const f of FONT_FILES) {
    assert.ok(existsSync(path.join(fontDir, f)), `应复制 ${f}`);
  }
  const result = parseResult(r.stdout);
  assert.equal(result.regCount, 0, '替身 Register-DevFont 不应被调用');
  assert.equal(result.invokeCount, 0, '替身 Invoke-DevFontChange 不应被调用');
});

// ---------------------------------------------------------------------------
// 步骤 policy：Get-DevPolicyAction / Add-DevExecutionPolicy
// ---------------------------------------------------------------------------

// Get-DevPolicyAction 的真值表：有效策略已放宽 -> None；有组策略 -> GroupPolicy；
// 否则 -> Set-RemoteSigned
test('步骤 policy：Get-DevPolicyAction 真值表', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const cases = [
    ['RemoteSigned', '$false', 'None'],
    ['Unrestricted', '$false', 'None'],
    ['Bypass', '$true', 'None'],
    ['Restricted', '$false', 'Set-RemoteSigned'],
    ['AllSigned', '$false', 'Set-RemoteSigned'],
    ['Undefined', '$false', 'Set-RemoteSigned'],
    ['Restricted', '$true', 'GroupPolicy'],
  ];
  const calls = cases
    .map(([effective, group]) =>
      `$results = $results + (Get-DevPolicyAction -Effective '${effective}' -GroupPolicySet ${group})`)
    .join('\n');
  const body = libPreamble(repo, home, `
$results = @()
${calls}
Write-Output ('RESULT ' + (@{ actions = $results } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.deepEqual(result.actions, cases.map((c) => c[2]), '真值表应符合预期');
});

// Add-DevExecutionPolicy 按 Get-DevPolicyState 的动作分派（State 与有副作用的
// 原语、警告都用替身替换）：
//   Set-RemoteSigned -> 原语被调用一次、参数 RemoteSigned
//   None / GroupPolicy -> 原语不被调用（GroupPolicy 另有含「组策略」的警告）
test('步骤 policy：Add-DevExecutionPolicy 按动作执行', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const states = {
    none: "@{ Action = 'None'; Effective = 'RemoteSigned'; GroupPolicySet = $false; GroupPolicyScope = ''; GroupPolicyValue = '' }",
    group: "@{ Action = 'GroupPolicy'; Effective = 'Restricted'; GroupPolicySet = $true; GroupPolicyScope = 'MachinePolicy'; GroupPolicyValue = 'AllSigned' }",
    set: "@{ Action = 'Set-RemoteSigned'; Effective = 'Restricted'; GroupPolicySet = $false; GroupPolicyScope = ''; GroupPolicyValue = '' }",
  };
  for (const [name, state] of Object.entries(states)) {
    const body = libPreamble(repo, home, `
$script:Calls = [System.Collections.Generic.List[string]]::new()
function Get-DevPolicyState { param() return ${state} }
function Set-DevCurrentUserPolicy { param([string]$Policy) $script:Calls.Add("set|$Policy") }
function Write-DevWarn { param([string]$Message) $script:Calls.Add("warn|$Message") }
Add-DevExecutionPolicy
Write-Output ('RESULT ' + (@{ calls = $script:Calls } | ConvertTo-Json -Compress))
`);
    const r = runLibrary(repo, home, body);
    assert.equal(r.status, 0, `runLibrary（${name}）失败:\n${r.stdout}${r.stderr}`);
    const result = parseResult(r.stdout);
    const setCalls = result.calls.filter((c) => c.startsWith('set|'));
    const warnCalls = result.calls.filter((c) => c.startsWith('warn|'));
    if (name === 'set') {
      assert.deepEqual(setCalls, ['set|RemoteSigned'], `动作 ${name} 时原语应以 RemoteSigned 被调用一次`);
      assert.equal(warnCalls.length, 0, `动作 ${name} 时不应有警告`);
    } else {
      assert.equal(setCalls.length, 0, `动作 ${name} 时原语不应被调用`);
      if (name === 'group') {
        assert.ok(
          warnCalls.some((c) => c.includes('组策略')),
          `动作 ${name} 时应有含「组策略」的警告:\n${JSON.stringify(result.calls)}`,
        );
      } else {
        assert.equal(warnCalls.length, 0, `动作 ${name} 时不应有警告`);
      }
    }
  }
});

// Add-DevExecutionPolicy 在 -DryRun 下：原语不被调用，计划里出现 Set-ExecutionPolicy
test('步骤 policy：Add-DevExecutionPolicy -DryRun 只打印计划', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
$script:DryRun = $true
$script:Calls = [System.Collections.Generic.List[string]]::new()
function Get-DevPolicyState {
    param()
    return @{ Action = 'Set-RemoteSigned'; Effective = 'Restricted'; GroupPolicySet = $false; GroupPolicyScope = ''; GroupPolicyValue = '' }
}
function Set-DevCurrentUserPolicy { param([string]$Policy) $script:Calls.Add("set|$Policy") }
function Write-DevPlan { param([string]$Message) $script:Calls.Add("plan|$Message") }
Add-DevExecutionPolicy
Write-Output ('RESULT ' + (@{ calls = $script:Calls } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.ok(
    result.calls.some((c) => c.startsWith('plan|') && c.includes('Set-ExecutionPolicy')),
    `应有含 Set-ExecutionPolicy 的计划:\n${JSON.stringify(result.calls)}`,
  );
  assert.equal(
    result.calls.filter((c) => c.startsWith('set|')).length,
    0,
    '-DryRun 下原语不应被调用',
  );
});

// ---------------------------------------------------------------------------
// 步骤 mise：Get-DevMisePath / Add-DevMise / Add-DevMiseEnvironment
// ---------------------------------------------------------------------------

// Get-DevMisePath：安装目标目录下存在 mise 时返回它的绝对路径；不存在且 PATH
// 上也没有 mise 时返回空字符串（PATH 上有 mise 的环境里第二种情况跳过）
test('步骤 mise：Get-DevMisePath 的两种情况', { skip: SKIP_NO_PWSH }, () => {
  const miseFile = isWindows ? 'mise.exe' : 'mise';
  // (a) 安装目标目录下存在
  {
    const { repo, home } = setup();
    const bin = path.join(home, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, miseFile), '#!/bin/sh\n');
    const body = libPreamble(repo, home, `
Write-Output ('RESULT ' + (@{ path = (Get-DevMisePath) } | ConvertTo-Json -Compress))
`);
    const r = runLibrary(repo, home, body);
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    const result = parseResult(r.stdout);
    assert.equal(result.path, path.join(bin, miseFile), '应返回安装目录下 mise 的绝对路径');
  }
  // (b) 不存在且 PATH 上没有 mise -> 空字符串
  {
    const { repo, home } = setup();
    const body = libPreamble(repo, home, `
if ($null -ne (Get-Command -Name 'mise' -ErrorAction SilentlyContinue)) {
    Write-Output 'RESULT {"skip":true}'
} else {
    Write-Output ('RESULT ' + (@{ path = (Get-DevMisePath) } | ConvertTo-Json -Compress))
}
`);
    const r = runLibrary(repo, home, body);
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    const result = parseResult(r.stdout);
    if (result.skip) return; // PATH 上有 mise 的环境里跳过这种情况
    assert.equal(result.path, '', 'PATH 上没有 mise 时应返回空字符串');
  }
});

// Add-DevMise：已安装 -> 跳过且不调用原语；-DryRun -> 只打印计划
test('步骤 mise：已安装时跳过，-DryRun 只打印计划', { skip: SKIP_NO_PWSH }, () => {
  const miseFile = isWindows ? 'mise.exe' : 'mise';
  // (a) 已安装
  {
    const { repo, home } = setup();
    const bin = path.join(home, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, miseFile), '#!/bin/sh\n');
    const body = libPreamble(repo, home, `
$script:DevIsWindowsTarget = $true
$script:Calls = [System.Collections.Generic.List[string]]::new()
function Install-DevMiseFromScript { param([string]$InstallPath, [bool]$ModifyPath) $script:Calls.Add('install') }
Add-DevMise
Write-Output ('RESULT ' + (@{ calls = $script:Calls } | ConvertTo-Json -Compress))
`);
    const r = runLibrary(repo, home, body);
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(r.stdout.includes('mise 已安装，跳过'), `stdout 应包含 mise 已安装，跳过:\n${r.stdout}`);
    assert.equal(parseResult(r.stdout).calls.length, 0, '替身 Install-DevMiseFromScript 不应被调用');
  }
  // (b) -DryRun（mise 不存在）
  {
    const { repo, home } = setup();
    const body = libPreamble(repo, home, `
$script:DryRun = $true
$script:DevIsWindowsTarget = $true
$script:Calls = [System.Collections.Generic.List[string]]::new()
function Install-DevMiseFromScript { param([string]$InstallPath, [bool]$ModifyPath) $script:Calls.Add('install') }
function Write-DevPlan { param([string]$Message) $script:Calls.Add("plan|$Message") }
Add-DevMise
Write-Output ('RESULT ' + (@{ calls = $script:Calls } | ConvertTo-Json -Compress))
`);
    const r = runLibrary(repo, home, body);
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    const result = parseResult(r.stdout);
    assert.equal(result.calls.filter((c) => c === 'install').length, 0, '-DryRun 下原语不应被调用');
    assert.ok(
      result.calls.some((c) => c.startsWith('plan|') && c.includes('安装 mise')),
      `应有含「安装 mise」的计划:\n${JSON.stringify(result.calls)}`,
    );
  }
});

// Add-DevMise：真实安装 —— 替身收到 <home>/.local/bin/mise.exe 与 ModifyPath=$true
//（没给 -Home），替身把文件创建出来后输出「已安装 mise」
test('步骤 mise：真实安装（替身创建文件）', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const expectedPath = path.join(home, '.local', 'bin', 'mise.exe');
  const body = libPreamble(repo, home, `
$script:DevIsWindowsTarget = $true
$script:Calls = [System.Collections.Generic.List[string]]::new()
function Install-DevMiseFromScript {
    param([string]$InstallPath, [bool]$ModifyPath)
    $script:Calls.Add("install|$InstallPath|$ModifyPath")
    New-Item -ItemType Directory -Path (Split-Path -Parent $InstallPath) -Force | Out-Null
    Set-Content -LiteralPath $InstallPath -Value 'fake mise'
}
try {
    Add-DevMise
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message } | ConvertTo-Json -Compress))
    return
}
Write-Output ('RESULT ' + (@{ calls = $script:Calls } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.equal(
    result.calls[0],
    `install|${expectedPath}|True`,
    '替身应收到安装路径 mise.exe 与 ModifyPath=$true',
  );
  assert.ok(existsSync(expectedPath), '替身创建的 mise.exe 应存在');
  assert.ok(r.stdout.includes('已安装 mise'), `stdout 应包含 已安装 mise:\n${r.stdout}`);
});

// Add-DevMise：替身什么都没装 -> 致命错误「找不到」
test('步骤 mise：安装后找不到 mise 时致命错误', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
$script:DevIsWindowsTarget = $true
function Install-DevMiseFromScript { param([string]$InstallPath, [bool]$ModifyPath) }
try {
    Add-DevMise
    Write-Output 'RESULT NO_ERROR'
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message } | ConvertTo-Json -Compress))
}
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.ok(result.caught && result.caught.includes('找不到'), `异常消息应含「找不到」: ${result.caught}`);
});

// ---------------------------------------------------------------------------
// 步骤 tools：Add-DevMiseTool / Add-DevMiseEnvironment（用 bash 假 mise，
// Windows 上跳过）
// ---------------------------------------------------------------------------

// 写一个 bash 假 mise 到 binDir：把参数逐行、当前目录、所有 MISE_* 开头的
// 环境变量写进 FAKE_MISE_LOG 指向的文件；参数恰好是 ls --missing 时，把
// FAKE_MISE_MISSING 的内容（多行字符串）原样打印到 stdout 后，以
// FAKE_MISE_LS_EXIT（默认 0）退出；其余情况以 FAKE_MISE_EXIT（默认 0）退出
function writeFakeMise(binDir) {
  mkdirSync(binDir, { recursive: true });
  const misePath = path.join(binDir, 'mise');
  const script = [
    '#!/usr/bin/env bash',
    'for a in "$@"; do',
    "  printf 'arg: %s\\n' \"$a\" >> \"$FAKE_MISE_LOG\"",
    'done',
    "printf 'cwd: %s\\n' \"$(pwd)\" >> \"$FAKE_MISE_LOG\"",
    "env | grep '^MISE_' | sort >> \"$FAKE_MISE_LOG\"",
    'if [ "$#" -eq 2 ] && [ "$1" = ls ] && [ "$2" = --missing ]; then',
    "  printf '%s' \"$FAKE_MISE_MISSING\"",
    "  if [ -n \"$FAKE_MISE_MISSING\" ] && [ \"${FAKE_MISE_MISSING%$'\\n'}\" = \"$FAKE_MISE_MISSING\" ]; then",
    "    printf '\\n'",
    '  fi',
    '  exit "${FAKE_MISE_LS_EXIT:-0}"',
    'fi',
    'exit "${FAKE_MISE_EXIT:-0}"',
  ].join('\n');
  writeFileSync(misePath, script, { mode: 0o755 });
  return misePath;
}

// 读取假 mise 的日志（去掉末尾空行）
function readFakeMiseLog(logPath) {
  return readFileSync(logPath, 'utf8').split('\n').filter((l) => l !== '');
}

// 基本路径：参数 install + 工具名、cwd 是安装目标目录；先调用
// Add-DevMiseEnvironment（-Home 模式）后 MISE_* 按预期重定向
test('步骤 tools：假 mise 收到参数、cwd 与 MISE_ 环境变量', { skip: SKIP_TOOLS }, () => {
  const { tmp, repo, home } = setup();
  const misePath = writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const body = libPreamble(repo, home, `
$script:OptHome = '${home}'
Add-DevMiseEnvironment
Add-DevMiseTool -MisePath '${misePath}' -ToolNames @('starship','zoxide')
`);
  const r = runLibrary(repo, home, body, { FAKE_MISE_LOG: log });
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const lines = readFakeMiseLog(log);
  assert.deepEqual(
    lines.filter((l) => l.startsWith('arg: ')),
    ['arg: install', 'arg: starship', 'arg: zoxide'],
    '假 mise 应依次收到 install 与工具名',
  );
  assert.ok(lines.includes(`cwd: ${home}`), `假 mise 应在安装目标目录下执行:\n${lines.join('\n')}`);
  assert.ok(
    lines.includes(`MISE_CONFIG_DIR=${home}/.config/mise`),
    `MISE_CONFIG_DIR 应指向 <home>/.config/mise:\n${lines.join('\n')}`,
  );
  const dataDir = lines.find((l) => l.startsWith('MISE_DATA_DIR='));
  assert.ok(
    dataDir && dataDir.startsWith(`MISE_DATA_DIR=${home}/AppData/Local/`),
    `MISE_DATA_DIR 应在 <home>/AppData/Local 下:\n${lines.join('\n')}`,
  );
});

// 工具名为空：参数只有 install
test('步骤 tools：工具名为空时参数只有 install', { skip: SKIP_TOOLS }, () => {
  const { tmp, repo, home } = setup();
  const misePath = writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const body = libPreamble(repo, home, `
Add-DevMiseTool -MisePath '${misePath}' -ToolNames @()
`);
  const r = runLibrary(repo, home, body, { FAKE_MISE_LOG: log });
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  assert.deepEqual(
    readFakeMiseLog(log).filter((l) => l.startsWith('arg: ')),
    ['arg: install'],
    '参数应只有 install',
  );
});

// 打印 RESULT JSON 的 PowerShell 前导：调用 Add-DevMiseTool（不抛错时 error
// 为 $null，抛错时记下异常消息），并带上要断言的 $script: 状态变量
function toolsResultBody(misePath, toolNamesLiteral) {
  return `
$result = @{ error = $null }
try {
    Add-DevMiseTool -MisePath '${misePath}' -ToolNames ${toolNamesLiteral}
} catch {
    $result.error = $_.Exception.Message
}
$result.toolsInstallFailed = $script:ToolsInstallFailed
$result.failedTools = @($script:FailedTools)
$result.miseOrToolsInstalled = $script:MiseOrToolsInstalled
Write-Output ('RESULT ' + ($result | ConvertTo-Json -Compress))
`;
}

// 假 mise 装工具失败（install 退出码 2）且问不出没装上的工具（ls --missing 以
// 退出码 3 结束、没有输出）：不抛错，给出笼统提示；ToolsInstallFailed 置位、
// FailedTools 为空、MiseOrToolsInstalled 置位；ls --missing 在安装目标目录下执行
test('步骤 tools：mise install 失败时不抛错并给出笼统提示', { skip: SKIP_TOOLS }, () => {
  const { tmp, repo, home } = setup();
  const misePath = writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const body = libPreamble(repo, home, toolsResultBody(misePath, "@('starship')"));
  const r = runLibrary(repo, home, body, {
    FAKE_MISE_LOG: log,
    FAKE_MISE_EXIT: '2',
    FAKE_MISE_LS_EXIT: '3',
    FAKE_MISE_MISSING: '',
  });
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.ok(result.error === null, `调用不应抛错: ${JSON.stringify(result)}`);
  assert.equal(result.toolsInstallFailed, true, `ToolsInstallFailed 应为 $true: ${r.stdout}`);
  assert.deepEqual(result.failedTools, [], `FailedTools 应为空数组: ${r.stdout}`);
  assert.equal(result.miseOrToolsInstalled, true, `MiseOrToolsInstalled 应为 $true: ${r.stdout}`);
  assert.ok(r.stderr.includes('没有列出没装上的工具'), `stderr 应包含笼统提示: ${r.stderr}`);
  assert.ok(r.stderr.includes('退出码 2'), `stderr 应包含 退出码 2: ${r.stderr}`);
  // install starship 之后问了 ls --missing，且执行 ls 时在安装目标目录下
  const lines = readFakeMiseLog(log);
  const installIdx = lines.indexOf('arg: install');
  const starshipIdx = lines.indexOf('arg: starship');
  const lsIdx = lines.indexOf('arg: ls');
  const missingIdx = lines.indexOf('arg: --missing');
  assert.ok(
    installIdx >= 0 && starshipIdx === installIdx + 1,
    `假 mise 应先收到 install starship:\n${lines.join('\n')}`,
  );
  assert.ok(
    lsIdx > starshipIdx && missingIdx === lsIdx + 1,
    `install 之后应出现 ls --missing:\n${lines.join('\n')}`,
  );
  assert.equal(
    lines[missingIdx + 1],
    `cwd: ${home}`,
    `执行 ls 时应在安装目标目录下:\n${lines.join('\n')}`,
  );
});

// 假 mise 装工具失败（install 退出码 1），ls --missing 列出三个没装上的工具、
// 这次只点名 starship 与 ripgrep：记下这两项（不含没被点名的 zoxide），不抛错，
// 继续把 MiseOrToolsInstalled 置位
test('步骤 tools：mise install 失败时记下点名的工具并继续', { skip: SKIP_TOOLS }, () => {
  const { tmp, repo, home } = setup();
  const misePath = writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const body = libPreamble(repo, home, toolsResultBody(misePath, "@('starship','ripgrep')"));
  const r = runLibrary(repo, home, body, {
    FAKE_MISE_LOG: log,
    FAKE_MISE_EXIT: '1',
    FAKE_MISE_MISSING:
      'starship  1.2.3 (missing)  cfg  latest\n'
      + 'zoxide  0.11.0 (missing)  cfg  latest\n'
      + 'ripgrep  16.0.0 (missing)  cfg  latest',
  });
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.ok(result.error === null, `调用不应抛错: ${JSON.stringify(result)}`);
  assert.equal(result.toolsInstallFailed, true, `ToolsInstallFailed 应为 $true: ${r.stdout}`);
  assert.deepEqual(
    result.failedTools,
    ['starship 1.2.3', 'ripgrep 16.0.0'],
    `FailedTools 应恰为两项点名工具（不含 zoxide）: ${r.stdout}`,
  );
  assert.ok(r.stderr.includes('有 2 个工具没有装上'), `stderr 应包含 有 2 个工具没有装上: ${r.stderr}`);
  assert.equal(result.miseOrToolsInstalled, true, `MiseOrToolsInstalled 应为 $true: ${r.stdout}`);
});

// -DryRun：假 mise 不被调用（日志不存在），stdout 有含 mise install 的计划
test('步骤 tools：-DryRun 不调用 mise', { skip: SKIP_TOOLS }, () => {
  const { tmp, repo, home } = setup();
  const misePath = writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const body = libPreamble(repo, home, `
$script:DryRun = $true
Add-DevMiseTool -MisePath '${misePath}' -ToolNames @('starship','zoxide')
`);
  const r = runLibrary(repo, home, body, { FAKE_MISE_LOG: log });
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(!existsSync(log), '-DryRun 下假 mise 不应被调用');
  assert.ok(
    r.stdout.includes('[dry-run] mise install starship zoxide'),
    `stdout 应有 mise install 的计划:\n${r.stdout}`,
  );
});

// MisePath 为空：只警告「mise 不可用」，假 mise 不被调用
test('步骤 tools：mise 不可用时只警告', { skip: SKIP_TOOLS }, () => {
  const { tmp, repo, home } = setup();
  const misePath = writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const body = libPreamble(repo, home, `
Add-DevMiseTool -MisePath '' -ToolNames @('starship')
`);
  const r = runLibrary(repo, home, body, { FAKE_MISE_LOG: log });
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(r.stderr.includes('mise 不可用'), `stderr 应包含 mise 不可用:\n${r.stderr}`);
  assert.ok(!existsSync(log), '假 mise 不应被调用');
});

// 没给 -Home：Add-DevMiseEnvironment 不设置任何 MISE_* 变量（先清掉再断言）
test('步骤 tools：没给 -Home 时不设置 MISE_ 环境变量', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
$script:OptHome = ''
$env:MISE_CONFIG_DIR = $null
$env:MISE_DATA_DIR = $null
$env:MISE_STATE_DIR = $null
$env:MISE_CACHE_DIR = $null
$env:MISE_TMP_DIR = $null
Add-DevMiseEnvironment
Write-Output ('RESULT ' + (@{
  config = $null -eq [Environment]::GetEnvironmentVariable('MISE_CONFIG_DIR')
  data = $null -eq [Environment]::GetEnvironmentVariable('MISE_DATA_DIR')
  state = $null -eq [Environment]::GetEnvironmentVariable('MISE_STATE_DIR')
  cache = $null -eq [Environment]::GetEnvironmentVariable('MISE_CACHE_DIR')
  tmp = $null -eq [Environment]::GetEnvironmentVariable('MISE_TMP_DIR')
} | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  for (const key of ['config', 'data', 'state', 'cache', 'tmp']) {
    assert.equal(result[key], true, `MISE_* 变量 ${key} 不应被设置`);
  }
});

// ---------------------------------------------------------------------------
// 步骤 module：Add-DevPsfzf（Test / Install 原语用替身）
// ---------------------------------------------------------------------------

// 未安装 -> 原语调用一次、输出「已安装 PSFzf 模块」；已安装 -> 不调用、输出
// 「已安装，跳过」；-DryRun -> 不调用且有 Install-PSResource 计划
test('步骤 module：Add-DevPsfzf 三种情形', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const mkBody = (installed, dryRun) => libPreamble(repo, home, `
$script:DryRun = ${dryRun}
$script:Calls = [System.Collections.Generic.List[string]]::new()
function Test-DevPsfzfInstalled { param() return ${installed} }
function Install-DevPsfzfFromGallery { $script:Calls.Add('install') }
function Write-DevPlan { param([string]$Message) $script:Calls.Add("plan|$Message") }
Add-DevPsfzf
Write-Output ('RESULT ' + (@{ calls = $script:Calls } | ConvertTo-Json -Compress))
`);
  // (a) 未安装
  const ra = runLibrary(repo, home, mkBody('$false', '$false'));
  assert.equal(ra.status, 0, `runLibrary 失败:\n${ra.stdout}${ra.stderr}`);
  assert.deepEqual(parseResult(ra.stdout).calls, ['install'], '未安装时原语应被调用一次');
  assert.ok(ra.stdout.includes('已安装 PSFzf 模块'), `stdout 应包含 已安装 PSFzf 模块:\n${ra.stdout}`);

  // (b) 已安装
  const rb = runLibrary(repo, home, mkBody('$true', '$false'));
  assert.equal(rb.status, 0, `runLibrary 失败:\n${rb.stdout}${rb.stderr}`);
  assert.deepEqual(parseResult(rb.stdout).calls, [], '已安装时原语不应被调用');
  assert.ok(rb.stdout.includes('已安装，跳过'), `stdout 应包含 已安装，跳过:\n${rb.stdout}`);

  // (c) -DryRun
  const rc = runLibrary(repo, home, mkBody('$false', '$true'));
  assert.equal(rc.status, 0, `runLibrary 失败:\n${rc.stdout}${rc.stderr}`);
  const calls = parseResult(rc.stdout).calls;
  assert.equal(calls.filter((c) => c === 'install').length, 0, '-DryRun 下原语不应被调用');
  assert.ok(
    calls.some((c) => c.startsWith('plan|') && c.includes('Install-PSResource')),
    `应有含 Install-PSResource 的计划:\n${JSON.stringify(calls)}`,
  );
});

// ---------------------------------------------------------------------------
// 步骤 hook：Invoke-DevHook
// ---------------------------------------------------------------------------

// 仓库副本里有 local/after-install.ps1：真实运行时钩子被执行（写出标记文件）；
// -DryRun 时不执行；没有钩子脚本时什么都不做
test('步骤 hook：执行仓库副本里的安装后钩子', { skip: SKIP_NO_PWSH }, () => {
  const hookScript = (markerPath) => `Set-Content -LiteralPath '${markerPath}' -Value 'hook ran'\n`;

  // (a) 真实运行
  {
    const { tmp, repo, home } = setup();
    const marker = path.join(tmp, 'hook-marker.txt');
    mkdirSync(path.join(repo, 'local'));
    writeFileSync(path.join(repo, 'local', 'after-install.ps1'), hookScript(marker));
    const body = libPreamble(repo, home, 'Invoke-DevHook');
    const r = runLibrary(repo, home, body);
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(r.stdout.includes('运行安装后钩子'), `stdout 应包含 运行安装后钩子:\n${r.stdout}`);
    assert.ok(readFileSync(marker, 'utf8').includes('hook ran'), '钩子应被执行（写出标记文件）');
  }
  // (b) -DryRun
  {
    const { tmp, repo, home } = setup();
    const marker = path.join(tmp, 'hook-marker.txt');
    mkdirSync(path.join(repo, 'local'));
    writeFileSync(path.join(repo, 'local', 'after-install.ps1'), hookScript(marker));
    const body = libPreamble(repo, home, `
$script:DryRun = $true
Invoke-DevHook
`);
    const r = runLibrary(repo, home, body);
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(!existsSync(marker), '-DryRun 下钩子不应被执行');
    assert.ok(r.stdout.includes('[dry-run] 运行安装后钩子'), `stdout 应有 [dry-run] 计划:\n${r.stdout}`);
  }
  // (c) 没有钩子脚本：什么都不做
  {
    const { repo, home } = setup();
    const body = libPreamble(repo, home, 'Invoke-DevHook');
    const r = runLibrary(repo, home, body);
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    assert.equal(r.stdout.trim(), '', '没有钩子脚本时不应有任何输出');
  }
});

// ---------------------------------------------------------------------------
// 管道模式引导参数：Get-DevChildArgument（-LinkOnly/-Skip/-Tools 的透传）
// ---------------------------------------------------------------------------

test('引导：Get-DevChildArgument 透传 -LinkOnly/-Skip/-Tools', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
$script:OptLinkOnly = $false
$script:OptSkip = @()
$script:OptTools = @()
$a1 = @(Get-DevChildArgument)
$script:OptLinkOnly = $true
$a2 = @(Get-DevChildArgument)
$script:OptLinkOnly = $false
$script:OptSkip = @('font', 'terminal')
$a3 = @(Get-DevChildArgument)
$script:OptSkip = @()
$script:OptTools = @('starship', 'zoxide')
$a4 = @(Get-DevChildArgument)
Write-Output ('RESULT ' + (@{ a1 = $a1; a2 = $a2; a3 = $a3; a4 = $a4 } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.deepEqual(result.a1, ['-Yes'], '不给任何选项时应只有 -Yes');
  assert.deepEqual(result.a2, ['-Yes', '-LinkOnly'], '-LinkOnly 应被透传');
  assert.deepEqual(result.a3, ['-Yes', '-Skip', 'font,terminal'], '-Skip 应以逗号拼接透传');
  assert.deepEqual(result.a4, ['-Yes', '-Tools', 'starship,zoxide'], '-Tools 应以逗号拼接透传');
});

// ---------------------------------------------------------------------------
// 步骤 font 的回归：A2 改名（Invoke-DevFontChange）与 A3（ShouldProcess）
// 的防回退断言
// ---------------------------------------------------------------------------

// Register-DevFont 与 Set-DevCurrentUserPolicy 的函数体里必须真正调用
// $PSCmdlet.ShouldProcess(...)（静态断言：只匹配函数 AST 的完整文本里的
// 调用写法，保证 SupportsShouldProcess 不会退化成不调用的空壳——
// 如果只匹配 ShouldProcess 字样，[CmdletBinding(SupportsShouldProcess)]
// 属性声明里的同样字样会让删掉调用的空壳照样通过）
test('步骤 policy/font：原语函数体调用 $PSCmdlet.ShouldProcess', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
Write-Output ('RESULT ' + (@{
  register = (Get-Command Register-DevFont).ScriptBlock.Ast.Extent.Text
  policy = (Get-Command Set-DevCurrentUserPolicy).ScriptBlock.Ast.Extent.Text
  invoke = ($null -ne (Get-Command Invoke-DevFontChange -ErrorAction SilentlyContinue))
} | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  const shouldProcessCall = /\$PSCmdlet\.ShouldProcess\(/;
  assert.ok(
    shouldProcessCall.test(result.register),
    'Register-DevFont 的函数体里应调用 $PSCmdlet.ShouldProcess(...)',
  );
  assert.ok(
    shouldProcessCall.test(result.policy),
    'Set-DevCurrentUserPolicy 的函数体里应调用 $PSCmdlet.ShouldProcess(...)',
  );
  assert.equal(result.invoke, true, '应存在 Invoke-DevFontChange（A2 改名后的函数名）');
});

// ---------------------------------------------------------------------------
// 步骤 terminal：Add-DevTerminal / Get-DevTerminalFragmentRow / Remove-DevLink
// ---------------------------------------------------------------------------

// 8. 建出链接，指向仓库副本的 .config/windows-terminal；再调用一次输出
//    「已链接，跳过」（幂等）
test('步骤 terminal：建立配色片段链接且幂等', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const fragment = path.join(
    home, 'AppData', 'Local', 'Microsoft', 'Windows Terminal', 'Fragments', 'dev-config',
  );
  const body = libPreamble(repo, home, `
$script:OptLinkOnly = $false
$script:OptHome = '${home}'
Add-DevTerminal
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(lstatSync(fragment).isSymbolicLink(), '配色片段应是链接');
  // Windows 上 junction 目标字符串与 Node 规范化的字符串可能有大小写 / 8.3
  // 短路径差异，两边都先 realpathSync 再比较（Linux 上恒等）
  assert.equal(
    realpathSync(stripLinkPrefix(readlinkSync(fragment))),
    realpathSync(path.join(repo, '.config', 'windows-terminal')),
    '配色片段应指向仓库副本的 .config/windows-terminal',
  );

  const r2 = runLibrary(repo, home, body);
  assert.equal(r2.status, 0, `第二次 runLibrary 失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(r2.stdout.includes('已链接，跳过'), `stdout 应包含 已链接，跳过:\n${r2.stdout}`);
});

// 9. Remove-DevLink -Rows @((Get-DevTerminalFragmentRow)) -TargetHome
//    (Get-DevLocalAppData) 之后链接消失
test('步骤 terminal：撤销配色片段链接', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const fragment = path.join(
    home, 'AppData', 'Local', 'Microsoft', 'Windows Terminal', 'Fragments', 'dev-config',
  );
  const addBody = libPreamble(repo, home, `
$script:OptLinkOnly = $false
$script:OptHome = '${home}'
Add-DevTerminal
`);
  const r1 = runLibrary(repo, home, addBody);
  assert.equal(r1.status, 0, `建链失败:\n${r1.stdout}${r1.stderr}`);
  assert.ok(lstatSync(fragment).isSymbolicLink(), '配色片段应是链接');

  const removeBody = libPreamble(repo, home, `
$script:OptHome = '${home}'
Remove-DevLink -Rows @((Get-DevTerminalFragmentRow)) -TargetHome (Get-DevLocalAppData)
`);
  const r2 = runLibrary(repo, home, removeBody);
  assert.equal(r2.status, 0, `撤销失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(!pathExistsAny(fragment), '撤销后配色片段链接应消失');
});

// ---------------------------------------------------------------------------
// 步骤 terminal：-Home / -LinkOnly 时不检查、不安装 Windows Terminal
// ---------------------------------------------------------------------------

// 写一个 bash 假 winget 到 binDir：被调用时往 FAKE_WINGET_LOG 指向的文件里写
// 一行然后以 0 退出。脚本按 shebang 执行，Windows 上跑不了（用例随之跳过）。
function writeFakeWinget(binDir) {
  mkdirSync(binDir, { recursive: true });
  const wingetPath = path.join(binDir, 'winget');
  const script = [
    '#!/usr/bin/env bash',
    'printf \'winget: %s\\n\' "$*" >> "$FAKE_WINGET_LOG"',
    'exit 0',
  ].join('\n');
  writeFileSync(wingetPath, script, { mode: 0o755 });
  return wingetPath;
}

// 读取假 winget 的标记文件（去掉末尾空行），每个非空行对应一次调用
function readFakeWingetLog(logPath) {
  return readFileSync(logPath, 'utf8').split('\n').filter((l) => l !== '');
}

// 假 winget 是 bash 脚本（按 shebang 执行），Windows 上跑不了
const SKIP_FAKE_WINGET = SKIP_NO_PWSH || (isWindows ? 'Windows 上跑不了 bash 假 winget，跳过' : false);

// 设 $script:DevIsWindowsTarget = $true、替身 Test-DevWindowsTerminalInstalled
// 返回 $false（没装）、假 winget 放进 PATH（runLibrary 的 PATH 由 hermeticEnv
// 固定，要把假 winget 的目录拼在最前面），然后调 Add-DevTerminal：
//   ▸ 给了 -Home -> 不检查也不安装：假 winget 不被调用，输出说明信息；
//   ▸ 没给 -Home -> 假 winget 被调用一次；
//   ▸ -LinkOnly -> 假 winget 不被调用。
test('步骤 terminal：-Home 时不检查也不安装 Windows Terminal', { skip: SKIP_FAKE_WINGET }, () => {
  const pathWithFake = (binDir) => `${binDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;

  // (a) 给了 -Home：假 winget 不被调用，输出「不检查也不安装 Windows Terminal」
  {
    const { tmp, repo, home } = setup();
    const binDir = path.join(tmp, 'bin');
    writeFakeWinget(binDir);
    const log = path.join(tmp, 'winget.log');
    const body = libPreamble(repo, home, `
$script:DevIsWindowsTarget = $true
$script:OptLinkOnly = $false
$script:OptHome = '${home}'
function Test-DevWindowsTerminalInstalled { return $false }
Add-DevTerminal
`);
    const r = runLibrary(repo, home, body, { FAKE_WINGET_LOG: log, PATH: pathWithFake(binDir) });
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(!existsSync(log), '-Home 下假 winget 不应被调用');
    assert.ok(
      r.stdout.includes('不检查也不安装 Windows Terminal'),
      `stdout 应包含 不检查也不安装 Windows Terminal:\n${r.stdout}`,
    );
  }
  // (b) 没给 -Home：假 winget 被调用一次
  {
    const { tmp, repo, home } = setup();
    const binDir = path.join(tmp, 'bin');
    writeFakeWinget(binDir);
    const log = path.join(tmp, 'winget.log');
    const body = libPreamble(repo, home, `
$script:DevIsWindowsTarget = $true
$script:OptLinkOnly = $false
$script:OptHome = ''
function Test-DevWindowsTerminalInstalled { return $false }
Add-DevTerminal
`);
    const r = runLibrary(repo, home, body, { FAKE_WINGET_LOG: log, PATH: pathWithFake(binDir) });
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(existsSync(log), '没给 -Home 时假 winget 应被调用（标记文件应存在）');
    assert.equal(readFakeWingetLog(log).length, 1, '假 winget 应恰好被调用一次');
  }
  // (c) -LinkOnly：假 winget 不被调用
  {
    const { tmp, repo, home } = setup();
    const binDir = path.join(tmp, 'bin');
    writeFakeWinget(binDir);
    const log = path.join(tmp, 'winget.log');
    const body = libPreamble(repo, home, `
$script:DevIsWindowsTarget = $true
$script:OptLinkOnly = $true
$script:OptHome = ''
function Test-DevWindowsTerminalInstalled { return $false }
Add-DevTerminal
`);
    const r = runLibrary(repo, home, body, { FAKE_WINGET_LOG: log, PATH: pathWithFake(binDir) });
    assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(!existsSync(log), '-LinkOnly 下假 winget 不应被调用');
  }
});

// ---------------------------------------------------------------------------
// 联网重试：Invoke-DevRetry / Wait-DevRetry，以及三个调用点（module / font / mise）
//
// 测试里把 Wait-DevRetry 替换成只记录秒数的替身，不真的等待；重试警告走
// Write-DevWarn（stderr，每条一行 WARNING: 前缀），直接从 r.stderr 里数。
// ---------------------------------------------------------------------------

// 从 stderr 里取警告行（Write-DevWarn 每条一行，WARNING: 前缀）
function warningLines(stderr) {
  return stderr.split('\n').filter((l) => l.startsWith('WARNING:'));
}

// 替身 Wait-DevRetry：只记录收到的秒数
const WAIT_STUB = `
$script:Waits = [System.Collections.Generic.List[string]]::new()
function Wait-DevRetry { param([int]$Seconds) $script:Waits.Add("wait|$Seconds") }
`;

// 重试：一次成功时不告警不等待
test('重试：一次成功时不告警不等待', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
${WAIT_STUB}
Invoke-DevRetry -Operation '测试操作' -ScriptBlock { Write-Output 'ok' }
Write-Output ('RESULT ' + (@{ waits = $script:Waits } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  assert.equal(r.stderr, '', '一次成功时 stderr 应为空');
  assert.ok(r.stdout.includes('ok'), `stdout 应包含 ScriptBlock 的输出:\n${r.stdout}`);
  assert.equal(parseResult(r.stdout).waits.length, 0, '等待替身不应被调用');
});

// 重试：失败两次后成功（替身前两次抛错、第三次成功）
test('重试：失败两次后成功', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
${WAIT_STUB}
$script:Attempts = 0
function FlakyOp {
    param()
    $script:Attempts++
    if ($script:Attempts -eq 1) { throw 'boom 1' }
    if ($script:Attempts -eq 2) { throw 'boom 2' }
    Write-Output '第三次成功'
}
Invoke-DevRetry -Operation '测试操作' -ScriptBlock { FlakyOp }
Write-Output ('RESULT ' + (@{ attempts = $script:Attempts; waits = $script:Waits } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.equal(result.attempts, 3, '应一共尝试 3 次');
  assert.ok(r.stdout.includes('第三次成功'), `整体应成功:\n${r.stdout}`);
  // stderr 恰好两条重试警告：分别写「第 1/2 次」「第 2/2 次」，并带上错误信息
  const warnings = warningLines(r.stderr);
  assert.equal(warnings.length, 2, `应恰好两条重试警告:\n${r.stderr}`);
  assert.ok(
    warnings[0].includes('第 1/2 次') && warnings[0].includes('boom 1'),
    `第一条警告应对应第一次失败:\n${warnings[0]}`,
  );
  assert.ok(
    warnings[1].includes('第 2/2 次') && warnings[1].includes('boom 2'),
    `第二条警告应对应第二次失败:\n${warnings[1]}`,
  );
  // 等待替身依次收到 3、6
  assert.deepEqual(result.waits, ['wait|3', 'wait|6'], '等待替身应依次收到 3、6');
});

// 重试：一直失败时只重试两次并抛出最后的错误（每次的错误信息不同）
test('重试：一直失败时只重试两次并抛出最后的错误', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
${WAIT_STUB}
$script:Attempts = 0
function AlwaysFails {
    param()
    $script:Attempts++
    throw ('fail ' + $script:Attempts)
}
try {
    Invoke-DevRetry -Operation '测试操作' -ScriptBlock { AlwaysFails }
    Write-Output 'RESULT NO_ERROR'
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message; attempts = $script:Attempts; waits = $script:Waits } | ConvertTo-Json -Compress))
}
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.equal(result.attempts, 3, '应一共尝试 3 次（1 次原始调用 + 2 次重试）');
  assert.deepEqual(result.waits, ['wait|3', 'wait|6'], '等待替身应依次收到 3、6');
  assert.ok(
    result.caught.includes('fail 3') && !result.caught.includes('fail 1'),
    `最终抛出的应是第三次（最后一次）的错误信息: ${result.caught}`,
  );
});

// 重试：ScriptBlock 的输出原样返回
test('重试：ScriptBlock 的输出原样返回', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
${WAIT_STUB}
$out = Invoke-DevRetry -Operation '测试操作' -ScriptBlock { Write-Output 'payload-value' }
Write-Output ('RESULT ' + (@{ out = $out; waits = $script:Waits } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.equal(result.out, 'payload-value', 'Invoke-DevRetry 的返回值应是 ScriptBlock 的输出');
  assert.equal(result.waits.length, 0, '一次成功不应等待');
});

// 步骤 module：Add-DevPsfzf 里的 Install-DevPsfzfFromGallery 失败一次后重试成功
test('步骤 module：安装 PSFzf 失败一次后重试成功', { skip: SKIP_NO_PWSH }, () => {
  const { repo, home } = setup();
  const body = libPreamble(repo, home, `
${WAIT_STUB}
$script:Calls = [System.Collections.Generic.List[string]]::new()
$script:Attempts = 0
function Test-DevPsfzfInstalled { param() return $false }
function Install-DevPsfzfFromGallery {
    $script:Attempts++
    $script:Calls.Add('install')
    if ($script:Attempts -eq 1) { throw 'HTTP 500' }
}
Add-DevPsfzf
Write-Output ('RESULT ' + (@{ calls = $script:Calls; attempts = $script:Attempts; waits = $script:Waits } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.equal(result.calls.filter((c) => c === 'install').length, 2, 'install 应恰好被调用 2 次');
  assert.deepEqual(result.waits, ['wait|3'], '应等待 3 秒');
  assert.ok(r.stdout.includes('已安装 PSFzf 模块'), `Add-DevPsfzf 应成功结束:\n${r.stdout}`);
  const warnings = warningLines(r.stderr);
  assert.equal(warnings.length, 1, `应恰好一条重试警告:\n${r.stderr}`);
  assert.ok(
    warnings[0].includes('安装 PSFzf 模块') && warnings[0].includes('第 1/2 次'),
    `重试警告应写明操作与次数:\n${warnings[0]}`,
  );
});

// 步骤 font：Add-DevFont 里的 Save-DevDownload 失败一次后重试成功
// （照现有字体用例的做法：先 makeZip 造一个真包，替身第二次调用时复制过去）
test('步骤 font：下载失败一次后重试成功', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const zip = path.join(tmp, 'font-source.zip');
  const sha = makeZip(zip, FONT_FILES);
  const fontDir = path.join(tmp, 'fonts');
  const body = libPreamble(repo, home, `
${WAIT_STUB}
$script:Attempts = 0
function Save-DevDownload {
    param([string]$Url, [string]$OutFile)
    $script:Attempts++
    if ($script:Attempts -eq 1) { throw 'HTTP 500' }
    Copy-Item -LiteralPath '${zip}' -Destination $OutFile
}
Add-DevFont -FontDir '${fontDir}' -ExpectedSha256 '${sha}'
Write-Output ('RESULT ' + (@{ attempts = $script:Attempts; waits = $script:Waits } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.equal(result.attempts, 2, 'Save-DevDownload 应被调用 2 次');
  assert.deepEqual(result.waits, ['wait|3'], '应等待 3 秒');
  // 字体照常被装上：四个文件都在 FontDir，内容来自压缩包
  for (const f of FONT_FILES) {
    assert.ok(existsSync(path.join(fontDir, f)), `应安装 ${f}`);
    assert.equal(
      readFileSync(path.join(fontDir, f), 'utf8'),
      ZIP_CONTENT_PREFIX + f,
      `${f} 的内容应来自压缩包`,
    );
  }
  const warnings = warningLines(r.stderr);
  assert.equal(warnings.length, 1, `应恰好一条重试警告:\n${r.stderr}`);
  assert.ok(
    warnings[0].includes('下载字体包') && warnings[0].includes('第 1/2 次'),
    `重试警告应写明操作与次数:\n${warnings[0]}`,
  );
});

// 步骤 font：SHA256 校验失败不重试下载（校验在重试之外）
test('步骤 font：校验失败不重试下载', { skip: SKIP_FONT }, () => {
  const { tmp, repo, home } = setup();
  const zip = path.join(tmp, 'font-bad.zip');
  makeZip(zip, FONT_FILES); // 内容与期望的 SHA256（全 0）不符
  const fontDir = path.join(tmp, 'fonts');
  const body = libPreamble(repo, home, `
${WAIT_STUB}
$script:Downloads = 0
function Save-DevDownload {
    param([string]$Url, [string]$OutFile)
    $script:Downloads++
    Copy-Item -LiteralPath '${zip}' -Destination $OutFile
}
try {
    Add-DevFont -FontDir '${fontDir}' -ExpectedSha256 '${'0'.repeat(64)}'
    Write-Output ('RESULT ' + (@{ caught = ''; downloads = $script:Downloads; waits = $script:Waits } | ConvertTo-Json -Compress))
} catch {
    Write-Output ('RESULT ' + (@{ caught = $_.Exception.Message; downloads = $script:Downloads; waits = $script:Waits } | ConvertTo-Json -Compress))
}
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.ok(result.caught.includes('校验失败'), `异常消息应含「校验失败」: ${result.caught}`);
  assert.equal(result.downloads, 1, 'Save-DevDownload 应只被调用一次');
  assert.deepEqual(result.waits, [], '等待替身不应被调用');
  assert.equal(warningLines(r.stderr).length, 0, '不应有任何重试警告');
});

// 步骤 mise：Install-DevMiseFromScript 里获取安装脚本失败一次后重试成功
// （Get-DevMiseInstallerScript 替身第二次返回一段假安装脚本文本：在
// $env:MISE_INSTALL_PATH 创建一个文件）
test('步骤 mise：获取安装脚本失败一次后重试成功', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const target = path.join(tmp, 'mise.exe');
  const body = libPreamble(repo, home, `
${WAIT_STUB}
$script:Attempts = 0
function Get-DevMiseInstallerScript {
    $script:Attempts++
    if ($script:Attempts -eq 1) { throw 'HTTP 500' }
    Write-Output ('Set-Content -LiteralPath $env:MISE_INSTALL_PATH -Value ''fake mise installer''')
}
Install-DevMiseFromScript -InstallPath '${target}' -ModifyPath $true
Write-Output ('RESULT ' + (@{ attempts = $script:Attempts; waits = $script:Waits } | ConvertTo-Json -Compress))
`);
  const r = runLibrary(repo, home, body);
  assert.equal(r.status, 0, `runLibrary 失败:\n${r.stdout}${r.stderr}`);
  const result = parseResult(r.stdout);
  assert.equal(result.attempts, 2, 'Get-DevMiseInstallerScript 应被调用 2 次');
  assert.deepEqual(result.waits, ['wait|3'], '应等待 3 秒');
  assert.ok(existsSync(target), '假安装脚本应创建 $env:MISE_INSTALL_PATH 指向的文件');
  // Set-Content 会补一个结尾换行，比较时去掉
  assert.equal(readFileSync(target, 'utf8').trim(), 'fake mise installer', '文件内容应来自假安装脚本');
  const warnings = warningLines(r.stderr);
  assert.equal(warnings.length, 1, `应恰好一条重试警告:\n${r.stderr}`);
  assert.ok(
    warnings[0].includes('获取 mise 安装脚本') && warnings[0].includes('第 1/2 次'),
    `重试警告应写明操作与次数:\n${warnings[0]}`,
  );
});
