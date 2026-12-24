# ==============================================================================
# smoke-assert.zsh —— 第 3 层冒烟断言（由 tests/install-scenario.sh 加载）
#
# 加载上下文：install-scenario.sh 用干净的环境变量（HOME=临时 HOME，
# PATH=/usr/local/bin:/usr/bin:/bin，另有 DEV_CONFIG_SMOKE 指向本文件）启动
#   zsh -i -c 'source "$DEV_CONFIG_SMOKE"; exit $smoke_failed'
# 此时 .zshenv 与 .zshrc 已经完整加载完毕。
#
# 每条断言打印 PASS/FAIL 加中文说明，并累加 smoke_passed / smoke_failed；
# 调用方以 $smoke_failed 作为退出码（0 = 全部通过）。
# ==============================================================================

typeset -i smoke_passed=0 smoke_failed=0

# 断言结果输出：PASS / FAIL 加说明并累加对应计数器
smoke_pass() {
  print -r -- "PASS: $1"
  (( smoke_passed += 1 ))
}
smoke_fail() {
  print -r -- "FAIL: $1"
  (( smoke_failed += 1 ))
}

smoke_main() {
  local name p out orig_pwd=$PWD mkcd_base mkcd_dir uzc_rc
  local -a dumps leftovers

  # 1. DEV_CONFIG_ROOT 非空，并且它下面的 bin 目录存在
  if [[ -n "$DEV_CONFIG_ROOT" && -d "$DEV_CONFIG_ROOT/bin" ]]; then
    smoke_pass "1. DEV_CONFIG_ROOT 非空且 bin 目录存在 ($DEV_CONFIG_ROOT)"
  else
    smoke_fail "1. DEV_CONFIG_ROOT 非空且 bin 目录存在 (实际: '$DEV_CONFIG_ROOT')"
  fi

  # 2. ZDOTDIR 存在，并且等于 $HOME/.config/zsh
  if [[ -d "$ZDOTDIR" && "$ZDOTDIR" == "$HOME/.config/zsh" ]]; then
    smoke_pass "2. ZDOTDIR 存在且等于 \$HOME/.config/zsh"
  else
    smoke_fail "2. ZDOTDIR 存在且等于 \$HOME/.config/zsh (实际: '$ZDOTDIR')"
  fi

  # 3. $HOME/.zshenv 是软链，指向 $DEV_CONFIG_ROOT/.zshenv
  if [[ -L "$HOME/.zshenv" && "$(readlink "$HOME/.zshenv")" == "$DEV_CONFIG_ROOT/.zshenv" ]]; then
    smoke_pass "3. \$HOME/.zshenv 是指向 \$DEV_CONFIG_ROOT/.zshenv 的软链"
  else
    smoke_fail "3. \$HOME/.zshenv 是指向 \$DEV_CONFIG_ROOT/.zshenv 的软链 (实际 readlink: '$(readlink "$HOME/.zshenv" 2>/dev/null)')"
  fi

  # 4. mise 是 shell 函数（说明 .zshrc 里的 mise activate 已执行：
  #    eval "$(mise activate zsh)" 会定义一个同名的 shell 函数）
  if (( $+functions[mise] )); then
    smoke_pass "4. mise 是 shell 函数（mise activate 已执行）"
  else
    smoke_fail "4. mise 是 shell 函数（mise activate 已执行）"
  fi

  # 5. mise 的可执行文件存在，并且位于 $HOME/.local/bin/mise
  #    （whence -p 只查找外部命令，不会被同名 shell 函数干扰）
  p=$(whence -p mise)
  if [[ -n "$p" && "$p" == "$HOME/.local/bin/mise" && -x "$p" ]]; then
    smoke_pass "5. mise 可执行文件存在且位于 \$HOME/.local/bin/mise"
  else
    smoke_fail "5. mise 可执行文件存在且位于 \$HOME/.local/bin/mise (实际: '$p')"
  fi

  # 6. starship、zoxide、fzf、atuin 命令都存在，且路径在 mise 的 installs 目录下
  for name in starship zoxide fzf atuin; do
    p=$(command -v "$name")
    if [[ -n "$p" && "$p" == */mise/installs/* ]]; then
      smoke_pass "6. $name 存在且位于 mise 的 installs 目录 ($p)"
    else
      smoke_fail "6. $name 存在且位于 mise 的 installs 目录 (实际: '$p')"
    fi
  done

  # 7. alias ls 的结果含 lsd
  if [[ "$(alias ls 2>/dev/null)" == *lsd* ]]; then
    smoke_pass "7. alias ls 指向 lsd ($(alias ls 2>/dev/null))"
  else
    smoke_fail "7. alias ls 指向 lsd (实际: '$(alias ls 2>/dev/null)')"
  fi

  # 8. proxy_on / proxy_off / proxy_status / mkcd / myip / greet_user 都是函数
  for name in proxy_on proxy_off proxy_status mkcd myip greet_user; do
    if (( $+functions[$name] )); then
      smoke_pass "8. 函数 $name 已定义"
    else
      smoke_fail "8. 函数 $name 已定义"
    fi
  done

  # 9. proxy_on 后 http_proxy 非空，proxy_off 后 http_proxy 为空
  proxy_on >/dev/null 2>&1
  if [[ -n "${http_proxy:-}" ]]; then
    smoke_pass "9. proxy_on 之后 http_proxy 非空 ($http_proxy)"
  else
    smoke_fail "9. proxy_on 之后 http_proxy 非空"
  fi
  proxy_off >/dev/null 2>&1
  if [[ -z "${http_proxy:-}" ]]; then
    smoke_pass "9. proxy_off 之后 http_proxy 为空"
  else
    smoke_fail "9. proxy_off 之后 http_proxy 为空 (实际: '$http_proxy')"
  fi

  # 10. mkcd 能创建目录并进入（在系统临时目录下建一个子目录）
  mkcd_base=$(mktemp -d "${TMPDIR:-/tmp}/dev-config-smoke-mkcd.XXXXXXXX") || mkcd_base=''
  mkcd_dir="${mkcd_base}/target"
  mkcd "$mkcd_dir"
  if [[ -d "$mkcd_dir" && "$PWD" == "$mkcd_dir" ]]; then
    smoke_pass "10. mkcd 创建目录并进入 ($mkcd_dir)"
  else
    smoke_fail "10. mkcd 创建目录并进入 (实际 PWD: '$PWD')"
  fi
  cd "$orig_pwd"
  command rm -rf "$mkcd_base"

  # 11. HISTFILE 等于 $HOME/.local/state/zsh/history，且它所在目录存在
  if [[ "$HISTFILE" == "$HOME/.local/state/zsh/history" && -d "${HISTFILE:h}" ]]; then
    smoke_pass "11. HISTFILE=\$HOME/.local/state/zsh/history 且目录存在"
  else
    smoke_fail "11. HISTFILE=\$HOME/.local/state/zsh/history 且目录存在 (实际: '$HISTFILE')"
  fi

  # 12. 补全缓存在 $HOME/.cache/zsh/ 下（目录存在，里面有 zcompdump 文件）
  dumps=("$HOME/.cache/zsh/"zcompdump*(N))
  if [[ -d "$HOME/.cache/zsh" && ${#dumps} -gt 0 ]]; then
    smoke_pass "12. 补全缓存在 \$HOME/.cache/zsh/ 下 (${#dumps} 个 zcompdump 文件)"
  else
    smoke_fail "12. 补全缓存在 \$HOME/.cache/zsh/ 下且含 zcompdump 文件"
  fi

  # 13. 仓库目录里没有运行时文件：$DEV_CONFIG_ROOT/.config/zsh 下
  #     不存在 .zcompdump、.zsh_history、.zsh_sessions
  leftovers=()
  for name in .zcompdump .zsh_history .zsh_sessions; do
    [[ -e "$DEV_CONFIG_ROOT/.config/zsh/$name" ]] && leftovers+=("$name")
  done
  if (( ${#leftovers} == 0 )); then
    smoke_pass "13. \$DEV_CONFIG_ROOT/.config/zsh 下没有运行时文件"
  else
    smoke_fail "13. \$DEV_CONFIG_ROOT/.config/zsh 下没有运行时文件 (发现: ${leftovers[*]})"
  fi

  # 14. LANG 的值含 UTF-8 或 utf8（不区分大小写和连字符）
  if [[ "${LANG:l}" == *utf-8* || "${LANG:l}" == *utf8* ]]; then
    smoke_pass "14. LANG 含 UTF-8 ($LANG)"
  else
    smoke_fail "14. LANG 含 UTF-8 (实际: '$LANG')"
  fi

  # 15. 变量 _dev_config_locale 没有被遗留
  if (( ! $+_dev_config_locale )); then
    smoke_pass "15. 变量 _dev_config_locale 没有被遗留"
  else
    smoke_fail "15. 变量 _dev_config_locale 没有被遗留"
  fi

  # 16a. zinit 已经装好：$HOME/.local/share/zinit/zinit.git 是目录
  if [[ -d "$HOME/.local/share/zinit/zinit.git" ]]; then
    smoke_pass "16. zinit 已安装 (\$HOME/.local/share/zinit/zinit.git 是目录)"
  else
    smoke_fail "16. zinit 已安装 (\$HOME/.local/share/zinit/zinit.git 应是目录)"
  fi

  # 16b. zsh-autosuggestions 已加载
  if typeset -f _zsh_autosuggest_start >/dev/null 2>&1; then
    smoke_pass "16. zsh-autosuggestions 已加载 (_zsh_autosuggest_start 已定义)"
  else
    smoke_fail "16. zsh-autosuggestions 已加载 (_zsh_autosuggest_start 未定义)"
  fi

  # 16c. zsh-completions / 补全系统已初始化（关联数组 _comps 非空）
  if (( ${#${(k)_comps}} > 0 )); then
    smoke_pass "16. 补全系统已初始化 (_comps 有 ${#${(k)_comps}} 项)"
  else
    smoke_fail "16. 补全系统已初始化 (关联数组 _comps 为空)"
  fi

  # 17. fpath 里含 $HOME/.local/share/zsh/completions
  if (( ${fpath[(Ie)$HOME/.local/share/zsh/completions]} )); then
    smoke_pass "17. fpath 含 \$HOME/.local/share/zsh/completions"
  else
    smoke_fail "17. fpath 含 \$HOME/.local/share/zsh/completions"
  fi

  # 18. myip --local 不联网，输出里含「本地IP」
  out=$(myip --local 2>&1)
  if [[ "$out" == *本地IP* ]]; then
    smoke_pass "18. myip --local 输出含「本地IP」"
  else
    smoke_fail "18. myip --local 输出含「本地IP」(实际首行: '${out%%$'\n'*}')"
  fi

  # 19. update-zsh-completions 在 PATH 里；执行后补全目录里出现 _rg
  uzc_rc=0
  command update-zsh-completions >/dev/null 2>&1 || uzc_rc=$?
  if [[ -s "$HOME/.local/share/zsh/completions/_rg" ]]; then
    smoke_pass "19. update-zsh-completions 在 PATH 里且执行后 _rg 已生成 (脚本退出码 $uzc_rc)"
  else
    smoke_fail "19. update-zsh-completions 在 PATH 里且执行后 _rg 已生成 (脚本退出码 $uzc_rc)"
  fi

  # 20. greet_user 的输出含「欢迎回来」
  out=$(greet_user)
  if [[ "$out" == *欢迎回来* ]]; then
    smoke_pass "20. greet_user 输出含「欢迎回来」"
  else
    smoke_fail "20. greet_user 输出含「欢迎回来」(实际首行: '${out%%$'\n'*}')"
  fi

  # 21. os 目录下对应系统的文件已加载
  if [[ "$OSTYPE" == linux* ]]; then
    if [[ -r "$DEV_CONFIG_ROOT/.config/zsh/os/linux.zsh" ]]; then
      smoke_pass "21. os/linux.zsh 可读且 \$OSTYPE=$OSTYPE"
    else
      smoke_fail "21. os/linux.zsh 可读且 \$OSTYPE 以 linux 开头 (实际 OSTYPE: '$OSTYPE')"
    fi
  elif [[ "$OSTYPE" == darwin* ]]; then
    if (( ${path[(Ie)/opt/homebrew/bin]} )); then
      smoke_pass "21. os/darwin.zsh 已加载 (/opt/homebrew/bin 在 path 数组里)"
    else
      smoke_fail "21. os/darwin.zsh 已加载 (/opt/homebrew/bin 应在 path 数组里)"
    fi
  else
    smoke_fail "21. 无法识别的 \$OSTYPE: '$OSTYPE'"
  fi

  # 22. 插件加载文件已就位：$ZDOTDIR/plugins.zsh 可读，且 zinit 是函数
  if [[ -r "$ZDOTDIR/plugins.zsh" ]] && (( $+functions[zinit] )); then
    smoke_pass "22. \$ZDOTDIR/plugins.zsh 可读且 zinit 是函数"
  else
    smoke_fail "22. \$ZDOTDIR/plugins.zsh 可读且 zinit 是函数 (可读: [[ -r $ZDOTDIR/plugins.zsh ]])"
  fi
}

smoke_main

print -r -- ''
print -r -- "冒烟断言汇总: 通过 $smoke_passed 条, 失败 $smoke_failed 条"
