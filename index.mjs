/**
 * sound-notify —— DSH 宿主侧「工作完成提示音」（Windows + WSL 双平台）。
 *
 * 触发的三个口子（全部走 session/event 这条 emit 广播）：
 *   1. turn/end          主会话一轮结束 / 子代理收工（分开音色）
 *   2. approval/asked    有工具操作被提交给答案链等主人批准（写进会话日志的审计事件）
 *   3. tool/call         ask_user_question / exit_plan_mode 这类「在等你出手」的工具被调用
 *
 * 为什么不用 approval/request、user-questions/request 这两个 waterfall？
 *   浏览器侧答案链在给出答案时走 `outcome.kind === 'result'` 直接 resolve，
 *   **不再调用 next()**（见 dsh-api-remotes/lib/index.js 的 forwardWaterfall），
 *   于是排在它后面的监听器永远轮不到。而 session/event 是 emit 广播，与顺序无关。
 *
 * 发声：worker 线程里 `spawnSync` 播系统自带 WAV。
 *   为什么不用主线程异步 spawn？实测受限环境会把异步 spawn 的子进程静默丢弃
 *   （exit 0 但命令没执行），而 spawnSync 正常；放进 worker 后阻塞只在工作线程，
 *   主事件循环照常（实测 50ms 心跳最大间隔 61ms）。
 *   播放通道按平台自动选：
 *     win32                      → powershell.exe + Media.SoundPlayer
 *     linux + Windows interop    → WSL：直接调 Windows 的 powershell.exe（实测可靠，
 *                                  与 Windows 侧共用同一套音频栈；WSLg 的 paplay
 *                                  在本机实测 31ms 就返回，等于没播，故降为备选）
 *     其它                        → paplay / aplay / afplay
 *
 * 契约：官方 bundle 插件的宿主半（package.json 的 dsh.bundle.patch → cordis.patch.yml）。
 */

import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync, truncateSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { gzipSync } from 'node:zlib'

/** Cordis 插件名。 */
export const name = 'sound-notify'

/** 插件版本：只为了让日志能证明「运行中的是哪一版」。 */
export const VERSION = '0.10.0'

/** 浏览器快捷控制写的那节设置（宿主设置文档里的一节）。 */
export const SETTINGS_NAMESPACE = 'sound-notify'

/** 只监听宿主事件，不消费任何服务。 */
export const inject = []

/** Windows 自带音频目录。 */
const MEDIA = 'C:\\Windows\\Media\\'

/** 默认诊断日志（debug 打开时才写）。 */
const DEFAULT_LOG = join(tmpdir(), 'sound-notify.log')

/** 默认「在等你出手」的工具名单。 */
const DEFAULT_ATTENTION_TOOLS = Object.freeze(['ask_user_question', 'exit_plan_mode'])

/** 提示音音量的合法区间与步长（百分比；不是系统音量）。 */
export const VOLUME_MIN = 0
export const VOLUME_MAX = 100
export const VOLUME_STEP = 5

/**
 * 动态音量的固定策略：在安全上限内同时按峰值与 RMS 能量盖过背景——目标峰值至少 2 倍（≈ +6 dB），
 * 目标 RMS 至少为背景峰值的 0.6 倍，让短促、高波峰因数的系统音效不会被连续音乐埋没。
 * 绝不超过 PCM 安全上限；测量取一小段时间内的最大峰值以避开瞬时低谷。背景很响时可能仍盖不过。
 */
export const DYNAMIC_VOLUME = Object.freeze({
  marginFactor: 2,
  rmsFactor: 0.6,
  ceiling: 0.98,
  probeCount: 10,
  probeIntervalMs: 20,
})

/** `/sound-notify-test [slot]` 与配置页分项试听共用的白名单；留空仍然是主完成音。 */
export const MANUAL_TEST_SLOTS = Object.freeze({
  mainTurnEnd: '主完成提示音',
  subagentTurnEnd: '子代理完成提示音',
  turnFailure: '失败告警音',
  approval: '权限审批提示音',
  question: '选项 / 提问提示音',
})

/**
 * 把命令参数解析为可试听的提示音槽位。
 * @param rawInput - `/sound-notify-test` 后面的原始参数；空字符串 = 主完成音（兼容旧用法）。
 * @returns 白名单内的槽位名；未知或多余参数返回 null。
 */
export function resolveManualTestSlot(rawInput) {
  const input = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (input === '') return 'mainTurnEnd'
  const lower = input.toLowerCase()
  const key = Object.keys(MANUAL_TEST_SLOTS).find((name) => name.toLowerCase() === lower)
  return key === undefined ? null : key
}

/** WSL 里 Windows 盘的默认挂载点。 */
const DEFAULT_WSL_MOUNT = '/mnt/c'

/** WSL interop 的 Windows PowerShell 绝对路径（相对挂载点）。 */
const WINDOWS_POWERSHELL = 'Windows/System32/WindowsPowerShell/v1.0/powershell.exe'

/**
 * 组装默认值。
 * `on` 是 turn/end 的结束原因白名单（TurnEndReason.kind）；空数组表示不筛。
 * 成功与失败分成两档：`mainTurnEnd`/`subagentTurnEnd` 只管 `completed`（干完了），
 * `turnFailure` 接管 `error`/`blocked`/`max-tokens`（炸了）——耳朵上一听就分得开。
 * 永远不响的是 `aborted`（你自己按的停止）与 `interrupted`（崩溃后补写的收尾标记）。
 * 注意 wav 默认给的是 Windows 路径——WSL 下走 interop 时正好需要这个形式。
 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  volume: 100,
  dynamicVolume: true,
  minIntervalMs: 500,
  attentionMinIntervalMs: 150,
  debug: false,
  debugVerbose: false,
  logFile: DEFAULT_LOG,
  logMaxBytes: 512 * 1024,
  player: 'auto',
  wslMount: DEFAULT_WSL_MOUNT,
  mainTurnEnd: Object.freeze({
    enabled: true,
    wav: MEDIA + 'notify.wav',
    on: Object.freeze(['completed']),
  }),
  subagentTurnEnd: Object.freeze({
    enabled: true,
    wav: MEDIA + 'ding.wav',
    on: Object.freeze(['completed']),
  }),
  turnFailure: Object.freeze({
    enabled: true,
    wav: MEDIA + 'Windows Critical Stop.wav',
    on: Object.freeze(['error', 'blocked', 'max-tokens']),
    subagent: true,
  }),
  approval: Object.freeze({
    enabled: true,
    wav: MEDIA + 'Windows Balloon.wav',
  }),
  question: Object.freeze({
    enabled: true,
    wav: MEDIA + 'Windows Balloon.wav',
    tools: DEFAULT_ATTENTION_TOOLS,
  }),
  skipSubagentAttention: true,
})

/**
 * 认识的配置键；其余键会被 warn 一次，避免静默拼错。
 * `failure` / `attention` 不是入口配置键，而是 0.2.x 设置页那三个开关的名字
 * （见下面的 Config）——设置页会把它们作为 config 键送到这里，所以必须算合法，
 * 否则每次启动都会误报一次 unknown config key。
 */
const KNOWN_KEYS = Object.freeze([
  'enabled', 'volume', 'dynamicVolume', 'minIntervalMs', 'attentionMinIntervalMs', 'debug', 'debugVerbose',
  'logFile', 'logMaxBytes', 'player', 'wslMount', 'mainTurnEnd', 'subagentTurnEnd',
  'turnFailure', 'approval', 'question', 'skipSubagentAttention', 'failure', 'attention',
])

/** 只接受形态老实的绝对路径，防止配置里的字符串被拼进 PowerShell 命令。 */
const WINDOWS_WAV = /^[A-Za-z]:[\\/][^'"`;&|<>$(){}]*\.wav$/i
const POSIX_WAV = /^\/(?!\/)[^'"`;&|<>$(){}]*\.wav$/

const PLAYERS = Object.freeze(['paplay', 'aplay'])

/** 懒缓存：解析过的可执行文件与探测结果。 */
let cachedWindowsShell = null
let cachedInteropShell
let cachedPosixPlayer

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把音量夹到 0–100，并拒绝无法解释的输入。只返回数字，永不抛错。
 * @param value - 候选音量（百分比）。
 * @param fallback - 缺省/非法时使用的值。
 * @returns 合法音量。
 */
export function normalizeVolume(value, fallback = DEFAULTS.volume) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(VOLUME_MAX, Math.max(VOLUME_MIN, value))
}

/**
 * 动态音量脚本要读 WAV 的 PCM 样本量峰值；只对与幅度缩放相同的 PCM 格式启用。
 * 压缩 WAV 不强行套动态脚本：默认关闭动态回退原 SoundPlayer，volume<100 时仍由静态脚本明确拒绝。
 * @param wav - WAV 文件路径。
 * @returns 该文件是否能安全地做动态 PCM 增益。
 */
export function supportsDynamicVolume(wav) {
  let fd
  try {
    fd = openSync(wav, 'r')
    const header = Buffer.alloc(65536)
    const bytes = header.subarray(0, readSync(fd, header, 0, header.length, 0))
    if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return false
    let offset = 12
    let format = 0
    let bits = 0
    while (offset + 8 <= bytes.length) {
      const id = bytes.toString('ascii', offset, offset + 4)
      const size = bytes.readUInt32LE(offset + 4)
      if (id === 'fmt ') {
        if (size < 16 || offset + 24 > bytes.length) return false
        format = bytes.readUInt16LE(offset + 8)
        bits = bytes.readUInt16LE(offset + 22)
      } else if (id === 'data') {
        break
      }
      offset += 8 + size + (size % 2)
    }
    return (format === 1 && (bits === 8 || bits === 16 || bits === 24 || bits === 32)) || (format === 3 && bits === 32)
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

/**
 * 把用户配置与默认值合并，非法值一律保守回退，绝不抛错。
 * @param raw - cordis 条目传来的 config（可能为空/半个对象/错类型）。
 * @returns 完整且可信的配置。
 */
export function resolveConfig(raw) {
  const source = isRecord(raw) ? raw : {}
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
  const num = (value, fallback, min) => (Number.isFinite(value) ? Math.max(min, Number(value)) : fallback)
  const str = (value, fallback) => (typeof value === 'string' && value !== '' ? value : fallback)

  const turnSlot = (value, fallback) => {
    const entry = isRecord(value) ? value : {}
    return {
      enabled: bool(entry.enabled, fallback.enabled),
      wav: str(entry.wav, fallback.wav),
      on: Array.isArray(entry.on)
        ? entry.on.filter(item => typeof item === 'string')
        : [...fallback.on],
    }
  }
  const plainSlot = (value, fallback) => {
    const entry = isRecord(value) ? value : {}
    return { enabled: bool(entry.enabled, fallback.enabled), wav: str(entry.wav, fallback.wav) }
  }

  const question = plainSlot(source.question, DEFAULTS.question)
  question.tools = isRecord(source.question) && Array.isArray(source.question.tools)
    ? source.question.tools.filter(item => typeof item === 'string')
    : [...DEFAULT_ATTENTION_TOOLS]

  const failure = turnSlot(source.turnFailure, DEFAULTS.turnFailure)
  failure.subagent = isRecord(source.turnFailure)
    ? bool(source.turnFailure.subagent, DEFAULTS.turnFailure.subagent)
    : DEFAULTS.turnFailure.subagent

  return {
    enabled: bool(source.enabled, DEFAULTS.enabled),
    volume: normalizeVolume(source.volume, DEFAULTS.volume),
    dynamicVolume: bool(source.dynamicVolume, DEFAULTS.dynamicVolume),
    minIntervalMs: num(source.minIntervalMs, DEFAULTS.minIntervalMs, 0),
    attentionMinIntervalMs: num(source.attentionMinIntervalMs, DEFAULTS.attentionMinIntervalMs, 0),
    debug: bool(source.debug, DEFAULTS.debug),
    debugVerbose: bool(source.debugVerbose, DEFAULTS.debugVerbose),
    logFile: str(source.logFile, DEFAULTS.logFile),
    logMaxBytes: num(source.logMaxBytes, DEFAULTS.logMaxBytes, 1024),
    player: str(source.player, DEFAULTS.player),
    wslMount: str(source.wslMount, DEFAULTS.wslMount),
    mainTurnEnd: turnSlot(source.mainTurnEnd, DEFAULTS.mainTurnEnd),
    subagentTurnEnd: turnSlot(source.subagentTurnEnd, DEFAULTS.subagentTurnEnd),
    turnFailure: failure,
    approval: plainSlot(source.approval, DEFAULTS.approval),
    question,
    skipSubagentAttention: bool(source.skipSubagentAttention, DEFAULTS.skipSubagentAttention),
  }
}

/**
 * 找出配置里不认识的键（拼错时能报警，而不是静默用默认值）。
 * @param raw - 原始 config。
 * @returns 不认识的键名数组。
 */
export function unknownKeys(raw) {
  if (!isRecord(raw)) return []
  return Object.keys(raw).filter(key => !KNOWN_KEYS.includes(key))
}

/**
 * 这个会话是子代理/被委派的子会话吗？
 * @param session - session/event 事件带来的 Session 对象。
 * @returns true 表示子会话（用较轻的子代理音色）。
 */
export function isSubagentSession(session) {
  const header = session === null || session === undefined ? undefined : session.header
  if (!isRecord(header)) return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

/**
 * 造一个诊断日志器：debug 关闭时是彻底的 no-op。
 * 首次写入时按 logMaxBytes 截断一次，避免日志无限长。
 * @param config - resolveConfig 的产物。
 * @returns log(line) 函数。
 */
export function createLog(config) {
  let prepared = false
  return function log(line) {
    if (config.debug !== true) return
    try {
      if (!prepared) {
        prepared = true
        try {
          if (statSync(config.logFile).size > config.logMaxBytes) truncateSync(config.logFile, 0)
        } catch {
          // 文件不存在 = 第一次写，正常。
        }
      }
      appendFileSync(config.logFile, new Date().toISOString() + ' ' + line + '\n')
    } catch {
      // 记日志本身绝不允许影响任何东西。
    }
  }
}

/**
 * 加载 schemastery：设置命名空间必须用它的 schema 声明（宿主拿它校验与渲染）。
 *
 * 为什么要绕这一下：插件常被**软链**进 profile，而 Node 默认按**真实路径**解析 import——
 * 真实路径（插件的源码目录）下通常没有 node_modules，写死
 * `import '@deepseek-ai/schemastery'` 会在**加载期**抛错，而宿主的
 * `assertEntriesActivated` 会因此拒绝启动。所以改成运行时从 **dsh 安装目录**解析
 * （`createRequire(dsh 入口)` 会顺着 `<install>/node_modules` 找到它）。
 * 解析不到也只是「没有浏览器快捷控制」，插件本体照常工作。
 * @param binPath - dsh 的入口文件路径（默认取 process.argv[1]）。
 * @returns schemastery 的 z 命名空间，或 null。
 */
export function loadSchemastery(binPath = process.argv[1]) {
  if (typeof binPath !== 'string' || binPath === '') return null
  try {
    const loaded = createRequire(binPath)('@deepseek-ai/schemastery')
    const z = loaded === null || loaded === undefined ? undefined : (loaded.default ?? loaded)
    return z !== undefined && typeof z.object === 'function' ? z : null
  } catch {
    return null
  }
}

/**
 * 设置命名空间的 schema：一个 0–100 的音量旋钮 + 三项布尔（默认全开、音量 100）。
 * 0.1.x 的 `installSection` 用它（那边**没有** volatile 约定，保持原样）。
 * @param z - schemastery 命名空间。
 * @returns 该命名空间的 schema。
 */
export function settingsSchema(z) {
  return z.object({
    enabled: z.boolean().default(true).description('总开关：关掉后完全静音'),
    volume: z.number().default(DEFAULTS.volume).min(VOLUME_MIN).max(VOLUME_MAX).step(VOLUME_STEP)
      .description('提示音音量（0–100%，0 为静音，100 为原始音量；不改变系统音量）'),
    dynamicVolume: z.boolean().default(DEFAULTS.dynamicVolume)
      .description('动态音量：以基础音量为下限，根据正在播放的背景音自动提高提示音，不改系统音量'),
    failure: z.boolean().default(true).description('一轮失败（error/blocked/max-tokens）时响'),
    attention: z.boolean().default(true).description('等待你出手（审批/提问）时响'),
  })
}

/**
 * 0.2.x 的条目 Config：与 settingsSchema 同一套文案，但每个字段都带 `.volatile()`。
 *
 * **为什么必须 volatile**：dsh-settings 生成设置页表单时先过 `volatileForm(schema)`——
 * 它只收 `meta.volatile` 的字段（对象则只保留有 volatile 子字段的键），
 * 一个 volatile 字段都没有就直接返回 undefined，`describe()` 于是**整个条目跳过**：
 * 插件工作正常，但设置页里根本找不到这些开关（2026-10-16 实测踩到）。
 * 官方可编辑条目都遵循这条：`dsh-client-ui-theme` 7 处、`dsh-agent-default-model` 3 处。
 * @param z - schemastery 命名空间。
 * @returns 带 volatile 标记的 object schema。
 */
export function settingsConfig(z) {
  return z.object({
    enabled: z.boolean().default(true).description('总开关：关掉后完全静音').volatile(),
    volume: z.number().default(DEFAULTS.volume).min(VOLUME_MIN).max(VOLUME_MAX).step(VOLUME_STEP)
      .description('提示音音量（0–100%，0 为静音，100 为原始音量；不改变系统音量）').volatile(),
    dynamicVolume: z.boolean().default(DEFAULTS.dynamicVolume)
      .description('动态音量：以基础音量为下限，根据正在播放的背景音自动提高提示音，不改系统音量').volatile(),
    failure: z.boolean().default(true).description('一轮失败（error/blocked/max-tokens）时响').volatile(),
    attention: z.boolean().default(true).description('等待你出手（审批/提问）时响').volatile(),
  })
}

/**
 * 插件条目的 Config（0.2.x 的设置页靠它自动生成表单）。
 *
 * 加载失败即降级为 undefined：条目没有 Config 时宿主只是不生成设置表单，
 * 插件本体照常，绝不因为「解析不到 schemastery」而拖垮启动。
 * `@deepseek-ai/schemastery` 是随 dsh 一起装的包，但插件常被**软链**进 profile，
 * 而 Node 默认按**真实路径**解析 import——那条路径上没有 node_modules。
 * 所以失败时退回复用 loadSchemastery()：从 **dsh 安装目录**（进程入口）解析。
 * @returns schemastery 的 object schema，或 undefined。
 */
export const Config = await (async () => {
  try {
    const loaded = await import('@deepseek-ai/schemastery')
    const z = loaded?.default ?? loaded
    if (z !== undefined && typeof z.object === 'function') return settingsConfig(z)
  } catch {
    // 下面走降级路径。
  }
  const z = loadSchemastery()
  return z === null ? undefined : settingsConfig(z)
})()

/**
 * 把响应式配置还原成普通值。
 *
 * 0.2.x 把用户设置以**访问器**形式交给插件（`config.enabled.get()`），
 * 直接喂给 resolveConfig 会一路当成「不是布尔」而回落到默认值——
 * 于是设置页上关掉的开关根本不生效。这里递归还原一遍：
 * 自有可枚举键，值是带 `get()` 的对象就调用它，否则递归处理普通对象/数组。
 * 防环（WeakSet）、防 getter 抛错（保留原值），并且**任何情况下都不抛**。
 * @param value - 原始配置（可能是响应式访问器、普通值或半个对象）。
 * @returns 全部是普通值的等价结构。
 */
export function unwrapConfig(value) {
  try {
    const seen = new WeakSet()
    const walk = (node) => {
      if (node === null || typeof node !== 'object') return node
      if (seen.has(node)) return node
      seen.add(node)
      if (typeof node.get === 'function') {
        try {
          return node.get()
        } catch {
          return node
        }
      }
      if (Array.isArray(node)) return node.map(walk)
      const result = {}
      for (const key of Object.keys(node)) {
        try {
          result[key] = walk(node[key])
        } catch {
          // 读这一项就抛错：原样保留，不因为一个坏字段丢掉整份配置。
          result[key] = node[key]
        }
      }
      return result
    }
    return walk(value)
  } catch {
    return value
  }
}

/**
 * 从原始（0.2.x 的响应式）配置里实时读一个开关。
 * 有 `get()` 就是访问器，直接调用；读不到或读了抛错一律返回 undefined
 * （effectiveConfig 把 undefined 当「允许」，与旧语义一致）。
 * @param config - apply 收到的**原始** config。
 * @param key - 开关名（enabled / failure / attention）。
 * @returns 当前值，或 undefined。
 */
function readLive(config, key) {
  if (!isRecord(config)) return undefined
  let value
  try {
    value = config[key]
  } catch {
    return undefined
  }
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * 把「入口配置」与「浏览器快捷控制的设置层」叠加成最终生效配置。
 * 设置层只能是更严的约束：入口配置里关掉的，快捷控制打不开。
 * @param config - resolveConfig 的产物（入口配置）。
 * @param live - 设置层当前值（缺字段按「允许」处理）。
 * @returns 可交给发声器使用的配置。
 */
export function effectiveConfig(config, live) {
  const view = isRecord(live) ? live : {}
  const allowed = (value) => value !== false
  const volume = typeof view.volume === 'number' && Number.isFinite(view.volume)
    ? normalizeVolume(view.volume, config.volume)
    : config.volume
  const dynamicVolume = typeof view.dynamicVolume === 'boolean' ? view.dynamicVolume : config.dynamicVolume
  return {
    ...config,
    volume,
    dynamicVolume,
    enabled: config.enabled === true && allowed(view.enabled),
    turnFailure: { ...config.turnFailure, enabled: config.turnFailure.enabled === true && allowed(view.failure) },
    approval: { ...config.approval, enabled: config.approval.enabled === true && allowed(view.attention) },
    question: { ...config.question, enabled: config.question.enabled === true && allowed(view.attention) },
  }
}

/**
 * 造一个带防抖的发声器。
 * 防抖按「音频文件」分组：同一段音在窗口内只响一次，一批子代理同时收工不会叠成一串噪音。
 * attention（审批/提问）用更短的窗口——那是最该响的一类。
 * @param source - 配置对象，或返回当前配置的函数（浏览器快捷控制会实时改它，所以支持 getter）。
 * @param log - 诊断日志器。
 * @returns play(slot, why) —— 返回是否真的支配了一次发声。
 */
export function createPlayer(source, log) {
  const read = typeof source === 'function' ? source : () => source
  const lastAt = new Map()
  return function play(slot, why, options) {
    const manual = isRecord(options) && options.manual === true
    const config = read()
    const entry = config[slot]
    if (entry === undefined || typeof entry.wav !== 'string') {
      log('skip ' + slot + ' (missing) why=' + String(why))
      return false
    }
    // 手动试听不是一条通知：绕过总开关、分项开关与防抖，但绝绕过音量 0 的静音。
    if (!manual && (config.enabled !== true || entry.enabled !== true)) {
      log('skip ' + slot + ' (disabled) why=' + String(why))
      return false
    }
    const attention = slot === 'approval' || slot === 'question'
    const window = attention ? config.attentionMinIntervalMs : config.minIntervalMs
    const now = Date.now()
    const previous = lastAt.get(entry.wav) ?? 0
    if (!manual && now - previous < window) {
      log('debounced ' + slot + ' why=' + String(why))
      return false
    }
    const volume = normalizeVolume(config.volume, DEFAULTS.volume)
    if (volume <= VOLUME_MIN) {
      log('skip ' + slot + ' (volume=0) why=' + String(why))
      return false
    }
    if (!manual) lastAt.set(entry.wav, now)
    const debugging = config.debug === true
    // 手动试听时让 Windows 动态脚本把本次测量/增益摘要写到一次性临时文件，供 UI 区分“已增强 / 已足够 / 到上限 / 静音 / 探测失败”。
    const infoPath = manual && process.platform === 'win32' && config.dynamicVolume === true && supportsDynamicVolume(entry.wav)
      ? join(tmpdir(), 'sound-notify-dynamic-' + String(process.pid) + '-' + String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10) + '.txt')
      : undefined
    const plan = planPlayback(entry.wav, config, volume, infoPath === undefined ? undefined : { infoPath })
    if (plan === null) {
      log('no-playback-channel ' + slot + ' wav=' + entry.wav + ' volume=' + String(volume))
      bell(debugging ? log : undefined, entry.wav, slot, 'no playable source')
      return false
    }
    const onComplete = isRecord(options) && typeof options.onComplete === 'function' ? options.onComplete : undefined
    const spawned = playInWorker(plan.command, plan.args, debugging ? log : undefined, slot, debugging ? config.logFile : undefined, onComplete, infoPath)
    log('play ' + slot + ' via=' + plan.kind + ' wav=' + entry.wav + ' volume=' + String(volume)
      + ' dynamic=' + String(config.dynamicVolume === true) + ' manual=' + String(manual)
      + ' spawned=' + String(spawned) + ' why=' + String(why))
    return spawned
  }
}

/**
 * 把 `C:\Windows\Media\x.wav` 翻成 `/mnt/c/Windows/Media/x.wav`。
 * @param wav - Windows 形式的绝对路径。
 * @param mount - 盘符挂载点（默认 /mnt/c）。
 * @returns POSIX 路径；不是 Windows 形式时原样返回。
 */
export function windowsToPosix(wav, mount = DEFAULT_WSL_MOUNT) {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(wav)
  if (match === null) return wav
  const drive = match[1].toLowerCase()
  const rest = match[2].replace(/\\/g, '/')
  const root = mount.replace(/\/+$/, '')
  // wslMount 是「盘符挂载点的样板」：末段若是单个字母就替换成实际盘符（默认 /mnt/c → /mnt/d…），
  // 否则把盘符追加到它后面（/mnt → /mnt/c…）。
  if (/\/[A-Za-z]$/.test(root)) return root.slice(0, -1) + drive + '/' + rest
  return root + '/' + drive + '/' + rest
}

/** 这个路径在 PATH 里吗（不依赖 shell 的 which）。 */
function findInPath(name) {
  const raw = process.env.PATH
  if (typeof raw !== 'string' || raw === '') return null
  for (const dir of raw.split(':')) {
    if (dir === '') continue
    const candidate = dir.replace(/\/+$/, '') + '/' + name
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // 下一个
    }
  }
  return null
}

/** Windows PowerShell 路径：Windows 上用系统目录，WSL 上用 interop 路径。 */
function windowsPowerShell() {
  if (cachedWindowsShell !== null) return cachedWindowsShell
  const root = process.env.SystemRoot
  const absolute = typeof root === 'string' && root !== ''
    ? join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : ''
  cachedWindowsShell = absolute !== '' && existsSync(absolute) ? absolute : 'powershell.exe'
  return cachedWindowsShell
}

/**
 * WSL 下的 Windows interop PowerShell（可用则返回绝对路径）。
 * 判据：存在 interop 可执行文件 + binfmt_misc 里 WSLInterop 已启用。
 * @param mount - 盘符挂载点。
 * @returns 可执行路径，或 null。
 */
export function interopPowerShell(mount = DEFAULT_WSL_MOUNT) {
  if (cachedInteropShell !== undefined) return cachedInteropShell
  cachedInteropShell = null
  if (process.platform === 'linux') {
    try {
      const shell = windowsToPosix('C:\\' + WINDOWS_POWERSHELL.replace(/\//g, '\\'), mount)
      const flag = '/proc/sys/fs/binfmt_misc/WSLInterop'
      if (existsSync(shell) && existsSync(flag)) cachedInteropShell = shell
    } catch {
      cachedInteropShell = null
    }
  }
  return cachedInteropShell
}

/** POSIX 侧的播放器（paplay/aplay/afplay），找不到返回 null。 */
function posixPlayer() {
  if (cachedPosixPlayer !== undefined) return cachedPosixPlayer
  if (process.platform === 'darwin') {
    cachedPosixPlayer = findInPath('afplay')
    return cachedPosixPlayer
  }
  cachedPosixPlayer = null
  for (const name of PLAYERS) {
    const found = findInPath(name)
    if (found !== null) {
      cachedPosixPlayer = found
      break
    }
  }
  return cachedPosixPlayer
}

/**
 * 生成「按比例缩放 PCM 样本后在内存中播放」的 Windows PowerShell 脚本。
 * 缩放的是 WAV 样本，不是系统音量：不会动音箱/系统音量，也不会在临时目录留下文件。
 * 同时支持 8/16/24/32-bit 整数 PCM 与 32-bit float PCM；压缩 WAV 在音量 < 100 时明确报错，
 * 不会假装调低了音量却仍以原音量播放。volume=100 走原来的 SoundPlayer 简单路径，不经过此脚本。
 * `outputPath` 仅供 scripts/volumecheck.mjs 把缩放结果写出来做幅度验收；正式播放时不传。
 * @param wav - 通过白名单校验的 WAV 绝对路径。
 * @param volume - 0–100 的音量百分比。
 * @param outputPath - 可选：只写缩放后的 WAV，不播放（测试用）。
 * @returns PowerShell 脚本文本。
 */
export function volumePowerShellScript(wav, volume, outputPath) {
  const selected = normalizeVolume(volume, DEFAULTS.volume)
  const quote = (text) => "'" + String(text).replaceAll("'", "''") + "'"
  const finish = typeof outputPath === 'string' && outputPath !== ''
    ? "[IO.File]::WriteAllBytes(__SOUND_NOTIFY_OUTPUT__, $copy)"
    : [
        '$stream = New-Object System.IO.MemoryStream',
        '$stream.Write($copy, 0, $copy.Length)',
        '$stream.Position = 0',
        '$player = New-Object System.Media.SoundPlayer -ArgumentList $stream',
        'try { $player.PlaySync() } finally { $player.Dispose(); $stream.Dispose() }',
      ].join('\n')

  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$factor = __SOUND_NOTIFY_VOLUME__ / 100.0
$bytes = [IO.File]::ReadAllBytes(__SOUND_NOTIFY_WAV__)
if ($bytes.Length -lt 12 -or [Text.Encoding]::ASCII.GetString($bytes, 0, 4) -ne 'RIFF' -or [Text.Encoding]::ASCII.GetString($bytes, 8, 4) -ne 'WAVE') {
  throw 'Not a RIFF/WAVE file'
}
$offset = 12
$format = 0
$bits = 0
$channels = 0
$dataOffset = -1
$dataLength = 0
while ($offset + 8 -le $bytes.Length) {
  $id = [Text.Encoding]::ASCII.GetString($bytes, $offset, 4)
  $size = [long][BitConverter]::ToUInt32($bytes, $offset + 4)
  if ($id -eq 'fmt ') {
    if ($size -lt 16 -or $offset + 24 -gt $bytes.Length) { throw 'Invalid fmt chunk' }
    $format = [BitConverter]::ToUInt16($bytes, $offset + 8)
    $channels = [BitConverter]::ToUInt16($bytes, $offset + 10)
    $bits = [BitConverter]::ToUInt16($bytes, $offset + 22)
  } elseif ($id -eq 'data') {
    $dataOffset = $offset + 8
    $remaining = [long]$bytes.Length - $dataOffset
    $dataLength = [Math]::Min($size, $remaining)
    break
  }
  $offset += 8 + $size + ($size % 2)
}
if ($dataOffset -lt 0 -or $format -eq 0 -or $bits -eq 0 -or $channels -lt 1) {
  throw 'WAVE file has no usable fmt/data chunk'
}
$copy = [byte[]]$bytes.Clone()
if ($format -eq 1 -and $bits -eq 16) {
  $count = [int][Math]::Floor($dataLength / 2)
  $samples = [Int16[]]::new($count)
  [Buffer]::BlockCopy($copy, $dataOffset, $samples, 0, $count * 2)
  for ($i = 0; $i -lt $count; $i++) {
    $samples[$i] = [Int16][Math]::Round($samples[$i] * $factor)
  }
  [Buffer]::BlockCopy($samples, 0, $copy, $dataOffset, $count * 2)
} elseif ($format -eq 1 -and $bits -eq 8) {
  $count = [int]$dataLength
  for ($i = 0; $i -lt $count; $i++) {
    $p = $dataOffset + $i
    $value = [Math]::Round((([int]$copy[$p]) - 128) * $factor + 128)
    $copy[$p] = [byte][Math]::Max(0, [Math]::Min(255, $value))
  }
} elseif ($format -eq 1 -and $bits -eq 24) {
  $count = [int][Math]::Floor($dataLength / 3)
  for ($i = 0; $i -lt $count; $i++) {
    $p = $dataOffset + $i * 3
    $value = [int]$copy[$p] -bor ([int]$copy[$p + 1] -shl 8) -bor ([int]$copy[$p + 2] -shl 16)
    if ($value -ge 8388608) { $value -= 16777216 }
    $value = [int][Math]::Round($value * $factor)
    if ($value -lt 0) { $value += 16777216 }
    $copy[$p] = [byte]($value -band 255)
    $copy[$p + 1] = [byte](($value -shr 8) -band 255)
    $copy[$p + 2] = [byte](($value -shr 16) -band 255)
  }
} elseif ($format -eq 1 -and $bits -eq 32) {
  $count = [int][Math]::Floor($dataLength / 4)
  $samples = [Int32[]]::new($count)
  [Buffer]::BlockCopy($copy, $dataOffset, $samples, 0, $count * 4)
  for ($i = 0; $i -lt $count; $i++) {
    $samples[$i] = [Int32][Math]::Round($samples[$i] * $factor)
  }
  [Buffer]::BlockCopy($samples, 0, $copy, $dataOffset, $count * 4)
} elseif ($format -eq 3 -and $bits -eq 32) {
  $count = [int][Math]::Floor($dataLength / 4)
  $samples = [Single[]]::new($count)
  [Buffer]::BlockCopy($copy, $dataOffset, $samples, 0, $count * 4)
  for ($i = 0; $i -lt $count; $i++) {
    $value = [Math]::Round($samples[$i] * $factor, 7)
    $samples[$i] = [Single][Math]::Max(-1.0, [Math]::Min(1.0, $value))
  }
  [Buffer]::BlockCopy($samples, 0, $copy, $dataOffset, $count * 4)
} else {
  throw ('Unsupported WAVE format for volume scaling: format={0} bits={1}' -f $format, $bits)
}
${finish}
`
  return script
    .replaceAll('__SOUND_NOTIFY_WAV__', () => quote(wav))
    .replaceAll('__SOUND_NOTIFY_VOLUME__', () => String(Number(selected.toFixed(4))))
    .replaceAll('__SOUND_NOTIFY_OUTPUT__', () => quote(outputPath ?? ''))
}

/**
 * Windows Core Audio 的默认输出端点峰值探针。只在动态音量的 PowerShell 子进程里用 Add-Type 编译；
 * 取的是 Windows 混音器的峰值表（与 WAV 数字峰值同一尺度），不读取任何应用内容、不改设备设置。
 * 接口顺序照 Windows SDK / NAudio 声明，仅保留到所需的 GetMasterVolumeLevelScalar / GetMute。
 */
const DYNAMIC_PROBE_CSHARP = `
using System;
using System.Runtime.InteropServices;
namespace SoundNotifyDynamicProbe {
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int state, [MarshalAs(UnmanagedType.Interface)] out object devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, [MarshalAs(UnmanagedType.Interface)] out IMMDevice endpoint);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.Interface)] out object iface);
  }
  [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IAudioMeterInformation {
    [PreserveSig] int GetPeakValue(out float peak);
    [PreserveSig] int GetMeteringChannelCount(out uint count);
    [PreserveSig] int GetChannelsPeakValues(uint channels, [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 0)] float[] peaks);
    [PreserveSig] int QueryHardwareSupport(out uint mask);
  }
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IAudioEndpointVolume {
    [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int GetChannelCount(out uint count);
    [PreserveSig] int SetMasterVolumeLevel(float levelDb, ref Guid context);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
    [PreserveSig] int GetMasterVolumeLevel(out float levelDb);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetChannelVolumeLevel(uint channel, float levelDb, ref Guid context);
    [PreserveSig] int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
    [PreserveSig] int GetChannelVolumeLevel(uint channel, out float levelDb);
    [PreserveSig] int GetChannelVolumeLevelScalar(uint channel, out float level);
    [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
    [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool muted);
  }
  public static class PeakProbe {
    static readonly Guid MeterIid = new Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064");
    static readonly Guid VolumeIid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
    public static float[] GetState() {
      var enumeratorType = Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"));
      var enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(enumeratorType);
      IMMDevice device = null;
      int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out device);
      if (hr != 0 || device == null) hr = enumerator.GetDefaultAudioEndpoint(0, 0, out device);
      if (hr != 0 || device == null) throw new COMException("No default render audio endpoint", hr);
      var meterIid = MeterIid;
      object meterObject;
      hr = device.Activate(ref meterIid, 0, IntPtr.Zero, out meterObject);
      if (hr != 0 || meterObject == null) throw new COMException("IAudioMeterInformation activation failed", hr);
      float peak;
      hr = ((IAudioMeterInformation)meterObject).GetPeakValue(out peak);
      if (hr != 0) throw new COMException("GetPeakValue failed", hr);
      float scalar = -1f;
      bool muted = false;
      var volumeIid = VolumeIid;
      object volumeObject;
      hr = device.Activate(ref volumeIid, 0, IntPtr.Zero, out volumeObject);
      if (hr == 0 && volumeObject != null) {
        var volume = (IAudioEndpointVolume)volumeObject;
        float value;
        bool muteValue;
        if (volume.GetMasterVolumeLevelScalar(out value) == 0) scalar = value;
        if (volume.GetMute(out muteValue) == 0) muted = muteValue;
        Marshal.FinalReleaseComObject(volume);
      }
      Marshal.FinalReleaseComObject(meterObject);
      Marshal.FinalReleaseComObject(device);
      Marshal.FinalReleaseComObject(enumerator);
      return new float[] { peak, scalar, muted ? 1f : 0f };
    }
  }
}
`

/**
 * 生成动态音量脚本：先算 WAV 数字峰值，再探测默认输出设备的背景峰值，选出本次增益后缩放播放。
 * 探测/编译失败时回退到手动基础音量，绝不让通知因动态测量失败而丢失。
 * options.backgroundPeak 只供 scripts/volumecheck.mjs 跳过真实设备、注入确定背景值做幅度验收。
 * @param wav - WAV 绝对路径。
 * @param volume - 基础音量 0–100%。
 * @param options - { outputPath?, backgroundPeak?, probeCount?, probeIntervalMs? }。
 * @returns PowerShell 脚本。
 */
export function dynamicVolumePowerShellScript(wav, volume, options = {}) {
  const selected = normalizeVolume(volume, DEFAULTS.volume)
  const probeCount = Number.isInteger(options.probeCount) && options.probeCount > 0 ? Math.min(60, options.probeCount) : DYNAMIC_VOLUME.probeCount
  const probeIntervalMs = Number.isFinite(options.probeIntervalMs) && options.probeIntervalMs >= 0
    ? Math.min(1000, options.probeIntervalMs)
    : DYNAMIC_VOLUME.probeIntervalMs
  const forced = typeof options.backgroundPeak === 'number' && Number.isFinite(options.backgroundPeak)
    ? Math.min(1, Math.max(0, options.backgroundPeak))
    : -1
  const outputPath = typeof options.outputPath === 'string' && options.outputPath !== '' ? options.outputPath : null
  const infoPath = typeof options.infoPath === 'string' && options.infoPath !== '' ? options.infoPath : null
  const quote = (text) => "'" + String(text).replaceAll("'", "''") + "'"
  const finish = outputPath !== null
    ? `[IO.File]::WriteAllBytes(${quote(outputPath)}, $copy)`
    : [
        '$stream = New-Object System.IO.MemoryStream',
        '$stream.Write($copy, 0, $copy.Length)',
        '$stream.Position = 0',
        '$player = New-Object System.Media.SoundPlayer -ArgumentList $stream',
        'try { $player.PlaySync() } finally { $player.Dispose(); $stream.Dispose() }',
      ].join('\n')

  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$global:ProgressPreference = 'SilentlyContinue'
$userGain = __SOUND_NOTIFY_VOLUME__ / 100.0
$factor = $userGain
$backgroundPeak = 0.0
$sourcePeak = 0.0
$sourceRms = 0.0
$neededGain = 0.0
$neededPeakGain = 0.0
$neededRmsGain = 0.0
$maxGain = $userGain
$gainState = 'base'
$probeSource = 'none'
$dynamicError = ''
$masterScalar = -1.0
$muted = $false
$infoPath = __SOUND_NOTIFY_INFO_PATH__
$forcedBackgroundPeak = __SOUND_NOTIFY_FORCED_BG__
$marginFactor = __SOUND_NOTIFY_MARGIN__
$rmsFactor = __SOUND_NOTIFY_RMS_FACTOR__
$ceiling = __SOUND_NOTIFY_CEILING__
$probeCount = __SOUND_NOTIFY_PROBE_COUNT__
$probeIntervalMs = __SOUND_NOTIFY_PROBE_INTERVAL__
$bytes = [IO.File]::ReadAllBytes(__SOUND_NOTIFY_WAV__)
if ($bytes.Length -lt 12 -or [Text.Encoding]::ASCII.GetString($bytes, 0, 4) -ne 'RIFF' -or [Text.Encoding]::ASCII.GetString($bytes, 8, 4) -ne 'WAVE') {
  throw 'Not a RIFF/WAVE file'
}
$offset = 12
$format = 0
$bits = 0
$channels = 0
$dataOffset = -1
$dataLength = 0
while ($offset + 8 -le $bytes.Length) {
  $id = [Text.Encoding]::ASCII.GetString($bytes, $offset, 4)
  $size = [long][BitConverter]::ToUInt32($bytes, $offset + 4)
  if ($id -eq 'fmt ') {
    if ($size -lt 16 -or $offset + 24 -gt $bytes.Length) { throw 'Invalid fmt chunk' }
    $format = [BitConverter]::ToUInt16($bytes, $offset + 8)
    $channels = [BitConverter]::ToUInt16($bytes, $offset + 10)
    $bits = [BitConverter]::ToUInt16($bytes, $offset + 22)
  } elseif ($id -eq 'data') {
    $dataOffset = $offset + 8
    $remaining = [long]$bytes.Length - $dataOffset
    $dataLength = [Math]::Min($size, $remaining)
    break
  }
  $offset += 8 + $size + ($size % 2)
}
if ($dataOffset -lt 0 -or $format -eq 0 -or $bits -eq 0 -or $channels -lt 1) {
  throw 'WAVE file has no usable fmt/data chunk'
}
$samples = $null
$count = 0
$peakRaw = 0.0
if ($format -eq 1 -and $bits -eq 16) {
  $count = [int][Math]::Floor($dataLength / 2)
  $raw = [Int16[]]::new($count)
  [Buffer]::BlockCopy($bytes, $dataOffset, $raw, 0, $count * 2)
  $samples = [Double[]]::new($count)
  for ($i = 0; $i -lt $count; $i++) {
    $v = [double]$raw[$i]
    $samples[$i] = $v / 32768.0
    $a = [Math]::Abs($v)
    if ($a -gt $peakRaw) { $peakRaw = $a }
  }
  $sourcePeak = $peakRaw / 32768.0
} elseif ($format -eq 1 -and $bits -eq 8) {
  $count = [int]$dataLength
  $samples = [Double[]]::new($count)
  for ($i = 0; $i -lt $count; $i++) {
    $v = ([int]$bytes[$dataOffset + $i]) - 128
    $samples[$i] = $v / 128.0
    $a = [Math]::Abs($v)
    if ($a -gt $peakRaw) { $peakRaw = $a }
  }
  $sourcePeak = $peakRaw / 128.0
} elseif ($format -eq 1 -and $bits -eq 24) {
  $count = [int][Math]::Floor($dataLength / 3)
  $samples = [Double[]]::new($count)
  for ($i = 0; $i -lt $count; $i++) {
    $p = $dataOffset + $i * 3
    $v = [int]$bytes[$p] -bor ([int]$bytes[$p + 1] -shl 8) -bor ([int]$bytes[$p + 2] -shl 16)
    if ($v -ge 8388608) { $v -= 16777216 }
    $samples[$i] = $v / 8388608.0
    $a = [Math]::Abs($v)
    if ($a -gt $peakRaw) { $peakRaw = $a }
  }
  $sourcePeak = $peakRaw / 8388608.0
} elseif ($format -eq 1 -and $bits -eq 32) {
  $count = [int][Math]::Floor($dataLength / 4)
  $raw = [Int32[]]::new($count)
  [Buffer]::BlockCopy($bytes, $dataOffset, $raw, 0, $count * 4)
  $samples = [Double[]]::new($count)
  for ($i = 0; $i -lt $count; $i++) {
    $v = [double]$raw[$i]
    $samples[$i] = $v / 2147483648.0
    $a = [Math]::Abs($v)
    if ($a -gt $peakRaw) { $peakRaw = $a }
  }
  $sourcePeak = $peakRaw / 2147483648.0
} elseif ($format -eq 3 -and $bits -eq 32) {
  $count = [int][Math]::Floor($dataLength / 4)
  $raw = [Single[]]::new($count)
  [Buffer]::BlockCopy($bytes, $dataOffset, $raw, 0, $count * 4)
  $samples = [Double[]]::new($count)
  for ($i = 0; $i -lt $count; $i++) {
    $v = [double]$raw[$i]
    if ([double]::IsNaN($v) -or [double]::IsInfinity($v)) { $v = 0.0 }
    $samples[$i] = $v
    $a = [Math]::Abs($v)
    if ($a -gt $peakRaw) { $peakRaw = $a }
  }
  $sourcePeak = $peakRaw
} else {
  throw ('Unsupported WAVE format for volume scaling: format={0} bits={1}' -f $format, $bits)
}
$sumSquares = 0.0
for ($i = 0; $i -lt $count; $i++) {
  $sq = $samples[$i]
  $sumSquares += $sq * $sq
}
if ($count -gt 0) { $sourceRms = [Math]::Sqrt($sumSquares / $count) }
if ($forcedBackgroundPeak -ge 0.0) {
  $backgroundPeak = $forcedBackgroundPeak
  $probeSource = 'forced'
} else {
  try {
    $probeSource = 'wasapi'
    Add-Type -TypeDefinition @'
__SOUND_NOTIFY_CSHARP__
'@ -Language CSharp
    $peakMax = 0.0
    for ($i = 0; $i -lt $probeCount; $i++) {
      $state = [SoundNotifyDynamicProbe.PeakProbe]::GetState()
      $measured = [double]$state[0]
      if ($measured -gt $peakMax) { $peakMax = $measured }
      $masterScalar = [double]$state[1]
      if ($state[2] -ne 0) { $muted = $true }
      if ($i -lt $probeCount - 1 -and $probeIntervalMs -gt 0) { Start-Sleep -Milliseconds $probeIntervalMs }
    }
    $backgroundPeak = $peakMax
  } catch {
    $probeSource = 'fallback'
    $gainState = 'probe-failed'
    $dynamicError = $_.Exception.Message
    $backgroundPeak = 0.0
  }
}
if ($probeSource -ne 'fallback') {
  if ($backgroundPeak -lt 0.0) { $backgroundPeak = 0.0 }
  if ($backgroundPeak -gt 1.0) { $backgroundPeak = 1.0 }
  if ($sourcePeak -gt 0.000000001) {
    $neededPeakGain = ($backgroundPeak * $marginFactor) / $sourcePeak
    if ($sourceRms -gt 0.000000001) { $neededRmsGain = ($backgroundPeak * $rmsFactor) / $sourceRms }
    $neededGain = [Math]::Max($neededPeakGain, $neededRmsGain)
    $safeGain = $ceiling / $sourcePeak
    if ($safeGain -lt $userGain) { $safeGain = $userGain }
    $maxGain = $safeGain
    $factor = [Math]::Min($maxGain, [Math]::Max($userGain, $neededGain))
    if ($muted) {
      $gainState = 'system-muted'
      $factor = $userGain
    } elseif ($backgroundPeak -le 0.000000001) {
      $gainState = 'base'
      $factor = $userGain
    } elseif ($neededGain -gt $maxGain + 0.0001) {
      $gainState = 'limited'
    } elseif ($factor -gt $userGain + 0.0001) {
      $gainState = 'boosted'
    }
  }
}
if ($factor -lt 0.0) { $factor = 0.0 }
$gainDb = -99.0
if ($factor -gt 0.0) { $gainDb = 20.0 * [Math]::Log10($factor) }
$info = 'SOUND_NOTIFY_DYNAMIC source={0} base={1} sourcePeak={2:F6} sourceRms={12:F6} rmsFactor={13:F2} backgroundPeak={3:F6} neededGain={4:F4} neededPeakGain={14:F4} neededRmsGain={15:F4} maxGain={5:F4} gain={6:F4} gainDb={7:F2} state={8} probe={9} muted={10} masterScalar={11:F3}' -f $format, $userGain, $sourcePeak, $backgroundPeak, $neededGain, $maxGain, $factor, $gainDb, $gainState, $probeSource, $muted, $masterScalar, $sourceRms, $rmsFactor, $neededPeakGain, $neededRmsGain
if ($dynamicError -ne '') { $info += ' error=' + ($dynamicError -replace '[\\r\\n]+', ' ') }
if ($infoPath -ne '') { try { [IO.File]::WriteAllText($infoPath, $info, [Text.Encoding]::UTF8) } catch {} }
Write-Output $info
$copy = [byte[]]$bytes.Clone()
if ($format -eq 1 -and $bits -eq 16) {
  $out = [Int16[]]::new($count)
  for ($i = 0; $i -lt $count; $i++) {
    $v = [Math]::Round($samples[$i] * $factor * 32768.0)
    if ($v -gt 32767) { $v = 32767 }
    if ($v -lt -32768) { $v = -32768 }
    $out[$i] = [Int16]$v
  }
  [Buffer]::BlockCopy($out, 0, $copy, $dataOffset, $count * 2)
} elseif ($format -eq 1 -and $bits -eq 8) {
  for ($i = 0; $i -lt $count; $i++) {
    $v = [Math]::Round($samples[$i] * $factor * 128.0 + 128.0)
    if ($v -gt 255) { $v = 255 }
    if ($v -lt 0) { $v = 0 }
    $copy[$dataOffset + $i] = [byte]$v
  }
} elseif ($format -eq 1 -and $bits -eq 24) {
  for ($i = 0; $i -lt $count; $i++) {
    $v = [Math]::Round($samples[$i] * $factor * 8388608.0)
    if ($v -gt 8388607) { $v = 8388607 }
    if ($v -lt -8388608) { $v = -8388608 }
    if ($v -lt 0) { $v += 16777216 }
    $p = $dataOffset + $i * 3
    $copy[$p] = [byte]($v -band 255)
    $copy[$p + 1] = [byte](($v -shr 8) -band 255)
    $copy[$p + 2] = [byte](($v -shr 16) -band 255)
  }
} elseif ($format -eq 1 -and $bits -eq 32) {
  $out = [Int32[]]::new($count)
  for ($i = 0; $i -lt $count; $i++) {
    $v = [Math]::Round($samples[$i] * $factor * 2147483648.0)
    if ($v -gt 2147483647) { $v = 2147483647 }
    if ($v -lt -2147483648) { $v = -2147483648 }
    $out[$i] = [Int32]$v
  }
  [Buffer]::BlockCopy($out, 0, $copy, $dataOffset, $count * 4)
} else {
  $out = [Single[]]::new($count)
  for ($i = 0; $i -lt $count; $i++) {
    $v = $samples[$i] * $factor
    if ($v -gt 1.0) { $v = 1.0 }
    if ($v -lt -1.0) { $v = -1.0 }
    $out[$i] = [Single][Math]::Round($v, 7)
  }
  [Buffer]::BlockCopy($out, 0, $copy, $dataOffset, $count * 4)
}
${finish}
`
  return script
    .replaceAll('__SOUND_NOTIFY_CSHARP__', () => DYNAMIC_PROBE_CSHARP.trim())
    .replaceAll('__SOUND_NOTIFY_WAV__', () => quote(wav))
    .replaceAll('__SOUND_NOTIFY_VOLUME__', () => String(Number(selected.toFixed(4))))
    .replaceAll('__SOUND_NOTIFY_INFO_PATH__', () => quote(infoPath ?? ''))
    .replaceAll('__SOUND_NOTIFY_FORCED_BG__', () => String(forced))
    .replaceAll('__SOUND_NOTIFY_MARGIN__', () => String(DYNAMIC_VOLUME.marginFactor))
    .replaceAll('__SOUND_NOTIFY_RMS_FACTOR__', () => String(DYNAMIC_VOLUME.rmsFactor))
    .replaceAll('__SOUND_NOTIFY_CEILING__', () => String(DYNAMIC_VOLUME.ceiling))
    .replaceAll('__SOUND_NOTIFY_PROBE_COUNT__', () => String(probeCount))
    .replaceAll('__SOUND_NOTIFY_PROBE_INTERVAL__', () => String(probeIntervalMs))
}

/**
 * 把较大的 PowerShell 脚本 gzip 压缩后经短 Bootstrap 在内存中解压执行。
 * 用于含 C# 探针的动态脚本：明文 EncodedCommand 会超过 Windows 32K 命令行限制；不落临时脚本文件。
 * @param script - PowerShell 脚本文本。
 * @returns spawnSync 参数数组。
 */
export function packPowerShellArgs(script) {
  const packed = gzipSync(Buffer.from(script, 'utf8')).toString('base64')
  const bootstrap = "$global:ProgressPreference='SilentlyContinue';$ProgressPreference='SilentlyContinue';"
    + "$b=[Convert]::FromBase64String('" + packed + "');"
    + "$m=New-Object IO.MemoryStream(,$b);"
    + "$g=New-Object IO.Compression.GZipStream($m,[IO.Compression.CompressionMode]::Decompress);"
    + "$r=New-Object IO.StreamReader($g,[Text.Encoding]::UTF8);"
    + "$s=$r.ReadToEnd();$r.Dispose();$g.Dispose();$m.Dispose();"
    + "& ([scriptblock]::Create($s))"
  const encoded = Buffer.from(bootstrap, 'utf16le').toString('base64')
  return ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded]
}

/**
 * PowerShell 播放一段 WAV 的参数。音量 < 100 用 EncodedCommand 传入缩放脚本，
 * 避开了在命令行里转义脚本，也避免 PowerShell 执行策略对临时 .ps1 文件的拦截。
 * @param wav - WAV 路径。
 * @param volume - 音量百分比。
 * @returns spawnSync 参数数组。
 */
export function powerShellArgs(wav, volume = DEFAULTS.volume, options = {}) {
  const selected = normalizeVolume(volume, DEFAULTS.volume)
  if (isRecord(options) && options.dynamic === true) {
    const infoPath = typeof options.infoPath === 'string' && options.infoPath !== '' ? options.infoPath : undefined
    return packPowerShellArgs(dynamicVolumePowerShellScript(wav, selected, { infoPath }))
  }
  if (selected >= VOLUME_MAX) {
    return ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      "(New-Object Media.SoundPlayer '" + wav + "').PlaySync()"]
  }
  const encoded = Buffer.from(volumePowerShellScript(wav, selected), 'utf16le').toString('base64')
  return ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded]
}

/**
 * 决定这段 WAV 该由谁播、怎么播。任何情况下都不抛。
 * @param wav - 配置里的音频路径（Windows 或 POSIX 形式）。
 * @param config - resolveConfig 的产物。
 * @param volume - 音量百分比（默认取 config.volume）。
 * @param playback - 仅 Windows 手动试听：`{ infoPath }` 让动态脚本把测量/增益摘要写回 UI。
 * @returns `{ kind, command, args }` 或 null（没有可用通道 → 调用方降级响铃）。
 */
export function planPlayback(wav, config = resolveConfig(undefined), volume = normalizeVolume(config.volume, DEFAULTS.volume), playback) {
  try {
    const preference = config.player
    const level = normalizeVolume(volume, DEFAULTS.volume)
    const dynamicRequested = config.dynamicVolume === true

    if (process.platform === 'win32') {
      if (preference === 'posix') return null
      if (!WINDOWS_WAV.test(wav) || !existsSync(wav)) return null
      const dynamic = dynamicRequested && supportsDynamicVolume(wav)
      const infoPath = isRecord(playback) && typeof playback.infoPath === 'string' ? playback.infoPath : undefined
      return { kind: 'windows-powershell', command: windowsPowerShell(), args: powerShellArgs(wav, level, { dynamic, infoPath }) }
    }

    // WSL：优先 Windows interop —— 与 Windows 侧同一套音频栈，实测 1387ms 真播放；
    // WSLg 的 paplay 在本机实测 31ms 就返回（等于没播），只作备选。
    if (preference !== 'posix' && WINDOWS_WAV.test(wav)) {
      const shell = interopPowerShell(config.wslMount)
      if (shell !== null) {
        const translated = windowsToPosix(wav, config.wslMount)
        if (existsSync(translated)) {
          const dynamic = dynamicRequested && supportsDynamicVolume(translated)
          return { kind: 'wsl-interop', command: shell, args: powerShellArgs(wav, level, { dynamic }) }
        }
      }
    }

    if (preference === 'interop') return null
    const posix = POSIX_WAV.test(wav) ? wav : (WINDOWS_WAV.test(wav) ? windowsToPosix(wav, config.wslMount) : null)
    if (posix === null || !existsSync(posix)) return null
    const player = posixPlayer()
    if (player === null) return null
    const args = [posix]
    // paplay 提供线性音量；aplay/afplay 没有已知的通用逐次播放音量参数，
    // 它们保持原音量（README 的「已知限制」明确写出，不假装已降音量）。
    if (level < VOLUME_MAX && /(^|[\\/])paplay$/i.test(player)) {
      args.unshift('--volume=' + String(Math.round(level / 100 * 65536)))
    }
    return { kind: 'posix-player', command: player, args }
  } catch {
    return null
  }
}

/**
 * 播放子进程的 worker 源码。
 *
 * 为什么要在 worker 线程里用 `spawnSync`，而不是主线程里异步 `spawn`？
 * 实测（本机 + 受限环境）：异步 spawn 出来的子进程会被静默丢弃——
 * 进程以 `exit 0` 在 ~150ms 内结束，命令根本没执行（powershell 与 cmd.exe 都一样），
 * 而 `spawnSync` 正常。把 `spawnSync` 放进 worker 线程，阻塞只发生在工作线程：
 * 主机事件循环照常跳动（实测 50ms 心跳最大间隔 61ms），声音也真的播得出来。
 * stdio 一律不用管道，只允许文件描述符——受限环境里管道会 EPERM。
 */
const WORKER_SOURCE = [
  "const { spawnSync } = require('node:child_process')",
  "const { closeSync, openSync, readFileSync, unlinkSync } = require('node:fs')",
  "const { parentPort, workerData } = require('node:worker_threads')",
  "let fd",
  "let stdio = 'ignore'",
  "if (typeof workerData.logFile === 'string' && workerData.logFile !== '') {",
  "  try { fd = openSync(workerData.logFile, 'a'); stdio = ['ignore', fd, fd] } catch { fd = undefined }",
  "}",
  "const started = Date.now()",
  "let result",
  "try {",
  "  result = spawnSync(workerData.command, workerData.args, { stdio, windowsHide: true })",
  "} catch (error) {",
  "  result = { status: null, error }",
  "}",
  "if (fd !== undefined) { try { closeSync(fd) } catch {} }",
  "let dynamicInfo = null",
  "if (typeof workerData.infoPath === 'string' && workerData.infoPath !== '') {",
  "  try { dynamicInfo = readFileSync(workerData.infoPath, 'utf8').trim() } catch {}",
  "  try { unlinkSync(workerData.infoPath) } catch {}",
  "}",
  "parentPort.postMessage({",
  "  status: result.status === undefined ? null : result.status,",
  "  error: result.error ? String(result.error.message) : null,",
  "  ms: Date.now() - started,",
  "  dynamicInfo,",
  "})",
].join('\n')

/**
 * 播一个 WAV（按平台自动选通道）；没有可用通道时降级为终端响铃。任何情况下都不抛。
 * @param wav - 音频文件绝对路径。
 * @param log - 诊断日志器（undefined = debug 关闭）。
 * @param tag - 日志用的来源标签。
 * @param logFile - 需要捕获子进程输出时的日志文件（可选）。
 * @param config - resolveConfig 的产物（决定播放通道偏好）。
 * @returns 是否已派出播放工作线程。
 */
export function emitSound(wav, log, tag, logFile, config = resolveConfig(undefined)) {
  try {
    const volume = normalizeVolume(config.volume, DEFAULTS.volume)
    if (volume <= VOLUME_MIN) {
      note(log, 'skip tag=' + String(tag) + ' (volume=0) wav=' + String(wav))
      return false
    }
    const plan = planPlayback(wav, config, volume)
    if (plan === null) return bell(log, wav, tag, 'no playable source')
    return playInWorker(plan.command, plan.args, log, tag, logFile)
  } catch (error) {
    note(log, 'emit-throw tag=' + String(tag) + ' ' + describe(error))
    return false
  }
}

/** 空值安全的日志投递：log 可能是 undefined（debug 关闭）。 */
function note(log, line) {
  if (typeof log === 'function') log(line)
}

/**
 * 派一个工作线程去阻塞地播放；主线程立刻返回，绝不阻塞。
 * 自动提示的工作线程 unref（不拖住宿主退出）；手动试听传了 onDone，会保持引用到播放结束以便等待真实结果。
 * @param command - 可执行文件。
 * @param args - 参数数组（不经过 shell 拼接）。
 * @param log - 诊断日志器。
 * @param tag - 日志用的来源标签。
 * @param logFile - 捕获子进程 stderr 用的文件（仅 debug 时提供）。
 * @param onDone - 可选：播放进程结束（或 worker 失败）时回调一次 `{status,error,ms,dynamicInfo}`。
 * @param infoPath - 可选：动态脚本写回本次背景/增益摘要的临时文件；worker 读取后即删除。
 * @returns 恒为 true（失败只记日志并降级响铃）。
 */
function playInWorker(command, args, log, tag, logFile, onDone, infoPath) {
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      command,
      args,
      logFile: typeof logFile === 'string' ? logFile : '',
      infoPath: typeof infoPath === 'string' ? infoPath : '',
    },
  })
  let settled = false
  const finish = (result) => {
    if (settled) return
    settled = true
    if (typeof onDone !== 'function') return
    try {
      onDone(result)
    } catch (error) {
      note(log, 'onDone-error tag=' + String(tag) + ' ' + describe(error))
    }
  }
  worker.on('message', (message) => {
    const parts = [
      'exit tag=' + String(tag),
      'code=' + String(message === null || message === undefined ? '?' : message.status),
      'ms=' + String(message === null || message === undefined ? '?' : message.ms),
    ]
    if (message !== null && message !== undefined && message.error !== null) parts.push('error=' + String(message.error))
    note(log, parts.join(' '))
    finish({
      status: message === null || message === undefined ? null : message.status,
      error: message === null || message === undefined ? null : message.error,
      ms: message === null || message === undefined ? null : message.ms,
      dynamicInfo: message === null || message === undefined || typeof message.dynamicInfo !== 'string' ? null : message.dynamicInfo,
    })
  })
  worker.on('error', (error) => {
    note(log, 'worker-error tag=' + String(tag) + ' ' + describe(error))
    bell(log, tag, tag, 'worker failed: ' + describe(error))
    finish({ status: null, error: describe(error), ms: null })
  })
  worker.on('exit', (code) => {
    if (!settled) finish({ status: null, error: 'worker exited without a result (code=' + String(code) + ')', ms: null })
  })
  // 自动提示不等待结果：unref，绝不拖住宿主退出。
  // 手动试听带 onDone 等真实结果：保持引用到 worker 结束，否则独立脚本里的 top-level await 会被提前退出。
  if (typeof onDone !== 'function') worker.unref()
  return true
}

/** 兜底：终端响铃字符。 */
function bell(log, wav, tag, reason) {
  note(log, 'bell tag=' + String(tag) + ' reason=' + reason + ' wav=' + String(wav))
  try {
    process.stdout.write('\u0007')
  } catch {
    // 宿主 stdout 关了也无所谓。
  }
  return false
}

function describe(error) {
  if (error === null || error === undefined) return 'unknown'
  return typeof error.message === 'string' ? error.message : String(error)
}

/**
 * 从 turn/end 的 reason 里挖出失败详情，只用于诊断日志（谁炸了、炸在哪）。
 * @param reason - SessionEventMap['turn/end'].reason。
 * @returns ` detail=CODE message` 形式的片段，没有就返回空串。
 */
export function failureDetail(reason) {
  const error = isRecord(reason) ? reason.error : undefined
  if (!isRecord(error)) return ''
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message : ''
  const text = [code, message].filter(part => part !== '').join(' ')
  return text === '' ? '' : ' detail=' + text.slice(0, 200)
}

/**
 * 把动态脚本写回的本次测量摘要转成用户看得懂的结果；不把原始字段直接抛给界面。
 * 这样“已自动增强 / 基础音量已足够 / 已达安全上限 / 系统静音 / 探测失败”不会再都只显示同一句“试听完成”。
 * @param info - `SOUND_NOTIFY_DYNAMIC ...` 一行，或 null（未启用动态/旧路径）。
 * @param volume - 本次基础音量百分比。
 * @returns `{ ok, text }`；系统输出静音时 ok=false（播放进程本身 exit 0，但用户实际听不到）。
 */
export function describeDynamicCompletion(info, volume = DEFAULTS.volume) {
  const base = normalizeVolume(volume, DEFAULTS.volume)
  const fallback = { ok: true, text: '试听完成（基础音量 ' + String(base) + '%）。' }
  if (typeof info !== 'string' || info === '') return fallback
  const field = (key) => {
    const matched = new RegExp('(?:^|\\s)' + key + '=([^\\s]+)').exec(info)
    return matched === null ? '' : matched[1]
  }
  const state = field('state')
  if (state === '') return fallback
  const gain = Number(field('gain'))
  const gainDb = Number(field('gainDb'))
  const backgroundPeak = Number(field('backgroundPeak'))
  const gainText = Number.isFinite(gain) && Number.isFinite(gainDb)
    ? '本次增益 ' + gain.toFixed(2) + '× / ' + (gainDb >= 0 ? '+' : '') + gainDb.toFixed(1) + ' dB'
    : ''
  if (state === 'system-muted') {
    return {
      ok: false,
      text: '系统输出处于静音：已按基础音量 ' + String(base) + '% 播放，但实际听不到。请检查系统静音或输出设备（动态音量不会擅自解除静音）。',
    }
  }
  if (state === 'probe-failed') {
    return { ok: true, text: '试听完成：未测得背景音，本次按基础音量 ' + String(base) + '% 播放。' }
  }
  if (state === 'limited') {
    return {
      ok: true,
      text: '试听完成，但动态音量已达安全上限（基础音量 ' + String(base) + '%'
        + (gainText === '' ? '' : '，' + gainText) + '）；背景较响，仍可能盖不过。',
    }
  }
  if (state === 'boosted') {
    return {
      ok: true,
      text: '试听完成：已根据背景声增强提示音（基础音量 ' + String(base) + '%'
        + (gainText === '' ? '' : '，' + gainText) + '）。',
    }
  }
  if (state === 'base') {
    if (Number.isFinite(backgroundPeak) && backgroundPeak > 0.000001) {
      return { ok: true, text: '试听完成：基础音量 ' + String(base) + '% 已足够，未额外增强。' }
    }
    return { ok: true, text: '试听完成：背景较安静，保持基础音量 ' + String(base) + '%。' }
  }
  return fallback
}

/**
 * 插件主体：挂一个 session/event 监听器，全部用 guard 包住——通知坏了也不能带崩宿主。
 * @param ctx - 宿主根上下文。
 * @param rawConfig - cordis 条目 config。
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(unwrapConfig(rawConfig))
  const log = createLog(config)
  const fallbackLog = (typeof ctx.logger === 'function' ? ctx.logger('sound-notify') : ctx.logger) ?? undefined

  const warn = (message) => {
    log('warn ' + message)
    try {
      if (fallbackLog !== undefined && typeof fallbackLog.warn === 'function') fallbackLog.warn(message)
    } catch {
      // logger 异常同样吞掉。
    }
  }

  const guard = (what, fn) => {
    try {
      fn()
    } catch (error) {
      warn(what + ' handler failed: ' + describe(error))
    }
  }

  // —— 浏览器快捷控制的设置层 ——
  // 入口配置当 composition base；用户设置文档里 sound-notify 那一节是用户层。
  // effectiveConfig 保证开关「只严不松」：入口配置里关掉的，快捷控制打不开；音量则取用户层当前值。
  // 0.2.x 的用户层直接躺在 rawConfig 上（响应式访问器），所以下面两个分支都从**原始** config 实时读。
  const base = {
    enabled: config.enabled === true,
    volume: config.volume,
    dynamicVolume: config.dynamicVolume === true,
    failure: config.turnFailure.enabled === true,
    attention: config.approval.enabled === true && config.question.enabled === true,
  }
  let settingsSource = () => base
  const readConfig = () => effectiveConfig(config, settingsSource())
  const play = createPlayer(readConfig, log)

  // 软依赖：设置服务缺席也不影响插件本体。
  // （不能写死 `inject: ['settings']`——那会让条目 pending，而宿主的启动断言会因此拒绝启动。）
  if (typeof ctx.inject !== 'function') {
    warn('browser quick control disabled: ctx.inject is unavailable')
  } else {
    ctx.inject(['settings'], (settingsCtx) => {
      const settings = settingsCtx.settings
      if (settings === null || settings === undefined) {
        warn('browser quick control disabled: settings service is unavailable')
        return
      }

      // 0.1.x：设置命名空间 + 浏览器快捷控制的设置层。
      if (typeof settings.installSection === 'function') {
        const z = loadSchemastery()
        if (z === null) {
          warn('browser quick control disabled: @deepseek-ai/schemastery is not resolvable from '
            + String(process.argv[1]))
          return
        }
        try {
          settings.installSection(ctx, SETTINGS_NAMESPACE, settingsSchema(z), base, {
            setSource: (current) => { settingsSource = current },
            onChange: () => { log('settings changed ' + JSON.stringify(settingsSource())) },
          })
          log('settings namespace registered: ' + SETTINGS_NAMESPACE)
        } catch (error) {
          warn('settings namespace registration failed: ' + describe(error))
        }
        return
      }

      // 0.2.x：installSection 已被移除，改用「条目导出 Config + 设置页自动表单」。
      // 这里**不注册任何东西**，也不 configure({auto:false})——表单要自动生成；
      // 开关与音量直接从原始（响应式）config 实时读；开关读不到当「允许」，音量读不到用入口值。
      settingsSource = () => ({
        enabled: readLive(rawConfig, 'enabled'),
        volume: readLive(rawConfig, 'volume'),
        dynamicVolume: readLive(rawConfig, 'dynamicVolume'),
        failure: readLive(rawConfig, 'failure'),
        attention: readLive(rawConfig, 'attention'),
      })
      // 把**插件眼里的设置值**写进诊断日志：设置页改了开关或音量之后，
      // 这一行是「宿主到底有没有把值送到插件」最直接的证据（debug 打开时才落盘）。
      log('settings page provides switches and volume (dsh 0.2.x): enabled=' + String(readLive(rawConfig, 'enabled'))
        + ' volume=' + String(readLive(rawConfig, 'volume'))
        + ' dynamicVolume=' + String(readLive(rawConfig, 'dynamicVolume'))
        + ' failure=' + String(readLive(rawConfig, 'failure'))
        + ' attention=' + String(readLive(rawConfig, 'attention')))
    })
  }

  const live = readConfig()
  log('apply version=' + VERSION + ' pid=' + String(process.pid) + ' platform=' + process.platform
    + ' node=' + process.version + ' volume=' + String(live.volume) + ' dynamicVolume=' + String(live.dynamicVolume))
  for (const slot of ['mainTurnEnd', 'subagentTurnEnd', 'turnFailure', 'approval', 'question']) {
    const wav = live[slot].wav
    const plan = planPlayback(wav, live)
    log('sound ' + slot + ' enabled=' + String(live[slot].enabled) + ' wav=' + wav
      + ' channel=' + (plan === null ? 'NONE' : plan.kind))
  }
  log('logFile=' + config.logFile)

  const stray = unknownKeys(rawConfig)
  if (stray.length > 0) warn('unknown config key(s): ' + stray.join(', '))
  if (config.debug === true && !canWriteLog(config.logFile)) {
    warn('logFile is not writable: ' + config.logFile + ' (logging will stay silent)')
  }

  ctx.on('session/event', (session, event) => {
    guard('session/event', () => {
      const type = isRecord(event) && typeof event.type === 'string' ? event.type : ''
      const data = isRecord(event) ? event.data : undefined
      if (config.debugVerbose === true) log('event ' + type)

      if (type === 'turn/end') {
        const reason = isRecord(data) ? data.reason : undefined
        const kind = isRecord(reason) ? reason.kind : undefined
        const subagent = isSubagentSession(session)
        // 失败优先：失败有独立的一档音色，耳朵上一听就知道是「炸了」而不是「干完了」。
        if (typeof kind === 'string' && config.turnFailure.on.includes(kind)) {
          if (subagent && config.turnFailure.subagent !== true) {
            log('turn/end failure skipped (subagent) kind=' + kind)
            return
          }
          play('turnFailure', 'turn/end kind=' + kind
            + ' session=' + (subagent ? 'subagent' : 'main') + failureDetail(reason))
          return
        }
        const slot = subagent ? 'subagentTurnEnd' : 'mainTurnEnd'
        const allowed = config[slot].on ?? []
        if (typeof kind === 'string' && allowed.length > 0 && !allowed.includes(kind)) {
          log('turn/end skipped kind=' + kind + ' slot=' + slot)
          return
        }
        play(slot, 'turn/end kind=' + String(kind))
        return
      }

      if (type === 'approval/asked') {
        if (config.skipSubagentAttention === true && isSubagentSession(session)) {
          log('approval/asked skipped (subagent session)')
          return
        }
        const toolName = isRecord(data) && typeof data.toolName === 'string' ? data.toolName : '?'
        play('approval', 'approval/asked tool=' + toolName)
        return
      }

      if (type === 'tool/call') {
        const toolName = isRecord(data) && typeof data.name === 'string' ? data.name : ''
        if (!config.question.tools.includes(toolName)) return
        if (config.skipSubagentAttention === true && isSubagentSession(session)) {
          log('tool/call skipped (subagent session) tool=' + toolName)
          return
        }
        play('question', 'tool/call ' + toolName)
      }
    })
  })

  /**
   * 手动试听指定槽位（默认主完成音）：用该槽位当前配置的 WAV 与实时音量。
   * 绕过总开关/分项开关与防抖，但 0% 仍保持安静；返回的 Promise 等到真实播放子进程退出才结算。
   */
  const testPlayback = (slot = 'mainTurnEnd') => new Promise((resolve) => {
    let answered = false
    const answer = (result) => {
      if (answered) return
      answered = true
      resolve(result)
    }
    try {
      const current = readConfig()
      const volume = normalizeVolume(current.volume, DEFAULTS.volume)
      if (volume <= VOLUME_MIN) {
        log('manual-test skipped (volume=0) slot=' + String(slot))
        answer({ ok: false, text: '当前音量为 0%，请先调高音量再试听。' })
        return
      }
      const started = play(slot, 'manual-test', {
        manual: true,
        onComplete: (finished) => {
          if (finished !== null && finished !== undefined && finished.status === 0) {
            answer(describeDynamicCompletion(finished.dynamicInfo, volume))
            return
          }
          const code = finished === null || finished === undefined || finished.status === null || finished.status === undefined
            ? '?'
            : String(finished.status)
          const detail = finished !== null && finished !== undefined && typeof finished.error === 'string' && finished.error !== ''
            ? finished.error
            : '退出码 ' + code
          const reason = detail.slice(0, 160)
          log('manual-test playback failed: ' + reason)
          answer({ ok: false, text: '试听播放失败：' + reason + '。请检查提示音文件与诊断日志。' })
        },
      })
      if (!started) {
        answer({ ok: false, text: '无法试听：' + (MANUAL_TEST_SLOTS[slot] ?? '所选的提示音') + '不可用，或当前平台没有可用的播放通道。' })
        return
      }
      log('manual-test requested volume=' + String(volume) + ' slot=' + String(slot))
    } catch (error) {
      log('manual-test failed: ' + describe(error))
      answer({ ok: false, text: '试听失败：' + describe(error) })
    }
  })

  // 手动试听与浏览器按钮共用这一条 Host 入口；它也自然成为 `/sound-notify-test` 斜杠命令。
  if (typeof ctx.inject !== 'function') {
    warn('manual test command disabled: ctx.inject is unavailable')
  } else {
    ctx.inject(['commands'], (commandsCtx) => {
      try {
        const commands = commandsCtx.commands
        if (commands === null || commands === undefined || typeof commands.register !== 'function') {
          warn('manual test command disabled: commands service is unavailable')
          return
        }
        const register = () => commands.register({
          name: 'sound-notify-test',
          description: '试听提示音：留空为主完成音，或指定 ' + Object.keys(MANUAL_TEST_SLOTS).join(' / ') + '（各用其当前配置的音色、基础音量与动态音量）',
          handler: async (invocation) => {
            const rawInput = isRecord(invocation) && typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
            const slot = resolveManualTestSlot(rawInput)
            if (slot === null) {
              return {
                kind: 'error',
                text: '未知试听类型「' + rawInput + '」。可用：' + Object.keys(MANUAL_TEST_SLOTS).join(' / ') + '；留空为主完成提示音。',
              }
            }
            const result = await testPlayback(slot)
            const text = slot === 'mainTurnEnd' ? result.text : '【' + MANUAL_TEST_SLOTS[slot] + '】' + result.text
            return result.ok ? { kind: 'success', text } : { kind: 'error', text }
          },
        })
        if (typeof commandsCtx.effect === 'function') {
          commandsCtx.effect(register, 'sound-notify: manual test command')
        } else {
          register()
        }
        log('manual test command registered: sound-notify-test')
      } catch (error) {
        warn('manual test command registration failed: ' + describe(error))
      }
    })
  }

  log('listeners registered')
}

/** 日志文件可写吗（只在 debug 打开时探一次，用来解释「为什么日志是空的」）。 */
function canWriteLog(file) {
  try {
    appendFileSync(file, '')
    return true
  } catch {
    return false
  }
}
