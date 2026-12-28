// dsh-autonomy-core — DeepSeek Harness 的量化交易程序智能化自动化运行的自治核心（通用版，DeepSeek Harness 插件）
// 数据源接口 + 任务调度 + 产物级验收 + 失败自愈 + 台账/告警/心跳。
// 安全：纯本地、零网络、零遥测；默认只读，执行器 dispatchEnabled 默认 false 且仅跑 permission=auto 任务；
// 绝不自动下单、绝不删除数据、不改生产阈值；数据源由用户提供（本插件不含录屏/OCR 数据采集）。
import { readFileSync, writeFileSync, appendFileSync, existsSync, statSync, mkdirSync, readdirSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-autonomy-core'
export const inject = ['tools', 'systemPrompt']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const RUNNER = join(PLUGIN_DIR, 'runner.mjs')

function beat(logFile, msg) { try { appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`, 'utf8') } catch {} }
function pad(n) { return String(n).padStart(2, '0') }
function nowLocal(ts = Date.now()) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
function ymd(ts = Date.now()) { const d = new Date(ts); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` }
function dateStr(ts = Date.now()) { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
function parseTs(s) {
  if (!s) return 0
  const t = new Date(String(s).replace(' ', 'T')).getTime()
  return Number.isFinite(t) ? t : 0
}
function ageMinOf(s) { const t = parseTs(s); return t ? Math.max(0, Math.round((Date.now() - t) / 60000)) : null }

function dslToJsonSchema(dsl) {
  const properties = {}; const required = []
  for (const [k, v] of Object.entries(dsl || {})) {
    properties[k] = { type: (v && v.type) || 'string', description: (v && v.description) || '' }
    if (v && v.required) required.push(k)
  }
  const out = { type: 'object', properties, additionalProperties: false }
  if (required.length) out.required = required
  return out
}
function defineSimpleTool(o) {
  const tool = {
    name: o.name,
    description: o.description,
    parameters: dslToJsonSchema(o.parameters),
    output: { schema: o.output.schema, render: o.output.render },
    async execute(args, exec) { return o.execute(args, exec) },
  }
  if (o.isConcurrencySafe) tool.isConcurrencySafe = o.isConcurrencySafe
  return tool
}

export function apply(ctx, config = {}) {
  const dataDir = (config && config.dataDir) ? String(config.dataDir) : (process.env.AUTONOMY_DATA_DIR || join(homedir(), '.dsh', 'autonomy-core'))
  try { mkdirSync(dataDir, { recursive: true }) } catch {}
  const paths = {
    config: join(dataDir, 'config.json'),
    schedule: join(dataDir, 'schedule.json'),
    ledger: join(dataDir, 'ledger.jsonl'),
    heartbeat: join(dataDir, 'runner_heartbeat.json'),
    alerts: join(dataDir, 'alerts.md'),
    pluginHeartbeat: join(dataDir, '_plugin_heartbeat.log'),
  }
  try {
    if (!existsSync(paths.schedule)) writeFileSync(paths.schedule, JSON.stringify({ version: 1, tasks: [] }, null, 2), 'utf8')
    if (!existsSync(paths.config)) writeFileSync(paths.config, JSON.stringify({ dataSource: null, workspaceDir: '', dispatchEnabled: false }, null, 2), 'utf8')
  } catch {}
  beat(paths.pluginHeartbeat, `APPLY dataDir=${dataDir}`)

  const readJson = (p, def) => { try { return JSON.parse(readFileSync(p, 'utf8') || 'null') ?? def } catch { return def } }
  const writeJson = (p, obj) => { const tmp = p + '.tmp'; writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8'); renameSync(tmp, p) }
  const readJsonl = (p) => {
    const out = []
    try { for (const ln of readFileSync(p, 'utf8').split(/\r?\n/)) { const s = ln.trim(); if (!s) continue; try { out.push(JSON.parse(s)) } catch {} } } catch {}
    return out
  }
  const getConfigJson = () => readJson(paths.config, {})
  const dispatchOn = () => (config && config.dispatchEnabled === true) || getConfigJson().dispatchEnabled === true
  const appendLedger = (text, task = '') => { try { appendFileSync(paths.ledger, JSON.stringify({ ts: nowLocal(), task, text, plugin: true }) + '\n', 'utf8') } catch {} }

  function expand(s) {
    const cj = getConfigJson(); const ds = cj.dataSource || {}
    return String(s)
      .replace(/\{YYYYMMDD\}/g, ymd())
      .replace(/\{YYYY-MM-DD\}/g, dateStr())
      .replace(/\{DATA_DIR\}/g, ds.kind === 'directory' ? String(ds.path || '') : String(ds.dataDir || ''))
      .replace(/\{WORKSPACE\}/g, String(cj.workspaceDir || process.cwd()))
      .replace(/\{AUTONOMY_DATA_DIR\}/g, dataDir)
  }
  function expandPath(p) {
    let s = String(p || '')
    if (s === '~') return homedir()
    if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2))
    return s
  }

  function dataSourceCheck(ds) {
    if (ds && Array.isArray(ds.sources) && ds.sources.length) {
      const results = ds.sources.map((s) => {
        const nm = String((s && (s.name || s.id)) || 'source')
        const r = checkSingle(s || {})
        return { name: nm, ok: !!r.ok, detail: r.detail || '', hint: String((s && s.hint) || '') }
      })
      const total = results.length
      const missing = results.filter((r) => !r.ok)
      const level = total - missing.length
      const minLevel = ds.minLevel !== undefined ? Number(ds.minLevel) : total
      const ok = level >= minLevel
      const missTxt = missing.length ? '｜缺: ' + missing.map((m) => m.name + (m.hint ? '(' + m.hint + ')' : '')).join('；') : ''
      return {
        ok, full: missing.length === 0, level, total, okCount: level, minLevel, missing, results,
        detail: `数据源完备度 ${level}/${total} 级${missing.length ? '｜未达标 ' + missing.map((m) => m.name).join(',') : ''}${missTxt}`,
      }
    }
    return checkSingle(ds)
  }
  function checkSingle(ds) {
    if (!ds || typeof ds !== 'object' || !ds.kind) return { ok: false, detail: '未配置数据源（请先 autonomy_datasource set）' }
    if (ds.kind === 'directory') {
      if (!ds.path) return { ok: false, detail: 'dataSource.path 为空' }
      const abs = expandPath(ds.path)
      if (!existsSync(abs)) return { ok: false, detail: `数据目录不存在: ${abs}` }
      let st
      try { st = statSync(abs) } catch (e) { return { ok: false, detail: `无法访问: ${abs}` } }
      if (!st.isDirectory()) return { ok: false, detail: `不是目录: ${abs}` }
      const files = []
      ;(function walk(dir, depth) {
        if (depth > 2) return
        let ents = []
        try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of ents) {
          if (e.name.startsWith('.')) continue
          const fp = join(dir, e.name)
          if (e.isDirectory()) walk(fp, depth + 1)
          else { try { files.push({ p: fp, mtime: statSync(fp).mtimeMs }) } catch {} }
        }
      })(abs, 0)
      const minFiles = Number(ds.minFiles || 1)
      if (files.length < minFiles) return { ok: false, detail: `目录文件数 ${files.length} < ${minFiles}: ${abs}`, files: files.length, path: abs }
      const maxAgeMin = Number(ds.maxAgeMin || 0)
      if (maxAgeMin > 0) {
        const newest = Math.max(...files.map((f) => f.mtime))
        const age = (Date.now() - newest) / 60000
        if (age > maxAgeMin) return { ok: false, detail: `最新数据龄 ${age.toFixed(1)} 分钟 > ${maxAgeMin} 分钟: ${abs}`, files: files.length, path: abs }
        return { ok: true, detail: `目录 OK files=${files.length} newestAge=${age.toFixed(1)}min: ${abs}`, files: files.length, path: abs }
      }
      return { ok: true, detail: `目录 OK files=${files.length}: ${abs}`, files: files.length, path: abs }
    }
    if (ds.kind === 'command') {
      const cmd = ds.command
      if (!cmd || (Array.isArray(cmd) && !cmd.length) || (typeof cmd === 'string' && !cmd.trim())) return { ok: false, detail: 'dataSource.command 为空' }
      const parts = Array.isArray(cmd) ? cmd.map(String) : (String(cmd).includes('|') ? String(cmd).split('|').map((x) => x.trim()).filter(Boolean) : null)
      const cj = getConfigJson()
      const opts = {
        cwd: expandPath(ds.cwd || cj.workspaceDir || process.cwd()),
        encoding: 'utf8',
        timeout: Math.max(1000, Number(ds.timeoutSec || 30) * 1000),
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', AUTONOMY_DATA_DIR: dataDir, ...(ds.path ? { AUTONOMY_DATA_SOURCE_DIR: expandPath(ds.path) } : {}) },
      }
      let r
      try {
        if (parts) r = spawnSync(parts[0], parts.slice(1).map((x) => expand(x)), opts)
        else if (process.platform === 'win32') r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', expand(String(cmd))], opts)
        else r = spawnSync('/bin/sh', ['-c', expand(String(cmd))], opts)
      } catch (e) { return { ok: false, detail: 'command EXC ' + String(e && e.message || e) } }
      if (r.error) return { ok: false, detail: 'command err ' + String(r.error.message || r.error) }
      const out = `${r.stdout || ''}${r.stderr || ''}`.trim()
      if (r.status !== 0) return { ok: false, detail: `command rc=${r.status} ${out.slice(-140)}` }
      if (ds.expectContains) {
        const conds = Array.isArray(ds.expectContains) ? ds.expectContains : [ds.expectContains]
        const miss = conds.filter((c) => !out.includes(String(c)))
        if (miss.length) return { ok: false, detail: `command 输出缺少 ${miss.join(',')}`, out: out.slice(-160) }
      }
      return { ok: true, detail: `command OK rc=0 ${out.slice(-140)}` }
    }
    return { ok: false, detail: `未知 dataSource.kind: ${ds.kind}（支持 directory|command）` }
  }

  function scheduleData() {
    const sc = readJson(paths.schedule, { version: 1, tasks: [] })
    if (!Array.isArray(sc.tasks)) sc.tasks = []
    return sc
  }
  function tasksSummary() {
    const tasks = scheduleData().tasks
    const enabled = tasks.filter((t) => t.enabled !== false)
    const auto = enabled.filter((t) => t.permission === 'auto')
    const failed = tasks.filter((t) => Number(t.failCount || 0) > 0 || String(t.status || '').startsWith('FAIL') || String(t.status || '').startsWith('ESCALATE'))
    return { tasks, enabled, auto, failed }
  }
  function heartbeatInfo() {
    const hb = readJson(paths.heartbeat, null)
    if (!hb) return null
    return { raw: hb, ageMin: ageMinOf(hb.ts), ts: hb.ts }
  }

  const textOut = {
    schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false },
    render: (_a, v) => [{ type: 'text', text: v.result }],
  }

  // system prompt section
  try {
    if (ctx && ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      ctx.systemPrompt.section({
        name: 'autonomy-core',
        order: 47,
        title: '量化交易程序智能化自动化运行的自治核心（dsh-autonomy-core）',
        text: '数据源由用户通过数据源接口提供（directory|command 两种适配器，本插件不做录屏/OCR 数据采集）。核心工具：autonomy_status（总览）、autonomy_datasource（数据源配置/体检）、autonomy_schedule（任务表）、autonomy_verify（产物级验收）、autonomy_run（默认关闭的执行器，仅 permission=auto）、autonomy_ledger、autonomy_gate、autonomy_alerts。纪律：rc0≠成功，必须看产物 verify；失败自愈走 fallback_command；连续失败达 max_fails(默认3)停用+告警；绝不自动下单、不删除数据。',
      })
    }
  } catch {}

  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') { beat(paths.pluginHeartbeat, 'SKIP no tools'); return }

  ctx.tools.register(defineSimpleTool({
    name: 'autonomy_status',
    description: '量化交易程序智能化自动化运行的自治核心总览（只读）：数据目录、执行器开关、数据源配置、任务总数/启用数/自动执行数、runner 心跳与龄、失败红项（failCount>0 或 FAIL/ESCALATE）、最近告警。',
    parameters: {},
    output: textOut,
    isConcurrencySafe: () => true,
    async execute() {
      const cj = getConfigJson(); const ds = cj.dataSource || null
      const s = tasksSummary(); const hb = heartbeatInfo()
      const lines = [`【量化交易程序智能化自动化运行的自治核心·总览】${nowLocal()}`]
      lines.push(`数据目录：${dataDir}`)
      lines.push(`执行器：${dispatchOn() ? '开启（仅 permission=auto 且有 command 的任务可执行）' : '关闭（默认只读安全；config.json 设 dispatchEnabled:true 开启）'}`)
      if (ds) {
        const dr = dataSourceCheck(ds)
        if (dr.results) {
          lines.push(`数据源：多源 ${dr.total} 个｜完备度 ${dr.level}/${dr.total} 级｜${dr.ok ? '达标' : '未达标（缺 ' + dr.missing.map((m) => m.name).join(',') + '）'}`)
          for (const m of dr.missing) lines.push(`  缺源 ${m.name}｜${m.detail}${m.hint ? '｜建议:' + m.hint : ''}`)
        } else {
          lines.push(`数据源：${ds.kind}${ds.kind === 'directory' ? ' → ' + (ds.path || '') : ' → ' + (Array.isArray(ds.command) ? ds.command.join(' ') : String(ds.command || ''))}`)
        }
      } else lines.push('数据源：未配置（请 autonomy_datasource set）')
      lines.push(`任务表：共 ${s.tasks.length} ｜ 启用 ${s.enabled.length} ｜ 自动可跑 ${s.auto.length} ｜ 失败红项 ${s.failed.length}`)
      if (hb) lines.push(`runner 心跳：${hb.ts}（${hb.ageMin === null ? '?' : hb.ageMin} 分钟前）｜ due=${(hb.raw.due || []).length} ｜ ran=${(hb.raw.ran || []).length} ｜ ok=${hb.raw.ok} ｜ fail=${hb.raw.fail}`)
      else lines.push('runner 心跳：无（runner.mjs --once 尚未执行）')
      for (const t of s.failed.slice(0, 8)) lines.push(`  RED ${t.id}：status=${t.status || '?'}｜failCount=${t.failCount || 0}｜${String(t.lastDetail || '').slice(0, 80)}`)
      if (existsSync(paths.alerts)) {
        const al = readFileSync(paths.alerts, 'utf8').trim().split(/\r?\n/).filter(Boolean).slice(-3)
        if (al.length) lines.push(`最近告警：\n  ${al.join('\n  ')}`)
      }
      return { result: lines.join('\n') }
    },
  }))

  ctx.tools.register(defineSimpleTool({
    name: 'autonomy_datasource',
    description: '数据源接口（客户自有数据源适配器）：action=status 查看配置；action=check 实测数据源是否就绪（directory 检查目录/文件数/新鲜度；command 执行命令要求 rc=0 且可校验输出；也用 sources 多源接口按缺失数降级：完备度=源总数−缺失数，每缺一源降一级，缺源带 hint 提示补数方式）；action=set 写入配置（单源 kind=directory|command + path/command/minFiles/maxAgeMin/expectContains/timeoutSec；多源 sourcesJson 数组+可选 minLevel）。',
    parameters: {
      action: { type: 'string', description: 'status | check | set', required: true },
      kind: { type: 'string', description: 'directory | command（set 用）' },
      path: { type: 'string', description: 'directory 模式：数据目录路径（支持 ~）；也可作 command 模式附加环境目录' },
      command: { type: 'string', description: 'command 模式：命令字符串（可含 | 分隔参数）' },
      minFiles: { type: 'number', description: 'directory 模式：最少文件数（默认1）' },
      maxAgeMin: { type: 'number', description: 'directory 模式：最新文件龄上限（分钟，0=不校验）' },
      expectContains: { type: 'string', description: 'command 模式：输出必含关键字（多个用 | 分隔）' },
      timeoutSec: { type: 'number', description: 'command 模式超时秒（默认30）' },
      sourcesJson: { type: 'string', description: '多源配置：JSON 数组字符串，每项 {name, kind, path|command, minFiles?, maxAgeMin?, expectContains?, hint?}' },
      minLevel: { type: 'number', description: '多源配置：通过所需最低完备度等级（默认=源总数，即全齐才通过）' },
    },
    output: textOut,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const action = String(args.action || 'status').toLowerCase()
      const cj = getConfigJson()
      if (action === 'set') {
        if (args.sourcesJson) {
          let arr
          try { arr = JSON.parse(String(args.sourcesJson)) } catch (e) { return { result: '设置失败：sourcesJson 不是合法 JSON' } }
          if (!Array.isArray(arr) || !arr.length) return { result: '设置失败：sourcesJson 须为非空数组' }
          cj.dataSource = { sources: arr, ...(args.minLevel !== undefined ? { minLevel: Number(args.minLevel) } : {}) }
          writeJson(paths.config, cj)
          appendLedger('autonomy_datasource set sources=' + arr.length + ' minLevel=' + (cj.dataSource.minLevel ?? arr.length))
          return { result: `多源数据源已保存：${arr.length} 个源｜minLevel=${cj.dataSource.minLevel ?? arr.length}\n下一步 action=check 实测完备度（按缺失数降级）。` }
        }
        const kind = String(args.kind || '').toLowerCase()
        if (kind !== 'directory' && kind !== 'command') return { result: '设置失败：kind 必须是 directory 或 command' }
        const ds = { kind }
        if (kind === 'directory') {
          if (!args.path) return { result: '设置失败：directory 模式需要 path' }
          ds.path = String(args.path)
          if (args.minFiles !== undefined) ds.minFiles = Number(args.minFiles)
          if (args.maxAgeMin !== undefined) ds.maxAgeMin = Number(args.maxAgeMin)
        } else {
          if (!args.command) return { result: '设置失败：command 模式需要 command' }
          ds.command = String(args.command)
          if (args.path) ds.path = String(args.path)
          if (args.expectContains) ds.expectContains = String(args.expectContains).split(/[|;]/).map((x) => x.trim()).filter(Boolean)
          if (args.timeoutSec !== undefined) ds.timeoutSec = Number(args.timeoutSec)
        }
        cj.dataSource = ds; writeJson(paths.config, cj)
        appendLedger('autonomy_datasource set ' + JSON.stringify(ds))
        return { result: `数据源已保存：${JSON.stringify(ds)}\n下一步可 action=check 实测就绪。` }
      }
      if (action === 'check') {
        const r = dataSourceCheck(cj.dataSource)
        if (r.results) {
          const lines = [`数据源体检：${r.ok ? 'OK' : 'FAIL'}｜完备度 ${r.level}/${r.total} 级${r.minLevel !== undefined ? '（要求 ' + r.minLevel + ' 级）' : ''}`]
          for (const it of r.results) lines.push(`${it.ok ? '✅' : '❌'} ${it.name}｜${it.detail}${!it.ok && it.hint ? '｜建议:' + it.hint : ''}`)
          return { result: lines.join('\n') }
        }
        return { result: `数据源体检：${r.ok ? 'OK' : 'FAIL'}｜${r.detail}` }
      }
      const ds = cj.dataSource
      return { result: ds ? `当前数据源配置：${JSON.stringify(ds, null, 2)}` : '未配置数据源：请用 autonomy_datasource set 设置（directory 或 command）。' }
    },
  }))

  ctx.tools.register(defineSimpleTool({
    name: 'autonomy_schedule',
    description: '任务表（schedule.json）：action=list 列出；action=add 新增任务（id/trigger/command 必填，trigger 支持 "every Nmin" / "HH:MM" / "manual"；permission 默认 approval，只有显式 permission=auto 才会被 runner 执行）；action=toggle 启停（id+enabled）。可声明 verify 产物路径（支持 {YYYYMMDD}/{YYYY-MM-DD}/{DATA_DIR}/{WORKSPACE}/{AUTONOMY_DATA_DIR}）、verify_min_bytes、verify_max_age_min、verify_contains、fallback_command、timeout、retry_after_min、max_fails。',
    parameters: {
      action: { type: 'string', description: 'list | add | toggle', required: true },
      id: { type: 'string', description: '任务 id' },
      name: { type: 'string', description: '任务名' },
      trigger: { type: 'string', description: 'every Nmin | HH:MM | manual' },
      command: { type: 'string', description: '命令串（可用 | 分隔 argv；支持占位符）' },
      fallbackCommand: { type: 'string', description: '失败自愈回退命令' },
      verify: { type: 'string', description: '产物路径（产物级验收）' },
      minBytes: { type: 'number', description: 'verify 最小字节（默认1）' },
      maxAgeMin: { type: 'number', description: 'verify 最大龄分钟（默认180）' },
      contains: { type: 'string', description: 'verify 产物必含文本，多个用 | 分隔' },
      timeout: { type: 'number', description: '单次执行超时秒（默认300）' },
      retryAfterMin: { type: 'number', description: '失败后重试间隔分钟（默认5）' },
      maxFails: { type: 'number', description: '连续失败停用阈值（默认3）' },
      permission: { type: 'string', description: 'auto | approval（默认 approval）' },
      enabled: { type: 'boolean', description: 'toggle 用：true/false' },
    },
    output: textOut,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const action = String(args.action || 'list').toLowerCase()
      const sc = scheduleData()
      if (action === 'add') {
        const id = String(args.id || '').trim()
        const trigger = String(args.trigger || '').trim()
        const command = String(args.command || '').trim()
        if (!id) return { result: '新增失败：缺 id' }
        if (sc.tasks.some((t) => t.id === id)) return { result: `新增失败：id 已存在 ${id}（可用 toggle 启停）` }
        if (!command) return { result: '新增失败：缺 command' }
        if (!/^every\s+\d+\s*min$/i.test(trigger) && !/^\d{2}:\d{2}$/.test(trigger) && trigger.toLowerCase() !== 'manual') return { result: '新增失败：trigger 须为 "every Nmin" / "HH:MM" / "manual"' }
        const t = {
          id, name: String(args.name || id), trigger, command,
          permission: ['auto', 'approval'].includes(String(args.permission || '')) ? String(args.permission) : 'approval',
          enabled: true,
        }
        if (args.fallbackCommand) t.fallback_command = String(args.fallbackCommand)
        if (args.verify) t.verify = String(args.verify)
        if (args.minBytes !== undefined) t.verify_min_bytes = Number(args.minBytes)
        if (args.maxAgeMin !== undefined) t.verify_max_age_min = Number(args.maxAgeMin)
        if (args.contains) t.verify_contains = String(args.contains).split(/[|;]/).map((x) => x.trim()).filter(Boolean)
        if (args.timeout !== undefined) t.timeout = Number(args.timeout)
        if (args.retryAfterMin !== undefined) t.retry_after_min = Number(args.retryAfterMin)
        if (args.maxFails !== undefined) t.max_fails = Number(args.maxFails)
        sc.tasks.push(t); writeJson(paths.schedule, sc)
        appendLedger(`autonomy_schedule add ${id} trigger=${trigger} permission=${t.permission}`)
        return { result: `已新增任务 ${id}｜trigger=${trigger}｜permission=${t.permission}｜verify=${t.verify || '(无)'}｜enabled=true` }
      }
      if (action === 'toggle') {
        const t = sc.tasks.find((x) => x.id === String(args.id || ''))
        if (!t) return { result: `未找到任务 ${args.id}` }
        t.enabled = args.enabled === undefined ? (t.enabled === false) : !!args.enabled
        if (t.enabled && String(t.status || '').startsWith('ESCALATE')) { t.failCount = 0; t.status = '' }
        writeJson(paths.schedule, sc)
        return { result: `任务 ${t.id} enabled=${t.enabled}` }
      }
      if (!sc.tasks.length) return { result: '任务表为空（schedule.json 无任务）。用 autonomy_schedule add 新增。' }
      const lines = [`任务表：共 ${sc.tasks.length} 条（${paths.schedule}）`]
      for (const t of sc.tasks) {
        lines.push(`- ${t.id}｜${t.name || ''}｜trigger=${t.trigger}｜permission=${t.permission}｜enabled=${t.enabled !== false}｜status=${t.status || '-'}｜fail=${t.failCount || 0}｜verify=${t.verify || '(无)'}`)
      }
      return { result: lines.join('\n') }
    },
  }))

  ctx.tools.register(defineSimpleTool({
    name: 'autonomy_verify',
    description: '按任务声明做一次产物级验收（只读，不执行命令）：检查 verify 路径存在、大小≥verify_min_bytes、龄≤verify_max_age_min、内容含 verify_contains。rc0≠成功，交付看产物读数。',
    parameters: { id: { type: 'string', description: '任务 id', required: true } },
    output: textOut,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const sc = scheduleData(); const t = sc.tasks.find((x) => x.id === String(args.id || ''))
      if (!t) return { result: `未找到任务 ${args.id}` }
      if (!t.verify) return { result: `任务 ${t.id} 未声明 verify：无产物级判据（运行验收仅 rc0+stdout 非空）。` }
      const cj = getConfigJson(); const ds = cj.dataSource || {}
      const ok = { verify: String(t.verify) }
      for (const k of ['verify_min_bytes', 'verify_max_age_min', 'verify_contains']) if (t[k] !== undefined) ok[k] = t[k]
      const fn = { ...ok }
      // run same verification logic locally
      const v = expand(String(t.verify))
      try {
        if (!existsSync(v)) return { result: `产物验收 FAIL：产物不存在: ${v}` }
        const st = statSync(v)
        const minBytes = Number(t.verify_min_bytes || 1)
        if (st.size < minBytes) return { result: `产物验收 FAIL：产物过小 ${st.size}<${minBytes}: ${v}` }
        const age = (Date.now() - st.mtimeMs) / 60000
        const maxAge = Number(t.verify_max_age_min || 180)
        if (age > maxAge) return { result: `产物验收 FAIL：产物过旧 ${age.toFixed(1)} 分钟 > ${maxAge}: ${v}` }
        let cond = t.verify_contains
        if (cond) {
          if (!Array.isArray(cond)) cond = [cond]
          const txt = readFileSync(v, 'utf8').slice(0, 300000)
          const miss = cond.filter((c) => !txt.includes(String(c)))
          if (miss.length) return { result: `产物验收 FAIL：缺少关键读数 ${miss.join(',')}: ${v}` }
        }
        return { result: `产物验收 OK：size=${st.size} age=${age.toFixed(1)}min: ${v}` }
      } catch (e) { return { result: `产物验收 EXC：${String(e && e.message || e)}` } }
    },
  }))

  ctx.tools.register(defineSimpleTool({
    name: 'autonomy_run',
    description: '执行器（默认关闭）：action=once 运行到期任务；action=task 指定 id 立即跑（仅 permission=auto 且有 command 的任务）。需 config.json dispatchEnabled=true 或插件配置 dispatchEnabled:true 才可执行，否则拒绝。',
    parameters: {
      action: { type: 'string', description: 'once | task（默认 once）' },
      id: { type: 'string', description: 'action=task 时的任务 id' },
      timeoutSec: { type: 'number', description: '本地 runner 超时秒（默认120）' },
    },
    output: textOut,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      if (!dispatchOn()) return { result: '拒绝执行：执行器关闭（dispatchEnabled=false）。请在 config.json 设 dispatchEnabled:true，或插件配置开启后再用 autonomy_run。' }
      const action = String(args.action || 'once').toLowerCase()
      const runArgs = [RUNNER]
      if (action === 'task') {
        if (!args.id) return { result: '缺少任务 id' }
        const t = scheduleData().tasks.find((x) => x.id === String(args.id))
        if (!t) return { result: `未找到任务 ${args.id}` }
        if (t.permission !== 'auto' || !t.command) return { result: `任务 ${args.id} 非 permission=auto 或无 command，拒绝执行` }
        runArgs.push('--task', String(args.id))
      } else {
        runArgs.push('--once')
      }
      runArgs.push('--data-dir', dataDir)
      const r = spawnSync(process.execPath, runArgs, {
        encoding: 'utf8', timeout: Math.max(5000, Number(args.timeoutSec || 120) * 1000),
        env: { ...process.env, AUTONOMY_DATA_DIR: dataDir }, maxBuffer: 8 * 1024 * 1024,
      })
      const out = `${r.stdout || ''}${r.stderr ? '\n[stderr] ' + r.stderr : ''}`.trim()
      appendLedger(`autonomy_run ${action}${args.id ? ' ' + args.id : ''} rc=${r.status}`)
      return { result: `runner rc=${r.status}\n${out.slice(-4000)}` }
    },
  }))

  ctx.tools.register(defineSimpleTool({
    name: 'autonomy_ledger',
    description: '自治台账（ledger.jsonl，只追加）：action=list 看最近记录（可 keyword 过滤，limit 默认20）；action=append 追加一条（text 必填，task 可选）。',
    parameters: {
      action: { type: 'string', description: 'list | append', required: true },
      keyword: { type: 'string', description: 'list 过滤关键字' },
      limit: { type: 'number', description: 'list 条数上限，默认20' },
      task: { type: 'string', description: 'append 关联任务 id' },
      text: { type: 'string', description: 'append 内容' },
    },
    output: textOut,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const action = String(args.action || 'list').toLowerCase()
      if (action === 'append') {
        if (!args.text) return { result: '追加失败：text 必填' }
        appendLedger(String(args.text), String(args.task || ''))
        return { result: `已追加台账：${String(args.text).slice(0, 120)}` }
      }
      let rows = readJsonl(paths.ledger)
      if (args.keyword) rows = rows.filter((r) => JSON.stringify(r).includes(String(args.keyword)))
      const lim = Math.max(1, Math.min(200, Number(args.limit || 20)))
      const tail = rows.slice(-lim)
      if (!tail.length) return { result: '台账为空' }
      return { result: tail.map((r) => `${r.ts}｜${r.task || '-'}｜${r.text || ''}`).join('\n') }
    },
  }))

  ctx.tools.register(defineSimpleTool({
    name: 'autonomy_gate',
    description: '自治门禁（只读）：①数据源已配置且体检通过（directory/command 实测）②任务表有启用且 permission=auto 的任务 ③runner 心跳存在且≤15分钟新鲜 ④无 ESCALATE 停用任务；输出 PASS/FAIL 与总判定。',
    parameters: {},
    output: textOut,
    isConcurrencySafe: () => true,
    async execute() {
      const cj = getConfigJson()
      const s = tasksSummary(); const hb = heartbeatInfo()
      const items = []
      const d = dataSourceCheck(cj.dataSource)
      items.push(['数据源已配置且就绪', d.ok, d.detail])
      items.push(['任务表有启用 auto 任务', s.auto.length >= 1, `auto=${s.auto.length} enabled=${s.enabled.length} total=${s.tasks.length}`])
      if (s.auto.length >= 1) {
        items.push(['runner 心跳新鲜(<=15min)', !!hb && hb.ageMin !== null && hb.ageMin <= 15, hb ? `ts=${hb.ts} age=${hb.ageMin}min` : '无心跳（请安排 runner.mjs --once 定时执行）'])
      }
      const esc = s.tasks.filter((t) => String(t.status || '').startsWith('ESCALATE'))
      items.push(['无 ESCALATE 停用任务', esc.length === 0, esc.length ? esc.map((t) => t.id).join(',') : '0 条'])
      let p = 0, f = 0; const lines = [`【自治门禁】${nowLocal()}`]
      for (const [nm, ok, det] of items) { if (ok) p++; else f++; lines.push(`${ok ? '✅ PASS' : '❌ FAIL'} ${nm}｜${det}`) }
      lines.push(`总判定：${f === 0 ? '✅ PASS' : '❌ FAIL'}（PASS ${p} / FAIL ${f}）`)
      return { result: lines.join('\n') }
    },
  }))

  ctx.tools.register(defineSimpleTool({
    name: 'autonomy_alerts',
    description: '查看自治告警（alerts.md，只读）：列出最近 limit 条连续失败停用等告警。',
    parameters: { limit: { type: 'number', description: '返回条数上限，默认10' } },
    output: textOut,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      if (!existsSync(paths.alerts)) return { result: '无告警（alerts.md 不存在）' }
      const lines = readFileSync(paths.alerts, 'utf8').split(/\r?\n/).filter(Boolean)
      const lim = Math.max(1, Math.min(100, Number(args.limit || 10)))
      return { result: lines.length ? lines.slice(-lim).join('\n') : '无告警（文件为空）' }
    },
  }))

  beat(paths.pluginHeartbeat, 'OK 8 tools registered')
}
