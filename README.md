# dsh-tts-voice

每轮回复结束前，让模型把结论压成一句话，交给 Breeze TTS 念出来（语音播报）。
只播放，不落盘：音频在内存里过一手，播完即 revoke，不留任何文件。

[English](#english) · [截图](#截图) · [设置](#设置)

## 功能

- **每轮收尾语音**：注册工具 `voice_say`，模型在最终回复前调用一次，把结论念出来。顺手当「这轮干完了」的语音提示。
- **两家厂家可切**（2026-12-04 加）：**Breeze**（按音色 ID 合成）｜**面壁 ModelBest**（VoxCPM2，按你上传的录音克隆音色）。设置页顶部一个开关决定播报用谁，另一家的配置留着不丢。
- **不落盘**：host 侧合成后的字节只经同源路由进浏览器内存 → `Audio` 播放 → `URL.revokeObjectURL`，磁盘上不出现音频文件。
- **音频标签**：文本里可以写中文方括号标签（`[轻笑] [叹气] [停顿] [耳语] [咂嘴] [哼歌] [冷笑] [闷哼] [咳嗽] [打哈欠]`），由模型直接合成笑声、叹气这类声音；英文场景用圆括号 `(sighs)`。
- **表演指令**：可选 `instructions` 参数写一句中文表演指令（情景 / 意图 / 情绪强度），配合语速、音量、guidance 一起用。
- **字数只是写作要求**：设置页的「每轮总结字数」是给模型看的写作约束，**不会截断语音** —— 超了照样整句播，工具结果里会提醒超了几字。
- **不做强制 steer**：没有「漏调就 steer 提醒」的兜底。`agent.steer()` 传裸字符串时，DSH 会原样塞进 `agent/inbox/spliced.inserted`，而该校验要求 message 对象 —— 写出的会话日志自己读不回来（`SessionFormatError`），整个会话直接打不开。所以只靠系统提示里的常驻规则约束模型，不在运行时强推。
- **KEY 不进配置**：API KEY 存 DSH 凭据库（`BREEZE_TTS_API_KEY`），不写配置文件、不进日志、不进浏览器。
- **顺手签到**：内置 Breeze 站点每日签到（详见下方「每日签到」）。

## 安装

```bash
git clone https://github.com/pandaman0759/dsh-tts-voice
```

然后在 DSH 里安装这个本地 bundle（二选一）：

- 设置 → 插件 → 从本地目录安装，选这个仓库目录；
- 或让 agent 执行 `plugin_manager` 的 `install_bundle`，`target` 填仓库绝对路径。

装好后：**设置 → 语音播报**，填 Breeze API Key（[点这里获取](https://breezeblue.ai/zh?code=7JXP7Y)），保持「开启语音播报」勾选。

## 截图

设置页（积分卡片 + 语音播报设置）：

![设置页](assets/screenshot-settings.png)

签到与 Cookie：

![签到](assets/screenshot-checkin.png)

## 设置

| 项 | 说明 |
| --- | --- |
| 开启语音播报 | 总开关。关闭后 `voice_say` 不注册，不产生任何请求 |
| 播报使用 | `Breeze` / `面壁`（ModelBest）。切换即时生效，另一家配置保留 |
| 每轮总结字数 | 默认 20。模型的写作要求，不截断语音 |
| 音色 ID（Breeze） | 默认 `voc_8yud7hz7c9q2`，可在 [音色库](https://breezeblue.ai/zh?code=7JXP7Y) 复制 |
| 说话语气 | `instructions`：写情景、意图、情绪强度最有效，中文写，留空则不加指令 |
| 语速 / 音量（Breeze） | 0.5–2.0 / 0.01–2.0；1 是原速、原音量 |
| 面壁 API Key | 合成用。到 [控制台](https://platform.modelbest.cn/console/login?ref=E63D6923) 建 Key，存凭据库 |
| 面壁 模型 / 端点 | 默认 `VoxCPM2` / `https://api.modelbest.cn` |
| 面壁 参考音色 | 上传一段录音（自动截前 30 秒 → 转 24k 单声道 16bit wav），面壁按它克隆。存 `<数据目录>/dsh-tts-voice/modelbest-ref.wav` |
| 面壁 登录 | 积分与签到用。设置页点「点击登录」：先扫本机浏览器里已有的登录态，没有就用 Edge / Chrome 的正常 profile 打开面壁控制台；登录后自动读取 `map_token` 存凭据库（不动你自己的浏览器窗口） |
| 允许音频标签 | 关掉后模型只会写纯文本 |
| API KEY | 存凭据库，不落配置 |

## 每日签到

Breeze 站点每天可以领积分，这个插件可以顺手自动领：

- 页面接口只认**网站登录 Cookie**，不认 API KEY（`/api/credits/summary` 带 Bearer 仍是 401），所以需要手动粘一次 Cookie；
- 获取方式：浏览器登录 breezeblue.ai → F12 → Network → 随便点一个 `/api` 请求 → 复制整行 Cookie；
- 设置页有「从剪贴板读取」按钮，粘一次能用一两个月，失效会在设置页红字提示；
- 每天**到点**自动签一次（默认 `08:01`，站点早八点开放），同一个签到日不重复；
  - 「签到日」以**北京时间 08:00** 为界（站点接口的 `nextResetAt` 是 UTC 00:00）：
    凌晨 0–8 点领的那次算前一天的额度，所以 08:01 之后不会再被误判成「今天签过了」；
  - 服务端每分钟对一次表：软件整天开着也会准时签；
  - 过了点才打开 DKH 会立刻补签一次；
  - 电脑休眠醒来、系统时间改动后，下一分钟就会补上；
  - 失败后 15 分钟内不重复打接口，免得站点没开放时刷屏；
- 签到时刻可以在设置页改（`每天几点签到`，`HH:mm` 格式），也可以直接改进「立即签到」按钮手动触发；
- 签到额度与小票（今日已领 / 可领多少）显示在设置页顶部大字卡片里。

### 面壁 ModelBest

- 控制台接口（`platform.modelbest.cn/api/...`）只认**登录态 JWT**：`Authorization: Bearer <map_token>`。
  普通 Cookie（`_frid` / `HWWAFSESID` 这类）和 API Key 都不行，实测一律返回 `10001 登录令牌缺失或无效`；
- **点击登录（用你自己的浏览器）**：设置页点「点击登录」→ 先扫本机浏览器（Edge / Chrome / 360 等
  Chromium 系、WebView2）的 `Local Storage`（LevelDB）：已经有有效的 `map_token` 就直接拿来用，
  连浏览器都不用开；没有 → 用 Edge / Chrome 的**正常 profile** 打开面壁控制台（走你自己浏览器里的登录态；
  不碰系统默认的 360se —— 它的数据目录扫不到）
  → 插件每秒扫各浏览器 Local Storage，读到新 `map_token` 自动存进凭据库（**不关**你的浏览器窗口，
  5 分钟没读到就停）；
- 有效期 **7 天**（JWT `exp - iat = 168 小时`），设置页会显示「剩 N 小时」，快过期/已过期标黄标红；
- **自动续期（从本机浏览器同步）**：服务端**没有 refresh 接口**（`/api/auth/refresh` 404），
  重新登录还要过图形验证码（`/api/auth/config` 的 `captcha_enabled: true`），所以没法静默重登。
  能自动的是：插件每次检查 token（每小时一次 + 启动时 + 余额读到失效时）
  会翻本机 Chromium 系浏览器 / WebView2 的 `Local Storage`（LevelDB）找 `platform.modelbest.cn` 的
  `map_token`，找到比当前更晚过期的新 token 就自动换进凭据库 —— 只要在本机浏览器里重新登录过控制台
  就会自动换新；浏览器里没有新 token 时，点「点击登录」走一遍受控登录即可；
- 换天时刻是**北京时间 00:00**（Breeze 是 08:00），所以默认 `00:01` 补签，两家的判定各算各的；
- 用到的三个接口：`GET /api/billing/account`（`data.balance` / `today_spend` / `month_spend`）、
  `GET /api/rewards`（`claimed_today` / `daily_checkin_points`）、
  `POST /api/rewards/daily-checkins`（无 body；已领过返回 `claimed:false`，不是错误）。

**两家都会签**：只要对应的凭证（Breeze 的 Cookie / 面壁 的 token）存在，就到点自动签，跟「播报用哪家」无关。

## 架构

- Host（`index.js`）：
  - 注册工具 `voice_say`（仅开关打开时）；
  - 内存队列 + `GET /api/dsh-tts-voice/next|audio|ack`：页面取文本、取音频字节、播完回执；
  - `GET|POST /api/dsh-tts-voice/config` 设置读写；`POST /preview` 试听；
  - `GET|POST /api/dsh-tts-voice/credits` 签到与积分余额（Breeze）；
  - `GET|POST /api/dsh-tts-voice/mb` 余额与签到（面壁）；
  - `GET|POST /api/dsh-tts-voice/ref` 参考音频上传 / 删除 / 回放（面壁克隆用）；
  - KEY 走 `credentials` 服务；配置走 `configEditor`。
- Client（`client.js`）：900ms 轮询队列 → 取音频 → `Audio` 播放 → revoke；设置页走 `settings.section` slot，顶部两个 TAB（Breeze / 面壁）。
- 合成请求（按 `vendor` 分流）：
  - Breeze：`POST https://api.breeze.blue/v1/text-to-speech/{voice_id}?output_format=mp3`，`xi-api-key` 头，body `{text, model_id, language_code, instructions?, voice_settings?}`；
  - 面壁：`POST {mbBase}/v1/audio/speech`，`Authorization: Bearer <key>`，body `{model, input, voice, response_format:'wav', ref_audio, instructions?}`，
    响应是 **SSE** 分片（`data:{"audio":"<base64>"}`），逐段解码拼字节；`[DONE]` 之后服务端不关连接，必须主动 break。

## 隐私

- 只有你写的那句总结会发给 Breeze 合成，其他任何内容都不会外传。
- 音频不落盘、不缓存到磁盘；队列只存文本，播完即删。
- API KEY 与站点 Cookie 存在 DSH 凭据库。

## License

MIT

---

## English

A DeepSeek Harness plugin that speaks a one-sentence summary of each finished turn.

- Registers a `voice_say` tool the model calls before its final message.
- Host-side synthesis via Breeze TTS; audio is streamed to the page, played from a blob URL, then revoked — never written to disk.
- Supports Chinese audio tags (`[轻笑] [叹气] [停顿] …`) and free-form Chinese `instructions` for delivery.
- The configured character budget is a writing hint for the model, never a truncation point.
- API key is stored in the harness credential store, not in config files.
- Also includes the site's daily credit check-in (cookie-based, one paste, then automatic once per day).

Install: clone the repo, then install this directory as a local bundle and open **Settings → 语音播报**.
