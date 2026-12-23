# sound-notify · dsh 工作完成提示音

给 DeepSeek Harness（`dsh`）加一句"人话"：**活干完了、或者轮到你出手了，这台机器的扬声器替你叫一声。**

跑在 **dsh 宿主进程**里，不依赖浏览器——页面关着也响。Windows 与 WSL 双平台，**零运行时依赖、无构建步骤**。

**GitHub 仓库：<https://github.com/excessiverain/sound-notify>**

> 🤖 **AI 生成声明**：本项目的代码、测试与文档由 dsh 内的 AI agent（模型 `deepseek-flash`）生成，
> 人类负责提需求、拍板与实机验收。**其中包含一条由人类发现、AI 修复的真实事故**（浮层压住了框架的设置入口）。
> 验证范围、风险与使用提醒见 **[AI-GENERATED.md](AI-GENERATED.md)**。请自行审阅后再使用。

---

## 分类与功能

| 项目 | 值 |
| --- | --- |
| 类别 | DeepSeek Harness（dsh）**bundle 插件**：宿主半 + 浏览器半 |
| 功能 | 完成提示音 · 失败告警音 · 「等待你出手」提醒 · 0–100 基础音量 · **动态音量（按背景声自动增强）** · **分项试听** · 浏览器界面快捷开关 |
| 平台 | Windows ✅ · WSL/Linux ✅ · macOS 尽力而为 |
| 依赖 | **零运行时依赖**：宿主半只 import node 内建模块；浏览器半是手写产物，不需要打包 |
| 需要 | dsh ≥ `0.1.5-rc.1`（用到 `session/event` 广播、`approval/asked` 审计事件、客户端槽位）；**0.10.0 在 DSH Desktop `0.3.0-rc.5` 上验证**，0.1.x / 0.2.x 兼容代码保留，差别见下文「版本差异」 |
| 体积 | 宿主半约 1650 行单文件；浏览器半约 800 行；无 `node_modules` |

## 什么时候响

| 事件 | 挂的官方口子 | 默认音色 |
| --- | --- | --- |
| 主会话一轮**成功**结束 | `session/event` → `turn/end`（`completed`） | `notify.wav` |
| 子代理 / 其它会话**收工** | 同上（会话 `header.origin === 'subagent'` 或 `delegationDepth > 0`） | `ding.wav`（轻一些） |
| 一轮**失败** | 同上（`error` / `blocked` / `max-tokens`） | `Windows Critical Stop.wav` |
| 有工具操作**在等你批准** | `session/event` → `approval/asked` | `Windows Balloon.wav` |
| 有提问 / 计划**在等你出手** | `session/event` → `tool/call`（工具名在 `question.tools` 里） | `Windows Balloon.wav` |

**永远不响**：`aborted`（你自己按的停止）、`interrupted`（崩溃后补写的收尾标记），
以及子会话里的审批/提问（它们本来就拿不到审批，见 `skipSubagentAttention`）。

成功与失败分档是刻意的：以前 `error` 和 `completed` 共用一段音，光听分不出"干完了"还是"炸了"。

### 为什么全部挂在 `session/event` 上

因为它是一条 **emit 广播**：所有监听器都会收到，与注册顺序无关。

早先的版本挂在 `approval/request` 与 `user-questions/request` 这两个 **waterfall** 上——那是错的：
浏览器答案链给出答案时走 `outcome.kind === 'result'` 直接 resolve、**不再调用 `next()`**
（见 `dsh-api-remotes` 的 `forwardWaterfall`），于是注册在它后面的监听器**永远轮不到**。
`approval/asked` 是写进会话日志的审计事件、`tool/call` 是工具调用事件，两者都从 `session/event` 流出来，不会被谁截胡。

## 怎么发声

worker 线程里 `spawnSync` 播系统自带的 WAV。

- **为什么不用主线程异步 `spawn`？** 实测受限环境会把异步 `spawn` 出来的子进程**静默丢弃**
  （`exit 0` 但命令根本没执行，powershell / cmd.exe 都一样），而 `spawnSync` 正常。
- **为什么放进 worker 线程？** 阻塞只发生在工作线程：实测主线程 50ms 心跳的最大间隔仅 61ms，
  宿主事件循环不受影响。自动提示的工作线程 `unref()`，永不拖住宿主退出；手动试听等待真实结果时会短暂保持引用到播放结束。
- **不开管道**：stdio 只用 `ignore` 或文件描述符——受限环境里管道会 EPERM。

播放通道按平台自动选（`player` 可覆盖）：

| 平台 / 条件 | 通道 | 实测耗时 |
| --- | --- | --- |
| Windows | `powershell.exe` + `Media.SoundPlayer` | `ms=2196 / 1794 / 1285` ✅ |
| WSL（interop 可用） | 直接调 Windows 的 `powershell.exe`，与 Windows 侧同一套音频栈 | `ms=2216 / 1281 / 1878` ✅ |
| WSL 的 `paplay` | 仅备选 | `ms=31`（等于没播）❌ |
| 其它 POSIX | `paplay` → `aplay` → `afplay` | 视环境 |

> WSL 走 interop 需要 `/proc/sys/fs/binfmt_misc/WSLInterop` 为 `enabled`（默认开启），插件会自己探测。
> 默认 `wav` 给的是 Windows 路径（`C:\Windows\Media\...`），interop 正好需要这个形式。

## 音量、动态音量与手动试听（0.7.0 → 0.10.0）

### 音量

- `volume` 取值 **0–100**（正整数/小数都可以；配置页滑块步长 5%），默认 **100**。`0%` 完全静音；`100%` 在**关闭动态音量**时走 0.6.3 的原生播放路径。
- **只改提示音自身的幅度，不调 Windows / 系统音量**，也不会在临时目录留下缩放后的 WAV。
- Windows / WSL interop：音量 `< 100` 或开启动态音量时，PowerShell 用 `-EncodedCommand` 执行脚本，按 `volume / 100`（及动态增益）缩放 WAV 里的 PCM 样本
  （支持 8/16/24/32-bit 整数与 32-bit float），再以 `System.Media.SoundPlayer(MemoryStream)` 同步播放。
  实测 `notify.wav @ 50%`：RMS `546.22 → 273.11`、峰值 `2351 → 1176`；`ding.wav @ 50%` 真实播完约 `857ms`、exit 0。
- 压缩或未知编码的 WAV 不支持样本增益：动态音量对它会自动退回原路径（100% 可正常播原文件）；`< 100` 时会明确失败（退出码非 0、调试日志里有 `Unsupported WAVE format`），
  **不会在降音量请求下仍按原音量硬播**；把 `volume` 调回 100 仍可正常播原文件。
- POSIX 备选的 `paplay` 会传 `--volume=0..65536`；`aplay` / `afplay` 暂无已验证的逐次播放音量参数，保持原音量（见「已知限制」）。

### 动态音量（0.9.0：峰值 + RMS 双目标，默认开启）

- 配置 `dynamicVolume` 默认 **`true`**：配置页新增「动态音量：按背景声自动增强提示音」开关，头部状态会显示 `基础音量 100% · 动态`（关闭时只显示基础音量）。`0%` 仍完全静音，动态音量不会解除它。
- **它做什么**：把当前 `volume` 当**基础音量/下限**。每次提示音播放前，Windows PowerShell 通过 Core Audio (`IAudioMeterInformation::GetPeakValue`) 探测**默认输出设备**的当前背景峰值：10 次、间隔 20ms，取这约 200ms 窗口的最大值。再从 WAV 样本算出源峰值 `sourcePeak` 与源平均能量 `sourceRms`，取两个目标中更响的一个：

  ```text
  峰值目标增益 = 背景峰值 × 2 / sourcePeak       （输出峰值至少约为背景 2 倍）
  RMS 目标增益 = 背景峰值 × 0.6 / sourceRms       （输出平均能量至少约为背景峰值的 60%）
  需求增益 = max(峰值目标增益, RMS 目标增益)
  增益 = min(max(基础增益, 0.98 / sourcePeak), max(基础增益, 需求增益))
  ```

  即输出峰值目标至少约为背景的 **2 倍（约 +6 dB）**，同时让短促、高波峰因数的提示音也有足够的平均能量，不被连续音乐埋没；最多放大到不削波的 **98% FS**。`安全上限 = max(基础增益, 0.98 ÷ 源峰值)`，不会为了动态压低基础音量；安静背景/基础音量已足够时不放大。
- **为什么 0.9.0 改**：真实浏览器播放音乐时，`notify.wav` 的源峰值 7.17%、波峰因数 12.7 dB，原峰值目标能给它很大增益（听感好）；但审批与选项默认共用的 `Windows Balloon.wav` 源峰值已达 22.70%、波峰因数 15.8 dB（RMS 只有 3.67% FS）。只按峰值目标，背景峰值约 0.10 时 `2×0.10/0.227 < 1`，甚至会判定“基础音量已足够”而完全不增强；即便增强，输出 RMS 也只约 `0.32×背景峰值`，与被连续音乐的平均能量接近，容易被盖住。0.9.0 增加 RMS 目标后，Balloon 在背景 0.10 时自动增益 `1.593×`（旧：1×、零增强），背景约 0.15 时 `2.452×（+7.79 dB）`、输出峰值 `0.557 FS`，输出 RMS 达到 `0.090 FS = 0.60×背景峰值`。
- **0.9.0 实测（Edge 正在播放哔哩哔哩《恋曲1990》，真实插件事件，同一时段约 30 秒）**：

  | 事件/提示音 | WASAPI 背景峰值 | 增益 | 输出峰值 | 输出 RMS |
  | --- | ---: | ---: | ---: | ---: |
  | 会话结束 `notify.wav` | 0.084217 | 3.0313×（+9.63 dB） | 0.217 FS | 0.0505 FS = 60% 背景峰值 |
  | 权限审批 `Windows Balloon.wav` | 0.102076 | 1.6687×（+4.45 dB） | 0.379 FS | 0.0612 FS = 60% 背景峰值 |
  | 选项提示 `Windows Balloon.wav` | 0.127962 | 2.0919×（+6.41 dB） | 0.475 FS | 0.0768 FS = 60% 背景峰值 |

  同轮真实探测还覆盖了失败音、子代理完成、手动试听，10 条动态记录全部 `state=boosted / probe=wasapi / muted=False`；`selfcheck exit 0`、无 warn。系统主音量标量仍为 `0.160`、未静音。
- **确定性验收**：强制背景 0.2 时 `notify.wav` 旧增益 5.5752 → 新 `7.1989×（+17.15 dB）`，输出峰值 `0.516 FS`、RMS `0.120 FS`，提示音已经好的会话结束音只增加约 2.2 dB；Balloon 在背景 0.15 下新 `2.452×`，旧峰值规则只有 `1.322×`，多约 5.4 dB。背景很响时 Balloon 到安全上限（背景 0.3 → `4.318× / +12.71 dB`、输出峰值 0.98 FS）标记 `limited`。安静背景/基础 0.65 且背景 0.01 已足够时保持基础音量。
- **边界与回退**：在 PCM 可用余量内同时满足峰值与 RMS 目标；若背景已经接近满刻度，增益到 98% FS 安全上限后标记 `limited`，**仍可能盖不过**，不会削波硬拉，也不能超过物理上限。若系统输出静音，则标记 `system-muted`（不擅自解除静音，实际仍听不到）；设备不可用或探针失败回退基础音量并标记 `probe-failed`。全程**不会改系统或其它应用的音量**。
- **只读探测**：Core Audio 只调用峰值/主音量/静音状态的 getter。实测提示前后主音量标量保持 `0.1600`、`muted=False`，背景测试音停止后峰值归零。不采集音频内容，只读取默认输出设备混音峰值。
- **命令行长度**：动态脚本含 C# 探针，明文 `-EncodedCommand` 会超过 Windows 32K 命令行限制。实现改为在内存里 gzip + Bootstrap 解压后 `ScriptBlock` 执行，实际命令约 **14k 字符**（0.9.0 实测 13968，含 RMS 计算与字段），不写临时 `.ps1`；生产路径真实播放 `exit 0 / 2378ms`（当时 Edge 音乐也计入真实背景，WASAPI 读到 0.337301、增益 12.1409× / +21.69 dB、仍 boosted 且未越过98%安全上限）。
- **试听会说明本次实际结果（不只是“完成”）**：Windows 手工试听在临时摘要里读回脚本的测量状态，结束后区分「已根据背景声增强提示音（附本次增益 × / dB）」「背景较安静，保持基础音量」「基础音量已足够，未额外增强」「已达安全上限，仍可能盖不过」「系统输出处于静音，实际听不到」「未测得背景音，按基础音量播放」。读取后即删除临时摘要，不参与自动通知。

### 手动试听

- **插件配置页**（0.3：插件 → sound-notify → 配置 sound-notify）里有「提示音音量」滑块（`aria-describedby` 关联“动态开启时这是基础音量”的说明）与 **0.10.0 的「分项试听」**：五枚按钮分别是 **试听完成提示 / 试听子代理完成 / 试听失败告警 / 试听权限审批 / 试听选项提示**。每枚按钮只播该槽位**当前配置的 WAV**（`mainTurnEnd` / `subagentTurnEnd` / `turnFailure` / `approval` / `question`），使用当前基础音量与动态音量；不受总开关、分项开关、防抖影响，也不改设置。每枚按钮都有独立的 `data-sound-notify-preview-slot`、无障碍名称（含音色、基础音量、动态开关状态）；播放中当前按钮显示「试听中…」，全部预览按钮和滑块禁用以防叠播。
  **会话头部**三枚开关旁多一枚 **▶** 试听按钮，并**常显 `基础音量 xx% · 动态`** 状态文字（关闭动态时只显示基础音量；悬停说明可在插件配置中关闭）；三枚开关有完整 `aria-label` 与 `aria-pressed`，按钮点击区比旧版加大。
- 会话头部 ▶（保留旧布局）仍只试听**主完成音色** `notify.wav`；配置页的「试听完成提示」也是它。动态音量开启时所有试听都会先测背景并自动增益。试听**绕过总开关、分项开关和防抖**——自动提示关掉后仍能预览，
  但 **0% 时试听按钮禁用、宿主也拒绝播放**。试听不改任何设置，也不会占用自动通知的防抖冷却。
- 试听按钮与斜杠命令 `/sound-notify-test` 共用同一个 Host 入口（UI 通过 `remote.commands.execute` 调它）。
  它会**等到真实播放子进程退出才结算**：播放中当前分项按钮与滑块禁用、点击的按钮显示「试听中…」，状态区先显示「正在试听权限审批提示音…」等；`exit 0` 后按本次动态结果给出「已增强 / 背景安静保持基础 / 基础已足够 / 已达上限可能盖不过 / 系统静音 / 探测失败回退基础」之一；非主完成音结果带 `【权限审批提示音】` 等前缀，主完成音和头部仍使用原有无前缀文案（兼容旧版）。失败则显示具体播放失败原因。这样既不会快速连点叠播，也不会在播放器失败或静音/达上限时只报一个模糊的“完成”。
- 试听状态在配置页的 `aria-live` 状态区与头部常显状态中播报（`role="status"`）。**0% 时即便按钮禁用也在旁边常显「当前音量为 0%，请先调高音量再试听」**（并用 `aria-describedby` 关联）；命令通道未就绪、宿主命令未注册或没有可用会话时也有明确提示。
- `/sound-notify-test` 仍可**不带参数**试听主完成音（兼容旧版，也供头部 ▶ 使用）；现在接受一个可选白名单槽位：`/sound-notify-test mainTurnEnd | subagentTurnEnd | turnFailure | approval | question`。未知值或多余参数会返回错误并列出可用值。命令与按钮都不给模型发消息，也不会创建新会话。

## 浏览器界面快捷控制

会话**头部右侧的工具位**上三个开关小按钮 + 一枚 ▶ 试听按钮：

```
…  [🔊] [⚠] [?] [▶] 基础音量 65% · 动态        ← 🔊=总开关  ⚠=失败音  ?=等待你出手  ▶=试听
```

前三个点一下即切换，**变暗 = 已关闭**；悬停有说明（▶ 的提示含基础音量与动态状态）。挂在 `conversation.session.header.utilities`
（**正常文档流里的座位**），因此**结构上不可能压住框架自己的控件**。

| 半侧 | 用的官方 API（下表是 **0.1.x** 的；0.2.x 见下一节） |
| --- | --- |
| 宿主 | `ctx.settings.installSection(ctx, 'sound-notify', schema, base, hooks)`：入口配置当 composition base，用户设置当覆盖层 |
| 浏览器 | `ctx.settingsScope.bind({ namespace: 'sound-notify' })` → `getSnapshot()` / `subscribe()` / `set(field, value)` |

点一下 → 写进宿主设置文档（`$DSH_HOME/settings.yaml` 的 `sound-notify:` 一节）→ 宿主侧**立刻**生效，**不用重启**。

> ⚠️ **踩过的坑**：第一版把控件做成 `shell.overlay` 上的固定浮层（`left:14px; bottom:14px`）。
> 而 `shell.overlay` 是给人放**徽标/提示**的**点击穿透**层，条目一旦接管指针事件就会盖住下面的东西——
> 它正好压住了侧边栏底部的「设置」入口，把用户的设置按钮挡没了。
> **结论：要放"控件"就用文档流里的座位；浮层只配放不用点的徽标。**
> `scripts/clientcheck.mjs` 里有一条断言守着这件事（不许再出现 `position: fixed`）。

### 版本差异与 0.3.0-rc.5 实测入口

宿主半的发声与音量缩放逻辑与版本无关；界面用到的服务全部是**软依赖**。`inject` 导出为空数组，
`package.json` 的 `dsh.client.inject` 不声明依赖：`slots` / `configForms` / `remote.commands` 都在 `apply` 里用
`ctx.inject([...], cb)` 延迟注入，避免条目 pending。

| | dsh 0.1.x | dsh 0.2.x / 0.3.x |
| --- | --- | --- |
| 宿主设置 | `ctx.settings.installSection(ctx, 'sound-notify', schema, base, hooks)` | 条目导出带 `.volatile()` 的 schemastery `Config`（`enabled` / `volume` / `dynamicVolume` / `failure` / `attention`） |
| 开关、音量与试听在哪 | 会话头部三枚开关；音量可手写配置 | 插件配置页 + 会话头部；0.3 的入口是 **插件 → sound-notify → 配置 sound-notify** 与头部三枚开关 + ▶（见下） |
| 浏览器读写 | `ctx.settingsScope.bind({ namespace })` | `ctx.configForms.get('sound-notify')` ↔ `remote.settings`（0.2 已移除 `settingsScope`） |
| 值怎么读 | 设置层经 `setSource` 回调节流进来 | 配置以**响应式访问器**传入（`config.enabled.get()` / `config.volume.get()`），用 `unwrapConfig()` 还原因子后用 `readLive` 实时读 |

- **0.3.0-rc.5 当前实测**：插件管理页通过 `plugins.row.config` 的 `sound-notify#sound-notify` 渲染配置正文（含音量滑块、动态音量开关、三枚提示开关、试听按钮）；
  会话头部 `conversation.session.header.utilities` 渲染三枚开关 + ▶。0.3 已没有 `settings.plugins.tab` 这个槽位，
  老版本注册保留但不会在当前桌面端出现。
- 用户的开关/音量改动经 `configForms` 落到 **profile 用户补丁层**并立即生效，无需重启宿主。
- `Config` 的导入是**失败即降级**的软导入：解析不到 schemastery 时 `Config` 为 `undefined`，宿主不显示 schema 表单，
  但宿主发声、斜杠命令与已有配置仍照常工作。
- 布尔开关遵守「**只严不松**」：入口配置里关掉的，设置页打不开；`volume` 取用户层当前值（见 `effectiveConfig`）。

## 安装

dsh 在**宿主启动时**才组合插件层，所以装完要**重启宿主**；浏览器半还需要**刷新页面**。

先获取仓库：

```bash
git clone https://github.com/excessiverain/sound-notify.git
```

把下面命令中的 `<本仓库的绝对路径>` 换成克隆目录即可。

### 方式 A：用 dsh 自带的 plugin 子命令（需要 pnpm 在 PATH 上）

```bash
dsh plugin --profile web add <本仓库的绝对路径>
```

### 方式 B：手工接线（没有 pnpm 时，WSL 常用这条）

```bash
# 1) 让 profile 能解析到本包（软链即可，改源码即生效）
ln -sfn <本仓库的绝对路径> "$DSH_HOME/profiles/web/node_modules/sound-notify"

# 2) 在 profile 的用户 patch 层插一条
cat >> "$DSH_HOME/profiles/web/cordis.patch.yml" <<'YAML'
- insert:
    - id: sound-notify
      name: sound-notify
YAML
```

### 方式 C：WSL 一键脚本

```bash
bash scripts/install-wsl.sh                                 # 默认 $HOME/.dsh、profile web
DSH_HOME=... DSH_PROFILE=... bash scripts/install-wsl.sh     # 需要时覆盖
```

脚本做三件事：建软链 → 备份并重写用户 patch 层（带 POSIX 的 `logFile`）→ 等 8 秒看有没有被 HMR 热加载。

> 只属于开发机的部署备忘（绝对路径、本机用户名、pnpm store 位置等）**保留在本地，不纳入公开仓库**；
> 通用安装方法以本节和 `scripts/install-wsl.sh` 为准。

## 配置

**别改 `cordis.patch.yml`**（它是插件的一部分，升级会覆盖）。写在自己的用户 patch 层里：

```yaml
# $DSH_HOME/profiles/<profile>/cordis.patch.yml
- id: sound-notify
  config:
    enabled: true                  # 总开关
    volume: 80                     # 提示音音量 0–100（默认 100，0 为静音；不改系统音量）
    dynamicVolume: true            # 动态音量（默认开）：播放前测背景峰值并自动提高提示音，不改系统音量
    minIntervalMs: 500             # 普通音（成功/失败）的防抖窗口
    attentionMinIntervalMs: 150    # 审批/提问音的防抖窗口（更短，这类最该响）
    player: auto                   # auto | interop（只走 Windows interop）| posix（只走 paplay 等）
    wslMount: /mnt/c               # 盘符挂载点样板：末段单字母会被替换成实际盘符
    debug: false                   # 诊断日志
    debugVerbose: false            # 连每个事件类型都记
    logFile: '/tmp/sound-notify.log'   # 默认 os.tmpdir()/sound-notify.log
    logMaxBytes: 524288            # 日志超过就截断
    mainTurnEnd:     { enabled: true, wav: 'C:\Windows\Media\notify.wav', on: [completed] }
    subagentTurnEnd: { enabled: true, wav: 'C:\Windows\Media\ding.wav',   on: [completed] }
    turnFailure:     { enabled: true, wav: 'C:\Windows\Media\Windows Critical Stop.wav',
                       on: [error, blocked, max-tokens], subagent: true }
    approval:        { enabled: true, wav: 'C:\Windows\Media\Windows Balloon.wav' }
    question:        { enabled: true, wav: 'C:\Windows\Media\Windows Balloon.wav',
                       tools: [ask_user_question, exit_plan_mode] }
    skipSubagentAttention: true
```

- `on` 是 `turn/end` 的结束原因白名单；**空数组 = 不筛**；判定顺序是**失败优先**
  （`kind` 落在 `turnFailure.on` 里就走失败档）。
- `volume` 越界会被夹到 `0–100`，非数字回落到默认 `100`；非法值不会让插件抛错。
- `dynamicVolume` 只接受布尔值（非布尔回落默认 `true`）；它可在配置页实时开/关，不需要重启。`volume: 0` 时动态音量不会解除静音。
- `turnFailure.subagent: false` → 只让主会话的失败响。
- 可用音色都在 `C:\Windows\Media\`：`notify.wav`、`ding.wav`、`chimes.wav`、`tada.wav`、
  `Windows Balloon.wav`、`Windows Critical Stop.wav`、`Alarm01.wav` …；
  也可以填自己录的 WAV 绝对路径，WSL 下也可写 POSIX 路径（走 paplay/aplay）。
- 写了不认识的键会在诊断日志与宿主日志里 **warn 一次**（拼错不会静默失效）。

## 自测

```bash
node tests/config.test.mjs     # 宿主半单测（必须同进程跑；node --test 目录在受限沙箱里会 EPERM）
node scripts/clientcheck.mjs   # 浏览器半干跑：假浏览器 + 假 React + 假 ctx
node scripts/selfcheck.mjs     # 端到端：假 ctx 驱动真实模块，打印诊断日志（会真的发声）
node scripts/volumecheck.mjs   # Windows 音量验收：缩放/动态增益/WASAPI 实测背景/50% ding 真实播放（会播放约 3 秒背景测试音）
node scripts/smoke.mjs         # 依次播五档音色，纯听声
DSH_BIN=<dsh 的 lib/bin.js> node tests/config.test.mjs   # 连 schemastery 解析一起验
```

**判定真响还是假响：看 `exit` 行的 `ms`。** 真播放 = 播放器启动 + 整段音频，约 `1300~2400ms`；
空转/假响约 `100~200ms`。

**手动试听**：在插件配置页可点五个分项按钮分别试听；会话头部 ▶、`/sound-notify-test`（不带参数）仍试听主完成音，也可 `/sound-notify-test approval` 等分别试听。都使用当前实时基础音量（以及动态增益），绕过总开关/分项开关/防抖；0% 时不会响。UI 试听不需要写设置。

> ⚠️ **沙箱警告（实测）**：dsh 工具沙箱里 Node 的 `spawnSync` 调 Windows PowerShell 可能返回 `EPERM`
> （`volumecheck.mjs` / `selfcheck.mjs` 因此要在普通终端运行）；旧观测还发现受限环境会把异步 `spawn`
> 的子进程静默丢弃（`exit 0` 但未执行）。插件跑在宿主进程里不受此限，但**脚本验收与手动试听请在普通终端里跑**。

## 设计上的几条硬规矩

- **绝不影响 agent。** 所有监听器被 `guard` 包住；浏览器半每一步都有 try/catch——它坏掉也只该是
  "按钮不出现"，绝不能把 GUI 带崩。
- **绝不拖住宿主。** 自动提示走工作线程 + `spawnSync` + `unref()`，主线程零阻塞；手动试听只在等待当前这一段播放结果期间保持引用。
- **不拼命令。** `wav` 必须先过白名单正则（排除引号、`;`、`&`、`|`、`<`、`>`、反引号、`$`、`()`、`{}`、换行）
  **并且**文件存在，才允许拼进 PowerShell 的单引号字面量。音量缩放脚本里的 `volume` 是归一化后的数字字面量，
  整个脚本经 base64 UTF-16LE 的 `-EncodedCommand` 传入，不在 shell 命令行拼脚本。动态脚本为了不超过 Windows 32K 限制，
  会先 gzip 压缩再由短 Bootstrap 在内存中解压；旧版静态脚本仍走明文 EncodedCommand。
- **不遮挡别人的界面。** 控件只放文档流内的座位；浮层只放不用点的东西。
- **软依赖。** 设置服务缺席只是少了浏览器控制，不会让条目 pending（那会让宿主的启动断言拒绝启动）。
- **可诊断。** `debug` 打开后：每次事件、每次发声、播放通道、`volume=`、`dynamic=`、`manual=`、`SOUND_NOTIFY_DYNAMIC`（背景峰值/源峰值/增益/状态/静音）、子进程退出码与耗时、失败详情
  （`detail=CODE message`）、播放器自己的 stderr 都落进 `logFile`；`apply` 行还带 `version=`，
  一眼认出跑的是哪一版。

## 兼容性与已知限制

- **0.10.0 在 DSH Desktop `0.3.0-rc.5` 上验证**：配置页五类提示音分项试听按钮、对应 WAV/实时音量/动态音量、真实播放等待、0%/禁用与无障碍状态；0.9.0 的峰值+RMS动态音量（审批/选项修复）继续回归。更新要点与实测数字见 [CHANGELOG.md](CHANGELOG.md) 的 0.10.0 / 0.9.0 / 0.8.0 条目。
  更早的 **`0.1.5-rc.1` / `0.2.1-alpha.4`** 只验证过 0.6.3 及以前的发声/开关路径；0.7.0 的试听按钮依赖 `remote.commands`，老版本若无此服务会显示“试听通道尚未就绪”，不影响自动提示。
- 界面开关的**位置**随版本变：0.1.x 在会话头部工具位，0.2.x/0.3.x 在插件配置页 + 会话头部（见上文「版本差异」）。
  若设置页里看不到 sound-notify 的表单，通常说明 `Config` 软导入没解析到 schemastery；此时插件仍在发声。
- **非 Windows 平台的音色来源**：默认给的是 `C:\Windows\Media\*.wav`，纯 Linux/macOS 上要自己配 POSIX 路径。
- **动态音量只在 Windows / WSL interop 生效**：它依赖 Windows Core Audio 默认输出峰值表（本轮在 Windows 实测；WSL interop 复用同一 PowerShell 脚本但未单独实机复测）。POSIX 备选 `paplay` 只传手工 `--volume`，`aplay` / `afplay` 不保证按 `volume` 缩放；这些回退路径不做背景自适应。
- **动态音量的物理上限**：它只在提示音自身数字振幅上做安全增益（峰值 ≤98% FS），不改系统音量、不压其它应用、不解除静音；背景本身已接近满刻度时无法再保证 2 倍，会到上限并记 `state=limited`。
- **自定义压缩 WAV**：8/16/24/32-bit 整数 PCM 与 32-bit float 支持缩放与动态音量；压缩 WAV 自动跳过动态增益，`volume: 100` 时回退原样播放，低于 100 会拒绝播放并在诊断日志报格式不支持。
- **WSL 的 `paplay` 在开发机上不出声**（`ms=31` 就返回），所以默认优先 interop；若你的 WSLg 正常，
  可以用 `player: 'posix'` 强制走它。
- 浏览器半需要宿主**重启一次**才会出现在 boot 图里（宿主启动时才扫 `dsh.client` 声明）。

## 许可

[MIT](LICENSE)（`LICENSE` 里的版权人待填）。另见 [AI-GENERATED.md](AI-GENERATED.md) 与 [CHANGELOG.md](CHANGELOG.md)。
