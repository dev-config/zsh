# dev-config / zsh

跨平台的开发环境配置模板：macOS、Linux（纯终端，无桌面）与 Windows x64 三端共用一套配置，各有一键安装脚本。配置以链接方式部署而不是复制，在克隆目录 `git pull` 即完成更新。

## 预览

macOS 上的效果：

![20251018012232QAs5SldE003534](https://file2.antmoe.com/image/2/2025/10/18/68f27c8b67fef.png)

![20251018013046mthEYMGA003535](https://file2.antmoe.com/image/2/2025/10/18/68f27d5293891.png)

## 支持范围

| | macOS | Linux | Windows x64 |
|---|---|---|---|
| Shell | zsh | zsh | PowerShell 7 |
| 终端 | Ghostty | 未配置 | Windows Terminal（配色片段） |
| 包与工具管理 | mise（CLI 工具，清单 `.config/mise/config.toml`）+ Homebrew Bundle（字体、应用） | mise | mise；字体与 PSFzf 模块由安装脚本安装 |
| 提示符 | starship | starship | starship |
| 目录跳转 | zoxide | zoxide | zoxide |
| 历史搜索 | atuin | atuin | atuin |
| 补全 | zsh-completions + fzf-tab（zinit） | 同 macOS | PSFzf 接管 Tab；无 fzf 时退回 MenuComplete |
| 字体 | Maple Mono NF CN（Homebrew） | 不需要 | Maple Mono NF CN（按用户安装） |
| 鼠标 | LinearMouse（Homebrew） | — | — |

## 一键安装

首次安装需要联网（下载 mise、CLI 工具、字体、zinit 插件等）。

### macOS / Linux

通过管道安装（脚本先把仓库克隆/更新到 `$HOME/.local/share/dev-config`，再执行安装）：

```bash
curl -fsSL https://raw.githubusercontent.com/dev-config/zsh/main/install.sh | bash
```

或先克隆再运行：

```bash
git clone https://github.com/dev-config/zsh.git
cd zsh && ./install.sh
```

前置条件：

- Linux：`curl`、`git`，以及能装 zsh 的包管理器（apt / dnf / yum / pacman / apk / zypper 之一；装 zsh 需要 root 或 sudo）。
- macOS：自带 zsh；Homebrew 可选，没有时脚本只提示并跳过字体与应用的安装。

安装会按顺序做这些事：

1. Linux 缺 zsh 时用系统包管理器安装（需要 root 或 sudo）；缺 mise 时装到 `~/.local/bin/mise`
2. 按 `links.tsv` 把仓库里的配置软链到 `$HOME`（已有文件先备份成 `<原名>.bak.<时间戳>`）；macOS 再把 Application Support 里的旧 Ghostty 配置改名备份
3. 生成不入库的本机专属文件（`local.zsh`、git 的 `os.conf` / `identity.conf` 等）
4. 用 mise 安装清单里的 CLI 工具；macOS 再用 Homebrew Bundle 装字体与应用；最后运行安装后钩子（如存在）

不想执行某一步时用 `--skip`，取值：`zsh, mise, install, brew, ghostty, personal, hook`。安装完成后重新打开终端；Linux 可选把 zsh 设为默认 shell：`chsh -s "$(command -v zsh)"`。某个工具装不上时安装不会中断：其余步骤照常完成，小结里列出没装上的工具，脚本以退出码 1 结束；解决后重新运行即可补装。

### Windows

通过管道安装（等价于带 `-Yes`；先把仓库克隆/更新到 `$HOME/.local/share/dev-config`，再执行安装）：

```powershell
irm https://raw.githubusercontent.com/dev-config/zsh/main/install.ps1 | iex
```

要在 PowerShell 7（`pwsh`）里运行，系统自带的 Windows PowerShell 5.1 不满足要求。管道模式无法传参数，要跳过步骤可先设环境变量 `DEV_CONFIG_SKIP`（与 `-Skip` 等价），例如不装字体：

```powershell
$env:DEV_CONFIG_SKIP = 'font'
irm https://raw.githubusercontent.com/dev-config/zsh/main/install.ps1 | iex
```

前置条件：PowerShell 7 与 Git for Windows（管道模式需要 git）。

或先克隆再运行：

```powershell
git clone https://github.com/dev-config/zsh.git
cd zsh
pwsh -NoProfile -ExecutionPolicy Bypass -File install.ps1
```

安装会按顺序做这些事：

1. 按 `links.tsv` 用 NTFS 目录 junction 链接配置（不需要管理员权限），并在 `$PROFILE` 放入接入存根
2. 生成本机专属文件（`local.ps1`、git 的 `os.conf` / `identity.conf` 等）
3. 把 `.config/windows-terminal` 链接为 Windows Terminal 的配色片段；没装 Windows Terminal 时用 winget 安装（失败只警告）
4. 按用户安装 Maple Mono NF CN 字体（下载后校验 SHA256，不需要管理员）
5. 把当前用户的执行策略设为 `RemoteSigned`（默认的 `Restricted` 下 profile 不会被加载）
6. 安装 mise 与清单里的 CLI 工具；从 PowerShell Gallery 安装 PSFzf 模块；最后运行安装后钩子（如存在）

不想执行某一步时用 `-Skip`，取值：`profile, policy, mise, terminal, font, module, personal, tools, hook`。安装完成后重新打开 PowerShell 窗口。某个工具装不上时安装不会中断：其余步骤照常完成，小结里列出没装上的工具，脚本以退出码 1 结束；解决后重新运行即可补装。

两个脚本都支持预演（`--dry-run` / `-DryRun`）、幂等重跑与撤销；撤销时只恢复最新的一个备份，更旧的备份保留。

## 更新与撤销

- 更新配置：配置是链接的，在克隆目录（管道模式默认 `~/.local/share/dev-config`）`git pull` 即可。
- 字体与 mise 工具由安装脚本安装；配置里新增工具、或脚本内置的字体版本升级后，重新运行安装脚本即可补装（幂等）。
- 撤销：`./install.sh --unlink` 或 `pwsh -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Unlink`。撤销的是链接与 `$PROFILE` 接入，并恢复备份；已安装的工具、字体不卸载，本机专属文件保留。

## 安装脚本的选项

下面标注「测试用」的选项（`--home`、`--platform`、`-Home`、`-ProfilePath`、`-FontArchive`）是测试钩子，日常使用不需要。两个脚本的用法说明（`-h` / `-Help` 输出），占位符已替换为真实地址：

```text
用法: install.sh [选项]

一键安装本开发环境配置（macOS / Linux；Windows 请使用 install.ps1）。
可在克隆目录内直接运行，也可通过管道运行: curl -fsSL https://raw.githubusercontent.com/dev-config/zsh/main/install.sh | bash

选项:
  --home <目录>     安装到指定目录而不是 $HOME（相对路径会转为绝对路径），测试用
  --platform <p>    强制按指定平台处理（darwin 或 linux），覆盖 uname 的判断，测试用；
                    传 windows 会报错，Windows 请使用 install.ps1
  --repo <地址>     覆盖仓库克隆地址（管道模式），也可用环境变量 DEV_CONFIG_REPO
  --tools <列表>    只安装列出的 mise 工具（空格分隔），而不是配置里的全部
  --skip <列表>     跳过步骤（逗号分隔）: zsh, mise, install, brew, ghostty, personal, hook
  --link-only       只建链接、生成本机文件、处理旧 Ghostty 配置；不联网、不安装任何东西
  --dry-run         只打印将要做什么，不改动任何文件
  --unlink          撤销本脚本建立的链接并恢复备份
  --yes             不提问（非交互模式）
  -h, --help        打印本帮助

环境变量:
  DEV_CONFIG_REPO                    管道模式下的仓库地址（--repo 优先）
  DEV_CONFIG_GIT_NAME / DEV_CONFIG_GIT_EMAIL
                                     生成 identity.conf 时优先使用的 git 姓名与邮箱
```

```text
用法: install.ps1 [选项]

一键安装本开发环境配置（Windows x64，PowerShell 7；macOS / Linux 请使用 install.sh）。
在克隆目录内运行:
  pwsh -NoProfile -ExecutionPolicy Bypass -File install.ps1 [选项]
通过管道运行（不需要先克隆；等价于带 -Yes，需要已安装 git）:
  irm https://raw.githubusercontent.com/dev-config/zsh/main/install.ps1 | iex

选项（列表类参数用逗号分隔多个值，例如 -Skip font,terminal）:
  -Home <目录>         安装到指定目录而不是 $HOME（测试用）
  -Skip <列表>         跳过步骤（逗号分隔）: profile, policy, mise, terminal, font, module, personal, tools, hook
  -Tools <列表>        只安装列出的 mise 工具（逗号分隔），而不是配置里的全部
  -LinkOnly            只建链接（含 Windows Terminal 配色片段）、接入 $PROFILE、
                       生成本机文件；不联网、不安装任何东西
  -DryRun              只打印将要做什么，不改动任何文件
  -Unlink              撤销本脚本建立的链接和 $PROFILE 接入，并恢复备份
  -Yes                 不提问（非交互模式）
  -ProfilePath <文件>  $PROFILE 存根的位置（测试用）。默认: 给了 -Home 或当前
                       不是 Windows 系统时是 <HOME>\Documents\PowerShell\profile.ps1
                       （非 Windows 上按 $HOME 计算，仅供测试）；只有 Windows 上
                       不带 -Home 时才是 PowerShell 的 $PROFILE.CurrentUserAllHosts
  -FontArchive <zip>   用本地已有的字体包代替下载（测试用；仍然校验 SHA256）
  -Repo <地址>         管道模式下的仓库地址（也可用环境变量 DEV_CONFIG_REPO）
  -Help                打印本帮助

环境变量:
  DEV_CONFIG_REPO                   管道模式下的仓库地址（-Repo 优先）
  DEV_CONFIG_SKIP                   与 -Skip 等价（逗号分隔），与 -Skip 合并使用；
                                    管道模式（irm ... | iex）无法传参数，用它跳过步骤
  DEV_CONFIG_GIT_NAME / DEV_CONFIG_GIT_EMAIL
                       生成 identity.conf 时优先使用的 git 姓名与邮箱
```

## 目录结构

```text
dev-config/
├── install.sh                 # macOS / Linux 安装脚本
├── install.ps1                # Windows 安装脚本
├── links.tsv                  # 链接清单：源路径、目标路径、适用平台
├── aliases.tsv                # 别名表：zsh 与 pwsh 共用的唯一定义处
├── mise.toml                  # 仓库自身的 mise 任务（test / test:install）
├── Brewfile                   # macOS 专属：字体与图形应用（Homebrew Bundle）
├── .zshenv                    # 链接到 ~/.zshenv：全局环境变量与 ZDOTDIR
├── bin/                       # 跨平台脚本：myip.mjs（IP 查询）、update-zsh-completions（补全生成）
├── .config/
│   ├── zsh/                   # .zshrc、plugins.zsh（zinit 插件）、functions.zsh、proxy.zsh、os/
│   ├── powershell/            # profile.ps1（入口）、profile.interactive.ps1（交互式）、functions/、os/
│   ├── git/                   # 全局 git 配置：config、os/（按平台）、ignore
│   ├── mise/config.toml       # mise CLI 工具清单
│   ├── starship.toml          # 提示符配置
│   ├── ghostty/               # Ghostty 终端配置（macOS）
│   ├── linearmouse/           # LinearMouse 脱敏示例（真实配置不入库）
│   └── windows-terminal/      # Windows Terminal 配色片段（Monokai Pro Light）
└── tests/
    ├── run.sh                 # 本地测试入口（在 Docker 容器里运行）
    ├── Dockerfile             # 测试镜像（node + pwsh + shellcheck 等）
    ├── container-entry.sh     # 第 3 层容器入口（root 补前置条件后降权运行）
    ├── lib.mjs                # 测试公共工具库
    ├── static.test.mjs        # 第 1 层：静态检查（语法 / 清单格式 / 机密扫描等）
    ├── profile-init.test.mjs  # 第 1 层：profile.interactive.ps1 初始化顺序回归
    ├── link.test.mjs          # 第 2 层：install.sh 的隔离链接测试
    ├── link-ps.test.mjs       # 第 2 层：install.ps1 的隔离链接测试
    ├── install-ps.test.mjs    # 第 2 层：install.ps1 的 $PROFILE 接入与本机文件测试
    ├── steps-ps.test.mjs      # 第 2 层：install.ps1 各步骤函数的单元测试
    ├── install-scenario.sh    # 第 3 层：install.sh 真实安装冒烟场景
    ├── install-scenario.ps1   # 第 3 层：install.ps1 真实安装冒烟场景
    ├── smoke-first-start.zsh  # 第 3 层：TERM=dumb 的首次启动检查
    ├── smoke-assert.zsh       # 第 3 层：zsh 冒烟断言
    └── smoke-assert.ps1       # 第 3 层：pwsh 冒烟断言
```

## 工作原理

部署是链接而不是复制。链接清单 `links.tsv` 每行三列，以 Tab 分隔：仓库内源路径（相对仓库根目录）、目标路径（相对 `$HOME`）、适用平台（`darwin`、`linux`、`windows` 的逗号分隔组合，或 `all`）。

macOS / Linux 建软链；Windows 建 NTFS 目录 junction（不需要管理员权限）。junction 只能指向目录，所以 Windows 上只链接目录：单个文件（`starship.toml`）不链接，改由 `profile.ps1` 设 `STARSHIP_CONFIG` 指向仓库里的文件。

## 自定义

- **本机专属配置**（都不入库）：`.config/zsh/local.zsh`、`.config/powershell/local.ps1`、`.config/git/local.conf`，从同目录的 `.example` 复制，安装脚本会自动完成复制。安装时还会生成 `.config/git/os.conf`（按平台 include 对应的 os 配置）与 `.config/git/identity.conf`（git 身份）。`local/`、`.config/mise/config.local.toml`、`.config/linearmouse/linearmouse.json` 同样不入库。
- **代理与网络**：两端同名的 `proxy_on` / `proxy_off` / `proxy_status`，默认地址 `http://127.0.0.1:6152`（HTTP）与 `socks5://127.0.0.1:6153`（SOCKS），把 `PROXY_HTTP`、`PROXY_SOCKS`、`NO_PROXY` 写进本机专属文件即可覆盖。`myip` 查询本机与公网 IP，查 IPInfo 时可设 `IPINFO_TOKEN`。
- **git 身份**：生成 `identity.conf` 时依次取环境变量 `DEV_CONFIG_GIT_NAME` / `DEV_CONFIG_GIT_EMAIL`、已有的 git 全局配置、交互提问；之后直接编辑该文件也行。
- **别名**：唯一定义处是 `aliases.tsv`，三列：名称、命令、适用 shell（`zsh`、`pwsh`，留空表示两边都生效）。命令里不能有 Tab 和换行。`ls`、`gc`、`gcm`、`gp`、`ni` 与 PowerShell 内置别名冲突，只能给 zsh；PowerShell 用 `gct`、`gcmt`、`gpush`、`npi`。
- **新增应用的配置**：在仓库里按 `$HOME` 下的相对位置建目录（如 `.config/foo/`），再在 `links.tsv` 加一行；Windows 上新增的源只能是目录。
- **安装后钩子**：`local/after-install.sh`（macOS / Linux）或 `local/after-install.ps1`（Windows），在安装的最后一步自动执行。
- **作为模板使用**：GitHub 上点「Use this template」。需要改两处默认仓库地址常量：`install.sh` 的 `DEV_CONFIG_REPO_DEFAULT` 与 `install.ps1` 的 `$script:DevRepoDefault`；管道模式也可用环境变量 `DEV_CONFIG_REPO`（或 `--repo` / `-Repo`）临时覆盖。

## zsh 与 PowerShell 的对照

| 同一件事 | zsh | PowerShell 7 |
|---|---|---|
| 提示符 | starship（`.zshrc`） | starship（`profile.interactive.ps1`） |
| 历史 | atuin 接管 Ctrl+R；HISTFILE 在 `$XDG_STATE_HOME/zsh/`（10 万条） | atuin 接管 Ctrl+R；PSReadLine 负责去重与逐条落盘（上限 32767） |
| 目录跳转 | zoxide（`z`） | zoxide（`z`） |
| 补全 | compinit + zsh-completions + fzf-tab | PSFzf 接管 Tab；无 fzf 时退回 MenuComplete |
| 自动建议 | zsh-autosuggestions | PSReadLine `-PredictionSource History` |
| 语法高亮 | fast-syntax-highlighting | PSReadLine 内建（未额外配置） |
| 解压 | `extract`（OMZ 插件） | `extract`（`tar -xf`，不支持 7z / rar） |
| 代理开关 | `proxy_on` / `proxy_off` / `proxy_status` | 同名函数，行为一致 |
| `ls` | lsd | 内置 `Get-ChildItem`（刻意不覆盖） |

## 已知限制

- zsh：zinit 上游有一个缺陷——`TERM` 为 `dumb` 或未设置且插件首次安装时会报错中断。模板已把插件加载隔离到单独的 `plugins.zsh`，真实终端里不受影响（见 `.config/zsh/.zshrc` 注释）。
- Windows：通过 SSH 登录的会话里，交互式配置不会自动加载；需要时在 `local.ps1` 里手动点号加载 `profile.interactive.ps1`。
- Windows：非交互的 `pwsh` 调用（`-Command`、VS Code 任务、CI）仍会加载入口 `profile.ps1`，但不加载交互式配置（`profile.interactive.ps1`），所以 PATH 上没有 mise 管理的工具；需要时用 `mise exec -- <命令>`，或把 mise 的 shims 目录加进用户 PATH。
- Windows Terminal 的配色片段只作用于各 PowerShell 配置文件，不改变默认配置文件。
- macOS 一端按 Apple Silicon（arm64）维护，真实安装只在 arm64 上验证；Intel 的 runner 只用来跑第 1、2 层测试。Intel Mac 不在支持范围内：Homebrew 已不再支持 Intel 版 macOS，atuin 也没有 x64 构建。
- mise 的 `use_versions_host` 这类会触发 GitHub 匿名限流的设置没有放进模板；需要时写在不入库的 `.config/mise/config.local.toml` 里。
- mise 默认拒绝安装周下载量低于 1000 的 npm 包（供应链保护），并且会中止整个工具安装。个人要用、但不适合放进模板的工具，写在不入库的 `.config/mise/config.local.toml` 里；被拒的包需要显式批准，例如 `"npm:某工具" = { version = "latest", allow_low_downloads = true }`，批准前先核实包名和发布者。
- mise 可以给单个工具限定操作系统（`os`），但不能限定 CPU 架构。某个平台没有预编译包的工具不要放进模板，写在不入库的 `.config/mise/config.local.toml` 里；例如 swag 的最新版没有 Linux arm64 的包。
- 极简的 Linux 镜像里，mise 安装的 node 26+ 需要 `libatomic1`。
- LinearMouse 的真实配置不入库，仓库里只有脱敏示例；从旧版本迁移时需要自己把 `linearmouse.json` 从备份拷回来。

## 测试

1. **第 1 层：静态检查**——zsh / bash / PowerShell 语法、`links.tsv` 与 `aliases.tsv` 格式、机密扫描等，不联网、不改仓库。
2. **第 2 层：隔离的链接测试**——把仓库复制到临时目录、指向临时 HOME 运行安装脚本，验证链接、备份、撤销、幂等；绝不碰真实 `$HOME`。
3. **第 3 层：真实安装冒烟**——完整跑一遍安装（zsh / mise / CLI 工具 / zinit 插件；PowerShell 一侧含 `$PROFILE`、执行策略、字体）再做断言；需要联网，较慢。

本地统一在 Docker 容器里运行，不碰宿主机：

```bash
mise trust
mise run test           # 第 1、2 层
mise run test:install   # 再加第 3 层，需要联网，较慢
```

CI（`.github/workflows/ci.yml`）在 ubuntu、macOS、Windows 三个系统的 runner 上运行。`static-and-link` 跑第 1、2 层（`node --test`），`install` 跑第 3 层，这两个任务只在 ubuntu 和 Windows 上运行；macOS 有两个任务：`all-tiers` 在 arm64（`macos-15`）上跑完三层——arm64 runner 容量紧张，实测排队约 15 分钟仍没分到 runner 的任务会被平台取消，被取消不代表测试失败；`static-and-link (macos-15-intel)` 在 Intel 的 macOS 15 上跑第 1、2 层，作为 arm64 排不上时的保底（不跑第 3 层，因为 atuin 没有 Intel 构建）。第 3 层在 ubuntu / macOS 上是临时 HOME 里的 `tests/install-scenario.sh`，在 Windows 上是全量模式的 `tests/install-scenario.ps1 -Full`（只用于一次性的 CI 虚拟机）。
