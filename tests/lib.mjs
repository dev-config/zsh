// ==============================================================================
// lib.mjs —— 本地测试共用工具（static.test.mjs 与 link.test.mjs 共同引用）
//
// 约定：
//   - 被测仓库位置由 SRC 给出：容器里仓库只读挂载在 /src（环境变量
//     DEV_CONFIG_SRC=/src），直接在仓库里运行时取本文件上两级目录。
//   - install.sh 绝不在真实 $HOME 上运行：所有链接测试先 copyRepo 复制出
//     仓库副本，再用 installSh（hermetic 环境变量 + --home 指向临时目录）运行。
// ==============================================================================

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 被测仓库的位置：优先取环境变量 DEV_CONFIG_SRC，没有则取本文件上两级目录，
// 这样仓库只读挂载在 /src 时和直接在仓库里运行时都能工作。
export const SRC = process.env.DEV_CONFIG_SRC
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// 在系统临时目录里新建一个唯一目录，返回其绝对路径。
export function makeTmp() {
  return mkdtempSync(path.join(tmpdir(), 'dev-config-test-'));
}

// 把被测仓库（包含 .git）完整复制到 dest，返回 dest。测试一律对副本运行 install.sh。
export function copyRepo(dest) {
  cpSync(SRC, dest, { recursive: true });
  return dest;
}

// 返回干净的环境变量对象：只有 HOME（指向 home）和 PATH。
// 宿主/容器环境里的 XDG_* 等变量会误导被测工具读写真实目录，必须屏蔽。
export function hermeticEnv(home) {
  return {
    HOME: home,
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  };
}

// 同步执行命令，返回 { status, stdout, stderr }（stdout/stderr 为字符串）。
export function run(cmd, args, { cwd, env } = {}) {
  const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

// 用 bash 运行仓库副本里的 install.sh：
//   - 固定带 --home home；
//   - 环境变量 = hermeticEnv(home) 加上 extraEnv（保证 hermetic）；
//   - 工作目录 = 仓库副本和 home 所在的临时目录（不能是仓库副本里面）。
export function installSh(repoCopy, home, args = [], extraEnv = {}) {
  return run('bash', [path.join(repoCopy, 'install.sh'), '--home', home, ...args], {
    cwd: path.dirname(repoCopy),
    env: { ...hermeticEnv(home), ...extraEnv },
  });
}

// 解析 links.tsv，返回数据行数组，每项 { line, src, dst, platforms }：
//   line 是文件里的物理行号（1 起，含注释与空行）；platforms 是数组，
//   空数组表示适用于所有平台；注释行（含缩进的）与空行跳过。
export function readManifest() {
  return parseTsv(path.join(SRC, 'links.tsv'), (fields) => ({
    src: fields[0] ?? '',
    dst: fields[1] ?? '',
    platforms: (fields[2] ?? '') === '' ? [] : (fields[2] ?? '').split(','),
  }));
}

// 解析 aliases.tsv，返回数据行数组，每项 { name, command, scope }：
// scope 为空字符串表示 zsh 与 pwsh 两个 shell 都适用。
// （额外带 line 字段记录物理行号，方便格式校验时定位。）
export function readAliases() {
  return parseTsv(path.join(SRC, 'aliases.tsv'), (fields) => ({
    name: fields[0] ?? '',
    command: fields[1] ?? '',
    scope: fields[2] ?? '',
  }));
}

// TSV 解析的公共部分：按物理行号遍历，跳过空行与注释行（允许缩进，与
// install.sh 的容错规则一致），去掉字段末尾可能残留的 \r，再交给 buildRow。
function parseTsv(filePath, buildRow) {
  const rows = [];
  const lines = readFileSync(filePath, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const first = (lines[i].split('\t')[0] ?? '').replace(/\r$/, '').replace(/^[\t ]+/, '');
    if (first === '' || first.startsWith('#')) continue;
    const fields = lines[i].split('\t').map((f) => f.replace(/\r$/, ''));
    rows.push({ line: i + 1, ...buildRow(fields) });
  }
  return rows;
}

// 递归列出 dir 下所有普通文件的相对路径（POSIX 风格分隔符），跳过 .git 目录。
export function listFiles(dir) {
  const out = [];
  const walk = (cur, rel) => {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return; // 目录不可读时跳过
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(path.join(cur, entry.name), relPath);
      else if (entry.isFile()) out.push(relPath);
    }
  };
  walk(dir, '');
  return out.sort();
}

// 判断命令是否存在（跨平台：Windows 用 where，类 Unix 用 shell 内建 command -v）。
export function hasCommand(cmd) {
  if (process.platform === 'win32') {
    return spawnSync('where', [cmd], { encoding: 'utf8' }).status === 0;
  }
  return spawnSync('sh', ['-c', 'command -v "$1"', '-', cmd], { encoding: 'utf8' }).status === 0;
}

// 当前是否 Windows。
export const isWindows = process.platform === 'win32';
