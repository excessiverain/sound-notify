# 更新日志

本项目的版本号只用于「日志里能认出跑的是哪一版」——它不发布到 npm，通过 GitHub 仓库直接挂进 dsh 的 profile。

## 0.10.0 — 2026-12-24

**新增：设置界面分项试听——五种提示音可以分别试音。**

- 配置页原单枚试听按钮升级为「分项试听」五枚：**试听完成提示 / 试听子代理完成 / 试听失败告警 / 试听权限审批 / 试听选项提示**，分别对应当前配置的 `mainTurnEnd`、`subagentTurnEnd`、`turnFailure`、`approval`、`question` 五个槽位 WAV。
- 每项使用自己当前配置的 WAV、实时基础音量与动态音量；绕过总开关/分项开关/防抖，不改设置，0% 时全部禁用并保留原因。点击的按钮先进入「正在试听…」，等真实播放子进程退出才结算；期间所有预览按钮与音量滑块禁用防叠播。非主完成音的结果带 `【权限审批提示音】` 等前缀，避免试听结果混淆。
- 按钮有独立 `data-sound-notify-preview-slot` 与包含音色、基础音量、动态状态的 `aria-label`；固定 ID、状态区 `role=status`/`aria-live=polite` 保留。头部 ▶ 保持旧行为（只试听主完成音）。
- `/sound-notify-test` 向后兼容：不带参数仍是主完成音；现在可接一个白名单槽位 `mainTurnEnd | subagentTurnEnd | turnFailure | approval | question`，未知/多余参数返回可用值列表。解析对英文大小写宽容，不接中文别名。
- 实机验证：真实 DSH Desktop 在浏览器音乐下逐个点击五枚按钮，确认分别产生对应槽位 WAV 的真实动态播放；`selfcheck` 通过同一命令逐项真实播放五类音色。测试后 profile 已还原。

## 0.9.0 — 2026-12-24

**修复：真实浏览器音乐背景下，审批/选项共用的 `Windows Balloon.wav` 动态音量几乎不起作用、听感偏弱。**

- 根因：0.8.0 只按数字峰值定目标。`notify.wav` 源峰值 7.17%，能获得很大增益；`Windows Balloon.wav` 源峰值 22.70%、RMS 只 3.67% FS（波峰因数 15.8 dB），背景峰值约 0.10 时旧公式 `2×0.10/0.227 < 1`，直接判定基础音量足够、增益 1×。即使增强，输出 RMS 也只约背景峰值的 0.32 倍，容易埋在连续音乐里。审批与选项默认是**同一个 WAV**，不是两条播放代码。
- 新策略：同时计算**峰值目标**（输出峰值至少背景 2 倍，约 +6 dB）和 **RMS 能量目标**（输出 RMS 至少为背景峰值的 0.6 倍），取较大需求增益；仍以 `volume` 为基础下限、仍受 98% FS 安全上限约束。短促、高波峰提示音会自动多补，不再只看瞬时峰值。
- 预置波形实测：`notify.wav` 源 RMS 1.67% FS；`Windows Balloon.wav` 源 RMS 3.67% FS。强制背景 0.15 时 Balloon 从旧峰值规则 `1.3218×` 提升为 `2.4521×（+7.79 dB）`，输出峰值 0.557 FS、输出 RMS 0.090 FS = 0.60×背景峰值。背景约0.10时旧规则无增强（1×），新规则 `1.593×（+4.04 dB）`。
- **真实 Edge 播放哔哩哔哩《恋曲1990》时**运行真实插件事件：最终一轮会话结束 bg0.084217 → `3.0313×/+9.63dB`；审批 bg0.102076 → `1.6687×/+4.45dB`；选项提示 bg0.127962 → `2.0919×/+6.41dB`。三者输出 RMS 均等于 0.60×当时背景峰值；该轮10条动态日志全部 `boosted / wasapi / muted=False`、各播放子进程 `exit 0`，`selfcheck exit 0`、无 warn。
- 动态日志新增 `sourceRms`、`rmsFactor`、`neededPeakGain`、`neededRmsGain`，便于区分是峰值目标还是 RMS 目标触发。UI 提示同步说明“短促、尖峰高的提示音还会按平均能量补足”；结果反馈格式不变。
- `volumecheck.mjs` 增 Balloon 高波峰因数用例（背景 0.15 boosted、背景 0.3 limited）、RMS 输出断言；既有 PCM 缩放/真实 WASAPI/生产 gzip 播放继续通过。版本 **0.9.0**。

## 0.8.0 — 2026-12-24

**新增：动态音量——播放前测背景音，在安全上限内自动增强提示音。**

- 新配置 `dynamicVolume`（默认 **true**，可在配置页实时开关）。当前 `volume` 作为基础音量/下限；`volume: 0` 仍静音，动态不会解除系统静音。
- 默认输出设备用 Windows Core Audio `IAudioMeterInformation::GetPeakValue` 只读探测：10 次、每 20ms，取约 200ms 内最大背景峰值。
  对支持的 PCM WAV 算源峰值，目标 **背景峰值 × 2（约 +6 dB）**：`gain = min(max(base, 0.98/sourcePeak), max(base, backgroundPeak*2/sourcePeak))`。
  安静背景/基础已足够时不放大；最大到 98% FS 不削波，背景过高到上限时状态为 `limited`、**仍可能盖不过**，不会假称还能 2 倍。
- 实测真实宿主：`notify.wav` 源峰值 0.071747，20% 数字峰值背景的 WASAPI 读数 0.199989 → 增益 **5.5749×（+14.92 dB）**，输出峰值≈0.40 FS（背景 2 倍），播放 exit 0 / 2649ms。系统主音量标量保持 0.16、未静音；不改系统或其它应用的音量。
- 动态脚本包含 C# 探针后明文 EncodedCommand 会超 Windows 32K 限制；改为内存 gzip + 短 Bootstrap 解压执行，实测命令约 13k 字符、生产路径真实播放 exit 0 / 2731ms，不落临时脚本。
- 压缩/不支持 PCM 的 WAV 自动回退（动态跳过，100% 原样播；<100% 仍明确拒绝）。探测/编译失败回退基础音量，不丢通知。
- 配置页新增动态音量开关与有边界的说明（按背景声增强，不承诺超过物理上限）；头部常显 `基础音量 xx% · 动态`（关闭只显示基础音量）。试听仍等待真实播放完成。
- 试听完成反馈不再只报一个“完成”：由动态脚本写回临时摘要，结束后区分「已按背景声增强（附本次增益 × / dB）」「背景安静保持基础音量」「基础音量已足够」「已达安全上限仍可能盖不过」「系统输出静音实际听不到」「未测得背景音回退基础」。临时摘要读取后即删除，不参与自动通知；系统静音时试听返回明确错误而不是假报成功。
- `volumecheck.mjs` 增确定性背景峰值 0 / 0.02 / 0.2 / 0.8 的增益与输出幅度验收、真实 WASAPI 背景探测与生产压缩命令的真实播放。

## 0.7.0 — 2026-12-24

**新增：提示音音量调节与手动试听。**

- 配置新增 `volume`（0–100，默认 100，界面步长 5%），可通过插件配置页滑块、`/sound-notify-test` 或 profile 配置使用；`0%` 完全静音，`100%` 保持 0.6.3 的原始发声路径。
- 降音量不是调系统音量：Windows / WSL interop 在 Windows PowerShell 中按比例缩放 PCM 样本，再用
  `SoundPlayer(MemoryStream)` 播完；不写临时 WAV，也不改系统音量。支持 8/16/24/32-bit 整数 PCM 与 32-bit float PCM；
  压缩/不支持的 WAV 在音量 < 100 时明确报错而不是假称降了音量。POSIX 备选 `paplay` 使用 `--volume`；`aplay`/`afplay` 保持原音量（已知限制）。
- 插件详情配置页增加「提示音音量」滑块与「试听提示音」按钮；会话头部三枚快捷开关旁增加 ▶ 试听按钮与**常显 `音量 xx%`** 状态（原有三枚开关的语义不变）。三枚开关补 `aria-label` / `aria-pressed`，点击区由 26×24 扩大到 30×28。
- 新增宿主全局斜杠命令 `/sound-notify-test`（UI 试听按钮与它共用同一条 Host 入口）。试听使用**主完成音色**与当前实时音量，
  **绕过总开关、分项开关和防抖**（总开关关着也能试听），但 `0%` 仍不发声。试听不改设置，不会把主完成提示音加入防抖冷却。
- 试听会**等待真实播放子进程退出**才结算：播放中配置页按钮/滑块禁用并显示「试听中…」，头部 ▶ 变 `…` 且状态显示「试听中…」；只有 exit 0 才显示「试听完成（当前音量 65%）。」，失败显示具体原因。不会提前报成功或快速连点叠播。
- 配置页和头部都有 `role=status`/`aria-live` 反馈；0% 即使按钮禁用也在旁边常显禁用原因并用 `aria-describedby` 关联。没有可用会话时也常显原因，
  不向错误会话发 RPC。配置页在 0.3.0 的 root 作用域下通过标准 `useSessions` 取得接收命令的会话 id。
- 新增 `scripts/volumecheck.mjs`：实测 `notify.wav` 在 50% 下 RMS 546.22 → 273.11、峰值 2351 → 1176，验证 PCM8/16/24/32 与 FLOAT32
  的逐样本缩放、压缩 WAV 拒播，以及 50% 的 `ding.wav` 真实播放（EncodedCommand → SoundPlayer，exit 0）。
- 单测与客户端干跑新增音量边界、`effectiveConfig` 音量实时覆盖、试听绕过/0% 静音、滑块写入、试听按钮的成功/错误反馈及禁用态。

## 0.6.3 — 2026-10-16

**找回：会话头部快捷按钮（dsh 0.2.x）。**

- 0.2.x 移植时只做了设置页（设置 → 内置插件 → 提示音），把 0.1.x 时代最顺手的
  **会话头部三枚快捷开关**漏掉了。现在三个入口并存：设置页 / 插件管理页「配置 sound-notify」/
  **会话头部右侧快捷按钮**，全部走同一个 `ctx.configForms.get("sound-notify")` 表单模型。
- 顺带纠正一条旧结论：0.2.x 的客户端模块图**有** `react`
  （`dsh-web-frontend` 的 staticModules 平台种子里就有 `react` / `react/jsx-runtime`）。
  真正会让整页 brick 的是 `dsh.client.inject` 声明、以及直读未注入的 Cordis 服务；
  本 bundle 仍保持「工厂顶层不 require」的保守写法。
- 干跑测试新增 `[6c]` 一档，专门钉住 0.2.x 头部按钮的注册与写入路径。
## 0.6.2 — 2026-10-16

**真正修好 0.2.x 的整页 brick：读取「未被注入的 Cordis 服务」会抛错。**

- **真根因**（0.6.1 的 React 分析**不是**决定因素，那次改动作为加固保留）：
  在 Cordis 里 `ctx.settingsScope` 这类**未注入服务的属性读取会抛异常**——不是返回 `undefined`。
  0.2.x 没有 `settingsScope`，于是 `apply` 一进门就抛 → 条目 `did not activate` →
  0.2.x 把「有客户端条目未激活」判定为 **web 启动失败** → 整页只剩 `Failed to load plugins`。
- **修法**：改用 `ctx.get('settingsScope')` 安全读取（0.1.x 保留受保护的直读回退）。
- **同时**：`slots` 由 fiber 的 `inject` 改为 `ctx.inject(['slots'], cb)` **延迟注入**——
  提供 `slots` 的 `@deepseek-ai/dsh-client-ui-renderer` 在**更大的批次**里、比本模块晚到达，
  写进 `inject` 会让条目在启动检查（`dsh-client-modules/lib/client.js:548-553`）时还没 `ACTIVE`，
  同样被判未激活。现在 fiber `inject` 为空数组，`dsh.client.inject` 也不声明模块依赖。
- **回归档**：`clientcheck.mjs` 新增 [8]（"读服务即抛错"的 ctx 下 apply 不得抛错）与
  [2] 的契约断言（`inject` 必须为空、不得声明 `dsh.client.inject`）；连同 [7]（"require 必抛错"）
  共三道路障，任一被破坏都会让检查失败。
- **验收方式**：新增 headless Edge + CDP 回路（`.recover\cdp-check.mjs`，见工作区状态文档 §八）：
  判定页面是否 brick、抓控制台/异常/网络失败/响应体，可在隔离端口上先验证再上线。
  实测：隔离宿主 3097 与 live 3080 **双端 `brick=false`**。

## 0.6.1 — 2026-10-16

> ⚠️ **事后订正**：本节把"工厂顶层 `require('react')`"当作根因，**这是错的**——它不是决定因素
> （真根因见 0.6.2：读取未注入的 Cordis 服务会抛错）。本节的改动无害且作为加固保留，
> 但当时并未解决问题，特此更正，避免以后被这条错误结论误导。

**修复尝试：启用后 dsh 0.2.x 的网页整页 brick（`Failed to load plugins / sound-notify: failed`）。**

- **当时的判断**：客户端 bundle 在**工厂第一行**就 `require('react')`。dsh 0.2.x 的客户端模块图里**没有 react 模块**
  （官方客户端 bundle 都是 esbuild 把 React 打进产物、从不向加载器 require），于是工厂抛错 → 条目
  `did not activate` → 0.2.x 把「有客户端条目未激活」判定为 **web 启动失败** → 整页只剩错误页。
- **改动**：`require('react')` 移进 `apply` 内的 **0.1.x 分支**。
  0.2.x 路径只注入样式并安静返回，**永远不碰 React**。（仍然保留：这是正确的加固。）
- `scripts/clientcheck.mjs` 新增两类断言：
  1. 结构化：注释剥离后 `require(` 必须出现在 `function apply` 之后；
  2. 行为：用「require 必抛错」的加载器（模拟 0.2.x 模块图）调用工厂与 `apply`，都必须不抛错。
- 运维事实：客户端 bundle **不需要重启宿主**——宿主按文件内容生成清单 `rev`，改动后强刷页面即生效。

## 0.6.0 — 2026-10-16

**兼容 dsh 0.2.x（同时不放弃 0.1.x）。**

- **宿主半**：0.2.x 移除了 `settings.installSection()`，改用「插件条目导出 schemastery `Config` → 宿主设置页自动生成表单」
  （`ns` = 条目 id）。新增模块级 `Config` 导出（三项布尔，与 0.1.x 的 `settingsSchema` 同一套文案），
  **解析不到 schemastery 时降级为 `undefined`**，插件本体与 0.1.x 分支照常。
- `apply(ctx, config)` 改用 `unwrapConfig()` 还原 0.2.x 的**响应式访问器**（`config.x.get()`）后再解析，
  并保留原始 config 实时读取开关；0.2.x 不再调用 `installSection`、也不 `configure({auto:false})`。
- `unknownKeys()` 把设置页的 `failure` / `attention` 视为合法键，避免 0.2.x 下误报 unknown config key。
- **浏览器半**：0.2.x 已移除 `settingsScope` 服务，插件原先 `inject = ['slots','settingsScope']` 会**永远 pending**。
  现改为只声明 `['slots']`，`settingsScope` 降为软依赖：拿不到就只注入样式并安静返回（三个开关由设置页提供）；
  `slots.register` 也包进 try/catch。`QuickControl` 组件与样式原样保留（0.1.x 仍用它）。
- `package.json` 的 `dsh.client.inject` 同步去掉 `settingsScope`（只留 `slots`）。
  两版 dsh 都只把这个声明当**信息性**元数据写进模块图（0.1.5 与 0.2.1 的 `dsh-client-modules`
  都只是 `optionalStringArray` 读一下、原样带进 `meta.inject`），真正的激活门是 bundle 自己导出的
  `inject`，所以这一改对 0.1.x 无影响。
- 测试：`tests/config.test.mjs` 补了 `Config` / `unwrapConfig` / 设置页三个键的用例；
  `scripts/clientcheck.mjs` 补了「没有 `settingsScope` 时必须安静返回」与 `package.json` 声明的断言。

## 0.5.0 — 2026-09-23

**新增：浏览器界面快捷控制。**

- 浏览器半 `.dsh-plugin/client.js`（**手写产物、无构建步骤**）挂在会话头部工具位
  `conversation.session.header.utilities`，三个小按钮：总开关 / 失败音 / 等待你出手。
- 与宿主半通过 dsh 官方设置通道打通：宿主 `ctx.settings.installSection(...)` 注册命名空间
  `sound-notify`，浏览器 `ctx.settingsScope.bind({ namespace })` 读写它——改动即时生效并持久化。
- **修复事故**：0.5.0 第一版把控件做成 `shell.overlay` 上的固定浮层，压住了侧边栏底部的「设置」入口；
  改为文档流内的座位，并在 `scripts/clientcheck.mjs` 里加了「不许出现 `position: fixed`」的断言。

## 0.4.0 — 2026-09-23

**成功与失败分档。**

- 新增 `turnFailure` 档：`error` / `blocked` / `max-tokens` 走 `Windows Critical Stop.wav`，
  不再和「干完了」共用一段音；`subagent: false` 可只让主会话的失败响。
- 失败详情（`code` + `message`）写进诊断日志，便于定位（如 `detail=AUTH invalid api key`）。

## 0.3.0 — 2026-09-23

**跨平台：Windows + WSL。**

- 播放通道按平台自动选：Windows 用 `powershell.exe`；WSL 优先走 Windows interop（同一套音频栈），
  退路是 WSLg 的 `paplay`/`aplay`；其它 POSIX 用 `paplay`/`aplay`/`afplay`。
- 新增 `windowsToPosix()` 盘符路径翻译与 `wslMount` 配置。

## 0.2.0 — 2026-09-23

**修正触发口子（关键修复）。**

- 全部改挂 `session/event` 这条 **emit 广播**。原先挂的 `approval/request`、`user-questions/request`
  是 **waterfall**：浏览器答案链给出答案时直接 resolve、**不再调用 `next()`**
  （见 `dsh-api-remotes` 的 `forwardWaterfall`），注册在它后面的监听器永远轮不到——这正是"审批/提问不响"的原因。
- 发声机制改为 **worker 线程里 `spawnSync`**：实测受限环境会把异步 `spawn` 的子进程静默丢弃
  （`exit 0` 但命令没执行），放进 worker 后阻塞只发生在工作线程，主事件循环不受影响。
- 加诊断日志（`debug` / `debugVerbose` / `logFile`），用退出码与耗时区分真假播放。

## 0.1.0 — 2026-09-23

**首版。**

- 三个触发点：`turn/end`（主会话 / 子代理分开音色）、审批、提问。
- 零依赖宿主插件：监听会话事件 → `spawn` 系统播放器播 `C:\Windows\Media\*.wav`。
