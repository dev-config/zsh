# ==============================================================================
# 本地测试镜像
#
# 用途：为 tests/run.sh 提供隔离的 Linux 容器环境，在里面运行
#   第 1 层（tests/static.test.mjs，静态检查）与
#   第 2 层（tests/link.test.mjs，链接测试），全程不碰宿主机。
#
# 同时覆盖 amd64 与 arm64 两种 CPU 架构：TARGETARCH 由 docker build 自动注入，
# PowerShell 的下载包按该架构选择。
# ==============================================================================
FROM node:24-bookworm-slim

# 目标 CPU 架构（BuildKit 自动注入：amd64 或 arm64）
ARG TARGETARCH
# PowerShell 7 版本（对应 GitHub Releases 的 tag v<PS_VERSION>）
ARG PS_VERSION=7.6.11

# apt 安装过程不询问交互问题；
# 禁用 ICU 本地化，bookworm-slim 没带 libicu 也能正常启动 pwsh
ENV DEBIAN_FRONTEND=noninteractive
ENV DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1

# 第 1 步：安装测试与静态检查用到的系统工具
#   zsh/git/curl/python3/shellcheck —— 语法检查、TOML 解析、git 相关测试依赖
#   sudo/unzip/less                —— install.sh 的安装路径与解压场景依赖
# 装完删除 apt 缓存列表，减小镜像体积
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      zsh git curl ca-certificates python3 shellcheck sudo unzip less \
 && rm -rf /var/lib/apt/lists/*

# 第 2 步：安装 PowerShell 7（官方 tar.gz 直接解压，不引入微软的 apt 仓库）
#   TARGETARCH=amd64 下载 x64 包，arm64 下载 arm64 包，其它架构直接报错退出；
#   解压到 /opt/microsoft/powershell/7，给 pwsh 加可执行权限，
#   并在 /usr/bin 下建 pwsh 软链方便调用
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) ps_arch=x64 ;; \
      arm64) ps_arch=arm64 ;; \
      *) echo "不支持的 CPU 架构: $TARGETARCH（仅支持 amd64 / arm64）" >&2; exit 1 ;; \
    esac; \
    curl -fsSL \
      "https://github.com/PowerShell/PowerShell/releases/download/v${PS_VERSION}/powershell-${PS_VERSION}-linux-${ps_arch}.tar.gz" \
      -o /tmp/powershell.tar.gz; \
    mkdir -p /opt/microsoft/powershell/7; \
    tar -xzf /tmp/powershell.tar.gz -C /opt/microsoft/powershell/7; \
    chmod +x /opt/microsoft/powershell/7/pwsh; \
    ln -s /opt/microsoft/powershell/7/pwsh /usr/bin/pwsh; \
    rm -f /tmp/powershell.tar.gz

# 第 3 步：安装 PowerShell 静态分析模块 PSScriptAnalyzer
# （第 1 层测试对它「有则用、没有则跳过」；需要能访问 PowerShell Gallery）
RUN pwsh -NoProfile -Command "Install-PSResource PSScriptAnalyzer -Scope AllUsers -TrustRepository"

# 第 4 步：工作目录 /work（普通空目录，与仓库挂载点无关）。
# tests/run.sh 用绝对路径启动测试（node --test /src/tests/xxx.test.mjs），
# 仓库以只读方式挂载在 /src，不需要把 /work 指向 /src。
WORKDIR /work
