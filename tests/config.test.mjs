/**
 * 纯函数单测：配置合并、路径翻译、播放通道选择、子会话判定、日志器与发声器的空值安全。
 * 刻意只触发「不会真的出声」的分支。
 *   node tests/config.test.mjs      ← 必须这样跑（同进程）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  DEFAULTS, resolveConfig, unknownKeys, isSubagentSession, createPlayer, createLog,
  emitSound, windowsToPosix, interopPowerShell, planPlayback, failureDetail,
  effectiveConfig, loadSchemastery, settingsSchema, settingsConfig, SETTINGS_NAMESPACE, VERSION,
  Config, unwrapConfig, normalizeVolume, powerShellArgs, volumePowerShellScript,
  dynamicVolumePowerShellScript, DYNAMIC_VOLUME, supportsDynamicVolume, VOLUME_MIN, VOLUME_MAX, VOLUME_STEP,
  describeDynamicCompletion, MANUAL_TEST_SLOTS, resolveManualTestSlot,
} from '../index.mjs'

test('版本与设置命名空间是稳定契约（浏览器半依赖它）', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/)
  assert.equal(SETTINGS_NAMESPACE, 'sound-notify')
})

test('effectiveConfig：安全开关只严不松，音量与动态音量取用户层实时值', () => {
  const config = resolveConfig(undefined)
  // 设置层全开 → 与入口配置一致
  const open = effectiveConfig(config, { enabled: true, volume: 100, dynamicVolume: true, failure: true, attention: true })
  assert.equal(open.enabled, true)
  assert.equal(open.volume, 100)
  assert.equal(open.dynamicVolume, true)
  assert.equal(open.turnFailure.enabled, true)
  assert.equal(open.approval.enabled, true)
  assert.equal(open.question.enabled, true)
  // 设置层关掉总开关 → 一切静音
  assert.equal(effectiveConfig(config, { enabled: false }).enabled, false)
  // 单项关闭
  const noFailure = effectiveConfig(config, { failure: false })
  assert.equal(noFailure.turnFailure.enabled, false)
  assert.equal(noFailure.mainTurnEnd.enabled, true)
  const noAttention = effectiveConfig(config, { attention: false })
  assert.equal(noAttention.approval.enabled, false)
  assert.equal(noAttention.question.enabled, false)
  // 配置层已关 → 设置层打不开
  const off = resolveConfig({ approval: { enabled: false } })
  assert.equal(effectiveConfig(off, { attention: true }).approval.enabled, false)
  // 缺字段 / 垃圾输入按「允许」处理，且不改动原对象
  assert.equal(effectiveConfig(config, undefined).enabled, true)
  assert.equal(effectiveConfig(config, undefined).volume, 100)
  assert.equal(effectiveConfig(config, undefined).dynamicVolume, true)
  assert.equal(effectiveConfig(config, 'nonsense').turnFailure.enabled, true)
  assert.equal(config.enabled, true)
  // 音量不是约束层：用户调低、调高都以用户层为准；非法值不覆盖入口值
  const loud = resolveConfig({ volume: 80 })
  assert.equal(effectiveConfig(loud, { volume: 35 }).volume, 35)
  assert.equal(effectiveConfig(loud, { volume: 120 }).volume, 100)
  assert.equal(effectiveConfig(loud, { volume: -10 }).volume, 0)
  assert.equal(effectiveConfig(loud, { volume: 'x' }).volume, 80)
  assert.equal(effectiveConfig(loud, {}).volume, 80)
  assert.equal(loud.volume, 80)
  // 动态音量是用户偏好而非安全约束：开关两个方向都以用户层为准
  const noDynamic = resolveConfig({ dynamicVolume: false })
  assert.equal(effectiveConfig(noDynamic, {}).dynamicVolume, false)
  assert.equal(effectiveConfig(noDynamic, { dynamicVolume: true }).dynamicVolume, true)
  assert.equal(effectiveConfig(config, { dynamicVolume: false }).dynamicVolume, false)
  assert.equal(effectiveConfig(config, { dynamicVolume: 'x' }).dynamicVolume, true)
})

test('settingsSchema 声明音量、动态音量与三个提示开关（默认 100/开/全开）', (t) => {
  const bin = process.env.DSH_BIN
  if (bin === undefined) {
    t.skip('未设置 DSH_BIN，跳过（CI 上正常）')
    return
  }
  const z = loadSchemastery(bin)
  assert.notEqual(z, null, 'DSH_BIN=' + bin + ' 应能解析出 schemastery')
  const resolved = settingsSchema(z)({})
  assert.deepEqual(resolved, { enabled: true, volume: 100, dynamicVolume: true, failure: true, attention: true })
  const partial = settingsSchema(z)({ enabled: false })
  assert.equal(partial.enabled, false)
  assert.equal(partial.volume, 100)
  assert.equal(partial.dynamicVolume, true)
  assert.equal(partial.failure, true)
  const low = settingsSchema(z)({ volume: 35 })
  assert.equal(low.volume, 35)
  assert.equal(settingsSchema(z)({ dynamicVolume: false }).dynamicVolume, false)
  assert.throws(() => settingsSchema(z)({ volume: 101 }), /<= 100/)
  assert.throws(() => settingsSchema(z)({ volume: -1 }), />= 0/)
})

test('loadSchemastery 对坏输入必须安全返回 null（绝不抛错）', () => {
  // 只有这两档是**确定**返回 null 的：锚点不是字符串、或字符串建不出 require 入口。
  // 实测（Node 24）另外两档是不确定的，故刻意不断言：
  //   1) 传 undefined → 函数内部回落到 process.argv[1]；argv[1] 是相对路径时 Node 会按 CWD 解析，
  //      于是「祖先目录里有没有 schemastery / 从哪个目录跑测试」会决定结果；
  //   2) 传一个不存在的路径 → createRequire 同样退回 CWD 解析，结果随工作区布局变化。
  // 契约真正要紧的是「绝不抛错」，这一条由这两档与下面的正例共同保证。
  assert.equal(loadSchemastery(''), null)
  assert.equal(loadSchemastery(42), null)
  assert.equal(loadSchemastery({}), null)
})

test('settingsConfig：dsh 0.2+ 的 Config 带 volatile 音量/动态音量，默认 100/true 且校验边界', (t) => {
  const bin = process.env.DSH_BIN
  if (bin === undefined) {
    t.skip('未设置 DSH_BIN，跳过（CI 上正常）')
    return
  }
  const z = loadSchemastery(bin)
  assert.notEqual(z, null)
  const schema = settingsConfig(z)
  const defaults = schema({})
  assert.equal(defaults.enabled.get(), true)
  assert.equal(defaults.volume.get(), 100)
  assert.equal(defaults.dynamicVolume.get(), true)
  assert.equal(defaults.failure.get(), true)
  assert.equal(defaults.attention.get(), true)
  const low = schema({ volume: 35 })
  assert.equal(low.volume.get(), 35)
  assert.equal(unwrapConfig(low).volume, 35)
  assert.equal(schema({ dynamicVolume: false }).dynamicVolume.get(), false)
  assert.throws(() => schema({ volume: 101 }), /<= 100/)
  assert.throws(() => schema({ volume: -1 }), />= 0/)
  assert.throws(() => schema({ volume: 62.5 }), /multiple of 5/)
  const json = schema.toJSON()
  const volumeNode = json.refs[json.refs[json.uid].dict.volume]
  assert.equal(volumeNode.meta.volatile, true, 'volume 字段必须标成 volatile，否则设置页不会显示')
  assert.equal(volumeNode.meta.default, 100)
  assert.equal(volumeNode.meta.min, 0)
  assert.equal(volumeNode.meta.max, 100)
  assert.equal(volumeNode.meta.step, 5)
  const dynamicNode = json.refs[json.refs[json.uid].dict.dynamicVolume]
  assert.equal(dynamicNode.meta.volatile, true, 'dynamicVolume 必须是 volatile 设置字段')
  assert.equal(dynamicNode.meta.default, true)
  assert.equal(DYNAMIC_VOLUME.marginFactor, 2)
  assert.equal(DYNAMIC_VOLUME.rmsFactor, 0.6)
  assert.equal(DYNAMIC_VOLUME.ceiling, 0.98)
  assert.equal(VOLUME_MIN, 0)
  assert.equal(VOLUME_MAX, 100)
  assert.equal(VOLUME_STEP, 5)
})

test('loadSchemastery 能从给定入口解析到 schemastery（正例，自带假包，不依赖工作区布局）', () => {
  const probe = join(tmpdir(), 'sound-notify-anchor-probe')
  rmSync(probe, { recursive: true, force: true })
  mkdirSync(join(probe, 'node_modules', '@deepseek-ai', 'schemastery'), { recursive: true })
  writeFileSync(join(probe, 'node_modules', '@deepseek-ai', 'schemastery', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/schemastery', main: 'index.js' }))
  writeFileSync(join(probe, 'node_modules', '@deepseek-ai', 'schemastery', 'index.js'),
    'module.exports = { object: function () { return { fake: true } } }')
  try {
    const found = loadSchemastery(join(probe, 'bin.js'))
    assert.notEqual(found, null)
    assert.equal(typeof found.object, 'function')
    assert.deepEqual(found.object({}), { fake: true })
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
})

test('空配置回落到默认值，五档音全开', () => {
  const config = resolveConfig(undefined)
  assert.equal(config.enabled, true)
  assert.equal(config.volume, 100)
  assert.equal(config.dynamicVolume, true)
  assert.equal(config.minIntervalMs, DEFAULTS.minIntervalMs)
  assert.equal(config.attentionMinIntervalMs, DEFAULTS.attentionMinIntervalMs)
  assert.equal(config.debug, false)
  assert.equal(config.player, 'auto')
  assert.equal(config.wslMount, '/mnt/c')
  for (const slot of ['mainTurnEnd', 'subagentTurnEnd', 'turnFailure', 'approval', 'question']) {
    assert.equal(config[slot].enabled, true, slot + ' 默认开启')
    assert.match(config[slot].wav, /\.wav$/i)
  }
  // 成功与失败分档：completed 走「干完了」，error/blocked/max-tokens 走「炸了」
  assert.deepEqual(config.mainTurnEnd.on, ['completed'])
  assert.deepEqual(config.subagentTurnEnd.on, ['completed'])
  assert.deepEqual(config.turnFailure.on, ['error', 'blocked', 'max-tokens'])
  assert.match(config.turnFailure.wav, /Critical Stop/i)
  assert.notEqual(config.turnFailure.wav, config.mainTurnEnd.wav)
  assert.equal(config.turnFailure.subagent, true)
  assert.deepEqual(config.question.tools, ['ask_user_question', 'exit_plan_mode'])
  assert.equal(config.skipSubagentAttention, true)
})

test('垃圾输入不抛错，仍给出可信配置', () => {
  for (const raw of ['nonsense', 42, null, [], { mainTurnEnd: 'oops' }, { question: { tools: 'x' } }]) {
    const config = resolveConfig(raw)
    assert.equal(typeof config.enabled, 'boolean')
    assert.equal(typeof config.mainTurnEnd.wav, 'string')
    assert.ok(Array.isArray(config.mainTurnEnd.on))
    assert.ok(Array.isArray(config.question.tools))
    assert.equal(typeof config.player, 'string')
  }
})

test('用户配置覆盖默认值，没提到的槽位保持默认', () => {
  const config = resolveConfig({
    enabled: false,
    volume: 35,
    dynamicVolume: false,
    minIntervalMs: 10,
    player: 'interop',
    wslMount: '/mnt',
    mainTurnEnd: { wav: 'C:\\Windows\\Media\\tada.wav', on: ['aborted'] },
  })
  assert.equal(config.enabled, false)
  assert.equal(config.volume, 35)
  assert.equal(config.dynamicVolume, false)
  assert.equal(config.minIntervalMs, 10)
  assert.equal(config.player, 'interop')
  assert.equal(config.wslMount, '/mnt')
  assert.equal(config.mainTurnEnd.wav, 'C:\\Windows\\Media\\tada.wav')
  assert.deepEqual(config.mainTurnEnd.on, ['aborted'])
  assert.equal(config.subagentTurnEnd.enabled, true)
})

test('非法值与数值区间各自回落到安全值', () => {
  assert.equal(resolveConfig({ mainTurnEnd: { wav: '' } }).mainTurnEnd.wav, DEFAULTS.mainTurnEnd.wav)
  assert.deepEqual(resolveConfig({ mainTurnEnd: { on: [1, 'completed', null] } }).mainTurnEnd.on, ['completed'])
  assert.deepEqual(resolveConfig({ question: { tools: [1, null] } }).question.tools, [])
  assert.equal(resolveConfig({ minIntervalMs: -5 }).minIntervalMs, 0)
  assert.equal(resolveConfig({ attentionMinIntervalMs: -1 }).attentionMinIntervalMs, 0)
  assert.equal(resolveConfig({ logMaxBytes: 5 }).logMaxBytes, 1024)
  assert.equal(resolveConfig({ minIntervalMs: 'x' }).minIntervalMs, DEFAULTS.minIntervalMs)
  assert.equal(resolveConfig({ volume: -1 }).volume, 0)
  assert.equal(resolveConfig({ volume: 0 }).volume, 0)
  assert.equal(resolveConfig({ volume: 101 }).volume, 100)
  assert.equal(resolveConfig({ volume: 62.5 }).volume, 62.5)
  assert.equal(resolveConfig({ volume: NaN }).volume, DEFAULTS.volume)
  assert.equal(resolveConfig({ volume: Infinity }).volume, DEFAULTS.volume)
  assert.equal(resolveConfig({ volume: '50' }).volume, DEFAULTS.volume)
  assert.equal(resolveConfig({ dynamicVolume: 'no' }).dynamicVolume, DEFAULTS.dynamicVolume)
  assert.equal(resolveConfig({ dynamicVolume: 0 }).dynamicVolume, DEFAULTS.dynamicVolume)
})

test('normalizeVolume：限额到 0–100，非法值回退', () => {
  assert.equal(normalizeVolume(0), 0)
  assert.equal(normalizeVolume(65), 65)
  assert.equal(normalizeVolume(0.5), 0.5)
  assert.equal(normalizeVolume(-0.1), 0)
  assert.equal(normalizeVolume(100.1), 100)
  assert.equal(normalizeVolume('65'), 100)
  assert.equal(normalizeVolume(null), 100)
  assert.equal(normalizeVolume(undefined), 100)
  assert.equal(normalizeVolume(NaN), 100)
  assert.equal(normalizeVolume(65, 40), 65)
  assert.equal(normalizeVolume('bad', 40), 40)
})

test('未知配置键会被点出来', () => {
  assert.deepEqual(unknownKeys({ enabled: true, minInterval: 500 }), ['minInterval'])
  assert.deepEqual(unknownKeys(undefined), [])
  assert.deepEqual(unknownKeys({ mainTurnEnd: {}, player: 'auto', wslMount: '/mnt/c' }), [])
  assert.deepEqual(unknownKeys({ turnFailure: { subagent: false } }), [])
})

test('0.2.x 设置页的开关、volume 与 dynamicVolume 不会被当成未知键误报', () => {
  // 0.2.x 下用户的改动以 config 补丁形式进来，键名就是设置页的字段名。
  assert.deepEqual(unknownKeys({ enabled: true, volume: 65, dynamicVolume: false, failure: false, attention: true }), [])
  assert.deepEqual(unknownKeys({ failure: false }), [])
  assert.deepEqual(unknownKeys({ attention: false }), [])
})

test('Config 是插件条目的 schema 导出（拿不到 schemastery 时降级为 undefined）', () => {
  // 插件常被软链进 profile，Node 按真实路径解析 import——那条路上可能没有 schemastery。
  // 契约：要么是能给宿主生成表单的 schema，要么是 undefined（宿主跳过表单，插件照常）。
  // 注意 schemastery 的 Schema 本体是**函数**（typeof 为 'function'），别按普通对象断言。
  assert.ok(Config == null || typeof Config['~standard'] === 'object',
    'Config 只能是 schema（函数/对象）或 undefined')
  if (Config == null) return
  const result = Config['~standard'].validate({})
  assert.equal(result.issues, undefined)
  assert.deepEqual(unwrapConfig(result.value), { enabled: true, volume: 100, dynamicVolume: true, failure: true, attention: true })
  // 三个字段各自可关，且默认值独立生效
  assert.deepEqual(unwrapConfig(Config['~standard'].validate({ enabled: false }).value),
    { enabled: false, volume: 100, dynamicVolume: true, failure: true, attention: true })
  assert.deepEqual(unwrapConfig(Config['~standard'].validate({ failure: false }).value),
    { enabled: true, volume: 100, dynamicVolume: true, failure: false, attention: true })
  assert.deepEqual(unwrapConfig(Config['~standard'].validate({ attention: false }).value),
    { enabled: true, volume: 100, dynamicVolume: true, failure: true, attention: false })
  assert.equal(unwrapConfig(Config['~standard'].validate({ volume: 35 }).value).volume, 35)
  assert.equal(unwrapConfig(Config['~standard'].validate({ dynamicVolume: false }).value).dynamicVolume, false)
  // 未声明的键必须原样保留（0.2.x 下入口配置里那些音色/路径键也走这条 config）
  assert.equal(Config['~standard'].validate({ player: 'posix' }).value.player, 'posix')
})

test('unwrapConfig 把响应式访问器还原成普通值', () => {
  const accessor = (value) => ({ get: () => value })
  const live = unwrapConfig({
    enabled: accessor(false),
    failure: accessor(true),
    attention: true,
    nested: { wav: accessor('C:\\Windows\\Media\\ding.wav'), on: [accessor('completed')] },
  })
  assert.equal(live.enabled, false)
  assert.equal(live.failure, true)
  assert.equal(live.attention, true)
  assert.equal(live.nested.wav, 'C:\\Windows\\Media\\ding.wav')
  assert.deepEqual(live.nested.on, ['completed'])
  // 还原后的产物喂给 resolveConfig 才不会回落到默认值
  assert.equal(resolveConfig(live).enabled, false)
  assert.equal(resolveConfig(live).mainTurnEnd.on[0], 'completed')
})

test('unwrapConfig 对畸形输入、抛错的 getter 与环都必须安全', () => {
  const accessor = (value) => ({ get: () => value })
  assert.equal(unwrapConfig(undefined), undefined)
  assert.equal(unwrapConfig(null), null)
  assert.equal(unwrapConfig(42), 42)
  assert.equal(unwrapConfig('x'), 'x')
  assert.deepEqual(unwrapConfig([accessor(1), 2]), [1, 2])
  // 顶层就是访问器
  assert.equal(unwrapConfig(accessor('top')), 'top')
  // getter 抛错 → 保留原值，不抛
  const boom = { get: () => { throw new Error('boom') } }
  assert.equal(unwrapConfig({ probe: boom }).probe, boom)
  // 环 → 不再递归，但也不抛
  const cyclic = { enabled: true }
  cyclic.self = cyclic
  const out = unwrapConfig(cyclic)
  assert.equal(out.enabled, true)
  assert.equal(out.self, cyclic)
  // 普通对象原样透传（键集合不变）
  assert.deepEqual(unwrapConfig({ a: 1, b: { c: 2 } }), { a: 1, b: { c: 2 } })
})

test('turnFailure 可以单独调：换音色、改白名单、关掉子代理那一声', () => {
  const config = resolveConfig({
    turnFailure: { wav: 'C:\\Windows\\Media\\chimes.wav', on: ['error'], subagent: false },
  })
  assert.equal(config.turnFailure.wav, 'C:\\Windows\\Media\\chimes.wav')
  assert.deepEqual(config.turnFailure.on, ['error'])
  assert.equal(config.turnFailure.subagent, false)
  assert.equal(config.turnFailure.enabled, true)
  const fallback = resolveConfig({ turnFailure: { wav: '', on: [1, 'error'] } })
  assert.equal(fallback.turnFailure.wav, DEFAULTS.turnFailure.wav)
  assert.deepEqual(fallback.turnFailure.on, ['error'])
  assert.equal(fallback.turnFailure.subagent, true)
})

test('failureDetail 从 reason 里挖出失败详情', () => {
  assert.equal(failureDetail(undefined), '')
  assert.equal(failureDetail({ kind: 'completed' }), '')
  assert.equal(failureDetail({ kind: 'error', error: { code: 'AUTH', message: 'bad key' } }), ' detail=AUTH bad key')
  assert.equal(failureDetail({ kind: 'error', error: { message: 'boom' } }), ' detail=boom')
  assert.equal(failureDetail({ kind: 'error', error: { code: 'X' } }), ' detail=X')
  assert.equal(failureDetail({ kind: 'error', error: {} }), '')
  assert.ok(failureDetail({ kind: 'error', error: { message: 'x'.repeat(500) } }).length < 220)
})

test('describeDynamicCompletion：试听完成反馈区分已增强/无需增强/到上限/系统静音/探测失败', () => {
  const info = (state, extra = '') => 'SOUND_NOTIFY_DYNAMIC source=1 base=1 sourcePeak=0.071747 sourceRms=0.016669 rmsFactor=0.60 backgroundPeak=0.199989 neededGain=7.1985 neededPeakGain=5.5749 neededRmsGain=7.1985 maxGain=13.6591 gain=7.1985 gainDb=17.14 state=' + state + ' probe=wasapi muted=False masterScalar=0.160' + extra
  const boosted = describeDynamicCompletion(info('boosted'), 100)
  assert.equal(boosted.ok, true)
  assert.match(boosted.text, /已根据背景声增强提示音/)
  assert.match(boosted.text, /基础音量 100%/)
  assert.match(boosted.text, /7\.20× \/ \+17\.1 dB/)
  const quiet = describeDynamicCompletion('SOUND_NOTIFY_DYNAMIC source=1 base=1 sourcePeak=0.071747 sourceRms=0.016669 rmsFactor=0.60 backgroundPeak=0.000000 neededGain=0.0000 neededPeakGain=0.0000 neededRmsGain=0.0000 maxGain=13.6591 gain=1.0000 gainDb=0.00 state=base probe=wasapi muted=False masterScalar=0.160', 100)
  assert.equal(quiet.ok, true)
  assert.match(quiet.text, /背景较安静，保持基础音量 100%/)
  const enough = describeDynamicCompletion('SOUND_NOTIFY_DYNAMIC source=1 base=0.65 sourcePeak=0.071747 sourceRms=0.016669 rmsFactor=0.60 backgroundPeak=0.010000 neededGain=0.3599 neededPeakGain=0.2787 neededRmsGain=0.3599 maxGain=13.6591 gain=0.6500 gainDb=-3.74 state=base probe=wasapi muted=False masterScalar=0.160', 65)
  assert.equal(enough.ok, true)
  assert.match(enough.text, /基础音量 65% 已足够，未额外增强/)
  const limited = describeDynamicCompletion(info('limited').replace('gain=7.1985 gainDb=17.14', 'gain=13.6591 gainDb=22.71'), 100)
  assert.equal(limited.ok, true)
  assert.match(limited.text, /已达安全上限/)
  assert.match(limited.text, /仍可能盖不过/)
  const muted = describeDynamicCompletion(info('system-muted').replace('muted=False', 'muted=True'), 100)
  assert.equal(muted.ok, false)
  assert.match(muted.text, /系统输出处于静音/)
  assert.match(muted.text, /不会擅自解除静音/)
  const probeFailed = describeDynamicCompletion(info('probe-failed', ' error=No device'), 100)
  assert.equal(probeFailed.ok, true)
  assert.match(probeFailed.text, /未测得背景音，本次按基础音量 100% 播放/)
  assert.deepEqual(describeDynamicCompletion(null, 80), { ok: true, text: '试听完成（基础音量 80%）。' })
})

test('手动试听槽位白名单：空参数仍是主完成音；五类可分别指定，未知/多余参数拒绝', () => {
  assert.deepEqual(Object.keys(MANUAL_TEST_SLOTS), ['mainTurnEnd', 'subagentTurnEnd', 'turnFailure', 'approval', 'question'])
  assert.equal(resolveManualTestSlot(''), 'mainTurnEnd')
  assert.equal(resolveManualTestSlot('   '), 'mainTurnEnd')
  assert.equal(resolveManualTestSlot(undefined), 'mainTurnEnd')
  for (const key of Object.keys(MANUAL_TEST_SLOTS)) {
    assert.equal(resolveManualTestSlot(key), key)
    assert.equal(resolveManualTestSlot(key.toUpperCase()), key)
  }
  assert.equal(resolveManualTestSlot('unexpected'), null)
  assert.equal(resolveManualTestSlot('approval extra'), null)
  assert.equal(resolveManualTestSlot('__proto__'), null)
})

test('windowsToPosix 正确翻译盘符路径', () => {
  // wslMount 是「盘符挂载点的样板」：末段单字母 = 盘符位，实际盘符替换它
  assert.equal(windowsToPosix('C:\\Windows\\Media\\ding.wav'), '/mnt/c/Windows/Media/ding.wav')
  assert.equal(windowsToPosix('D:\\x\\y.wav'), '/mnt/d/x/y.wav')
  assert.equal(windowsToPosix('C:/Windows/Media/ding.wav'), '/mnt/c/Windows/Media/ding.wav')
  assert.equal(windowsToPosix('C:\\Windows\\Media\\ding.wav', '/mnt/c'), '/mnt/c/Windows/Media/ding.wav')
  // 末段不是单字母 = 盘符根，盘符追加在后面
  assert.equal(windowsToPosix('C:\\Windows\\Media\\ding.wav', '/mnt'), '/mnt/c/Windows/Media/ding.wav')
  assert.equal(windowsToPosix('D:\\x\\y.wav', '/mnt'), '/mnt/d/x/y.wav')
  // 自定义挂载点
  assert.equal(windowsToPosix('C:\\Windows\\Media\\ding.wav', '/windir/c'), '/windir/c/Windows/Media/ding.wav')
  // POSIX 路径原样返回
  assert.equal(windowsToPosix('/usr/share/sounds/ding.wav'), '/usr/share/sounds/ding.wav')
})

test('子会话判定看 origin 与 delegationDepth', () => {
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ header: { delegationDepth: 1 } }), true)
  assert.equal(isSubagentSession({ header: { delegationDepth: 0 } }), false)
  assert.equal(isSubagentSession({ header: {} }), false)
  assert.equal(isSubagentSession(undefined), false)
  assert.equal(isSubagentSession(null), false)
})

test('总开关关掉时发声器不出声', () => {
  const play = createPlayer(resolveConfig({ enabled: false }), () => {})
  assert.equal(play('mainTurnEnd', 'test'), false)
})

test('单个槽位关掉时它不出声（其余槽位不受影响）', () => {
  const play = createPlayer(resolveConfig({ approval: { enabled: false }, question: { enabled: false } }), () => {})
  assert.equal(play('approval', 'test'), false)
  assert.equal(play('question', 'test'), false)
})

test('未知槽位不会出事', () => {
  const play = createPlayer(resolveConfig(undefined), () => {})
  assert.equal(play('nope', 'test'), false)
})

test('debug 关闭时日志器是彻底的 no-op', () => {
  const file = join(tmpdir(), 'sound-notify-test-should-not-exist.log')
  rmSync(file, { force: true })
  createLog(resolveConfig({ debug: false, logFile: file }))('should not appear')
  assert.equal(existsSync(file), false)
})

test('debug 打开时日志器落盘', () => {
  const file = join(tmpdir(), 'sound-notify-test-write.log')
  rmSync(file, { force: true })
  createLog(resolveConfig({ debug: true, logFile: file }))('hello')
  assert.equal(existsSync(file), true)
  rmSync(file, { force: true })
})

test('不存在的音频 → 没有播放通道，降级响铃且不抛错', () => {
  assert.equal(emitSound('C:\\nope\\missing.wav', undefined, 'test'), false)
  assert.equal(emitSound('relative/path.wav', undefined, 'test'), false)
  assert.equal(emitSound('/posix/only.wav', undefined, 'test'), false)
  assert.equal(planPlayback('C:\\nope\\missing.wav'), null)
})

test('本平台上的通道选择自洽', () => {
  if (process.platform === 'win32') {
    // Windows：存在的系统音 → 走 powershell.exe；默认动态音量脚本内部仍用 SoundPlayer
    const plan = planPlayback('C:\\Windows\\Media\\ding.wav')
    if (existsSync('C:\\Windows\\Media\\ding.wav')) {
      assert.equal(plan.kind, 'windows-powershell')
      assert.ok(plan.args.includes('-NoProfile'))
      const at = plan.args.indexOf('-EncodedCommand')
      assert.ok(at >= 0)
      assert.ok(Buffer.from(plan.args[at + 1], 'base64').toString('utf16le').includes('GZipStream'))
      assert.ok(dynamicVolumePowerShellScript('C:\\Windows\\Media\\ding.wav', 100).includes('System.Media.SoundPlayer'))
      const plain = planPlayback('C:\\Windows\\Media\\ding.wav', resolveConfig({ dynamicVolume: false }))
      assert.ok(plain.args[plain.args.length - 1].includes('Media.SoundPlayer'))
    }
    // player:'posix' 在 Windows 上等于禁用
    assert.equal(planPlayback('C:\\Windows\\Media\\ding.wav', resolveConfig({ player: 'posix' })), null)
    // 非 WSL 平台上 interop 探测必须是 null
    assert.equal(interopPowerShell(), null)
  } else {
    // 非 Windows：interop 探测要么可用要么 null，不应抛错
    const shell = interopPowerShell()
    assert.ok(shell === null || typeof shell === 'string')
  }
})

test('音量 0 时自动提示与手动试听都不发声（不会空转 worker）', () => {
  const logs = []
  const play = createPlayer(resolveConfig({ volume: 0 }), (line) => logs.push(line))
  assert.equal(play('mainTurnEnd', 'auto'), false)
  assert.equal(play('mainTurnEnd', 'manual', { manual: true }), false)
  assert.ok(logs.some((line) => line.includes('skip mainTurnEnd (volume=0)') && line.includes('why=auto')))
  assert.ok(logs.some((line) => line.includes('skip mainTurnEnd (volume=0)') && line.includes('why=manual')))
  assert.equal(emitSound('C:\\nope\\missing.wav', undefined, 'volume-zero', undefined, resolveConfig({ volume: 0 })), false)
})

test('手动试听绕过总开关/分项开关与防抖，且不污染下一次自动通知的防抖窗口', () => {
  const config = resolveConfig({
    enabled: false,
    volume: 50,
    mainTurnEnd: { enabled: false, wav: 'C:\\nope\\manual-missing.wav' },
  })
  const logs = []
  const play = createPlayer(config, (line) => logs.push(line))
  // 自动路径被总开关挡住。
  assert.equal(play('mainTurnEnd', 'auto'), false)
  assert.ok(logs.some((line) => line.includes('skip mainTurnEnd (disabled)')))
  // 手动路径继续走到播放计划（这里故意给不存在的文件，只验证它没有在开关处被拦下）。
  assert.equal(play('mainTurnEnd', 'manual', { manual: true }), false)
  const manualLine = logs.find((line) => line.includes('no-playback-channel mainTurnEnd'))
  assert.ok(manualLine !== undefined, 'manual 路径应走到 planPlayback')
  assert.ok(manualLine.includes('volume=50'), manualLine)
  // 未知槽位仍安全返回。
  assert.equal(play('nope', 'manual', { manual: true }), false)
})

test('powerShellArgs：100% 保留原生 SoundPlayer，调低音量走 EncodedCommand 的样本缩放脚本', () => {
  const wav = 'C:\\Windows\\Media\\ding.wav'
  const full = powerShellArgs(wav, 100)
  assert.equal(full[full.length - 2], '-Command')
  assert.ok(full[full.length - 1].includes("(New-Object Media.SoundPlayer '" + wav + "').PlaySync()"))
  const low = powerShellArgs(wav, 50)
  const at = low.indexOf('-EncodedCommand')
  assert.ok(at >= 0, '调低音量应使用 -EncodedCommand')
  const decoded = Buffer.from(low[at + 1], 'base64').toString('utf16le')
  assert.equal(decoded, volumePowerShellScript(wav, 50))
  assert.ok(decoded.includes('$factor = 50 / 100.0'))
  assert.ok(decoded.includes('System.Media.SoundPlayer'))
  assert.ok(decoded.includes('$player.PlaySync()'))
  assert.ok(decoded.includes(wav))
  // 额定 50% 与浮点 62.5% 可精确传递；边界外被 clamp；低于/等于 0 仍生成零样本脚本
  assert.deepEqual(powerShellArgs(wav, 150), full, '超过 100 应 clamp 回原始 SoundPlayer 路径')
  assert.ok(volumePowerShellScript(wav, 62.5).includes('$factor = 62.5 / 100.0'))
  assert.ok(volumePowerShellScript(wav, 0).includes('$factor = 0 / 100.0'))
  // 测试专用 outputPath 会把最终动作从播放换成写文件（scripts/volumecheck.mjs 用它做幅度验收）。
  const writeScript = volumePowerShellScript(wav, 50, 'D:\\temp\\out.wav')
  assert.ok(writeScript.includes("[IO.File]::WriteAllBytes('D:\\temp\\out.wav', $copy)"))
  assert.ok(!writeScript.includes('$player.PlaySync()'))
})

test('powerShellArgs 的动态模式：任何基础音量都走带 WASAPI 探测的动态 EncodedCommand 脚本', () => {
  const wav = 'C:\\Windows\\Media\\ding.wav'
  for (const volume of [100, 65]) {
    const args = powerShellArgs(wav, volume, { dynamic: true })
    const at = args.indexOf('-EncodedCommand')
    assert.ok(at >= 0, '动态音量必须用 EncodedCommand 传脚本')
    assert.ok(args[at + 1].length < 20000, 'gzip 打包后的命令行应远小于 Windows 32K 上限')
    const bootstrap = Buffer.from(args[at + 1], 'base64').toString('utf16le')
    assert.ok(bootstrap.includes('GZipStream') && bootstrap.includes("FromBase64String('"))
    const script = dynamicVolumePowerShellScript(wav, volume)
    assert.ok(script.includes('$userGain = ' + String(volume) + ' / 100.0'))
    assert.ok(script.includes('SoundNotifyDynamicProbe.PeakProbe'))
    assert.ok(script.includes('GetPeakValue'))
    assert.ok(script.includes('$neededPeakGain = ($backgroundPeak * $marginFactor) / $sourcePeak'))
    assert.ok(script.includes('$neededRmsGain = ($backgroundPeak * $rmsFactor) / $sourceRms'))
    assert.ok(script.includes('$neededGain = [Math]::Max($neededPeakGain, $neededRmsGain)'))
    assert.ok(script.includes('$rmsFactor = 0.6'))
    assert.ok(script.includes('$sourceRms = [Math]::Sqrt($sumSquares / $count)'))
    assert.ok(script.includes('$ceiling = 0.98'))
  }
  const withInfo = dynamicVolumePowerShellScript(wav, 100, { infoPath: 'C:\\temp\\dynamic-info.txt' })
  assert.ok(withInfo.includes("$infoPath = 'C:\\temp\\dynamic-info.txt'"))
  assert.ok(withInfo.includes("[IO.File]::WriteAllText($infoPath, $info, [Text.Encoding]::UTF8)"))
})

test('Windows 的播放计划：默认动态音量（100% 也走动态脚本），关闭动态才回原规则', () => {
  if (process.platform !== 'win32' || !existsSync('C:\\Windows\\Media\\ding.wav')) return
  const wav = 'C:\\Windows\\Media\\ding.wav'
  const dynamic = planPlayback(wav, resolveConfig(undefined))
  assert.equal(dynamic.kind, 'windows-powershell')
  let at = dynamic.args.indexOf('-EncodedCommand')
  assert.ok(at >= 0, '动态音量默认开启，100% 也走动态脚本')
  let script = Buffer.from(dynamic.args[at + 1], 'base64').toString('utf16le')
  assert.ok(script.includes('GZipStream'))

  const off = planPlayback(wav, resolveConfig({ dynamicVolume: false }))
  assert.equal(off.kind, 'windows-powershell')
  assert.equal(off.args[off.args.length - 2], '-Command')
  assert.ok(off.args[off.args.length - 1].includes('Media.SoundPlayer'))

  const low = planPlayback(wav, resolveConfig({ dynamicVolume: false, volume: 35 }))
  assert.equal(low.kind, 'windows-powershell')
  at = low.args.indexOf('-EncodedCommand')
  assert.ok(at >= 0)
  script = Buffer.from(low.args[at + 1], 'base64').toString('utf16le')
  assert.ok(script.includes('$factor = 35 / 100.0'))
  assert.ok(script.includes(wav))

  const lowDynamic = planPlayback(wav, resolveConfig({ volume: 35 }))
  at = lowDynamic.args.indexOf('-EncodedCommand')
  assert.ok(at >= 0 && lowDynamic.args[at + 1].length < 20000)
})

test('动态音量只用于支持的 PCM WAV；压缩 WAV 回退原播放路径，volume<100 仍走静态缩放脚本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sound-notify-dynamic-format-'))
  const make = (format, bits) => {
    const bytes = Buffer.alloc(44 + 8)
    bytes.write('RIFF', 0, 'ascii')
    bytes.writeUInt32LE(36 + 8, 4)
    bytes.write('WAVE', 8, 'ascii')
    bytes.write('fmt ', 12, 'ascii')
    bytes.writeUInt32LE(16, 16)
    bytes.writeUInt16LE(format, 20)
    bytes.writeUInt16LE(1, 22)
    bytes.writeUInt32LE(8000, 24)
    bytes.writeUInt32LE(16000, 28)
    bytes.writeUInt16LE(2, 32)
    bytes.writeUInt16LE(bits, 34)
    bytes.write('data', 36, 'ascii')
    bytes.writeUInt32LE(8, 40)
    return bytes
  }
  try {
    const pcm16 = join(dir, 'pcm16.wav')
    const float32 = join(dir, 'float32.wav')
    const compressed = join(dir, 'compressed.wav')
    writeFileSync(pcm16, make(1, 16))
    writeFileSync(float32, make(3, 32))
    writeFileSync(compressed, make(2, 16))
    assert.equal(supportsDynamicVolume(pcm16), true)
    assert.equal(supportsDynamicVolume(float32), true)
    assert.equal(supportsDynamicVolume(compressed), false)
    assert.equal(supportsDynamicVolume(join(dir, 'missing.wav')), false)
    if (process.platform === 'win32') {
      const auto = planPlayback(compressed, resolveConfig({ volume: 100 }))
      assert.equal(auto.kind, 'windows-powershell')
      assert.equal(auto.args[auto.args.length - 2], '-Command', '压缩 WAV @100 动态模式应回退未改动的 SoundPlayer')
      assert.ok(auto.args[auto.args.length - 1].includes('Media.SoundPlayer'))
      const lower = planPlayback(compressed, resolveConfig({ volume: 50, dynamicVolume: false }))
      const at = lower.args.indexOf('-EncodedCommand')
      assert.ok(at >= 0)
      const script = Buffer.from(lower.args[at + 1], 'base64').toString('utf16le')
      assert.ok(script.includes('$factor = 50 / 100.0') && !script.includes('SoundNotifyDynamicProbe'))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
