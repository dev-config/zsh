// ==============================================================================
// link.test.mjs —— 第 2 层：隔离的链接测试
//
// 验证 install.sh 的链接行为。每个测试自己建临时目录、复制仓库副本、
// 建干净的 home 目录；install.sh 一律通过 lib.mjs 的 installSh 运行
// （hermetic 环境变量 + --home 指向临时目录），绝不碰真实 $HOME。
// 期望值尽量从 links.tsv 动态计算，不写死数量。
// Windows 上整组跳过（安装脚本在 Windows 上由 install.ps1 负责）。
// ==============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  SRC,
  makeTmp,
  copyRepo,
  hermeticEnv,
  installSh,
  readManifest,
  listFiles,
  isWindows,
  run,
} from './lib.mjs';

// Windows 上整组跳过
const SKIP_ON_WINDOWS = isWindows ? 'Windows 上链接测试整组跳过' : false;

// 常用参数：只建链接，跳过 personal（本机文件生成）等联网/交互步骤
const LINUX_ARGS = ['--link-only', '--platform', 'linux', '--yes', '--skip', 'personal'];
const DARWIN_ARGS = ['--link-only', '--platform', 'darwin', '--yes', '--skip', 'personal'];

// 模块加载时记录 SRC 的文件列表基线，供最后一项「不污染被测仓库」使用
const SRC_FILES_BEFORE = listFiles(SRC);
// install.sh 生成的本机文件不应出现在真实仓库里
const GENERATED_IN_REPO = [
  '.config/zsh/local.zsh',
  '.config/git/os.conf',
  '.config/git/identity.conf',
  '.config/git/local.conf',
];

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

// links.tsv 的一行是否适用于某平台（与 install.sh 一致：空表或 all = 所有平台）
function platformMatches(row, platform) {
  return (
    row.platforms.length === 0
    || row.platforms.includes('all')
    || row.platforms.includes(platform)
  );
}

// 路径是否存在（软链也算，含悬空软链）
function pathExistsAny(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 假 mise：验证 mise install 失败时脚本继续完成其余步骤并以退出码 1 结束。
// 只在非 Windows 上使用（bash 脚本按 shebang 执行）；本文件 Windows 上整组跳过。
// ---------------------------------------------------------------------------

// 写一个 bash 假 mise 到 binDir（可执行）：把参数逐行、当前目录写进
// FAKE_MISE_LOG 指向的文件；参数恰好是 ls --missing 时，把 FAKE_MISE_MISSING
// 的内容（多行字符串）原样打印到 stdout 后以 0 退出；否则以
// FAKE_MISE_EXIT（默认 0）退出
function writeFakeMise(binDir) {
  mkdirSync(binDir, { recursive: true });
  const misePath = path.join(binDir, 'mise');
  const script = [
    '#!/usr/bin/env bash',
    'for a in "$@"; do',
    "  printf 'arg: %s\\n' \"$a\" >> \"$FAKE_MISE_LOG\"",
    'done',
    "printf 'cwd: %s\\n' \"$(pwd)\" >> \"$FAKE_MISE_LOG\"",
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

// 假 mise 场景下 installSh 的额外环境变量：把 bin 目录加到 PATH 最前面
// （hermeticEnv 的原 PATH 原样接在后面），并传入假 mise 的日志与行为变量
function fakeMiseEnv(binDir, { log, missing, exit } = {}) {
  const extra = {
    PATH: `${binDir}:${hermeticEnv('/').PATH}`,
  };
  if (log !== undefined) extra.FAKE_MISE_LOG = log;
  if (missing !== undefined) extra.FAKE_MISE_MISSING = missing;
  if (exit !== undefined) extra.FAKE_MISE_EXIT = String(exit);
  return extra;
}

// 递归收集 root 下的软链（相对路径；软链本身不深入）
function listSymlinks(root) {
  const out = [];
  const walk = (cur, rel) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        out.push(relPath);
      } else if (entry.isDirectory()) {
        walk(path.join(cur, entry.name), relPath);
      }
    }
  };
  walk(root, '');
  return out.sort();
}

// 递归收集 root 下名字里带 .bak. 的条目（相对路径）
function listBakEntries(root) {
  const out = [];
  const walk = (cur, rel) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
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

// ---------------------------------------------------------------------------
// 1. linux 平台：清单里适用于 linux 的行都建了软链并指向仓库副本；
//    不适用于 linux 的行没有建
// ---------------------------------------------------------------------------

test('第 2 层：linux 平台按清单建立软链', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const r = installSh(repo, home, LINUX_ARGS);
  assert.equal(r.status, 0, `install.sh 失败:\n${r.stdout}${r.stderr}`);

  const manifest = readManifest();
  for (const row of manifest) {
    const target = path.join(home, row.dst);
    if (platformMatches(row, 'linux')) {
      assert.ok(
        lstatSync(target).isSymbolicLink(),
        `应为软链: ${row.dst}`,
      );
      assert.equal(
        readlinkSync(target),
        path.join(realpathSync(repo), row.src),
        `软链指向不正确: ${row.dst}`,
      );
    } else {
      assert.ok(!pathExistsAny(target), `不适用于 linux 的行不应建链: ${row.dst}`);
    }
  }
  // home 下的软链数量与清单一致（无多余链接）
  const expectedCount = manifest.filter((row) => platformMatches(row, 'linux')).length;
  assert.equal(listSymlinks(home).length, expectedCount, '软链数量应与清单一致');
});

// ---------------------------------------------------------------------------
// 2. darwin 平台：同理，ghostty 和 linearmouse 的链接出现
// ---------------------------------------------------------------------------

test('第 2 层：darwin 平台按清单建立软链（含 ghostty 与 linearmouse）', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const r = installSh(repo, home, DARWIN_ARGS);
  assert.equal(r.status, 0, `install.sh 失败:\n${r.stdout}${r.stderr}`);

  const manifest = readManifest();
  for (const row of manifest) {
    const target = path.join(home, row.dst);
    if (platformMatches(row, 'darwin')) {
      assert.ok(lstatSync(target).isSymbolicLink(), `应为软链: ${row.dst}`);
      assert.equal(
        readlinkSync(target),
        path.join(realpathSync(repo), row.src),
        `软链指向不正确: ${row.dst}`,
      );
    } else {
      assert.ok(!pathExistsAny(target), `不适用于 darwin 的行不应建链: ${row.dst}`);
    }
  }
  // ghostty 与 linearmouse 是 darwin 专属，必须出现
  for (const dst of ['.config/ghostty', '.config/linearmouse']) {
    const row = manifest.find((r2) => r2.dst === dst);
    assert.ok(row, `清单里应有 ${dst}`);
    assert.ok(platformMatches(row, 'darwin'), `${dst} 应适用于 darwin`);
    assert.ok(lstatSync(path.join(home, dst)).isSymbolicLink(), `应建链: ${dst}`);
  }
});

// ---------------------------------------------------------------------------
// 3. 幂等：同样的命令再跑一次，退出码 0，全部「已链接，跳过」，无 .bak
// ---------------------------------------------------------------------------

test('第 2 层：重复安装是幂等的', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const first = installSh(repo, home, LINUX_ARGS);
  assert.equal(first.status, 0, `首次安装失败:\n${first.stdout}${first.stderr}`);

  const second = installSh(repo, home, LINUX_ARGS);
  assert.equal(second.status, 0, `重复安装失败:\n${second.stdout}${second.stderr}`);
  const expectedCount = readManifest().filter((row) => platformMatches(row, 'linux')).length;
  const skipped = (second.stdout.match(/已链接，跳过/g) ?? []).length;
  assert.equal(skipped, expectedCount, `应全部「已链接，跳过」，实际 ${skipped}/${expectedCount}`);
  assert.deepEqual(listBakEntries(home), [], 'home 下不应产生 .bak 文件');
});

// ---------------------------------------------------------------------------
// 4. 已有目录会被备份，--unlink 会恢复
// ---------------------------------------------------------------------------

test('第 2 层：已有目录被备份，--unlink 恢复原状', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  // 预先在 home 下建一个普通目录 .config/git 并放一个文件
  mkdirSync(path.join(home, '.config', 'git'), { recursive: true });
  writeFileSync(path.join(home, '.config', 'git', 'keep.txt'), '要保留的内容\n');

  const r1 = installSh(repo, home, LINUX_ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);

  // 安装后 .config/git 是指向仓库的软链，原目录被改名为 .bak.<时间戳>
  const gitTarget = path.join(home, '.config', 'git');
  assert.ok(lstatSync(gitTarget).isSymbolicLink(), '.config/git 应被替换为软链');
  const bakName = readdirSync(path.join(home, '.config')).find((n) => n.startsWith('git.bak.'));
  assert.ok(bakName, '应存在 .config/git.bak.<时间戳> 备份目录');
  assert.equal(
    readFileSync(path.join(home, '.config', bakName, 'keep.txt'), 'utf8'),
    '要保留的内容\n',
    '备份里的文件内容应保留',
  );

  // --unlink 之后软链消失，原来的目录和文件回到原位
  const r2 = installSh(repo, home, ['--unlink', '--yes']);
  assert.equal(r2.status, 0, `--unlink 失败:\n${r2.stdout}${r2.stderr}`);
  const restored = lstatSync(gitTarget);
  assert.ok(restored.isDirectory() && !restored.isSymbolicLink(), '.config/git 应恢复为普通目录');
  assert.equal(
    readFileSync(path.join(gitTarget, 'keep.txt'), 'utf8'),
    '要保留的内容\n',
    '恢复后的文件内容应保留',
  );
  assert.deepEqual(listSymlinks(home), [], '--unlink 后不应残留软链');
  assert.deepEqual(listBakEntries(home), [], '--unlink 后不应残留 .bak');
});

// ---------------------------------------------------------------------------
// 5. 本机文件：提供身份环境变量后生成 os.conf / identity.conf / local.conf /
//    local.zsh
// ---------------------------------------------------------------------------

test('第 2 层：生成本机专属文件', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const r = installSh(
    repo,
    home,
    ['--link-only', '--platform', 'linux', '--yes'],
    { DEV_CONFIG_GIT_NAME: 'name1', DEV_CONFIG_GIT_EMAIL: 'addr.example.invalid' },
  );
  assert.equal(r.status, 0, `安装失败:\n${r.stdout}${r.stderr}`);

  // os.conf 内容正好是两行：[include] 和 Tab 缩进的 path = ...
  assert.equal(
    readFileSync(path.join(home, '.config', 'git', 'os.conf'), 'utf8'),
    '[include]\n\tpath = ~/.config/git/os/linux.conf\n',
    'os.conf 内容不符合预期',
  );
  const identity = readFileSync(path.join(home, '.config', 'git', 'identity.conf'), 'utf8');
  assert.ok(identity.includes('name1'), 'identity.conf 应包含提供的 git 用户名');
  assert.ok(identity.includes('addr.example.invalid'), 'identity.conf 应包含提供的 git 邮箱');
  assert.ok(existsSync(path.join(home, '.config', 'git', 'local.conf')), '应生成 local.conf');
  assert.ok(existsSync(path.join(home, '.config', 'zsh', 'local.zsh')), '应生成 local.zsh');
});

// ---------------------------------------------------------------------------
// 6. git 能读到这套配置（user.name / user.email / core.autocrlf /
//    init.defaultBranch / 默认分支 main）
// ---------------------------------------------------------------------------

test('第 2 层：git 能读到安装的配置', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const r = installSh(
    repo,
    home,
    ['--link-only', '--platform', 'linux', '--yes'],
    { DEV_CONFIG_GIT_NAME: 'name1', DEV_CONFIG_GIT_EMAIL: 'addr.example.invalid' },
  );
  assert.equal(r.status, 0, `安装失败:\n${r.stdout}${r.stderr}`);

  // 临时建一个空仓库，用干净环境（HOME=home）读取配置
  const gitRepo = path.join(tmp, 'gitrepo');
  mkdirSync(gitRepo);
  const env = hermeticEnv(home);
  const init = run('git', ['init'], { cwd: gitRepo, env });
  assert.equal(init.status, 0, `git init 失败:\n${init.stderr}`);

  const branch = run('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: gitRepo, env });
  assert.equal(branch.stdout.trim(), 'main', 'git init 之后的默认分支应是 main');

  const expectations = [
    ['user.name', 'name1'],
    ['user.email', 'addr.example.invalid'],
    ['core.autocrlf', 'input'],
    ['init.defaultBranch', 'main'],
  ];
  for (const [key, expected] of expectations) {
    const rr = run('git', ['config', key], { cwd: gitRepo, env });
    assert.equal(rr.status, 0, `git config ${key} 读取失败:\n${rr.stderr}`);
    assert.equal(rr.stdout.trim(), expected, `git config ${key} 应为 ${expected}`);
  }
});

// ---------------------------------------------------------------------------
// 7. --dry-run 不改动任何东西：home 目录保持为空
// ---------------------------------------------------------------------------

test('第 2 层：--dry-run 不改动任何东西', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const r = installSh(repo, home, [...LINUX_ARGS, '--dry-run']);
  assert.equal(r.status, 0, `--dry-run 失败:\n${r.stdout}${r.stderr}`);
  assert.deepEqual(readdirSync(home), [], 'home 目录应保持为空');
});

// ---------------------------------------------------------------------------
// 8. 非法参数：各种错误用法都是退出码 1，且不产生任何目录
// ---------------------------------------------------------------------------

test('第 2 层：非法参数报错退出', { skip: SKIP_ON_WINDOWS }, () => {
  const cases = [
    { args: ['--link-only', '--platform', 'windows', '--yes'], expect: '不受支持' },
    { args: ['--link-only', '--skip', 'bogus'], expect: '不支持的值' },
    { args: ['--bogus'], expect: '无法识别的选项' },
    { args: ['--home=--x'], expect: '需要一个参数' },
    { args: ['--platform=--x'], expect: '需要一个参数' },
    { args: ['--home'], expect: '需要一个参数' },
    { args: ['--platform'], expect: '需要一个参数' },
    { args: ['--repo'], expect: '需要一个参数' },
    { args: ['--tools'], expect: '需要一个参数' },
    { args: ['--skip'], expect: '需要一个参数' },
  ];
  for (const c of cases) {
    const { tmp, repo, home } = setup();
    const label = c.args.join(' ') || '(空参数)';
    const r = installSh(repo, home, c.args);
    assert.equal(r.status, 1, `参数 ${label} 应以退出码 1 失败，实际 ${r.status}\n${r.stdout}${r.stderr}`);
    const out = r.stderr + r.stdout;
    assert.ok(out.includes(c.expect), `参数 ${label} 的报错应含「${c.expect}」，实际: ${out.trim()}`);
    // 临时目录里只有仓库副本和 home，没有多出任何目录；home 保持为空
    assert.deepEqual(readdirSync(tmp).sort(), ['home', 'repo'], '临时目录里不应多出任何目录');
    assert.deepEqual(readdirSync(home), [], 'home 应保持为空');
  }
});

// ---------------------------------------------------------------------------
// 9. 清单里有问题的行：逐个报错、行号正确、一个链接都不建
// ---------------------------------------------------------------------------

test('第 2 层：links.tsv 有问题的行会被逐个报错且不建任何链接', { skip: SKIP_ON_WINDOWS }, () => {
  // 追加到末尾的五种坏行
  const badLines = [
    { label: '只有一个字段', text: 'onlyonefield', expect: '目标路径为空' },
    { label: '目标路径含 ..', text: '.config/starship.toml\t../outside\tall', expect: '不允许包含 ..' },
    { label: '目标路径以 / 开头', text: '.config/starship.toml\t/absolutely/outside\tall', expect: '目标路径必须是相对路径' },
    { label: '源路径以 / 开头', text: '/etc/hostname\t.config/evil\tall', expect: '源路径必须是相对路径' },
    { label: '源文件不存在', text: 'no/such/file\t.config/missing\tall', expect: '仓库内源路径不存在' },
  ];
  for (const c of badLines) {
    const { tmp, repo, home } = setup();
    const linksPath = path.join(repo, 'links.tsv');
    // 追加前先保证文件以换行结尾，再记录追加前的物理行数
    let raw = readFileSync(linksPath, 'utf8');
    if (!raw.endsWith('\n')) raw += '\n';
    writeFileSync(linksPath, raw);
    const beforeLines = raw.split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === '')).length;
    appendFileSync(linksPath, `${c.text}\n`);

    const r = installSh(repo, home, LINUX_ARGS);
    assert.equal(r.status, 1, `坏行（${c.label}）应使安装以退出码 1 失败\n${r.stdout}${r.stderr}`);
    const m = r.stderr.match(/第 (\d+) 行/);
    assert.ok(m, `报错里应包含行号: ${r.stderr.trim()}`);
    assert.equal(
      Number(m[1]),
      beforeLines + 1,
      `${c.label}: 报错行号应为追加后的物理行号 ${beforeLines + 1}`,
    );
    assert.ok(r.stderr.includes(c.expect), `${c.label}: 报错应含「${c.expect}」: ${r.stderr.trim()}`);
    assert.deepEqual(readdirSync(home), [], 'home 应保持为空（一个链接都没建）');
  }

  // 插入到第一条数据行之前：报错行号 = 该行的物理行号
  const { tmp, repo, home } = setup();
  const linksPath = path.join(repo, 'links.tsv');
  const rawLines = readFileSync(linksPath, 'utf8').split('\n');
  const idx = rawLines.findIndex((l) => {
    const first = l.replace(/\r$/, '').replace(/^[\t ]+/, '');
    return first !== '' && !first.startsWith('#');
  });
  assert.ok(idx >= 0, 'links.tsv 里应存在数据行');
  rawLines.splice(idx, 0, 'onlyonefield');
  writeFileSync(linksPath, `${rawLines.join('\n')}`);
  const r = installSh(repo, home, LINUX_ARGS);
  assert.equal(r.status, 1, `插入的坏行应使安装失败\n${r.stdout}${r.stderr}`);
  const m = r.stderr.match(/第 (\d+) 行/);
  assert.ok(m, `报错里应包含行号: ${r.stderr.trim()}`);
  assert.equal(Number(m[1]), idx + 1, `插入行的报错行号应等于其物理行号 ${idx + 1}`);
  assert.deepEqual(readdirSync(home), [], 'home 应保持为空（一个链接都没建）');
});

// ---------------------------------------------------------------------------
// 10. 缩进的注释行和只有空格的行被忽略
// ---------------------------------------------------------------------------

test('第 2 层：缩进注释行与空白行被忽略', { skip: SKIP_ON_WINDOWS }, () => {
  // 基线：不追加任何内容时的链接数量
  const base = setup();
  const r0 = installSh(base.repo, base.home, LINUX_ARGS);
  assert.equal(r0.status, 0, `基线安装失败:\n${r0.stdout}${r0.stderr}`);
  const baselineCount = listSymlinks(base.home).length;
  assert.ok(baselineCount > 0, '基线应建出链接');

  // 追加缩进注释行和只有空格的行后再装，链接数量不变
  const { tmp, repo, home } = setup();
  appendFileSync(path.join(repo, 'links.tsv'), '   # 这是一行缩进的注释\n   \n');
  const r = installSh(repo, home, LINUX_ARGS);
  assert.equal(r.status, 0, `安装失败:\n${r.stdout}${r.stderr}`);
  assert.equal(
    listSymlinks(home).length,
    baselineCount,
    '追加注释/空白行后链接数量应与不追加时相同',
  );
});

// ---------------------------------------------------------------------------
// 11. 旧 Ghostty 配置（darwin）：--yes 备份；不带 --yes 的 dry-run 打印「跳过」
// ---------------------------------------------------------------------------

test('第 2 层：旧 Ghostty 配置的处理', { skip: SKIP_ON_WINDOWS }, () => {
  const legacyRel = path.join('Library', 'Application Support', 'com.mitchellh.ghostty');

  // 场景 1：--yes 时 config.ghostty 被改名为 .bak.<时间戳> 且内容保留
  {
    const { tmp, repo, home } = setup();
    const legacyDir = path.join(home, legacyRel);
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(path.join(legacyDir, 'config.ghostty'), 'font-size = 14\n');
    const r = installSh(repo, home, DARWIN_ARGS);
    assert.equal(r.status, 0, `安装失败:\n${r.stdout}${r.stderr}`);
    assert.ok(!existsSync(path.join(legacyDir, 'config.ghostty')), '旧 config.ghostty 应被改名');
    const baks = readdirSync(legacyDir).filter((n) => n.startsWith('config.ghostty.bak.'));
    assert.equal(baks.length, 1, '应产生恰好一个 config.ghostty 备份');
    assert.equal(
      readFileSync(path.join(legacyDir, baks[0]), 'utf8'),
      'font-size = 14\n',
      '备份内容应保留',
    );
  }

  // 场景 2：不带 --yes 的 --dry-run，输出关于它的是「跳过」而不是 mv 计划
  {
    const { tmp, repo, home } = setup();
    const legacyDir = path.join(home, legacyRel);
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(path.join(legacyDir, 'config.ghostty'), 'theme = dark\n');
    const r = installSh(repo, home, ['--link-only', '--platform', 'darwin', '--dry-run']);
    assert.equal(r.status, 0, `--dry-run 失败:\n${r.stdout}${r.stderr}`);
    assert.ok(
      r.stdout.includes('跳过旧 Ghostty 配置'),
      `dry-run 输出应包含「跳过旧 Ghostty 配置」:\n${r.stdout}`,
    );
    assert.ok(
      !/mv "[^"]*config\.ghostty"/.test(r.stdout),
      `dry-run 不应打印对 config.ghostty 的 mv 计划:\n${r.stdout}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 12. .zshenv 经软链加载后能找到仓库：DEV_CONFIG_ROOT == 仓库副本真实路径
// ---------------------------------------------------------------------------

test('第 2 层：.zshenv 经软链加载后 DEV_CONFIG_ROOT 指向仓库', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const r1 = installSh(repo, home, LINUX_ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);

  const r2 = run('zsh', ['-c', 'echo $DEV_CONFIG_ROOT'], { cwd: tmp, env: hermeticEnv(home) });
  assert.equal(r2.status, 0, `zsh 运行失败:\n${r2.stderr}`);
  assert.equal(
    r2.stdout.trim(),
    realpathSync(repo),
    'DEV_CONFIG_ROOT 应等于仓库副本的真实路径',
  );
});

// ---------------------------------------------------------------------------
// 12.5 假 mise：install 步骤失败时继续完成其余步骤，小结列出没装上的工具，
//      最后以退出码 1 结束（与 install.ps1 一侧的用例对应）
// ---------------------------------------------------------------------------

// 完整安装的参数：personal（本机文件）与 hook（安装后钩子）不跳过，供断言
// 「后续步骤确实执行了」；zsh 已在镜像里 / --skip 只是保险
const FAKE_MISE_ARGS = ['--platform', 'linux', '--yes', '--skip', 'zsh'];
// 只关心 tools 步骤的参数：personal 与 hook 跳过，缩小用面
const FAKE_MISE_TOOLS_ONLY_ARGS = ['--platform', 'linux', '--yes', '--skip', 'zsh,personal,hook'];

// 假 mise 装工具失败（退出码 1）：不中止——本机专属文件照常生成、安装后钩子
// 照常执行，小结列出没装上的工具（含 ANSI 颜色码的那行也能解析出），stdout
// 有「其余步骤已完成」，最后以退出码 1 结束；mise install 失败后还问了
// mise ls --missing，且是在安装目标目录下问的
test('第 2 层：假 mise 装工具失败时继续完成并以退出码 1 结束', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const binDir = path.join(tmp, 'bin');
  writeFakeMise(binDir);
  const marker = path.join(tmp, 'hook-marker.txt');
  mkdirSync(path.join(repo, 'local'));
  writeFileSync(
    path.join(repo, 'local', 'after-install.sh'),
    `#!/bin/sh\necho 'hook ran' > '${marker}'\n`,
    { mode: 0o755 },
  );
  const log = path.join(tmp, 'mise.log');
  const r = installSh(
    repo,
    home,
    FAKE_MISE_ARGS,
    fakeMiseEnv(binDir, {
      log,
      exit: 1,
      missing:
        'swag  2.0.0-rc6 (missing)  /home/u/.config/mise/config.toml  latest\n'
        + '\x1b[32mnpm:serve\x1b[0m  14.2.8 (missing)  /home/u/.config/mise/config.toml  latest',
    }),
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  assert.ok(r.stderr.includes('没有装上'), `stderr 应包含 没有装上: ${r.stderr}`);
  assert.ok(r.stderr.includes('swag 2.0.0-rc6'), `stderr 应包含 swag 2.0.0-rc6: ${r.stderr}`);
  assert.ok(r.stderr.includes('npm:serve 14.2.8'), `stderr 应包含 npm:serve 14.2.8: ${r.stderr}`);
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

// --tools swag node：mise ls --missing 把配置里所有没装上的工具都列出来时，
// 只报告这次点名的 swag 与 node，不报告没被点名的 ripgrep
test('第 2 层：--tools 时只报告点名的工具', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const binDir = path.join(tmp, 'bin');
  writeFakeMise(binDir);
  const log = path.join(tmp, 'mise.log');
  const r = installSh(
    repo,
    home,
    [...FAKE_MISE_TOOLS_ONLY_ARGS, '--tools', 'swag node'],
    fakeMiseEnv(binDir, {
      log,
      exit: 1,
      missing:
        'swag  2.0.0-rc6 (missing)  cfg  latest\n'
        + 'node  22.24.0 (missing)  cfg  22\n'
        + 'ripgrep  14.1.1 (missing)  cfg  latest',
    }),
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  assert.ok(r.stderr.includes('swag 2.0.0-rc6'), `stderr 应包含 swag 2.0.0-rc6: ${r.stderr}`);
  assert.ok(r.stderr.includes('node 22.24.0'), `stderr 应包含 node 22.24.0: ${r.stderr}`);
  assert.ok(!r.stderr.includes('ripgrep'), `stderr 不应包含没被点名的 ripgrep: ${r.stderr}`);
});

// mise install 失败但问不出没装上的工具（ls --missing 没有输出）：给出笼统
// 提示，其余步骤照常完成，仍以退出码 1 结束
test('第 2 层：列不出没装上的工具时给出笼统提示', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const binDir = path.join(tmp, 'bin');
  writeFakeMise(binDir);
  const log = path.join(tmp, 'mise.log');
  const r = installSh(
    repo,
    home,
    FAKE_MISE_TOOLS_ONLY_ARGS,
    fakeMiseEnv(binDir, { log, exit: 1, missing: '' }),
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  assert.ok(
    r.stderr.includes('没有列出没装上的工具'),
    `stderr 应包含笼统提示: ${r.stderr}`,
  );
  assert.ok(r.stdout.includes('其余步骤已完成'), `stdout 应包含 其余步骤已完成:\n${r.stdout}`);
});

// --tools node@22：点名带版本号也能对上（按「工具名@开头」匹配），没被点名的
// ripgrep 不报
test('第 2 层：点名时带版本号也能对上', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const binDir = path.join(tmp, 'bin');
  writeFakeMise(binDir);
  const log = path.join(tmp, 'mise.log');
  const r = installSh(
    repo,
    home,
    [...FAKE_MISE_TOOLS_ONLY_ARGS, '--tools', 'node@22'],
    fakeMiseEnv(binDir, {
      log,
      exit: 1,
      missing:
        'node  22.24.0 (missing)  cfg  22\n'
        + 'ripgrep  14.1.1 (missing)  cfg  latest',
    }),
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  assert.ok(r.stderr.includes('node 22.24.0'), `stderr 应包含 node 22.24.0: ${r.stderr}`);
  assert.ok(!r.stderr.includes('ripgrep'), `stderr 不应包含没被点名的 ripgrep: ${r.stderr}`);
});

// 同一个工具缺多个版本：不同版本各报一行，完全相同的行只报一次
test('第 2 层：同一个工具缺两个版本只报一次', { skip: SKIP_ON_WINDOWS }, () => {
  // 场景 1：node 缺 22.24.0 与 20.0.0 两个版本，其中 22.24.0 出现两次
  {
    const { tmp, repo, home } = setup();
    const binDir = path.join(tmp, 'bin');
    writeFakeMise(binDir);
    const log = path.join(tmp, 'mise.log');
    const r = installSh(
      repo,
      home,
      FAKE_MISE_TOOLS_ONLY_ARGS,
      fakeMiseEnv(binDir, {
        log,
        exit: 1,
        missing:
          'node  22.24.0 (missing)  cfg  22\n'
          + 'node  20.0.0 (missing)  cfg  20\n'
          + 'node  22.24.0 (missing)  cfg  22',
      }),
    );
    assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
    assert.ok(r.stderr.includes('有 2 个工具没有装上'), `stderr 应报告 2 个工具:\n${r.stderr}`);
    assert.equal(
      (r.stderr.match(/^  node 22\.24\.0$/gm) ?? []).length,
      1,
      `node 22.24.0 在小结里应只出现一行:\n${r.stderr}`,
    );
    assert.equal(
      (r.stderr.match(/^  node 20\.0\.0$/gm) ?? []).length,
      1,
      `node 20.0.0 在小结里应只出现一行:\n${r.stderr}`,
    );
  }
  // 场景 2：两行完全相同 -> 只报一次
  {
    const { tmp, repo, home } = setup();
    const binDir = path.join(tmp, 'bin');
    writeFakeMise(binDir);
    const log = path.join(tmp, 'mise.log');
    const r = installSh(
      repo,
      home,
      FAKE_MISE_TOOLS_ONLY_ARGS,
      fakeMiseEnv(binDir, {
        log,
        exit: 1,
        missing:
          'node  22.24.0 (missing)  cfg  22\n'
          + 'node  22.24.0 (missing)  cfg  22',
      }),
    );
    assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
    assert.ok(r.stderr.includes('有 1 个工具没有装上'), `stderr 应报告 1 个工具:\n${r.stderr}`);
    assert.equal(
      (r.stderr.match(/^  node 22\.24\.0$/gm) ?? []).length,
      1,
      `完全相同的两行应只报一次:\n${r.stderr}`,
    );
  }
});

// --tools 给的是 npm:@scope/pkg 这种名字里本来就含 @ 的工具时，点名匹配不被
// 名字里的 @ 搞乱：报告点名的 npm:@scope/pkg，不报告 npm:serve
test('第 2 层：--tools 点名 npm:@scope/pkg 不被名字里的 @ 搞乱', { skip: SKIP_ON_WINDOWS }, () => {
  const { tmp, repo, home } = setup();
  const binDir = path.join(tmp, 'bin');
  writeFakeMise(binDir);
  const log = path.join(tmp, 'mise.log');
  const r = installSh(
    repo,
    home,
    [...FAKE_MISE_TOOLS_ONLY_ARGS, '--tools', 'npm:@scope/pkg'],
    fakeMiseEnv(binDir, {
      log,
      exit: 1,
      missing:
        'npm:@scope/pkg  1.2.3 (missing)  cfg  latest\n'
        + 'npm:serve  14.2.8 (missing)  cfg  latest',
    }),
  );
  assert.equal(r.status, 1, `应以退出码 1 结束:\n${r.stdout}${r.stderr}`);
  assert.ok(
    r.stderr.includes('npm:@scope/pkg 1.2.3'),
    `stderr 应包含 npm:@scope/pkg 1.2.3: ${r.stderr}`,
  );
  assert.ok(!r.stderr.includes('npm:serve 14.2.8'), `stderr 不应包含 npm:serve 14.2.8: ${r.stderr}`);
});

// ---------------------------------------------------------------------------
// 13. 不污染被测仓库：测试前后 SRC 文件列表相同，且没有生成的本机文件
// ---------------------------------------------------------------------------

test('第 2 层：测试不污染被测仓库', { skip: SKIP_ON_WINDOWS }, () => {
  const after = listFiles(SRC);
  assert.deepEqual(
    after,
    SRC_FILES_BEFORE,
    'SRC 下的文件列表在测试前后不一致',
  );
  for (const rel of GENERATED_IN_REPO) {
    assert.ok(!existsSync(path.join(SRC, rel)), `仓库里不应出现生成的文件: ${rel}`);
  }
});
