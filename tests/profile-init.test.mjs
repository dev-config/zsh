// ==============================================================================
// profile-init.test.mjs —— profile.interactive.ps1 初始化顺序的回归测试
//
// mise 管理的工具（starship、fzf、zoxide、atuin）在新会话里不在 PATH 上，
// 交互式配置必须先执行 mise 的 hook-env（把 tools-bin 拼进 PATH）再初始化
// 各工具。第 1 条用文本断言钉住初始化顺序（hook-env → starship init →
// mise activate，导入 PSFzf 前必须先找到 fzf）；第 2 条在临时目录里造一套
// 替身复现真实缺陷现场：starship / fzf 替身不放进初始 PATH，只有 mise
// 替身的 hook-env 会把 tools-bin 加进 PATH，伪终端里验证完整初始化链条。
// 第 3 条复现 Windows 输出重定向的缺陷现场：Set-PSReadLineOption
// -PredictionSource 抛错时交互式配置仍要完整加载（函数替身 + 重定向的
// pwsh，不需要伪终端）；第 4 条用文本断言钉住 -PredictionSource 位于
// try 块之内。
//
// 用 Node 内置的 node:test 运行；第 2 条需要 pwsh 与伪终端（util-linux 的
// script），工具缺失时对应测试整体跳过；替身全是 bash 脚本（依赖可执行
// 权限位），Windows 上跳过。第 3、4 条只需要 pwsh（第 4 条不需要）。
// ==============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  SRC,
  makeTmp,
  hermeticEnv,
  pwshEnv,
  run,
  hasCommand,
} from './lib.mjs';

// ---------------------------------------------------------------------------
// 1. 交互式配置的工具初始化顺序（文本断言，不依赖伪终端，任何有 pwsh 的
//    环境都跑）：mise hook-env（只设 PATH）必须排在 starship init 之前，
//    starship init 必须排在 mise activate 之前（activate 要包住 starship
//    的 prompt）；导入 PSFzf 的那个 if 的条件里必须检查 fzf（PSFzf 模块
//    在导入时就要找到 fzf，找不到会直接抛错）。只看去掉注释行之后的代码：
//    相关注释里也会出现这些名字，若对整段做文本断言，只移动代码、留下
//    注释的变异照样能通过。
// ---------------------------------------------------------------------------

test('第 1 层：交互式配置的工具初始化顺序（hook-env → starship → mise activate）', () => {
  const text = readFileSync(path.join(SRC, '.config', 'powershell', 'profile.interactive.ps1'), 'utf8');
  const code = text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  const hookEnvIdx = code.indexOf('hook-env');
  const starshipInitIdx = code.indexOf('starship init powershell');
  const miseActivateIdx = code.indexOf('mise activate pwsh');
  assert.ok(hookEnvIdx !== -1, '交互式配置的代码里应调用 mise hook-env');
  assert.ok(starshipInitIdx !== -1, '交互式配置的代码里应有 starship init powershell');
  assert.ok(miseActivateIdx !== -1, '交互式配置的代码里应有 mise activate pwsh');
  assert.ok(
    hookEnvIdx < starshipInitIdx,
    `mise hook-env 应排在 starship init 之前（${hookEnvIdx} < ${starshipInitIdx}）`,
  );
  assert.ok(
    starshipInitIdx < miseActivateIdx,
    `starship init 应排在 mise activate 之前（${starshipInitIdx} < ${miseActivateIdx}）`,
  );
  const importIdx = code.indexOf('Import-Module PSFzf');
  assert.ok(importIdx !== -1, '交互式配置里应有 Import-Module PSFzf');
  const condStart = code.lastIndexOf('if (', importIdx);
  assert.ok(condStart !== -1, 'Import-Module PSFzf 应位于 if 条件之内');
  const cond = code.slice(condStart, importIdx);
  assert.ok(cond.includes('Get-Command'), `导入 PSFzf 的 if 条件里应包含 Get-Command 判断: ${cond}`);
  assert.ok(cond.includes('fzf'), `导入 PSFzf 的 if 条件里应包含 fzf 判断: ${cond}`);
});

// ---------------------------------------------------------------------------
// 2. 回归测试：mise 管理的工具不在 PATH 上时，交互式配置也能完整初始化。
//    在临时目录里造一套替身复现真实缺陷现场：starship / fzf 替身不放进
//    初始 PATH，只有 mise 替身的 hook-env 输出会把 tools-bin 加进 PATH；
//    假 PSFzf 模块模仿真模块在导入时检查 fzf（找不到直接抛错）。伪终端里
//    点号加载 profile.interactive.ps1 后，日志必须依次是 hook-env →
//    psfzf-import → psfzf-option → starship-init → activate，提示符链条必须
//    是 MISE<STARSHIP_PROMPT>，且 stderr 为空。替身全是 bash 脚本（依赖
//    可执行权限位），Windows 上跑不了；伪终端需要 util-linux 的 script。
//    ▸ 说明: 探测脚本先定义一个 greet_user 替身——它由 profile.ps1 装载的
//      函数模块定义，这里绕过 profile.ps1 直接点号加载交互式配置，没有
//      那一步，替身避免「命令不存在」的错误污染 stderr。
//    ▸ 说明: starship 替身的 init 输出必须是单行——profile 用
//      `Invoke-Expression (&starship init powershell)` 初始化，命令捕获到
//      多行输出时是字符串数组，Invoke-Expression 会直接报错（真实 starship
//      的 init 输出就是单行）。
// ---------------------------------------------------------------------------

// PowerShell 单引号字符串的转义：把 ' 翻倍
const psQuote = (s) => s.replaceAll("'", "''");

test('第 1 层：工具不在 PATH 上时交互式配置也能完整初始化', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  if (process.platform === 'win32') {
    t.skip('替身是 POSIX shell 脚本（依赖可执行权限位），Windows 上跳过');
    return;
  }
  if (!hasCommand('script')) {
    t.skip('未安装 script，无法分配伪终端，跳过');
    return;
  }
  const tmp = makeTmp();
  const logFile = path.join(tmp, 'init-chain.log');
  const toolsBin = path.join(tmp, 'tools-bin'); // starship / fzf 替身（初始 PATH 不含它）
  const miseBin = path.join(tmp, 'mise-bin'); // mise 替身（放进 PATH）
  const psModules = path.join(tmp, 'psmodules'); // 假 PSFzf 模块目录
  const psfzfDir = path.join(psModules, 'PSFzf');
  mkdirSync(toolsBin, { recursive: true });
  mkdirSync(miseBin, { recursive: true });
  mkdirSync(psfzfDir, { recursive: true });

  const writeExecutable = (file, content) => {
    writeFileSync(file, content);
    chmodSync(file, 0o755);
  };

  // starship 替身：`starship init powershell` 时输出一段 PowerShell（往日志
  // 记一笔 + 定义一个可识别的 prompt），其余参数原样成功返回
  writeExecutable(path.join(toolsBin, 'starship'), [
    '#!/usr/bin/env bash',
    'if [ "$1" = "init" ] && [ "$2" = "powershell" ]; then',
    "cat <<'PS'",
    `[IO.File]::AppendAllText('${psQuote(logFile)}', "starship-init\`n"); function global:prompt { 'STARSHIP_PROMPT' }`,
    'PS',
    'exit 0',
    'fi',
    'exit 0',
  ].join('\n'));
  writeExecutable(path.join(toolsBin, 'fzf'), '#!/usr/bin/env bash\nexit 0\n');

  // mise 替身：hook-env 往日志记一笔并输出把 tools-bin 拼进 PATH 的
  // PowerShell；activate 往日志记一笔并输出把当时的 prompt 包一层的
  // PowerShell；其余参数原样成功返回
  writeExecutable(path.join(miseBin, 'mise'), [
    '#!/usr/bin/env bash',
    'if [ "$1" = "hook-env" ] && [ "$2" = "-s" ] && [ "$3" = "pwsh" ]; then',
    `printf 'hook-env\\n' >> '${psQuote(logFile)}'`,
    "cat <<'PS'",
    `\${Env:PATH}='${psQuote(toolsBin)}'+[IO.Path]::PathSeparator+\${env:PATH}`,
    'PS',
    'exit 0',
    'fi',
    'if [ "$1" = "activate" ] && [ "$2" = "pwsh" ]; then',
    `printf 'activate\\n' >> '${psQuote(logFile)}'`,
    "cat <<'PS'",
    '$Global:__mise_pwsh_previous_prompt_function = $function:prompt',
    "function global:prompt { 'MISE<' + (& $__mise_pwsh_previous_prompt_function) + '>' }",
    'PS',
    'exit 0',
    'fi',
    'exit 0',
  ].join('\n'));

  // 假 PSFzf 模块：导入时检查 fzf（模仿真模块，找不到直接抛错），导入成功
  // 后往日志记一笔，并提供 Set-PsFzfOption 供 TabExpansion 开关调用
  writeFileSync(path.join(psfzfDir, 'PSFzf.psm1'), [
    'if ($null -eq (Get-Command -Name fzf -ErrorAction SilentlyContinue)) {',
    "    throw 'Failed to find fzf binary in PATH.'",
    '}',
    `[IO.File]::AppendAllText('${psQuote(logFile)}', "psfzf-import\`n")`,
    'function Set-PsFzfOption {',
    `    [IO.File]::AppendAllText('${psQuote(logFile)}', "psfzf-option\`n")`,
    '}',
    '',
  ].join('\n'));

  const env = pwshEnv({ ...hermeticEnv(tmp), DEV_CONFIG_SRC: SRC, TERM: 'xterm-256color' });
  // PATH 加上 mise-bin：mise 找得到，starship / fzf 找不到（这正是真实缺陷
  // 现场——它们要等 hook-env 把 tools-bin 放进 PATH 才可用）
  env.PATH = `${env.PATH}${path.delimiter}${miseBin}`;
  // PSModulePath 先用同样的环境跑一次 pwsh 取到默认值（PSReadLine 等内建
  // 模块仍要找得到），再把假 PSFzf 的目录拼在最前面
  const modPathProbe = run('pwsh', ['-NoProfile', '-Command', '$PSModulePath'], { cwd: tmp, env });
  assert.equal(
    modPathProbe.status,
    0,
    `取默认 PSModulePath 失败:\n${modPathProbe.stdout}${modPathProbe.stderr}`,
  );
  env.PSModulePath = `${psModules}${path.delimiter}${modPathProbe.stdout.trim()}`;
  // 只放 .psm1 时 Get-Module -ListAvailable 可能发现不了模块，发现不了就补
  // 一个最小的 .psd1（真模块也是 psm1 + psd1 的组合）
  const psfzfDiscoverable = () =>
    run('pwsh', ['-NoProfile', '-Command', 'if (Get-Module -ListAvailable -Name PSFzf) { exit 0 } else { exit 1 }'], {
      cwd: tmp,
      env,
    });
  if (psfzfDiscoverable().status !== 0) {
    writeFileSync(path.join(psfzfDir, 'PSFzf.psd1'), "@{\n  RootModule = 'PSFzf.psm1'\n  ModuleVersion = '0.0.1'\n}\n");
  }
  assert.equal(psfzfDiscoverable().status, 0, '假 PSFzf 模块应能被 Get-Module -ListAvailable 发现');

  // 探测脚本：点号加载交互式配置后输出一行 JSON（初始化日志、最外层 prompt
  // 的形态、实际渲染出的提示符）
  const probe = path.join(tmp, 'probe.ps1');
  writeFileSync(probe, [
    "function script:greet_user { '（greet_user 替身）' }",
    `$out = . (Join-Path $env:DEV_CONFIG_SRC '.config/powershell/profile.interactive.ps1')`,
    '@{',
    `    log = @(Get-Content -LiteralPath '${psQuote(logFile)}')`,
    '    outerPrompt = "$function:prompt"',
    '    rendered = "$(prompt)"',
    '} | ConvertTo-Json -Compress',
    '',
  ].join('\n'));

  // 伪终端里运行 pwsh，stderr 用 2> 收进文件（伪终端会把 stderr 合并进终端
  // 输出，run() 的 stderr 在这个形态下是空转）；写法与 static.test.mjs 里
  // 的伪终端用例（8.8b / 8.9）一致
  const errFile = path.join(tmp, 'probe-stderr.txt');
  const r = run(
    'bash',
    ['-c', 'timeout 60 script -qec "$1" /dev/null </dev/null', '-', `pwsh -NoProfile -File '${probe}' 2> '${errFile}'`],
    { cwd: tmp, env },
  );
  assert.equal(r.status, 0, `伪终端里运行 pwsh 失败:\n${r.stdout}${r.stderr}`);
  const errContent = readFileSync(errFile, 'utf8');
  assert.equal(errContent, '', `pwsh 的 stderr 文件应为空（stderr 用 2> 收进文件）:\n${errContent}`);

  // 伪终端输出可能粘上终端转义序列，取包含 JSON 的那一行、从第一个 { 开始解析
  const resultLine = r.stdout
    .split('\n')
    .map((l) => l.replace(/\r/g, ''))
    .find((l) => l.includes('"rendered"'));
  assert.ok(resultLine, `pwsh 输出里没有 JSON 结果行:\n${r.stdout}`);
  const result = JSON.parse(resultLine.slice(resultLine.indexOf('{')));
  assert.deepEqual(
    result.log,
    ['hook-env', 'psfzf-import', 'psfzf-option', 'starship-init', 'activate'],
    `初始化调用顺序应符合预期（hook-env → PSFzf 导入 → starship → mise activate），实际: ${JSON.stringify(result.log)}`,
  );
  assert.ok(
    result.outerPrompt.includes('MISE<'),
    `最外层 prompt 应是 mise 的包装（含 MISE<），实际: ${result.outerPrompt}`,
  );
  assert.equal(
    result.rendered,
    'MISE<STARSHIP_PROMPT>',
    `渲染出的提示符应是 MISE<STARSHIP_PROMPT>，实际: ${result.rendered}`,
  );
});

// ---------------------------------------------------------------------------
// 3. 回归测试（Windows 输出重定向现场的直接复现）：Set-PSReadLineOption
//    -PredictionSource 抛出「控制台输出不支持虚拟终端序列 / 被重定向」的
//    异常时，交互式配置仍必须完整加载。不需要伪终端：PowerShell 里函数的
//    优先级高于 cmdlet，点号加载之前定义一个同名函数替身，遇到
//    -PredictionSource 就抛出与 Windows 相同的异常、其余参数原样返回（不调
//    用真正的 cmdlet）；在 stdin/stdout 被重定向的 pwsh 里点号加载（输出用
//    变量接住）。再对照一组「不替换 Set-PSReadLineOption」的同样加载——
//    Linux 上真实 cmdlet 不抛错，Windows 上真实 cmdlet 抛错时由
//    profile.interactive.ps1 的 try/catch 兜住，两组断言都应成立，证明替身
//    之外的真实路径没被破坏。
// ---------------------------------------------------------------------------

// Windows 上输出重定向时 PSReadLine 的原始异常消息（与 CI 日志逐字一致）
const PREDICTION_ERROR_MESSAGE =
  "The predictive suggestion feature cannot be enabled because the console output doesn't support virtual terminal processing or it's redirected.";

// 在重定向的 pwsh 里点号加载交互式配置，返回 { r, result }（r 是 run 的结果，
// result 是探测 JSON）。replacePredictionCmdlet 为真时先定义 Set-PSReadLineOption
// 函数替身。
function runInteractiveLoad(replacePredictionCmdlet) {
  const tmp = makeTmp();
  const lines = [
    // greet_user 由 profile.ps1 装载的函数模块定义，这里绕过 profile.ps1 直接
    // 点号加载交互式配置，替身避免「命令不存在」的错误污染 stderr
    "function script:greet_user { '（greet_user 替身）' }",
  ];
  if (replacePredictionCmdlet) {
    // 无参数列表的简单函数：所有实参（含 -Name 形式）原样进入 $args，
    // 不会触发参数绑定校验，也就不会调用真正的 cmdlet
    lines.push(
      'function Set-PSReadLineOption {',
      "    if (@($args) | Where-Object { $_ -like '-PredictionSource*' }) {",
      `        throw '${psQuote(PREDICTION_ERROR_MESSAGE)}'`,
      '    }',
      '}',
    );
  }
  lines.push(
    '$devLoadError = $null',
    '$out = $null',
    'try {',
    "    $out = . (Join-Path $env:DEV_CONFIG_SRC '.config/powershell/profile.interactive.ps1')",
    '} catch {',
    '    $devLoadError = $_.Exception.Message',
    '}',
    '@{',
    '    exception = "$devLoadError"',
    '    maximumHistoryCount = $MaximumHistoryCount',
    `    greeted = (@($out) -contains '（greet_user 替身）')`,
    '} | ConvertTo-Json -Compress',
  );
  const r = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', lines.join('\n')], {
    cwd: tmp,
    env: pwshEnv({ ...hermeticEnv(tmp), DEV_CONFIG_SRC: SRC }),
  });
  const resultLine = r.stdout
    .split('\n')
    .map((l) => l.replace(/\r/g, ''))
    .find((l) => l.startsWith('{'));
  return { r, result: resultLine ? JSON.parse(resultLine) : null };
}

// 断言一次点号加载的全部验收条件：退出码 0、stderr 为空、无异常、
// MaximumHistoryCount 为 32767（预测设置之后的历史容量设置应已执行）、
// 末尾的 greet_user 已执行
function assertInteractiveLoaded(label, { r, result }) {
  assert.ok(result, `${label}: pwsh 输出里没有 JSON 结果行:\n${r.stdout}${r.stderr}`);
  assert.equal(r.status, 0, `${label}: 退出码应为 0:\n${r.stdout}${r.stderr}`);
  assert.equal(r.stderr, '', `${label}: stderr 应为空:\n${r.stderr}`);
  assert.equal(result.exception, '', `${label}: 点号加载交互式配置不应抛出异常`);
  assert.equal(
    result.maximumHistoryCount,
    32767,
    `${label}: MaximumHistoryCount 应为 32767（预测设置之后的配置应全部执行），实际: ${result.maximumHistoryCount}`,
  );
  assert.equal(result.greeted, true, `${label}: 交互式配置末尾的 greet_user 应已执行`);
}

test('第 1 层：PredictionSource 抛错时交互式配置仍完整加载', (t) => {
  if (!hasCommand('pwsh')) {
    t.skip('未安装 pwsh，跳过');
    return;
  }
  assertInteractiveLoaded(
    'Set-PSReadLineOption 替身（-PredictionSource 抛 Windows 的异常）',
    runInteractiveLoad(true),
  );
  // 对照组：不替换 Set-PSReadLineOption 的同样加载
  assertInteractiveLoaded('对照组（真实 Set-PSReadLineOption）', runInteractiveLoad(false));
});

// ---------------------------------------------------------------------------
// 4. 文本断言：-PredictionSource History 必须位于 try { 块之内（内联预测
//    不可用时跳过，而不是抛终止性错误拖垮后面的 starship / mise 等初始化）。
//    去掉注释行后只看代码，防止只改注释、不动代码的变异通过。
// ---------------------------------------------------------------------------

test('第 1 层：内联预测设置位于 try 块之内', () => {
  const text = readFileSync(path.join(SRC, '.config', 'powershell', 'profile.interactive.ps1'), 'utf8');
  const lines = text.split('\n').filter((line) => !line.trimStart().startsWith('#'));
  const idx = lines.findIndex((l) => l.includes('Set-PSReadLineOption -PredictionSource History'));
  assert.ok(idx !== -1, '交互式配置里应存在 Set-PSReadLineOption -PredictionSource History');
  for (let i = idx - 1; i >= 0; i--) {
    const prev = lines[i].trim();
    if (prev === '') continue;
    assert.equal(
      prev,
      'try {',
      `-PredictionSource History 应紧跟在 try { 之后（预测不可用时被 catch 跳过），实际上一行有效代码是: ${prev}`,
    );
    return;
  }
  assert.fail('-PredictionSource History 之前找不到任何有效代码行');
});
