#!/usr/bin/env bash
# 跨机 dsh 插件装配脚本
# 把同步盘 platform/projects 下的共享 dsh 插件，用【本机 $HOME】一键 link 进
# 本机的 dsh web profile。任意装了 dsh 的机器跑这一条即可，无跨机硬编码路径。
#
# 原理：插件源码在同步盘（platform 软链到 Dropbox，多机共享），但 link: 路径
#       是各机绝对路径（$HOME 不同）。本脚本用本机 $HOME 现算 link 路径，
#       改写本机 profile 的 package.json（dependencies + dsh.profile.bundles），再 pnpm install 建 link。
#
# 用法:
#   bash scripts/sync-plugins.sh              # 挂全部已登记的共享插件
#   bash scripts/sync-plugins.sh --profile web  # 指定 profile（默认 web）
#   bash scripts/sync-plugins.sh --list       # 只列出会挂哪些，不动手
set -euo pipefail

# ---- 共享插件登记表：包目录名 -> dsh loader id ----
# 新增共享插件时在这里加一行即可。目录相对 platform/projects/。
declare -a PLUGINS=(
  "neural-bg:neuralbg"
)

# ---- 退役/改名的旧包名：从 profile 依赖 + bundles 里清除 ----
# 插件改名后，旧包名的 link: 依赖会断链、旧 bundle 条目会残留，
# 在这里登记旧包名，脚本会自动摘除。（改名场景：旧名列这里，新名列上面 PLUGINS）
declare -a RETIRED=(
  "dsh-neural-bg"
)

PROFILE_NAME="web"
LIST_ONLY=0
for ((i=1;i<=$#;i++)); do
  a="${!i}"
  case "$a" in
    --profile) j=$((i+1)); PROFILE_NAME="${!j}" ;;
    --list)    LIST_ONLY=1 ;;
  esac
done

# ---- 路径（本机 $HOME 现算，零硬编码）----
PROJECTS_DIR="$HOME/.openclaw/workspace/platform/projects"
# dsh profile 位置：dsh 自己的家 DSH_HOME（默认 ~/.dsh），与 openclaw 无关。
# DeepSeekDeck 和裸 dsh 共用同一个 DSH_HOME（2026-08-25 方案B 定稿），
# 所以只认 $DSH_HOME/profiles；旧的 Application Support/*/dsh-home 仅作向后兼容回退。
BARE_PROFILE="${DSH_HOME:-$HOME/.dsh}/profiles/$PROFILE_NAME"
DECK_PROFILE="$HOME/Library/Application Support/DeepSeekDeck/dsh-home/profiles/$PROFILE_NAME"
OLD_DECK_PROFILE="$HOME/Library/Application Support/DeepSeekHarness/dsh-home/profiles/$PROFILE_NAME"

if [ -d "$BARE_PROFILE" ]; then
  PROFILE_DIR="$BARE_PROFILE"
elif [ -d "$DECK_PROFILE" ]; then
  PROFILE_DIR="$DECK_PROFILE"
elif [ -d "$OLD_DECK_PROFILE" ]; then
  PROFILE_DIR="$OLD_DECK_PROFILE"
else
  echo "!! 没找到 dsh profile。先启动一次 app 或 dsh web 生成 profile：" >&2
  echo "   裸 dsh / DeepSeekDeck 共用: $BARE_PROFILE" >&2
  exit 1
fi
echo "== 目标 profile: $PROFILE_DIR =="

# ---- 布局铁律自愈：node_modules 必须是本机实体目录 ----
# ⚠️ dsh 用两层 node_modules：
#   $DSH_HOME/profiles/node_modules        ← in-box 包 fallback（dsh 启动自动 heal）
#   $DSH_HOME/profiles/<name>/node_modules ← pnpm 装的 out-of-tree 插件
# Node 从后者向上溯必须能碰到前者。任一层被软链到别处（同步盘 /
# ~/.openclaw/runtime），上溯链就断，报 ERR_MODULE_NOT_FOUND：
#   Cannot find package '@deepseek-ai/dsh-settings' / 'dsh-typert-protocol'
# （2026-09-04 踩过并修复；node_modules 作为产物留本机，但必须就地在 profile 里）
heal_modules_layout() {
  local nm="$1"
  [ -L "$nm" ] || return 0
  local real; real="$(python3 -c "import os,sys;print(os.path.realpath(sys.argv[1]))" "$nm")"
  echo "  !! $nm 是软链 -> $real"
  rm "$nm"
  if [ -d "$real" ]; then
    mv "$real" "$nm" && echo "  ✓ 已收回为本机实体目录"
  else
    mkdir -p "$nm" && echo "  ✓ 断链已清，重建空实体目录"
  fi
}
heal_modules_layout "$(dirname "$PROFILE_DIR")/node_modules"
heal_modules_layout "$PROFILE_DIR/node_modules"

if [ "$LIST_ONLY" = "1" ]; then
  echo "== 会挂载的共享插件 =="
  for entry in "${PLUGINS[@]}"; do
    dir="${entry%%:*}"; id="${entry##*:}"
    src="$PROJECTS_DIR/$dir"
    [ -d "$src" ] && echo "  ✓ $dir (id=$id) -> $src" || echo "  ✗ $dir 源码缺失: $src"
  done
  exit 0
fi

# 备份 profile 两个文件
cp "$PROFILE_DIR/package.json" "$PROFILE_DIR/package.json.bak.$(date +%s)" 2>/dev/null || true
cp "$PROFILE_DIR/cordis.patch.yml" "$PROFILE_DIR/cordis.patch.yml.bak.$(date +%s)" 2>/dev/null || true

# 用 node 幂等改写 package.json 依赖 + cordis.patch.yml loader 条目
node - "$PROFILE_DIR" "$PROJECTS_DIR" "RETIRED=${RETIRED[*]}" "${PLUGINS[@]}" <<'NODE'
const fs = require('fs');
const path = require('path');
const [prof, projects, retiredArg, ...entries] = process.argv.slice(2);
const retired = retiredArg.replace(/^RETIRED=/, '').split(/\s+/).filter(Boolean);

// 1) package.json：为每个存在的插件加 link: 依赖 + 加进 dsh.profile.bundles
const pkgPath = prof + '/package.json';
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.dependencies = pkg.dependencies || {};
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || [];
for (const entry of entries) {
  const [dir, id] = entry.split(':');
  const src = projects + '/' + dir;
  if (!fs.existsSync(src)) { console.log('  ✗ 跳过(源码缺失): ' + dir); continue; }
  // 读插件真实包名（profile 依赖 key + bundle 条目都用包名）
  let pkgName = dir;
  try { pkgName = JSON.parse(fs.readFileSync(src + '/package.json','utf8')).name || dir; } catch {}
  // link: 用【相对路径】——绝对路径会让 pnpm 反推相对层数时算错，
  // 生成多一层 ../ 的断链（同步盘物理路径比逻辑路径深，坑更深）；
  // 相对路径还能跨机可移植。（2026-09-04 修）
  const rel = path.relative(prof, src);
  pkg.dependencies[pkgName] = 'link:' + rel;
  if (!pkg.dsh.profile.bundles.includes(pkgName)) pkg.dsh.profile.bundles.push(pkgName);
  console.log('  ✓ ' + pkgName + ' -> link:' + rel + ' (bundle)');
}
// 2) 清除退役/改名旧包名：断链的 link: 依赖 + 残留 bundle 条目
for (const old of retired) {
  if (pkg.dependencies[old] !== undefined) { delete pkg.dependencies[old]; console.log('  − 摘除旧依赖: ' + old); }
  const bi = pkg.dsh.profile.bundles.indexOf(old);
  if (bi !== -1) { pkg.dsh.profile.bundles.splice(bi, 1); console.log('  − 摘除旧 bundle: ' + old); }
}
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
console.log('  bundles: ' + JSON.stringify(pkg.dsh.profile.bundles));
NODE

# 3) pnpm install 建 link
# CI=true：无 TTY 环境下避免 ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY
# --no-frozen-lockfile：摘除旧包后 lockfile 会过期，允许其更新
# 失败时必须把真实报错打出来：吐掉输出会让人盲找半天
# （典型报错 ERR_PNPM_UNSAFE_MODULES_DIR = node_modules 被软链到了 project root 外）
echo "== pnpm install 建 link =="
_pnpm_log="$(mktemp)"
if ( cd "$PROFILE_DIR" && CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --no-frozen-lockfile ) >"$_pnpm_log" 2>&1; then
  echo "  ✓ link 建立完成"
  rm -f "$_pnpm_log"
else
  echo "  !! pnpm install 失败，原始输出：" >&2
  tail -20 "$_pnpm_log" >&2
  rm -f "$_pnpm_log"
  exit 1
fi

echo "== 完成。重启 DeepSeekDeck / dsh web 让 dsh 重编 bundle 生效 =="
echo "   （DeepSeekDeck: bash scripts/launch.sh）"
