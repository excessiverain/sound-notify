/**
 * 试听脚本：依次播五档声音，用来确认「装了、响了、音量合适、成功和失败分得开」。
 * 纯本地运行，不需要启动 dsh。
 *   node scripts/smoke.mjs
 * 也可以指定自定义音频（五档全用它，只听音量时方便）：
 *   node scripts/smoke.mjs 'C:\Windows\Media\tada.wav'
 */
import { existsSync } from 'node:fs'
import { resolveConfig, emitSound } from '../index.mjs'

const custom = process.argv[2]
const config = resolveConfig(undefined)
if (typeof custom === 'string' && custom !== '') {
  for (const slot of ['mainTurnEnd', 'subagentTurnEnd', 'turnFailure', 'approval', 'question']) {
    config[slot].wav = custom
  }
}

const plan = [
  ['mainTurnEnd', '主会话一轮回答结束（干完了）'],
  ['subagentTurnEnd', '子代理 / 其它会话收工'],
  ['turnFailure', '一轮失败（炸了）'],
  ['approval', '有工具在等你批准'],
  ['question', '有提问 / 计划在等你出手'],
]

console.log('平台：' + process.platform)
console.log('（这条脚本在【普通终端】里跑才有意义；受限沙箱里异步 spawn 的子进程可能静默不执行，'
  + '本插件走 worker+spawnSync 不受影响。）')
for (const [slot, label] of plan) {
  const wav = config[slot].wav
  console.log(label + '  →  ' + wav + '  exists=' + String(existsSync(wav)))
  emitSound(wav, undefined, slot, undefined, config)
  await new Promise(resolve => setTimeout(resolve, 1800))
}
console.log('试听结束。听不到声音时：确认系统音量与输出设备。')
