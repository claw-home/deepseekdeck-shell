'use strict'

// HarnessRuntime: owns the `dsh web` child process lifecycle.
// - reserves a random 127.0.0.1 port
// - launches the global `dsh` CLI
// - polls until the Web UI answers
// - streams logs into a ring buffer + on-disk log file
// - shuts the child down gracefully (SIGTERM -> SIGKILL)

const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const { createWriteStream, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { StringDecoder } = require('node:string_decoder')

const MAX_LOG_LINES = 300
const MAX_LOG_LINE_LENGTH = 4096
const MAX_OUTPUT_LINE_LENGTH = 64 * 1024
const WEB_URL_LINE = /dsh web:\s*(https?:\/\/\S+)/u

function redactUrlToken(line) {
  return line.replace(/([?&]token=)[^\s&]+/giu, '$1***')
}

function acceptLocalUrl(rawUrl, expectedPort) {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== 'http:') return undefined
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return undefined
    if (url.port !== String(expectedPort) || url.username || url.password) return undefined
    return url.href
  } catch {
    return undefined
  }
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Could not reserve a local port.'))
        return
      }
      const { port } = address
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}

// Can we bind this specific 127.0.0.1 port right now? (i.e. is it free)
function canBindPort(port) {
  return new Promise((resolve) => {
    const server = createServer()
    server.unref()
    server.once('error', () => resolve(false))
    server.listen({ host: '127.0.0.1', port }, () => {
      server.close(() => resolve(true))
    })
  })
}

// Resolve a STABLE web-UI port and persist it under dshHome. Rationale: the dsh
// Web UI's localStorage (neural-bg wallpaper/shuffle/mode settings, etc.) is
// origin-scoped, and the origin includes the port. A fresh random port every
// launch changes the origin and silently drops all saved settings (that is why
// random wallpaper rotation "stopped working" after a restart). Reusing the
// same port keeps the origin stable so settings persist across restarts.
async function resolveStablePort(dshHome) {
  const portFile = join(dshHome, '.deck-web-port')
  // 1) try the previously saved port
  try {
    const saved = parseInt(String(readFileSync(portFile, 'utf8')).trim(), 10)
    if (Number.isInteger(saved) && saved > 1024 && saved < 65536 && await canBindPort(saved)) {
      return saved
    }
  } catch { /* no saved port yet, or unreadable */ }
  // 2) allocate a fresh one and persist it for next time
  const port = await reservePort()
  try { writeFileSync(portFile, String(port)) } catch { /* best-effort persist */ }
  return port
}

async function readyStatus(url, isAlive, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let delay = 250
  while (Date.now() < deadline && isAlive()) {
    try {
      const response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(1000)
      })
      void response.body?.cancel().catch(() => {})
      if (response.status >= 200 && response.status < 500 && isAlive()) return response.status
    } catch {
      // Server refuses connections while booting; keep polling.
    }
    if (!isAlive()) break
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)))
    delay = Math.min(delay * 2, 1000)
  }
  return undefined
}

async function waitUntilReady(url, isAlive, timeoutMs) {
  return (await readyStatus(url, isAlive, timeoutMs)) !== undefined
}

class HarnessRuntime {
  constructor(options) {
    // options: { dshCommand, dshHome, launchDir, logPath, startupTimeoutMs, onChanged }
    this.options = options
    this.child = undefined
    this.logStream = undefined
    this.phase = 'idle'
    this.message = 'Harness is not running.'
    this.url = undefined
    this.logLines = []
    this.generation = 0
    this.starting = undefined
    this.stopping = undefined
  }

  snapshot() {
    return {
      phase: this.phase,
      message: this.message,
      launchDir: this.options.launchDir,
      url: this.url,
      logs: [...this.logLines]
    }
  }

  setState(phase, message) {
    this.phase = phase
    this.message = message
    if (typeof this.options.onChanged === 'function') {
      this.options.onChanged(this.snapshot())
    }
  }

  writeLog(line) {
    // Keep the diagnostic history bounded even if Harness emits huge lines.
    const preview = line.length <= MAX_LOG_LINE_LENGTH
      ? line
      : Buffer.from(line.slice(0, MAX_LOG_LINE_LENGTH)).toString() + '…'
    this.logLines.push(preview)
    if (this.logLines.length > MAX_LOG_LINES) {
      this.logLines.splice(0, this.logLines.length - MAX_LOG_LINES)
    }
    this.logStream?.write(`${line}\n`)
  }

  closeLog() {
    this.logStream?.end()
    this.logStream = undefined
  }

  start() {
    if (!this.starting) {
      const attempt = this.restart().finally(() => {
        if (this.starting === attempt) this.starting = undefined
      })
      this.starting = attempt
    }
    return this.starting
  }

  async restart() {
    const generation = ++this.generation
    await this.stopRuntime()
    if (generation !== this.generation) return
    this.url = undefined

    const { dshCommand, dshHome, launchDir, logPath } = this.options
    const startupTimeoutMs = this.options.startupTimeoutMs ?? 60000

    try {
      mkdirSync(dshHome, { recursive: true })
      mkdirSync(launchDir, { recursive: true })
      mkdirSync(dirname(logPath), { recursive: true })
    } catch (error) {
      this.setState('failed', `Could not prepare data directories: ${error.message}`)
      return
    }
    let port
    try {
      port = await resolveStablePort(dshHome)
    } catch (error) {
      if (generation === this.generation) {
        this.setState('failed', `Could not reserve a local port: ${error.message}`)
      }
      return
    }
    if (generation !== this.generation) return

    const log = createWriteStream(logPath, { flags: 'a' })
    this.logStream = log
    log.on('error', (error) => {
      if (this.logStream !== log) return
      this.logStream = undefined
      this.writeLog(`[deck] log file error: ${error.message}`)
    })
    const url = `http://127.0.0.1:${port}`
    // --no-open: the shell loads the Web UI inside the Electron window itself
    // (see main.js pushStatus -> loadURL). Without this, `dsh web` ALSO opens
    // the UI in the system default browser, giving a duplicate web page.
    const args = ['web', '--no-open', '--host', '127.0.0.1', '--port', String(port)]

    this.writeLog(`\n[deck] starting ${new Date().toISOString()}`)
    this.writeLog(`[deck] command ${dshCommand} ${args.join(' ')}`)
    this.writeLog(`[deck] launch dir ${launchDir}`)
    this.writeLog(`[deck] DSH_HOME ${dshHome}`)
    this.writeLog(`[deck] endpoint ${url}`)
    this.setState('starting', 'Starting DeepSeek Harness\u2026')
    if (generation !== this.generation) return

    const { ELECTRON_RUN_AS_NODE, ...parentEnv } = process.env
    // GUI-launched apps get a minimal PATH that usually omits Homebrew and the
    // node install dir. `dsh` is a `#!/usr/bin/env node` script, so without
    // node on PATH it dies with `env: node: No such file or directory` (127).
    // Prepend the resolved node dir + common bin dirs.
    const extra = this.options.extraPath ?? ''
    const mergedPath = [extra, parentEnv.PATH ?? '']
      .filter(Boolean)
      .join(':')
    let child
    try {
      child = spawn(dshCommand, args, {
        cwd: launchDir,
        env: { ...parentEnv, PATH: mergedPath, DSH_HOME: dshHome, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (error) {
      this.writeLog(`[deck] launch failed: ${error.message}`)
      this.closeLog()
      this.setState('failed', `Harness could not start: ${error.message}`)
      return
    }
    this.child = child

    const output = [child.stdout, child.stderr]
    let announcedUrl
    let acceptUrl
    const urlAnnouncement = new Promise((resolve) => { acceptUrl = resolve })
    const resumeOutput = () => { for (const pipe of output) pipe.resume() }
    log.on('drain', resumeOutput)
    log.once('error', resumeOutput)
    log.once('finish', resumeOutput)
    const readOutput = (source, pipe) => {
      const decoder = new StringDecoder('utf8')
      let remainder = ''
      let discarding = false
      const logLine = (line) => {
        if (!line || (this.child !== child && this.logStream !== log)) return
        if (!announcedUrl) {
          const match = WEB_URL_LINE.exec(line)
          if (match) {
            announcedUrl = acceptLocalUrl(match[1], port)
            if (announcedUrl) acceptUrl(announcedUrl)
          }
        }
        this.writeLog(`[${source}] ${redactUrlToken(line)}`)
      }
      pipe.on('data', (chunk) => {
        const lines = (remainder + decoder.write(chunk)).split('\n')
        remainder = lines.pop()
        for (const line of lines) {
          if (!discarding) {
            logLine(line.length > MAX_OUTPUT_LINE_LENGTH ? line.slice(0, MAX_OUTPUT_LINE_LENGTH) + '…' : line.replace(/\r$/u, ''))
          }
          discarding = false
        }
        if (remainder.length >= MAX_OUTPUT_LINE_LENGTH || discarding) {
          if (!discarding) logLine(remainder.slice(0, MAX_OUTPUT_LINE_LENGTH) + '…')
          discarding = true
          remainder = ''
        }
        if (this.logStream === log && log.writableNeedDrain) {
          for (const stream of output) stream.pause()
        }
      })
      pipe.on('end', () => {
        if (!discarding) logLine(remainder + decoder.end())
      })
    }
    readOutput('stdout', child.stdout)
    readOutput('stderr', child.stderr)
    child.once('exit', () => acceptUrl())
    child.once('error', () => acceptUrl())
    child.once('close', () => {
      log.removeListener('drain', resumeOutput)
      log.removeListener('error', resumeOutput)
      log.removeListener('finish', resumeOutput)
      if (this.logStream === log && this.child === undefined) this.closeLog()
    })
    child.once('spawn', () => this.writeLog('[deck] dsh process spawned'))
    child.once('error', (error) => {
      this.writeLog(`[deck] process error: ${error.stack ?? error.message}`)
      if (this.child !== child) return
      this.child = undefined
      const hint = error.code === 'ENOENT'
        ? ` (command "${dshCommand}" not found on PATH)`
        : ''
      this.setState('failed', `Harness could not start: ${error.message}${hint}`)
    })
    child.once('exit', (code, signal) => {
      const detail = signal ? `signal ${signal}` : `exit code ${code}`
      this.writeLog(`[deck] dsh process exited (${detail})`)
      if (this.child !== child) return
      this.child = undefined
      this.setState('failed', `Harness stopped unexpectedly (${detail}).`)
    })

    const startedAt = Date.now()
    const progressTimer = setInterval(() => {
      this.writeLog(`[deck] waiting for Harness (${Math.round((Date.now() - startedAt) / 1000)}s)`)
    }, 10000)

    const isCurrent = () => generation === this.generation && this.child === child
    const status = await readyStatus(url, isCurrent, startupTimeoutMs)
      .finally(() => clearInterval(progressTimer))

    if (!isCurrent()) return
    if (status === undefined) {
      await this.stopRuntime()
      if (generation === this.generation) {
        this.setState('failed', `Harness did not become ready within ${Math.round(startupTimeoutMs / 1000)} seconds.`)
      }
      return
    }

    // Newer dsh builds protect the root and print a one-time local login URL.
    // The webserver can answer 401 before that announcement reaches stdout.
    if (status === 401 && !announcedUrl) {
      let timer
      await Promise.race([
        urlAnnouncement,
        new Promise((resolve) => { timer = setTimeout(resolve, 10000) })
      ]).finally(() => clearTimeout(timer))
      if (!isCurrent()) return
      if (!announcedUrl) {
        await this.stopRuntime()
        if (generation === this.generation) {
          this.setState('failed', 'Harness did not announce a local sign-in URL.')
        }
        return
      }
    }

    this.url = announcedUrl ?? url
    if (announcedUrl) this.writeLog('[deck] using announced web URL from dsh output')
    this.setState('ready', 'Harness is ready.')
  }

  stop() {
    this.generation++
    this.starting = undefined
    return this.stopRuntime()
  }

  stopRuntime() {
    if (!this.stopping) {
      this.stopping = this.stopCurrent().finally(() => { this.stopping = undefined })
    }
    return this.stopping
  }

  async stopCurrent() {
    const child = this.child
    if (!child) {
      this.closeLog()
      if (this.phase !== 'failed') this.setState('idle', 'Harness is not running.')
      return
    }
    this.setState('stopping', 'Stopping Harness\u2026')
    this.child = undefined
    await this.stopChild(child)
    this.closeLog()
    this.url = undefined
    this.setState('idle', 'Harness is not running.')
  }

  async stopChild(child) {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise((resolve) => {
      const timeout = setTimeout(() => child.kill('SIGKILL'), 4000)
      child.once('exit', () => {
        clearTimeout(timeout)
        resolve()
      })
      child.kill('SIGTERM')
    })
  }
}

module.exports = { HarnessRuntime, reservePort, waitUntilReady, redactUrlToken }
