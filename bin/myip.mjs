#!/usr/bin/env node
// ==============================================================================
// myip.mjs —— 跨平台的本机 IP / 公网 IP 查询脚本
//
// 原实现是 .config/zsh/functions.zsh 中的一组 zsh 函数（依赖 curl），现改为
// 纯 Node 实现（只用内置能力，不引入任何依赖），zsh 与 Windows PowerShell 7
// 都直接调用本脚本完成查询。
//
// 用法:
//   myip           完整查询: 本地 IP + 多个公网 IP 服务
//   myip --local   仅显示本地 IP，不联网
//   myip --help    显示用法
//
// 环境变量:
//   IPINFO_TOKEN   IPInfo.IO 的访问 token（可选，有值时自动拼接到 URL）
//   NO_COLOR       设置后禁用 ANSI 颜色；输出到非终端时同样禁用
//
// 依赖: Node.js >= 22（使用全局 fetch / AbortSignal.any / AbortSignal.timeout）
// ==============================================================================

import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

// 与原 zsh 实现相同的浏览器 User-Agent
export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';

// IP138 对请求头比较挑剔，照原实现带上额外的浏览器请求头
export const IP138_HEADERS = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Connection: 'keep-alive',
  'Upgrade-Insecure-Requests': '1',
};

// 与原实现一致的 IPv4 判定（各段不限位数）
const IPV4_RE = /^(?:[0-9]+\.){3}[0-9]+$/;

// ---------------------------------------------------------------------------
// 颜色（转义码与原实现相同；非终端或设置 NO_COLOR 时禁用）
// ---------------------------------------------------------------------------

export function shouldUseColor(stdout = process.stdout) {
  return Boolean(stdout.isTTY) && !('NO_COLOR' in process.env);
}

export function makeColors(enabled) {
  const wrap = (code) => (text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    green: wrap('0;32'),
    blue: wrap('0;34'),
    yellow: wrap('0;33'),
    red: wrap('0;31'),
    gray: wrap('0;90'),
  };
}

// ---------------------------------------------------------------------------
// 各服务的响应解析
// 约定: 输入为响应正文（字符串），成功返回 { ip, location }（location 可为
// 空字符串），解析不出来返回 null；IP138 用 ParseError 区分具体失败原因。
// ---------------------------------------------------------------------------

export class ParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ParseError';
  }
}

// 从文本里提取第一个 "key": "value" 形式的 JSON 字符串字段
function jsonStrField(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`));
  return m ? m[1] : '';
}

// IPIP.NET: 纯文本，形如 "当前 IP：1.2.3.4  来自于：中国 广东 深圳 电信"
export function parseIpip(text) {
  const ip = (text.match(/当前 IP：\s*([0-9.]+)/) || [])[1] || '';
  if (!ip) return null;
  const location = ((text.match(/来自于：([^\n]*)/) || [])[1] || '').trim();
  return { ip, location };
}

// IP138.COM: 解析 HTML 里的 IP 链接与「来自：」；照原实现区分三种失败原因
export function parseIp138(text) {
  const body = String(text ?? '');
  if (body.trim() === '') throw new ParseError('无响应数据');
  if (body.length < 50) throw new ParseError('响应过短');
  const ip = (body.match(/target="_blank">([0-9.]+)<\/a>/) || [])[1] || '';
  const location = ((body.match(/来自：([^<]*)/) || [])[1] || '').trim();
  if (!ip) throw new ParseError('解析失败');
  return { ip, location };
}

// SpeedTest.CN: JSON，code 为 0 才算成功；位置按「国家 省份 运营商」拼接
export function parseSpeedtest(text) {
  const code = (text.match(/"code"\s*:\s*([0-9]+)/) || [])[1] || '';
  if (code !== '0') return null;
  const ip = jsonStrField(text, 'ip');
  if (!ip) return null;
  const location = [
    jsonStrField(text, 'country'),
    jsonStrField(text, 'province'),
    jsonStrField(text, 'isp'),
  ]
    .join(' ')
    .trim();
  return { ip, location };
}

// MyIP.LA: JSON，位置为「国家, 省份」，省份与国家相同则不重复
export function parseMyipLa(text) {
  const ip = jsonStrField(text, 'ip');
  if (!IPV4_RE.test(ip)) return null;
  const country = jsonStrField(text, 'country_name').replace(/^null$/, '');
  let province = jsonStrField(text, 'province').replace(/^null$/, '');
  if (province === country) province = '';
  const location = [country, province].filter(Boolean).join(', ');
  return { ip, location };
}

// IfConfig: JSON，取 ip_addr
export function parseIfconfig(text) {
  const ip = jsonStrField(text, 'ip_addr');
  return IPV4_RE.test(ip) ? { ip, location: '' } : null;
}

// Ipify: JSON，取 ip
export function parseIpify(text) {
  const ip = jsonStrField(text, 'ip');
  return IPV4_RE.test(ip) ? { ip, location: '' } : null;
}

// IP.SB: 纯文本 IPv4（去掉换行与首尾空白）
export function parseIpSb(text) {
  const ip = String(text ?? '').replace(/[\r\n]/g, '').trim();
  return IPV4_RE.test(ip) ? { ip, location: '' } : null;
}

// IPInfo.IO: JSON，位置为「城市, 地区, 国家」，地区与城市相同则不重复
export function parseIpinfo(text) {
  const ip = jsonStrField(text, 'ip');
  if (!IPV4_RE.test(ip)) return null;
  const city = jsonStrField(text, 'city').replace(/^null$/, '');
  let region = jsonStrField(text, 'region').replace(/^null$/, '');
  if (region === city) region = '';
  const country = jsonStrField(text, 'country').replace(/^null$/, '');
  const location = [city, region, country].filter(Boolean).join(', ');
  return { ip, location };
}

// ---------------------------------------------------------------------------
// 服务列表（名称、分组、顺序与原实现一致）
// ---------------------------------------------------------------------------

export const services = [
  { name: 'IPIP.NET', group: 'domestic', url: () => 'http://myip.ipip.net', parse: parseIpip },
  {
    name: 'IP138.COM',
    group: 'domestic',
    url: () => 'https://2025.ip138.com',
    parse: parseIp138,
    headers: () => IP138_HEADERS,
  },
  { name: 'SpeedTest.CN', group: 'domestic', url: () => 'https://api-v3.speedtest.cn/ip', parse: parseSpeedtest },
  { name: 'MyIP.LA', group: 'international', url: () => 'https://api.myip.la/cn?json', parse: parseMyipLa },
  { name: 'IfConfig', group: 'international', url: () => 'https://ifconfig.me/all.json', parse: parseIfconfig },
  { name: 'Ipify', group: 'international', url: () => 'https://api.ipify.org?format=json', parse: parseIpify },
  { name: 'IP.SB', group: 'international', url: () => 'https://api-ipv4.ip.sb/ip', parse: parseIpSb },
  {
    name: 'IPInfo.IO',
    group: 'international',
    // 仅在设置了 IPINFO_TOKEN 环境变量时才带 token（不使用任何硬编码 token）
    url: (token) => (token ? `https://ipinfo.io/json?token=${encodeURIComponent(token)}` : 'https://ipinfo.io/json'),
    parse: parseIpinfo,
  },
];

const GROUP_TITLES = {
  domestic: '📍 国内服务查询结果:',
  international: '🌍 国外服务查询结果:',
};

// ---------------------------------------------------------------------------
// 请求
// ---------------------------------------------------------------------------

// 发起 GET 请求并返回响应正文。fetchImpl 可注入（测试时不联网）。
// 连接超时 3 秒（3 秒内未收到响应头则中止），总超时 5 秒；
// 跟随重定向（对应原实现 curl -L）。
export async function fetchText(
  url,
  { fetchImpl = fetch, headers = {}, connectTimeoutMs = 3000, totalTimeoutMs = 5000 } = {},
) {
  const connectController = new AbortController();
  const connectTimer = setTimeout(() => connectController.abort(), connectTimeoutMs);
  const totalSignal = AbortSignal.timeout(totalTimeoutMs);
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT, ...headers },
      signal: AbortSignal.any([connectController.signal, totalSignal]),
    });
    clearTimeout(connectTimer); // 已收到响应头，连接阶段结束
    return await response.text(); // 正文读取仍受总超时约束
  } finally {
    clearTimeout(connectTimer);
  }
}

// 查询单个服务；任何异常都在这里消化，保证永不向上抛出
export async function queryService(service, { fetchImpl = fetch, token = process.env.IPINFO_TOKEN } = {}) {
  const failure = (reason = '') => ({ service, ok: false, ip: '', location: '', reason });
  try {
    let body;
    try {
      body = await fetchText(service.url(token), {
        fetchImpl,
        headers: service.headers ? service.headers() : {},
      });
    } catch {
      return failure(); // 网络错误、超时等请求层失败
    }
    let parsed;
    try {
      parsed = service.parse(body);
    } catch (err) {
      return failure(err instanceof ParseError ? err.message : '');
    }
    return parsed
      ? { service, ok: true, ip: parsed.ip, location: parsed.location || '', reason: '' }
      : failure();
  } catch {
    return failure(); // 保险: 任何意外都不影响整体输出
  }
}

// ---------------------------------------------------------------------------
// 本地 IP
// ---------------------------------------------------------------------------

// 运行外部命令，失败（包括超时）一律返回空字符串，由调用方判断
function runCmd(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? '' : String(stdout).trim());
    });
  });
}

// macOS: 解析 networksetup -listallhardwareports，得到 设备名 -> 硬件端口名 映射
async function listHardwarePorts() {
  const out = await runCmd('networksetup', ['-listallhardwareports']);
  const byDevice = new Map();
  let port = '';
  for (const line of out.split('\n')) {
    if (line.startsWith('Hardware Port:')) {
      port = line.slice('Hardware Port:'.length).trim();
    } else if (line.startsWith('Device:')) {
      byDevice.set(line.slice('Device:'.length).trim(), port);
    }
  }
  return byDevice;
}

// macOS: 依次尝试 en0..en3，取第一个有地址的物理网卡
export async function getLocalIpMacOS() {
  const ports = await listHardwarePorts();
  for (const iface of ['en0', 'en1', 'en2', 'en3']) {
    const ip = await runCmd('ipconfig', ['getifaddr', iface]);
    if (!ip) continue;
    const portName = ports.get(iface) || '';
    // 端口名带 Wi-Fi/AirPort 算无线，其余（Ethernet 等）都按以太网显示
    const type = /wi-?fi|airport/i.test(portName) ? 'Wi-Fi' : '以太网';
    return { ip, desc: `${type} - ${iface}` };
  }
  return null;
}

// Linux: 只保留物理网卡名，排除虚拟接口（规则与原实现一致）
const LINUX_IFACE_RE = /^(?:eth|enp|ens|wlan|wlp)/;
const LINUX_EXCLUDE_RE = /(?:docker|veth|lo|tun|tap|br-|virbr|vbox)/;

export async function getLocalIpLinux() {
  const links = await runCmd('ip', ['-o', 'link', 'show', 'up']);
  const ifaces = links
    .split('\n')
    .map((line) => (line.split(':')[1] || '').trim())
    .filter((name) => name && LINUX_IFACE_RE.test(name) && !LINUX_EXCLUDE_RE.test(name));
  for (const iface of ifaces) {
    const addrs = await runCmd('ip', ['-4', 'addr', 'show', iface]);
    const ip = (addrs.match(/inet\s+([0-9.]+)\//) || [])[1] || '';
    if (!ip) continue;
    const type = /^(?:wlan|wlp)/.test(iface) ? 'Wi-Fi' : '以太网';
    return { ip, desc: `${type} - ${iface}` };
  }
  return null;
}

// 兜底（Windows 主要依赖）: UDP4 connect 到 223.5.5.5:1 不会真正发包，
// 仅让系统据此选出默认路由的出口地址
export function getDefaultRouteIp() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const finish = (value) => {
      try {
        socket.close();
      } catch {
        // socket 尚未绑定等情况，忽略
      }
      resolve(value);
    };
    socket.on('error', () => finish(null));
    socket.connect(1, '223.5.5.5', () => {
      try {
        const addr = socket.address();
        finish(addr && addr.address ? { ip: addr.address, desc: '默认路由' } : null);
      } catch {
        finish(null);
      }
    });
  });
}

// 汇总: 平台专用探测在前，UDP 默认路由兜底在后
export async function getLocalIp() {
  try {
    const byPlatform =
      process.platform === 'darwin' ? getLocalIpMacOS : process.platform === 'linux' ? getLocalIpLinux : null;
    return (byPlatform && (await byPlatform())) || (await getDefaultRouteIp());
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 输出格式化（与主流程分离）
// ---------------------------------------------------------------------------

export function formatLocalIp(entry, colors) {
  if (!entry) return `📍 ${colors.red('本地IP')}: 未找到活跃的物理网络接口`;
  return `📍 ${colors.green('本地IP')}: ${entry.ip} ${colors.gray(`(${entry.desc})`)}`;
}

export function formatServiceLine(result, colors) {
  if (result.ok) {
    const location = result.location ? ` ${colors.gray(`(${result.location})`)}` : '';
    return `   ${colors.green('✓')} ${result.service.name}: ${result.ip}${location}`;
  }
  // 有具体失败原因（目前只有 IP138 的解析失败分类）时附在「查询失败」后面
  const reason = result.reason ? ` ${colors.gray(`(${result.reason})`)}` : '';
  return `   ${colors.red('✗')} ${result.service.name}: 查询失败${reason}`;
}

export function formatStats(stats, colors) {
  return [
    '',
    colors.blue('📊 查询统计:'),
    `   国内服务: ${stats.domestic.ok}/${stats.domestic.total} 成功`,
    `   国外服务: ${stats.international.ok}/${stats.international.total} 成功`,
  ];
}

// 汇总完整查询的输出行；results 顺序与 services 一致（并发请求、按序输出）
export function formatReport(results, colors, { includeStats = true } = {}) {
  const lines = [];
  let currentGroup = '';
  const stats = {
    domestic: { ok: 0, total: 0 },
    international: { ok: 0, total: 0 },
  };
  for (const result of results) {
    const { group } = result.service;
    if (group !== currentGroup) {
      currentGroup = group;
      lines.push(colors.blue(GROUP_TITLES[group]));
    }
    stats[group].total += 1;
    if (result.ok) stats[group].ok += 1;
    lines.push(formatServiceLine(result, colors));
  }
  if (includeStats) lines.push(...formatStats(stats, colors));
  return lines;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const HELP_TEXT = `myip - 查询本机 IP 与多个服务的公网 IP

用法:
  myip           完整查询（本地 IP + 公网 IP 服务列表）
  myip --local   仅显示本地 IP，不联网
  myip --help    显示本帮助

环境变量:
  IPINFO_TOKEN   IPInfo.IO 的访问 token（可选）
  NO_COLOR       设置后禁用 ANSI 颜色
`;

// 执行查询并返回输出行；mode 为 'local' 时不发起任何网络请求
export async function run(mode = 'full') {
  const colors = makeColors(shouldUseColor());
  const lines = [colors.blue('🔍 正在查询网络信息...'), ''];
  lines.push(formatLocalIp(await getLocalIp(), colors));
  if (mode !== 'full') return lines;
  lines.push('', colors.blue('🌐 公网IP查询结果:'));
  const results = await Promise.all(services.map((service) => queryService(service)));
  lines.push(...formatReport(results, colors));
  return lines;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help')) {
    console.log(HELP_TEXT);
    return 0;
  }
  if (argv.includes('--local')) {
    console.log((await run('local')).join('\n'));
    return 0;
  }
  const unknown = argv.find((arg) => arg.startsWith('-'));
  if (unknown !== undefined) {
    console.error(`未知参数: ${unknown}\n`);
    console.error(HELP_TEXT);
    return 1;
  }
  console.log((await run('full')).join('\n'));
  return 0;
}

// 仅在本文件被直接执行时运行主流程: 把 process.argv[1] 经 pathToFileURL 转换后
// 与 import.meta.url 比较（Windows 的路径分隔符由 pathToFileURL 统一处理）
const isDirectRun = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main()
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((err) => {
      console.error(`查询出错: ${err && err.message ? err.message : err}`);
      process.exitCode = 1;
    });
}
