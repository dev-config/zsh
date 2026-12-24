# ~/.config/powershell/functions/proxy.ps1
# ===================================================================
# 网络代理切换函数
# ===================================================================
# 行为与 .config/zsh/proxy.zsh 一致。代理软件和端口因机器而异，
# 需要覆盖默认值时，把 PROXY_HTTP / PROXY_SOCKS / NO_PROXY 写在
# local.ps1 里（本机专属配置，不入库），示例见 local.ps1.example。

# 功能：开启代理。
#       ▸ 说明: 代理地址用 PROXY_HTTP / PROXY_SOCKS / NO_PROXY 覆盖，
#         没有设置时使用默认端口。
#       ▸ 说明: 同时设置大写和小写两组环境变量（HTTP_PROXY 和 http_proxy
#         等）——Windows 上环境变量名不区分大小写，但 macOS 和 Linux 上
#         区分，两套都设才能保证两个平台行为一致。
function proxy_on {
    param()

    $devProxyHttp = $env:PROXY_HTTP
    if ([string]::IsNullOrEmpty($devProxyHttp)) { $devProxyHttp = 'http://127.0.0.1:6152' }
    $devProxySocks = $env:PROXY_SOCKS
    if ([string]::IsNullOrEmpty($devProxySocks)) { $devProxySocks = 'socks5://127.0.0.1:6153' }
    $devProxyNo = $env:NO_PROXY
    if ([string]::IsNullOrEmpty($devProxyNo)) { $devProxyNo = 'localhost,127.0.0.1,::1,.local' }

    $env:https_proxy = $devProxyHttp
    $env:http_proxy = $devProxyHttp
    $env:all_proxy = $devProxySocks
    $env:no_proxy = $devProxyNo
    # 大写一组同样设上，兼顾只认大写变量的程序
    $env:HTTPS_PROXY = $env:https_proxy
    $env:HTTP_PROXY = $env:http_proxy
    $env:ALL_PROXY = $env:all_proxy
    $env:NO_PROXY = $env:no_proxy

    Write-Output '✅ 代理已开启'
    proxy_status
}

# 功能：关闭代理，把大小写两组代理变量全部移除。
function proxy_off {
    param()

    Remove-Item -ErrorAction SilentlyContinue -Path Env:\https_proxy, Env:\http_proxy, Env:\all_proxy, Env:\no_proxy, Env:\HTTPS_PROXY, Env:\HTTP_PROXY, Env:\ALL_PROXY, Env:\NO_PROXY
    Write-Output '❌ 代理已关闭'
}

# 功能：显示当前代理状态（输出格式与 proxy.zsh 保持一致）。
function proxy_status {
    param()

    $devHttps = if ($env:https_proxy) { $env:https_proxy } else { '<未设置>' }
    $devHttp = if ($env:http_proxy) { $env:http_proxy } else { '<未设置>' }
    $devAll = if ($env:all_proxy) { $env:all_proxy } else { '<未设置>' }
    Write-Output '---------------------'
    Write-Output '当前代理状态:'
    Write-Output "https_proxy: $devHttps"
    Write-Output " http_proxy: $devHttp"
    Write-Output "  all_proxy: $devAll"
    Write-Output '---------------------'
}
