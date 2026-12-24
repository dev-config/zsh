// ==============================================================================
// lib.mjs —— 本地测试共用工具（static.test.mjs 与 link.test.mjs 共同引用）
//
// 约定：
//   - 被测仓库位置由 SRC 给出：容器里仓库只读挂载在 /src（环境变量
//     DEV_CONFIG_SRC=/src），直接在仓库里运行时取本文件的上一级目录。
//   - install.sh 绝不在真实 $HOME 上运行：所有链接测试先 copyRepo 复制出
//     仓库副本，再用 installSh（hermetic 环境变量 + --home 指向临时目录）运行。
//     install.ps1 同样只在仓库副本和临时目录上运行。
// ==============================================================================

import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 被测仓库的位置：优先取环境变量 DEV_CONFIG_SRC；没有时取本文件的上一级目录
// （本文件在 <仓库根>/tests/ 下，上一级就是仓库根）。CI 用的是不带环境变量的
// node --test，走的正是后一个分支；仓库只读挂载在 /src 时由
// DEV_CONFIG_SRC=/src 指定，两个场景都能找到仓库根。
export const SRC = process.env.DEV_CONFIG_SRC
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 在系统临时目录的真实路径下新建一个唯一目录，返回其绝对路径。
// ▸ 为什么先 realpathSync: Windows 的 %TEMP% 有时是 8.3 短路径形式（CI 日志里
//   出现过 C:\Users\RUNNER~1\AppData\Local\Temp\...），PowerShell 按传入的
//   原样使用路径，两边拼出来的路径字符串对不上。在系统临时目录的真实路径下
//   建目录，可以让 Node 侧与 PowerShell 侧拿到同一串字符。
// ▸ 为什么 Windows 上用 realpathSync.native: Node 的 fs.realpathSync 只解析
//   符号链接，并不展开 8.3 短路径名——上一轮已经把临时目录建在
//   realpathSync(tmpdir()) 下，CI 里仍拿到 RUNNER~1 形式；会展开 8.3 短名的
//   是 fs.realpathSync.native。非 Windows 上两者恒等，保持 realpathSync。
export function makeTmp() {
  const realTmp = process.platform === 'win32'
    ? realpathSync.native(tmpdir())
    : realpathSync(tmpdir());
  return mkdtempSync(path.join(realTmp, 'dev-config-test-'));
}

// 把被测仓库（包含 .git）完整复制到 dest，返回 dest。测试一律对副本运行 install.sh。
export function copyRepo(dest) {
  cpSync(SRC, dest, { recursive: true });
  return dest;
}

// 返回干净的环境变量对象。
// 非 Windows：只有 HOME（指向 home）和 PATH。宿主/容器环境里的 XDG_* 等变量
// 会误导被测工具读写真实目录，必须屏蔽。
// Windows：pwsh 与 git 等工具启动需要一批机器级系统变量（SystemRoot、ComSpec、
// PATHEXT 等，缺了它们连子进程都起不来），所以不能只留 HOME 和 PATH，而是：
//   1) 从父进程环境里只保留下面白名单里的系统变量（Windows 环境变量名不区分
//      大小写，白名单按名字的小写形式比较；保留变量原本的大小写拼写）；
//   2) PATH 沿用父进程的（定位系统工具靠它）；
//   3) HOME 与 USERPROFILE 指向 home。TEMP、TMP、LOCALAPPDATA、APPDATA 刻意
//      不设在 home 下：pwsh 启动时会往 LOCALAPPDATA 写模块分析缓存，设成 home
//      下的路径会让「home 目录应保持为空」一类的断言失败——这四个变量由
//      pwshEnv()（所有 pwsh 调用统一经过的封装）在 win32 上指到
//      PWSH_STATE_ROOT（系统临时目录下的状态目录）下的子目录（见 pwshEnv）。
// 其余用户级变量（XDG_*、MISE_*、DEV_CONFIG_* 等）一律不透传，保持 hermetic。
// 注意：win32 分支只在真实 Windows 上生效；本仓库的测试只在 Linux 容器里跑，
// 该分支无法在容器里验证。
const WINDOWS_SYSTEM_VARS = [
  'SystemRoot',
  'SystemDrive',
  'ComSpec',
  'windir',
  'PATHEXT',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'ProgramData',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'OS',
];

export function hermeticEnv(home) {
  if (process.platform !== 'win32') {
    return {
      HOME: home,
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    };
  }
  const wanted = new Set(WINDOWS_SYSTEM_VARS.map((name) => name.toLowerCase()));
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (wanted.has(key.toLowerCase())) env[key] = value;
  }
  // PATH 沿用父进程（process.env 在 Windows 上按不区分大小写取值）
  env.PATH = process.env.PATH ?? '';
  env.HOME = home;
  env.USERPROFILE = home;
  return env;
}

// 同步执行命令，返回 { status, stdout, stderr }（stdout/stderr 为字符串）。
export function run(cmd, args, { cwd, env } = {}) {
  const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

// 伪终端里运行命令的超时保护（毫秒），以及超时后从 SIGTERM 升级到 SIGKILL
// 的宽限（毫秒）
const PTY_TIMEOUT_MS = 60_000;
const PTY_KILL_GRACE_MS = 5_000;

// 在伪终端里运行一条 shell 命令。返回 Promise，决议值与 run 的返回值相同
// （{ status, stdout, stderr }），调用方要 await。用于验证「交互式」条件下
// 的行为：命令的 stdin、stdout 都是终端。
//   - 为什么是异步的：macOS 上给了输入之后不能立刻关闭 stdin（见下），同步
//     接口只能「写完即关」。
//   - input：送进伪终端的输入（例如回答交互提问的几行）；不传则不写。
//   - stdin 什么时候关闭，两个平台的 script 行为相反（2026-12-23 实测）：
//       Linux（util-linux）：写完就关。命令结束后它还要等 stdin 读到 EOF
//         才退出（stdin 一直开着就等到超时）；EOF 紧跟在数据后面没问题。
//       macOS（BSD）：不关，EOF 从不送进伪终端。命令结束时它就退出，不
//         等 stdin；但 stdin 的数据与 EOF 接连到达时，它把 EOF 字符排到
//         数据前面送进伪终端——先写入两行再 EOF，命令的第一次读得到
//         EOF、各行整体后移一行。
//   - 命令里要单独检查 stderr 时用 2> 重定向到文件：伪终端会把 stderr
//     合并进终端输出，决议值里的 stderr 形同空转。
//   - 两个平台的 script 命令行不同：
//       Linux（util-linux）：script -qec "<命令>" /dev/null
//         -c 后面跟命令字符串，-e 让 script 以子命令的退出码退出；
//       macOS（BSD）：exec script -q /dev/null bash -c "<命令>" < <(cat)
//         没有 -c，命令作为参数跟在记录文件后面；不需要 -e，子命令的
//         退出码原样传出（exit 3 得到 3，被 SIGTERM 终止得到 15）。
//         外面必须再包一层 bash：macOS 的 script 会对 stdin 调
//         tcgetattr/ioctl，stdin 是 socket 时直接以「tcgetattr/ioctl:
//         Operation not supported on socket」退出，而 Node 的 spawn 给
//         子进程的 stdio 就是 socket；命名管道（FIFO）也不行，能接受的
//         是匿名管道、/dev/null 和普通文件。所以用 <(cat) 造一条匿名
//         管道，由 cat 把输入转接进去；exec 让 script 成为直接子进程，
//         退出码、exit 事件和超时信号都不走样。
//   - 超时保护不依赖 GNU coreutils 的 timeout（macOS 没有这个命令）：
//     到时向 script 发 SIGTERM，宽限期后升级为 SIGKILL。超时的调用以
//     status 为 null 决议，调用方对 status 的断言自然不成立。
export function runInPty(command, { cwd, env, input } = {}) {
  const child = process.platform === 'darwin'
    ? spawn('bash', ['-c', 'exec script -q /dev/null bash -c "$1" < <(cat)', 'dev-config-pty', command], { cwd, env })
    : spawn('script', ['-qec', command, '/dev/null'], { cwd, env });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), PTY_KILL_GRACE_MS);
    }, PTY_TIMEOUT_MS);
    const settle = (fn) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      fn();
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    // 命令先退出、script 还没读完 stdin 时继续写会遇到 EPIPE，可以忽略
    child.stdin.on('error', () => {});
    child.on('error', (error) => settle(() => reject(error)));
    // 命令结束后 script 随之退出，这时再关闭 stdin 已经没有影响；不关的话
    // close 事件可能一直等下去
    child.on('exit', () => { child.stdin.destroy(); });
    child.on('close', (code) => settle(() => resolve({ status: timedOut ? null : code, stdout, stderr })));
    if (process.platform === 'darwin') {
      if (input !== undefined) {
        child.stdin.write(input);
      }
    } else {
      child.stdin.end(input ?? '');
    }
  });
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

// pwsh/.NET 启动时会在 $HOME 下创建 .cache / .local / .dotnet（Linux 上，
// 即使只是 -NoProfile 跑一条命令也会创建）。链接测试要求 home 目录保持为空，
// 所以在这里把这些状态目录统一重定向到系统临时目录下的固定位置，与被测的
// home 彻底分离。Windows 上 PowerShell 不读 XDG_* 变量，这些设置无害。
const PWSH_STATE_ROOT = path.join(tmpdir(), 'dev-config-pwsh-state');

// hermeticEnv 会整体替换环境变量；而测试镜像里的 pwsh 没装 libicu，依赖镜像
// 构建时设置的 DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1（见 tests/Dockerfile）。
// 这里把父进程（容器）里已设置的该变量透传下去，其余环境保持 hermetic；
// 宿主机没设置该变量时就不传，对真实环境无副作用。
export function pwshEnv(extraEnv) {
  const env = { ...extraEnv };
  if (process.env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT !== undefined) {
    env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT = process.env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT;
  }
  mkdirSync(PWSH_STATE_ROOT, { recursive: true });
  if (process.platform === 'win32') {
    // TEMP / TMP / LOCALAPPDATA / APPDATA 统一指到 PWSH_STATE_ROOT 下的子目录
    // （hermeticEnv 不再把它们设在 home 下，原因见 hermeticEnv 的注释）。
    // ▸ 目录要建出来：.NET 的 GetTempPath 直接使用 TEMP/TMP 的值、不会自己
    //   建目录；pwsh 往 LOCALAPPDATA 写缓存时也假定父目录已存在。
    env.TEMP = path.join(PWSH_STATE_ROOT, 'temp');
    env.TMP = path.join(PWSH_STATE_ROOT, 'temp');
    env.LOCALAPPDATA = path.join(PWSH_STATE_ROOT, 'localappdata');
    env.APPDATA = path.join(PWSH_STATE_ROOT, 'roaming');
    mkdirSync(env.TEMP, { recursive: true });
    mkdirSync(env.LOCALAPPDATA, { recursive: true });
    mkdirSync(env.APPDATA, { recursive: true });
  }
  env.XDG_CACHE_HOME = path.join(PWSH_STATE_ROOT, 'cache');
  env.XDG_DATA_HOME = path.join(PWSH_STATE_ROOT, 'data');
  env.DOTNET_CLI_HOME = path.join(PWSH_STATE_ROOT, 'dotnet');
  env.POWERSHELL_UPDATECHECK = 'Off';
  return env;
}

// 与 install.ps1 的 Get-DevLocalAppData（不带 -Home 时）一致地推出 LocalAppData
// 的位置，供「管道模式」（不带 -Home 运行 install.ps1）的用例断言配色片段的
// 落点：
//   ▸ Windows: 不带 -Home 时 install.ps1 按 $env:LOCALAPPDATA 落点，而 pwshEnv
//     把它指到 PWSH_STATE_ROOT 下的 localappdata 子目录（见上）；
//   ▸ 其它平台: LOCALAPPDATA 未设置，install.ps1 回退到 $HOME\AppData\Local。
export function expectedLocalAppData(home) {
  return isWindows
    ? path.join(PWSH_STATE_ROOT, 'localappdata')
    : path.join(home, 'AppData', 'Local');
}

// 用 pwsh 运行仓库副本里的 install.ps1：
//   - 固定带 -Home home；
//   - 环境变量 = installEnv(home, extraEnv)（见下：hermetic + pwsh 状态目录
//     重定向 + Windows 上不把 USERPROFILE 指到 home；后者还带一道结构性的
//     保险——win32 上默认给 DEV_CONFIG_SKIP 追加 font,mise,tools，防止不带
//     -LinkOnly、也没有显式跳过的测试在 Windows 上触发真实的下载与安装；
//     个别测试需要收窄这份默认跳过集合时用第 5 个参数 options.windowsSkip）；
//   - options.windowsSkip：仅 Windows 生效，默认 ['font', 'mise', 'tools']，
//     传 [] 表示一个都不追加。个别测试需要在 Windows 上离线跑字体步骤时
//     （如字体包校验失败分支：校验发生在任何文件被安装之前，不联网、不写
//     注册表），用它把 font 从默认跳过的步骤里去掉，同时保留其它会联网的
//     步骤（mise、tools）。
//   - 工作目录 = 仓库副本和 home 所在的临时目录（不能是仓库副本里面）。
export function installPs1(repoCopy, home, args = [], extraEnv = {}, options = {}) {
  // 结构性保险（仅 Windows）：给 DEV_CONFIG_SKIP 默认追加 font,mise,tools，
  // 测试经 extraEnv 自己给了 DEV_CONFIG_SKIP 时与之合并（环境变量的取值排在
  // 前面，install.ps1 里两处来源合并后一起校验）。这样即使以后有人写了不带
  // -LinkOnly、也没有显式跳过的测试，也不会在 Windows 上触发真实的下载与
  // 安装（字体包、mise 官方安装脚本、mise install 全部工具都要联网）。
  // 个别测试需要离线跑字体步骤时，用 options.windowsSkip 把 font 从这份默认
  // 集合里去掉、同时保留其它会联网的步骤；传 [] 表示不追加。
  // 非 Windows 不追加：Linux 容器里的假 mise 用例要靠 tools 步骤执行。
  let envExtra = extraEnv;
  if (process.platform === 'win32') {
    const skip = [...(options.windowsSkip ?? ['font', 'mise', 'tools'])];
    const given = extraEnv.DEV_CONFIG_SKIP;
    if (given !== undefined) skip.unshift(...given.split(','));
    envExtra = { ...extraEnv, DEV_CONFIG_SKIP: skip.join(',') };
  }
  return run(
    'pwsh',
    ['-NoProfile', '-File', path.join(repoCopy, 'install.ps1'), '-Home', home, ...args],
    {
      cwd: path.dirname(repoCopy),
      env: installEnv(home, envExtra),
    },
  );
}

// 给测试里不经 installPs1 直接调 pwsh 的场合用（例如点号加载生成的存根、
// 在伪终端里运行 install.ps1）：环境变量 = pwshEnv(hermeticEnv(home) 加上
// extraEnv)，与 installPs1 的环境保持一致。
// ▸ 注意：需要 $HOME = home 的会话才用它——点号加载存根（存根按 $HOME 拼
//   配置路径）、管道模式（安装落点就是 $HOME）、git（要读到 home 下的
//   .gitconfig）等；运行 install.ps1（带 -Home）或只加载函数库的会话请用
//   下面的 installEnv（Windows 上不把 USERPROFILE 指到 home）。
export function ps1Env(home, extraEnv = {}) {
  return pwshEnv({ ...hermeticEnv(home), ...extraEnv });
}

// 运行安装脚本（installPs1）或只加载函数库（runLibrary）的 pwsh 会话用的
// 环境变量：以 ps1Env(home, extraEnv) 为基础，Windows 上再把 USERPROFILE 从
// home 挪到 PWSH_STATE_ROOT\profile（目录建出来），HOME 仍指向 home。
// ▸ 原因: pwsh 启动时（连「参数错误、脚本根本没执行」的用例也不例外）会往
//   %USERPROFILE%\AppData 写缓存，CI 实测即使 LOCALAPPDATA 已经被 pwshEnv
//   重定向，home 下也会多出 AppData，让「home 目录应保持为空」一类的断言
//   失败。带 -Home 运行的安装脚本和只加载函数的库会话都不依赖 $HOME 的
//   具体位置，把 USERPROFILE 挪走是安全的。
export function installEnv(home, extraEnv = {}) {
  const env = ps1Env(home, extraEnv);
  if (process.platform === 'win32') {
    env.USERPROFILE = path.join(PWSH_STATE_ROOT, 'profile');
    mkdirSync(env.USERPROFILE, { recursive: true });
  }
  return env;
}

// 点号加载仓库副本里的 install.ps1（设置 DEV_CONFIG_INSTALL_LIBRARY=1，只定义函数），
// 然后执行 body。body 里可以直接调用 install.ps1 的函数。
export function runLibrary(repoCopy, home, body, extraEnv = {}) {
  return run(
    'pwsh',
    ['-NoProfile', '-Command', `. '${path.join(repoCopy, 'install.ps1')}'\n${body}`],
    { cwd: path.dirname(repoCopy), env: installEnv(home, { DEV_CONFIG_INSTALL_LIBRARY: '1', ...extraEnv }) },
  );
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
