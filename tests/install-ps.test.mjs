// ==============================================================================
// install-ps.test.mjs —— 第 2 层：install.ps1 的 $PROFILE 接入与本机文件测试
//
// 验证 install.ps1 的 profile（$PROFILE 存根接入）、personal（本机文件生成）
// 与 font（字体安装，经 -FontArchive 用本地包离线跑通校验分支）几步。风格与
// link-ps.test.mjs 一致：每个测试自己建临时目录、复制仓库副本、
// 建干净的 home；install.ps1 一律通过 lib.mjs 的 installPs1 运行，不经
// installPs1 直接调 pwsh 的会话：运行 install.ps1（带 -Home）或只加载函数库
// 的用 installEnv，需要 $HOME = home 的会话（点号加载存根、管道模式、git）
// 用 ps1Env——两者都是 hermetic 环境变量，绝不碰真实 $HOME。
// 有 pwsh 的环境都跑（Linux 测试镜像、Windows CI）；没有 pwsh 时整组跳过。
//
// 存根的默认位置是 <home>/Documents/PowerShell/profile.ps1（installPs1 固定
// 带 -Home；非 Windows 上即使不带 -Home，Get-DevProfilePath 也按 Windows 的
// 布局取 <HOME>\Documents\PowerShell\profile.ps1——Linux 上
// $PROFILE.CurrentUserAllHosts 恰是清单里 .config/powershell 行的链接目标，
// 落到那里会覆盖仓库里的 profile.ps1）。
// 接入块标记：# >>> dev-config >>> 与 # <<< dev-config <<<。
// ==============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SRC,
  makeTmp,
  copyRepo,
  expectedLocalAppData,
  installPs1,
  installEnv,
  ps1Env,
  run,
  runInPty,
  listFiles,
  hasCommand,
  isWindows,
} from './lib.mjs';

// 没有 pwsh 时整组跳过
const SKIP_NO_PWSH = hasCommand('pwsh') ? false : '未安装 pwsh，跳过';
// 伪终端需要 script（Linux 的 util-linux 版、macOS 自带的都行）；没有时
// 交互提问那条测试跳过
const SKIP_NO_SCRIPT = hasCommand('script') ? false : '未安装 script，无法分配伪终端，跳过';
const SKIP_PTY = SKIP_NO_PWSH || SKIP_NO_SCRIPT || false;
// 造测试用 zip 需要 python3（zipfile 模块）
const SKIP_NO_PYTHON3 = hasCommand('python3') ? false : '未安装 python3，跳过';
const SKIP_ZIP = SKIP_NO_PWSH || SKIP_NO_PYTHON3;
// 假 mise 是 bash 脚本（按 shebang 执行），Windows 上跑不了
const SKIP_FAKE_MISE = SKIP_NO_PWSH || (isWindows ? 'Windows 上跑不了 bash 假 mise，跳过' : false);
// 管道模式一节的测试都会不带 -Home 运行 install.ps1（iex 或单独保存的脚本
// -File）。Windows 上 $PROFILE 取自系统的「文档」文件夹，不保证跟随测试环境
// 里重定向的 HOME（CI 实测：带 -Home 运行时 $HOME 确实跟着重定向的
// USERPROFILE 走了，但管道模式的测试都不带 -Home）：不带 -Home 运行会写入
// 真实的 $PROFILE，也会触发真实的安装步骤（放宽执行策略、winget、字体注册表
// 等）。所以该节测试在 Windows 上整体跳过；Linux / macOS 上 install.ps1 仅供
// 测试（按 Windows 布局落到临时 home），绝不碰真实 $HOME，照常运行。
const SKIP_PIPE_ON_WINDOWS = isWindows
  ? 'Windows 上 $PROFILE 取自系统的「文档」文件夹，不保证跟随测试环境里重定向的 HOME；'
    + '不带 -Home 运行会写入真实的 $PROFILE，也会触发真实的安装步骤，跳过'
  : false;
const SKIP_PIPE = SKIP_NO_PWSH || SKIP_PIPE_ON_WINDOWS || false;

// 常用参数：-LinkOnly 覆盖链接、$PROFILE 接入与本机文件生成，不联网不安装
const ARGS = ['-LinkOnly'];

// 存根的默认位置（installPs1 固定带 -Home）
function stubPath(home) {
  return path.join(home, 'Documents', 'PowerShell', 'profile.ps1');
}

// 接入块标记
const HOOK_START = '# >>> dev-config >>>';
const HOOK_END = '# <<< dev-config <<<';

// 模块加载时记录 SRC 的文件列表基线，供「不污染被测仓库」使用
const SRC_FILES_BEFORE = listFiles(SRC);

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

// pwsh 的报错里可能带 ANSI 转义序列，匹配前去掉
function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

// 删除链接（junction / 符号链接目录）：Windows 上 unlinkSync 删不掉 junction。
// rmSync 对 junction / 符号链接只删链接本身，不会进入链接目标（recursive 对
// 链接目标的内容不生效）。
function removeLink(p) {
  rmSync(p, { recursive: true, force: true });
}

// 递归收集 root 下名字里带 .bak. 的条目（相对路径）
function listBakEntries(root) {
  const out = [];
  const walk = (cur, rel) => {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.name.includes('.bak.')) {
        out.push(relPath);
      } else if (entry.isDirectory()) {
        walk(path.join(cur, entry.name), relPath);
      }
    }
  };
  walk(root, '');
  return out.sort();
}

// 断言身份文件（identity.conf）由给出的姓名和邮箱生成
function assertIdentity(content, name, email) {
  assert.equal(
    content.split('\n')[0],
    '# 由 install.ps1 生成，不入库',
    'identity.conf 首行应是生成标记',
  );
  assert.ok(content.includes(name), `identity.conf 应包含姓名 ${name}`);
  assert.ok(content.includes(email), `identity.conf 应包含邮箱 ${email}`);
}

// ---------------------------------------------------------------------------
// $PROFILE 接入
// ---------------------------------------------------------------------------

// 1. 新装：存根被创建，带 BOM，含两个标记和指向仓库 profile 的行
test('第 2 层：新装时创建带 BOM 的 $PROFILE 存根', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, ARGS);
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);

  const stub = stubPath(home);
  const bytes = readFileSync(stub);
  assert.equal(
    bytes.subarray(0, 3).toString('hex'),
    'efbbbf',
    '存根应以 UTF-8 BOM（efbbbf）开头',
  );
  const text = bytes.toString('utf8');
  assert.ok(text.includes(HOOK_START), '存根应包含接入块开始标记');
  assert.ok(text.includes(HOOK_END), '存根应包含接入块结束标记');
  assert.ok(
    text.includes("'.config/powershell/profile.ps1'"),
    '存根应包含指向仓库 profile.ps1 的单引号路径',
  );
  assert.ok(r.stdout.includes('已接入 $PROFILE'), 'stdout 应包含 已接入 $PROFILE');
  assert.ok(
    r.stdout.includes('完成。下一步：重新打开 PowerShell 窗口'),
    '小结应提示重新打开 PowerShell 窗口',
  );
});

// 2. 存根可用：点号加载后 DEV_CONFIG_ROOT 指向仓库副本、函数就位、
//    STARSHIP_CONFIG 指向仓库里的 starship.toml；stderr 为空（点号加载是
//    脚本式调用，不该走交互式配置、不该有报错）
test('第 2 层：点号加载存根后配置生效', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `install.ps1 失败:\n${r1.stdout}${r1.stderr}`);

  const script = `
$out = . '${stubPath(home)}'
@{
  root = "$env:DEV_CONFIG_ROOT"
  mkcd = ($null -ne (Get-Command -Name mkcd -CommandType Function -ErrorAction SilentlyContinue))
  proxyOn = ($null -ne (Get-Command -Name proxy_on -CommandType Function -ErrorAction SilentlyContinue))
  starship = "$env:STARSHIP_CONFIG"
} | ConvertTo-Json -Compress
`;
  const r2 = run('pwsh', ['-NoProfile', '-Command', script], { cwd: tmp, env: ps1Env(home) });
  assert.equal(r2.status, 0, `点号加载存根失败:\n${r2.stdout}${r2.stderr}`);
  assert.equal(r2.stderr, '', '点号加载存根不应产生错误输出');
  const result = JSON.parse(r2.stdout);
  const repoReal = realpathSync(repo);
  // Windows 上 DEV_CONFIG_ROOT 经 junction 解析而来，字符串可能与 Node 拼出的
  // 有大小写 / 8.3 短路径差异，两边都先 realpathSync 再比较（Linux 上恒等）
  assert.equal(
    realpathSync(result.root),
    repoReal,
    'DEV_CONFIG_ROOT 应等于仓库副本的真实路径',
  );
  assert.equal(result.mkcd, true, 'mkcd 应为函数');
  assert.equal(result.proxyOn, true, 'proxy_on 应为函数');
  assert.equal(
    realpathSync(result.starship),
    path.join(repoReal, '.config', 'starship.toml'),
    'STARSHIP_CONFIG 应指向仓库里的 .config/starship.toml',
  );
});

// 3. 幂等：再跑一次，输出「已接入，跳过」，存根里接入块只出现一次
test('第 2 层：重复安装时 $PROFILE 已接入则跳过', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `首次安装失败:\n${r1.stdout}${r1.stderr}`);

  const r2 = installPs1(repo, home, ARGS);
  assert.equal(r2.status, 0, `重复安装失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(r2.stdout.includes('已接入，跳过'), 'stdout 应包含 已接入，跳过');
  const text = readFileSync(stubPath(home), 'utf8');
  assert.equal(
    (text.match(new RegExp(HOOK_START.replace(/[*>]/g, (c) => `\\${c}`), 'g')) ?? []).length,
    1,
    '存根里接入块开始标记应只出现一次',
  );
});

// 4. 已有 profile（不带 BOM、CRLF）：原内容原样保留在开头，接入块按 CRLF
//    追加在末尾，并产生一个与原文件逐字节相同的备份
test('第 2 层：已有 profile 被追加接入块并备份', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const stub = stubPath(home);
  mkdirSync(path.dirname(stub), { recursive: true });
  const original = Buffer.from("$env:MY_MARK = 'mine'\r\nWrite-Output 'user profile'\r\n", 'utf8');
  writeFileSync(stub, original);

  const r = installPs1(repo, home, ARGS);
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);

  const after = readFileSync(stub);
  assert.notEqual(
    after.subarray(0, 3).toString('hex'),
    'efbbbf',
    '追加后文件仍不应带 BOM',
  );
  assert.ok(
    after.subarray(0, original.length).equals(original),
    '文件开头字节应与原内容完全相同',
  );
  const text = after.toString('utf8');
  const block = text.slice(text.indexOf(HOOK_START));
  assert.ok(block.startsWith(HOOK_START), '接入块应存在');
  assert.ok(text.trimEnd().endsWith(HOOK_END), '接入块应在文件末尾');
  assert.ok(block.includes('\r\n'), '接入块应使用 CRLF 换行');

  const dir = path.dirname(stub);
  const baks = readdirSync(dir).filter((n) => /^profile\.ps1\.bak\.\d{8}-\d{6}$/.test(n));
  assert.equal(baks.length, 1, `应产生恰好一个 profile.ps1.bak.<时间戳> 备份，实际: ${baks.join(', ')}`);
  assert.ok(
    readFileSync(path.join(dir, baks[0])).equals(original),
    '备份应与原文件逐字节相同',
  );
});

// 5. -Unlink（新装的情形）：存根文件被删除
test('第 2 层：-Unlink 删除新装的存根', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);
  assert.ok(existsSync(stubPath(home)), '安装后存根应存在');

  const r2 = installPs1(repo, home, ['-Unlink']);
  assert.equal(r2.status, 0, `-Unlink 失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(!existsSync(stubPath(home)), '-Unlink 后存根文件应被删除');
  assert.deepEqual(listBakEntries(home), [], '-Unlink 后不应残留 .bak 条目');
});

// 6. -Unlink（已有 profile 的情形）：接入前的原始内容逐字节恢复，无 .bak 残留
test('第 2 层：-Unlink 恢复接入前的 profile', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const stub = stubPath(home);
  mkdirSync(path.dirname(stub), { recursive: true });
  const original = Buffer.from("$env:MY_MARK = 'mine'\r\nWrite-Output 'user profile'\r\n", 'utf8');
  writeFileSync(stub, original);

  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);

  const r2 = installPs1(repo, home, ['-Unlink']);
  assert.equal(r2.status, 0, `-Unlink 失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(
    readFileSync(stub).equals(original),
    '文件内容应与安装前逐字节相同',
  );
  assert.deepEqual(listBakEntries(home), [], '不应残留 .bak 条目');
});

// 7. -Unlink 遇到没有接入块的 profile：逐字节不变，退出码 0
test('第 2 层：-Unlink 不动没有接入块的 profile', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const stub = stubPath(home);
  mkdirSync(path.dirname(stub), { recursive: true });
  const original = Buffer.from("$env:ONLY_MINE = 'x'\n", 'utf8');
  writeFileSync(stub, original);

  const r = installPs1(repo, home, ['-Unlink']);
  assert.equal(r.status, 0, `-Unlink 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(readFileSync(stub).equals(original), '文件应逐字节不变');
});

// 8. 链接不在时加载存根：点号加载失败但只是警告，退出码 0、stderr 含「未找到」
test('第 2 层：链接不在时加载存根给出警告', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);

  removeLink(path.join(home, '.config', 'powershell'));
  const r2 = run('pwsh', ['-NoProfile', '-Command', `$null = . '${stubPath(home)}'`], {
    cwd: tmp,
    env: ps1Env(home),
  });
  assert.equal(r2.status, 0, `点号加载存根不应失败:\n${r2.stdout}${r2.stderr}`);
  // 实测（测试镜像里的 pwsh 7.6.11）：Write-Warning 的警告文本落在 stdout
  // 而不是 stderr，所以在合并后的输出里断言「未找到」
  assert.ok(
    stripAnsi(r2.stdout).includes('未找到') || stripAnsi(r2.stderr).includes('未找到'),
    `输出应包含警告「未找到」: stdout=${r2.stdout} stderr=${r2.stderr}`,
  );
});

// 9. 无法识别编码的 profile：报错退出（码 1），文件逐字节不变
test('第 2 层：无法识别编码的 profile 报错且不改动', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const stub = stubPath(home);
  mkdirSync(path.dirname(stub), { recursive: true });
  const original = Buffer.from([0xd6, 0xd0, 0x0a]); // GBK 字节，不是合法 UTF-8
  writeFileSync(stub, original);

  const r = installPs1(repo, home, ARGS);
  assert.equal(r.status, 1, `应以退出码 1 失败\n${r.stdout}${r.stderr}`);
  assert.ok(stripAnsi(r.stderr).includes('编码'), `stderr 应包含「编码」: ${stripAnsi(r.stderr)}`);
  assert.ok(readFileSync(stub).equals(original), '文件应逐字节不变');
});

// 10. -DryRun：不创建存根与 Documents 目录；已有 profile 时逐字节不变、无备份
test('第 2 层：-DryRun 不改动 $PROFILE', { skip: SKIP_NO_PWSH }, () => {
  // (a) 全新 home：什么都不创建
  {
    const { tmp, repo, home } = setup();
    const r = installPs1(repo, home, [...ARGS, '-DryRun']);
    assert.equal(r.status, 0, `-DryRun 失败:\n${r.stdout}${r.stderr}`);
    assert.deepEqual(readdirSync(home), [], 'home 目录应保持为空（不创建 Documents）');
    const planLine = r.stdout
      .split('\n')
      .find((l) => l.startsWith('[dry-run]') && l.includes(stubPath(home)));
    assert.ok(planLine, `stdout 应有包含存根路径的 [dry-run] 行:\n${r.stdout}`);
  }
  // (b) 已有 profile：逐字节不变，不产生备份
  {
    const { tmp, repo, home } = setup();
    const stub = stubPath(home);
    mkdirSync(path.dirname(stub), { recursive: true });
    const original = Buffer.from("Write-Output 'mine'\r\n", 'utf8');
    writeFileSync(stub, original);
    const r = installPs1(repo, home, [...ARGS, '-DryRun']);
    assert.equal(r.status, 0, `-DryRun 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(readFileSync(stub).equals(original), '文件应逐字节不变');
    assert.deepEqual(listBakEntries(path.dirname(stub)), [], '不应产生备份');
  }
});

// 11. -ProfilePath 指定自定义路径时存根写在那里
test('第 2 层：-ProfilePath 指定存根位置', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const custom = path.join(tmp, 'custom-profile.ps1');
  const r = installPs1(repo, home, [...ARGS, '-ProfilePath', custom]);
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(existsSync(custom), '存根应写在 -ProfilePath 指定的路径');
  const text = readFileSync(custom, 'utf8');
  assert.ok(text.includes(HOOK_START), '自定义存根应包含接入块');
  assert.ok(!existsSync(stubPath(home)), '默认位置不应出现存根');
});

// 12. -Skip profile：不创建存根，其它照常
test('第 2 层：-Skip profile 跳过存根创建', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, [...ARGS, '-Skip', 'profile']);
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(!existsSync(stubPath(home)), '不应创建存根');
  assert.ok(
    lstatSync(path.join(home, '.config', 'git')).isSymbolicLink(),
    '.config/git 的链接应照常建立',
  );
});

// ---------------------------------------------------------------------------
// 本机文件生成（步骤 personal）
// ---------------------------------------------------------------------------

// 13. 提供身份环境变量：四个文件按预期生成（Windows 上不生成 local.zsh）
test('第 2 层：生成本机专属文件', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(
    repo,
    home,
    ARGS,
    { DEV_CONFIG_GIT_NAME: 'name1', DEV_CONFIG_GIT_EMAIL: 'addr.example.invalid' },
  );
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);

  // os.conf：恰好两行、LF、不带 BOM
  const osConf = path.join(home, '.config', 'git', 'os.conf');
  const osBytes = readFileSync(osConf);
  assert.equal(
    osBytes.toString('utf8'),
    '[include]\n\tpath = ~/.config/git/os/windows.conf\n',
    'os.conf 内容不符合预期',
  );
  assert.notEqual(osBytes[0], 0xef, 'os.conf 不应带 BOM');

  assertIdentity(readFileSync(path.join(home, '.config', 'git', 'identity.conf'), 'utf8'), 'name1', 'addr.example.invalid');
  assert.ok(existsSync(path.join(home, '.config', 'git', 'local.conf')), '应生成 local.conf');
  assert.ok(existsSync(path.join(home, '.config', 'powershell', 'local.ps1')), '应生成 local.ps1');
  assert.ok(
    !existsSync(path.join(home, '.config', 'zsh', 'local.zsh')),
    'Windows 上不应生成 local.zsh',
  );
  assert.ok(r.stdout.includes('  生成: '), '小结里应有 生成: 行');
});

// 14. git 能读到这套配置（core.autocrlf / user.name / init.defaultBranch）
test('第 2 层：git 能读到安装的配置', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(
    repo,
    home,
    ARGS,
    { DEV_CONFIG_GIT_NAME: 'name1', DEV_CONFIG_GIT_EMAIL: 'addr.example.invalid' },
  );
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);

  const gitRepo = path.join(tmp, 'gitrepo');
  mkdirSync(gitRepo);
  const init = run('git', ['init'], { cwd: gitRepo, env: ps1Env(home) });
  assert.equal(init.status, 0, `git init 失败:\n${init.stderr}`);

  const expectations = [
    ['core.autocrlf', 'true'],
    ['user.name', 'name1'],
    ['init.defaultBranch', 'main'],
  ];
  for (const [key, expected] of expectations) {
    const rr = run('git', ['config', key], { cwd: gitRepo, env: ps1Env(home) });
    assert.equal(rr.status, 0, `git config ${key} 读取失败:\n${rr.stderr}`);
    assert.equal(rr.stdout.trim(), expected, `git config ${key} 应为 ${expected}`);
  }
});

// 15. 没有提供身份且带 -Yes：不提问、不卡住，identity.conf 是注释掉的空行
test('第 2 层：-Yes 时 identity.conf 是注释掉的空行', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, [...ARGS, '-Yes']);
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  const content = readFileSync(path.join(home, '.config', 'git', 'identity.conf'), 'utf8');
  assert.ok(content.includes('#\tname ='), 'identity.conf 应包含 #<TAB>name =');
  assert.ok(content.includes('#\temail ='), 'identity.conf 应包含 #<TAB>email =');
});

// 16. git 全局配置里已有身份：identity.conf 用 git 里的值
test('第 2 层：identity.conf 取 git 全局配置的身份', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  writeFileSync(
    path.join(home, '.gitconfig'),
    '[user]\n\tname = gitname\n\temail = gitaddr.example.invalid\n',
    'utf8',
  );
  const r = installPs1(repo, home, [...ARGS, '-Yes']);
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  assertIdentity(
    readFileSync(path.join(home, '.config', 'git', 'identity.conf'), 'utf8'),
    'gitname',
    'gitaddr.example.invalid',
  );
});

// 17. 已存在的文件被保留：local.ps1 与 identity.conf 逐字节不变
test('第 2 层：已存在的本机文件被保留', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  // 第一遍安装建出链接；此时 .config/powershell 与 .config/git 已是链接，
  // 预先写入的文件落在仓库副本里（与真实安装一致）
  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `首次安装失败:\n${r1.stdout}${r1.stderr}`);

  const localPs1 = path.join(home, '.config', 'powershell', 'local.ps1');
  const identity = path.join(home, '.config', 'git', 'identity.conf');
  const customPs1 = Buffer.from('# my custom local.ps1\n', 'utf8');
  const customIdentity = Buffer.from('[user]\n\tname = myname\n', 'utf8');
  writeFileSync(localPs1, customPs1);
  writeFileSync(identity, customIdentity);

  const r2 = installPs1(repo, home, ARGS);
  assert.equal(r2.status, 0, `重复安装失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(r2.stdout.includes('已存在，保留'), 'stdout 应包含 已存在，保留');
  assert.ok(readFileSync(localPs1).equals(customPs1), 'local.ps1 应逐字节不变');
  assert.ok(readFileSync(identity).equals(customIdentity), 'identity.conf 应逐字节不变');
});

// 18. 交互提问（伪终端）：没有环境变量、没有 .gitconfig、不带 -Yes 时，
//     从伪终端依次读入姓名与邮箱
test('第 2 层：交互式提问取得 git 身份', { skip: SKIP_PTY }, async () => {
  const { tmp, repo, home } = setup();
  const cmd = `pwsh -NoProfile -File '${path.join(repo, 'install.ps1')}' -Home '${home}' ${ARGS.join(' ')}`;
  const r = await runInPty(cmd, {
    // 直接运行 install.ps1（带 -Home）：用 installEnv（Windows 上不把
    // USERPROFILE 指到 home）；非 Windows 上两者恒等
    cwd: tmp,
    env: installEnv(home, { TERM: 'xterm-256color' }),
    // 依次回答姓名与邮箱
    input: 'name2\naddr.example.invalid\n',
  });
  assert.equal(r.status, 0, `伪终端安装失败:\n${r.stdout}${r.stderr}`);
  assertIdentity(
    readFileSync(path.join(home, '.config', 'git', 'identity.conf'), 'utf8'),
    'name2',
    'addr.example.invalid',
  );
});

// 19. -Skip personal：本机文件一个都不生成，链接和存根照常
test('第 2 层：-Skip personal 跳过本机文件生成', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, [...ARGS, '-Skip', 'personal']);
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  for (const rel of [
    path.join('.config', 'powershell', 'local.ps1'),
    path.join('.config', 'git', 'local.conf'),
    path.join('.config', 'git', 'os.conf'),
    path.join('.config', 'git', 'identity.conf'),
  ]) {
    assert.ok(!existsSync(path.join(home, rel)), `不应生成 ${rel}`);
  }
  assert.ok(
    lstatSync(path.join(home, '.config', 'git')).isSymbolicLink(),
    '.config/git 的链接应照常建立',
  );
  assert.ok(existsSync(stubPath(home)), '$PROFILE 存根应照常创建');
});

// 20. -DryRun：home 保持为空，打印写入与复制计划
test('第 2 层：本机文件 -DryRun 不改动任何东西', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, [...ARGS, '-DryRun']);
  assert.equal(r.status, 0, `-DryRun 失败:\n${r.stdout}${r.stderr}`);
  assert.deepEqual(readdirSync(home), [], 'home 目录应保持为空');
  assert.ok(r.stdout.includes('[dry-run] 写入'), 'stdout 应有 [dry-run] 写入 行');
  assert.ok(r.stdout.includes('[dry-run] cp '), 'stdout 应有 [dry-run] cp 行');
});

// 21. -Unlink -DryRun 不动 $PROFILE 接入：存根逐字节不变、链接保留，
//     打印移除接入块的计划；之后真正 -Unlink 把存根删除
test('第 2 层：-Unlink -DryRun 不动 $PROFILE 接入', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);
  const stub = stubPath(home);
  const before = readFileSync(stub);

  const r2 = installPs1(repo, home, ['-Unlink', '-DryRun']);
  assert.equal(r2.status, 0, `-Unlink -DryRun 失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(readFileSync(stub).equals(before), '存根应逐字节不变');
  assert.ok(
    lstatSync(path.join(home, '.config', 'git')).isSymbolicLink(),
    '.config/git 应仍是链接',
  );
  const planLine = r2.stdout
    .split('\n')
    .find((l) => l.startsWith('[dry-run] 从 "') && l.includes(stub));
  assert.ok(planLine, `stdout 应有以 [dry-run] 从 " 开头且含存根路径的行:\n${r2.stdout}`);

  const r3 = installPs1(repo, home, ['-Unlink']);
  assert.equal(r3.status, 0, `-Unlink 失败:\n${r3.stdout}${r3.stderr}`);
  assert.ok(!existsSync(stub), '真正 -Unlink 后存根应被删除');
});

// 22. os.conf 内容已一致时不重写：第二次安装输出「已存在且内容一致，跳过」，
//     且不再出现 已生成: ...os.conf 的行
test('第 2 层：os.conf 内容一致时不重写', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const identity = { DEV_CONFIG_GIT_NAME: 'name1', DEV_CONFIG_GIT_EMAIL: 'addr.example.invalid' };
  const r1 = installPs1(repo, home, ARGS, identity);
  assert.equal(r1.status, 0, `首次安装失败:\n${r1.stdout}${r1.stderr}`);
  const r2 = installPs1(repo, home, ARGS, identity);
  assert.equal(r2.status, 0, `重复安装失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(
    r2.stdout.includes('已存在且内容一致，跳过'),
    `stdout 应包含 已存在且内容一致，跳过:\n${r2.stdout}`,
  );
  assert.ok(
    !r2.stdout.split('\n').some((l) => l.includes('已生成:') && l.includes('os.conf')),
    `第二次安装不应有 已生成: ...os.conf 的行:\n${r2.stdout}`,
  );
});

// 23. 警告走 stderr：清单里没有适用于 windows 的 .config/powershell 时，
//     「跳过 $PROFILE 接入」的警告只出现在 stderr；存根不创建，其它链接照常
test('第 2 层：警告走 stderr', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const linksPath = path.join(repo, 'links.tsv');
  const raw = readFileSync(linksPath, 'utf8');
  const modified = raw.replace(
    /^\.config\/powershell\t\.config\/powershell\twindows$/m,
    '.config/powershell\t.config/powershell\tlinux',
  );
  assert.notEqual(modified, raw, '应成功改写 links.tsv 里 .config/powershell 的平台列');
  writeFileSync(linksPath, modified);

  // personal 跳过：否则本机文件生成会在 .config/powershell 下创建真实目录，
  // 干扰「不应建链」的断言
  const r = installPs1(repo, home, ['-LinkOnly', '-Skip', 'personal']);
  assert.equal(r.status, 0, `安装失败:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('跳过 $PROFILE 接入'),
    `stderr 应包含 跳过 $PROFILE 接入: ${stripAnsi(r.stderr)}`,
  );
  assert.ok(
    !r.stdout.includes('跳过 $PROFILE 接入'),
    `stdout 不应包含这串文字（警告应走 stderr）:\n${r.stdout}`,
  );
  assert.ok(!existsSync(stubPath(home)), '不应创建存根');
  assert.ok(
    lstatSync(path.join(home, '.config', 'git')).isSymbolicLink(),
    '.config/git 的链接应照常建立',
  );
  assert.ok(
    lstatSync(path.join(home, '.config', 'mise')).isSymbolicLink(),
    '.config/mise 的链接应照常建立',
  );
  assert.ok(
    !existsSync(path.join(home, '.config', 'powershell')),
    '不再适用于 windows 的行不应建链',
  );
});

// ---------------------------------------------------------------------------
// 管道模式（irm <url>/install.ps1 | iex）
//
// 构造一个本地 git 仓库当「远端」（仓库副本去掉 .git 后复制，git init/commit
// 的作者信息用假值），再用两种方式触发引导分支：
//   ▸ 真 iex：pwsh -Command 里 Invoke-Expression 执行 install.ps1 的脚本文本，
//     此时 $PSCommandPath 为空，走的是与 irm | iex 完全相同的执行路径；
//   ▸ 单独保存的脚本：把 install.ps1 复制到旁边没有 links.tsv 的目录里用
//     -File 运行（iex 无法传参，-DryRun 之类只能这样覆盖）。
// 全程在仓库副本之外的临时目录里运行，绝不碰真实 $HOME。
//
// ▸ Windows 上本节的测试全部跳过：本节测试都不带 -Home 运行 install.ps1，
//   而 Windows 上 $PROFILE 取自系统的「文档」文件夹，不保证跟随测试环境里
//   重定向的 HOME，不带 -Home 运行会写入真实的 $PROFILE，也会触发真实的
//   安装步骤（放宽执行策略、winget、字体注册表等）。Linux 容器与 macOS 上
//   install.ps1 仅供测试，一切落点都在临时目录里，照常运行。
//
// 注：本测试环境（Linux 容器 / ubuntu runner）里子进程 install.ps1 不带
// -Home，Get-DevProfilePath 按 Windows 布局取 <HOME>\Documents\PowerShell\
// profile.ps1（真实 Windows 上同位置，行为一致）；仓库克隆自己的
// profile.ps1 不会被覆盖。
// ---------------------------------------------------------------------------

// 建一个本地 git 仓库当「远端」：仓库副本去掉 .git 复制后 init + commit
function makeRemoteRepo(home, repo) {
  const remote = path.join(path.dirname(repo), 'remote');
  cpSync(repo, remote, { recursive: true, filter: (src) => path.basename(src) !== '.git' });
  const steps = [
    ['init'],
    ['add', '-A'],
    ['-c', 'user.name=smoke', '-c', 'user.email=addr.example.invalid', 'commit', '-m', 'init'],
  ];
  for (const args of steps) {
    const r = run('git', args, { cwd: remote, env: ps1Env(home) });
    assert.equal(r.status, 0, `git ${args.join(' ')} 失败:\n${r.stdout}${r.stderr}`);
  }
  return remote;
}

// 建立一套管道模式测试现场：临时目录 + 仓库副本 + 干净 home + 本地「远端」
function setupPipe() {
  const s = setup();
  const remote = makeRemoteRepo(s.home, s.repo);
  return { ...s, remote };
}

// 模拟管道模式：在仓库副本之外的目录里让 pwsh 用 Invoke-Expression 执行
// install.ps1 的脚本文本（等价于 irm <url>/install.ps1 | iex），仓库地址经
// 环境变量 DEV_CONFIG_REPO 传入（指向 <tmp>/remote 的 file:// 地址）
function runPipeInstall(tmp, repo, home, extraEnv = {}) {
  return run(
    'pwsh',
    ['-NoProfile', '-Command', `Invoke-Expression (Get-Content -Raw '${path.join(repo, 'install.ps1')}')`],
    {
      cwd: tmp,
      env: ps1Env(home, {
        DEV_CONFIG_REPO: pathToFileURL(path.join(tmp, 'remote')).href,
        ...extraEnv,
      }),
    },
  );
}

// 断言一次成功的管道安装：克隆就位、链接指向克隆、接入块写进
// <home>/Documents/PowerShell/profile.ps1、关键输出齐全
function assertPipeInstalled(r, home) {
  assert.equal(r.status, 0, `管道模式安装失败:\n${r.stdout}${r.stderr}`);
  const clone = path.join(home, '.local', 'share', 'dev-config');
  assert.ok(existsSync(path.join(clone, 'links.tsv')), '克隆里应有 links.tsv');
  const link = path.join(home, '.config', 'powershell');
  assert.ok(lstatSync(link).isSymbolicLink(), '.config/powershell 应是链接');
  assert.equal(
    realpathSync(link),
    realpathSync(path.join(clone, '.config', 'powershell')),
    '.config/powershell 应指向克隆里的目录',
  );
  const stub = readFileSync(path.join(home, 'Documents', 'PowerShell', 'profile.ps1'), 'utf8');
  assert.ok(stub.includes(HOOK_START), '接入块应写进 $PROFILE 指向的文件');
  for (const text of ['克隆仓库', '已接入 $PROFILE']) {
    assert.ok(r.stdout.includes(text), `stdout 应包含 ${text}:\n${r.stdout}`);
  }
}

// 24. 管道模式（iex）全新安装
test('第 2 层：管道模式（iex）全新安装', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home } = setupPipe();
  assertPipeInstalled(runPipeInstall(tmp, repo, home), home);
});

// 25. 管道模式再次运行：已有克隆被 fast-forward 更新，不重新克隆
test('第 2 层：管道模式再次运行更新已有仓库', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home } = setupPipe();
  const r1 = runPipeInstall(tmp, repo, home);
  assert.equal(r1.status, 0, `首次安装失败:\n${r1.stdout}${r1.stderr}`);
  const r2 = runPipeInstall(tmp, repo, home);
  assert.equal(r2.status, 0, `再次运行失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(r2.stdout.includes('更新已有仓库'), `stdout 应包含 更新已有仓库:\n${r2.stdout}`);
  assert.ok(!r2.stdout.includes('克隆仓库'), `再次运行不应重新克隆:\n${r2.stdout}`);
});

// 26. 单独保存的脚本（旁边没有 links.tsv）+ -DryRun：只打印克隆与运行计划，
//     home 保持为空
test('第 2 层：单独保存的脚本 -DryRun 只打印计划', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home, remote } = setupPipe();
  const standalone = path.join(tmp, 'standalone');
  mkdirSync(standalone);
  cpSync(path.join(repo, 'install.ps1'), path.join(standalone, 'install.ps1'));
  const r = run(
    'pwsh',
    ['-NoProfile', '-File', path.join(standalone, 'install.ps1'), '-DryRun', '-Repo', pathToFileURL(remote).href],
    { cwd: tmp, env: ps1Env(home) },
  );
  assert.equal(r.status, 0, `-DryRun 失败:\n${r.stdout}${r.stderr}`);
  assert.deepEqual(readdirSync(home), [], 'home 应保持为空');
  assert.ok(
    r.stdout.split('\n').some((l) => l.startsWith('[dry-run] 克隆仓库')),
    `stdout 应有以 [dry-run] 克隆仓库 开头的行:\n${r.stdout}`,
  );
  assert.ok(
    r.stdout.split('\n').some((l) => l.startsWith('[dry-run] 运行')),
    `stdout 应有以 [dry-run] 运行 开头的行:\n${r.stdout}`,
  );
});

// 27. 克隆失败：退出码 1，stderr 含 git clone 失败，不留克隆目录
test('第 2 层：管道模式克隆失败时报错退出', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home } = setupPipe();
  const r = runPipeInstall(tmp, repo, home, {
    DEV_CONFIG_REPO: pathToFileURL(path.join(tmp, 'no-such-remote')).href,
  });
  assert.equal(r.status, 1, `应以退出码 1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('git clone 失败'),
    `stderr 应包含 git clone 失败: ${stripAnsi(r.stderr)}`,
  );
  assert.ok(
    !existsSync(path.join(home, '.local', 'share', 'dev-config')),
    '克隆失败后不应留下克隆目录',
  );
});

// 28. 克隆位置已有非 git 仓库的东西：先改名备份再克隆，安装照常成功
test('第 2 层：克隆位置已有非 git 仓库的东西时先改名', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home } = setupPipe();
  const share = path.join(home, '.local', 'share');
  mkdirSync(path.join(share, 'dev-config'), { recursive: true });
  writeFileSync(path.join(share, 'dev-config', 'keep.txt'), '要保留的内容\n');

  assertPipeInstalled(runPipeInstall(tmp, repo, home), home);

  const entries = readdirSync(share);
  const bakName = entries.find((n) => n.startsWith('dev-config.bak.'));
  assert.ok(bakName, `应存在 dev-config.bak.<时间戳> 备份目录，实际: ${entries.join(', ')}`);
  assert.equal(
    readFileSync(path.join(share, bakName, 'keep.txt'), 'utf8'),
    '要保留的内容\n',
    '原目录内容应保留在备份里',
  );
});

// 29. 单独保存的脚本（旁边没有 links.tsv）真实运行：与 iex 全新安装同效
test('第 2 层：单独保存的脚本真实运行（克隆并安装）', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home, remote } = setupPipe();
  const standalone = path.join(tmp, 'standalone');
  mkdirSync(standalone);
  cpSync(path.join(repo, 'install.ps1'), path.join(standalone, 'install.ps1'));
  const r = run(
    'pwsh',
    ['-NoProfile', '-File', path.join(standalone, 'install.ps1'), '-Repo', pathToFileURL(remote).href],
    { cwd: tmp, env: ps1Env(home) },
  );
  assertPipeInstalled(r, home);
});

// 用 python3 zipfile（ZIP_STORED）造一个小压缩包，返回其真实 SHA256。
// 只用于测试（离线代替下载字体包 / 校验失败分支），内容随意。
function makeZip(zipPath, fileNames) {
  const script = [
    'import sys, zipfile',
    "zf = zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_STORED)",
    'for name in sys.argv[2:]:',
    "    zf.writestr(name, b'dev-config test zip data: ' + name.encode())",
    'zf.close()',
  ].join('\n');
  const r = run('python3', ['-I', '-c', script, zipPath, ...fileNames]);
  assert.equal(r.status, 0, `python3 造压缩包失败:\n${r.stderr}`);
  return createHash('sha256').update(readFileSync(zipPath)).digest('hex');
}

// 在本地「远端」仓库里运行 git（作者信息用假值，见 makeRemoteRepo）
function gitInRemote(remote, home, args, extraEnv = {}) {
  return run('git', args, { cwd: remote, env: ps1Env(home, extraEnv) });
}

// 30.5 管道模式不覆盖克隆仓库里的 profile.ps1：克隆里的文件与仓库副本逐字节
//      相同；存根在 <home>/Documents/PowerShell/profile.ps1
test('第 2 层：管道模式不覆盖克隆仓库的 profile.ps1', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home } = setupPipe();
  const r = runPipeInstall(tmp, repo, home);
  assertPipeInstalled(r, home);

  const cloneProfile = path.join(home, '.local', 'share', 'dev-config', '.config', 'powershell', 'profile.ps1');
  const repoProfile = path.join(repo, '.config', 'powershell', 'profile.ps1');
  assert.ok(
    readFileSync(cloneProfile).equals(readFileSync(repoProfile)),
    '克隆仓库里的 profile.ps1 应与仓库副本逐字节相同',
  );
  const stub = path.join(home, 'Documents', 'PowerShell', 'profile.ps1');
  assert.ok(existsSync(stub), `存根应建在 <home>/Documents/PowerShell/profile.ps1: ${stub}`);
  assert.ok(readFileSync(stub, 'utf8').includes(HOOK_START), '存根应包含接入块');
});

// 30.6 单独保存的脚本带 -LinkOnly -Skip personal：链接和存根都在，但
//      没有生成任何本机文件
test('第 2 层：单独脚本 -LinkOnly -Skip personal 不生成本机文件', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home, remote } = setupPipe();
  const standalone = path.join(tmp, 'standalone');
  mkdirSync(standalone);
  cpSync(path.join(repo, 'install.ps1'), path.join(standalone, 'install.ps1'));
  const r = run(
    'pwsh',
    [
      '-NoProfile', '-File', path.join(standalone, 'install.ps1'),
      '-LinkOnly', '-Skip', 'personal', '-Repo', pathToFileURL(remote).href,
    ],
    { cwd: tmp, env: ps1Env(home) },
  );
  assert.equal(r.status, 0, `安装失败:\n${r.stdout}${r.stderr}`);

  // 克隆就位、链接与存根都在
  const clone = path.join(home, '.local', 'share', 'dev-config');
  assert.ok(existsSync(path.join(clone, 'links.tsv')), '克隆里应有 links.tsv');
  assert.ok(
    lstatSync(path.join(home, '.config', 'git')).isSymbolicLink(),
    '.config/git 的链接应已建立',
  );
  // 管道模式不带 -Home，配色片段的落点按 install.ps1 的 Get-DevLocalAppData：
  // Windows 上随 $env:LOCALAPPDATA（pwshEnv 把它指到 PWSH_STATE_ROOT 下，
  // 见 lib.mjs），其它平台是 <home>\AppData\Local
  assert.ok(
    lstatSync(path.join(expectedLocalAppData(home), 'Microsoft', 'Windows Terminal', 'Fragments', 'dev-config')).isSymbolicLink(),
    'Windows Terminal 配色片段的链接应已建立',
  );
  assert.ok(existsSync(path.join(home, 'Documents', 'PowerShell', 'profile.ps1')), '存根应已创建');

  // 本机文件一个都不存在（.config/git 是链接，目标在克隆里，也不应出现）
  for (const rel of [
    path.join('.config', 'git', 'os.conf'),
    path.join('.config', 'git', 'identity.conf'),
    path.join('.config', 'git', 'local.conf'),
    path.join('.config', 'powershell', 'local.ps1'),
  ]) {
    assert.ok(!existsSync(path.join(home, rel)), `不应生成 ${rel}`);
  }
});

// 30.7 子安装失败时退出码传回：远端 links.tsv 有坏行，iex 方式退出码 1
test('第 2 层：子安装失败时退出码传回', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home, remote } = setupPipe();
  const linksPath = path.join(remote, 'links.tsv');
  let raw = readFileSync(linksPath, 'utf8');
  if (!raw.endsWith('\n')) raw += '\n';
  appendFileSync(linksPath, 'onlyonefield\n');
  const added = run('git', ['add', '-A'], { cwd: remote, env: ps1Env(home) });
  assert.equal(added.status, 0, `git add 失败:\n${added.stderr}`);
  const committed = run(
    'git',
    ['-c', 'user.name=smoke', '-c', 'user.email=addr.example.invalid', 'commit', '-m', 'bad line'],
    { cwd: remote, env: ps1Env(home) },
  );
  assert.equal(committed.status, 0, `git commit 失败:\n${committed.stderr}`);

  const r = runPipeInstall(tmp, repo, home);
  assert.equal(r.status, 1, `应以退出码 1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('install.ps1 失败（退出码'),
    `stderr 应包含 install.ps1 失败（退出码: ${stripAnsi(r.stderr)}`,
  );
});

// 30.8 更新已有仓库失败时只警告、继续安装：远端历史被重写后 git pull --ff-only
//      失败，安装照常成功（退出码 0）
test('第 2 层：更新已有仓库失败时只警告并继续安装', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home, remote } = setupPipe();
  const r1 = runPipeInstall(tmp, repo, home);
  assertPipeInstalled(r1, home);

  // 重写远端历史（amend 生成不同提交，固定日期保证与原提交必然不同），
  // 使克隆里的 git pull --ff-only 不可能 fast-forward
  const fixedDate = { GIT_AUTHOR_DATE: '2020-01-01T00:00:00+00:00', GIT_COMMITTER_DATE: '2020-01-01T00:00:00+00:00' };
  const amend = gitInRemote(
    remote, home,
    ['-c', 'user.name=smoke', '-c', 'user.email=addr.example.invalid', 'commit', '--amend', '--no-edit'],
    fixedDate,
  );
  assert.equal(amend.status, 0, `git commit --amend 失败:\n${amend.stdout}${amend.stderr}`);

  const r2 = runPipeInstall(tmp, repo, home);
  assert.equal(r2.status, 0, `第二次安装应以退出码 0 成功:\n${r2.stdout}${r2.stderr}`);
  assert.ok(r2.stdout.includes('更新已有仓库'), `stdout 应包含 更新已有仓库:\n${r2.stdout}`);
  assert.ok(
    stripAnsi(r2.stderr).includes('git pull 失败，继续使用本地已有的副本'),
    `stderr 应包含 git pull 失败，继续使用本地已有的副本: ${stripAnsi(r2.stderr)}`,
  );
});

// 30.9 字体包校验失败时整个安装失败：显式跳过其它会联网或有副作用的步骤
//      （-LinkOnly 始终跳过 font，不能再用它触发 font 步骤），哈希不匹配即
//      退出码 1，且没有建出字体目录
test('第 2 层：字体包校验失败时整个安装失败', { skip: SKIP_ZIP }, () => {
  const { tmp, repo, home } = setup();
  const zip = path.join(tmp, 'fake-font.zip');
  makeZip(zip, ['whatever.txt']);
  // windowsSkip 收窄为 ['mise', 'tools']：这条测试要在 Windows 上离线跑字体
  // 步骤（校验发生在任何文件被安装之前，不联网、不写注册表），lib.mjs 默认
  // 追加到 DEV_CONFIG_SKIP 的 font 会把字体步骤整个跳过、校验根本不发生；
  // mise 与 tools 仍会联网，保持默认跳过。
  const r = installPs1(
    repo,
    home,
    ['-Skip', 'policy,mise,tools,module,hook,personal', '-FontArchive', zip],
    {},
    { windowsSkip: ['mise', 'tools'] },
  );
  assert.equal(r.status, 1, `应以退出码 1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('校验失败'),
    `stderr 应包含 校验失败: ${stripAnsi(r.stderr)}`,
  );
  assert.ok(
    !existsSync(path.join(home, 'AppData', 'Local', 'Microsoft', 'Windows', 'Fonts')),
    '校验失败时不应创建字体目录',
  );
});

// 30.10 -LinkOnly 时字体步骤被跳过：给了 -FontArchive 也不校验、不安装
//      （该包根本不会被读取，所以随便一个内容即可；-LinkOnly 不联网、不安装任何东西）
test('第 2 层：-LinkOnly 时字体步骤被跳过', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const fakeArchive = path.join(tmp, 'fake-font.zip');
  writeFileSync(fakeArchive, '内容随意：-LinkOnly 跳过 font 步骤，这个包不会被读取\n');
  const r = installPs1(repo, home, ['-LinkOnly', '-FontArchive', fakeArchive]);
  assert.equal(r.status, 0, `install.ps1 失败（字体包不应被校验）:\n${r.stdout}${r.stderr}`);
  assert.ok(
    !existsSync(path.join(home, 'AppData', 'Local', 'Microsoft', 'Windows', 'Fonts')),
    '-LinkOnly 下不应创建字体目录',
  );
});

// ---------------------------------------------------------------------------
// 环境变量 DEV_CONFIG_SKIP：与 -Skip 等价（逗号分隔），与命令行的 -Skip 合并
// （环境变量的在前、命令行的在后），一起做校验。三个系统都跑；最后一条在
// 管道模式下验证，随上面一节一起在 Windows 上跳过。
// ---------------------------------------------------------------------------

// DEV_CONFIG_SKIP=profile,personal（配 -LinkOnly）：两个步骤都生效——没有存根、
// 没有本机文件；链接照常建立
test('第 2 层：DEV_CONFIG_SKIP 与 -Skip 等价', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, ARGS, { DEV_CONFIG_SKIP: 'profile,personal' });
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(!existsSync(stubPath(home)), 'DEV_CONFIG_SKIP=profile 应生效：不应创建存根');
  for (const rel of [
    path.join('.config', 'git', 'os.conf'),
    path.join('.config', 'git', 'identity.conf'),
    path.join('.config', 'git', 'local.conf'),
    path.join('.config', 'powershell', 'local.ps1'),
  ]) {
    assert.ok(!existsSync(path.join(home, rel)), `DEV_CONFIG_SKIP=personal 应生效：不应生成 ${rel}`);
  }
  assert.ok(
    lstatSync(path.join(home, '.config', 'git')).isSymbolicLink(),
    '.config/git 的链接应照常建立',
  );
  assert.ok(
    lstatSync(path.join(home, '.config', 'mise')).isSymbolicLink(),
    '.config/mise 的链接应照常建立',
  );
});

// 环境变量里的步骤与命令行 -Skip 合并：环境变量给 personal，命令行给 profile，
// 两者都生效（都没有生成）
test('第 2 层：DEV_CONFIG_SKIP 与命令行 -Skip 合并', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  // 显式跳过会联网的步骤（font / mise / tools）：这条测试只验证两个来源的
  // 步骤合并，Windows 上不跳过就会触发真实的下载与安装
  const r = installPs1(repo, home, ['-Skip', 'profile,font,mise,tools'], { DEV_CONFIG_SKIP: 'personal' });
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(!existsSync(stubPath(home)), '命令行 -Skip profile 应生效：不应创建存根');
  assert.ok(
    !existsSync(path.join(home, '.config', 'git', 'os.conf')),
    '环境变量 DEV_CONFIG_SKIP=personal 应生效：不应生成 os.conf',
  );
  assert.ok(
    lstatSync(path.join(home, '.config', 'git')).isSymbolicLink(),
    '.config/git 的链接应照常建立',
  );
});

// 环境变量里是不支持的值：退出码 1，stderr 含「不支持的值」，home 保持为空
test('第 2 层：DEV_CONFIG_SKIP 含不支持的值时报错', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, [], { DEV_CONFIG_SKIP: 'bogus' });
  assert.equal(r.status, 1, `应以退出码 1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('不支持的值'),
    `stderr 应包含 不支持的值: ${stripAnsi(r.stderr)}`,
  );
  assert.deepEqual(readdirSync(home), [], 'home 目录应保持为空');
});

// 环境变量里有空元素：退出码 1，stderr 含「含有空值」
test('第 2 层：DEV_CONFIG_SKIP 含空元素时报错', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, [], { DEV_CONFIG_SKIP: 'profile,,personal' });
  assert.equal(r.status, 1, `应以退出码 1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('含有空值'),
    `stderr 应包含 含有空值: ${stripAnsi(r.stderr)}`,
  );
});

// 环境变量与 -LinkOnly 同时给、步骤重叠（font 也在 -LinkOnly 的跳过集合里）：
// 重复的步骤不报错，安装照常成功
test('第 2 层：DEV_CONFIG_SKIP 与 -LinkOnly 步骤重叠不报错', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, ARGS, { DEV_CONFIG_SKIP: 'font' });
  assert.equal(r.status, 0, `install.ps1 失败（重复步骤不应报错）:\n${r.stdout}${r.stderr}`);
  assert.ok(
    lstatSync(path.join(home, '.config', 'git')).isSymbolicLink(),
    '.config/git 的链接应照常建立',
  );
});

// 管道模式下 DEV_CONFIG_SKIP 生效：安装成功、存根存在（profile 没被跳过）、
// personal 的本机文件没有生成（Windows 上随管道模式一节一起跳过）
test('第 2 层：DEV_CONFIG_SKIP 在管道模式下生效', { skip: SKIP_PIPE }, () => {
  const { tmp, repo, home } = setupPipe();
  const r = runPipeInstall(tmp, repo, home, { DEV_CONFIG_SKIP: 'personal' });
  assertPipeInstalled(r, home);
  assert.ok(
    !existsSync(path.join(home, '.config', 'git', 'os.conf')),
    'personal 被跳过时不应生成 os.conf',
  );
  assert.ok(
    !existsSync(path.join(home, '.config', 'git', 'identity.conf')),
    'personal 被跳过时不应生成 identity.conf',
  );
});

// ---------------------------------------------------------------------------
// mise 工具 / 执行策略 / PSFzf 模块 / 安装后钩子（端到端，经 installPs1 运行）
//
// 需要 bash 假 mise 的用例在 Windows 上跳过（假脚本按 shebang 执行）；
// local/after-install.ps1 只写在临时目录里的仓库副本上，绝不碰真实 $HOME。
// ---------------------------------------------------------------------------

// 写一个 bash 假 mise 到 binDir：把参数逐行、当前目录、所有 MISE_* 开头的
// 环境变量写进 FAKE_MISE_LOG 指向的文件；参数恰好是 ls --missing 时，把
// FAKE_MISE_MISSING 的内容（多行字符串）原样打印到 stdout 后以 0 退出；
// 否则以 FAKE_MISE_EXIT（默认 0）退出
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
    '  exit 0',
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

// 31. -Tools 含空值：退出码 1，stderr 含「Tools 含有空值」，home 保持为空
test('第 2 层：-Tools 含有空值时报错且不安装', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, ['-Tools', 'starship,,zoxide']);
  assert.equal(r.status, 1, `应以退出码 1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('Tools 含有空值'),
    `stderr 应包含 Tools 含有空值: ${stripAnsi(r.stderr)}`,
  );
  assert.deepEqual(readdirSync(home), [], 'home 目录应保持为空');
});

// 32. 离线跑通 mise / tools：假 mise 已就位时 mise 步骤输出「已安装，跳过」、
//     tools 步骤用假 mise 装工具（参数只有 install）；policy 与 module 在非
//     Windows 上各自输出跳过；小结提示重新开窗口工具才进 PATH
test('第 2 层：假 mise 下安装工具（参数只有 install）', { skip: SKIP_FAKE_MISE }, () => {
  const { tmp, repo, home } = setup();
  writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const r = installPs1(repo, home, ['-Skip', 'personal,hook'], { FAKE_MISE_LOG: log });
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  const lines = readFakeMiseLog(log);
  assert.deepEqual(
    lines.filter((l) => l.startsWith('arg: ')),
    ['arg: install'],
    '假 mise 应只收到 install',
  );
  assert.ok(lines.includes(`cwd: ${home}`), `假 mise 应在安装目标目录下执行:\n${lines.join('\n')}`);
  assert.ok(r.stdout.includes('非 Windows 系统，跳过执行策略'), `stdout 应包含非 Windows 跳过执行策略:\n${r.stdout}`);
  assert.ok(r.stdout.includes('非 Windows 系统，跳过 PSFzf 模块'), `stdout 应包含非 Windows 跳过 PSFzf 模块:\n${r.stdout}`);
  assert.ok(r.stdout.includes('mise 已安装，跳过'), `stdout 应包含 mise 已安装，跳过:\n${r.stdout}`);
  assert.ok(
    r.stdout.includes('重新打开 PowerShell 窗口后，mise 管理的工具'),
    `小结应提示重新打开 PowerShell 窗口后工具才进 PATH:\n${r.stdout}`,
  );
});

// 33. -Tools starship,zoxide：假 mise 收到 install + 两个工具名
test('第 2 层：-Tools 透传给 mise install', { skip: SKIP_FAKE_MISE }, () => {
  const { tmp, repo, home } = setup();
  writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const r = installPs1(
    repo,
    home,
    ['-Skip', 'personal,hook', '-Tools', 'starship,zoxide'],
    { FAKE_MISE_LOG: log },
  );
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  assert.deepEqual(
    readFakeMiseLog(log).filter((l) => l.startsWith('arg: ')),
    ['arg: install', 'arg: starship', 'arg: zoxide'],
    '假 mise 应收到 install starship zoxide',
  );
});

// 34. -LinkOnly：mise 与 tools 被跳过，假 mise 不被调用
test('第 2 层：-LinkOnly 跳过 mise 与 tools', { skip: SKIP_FAKE_MISE }, () => {
  const { tmp, repo, home } = setup();
  writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const r = installPs1(repo, home, ['-LinkOnly', '-Skip', 'personal,hook'], { FAKE_MISE_LOG: log });
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(!existsSync(log), '-LinkOnly 下假 mise 不应被调用');
});

// 35. 仓库副本里的 local/after-install.ps1 被执行（写出标记文件）
test('第 2 层：安装后钩子被执行', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const marker = path.join(tmp, 'hook-marker.txt');
  mkdirSync(path.join(repo, 'local'));
  writeFileSync(
    path.join(repo, 'local', 'after-install.ps1'),
    `Set-Content -LiteralPath '${marker}' -Value 'hook ran'\n`,
  );
  const log = path.join(tmp, 'mise.log');
  // 显式跳过会联网的步骤（font / mise / tools）：这条测试只验证钩子被执行，
  // Windows 上不跳过就会触发真实的下载与安装
  const r = installPs1(repo, home, ['-Skip', 'personal,font,mise,tools'], { FAKE_MISE_LOG: log });
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(r.stdout.includes('运行安装后钩子'), `stdout 应包含 运行安装后钩子:\n${r.stdout}`);
  assert.ok(existsSync(marker), '钩子应被执行（写出标记文件）');
  assert.ok(readFileSync(marker, 'utf8').includes('hook ran'), '标记文件内容应来自钩子');
});

// 36. 假 mise 装工具失败（退出码 1）：不中止——本机专属文件照常生成、安装后
//     钩子照常执行，小结列出没装上的工具（含 ANSI 颜色码的那行也能解析出），
//     stdout 有「其余步骤已完成」，最后以退出码 1 结束；mise install 失败后
//     还问了 mise ls --missing，且是在安装目标目录下问的
test('第 2 层：假 mise 装工具失败时继续完成并以退出码 1 结束', { skip: SKIP_FAKE_MISE }, () => {
  const { tmp, repo, home } = setup();
  writeFakeMise(path.join(home, '.local', 'bin'));
  const marker = path.join(tmp, 'hook-marker.txt');
  mkdirSync(path.join(repo, 'local'));
  writeFileSync(
    path.join(repo, 'local', 'after-install.ps1'),
    `Set-Content -LiteralPath '${marker}' -Value 'hook ran'\n`,
  );
  const log = path.join(tmp, 'mise.log');
  const r = installPs1(
    repo,
    home,
    [],
    {
      FAKE_MISE_LOG: log,
      FAKE_MISE_EXIT: '1',
      FAKE_MISE_MISSING:
        'swag  2.0.0-rc6 (missing)  /home/u/.config/mise/config.toml  latest\n'
        + '\x1b[32mnpm:serve\x1b[0m  14.2.8 (missing)  /home/u/.config/mise/config.toml  latest',
    },
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  const err = stripAnsi(r.stderr);
  assert.ok(err.includes('没有装上'), `stderr 应包含 没有装上: ${err}`);
  assert.ok(err.includes('swag 2.0.0-rc6'), `stderr 应包含 swag 2.0.0-rc6: ${err}`);
  assert.ok(err.includes('npm:serve 14.2.8'), `stderr 应包含 npm:serve 14.2.8: ${err}`);
  // 后续步骤确实执行了：本机专属文件已生成、安装后钩子被执行
  assert.ok(
    existsSync(path.join(home, '.config', 'git', 'os.conf')),
    '本机专属文件应已生成（os.conf）',
  );
  assert.ok(
    existsSync(path.join(home, '.config', 'git', 'identity.conf')),
    '本机专属文件应已生成（identity.conf）',
  );
  assert.ok(existsSync(marker), '安装后钩子应被执行（写出标记文件）');
  assert.ok(r.stdout.includes('其余步骤已完成'), `stdout 应包含 其余步骤已完成:\n${r.stdout}`);
  // install 之后出现了 ls --missing，且执行 ls 时在安装目标目录下
  const lines = readFakeMiseLog(log);
  const installIdx = lines.indexOf('arg: install');
  const lsIdx = lines.indexOf('arg: ls');
  const missingIdx = lines.indexOf('arg: --missing');
  assert.ok(installIdx >= 0, `假 mise 应先收到 install:\n${lines.join('\n')}`);
  assert.ok(
    lsIdx > installIdx && missingIdx === lsIdx + 1,
    `install 之后应出现 ls --missing:\n${lines.join('\n')}`,
  );
  assert.equal(
    lines[missingIdx + 1],
    `cwd: ${home}`,
    `执行 ls 时应在安装目标目录下:\n${lines.join('\n')}`,
  );
});

// 37. -Tools swag,node：mise ls --missing 把配置里所有没装上的工具都列出来时，
//     只报告这次点名的 swag 与 node，不报告没被点名的 ripgrep
test('第 2 层：-Tools 时只报告点名的工具', { skip: SKIP_FAKE_MISE }, () => {
  const { tmp, repo, home } = setup();
  writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const r = installPs1(
    repo,
    home,
    ['-Skip', 'personal,hook', '-Tools', 'swag,node'],
    {
      FAKE_MISE_LOG: log,
      FAKE_MISE_EXIT: '1',
      FAKE_MISE_MISSING:
        'swag  2.0.0-rc6 (missing)  cfg  latest\n'
        + 'node  22.24.0 (missing)  cfg  22\n'
        + 'ripgrep  14.1.1 (missing)  cfg  latest',
    },
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  const err = stripAnsi(r.stderr);
  assert.ok(err.includes('swag 2.0.0-rc6'), `stderr 应包含 swag 2.0.0-rc6: ${err}`);
  assert.ok(err.includes('node 22.24.0'), `stderr 应包含 node 22.24.0: ${err}`);
  assert.ok(!err.includes('ripgrep'), `stderr 不应包含没被点名的 ripgrep: ${err}`);
});

// 38. mise install 失败但问不出没装上的工具（ls --missing 没有输出）：给出笼统
//     提示，其余步骤照常完成，仍以退出码 1 结束
test('第 2 层：列不出没装上的工具时给出笼统提示', { skip: SKIP_FAKE_MISE }, () => {
  const { tmp, repo, home } = setup();
  writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const r = installPs1(
    repo,
    home,
    ['-Skip', 'personal,hook'],
    { FAKE_MISE_LOG: log, FAKE_MISE_EXIT: '1', FAKE_MISE_MISSING: '' },
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('没有列出没装上的工具'),
    `stderr 应包含笼统提示: ${stripAnsi(r.stderr)}`,
  );
  assert.ok(r.stdout.includes('其余步骤已完成'), `stdout 应包含 其余步骤已完成:\n${r.stdout}`);
});

// 39. -Tools node@22：点名带版本号也能对上（按「工具名@开头」匹配），没被
//     点名的 ripgrep 不报
test('第 2 层：点名时带版本号也能对上', { skip: SKIP_FAKE_MISE }, () => {
  const { tmp, repo, home } = setup();
  writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const r = installPs1(
    repo,
    home,
    ['-Skip', 'personal,hook', '-Tools', 'node@22'],
    {
      FAKE_MISE_LOG: log,
      FAKE_MISE_EXIT: '1',
      FAKE_MISE_MISSING:
        'node  22.24.0 (missing)  cfg  22\n'
        + 'ripgrep  14.1.1 (missing)  cfg  latest',
    },
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  const err = stripAnsi(r.stderr);
  assert.ok(err.includes('node 22.24.0'), `stderr 应包含 node 22.24.0: ${err}`);
  assert.ok(!err.includes('ripgrep'), `stderr 不应包含没被点名的 ripgrep: ${err}`);
});

// 40. 同一个工具缺多个版本：不同版本各报一行，完全相同的行只报一次
test('第 2 层：同一个工具缺两个版本只报一次', { skip: SKIP_FAKE_MISE }, () => {
  // 场景 1：node 缺 22.24.0 与 20.0.0 两个版本，其中 22.24.0 出现两次
  {
    const { tmp, repo, home } = setup();
    writeFakeMise(path.join(home, '.local', 'bin'));
    const log = path.join(tmp, 'mise.log');
    const r = installPs1(
      repo,
      home,
      ['-Skip', 'personal,hook'],
      {
        FAKE_MISE_LOG: log,
        FAKE_MISE_EXIT: '1',
        FAKE_MISE_MISSING:
          'node  22.24.0 (missing)  cfg  22\n'
          + 'node  20.0.0 (missing)  cfg  20\n'
          + 'node  22.24.0 (missing)  cfg  22',
      },
    );
    assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
    const err = stripAnsi(r.stderr);
    assert.ok(err.includes('有 2 个工具没有装上'), `stderr 应报告 2 个工具:\n${err}`);
    assert.equal(
      (err.match(/^WARNING:\s+node 22\.24\.0$/gm) ?? []).length,
      1,
      `node 22.24.0 在小结里应只出现一行:\n${err}`,
    );
    assert.equal(
      (err.match(/^WARNING:\s+node 20\.0\.0$/gm) ?? []).length,
      1,
      `node 20.0.0 在小结里应只出现一行:\n${err}`,
    );
  }
  // 场景 2：两行完全相同 -> 只报一次
  {
    const { tmp, repo, home } = setup();
    writeFakeMise(path.join(home, '.local', 'bin'));
    const log = path.join(tmp, 'mise.log');
    const r = installPs1(
      repo,
      home,
      ['-Skip', 'personal,hook'],
      {
        FAKE_MISE_LOG: log,
        FAKE_MISE_EXIT: '1',
        FAKE_MISE_MISSING:
          'node  22.24.0 (missing)  cfg  22\n'
          + 'node  22.24.0 (missing)  cfg  22',
      },
    );
    assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
    const err = stripAnsi(r.stderr);
    assert.ok(err.includes('有 1 个工具没有装上'), `stderr 应报告 1 个工具:\n${err}`);
    assert.equal(
      (err.match(/^WARNING:\s+node 22\.24\.0$/gm) ?? []).length,
      1,
      `完全相同的两行应只报一次:\n${err}`,
    );
  }
});

// 41. -Tools npm:@scope/pkg：名字里本来就含 @ 的工具按「工具名@开头」匹配，
//     点名匹配不被名字里的 @ 搞乱——报告点名的 npm:@scope/pkg，不报告 npm:serve
test('第 2 层：-Tools 点名 npm:@scope/pkg 不被名字里的 @ 搞乱', { skip: SKIP_FAKE_MISE }, () => {
  const { tmp, repo, home } = setup();
  writeFakeMise(path.join(home, '.local', 'bin'));
  const log = path.join(tmp, 'mise.log');
  const r = installPs1(
    repo,
    home,
    ['-Skip', 'personal,hook', '-Tools', 'npm:@scope/pkg'],
    {
      FAKE_MISE_LOG: log,
      FAKE_MISE_EXIT: '1',
      FAKE_MISE_MISSING:
        'npm:@scope/pkg  1.2.3 (missing)  cfg  latest\n'
        + 'npm:serve  14.2.8 (missing)  cfg  latest',
    },
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  const err = stripAnsi(r.stderr);
  assert.ok(err.includes('npm:@scope/pkg 1.2.3'), `stderr 应包含 npm:@scope/pkg 1.2.3: ${err}`);
  assert.ok(!err.includes('npm:serve 14.2.8'), `stderr 不应包含 npm:serve 14.2.8: ${err}`);
});

// ---------------------------------------------------------------------------
// 「同一个目录的不同写法」：仓库目录的识别
//
// 同一个目录可以有多种写法（链接形式、8.3 短路径形式），install.ps1 在做
// 「安装目标不能是仓库目录本身」的判断前，必须先把两边展开成一致的形式。
// ---------------------------------------------------------------------------

// 4.1（所有系统都跑）：安装脚本在仓库目录的链接形式（Windows 上 junction，
//     其它平台符号链接）里运行，-Home 给的是仓库副本本身。脚本要先解析链接
//     到真实路径、再与 -Home 比较，两者应当相等并报「不能是仓库目录本身」。
test('第 2 层：经链接访问仓库目录时仍识别仓库目录本身', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const alias = path.join(tmp, 'repo-alias');
  // Windows 上 junction 不需要特权；其它平台 type 被忽略，就是普通符号链接
  symlinkSync(repo, alias, 'junction');
  const r = run(
    'pwsh',
    ['-NoProfile', '-File', path.join(alias, 'install.ps1'), '-Home', repo, '-LinkOnly'],
    { cwd: tmp, env: installEnv(home) },
  );
  assert.equal(r.status, 1, `应以退出码 1 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(
    stripAnsi(r.stderr).includes('不能是仓库目录本身'),
    `报错应含「不能是仓库目录本身」: ${stripAnsi(r.stderr)}`,
  );
  assert.ok(
    existsSync(path.join(repo, '.config', 'git', 'config')),
    '仓库里的 .config/git/config 应原样保留',
  );
  assert.deepEqual(listBakEntries(repo), [], '仓库目录下不应有 .bak. 条目');
  assert.deepEqual(readdirSync(home), [], 'home 应保持为空');
});

// 4.2（仅 Windows）：-Home 用 8.3 短路径写法。先用 pwsh 取仓库副本的短路径
//     （Scripting.FileSystemObject；环境用 installEnv，不把 USERPROFILE 指到
//     home）。卷上没有启用短名时（短路径与原路径相同）跳过；否则报
//     「不能是仓库目录本身」且仓库副本完好。
//     测试只在 Windows 上注册：其它平台没有 8.3 短路径这回事，注册了也只能
//     跳过（Linux / macOS 上的 run.sh 因此保持 0 个跳过）。
if (isWindows) {
  test('第 2 层：Windows 上 -Home 用 8.3 短路径写法时仍识别仓库目录', { skip: SKIP_NO_PWSH }, (t) => {
    const { tmp, repo, home } = setup();
    const q = run(
      'pwsh',
      ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${repo}').ShortPath`],
      { cwd: tmp, env: installEnv(home) },
    );
    assert.equal(q.status, 0, `取短路径失败:\n${q.stdout}${q.stderr}`);
    const shortPath = q.stdout.trim();
    assert.ok(shortPath !== '', 'ShortPath 不应为空');
    if (shortPath.toLowerCase() === repo.toLowerCase()) {
      t.skip('卷上没有启用 8.3 短名（短路径与原路径相同），无法测短路径写法');
      return;
    }
    const r = run(
      'pwsh',
      ['-NoProfile', '-File', path.join(repo, 'install.ps1'), '-Home', shortPath, '-LinkOnly'],
      { cwd: tmp, env: installEnv(home) },
    );
    assert.equal(r.status, 1, `应以退出码 1 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(
      stripAnsi(r.stderr).includes('不能是仓库目录本身'),
      `报错应含「不能是仓库目录本身」: ${stripAnsi(r.stderr)}`,
    );
    assert.ok(
      existsSync(path.join(repo, '.config', 'git', 'config')),
      '仓库里的 .config/git/config 应原样保留',
    );
    assert.deepEqual(listBakEntries(repo), [], '仓库目录下不应有 .bak. 条目');
    assert.deepEqual(readdirSync(home), [], 'home 应保持为空');
  });
}

// 30. 不污染被测仓库：测试前后 SRC 文件列表相同
test('第 2 层：测试不污染被测仓库', { skip: SKIP_NO_PWSH }, () => {
  const after = listFiles(SRC);
  assert.deepEqual(
    after,
    SRC_FILES_BEFORE,
    'SRC 下的文件列表在测试前后不一致',
  );
});
