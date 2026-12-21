// ==============================================================================
// static.test.mjs —— 第 1 层：静态检查
//
// 只做静态分析，不联网、不改仓库；需要写文件的操作一律在临时目录里进行。
// 用 Node 内置的 node:test 运行；部分检查依赖可选工具（shellcheck / pwsh /
// python3），工具缺失时对应测试整体跳过。
// ==============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SRC,
  makeTmp,
  copyRepo,
  hermeticEnv,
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
// 1. zsh 语法：.zshenv、.config/zsh 下所有 .zsh / .zshrc（含 .example）、
//    bin/update-zsh-completions 逐个执行 zsh -n
// ---------------------------------------------------------------------------

test('第 1 层：zsh 语法检查', () => {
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
// ---------------------------------------------------------------------------

test('第 1 层：bash 语法检查', () => {
  const targets = [
    'install.sh',
    ...listFiles(SRC).filter((rel) => rel.startsWith('tests/') && rel.endsWith('.sh')),
  ];
  assert.ok(targets.length >= 2, `应收集到 install.sh 与 tests 下的 .sh，实际: ${targets.join(', ')}`);
  for (const rel of targets) {
    const r = run('bash', ['-n', path.join(SRC, rel)]);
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
  const ps1Files = listFiles(SRC).filter((rel) => rel.endsWith('.ps1'));

  // 语法检查：有 .ps1 文件才需要解析；当前仓库还没有 .ps1 文件时直接通过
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

test('第 1 层：别名表能被 zsh 正确加载', () => {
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
