/**
 * 端到端自检：用假 ctx 驱动真实插件模块，逐个事件验证接线与分流。
 * 不需要启动 dsh，也不会碰主人的 profile——纯本地。
 *
 *   node scripts/selfcheck.mjs
 *   DSH_BIN=<dsh 的 lib/bin.js> node scripts/selfcheck.mjs   # 连设置通道一起验
 *
 * 覆盖：主会话结束 / 主会话失败 / 子代理结束 / 子代理失败 / 审批 / 提问 / 防抖 /
 * 该静音的几类 / 畸形事件 / 浏览器快捷控制的设置层（软依赖 + 实时覆盖）。
 * 判定「真响还是假响」看 exit 行的 ms：真播放约 1300~2400ms，空转约 100~200ms。
 */
import { readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { apply, name, inject, VERSION, MANUAL_TEST_SLOTS } from '../index.mjs'

const LOG = join(tmpdir(), 'sound-notify-selfcheck.log')
rmSync(LOG, { force: true })

// 设置通道要能解析 schemastery：让 loadSchemastery 拿到真实的 dsh 入口。
// 找得到就跑完整的设置层测试；找不到就退化成验证「降级路径」（插件会 warn 一条然后照常工作）。
// 指定方式：环境变量 DSH_BIN=<...>/node_modules/@deepseek-ai/dsh/lib/bin.js
function findDshBin() {
  const explicit = process.env.DSH_BIN
  if (typeof explicit === 'string' && explicit !== '' && existsSync(explicit)) return explicit
  // 从本脚本所在目录逐级向上找常见的 dsh 安装布局
  let dir = import.meta.dirname
  for (let depth = 0; depth < 8; depth += 1) {
    for (const relative of [
      ['node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'],
      ['dsh-runtime', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'],
      ['dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'],
    ]) {
      const candidate = join(dir, ...relative)
      if (existsSync(candidate)) return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

const BIN = findDshBin()
if (BIN === null) {
  console.log('（没找到 dsh 入口，设置层测试将走降级路径；可用 DSH_BIN=... 指定）')
} else {
  process.argv[1] = BIN
}

const handlers = new Map()
const warns = []
const logger = Object.assign(
  () => ({ warn: (m) => warns.push(String(m)), info: () => {}, error: () => {}, debug: () => {} }),
  { warn: (m) => warns.push(String(m)), info: () => {}, error: () => {}, debug: () => {} },
)

// ---- 假设置服务：捕获 installSection 入参，并能像真实服务那样驱动 setSource/onChange ----
const settingsCalls = []
let settingsHooks = null
const injectedDeps = []
const registeredCommands = []
const settingsCtx = {
  settings: {
    installSection(owner, ns, schema, entry, hooks) {
      settingsCalls.push({ ns, entry, hasSchema: schema !== null && schema !== undefined })
      settingsHooks = hooks
      hooks.setSource(() => entry)
      hooks.onChange()
    },
  },
}
const commandsCtx = {
  effect: (register) => {
    const disposer = register()
    return typeof disposer === 'function' ? disposer : () => {}
  },
  commands: {
    register(definition) {
      registeredCommands.push(definition)
      return () => {
        const index = registeredCommands.indexOf(definition)
        if (index >= 0) registeredCommands.splice(index, 1)
      }
    },
  },
}

const ctx = {
  logger,
  on: (event, handler) => { handlers.set(event, handler) },
  inject: (deps, callback) => {
    injectedDeps.push([...deps])
    callback(deps.includes('commands') ? commandsCtx : settingsCtx)
  },
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const fire = (session, event) => handlers.get('session/event')(session, event)

apply(ctx, { debug: true, debugVerbose: true, logFile: LOG })
console.log('plugin name=' + name + '  version=' + VERSION + '  inject=' + JSON.stringify(inject))
console.log('listeners=' + [...handlers.keys()].join(', ') + '（应当只有 session/event 一个）')
console.log('settings 软依赖=' + JSON.stringify(injectedDeps)
  + '  注册的命名空间=' + JSON.stringify(settingsCalls.map((call) => call.ns)))
console.log('manual test commands=' + JSON.stringify(registeredCommands.map((definition) => definition.name)))

const MAIN = { header: { id: 's-main' } }
const SUB = { header: { id: 's-sub', origin: 'subagent', delegationDepth: 1 } }

console.log('\n[1] 主会话 turn/end(completed) → 期望 notify.wav（干完了）')
fire(MAIN, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
await sleep(2600)

console.log('[2] 主会话 turn/end(error) → 期望 Windows Critical Stop.wav（炸了），日志里应带 detail')
fire(MAIN, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'AUTH', message: 'invalid api key' } } } })
await sleep(2600)

console.log('[3] 子代理 turn/end(completed) → 期望 ding.wav')
fire(SUB, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
await sleep(2600)

console.log('[4] 子代理 turn/end(max-tokens) → 期望 Windows Critical Stop.wav（失败不分主次）')
fire(SUB, { type: 'turn/end', data: { reason: { kind: 'max-tokens' } } })
await sleep(2600)

console.log('[5] 审批 approval/asked → 期望 Windows Balloon.wav')
fire(MAIN, { type: 'approval/asked', data: { id: 'a1', toolName: 'pwsh' } })
await sleep(2600)

console.log('[6] 提问 tool/call(ask_user_question) → 期望 Windows Balloon.wav')
fire(MAIN, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'ask_user_question', arguments: '{}' } })
await sleep(2600)

console.log('[7] 连打 5 次子代理 turn/end(completed) → 防抖应只响 1 声')
for (let i = 0; i < 5; i += 1) fire(SUB, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
await sleep(2600)

console.log('[8] turn/end(aborted) → 期望静音（自己按的停止）')
fire(MAIN, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: 'user' } } })

console.log('[9] 子会话里的审批 → 期望静音（skipSubagentAttention）')
fire(SUB, { type: 'approval/asked', data: { id: 'a2', toolName: 'pwsh' } })

console.log('[10] 无关工具 tool/call(read) → 期望静音')
fire(MAIN, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'read', arguments: '{}' } })

console.log('[11] 畸形事件 → 期望不抛错')
fire(undefined, undefined)
fire(MAIN, { type: 'turn/end' })
fire(MAIN, { type: 'tool/call', data: { name: 42 } })

// ---- 浏览器快捷控制：模拟用户点了「失败音」/「总开关」 ----
console.log('\n[12] 浏览器快捷控制（设置层实时覆盖）')
if (settingsHooks === null) {
  console.log('  （设置通道不可用：上面应有一条 quick control disabled 的 warn，属预期降级）')
} else {
  console.log('  模拟用户关掉「失败音」→ 再打一次 error，应当静音')
  settingsHooks.setSource(() => ({ enabled: true, failure: false, attention: true }))
  settingsHooks.onChange()
  fire(MAIN, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'X', message: 'boom' } } } })
  await sleep(600)

  console.log('  模拟用户关掉「总开关」→ 再打一次 completed，应当静音')
  settingsHooks.setSource(() => ({ enabled: false, failure: true, attention: true }))
  settingsHooks.onChange()
  fire(MAIN, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await sleep(600)

  console.log('  模拟用户重新打开总开关 → 应当又能响')
  settingsHooks.setSource(() => ({ enabled: true, failure: true, attention: true }))
  settingsHooks.onChange()
  fire(MAIN, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await sleep(2600)
}

console.log('\n[13] 手动试听命令 /sound-notify-test（绕过总开关，使用基础音量与动态音量，并回传本次结果）')
const testCommand = registeredCommands.find((definition) => definition.name === 'sound-notify-test')
if (testCommand === undefined) {
  console.log('  ✖ 没找到试听命令')
  warns.push('missing sound-notify-test command')
} else {
  if (settingsHooks !== null) {
    // 0.1.x 的设置层：总开关关掉仍可试听，音量 20% 实时生效。
    settingsHooks.setSource(() => ({ enabled: false, volume: 20, failure: true, attention: true }))
    settingsHooks.onChange()
  }
  console.log('  disabled=true, volume=20 → 应仍响主完成音，但幅度降到 20%')
  console.log('  →', JSON.stringify(await testCommand.handler({ rawInput: '', agent: {}, attachments: [], signal: new AbortController().signal })))
  console.log('  带参数应拒绝：')
  console.log('  →', JSON.stringify(await testCommand.handler({ rawInput: 'unexpected', agent: {}, attachments: [], signal: new AbortController().signal })))
  if (settingsHooks !== null) {
    settingsHooks.setSource(() => ({ enabled: true, volume: 100, dynamicVolume: true, failure: true, attention: true }))
    settingsHooks.onChange()
  }
  console.log('  分项试听：每个槽位用各自当前配置的 WAV 真实播放，结果带音色标识')
  for (const [slot, label] of Object.entries(MANUAL_TEST_SLOTS)) {
    const result = await testCommand.handler({ rawInput: slot, agent: {}, attachments: [], signal: new AbortController().signal })
    console.log('  ' + slot + ' →', JSON.stringify(result))
    const named = slot === 'mainTurnEnd' ? result.text.includes('试听') : result.text.includes(label)
    if (result.kind !== 'success' || !named) warns.push('manual preview ' + slot + ' did not succeed with ' + label)
  }
  if (settingsHooks !== null) {
    settingsHooks.setSource(() => ({ enabled: true, volume: 0, failure: true, attention: true }))
    settingsHooks.onChange()
    console.log('  volume=0 → 应拒绝试听且不发声：')
    console.log('  →', JSON.stringify(await testCommand.handler({ rawInput: '', agent: {}, attachments: [], signal: new AbortController().signal })))
    settingsHooks.setSource(() => ({ enabled: true, volume: 100, failure: true, attention: true }))
    settingsHooks.onChange()
  }
}

console.log('\n===== 诊断日志（' + LOG + '）=====')
console.log(readFileSync(LOG, 'utf8'))
console.log('===== 插件自报的 warn =====')
console.log(warns.length === 0 ? '(无)' : warns.join('\n'))
