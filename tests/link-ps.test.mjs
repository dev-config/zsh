// ==============================================================================
// link-ps.test.mjs —— 第 2 层：install.ps1 的隔离链接测试
//
// 与 link.test.mjs 一一对应，验证 install.ps1 的链接行为。每个测试自己建
// 临时目录、复制仓库副本、建干净的 home；install.ps1 一律通过 lib.mjs 的
// installPs1 运行（hermetic 环境变量 + -Home 指向临时目录），绝不碰真实 $HOME。
// 期望值尽量从 links.tsv 动态计算，不写死数量。
// 有 pwsh 的环境都跑（Linux 测试镜像、Windows CI）；没有 pwsh 时整组跳过。
// Windows 上 install.ps1 建 junction，Node 的 lstatSync 把 junction 也报告为
// 符号链接；readlinkSync 的结果可能带 \\?\ 前缀，比较前要去掉。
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  SRC,
  makeTmp,
  copyRepo,
  installPs1,
  installEnv,
  run,
  readManifest,
  listFiles,
  hasCommand,
} from './lib.mjs';

// 没有 pwsh 时整组跳过
const SKIP_NO_PWSH = hasCommand('pwsh') ? false : '未安装 pwsh，跳过';

// 常用参数：只建链接（installPs1 已固定带 -Home）。personal（本机文件生成）
// 必须跳过：那些文件会穿过链接写进仓库副本，破坏「仓库源目录完好无损」
// 一类的基线断言；$PROFILE 接入不跳过（存根建在 home 下，不影响链接断言）。
const ARGS = ['-LinkOnly', '-Skip', 'personal'];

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

// links.tsv 的一行是否适用于某平台（与 install.ps1 一致：空表或 all = 所有平台）
function platformMatches(row, platform) {
  return (
    row.platforms.length === 0
    || row.platforms.includes('all')
    || row.platforms.includes(platform)
  );
}

// 适用于 windows 的清单行数（即 install.ps1 应建出的链接数）
function windowsRowCount(manifest) {
  return manifest.filter((row) => platformMatches(row, 'windows')).length;
}

// 链接总数 = 适用于 windows 的清单行数 + 1（Windows Terminal 配色片段，
// 目标在 <home>/AppData/Local 下，不在清单里）
function expectedLinkCount(manifest) {
  return windowsRowCount(manifest) + 1;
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

// 递归收集 root 下的链接（相对路径；链接本身不深入）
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

// Windows 上 junction/symlink 的 readlinkSync 结果可能带 \\?\ 前缀，比较前去掉
function stripLinkPrefix(p) {
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

// pwsh 的报错里可能带 ANSI 转义序列（绑定器的错误是带颜色的），匹配前去掉
function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

// 断言一次失败的参数运行：退出码 1、临时目录里只有仓库副本和 home、home 为空
function assertRejected(r, tmp, home, label) {
  assert.equal(r.status, 1, `${label} 应以退出码 1 失败，实际 ${r.status}\n${r.stdout}${r.stderr}`);
  assert.deepEqual(readdirSync(tmp).sort(), ['home', 'repo'], `${label}: 临时目录里不应多出任何目录`);
  assert.deepEqual(readdirSync(home), [], `${label}: home 应保持为空`);
}

// ---------------------------------------------------------------------------
// 1. windows 平台：清单里适用于 windows 的行都建了链接并指向仓库副本；
//    不适用的行没有建
// ---------------------------------------------------------------------------

test('第 2 层：windows 平台按清单建立链接', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, ARGS);
  assert.equal(r.status, 0, `install.ps1 失败:\n${r.stdout}${r.stderr}`);

  const manifest = readManifest();
  for (const row of manifest) {
    const target = path.join(home, row.dst);
    if (platformMatches(row, 'windows')) {
      assert.ok(
        lstatSync(target).isSymbolicLink(),
        `应为链接（Windows 上 junction 也算）: ${row.dst}`,
      );
      // Windows 上 junction 目标字符串与 Node 规范化的字符串可能有大小写 /
      // 8.3 短路径差异，两边都先 realpathSync 再比较（Linux 上恒等）
      assert.equal(
        realpathSync(stripLinkPrefix(readlinkSync(target))),
        realpathSync(path.join(repo, row.src)),
        `链接指向不正确: ${row.dst}`,
      );
    } else {
      assert.ok(!pathExistsAny(target), `不适用于 windows 的行不应建链: ${row.dst}`);
    }
  }
  // home 下的链接数量与「清单 + 配色片段」一致（无多余链接）
  assert.equal(
    listSymlinks(home).length,
    expectedLinkCount(manifest),
    '链接数量应与清单 + 配色片段一致',
  );
});

// ---------------------------------------------------------------------------
// 2. 幂等：同样的命令再跑一次，退出码 0，全部「已链接，跳过」，无 .bak
// ---------------------------------------------------------------------------

test('第 2 层：重复安装是幂等的', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const first = installPs1(repo, home, ARGS);
  assert.equal(first.status, 0, `首次安装失败:\n${first.stdout}${first.stderr}`);

  const second = installPs1(repo, home, ARGS);
  assert.equal(second.status, 0, `重复安装失败:\n${second.stdout}${second.stderr}`);
  const expectedCount = expectedLinkCount(readManifest());
  const skipped = (second.stdout.match(/已链接，跳过/g) ?? []).length;
  assert.equal(skipped, expectedCount, `应全部「已链接，跳过」，实际 ${skipped}/${expectedCount}`);
  assert.deepEqual(listBakEntries(home), [], 'home 下不应产生 .bak 文件');
});

// ---------------------------------------------------------------------------
// 3. 已有目录被备份，-Unlink 恢复原状；仓库副本的源目录完好无损
// ---------------------------------------------------------------------------

test('第 2 层：已有目录被备份，-Unlink 恢复原状', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  // 记录仓库副本里被链接的源目录的文件基线（防止撤销时穿过链接误删仓库）
  const linkedSrcs = readManifest()
    .filter((row) => platformMatches(row, 'windows'))
    .map((row) => row.src);
  const srcBaseline = Object.fromEntries(
    linkedSrcs.map((src) => [src, listFiles(path.join(repo, src))]),
  );

  // 预先在 home 下建一个普通目录 .config/git 并放一个文件
  mkdirSync(path.join(home, '.config', 'git'), { recursive: true });
  writeFileSync(path.join(home, '.config', 'git', 'keep.txt'), '要保留的内容\n');

  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);

  // 安装后 .config/git 是指向仓库的链接，原目录被改名为 .bak.<时间戳>
  const gitTarget = path.join(home, '.config', 'git');
  assert.ok(lstatSync(gitTarget).isSymbolicLink(), '.config/git 应被替换为链接');
  const bakName = readdirSync(path.join(home, '.config')).find((n) => n.startsWith('git.bak.'));
  assert.ok(bakName, '应存在 .config/git.bak.<时间戳> 备份目录');
  assert.equal(
    readFileSync(path.join(home, '.config', bakName, 'keep.txt'), 'utf8'),
    '要保留的内容\n',
    '备份里的文件内容应保留',
  );

  // -Unlink 之后链接消失，原来的目录和文件回到原位
  const r2 = installPs1(repo, home, ['-Unlink']);
  assert.equal(r2.status, 0, `-Unlink 失败:\n${r2.stdout}${r2.stderr}`);
  const restored = lstatSync(gitTarget);
  assert.ok(restored.isDirectory() && !restored.isSymbolicLink(), '.config/git 应恢复为普通目录');
  assert.equal(
    readFileSync(path.join(gitTarget, 'keep.txt'), 'utf8'),
    '要保留的内容\n',
    '恢复后的文件内容应保留',
  );
  assert.deepEqual(listSymlinks(home), [], '-Unlink 后不应残留链接');
  assert.deepEqual(listBakEntries(home), [], '-Unlink 后不应残留 .bak');

  // 仓库副本的源目录和里面的文件完好无损
  for (const src of linkedSrcs) {
    assert.deepEqual(
      listFiles(path.join(repo, src)),
      srcBaseline[src],
      `仓库源目录应完好无损: ${src}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3.5 Windows Terminal 配色片段：链接建在 AppData/Local 下，-Unlink 后消失
// ---------------------------------------------------------------------------

test('第 2 层：Windows Terminal 配色片段链接与 -Unlink', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const fragment = path.join(
    home, 'AppData', 'Local', 'Microsoft', 'Windows Terminal', 'Fragments', 'dev-config',
  );

  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);
  assert.ok(lstatSync(fragment).isSymbolicLink(), '配色片段应是链接');
  // Windows 上两边都先 realpathSync 再比较（Linux 上恒等，见上面测试 1 的说明）
  assert.equal(
    realpathSync(stripLinkPrefix(readlinkSync(fragment))),
    realpathSync(path.join(repo, '.config', 'windows-terminal')),
    '配色片段应指向仓库副本的 .config/windows-terminal',
  );

  const r2 = installPs1(repo, home, ['-Unlink']);
  assert.equal(r2.status, 0, `-Unlink 失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(!pathExistsAny(fragment), '-Unlink 后配色片段链接应消失');
});

// ---------------------------------------------------------------------------
// 4. -Unlink 只动自己建的链接：指向别处的链接原样保留
// ---------------------------------------------------------------------------

test('第 2 层：-Unlink 只动自己建的链接', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  // 在清单某一行的目标位置预先放一个指向别处的链接。
  // 用 junction 类型：Windows 上不需要特权；Linux 上 type 被忽略，就是普通软链。
  const other = path.join(tmp, 'other');
  mkdirSync(other);
  writeFileSync(path.join(other, 'keep.txt'), '别处的内容\n');
  const target = path.join(home, '.config', 'git');
  mkdirSync(path.join(home, '.config'), { recursive: true });
  symlinkSync(other, target, 'junction');

  const r = installPs1(repo, home, ['-Unlink']);
  assert.equal(r.status, 0, `-Unlink 失败:\n${r.stdout}${r.stderr}`);
  assert.ok(lstatSync(target).isSymbolicLink(), '别人的链接不应被删除');
  assert.equal(
    stripLinkPrefix(readlinkSync(target)),
    stripLinkPrefix(other),
    '别人的链接指向不应改变',
  );
  assert.equal(
    readFileSync(path.join(target, 'keep.txt'), 'utf8'),
    '别处的内容\n',
    '链接指向的目录内容应不变',
  );
});

// ---------------------------------------------------------------------------
// 5. -DryRun 不改动任何东西：home 保持为空，打印的 ln 计划数与清单一致
// ---------------------------------------------------------------------------

test('第 2 层：-DryRun 不改动任何东西', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, [...ARGS, '-DryRun']);
  assert.equal(r.status, 0, `-DryRun 失败:\n${r.stdout}${r.stderr}`);
  assert.deepEqual(readdirSync(home), [], 'home 目录应保持为空');
  const expectedCount = expectedLinkCount(readManifest());
  const plans = (r.stdout.match(/\[dry-run\] ln /g) ?? []).length;
  assert.equal(plans, expectedCount, `应打印 ${expectedCount} 条 ln 计划，实际 ${plans}`);
});

// ---------------------------------------------------------------------------
// 6. 从没安装过的 home 上运行 -Unlink：退出码 0，home 仍为空
// ---------------------------------------------------------------------------

test('第 2 层：从没安装过的 home 上运行 -Unlink', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, ['-Unlink']);
  assert.equal(r.status, 0, `-Unlink 失败:\n${r.stdout}${r.stderr}`);
  assert.deepEqual(readdirSync(home), [], 'home 目录应保持为空');
});

// ---------------------------------------------------------------------------
// 7. 非法参数：各种错误用法都是退出码 1，且不产生任何目录
//    （pwsh 绑定器自己拒绝的用例报英文消息；脚本校验的用例报中文消息）
// ---------------------------------------------------------------------------

test('第 2 层：非法参数报错退出', { skip: SKIP_NO_PWSH }, () => {
  const cases = [
    // 绑定器自己报错：未知的参数名
    { args: ['-Bogus'], expect: null },
    // 绑定器自己报错：多余的位置参数
    { args: ['somevalue'], expect: null },
    { args: ['-Skip', 'bogus'], expect: '不支持的值' },
    { args: ['-Skip', 'font,,terminal'], expect: '含有空值' },
    // 第二个 -Home：pwsh 绑定器在绑定阶段就拒绝（值以 - 开头时不会绑定成值），
    // 退出码 1 且不做任何改动；脚本侧的「需要一个参数」校验只在 -Home 是
    // 唯一出现、且值不是已声明参数名时才轮得到（见 install.ps1 的说明）
    { args: ['-Home', '-DryRun'], expect: null },
  ];
  for (const c of cases) {
    const { tmp, repo, home } = setup();
    const label = c.args.join(' ') || '(空参数)';
    const r = installPs1(repo, home, c.args);
    assertRejected(r, tmp, home, `参数 ${label}`);
    if (c.expect !== null) {
      const out = stripAnsi(r.stderr) + stripAnsi(r.stdout);
      assert.ok(out.includes(c.expect), `参数 ${label} 的报错应含「${c.expect}」，实际: ${out.trim()}`);
    } else {
      assert.ok(
        stripAnsi(r.stderr).length > 0,
        `参数 ${label} 应有报错输出，实际 stderr 为空`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 8. 清单里有问题的行：逐个报错、行号正确、一个链接都不建
// ---------------------------------------------------------------------------

test('第 2 层：links.tsv 有问题的行会被逐个报错且不建任何链接', { skip: SKIP_NO_PWSH }, () => {
  // 追加到末尾的坏行（平台列必须是 windows 或 all，否则不会被按平台选中）
  const badLines = [
    { label: '只有一个字段', text: 'onlyonefield', expect: '目标路径为空' },
    { label: '目标路径含 ..', text: '.config/starship.toml\t../outside\tall', expect: '不允许包含 ..' },
    { label: '目标路径以 / 开头', text: '.config/starship.toml\t/absolutely/outside\tall', expect: '目标路径必须是相对路径' },
    { label: '源路径以 / 开头', text: '/etc/hostname\t.config/evil\tall', expect: '源路径必须是相对路径' },
    { label: '源路径不存在', text: 'no/such/file\t.config/missing\twindows', expect: '仓库内源路径不存在' },
    { label: '源是单个文件', text: '.config/starship.toml\t.config/starship.toml\twindows', expect: '只支持链接目录' },
    { label: '目标路径重复', text: '.config/git\t.config/git\twindows', expect: '目标路径重复' },
    { label: '字段数过多', text: 'a\tb\twindows\textra', expect: '字段数应为' },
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

    const r = installPs1(repo, home, ARGS);
    assert.equal(r.status, 1, `坏行（${c.label}）应使安装以退出码 1 失败\n${r.stdout}${r.stderr}`);
    const out = stripAnsi(r.stderr) + stripAnsi(r.stdout);
    const m = out.match(/第 (\d+) 行/);
    assert.ok(m, `报错里应包含行号: ${out.trim()}`);
    assert.equal(
      Number(m[1]),
      beforeLines + 1,
      `${c.label}: 报错行号应为追加后的物理行号 ${beforeLines + 1}`,
    );
    assert.ok(out.includes(c.expect), `${c.label}: 报错应含「${c.expect}」: ${out.trim()}`);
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
  writeFileSync(linksPath, rawLines.join('\n'));
  const r = installPs1(repo, home, ARGS);
  assert.equal(r.status, 1, `插入的坏行应使安装失败\n${r.stdout}${r.stderr}`);
  const out = stripAnsi(r.stderr) + stripAnsi(r.stdout);
  const m = out.match(/第 (\d+) 行/);
  assert.ok(m, `报错里应包含行号: ${out.trim()}`);
  assert.equal(Number(m[1]), idx + 1, `插入行的报错行号应等于其物理行号 ${idx + 1}`);
  assert.deepEqual(readdirSync(home), [], 'home 应保持为空（一个链接都没建）');
});

// ---------------------------------------------------------------------------
// 9. 缩进的注释行和只有空格的行被忽略
// ---------------------------------------------------------------------------

test('第 2 层：缩进注释行与空白行被忽略', { skip: SKIP_NO_PWSH }, () => {
  // 基线：不追加任何内容时的链接数量
  const base = setup();
  const r0 = installPs1(base.repo, base.home, ARGS);
  assert.equal(r0.status, 0, `基线安装失败:\n${r0.stdout}${r0.stderr}`);
  const baselineCount = listSymlinks(base.home).length;
  assert.ok(baselineCount > 0, '基线应建出链接');

  // 追加缩进注释行和只有空格的行后再装，链接数量不变
  const { tmp, repo, home } = setup();
  appendFileSync(path.join(repo, 'links.tsv'), '   # 这是一行缩进的注释\n   \n');
  const r = installPs1(repo, home, ARGS);
  assert.equal(r.status, 0, `安装失败:\n${r.stdout}${r.stderr}`);
  assert.equal(
    listSymlinks(home).length,
    baselineCount,
    '追加注释/空白行后链接数量应与不追加时相同',
  );
});

// ---------------------------------------------------------------------------
// 10. -Home 指向仓库目录本身：报错退出，仓库目录没有被改名备份
// ---------------------------------------------------------------------------

test('第 2 层：-Home 指向仓库目录本身时报错退出', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, repo, ARGS);
  assert.equal(r.status, 1, `应对 -Home=仓库目录报错退出\n${r.stdout}${r.stderr}`);
  const out = stripAnsi(r.stderr) + stripAnsi(r.stdout);
  assert.ok(out.includes('不能是仓库目录本身'), `报错应含「不能是仓库目录本身」: ${out.trim()}`);
  const gitDir = lstatSync(path.join(repo, '.config', 'git'));
  assert.ok(gitDir.isDirectory() && !gitDir.isSymbolicLink(), '.config/git 应仍是普通目录');
  assert.deepEqual(readdirSync(home), [], 'home 应保持为空');
});

// ---------------------------------------------------------------------------
// 11. -Help 打印用法：退出码 0，包含用法标题和每一个选项名
// ---------------------------------------------------------------------------

test('第 2 层：-Help 打印用法', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = installPs1(repo, home, ['-Help']);
  assert.equal(r.status, 0, `-Help 应以退出码 0 结束\n${r.stdout}${r.stderr}`);
  assert.ok(r.stdout.includes('用法: install.ps1'), 'stdout 应包含用法标题');
  for (const opt of ['-Home', '-Skip', '-LinkOnly', '-DryRun', '-Unlink', '-Yes', '-ProfilePath', '-Help']) {
    assert.ok(r.stdout.includes(opt), `stdout 应包含选项 ${opt}`);
  }
});

// ---------------------------------------------------------------------------
// 12. 不污染被测仓库：测试前后 SRC 文件列表相同
// ---------------------------------------------------------------------------

test('第 2 层：测试不污染被测仓库', { skip: SKIP_NO_PWSH }, () => {
  const after = listFiles(SRC);
  assert.deepEqual(
    after,
    SRC_FILES_BEFORE,
    'SRC 下的文件列表在测试前后不一致',
  );
});

// ---------------------------------------------------------------------------
// 13. -Home 的值以 - 开头（不是已声明的参数名）：绑定成 -Home 的值，脚本
//     校验报「需要一个参数」。不经 installPs1（它固定带 -Home），直接调 pwsh。
// ---------------------------------------------------------------------------

test('第 2 层：-Home 的值以 - 开头时报需要一个参数', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r = run('pwsh', ['-NoProfile', '-File', path.join(repo, 'install.ps1'), '-Home', '-x'], {
    cwd: path.dirname(repo),
    // 直接运行 install.ps1：用 installEnv（Windows 上不把 USERPROFILE 指到
    // home，pwsh 启动时写的缓存不会落进被测的 home；非 Windows 上两者恒等）
    env: installEnv(home),
  });
  assertRejected(r, tmp, home, '参数 -Home -x');
  assert.ok(
    stripAnsi(r.stderr).includes('需要一个参数'),
    `报错应含「需要一个参数」: ${stripAnsi(r.stderr).trim()}`,
  );
});

// ---------------------------------------------------------------------------
// 14. 清单里的目标路径是仓库目录本身（或它的上级目录）：报错退出，
//     任何链接都没建、仓库没有被改名备份
// ---------------------------------------------------------------------------

test('第 2 层：目标路径不能是仓库目录本身或它的上级目录', { skip: SKIP_NO_PWSH }, () => {
  // 仓库副本放在 home 之内（<home>/repo），这样才能覆盖「目标是仓库上级目录」
  const tmp = makeTmp();
  const home = path.join(tmp, 'home');
  mkdirSync(home);
  const repo = copyRepo(path.join(home, 'repo'));
  const linksPath = path.join(repo, 'links.tsv');
  let raw = readFileSync(linksPath, 'utf8');
  if (!raw.endsWith('\n')) raw += '\n';
  writeFileSync(linksPath, raw);
  // 追加一行目标为仓库目录本身的坏行
  appendFileSync(linksPath, '.config/git\trepo\twindows\n');

  const r = installPs1(repo, home, ARGS);
  assert.equal(r.status, 1, `应对目标为仓库目录的清单行报错退出\n${r.stdout}${r.stderr}`);
  const out = stripAnsi(r.stderr) + stripAnsi(r.stdout);
  assert.ok(out.includes('上级目录'), `报错应含「上级目录」: ${out.trim()}`);
  // 仓库里的文件还在原位（没有被改名成 repo.bak.<时间戳>）
  assert.ok(
    existsSync(path.join(repo, '.config', 'git', 'config')),
    '仓库里的 .config/git/config 应原样保留',
  );
  // home 下没有任何链接、任何 .bak. 条目
  assert.deepEqual(listSymlinks(home), [], 'home 下不应有链接');
  assert.deepEqual(listBakEntries(home), [], 'home 下不应有 .bak 条目');
  assert.equal(readdirSync(home).length, 1, 'home 下应只有仓库副本');
});

// ---------------------------------------------------------------------------
// 15. -Unlink 不看平台列：链接建好之后把平台列改成别的平台，-Unlink 照删
// ---------------------------------------------------------------------------

test('第 2 层：-Unlink 不看平台列', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);
  const gitTarget = path.join(home, '.config', 'git');
  assert.ok(lstatSync(gitTarget).isSymbolicLink(), '.config/git 应已建链');

  // 把 .config/git 行的平台列从 all 改成 linux
  const linksPath = path.join(repo, 'links.tsv');
  const raw = readFileSync(linksPath, 'utf8');
  const modified = raw.replace(
    /^\.config\/git\t\.config\/git\tall$/m,
    '.config/git\t.config/git\tlinux',
  );
  assert.notEqual(modified, raw, '应成功改写 links.tsv 里的平台列');
  writeFileSync(linksPath, modified);

  const r2 = installPs1(repo, home, ['-Unlink']);
  assert.equal(r2.status, 0, `-Unlink 失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(!pathExistsAny(gitTarget), '-Unlink 不看平台列，应删除 .config/git 的链接');
});

// ---------------------------------------------------------------------------
// 16. -Unlink 恢复最新的备份（有多个 .bak.* 时取名字排序最新的一个；
//     更旧的备份保留不动——删除备份不可逆，与 install.sh 一致）
// ---------------------------------------------------------------------------

test('第 2 层：-Unlink 恢复最新的备份', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  // 预先放两个备份目录，目标位置 .config/git 不存在
  mkdirSync(path.join(home, '.config'));
  mkdirSync(path.join(home, '.config', 'git.bak.20200101-000000'));
  writeFileSync(path.join(home, '.config', 'git.bak.20200101-000000', 'old.txt'), 'old\n');
  mkdirSync(path.join(home, '.config', 'git.bak.20210101-000000'));
  writeFileSync(path.join(home, '.config', 'git.bak.20210101-000000', 'new.txt'), 'new\n');

  const r = installPs1(repo, home, ['-Unlink']);
  assert.equal(r.status, 0, `-Unlink 失败:\n${r.stdout}${r.stderr}`);
  const gitTarget = path.join(home, '.config', 'git');
  const restored = lstatSync(gitTarget);
  assert.ok(restored.isDirectory() && !restored.isSymbolicLink(), '.config/git 应恢复为普通目录');
  assert.equal(
    readFileSync(path.join(gitTarget, 'new.txt'), 'utf8'),
    'new\n',
    '恢复的应是最新的备份',
  );
  assert.ok(
    !pathExistsAny(path.join(home, '.config', 'git.bak.20210101-000000')),
    '最新的备份已被恢复，原位置不再存在',
  );
  assert.equal(
    readFileSync(path.join(home, '.config', 'git.bak.20200101-000000', 'old.txt'), 'utf8'),
    'old\n',
    '更旧的备份应保留不动，内容不变',
  );
});

// ---------------------------------------------------------------------------
// 17. -Unlink -DryRun 不改动任何东西；之后真正 -Unlink 能正常恢复
// ---------------------------------------------------------------------------

test('第 2 层：-Unlink -DryRun 不改动任何东西', { skip: SKIP_NO_PWSH }, () => {
  const { tmp, repo, home } = setup();
  // 按测试 3 的方式预置一个真实的 .config/git 目录并安装（产生一个备份）
  mkdirSync(path.join(home, '.config', 'git'), { recursive: true });
  writeFileSync(path.join(home, '.config', 'git', 'keep.txt'), '要保留的内容\n');
  const r1 = installPs1(repo, home, ARGS);
  assert.equal(r1.status, 0, `安装失败:\n${r1.stdout}${r1.stderr}`);
  const gitTarget = path.join(home, '.config', 'git');
  const bakName = readdirSync(path.join(home, '.config')).find((n) => n.startsWith('git.bak.'));
  assert.ok(bakName, '应存在备份目录');
  const bakPath = path.join(home, '.config', bakName);

  // -Unlink -DryRun：退出码 0，链接和备份都原样保留，打印 rm / mv 计划
  const r2 = installPs1(repo, home, ['-Unlink', '-DryRun']);
  assert.equal(r2.status, 0, `-Unlink -DryRun 失败:\n${r2.stdout}${r2.stderr}`);
  assert.ok(lstatSync(gitTarget).isSymbolicLink(), '.config/git 仍应是链接');
  assert.ok(existsSync(bakPath), '备份目录应原样保留');
  assert.ok(r2.stdout.includes('[dry-run] rm "'), 'stdout 应有 [dry-run] rm " 行');
  assert.ok(r2.stdout.includes('[dry-run] mv "'), 'stdout 应有 [dry-run] mv " 行');

  // 之后真正 -Unlink 能正常恢复
  const r3 = installPs1(repo, home, ['-Unlink']);
  assert.equal(r3.status, 0, `-Unlink 失败:\n${r3.stdout}${r3.stderr}`);
  const restored = lstatSync(gitTarget);
  assert.ok(restored.isDirectory() && !restored.isSymbolicLink(), '.config/git 应恢复为普通目录');
  assert.equal(
    readFileSync(path.join(gitTarget, 'keep.txt'), 'utf8'),
    '要保留的内容\n',
    '恢复后的文件内容应保留',
  );
});
