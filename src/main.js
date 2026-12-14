'use strict'

const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, shell, dialog, nativeTheme } = require('electron')
const { join, dirname } = require('node:path')
const { homedir } = require('node:os')
const { existsSync, readFileSync, readdirSync, renameSync } = require('node:fs')
const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const runCommand = promisify(execFile)
const { HarnessRuntime, redactUrlToken } = require('./runtime')
const { secureWindow, isHarnessUrl } = require('./security')

const APP_NAME = 'DeepSeekDeck'
// Set the app name early so Cmd+Tab / menu bar / Dock show "DeepSeekDeck"
// instead of "Electron" in dev mode (packaged builds use productName).
app.setName(APP_NAME)

// One-time migration: the app was renamed DeepSeekHarness -> DeepSeekDeck.
// Electron's userData folder follows the product name, so carry over any
// existing profile/dsh-home from the old folder before we touch userData.
try {
  const appSupport = app.getPath('appData')
  const oldData = join(appSupport, 'DeepSeekHarness')
  const newData = join(appSupport, 'DeepSeekDeck')
  if (existsSync(oldData) && !existsSync(newData)) {
    renameSync(oldData, newData)
  }
} catch (_) { /* best-effort: fall back to a fresh profile if migration fails */ }

const userData = app.getPath('userData')
// DSH_HOME must be the dsh CLI default home (~/.dsh) so the GUI shares the same
// sessions + credentials the user already has there. Packaging as an installed
// app changed userData's product folder, and pointing DSH_HOME at
// userData/dsh-home created a FRESH empty home that hid the real ~/.dsh history
// (that is what "lost the sessions" was). Pin it to ~/.dsh so GUI and CLI stay
// on one home and history persists across dev/installed builds.
const DSH_HOME = join(homedir(), '.dsh')
// LAUNCH_DIR is the dsh child's cwd = its default workspace root. Pin it under
// DSH_HOME (~/.dsh/workspace) so the workspace travels with the home and
// survives app reinstall, aligning with the OpenClaw single-source philosophy.
// (userData/workspace lived in app-support and vanished on reinstall.)
const LAUNCH_DIR = join(DSH_HOME, 'workspace')
const LOG_PATH = join(userData, 'logs', 'harness.log')

let mainWindow
let tray
let runtime
let lastSnapshot = { phase: 'idle', message: 'Harness is not running.', logs: [] }
let loadedHarness = false
let restarting
let isQuitting = false

const TRAY_ICON_PATH = join(__dirname, '..', 'assets', 'trayTemplate.png')

// Resolve the `dsh` executable. Electron's PATH is often minimal (esp. on
// macOS GUI launch), so probe common locations and fall back to a login shell.
async function resolveDshCommand() {
  if (process.env.DSH_COMMAND && existsSync(process.env.DSH_COMMAND)) {
    return process.env.DSH_COMMAND
  }
  const candidates = [
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh',
    join(app.getPath('home'), '.npm-global/bin/dsh')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  if (process.platform !== 'win32') {
    try {
      const shellPath = process.env.SHELL || '/bin/zsh'
      const { stdout } = await runCommand(shellPath, ['-lic', 'command -v dsh'], { timeout: 5000 })
      const found = stdout.trim()
      if (found && existsSync(found)) return found
    } catch {
      // fall through to bare command name
    }
  }
  return 'dsh'
}

// GUI-launched apps inherit a minimal PATH. Reconstruct a fuller PATH so the
// `#!/usr/bin/env node` shebang inside `dsh` can find node. Strategy: ask a
// login shell for its PATH (captures nvm/homebrew/asdf), then union with a few
// well-known bin dirs and the dir of the resolved dsh binary.
async function resolveExtraPath(dshCommand) {
  const dirs = new Set()
  // dir of the dsh binary itself (node usually sits alongside)
  try {
    if (dshCommand && dshCommand.includes('/')) dirs.add(dirname(dshCommand))
  } catch {}
  if (process.platform !== 'win32') {
    try {
      const shellPath = process.env.SHELL || '/bin/zsh'
      const { stdout } = await runCommand(shellPath, ['-lic', 'echo "$PATH"'], { timeout: 5000 })
      for (const p of stdout.trim().split(':')) if (p) dirs.add(p)
    } catch {
      // ignore; fall back to the static list below
    }
  }
  for (const p of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']) {
    dirs.add(p)
  }
  return [...dirs].join(':')
}

function pushStatus(snapshot) {
  lastSnapshot = { ...snapshot, url: snapshot.url && redactUrlToken(snapshot.url) }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('runtime:status-changed', lastSnapshot)
  }
  // Once Harness is ready, swap the window over to the live Web UI.
  if (snapshot.phase === 'ready' && snapshot.url && !loadedHarness) {
    loadedHarness = true
    void mainWindow?.loadURL(snapshot.url)
  }
  // If Harness dies after we loaded it, drop back to the status screen.
  if (snapshot.phase === 'failed' && loadedHarness) {
    loadedHarness = false
    void mainWindow?.loadFile(join(__dirname, 'loading.html'))
  }
}

// NOTE: The old Electron-side "injectBackground" was removed. The cyber/
// particle background is now a proper dsh plugin (neural-bg) that runs
// inside the web UI and supports particle + image modes. Injecting from the
// shell caused a SECOND background (particles + CYBER dock) to render on top
// of the plugin — the source of the long-standing "particles overlay image"
// bug. The shell must NOT inject any background.

// Wallpaper auto-naming: reuse the SAME shared hook as OpenClawDeck so a newly
// dropped wallpaper/sprite gets a 文艺 name in the background. The hook lives in
// the neural-bg package (app-agnostic): it does a tiny local scan and exits
// immediately when nothing is unnamed; vision naming only runs for new images
// and lands on the next bundle load. Fire-and-forget, zero startup impact.
let autonameFired = false
// neural-bg 包目录运行时解析，**不写死**（否则 neural-bg 改名/移动就得重新打包 app）。
// 解析顺序：① 环境变量 NEURALBG_DIR → ② 扫 projects/ 按 package.json name==='neural-bg' 自动发现（改目录名不断）→ ③ 默认 neural-bg 兜底。
function resolveNeuralbgDir() {
  const projects = join(app.getPath('home'), '.openclaw/workspace/platform/projects')
  const envDir = process.env.NEURALBG_DIR
  if (envDir && existsSync(envDir)) return envDir
  try {
    for (const dir of readdirSync(projects)) {
      const pkgPath = join(projects, dir, 'package.json')
      if (!existsSync(pkgPath)) continue
      try {
        if (JSON.parse(readFileSync(pkgPath, 'utf8')).name === 'neural-bg') return join(projects, dir)
      } catch (_) { /* 坏的 package.json 跳过 */ }
    }
  } catch (_) { /* projects 不在走兜底 */ }
  return join(projects, 'neural-bg')
}
function fireAutonameHook() {
  if (autonameFired) return
  autonameFired = true
  try {
    const hook = join(resolveNeuralbgDir(), 'scripts/autoname-hook.sh')
    if (!existsSync(hook)) return
    setTimeout(() => {
      try {
        const child = spawn('bash', [hook], { detached: true, stdio: 'ignore', env: process.env })
        child.on('error', (e) => console.warn('[dsh] autoname hook error:', e && e.message))
        child.unref()
      } catch (e) {
        console.warn('[dsh] autoname hook spawn failed:', e && e.message)
      }
    }, 3000)
  } catch (e) {
    console.warn('[dsh] fireAutonameHook failed:', e && e.message)
  }
}

function createWindow() {
  // Window base color follows the OS scheme (dark/light); the dsh web UI
  // re-paints its own background once loaded, this only avoids a white flash
  // on first paint.
  function windowBgColor() {
    return nativeTheme.shouldUseDarkColors ? '#0f1115' : '#eef1f8'
  }
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: windowBgColor(),
    title: APP_NAME,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false
    }
  })

  secureWindow(mainWindow)
  const onThemeUpdated = () => mainWindow.setBackgroundColor(windowBgColor())
  nativeTheme.on('updated', onThemeUpdated)
  mainWindow.once('ready-to-show', () => { mainWindow.show(); fireAutonameHook() })

  // Telegram-style close: the close button hides the window to the tray
  // Telegram-style close: the close button hides the window instead of
  // quitting. On macOS we keep the Dock icon (do NOT hide it) so the app is
  // always reachable — click the Dock icon or the tray icon to reopen.
  // Real quit goes through the tray menu or Cmd+Q, which set isQuitting first.
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault()
      mainWindow.hide()
    }
  })
  mainWindow.on('closed', () => {
    nativeTheme.removeListener('updated', onThemeUpdated)
    mainWindow = undefined
  })
  void mainWindow.loadFile(join(__dirname, 'loading.html'))
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
}

function createTray() {
  if (tray) return
  let image = nativeImage.createFromPath(TRAY_ICON_PATH)
  if (!image.isEmpty()) {
    image = image.resize({ width: 18, height: 18 })
    if (process.platform === 'darwin') image.setTemplateImage(true)
  } else {
    image = nativeImage.createEmpty()
  }
  tray = new Tray(image)
  tray.setToolTip(APP_NAME)
  // Fallback: if the image can't render (empty), a short title keeps the tray
  // entry visible in the menu bar so it's never "lost".
  if (image.isEmpty() && process.platform === 'darwin') tray.setTitle(' DH')
  const menu = Menu.buildFromTemplate([
    { label: `Show ${APP_NAME}`, click: () => showWindow() },
    {
      label: 'Restart Harness',
      click: () => {
        showWindow()
        return restartHarness()
      }
    },
    { type: 'separator' },
    {
      label: `Quit ${APP_NAME}`,
      click: () => {
        isQuitting = true
        app.quit()
      }
    }
  ])
  tray.setContextMenu(menu)
  // Left-click / double-click reopens the window (common desktop convention).
  tray.on('click', () => showWindow())
  tray.on('double-click', () => showWindow())
}

async function startRuntime() {
  loadedHarness = false
  const dshCommand = await resolveDshCommand()
  const extraPath = await resolveExtraPath(dshCommand)
  if (isQuitting) return
  runtime = new HarnessRuntime({
    dshCommand,
    extraPath,
    dshHome: DSH_HOME,
    launchDir: LAUNCH_DIR,
    logPath: LOG_PATH,
    startupTimeoutMs: 90000,
    onChanged: pushStatus
  })
  await runtime.start()
}

function restartHarness() {
  if (!runtime || isQuitting) return
  if (!restarting) {
    restarting = (async () => {
      loadedHarness = false
      if (mainWindow && !mainWindow.isDestroyed() && isHarnessUrl(mainWindow.webContents.getURL())) {
        await mainWindow.loadFile(join(__dirname, 'loading.html'))
      }
      if (!isQuitting) await runtime.start()
    })().finally(() => { restarting = undefined })
  }
  return restarting
}

function buildMenu() {
  const isMac = process.platform === 'darwin'
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'Harness',
      submenu: [
        {
          label: 'Restart Harness',
          accelerator: 'CmdOrCtrl+R',
          click: restartHarness
        },
        {
          label: 'View Harness Log',
          click: () => {
            if (existsSync(LOG_PATH)) void shell.openPath(LOG_PATH)
            else void dialog.showMessageBox({ message: 'No log file yet.' })
          }
        },
        { type: 'separator' },
        {
          label: 'Open Data Folder',
          click: () => void shell.openPath(userData)
        }
      ]
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        {
          label: 'DeepSeek Harness on GitHub',
          click: () => void shell.openExternal('https://github.com/deepseek-ai/deepseek-harness')
        }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function registerIpc() {
  ipcMain.handle('runtime:status', () => lastSnapshot)
  ipcMain.handle('runtime:retry', async () => {
    await restartHarness()
    return { ok: true }
  })
  ipcMain.handle('runtime:open-log', () => {
    if (existsSync(LOG_PATH)) void shell.openPath(LOG_PATH)
    return { ok: true }
  })
  ipcMain.handle('app:quit', () => {
    isQuitting = true
    app.quit()
    return { ok: true }
  })
}

// Single-instance lock so we never spawn two Harness servers.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showWindow()
  })

  app.whenReady().then(async () => {
    registerIpc()
    buildMenu()
    createTray()
    createWindow()
    await startRuntime()

    app.on('activate', () => showWindow())
  })

  // With hide-to-tray, closing the last window should NOT quit the app; it
  // keeps running in the tray. Real quit is explicit (tray menu / Cmd+Q).
  app.on('window-all-closed', () => {
    // no-op: stay alive in the tray
  })

  // Make sure the dsh child never outlives the app on real quit, and never
  // let a hung stop() prevent quitting: hard-exit after a short timeout.
  app.on('before-quit', (event) => {
    isQuitting = true
    if (runtime?.child || runtime?.starting || runtime?.stopping) {
      event.preventDefault()
      let exited = false
      const done = () => { if (!exited) { exited = true; app.exit(0) } }
      // hard fallback so the app always quits even if stop() hangs/throws
      const t = setTimeout(done, 5000)
      Promise.resolve()
        .then(() => runtime.stop())
        .catch(() => {})
        .finally(() => { clearTimeout(t); done() })
    }
  })
}
