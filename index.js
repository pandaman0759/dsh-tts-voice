// @local/dsh-tts-voice — host half.
//
// 每轮回复结束前，模型调用 `voice_say` 把一句总结交给本插件；
// 浏览器里的 client half 轮询取走文本、向本插件的同源路由要音频、
// 用 Audio + Blob URL 播放，播完 ack 并释放对象 URL。
// 音频只在内存里过一手：不落盘、不写库、播完即删。

const API_BASE = 'https://api.breeze.blue'
const KEY_REF = 'BREEZE_TTS_API_KEY'
const PREFIX = '/api/dsh-tts-voice'
const VOICE_LINK = 'https://breezeblue.ai/zh?code=7JXP7Y'
const ENTRY_ID = 'dsh-tts-voice'

/**
 * 面壁 ModelBest —— 第二家语音厂家（2026-12-04 加）。
 *
 * 跟 Breeze 的两处根本差别：
 *  · 合成吃**参考音频**（`ref_audio` 只收 `data:audio/wav;base64,…`，≤5MiB），
 *    不是"音色 ID"；所以设置页要能上传一段录音，存在本地数据目录里。
 *  · 积分/签到走**控制台接口**（`platform.modelbest.cn/api/...`），只认
 *    登录态 JWT（浏览器 localStorage 里的 `map_token`，`Authorization: Bearer`），
 *    不认 API Key、也不认普通 Cookie（实测：给 WAF cookie 一律 10001 登录令牌无效）。
 */
const MB_API_BASE = 'https://api.modelbest.cn'
const MB_CONSOLE_BASE = 'https://platform.modelbest.cn'
const MB_KEY_REF = 'MODELBEST_TTS_API_KEY'
const MB_TOKEN_REF = 'MODELBEST_SITE_TOKEN'
const MB_KEY_LINK = 'https://platform.modelbest.cn/console/login?ref=E63D6923'
/** 参考音频落在 DSH 数据目录下的这个子目录 / 文件名（一个 App 一份）。 */
const REF_DIR_NAME = 'dsh-tts-voice'
const REF_FILE = 'modelbest-ref.wav'
/** 面壁签到按北京时间 00:00 换天（Breeze 是 08:00），所以默认 00:01 补一次。 */
const MB_DEFAULT_CHECK_IN_AT = '00:01'

/** Breeze 单个请求的硬上限（未审批账号 1000 字符）。 */
const MAX_REQUEST_CHARS = 900
/** 一条待播文本最多等多久（秒），超时直接丢弃。 */
const QUEUE_TTL_MS = 120_000
/** 同一条被某个页面取走后，多少毫秒内不再发给别的页面。 */
const CLAIM_MS = 15_000
const QUEUE_MAX = 12
/** 提示音是内嵌的 base64（1 秒 wav），解码一次就缓存住。 */
let chimeBuffer = null

import { CHIME_BASE64, CHIME_MIME } from './chime.js'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import { spawn, execFile } from 'node:child_process'

export const inject = ['tools', 'webServer']

export function apply(ctx, config) {
  const dbg = async (line) => {
    if (process.env.DSH_TTS_DEBUG !== '1') return
    try {
      const fs = await import('node:fs/promises')
      const os = await import('node:os')
      const path = await import('node:path')
      const file = path.join(os.tmpdir(), 'dsh-tts-voice-debug.log')
      await fs.appendFile(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
    } catch {
      /* ignore */
    }
  }

  const queue = []
  /** 最近一次播放回执，只用于自检（设置页/命令行都看不到音频本体）。 */
  let lastOutcome = null
  let log = () => {}
  try {
    // 宿主不同版本的 ctx.logger 有时返回函数、有时返回 {info,warn,error} 对象，
    // 之前直接把返回值当函数调，合成失败路径上抛 TypeError 把真正的错误盖掉。
    const raw = typeof ctx.logger === 'function' ? ctx.logger('dsh-tts-voice') : null
    if (typeof raw === 'function') {
      log = (level, message) => {
        try {
          raw(level, message)
        } catch {
          /* ignore */
        }
      }
    } else if (raw && typeof raw === 'object') {
      log = (level, message) => {
        try {
          const fn = raw[level] || raw.log || raw.info
          if (typeof fn === 'function') fn.call(raw, message)
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    log = () => {}
  }

  /** 只数字数（不计 `[轻笑]` 这类音频标签），用来判断本轮总结有没有超出建议字数。 */
  function visibleLength(text) {
    let visible = 0
    let i = 0
    const openOf = (ch) => (ch === '[' ? ']' : ch === '(' ? ')' : '')
    while (i < text.length) {
      const ch = text[i]
      const closer = openOf(ch)
      if (closer) {
        const close = text.indexOf(closer, i)
        if (close > i) {
          i = close + 1
          continue
        }
      }
      visible += 1
      i += 1
    }
    return visible
  }

  /**
   * 按可见字数截断：`[轻笑]`/`(sighs)` 这类音频标签不计入字数，也绝不被切开
   * （切一半的 `[轻` 会被念成静默或报错）。截断点之后若只剩标签，顺手带上。
   */
  function clampText(text, max) {
    const limit = Math.max(1, Math.floor(Number(max) || 20))
    let out = ''
    let visible = 0
    let i = 0
    const openOf = (ch) => (ch === '[' ? ']' : ch === '(' ? ')' : '')
    while (i < text.length) {
      const ch = text[i]
      const closer = openOf(ch)
      if (closer) {
        const close = text.indexOf(closer, i)
        if (close > i) {
          out += text.slice(i, close + 1)
          i = close + 1
          continue
        }
      }
      if (visible >= limit) {
        while (i < text.length) {
          const tail = text[i]
          const tailCloser = openOf(tail)
          if (tailCloser) {
            const close = text.indexOf(tailCloser, i)
            if (close > i) {
              out += text.slice(i, close + 1)
              i = close + 1
              continue
            }
          }
          if (/\s/.test(tail)) {
            i += 1
            continue
          }
          break
        }
        break
      }
      out += ch
      visible += 1
      i += 1
    }
    return out.trim()
  }

  const settings = () => {
    const c = config || {}
    const maxChars = Number(c.maxChars)
    const speed = Number(c.speed)
    const volume = Number(c.volume)
    return {
      enabled: c.enabled !== false,
      /** 播报用哪家：breeze | modelbest（设置页顶部那个开关） */
      vendor: c.vendor === 'modelbest' ? 'modelbest' : 'breeze',
      maxChars: Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 20,
      voiceId: typeof c.voiceId === 'string' && c.voiceId.trim() ? c.voiceId.trim() : 'voc_8yud7hz7c9q2',
      modelId: typeof c.modelId === 'string' && c.modelId.trim() ? c.modelId.trim() : 'breeze-tts-2-multilingual',
      languageCode: typeof c.languageCode === 'string' && c.languageCode.trim() ? c.languageCode.trim() : 'zh',
      instructions:
        typeof c.instructions === 'string' && c.instructions.trim()
          ? c.instructions.trim()
          : '语气轻快、俏皮，像跟熟人随口聊天，句子短，句尾自然收住。',
      speed: Number.isFinite(speed) ? Math.min(2, Math.max(0.5, speed)) : 1,
      volume: Number.isFinite(volume) ? Math.min(2, Math.max(0.01, volume)) : 0.9,
      audioTags: c.audioTags !== false,
      autoCheckIn: c.autoCheckIn !== false,
      checkInAt: CHECK_IN_AT_RE.test(String(c.checkInAt ?? '')) ? String(c.checkInAt) : DEFAULT_CHECK_IN_AT,
      lastCheckInDate: typeof c.lastCheckInDate === 'string' ? c.lastCheckInDate : '',
      // ---- 面壁（ModelBest）那一套 ----
      mbBase:
        typeof c.mbBase === 'string' && c.mbBase.trim()
          ? c.mbBase.trim().replace(/\/+$/, '')
          : MB_API_BASE,
      mbModel: typeof c.mbModel === 'string' && c.mbModel.trim() ? c.mbModel.trim() : 'VoxCPM2',
      mbInstructions:
        typeof c.mbInstructions === 'string' && c.mbInstructions.trim()
          ? c.mbInstructions.trim()
          : '语气轻快、俏皮，像跟熟人随口聊天，句子短，句尾自然收住。',
      mbAutoCheckIn: c.mbAutoCheckIn !== false,
      mbCheckInAt: CHECK_IN_AT_RE.test(String(c.mbCheckInAt ?? ''))
        ? String(c.mbCheckInAt)
        : MB_DEFAULT_CHECK_IN_AT,
      mbLastCheckInDate: typeof c.mbLastCheckInDate === 'string' ? c.mbLastCheckInDate : '',
      mbRefName: typeof c.mbRefName === 'string' ? c.mbRefName : '',
      mbRefSec: Number.isFinite(Number(c.mbRefSec)) ? Number(c.mbRefSec) : 0,
    }
  }

  async function resolveKey() {
    const credentials = ctx.get('credentials')
    if (credentials) {
      try {
        const resolved = await credentials.resolve(KEY_REF)
        if (resolved && resolved.value) return resolved.value.trim()
      } catch (error) {
        log('warn', `读取凭据失败：${String(error && error.message ? error.message : error)}`)
      }
    }
    const fromConfig = typeof config?.apiKey === 'string' ? config.apiKey.trim() : ''
    if (fromConfig) return fromConfig
    const fromEnv = (process.env.BREEZE_API_KEY || process.env.BREEZE_TTS_API_KEY || '').trim()
    return fromEnv
  }

  function maskKey(key) {
    if (!key) return ''
    if (key.length <= 8) return `${key.slice(0, 2)}****`
    return `${key.slice(0, 4)}****${key.slice(-4)}`
  }

  /* ------------------------------------------------------ 面壁：凭据 / token */

  async function resolveMbKey() {
    const credentials = ctx.get('credentials')
    if (credentials) {
      try {
        const resolved = await credentials.resolve(MB_KEY_REF)
        if (resolved && resolved.value) return resolved.value.trim()
      } catch (error) {
        log('warn', `读取面壁 Key 失败：${String(error && error.message ? error.message : error)}`)
      }
    }
    const fromConfig = typeof config?.mbApiKey === 'string' ? config.mbApiKey.trim() : ''
    if (fromConfig) return fromConfig
    return (process.env.MODELBEST_API_KEY || '').trim()
  }

  /**
   * 面壁控制台的登录令牌（`localStorage.map_token`，JWT）。
   * ⛔ 积分/签到只认它：API Key 与普通 Cookie 都会被判 10001「登录令牌缺失或无效」。
   */
  async function resolveMbToken() {
    const credentials = ctx.get('credentials')
    if (!credentials) return ''
    try {
      const resolved = await credentials.resolve(MB_TOKEN_REF)
      return resolved && typeof resolved.value === 'string' ? resolved.value.trim() : ''
    } catch {
      return ''
    }
  }

  /** 从 JWT 里读 exp；拿不到就 null（设置页据此提示「还剩几小时」）。 */
  function jwtExp(token) {
    const parts = String(token || '').split('.')
    if (parts.length < 2) return null
    try {
      const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
      const padded = payload.padEnd(Math.ceil(payload.length / 4) * 4, '=')
      const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'))
      return typeof json.exp === 'number' ? json.exp * 1000 : null
    } catch {
      return null
    }
  }

  const pad2 = (n) => String(n).padStart(2, '0')

  async function tokenStatus() {
    const token = await resolveMbToken()
    if (!token) return { configured: false, expiresAt: '', hoursLeft: null }
    const exp = jwtExp(token)
    if (!exp) return { configured: true, expiresAt: '', hoursLeft: null }
    const d = new Date(exp)
    return {
      configured: true,
      expiresAt: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`,
      hoursLeft: Math.round(((exp - Date.now()) / 3_600_000) * 10) / 10,
    }
  }

  /* ------------------------------------------------------ 面壁：从浏览器自动续期 */

  /**
   * 面壁控制台的 `map_token` 是 JWT（签发 168 小时 = 7 天），服务端**没有刷新接口**
   * （`/api/auth/refresh` 实测 404），重新登录又要过图形验证码（`/api/auth/config`
   * 的 `captcha_enabled: true`）→ 插件没法静默重登。
   * 但用户在浏览器里重新登录控制台后，新 token 会写进浏览器的 localStorage；
   * 这里把本机 Chromium 系浏览器（含 WebView2 应用）的 Local Storage（LevelDB）
   * 翻一遍找 `platform.modelbest.cn` 的 `map_token`，比当前更新的就自动换上。
   */
  const MB_BROWSER_SYNC_MIN_MS = 10 * 60_000

  /** LevelDB 原始字节里找 `...modelbest...map_token...<JWT>` 的组合（值可能是 Latin-1 或 UTF-16LE）。 */
  function extractMbTokensFromBuffer(buf) {
    const found = []
    const latin1 = buf.toString('latin1')
    const variants = new Set([latin1, latin1.replace(/\u0000/g, ''), buf.toString('utf16le')])
    for (const text of variants) {
      const re = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
      let m
      while ((m = re.exec(text))) {
        const before = text.slice(Math.max(0, m.index - 600), m.index)
        if (/map_token/.test(before) && /modelbest/.test(before)) found.push(m[0])
      }
    }
    return found
  }

  /** 列出所有 Chromium 系 profile 的 `Local Storage\leveldb` 目录（含 WebView2 的 EBWebView）。 */
  async function listLocalStorageLevelDbs() {
    const dirs = []
    const seen = new Set()
    const walk = async (dir, depth) => {
      if (depth > 3) return
      let entries
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const full = path.join(dir, entry.name)
        if (entry.name === 'Local Storage') {
          if (!seen.has(full)) {
            seen.add(full)
            dirs.push(path.join(full, 'leveldb'))
          }
          continue
        }
        await walk(full, depth + 1)
      }
    }
    for (const root of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
      if (root) await walk(root, 0)
    }
    return dirs
  }

  /** 扫一个 Local Storage\leveldb 目录，返回 Map<token, exp>（浏览器开着时个别文件被锁就跳过）。 */
  async function scanLevelDbTokens(dir) {
    const byToken = new Map()
    let files
    try {
      files = await fsp.readdir(dir)
    } catch {
      return byToken
    }
    for (const file of files) {
      if (!/\.(log|ldb)$/i.test(file)) continue
      const full = path.join(dir, file)
      let buf
      try {
        const stat = await fsp.stat(full)
        if (!stat.isFile() || stat.size > 60 * 1024 * 1024) continue
        buf = await fsp.readFile(full)
      } catch {
        continue
      }
      for (const token of extractMbTokensFromBuffer(buf)) {
        const exp = jwtExp(token) || 0
        if ((byToken.get(token) || 0) < exp) byToken.set(token, exp)
      }
    }
    return byToken
  }

  async function scanBrowserMbTokens() {
    const dirs = await listLocalStorageLevelDbs()
    const byToken = new Map()
    for (const dir of dirs) {
      const found = await scanLevelDbTokens(dir)
      for (const [token, exp] of found) {
        if ((byToken.get(token) || 0) < exp) byToken.set(token, exp)
      }
    }
    return [...byToken.entries()].map(([token, exp]) => ({ token, exp })).sort((a, b) => b.exp - a.exp)
  }

  let mbTokenSyncAt = 0
  let mbTokenSyncState = { at: null, ok: null, note: '' }

  /**
   * 从浏览器 localStorage 里捞新的面壁登录 token：
   * 只换「与当前不同、比当前更晚过期、且还没过期」的那一枚。
   */
  async function syncMbTokenFromBrowser({ force = false } = {}) {
    const now = Date.now()
    if (!force && now - mbTokenSyncAt < MB_BROWSER_SYNC_MIN_MS) {
      return { ok: true, updated: false, throttled: true, note: '' }
    }
    mbTokenSyncAt = now
    const current = await resolveMbToken()
    const currentExp = jwtExp(current) || 0
    let candidates = []
    try {
      candidates = await scanBrowserMbTokens()
    } catch (error) {
      const note = String(error && error.message ? error.message : error)
      mbTokenSyncState = { at: new Date().toISOString(), ok: false, note }
      return { ok: false, updated: false, note }
    }
    const best = candidates.find((item) => item.exp > now && item.exp > currentExp && item.token !== current)
    if (!best) {
      const note = candidates.length
        ? '浏览器里的面壁 token 不比现在的新（要先在浏览器里重新登录控制台）'
        : '本机浏览器里没找到面壁登录 token（先在浏览器登录过 platform.modelbest.cn 控制台才行）'
      mbTokenSyncState = { at: new Date().toISOString(), ok: true, note }
      return { ok: true, updated: false, note }
    }
    const credentials = ctx.get('credentials')
    if (!credentials) return { ok: false, updated: false, note: '凭据服务不可用' }
    try {
      await credentials.set(MB_TOKEN_REF, best.token)
    } catch (error) {
      const note = String(error && error.message ? error.message : error)
      mbTokenSyncState = { at: new Date().toISOString(), ok: false, note }
      return { ok: false, updated: false, note }
    }
    mbCreditsCache = { at: null, value: null, note: '' }
    const exp = new Date(best.exp)
    const note = `已从浏览器同步新的面壁 token（到期 ${exp.getFullYear()}-${pad2(exp.getMonth() + 1)}-${pad2(exp.getDate())} ${pad2(exp.getHours())}:${pad2(exp.getMinutes())}）`
    mbTokenSyncState = { at: new Date().toISOString(), ok: true, note }
    return { ok: true, updated: true, note }
  }

  /** 每小时看一眼：token 没了 / 剩不到 24 小时才去翻浏览器（翻一次约 1~2 秒）。 */
  async function mbTokenAutoSyncTick() {
    try {
      const status = await tokenStatus()
      if (status.configured && Number.isFinite(status.hoursLeft) && status.hoursLeft > 24) return
      await syncMbTokenFromBrowser({})
    } catch {
      /* 下一轮再看 */
    }
  }

  /* ------------------------------------------------------ 面壁：点击登录（受控浏览器窗口） */

  /**
   * 设置页「点击登录」：
   *  ① 用 Edge / Chrome 的**独立临时 profile** 打开面壁控制台登录页（不碰用户浏览器）；
   *  ② 每 2 秒扫这个临时 profile 的 Local Storage（LevelDB）找 `map_token`；
   *  ③ 读到比当前更新的有效 token → 存进凭据库；
   *  ④ 无论成功/超时/取消，都把浏览器进程树 kill 掉并清理临时 profile。
   */
  const MB_LOGIN_TIMEOUT_MS = 5 * 60_000
  const MB_LOGIN_POLL_MS = 1_000

  /** 当前登录会话（null = 没有在登录）。 */
  let mbLoginSession = null
  let mbLoginState = { active: false, ok: null, note: '', at: null }

  function runFile(file, args) {
    return new Promise((resolve) => {
      try {
        execFile(file, args, { windowsHide: true }, (error) => resolve(!error))
      } catch {
        resolve(false)
      }
    })
  }

  async function findLoginBrowser() {
    const candidates = [
      process.env.MB_LOGIN_BROWSER,
      path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ].filter((p) => typeof p === 'string' && p.trim())
    for (const candidate of candidates) {
      try {
        await fsp.access(candidate)
        return candidate
      } catch {
        /* 试下一个 */
      }
    }
    return ''
  }

  function getFreePort() {
    return new Promise((resolve) => {
      const server = net.createServer()
      server.unref()
      server.on('error', () => resolve(0))
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port
        server.close(() => resolve(port))
      })
    })
  }

  /**
   * 通过 CDP（`--remote-debugging-port`）直接问页面 `localStorage`：
   * 比等 Chromium 把 localStorage 落盘到 LevelDB（实测要好几秒）快得多，登录一完成就能读到。
   */
  async function readTokenViaDebugPort(port) {
    if (!port || typeof WebSocket !== 'function') return ''
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2_000),
      })
      if (!response.ok) return ''
      const targets = await response.json()
      const target = Array.isArray(targets)
        ? targets.find(
            (item) =>
              item &&
              item.type === 'page' &&
              typeof item.url === 'string' &&
              item.url.includes('platform.modelbest.cn') &&
              typeof item.webSocketDebuggerUrl === 'string',
          )
        : null
      if (!target) return ''
      return await new Promise((resolve) => {
        let settled = false
        let ws = null
        const done = (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          try {
            if (ws) ws.close()
          } catch {
            /* ignore */
          }
          resolve(value || '')
        }
        const timer = setTimeout(() => done(''), 2_500)
        try {
          ws = new WebSocket(target.webSocketDebuggerUrl)
        } catch {
          return done('')
        }
        ws.onopen = () => {
          try {
            ws.send(
              JSON.stringify({
                id: 1,
                method: 'Runtime.evaluate',
                params: { expression: "localStorage.getItem('map_token')||''", returnByValue: true },
              }),
            )
          } catch {
            done('')
          }
        }
        ws.onmessage = (event) => {
          try {
            const raw = event.data
            let text = ''
            if (typeof raw === 'string') text = raw
            else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8')
            else if (ArrayBuffer.isView(raw)) text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
            else text = String(raw)
            const msg = JSON.parse(text)
            if (msg && msg.id === 1) {
              const value = msg.result && msg.result.result && msg.result.result.value
              done(typeof value === 'string' ? value : '')
            }
          } catch {
            done('')
          }
        }
        ws.onerror = () => done('')
        ws.onclose = () => done('')
      })
    } catch {
      return ''
    }
  }

  async function killProcessTree(pid) {
    if (!pid) return
    if (process.platform === 'win32') {
      // taskkill 会因为某个不可杀的子进程返回非 0，但进程树本身已经关掉了
      await runFile('taskkill', ['/pid', String(pid), '/T', '/F'])
      return
    }
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      /* 已经退出 */
    }
  }

  /** 收尾：停轮询 → kill 浏览器树 → 删临时 profile（延迟一点，等进程放开文件）。 */
  async function stopMbLoginSession({ ok, note }) {
    const session = mbLoginSession
    mbLoginSession = null
    if (session) {
      if (session.timer) clearInterval(session.timer)
      await killProcessTree(session.child && session.child.pid)
      const dir = session.profileDir
      setTimeout(() => {
        void fsp.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 }).catch(() => {})
      }, 1_500)
    }
    mbLoginState = { active: false, ok, note, at: new Date().toISOString() }
  }

  async function startMbLogin() {
    if (mbLoginSession) {
      return { ...mbLoginState, active: true, ok: null, note: mbLoginState.note || '浏览器已打开，请登录' }
    }
    const exe = await findLoginBrowser()
    if (!exe) {
      mbLoginState = {
        active: false,
        ok: false,
        note: '没找到 Edge / Chrome，无法打开登录页',
        at: new Date().toISOString(),
      }
      return { ...mbLoginState }
    }
    const profileDir = path.join(os.tmpdir(), `dsh-tts-voice-mb-login-${Date.now()}`)
    try {
      await fsp.mkdir(profileDir, { recursive: true })
    } catch {
      /* 交给浏览器自己建 */
    }
    const debugPort = await getFreePort()
    let child
    try {
      child = spawn(
        exe,
        [
          `--user-data-dir=${profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2',
          ...(debugPort ? [`--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*'] : []),
          '--new-window',
          MB_KEY_LINK,
        ],
        { stdio: 'ignore', windowsHide: false },
      )
    } catch (error) {
      mbLoginState = {
        active: false,
        ok: false,
        note: `打开浏览器失败：${String(error && error.message ? error.message : error)}`,
        at: new Date().toISOString(),
      }
      return { ...mbLoginState }
    }
    if (!child || !child.pid) {
      mbLoginState = { active: false, ok: false, note: '浏览器启动失败', at: new Date().toISOString() }
      return { ...mbLoginState }
    }
    child.on('error', () => {})
    const session = { child, profileDir, debugPort, startedAt: Date.now(), timer: null }
    mbLoginSession = session
    mbLoginState = {
      active: true,
      ok: null,
      note: '浏览器已打开，请登录面壁控制台',
      at: new Date().toISOString(),
    }

    const poll = async () => {
      if (mbLoginSession !== session) return
      if (Date.now() - session.startedAt > MB_LOGIN_TIMEOUT_MS) {
        await stopMbLoginSession({ ok: false, note: '5 分钟内没登录完成，浏览器已关闭' })
        return
      }
      const leveldbDir = path.join(profileDir, 'Default', 'Local Storage', 'leveldb')
      try {
        const now = Date.now()
        const current = await resolveMbToken()
        const currentExp = jwtExp(current) || 0
        const pickFrom = (token) => {
          if (!token || token === current) return null
          const exp = jwtExp(token) || 0
          return exp > now && exp > currentExp ? { token, exp } : null
        }
        // 先用 CDP 直接读页面里的 localStorage（最快，登录完 1 秒内就能发现）
        let pick = pickFrom(await readTokenViaDebugPort(session.debugPort))
        // CDP 没连上/没读到 → 兜底扫 LevelDB（Chromium 落盘有延迟）
        if (!pick) {
          const found = await scanLevelDbTokens(leveldbDir)
          const best = [...found.entries()]
            .filter(([token, exp]) => exp > now && exp > currentExp && token !== current)
            .sort((a, b) => b[1] - a[1])[0]
          if (best) pick = { token: best[0], exp: best[1] }
        }
        if (pick) {
          const credentials = ctx.get('credentials')
          if (credentials) {
            try {
              await credentials.set(MB_TOKEN_REF, pick.token)
              mbCreditsCache = { at: null, value: null, note: '' }
              await stopMbLoginSession({ ok: true, note: '登录成功，浏览器已关闭' })
              return
            } catch {
              /* 存凭据失败，下一轮再试 */
            }
          }
        }
      } catch {
        /* 文件被锁等情况下一轮再试 */
      }
      // 用户把窗口关掉了、没登录 → 别让状态挂到 5 分钟
      const exited = child.exitCode !== null && child.exitCode !== undefined
      if (exited) {
        await stopMbLoginSession({ ok: false, note: '浏览器已关闭，没有读到登录' })
      }
    }
    session.timer = setInterval(() => void poll().catch(() => {}), MB_LOGIN_POLL_MS)
    return { ...mbLoginState, active: true }
  }

  /* ------------------------------------------------------ 面壁：参考音频 */

  const refDir = () => path.join(process.env.DSH_DATA_DIR || path.join(os.homedir(), '.dsh', 'data'), REF_DIR_NAME)
  const refPath = () => path.join(refDir(), REF_FILE)

  /** 读参考音频成 data URI（面壁的 `ref_audio` 只认这个形态）；没有就空串。 */
  async function readRefDataUri() {
    try {
      const buf = await fsp.readFile(refPath())
      if (!buf.length) return ''
      return `data:audio/wav;base64,${buf.toString('base64')}`
    } catch {
      return ''
    }
  }

  async function refExists() {
    try {
      const stat = await fsp.stat(refPath())
      return stat.size
    } catch {
      return 0
    }
  }

  async function refStatus() {
    const c = settings()
    const size = await refExists()
    return { configured: size > 0, name: size > 0 ? c.mbRefName : '', sec: size > 0 ? c.mbRefSec : 0, bytes: size }
  }

  /**
   * 保存参考音频（浏览器那边已经转成 24k 单声道 16bit wav 再 base64 上来）。
   * ⛔ 面壁 `ref_audio` 上限 5MiB（base64 后再塞进 JSON，太大必被拒），这里先卡住。
   */
  async function saveRef(base64) {
    const buf = Buffer.from(String(base64 || ''), 'base64')
    if (!buf.length) throw new Error('音频是空的')
    if (buf.length > 5 * 1024 * 1024) {
      throw new Error(`参考音频 ${(buf.length / 1048576).toFixed(1)}MB，面壁上限 5MB，换短一点的`)
    }
    await fsp.mkdir(refDir(), { recursive: true })
    await fsp.writeFile(refPath(), buf)
    return buf.length
  }

  async function clearRef() {
    try {
      await fsp.unlink(refPath())
    } catch {
      /* 本来就没有 */
    }
  }

  function sweep() {
    const now = Date.now()
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const item = queue[i]
      const expired = now - item.createdAt > QUEUE_TTL_MS
      const gone = item.claimedAt && now - item.claimedAt > QUEUE_TTL_MS
      if (expired || gone) queue.splice(i, 1)
    }
    while (queue.length > QUEUE_MAX) queue.shift()
  }

  function enqueue(text, instructions) {
    sweep()
    const direction = typeof instructions === 'string' ? instructions.trim().slice(0, 1000) : ''
    // 一秒内连续两句（比如工具补救又补一句）直接并成一句，免得前一句刚播完
    // 后一句紧接着又响，听感像被打断；已经取走（claimedAt）的条目不动。
    const last = queue[queue.length - 1]
    if (last && !last.claimedAt && !last.audio && Date.now() - last.createdAt < 1200) {
      const merged = `${last.text}${/[。！？!?…,，]$/.test(last.text) ? '' : '，'}${text}`
      if (merged.length <= MAX_REQUEST_CHARS) {
        last.text = merged
        last.createdAt = Date.now()
        if (direction) last.instructions = direction
        return last
      }
    }
    const item = {
      id: (globalThis.crypto?.randomUUID?.() ?? `tts-${Date.now()}-${Math.random().toString(36).slice(2)}`),
      text,
      instructions: direction,
      createdAt: Date.now(),
      claimedAt: 0,
      audio: null,
      contentType: 'audio/mpeg',
    }
    queue.push(item)
    return item
  }

  /** Breeze：音色 ID + 整段 mp3（非流式端点）。 */
  async function synthesizeBreeze(text, instructions, c, key) {
    const url = `${API_BASE}/v1/text-to-speech/${encodeURIComponent(c.voiceId)}?output_format=mp3`
    const direction = (typeof instructions === 'string' && instructions.trim() ? instructions.trim() : c.instructions || '').slice(0, 1000)
    const payload = {
      text: text.slice(0, MAX_REQUEST_CHARS),
      language_code: c.languageCode,
      model_id: c.modelId,
      voice_settings: { speed: c.speed, volume: c.volume, guidance_scale: 2 },
    }
    if (direction) payload.instructions = direction
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'content-type': 'application/json',
        accept: 'audio/mpeg',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(90_000),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      const error = new Error(`Breeze ${response.status}：${detail.slice(0, 300)}`)
      error.status = response.status
      throw error
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length === 0) throw new Error('Breeze 返回了空音频')
    return { buffer, contentType: response.headers.get('content-type') || 'audio/mpeg' }
  }

  /**
   * 面壁 ModelBest：VoxCPM2 + 参考音频，**SSE 分片**返回。
   *
   * ⛔ 三个必须按它来的点（tavern / 鲸鱼娘那边都踩过）：
   *    ① 它是 SSE：逐行 `data: {"audio":"<base64 分片>"}`，最后可能有 `data:[DONE]`；
   *    ② `[DONE]` 之后服务端**保留连接**，reader 永远不 done → 必须主动 break；
   *    ③ 分片各自是独立 base64（末尾可能带 `=` 填充）→ 逐段解码再拼字节，别拼字符串；
   *       并且「没收到 [DONE] 但流自然结束」是正常的，只有一片都没收到才算失败。
   */
  async function synthesizeModelBest(text, instructions, c, key) {
    const ref = await readRefDataUri()
    if (!ref) {
      throw new Error('面壁要参考音频：设置页 → 面壁 → 参考音色，上传一段录音')
    }
    const direction = (typeof instructions === 'string' && instructions.trim() ? instructions.trim() : c.mbInstructions || '').slice(0, 1000)
    const payload = {
      model: c.mbModel,
      input: text.slice(0, 2000),
      voice: 'default',
      response_format: 'wav',
      ref_audio: ref,
    }
    if (direction) payload.instructions = direction
    const response = await fetch(`${c.mbBase}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120_000),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      const error = new Error(`面壁 ${response.status}：${detail.slice(0, 300)}`)
      error.status = response.status
      throw error
    }
    const reader = response.body?.getReader()
    const parts = []
    if (!reader) {
      const all = await response.text()
      for (const m of all.matchAll(/"audio"\s*:\s*"([^"]+)"/g)) parts.push(Buffer.from(m[1], 'base64'))
    } else {
      const decoder = new TextDecoder()
      let buf = ''
      outer: while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line.startsWith('data:')) continue
          const payloadLine = line.slice(5).trim()
          if (!payloadLine) continue
          if (payloadLine === '[DONE]') break outer
          try {
            const json = JSON.parse(payloadLine)
            if (json && json.error && json.error.message) throw new Error(`面壁报错：${json.error.message}`)
            if (json && typeof json.audio === 'string' && json.audio) parts.push(Buffer.from(json.audio, 'base64'))
          } catch (error) {
            if (error instanceof Error && /^面壁报错/.test(error.message)) throw error
            /* 半截 JSON / 心跳行，忽略 */
          }
        }
      }
      try {
        await reader.cancel()
      } catch {
        /* 已结束 */
      }
    }
    if (!parts.length) throw new Error('面壁没有返回音频分片')
    const buffer = Buffer.concat(parts)
    if (buffer.length === 0) throw new Error('面壁返回了空音频')
    return { buffer, contentType: 'audio/wav' }
  }

  async function synthesize(text, instructions) {
    const c = settings()
    const isMb = c.vendor === 'modelbest'
    const key = isMb ? await resolveMbKey() : await resolveKey()
    if (!key) throw new Error(isMb ? '未配置面壁 API Key' : '未配置 Breeze API Key')
    // 合成失败重试一次：短时间内连着两句话时偶尔会限流或超时，
    // 以前直接判失败、页面那一条就彻底没声了。
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return isMb
          ? await synthesizeModelBest(text, instructions, c, key)
          : await synthesizeBreeze(text, instructions, c, key)
      } catch (error) {
        lastError = error
        const status = error && typeof error.status === 'number' ? error.status : 0
        // 明确的客户端错误（key 不对、参数不合法）重试也没用，直接放弃。
        if (status === 400 || status === 401 || status === 403 || status === 404) break
        // 超时说明服务端正在排队，再等一轮只会更久，直接放弃。
        if (/abort|timeout/i.test(String(error && error.message ? error.message : error))) break
        log('warn', `合成第 ${attempt + 1} 次失败：${String(error && error.message ? error.message : error)}`)
        await new Promise((resolve) => setTimeout(resolve, 700))
      }
    }
    throw lastError || new Error('合成失败')
  }

  // ---------------------------------------------------------------- tool

  if (ctx.tools) {
    ctx.effect(() =>
      ctx.tools.register(
        {
          name: 'voice_say',
          description:
            '每轮回复结束前调用一次：把这一轮真正做完/给出的结论压成一句话，用语音念出来（相当于语音播报）。'
            + '**一轮只允许调用一次**：同一轮里第二次调用会被插件直接拒绝、不会再念第二遍，所以想清楚这一句再调，调完就去写正文。'
            + '只放结论，不要寒暄、不要复述全文；字数上限（设置页里那个数，默认 20）是给模型的写作要求，不是播报的截断线——'
            + '超过上限不会被截断，会整句照播并在结果里提醒你超了几字，所以请自己压到上限以内再调用。'
            + '中文里可以用方括号音频标签替代语气词，例如 [轻笑] [咯咯笑] [叹气] [耳语] [停顿] [咂嘴] [哼歌] [冷笑] [闷哼] [咳嗽] [打哈欠]；'
            + '中文文本只能用方括号标签，不要混用英文圆括号写法（如（笑）会被当普通文字读出来）。'
            + '需要临时改变这一句的语气时，用 instructions 传一句中文表演指令（如「小声嘀咕，有点不服气」）。'
            + '这是每一轮的结束提示音：不论这轮是干活、闲聊、报错还是只回一句「在的」，在最终回复输出之前都必须调用一次，不能省略。'
            + '这一轮没有实质结论时，就播一句简短的收尾（例如「[轻笑] 在的，你说。」「[停顿] 那就先这样。」），仍然要调用。',
          parameters: {
            type: 'object',
            properties: {
              text: {
                type: 'string',
                description: '要念出来的一句话总结（中文；把结论压到设置页上限的字数以内，可带方括号音频标签）',
              },
              instructions: {
                type: 'string',
                description: '可选：这一句的中文表演指令，描述情景、意图与情绪强度，如「说得很轻，像怕被人听见」。留空则用设置页里的默认语气。',
              },
            },
            required: ['text'],
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                queued: { type: 'boolean' },
                spoken: { type: 'string' },
                visibleChars: { type: 'number' },
                overLimit: { type: 'number' },
                reason: { type: 'string' },
              },
            },
            render(_args, value) {
              const v = value || {}
              if (!v.ok) return [{ type: 'text', text: `语音未播放：${v.reason || '未知原因'}` }]
              const note = v.overLimit > 0
                ? `（超出建议字数 ${v.overLimit} 字，下次写短一点；这句照样完整播了）`
                : ''
              return [{ type: 'text', text: `语音已入队：${v.spoken}${note}（本轮已播报，直接写正文收尾，不要再调用 voice_say）` }]
            },
          },
          async execute(args) {
            const c = settings()
            if (!c.enabled) return { ok: false, queued: false, reason: '语音播报开关已关闭' }
            const raw = typeof args?.text === 'string' ? args.text.trim() : ''
            if (!raw) return { ok: false, queued: false, reason: 'text 为空' }
            if (raw.length > MAX_REQUEST_CHARS) {
              return { ok: false, queued: false, reason: `这句话太长了（${raw.length} 字符），请压到 ${c.maxChars} 字以内再调用` }
            }
            // 同一轮只允许播一次：第二次直接拒绝，别再念一遍（也不进队列）。
            if (turnKnown && spokenTurn === currentTurn) {
              return { ok: false, queued: false, reason: `第 ${currentTurn} 轮已经播报过了，每轮只播一次，本轮别再调用` }
            }
            // ⛔ 判断"配好了没"必须按当前厂家：原来写死 resolveKey()（Breeze），
            //    切到面壁之后会被一直判成"没配"，语音永远发不出去。
            const key = c.vendor === 'modelbest' ? await resolveMbKey() : await resolveKey()
            if (!key) {
              return {
                ok: false,
                queued: false,
                reason: c.vendor === 'modelbest' ? '设置页里还没有填面壁 API Key' : '设置页里还没有填 Breeze API Key',
              }
            }
            if (c.vendor === 'modelbest' && !(await refExists())) {
              return { ok: false, queued: false, reason: '面壁要先上传参考音频（设置页 → 面壁 → 参考音色）' }
            }
            const direction = typeof args?.instructions === 'string' ? args.instructions.trim() : ''
            const visibleChars = visibleLength(raw)
            const overLimit = Math.max(0, visibleChars - Math.max(1, Number(c.maxChars) || 20))
            enqueue(raw, direction)
            spokenTurn = currentTurn
            return { ok: true, queued: true, spoken: raw, visibleChars, overLimit }
          },
        },
        { when: () => settings().enabled },
      ),
    )
  }

  // 语音规则常驻系统提示：只写在工具描述里模型会漏（新窗口开场最容易漏），
  // 所以照 dsh-meme 的做法，在 system-prompt/assemble 里追加一段固定规则。
  const VOICE_RULE =
    '语音播报规则：每轮回复结束前都要调用一次 voice_say，把这一轮的结论压成一句话念出来（相当于结束提示音）。'
    + '**同一轮只调一次**：一轮里第二次调用会被直接拒绝、不会再念，所以先想好这句话再调，调完就写正文。'
    + '不论这一轮是干活、闲聊、报错，还是只回一句「在的」，在最终回复输出之前都必须调用一次，不能省略；'
    + '没有实质结论时就播一句简短收尾，例如「[轻笑] 在的，你说。」「[停顿] 那就先这样。」。'
    + '设置页里的字数上限是给模型写总结的要求，不是播报的截断线——超了照样整句播，只在结果里提示超了几字，所以请自己压到上限以内再调用。'
    + '中文文本可以用方括号音频标签，如 [轻笑] [叹气] [停顿] [耳语]。'

  // 语音规则常驻系统提示：只写在工具描述里模型会漏（新窗口开场最容易漏）。
  // 必须走官方 `systemPrompt.section()` 注册：order 与生命周期都由 harness 托管。
  // 2026-12-13 事故：早先直接 `assembled.sections.push({ name, text })` 漏了 order，
  // 新版 harness 要求 session 事件数据无损 JSON，`order: undefined` 会让每轮
  // system/message 写入失败，界面轮轮报 `session event "system/message" carries
  // non-JSON-serializable data`。
  const sectionPrompt = ctx.get('systemPrompt')
  if (sectionPrompt && typeof sectionPrompt.section === 'function') {
    ctx.effect(
      () => sectionPrompt.section({
        name: 'dsh-tts-voice:rule',
        order: 10250,
        // 现读设置：关掉开关下一轮即撤掉这段，不必重挂。
        text: () => (settings().enabled ? VOICE_RULE : ''),
        interpolate: false,
      }),
      'dsh-tts-voice: rule section',
    )
  } else {
    log('warn', 'systemPrompt 服务不可用：语音规则没注入')
  }

  // 一轮只播一次。
  // voice_say 的 execute 只拿得到 args，看不到现在是第几轮，所以用 agent/pre-step 记下当前轮号：
  // 同一个 turn 里第二次调用直接拒绝，换轮后自动放开。
  // （已知取舍：多会话并发时轮号会互相覆盖，最坏结果是某一轮的一句话没播出去——不会重复播。）
  let currentTurn = 0
  let spokenTurn = -1
  let turnKnown = false
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const t = Number(payload && payload.turn)
      if (Number.isFinite(t) && t >= 0) {
        currentTurn = t
        turnKnown = true
      }
    } catch {
      // 记轮号失败不影响这一步
    }
    return decision
  })

  // ------------------------------------------------------- daily credits
  //
  // 签到走网页端接口 `/api/credits/daily-claim`（不在 /v1 文档里）。
  // 实测：`xi-api-key` 与 `Authorization: Bearer <apiKey>` 两种写法都被判 401 AUTH_REQUIRED
  // —— 这个接口只认网站登录态 Cookie，所以站点 Cookie 单独存凭据库，跟 API KEY 分开。

  const WEB_BASE = 'https://breezeblue.ai'
  const COOKIE_REF = 'BREEZE_SITE_COOKIE'

  // 站点每天按北京时间早八点开放签到，所以默认在 08:01 补一次。
  // 启动检查只在「已经过点」时才签，没到点就交给每分钟的定时判定。
  const DEFAULT_CHECK_IN_AT = '08:01'
  const CHECK_IN_AT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
  // 签到失败后至少隔这么久再试，避免站点没开放时每分钟打一次接口。
  const CHECK_IN_RETRY_MS = 15 * 60_000

  let checkInState = { at: null, ok: null, note: '', text: '' }
  let checkInAttemptAt = 0

  async function siteCookie() {
    const credentials = ctx.get('credentials')
    if (!credentials) return ''
    try {
      const record = await credentials.resolve(COOKIE_REF)
      return record && typeof record.value === 'string' ? record.value.trim() : ''
    } catch {
      return ''
    }
  }

  async function siteFetch(path, init = {}) {
    const cookie = await siteCookie()
    if (!cookie) throw new Error('还没有保存站点登录 Cookie')
    const response = await fetch(`${WEB_BASE}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        origin: WEB_BASE,
        referer: `${WEB_BASE}/zh`,
        ...(init.headers || {}),
        cookie,
      },
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    return { status: response.status, text }
  }

  /** 'HH:mm' → 当天的分钟数。 */
  const minutesOf = (hhmm) => {
    const [h, m] = String(hhmm).split(':').map(Number)
    return h * 60 + m
  }

  const nowMinutes = () => {
    const now = new Date()
    return now.getHours() * 60 + now.getMinutes()
  }

  /**
   * 「签到日」：站点按北京时间 08:00 换天（接口的 nextResetAt 是 UTC 00:00），
   * 所以不能拿本地 0 点日期当判据 —— 凌晨 0–8 点签的那一次吃的是前一天的额度。
   * 做法是把当前时刻往前推「签到时刻」那么多小时再取日期，写入与比较都用它。
   */
  const claimDate = () => {
    const d = new Date(Date.now() - minutesOf(settings().checkInAt) * 60_000)
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  }

  /**
   * 到点且今天还没签就签一次。用「每分钟对表」而不是一次性 setTimeout：
   * 电脑休眠、改系统时间、软件开一整夜这几种情况下，醒来/到点的第一分钟就能补上。
   */
  const checkInTick = () => {
    try {
      const c = settings()
      if (!c.autoCheckIn) return
      if (c.lastCheckInDate === claimDate()) return
      if (nowMinutes() < minutesOf(c.checkInAt)) return
      if (Date.now() - checkInAttemptAt < CHECK_IN_RETRY_MS) return
      checkInAttemptAt = Date.now()
      void checkIn(false).catch(() => {})
    } catch {
      /* 单次异常忽略，下一分钟再看 */
    }
  }

  /** 最近一次积分信息：设置页打开时直接读缓存，过期或手动刷新才打站点接口。 */
  let creditsCache = { at: null, value: null, note: '' }

  const parseSummary = (text) => {
    try {
      const data = JSON.parse(text)
      return {
        balance: typeof data.balance === 'number' ? data.balance : null,
        grantedTotal: typeof data.granted_total === 'number' ? data.granted_total : null,
        consumedTotal: typeof data.consumed_total === 'number' ? data.consumed_total : null,
        claimedToday: data.daily_claim_claimed_today === true,
        claimAvailable: data.daily_claim_available === true,
        claimAmount: typeof data.daily_claim_amount === 'number' ? data.daily_claim_amount : null,
        standardAmount: typeof data.daily_claim_standard_amount === 'number' ? data.daily_claim_standard_amount : null,
        nextResetAt: typeof data.daily_claim_next_reset_at === 'string' ? data.daily_claim_next_reset_at : '',
      }
    } catch {
      return null
    }
  }

  /** 读站点积分；60 秒内复用缓存，force 才重新请求。 */
  async function refreshCredits(force = false) {
    const now = Date.now()
    if (!force && creditsCache.value && creditsCache.at && now - creditsCache.at < 60_000) return creditsCache.value
    try {
      const summary = await siteFetch('/api/credits/summary')
      if (summary.status === 401 || summary.status === 403) {
        creditsCache = { at: now, value: null, note: '站点 Cookie 失效，需要重新复制' }
        return null
      }
      if (summary.status !== 200) {
        creditsCache = { at: now, value: null, note: `读取积分失败（HTTP ${summary.status}）` }
        return null
      }
      const parsed = parseSummary(summary.text)
      creditsCache = { at: now, value: parsed, note: parsed ? '' : '积分接口返回的内容无法解析' }
      return parsed
    } catch (error) {
      creditsCache = { at: now, value: null, note: String(error && error.message ? error.message : error) }
      return null
    }
  }

  /** 每天最多尝试一次：先读 summary，再 POST daily-claim；失败原因原样留着给设置页看。 */
  async function checkIn(force = false) {
    const c = settings()
    if (!c.autoCheckIn && !force) return { ok: true, skipped: '自动签到已关闭' }
    const today = claimDate()
    if (!force && c.lastCheckInDate === today) return { ok: true, skipped: '今天已经签过了', date: today }
    let note = ''
    try {
      const before = await refreshCredits(true)
      if (!before && /失效/.test(creditsCache.note)) {
        checkInState = { at: Date.now(), ok: false, note: creditsCache.note, text: '' }
        return { ok: false, reason: checkInState.note }
      }
      // 站点已经记录今天领过：直接判定成功，不再发 POST。
      // 否则网络一抖动就会把「已签到」覆盖成 fetch failed，设置页看着像失败。
      if (before && before.claimedToday) {
        await writeConfig({ lastCheckInDate: today }).catch(() => {})
        checkInState = { at: Date.now(), ok: true, note: '今天已经领过了', text: '' }
        return { ok: true, note: checkInState.note, date: today, credits: before, balance: before.balance }
      }
      const claim = await siteFetch('/api/credits/daily-claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const body = claim.text.slice(0, 400)
      let claimed = null
      try {
        claimed = JSON.parse(claim.text)
      } catch {
        claimed = null
      }
      const already = /ALREADY|already|已领取|今日/.test(claim.text)
      const success = claim.status === 200 && !(claimed && claimed.ok === false) && !already
      note = success
        ? '签到成功'
        : already
          ? '今天已经领过了'
          : claim.status === 200
            ? '接口返回了非成功内容'
            : `签到失败（HTTP ${claim.status}）`
      checkInState = { at: Date.now(), ok: success || already, note, text: body }
      if (success || already) {
        await writeConfig({ lastCheckInDate: today }).catch(() => {})
        await refreshCredits(true)
      }
      return {
        ok: success || already,
        note,
        date: today,
        credits: claimed,
        balance: creditsCache.value ? creditsCache.value.balance : null,
        raw: body,
      }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      checkInState = { at: Date.now(), ok: false, note: message, text: '' }
      return { ok: false, reason: message }
    }
  }

  // ------------------------------------------------------- 面壁积分与签到
  //
  // 接口是从控制台前端包里挖出来的（`VITE_API_BASE_URL` 默认 `/api`）：
  //   GET  /api/billing/account         → data.balance / today_spend / month_spend
  //   GET  /api/rewards                 → data.claimed_today / daily_checkin_points / reward_date
  //   POST /api/rewards/daily-checkins  → 无 body；已领过返回 claimed:false（不是错误）
  // 鉴权只认 `Authorization: Bearer <map_token>`（JWT）；API Key / 普通 Cookie 一律 10001。

  let mbCreditsCache = { at: null, value: null, note: '' }
  let mbCheckInState = { at: null, ok: null, note: '' }
  let mbCheckInAttemptAt = 0

  async function mbFetch(pathname, init = {}) {
    const token = await resolveMbToken()
    if (!token) throw new Error('还没有保存面壁登录 token')
    const response = await fetch(`${MB_CONSOLE_BASE}${pathname}`, {
      ...init,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        origin: MB_CONSOLE_BASE,
        referer: `${MB_CONSOLE_BASE}/console/credits`,
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { status: response.status, text, json }
  }

  const numOr = (v) => {
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) ? n : null
  }

  const mbDateKey = () => {
    const d = new Date()
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  }

  /** 读面壁余额 + 今日签到状态；60 秒内复用缓存，force 才重新请求。 */
  async function refreshMb(force = false) {
    const now = Date.now()
    if (!force && mbCreditsCache.value && mbCreditsCache.at && now - mbCreditsCache.at < 60_000) {
      return mbCreditsCache.value
    }
    const token = await resolveMbToken()
    if (!token) {
      mbCreditsCache = { at: now, value: null, note: '还没有保存面壁登录 token' }
      return null
    }
    try {
      const [account, rewards] = await Promise.all([
        mbFetch('/api/billing/account'),
        mbFetch('/api/rewards'),
      ])
      const invalid =
        account.status === 401 ||
        account.status === 403 ||
        (account.json && account.json.code === 10001)
      if (invalid) {
        // 失效了先试着从浏览器 localStorage 捞一枚更新的（用户在浏览器重登过控制台就能救回来）
        const synced = await syncMbTokenFromBrowser({ force: true }).catch(() => null)
        if (synced && synced.updated) return refreshMb(true)
        mbCreditsCache = { at: now, value: null, note: '面壁登录 token 失效，需要重新登录控制台并重拿 map_token' }
        return null
      }
      const a = (account.json && account.json.data) || {}
      const r = (rewards.json && rewards.json.data) || {}
      const value = {
        balance: typeof a.balance === 'string' ? a.balance : numOr(a.balance),
        todaySpend: typeof a.today_spend === 'string' ? a.today_spend : null,
        monthSpend: typeof a.month_spend === 'string' ? a.month_spend : null,
        claimedToday: r.claimed_today === true,
        checkinPoints: typeof r.daily_checkin_points === 'string' ? r.daily_checkin_points : null,
        rewardDate: typeof r.reward_date === 'string' ? r.reward_date : '',
        checkinEnabled: r.daily_checkin_enabled !== false,
      }
      mbCreditsCache = { at: now, value, note: '' }
      return value
    } catch (error) {
      mbCreditsCache = { at: now, value: null, note: String(error && error.message ? error.message : error) }
      return null
    }
  }

  /**
   * 面壁签到。
   * ⛔ 已签过时 POST 仍返回 code:0 + `claimed:false`（不是错误），别当失败。
   */
  async function mbCheckIn(force = false) {
    const c = settings()
    if (!c.mbAutoCheckIn && !force) return { ok: true, skipped: '自动签到已关闭' }
    const today = mbDateKey()
    if (!force && c.mbLastCheckInDate === today) return { ok: true, skipped: '今天已经签过了', date: today }
    const token = await resolveMbToken()
    if (!token) return { ok: false, reason: '还没有保存面壁登录 token（签到要它，不是 API Key）' }
    try {
      const before = await refreshMb(true)
      if (before && before.claimedToday) {
        await writeConfig({ mbLastCheckInDate: today }).catch(() => {})
        mbCheckInState = { at: Date.now(), ok: true, note: '今天已经领过了' }
        return { ok: true, note: '今天已经领过了', date: today, balance: before.balance }
      }
      const claim = await mbFetch('/api/rewards/daily-checkins', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const json = claim.json || {}
      if (json.code === 10001) {
        mbCheckInState = { at: Date.now(), ok: false, note: '面壁登录 token 失效' }
        return { ok: false, reason: mbCheckInState.note }
      }
      const data = json.data || {}
      const claimed = data.claimed === true
      const ok = json.code === 0
      const note = ok ? (claimed ? '签到成功' : '今天已经领过了') : String(json.message || `HTTP ${claim.status}`)
      mbCheckInState = { at: Date.now(), ok, note }
      if (ok) {
        await writeConfig({ mbLastCheckInDate: today }).catch(() => {})
        await refreshMb(true)
      }
      return { ok, note, date: today, claimed, balance: data.balance ?? null }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      mbCheckInState = { at: Date.now(), ok: false, note: message }
      return { ok: false, reason: message }
    }
  }

  /** 每分钟对表：到点、今天没签、15 分钟内没失败过，就签一次（休眠/改时间都能补上）。 */
  const mbCheckInTick = () => {
    try {
      const c = settings()
      if (!c.mbAutoCheckIn) return
      if (c.mbLastCheckInDate === mbDateKey()) return
      if (nowMinutes() < minutesOf(c.mbCheckInAt)) return
      if (Date.now() - mbCheckInAttemptAt < CHECK_IN_RETRY_MS) return
      mbCheckInAttemptAt = Date.now()
      void mbCheckIn(false).catch(() => {})
    } catch {
      /* 下一分钟再看 */
    }
  }

  // --------------------------------------------------------------- routes

  const readJson = async (req) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    if (!raw) return {}
    try {
      return JSON.parse(raw)
    } catch {
      return {}
    }
  }

  const sendJson = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(text)
  }

  async function writeConfig(patch) {
    const editor = ctx.get('configEditor')
    if (!editor) throw new Error('configEditor 服务不可用')
    const own = ctx.fiber?.entry
    let entry = own
    if (!entry && typeof editor.entries === 'function') {
      const entries = editor.entries()
      entry =
        entries.find((item) => item === own) ||
        entries.find((item) => item.patchId === ENTRY_ID) ||
        entries.find((item) => item.id === `include:${ENTRY_ID}`) ||
        entries.find((item) => item.name === '@local/dsh-tts-voice')
    }
    if (!entry) throw new Error(`找不到配置行 ${ENTRY_ID}`)
    await editor.edit(entry, (current) => ({ ...current, ...patch }))
  }

  async function keyStatus() {
    const credentials = ctx.get('credentials')
    let key = await resolveKey()
    let source = key ? 'environment' : 'none'
    if (credentials) {
      try {
        const info = await credentials.describe(KEY_REF)
        if (info && info.configured) source = 'stored'
      } catch {
        /* describe 不可用时只看解析结果 */
      }
    }
    if (!key && source === 'environment') source = 'none'
    return { configured: Boolean(key), masked: maskKey(key), source }
  }

  async function mbKeyStatus() {
    const key = await resolveMbKey()
    let source = key ? 'environment' : 'none'
    const credentials = ctx.get('credentials')
    if (credentials) {
      try {
        const info = await credentials.describe(MB_KEY_REF)
        if (info && info.configured) source = 'stored'
      } catch {
        /* describe 不可用时只看解析结果 */
      }
    }
    if (!key && source === 'environment') source = 'none'
    return { configured: Boolean(key), masked: maskKey(key), source }
  }

  if (ctx.webServer) {
    ctx.effect(() => {
      const disposers = []

      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/credits`,
          handler: async (req, res) => {
            const c = settings()
            const cookie = await siteCookie()
            if (req.method === 'POST') {
              const result = await checkIn(true)
              return sendJson(res, 200, { ...result, state: checkInState })
            }
            if (!cookie) {
              return sendJson(res, 200, {
                cookie: { configured: false },
                autoCheckIn: c.autoCheckIn,
                lastCheckInDate: c.lastCheckInDate,
                state: checkInState,
                credits: null,
                creditsNote: '还没填站点 Cookie',
                hint: '站点接口只认登录 Cookie：先在浏览器登录 breezeblue.ai，再把 Cookie 粘贴进来。',
              })
            }
            const credits = await refreshCredits(false)
            const today = claimDate()
            // 本签到周期已经签过就是成功：即使上一次 POST 因网络抖动失败，也不该显示成失败。
            const stateOut =
              c.lastCheckInDate === today
                ? { at: checkInState.at, ok: true, note: '今天已经签过了', text: checkInState.text }
                : checkInState
            sendJson(res, 200, {
              cookie: { configured: true },
              autoCheckIn: c.autoCheckIn,
              lastCheckInDate: c.lastCheckInDate,
              state: stateOut,
              credits,
              creditsNote: creditsCache.note,
              creditsAt: creditsCache.at,
            })
          },
        }),
      )

      // ---- 面壁：余额 + 签到（GET 读状态，POST 立即签一次） ----
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/mb`,
          handler: async (req, res) => {
            const c = settings()
            if (req.method === 'POST') {
              const result = await mbCheckIn(true)
              const credits = await refreshMb(true)
              return sendJson(res, 200, {
                ...result,
                token: await tokenStatus(),
                credits,
                state: mbCheckInState,
                note: mbCreditsCache.note,
              })
            }
            const credits = await refreshMb(false)
            sendJson(res, 200, {
              token: await tokenStatus(),
              balance: credits ? credits.balance : null,
              todaySpend: credits ? credits.todaySpend : null,
              monthSpend: credits ? credits.monthSpend : null,
              claimedToday: credits ? credits.claimedToday : false,
              checkinPoints: credits ? credits.checkinPoints : null,
              rewardDate: credits ? credits.rewardDate : '',
              autoCheckIn: c.mbAutoCheckIn,
              checkInAt: c.mbCheckInAt,
              lastCheckInDate: c.mbLastCheckInDate,
              state: mbCheckInState,
              note: mbCreditsCache.note,
            })
          },
        }),
      )

      // ---- 面壁：手动触发「从浏览器 localStorage 同步新 token」（设置页按钮用） ----
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/mb-token`,
          handler: async (req, res) => {
            if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 POST' })
            const body = await readJson(req)
            if (!body || body.action !== 'sync') return sendJson(res, 400, { error: '未知动作' })
            const result = await syncMbTokenFromBrowser({ force: true })
            return sendJson(res, 200, { ...result, token: await tokenStatus() })
          },
        }),
      )

      // ---- 面壁：点击登录（打开受控浏览器 → 轮询读 token → 存 → 关浏览器） ----
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/mb-login`,
          handler: async (req, res) => {
            if (req.method === 'GET' || req.method === 'HEAD') {
              return sendJson(res, 200, {
                ...mbLoginState,
                active: Boolean(mbLoginSession),
                token: await tokenStatus(),
              })
            }
            if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 GET/POST' })
            const body = await readJson(req)
            if (body && body.action === 'cancel') {
              await stopMbLoginSession({ ok: false, note: '已取消登录' })
              return sendJson(res, 200, { ...mbLoginState, token: await tokenStatus() })
            }
            if (!body || body.action !== 'start') return sendJson(res, 400, { error: '未知动作' })
            const result = await startMbLogin()
            return sendJson(res, 200, { ...result, token: await tokenStatus() })
          },
        }),
      )

      // ---- 面壁：参考音频（GET 回 wav 本体供试听，POST 上传 / 删除） ----
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/ref`,
          handler: async (req, res) => {
            if (req.method === 'GET' || req.method === 'HEAD') {
              try {
                const buf = await fsp.readFile(refPath())
                res.writeHead(200, {
                  'content-type': 'audio/wav',
                  'content-length': buf.length,
                  'cache-control': 'no-store',
                })
                return res.end(buf)
              } catch {
                return sendJson(res, 404, { error: '还没有上传参考音频' })
              }
            }
            if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 GET/POST' })
            const body = await readJson(req)
            try {
              if (body && body.clear === true) {
                await clearRef()
                await writeConfig({ mbRefName: '', mbRefSec: 0 })
                // ⛔ 不能回 refStatus()：writeConfig 是**异步应用**的，这一刻配置还是旧值。
                return sendJson(res, 200, { ok: true, mbRef: { configured: false, name: '', sec: 0, bytes: 0 } })
              }
              const bytes = await saveRef(body && body.wavBase64)
              const name =
                typeof body?.name === 'string' && body.name.trim()
                  ? body.name.split(/[\\/]/).pop().slice(0, 80)
                  : '参考音频'
              const sec = Number.isFinite(Number(body?.sec)) ? Math.round(Number(body.sec) * 10) / 10 : 0
              await writeConfig({ mbRefName: name, mbRefSec: sec })
              // ⛔ 同上：直接回本次写入的值（实测读回要等 ~400ms 才对，回读会给出空名字）。
              return sendJson(res, 200, { ok: true, bytes, mbRef: { configured: true, name, sec, bytes } })
            } catch (error) {
              return sendJson(res, 400, { error: String(error && error.message ? error.message : error) })
            }
          },
        }),
      )

      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/next`,
          handler: async (_req, res) => {
            if (!settings().enabled) return sendJson(res, 200, { pending: null })
            sweep()
            const now = Date.now()
            const item = queue.find((entry) => !entry.claimedAt || now - entry.claimedAt > CLAIM_MS)
            if (!item) return sendJson(res, 200, { pending: null })
            item.claimedAt = now
            sendJson(res, 200, {
              pending: { id: item.id, text: item.text, voiceId: settings().voiceId },
            })
          },
        }),
      )

      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/audio`,
          handler: async (req, res) => {
            void dbg(`audio enter ${req.method} ${req.url}`)
            try {
              const url = new URL(req.url || PREFIX, 'http://127.0.0.1')
              const id = url.searchParams.get('id') || ''
              const item = queue.find((entry) => entry.id === id)
              if (!item) return sendJson(res, 404, { error: '这条语音已经不在了' })
              if (item.audio) void dbg(`audio cache-hit ${id} ${item.audio.length}`)
              if (!item.audio) {
                // 同一句被多个页面同时索要时共用一次合成，避免并发打到 Breeze 再各自失败
                if (!item.synth) {
                  item.synth = synthesize(item.text, item.instructions)
                  item.synth.catch(() => {
                    item.synth = null
                  })
                }
                const { buffer, contentType } = await item.synth
                item.audio = buffer
                item.contentType = contentType
                void dbg(`audio synthesized ${id} ${buffer.length}`)
              }
              res.writeHead(200, {
                'content-type': item.contentType,
                'content-length': item.audio.length,
                'cache-control': 'no-store',
              })
              res.end(item.audio)
            } catch (error) {
              const message = String(error && error.message ? error.message : error)
              void dbg(`audio error ${message} | stack=${(error && error.stack ? error.stack : '').split('\n').slice(0, 4).join(' / ')}`)
              log('warn', `合成失败：${message}`)
              // 响应已经开始写（客户端断开、流已结束）时不能再写头，否则框架会把二次写入转成 400 空响应
              if (res.headersSent || res.writableEnded) {
                try {
                  res.end()
                } catch {
                  /* ignore */
                }
                return
              }
              if (/未配置/.test(message)) return sendJson(res, 400, { error: message })
              if (/401|403/.test(message)) return sendJson(res, 502, { error: message })
              sendJson(res, 502, { error: message })
            }
          },
        }),
      )

      // 提示音：内嵌在这份代码里（chime.js 的 base64），前端播 TTS 之前先响它一下。
      // 不读磁盘、不依赖任何外部路径，发布出去也能用。
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/chime`,
          handler: async (req, res) => {
            if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: '只支持 GET' })
            if (!chimeBuffer) chimeBuffer = Buffer.from(CHIME_BASE64, 'base64')
            res.writeHead(200, {
              'content-type': CHIME_MIME,
              'content-length': chimeBuffer.length,
              'cache-control': 'public, max-age=86400',
            })
            res.end(chimeBuffer)
          },
        }),
      )

      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/ack`,
          handler: async (req, res) => {
            const body = await readJson(req)
            const id = body && typeof body.id === 'string' ? body.id : ''
            const index = queue.findIndex((entry) => entry.id === id)
            const removed = index >= 0 ? queue.splice(index, 1)[0] : null
            lastOutcome = {
              id,
              text: removed ? removed.text : '',
              outcome: typeof body.outcome === 'string' ? body.outcome : 'unknown',
              note: typeof body.note === 'string' ? body.note.slice(0, 300) : '',
              at: new Date().toISOString(),
            }
            sendJson(res, 200, { ok: true })
          },
        }),
      )

      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/config`,
          handler: async (req, res) => {
            if (req.method === 'GET' || req.method === 'HEAD') {
              try {
              const c = settings()
              return sendJson(res, 200, {
                enabled: c.enabled,
                maxChars: c.maxChars,
                voiceId: c.voiceId,
                modelId: c.modelId,
                languageCode: c.languageCode,
                instructions: c.instructions,
                speed: c.speed,
                volume: c.volume,
                audioTags: c.audioTags,
                autoCheckIn: c.autoCheckIn,
                checkInAt: c.checkInAt,
                lastCheckInDate: c.lastCheckInDate,
                vendor: c.vendor,
                mbBase: c.mbBase,
                mbModel: c.mbModel,
                mbInstructions: c.mbInstructions,
                mbAutoCheckIn: c.mbAutoCheckIn,
                mbCheckInAt: c.mbCheckInAt,
                mbLastCheckInDate: c.mbLastCheckInDate,
                mbRef: await refStatus(),
                mbKey: await mbKeyStatus(),
                mbToken: await tokenStatus(),
                mbTokenSync: mbTokenSyncState,
                mbKeyLink: MB_KEY_LINK,
                siteCookie: { configured: Boolean(await siteCookie()) },
                key: await keyStatus(),
                voiceLink: VOICE_LINK,
                creditsLink: `${WEB_BASE}/zh`,
              })
              } catch (error) {
                return sendJson(res, 500, { error: String(error && error.message ? error.message : error) })
              }
            }
            if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 GET/POST' })
            const body = await readJson(req)
            const patch = {}
            if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
            if (body.maxChars !== undefined) {
              const n = Number(body.maxChars)
              if (!Number.isFinite(n) || n < 1 || n > 200) {
                return sendJson(res, 400, { error: '字数上限要在 1–200 之间' })
              }
              patch.maxChars = Math.floor(n)
            }
            if (typeof body.voiceId === 'string' && body.voiceId.trim()) patch.voiceId = body.voiceId.trim()
            if (typeof body.modelId === 'string' && body.modelId.trim()) patch.modelId = body.modelId.trim()
            if (typeof body.instructions === 'string') patch.instructions = body.instructions.trim().slice(0, 500)
            if (body.speed !== undefined) {
              const n = Number(body.speed)
              if (!Number.isFinite(n) || n < 0.5 || n > 2) return sendJson(res, 400, { error: '语速要在 0.5–2.0 之间' })
              patch.speed = n
            }
            if (body.volume !== undefined) {
              const n = Number(body.volume)
              if (!Number.isFinite(n) || n < 0.01 || n > 2) return sendJson(res, 400, { error: '音量要在 0.01–2.0 之间' })
              patch.volume = n
            }
            if (typeof body.audioTags === 'boolean') patch.audioTags = body.audioTags
            if (typeof body.autoCheckIn === 'boolean') patch.autoCheckIn = body.autoCheckIn
            if (body.checkInAt !== undefined) {
              const at = String(body.checkInAt).trim()
              if (!CHECK_IN_AT_RE.test(at)) return sendJson(res, 400, { error: '签到时刻要写成 HH:mm（例如 08:01）' })
              patch.checkInAt = at
            }
            // ---- 面壁那套 ----
            if (body.vendor === 'breeze' || body.vendor === 'modelbest') patch.vendor = body.vendor
            if (typeof body.mbBase === 'string' && body.mbBase.trim()) {
              patch.mbBase = body.mbBase.trim().replace(/\/+$/, '')
            }
            if (typeof body.mbModel === 'string' && body.mbModel.trim()) patch.mbModel = body.mbModel.trim()
            if (typeof body.mbInstructions === 'string') {
              patch.mbInstructions = body.mbInstructions.trim().slice(0, 500)
            }
            if (typeof body.mbAutoCheckIn === 'boolean') patch.mbAutoCheckIn = body.mbAutoCheckIn
            if (body.mbCheckInAt !== undefined) {
              const at = String(body.mbCheckInAt).trim()
              if (!CHECK_IN_AT_RE.test(at)) return sendJson(res, 400, { error: '面壁签到时刻要写成 HH:mm（例如 00:01）' })
              patch.mbCheckInAt = at
            }
            const credentials = ctx.get('credentials')
            const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
            const cookieInput = typeof body.siteCookie === 'string' ? body.siteCookie.trim() : ''
            const mbApiKey = typeof body.mbApiKey === 'string' ? body.mbApiKey.trim() : ''
            const mbToken = typeof body.mbToken === 'string' ? body.mbToken.trim() : ''
            if (body.clearSiteCookie === true) {
              if (!credentials) return sendJson(res, 500, { error: '凭据服务不可用' })
              await credentials.unset(COOKIE_REF)
            } else if (cookieInput) {
              if (!credentials) return sendJson(res, 500, { error: '凭据服务不可用，无法保存 Cookie' })
              await credentials.set(COOKIE_REF, cookieInput)
            }
            if (body.clearKey === true) {
              if (!credentials) return sendJson(res, 500, { error: '凭据服务不可用' })
              await credentials.unset(KEY_REF)
            } else if (apiKey) {
              if (!credentials) return sendJson(res, 500, { error: '凭据服务不可用，无法保存 KEY' })
              await credentials.set(KEY_REF, apiKey)
            }
            // 面壁：API Key（合成用）与登录 token（积分/签到用）分开存
            if (body.clearMbKey === true) {
              if (!credentials) return sendJson(res, 500, { error: '凭据服务不可用' })
              await credentials.unset(MB_KEY_REF)
            } else if (mbApiKey) {
              if (!credentials) return sendJson(res, 500, { error: '凭据服务不可用，无法保存面壁 Key' })
              await credentials.set(MB_KEY_REF, mbApiKey)
            }
            if (body.clearMbToken === true) {
              if (!credentials) return sendJson(res, 500, { error: '凭据服务不可用' })
              await credentials.unset(MB_TOKEN_REF)
              mbCreditsCache = { at: null, value: null, note: '' }
            } else if (mbToken) {
              if (!credentials) return sendJson(res, 500, { error: '凭据服务不可用，无法保存面壁 token' })
              await credentials.set(MB_TOKEN_REF, mbToken.replace(/^Bearer\s+/i, ''))
              mbCreditsCache = { at: null, value: null, note: '' }
            }
            if (Object.keys(patch).length > 0) {
              try {
                await writeConfig(patch)
              } catch (error) {
                return sendJson(res, 500, { error: String(error && error.message ? error.message : error) })
              }
            }
            const c = settings()
            const next = { ...patch }
            sendJson(res, 200, {
              ok: true,
              enabled: next.enabled ?? c.enabled,
              maxChars: next.maxChars ?? c.maxChars,
              voiceId: next.voiceId ?? c.voiceId,
              modelId: next.modelId ?? c.modelId,
              languageCode: c.languageCode,
              instructions: next.instructions ?? c.instructions,
              speed: next.speed ?? c.speed,
              volume: next.volume ?? c.volume,
              audioTags: next.audioTags ?? c.audioTags,
              autoCheckIn: next.autoCheckIn ?? c.autoCheckIn,
              checkInAt: next.checkInAt ?? c.checkInAt,
              lastCheckInDate: c.lastCheckInDate,
              vendor: next.vendor ?? c.vendor,
              mbBase: next.mbBase ?? c.mbBase,
              mbModel: next.mbModel ?? c.mbModel,
              mbInstructions: next.mbInstructions ?? c.mbInstructions,
              mbAutoCheckIn: next.mbAutoCheckIn ?? c.mbAutoCheckIn,
              mbCheckInAt: next.mbCheckInAt ?? c.mbCheckInAt,
              mbLastCheckInDate: c.mbLastCheckInDate,
              mbRef: await refStatus(),
              mbKey: await mbKeyStatus(),
              mbToken: await tokenStatus(),
              mbKeyLink: MB_KEY_LINK,
              siteCookie: { configured: Boolean(await siteCookie()) },
              key: await keyStatus(),
              voiceLink: VOICE_LINK,
              creditsLink: `${WEB_BASE}/zh`,
            })
          },
        }),
      )

      // 测试探针：手动合成一句话，供设置页「试听」用（不入队、不落盘）。
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/preview`,
          handler: async (req, res) => {
            if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 POST' })
            const body = await readJson(req)
            const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : '语音播报试听，一二三。'
            const direction = typeof body.instructions === 'string' ? body.instructions : ''
            try {
              const { buffer, contentType } = await synthesize(text.slice(0, MAX_REQUEST_CHARS), direction)
              res.writeHead(200, {
                'content-type': contentType,
                'content-length': buffer.length,
                'cache-control': 'no-store',
              })
              res.end(buffer)
            } catch (error) {
              sendJson(res, 502, { error: String(error && error.message ? error.message : error) })
            }
          },
        }),
      )

      // 自检入口：只在本机回环的页面上可用，用于手动排一句到队列里。
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/say`,
          handler: async (req, res) => {
            if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 POST' })
            const body = await readJson(req)
            const text = typeof body.text === 'string' ? body.text.trim() : ''
            if (!text) return sendJson(res, 400, { error: 'text 为空' })
            if (!settings().enabled) return sendJson(res, 409, { error: '语音播报开关已关闭' })
            if (!(await resolveKey())) return sendJson(res, 409, { error: '未配置 Breeze API Key' })
            const item = enqueue(text.slice(0, MAX_REQUEST_CHARS), typeof body.instructions === 'string' ? body.instructions : '')
            sendJson(res, 200, { ok: true, id: item.id, text: item.text })
          },
        }),
      )

      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${PREFIX}/status`,
          handler: async (_req, res) => {
            sendJson(res, 200, {
              enabled: settings().enabled,
              queue: queue.map((entry) => ({ id: entry.id, text: entry.text, claimed: Boolean(entry.claimedAt) })),
              lastOutcome,
            })
          },
        }),
      )

      const timer = setInterval(sweep, 20_000)
      // 签到：每分钟对一次表（到点才签，整天开着也会签），启动 4 秒后再立刻判一次
      // （打开 DKH 时已经过点就直接补签，没到点就安静等定时）。
      const checkInTimer = setInterval(checkInTick, 60_000)
      const bootCheckIn = setTimeout(checkInTick, 4_000)
      // 面壁那家同样每分钟对表（它按北京时间 00:00 换天，Breeze 是 08:00，各算各的）。
      // ⛔ 两家都签：谁配了凭证就签谁，跟"播报用哪家"无关。
      const mbCheckInTimer = setInterval(mbCheckInTick, 60_000)
      const mbBootCheckIn = setTimeout(mbCheckInTick, 6_000)
      // 面壁登录 token 自动续期（能从浏览器里捞到更新的就换，捞不到就保持原样）
      const mbTokenTimer = setInterval(() => void mbTokenAutoSyncTick(), 60 * 60_000)
      const mbTokenBoot = setTimeout(() => void mbTokenAutoSyncTick(), 8_000)
      return () => {
        if (mbLoginSession) void stopMbLoginSession({ ok: false, note: '插件已重载，浏览器已关闭' })
        clearTimeout(bootCheckIn)
        clearInterval(checkInTimer)
        clearTimeout(mbBootCheckIn)
        clearInterval(mbCheckInTimer)
        clearTimeout(mbTokenBoot)
        clearInterval(mbTokenTimer)
        clearInterval(timer)
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* 重复释放忽略 */
          }
        }
      }
    })
  }
}
