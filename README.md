# HarnessDeck

[DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) 的本地桌面客户端外壳，用 Electron 实现。

启动时在随机 loopback 端口拉起本地 `dsh web`，等它就绪后把完整的 Harness Web UI 套进一个原生窗口。dsh 子进程由本程序全托管——启动、健康探测、随应用一起优雅关闭。

关闭按钮 = 隐藏到托盘（Telegram 式），Cmd+Q 或托盘菜单 Quit 才真正退出。

---

## ⚠️ 目录布局（开发前必读）

本项目遵守 `platform/README.md` §4 规范：**源码进同步盘，产物进本机 runtime，绝不混放**。

| 内容 | 位置 | 说明 |
|------|------|------|
| **源码**（唯一真源） | `~/.openclaw/workspace/platform/projects/deepseekdeck-shell/` | 同步盘，多机共享，受 git 管理 |
| **产物** | `~/.openclaw/runtime/deepseekdeck-shell/` | 本机，含 `node_modules/`、`dist/`（`.dmg` 在此），绝不进同步盘 |

**衔接方式**：源码目录里的 `node_modules` 和 `dist` 是**软链**，指向 `~/.openclaw/runtime/deepseekdeck-shell/` 下的真实产物。这样在源码目录直接 `npm start` / 打包即可，产物不会落到同步盘。

- 两个软链已打 `com.dropbox.ignored` 标记（指向本机路径，别的机器不同步）
- `.gitignore` 忽略 `node_modules/ dist/ refs/`

### 换新机器 / 软链丢失时重建

```bash
# 1. 建产物目录
mkdir -p ~/.openclaw/runtime/deepseekdeck-shell

# 2. 源码目录建软链
cd ~/.openclaw/workspace/platform/projects/deepseekdeck-shell
ln -sfn ~/.openclaw/runtime/deepseekdeck-shell/node_modules node_modules
ln -sfn ~/.openclaw/runtime/deepseekdeck-shell/dist dist
xattr -w com.dropbox.ignored 1 node_modules
xattr -w com.dropbox.ignored 1 dist

# 3. 安装依赖（会实际装进 runtime，因为 node_modules 是软链）
npm install
node node_modules/electron/install.js   # 见下方「已知坑」
```

---

## 环境要求

- Node.js 22+
- `dsh` 已全局安装并在 PATH 上：`npm i -g @deepseek-ai/dsh`
  - 本壳只是外壳，**调用系统里全局装的 dsh**，不内置。换机器要先装 dsh。
- macOS（Apple Silicon / Intel）；Windows/Linux 理论可跑但未测

---

## 🚀 启动（一键，照这个跑，别再重新研究）

```bash
cd ~/.openclaw/workspace/platform/projects/deepseekdeck-shell
bash scripts/launch.sh            # 修环境 + 【开发态】启动 app（electron 直跑源码）
bash scripts/launch.sh --plugin   # 顺带挂 neural-bg 赛博背景插件
bash scripts/launch.sh --setup    # 只修环境不启动
bash scripts/launch.sh --install  # 【正式安装】打包 .app 装进 /Applications，像普通 Mac 应用一样用
```

**两种运行形态区别**：
- **开发态**（默认）：electron 直接跑源码，改代码即时见效，适合调试/改插件。终端关了进程依旧在（托盘常驻）。
- **正式安装态**（`--install`）：打包成 `.app` 装进 `/Applications/HarnessDeck.app`，从启动台/程序坞打开，不依赖终端。**日常使用/发布走这个**。安装后脚本会自动打开一次。

> ⚠️ **单实例锁互抢**：开发态和已装的 `/Applications/HarnessDeck.app` 同时只能跑一个（关闭=隐藏到托盘常驻，会一直占锁）。脚本启动前会自动退掉旧实例；若 `npm start` 秒退无输出，先排查是不是正式版在后台占锁（见下方坑 §单实例锁）。

`launch.sh` 是**幂等**的，一条命令搞定全部：全程用 `$HOME` 展开当前用户家目录（**杜绝 `/Users/<别人>` 跨机硬编码断链**），自动完成——

1. 校验 `dsh` 全局命令在不在
2. 重建 `node_modules`/`dist` 软链 → 本机 `~/.openclaw/runtime/deepseekdeck-shell/`（断链/丢失自动修，产物绝不落同步盘）
3. 在 runtime 目录装依赖（走 npmmirror 国内镜像）+ 补 electron 二进制（走 electron 镜像）
4. 退掉占单实例锁的旧实例（关闭=隐藏到托盘，必须真退才能重启/重编）
5. 启动 app 并验证进程（`--install` 模式则打包 .app 装进 /Applications 并打开）

首次启动先看到加载页（Harness 正在起），就绪后窗口切到实时 Web UI。在 UI 的 Settings → Models 填 DeepSeek API key 即可用。

### 挂背景插件 neural-bg

`--plugin` 会把 `platform/projects/neural-bg` 以 `link:` 挂进 web profile（改 `package.json` 依赖 + `cordis.patch.yml` 插入 `neuralbg` loader 条目 + `pnpm install` 建 link），然后重启 app 让 dsh 重编 bundle 生效。**注意**：profile 目录（`~/Library/Application Support/HarnessDeck/dsh-home/profiles/web`）要 app 首次启动后才生成 —— 若首次装就带 `--plugin` 提示 profile 没生成，先跑一次不带插件的启动，再 `bash scripts/launch.sh --plugin` 即可。

验证插件生效：`curl -s http://127.0.0.1:<dsh端口>/ | grep neural-bg`（端口看 `ps aux | grep 'dsh web --host'`），出现即已编进 bundle。

### 🗺️ 背景插件 neural-bg 的三条加载链路（改名/移动前必看）

`neural-bg` 一个包，喂三个宿主，**各走各的加载路径**。改包目录名或移动位置时，这三处都要同步改，否则某个宿主背景失效（今晚 2026-09-01 就因漏改网关那处，Control UI 背景全挂）：

| 宿主 | 加载方式 | 引用点（改名要改这里） |
|------|---------|----------------------|
| **HarnessDeck / dsh** | `link:` 挂进 web profile，dsh 编进 bundle | 本项目 `sync-plugins.sh` 的 `PLUGINS=(...)` 登记表 + `neural-bg/cordis.patch.yml` |
| **OpenClawDeck**（OpenClaw Control UI 壳） | 主进程 `executeJavaScript` 注入 `client.js` | `openclawdeck-shell/src/main.js` 的 `NEURALBG_CLIENT`（运行时解析：环境变量 `CLAW_NEURALBG_CLIENT` → 按包名自动发现 → 默认兜底） |
| **OpenClaw Gateway**（给浏览器/任意 app serve 壁纸接口） | 网关插件 `registerHttpRoute` | `~/.openclaw/extensions/neuralbg-routes/index.js` 的 `NBG_INDEX` 常量（硬编码绝对路径） |

> **改名 checklist**：改 `neural-bg` 目录名后，`grep -rl 'projects/<旧名>' ~/.openclaw` 逐个核对上面三处硬编码路径 + `sync-plugins.sh` 的 `RETIRED=(...)` 登记旧名清理。改完各自重载（dsh 重开 app / ClawDeck 重启 / 网关 launchctl 重启）。

### 🌐 跨机共享插件（sync-plugins.sh）

插件源码在 `platform/projects/`（软链到同步盘，多机共享），但 `link:` 路径是各机绝对路径（`$HOME` 不同）。`sync-plugins.sh` 用【本机 `$HOME`】现算路径，把共享插件一键挂进本机 dsh profile：

```bash
bash scripts/sync-plugins.sh          # 挂全部已登记的共享插件（幂等）
bash scripts/sync-plugins.sh --list   # 只列会挂哪些，不动手
bash scripts/sync-plugins.sh --profile web   # 指定 profile（默认 web）
```

**其他机器用法**：同步了 platform 共享盘 + 装了 dsh 后，跑 `sync-plugins.sh` 就能把同一批插件挂上，零跨机路径断链。新增共享插件时，只需在脚本顶部 `PLUGINS=(...)` 登记表加一行（`包目录名:loader_id`），各机重跑即可。支持 HarnessDeck 的 profile 和裸 `dsh`（`$DSH_HOME`/`~/.dsh`）两种位置，自动探测。

### 手动逐步（脚本背后做的事，排障时参考）

```bash
cd ~/.openclaw/workspace/platform/projects/deepseekdeck-shell
npm start
```

> ⚠️ 直接 `npm start` 前提是环境已就绪。**新机/换机/软链断裂时会秒退或报错**，见下方「已知坑 §4 跨机软链」——这就是为什么优先用 `scripts/launch.sh`。

### ⚠️ 单实例锁：开发版和已装正式版会互抢

程序用 `requestSingleInstanceLock()` 保证只有一个实例（避免起两个 dsh server）。因为**关闭 = 隐藏到托盘常驻**，已装的 `/Applications/HarnessDeck.app` 会一直在后台占着锁。

**症状**：此时跑 `npm start` 会秒退（exit 0、无输出、无 harness log），因为拿不到锁。这不是 bug。

**解决**：开发前先退掉占锁的实例：

```bash
# 看谁在占锁
ps aux | grep -iE "HarnessDeck|dsh web --host" | grep -v grep

# 退掉正式版：托盘图标右键 → Quit，或
osascript -e 'tell application "HarnessDeck" to quit'
# 兜底硬杀（软退杀不掉时）
pkill -f "HarnessDeck.app/Contents/MacOS/HarnessDeck"
pkill -f "dsh web --host"
```

---

## 安装到 /Applications（正式使用）

日常用/发布给自己用时，把它当普通 Mac 应用装进 `/Applications`，不再依赖终端。**一键安装**：

```bash
cd ~/.openclaw/workspace/platform/projects/deepseekdeck-shell
bash scripts/launch.sh --install
```

脚本会：退掉旧实例 → `npm run package:mac` 打包 dmg → 挂载 dmg → 拷 `.app` 到 `/Applications/HarnessDeck.app`（先删旧版）→ 卸载 dmg → `open` 启动。装完从启动台直接打开，开机可常驻托盘。

### 手动打包（只要 dmg 不自动装）

```bash
npm run package:mac
```

- 产物：`~/.openclaw/runtime/deepseekdeck-shell/dist/HarnessDeck-<版本>-arm64.dmg`（源码目录下 `dist/` 软链可见）
- 目前只打 **arm64**。要 Intel 版，在 `package.json` 的 `build.mac.target[].arch` 加 `"x64"` 重打
- `npm run icons` 单独重建图标（改了 `assets/icon.svg` 后跑）

### ⚠️ 未签名 / Gatekeeper

包没有 Apple 开发者签名（`build.mac.identity: null`，签名要付费账号）。首次打开会提示"无法验证开发者"。绕过：右键点 App → 打开 → 再确认；或系统设置 → 隐私与安全性 → "仍要打开"。这是自签名 App 的正常现象。

---

## 已知坑

0. **🔴 铁律：编译/安装一律走 `scripts/launch.sh`，禁止手动 electron-builder / 手动 rsync 源码**
   历史翻车（2026-08-24）：改名 harness→deck 后手动编译，连踩三坑——① 在没更新的旧 `runtime/deepseekdeck-shell` 本地副本上编，出来还是旧名；② 纠正时手动 `rsync` 把源码拷进 runtime（污染产物目录）并硬编码别台主机绝对路径 `/Users/<别人>/...`（跨机断链 + 泄露身份）；③ 装完漏清旧 `/Applications/DeepSeekHarness.app`，新旧并存。
   **正解**：`bash scripts/launch.sh --install` 一条命令搞定——它在同步盘源码目录里跑，全程 `$HOME` 展开自动重建软链→本机 runtime→打包→装 `/Applications`（先删旧版）→启动，零硬编码零污染。
   **替换类任务必须做完整**：编译 → 装新 → **清旧 app + 旧产物** → 验证进程/路径，缺一不可。别做一步交一步。

1. **electron 二进制下载被 npm allow-scripts 拦 / 国内直连 GitHub 慢**
   `npm install` 后 electron 的 postinstall（下载二进制）可能被 allow-scripts 策略跳过，导致 `node_modules/electron/dist` 为空、启动即退。且默认从 GitHub release 拉，国内龟速（常卡在几十 MB）。**走镜像手动补跑**：
   ```bash
   cd node_modules/electron
   ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" node install.js
   ```
   ※ `scripts/launch.sh` 已内置镜像源（runtime 目录写 `.npmrc`），优先用它。若你挂了**全局/TUN 代理**，国内镜像反而会被绕境外变更慢 —— 拉 electron 时建议临时关代理或切规则模式让国内域名直连。

2. **跨盘 mv 报 `Resource deadlock avoided`**
   Dropbox CloudStorage 是 file-provider 盘，`mv` 跨盘会失败。迁移用 `rsync -a 源/ 目标/` 再删源。

3. **秒退排查顺序**：先查单实例锁（坑 §开发），再查 electron 二进制是否存在（坑 §1），最后 `node --check src/*.js` 查语法。

4. **跨机软链断裂（换机后最常见）**
   `platform/` 是软链到同步盘（Dropbox）的，而 `node_modules`/`dist` 应该是指向**本机** `~/.openclaw/runtime/deepseekdeck-shell/` 的软链。从别的机器同步过来时，这两个软链会指向创建它的那台机器的绝对路径（如 `/Users/<别人>/...`）而断链，导致 `npm start` 报错。
   ⚠️ **更阴的坑**：软链断链时直接在源码目录 `npm install`，npm 会把软链**覆盖成实体目录**，把 `node_modules` 直接装进同步盘（违反“产物不进同步盘”铁律，又慢又脏机器）。**正确做法**：先重建软链再在 **runtime 目录**装依赖 —— `scripts/launch.sh` 已把这套固化，直接跑它就行。

---

## 代码结构

- `src/runtime.js` — 管 `dsh web` 子进程：预留随机 `127.0.0.1` 端口、轮询 `/` 直到就绪、日志写环形缓冲 + `logs/harness.log`、优雅关闭（SIGTERM → SIGKILL）。
- `src/main.js` — Electron 主进程：解析 `dsh` 路径（探常见路径 + 登录 shell）、建窗口、接 IPC 和应用菜单、单实例锁、托盘（关闭=隐藏到托盘）、退出时杀子进程。
- `src/security.js` — 导航/权限加固：只有 `http://127.0.0.1|localhost` 和 `file:` 在窗口内加载，其余走系统浏览器；renderer 开 `contextIsolation` + `sandbox`、无 Node 权限。
- `src/preload.js` — 极小的冻结桥（`window.harnessDeck`），供加载页用。
- `src/loading.html` — 启动 / 错误页（Retry、View Log、Quit）。
- `scripts/build-icons.sh` + `scripts/make-icon.mjs` — 从内嵌 SVG 生成 `assets/icon.icns` 和托盘图标（依赖 ImageMagick `magick` + `sips` + `iconutil`）。

**用户数据**（dsh home、workspace、logs）在 macOS 的 `~/Library/Application Support/HarnessDeck/`，与安装目录分离，升级不丢会话。日志：`~/Library/Application Support/HarnessDeck/logs/harness.log`。

---

## 参考与许可

架构思路参考了开源项目 [`dataelement/dsh-desktop`](https://github.com/dataelement/dsh-desktop)（MIT）。本项目是独立、精简的重新实现，未直接抄用其代码。

MIT


## 2026-12-10 跨机路径整理

本次仅调整路径定位/默认产物目录，未部署、启停服务或执行真实业务请求。普通产物根支持 OPENCLAW_RUNTIME_DIR，未设置时为 ~/.openclaw/runtime/；显式 CLI/配置仍优先。共享源码不再保留本机 runtime 链接，现有产物留在各机 runtime。凭证隔离组件继续使用固定安全根，禁写 Python 字节码，不接受运行根环境变量覆盖。

依赖仍在本机 runtime 的本项目 node_modules，启动/打包直接调用其中工具；heal-links 不再创建共享链接。已有打包 App 和本机 dist/logs 不移动。
