#!/usr/bin/env bash
# DeepSeekDeck 一键启动 / 安装脚本
# 全程用 $HOME 展开当前用户家目录，杜绝跨机硬编码路径断链。
# 幂等：软链缺失/断链自动重建，依赖缺失自动装（走国内镜像），electron 二进制缺失自动补。
#
# ── 两种运行形态 ──
#   1) 开发态（默认）：electron 直接跑源码，改代码即时见效，适合调试。窗口关掉=隐藏到托盘。
#   2) 正式安装态（--install）：打包成 .app 装进 /Applications，像普通 Mac 应用一样
#      从启动台/程序坞打开，开机可常驻托盘，不依赖终端。发布给日常使用时走这个。
#
# ⚠️ 开发态和已装的 /Applications/DeepSeekDeck.app 会互抢单实例锁（关闭=隐藏到托盘常驻）。
#    同一时刻只应跑一个。装了正式版又想跑开发态时，先退掉正式版（脚本会自动退占锁实例）。
#
# 用法:
#   bash scripts/launch.sh            # 确保环境就绪并以【开发态】启动 app
#   bash scripts/launch.sh --setup    # 只修环境不启动
#   bash scripts/launch.sh --plugin   # 额外把 neural-bg 背景插件挂进 web profile
#   bash scripts/launch.sh --install  # 打包 .app 并【安装到 /Applications】(正式安装)
set -euo pipefail

# ---- 路径（一律 $HOME 展开，不写死用户名）----
SRC_DIR="$HOME/.openclaw/workspace/platform/projects/deepseekdeck-shell"
# neural-bg 目录运行时解析，不写死：环境变量 NEURALBG_DIR → 按 package.json name 自动发现 → 默认兜底。
# 这样 neural-bg 改目录名也不会断。
NBG_DIR="${NEURALBG_DIR:-}"
if [ -z "$NBG_DIR" ] || [ ! -d "$NBG_DIR" ]; then
  _projects="$HOME/.openclaw/workspace/platform/projects"
  NBG_DIR="$_projects/neural-bg"   # 默认兜底
  for _d in "$_projects"/*/; do
    if [ -f "$_d/package.json" ] && grep -q '"name"[[:space:]]*:[[:space:]]*"neural-bg"' "$_d/package.json" 2>/dev/null; then
      NBG_DIR="${_d%/}"; break
    fi
  done
fi
RUNTIME_DIR="$HOME/.openclaw/runtime/deepseekdeck-shell"
# dsh profile 目录：dsh 自己的家（DSH_HOME，默认 ~/.dsh），与 openclaw 无关。
# ⚠️ 铁律：profile 是 dsh 的本机实体目录，node_modules 直接落在它里面。
#    绝不软链到同步盘，也绝不软链去 ~/.openclaw/runtime —— 否则 Node 从
#    profiles/web/node_modules 上溯时碰不到 profiles/node_modules 这个 in-box
#    fallback，dsh-settings / dsh-typert-protocol 等包会 ERR_MODULE_NOT_FOUND。
#    （2026-09-04 踩过：profiles 软链进 Dropbox + node_modules 软链去 openclaw，启动即挂）
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME_DIR/profiles/web"
LOG="$SRC_DIR/logs/app-start.log"

WITH_PLUGIN=0
SETUP_ONLY=0
DO_INSTALL=0
for arg in "$@"; do
  case "$arg" in
    --plugin)  WITH_PLUGIN=1 ;;
    --setup)   SETUP_ONLY=1 ;;
    --install) DO_INSTALL=1 ;;
  esac
done

# 启动前自动扫描 neural-bg 的 assets/wallpapers + assets/sprites 目录，把图片
# 内联进 client.js —— 这样往目录丢图后，重启即自动生效，无需手动跑 embed 脚本。
if [ -f "$NBG_DIR/scripts/embed-wallpapers.mjs" ]; then
  ( cd "$NBG_DIR" && node scripts/embed-wallpapers.mjs 2>/dev/null ) \
    && echo "== 已自动内联 neural-bg 背景图/精灵图 ==" || true
fi

echo "== [1/5] 校验 dsh 全局命令 =="
if ! command -v dsh >/dev/null 2>&1; then
  echo "!! dsh 未安装。先跑: npm i -g @deepseek-ai/dsh"
  exit 1
fi
DSH_REAL="$(command -v dsh)"
echo "   dsh $(dsh --version) @ $DSH_REAL"
# 正式版(/Applications) 从启动台 GUI 启动时 PATH 极简, app 只探标准路径
# (/opt/homebrew/bin, /usr/local/bin, ~/.npm-global/bin)。若 dsh 装在非标准路径
# (如 node 版本目录 /opt/homebrew/opt/node-*/bin), GUI 启动会 spawn dsh ENOENT
# 打不开。这里补一个标准路径软链, 保证正式版永远找得到。
for STD in /opt/homebrew/bin /usr/local/bin; do
  if [ -d "$STD" ] && [ ! -e "$STD/dsh" ] && [ "$DSH_REAL" != "$STD/dsh" ]; then
    ln -sf "$DSH_REAL" "$STD/dsh" 2>/dev/null && echo "   建标准路径软链 $STD/dsh -> $DSH_REAL" && break
  fi
done

echo "== [2/5] 重建 runtime 产物目录 + 软链（产物绝不进同步盘）=="
mkdir -p "$RUNTIME_DIR/node_modules" "$RUNTIME_DIR/dist"
cd "$SRC_DIR"
# node_modules / dist 必须是软链且指向本机 runtime；断链(跨机遗留)则重建
for name in node_modules dist; do
  target="$RUNTIME_DIR/$name"
  if [ ! -L "$name" ] || [ "$(readlink "$name")" != "$target" ]; then
    rm -rf "$name"
    ln -sfn "$target" "$name"
    xattr -w com.dropbox.ignored 1 "$name" 2>/dev/null || true
    echo "   重建软链 $name -> $target"
  fi
done

echo "== [3/5] 装依赖（国内镜像）+ 补 electron 二进制 =="
# 在 runtime 目录独立装，避免 npm 把源码目录软链覆盖成实体目录落到同步盘
cp -f "$SRC_DIR/package.json" "$RUNTIME_DIR/package.json"
[ -f "$SRC_DIR/package-lock.json" ] && cp -f "$SRC_DIR/package-lock.json" "$RUNTIME_DIR/package-lock.json" || true
cat > "$RUNTIME_DIR/.npmrc" <<'NPMRC'
registry=https://registry.npmmirror.com/
electron_mirror=https://npmmirror.com/mirrors/electron/
NPMRC
if [ ! -x "$RUNTIME_DIR/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]; then
  ( cd "$RUNTIME_DIR" && npm install )
  # 补 electron 二进制（allow-scripts 可能跳过 postinstall），走镜像
  if [ ! -x "$RUNTIME_DIR/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]; then
    ( cd "$RUNTIME_DIR/node_modules/electron" && ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" node install.js )
  fi
fi
echo "   electron 二进制就绪"

if [ "$WITH_PLUGIN" = "1" ]; then
  echo "== [+] 挂 neural-bg 背景插件进 web profile =="
  if [ -d "$PROFILE_DIR" ]; then
    # 先保证 profile 布局合规：node_modules 必须是本机实体目录，
    # 不能是指向同步盘/openclaw 的软链（否则 in-box 包解析不到）。
    for _nm in "$DSH_HOME_DIR/profiles/node_modules" "$PROFILE_DIR/node_modules"; do
      if [ -L "$_nm" ]; then
        _old="$(cd "$(dirname "$_nm")" && python3 -c "import os,sys;print(os.path.realpath(sys.argv[1]))" "$_nm")"
        echo "   !! 发现 node_modules 是软链 -> $_old"
        rm "$_nm"
        if [ -d "$_old" ]; then
          mv "$_old" "$_nm" && echo "   ✓ 已收回为本机实体目录: $_nm"
        else
          mkdir -p "$_nm" && echo "   ✓ 断链已清理，重建实体目录: $_nm"
        fi
      fi
    done
    # package.json 加 link 依赖 + patch 插入 loader 条目（幂等）
    node - "$PROFILE_DIR" "$NBG_DIR" <<'NODE'
const fs = require('fs');
const [prof, nbg] = process.argv.slice(2);
const pkgPath = prof + '/package.json';
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.dependencies = pkg.dependencies || {};
pkg.dependencies['neural-bg'] = 'link:' + nbg;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
const patch = prof + '/cordis.patch.yml';
const body = fs.existsSync(patch) ? fs.readFileSync(patch, 'utf8') : '';
if (!/id:\s*neuralbg/.test(body)) {
  fs.writeFileSync(patch, "- insert:\n    - id: neuralbg\n      name: 'neural-bg'\n");
}
console.log('   profile package.json + patch 已写入');
NODE
    ( cd "$PROFILE_DIR" && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install >/dev/null 2>&1 && echo "   pnpm link 建立完成" )
  else
    echo "   !! profile 目录还没生成（$PROFILE_DIR），先启动一次 app 再加 --plugin 重跑"
  fi
fi

if [ "$SETUP_ONLY" = "1" ]; then
  echo "== 环境就绪（--setup，未启动）=="
  exit 0
fi

# ---- 退掉所有旧实例（开发态与正式版互抢单实例锁；关闭=隐藏到托盘，必须真退）----
kill_existing() {
  osascript -e 'tell application "DeepSeekDeck" to quit' 2>/dev/null || true
  sleep 2
  pkill -9 -f "DeepSeekDeck.app/Contents/MacOS/DeepSeekDeck" 2>/dev/null || true
  pkill -9 -f "Electron Helper.*DeepSeekDeck" 2>/dev/null || true
  # 开发态 electron（从 runtime 跑 + 从同步盘 .bin/electron 跑）
  pkill -9 -f "runtime/deepseekdeck-shell/node_modules/electron" 2>/dev/null || true
  pkill -9 -f "projects/deepseekdeck-shell/node_modules/.bin/electron" 2>/dev/null || true
  pkill -9 -f "dsh web --host" 2>/dev/null || true
  sleep 2
}

if [ "$DO_INSTALL" = "1" ]; then
  echo "== [安装] 打包 .app 并安装到 /Applications =="
  kill_existing
  cd "$SRC_DIR"
  echo "   electron-builder 打包 dmg（首次会拉 electron 打包器，耗时）..."
  npm run package:mac 2>&1 | tail -8
  DMG=$(ls -t "$RUNTIME_DIR/dist/"DeepSeekDeck-*.dmg 2>/dev/null | head -1)
  if [ -z "$DMG" ]; then echo "   !! 没找到打包产物 dmg，查 electron-builder 输出"; exit 1; fi
  echo "   dmg: $DMG"
  MNT=$(mktemp -d)
  hdiutil attach "$DMG" -nobrowse -mountpoint "$MNT" >/dev/null
  APP_SRC=$(ls -d "$MNT/"*.app 2>/dev/null | head -1)
  if [ -n "$APP_SRC" ]; then
    rm -rf "/Applications/DeepSeekDeck.app"
    cp -R "$APP_SRC" "/Applications/"
    echo "   ✅ 已安装到 /Applications/DeepSeekDeck.app"
  else
    echo "   !! dmg 里没找到 .app"
  fi
  hdiutil detach "$MNT" >/dev/null 2>&1 || true
  rmdir "$MNT" 2>/dev/null || true
  echo "   启动已装的正式版..."
  open -a "/Applications/DeepSeekDeck.app" 2>/dev/null || open "/Applications/DeepSeekDeck.app"
  echo "   ⚠️  未签名 app 首次打开若提示“无法验证开发者”：右键点 App → 打开，或系统设置→隐私与安全性→仍要打开。"
  exit 0
fi

echo "== [4/5] 退掉占单实例锁的旧实例（关闭=隐藏到托盘，必须真退）=="
kill_existing

echo "== [5/5] 启动 DeepSeekDeck =="
mkdir -p "$SRC_DIR/logs"
cd "$SRC_DIR"
nohup npm start > "$LOG" 2>&1 &
echo "   pid $! ；日志: $LOG"
sleep 8
if pgrep -f "Electron .$" >/dev/null 2>&1 || pgrep -f "dsh web --host" >/dev/null 2>&1; then
  echo "   ✅ 已启动（dsh web + Electron 窗口）"
else
  echo "   ⚠️  未见进程，查日志: tail -30 $LOG"
fi
