// @local/dsh-tts-voice — client half.
//
// 1) 播放器：轮询 host 的待播队列，取音频字节用 Blob URL 播放，播完 ack + revoke。
//    音频从不落盘，也从不进 localStorage / IndexedDB。
// 2) 设置页：总开关 / 总结字数 / 音频标签（两家共用），厂家开关（Breeze / 面壁），
//    两个 TAB 各自一套设置与积分签到卡片；面壁还支持上传参考音频做音色克隆
//    （浏览器端重采样成 24k 单声道 wav 再传给 host）。

window.__ModuleLoader__.load({
  id: '@local/dsh-tts-voice',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PREFIX = '/api/dsh-tts-voice'
    const VOICE_LINK = 'https://breezeblue.ai/zh?code=7JXP7Y'
    const POLL_MS = 900

    const css = {
      box: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        fontSize: '13px',
        lineHeight: 1.55,
        color: 'inherit',
        maxWidth: '560px',
      },
      row: { display: 'flex', alignItems: 'center', gap: '12px', justifyContent: 'space-between' },
      col: { display: 'flex', flexDirection: 'column', gap: '6px' },
      title: { fontWeight: 600, fontSize: '13px' },
      hint: { fontSize: '12px', opacity: 0.62, margin: 0 },
      input: {
        font: 'inherit',
        padding: '6px 9px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.38)',
        background: 'transparent',
        color: 'inherit',
        minWidth: '200px',
      },
      check: { width: '16px', height: '16px', accentColor: 'auto' },
      button: {
        font: 'inherit',
        padding: '6px 12px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.38)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      link: { color: 'inherit', textDecoration: 'underline', textUnderlineOffset: '2px' },
      ok: { fontSize: '12px', opacity: 0.8 },
      bad: { fontSize: '12px', color: '#d9534f' },
      divider: { height: '1px', background: 'rgba(127,127,127,0.22)', border: 0, margin: 0 },
      hero: {
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'space-between',
        gap: '16px',
        padding: '14px 16px',
        borderRadius: '10px',
        background: 'rgba(127,127,127,0.10)',
        border: '1px solid rgba(127,127,127,0.18)',
      },
      heroNumber: { fontSize: '34px', fontWeight: 700, lineHeight: 1.05, fontVariantNumeric: 'tabular-nums' },
      heroUnit: { fontSize: '13px', opacity: 0.7, paddingBottom: '4px' },
      heroMeta: { fontSize: '12px', opacity: 0.66 },
      tabs: {
        display: 'flex',
        gap: '4px',
        borderBottom: '1px solid rgba(127,127,127,0.22)',
      },
      tab: {
        font: 'inherit',
        fontSize: '13px',
        padding: '7px 14px',
        marginBottom: '-1px',
        border: 'none',
        borderBottom: '2px solid transparent',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        opacity: 0.62,
      },
      tabOn: { opacity: 1, fontWeight: 600, borderBottomColor: 'currentColor' },
      pill: {
        display: 'inline-block',
        fontSize: '11px',
        lineHeight: 1.6,
        padding: '1px 8px',
        borderRadius: '999px',
        background: 'rgba(127,127,127,0.16)',
        whiteSpace: 'nowrap',
      },
      pillOk: { background: 'rgba(90,170,90,0.20)', color: '#5aa05a' },
      pillWarn: { background: 'rgba(217,167,42,0.18)', color: '#c99a20' },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '12px 14px',
        borderRadius: '10px',
        background: 'rgba(127,127,127,0.07)',
        border: '1px solid rgba(127,127,127,0.16)',
      },
      warn: { fontSize: '12px', color: '#c99a20' },
      small: { fontSize: '11px', opacity: 0.58, margin: 0 },
    }

    async function playOnce(blobUrl) {
      const audio = new Audio(blobUrl)
      audio.volume = 1
      audio.preload = 'auto'
      try {
        await new Promise((resolve, reject) => {
          audio.onended = () => resolve()
          audio.onerror = () => reject(new Error('音频播放失败'))
          const started = audio.play()
          if (started && typeof started.then === 'function') started.catch(reject)
        })
      } finally {
        try {
          audio.pause()
        } catch {
          // 忽略：元素可能已经被回收
        }
        audio.src = ''
      }
    }

    // 播 TTS 之前先响一声提示音（插件内嵌的 /chime，1 秒）。
    // 提示音出问题不影响正片：吞掉异常直接往下走。
    async function playChime() {
      try {
        await playOnce(`${PREFIX}/chime`)
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 120))
      }
    }

    // 浏览器在后台标签里偶尔会拒绝第一次 play()（自动播放策略），
    // 换一个全新的 Audio 实例再试一次，比直接丢掉这一条更划算。
    async function playBlob(blobUrl) {
      await playChime()
      try {
        await playOnce(blobUrl)
      } catch (error) {
        await new Promise((resolve) => setTimeout(resolve, 350))
        await playOnce(blobUrl)
      }
    }

    function startPlayer(ctx) {
      let stopped = false
      let busy = false
      let timer = null
      const seen = new Set()

      const schedule = (delay) => {
        if (stopped) return
        if (timer) window.clearTimeout(timer)
        timer = window.setTimeout(tick, delay)
      }

      // 页面切到后台也要继续取队列：以前 hidden 直接跳过，结果人一离开窗口
      // 音频就堆在内存里等到过期（120 秒），回来时早就没了——「调用了但没声音」。
      const pollDelay = () =>
        typeof document !== 'undefined' && document.visibilityState === 'hidden'
          ? Math.max(POLL_MS, 2500)
          : POLL_MS

      const tick = async () => {
        if (stopped) return
        if (busy) {
          schedule(pollDelay())
          return
        }
        busy = true
        try {
          const response = await fetch(`${PREFIX}/next`, { headers: { accept: 'application/json' } })
          if (response.ok) {
            const data = await response.json()
            const pending = data && data.pending
            if (pending && pending.id && !seen.has(pending.id)) {
              seen.add(pending.id)
              const audioResponse = await fetch(`${PREFIX}/audio?id=${encodeURIComponent(pending.id)}`)
              if (!audioResponse.ok) {
                const detail = await audioResponse.json().catch(() => ({}))
                console.warn('[dsh-tts-voice] 合成失败', detail && detail.error)
                await fetch(`${PREFIX}/ack`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    id: pending.id,
                    outcome: 'synth-failed',
                    note: (detail && detail.error) || `HTTP ${audioResponse.status}`,
                  }),
                }).catch(() => {})
              } else {
                const blob = await audioResponse.blob()
                const url = URL.createObjectURL(blob)
                let playNote = ''
                try {
                  await playBlob(url)
                } catch (error) {
                  playNote = error && error.message ? error.message : '播放失败'
                  console.warn('[dsh-tts-voice] 播放失败', playNote)
                } finally {
                  URL.revokeObjectURL(url)
                }
                await fetch(`${PREFIX}/ack`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ id: pending.id, outcome: playNote ? 'play-failed' : 'played', note: playNote }),
                }).catch(() => {})
              }
            }
          }
        } catch (error) {
          console.warn('[dsh-tts-voice] 轮询失败', error && error.message)
        } finally {
          busy = false
          if (seen.size > 64) seen.clear()
        }
        schedule(pollDelay())
      }

      const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') schedule(120)
      }
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)

      schedule(600)
      return () => {
        stopped = true
        if (timer) window.clearTimeout(timer)
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      }
    }

    function Icon() {
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M4 12h3l3-6v12l-3-6H4z',
          fill: 'currentColor',
          opacity: 0.9,
        }),
        h('path', {
          d: 'M14 9.2a4 4 0 0 1 0 5.6M17 6.6a8 8 0 0 1 0 10.8',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
        }),
      )
    }

    function errText(error) {
      if (!error) return '未知错误'
      return error.message ? error.message : String(error)
    }

    // ── 参考音色：浏览器端把任意音频转成 24kHz 单声道 16bit 的裸 wav ─────────────
    const REF_MAX_SEC = 30
    const REF_SAMPLE_RATE = 24000
    const REF_MAX_BYTES = 30 * 1024 * 1024

    // 44 字节 WAV 头 + 16bit PCM 小端
    function pcmToWav(samples, sampleRate) {
      const dataSize = samples.length * 2
      const buffer = new ArrayBuffer(44 + dataSize)
      const view = new DataView(buffer)
      const writeText = (offset, text) => {
        for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
      }
      writeText(0, 'RIFF')
      view.setUint32(4, 36 + dataSize, true)
      writeText(8, 'WAVE')
      writeText(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true) // PCM
      view.setUint16(22, 1, true) // 单声道
      view.setUint32(24, sampleRate, true)
      view.setUint32(28, sampleRate * 2, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      writeText(36, 'data')
      view.setUint32(40, dataSize, true)
      let offset = 44
      for (let i = 0; i < samples.length; i += 1) {
        let value = samples[i]
        if (!Number.isFinite(value)) value = 0
        if (value > 1) value = 1
        if (value < -1) value = -1
        view.setInt16(offset, value < 0 ? value * 0x8000 : value * 0x7fff, true)
        offset += 2
      }
      return buffer
    }

    // 不能 String.fromCharCode(...bytes) 一次性展开：几十万参数会爆栈，按 32KB 分块。
    function bufferToBase64(buffer) {
      const bytes = new Uint8Array(buffer)
      const chunk = 0x8000
      let binary = ''
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
      }
      return window.btoa(binary)
    }

    // 解码 → 截前 30 秒 → 重采样成 24k 单声道 → 16bit wav → base64
    async function buildRefAudio(file) {
      if (!file) throw new Error('没拿到文件')
      if (file.size && file.size > REF_MAX_BYTES) throw new Error('文件太大（上限 30MB），剪一小段再传')
      const AudioCtx = window.AudioContext || window.webkitAudioContext
      if (!AudioCtx) throw new Error('这个浏览器不支持音频解码')
      const raw = await file.arrayBuffer()
      const decoder = new AudioCtx()
      let decoded = null
      try {
        decoded = await new Promise((resolve, reject) => {
          // decodeAudioData 会把传进去的 buffer 吃掉，必须给副本
          const pending = decoder.decodeAudioData(raw.slice(0), resolve, reject)
          if (pending && typeof pending.then === 'function') pending.then(resolve, reject)
        })
      } catch (error) {
        throw new Error('解不开这个音频文件（换成 mp3 / wav / m4a 再试）')
      } finally {
        try {
          await decoder.close()
        } catch (error) {
          // 忽略：上下文可能已经被回收
        }
      }
      if (!decoded || !decoded.length) throw new Error('音频是空的')
      const sec = Math.min(REF_MAX_SEC, decoded.duration || decoded.length / decoded.sampleRate)
      const frames = Math.max(1, Math.floor(sec * REF_SAMPLE_RATE))
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext
      let mono = null
      if (typeof OfflineCtx === 'function') {
        // 重采样和立体声降混都交给离屏上下文（内部走浮点，不会像手算那样削波）
        const offline = new OfflineCtx(1, frames, REF_SAMPLE_RATE)
        const source = offline.createBufferSource()
        source.buffer = decoded
        source.connect(offline.destination)
        source.start(0)
        const rendered = await offline.startRendering()
        mono = rendered.getChannelData(0)
      } else {
        // 个别环境没有 OfflineAudioContext：退化只取第一声道，长度用最近邻对齐
        const first = decoded.getChannelData(0)
        mono = new Float32Array(frames)
        const step = first.length / frames
        for (let i = 0; i < frames; i += 1) {
          const index = Math.floor(i * step)
          mono[i] = first[index < first.length ? index : first.length - 1] || 0
        }
      }
      let peak = 0
      let energy = 0
      for (let i = 0; i < mono.length; i += 1) {
        const value = mono[i]
        const abs = value < 0 ? -value : value
        if (abs > peak) peak = abs
        energy += value * value
      }
      if (!(peak > 0.0005)) throw new Error('这段音频几乎是静音，换一段说话清楚的再传')
      if (peak > 0.98) {
        // 已经贴顶的先降下来，别让 16bit 编码再削一次（削波不可逆）
        const gain = 0.95 / peak
        for (let i = 0; i < mono.length; i += 1) mono[i] *= gain
      }
      return {
        sec: Math.round(sec * 10) / 10,
        base64: bufferToBase64(pcmToWav(mono, REF_SAMPLE_RATE)),
        rms: Math.sqrt(energy / Math.max(1, mono.length)),
      }
    }

    // ⛔ 这两个值必须和宿主 index.js 完全一致（宿主只认 'breeze' | 'modelbest'）。
    //    2026-12-04 这里曾写成 'mb'：宿主收到 'mb' 不认、patch 被忽略，于是界面切过去
    //    又被 GET /config 的 'breeze' 拉回来 —— 表现就是「切换不过去面壁」。
    const VENDOR_BREEZE = 'breeze'
    const VENDOR_MB = 'modelbest'
    const DEFAULT_VOICE_ID = 'voc_8yud7hz7c9q2'
    const DEFAULT_MODEL_ID = 'breeze-tts-2-multilingual'
    const DEFAULT_MB_MODEL = 'VoxCPM2'
    const DEFAULT_MB_BASE = 'https://api.modelbest.cn'
    const DEFAULT_TONE = '语气轻快、俏皮，像跟熟人随口聊天，句子短，句尾自然收住。'
    const MB_KEY_LINK = 'https://platform.modelbest.cn/console/login?ref=E63D6923'

    function VoiceSettings() {
      const [tab, setTab] = React.useState(VENDOR_BREEZE)

      // 两家共用
      const [enabled, setEnabled] = React.useState(true)
      const [maxChars, setMaxChars] = React.useState('20')
      const [audioTags, setAudioTags] = React.useState(true)
      const [vendor, setVendor] = React.useState(VENDOR_BREEZE)

      // Breeze
      const [voiceId, setVoiceId] = React.useState(DEFAULT_VOICE_ID)
      const [modelId, setModelId] = React.useState(DEFAULT_MODEL_ID)
      const [instructions, setInstructions] = React.useState(DEFAULT_TONE)
      const [speed, setSpeed] = React.useState('1')
      const [volume, setVolume] = React.useState('0.9')
      const [keyInput, setKeyInput] = React.useState('')
      const [keyState, setKeyState] = React.useState({ configured: false, masked: '', source: 'none' })
      const [voiceLink, setVoiceLink] = React.useState(VOICE_LINK)
      const [autoCheckIn, setAutoCheckIn] = React.useState(true)
      const [checkInAt, setCheckInAt] = React.useState('08:01')
      const [siteCookieInput, setSiteCookieInput] = React.useState('')
      const [siteCookieState, setSiteCookieState] = React.useState({ configured: false })
      const [creditState, setCreditState] = React.useState({ lastCheckInDate: '', state: null })
      const [credits, setCredits] = React.useState(null)
      const [creditsNote, setCreditsNote] = React.useState('')

      // 面壁
      const [mbKeyInput, setMbKeyInput] = React.useState('')
      const [mbKeyState, setMbKeyState] = React.useState({ configured: false, masked: '', source: 'none' })
      const [mbTokenState, setMbTokenState] = React.useState({ configured: false })
      const [mbLoginPending, setMbLoginPending] = React.useState(false)
      const [mbModel, setMbModel] = React.useState(DEFAULT_MB_MODEL)
      const [mbInstructions, setMbInstructions] = React.useState(DEFAULT_TONE)
      const [mbBase, setMbBase] = React.useState(DEFAULT_MB_BASE)
      const [mbRef, setMbRef] = React.useState({ configured: false })
      const [mbAutoCheckIn, setMbAutoCheckIn] = React.useState(true)
      const [mbCheckInAt, setMbCheckInAt] = React.useState('00:01')
      const [mbLastCheckInDate, setMbLastCheckInDate] = React.useState('')
      const [mbInfo, setMbInfo] = React.useState(null)
      const [mbKeyLink, setMbKeyLink] = React.useState(MB_KEY_LINK)
      const [refBusy, setRefBusy] = React.useState(false)
      const [refPlaying, setRefPlaying] = React.useState(false)
      const [refNote, setRefNote] = React.useState('')

      // 通用
      const [status, setStatus] = React.useState('')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [trying, setTrying] = React.useState(false)
      const [checking, setChecking] = React.useState(false)
      const [mbChecking, setMbChecking] = React.useState(false)
      const fileRef = React.useRef(null)
      const mbSyncingRef = React.useRef(false)
      // 自动保存：普通字段合并后防抖提交；Key / Cookie 这类凭据单独防抖、失焦立刻存
      const autoTimerRef = React.useRef(null)
      const pendingRef = React.useRef({})
      const saveChainRef = React.useRef(Promise.resolve())
      const keyTimerRef = React.useRef(null)
      const cookieTimerRef = React.useRef(null)
      const mbKeyTimerRef = React.useRef(null)

      const applyState = React.useCallback((data) => {
        if (!data) return
        setEnabled(data.enabled !== false)
        setMaxChars(String(data.maxChars ?? 20))
        setAudioTags(data.audioTags !== false)
        setVendor(data.vendor === VENDOR_MB ? VENDOR_MB : VENDOR_BREEZE)
        setVoiceId(data.voiceId || DEFAULT_VOICE_ID)
        setModelId(data.modelId || DEFAULT_MODEL_ID)
        if (typeof data.instructions === 'string') setInstructions(data.instructions)
        setSpeed(String(data.speed ?? 1))
        setVolume(String(data.volume ?? 0.9))
        setAutoCheckIn(data.autoCheckIn !== false)
        setCheckInAt(data.checkInAt || '08:01')
        if (data.siteCookie) setSiteCookieState(data.siteCookie)
        setCreditState((prev) => ({ ...prev, lastCheckInDate: data.lastCheckInDate || '' }))
        setKeyState(data.key || { configured: false, masked: '', source: 'none' })
        if (data.voiceLink) setVoiceLink(data.voiceLink)
        setMbModel(data.mbModel || DEFAULT_MB_MODEL)
        if (typeof data.mbInstructions === 'string') setMbInstructions(data.mbInstructions)
        setMbBase(data.mbBase || DEFAULT_MB_BASE)
        setMbRef(data.mbRef || { configured: false })
        setMbKeyState(data.mbKey || { configured: false, masked: '', source: 'none' })
        setMbTokenState(data.mbToken || { configured: false })
        setMbAutoCheckIn(data.mbAutoCheckIn !== false)
        setMbCheckInAt(data.mbCheckInAt || '00:01')
        setMbLastCheckInDate(data.mbLastCheckInDate || '')
        if (data.mbKeyLink) setMbKeyLink(data.mbKeyLink)
      }, [])

      const postConfig = React.useCallback(
        async (patch, { apply = true } = {}) => {
          const response = await fetch(`${PREFIX}/config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          if (apply) applyState(data)
          return data
        },
        [applyState],
      )

      const refreshConfig = React.useCallback(async () => {
        try {
          const response = await fetch(`${PREFIX}/config`, { headers: { accept: 'application/json' } })
          const data = await response.json().catch(() => ({}))
          if (response.ok) applyState(data)
        } catch (err) {
          // 静默：这只是后台刷新，失败了不打扰
        }
      }, [applyState])

      const refreshCredits = React.useCallback(async (force = false) => {
        try {
          const response = await fetch(`${PREFIX}/credits${force ? '?force=1' : ''}`, {
            headers: { accept: 'application/json' },
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          if (data.credits) setCredits(data.credits)
          setCreditsNote(data.creditsNote || '')
          if (data.cookie) setSiteCookieState(data.cookie)
          if (data.lastCheckInDate) setCreditState((prev) => ({ ...prev, lastCheckInDate: data.lastCheckInDate }))
          if (data.state && data.state.at) setCreditState((prev) => ({ ...prev, state: data.state }))
        } catch (err) {
          setCreditsNote(`读取积分失败：${errText(err)}`)
        }
      }, [])

      const refreshMb = React.useCallback(async () => {
        try {
          const response = await fetch(`${PREFIX}/mb`, { headers: { accept: 'application/json' } })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          setMbInfo(data)
          if (data.token) setMbTokenState(data.token)
          if (data.autoCheckIn != null) setMbAutoCheckIn(data.autoCheckIn !== false)
          if (data.checkInAt) setMbCheckInAt(data.checkInAt)
          if (data.lastCheckInDate) setMbLastCheckInDate(data.lastCheckInDate)
        } catch (err) {
          setMbInfo({ note: `读取面壁积分失败：${errText(err)}` })
        }
      }, [])

      // 面壁登录：点「点击登录」让 host 打开一个受控浏览器窗口（独立临时 profile），
      // host 轮询该 profile 的 localStorage 读到 map_token 就存库并自动关掉浏览器；
      // 页面这边只轮询 /mb-login 拿状态。
      const startMbLogin = React.useCallback(async () => {
        if (mbSyncingRef.current) return
        mbSyncingRef.current = true
        setError('')
        setStatus('正在打开浏览器…')
        setMbLoginPending(true)
        try {
          const response = await fetch(`${PREFIX}/mb-login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'start' }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          if (data.token) setMbTokenState(data.token)
          if (data.ok === false) {
            setError(data.note || '打开登录失败')
            setMbLoginPending(false)
            return
          }
          if (data.ok === true) {
            setStatus(data.note || '已读取浏览器登录')
            setMbLoginPending(false)
            void refreshMb()
            return
          }
          setStatus('已在浏览器打开面壁控制台，登录后会自动读取（不会关掉你的浏览器）')
        } catch (err) {
          setError(`打开登录失败：${errText(err)}`)
          setMbLoginPending(false)
        } finally {
          mbSyncingRef.current = false
        }
      }, [])

      React.useEffect(() => {
        if (!mbLoginPending) return
        let alive = true
        const check = async () => {
          try {
            const response = await fetch(`${PREFIX}/mb-login`, { headers: { accept: 'application/json' } })
            const data = await response.json().catch(() => ({}))
            if (!alive || !response.ok) return
            if (data.token) setMbTokenState(data.token)
            if (data.ok === true) {
              setStatus(data.note || '登录成功，浏览器已关闭')
              setError('')
              setMbLoginPending(false)
              void refreshMb()
              return
            }
            if (!data.active && data.ok === false) {
              setMbLoginPending(false)
              if (data.note) setError(data.note)
            }
          } catch {
            /* 下一轮再试 */
          }
        }
        const first = setTimeout(check, 1_500)
        const timer = setInterval(check, 2_000)
        return () => {
          alive = false
          clearTimeout(first)
          clearInterval(timer)
        }
      }, [mbLoginPending, refreshMb])

      React.useEffect(() => {
        let alive = true
        fetch(`${PREFIX}/config`, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (!alive) return
            applyState(data)
            // 打开设置页时先落在正在用的那家 TAB 上
            setTab(data && data.vendor === VENDOR_MB ? VENDOR_MB : VENDOR_BREEZE)
          })
          .catch((err) => {
            if (!alive) return
            setError(`读取设置失败：${errText(err)}`)
          })
        return () => {
          alive = false
        }
      }, [applyState])

      React.useEffect(() => {
        const timer = setTimeout(() => {
          void refreshCredits(false)
          void refreshMb()
        }, 800)
        return () => clearTimeout(timer)
      }, [refreshCredits, refreshMb])

      // 所有自动保存都串成一条链，保证同一字段快速连续改动时按顺序落盘，不被乱序响应覆盖。
      function chainSave(task) {
        const run = saveChainRef.current.then(task, task)
        saveChainRef.current = run.catch(() => {})
        return run
      }

      async function flushSave() {
        if (autoTimerRef.current) {
          clearTimeout(autoTimerRef.current)
          autoTimerRef.current = null
        }
        const patch = pendingRef.current
        pendingRef.current = {}
        if (!patch || Object.keys(patch).length === 0) return
        setError('')
        try {
          await chainSave(() => postConfig(patch, { apply: false }))
          setStatus('已自动保存')
        } catch (err) {
          setError(`自动保存失败：${errText(err)}`)
        }
      }

      // 普通字段：改完稍等一下再提交，途中连续改动会合并成一次请求；失焦时立刻落盘。
      function scheduleSave(patch, delay = 400) {
        pendingRef.current = { ...pendingRef.current, ...patch }
        if (autoTimerRef.current) clearTimeout(autoTimerRef.current)
        autoTimerRef.current = setTimeout(() => {
          autoTimerRef.current = null
          void flushSave()
        }, delay)
      }

      // 开关 / 时间 / 下拉这类离散改动：立即保存，不等防抖。
      function saveNow(patch) {
        pendingRef.current = { ...pendingRef.current, ...patch }
        void flushSave()
      }

      async function saveSecret(timerRef, patch, onDone) {
        if (timerRef.current) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
        setError('')
        try {
          const data = await chainSave(() => postConfig(patch, { apply: false }))
          onDone(data)
          setStatus('已自动保存')
        } catch (err) {
          setError(`自动保存失败：${errText(err)}`)
        }
      }

      function queueSecret(timerRef, value, run, delay = 800) {
        if (timerRef.current) clearTimeout(timerRef.current)
        const text = value.trim()
        if (!text) {
          timerRef.current = null
          return
        }
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          void run(text)
        }, delay)
      }

      function submitKey(text) {
        return saveSecret(keyTimerRef, { apiKey: text }, (data) => {
          if (data && data.key) setKeyState(data.key)
          setKeyInput((current) => (current.trim() === text ? '' : current))
        })
      }

      function onKeyInputChange(value) {
        setKeyInput(value)
        queueSecret(keyTimerRef, value, submitKey)
      }

      function flushKeyInput() {
        const text = keyInput.trim()
        if (text) void submitKey(text)
      }

      function submitMbKey(text) {
        return saveSecret(mbKeyTimerRef, { mbApiKey: text }, (data) => {
          if (data && data.mbKey) setMbKeyState(data.mbKey)
          setMbKeyInput((current) => (current.trim() === text ? '' : current))
        })
      }

      function onMbKeyInputChange(value) {
        setMbKeyInput(value)
        queueSecret(mbKeyTimerRef, value, submitMbKey)
      }

      function flushMbKeyInput() {
        const text = mbKeyInput.trim()
        if (text) void submitMbKey(text)
      }

      function submitCookie(text) {
        return saveSecret(cookieTimerRef, { siteCookie: text }, (data) => {
          if (data && data.siteCookie) setSiteCookieState(data.siteCookie)
          setSiteCookieInput((current) => (current.trim() === text ? '' : current))
        })
      }

      function onCookieInputChange(value) {
        setSiteCookieInput(value)
        queueSecret(cookieTimerRef, value, submitCookie)
      }

      function flushCookieInput() {
        const text = siteCookieInput.trim()
        if (text) void submitCookie(text)
      }

      React.useEffect(
        () => () => {
          for (const ref of [autoTimerRef, keyTimerRef, cookieTimerRef, mbKeyTimerRef]) {
            if (ref.current) clearTimeout(ref.current)
          }
        },
        [],
      )

      // 只改一小块配置（清 Key、切厂家这种）：统一走这里，失败只落红字，不炸整块设置页
      async function runPatch(patch, okText, failText) {
        setBusy(true)
        setError('')
        setStatus('')
        try {
          await postConfig(patch)
          if (okText) setStatus(okText)
          return true
        } catch (err) {
          setError(`${failText || '操作失败'}：${errText(err)}`)
          return false
        } finally {
          setBusy(false)
        }
      }

      async function chooseVendor(next) {
        if (next === vendor || busy) return
        const previous = vendor
        setVendor(next)
        setError('')
        setStatus('')
        setBusy(true)
        try {
          await postConfig({ vendor: next })
          setStatus(`播报已改用${next === VENDOR_MB ? '面壁' : 'Breeze'}`)
        } catch (err) {
          setVendor(previous)
          setError(`切换失败：${errText(err)}`)
        } finally {
          setBusy(false)
        }
      }

      async function preview() {
        setTrying(true)
        setError('')
        try {
          // host 的 /preview 按配置里的厂家合成，所以先把厂家对齐到当前 TAB
          if (vendor !== tab) await postConfig({ vendor: tab })
          const response = await fetch(`${PREFIX}/preview`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text: '语音播报试听，一二三四五。',
              instructions: (tab === VENDOR_MB ? mbInstructions : instructions).trim(),
            }),
          })
          if (!response.ok) {
            const data = await response.json().catch(() => ({}))
            throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          }
          const blob = await response.blob()
          const url = URL.createObjectURL(blob)
          try {
            await playBlob(url)
          } finally {
            URL.revokeObjectURL(url)
          }
        } catch (err) {
          setError(`试听失败：${errText(err)}`)
        } finally {
          setTrying(false)
        }
      }

      async function checkInNow() {
        setChecking(true)
        setStatus('')
        setError('')
        try {
          const response = await fetch(`${PREFIX}/credits`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({}),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          if (data.state) {
            setCreditState((prev) => ({ ...prev, state: data.state, lastCheckInDate: data.date || prev.lastCheckInDate }))
          }
          if (data.ok) setStatus(data.note || '签到完成')
          else setError(data.reason || data.note || '签到没成功')
          await refreshCredits(true)
        } catch (err) {
          setError(`签到失败：${errText(err)}`)
        } finally {
          setChecking(false)
        }
      }

      async function checkInMbNow() {
        setMbChecking(true)
        setStatus('')
        setError('')
        try {
          const response = await fetch(`${PREFIX}/mb`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          if (data.ok) setStatus(data.note || '面壁签到完成')
          else setError(data.note || data.reason || '签到没成功')
          await refreshMb()
        } catch (err) {
          setError(`签到失败：${errText(err)}`)
        } finally {
          setMbChecking(false)
        }
      }

      async function pasteCookie() {
        try {
          const text = await navigator.clipboard.readText()
          if (text && text.trim()) {
            const value = text.trim()
            setSiteCookieInput(value)
            await submitCookie(value)
          } else setError('剪贴板是空的')
        } catch (err) {
          setError(`读剪贴板失败：${errText(err)}（可以手动粘贴）`)
        }
      }

      async function onPickFile(event) {
        const target = event && event.target
        const file = target && target.files ? target.files[0] : null
        if (target) target.value = ''
        if (!file) return
        setRefBusy(true)
        setRefNote('')
        setError('')
        setStatus('')
        try {
          const built = await buildRefAudio(file)
          const response = await fetch(`${PREFIX}/ref`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: file.name, sec: built.sec, wavBase64: built.base64 }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          if (data && data.mbRef) setMbRef(data.mbRef)
          setStatus(`参考音色已更新：${file.name} · ${built.sec} 秒`)
          await refreshConfig()
        } catch (err) {
          setRefNote(errText(err))
        } finally {
          setRefBusy(false)
        }
      }

      async function playRef() {
        setRefPlaying(true)
        setRefNote('')
        try {
          await playOnce(`${PREFIX}/ref?t=${Date.now()}`)
        } catch (err) {
          setRefNote(`试听失败：${errText(err)}`)
        } finally {
          setRefPlaying(false)
        }
      }

      async function clearRef() {
        setRefBusy(true)
        setRefNote('')
        setError('')
        setStatus('')
        try {
          const response = await fetch(`${PREFIX}/ref`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ clear: true }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data && data.error ? data.error : `HTTP ${response.status}`)
          setMbRef(data && data.mbRef ? data.mbRef : { configured: false })
          setStatus('参考音色已删除')
        } catch (err) {
          setRefNote(`删除失败：${errText(err)}`)
        } finally {
          setRefBusy(false)
        }
      }

      const readyBreeze = Boolean(keyState.configured)
      const mbMissing = []
      if (!mbKeyState.configured) mbMissing.push('API Key')
      if (!mbRef.configured) mbMissing.push('参考音色')
      const readyMb = mbMissing.length === 0
      const activeReady = vendor === VENDOR_MB ? readyMb : readyBreeze
      const activeReadyText = activeReady
        ? '已就绪'
        : vendor === VENDOR_MB
          ? `未就绪 · 缺${mbMissing.join('、')}`
          : '未就绪 · 缺 API Key'

      const vendorButton = (value, label) =>
        h(
          'button',
          {
            type: 'button',
            key: value,
            style:
              vendor === value
                ? {
                    ...css.button,
                    fontWeight: 600,
                    background: 'rgba(127,127,127,0.20)',
                    borderColor: 'rgba(127,127,127,0.55)',
                  }
                : css.button,
            disabled: busy,
            'aria-pressed': vendor === value,
            onClick: () => {
              void chooseVendor(value)
            },
          },
          label,
        )

      const tabButton = (value, label) =>
        h(
          'button',
          {
            type: 'button',
            key: value,
            role: 'tab',
            'aria-selected': tab === value,
            style: tab === value ? { ...css.tab, ...css.tabOn } : css.tab,
            onClick: () => setTab(value),
          },
          label,
        )

      const tokenBadge = () => {
        if (!mbTokenState || !mbTokenState.configured) return h('span', { style: css.pill }, '未登录')
        const raw = mbTokenState.hoursLeft
        const hours = raw == null ? NaN : Number(raw)
        if (!Number.isFinite(hours)) {
          return h('span', { style: css.pill }, mbTokenState.expiresAt ? `到 ${mbTokenState.expiresAt}` : '已登录')
        }
        if (hours <= 0) {
          return h(
            'span',
            { style: { ...css.pill, color: '#d9534f', background: 'rgba(217,83,79,0.14)' } },
            '已过期，重新登录',
          )
        }
        return h(
          'span',
          { style: hours < 12 ? { ...css.pill, ...css.pillWarn } : { ...css.pill, ...css.pillOk } },
          `剩 ${hours.toFixed(1)} 小时`,
        )
      }

      const panelBreeze = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '16px' }, role: 'tabpanel' },
        siteCookieState.configured
          ? h(
              'div',
              { style: css.hero },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
                h('div', { style: css.heroNumber }, credits && credits.balance != null ? String(credits.balance) : '—'),
                h('div', { style: css.heroUnit }, '积分'),
              ),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px', alignItems: 'flex-end' } },
                h(
                  'div',
                  { style: css.heroMeta },
                  credits
                    ? credits.claimedToday
                      ? '今天已签到'
                      : credits.claimAvailable
                        ? `今天可领 ${credits.claimAmount == null ? '' : credits.claimAmount}`
                        : '今天还没签到'
                    : creditsNote || '读取中…',
                ),
                credits && credits.consumedTotal != null
                  ? h('div', { style: css.heroMeta }, `累计领 ${credits.grantedTotal} · 已用 ${credits.consumedTotal}`)
                  : null,
              ),
            )
          : null,
        h(
          'div',
          { style: css.col },
          h('div', { style: css.title }, '音色 ID'),
          h('input', {
            type: 'text',
            style: css.input,
            value: voiceId,
            onChange: (event) => {
              const value = event.target.value
              setVoiceId(value)
              scheduleSave({ voiceId: value })
            },
            onBlur: () => void flushSave(),
            placeholder: DEFAULT_VOICE_ID,
            spellCheck: false,
          }),
          h(
            'p',
            { style: css.hint },
            '默认是 ',
            h('code', null, DEFAULT_VOICE_ID),
            '。想换音色可以到 ',
            h('a', { href: voiceLink, target: '_blank', rel: 'noreferrer', style: css.link }, 'breezeblue.ai 音色库'),
            ' 复制音色 ID 粘进来。',
          ),
        ),
        h(
          'div',
          { style: css.col },
          h('div', { style: css.title }, '模型'),
          h('input', {
            type: 'text',
            style: css.input,
            value: modelId,
            onChange: (event) => {
              const value = event.target.value
              setModelId(value)
              scheduleSave({ modelId: value })
            },
            onBlur: () => void flushSave(),
            placeholder: DEFAULT_MODEL_ID,
            spellCheck: false,
          }),
          h('p', { style: css.hint }, '默认 ', h('code', null, DEFAULT_MODEL_ID), '，一般不用改。'),
        ),
        h(
          'div',
          { style: css.col },
          h('div', { style: css.title }, '说话语气'),
          h('textarea', {
            style: { ...css.input, minHeight: '62px', resize: 'vertical', lineHeight: '1.5' },
            value: instructions,
            onChange: (event) => {
              const value = event.target.value
              setInstructions(value)
              scheduleSave({ instructions: value })
            },
            onBlur: () => void flushSave(),
            placeholder: '例：语气轻快、俏皮，像跟熟人随口聊天，句子短。',
            spellCheck: false,
          }),
          h(
            'p',
            { style: css.hint },
            '这是发给 Breeze 的表演指令（instructions），写情景、意图和情绪强度最有效，用中文写；留空则不加指令。',
          ),
        ),
        h(
          'div',
          { style: css.row },
          h(
            'div',
            { style: css.col },
            h('div', { style: css.title }, '语速'),
            h('p', { style: css.hint }, '0.5–2.0，1 是原速；口播提示感强一点可以用 1.1 左右。'),
          ),
          h('input', {
            type: 'number',
            min: 0.5,
            max: 2,
            step: 0.05,
            style: { ...css.input, minWidth: '88px', width: '88px' },
            value: speed,
            onChange: (event) => {
              const value = event.target.value
              setSpeed(value)
              const n = Number(value)
              if (value !== '' && Number.isFinite(n) && n >= 0.5 && n <= 2) scheduleSave({ speed: n })
            },
            onBlur: () => void flushSave(),
            'aria-label': '语速',
          }),
        ),
        h(
          'div',
          { style: css.row },
          h(
            'div',
            { style: css.col },
            h('div', { style: css.title }, '音量'),
            h('p', { style: css.hint }, '0.01–2.0，1 是原始音量；这是信号级倍数，太大可能削顶。'),
          ),
          h('input', {
            type: 'number',
            min: 0.01,
            max: 2,
            step: 0.05,
            style: { ...css.input, minWidth: '88px', width: '88px' },
            value: volume,
            onChange: (event) => {
              const value = event.target.value
              setVolume(value)
              const n = Number(value)
              if (value !== '' && Number.isFinite(n) && n >= 0.01 && n <= 2) scheduleSave({ volume: n })
            },
            onBlur: () => void flushSave(),
            'aria-label': '音量',
          }),
        ),
        h('hr', { style: css.divider }),
        h(
          'div',
          { style: css.col },
          h('div', { style: css.title }, 'API KEY'),
          h('input', {
            type: 'password',
            style: css.input,
            value: keyInput,
            onChange: (event) => onKeyInputChange(event.target.value),
            onBlur: () => flushKeyInput(),
            placeholder: keyState.configured ? `已保存 ${keyState.masked}（留空则不改）` : '粘贴 Breeze API Key',
            spellCheck: false,
            autoComplete: 'off',
          }),
          h(
            'p',
            { style: css.hint },
            'KEY 存在 DSH 的凭据库里，不会写进配置或日志。还没有 KEY？',
            h('a', { href: voiceLink, target: '_blank', rel: 'noreferrer', style: css.link }, '点击获取 API'),
            keyState.configured
              ? h(
                  'span',
                  null,
                  ' · ',
                  h(
                    'a',
                    {
                      href: '#',
                      style: css.link,
                      onClick: (event) => {
                        event.preventDefault()
                        if (!busy) void runPatch({ clearKey: true }, 'KEY 已清除', '操作失败')
                      },
                    },
                    '清除已保存的 KEY',
                  ),
                )
              : null,
          ),
        ),
        h(
          'div',
          { style: css.card },
          h(
            'div',
            { style: css.row },
            h('div', { style: css.title }, '每日签到领积分'),
            creditsNote ? h('span', { style: css.bad }, creditsNote) : null,
          ),
          h(
            'p',
            { style: css.hint },
            '每天到点自动去 breezeblue.ai 点一次签到（默认 08:01，站点早八点开放）。软件整天开着也会准时签，过了点才打开会立刻补签一次。签到接口只认网站登录态 Cookie，不认 API KEY，所以要单独填一次 Cookie（大约能用一两个月，过期了这里会提示）。',
          ),
          h(
            'div',
            { style: css.row },
            h(
              'div',
              { style: css.col },
              h('div', { style: css.title }, '每天定时自动签到'),
              h('p', { style: css.hint }, `上次处理：${creditState.lastCheckInDate || '还没签过'}`),
            ),
            h('input', {
              type: 'checkbox',
              style: css.check,
              checked: autoCheckIn,
              onChange: (event) => {
                const checked = Boolean(event.target.checked)
                setAutoCheckIn(checked)
                saveNow({ autoCheckIn: checked })
              },
              'aria-label': '每天定时自动签到',
            }),
          ),
          h(
            'div',
            { style: css.row },
            h(
              'div',
              { style: css.col },
              h('div', { style: css.title }, '每天几点签到'),
              h(
                'p',
                { style: css.hint },
                '服务端按分钟对表：到点签一次，电脑休眠醒来后也会立刻补上；失败 15 分钟内不重复打接口。',
              ),
            ),
            h('input', {
              type: 'time',
              style: { ...css.input, minWidth: 0, width: '110px', opacity: autoCheckIn ? 1 : 0.5 },
              value: checkInAt,
              disabled: !autoCheckIn,
              onChange: (event) => {
                const value = event.target.value || '08:01'
                setCheckInAt(value)
                saveNow({ checkInAt: value })
              },
              'aria-label': '每天自动签到的时刻',
            }),
          ),
          h(
            'div',
            { style: css.col },
            h('div', { style: css.title }, '站点 Cookie'),
            h('textarea', {
              style: { ...css.input, minHeight: '54px', resize: 'vertical', fontFamily: 'monospace', fontSize: '12px' },
              value: siteCookieInput,
              onChange: (event) => onCookieInputChange(event.target.value),
              onBlur: () => flushCookieInput(),
              placeholder: siteCookieState.configured
                ? '已保存 Cookie（重新粘贴会覆盖）'
                : '粘贴整段 Cookie：name=value; name2=value2',
              spellCheck: false,
            }),
            h(
              'p',
              { style: css.hint },
              '获取方式：浏览器登录 breezeblue.ai → F12 → Network → 随便点一个 /api 请求 → Request Headers 里复制整行 Cookie。',
              h('a', { href: voiceLink, target: '_blank', rel: 'noreferrer', style: css.link }, '  先去登录站点'),
            ),
          ),
          h(
            'div',
            { style: { ...css.row, justifyContent: 'flex-start', gap: '10px', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: css.button, disabled: busy, onClick: () => void pasteCookie() }, '从剪贴板读取'),
            h(
              'button',
              { type: 'button', style: css.button, disabled: busy || checking, onClick: () => void checkInNow() },
              checking ? '签到中…' : '立即签到',
            ),
            siteCookieState.configured
              ? h(
                  'button',
                  {
                    type: 'button',
                    style: css.button,
                    disabled: busy,
                    onClick: () => void runPatch({ clearSiteCookie: true }, '站点 Cookie 已清除', '操作失败'),
                  },
                  '清除 Cookie',
                )
              : null,
          ),
          creditState.state
            ? h(
                'p',
                { style: creditState.state.ok ? css.ok : css.bad },
                `${creditState.state.ok ? '✅' : '⚠️'} ${creditState.state.note || ''}`,
              )
            : null,
        ),
      )

      const panelMb = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '16px' }, role: 'tabpanel' },
        h(
          'div',
          { style: css.hero },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
            h('div', { style: css.heroNumber }, mbInfo && mbInfo.balance != null ? String(mbInfo.balance) : '—'),
            h('div', { style: css.heroUnit }, '元余额'),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px', alignItems: 'flex-end' } },
            h(
              'div',
              { style: css.heroMeta },
              mbInfo
                ? mbInfo.claimedToday
                  ? `今天已签到${mbInfo.checkinPoints ? ` · 得 ${mbInfo.checkinPoints} 点` : ''}`
                  : '今天还没签到'
                : '读取中…',
            ),
            mbInfo && (mbInfo.todaySpend != null || mbInfo.monthSpend != null)
              ? h(
                  'div',
                  { style: css.heroMeta },
                  `今日消耗 ${mbInfo.todaySpend == null ? '—' : mbInfo.todaySpend} · 本月 ${
                    mbInfo.monthSpend == null ? '—' : mbInfo.monthSpend
                  }`,
                )
              : null,
            mbInfo && mbInfo.note ? h('div', { style: css.heroMeta }, mbInfo.note) : null,
          ),
        ),
        h(
          'div',
          { style: css.col },
          h(
            'div',
            { style: css.row },
            h('div', { style: css.title }, 'API Key'),
            h(
              'span',
              { style: mbKeyState.configured ? { ...css.pill, ...css.pillOk } : css.pill },
              mbKeyState.configured ? `已保存 ${mbKeyState.masked}` : '未填写',
            ),
          ),
          h('input', {
            type: 'password',
            style: css.input,
            value: mbKeyInput,
            onChange: (event) => onMbKeyInputChange(event.target.value),
            onBlur: () => flushMbKeyInput(),
            placeholder: mbKeyState.configured ? '已保存（留空则不改）' : '粘贴面壁 API Key',
            spellCheck: false,
            autoComplete: 'off',
          }),
          h(
            'p',
            { style: css.hint },
            '合成语音用，存在 DSH 凭据库里，不写配置、不进日志。还没有？',
            h('a', { href: mbKeyLink, target: '_blank', rel: 'noreferrer', style: css.link }, '去面壁控制台拿一个'),
            mbKeyState.configured
              ? h(
                  'span',
                  null,
                  ' · ',
                  h(
                    'a',
                    {
                      href: '#',
                      style: css.link,
                      onClick: (event) => {
                        event.preventDefault()
                        if (!busy) void runPatch({ clearMbKey: true }, '面壁 Key 已清除', '操作失败')
                      },
                    },
                    '清除已保存的 Key',
                  ),
                )
              : null,
          ),
        ),
        h(
          'div',
          { style: css.col },
          h('div', { style: css.title }, '模型'),
          h('input', {
            type: 'text',
            style: css.input,
            value: mbModel,
            onChange: (event) => {
              const value = event.target.value
              setMbModel(value)
              scheduleSave({ mbModel: value })
            },
            onBlur: () => void flushSave(),
            placeholder: DEFAULT_MB_MODEL,
            spellCheck: false,
          }),
          h('p', { style: css.hint }, '默认 ', h('code', null, DEFAULT_MB_MODEL), '（带音色克隆的那一档），一般不用改。'),
        ),
        h(
          'div',
          { style: css.col },
          h('div', { style: css.title }, '说话语气'),
          h('textarea', {
            style: { ...css.input, minHeight: '62px', resize: 'vertical', lineHeight: '1.5' },
            value: mbInstructions,
            onChange: (event) => {
              const value = event.target.value
              setMbInstructions(value)
              scheduleSave({ mbInstructions: value })
            },
            onBlur: () => void flushSave(),
            placeholder: '例：语气轻快、俏皮，像跟熟人随口聊天，句子短。',
            spellCheck: false,
          }),
          h('p', { style: css.hint }, '面壁这边单独存一份，和 Breeze 的语气互不影响；留空则不加指令。'),
        ),
        h(
          'div',
          { style: css.col },
          h('div', { style: css.title }, '端点'),
          h('input', {
            type: 'text',
            style: css.input,
            value: mbBase,
            onChange: (event) => {
              const value = event.target.value
              setMbBase(value)
              scheduleSave({ mbBase: value })
            },
            onBlur: () => void flushSave(),
            placeholder: DEFAULT_MB_BASE,
            spellCheck: false,
          }),
          h('p', { style: css.small }, `高级项，一般不用动。默认 ${DEFAULT_MB_BASE}。`),
        ),
        h('hr', { style: css.divider }),
        h(
          'div',
          { style: css.card },
          h(
            'div',
            { style: css.row },
            h(
              'div',
              { style: css.col },
              h('div', { style: css.title }, '参考音色（音色克隆）'),
              h(
                'p',
                { style: css.hint },
                mbRef && mbRef.configured
                  ? `现在用的是 ${mbRef.name || '未命名'} · ${mbRef.sec == null ? '?' : mbRef.sec} 秒`
                  : '还没上传。传一小段 10–30 秒、干净的说话录音，面壁按这个音色念。',
              ),
            ),
            h(
              'span',
              { style: mbRef && mbRef.configured ? { ...css.pill, ...css.pillOk } : css.pill },
              mbRef && mbRef.configured ? '已配置' : '未配置',
            ),
          ),
          h(
            'div',
            { style: { ...css.row, justifyContent: 'flex-start', gap: '10px', flexWrap: 'wrap' } },
            h('input', {
              ref: fileRef,
              type: 'file',
              accept: 'audio/*',
              style: { display: 'none' },
              onChange: onPickFile,
            }),
            h(
              'button',
              {
                type: 'button',
                style: css.button,
                disabled: refBusy,
                onClick: () => {
                  if (fileRef.current) fileRef.current.click()
                },
              },
              refBusy ? '处理中…' : mbRef && mbRef.configured ? '换一段' : '上传音频',
            ),
            mbRef && mbRef.configured
              ? h(
                  'button',
                  { type: 'button', style: css.button, disabled: refBusy || refPlaying, onClick: () => void playRef() },
                  refPlaying ? '播放中…' : '试听',
                )
              : null,
            mbRef && mbRef.configured
              ? h('button', { type: 'button', style: css.button, disabled: refBusy, onClick: () => void clearRef() }, '删除')
              : null,
          ),
          h(
            'p',
            { style: css.small },
            '上传前会在浏览器里转成 24kHz 单声道 wav（只截前 30 秒），原文件不会上传，也不落盘。',
          ),
          refNote ? h('div', { style: css.bad }, refNote) : null,
        ),
        h(
          'div',
          { style: css.col },
          h('div', { style: css.row }, h('div', { style: css.title }, '登录'), tokenBadge()),
          h(
            'div',
            { style: { ...css.row, justifyContent: 'flex-start', gap: '10px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                style: css.button,
                disabled: busy || mbLoginPending,
                onClick: () => void startMbLogin(),
              },
              mbLoginPending ? '等待浏览器登录…' : '点击登录',
            ),
            mbTokenState.configured
              ? h(
                  'span',
                  null,
                  h(
                    'a',
                    {
                      href: '#',
                      style: css.link,
                      onClick: (event) => {
                        event.preventDefault()
                        if (!busy) void runPatch({ clearMbToken: true }, '面壁登录已退出', '操作失败')
                      },
                    },
                    '退出登录',
                  ),
                )
              : null,
          ),
        ),
        h(
          'div',
          { style: css.card },
          h(
            'div',
            { style: css.row },
            h('div', { style: css.title }, '每日签到'),
            h(
              'span',
              { style: mbInfo && mbInfo.claimedToday ? { ...css.pill, ...css.pillOk } : css.pill },
              mbInfo
                ? mbInfo.claimedToday
                  ? `今日已签${mbInfo.rewardDate ? ` · ${mbInfo.rewardDate}` : ''}`
                  : '今日未签'
                : '读取中…',
            ),
          ),
          h(
            'p',
            { style: css.hint },
            '面壁控制台每天能领一次积分，靠登录 token 签到。到点自动签，过点补签；余额和消耗是签到接口顺带读回来的。',
          ),
          h(
            'div',
            { style: css.row },
            h(
              'div',
              { style: css.col },
              h('div', { style: css.title }, '每天定时自动签到'),
              h('p', { style: css.hint }, `上次处理：${mbLastCheckInDate || '还没签过'}`),
            ),
            h('input', {
              type: 'checkbox',
              style: css.check,
              checked: mbAutoCheckIn,
              onChange: (event) => {
                const checked = Boolean(event.target.checked)
                setMbAutoCheckIn(checked)
                saveNow({ mbAutoCheckIn: checked })
              },
              'aria-label': '面壁每天定时自动签到',
            }),
          ),
          h(
            'div',
            { style: css.row },
            h(
              'div',
              { style: css.col },
              h('div', { style: css.title }, '每天几点签到'),
              h('p', { style: css.hint }, '服务端按分钟对表，到点签一次；失败短时间内不重复打接口。'),
            ),
            h('input', {
              type: 'time',
              style: { ...css.input, minWidth: 0, width: '110px', opacity: mbAutoCheckIn ? 1 : 0.5 },
              value: mbCheckInAt,
              disabled: !mbAutoCheckIn,
              onChange: (event) => {
                const value = event.target.value || '00:01'
                setMbCheckInAt(value)
                saveNow({ mbCheckInAt: value })
              },
              'aria-label': '面壁每天自动签到的时刻',
            }),
          ),
          h(
            'div',
            { style: { ...css.row, justifyContent: 'flex-start', gap: '10px', flexWrap: 'wrap' } },
            h(
              'button',
              { type: 'button', style: css.button, disabled: busy || mbChecking, onClick: () => void checkInMbNow() },
              mbChecking ? '签到中…' : '立即签到',
            ),
            h('button', { type: 'button', style: css.button, disabled: busy || mbChecking, onClick: () => void refreshMb() }, '刷新余额'),
          ),
          mbInfo && mbInfo.note ? h('p', { style: css.warn }, mbInfo.note) : null,
          h(
            'p',
            { style: css.hint },
            '还没有面壁账号？',
            h('a', { href: mbKeyLink, target: '_blank', rel: 'noreferrer', style: css.link }, '用这个链接注册'),
            '，控制台里能拿 API Key 和登录 token。',
          ),
        ),
      )

      return h(
        'div',
        { style: css.box },
        h(
          'div',
          { style: css.col },
          h('div', { style: css.title }, '回复语音播报'),
          h(
            'p',
            { style: css.hint },
            '每轮回复结束前，大肥鱼会把结论压成一句话交给语音念出来；音频只在内存里过一手，不落盘、播完即删。',
          ),
        ),
        h('hr', { style: css.divider }),
        h(
          'div',
          { style: css.row },
          h(
            'div',
            { style: css.col },
            h('div', { style: css.title }, '开启语音播报'),
            h('p', { style: css.hint }, '关掉之后连 voice_say 工具都不会出现，也不会发出任何请求。'),
          ),
          h('input', {
            type: 'checkbox',
            style: css.check,
            checked: enabled,
            onChange: (event) => {
              const checked = Boolean(event.target.checked)
              setEnabled(checked)
              saveNow({ enabled: checked })
            },
            'aria-label': '开启语音播报',
          }),
        ),
        h(
          'div',
          { style: css.row },
          h(
            'div',
            { style: css.col },
            h('div', { style: css.title }, '每轮总结字数（给大肥鱼看的要求）'),
            h(
              'p',
              { style: css.hint },
              '按每轮真正的结论写，不是寒暄。这是大肥鱼写作时的字数要求，不会拿去截断语音——超了照样整句播，只会在结果里提示它写短点。',
            ),
          ),
          h('input', {
            type: 'number',
            min: 1,
            max: 200,
            style: { ...css.input, minWidth: '88px', width: '88px' },
            value: maxChars,
            onChange: (event) => {
              const value = event.target.value
              setMaxChars(value)
              const n = Number(value)
              if (value !== '' && Number.isFinite(n) && n >= 1 && n <= 200) scheduleSave({ maxChars: Math.floor(n) })
            },
            onBlur: () => void flushSave(),
            'aria-label': '每轮最多字数',
          }),
        ),
        h(
          'div',
          { style: css.row },
          h(
            'div',
            { style: css.col },
            h('div', { style: css.title }, '允许音频标签'),
            h(
              'p',
              { style: css.hint },
              '开启后大肥鱼会在句子里加方括号标签，如 [轻笑]、[叹气]、[停顿]、[耳语]，由模型合成成笑声、叹息这类声音（只对 Breeze 生效）。',
            ),
          ),
          h('input', {
            type: 'checkbox',
            style: css.check,
            checked: audioTags,
            onChange: (event) => {
              const checked = Boolean(event.target.checked)
              setAudioTags(checked)
              saveNow({ audioTags: checked })
            },
            'aria-label': '允许音频标签',
          }),
        ),
        h('hr', { style: css.divider }),
        h(
          'div',
          { style: css.row },
          h(
            'div',
            { style: css.col },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h('div', { style: css.title }, '播报使用'),
              h('div', { style: { display: 'flex', gap: '6px' } }, vendorButton(VENDOR_BREEZE, 'Breeze'), vendorButton(VENDOR_MB, '面壁')),
            ),
            h('p', { style: css.hint }, '这句总结交给哪家念。两家的凭据可以都填着，点一下就切，改完立刻生效。'),
          ),
          h(
            'span',
            {
              style: activeReady
                ? { ...css.pill, ...css.pillOk }
                : { ...css.pill, ...css.pillWarn },
            },
            activeReadyText,
          ),
        ),
        h('div', { style: css.tabs, role: 'tablist' }, tabButton(VENDOR_BREEZE, 'Breeze'), tabButton(VENDOR_MB, '面壁')),
        tab === VENDOR_MB ? panelMb : panelBreeze,
        h('hr', { style: css.divider }),
        h(
          'div',
          { style: { ...css.row, justifyContent: 'flex-start', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
          h(
            'button',
            { type: 'button', style: css.button, disabled: trying, onClick: () => void preview() },
            trying ? '试听中…' : '试听一句',
          ),
          h(
            'span',
            { style: css.small },
            `改动会自动保存 · 试听按 ${tab === VENDOR_MB ? '面壁' : 'Breeze'} 合成，顺手把播报厂家切过去`,
          ),
        ),
        status ? h('div', { style: css.ok }, status) : null,
        error ? h('div', { style: css.bad }, error) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => startPlayer(ctx))
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-tts-voice',
              order: 60,
              label: '语音播报',
            },
            VoiceSettings,
          ),
        )
        ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: 'dsh-tts-voice',
              order: 60,
            },
            Icon,
          ),
        )
      },
    }
  },
})
