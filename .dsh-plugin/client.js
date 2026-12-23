/**
 * sound-notify 浏览器半：会话头部工具位上的三个小开关。
 *
 * 这是**手写产物**，没有构建步骤——契约就是 `window.__ModuleLoader__.load({ id, factory })`，
 * factory 返回 `{ name, inject, apply }`，与 esbuild 打出来的 bundle 完全同形（见
 * dsh-client-modules 的 lazy CJS 模型：执行脚本只登记 factory，模块体副作用在物化时才跑）。
 *
 * 挂在 `conversation.session.header.utilities`（kind: list，scope: session）——**正常文档流里的座位**，
 * 因此**结构上不可能压住框架自己的控件**。
 *
 * 为什么不挂 shell.overlay：那是给徽标/提示用的**点击穿透浮层**，条目一旦 opt 回指针事件就会盖住
 * 下面的东西——本插件第一版就挂在那儿，`left:14px;bottom:14px` 正好压住侧边栏底部的「设置」入口，
 * 把主人的设置按钮挡没了。这个教训记在这儿，别再犯。
 *
 * 与宿主半的通道（两版 dsh 不一样）：
 *   0.1.x — 宿主用 `ctx.settings.installSection()` 注册 `sound-notify` 命名空间，这里用
 *           `ctx.settingsScope.bind()` 读写它：点一下就把开关写进宿主设置文档，立刻生效、不用重启。
 *   0.2.x — `settingsScope` 服务与 `installSection` 都已移除。宿主半导出条目 `Config`
 *           （三个 `.volatile()` 布尔），`dsh-settings.describe()` 因此**会**把这个命名空间
 *           交给浏览器；但 0.2.x 的设置界面**没有任何「按命名空间自动生成页面」的通用代码**——
 *           每个命名空间的页面都必须由**客户端插件自己**注册。所以这里注册**三个**入口：
 *             ① `settings.plugins.tab`（设置 → 内置插件 → 提示音）
 *             ② `plugins.row.config`（插件管理页那枚「配置 sound-notify」chevron）
 *             ③ `conversation.session.header.utilities`（**会话头部右侧的三枚快捷按钮**）
 *           ①②③ 全部走同一个表单模型 `ctx.configForms.get('sound-notify')`，
 *           写回走 remote.settings 的用户补丁层。
 *           （2026-10-16 实测依据：describe() 响应体里已有 `{"ns":"sound-notify",
 *           "autoGenerate":true,...}`，但界面里既没有入口也没有页面；插件管理页的
 *           `configureRow` 按钮另有一道客户端注册门槛 `plugins.row.config`。）
 *           （2026-10-17 补：③ 本是 0.1.x 时代最顺手的入口，0.2.x 移植时被漏掉，
 *           已用同一个 form 模型补回——见 registerModernSurfaces 里的 HeaderQuickControl。）
 *
 * 所有副作用都在 factory 闭包内、且被 try/catch 包住：这个文件坏掉也只该是「开关不出现」，
 * 绝不能把 GUI 的启动带崩。
 */
window.__ModuleLoader__.load({
  id: 'sound-notify',
  factory: (require) => {
    // ⚠⚠ 绝对不要在这里 require('react')！
    // dsh 0.2.x 的客户端模块图里**没有 react 这个模块**（官方客户端 bundle 都是 esbuild 把 React
    // 打进去的，从不向加载器要）。工厂顶层 require 一旦抛错，这个条目就 "did not activate"，
    // 而 0.2.x 把「有客户端条目没激活」当作 **web 启动失败** —— 整页只会显示
    // "Failed to load plugins / sound-notify: failed"（2026-10-16 实际踩到，页面直接不可用）。
    // React 只在 0.1.x 的头部开关路径上需要，所以推迟到 apply 里、确认 settingsScope 存在后再取。

    const name = 'sound-notify'
    // 只声明真正必需的硬依赖。`settingsScope` **不能**写进来：dsh 0.2.x 已经没有这个服务，
    // 声明了本站插件会永远 pending（图形界面里就是「插件不生效」）。
    // 它在新版是**软依赖**（见 apply：拿不到就只做样式注入并直接返回）。
    const inject = []
    const NAMESPACE = 'sound-notify'
    // 会话头部右侧的工具位。两版 dsh 同名（0.2.1-alpha.4 实测仍在，官方 open-in-app /
    // schedule / session-log-export 都占这个座位）。
    const SLOT = 'conversation.session.header.utilities'

    /** 设置通道没就绪时的乐观默认值（与宿主 schema 的默认一致）。 */
    const DEFAULT_VIEW = { enabled: true, volume: 100, dynamicVolume: true, failure: true, attention: true }
    const DEFAULT_VOLUME = 100
    const VOLUME_MIN = 0
    const VOLUME_MAX = 100
    const VOLUME_STEP = 5

    /** 把可能缺失/畸形的音量收敛到合法整数显示（旧 profile 没有 volume 字段时按 100 处理）。 */
    const volumeOf = (value) => (
      typeof value === 'number' && Number.isFinite(value)
        ? Math.min(VOLUME_MAX, Math.max(VOLUME_MIN, value))
        : DEFAULT_VOLUME
    )

    /** 去掉无意义的小数尾巴（100、65、62.5），给标签/提示用。 */
    const formatVolume = (value) => String(Math.round(volumeOf(value) * 10) / 10)

    /** 三个开关：图标、提示语。图标本身就表达状态（关掉时变暗）。 */
    const BUTTONS = [
      { key: 'enabled', on: '\uD83D\uDD0A', off: '\uD83D\uDD07', label: '提示音总开关' },
      { key: 'failure', on: '\u26A0', off: '\u26A0', label: '一轮失败（error / blocked / max-tokens）时响' },
      { key: 'attention', on: '?', off: '?', label: '等待你出手（审批 / 提问）时响' },
    ]

    /** 配置页分项试听：与宿主 MANUAL_TEST_SLOTS 一致，每项使用自己当前配置的 WAV。 */
    const PREVIEW_SOUNDS = [
      { slot: 'mainTurnEnd', label: '完成提示', title: '完成提示音' },
      { slot: 'subagentTurnEnd', label: '子代理完成', title: '子代理完成提示音' },
      { slot: 'turnFailure', label: '失败告警', title: '失败告警音' },
      { slot: 'approval', label: '权限审批', title: '权限审批提示音' },
      { slot: 'question', label: '选项提示', title: '选项 / 提问提示音' },
    ]

    const CSS = `
[data-sound-notify] { display: inline-flex; align-items: center; gap: 4px; }
[data-sound-notify] button {
  display: inline-flex; align-items: center; justify-content: center;
  width: 30px; height: 28px; padding: 0;
  border: 1px solid transparent; border-radius: 7px;
  background: transparent; color: inherit;
  font: inherit; font-size: 13px; line-height: 1;
  cursor: pointer;
  transition: opacity .15s ease, border-color .15s ease, background .15s ease;
}
[data-sound-notify] button:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.45));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08));
}
[data-sound-notify] button.is-off { opacity: .35; }
[data-sound-notify] button:disabled { opacity: .25; cursor: default; }
[data-sound-notify] button.is-pending { opacity: .55; }
[data-sound-notify] button.is-error { color: var(--dsw-alias-state-error-primary, #d9534f); }
[data-sound-notify-header-status] {
  margin-left: 2px; font-size: 11px; line-height: 16px; white-space: nowrap;
  color: var(--dsw-alias-label-secondary, currentColor);
}
[data-sound-notify-header-status][data-tone="error"] { color: var(--dsw-alias-state-error-primary, #d9534f); }
[data-sound-notify] button:focus-visible,
[data-sound-notify-test-button]:focus-visible,
[data-sound-notify-volume-input]:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, currentColor);
  outline-offset: 2px;
}
[data-sound-notify-test-button], [data-sound-notify-preview-button] {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 30px; padding: 5px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45)); border-radius: 7px;
  background: transparent; color: inherit; font: inherit; font-size: 13px; line-height: 18px;
  cursor: pointer; transition: border-color .15s ease, background .15s ease, opacity .15s ease;
}
[data-sound-notify-preview-button]:hover:not(:disabled) {
  border-color: var(--dsw-alias-brand-primary, currentColor);
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08));
}
[data-sound-notify-preview-button]:disabled { opacity: .45; cursor: default; }
[data-sound-notify-volume-input] { accent-color: var(--dsw-alias-brand-primary, currentColor); }
`

    /** 注入样式（幂等：HMR 重跑不重复插）。 */
    function injectStyles(ctx) {
      if (document.querySelector('style[data-sound-notify-style]') !== null) return
      const style = document.createElement('style')
      style.setAttribute('data-sound-notify-style', '')
      style.setAttribute('data-plugin', 'sound-notify')
      style.textContent = CSS
      document.head.append(style)
      ctx.effect(() => () => { style.remove() }, 'sound-notify: styles')
    }

    /**
     * 0.2.x：把三个开关接到三个入口上——设置页、插件管理页、以及**会话头部快捷按钮**。
     *
     * 为什么必须自己注册：0.2.x 的设置界面里**没有**「有命名空间就自动生成页面」的实现。
     * `describe()` 只会把命名空间交给浏览器（宿主半导出带 `.volatile()` 的 Config 就够了），
     * 页面本身由客户端插件自己注册——官方包一律走
     * `ctx.configForms.get/whileServed(...)` + `ctx.slots.register(...)`
     * （例：dsh-client-ui-settings-shell 的 shell 页、实验包 cot-translation 的 `plugins.bundle.config` 页）。
     * 插件管理页那枚「配置 {name}」按钮另有一道门槛：必须在 `plugins.row.config` 里
     * 用 `"<包名>#<rowId>"` 注册过条目，它才会出现。
     *
     * @param ctx - client 根上下文。
     */
    function registerModernSurfaces(ctx) {
      // 延迟注入：`configForms` 由 @deepseek-ai/dsh-client-ui-settings 提供，到达时间晚于本条目。
      // 写进模块的 inject 会让本条目 pending → 0.2.x 判「客户端条目未激活」→ **整页 brick**。
      if (typeof ctx.inject !== 'function') {
        console.warn('[sound-notify] ctx.inject 不可用，设置页不注册')
        return
      }
      // 手动试听走宿主注册的 `/sound-notify-test` 命令。`remote.commands` 是 DSH 生成的 RPC 命名空间，
      // 与设置 UI 一样只做软依赖：拿不到时按钮仍渲染，点击会给出「试听通道尚未就绪」而不是把整页带崩。
      let executeRemoteCommand = null
      // 必须先注入 `remote` 根服务，生成出来的 `remote.commands` 才能从同一个子上下文读到。
      ctx.inject(['remote', 'remote.commands'], (remoteCtx) => {
        try {
          const commands = remoteCtx.remote && remoteCtx.remote.commands
          if (commands !== null && commands !== undefined && typeof commands.execute === 'function') {
            executeRemoteCommand = (sessionId, line, attachments) => commands.execute(sessionId, line, attachments)
          }
        } catch (error) {
          console.warn('[sound-notify] 试听通道初始化失败：', error)
        }
      })

      /** 拿到执行宿主斜杠命令的 RPC；已通过软注入拿到就复用，否则用 ctx.get 安全兜底。 */
      function commandExecutor() {
        if (executeRemoteCommand !== null) return executeRemoteCommand
        try {
          const remote = typeof ctx.get === 'function' ? ctx.get('remote') : undefined
          const commands = remote && remote.commands
          if (commands !== null && commands !== undefined && typeof commands.execute === 'function') {
            executeRemoteCommand = (sessionId, line, attachments) => commands.execute(sessionId, line, attachments)
            return executeRemoteCommand
          }
        } catch {
          // 通道未就绪：交给调用方显示可操作的提示。
        }
        return null
      }

      /**
       * 调一次和斜杠命令完全相同的宿主入口（只用主会话 id 作 RPC 接收者，不向模型发消息）。
       * `slot` 省略或为 mainTurnEnd 时不带参数（兼容旧宿主）；其它分项用同一个命令的白名单参数。
       * 始终 resolve 为 `{ ok, text }`，组件只负责展示。
       */
      async function runManualTest(sessionId, slot) {
        if (typeof sessionId !== 'string' || sessionId === '') {
          return { ok: false, text: '当前没有可用的会话，请先打开或新建一个会话再试听。' }
        }
        const execute = commandExecutor()
        if (execute === null) return { ok: false, text: '试听通道尚未就绪，请稍后重试。' }
        try {
          const selected = PREVIEW_SOUNDS.find((item) => item.slot === slot)
          const line = selected === undefined || selected.slot === 'mainTurnEnd'
            ? '/sound-notify-test'
            : '/sound-notify-test ' + selected.slot
          const response = await execute(sessionId, line, [])
          if (response === null || response === undefined || response.ok !== true) {
            const error = response && response.error
            return { ok: false, text: '试听请求失败：' + (error && error.message ? String(error.message) : '宿主未返回结果') }
          }
          if (response.value === null || response.value === undefined) {
            return { ok: false, text: '宿主尚未注册试听命令，请确认 sound-notify 已更新并重新加载。' }
          }
          const result = response.value.result
          if (result && result.kind === 'success') {
            return { ok: true, text: typeof result.text === 'string' && result.text !== '' ? result.text : '已触发试听。' }
          }
          if (result && result.kind === 'error') {
            return { ok: false, text: typeof result.text === 'string' && result.text !== '' ? result.text : '试听失败。' }
          }
          return { ok: false, text: '宿主返回了无法识别的试听结果。' }
        } catch (error) {
          return { ok: false, text: '试听请求失败：' + (error && typeof error.message === 'string' ? error.message : String(error)) }
        }
      }

      ctx.inject(['slots', 'configForms'], (child) => {
        try {
          // react 是平台种子模块（dsh-web-frontend 的 staticModules 里就有 react / react/jsx-runtime），
          // 但只在真正要渲染时才取；取不到就安静放弃，绝不把整页带崩。
          // loadReact() 定义在 apply 之后：见那里的注释（保住「第一个 require 在 apply 之内」的不变式）。
          const React = loadReact()
          if (React === null) return

          const form = child.configForms.get(NAMESPACE)
          if (form === null || form === undefined) {
            console.warn('[sound-notify] 没有 sound-notify 设置命名空间，设置页不注册')
            return
          }

          /** 订阅设置命名空间快照（普通 useState/useEffect，不依赖 useSyncExternalStore）。 */
          function useSnapshot() {
            const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())
            React.useEffect(() => {
              setSnapshot(form.getSnapshot())
              return form.subscribe(() => setSnapshot(form.getSnapshot()))
            }, [])
            return snapshot
          }

          const ROW = { display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '9px 0', cursor: 'pointer' }
          const BOX = { marginTop: '2px', width: '16px', height: '16px', flex: '0 0 auto' }
          const NAME = { fontSize: '13px', lineHeight: '20px', fontWeight: '500' }
          const HINT = { display: 'block', fontSize: '12px', lineHeight: '18px', opacity: '.65', fontWeight: '400' }

          const HINTS = {
            enabled: '自动提示全关：一轮结束、失败、等待你出手都不再响（手动试听仍可用）',
            failure: '一轮以 error / blocked / max-tokens 结束时响（与「干完了」音色分开）',
            attention: '审批、提问这类「在等你出手」的事件发生时响',
          }

          /** 设置页正文：音量 + 三个开关 + 试听，直接读写 sound-notify 命名空间。 */
          function SoundNotifySettingsPage(props) {
            const snapshot = useSnapshot()
            const value = (snapshot && snapshot.value) || {}
            const writable = snapshot !== undefined && snapshot.status === 'ready' && snapshot.writable === true
            const volume = volumeOf(value.volume)
            const volumeLabel = formatVolume(volume)
            const dynamicOn = value.dynamicVolume !== false
            const [feedback, setFeedback] = React.useState(null)
            const [testing, setTesting] = React.useState(false)
            const [testingSlot, setTestingSlot] = React.useState(null)
            const sessionId = props && typeof props.fallbackSessionId === 'string' && props.fallbackSessionId !== ''
              ? props.fallbackSessionId
              : (props && typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined)

            const write = (key, next) => {
              try {
                const pending = form.set(key, next)
                if (pending !== undefined && typeof pending.then === 'function') {
                  pending.then((accepted) => {
                    if (accepted === false) setFeedback({ tone: 'error', text: '设置未被宿主接受，已保留原值。' })
                  }, (error) => {
                    console.warn('[sound-notify] 写入设置失败：', error)
                    setFeedback({ tone: 'error', text: '保存失败：' + (error && error.message ? String(error.message) : String(error)) })
                  })
                }
              } catch (error) {
                console.warn('[sound-notify] 写入设置抛错：', error)
                setFeedback({ tone: 'error', text: '保存失败：' + (error && error.message ? String(error.message) : String(error)) })
              }
            }

            const onVolumeInput = (event) => {
              const next = Number(event.target.value)
              if (!Number.isFinite(next)) return
              setFeedback(null)
              write('volume', Math.min(VOLUME_MAX, Math.max(VOLUME_MIN, next)))
            }

            const testDisabled = testing || volume <= VOLUME_MIN || sessionId === undefined
            const previewTitle = (item) => {
              if (testing) return testingSlot === item.slot ? '正在试听…' : '正在试听另一种提示音，请稍候…'
              if (volume <= VOLUME_MIN) return '当前音量为 0%，请先调高音量再试听'
              if (sessionId === undefined) return '请先打开或新建一个会话再试听'
              return '试听' + item.title + '（基础音量 ' + volumeLabel + '%，动态音量' + (dynamicOn ? '开' : '关') + '）'
            }

            const handleTest = (slot) => {
              const selected = PREVIEW_SOUNDS.find((item) => item.slot === slot)
              if (testing || selected === undefined) return
              setTesting(true)
              setTestingSlot(selected.slot)
              setFeedback({ tone: 'info', text: '正在试听' + selected.title + '…' })
              runManualTest(sessionId, selected.slot).then((outcome) => {
                setTesting(false)
                setTestingSlot(null)
                setFeedback({ tone: outcome.ok ? 'success' : 'error', text: outcome.text })
              }, (error) => {
                setTesting(false)
                setTestingSlot(null)
                setFeedback({ tone: 'error', text: '试听请求失败：' + String(error) })
              })
            }

            const rows = BUTTONS.map((item) => React.createElement('label', { key: item.key, style: ROW }, [
              React.createElement('input', {
                key: 'box',
                type: 'checkbox',
                style: BOX,
                checked: value[item.key] !== false,
                disabled: !writable,
                'aria-label': item.label,
                onChange: (event) => { write(item.key, event.target.checked) },
              }),
              React.createElement('span', { key: 'text', style: NAME }, [
                React.createElement('span', { key: 'name' }, item.label),
                React.createElement('span', { key: 'hint', style: HINT }, HINTS[item.key] || ''),
              ]),
            ]))

            const volumeBlock = React.createElement('div', {
              key: 'volume',
              'data-sound-notify-volume': '',
              style: { padding: '6px 0 8px', maxWidth: '480px' },
            }, [
              React.createElement('div', {
                key: 'head',
                style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '12px' },
              }, [
                React.createElement('span', { key: 'label', style: NAME }, '提示音音量'),
                React.createElement('span', {
                  key: 'value',
                  'data-sound-notify-volume-value': '',
                  style: { fontSize: '13px', fontVariantNumeric: 'tabular-nums', fontWeight: '600' },
                }, volumeLabel + '%'),
              ]),
              React.createElement('input', {
                key: 'slider',
                type: 'range',
                min: VOLUME_MIN,
                max: VOLUME_MAX,
                step: VOLUME_STEP,
                value: volume,
                disabled: !writable || testing,
                'data-sound-notify-volume-input': '',
                'aria-label': '提示音音量',
                'aria-valuetext': volumeLabel + '%',
                'aria-describedby': 'sound-notify-volume-hint',
                onChange: onVolumeInput,
                style: { display: 'block', width: '100%', margin: '4px 0', cursor: writable && !testing ? 'pointer' : 'default' },
              }),
              React.createElement('span', { key: 'hint', id: 'sound-notify-volume-hint', style: HINT },
                dynamicOn
                  ? '只影响提示音，不改变系统音量；0% 为静音。动态开启时这是基础音量。'
                  : '只影响提示音，不改变系统音量；0% 为静音。'),
            ])

            const dynamicRow = React.createElement('label', {
              key: 'dynamicVolume',
              'data-sound-notify-dynamic': '',
              style: { ...ROW, padding: '6px 0 9px', maxWidth: '620px' },
            }, [
              React.createElement('input', {
                key: 'box',
                type: 'checkbox',
                style: BOX,
                checked: dynamicOn,
                disabled: !writable,
                'data-sound-notify-dynamic-input': '',
                'aria-label': '动态音量',
                'aria-describedby': 'sound-notify-dynamic-hint',
                onChange: (event) => {
                  setFeedback(null)
                  write('dynamicVolume', event.target.checked)
                },
              }),
              React.createElement('span', { key: 'text', style: NAME }, [
                React.createElement('span', { key: 'name' }, '动态音量：按背景声自动增强提示音'),
                React.createElement('span', {
                  key: 'hint',
                  id: 'sound-notify-dynamic-hint',
                  style: HINT,
                }, '以基础音量为下限，仅在需要时提高：峰值至少为测得背景峰值的 2 倍（约\u00A0+6\u00A0dB），短促、尖峰高的提示音还会按平均能量补足；最高到不削波的安全上限。背景很响时可能仍盖不过；不改系统音量或其它应用音量，也不会解除系统静音。'),
              ]),
            ])

            const idleNotice = volume <= VOLUME_MIN
              ? '当前音量为 0%，请先调高音量再试听。'
              : sessionId === undefined
                ? '请先打开或新建一个会话再试听。'
                : null
            const noticeText = feedback === null ? idleNotice : feedback.text
            const noticeTone = feedback === null ? 'idle' : feedback.tone
            const feedbackColor = noticeTone === 'error'
              ? 'var(--dsw-alias-state-error-primary, #d9534f)'
              : 'var(--dsw-alias-label-secondary, currentColor)'
            const previewButtons = PREVIEW_SOUNDS.map((item) => {
              const active = testingSlot === item.slot
              const previewProps = {
                key: item.slot,
                type: 'button',
                'data-sound-notify-preview-button': '',
                'data-sound-notify-preview-slot': item.slot,
                disabled: testDisabled,
                title: previewTitle(item),
                'aria-label': active
                  ? '正在试听' + item.title + '…'
                  : '试听' + item.title + '（基础音量 ' + volumeLabel + '%，动态音量' + (dynamicOn ? '开' : '关') + '）',
                'aria-busy': active ? 'true' : undefined,
                'aria-describedby': noticeText !== null ? 'sound-notify-test-feedback' : undefined,
                onClick: () => handleTest(item.slot),
              }
              if (item.slot === 'mainTurnEnd') previewProps['data-sound-notify-test-button'] = ''
              return React.createElement('button', previewProps, active ? '试听中…' : '试听' + item.label)
            })
            const testBlock = React.createElement('div', {
              key: 'test',
              'data-sound-notify-test-area': '',
              style: { padding: '6px 0 0' },
            }, [
              React.createElement('div', {
                key: 'label',
                style: { marginBottom: '6px', fontSize: '13px', lineHeight: '20px', fontWeight: '600' },
              }, '分项试听'),
              React.createElement('div', {
                key: 'buttons',
                style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px' },
              }, previewButtons),
              noticeText === null
                ? null
                : React.createElement('div', {
                  key: 'feedbackRow',
                  style: { marginTop: '8px' },
                }, [
                  React.createElement('span', {
                    key: 'feedback',
                    id: 'sound-notify-test-feedback',
                    'data-sound-notify-feedback': '',
                    'data-tone': noticeTone,
                    role: 'status',
                    'aria-live': 'polite',
                    style: { fontSize: '12px', lineHeight: '18px', color: feedbackColor },
                  }, noticeText),
                ]),
              React.createElement('p', {
                key: 'hint',
                style: { margin: '6px 0 0', fontSize: '12px', lineHeight: '18px', opacity: '.65' },
              }, '每个按钮只试听对应类型当前配置的提示音，使用基础音量与动态音量；不受总开关、分项开关或防抖影响，也不会更改设置。'),
            ])

            const notice = writable
              ? null
              : React.createElement('p', { key: 'notice', style: { margin: '0', fontSize: '12px', opacity: '.7' } },
                snapshot !== undefined && snapshot.status === 'ready' ? '当前 profile 只读。' : '正在读取设置…')

            return React.createElement('div', { 'data-sound-notify-settings': '' }, [
              React.createElement('h3', { key: 'title', style: { margin: '0 0 4px', fontSize: '15px', fontWeight: '600' } }, '提示音'),
              React.createElement('p', { key: 'intro', style: { margin: '0 0 4px', fontSize: '13px', opacity: '.7' } },
                '工作完成提示音：一轮结束、一轮失败、以及等待你出手时分别发声。开关、音量与动态音量改动立即生效，写进本机 profile 的用户补丁层。'),
              notice,
              volumeBlock,
              dynamicRow,
              ...rows,
              testBlock,
            ].filter((node) => node !== null && node !== undefined))
          }

          /** 插件管理页里那一行的摘要（`plugins.row.config` 的 summary 视图）。 */
          function SoundNotifyRowSummary() {
            const snapshot = useSnapshot()
            const value = (snapshot && snapshot.value) || {}
            const on = (key) => value[key] !== false
            return React.createElement('span', { 'data-sound-notify-summary': '' },
              '提示音：' + (on('enabled') ? '已开启' : '已静音')
              + ' · 音量 ' + formatVolume(value.volume) + '%'
              + ' · 动态音量' + (value.dynamicVolume !== false ? '开' : '关')
              + '（失败' + (on('failure') ? '响' : '不响') + '，等待出手' + (on('attention') ? '响' : '不响') + '）')
          }

          /** 分派：摘要视图给一行字，正文视图给完整表单。 */
          function SoundNotifyRowConfig(props) {
            const summary = props !== null && props !== undefined && props.view === 'summary'
            return summary
              ? React.createElement(SoundNotifyRowSummary, props)
              : React.createElement(SoundNotifyRowPage, props)
          }

          /**
           * 插件详情里的配置页是 root 作用域（没有 props.sessionId），但带标准 useSessions hook。
           * 试听只需要一个真实会话 id 作 RPC 接收者；取目录里的第一个，没有会话时按钮会给出提示。
           */
          function SoundNotifyRowPage(props) {
            const safeProps = props === null || props === undefined ? {} : props
            const firstSessionId = typeof safeProps.useSessions === 'function'
              ? safeProps.useSessions((state) => state && Array.isArray(state.ids) ? state.ids[0] : undefined)
              : undefined
            return React.createElement(SoundNotifySettingsPage,
              Object.assign({}, safeProps, { fallbackSessionId: firstSessionId }))
          }

          // 注册到「设置 → 内置插件」下的一页；slots 同样延迟注入。
          child.slots.inject('settings.plugins.tab', () => child.slots.register({
            name: 'settings.plugins.tab',
            id: NAMESPACE,
            order: 30,
            label: '提示音',
          }, SoundNotifySettingsPage))

          // 第二个入口：插件管理页（插件 → sound-notify → 「配置 sound-notify」）。
          // 那枚 chevron 只在 `plugins.row.config` 里注册过 `<包名>#<rowId>` 时才出现。
          // rowId 是**补丁 compose 之后**的行 id（宿主 dsh-plugin-manager.declaredRows：
          // `rowId: row.id`），即补丁里写的那个 id —— sound-notify；
          // 而页面 DOM 上的 `data-plugin-row` 用的是 entryId（0.2.1-alpha.4 实测为
          // `include:sound-notify`）。两个键都注册：对不上的那个永远不会被 owner 渲染。
          for (const rowKey of ['sound-notify#sound-notify', 'sound-notify#include:sound-notify']) {
            child.slots.inject('plugins.row.config', () => child.slots.register({
              name: 'plugins.row.config',
              key: rowKey,
              order: 30,
              label: '提示音',
            }, SoundNotifyRowConfig))
          }

          /**
           * 会话头部右侧的三枚快捷开关 + 一枚试听按钮（0.2.x 版）。
           *
           * 开关仍是 0.1.x 那个 `QuickControl` 的外观与写入语义，只是数据源换成同一个
           * `form`（`ctx.configForms`）。试听按钮拿到该会话标准 props 的 `sessionId`，
           * 调用与 `/sound-notify-test` 完全相同的 Host 命令。
           */
          function HeaderQuickControl(props) {
            const snapshot = useSnapshot()
            const value = (snapshot && snapshot.value) || DEFAULT_VIEW
            const writable = snapshot !== undefined && snapshot.status === 'ready' && snapshot.writable === true
            const volume = volumeOf(value.volume)
            const volumeLabel = formatVolume(volume)
            const dynamicOn = value.dynamicVolume !== false
            const sessionId = props && typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined
            const [testing, setTesting] = React.useState(false)
            const [testNotice, setTestNotice] = React.useState(null)
            React.useEffect(() => { setTestNotice(null) }, [volume, dynamicOn])
            React.useEffect(() => {
              if (testNotice === null) return undefined
              const timer = setTimeout(() => setTestNotice(null), testNotice.tone === 'ok' ? 2600 : 8000)
              return () => clearTimeout(timer)
            }, [testNotice])

            const write = (key, next) => {
              try {
                const pending = form.set(key, next)
                if (pending !== undefined && typeof pending.catch === 'function') {
                  pending.catch((error) => { console.warn('[sound-notify] 写入设置失败：', error) })
                }
              } catch (error) {
                console.warn('[sound-notify] 写入设置抛错：', error)
              }
            }

            const buttons = BUTTONS.map((item) => {
              const on = value[item.key] !== false
              return React.createElement('button', {
                key: item.key,
                type: 'button',
                className: on ? '' : 'is-off',
                disabled: !writable,
                'aria-label': item.label,
                'aria-pressed': on,
                title: (on ? '已开启：' : '已关闭：') + item.label
                  + (writable ? '' : snapshot !== undefined && snapshot.status === 'ready' ? '（只读）' : '（设置通道未就绪）'),
                onClick: () => write(item.key, !on),
              }, on ? item.on : item.off)
            })

            const handleTest = () => {
              if (testing) return
              setTesting(true)
              setTestNotice(null)
              runManualTest(sessionId).then((outcome) => {
                setTesting(false)
                let short = '试听完成'
                if (outcome.ok) {
                  if (outcome.text.includes('已达安全上限')) short = '已达上限'
                  else if (outcome.text.includes('未测得背景音')) short = '按基础音量播放'
                } else if (outcome.text.includes('系统输出处于静音')) {
                  short = '系统静音'
                } else {
                  short = outcome.text.split('。')[0].slice(0, 36)
                }
                setTestNotice({ tone: outcome.ok ? 'ok' : 'error', text: outcome.text, short })
              }, (error) => {
                setTesting(false)
                const text = '试听请求失败：' + String(error)
                setTestNotice({ tone: 'error', text, short: text.slice(0, 36) })
              })
            }

            const testDisabled = testing || volume <= VOLUME_MIN || sessionId === undefined
            const testError = testNotice !== null && testNotice.tone === 'error' ? testNotice.text : null
            const testTitle = testing
              ? '正在试听…'
              : testError !== null
                ? testError
                : volume <= VOLUME_MIN
                  ? '当前音量为 0%，请到插件配置里调高音量'
                  : sessionId === undefined
                    ? '当前会话不可用'
                    : '试听提示音（基础音量 ' + volumeLabel + '%，动态音量' + (dynamicOn ? '开' : '关') + '）'
            const testButton = React.createElement('button', {
              key: 'test',
              type: 'button',
              className: testing ? 'is-pending' : (testError !== null ? 'is-error' : ''),
              disabled: testDisabled,
              title: testTitle,
              'aria-label': testing ? '正在试听提示音' : '试听提示音（基础音量 ' + volumeLabel + '%，动态音量' + (dynamicOn ? '开' : '关') + '）',
              'aria-busy': testing ? 'true' : undefined,
              'aria-describedby': 'sound-notify-header-status',
              'data-sound-notify-test': '',
              onClick: handleTest,
            }, testing ? '\u2026' : '\u25B6')

            const idleStatus = volume <= VOLUME_MIN
              ? '音量 0% · 试听停用'
              : sessionId === undefined
                ? '当前无可用会话'
                : '基础音量 ' + volumeLabel + '%' + (dynamicOn ? ' · 动态' : '')
            const statusText = testing
              ? '试听中…'
              : testNotice === null
                ? idleStatus
                : testNotice.short
            const statusTone = testing ? 'info' : testNotice === null ? 'idle' : testNotice.tone
            const statusSpan = React.createElement('span', {
              key: 'status',
              id: 'sound-notify-header-status',
              role: 'status',
              'aria-live': 'polite',
              'data-sound-notify-header-status': '',
              'data-tone': statusTone,
              title: !testing && testNotice === null && dynamicOn
                ? '动态音量已开启：播放前按背景声自动增强；可在插件配置中关闭'
                : undefined,
            }, statusText)

            return React.createElement('span', { 'data-sound-notify': '' }, [...buttons, testButton, statusSpan])
          }

          // 第三个入口：会话头部右侧的快捷开关。样式复用 injectStyles 注入的
          // `[data-sound-notify] button`（两版共用同一段 CSS）。
          child.slots.inject(SLOT, () => child.slots.register({
            name: SLOT,
            id: 'sound-notify',
            order: 40,
            label: '提示音',
          }, HeaderQuickControl))
        } catch (error) {
          console.warn('[sound-notify] 设置页注册失败：', error)
        }
      })
    }

    /**
     * 客户端插件入口：绑定设置命名空间，把三个开关注册进会话头部的工具位。
     *
     * 两版 dsh 的差别都在这里：
     *   0.1.x — 有 `ctx.settingsScope` 服务：绑定宿主注册的 `sound-notify` 命名空间，
     *           头部三个开关读写它，宿主侧 installSection 立刻生效。
     *   0.2.x — `settingsScope` 服务**已被移除**。三个开关改由本文件注册的三个入口提供
     *           （设置 → 内置插件 → 提示音；插件管理页的「配置 sound-notify」；
     *           **会话头部右侧的快捷按钮**），表单读写走 `ctx.configForms` ↔ `remote.settings`：
     *           见 registerModernSurfaces。
     * @param ctx - client 根上下文。
     */
    function apply(ctx) {
      try {
        injectStyles(ctx)
      } catch (error) {
        console.warn('[sound-notify] 样式注入失败：', error)
      }

      // 0.2.x trap: in Cordis, READING a service that was not injected THROWS
      // (it does not return undefined), so `const binder = ctx.settingsScope`
      // failed the whole apply -> entry "did not activate" -> the page bricked.
      // Read it through ctx.get() instead, and keep a guarded fallback for 0.1.x.
      let binder = null
      try { binder = typeof ctx.get === 'function' ? ctx.get('settingsScope') : ctx.settingsScope } catch (error) { binder = null }
      if (binder === null || binder === undefined) { try { binder = ctx.settingsScope } catch (error) { binder = null } }
      if (binder === null || binder === undefined || typeof binder.bind !== 'function') {
        // 0.2.x：没有 settingsScope。三个开关注册到三个入口：
        //   ① 设置 → 内置插件 → 提示音（设置页）
        //   ② 插件管理页那枚「配置 sound-notify」
        //   ③ 会话头部右侧的三枚快捷按钮（0.1.x 时代最顺手的那个，已补回）
        // 表单读写走 configForms ↔ remote.settings（写进 profile 用户补丁层）。
        console.info('[sound-notify] dsh 0.2.x：提示音开关、音量与试听已注册到 设置页 / 插件管理页 / 会话头部快捷按钮')
        registerModernSurfaces(ctx)
        return
      }

      // 只有 0.1.x 会走到这里。React 必须**在这一步之后**才 require：
      // 0.2.x 的模块图里没有 react（见工厂顶部说明），提前取会让整个条目激活失败。
      let React = null
      try {
        React = require('react')
      } catch (error) {
        console.warn('[sound-notify] 取不到 react，头部开关不注册：', error)
        return
      }

      /** 订阅设置命名空间快照（不依赖 useSyncExternalStore，任何带 hooks 的 React 都能跑）。 */
      function useSnapshot(scope) {
        const [snapshot, setSnapshot] = React.useState(() => scope.getSnapshot())
        React.useEffect(() => {
          setSnapshot(scope.getSnapshot())
          return scope.subscribe(() => setSnapshot(scope.getSnapshot()))
        }, [scope])
        return snapshot
      }

      /** 头部工具位上的三个开关。 */
      function QuickControl(props) {
        const scope = props.settings
        const snapshot = useSnapshot(scope)

        const value = (snapshot && snapshot.value) || DEFAULT_VIEW
        const ready = snapshot !== undefined && snapshot.status === 'ready'
        const writable = ready && snapshot.writable === true

        const write = (field, next) => {
          try {
            const pending = scope.set(field, next)
            if (pending !== undefined && typeof pending.catch === 'function') {
              pending.catch((error) => { console.warn('[sound-notify] 写入设置失败：', error) })
            }
          } catch (error) {
            console.warn('[sound-notify] 写入设置抛错：', error)
          }
        }

        const buttons = BUTTONS.map((item) => {
          const on = value[item.key] !== false
          return React.createElement('button', {
            key: item.key,
            type: 'button',
            className: on ? '' : 'is-off',
            disabled: !writable,
            'aria-label': item.label,
            'aria-pressed': on,
            title: (on ? '已开启：' : '已关闭：') + item.label
              + (writable ? '' : ready ? '（只读）' : '（设置通道未就绪）'),
            onClick: () => write(item.key, !on),
          }, on ? item.on : item.off)
        })

        return React.createElement('span', { 'data-sound-notify': '' }, buttons)
      }

      let scope = null
      try {
        scope = binder.bind({ namespace: NAMESPACE })
      } catch (error) {
        console.warn('[sound-notify] settingsScope.bind 失败，快捷控制不注册：', error)
        return
      }

      // ⚠ `slots` 必须用**延迟注入**，不能写进模块的 inject 列表：
      // 0.2.x 的客户端模块是分批下发的，提供 `slots` 的 @deepseek-ai/dsh-client-ui-renderer
      // 在一个**更大的批次**里、比本模块晚到达。若把它写进 inject，本条目会在服务就绪前
      // 就被判为 pending → 启动检查报 "1 entry did not activate" → **整页 brick**
      // （2026-10-16 实测：工厂已 entered 但 apply 从未被调用，正是这个原因）。
      // 延迟注入则让回调在服务真正到位时才跑，条目本身立刻激活。
      if (typeof ctx.inject !== 'function') {
        console.warn('[sound-notify] ctx.inject 不可用，头部开关不注册')
        return
      }
      ctx.inject(['slots'], (child) => {
        try {
          child.slots.inject(SLOT, () => child.slots.register({
            name: SLOT,
            id: 'sound-notify',
            order: 40,
            label: '提示音',
            inject: () => ({ settings: scope }),
          }, QuickControl))
        } catch (error) {
          console.warn('[sound-notify] 头部开关注册失败：', error)
        }
      })
    }

    /**
     * 取 React（dsh 客户端模块图的**平台种子模块**之一）。
     *
     * 为什么这个函数定义在 apply 之后：本 bundle 的铁律是「**工厂顶层不得 require 任何模块**」——
     * 顶层 require 一旦抛错，条目就 "did not activate"，0.2.x 把「有客户端条目未激活」
     * 判成 web 启动失败，**整页只剩 Failed to load plugins**（2026-10-16 实测）。
     * scripts/clientcheck.mjs 用「第一个 require( 必须出现在 function apply 之后」来把住这条铁律，
     * 所以这里的 require 也放在 apply 之后（函数声明会提升，调用点在前完全没问题）。
     * @returns React 命名空间，或 null（取不到时只影响设置页，绝不影响宿主与其他功能）。
     */
    function loadReact() {
      try {
        return require('react')
      } catch (error) {
        console.warn('[sound-notify] 取不到 react，设置页不注册：', error)
        return null
      }
    }

    return { name, inject, apply }
  },
})
