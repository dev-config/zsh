// ==============================================================================
// static.test.mjs —— 第 1 层：静态检查
//
// 只做静态分析，不联网、不改仓库；需要写文件的操作一律在临时目录里进行。
// 用 Node 内置的 node:test 运行；部分检查依赖可选工具（shellcheck / pwsh /
// python3 / zsh / bash），工具缺失时对应测试整体跳过。
// ==============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SRC,
  makeTmp,
  copyRepo,
  hermeticEnv,
  pwshEnv,
  run,
  readManifest,
  readAliases,
  listFiles,
  hasCommand,
} from './lib.mjs';

// ---------------------------------------------------------------------------
// 文本文件判定：第 12 项（机密扫描）与第 14 项（换行符检查）共用同一份清单
// ---------------------------------------------------------------------------

const TEXT_EXTS = new Set(['.sh', '.zsh', '.tsv', '.toml', '.md', '.json', '.conf', '.example', '.mjs', '.ps1']);
const TEXT_BASENAMES = new Set(['.zshenv', '.zshrc', '.gitignore', '.gitattributes', 'Brewfile']);
const TEXT_EXACT = new Set(['install.sh']); // 无扩展名的安装脚本

function isTextFile(relPath) {
  return (
    TEXT_EXTS.has(path.extname(relPath))
    || TEXT_BASENAMES.has(path.basename(relPath))
    || TEXT_EXACT.has(relPath)
  );
}

function listTextFiles() {
  return listFiles(SRC).filter(isTextFile);
}

// ---------------------------------------------------------------------------
// 0. SRC 指向仓库根目录：SRC 算错层级时（历史上取过 tests/ 的上两级），后续
//    所有 readFileSync 都以 ENOENT 失败且看不出原因；这里直接钉住仓库根的
//    标志文件，失败信息说明「SRC 应指向仓库根目录」。
// ---------------------------------------------------------------------------

test('第 1 层：SRC 指向仓库根目录', () => {
  assert.ok(
    existsSync(path.join(SRC, 'links.tsv')),
    `SRC 应指向仓库根目录（${SRC} 下应存在 links.tsv），实际: ${SRC}`,
  );
  assert.ok(
    existsSync(path.join(SRC, 'tests', 'lib.mjs')),
    `SRC 应指向仓库根目录（${SRC} 下应存在 tests/lib.mjs），实际: ${SRC}`,
  );
});

// ---------------------------------------------------------------------------
// 1. zsh 语法：.zshenv、.config/zsh 下所有 .zsh / .zshrc（含 .example）、
//    bin/update-zsh-completions 逐个执行 zsh -n
// ---------------------------------------------------------------------------

test('第 1 层：zsh 语法检查', (t) => {
  if (!hasCommand('zsh')) {
    t.skip('未安装 zsh，跳过');
    return;
  }
  const targets = ['.zshenv', 'bin/update-zsh-completions'];
  for (const rel of listFiles(SRC)) {
    if (
      rel.startsWith('.config/zsh/')
      && (rel.endsWith('.zsh') || path.basename(rel) === '.zshrc' || rel.endsWith('.example'))
    ) {
      targets.push(rel);
    }
  }
  assert.ok(targets.length >= 5, `应收集到足够的 zsh 脚本，实际只有: ${targets.join(', ')}`);
  for (const rel of targets) {
    const r = run('zsh', ['-n', path.join(SRC, rel)]);
    assert.equal(r.status, 0, `zsh -n 语法检查失败: ${rel}\n${r.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// 2. bash 语法：install.sh 与 tests/ 下所有 .sh 执行 bash -n
//
//    Windows 上 PATH 里的 bash.exe 通常是 C:\Windows\System32\bash.exe——那是
//    WSL 的启动器，不能用来跑脚本；真正的 bash 由 Git for Windows 提供（GitHub
//    的 windows runner 预装了 Git）。所以 Windows 上只按默认安装路径找 Git Bash，
//    找不到就跳过，绝不碰 PATH 上的 bash.exe。
// ---------------------------------------------------------------------------

// 解析用于语法检查的 bash：
//   ▸ 非 Windows：返回 'bash'（找不到时返回 null）；
//   ▸ Windows：依次检查 %ProgramFiles%\Git\bin\bash.exe 与
//     %ProgramFiles(x86)%\Git\bin\bash.exe（对应环境变量不存在时用默认安装
//     路径），存在就返回完整路径；都不存在返回 null。
function resolveBash() {
  if (process.platform !== 'win32') {
    return hasCommand('bash') ? 'bash' : null;
  }
  const candidates = [
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

test('第 1 层：bash 语法检查', (t) => {
  const bash = resolveBash();
  if (bash === null) {
    t.skip(
      process.platform === 'win32'
        ? 'PATH 上的 bash.exe 是 WSL 的启动器，且没有找到 Git Bash，跳过'
        : '未安装 bash，跳过',
    );
    return;
  }
  const targets = [
    'install.sh',
    ...listFiles(SRC).filter((rel) => rel.startsWith('tests/') && rel.endsWith('.sh')),
  ];
  assert.ok(targets.length >= 2, `应收集到 install.sh 与 tests 下的 .sh，实际: ${targets.join(', ')}`);
  for (const rel of targets) {
    const r = run(bash, ['-n', path.join(SRC, rel)]);
    assert.equal(r.status, 0, `bash -n 语法检查失败: ${rel}\n${r.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// 3. shellcheck：install.sh 与 tests/*.sh；没有 shellcheck 就跳过
// ---------------------------------------------------------------------------

test('第 1 层：shellcheck 静态检查', (t) => {
  if (!hasCommand('shellcheck')) {
    t.skip('未安装 shellcheck，跳过');
    return;
  }
  const targets = [
    path.join(SRC, 'install.sh'),
    ...listFiles(SRC)
      .filter((rel) => rel.startsWith('tests/') && rel.endsWith('.sh'))
      .map((rel) => path.join(SRC, rel)),
  ];
  const r = run('shellcheck', ['-S', 'warning', ...targets]);
  assert.equal(r.status, 0, `shellcheck 发现问题:\n${r.stdout}${r.stderr}`);
});

// ---------------------------------------------------------------------------
// 4. PowerShell 语法（Parser::ParseFile）+ PSScriptAnalyzer（有则用，没有则跳过）
// ---------------------------------------------------------------------------

test('第 1 层：PowerShell 语法与 PSScriptAnalyzer 检查', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  const ps1Files = listFiles(SRC).filter(
    (rel) => rel.endsWith('.ps1') || rel.endsWith('.ps1.example'),
  );

  // 语法检查：收集到的 .ps1 与 .ps1.example（如 local.ps1.example）逐个解析，
  // 两类后缀都要覆盖；一个都没有时无事可做，直接通过
  if (ps1Files.length > 0) {
    // 文件列表经 JSON 传入（避免任何 shell 引号/转义问题）
    const script = `
$files = '${JSON.stringify(ps1Files.map((rel) => path.join(SRC, rel)))}' | ConvertFrom-Json
$errors = @()
foreach ($f in $files) {
  $tokens = $null
  $parseErrors = $null
  [System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$parseErrors) | Out-Null
  if ($parseErrors) { $errors += $parseErrors }
}
if ($errors.Count -gt 0) {
  $errors | ForEach-Object {
    Write-Output ("语法错误: {0}:{1} {2}" -f $_.Extent.File, $_.Extent.StartLineNumber, $_.Message)
  }
  exit 1
}
exit 0
`;
    const r = run('pwsh', ['-NoProfile', '-Command', script]);
    assert.equal(r.status, 0, `PowerShell 语法错误:\n${r.stdout}${r.stderr}`);
  }

  // PSScriptAnalyzer：模块存在才执行；不存在时跳过这一步（不算失败）。
  // 逐个文件执行 Invoke-ScriptAnalyzer -Path，不过滤级别；取回全部诊断后，
  // 存在任意一条 Severity 为 Error 或 Warning 的诊断即判失败。
  const probe = run('pwsh', [
    '-NoProfile',
    '-Command',
    'if (Get-Module -ListAvailable -Name PSScriptAnalyzer) { exit 0 } else { exit 1 }',
  ]);
  if (probe.status === 0) {
    const script = `
$files = '${JSON.stringify(ps1Files.map((rel) => path.join(SRC, rel)))}' | ConvertFrom-Json
$hits = @()
foreach ($f in $files) {
  $results = @(Invoke-ScriptAnalyzer -Path $f)
  foreach ($d in $results) {
    if ($d.Severity -eq 'Error' -or $d.Severity -eq 'Warning') { $hits += $d }
  }
}
if ($hits.Count -gt 0) {
  $hits | ForEach-Object {
    Write-Output ("{0}:{1}: [{2}] {3}: {4}" -f $_.ScriptPath, $_.Line, $_.Severity, $_.RuleName, $_.Message)
  }
  exit 1
}
exit 0
`;
    const r = run('pwsh', ['-NoProfile', '-Command', script]);
    assert.equal(
      r.status,
      0,
      `PSScriptAnalyzer 发现 Error/Warning 级诊断:\n${r.stdout}${r.stderr}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 5. links.tsv 格式
// ---------------------------------------------------------------------------

test('第 1 层：links.tsv 格式检查', () => {
  const rows = readManifest();
  assert.ok(rows.length > 0, 'links.tsv 没有解析到任何数据行');
  const rawLines = readFileSync(path.join(SRC, 'links.tsv'), 'utf8').split('\n');
  const validPlatforms = new Set(['darwin', 'linux', 'windows', 'unix', 'all']);
  const seenDst = new Set();
  for (const row of rows) {
    const rawLine = rawLines[row.line - 1] ?? '';
    const nfields = rawLine.replace(/\r$/, '').split('\t').length;
    assert.ok(
      nfields === 2 || nfields === 3,
      `第 ${row.line} 行字段数应为 2 或 3，实际 ${nfields}`,
    );
    assert.notEqual(row.src, '', `第 ${row.line} 行源路径为空`);
    assert.notEqual(row.dst, '', `第 ${row.line} 行目标路径为空`);
    // 路径规则与 install.sh 的 validate_link_fields 保持一致，让问题在
    // 静态检查阶段就能定位：
    //   源路径不以 / 开头；目标路径不以 / 开头，且按 / 拆分后没有任何一段是 ..
    assert.ok(
      !row.src.startsWith('/'),
      `第 ${row.line} 行源路径必须是相对路径: ${row.src}`,
    );
    assert.ok(
      !row.dst.startsWith('/'),
      `第 ${row.line} 行目标路径必须是相对路径: ${row.dst}`,
    );
    assert.ok(
      !row.dst.split('/').includes('..'),
      `第 ${row.line} 行目标路径不允许包含 .. 段: ${row.dst}`,
    );
    for (const p of row.platforms) {
      assert.ok(validPlatforms.has(p), `第 ${row.line} 行平台不合法: ${p}`);
    }
    assert.ok(
      existsSync(path.join(SRC, row.src)),
      `第 ${row.line} 行源路径在仓库里不存在: ${row.src}`,
    );
    assert.ok(!seenDst.has(row.dst), `第 ${row.line} 行目标路径重复: ${row.dst}`);
    seenDst.add(row.dst);
  }
});

// ---------------------------------------------------------------------------
// 6. aliases.tsv 格式
// ---------------------------------------------------------------------------

test('第 1 层：aliases.tsv 格式检查', () => {
  const rows = readAliases();
  assert.ok(rows.length > 0, 'aliases.tsv 没有解析到任何数据行');

  // 原始文件里逐行校验字段数（2 或 3）与数据行数对得上
  const rawLines = readFileSync(path.join(SRC, 'aliases.tsv'), 'utf8').split('\n');
  const dataLineNos = [];
  for (let i = 0; i < rawLines.length; i++) {
    const first = (rawLines[i].split('\t')[0] ?? '').replace(/\r$/, '').replace(/^[\t ]+/, '');
    if (first === '' || first.startsWith('#')) continue;
    dataLineNos.push(i + 1);
  }
  assert.equal(
    rows.length,
    dataLineNos.length,
    'readAliases 解析出的行数与原始数据行数不一致',
  );
  for (const no of dataLineNos) {
    const n = rawLines[no - 1].replace(/\r$/, '').split('\t').length;
    assert.ok(n === 2 || n === 3, `第 ${no} 行字段数应为 2 或 3，实际 ${n}`);
  }

  const nameRe = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
  const validScopes = new Set(['zsh', 'pwsh', 'all', '']);
  const badChars = /["'|;&`$<>]/; // 双引号、单引号、管道、分号、and、反引号、美元、大小于
  const seen = new Set();
  for (const row of rows) {
    assert.ok(!seen.has(row.name), `第 ${row.line} 行别名重复: ${row.name}`);
    seen.add(row.name);
    assert.ok(validScopes.has(row.scope), `第 ${row.line} 行 scope 不合法: ${row.scope}`);
    assert.notEqual(row.command, '', `第 ${row.line} 行命令为空`);
    assert.ok(
      !badChars.test(row.command),
      `第 ${row.line} 行命令含禁用字符: ${row.command}`,
    );
  }

  // 名称合法 = 目录跳转别名（两个或更多个点：.. ... .... .....），
  // 或匹配上面定义的常规名称正则 nameRe。这 4 个以点开头的别名与其它
  // 名称一样参与上面的唯一性、scope 等校验。
  const dotJumpRe = /^\.{2,}$/;
  const badNames = rows
    .map((row) => row.name)
    .filter((n) => !dotJumpRe.test(n) && !nameRe.test(n));
  assert.deepEqual(badNames, [], `别名名称不合法: ${badNames.join(', ')}`);
});

// ---------------------------------------------------------------------------
// 7. 别名表能被 zsh 加载：干净环境里 source aliases.zsh 后
//    alias 内建的名称集合 == 表里 scope 不是 pwsh 的名称
// ---------------------------------------------------------------------------

test('第 1 层：别名表能被 zsh 正确加载', (t) => {
  if (!hasCommand('zsh')) {
    t.skip('未安装 zsh，跳过');
    return;
  }
  const expected = new Set(
    readAliases().filter((row) => row.scope !== 'pwsh').map((row) => row.name),
  );
  const tmp = makeTmp();
  const script = 'source "$DEV_CONFIG_ROOT/.config/zsh/aliases.zsh"; alias';
  const r = run('zsh', ['-fc', script], {
    cwd: tmp,
    env: { ...hermeticEnv(tmp), DEV_CONFIG_ROOT: SRC },
  });
  assert.equal(r.status, 0, `zsh 加载 aliases.zsh 失败:\n${r.stderr}`);
  // zsh 自带少量内置别名（run-help、which-command 等），先取不加载表时的基线
  const baseline = run('zsh', ['-fc', 'alias'], { cwd: tmp, env: hermeticEnv(tmp) });
  assert.equal(baseline.status, 0, 'zsh 取内置别名基线失败');
  const parseAliasNames = (out) =>
    out
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => l.slice(0, l.indexOf('=')));
  const builtinNames = new Set(parseAliasNames(baseline.stdout));
  // zsh 的 alias 输出形如 name='value'，取第一个 = 之前的名称
  const loaded = parseAliasNames(r.stdout).filter((n) => !builtinNames.has(n));
  assert.deepEqual(
    [...loaded].sort(),
    [...expected].sort(),
    'zsh 实际加载的别名集合（剔除内置别名后）与 aliases.tsv 不一致',
  );
});

// ---------------------------------------------------------------------------
// 8. pwsh 内置别名冲突：scope 包含 pwsh 的名称不得是内置别名
//    （内置 = 当前 pwsh 的 Get-Alias 结果 ∪ 测试内写死的 Windows 专属清单）
// ---------------------------------------------------------------------------

test('第 1 层：pwsh 别名不与内置别名冲突', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  const r = run('pwsh', ['-NoProfile', '-Command', '(Get-Alias).Name']);
  assert.equal(r.status, 0, `获取 pwsh 内置别名失败:\n${r.stderr}`);
  const builtin = new Set(
    r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
  );
  // 只在 Windows 上存在的内置别名清单
  for (const name of [
    'ls', 'cat', 'cp', 'mv', 'rm', 'rmdir', 'ps', 'kill', 'df', 'du', 'sort', 'tee',
    'clear', 'diff', 'sleep', 'curl', 'wget', 'pwd', 'echo', 'cd', 'man', 'mount',
    'popd', 'pushd',
  ]) {
    builtin.add(name);
  }
  const conflicts = readAliases()
    .filter((row) => row.scope !== 'zsh') // '' / all / pwsh 都包含 pwsh
    .map((row) => row.name)
    .filter((name) => builtin.has(name));
  assert.deepEqual(
    conflicts,
    [],
    `以下别名与 PowerShell 内置别名冲突: ${conflicts.join(', ')}`,
  );
});

// ---------------------------------------------------------------------------
// 8.5 别名表能被 pwsh 加载：干净环境里点号加载 aliases.ps1 后
//     新增的全局函数集合 == 表里 scope 不是 zsh 的名称
// ---------------------------------------------------------------------------

// pwshEnv 已移到 lib.mjs（link-ps.test.mjs 也要用），从这里导入。

test('第 1 层：别名表能被 pwsh 正确加载', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  const expected = readAliases().filter((row) => row.scope !== 'zsh').map((row) => row.name);
  const tmp = makeTmp();
  // 仓库位置经环境变量传入，脚本里用 $env:DEV_CONFIG_ROOT，不拼路径
  const script = `
$expected = '${JSON.stringify(expected)}' | ConvertFrom-Json
$samples = '${JSON.stringify(['gs', '..', 'gpush'])}' | ConvertFrom-Json
$before = @(Get-ChildItem function:) | ForEach-Object { $_.Name }
# 加载前：这些名称不得是 PowerShell 侧已存在的命令（别名/函数/cmdlet），
# 否则就是在覆盖内置命令；外部可执行程序（如 /usr/bin/grep）允许被有意覆盖
$preExisting = @($expected | Where-Object {
  $null -ne (Get-Command -Name $_ -CommandType Alias, Function, Cmdlet -ErrorAction SilentlyContinue)
})
. (Join-Path $env:DEV_CONFIG_ROOT '.config/powershell/aliases.ps1')
$after = @(Get-ChildItem function:) | ForEach-Object { $_.Name }
$added = @($after | Where-Object { $before -notcontains $_ })
$defs = @{}
foreach ($n in $samples) { $defs[$n] = (Get-Command -Name $n).Definition }
# zsh 专属名称不得被改动：gc 仍是 Get-Content 的别名；ls 不应变成函数
$gcDef = (Get-Alias -Name gc -ErrorAction SilentlyContinue).Definition
$lsIsFunction = $null -ne (Get-Command -Name ls -CommandType Function -ErrorAction SilentlyContinue)
@{
  added = $added
  preExisting = $preExisting
  defs = $defs
  gcDefinition = "$gcDef"
  lsIsFunction = [bool]$lsIsFunction
} | ConvertTo-Json -Depth 4 -Compress
`;
  const r = run('pwsh', ['-NoProfile', '-Command', script], {
    cwd: tmp,
    env: pwshEnv({ ...hermeticEnv(tmp), DEV_CONFIG_ROOT: SRC }),
  });
  assert.equal(r.status, 0, `pwsh 加载 aliases.ps1 失败:\n${r.stderr}`);
  const result = JSON.parse(r.stdout);
  assert.deepEqual(
    result.added.sort(),
    [...expected].sort(),
    'pwsh 实际加载的函数集合与 aliases.tsv（scope 非 zsh 的行）不一致',
  );
  assert.deepEqual(
    result.preExisting,
    [],
    `加载前以下名称已是 PowerShell 内置命令: ${result.preExisting.join(', ')}`,
  );
  assert.equal(result.gcDefinition, 'Get-Content', '加载后 zsh 专属别名 gc 被改动了');
  assert.equal(result.lsIsFunction, false, '加载后 zsh 专属名称 ls 被改动了');
  assert.ok(result.defs.gs.includes('git status'), `gs 的定义应包含 git status: ${result.defs.gs}`);
  assert.ok(result.defs['..'].includes('cd ..'), `.. 的定义应包含 cd ..: ${result.defs['..']}`);
  assert.ok(result.defs.gpush.includes('git push'), `gpush 的定义应包含 git push: ${result.defs.gpush}`);
});

// ---------------------------------------------------------------------------
// 8.6 profile.ps1 能在 pwsh 里加载：临时 HOME + -NoProfile 点号加载后
//     环境变量、函数、代理开关全部符合预期；再补一次「经过软链加载」
// ---------------------------------------------------------------------------

test('第 1 层：profile.ps1 能在 pwsh 里加载', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  const tmp = makeTmp();
  const repoReal = realpathSync(SRC);
  // 仓库位置经环境变量传入，脚本里用 $env:DEV_CONFIG_SRC，不拼路径。
  // greet_user 等输出用 $null = . 吞掉，保证 stdout 只剩末尾的 JSON。
  const script = `
$null = . (Join-Path $env:DEV_CONFIG_SRC '.config/powershell/profile.ps1')
$fnNames = @('mkcd', 'proxy_on', 'proxy_off', 'proxy_status', 'greet_user', 'myip', 'extract')
$fns = @{}
foreach ($n in $fnNames) {
    $c = Get-Command -Name $n -ErrorAction SilentlyContinue
    $fns[$n] = ($null -ne $c -and $c.CommandType -eq 'Function')
}
$null = proxy_on
$proxyOnHttpUpper = "$env:HTTP_PROXY"
$proxyOnHttpLower = "$env:http_proxy"
$null = proxy_off
$proxyOffHttpUpper = "$env:HTTP_PROXY"
$proxyOffHttpLower = "$env:http_proxy"
$localBin = Join-Path (Join-Path $env:HOME '.local') 'bin'
$localBinCount = @(($env:PATH -split [IO.Path]::PathSeparator) | Where-Object { $_ -eq $localBin }).Count
@{
  devConfigRoot = "$env:DEV_CONFIG_ROOT"
  functions = $fns
  starshipConfig = "$env:STARSHIP_CONFIG"
  proxyOnHttpUpper = $proxyOnHttpUpper
  proxyOnHttpLower = $proxyOnHttpLower
  proxyOffHttpUpper = $proxyOffHttpUpper
  proxyOffHttpLower = $proxyOffHttpLower
  localBinCount = $localBinCount
} | ConvertTo-Json -Depth 4 -Compress
`;
  const r = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: tmp,
    env: pwshEnv({ ...hermeticEnv(tmp), DEV_CONFIG_SRC: SRC }),
  });
  assert.equal(r.status, 0, `pwsh 加载 profile.ps1 失败:\n${r.stdout}${r.stderr}`);
  assert.equal(r.stderr, '', '加载 profile.ps1 不应产生错误输出');
  const result = JSON.parse(r.stdout);
  // DEV_CONFIG_ROOT == 被加载的 profile.ps1 所在目录上两级（realpath 后比较）：
  // profile.ps1 在 <仓库根>/.config/powershell/ 下，仓库根是其上两级，
  // aliases.tsv、bin/、.config/starship.toml 都以仓库根为基准。
  const profileDirReal = realpathSync(path.join(SRC, '.config', 'powershell'));
  assert.equal(
    realpathSync(result.devConfigRoot),
    path.dirname(path.dirname(profileDirReal)),
    'DEV_CONFIG_ROOT 不等于 profile.ps1 所在目录上两级的仓库根目录',
  );
  for (const [name, isFn] of Object.entries(result.functions)) {
    assert.ok(isFn, `加载后 ${name} 应为函数`);
  }
  assert.equal(
    realpathSync(result.starshipConfig),
    path.join(repoReal, '.config', 'starship.toml'),
    'STARSHIP_CONFIG 应指向仓库里的 .config/starship.toml',
  );
  assert.equal(result.proxyOnHttpUpper, 'http://127.0.0.1:6152', 'proxy_on 后 HTTP_PROXY 不是默认代理地址');
  assert.equal(result.proxyOnHttpLower, 'http://127.0.0.1:6152', 'proxy_on 后 http_proxy 不是默认代理地址');
  assert.equal(result.proxyOffHttpUpper, '', 'proxy_off 后 HTTP_PROXY 未清空');
  assert.equal(result.proxyOffHttpLower, '', 'proxy_off 后 http_proxy 未清空');
  const localBin = path.join(tmp, '.local', 'bin');
  assert.equal(result.localBinCount, 1, `PATH 里 ${localBin} 应恰好出现一次，实际 ${result.localBinCount} 次`);

  // --- 经过软链加载：软链路径访问时 DEV_CONFIG_ROOT 仍应是仓库真实路径 ---
  const linkHome = makeTmp();
  mkdirSync(path.join(linkHome, '.config'), { recursive: true });
  // junction 类型：Windows 上建目录符号链接需要特权、建 junction 不需要；
  // 其它平台上类型参数被忽略（就是普通目录软链）。
  symlinkSync(path.join(SRC, '.config', 'powershell'), path.join(linkHome, '.config', 'powershell'), 'junction');
  const linkScript = `
$null = . (Join-Path $env:DEV_CONFIG_LINK_DIR 'profile.ps1')
"$env:DEV_CONFIG_ROOT" | ConvertTo-Json -Compress
`;
  const r2 = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', linkScript], {
    cwd: linkHome,
    env: pwshEnv({
      ...hermeticEnv(linkHome),
      DEV_CONFIG_LINK_DIR: path.join(linkHome, '.config', 'powershell'),
    }),
  });
  assert.equal(r2.status, 0, `pwsh 经软链加载 profile.ps1 失败:\n${r2.stdout}${r2.stderr}`);
  assert.equal(r2.stderr, '', '经软链加载 profile.ps1 不应产生错误输出');
  // Windows 上 .NET 解析 junction 得到的字符串可能与 Node 规范化的字符串有
  // 大小写 / 短路径差异，两边都先 realpathSync 再比较（Linux 上恒等）
  assert.equal(
    realpathSync(JSON.parse(r2.stdout)),
    repoReal,
    '经过软链加载时 DEV_CONFIG_ROOT 应仍是仓库的真实路径',
  );
});

// ---------------------------------------------------------------------------
// 8.7 profile.ps1 的交互式判定：宿主名单从代码里取出来核对，判定条件必须齐全。
//     ▸ 宿主名依据: PowerShell/vscode-powershell 的 src/session.ts 以
//       -HostName 'Visual Studio Code Host' 启动集成终端；不带空格的名字不存在。
//     ▸ 为什么用文本断言钉住 [Environment]::UserInteractive: 它在 Linux 容器
//       里恒为真，把它从判定里删掉后行为测试（8.8 / 重定向用例 / 8.9）全都
//       发现不了，只有这里的文本断言能抓住这类变异。
// ---------------------------------------------------------------------------

test('第 1 层：profile.ps1 的交互式判定条件齐全且宿主名准确', () => {
  const text = readFileSync(path.join(SRC, '.config', 'powershell', 'profile.ps1'), 'utf8');

  // 宿主名单从代码里取而不是全文查找：匹配 @(...) -contains $Host.Name 这一段，
  // 取出括号里所有单引号包住的名字，必须恰好是这两个（顺序也要一致）
  const hostMatch = text.match(/@\(([^)]*)\)\s*-contains\s+\$Host\.Name/);
  assert.ok(hostMatch, 'profile.ps1 里应存在 @(…) -contains $Host.Name 的宿主判定');
  const hosts = [...hostMatch[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
  assert.deepEqual(
    hosts,
    ['ConsoleHost', 'Visual Studio Code Host'],
    `宿主名单应恰好是 ConsoleHost 与 Visual Studio Code Host，实际: ${JSON.stringify(hosts)}`,
  );
  assert.ok(
    !text.includes('VisualStudioCode Host'),
    "profile.ps1 里不应包含不存在的宿主名 'VisualStudioCode Host'",
  );

  // 取「## 六、」到「## 七、」之间的判定段：四个判定条件缺一不可。
  // UserInteractive 在 Linux 容器里恒为真，删掉它行为测试发现不了，
  // 所以连同两个重定向条件一起在这里用文本断言钉住
  const sectionStart = text.indexOf('## 六、');
  const sectionEnd = text.indexOf('## 七、');
  assert.ok(
    sectionStart !== -1 && sectionEnd !== -1 && sectionStart < sectionEnd,
    'profile.ps1 里应存在「## 六、」与「## 七、」小节标记',
  );
  const section = text.slice(sectionStart, sectionEnd);
  // 只看去掉注释行之后的代码：第六节的注释正文里也出现了条件名（比如
  // 「[Environment]::UserInteractive 为真」），若对整段做文本断言，只删代码行、
  // 留着注释的变异照样能通过，钉不住。保留「去掉行首空白后不以 # 开头」的行。
  const sectionCode = section
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  for (const cond of [
    '[Environment]::UserInteractive',
    '-not [Console]::IsInputRedirected',
    '-not [Console]::IsOutputRedirected',
  ]) {
    assert.ok(sectionCode.includes(cond), `交互式判定段（六、七之间）的代码里应包含条件: ${cond}`);
  }
});

// ---------------------------------------------------------------------------
// 8.75 profile.ps1 只在非 Windows 上设置 XDG 目录变量（文本断言，不依赖 pwsh）。
//     ▸ 原因: mise 在 Windows 上同样读取 XDG_DATA_HOME / XDG_CONFIG_HOME，会
//       据此改变数据 / 配置目录的位置；安装脚本不带 profile 运行，两边会指向
//       不同的目录。Windows 上补出这些变量会让加载了 profile 的会话找不到已
//       安装的工具。四个赋值必须都位于 if (-not $IsWindows) { } 块之内。
//     ▸ 为什么用文本断言: 该问题只在真实 Windows 的安装冒烟里暴露（Linux /
//       macOS 上 XDG 默认值恰好就是 mise 的默认目录），行为测试覆盖不到。
// ---------------------------------------------------------------------------

test('第 1 层：profile.ps1 只在非 Windows 上设置 XDG 目录变量', () => {
  const text = readFileSync(path.join(SRC, '.config', 'powershell', 'profile.ps1'), 'utf8');
  // 只看去掉注释行之后的代码：注释里也会出现变量名，只删代码、留注释的
  // 变异照样要被抓住
  const code = text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  const guard = 'if (-not $IsWindows) {';
  const start = code.indexOf(guard);
  assert.ok(start !== -1, 'profile.ps1 里应存在 if (-not $IsWindows) { 的平台判定');
  const end = code.indexOf('\n}', start);
  assert.ok(end !== -1, 'if (-not $IsWindows) { 块应有独立的收尾 }');
  const block = code.slice(start, end);
  for (const name of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
    const assignment = `$env:${name}`;
    assert.ok(code.includes(assignment), `profile.ps1 里应存在 ${assignment} 的赋值`);
    assert.ok(
      block.includes(assignment),
      `${assignment} 的赋值应在 if (-not $IsWindows) 块之内（Windows 上不设置 XDG 变量）`,
    );
  }
});

// ---------------------------------------------------------------------------
// 8.8 / 8.8b / 8.9 交互式判定的行为测试。profile.ps1 第六节要求四个条件同时成立
//     （宿主 / UserInteractive / stdin 未重定向 / stdout 未重定向），按调用
//     形态拆成三条：
//       8.8  脚本式 pwsh 调用（-Command，stdin/stdout 都是管道）→ 不走交互式配置；
//       8.8b stdin 或 stdout 一端重定向（伪终端 + 重定向，需要 script）→ 不走；
//       8.9  纯伪终端（需要 script）→ 走。
//     伪终端用 util-linux 的 script 实现；没有 script 时 8.8 仍然可跑，
//     8.8b 与 8.9 整体跳过。
// ---------------------------------------------------------------------------

// 探测脚本：点号加载 profile.ps1 后输出一行 GATE_RESULT <json>，报告
// PSReadLine 是否被加载（= profile.interactive.ps1 是否被加载）、
// MaximumHistoryCount（交互式配置显式设为 32767，裸 pwsh 默认 4096）以及
// 欢迎语有没有被执行（profile.interactive.ps1 最后一行 greet_user 会把
// 「欢迎回来」写进输出；点号加载的全部输出被 $probeOut 接住后在这里检查）。
// (a)(b) 的内联脚本与 probe.ps1 共用这份内容。
// 注意顺序：必须在调用 Get-PSReadLineOption 之前先取 Get-Module PSReadLine
// 的结果——PowerShell 的命令发现会因 Get-PSReadLineOption 自动导入 PSReadLine
// 模块，顺序颠倒会让加载判定恒为真。
const gateProbeSource = [
  "$probeOut = . (Join-Path $env:DEV_CONFIG_SRC '.config/powershell/profile.ps1')",
  '$psReadLineLoaded = [bool](Get-Module PSReadLine)',
  "$editMode = try { [string](Get-PSReadLineOption).EditMode } catch { 'n/a' }",
  '$greeted = ((@($probeOut) | ForEach-Object { [string]$_ }) -join "`n").Contains(\'欢迎回来\')',
  "Write-Output ('GATE_RESULT ' + (@{ psReadLineLoaded = $psReadLineLoaded; editMode = $editMode; maximumHistoryCount = $MaximumHistoryCount; greeted = $greeted } | ConvertTo-Json -Compress))",
].join('\n');

// 把探测脚本写进临时目录（容器里仓库 /src 只读挂载，不能往仓库里写）
function writeProbeScript(tmp) {
  const probe = path.join(tmp, 'probe.ps1');
  writeFileSync(probe, gateProbeSource);
  return probe;
}

// 从 pwsh 输出里取出 GATE_RESULT 那一行并解析成对象。伪终端输出可能在
// GATE_RESULT 前面粘上终端转义序列（如 PSReadLine 初始化终端时输出的
// \x1b[?1h=），所以按「包含」定位、取标记之后的 JSON；\r 也先去掉。
function parseGateResult(stdout) {
  const marker = 'GATE_RESULT ';
  const line = stdout
    .split('\n')
    .map((l) => l.replace(/\r/g, ''))
    .find((l) => l.includes(marker));
  assert.ok(line, `pwsh 输出里没有 GATE_RESULT 行:\n${stdout}`);
  return JSON.parse(line.slice(line.indexOf(marker) + marker.length));
}

test('第 1 层：脚本式 pwsh 调用不加载交互式配置', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  const tmp = makeTmp();
  const env = pwshEnv({ ...hermeticEnv(tmp), DEV_CONFIG_SRC: SRC, TERM: 'xterm-256color' });

  // 断言一次脚本式（管道）调用的全部验收条件：退出码 0、stderr 为空、
  // PSReadLine 未被加载、MaximumHistoryCount 仍是裸 pwsh 的默认 4096、
  // 欢迎语没被执行也没出现在输出里
  const assertScriptStyle = (label, r, outputText, gate) => {
    assert.equal(r.status, 0, `${label}: 退出码应为 0:\n${r.stdout}${r.stderr}`);
    assert.equal(r.stderr, '', `${label}: stderr 应为空:\n${r.stderr}`);
    assert.equal(gate.psReadLineLoaded, false, `${label}: PSReadLine 不应被加载`);
    assert.equal(
      gate.maximumHistoryCount,
      4096,
      `${label}: MaximumHistoryCount 应还是裸 pwsh 的默认值 4096，实际: ${gate.maximumHistoryCount}`,
    );
    assert.equal(gate.greeted, false, `${label}: 欢迎语不应被执行`);
    assert.ok(!outputText.includes('欢迎回来'), `${label}: 输出不应包含欢迎语:\n${outputText}`);
  };

  // (a) -NonInteractive：stdin/stdout/stderr 都是 run() 的管道
  const ra = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', gateProbeSource], {
    cwd: tmp,
    env,
  });
  assertScriptStyle('(a) pwsh -NonInteractive -Command', ra, ra.stdout, parseGateResult(ra.stdout));

  // (b) 不带 -NonInteractive：VS Code 任务用的形式（stdin 仍是管道）
  const rb = run('pwsh', ['-NoProfile', '-Command', gateProbeSource], { cwd: tmp, env });
  assertScriptStyle('(b) pwsh -Command（VS Code 任务）', rb, rb.stdout, parseGateResult(rb.stdout));
});

test('第 1 层：stdin 或 stdout 一端重定向时不加载交互式配置', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  // 两种形态都需要伪终端：没有 script 时在测试一开始就跳过
  if (!hasCommand('script')) {
    t.skip('未安装 script，无法分配伪终端，跳过');
    return;
  }
  const tmp = makeTmp();
  const probe = writeProbeScript(tmp);
  const env = pwshEnv({ ...hermeticEnv(tmp), DEV_CONFIG_SRC: SRC, TERM: 'xterm-256color' });

  // script 自己的 stdin 接 /dev/null，不会因为父进程的管道不关闭而挂住；
  // timeout 60 提供超时保护。伪终端形态下 pwsh 的 stderr 会被终端合并进
  // 输出，run() 看到的 stderr 形同空转，所以 pwsh 的 stderr 统一用 2>
  // 重定向到临时目录下的文件，事后断言文件为空。
  const ptyRun = (pwshCommand) =>
    run('bash', ['-c', 'timeout 60 script -qec "$1" /dev/null </dev/null', '-', pwshCommand], {
      cwd: tmp,
      env,
    });

  // 断言一次「伪终端 + 一端重定向」调用的全部验收条件：退出码 0、
  // pwsh 的 stderr 文件为空、PSReadLine 未被加载、MaximumHistoryCount
  // 仍是默认 4096、欢迎语没被执行也没出现在输出里
  const assertRedirectStyle = (label, r, outputText, errFile, gate) => {
    assert.equal(r.status, 0, `${label}: 退出码应为 0:\n${r.stdout}${r.stderr}`);
    const errContent = readFileSync(errFile, 'utf8');
    assert.equal(
      errContent,
      '',
      `${label}: pwsh 的 stderr 文件应为空（stderr 用 2> 收集进文件，伪终端形态下 run 的 stderr 是空转）:\n${errContent}`,
    );
    assert.equal(gate.psReadLineLoaded, false, `${label}: PSReadLine 不应被加载`);
    assert.equal(
      gate.maximumHistoryCount,
      4096,
      `${label}: MaximumHistoryCount 应还是裸 pwsh 的默认值 4096，实际: ${gate.maximumHistoryCount}`,
    );
    assert.equal(gate.greeted, false, `${label}: 欢迎语不应被执行`);
    assert.ok(!outputText.includes('欢迎回来'), `${label}: 输出不应包含欢迎语:\n${outputText}`);
  };

  // (c) stdout 重定向到文件、stdin 是伪终端；结果从输出文件里读
  const outFileC = path.join(tmp, 'gate-c-stdout.txt');
  const errFileC = path.join(tmp, 'gate-c-stderr.txt');
  const rc = ptyRun(`pwsh -NoProfile -File '${probe}' > '${outFileC}' 2> '${errFileC}'`);
  const fileOut = readFileSync(outFileC, 'utf8');
  assertRedirectStyle(
    '(c) stdout 重定向到文件、stdin 是伪终端',
    rc,
    fileOut,
    errFileC,
    parseGateResult(fileOut),
  );

  // (d) stdin 重定向为 /dev/null、stdout 是伪终端；结果从 run 的 stdout 里取
  const errFileD = path.join(tmp, 'gate-d-stderr.txt');
  const rd = ptyRun(`pwsh -NoProfile -File '${probe}' < /dev/null 2> '${errFileD}'`);
  assertRedirectStyle(
    '(d) stdin 重定向为 /dev/null、stdout 是伪终端',
    rd,
    rd.stdout,
    errFileD,
    parseGateResult(rd.stdout),
  );
});

test('第 1 层：伪终端里的 pwsh 会加载交互式配置', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  if (!hasCommand('script')) {
    t.skip('未安装 script，无法分配伪终端，跳过');
    return;
  }
  const tmp = makeTmp();
  const probe = writeProbeScript(tmp);
  const env = pwshEnv({ ...hermeticEnv(tmp), DEV_CONFIG_SRC: SRC, TERM: 'xterm-256color' });
  // stderr 用 2> 收集进临时目录下的文件：伪终端会把 stderr 合并进终端输出，
  // run() 的 stderr 在这个形态下是空转，只能靠文件断言 pwsh 没有错误输出
  const errFile = path.join(tmp, 'gate-pty-stderr.txt');
  const r = run(
    'bash',
    ['-c', 'timeout 60 script -qec "$1" /dev/null </dev/null', '-', `pwsh -NoProfile -File '${probe}' 2> '${errFile}'`],
    { cwd: tmp, env },
  );
  assert.equal(r.status, 0, `伪终端里运行 pwsh 失败:\n${r.stdout}${r.stderr}`);
  const errContent = readFileSync(errFile, 'utf8');
  assert.equal(errContent, '', `伪终端里 pwsh 的 stderr 文件应为空:\n${errContent}`);
  const gate = parseGateResult(r.stdout);
  assert.equal(gate.psReadLineLoaded, true, '伪终端里 PSReadLine 应被加载（交互式配置应生效）');
  assert.equal(
    gate.maximumHistoryCount,
    32767,
    `MaximumHistoryCount 应为 profile.interactive.ps1 设置的 32767，实际: ${gate.maximumHistoryCount}`,
  );
  assert.equal(gate.greeted, true, '欢迎语应被执行（greet_user 的输出应包含欢迎回来）');
  // 不断言 editMode === 'Emacs'：裸 pwsh 的默认 EditMode 就是 Emacs，
  // 这条断言没有区分度（删掉交互式配置里的设置它也照样通过）。
});

// ---------------------------------------------------------------------------
// 9. JSON：仓库里每个 .json 文件都能被 JSON.parse 解析
// ---------------------------------------------------------------------------

test('第 1 层：JSON 文件可解析', () => {
  const jsonFiles = listFiles(SRC).filter((rel) => rel.endsWith('.json'));
  for (const rel of jsonFiles) {
    assert.doesNotThrow(
      () => JSON.parse(readFileSync(path.join(SRC, rel), 'utf8')),
      `JSON 解析失败: ${rel}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 9.5 Windows Terminal 片段：GUID（UUID v5，命名空间 + 配置文件名的
//     不带 BOM 的 UTF-16LE）与配色方案与 install.ps1 里的字体族名一致
// ---------------------------------------------------------------------------

// UUID v5（SHA-1）：输入 = 命名空间的 16 字节 + 名字的不带 BOM 的 UTF-16LE
// 字节；再把版本号设为 5、variant 位设为 RFC 4122。返回带花括号的大写形式
// （Windows Terminal 的写法；比较时统一小写）。
function uuidv5(namespaceHex, name) {
  const nsBytes = Buffer.from(namespaceHex.replace(/-/g, ''), 'hex');
  const nameBytes = Buffer.from(name, 'utf16le');
  const hash = createHash('sha1').update(nsBytes).update(nameBytes).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  const id = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
  return `{${id.toUpperCase()}}`;
}

// Windows Terminal 用来自动生成 profile 的命名空间 UUID
const WT_NAMESPACE = '2bde4a90-d05f-401c-9492-e40884ead1d8';
// 六种安装方式下 PowerShell 7 配置文件的自动生成名字
const PS_PROFILE_NAMES = [
  'PowerShell',
  'PowerShell (msix)',
  'PowerShell Preview',
  'PowerShell Preview (msix)',
  'PowerShell (dotnet global)',
  'PowerShell (scoop)',
];

test('第 1 层：Windows Terminal 片段的 GUID 与配色正确', () => {
  // 先自检 uuidv5：文档里的示例 Ubuntu -> {2c4de342-38b7-51cf-b940-2309a097f518}
  assert.equal(
    uuidv5(WT_NAMESPACE, 'Ubuntu').toLowerCase(),
    '{2c4de342-38b7-51cf-b940-2309a097f518}',
    'uuidv5 自检失败（应与文档示例一致）',
  );

  const fragment = JSON.parse(
    readFileSync(path.join(SRC, '.config', 'windows-terminal', 'dev-config.json'), 'utf8'),
  );
  assert.equal(fragment.schemes.length, 1, 'schemes 应恰好有一个配色方案');
  assert.equal(fragment.profiles.length, PS_PROFILE_NAMES.length, 'profiles 应覆盖六个 PowerShell 配置文件');

  // 六个 updates（排序后）等于六个配置文件名算出的 GUID（排序后）
  const expectedGuids = PS_PROFILE_NAMES.map((n) => uuidv5(WT_NAMESPACE, n).toLowerCase()).sort();
  const updates = fragment.profiles.map((p) => String(p.updates).toLowerCase()).sort();
  assert.deepEqual(updates, expectedGuids, '六个 updates GUID 与配置文件名算出的 UUID v5 不一致');

  // 每个元素的 colorScheme 等于 schemes[0].name；font.face 是 Maple Mono NF CN
  for (const p of fragment.profiles) {
    assert.equal(p.colorScheme, fragment.schemes[0].name, `updates=${p.updates} 的 colorScheme 不一致`);
    assert.equal(p.font.face, 'Maple Mono NF CN', `updates=${p.updates} 的 font.face 不一致`);
  }

  // 配色方案：16 个颜色键 + background/foreground/cursorColor/selectionBackground，
  // 每个值都是 #rrggbb
  const scheme = fragment.schemes[0];
  const colorKeys = [
    'black', 'red', 'green', 'yellow', 'blue', 'purple', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue',
    'brightPurple', 'brightCyan', 'brightWhite',
  ];
  for (const key of [...colorKeys, 'background', 'foreground', 'cursorColor', 'selectionBackground']) {
    assert.ok(
      typeof scheme[key] === 'string' && /^#[0-9a-f]{6}$/.test(scheme[key]),
      `配色方案的 ${key} 应为 #rrggbb 形式，实际: ${scheme[key]}`,
    );
  }
  assert.equal(typeof scheme.name, 'string', '配色方案应有 name');

  // font.face 与 install.ps1 里 $script:FontFiles 的族名一致（防止两处各改各的）
  const ps1 = readFileSync(path.join(SRC, 'install.ps1'), 'utf8');
  const fontFilesMatch = ps1.match(/\$script:FontFiles = \[ordered\]@\{([\s\S]*?)\n\}/);
  assert.ok(fontFilesMatch, 'install.ps1 里应存在 $script:FontFiles 定义');
  const regNames = [...fontFilesMatch[1].matchAll(/'MapleMono-[^']*\.ttf'\s*=\s*'([^']*)'/g)].map((m) => m[1]);
  assert.equal(regNames.length, 4, `$script:FontFiles 应有四个字重，实际: ${JSON.stringify(regNames)}`);
  const families = [...new Set(regNames.map(
    (v) => v.replace(/ \(TrueType\)$/, '').replace(/ (Bold Italic|Italic|Bold)$/, ''),
  ))];
  assert.deepEqual(
    families,
    ['Maple Mono NF CN'],
    `四个值名去掉后缀后应是同一个族名 Maple Mono NF CN，实际: ${JSON.stringify(families)}`,
  );
  assert.equal(fragment.profiles[0].font.face, families[0], '片段里的 font.face 应与 install.ps1 的字体族名一致');

  // $script:FontSha256 是 64 位小写十六进制；$script:FontUrl 含 /<版本>/ 目录段
  // 和 MapleMono-NF-CN.zip
  assert.ok(
    /\$script:FontSha256 = '[0-9a-f]{64}'/.test(ps1),
    "install.ps1 里 $script:FontSha256 应为 64 位小写十六进制",
  );
  const versionMatch = ps1.match(/\$script:FontVersion = '([^']*)'/);
  assert.ok(versionMatch, 'install.ps1 里应存在 $script:FontVersion');
  const urlMatch = ps1.match(/\$script:FontUrl = '([^']*)'/);
  assert.ok(urlMatch, 'install.ps1 里应存在 $script:FontUrl');
  assert.ok(
    urlMatch[1].includes(`/${versionMatch[1]}/`),
    `FontUrl 应包含 /${versionMatch[1]}/ 目录段: ${urlMatch[1]}`,
  );
  assert.ok(
    urlMatch[1].includes('MapleMono-NF-CN.zip'),
    `FontUrl 应包含 MapleMono-NF-CN.zip: ${urlMatch[1]}`,
  );
});

// ---------------------------------------------------------------------------
// 10. TOML：mise.toml 与 .config/mise/config.toml 用 python3 tomllib 解析
// ---------------------------------------------------------------------------

test('第 1 层：TOML 文件可解析', (t) => {
  if (!hasCommand('python3')) {
    t.skip('未安装 python3，跳过');
    return;
  }
  const files = ['mise.toml', '.config/mise/config.toml'];
  for (const rel of files) {
    // -I 隔离模式：忽略 PYTHONPATH 与当前目录，防止 import 被劫持
    const r = run('python3', [
      '-I',
      '-c',
      'import sys, tomllib; tomllib.load(open(sys.argv[1], "rb"))',
      path.join(SRC, rel),
    ]);
    assert.equal(r.status, 0, `TOML 解析失败: ${rel}\n${r.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// 11. myip 单元测试（注入 fetch，不联网）
// ---------------------------------------------------------------------------

test('第 1 层：bin/myip.mjs 单元行为', async () => {
  const modUrl = pathToFileURL(path.join(SRC, 'bin', 'myip.mjs')).href;

  // --- 导入本身不产生任何输出、不联网：先替换 console 与全局 fetch ---
  const output = [];
  const fetched = [];
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  const origFetch = globalThis.fetch;
  console.log = (...a) => output.push(a.map(String).join(' '));
  console.error = (...a) => output.push(a.map(String).join(' '));
  console.warn = (...a) => output.push(a.map(String).join(' '));
  globalThis.fetch = (url) => {
    fetched.push(String(url));
    throw new Error('测试期间不允许联网');
  };
  let mod;
  try {
    mod = await import(modUrl);
  } finally {
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
    globalThis.fetch = origFetch;
  }
  assert.equal(output.join('\n'), '', '导入 myip.mjs 时产生了控制台输出');
  assert.equal(fetched.length, 0, '导入 myip.mjs 时发起了网络请求');

  // --- 每个解析函数：典型响应返回 { ip, location }，无法解析返回 null ---
  const ip138Html =
    '<!doctype html><html><body>您的IP是 <a href="#" target="_blank">9.9.9.9</a>'
    + '<div>来自：北京 联通</div></body></html>';
  const cases = [
    ['parseIpip', '当前 IP：1.2.3.4  来自于：中国 广东 深圳 电信', { ip: '1.2.3.4', location: '中国 广东 深圳 电信' }],
    ['parseIpip', '这里没有任何 IP 信息', null],
    ['parseIp138', ip138Html, { ip: '9.9.9.9', location: '北京 联通' }],
    ['parseSpeedtest', '{"code":0,"ip":"2.2.2.2","country":"中国","province":"广东","isp":"电信"}', { ip: '2.2.2.2', location: '中国 广东 电信' }],
    ['parseSpeedtest', '{"code":1,"msg":"fail"}', null],
    ['parseMyipLa', '{"ip":"3.3.3.3","country_name":"中国","province":"中国"}', { ip: '3.3.3.3', location: '中国' }],
    ['parseMyipLa', '{"ip":"not-an-ip","country_name":"中国","province":"广东"}', null],
    ['parseIfconfig', '{"ip_addr":"4.4.4.4"}', { ip: '4.4.4.4', location: '' }],
    ['parseIfconfig', '{"ip_addr":"nope"}', null],
    ['parseIpify', '{"ip":"5.5.5.5"}', { ip: '5.5.5.5', location: '' }],
    ['parseIpify', '{"ip":"5.5.5"}', null],
    ['parseIpSb', '6.6.6.6\n', { ip: '6.6.6.6', location: '' }],
    ['parseIpSb', 'definitely not an ip', null],
    ['parseIpinfo', '{"ip":"7.7.7.7","city":"深圳","region":"广东","country":"中国"}', { ip: '7.7.7.7', location: '深圳, 广东, 中国' }],
    ['parseIpinfo', '{"city":"深圳"}', null],
  ];
  for (const [fn, input, expected] of cases) {
    const got = mod[fn](input);
    assert.deepEqual(got, expected, `${fn} 对典型输入的解析结果不符合预期`);
  }

  // --- parseIp138 的失败是抛出 ParseError，message 各不相同 ---
  assert.throws(
    () => mod.parseIp138('   \n   '),
    (e) => e instanceof mod.ParseError && e.message === '无响应数据',
    '空输入应抛 ParseError: 无响应数据',
  );
  assert.throws(
    () => mod.parseIp138('short'),
    (e) => e instanceof mod.ParseError && e.message === '响应过短',
    '过短输入应抛 ParseError: 响应过短',
  );
  assert.throws(
    () => mod.parseIp138('这是一个很长的页面但没有 target="_blank" IP 链接。'.repeat(6)),
    (e) => e instanceof mod.ParseError && e.message === '解析失败',
    '无法解析应抛 ParseError: 解析失败',
  );

  // --- services 数组：8 项，3 国内 + 5 国外 ---
  assert.equal(mod.services.length, 8, 'services 应为 8 项');
  assert.equal(
    mod.services.filter((s) => s.group === 'domestic').length,
    3,
    'domestic 服务应为 3 项',
  );
  assert.equal(
    mod.services.filter((s) => s.group === 'international').length,
    5,
    'international 服务应为 5 项',
  );

  // --- IPInfo.IO 的 url()：无参数不带 token，带 token 时 URL 编码后拼上 ---
  const ipinfo = mod.services.find((s) => s.name === 'IPInfo.IO');
  assert.ok(ipinfo, 'services 里应有 IPInfo.IO');
  assert.equal(ipinfo.url(), 'https://ipinfo.io/json', '不带参数时 url() 不应携带 token');
  assert.equal(
    ipinfo.url('abc 123/def&x=y'),
    `https://ipinfo.io/json?token=${encodeURIComponent('abc 123/def&x=y')}`,
    '带 token 时 url() 应做 URL 编码后拼接',
  );

  // --- queryService：注入的 fetch 抛错时返回 ok:false，不抛异常 ---
  const result = await mod.queryService(mod.services[0], {
    fetchImpl: async () => {
      throw new Error('模拟网络错误');
    },
  });
  assert.equal(result.ok, false, 'fetch 抛错时 queryService 应返回 ok:false');
});

// ---------------------------------------------------------------------------
// 12. 机密扫描：遍历仓库里的文本文件，出现任一模式即失败
// ---------------------------------------------------------------------------

test('第 1 层：机密扫描', () => {
  const patterns = [
    { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, desc: 'PEM 私钥头' },
    { re: /ghp_[A-Za-z0-9]{36}/, desc: 'ghp_ 开头的 token' },
    { re: /github_pat_[A-Za-z0-9_]{20,}/, desc: 'github_pat_ 开头的 token' },
    { re: /sk-[A-Za-z0-9_-]{32,}/, desc: 'sk- 开头的密钥' },
    { re: /AKIA[A-Z0-9]{16}/, desc: 'AKIA 开头的访问密钥' },
    // URL 查询串里的 token / access_token / api_key / key 后跟 16 位以上的值
    { re: /[?&](?:token|access_token|api_key|key)=[A-Za-z0-9_.~%+-]{16,}/, desc: 'URL 查询串里的密钥' },
  ];
  // 同一行里出现 3 个或更多 14 位以上的十六进制串
  const looksHex = (line) => (line.match(/[0-9a-fA-F]{14,}/g) ?? []).length >= 3;

  const findings = [];
  for (const rel of listTextFiles()) {
    const content = readFileSync(path.join(SRC, rel), 'utf8');
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      for (const { re, desc } of patterns) {
        if (re.test(lines[i])) findings.push(`${rel}:${i + 1}: ${desc}`);
      }
      if (looksHex(lines[i])) findings.push(`${rel}:${i + 1}: 一行内出现 3 个以上 14 位十六进制串`);
    }
  }
  assert.deepEqual(findings, [], `发现疑似机密:\n${findings.join('\n')}`);
});

// ---------------------------------------------------------------------------
// 13. .gitignore 覆盖：在仓库副本里用 git check-ignore 确认生成的文件都被忽略
// ---------------------------------------------------------------------------

test('第 1 层：.gitignore 覆盖生成的本机文件', () => {
  const tmp = makeTmp();
  const copy = copyRepo(path.join(tmp, 'repo'));
  const targets = [
    '.config/zsh/local.zsh',
    '.config/powershell/local.ps1',
    '.config/git/os.conf',
    '.config/git/identity.conf',
    '.config/git/local.conf',
    '.config/linearmouse/linearmouse.json',
    'local/after-install.sh',
  ];
  for (const rel of targets) {
    // --no-index：副本连 .git 一起复制，index 里可能还留着刚从工作区删除的
    // .config/linearmouse/linearmouse.json（删除尚未提交时）。本项检查的是
    // .gitignore 的规则覆盖，与 index 状态无关，所以不查 index。
    const r = run('git', ['-c', 'safe.directory=*', 'check-ignore', '-q', '--no-index', '--', rel], {
      cwd: copy,
    });
    assert.equal(r.status, 0, `应被 .gitignore 忽略但未忽略: ${rel}`);
  }
});

// ---------------------------------------------------------------------------
// 14. 换行符：仓库里的文本文件都不含回车符 \r
// ---------------------------------------------------------------------------

test('第 1 层：文本文件不含回车符', () => {
  const offenders = [];
  for (const rel of listTextFiles()) {
    if (readFileSync(path.join(SRC, rel), 'utf8').includes('\r')) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [], `以下文本文件包含 \\r（应为 LF）:\n${offenders.join('\n')}`);
});
