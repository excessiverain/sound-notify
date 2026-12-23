/**
 * 客户端半的干跑测试：在 Node 里造一个「假浏览器」把 .dsh-plugin/client.js 真跑一遍。
 *
 *   node scripts/clientcheck.mjs
 *
 * 覆盖：bundle 的注册契约（window.__ModuleLoader__.load）、factory 返回的
 * name/inject/apply、apply 是否把三个开关注册进**会话头部工具位**（而不是会遮挡控件的浮层）、
 * 注入面是否带上设置作用域、渲染、每个开关的写入路径、未就绪时的禁用，
 * 以及 dsh 0.2.x 的三个入口：设置页 + 插件管理页 + **会话头部快捷按钮**
 * （0.2.x 没有 settingsScope 服务，头部按钮改走 configForms；没有 ctx.inject 时安静返回）。
 * 不碰真浏览器、不需要 dsh、不发任何网络请求。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'

const FILE = join(import.meta.dirname, '..', '.dsh-plugin', 'client.js')
const source = readFileSync(FILE, 'utf8')

/** 期望的座位：正常文档流里的会话头部工具位（绝不能是会遮挡框架控件的浮层）。 */
const EXPECTED_SLOT = 'conversation.session.header.utilities'

let failures = 0
const check = (label, ok, extra = '') => {
  if (ok) {
    console.log('  ✔ ' + label)
  } else {
    failures += 1
    console.log('  ✖ ' + label + (extra === '' ? '' : '  ← ' + extra))
  }
}

/** 在假 React 元素树里找所有满足条件的节点（深度优先，展开 children 数组）。 */
const findElements = (root, predicate) => {
  const found = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (predicate(node)) found.push(node)
    if (Array.isArray(node.children)) node.children.forEach(walk)
  }
  walk(root)
  return found
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** 假渲染：从上到下调用函数组件，直到得到宿主元素（fake React 的 hooks 均为同步桩）。 */
const renderFunctionElement = (element) => {
  let node = element
  for (let depth = 0; depth < 12 && node !== null && node !== undefined && typeof node.type === 'function'; depth += 1) {
    node = node.type(node.props || {})
  }
  return node
}

// ---------- 1) 假浏览器：拦下 window.__ModuleLoader__.load ----------
let registration = null
const styles = []
const documentStub = {
  querySelector: () => null,
  createElement: () => ({ setAttribute: () => {}, remove: () => {}, style: {}, textContent: '' }),
  head: { append: (el) => styles.push(el) },
}
const windowStub = { __ModuleLoader__: { load: (r) => { registration = r } } }
const sandbox = { window: windowStub, document: documentStub, console }
vm.createContext(sandbox)

console.log('[1] 执行 bundle（模拟浏览器加载脚本）')
vm.runInContext(source, sandbox, { filename: 'client.js' })
check('调用了 window.__ModuleLoader__.load', registration !== null)
check('注册 id 是 sound-notify', registration !== null && registration.id === 'sound-notify',
  registration === null ? '' : String(registration.id))
check('bundle 里没有 position:fixed（不再有任何会遮挡框架控件的固定浮层）', source.includes('position: fixed') === false)

// ---------- 2) 假 React（像真 React 一样展开嵌套的子数组） ----------
const stateUpdates = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props === null || props === undefined ? {} : props, children: children.flat(Infinity) }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, (next) => { stateUpdates.push(next) }],
  useEffect: () => {},
  useCallback: (fn) => fn,
}

// package.json 的 dsh.client 声明（两版 dsh 都只把它当**信息性**元数据写进模块图，
// 但留着已消失的 services 名字毫无意义，而且会让人以为它还在用 settingsScope）。
const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))

console.log('\n[2] factory 契约')
check('package.json 的 dsh.client.inject 不声明任何模块依赖',
  manifest.dsh.client.inject === undefined,
  JSON.stringify(manifest.dsh.client.inject))
check('package.json 的客户端入口指向 .dsh-plugin/client.js',
  manifest.dsh.client.platform === 'web' && manifest.exports['./client'] === './.dsh-plugin/client.js',
  JSON.stringify({ platform: manifest.dsh.client.platform, client: manifest.exports['./client'] }))
const mod = registration.factory((spec) => {
  if (spec === 'react') return React
  throw new Error('client bundle 请求了未登记的模块：' + spec)
})
check('返回 name', mod.name === 'sound-notify', String(mod.name))
// 2026-10-16 实测：fiber 的 inject 列表里凡是"启动检查时还没就绪的服务"都会让条目判为未激活，
// 而 0.2.x 把它当作 web 启动失败 → 整页 brick。所以 inject 必须为空，服务一律用
// ctx.inject(['slots'], cb) 延迟注入（见 [8] 与 bundle 内的注释）。
check('inject 为空（slots 改为延迟注入，声明了会 pending → 0.2.x 判未激活）',
  Array.isArray(mod.inject) && mod.inject.length === 0,
  JSON.stringify(mod.inject))
check('apply 是函数', typeof mod.apply === 'function')

// 结构化断言：**工厂顶层绝不能 require 任何模块**。
// 2026-10-16 实测事故：dsh 0.2.x 的客户端模块图里没有 react（官方 bundle 都是 esbuild 自带 React），
// 顶层 require('react') 抛错 → 条目 "did not activate" → 0.2.x 判定 web 启动失败 → **整页 brick**。
const bundleSource = readFileSync(join(import.meta.dirname, '..', '.dsh-plugin', 'client.js'), 'utf8')
const codeOnly = bundleSource
  .replace(/\r\n?/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n')
const applyAt = codeOnly.indexOf('function apply')
const requireAt = codeOnly.indexOf('require(')
check('工厂顶层不 require 模块（require 必须出现在 apply 之内）',
  requireAt === -1 || (applyAt !== -1 && requireAt > applyAt),
  'require@' + requireAt + ' > apply@' + applyAt)

// ---------- 3) apply：注册进会话头部工具位 ----------
console.log('\n[3] apply 注册座位')
const writes = []
const makeScope = (snapshot) => ({
  getSnapshot: () => snapshot,
  subscribe: () => () => {},
  set: (field, value) => { writes.push([field, value]); return Promise.resolve() },
  unset: () => Promise.resolve(),
  mutate: () => Promise.resolve(),
})
const readySnapshot = { status: 'ready', value: { enabled: true, failure: true, attention: true }, writable: true, mode: 'host', revision: 1 }
const scope = makeScope(readySnapshot)

const registered = []
const boundNamespaces = []
const injectedSlots = []
const effects = []
const ctx = {
  effect: (fn) => { effects.push(fn) },
  // Cordis: ctx.inject(deps, cb) runs cb immediately when the services are present.
  inject: (deps, cb) => { cb(ctx) },
  settingsScope: { bind: (spec) => { boundNamespaces.push(spec.namespace); return scope } },
  slots: {
    inject: (name, cb) => { injectedSlots.push(name); cb() },
    register: (options, component) => { registered.push({ options, component }); return () => {} },
  },
}

mod.apply(ctx)
check('绑定命名空间 sound-notify', boundNamespaces.length === 1 && boundNamespaces[0] === 'sound-notify',
  JSON.stringify(boundNamespaces))
check('只注入并注册了一个槽位', injectedSlots.length === 1 && registered.length === 1,
  JSON.stringify({ injectedSlots, registered: registered.length }))
if (registered.length === 1) {
  check('座位是 ' + EXPECTED_SLOT, registered[0].options.name === EXPECTED_SLOT, String(registered[0].options.name))
  check('带 id / order / label',
    registered[0].options.id === 'sound-notify'
    && Number.isFinite(registered[0].options.order)
    && registered[0].options.label === '提示音')
  check('注入面带 settings 作用域', registered[0].options.inject().settings === scope)
}
check('样式注入是一次 effect（带 dispose）', effects.length === 1, String(effects.length))
check('样式只插一次', styles.length === 1, String(styles.length))

// ---------- 4) 组件渲染 + 三个开关的写入路径 ----------
console.log('\n[4] 组件渲染与写入路径')
const component = registered.length === 1 ? registered[0].component : null
if (component === null) {
  check('拿到组件', false)
} else {
  const tree = component({ settings: scope })
  check('渲染不抛错', tree !== null && typeof tree === 'object')
  check('根节点是 span 且带 data-sound-notify', tree.type === 'span' && tree.props['data-sound-notify'] === '')
  check('渲染出三个开关', tree.children.length === 3, String(tree.children.length))
  tree.children.forEach((button, index) => {
    const key = ['enabled', 'failure', 'attention'][index]
    button.props.onClick()
    const last = writes[writes.length - 1]
    check('第 ' + (index + 1) + ' 个开关写入 ' + key + '=false', last !== undefined && last[0] === key && last[1] === false,
      JSON.stringify(last))
  })

  // 关掉总开关后，图标应变成静音符号且带 is-off
  const mutedScope = makeScope({ ...readySnapshot, value: { enabled: false, failure: true, attention: true } })
  const mutedTree = component({ settings: mutedScope })
  check('静音时第一个按钮显示 🔇', mutedTree.children[0].children[0] === '\uD83D\uDD07',
    JSON.stringify(mutedTree.children[0].children))
  check('静音时第一个按钮带 is-off', mutedTree.children[0].props.className === 'is-off')
}

// ---------- 5) 边界：设置通道未就绪 ----------
console.log('\n[5] 边界：设置通道未就绪')
const coldScope = makeScope({ status: 'loading', value: undefined, writable: false })
const coldTree = component({ settings: coldScope })
check('未就绪时仍能渲染', coldTree !== null)
check('未就绪时三个按钮都被禁用', coldTree.children.every((button) => button.props.disabled === true))

// ---------- 6) 边界：dsh 0.2.x（settingsScope 服务已移除） ----------
// 这一档是这次兼容改造的重点：拿不到 settingsScope 时**必须安静返回**——
// 不注册头部开关、不报错，只留样式注入（0.2.x 的开关改在插件设置页里）。
console.log('\n[6] 边界：dsh 0.2.x（没有 settingsScope 服务）')
const modernEffects = []
const modernStyles = []
const modernRegistered = []
const modernSlots = []
const modernInfos = []
const modernCtx = {
  effect: (fn) => { modernEffects.push(fn) },
  slots: {
    inject: (slot, cb) => { modernSlots.push(slot); cb() },
    register: (options, component) => { modernRegistered.push({ options, component }); return () => {} },
  },
}
const realInfo = console.info
console.info = (...args) => { modernInfos.push(args.map(String).join(' ')) }
try {
  mod.apply(modernCtx)
} finally {
  console.info = realInfo
}
check('没有 settingsScope 时 apply 不抛错并直接返回', modernSlots.length === 0 && modernRegistered.length === 0,
  JSON.stringify({ modernSlots, registered: modernRegistered.length }))
check('没有 settingsScope 时也注入了样式（样式与 QuickControl 为 0.1.x 原样保留）',
  modernEffects.length === 1 && styles.length === 2, String(modernEffects.length) + '/' + String(styles.length))
check('并且说明了一句话（0.2.x 的开关改在设置界面里）',
  modernInfos.length === 1 && modernInfos[0].includes('0.2.x') && modernInfos[0].includes('提示音'),
  JSON.stringify(modernInfos))

// ---------- 6b) dsh 0.2.x 的正路：三个开关注册成设置界面里的一页 ----------
// 0.2.x 的设置界面**没有**「有命名空间就自动生成页面」的通用实现：宿主半导出
// 带 .volatile() 的 Config 只让 describe() 把命名空间交出来，页面必须由客户端插件自己注册。
// 这一档钉住那条注册路径（settings.plugins.tab + ctx.configForms.get(ns)）。
console.log('\n[6b] dsh 0.2.x：设置页注册 + 音量滑块 + 试听按钮')
const pageWrites = []
const pageNs = []
const pageSlots = []
const pageRegistered = []
const pageInjectDeps = []
const pageRemoteCalls = []
let pageRemoteReply = {
  ok: true,
  value: { commandId: 'cmd-test', result: { kind: 'success', text: '试听完成：已根据背景声增强提示音（基础音量 65%，本次增益 7.20× / +17.1 dB）。' } },
}
const pageRemote = {
  commands: {
    execute: (sessionId, line, attachments) => {
      pageRemoteCalls.push({ sessionId, line, attachments })
      return Promise.resolve(pageRemoteReply)
    },
  },
}
const pageForm = {
  getSnapshot: () => ({ status: 'ready', value: { enabled: true, volume: 65, dynamicVolume: true, failure: false, attention: true }, writable: true, revision: 3 }),
  subscribe: () => () => {},
  set: (field, value) => { pageWrites.push([field, value]); return Promise.resolve(true) },
  unset: () => Promise.resolve(true),
}
const pageCtx = {
  effect: () => {},
  get: () => undefined,
  inject: (deps, cb) => {
    if (deps.includes('remote.commands')) {
      pageInjectDeps.push([...deps])
      // 真 Cordis 里只注入 remote.commands（不注入 remote 根服务）时，remoteCtx.remote 读不到。
      cb(deps.includes('remote') ? { remote: pageRemote } : {})
      return
    }
    cb({
      configForms: { get: (ns) => { pageNs.push(ns); return pageForm } },
      slots: {
        inject: (slot, cb2) => { pageSlots.push(slot); cb2() },
        register: (options, component) => { pageRegistered.push({ options, component }); return () => {} },
      },
    })
  },
}
const realInfo4 = console.info
console.info = () => {}
try {
  mod.apply(pageCtx)
} finally {
  console.info = realInfo4
}
check('命名空间取自条目 id（sound-notify）', pageNs.length === 1 && pageNs[0] === 'sound-notify', JSON.stringify(pageNs))
check('试听通道同时软注入 remote 根服务与 remote.commands（只写后者时真实桌面端拿不到 remote）',
  pageInjectDeps.some((deps) => deps.includes('remote') && deps.includes('remote.commands')),
  JSON.stringify(pageInjectDeps))
check('注册进 settings.plugins.tab / plugins.row.config ×2 / 会话头部工具位',
  pageSlots.includes('settings.plugins.tab') && pageSlots.filter((s) => s === 'plugins.row.config').length === 2
  && pageSlots.includes(EXPECTED_SLOT)
  && pageRegistered.length === 4,
  JSON.stringify({ pageSlots, registered: pageRegistered.length }))
const tabEntry = pageRegistered.find((entry) => entry.options.name === 'settings.plugins.tab')
const rowEntries = pageRegistered.filter((entry) => entry.options.name === 'plugins.row.config')
check('插件管理页按 <包名>#<rowId> 注册（否则没有「配置 sound-notify」chevron）',
  rowEntries.some((entry) => entry.options.key === 'sound-notify#sound-notify')
  && rowEntries.some((entry) => entry.options.key === 'sound-notify#include:sound-notify'),
  JSON.stringify(rowEntries.map((entry) => entry.options.key)))
const rowEntry = rowEntries[0]
let rowPageTree = null
if (rowEntry !== undefined) {
  // 假 React 不会自动渲染函数组件（直接调用即可，与上面 [4] 的做法一致）。
  const summary = rowEntry.component({ view: 'summary' })
  const summaryTree = typeof summary.type === 'function' ? summary.type({}) : summary
  const summaryText = String(summaryTree.children.join(''))
  check('摘要视图给一行字（含 已开启 / 已静音 + 当前音量）',
    summaryText.includes('提示音：') && (summaryText.includes('已开启') || summaryText.includes('已静音'))
    && summaryText.includes('音量 65%') && summaryText.includes('动态音量开'),
    JSON.stringify(summaryText))
  const page = rowEntry.component({
    view: 'page',
    useSessions: (selector) => selector({ ids: ['session-from-row-page'] }),
  })
  rowPageTree = renderFunctionElement(page)
  check('正文视图给完整表单（与设置页同一个组件）',
    rowPageTree !== null && rowPageTree.type === 'div'
    && rowPageTree.props['data-sound-notify-settings'] === '', JSON.stringify(rowPageTree && rowPageTree.type))
}
if (tabEntry !== undefined) {
  const options = tabEntry.options
  check('设置页带 name / id / order / label',
    options.name === 'settings.plugins.tab' && options.id === 'sound-notify'
    && Number.isFinite(options.order) && options.label === '提示音',
    JSON.stringify(options))
  const tree = renderFunctionElement(tabEntry.component({}))
  const labels = tree.children.filter((node) => node.type === 'label' && node.props['data-sound-notify-dynamic'] === undefined)
  check('设置页渲染出三个开关', labels.length === 3, String(labels.length))
  const names = labels.map((label) => label.children[0].props['aria-label'])
  check('三行文案含 总开关 / 一轮失败 / 等待你出手',
    names.some((n) => n.includes('总开关')) && names.some((n) => n.includes('一轮失败')) && names.some((n) => n.includes('等待你出手')),
    JSON.stringify(names))
  labels.forEach((label, index) => {
    const key = ['enabled', 'failure', 'attention'][index]
    const box = label.children[0]
    check('第 ' + (index + 1) + ' 行是 checkbox 且反映当前值 ' + key + '=' + String(pageForm.getSnapshot().value[key]),
      box.props.type === 'checkbox' && box.props.checked === pageForm.getSnapshot().value[key])
    box.props.onChange({ target: { checked: !pageForm.getSnapshot().value[key] } })
    const last = pageWrites[pageWrites.length - 1]
    check('第 ' + (index + 1) + ' 行写入 ' + key + '=' + String(!pageForm.getSnapshot().value[key]),
      last !== undefined && last[0] === key && last[1] === !pageForm.getSnapshot().value[key], JSON.stringify(last))
  })

  const volumeSlider = findElements(tree, (node) => node.props && node.props['data-sound-notify-volume-input'] === '')[0]
  check('设置页渲染音量滑块（range 0–100 step 5，值来自设置快照 65）',
    volumeSlider !== undefined && volumeSlider.type === 'input' && volumeSlider.props.type === 'range'
    && volumeSlider.props.min === 0 && volumeSlider.props.max === 100 && volumeSlider.props.step === 5
    && volumeSlider.props.value === 65 && volumeSlider.props['aria-label'] === '提示音音量',
    JSON.stringify(volumeSlider && volumeSlider.props))
  const texts = findElements(tree, (node) => node.props && node.props['data-sound-notify-volume-value'] === '')
  check('音量标签显示 65%', texts.length === 1 && texts[0].children.join('') === '65%')
  check('滑块用 aria-describedby 关联“动态开启时这是基础音量”的说明',
    volumeSlider.props['aria-describedby'] === 'sound-notify-volume-hint'
    && findElements(tree, (node) => node.props && node.props.id === 'sound-notify-volume-hint')[0]
      .children.join('').includes('动态开启时这是基础音量'))
  const writesBeforeVolume = pageWrites.length
  volumeSlider.props.onChange({ target: { value: '40' } })
  const lastVolumeWrite = pageWrites[pageWrites.length - 1]
  check('拖动滑块经 form.set 写 volume=40（Number）',
    pageWrites.length === writesBeforeVolume + 1 && lastVolumeWrite[0] === 'volume' && lastVolumeWrite[1] === 40,
    JSON.stringify(lastVolumeWrite))

  const dynamicInput = findElements(tree, (node) => node.props && node.props['data-sound-notify-dynamic-input'] === '')[0]
  const dynamicHint = findElements(tree, (node) => node.props && node.props.id === 'sound-notify-dynamic-hint')[0]
  check('配置页渲染「动态音量」开关（默认开、有说明并用 aria-describedby 关联）',
    dynamicInput !== undefined && dynamicInput.type === 'input' && dynamicInput.props.type === 'checkbox'
    && dynamicInput.props.checked === true && dynamicInput.props['aria-label'] === '动态音量'
    && dynamicInput.props['aria-describedby'] === 'sound-notify-dynamic-hint'
    && dynamicHint !== undefined
    && dynamicHint.children.join('').replace(/\u00A0/g, ' ').includes('峰值至少为测得背景峰值的 2 倍（约 +6 dB）')
    && dynamicHint.children.join('').includes('短促、尖峰高的提示音还会按平均能量补足')
    && dynamicHint.children.join('').includes('可能仍盖不过')
    && dynamicHint.children.join('').includes('不会解除系统静音'),
    JSON.stringify(dynamicInput && dynamicInput.props))
  const writesBeforeDynamic = pageWrites.length
  dynamicInput.props.onChange({ target: { checked: false } })
  const lastDynamicWrite = pageWrites[pageWrites.length - 1]
  check('取消动态音量经 form.set 写 dynamicVolume=false（Boolean）',
    pageWrites.length === writesBeforeDynamic + 1 && lastDynamicWrite[0] === 'dynamicVolume' && lastDynamicWrite[1] === false,
    JSON.stringify(lastDynamicWrite))
}

// 试听正文单独走一遍：root 配置页没有 props.sessionId，要从标准 useSessions 取一个会话 id 调宿主命令。
if (rowPageTree !== null) {
  const previewButtons = findElements(rowPageTree, (node) => node.props && node.props['data-sound-notify-preview-button'] === '')
  const testButton = findElements(rowPageTree, (node) => node.props && node.props['data-sound-notify-test-button'] === '')[0]
  check('配置页渲染 5 个分项试听按钮（完成/子代理/失败/审批/选项），每个都有独立槽位与无障碍名称',
    previewButtons.length === 5
    && JSON.stringify(previewButtons.map((button) => button.props['data-sound-notify-preview-slot'])) === JSON.stringify(['mainTurnEnd', 'subagentTurnEnd', 'turnFailure', 'approval', 'question'])
    && JSON.stringify(previewButtons.map((button) => button.children.join(''))) === JSON.stringify(['试听完成提示', '试听子代理完成', '试听失败告警', '试听权限审批', '试听选项提示'])
    && previewButtons.every((button) => button.type === 'button' && button.props.disabled === false
      && button.props['aria-label'].includes('基础音量 65%，动态音量开'))
    && previewButtons[3].props['aria-label'] === '试听权限审批提示音（基础音量 65%，动态音量开）'
    && previewButtons[4].props['aria-label'] === '试听选项 / 提问提示音（基础音量 65%，动态音量开）',
    JSON.stringify(previewButtons.map((button) => ({ slot: button.props['data-sound-notify-preview-slot'], text: button.children, aria: button.props['aria-label'] }))))
  check('原有的主完成试听按钮仍可用（文字更明确为完成提示，无障碍名带基础音量与动态状态）',
    testButton !== undefined && testButton.type === 'button' && testButton.children.join('') === '试听完成提示'
    && testButton.props.disabled === false && testButton.props['aria-label'] === '试听完成提示音（基础音量 65%，动态音量开）',
    JSON.stringify(testButton && testButton.props))
  const writesBeforeTest = pageWrites.length
  const updatesBeforeTest = stateUpdates.length
  testButton.props.onClick()
  check('点击后同步进入试听中：testing=true 且 info 反馈已在等待宿主期间显示',
    stateUpdates.slice(updatesBeforeTest).some((u) => u === true)
    && stateUpdates.slice(updatesBeforeTest).some((u) => u && u.tone === 'info' && u.text.includes('正在试听')),
    JSON.stringify(stateUpdates.slice(updatesBeforeTest)))
  await settle()
  const call = pageRemoteCalls[pageRemoteCalls.length - 1]
  check('点试听经 remote.commands.execute 调 /sound-notify-test（带会话 id，不夹附件）',
    call !== undefined && call.sessionId === 'session-from-row-page' && call.line === '/sound-notify-test'
    && Array.isArray(call.attachments) && call.attachments.length === 0, JSON.stringify(call))
  check('试听不改写任何设置', pageWrites.length === writesBeforeTest,
    JSON.stringify(pageWrites.slice(writesBeforeTest)))
  check('成功结果展示宿主返回文案（aria-live 状态区）',
    stateUpdates.some((u) => u && u.tone === 'success' && u.text.includes('已根据背景声增强提示音')),
    JSON.stringify(stateUpdates.slice(-8)))

  const questionButton = previewButtons[4]
  pageRemoteReply = { ok: true, value: { commandId: 'cmd-test-question', result: { kind: 'success', text: '【选项 / 提问提示音】试听完成：已根据背景声增强提示音（基础音量 65%，本次增益 2.09× / +6.41 dB）。' } } }
  const callsBeforeQuestion = pageRemoteCalls.length
  const updatesBeforeQuestion = stateUpdates.length
  questionButton.props.onClick()
  check('点「试听选项提示」先显示正在试听该音色，不向模型发消息',
    stateUpdates.slice(updatesBeforeQuestion).some((u) => u && u.tone === 'info' && u.text.includes('正在试听选项 / 提问提示音')),
    JSON.stringify(stateUpdates.slice(updatesBeforeQuestion)))
  await settle()
  const questionCall = pageRemoteCalls[pageRemoteCalls.length - 1]
  check('分项试听经同一个 /sound-notify-test 命令传 question 槽位，附件仍为空',
    pageRemoteCalls.length === callsBeforeQuestion + 1 && questionCall !== undefined
    && questionCall.line === '/sound-notify-test question' && questionCall.sessionId === 'session-from-row-page'
    && Array.isArray(questionCall.attachments) && questionCall.attachments.length === 0,
    JSON.stringify(questionCall))
  check('分项试听结果带音色标识，结束与开始时 testingSlot 对应；不写设置',
    stateUpdates.slice(updatesBeforeQuestion).includes(true)
    && stateUpdates.slice(updatesBeforeQuestion).includes('question')
    && stateUpdates.slice(updatesBeforeQuestion).includes(null)
    && stateUpdates.some((u) => u && u.tone === 'success' && u.text.includes('【选项 / 提问提示音】'))
    && pageWrites.length === writesBeforeTest,
    JSON.stringify(stateUpdates.slice(updatesBeforeQuestion)))
  pageRemoteReply = { ok: true, value: { commandId: 'cmd-test', result: { kind: 'success', text: '试听完成：已根据背景声增强提示音（基础音量 65%，本次增益 7.20× / +17.1 dB）。' } } }
}

// 失败 / 异常也必须有反馈；并且 0% 时按钮禁用。
if (rowEntry !== undefined) {
  pageRemoteReply = { ok: true, value: { commandId: 'cmd-test-low', result: { kind: 'error', text: '当前音量为 0%，请先调高音量再试听。' } } }
  const errorPage = renderFunctionElement(rowEntry.component({
    view: 'page',
    useSessions: (selector) => selector({ ids: ['session-from-row-page'] }),
  }))
  const errorButton = findElements(errorPage, (node) => node.props && node.props['data-sound-notify-test-button'] === '')[0]
  errorButton.props.onClick()
  await settle()
  check('宿主错误结果作为 error 反馈展示',
    stateUpdates.some((u) => u && u.tone === 'error' && u.text.includes('当前音量为 0%')),
    JSON.stringify(stateUpdates.slice(-6)))
  pageRemoteReply = { ok: false, error: { code: 'offline', message: '试听通道断开' } }
  errorButton.props.onClick()
  await settle()
  check('RPC 失败也 resolve 成 error 反馈，按钮不会卡在试听中',
    stateUpdates.some((u) => u && u.tone === 'error' && u.text.includes('试听通道断开'))
    && stateUpdates.slice(-5).includes(false),
    JSON.stringify(stateUpdates.slice(-8)))
  pageRemoteReply = { ok: true, value: { commandId: 'cmd-test', result: { kind: 'success', text: '试听完成：已根据背景声增强提示音（基础音量 65%，本次增益 7.20× / +17.1 dB）。' } } }

  const originalGetSnapshotForZero = pageForm.getSnapshot
  pageForm.getSnapshot = () => ({ status: 'ready', value: { enabled: true, volume: 0, dynamicVolume: true, failure: false, attention: true }, writable: true, revision: 5 })
  try {
    const zeroPage = renderFunctionElement(rowEntry.component({
      view: 'page',
      useSessions: (selector) => selector({ ids: ['session-from-row-page'] }),
    }))
    const zeroButton = findElements(zeroPage, (node) => node.props && node.props['data-sound-notify-test-button'] === '')[0]
    const zeroFeedback = findElements(zeroPage, (node) => node.props && node.props['data-sound-notify-feedback'] === '')[0]
    check('音量为 0% 时试听按钮禁用并在按钮旁常显原因，aria-describedby 关联',
      zeroButton.props.disabled === true && zeroButton.props.title.includes('0%')
      && zeroFeedback !== undefined && zeroFeedback.children.join('').includes('当前音量为 0%，请先调高音量再试听')
      && zeroButton.props['aria-describedby'] === zeroFeedback.props.id
      && zeroFeedback.props.role === 'status',
      JSON.stringify({ button: zeroButton.props, feedback: zeroFeedback && zeroFeedback.children }))
  } finally {
    pageForm.getSnapshot = originalGetSnapshotForZero
  }
}

// ---------- 6c) dsh 0.2.x 的第三个入口：会话头部快捷按钮 ----------
// 2026-10-17：0.2.x 移植时只做了设置页，把 0.1.x 时代最顺手的**会话头部按钮**漏掉了；
// 现在用同一个 form 模型补回。这一档钉住它：注册进 EXPECTED_SLOT、渲染出三个开关 + 试听按钮、
// 开关经 form.set 写回（与设置页完全同一条通道），试听经同一 Host 命令触发。
console.log('\n[6c] dsh 0.2.x：会话头部快捷开关 + 试听按钮（与设置页共用 form）')
const headerEntry = pageRegistered.find((entry) => entry.options.name === EXPECTED_SLOT)
check('注册进 ' + EXPECTED_SLOT, headerEntry !== undefined)
if (headerEntry !== undefined) {
  check('带 id / order / label，且没有 inject 面（组件自己拿 form）',
    headerEntry.options.id === 'sound-notify'
    && Number.isFinite(headerEntry.options.order)
    && headerEntry.options.label === '提示音'
    && headerEntry.options.inject === undefined,
    JSON.stringify(headerEntry.options))
  const writesBefore = pageWrites.length
  const headerTree = headerEntry.component({ sessionId: 'session-from-header' })
  check('渲染出 span[data-sound-notify]',
    headerTree.type === 'span' && headerTree.props['data-sound-notify'] === '', JSON.stringify(headerTree.type))
  check('渲染出三个开关 + 一枚试听按钮 + 常显音量状态',
    headerTree.children.length === 5 && headerTree.children[4].props['data-sound-notify-header-status'] === '',
    String(headerTree.children.length))
  const toggleLabels = ['提示音总开关', '一轮失败（error / blocked / max-tokens）时响', '等待你出手（审批 / 提问）时响']
  headerTree.children.slice(0, 3).forEach((button, index) => {
    const key = ['enabled', 'failure', 'attention'][index]
    const current = pageForm.getSnapshot().value[key]
    check('第 ' + (index + 1) + ' 枚开关有完整无障碍名称 + aria-pressed 状态',
      button.props['aria-label'] === toggleLabels[index] && button.props['aria-pressed'] === current
      && button.props.title.includes(current ? '已开启' : '已关闭'), JSON.stringify(button.props))
    button.props.onClick()
    const last = pageWrites[pageWrites.length - 1]
    check('第 ' + (index + 1) + ' 枚经 form.set 写 ' + key + '=' + String(!current),
      pageWrites.length === writesBefore + index + 1 && last !== undefined && last[0] === key && last[1] === !current,
      JSON.stringify(last))
  })
  const headerTestButton = headerTree.children[3]
  check('第 4 枚是试听按钮（无障碍名和悬停说明都带基础音量 65%，aria-describedby 指向状态区）',
    headerTestButton.props['data-sound-notify-test'] === ''
    && headerTestButton.props['aria-label'] === '试听提示音（基础音量 65%，动态音量开）'
    && headerTestButton.props.title.includes('65%')
    && headerTestButton.props['aria-describedby'] === 'sound-notify-header-status'
    && headerTestButton.props.disabled === false,
    JSON.stringify(headerTestButton.props))
  check('头部常显基础音量 65% 与动态状态的 role=status 状态区（不再只有裸图标/悬停提示）',
    headerTree.children[4].props.role === 'status' && headerTree.children[4].props['aria-live'] === 'polite'
    && headerTree.children[4].children.join('') === '基础音量 65% · 动态'
    && headerTree.children[4].props.title.includes('可在插件配置中关闭'), JSON.stringify(headerTree.children[4]))
  const callsBeforeHeaderTest = pageRemoteCalls.length
  const writesBeforeHeaderTest = pageWrites.length
  const updatesBeforeHeaderTest = stateUpdates.length
  headerTestButton.props.onClick()
  check('头部试听在宿主返回前保持试听中（testing=true；收到结果前不先报成功）',
    stateUpdates.slice(updatesBeforeHeaderTest).includes(true)
    && !stateUpdates.slice(updatesBeforeHeaderTest).some((u) => u && u.tone === 'ok'),
    JSON.stringify(stateUpdates.slice(updatesBeforeHeaderTest)))
  await settle()
  check('头部试听在宿主播放真正结束后才收到 ok 结果并结束 testing',
    stateUpdates.slice(updatesBeforeHeaderTest).some((u) => u && u.tone === 'ok' && u.text.includes('试听完成'))
    && stateUpdates.slice(-2).includes(false),
    JSON.stringify(stateUpdates.slice(updatesBeforeHeaderTest)))
  const headerCall = pageRemoteCalls[pageRemoteCalls.length - 1]
  check('头部试听把当前会话 id 传给 remote.commands.execute(/sound-notify-test)',
    pageRemoteCalls.length === callsBeforeHeaderTest + 1 && headerCall !== undefined
    && headerCall.sessionId === 'session-from-header' && headerCall.line === '/sound-notify-test'
    && Array.isArray(headerCall.attachments) && headerCall.attachments.length === 0,
    JSON.stringify(headerCall))
  check('头部试听不写设置', pageWrites.length === writesBeforeHeaderTest)

  const originalGetSnapshot = pageForm.getSnapshot
  try {
    pageForm.getSnapshot = () => ({ status: 'ready', value: { enabled: false, volume: 50, dynamicVolume: true, failure: true, attention: true }, writable: true, revision: 4 })
    const mutedTree = headerEntry.component({ sessionId: 'session-from-header' })
    check('静音时第一枚显示 🔇', mutedTree.children[0].children[0] === '\uD83D\uDD07',
      JSON.stringify(mutedTree.children[0].children))
    check('静音（总开关关）时试听仍可用，悬停说明带基础音量 50%',
      mutedTree.children[3].props.disabled === false && mutedTree.children[3].props.title.includes('50%'),
      JSON.stringify(mutedTree.children[3].props))
    check('总开关关时头部仍常显基础音量 50% 与动态状态', mutedTree.children[4].children.join('') === '基础音量 50% · 动态',
      JSON.stringify(mutedTree.children[4]))
    const noSessionTree = headerEntry.component({})
    check('拿不到 sessionId 时头部试听按钮禁用（不向错误会话发命令）',
      noSessionTree.children[3].props.disabled === true && noSessionTree.children[3].props.title.includes('会话不可用'),
      JSON.stringify(noSessionTree.children[3].props))
    check('无会话时头部状态常显「当前无可用会话」', noSessionTree.children[4].children.join('') === '当前无可用会话',
      JSON.stringify(noSessionTree.children[4]))
    pageForm.getSnapshot = () => ({ status: 'ready', value: { enabled: true, volume: 0, dynamicVolume: true, failure: true, attention: true }, writable: true, revision: 5 })
    const zeroTree = headerEntry.component({ sessionId: 'session-from-header' })
    check('音量 0% 时头部试听按钮禁用并提示调高音量',
      zeroTree.children[3].props.disabled === true && zeroTree.children[3].props.title.includes('0%'),
      JSON.stringify(zeroTree.children[3].props))
    check('音量 0% 时头部常显「音量 0% · 试听停用」',
      zeroTree.children[4].children.join('') === '音量 0% · 试听停用', JSON.stringify(zeroTree.children[4]))
    pageForm.getSnapshot = () => ({ status: 'ready', value: { enabled: true, volume: 65, dynamicVolume: false, failure: true, attention: true }, writable: true, revision: 6 })
    const staticTree = headerEntry.component({ sessionId: 'session-from-header' })
    check('关闭动态音量时头部状态只显示「基础音量 65%」，试听无障碍名注明动态音量关',
      staticTree.children[4].children.join('') === '基础音量 65%'
      && staticTree.children[3].props['aria-label'] === '试听提示音（基础音量 65%，动态音量关）',
      JSON.stringify({ status: staticTree.children[4].children, label: staticTree.children[3].props['aria-label'] }))
  } finally {
    pageForm.getSnapshot = originalGetSnapshot
  }
}

console.log('\n[7] 边界：dsh 0.2.x 的加载器只有模块图里的模块（没有 react）')
// 这是 [6] 的加强版：把 require 换成**必抛错**的实现，模拟 0.2.x 的真实模块图。
// 修复前 factory 顶层就 require('react')，这一档会当场炸掉（正是页面 brick 的原因）。
const graphLoader = (spec) => { throw new Error('模块图里没有这个模块：' + spec) }
let graphMod = null
try {
  graphMod = registration.factory(graphLoader)
} catch (error) {
  check('工厂在"require 必抛错"的环境里不抛错', false, String(error && error.message))
}
if (graphMod !== null) {
  check('工厂在"require 必抛错"的环境里不抛错', true)
  check('此时返回的模块仍是完整契约', graphMod.name === 'sound-notify' && typeof graphMod.apply === 'function')
  const graphCtx = {
    effect: () => {},
    slots: { inject: () => { throw new Error('0.2.x 路径不该注册槽位') }, register: () => {} },
  }
  let graphApplied = true
  const realInfo2 = console.info
  console.info = () => {}
  try { graphMod.apply(graphCtx) } catch (error) { graphApplied = false; console.error(String(error && error.message)) } finally { console.info = realInfo2 }
  check('apply 同样不抛错（0.2.x 走软依赖分支，根本不碰 react）', graphApplied)
}

console.log('\n[8] regression: reading an uninjected Cordis service THROWS (dsh 0.2.x)')
// Real incident (2026-10-16): `const binder = ctx.settingsScope` threw on 0.2.x
// (the service does not exist there), so apply failed -> entry "did not activate"
// -> the whole page showed "Failed to load plugins". The bundle must read it via
// ctx.get() and tolerate a throwing property read.
const throwingCtx = {
  effect: () => {},
  get: () => undefined,
  slots: { inject: () => {}, register: () => {} },
}
Object.defineProperty(throwingCtx, 'settingsScope', {
  get() { throw new Error('cannot read service settingsScope without inject') },
})
let throwingApplied = true
const realInfo3 = console.info
console.info = () => {}
try {
  const m8 = registration.factory((spec) => { throw new Error('no module ' + spec) })
  m8.apply(throwingCtx)
} catch (error) {
  throwingApplied = false
  console.error('  [8] threw: ' + String(error && error.message))
} finally { console.info = realInfo3 }
check('settingsScope 读取抛错时 apply 也不抛错（0.2.x 真实事故）', throwingApplied)
const codeForServiceRead = codeOnly.includes("ctx.get('settingsScope')") || codeOnly.includes('ctx.get("settingsScope")')
check('服务是通过 ctx.get("settingsScope") 安全读取的', codeForServiceRead)
console.log('\n' + (failures === 0 ? '全部通过 ✔' : failures + ' 项失败 ✖'))
process.exit(failures === 0 ? 0 : 1)
