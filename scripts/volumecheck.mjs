/**
 * Windows 音量验收：用插件真正会执行的 PowerShell 脚本缩放 WAV（仅写文件，不播放），
 * 对比缩放前后的 PCM 幅度，验证动态音量算法与真实 WASAPI 背景探测，并用调低后的参数真实播一声 ding.wav。
 *
 *   node scripts/volumecheck.mjs
 *
 * 只改临时目录（mkdtemp），不碰系统音量、不碰 profile。非 Windows 会打印跳过原因，exit 0。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  VERSION, DYNAMIC_VOLUME, dynamicVolumePowerShellScript, packPowerShellArgs, powerShellArgs, volumePowerShellScript,
} from '../index.mjs'

let failures = 0
const check = (label, ok, extra = '') => {
  if (ok) console.log('  ✔ ' + label)
  else {
    failures += 1
    console.log('  ✖ ' + label + (extra === '' ? '' : '  ← ' + extra))
  }
}

if (process.platform !== 'win32') {
  console.log('volumecheck: 非 Windows，跳过 PowerShell 缩放脚本验收')
  process.exit(0)
}

const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
if (!existsSync(shell)) {
  console.log('volumecheck: 找不到 Windows PowerShell，跳过：' + shell)
  process.exit(0)
}

function parseWav(buffer) {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE buffer')
  }
  let offset = 12
  let fmt = null
  let data = null
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        format: buffer.readUInt16LE(offset + 8),
        channels: buffer.readUInt16LE(offset + 10),
        sampleRate: buffer.readUInt32LE(offset + 12),
        bits: buffer.readUInt16LE(offset + 22),
      }
    } else if (id === 'data') {
      data = { offset: offset + 8, length: Math.min(size, buffer.length - offset - 8) }
      break
    }
    offset += 8 + size + (size % 2)
  }
  if (fmt === null || data === null) throw new Error('WAVE lacks fmt/data chunk')
  return { fmt, data }
}

function decodeSamples(buffer, parsed) {
  const { fmt, data } = parsed
  const out = []
  if (fmt.format === 1 && fmt.bits === 8) {
    for (let i = 0; i < data.length; i += 1) out.push(buffer[data.offset + i] - 128)
  } else if (fmt.format === 1 && fmt.bits === 16) {
    for (let i = 0; i + 1 < data.length; i += 2) out.push(buffer.readInt16LE(data.offset + i))
  } else if (fmt.format === 1 && fmt.bits === 24) {
    for (let i = 0; i + 2 < data.length; i += 3) {
      const p = data.offset + i
      out.push(buffer[p] | (buffer[p + 1] << 8) | (buffer[p + 2] << 16) << 8 >> 8)
    }
  } else if (fmt.format === 1 && fmt.bits === 32) {
    for (let i = 0; i + 3 < data.length; i += 4) out.push(buffer.readInt32LE(data.offset + i))
  } else if (fmt.format === 3 && fmt.bits === 32) {
    for (let i = 0; i + 3 < data.length; i += 4) out.push(buffer.readFloatLE(data.offset + i))
  } else {
    throw new Error('unsupported generated format ' + fmt.format + '/' + fmt.bits)
  }
  return out
}

function rmsAndMax(samples) {
  let sum = 0
  let max = 0
  for (const sample of samples) {
    sum += sample * sample
    if (Math.abs(sample) > max) max = Math.abs(sample)
  }
  return { rms: Math.sqrt(sum / Math.max(1, samples.length)), max }
}

function runEncodedScript(script, timeout = 15000) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return spawnSync(shell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true, timeout,
  })
}

function runScaleScript(wav, volume, out) {
  return runEncodedScript(volumePowerShellScript(wav, volume, out))
}

function runDynamicOutputScript(script) {
  return spawnSync(shell, packPowerShellArgs(script), { encoding: 'utf8', windowsHide: true, timeout: 15000 })
}

function parseDynamicInfo(stdout) {
  const line = String(stdout || '').split(/\r?\n/).find((candidate) => candidate.startsWith('SOUND_NOTIFY_DYNAMIC '))
  if (line === undefined) return null
  const parsed = {}
  for (const part of line.slice('SOUND_NOTIFY_DYNAMIC '.length).split(/\s+/)) {
    const at = part.indexOf('=')
    if (at <= 0) continue
    const value = part.slice(at + 1)
    if (value === 'True' || value === 'False') parsed[part.slice(0, at)] = value === 'True'
    else parsed[part.slice(0, at)] = Number.isFinite(Number(value)) ? Number(value) : value
  }
  return parsed
}

function makeWav(format, bits, values) {
  const bytesPerSample = bits / 8
  const data = Buffer.alloc(values.length * bytesPerSample)
  values.forEach((value, index) => {
    const p = index * bytesPerSample
    if (format === 1 && bits === 8) data.writeUInt8(value + 128, p)
    else if (format === 1 && bits === 16) data.writeInt16LE(value, p)
    else if (format === 1 && bits === 24) {
      let v = value
      if (v < 0) v += 0x1000000
      data[p] = v & 255
      data[p + 1] = (v >> 8) & 255
      data[p + 2] = (v >> 16) & 255
    } else if (format === 1 && bits === 32) data.writeInt32LE(value, p)
    else if (format === 3 && bits === 32) data.writeFloatLE(value, p)
    else throw new Error('unsupported makeWav format')
  })
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(format, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(8000, 24)
  header.writeUInt32LE(8000 * bytesPerSample, 28)
  header.writeUInt16LE(bytesPerSample, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const dir = mkdtempSync(join(tmpdir(), 'sound-notify-volumecheck-'))
try {
  console.log('volumecheck: sound-notify ' + VERSION + '  PowerShell=' + shell)
  console.log('\n[1] 真实系统 WAV：notify.wav @ 50% 的 PCM 幅度')
  const notify = 'C:\\Windows\\Media\\notify.wav'
  if (!existsSync(notify)) {
    check('C:\\Windows\\Media\\notify.wav 存在', false)
  } else {
    const original = readFileSync(notify)
    const out = join(dir, 'notify-50.wav')
    const scaledRun = runScaleScript(notify, 50, out)
    check('缩放脚本 exit 0', scaledRun.status === 0, scaledRun.stderr || String(scaledRun.error || ''))
    if (existsSync(out)) {
      const scaled = readFileSync(out)
      const o = parseWav(original)
      const s = parseWav(scaled)
      const before = rmsAndMax(decodeSamples(original, o))
      const after = rmsAndMax(decodeSamples(scaled, s))
      const ratio = after.rms / before.rms
      const maxRatio = after.max / before.max
      check('文件长度与 fmt/data 不变', scaled.length === original.length && s.fmt.bits === o.fmt.bits
        && s.fmt.sampleRate === o.fmt.sampleRate && s.fmt.channels === o.fmt.channels && s.data.length === o.data.length)
      check('data 之前的 RIFF/WAVE 头原样保留', scaled.subarray(0, o.data.offset).equals(original.subarray(0, o.data.offset)))
      check('RMS 降到 50%（±0.5%）', Math.abs(ratio - 0.5) <= 0.005, 'ratio=' + ratio.toFixed(5))
      check('峰值降到 50%（±0.5%）', Math.abs(maxRatio - 0.5) <= 0.005, 'ratio=' + maxRatio.toFixed(5))
      console.log('    rms ' + before.rms.toFixed(2) + ' → ' + after.rms.toFixed(2)
        + '；max ' + before.max + ' → ' + after.max)
    }
  }

  console.log('\n[2] PCM 支持的样本宽度（50%）')
  const cases = [
    ['PCM8', 1, 8, [-128, -64, 0, 64, 127], 1],
    ['PCM16', 1, 16, [-32768, -10000, 0, 10000, 32767], 1],
    ['PCM24', 1, 24, [-8388608, -12345, 0, 12345, 8388607], 1],
    ['PCM32', 1, 32, [-2147483648, -1000000, 0, 1000000, 2147483647], 1],
    ['FLOAT32', 3, 32, [-1, -0.5, 0, 0.25, 1], 1e-6],
  ]
  for (const [name, format, bits, values, tolerance] of cases) {
    const input = join(dir, name + '.wav')
    const output = join(dir, name + '-50.wav')
    const original = makeWav(format, bits, values)
    writeFileSync(input, original)
    const run = runScaleScript(input, 50, output)
    let ok = run.status === 0 && existsSync(output)
    let detail = run.stderr || ''
    if (ok) {
      const scaled = readFileSync(output)
      const got = decodeSamples(scaled, parseWav(scaled))
      const expected = values.map((v) => {
        const raw = v * 0.5
        if (format === 3) return raw
        const limit = bits === 8 ? [-128, 127] : bits === 16 ? [-32768, 32767] : bits === 24 ? [-8388608, 8388607] : [-2147483648, 2147483647]
        return Math.min(limit[1], Math.max(limit[0], Math.round(raw)))
      })
      ok = got.length === expected.length && got.every((v, i) => Math.abs(v - expected[i]) <= tolerance)
      detail = 'got=' + JSON.stringify(got) + ' expected=' + JSON.stringify(expected)
    }
    check(name + ' @ 50% 每个样本幅度约减半', ok, detail)
  }

  console.log('\n[3] 压缩/非 PCM WAV 不会假冒降音量')
  const bogus = makeWav(1, 16, [100, 200]).subarray(0, 44)
  bogus.writeUInt16LE(2, 20)
  const bogusPath = join(dir, 'compressed.wav')
  writeFileSync(bogusPath, bogus)
  const refused = runScaleScript(bogusPath, 50, join(dir, 'compressed-out.wav'))
  check('未知格式 exit != 0 且报 Unsupported WAVE format',
    refused.status !== 0 && String(refused.stderr).includes('Unsupported WAVE format'))

  console.log('\n[4] 真实播一声：ding.wav @ 50%（EncodedCommand → SoundPlayer(MemoryStream)）')
  const ding = 'C:\\Windows\\Media\\ding.wav'
  if (!existsSync(ding)) {
    check('C:\\Windows\\Media\\ding.wav 存在', false)
  } else {
    const started = Date.now()
    const played = spawnSync(shell, powerShellArgs(ding, 50), { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    const elapsed = Date.now() - started
    check('真实播放子进程 exit 0', played.status === 0, played.stderr || String(played.error || ''))
    check('阻塞到整段音频播完（>=400ms）', elapsed >= 400, String(elapsed) + 'ms')
    console.log('    playback ms=' + elapsed)
  }

  console.log('\n[5] 动态音量：确定性背景峰值下的增益（不播放，只写缩放后的 WAV）')
  const metricsOf = (file) => {
    const buffer = readFileSync(file)
    const measured = rmsAndMax(decodeSamples(buffer, parseWav(buffer)))
    return { peak: measured.max / 32768, rms: measured.rms / 32768 }
  }
  const notifyMetrics = metricsOf(notify)
  const balloon = 'C:\\Windows\\Media\\Windows Balloon.wav'
  const balloonMetrics = existsSync(balloon) ? metricsOf(balloon) : null
  const expectedGain = (metrics, volume, backgroundPeak) => {
    const base = volume / 100
    const maxGain = Math.max(base, DYNAMIC_VOLUME.ceiling / metrics.peak)
    const needed = Math.max(backgroundPeak * DYNAMIC_VOLUME.marginFactor / metrics.peak,
      backgroundPeak * DYNAMIC_VOLUME.rmsFactor / metrics.rms)
    return Math.min(maxGain, Math.max(base, needed))
  }
  const dynamicCases = [
    { name: '安静背景→保持基础音量', volume: 100, backgroundPeak: 0, state: 'base', metrics: notifyMetrics },
    { name: '基础音量已足够→不降不升', volume: 65, backgroundPeak: 0.01, state: 'base', metrics: notifyMetrics },
    { name: '中背景音→自动提高到约 2 倍于背景峰值并补足 RMS', volume: 100, backgroundPeak: 0.2, state: 'boosted', metrics: notifyMetrics },
    { name: '背景接近满刻度→升到安全上限并标记 limited', volume: 100, backgroundPeak: 0.8, state: 'limited', metrics: notifyMetrics },
    ...(balloonMetrics === null ? [] : [
      { name: '高波峰因数 Balloon.wav（审批/选项提示音）→ RMS 目标补足短促音效', volume: 100, backgroundPeak: 0.15, state: 'boosted', metrics: balloonMetrics, file: balloon },
      { name: 'Balloon.wav 在很响背景→ RMS 到达安全上限并标记 limited', volume: 100, backgroundPeak: 0.3, state: 'limited', metrics: balloonMetrics, file: balloon },
    ]),
  ]
  for (const item of dynamicCases) {
    const out = join(dir, 'dynamic-' + (item.file === undefined ? 'notify' : 'balloon') + '-' + item.state + '-' + String(item.backgroundPeak).replace('.', '_') + '.wav')
    const script = dynamicVolumePowerShellScript(item.file ?? notify, item.volume, { outputPath: out, backgroundPeak: item.backgroundPeak })
    const run = runDynamicOutputScript(script)
    const info = parseDynamicInfo(run.stdout)
    let ok = run.status === 0 && info !== null && existsSync(out)
    let detail = run.stderr || String(run.error || '')
    if (ok) {
      const scaled = readFileSync(out)
      const after = rmsAndMax(decodeSamples(scaled, parseWav(scaled)))
      const peakFs = after.max / 32768
      const rmsFs = after.rms / 32768
      const gain = expectedGain(item.metrics, item.volume, item.backgroundPeak)
      const expectedPeak = Math.min(DYNAMIC_VOLUME.ceiling, Math.max(item.volume / 100 * item.metrics.peak,
        item.backgroundPeak * DYNAMIC_VOLUME.marginFactor, item.backgroundPeak * DYNAMIC_VOLUME.rmsFactor * item.metrics.peak / item.metrics.rms))
      ok = info.state === item.state && Math.abs(info.gain - gain) < 0.01 && Math.abs(peakFs - expectedPeak) < 0.002
        && Math.abs(info.sourceRms - item.metrics.rms) < 0.00002
      detail = JSON.stringify({ info, peakFs: Number(peakFs.toFixed(6)), rmsFs: Number(rmsFs.toFixed(6)), expectedPeak: Number(expectedPeak.toFixed(6)) })
      if (item.state === 'boosted') {
        ok = ok && peakFs >= item.backgroundPeak * DYNAMIC_VOLUME.marginFactor * 0.995
          && rmsFs >= item.backgroundPeak * DYNAMIC_VOLUME.rmsFactor * 0.995
      }
    }
    check(item.name, ok, detail)
    if (ok) console.log('    ' + JSON.stringify(info))
  }

  console.log('\n[6] 动态音量：真实 WASAPI 背景探测（默认输出播放约 20% 数字峰值的测试正弦）')
  const bgValues = Array.from({ length: 8000 * 3 }, (_, index) => {
    const fade = Math.min(1, index / 400, (8000 * 3 - 1 - index) / 400)
    return Math.round(Math.sin(2 * Math.PI * 220 * index / 8000) * 6553 * fade)
  })
  const bgWav = join(dir, 'background-tone-20pct.wav')
  writeFileSync(bgWav, makeWav(1, 16, bgValues))
  const background = spawn(shell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
    "(New-Object Media.SoundPlayer '" + bgWav + "').PlaySync()"], { stdio: 'ignore', windowsHide: true })
  try {
    await new Promise((resolve) => setTimeout(resolve, 350))
    // 这里走正式 powerShellArgs 的 gzip+Bootstrap 路径并真实播放，既验 WASAPI，也验命令行长度安全。
    const args = powerShellArgs(notify, 100, { dynamic: true })
    const started = Date.now()
    const run = spawnSync(shell, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    const elapsed = Date.now() - started
    const info = parseDynamicInfo(run.stdout)
    if (info !== null && info.probe === 'fallback') {
      console.log('  （当前环境没有可测的默认输出端点或探测不可用，跳过真实 WASAPI 断言：' + String(run.stdout).trim() + '）')
    } else if (info !== null && info.muted) {
      console.log('  （系统输出静音，无法验证自动增益；动态音量不会擅自取消系统静音，跳过）')
    } else {
      const outputPeak = info === null ? 0 : info.sourcePeak * info.gain
      const outputRms = info === null ? 0 : info.sourceRms * info.gain
      check('真实背景峰值被读到且增益自动高于基础音量（probe=wasapi, state=boosted）',
        run.status === 0 && info !== null && info.probe === 'wasapi' && info.state === 'boosted'
        && info.backgroundPeak > 0.05 && info.gain > 1.1,
        JSON.stringify(info))
      check('按实测背景选出的增益使输出峰值至少为背景 2 倍，不越过安全上限',
        info !== null && outputPeak >= info.backgroundPeak * DYNAMIC_VOLUME.marginFactor * 0.95
        && outputPeak <= DYNAMIC_VOLUME.ceiling + 0.001,
        JSON.stringify({ outputPeak: Number(outputPeak.toFixed(4)), backgroundPeak: info && info.backgroundPeak }))
      check('RMS 目标生效：输出平均能量达到背景峰值的 60%（短促高尖峰提示音得到额外补足）',
        info !== null && info.sourceRms > 0.01 && info.gain > info.backgroundPeak * DYNAMIC_VOLUME.marginFactor / info.sourcePeak
        && outputRms >= info.backgroundPeak * DYNAMIC_VOLUME.rmsFactor * 0.995,
        JSON.stringify({ sourceRms: info && info.sourceRms, outputRms: Number(outputRms.toFixed(4)), targetRms: info && info.backgroundPeak * DYNAMIC_VOLUME.rmsFactor }))
      check('生产 gzip+Bootstrap 命令可在 Windows 命令行长度内真实播放（exit 0，含编译/探测/整段音频）',
        run.status === 0 && args[args.length - 1].length < 16000 && elapsed >= 800,
        JSON.stringify({ status: run.status, commandChars: args[args.length - 1].length, elapsed, stderr: String(run.stderr || '').slice(0, 200) }))
      console.log('    playback ms=' + elapsed + ' commandChars=' + args[args.length - 1].length)
      if (info !== null) console.log('    ' + JSON.stringify(info))
    }
  } finally {
    background.kill()
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('\n' + (failures === 0 ? 'volumecheck 全部通过 ✔' : 'volumecheck ' + failures + ' 项失败 ✖'))
process.exit(failures === 0 ? 0 : 1)
