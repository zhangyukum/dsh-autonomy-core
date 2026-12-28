#!/usr/bin/env node
// dsh-autonomy-core — generic autonomy runner (Node.js, zero external dependencies)
// Reads <dataDir>/schedule.json, runs due tasks, verifies DELIVERABLES (never trusts rc alone),
// tries fallback_command for self-healing, retries with retry_after_min, escalates after
// max_fails consecutive failures (disables task + appends alerts.md), writes heartbeat + ledger.
// Usage:
//   node runner.mjs --once [--data-dir DIR]
//   node runner.mjs --task <id> [--data-dir DIR]
//   node runner.mjs --status [--data-dir DIR]
//   node runner.mjs --selftest
// Safety: runs only tasks with permission=="auto" and a command; never deletes data; no network calls.

import { readFileSync, writeFileSync, appendFileSync, existsSync, statSync, mkdirSync, renameSync, rmSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const argv = process.argv.slice(2)
function argVal(flag, def = '') {
  const i = argv.indexOf(flag)
  if (i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1]
  return def
}
const DATA_DIR = argVal('--data-dir') || process.env.AUTONOMY_DATA_DIR || join(homedir(), '.dsh', 'autonomy-core')

const pad = (n) => String(n).padStart(2, '0')
function fmt(ts = Date.now()) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
function ymd(ts = Date.now()) { const d = new Date(ts); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` }
function dateStr(ts = Date.now()) { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
function hm(ts = Date.now()) { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
function parseLast(s) {
  if (!s) return 0
  const t = new Date(String(s).replace(' ', 'T')).getTime()
  return Number.isFinite(t) ? t : 0
}
function loadJson(p, def) {
  try { return JSON.parse(readFileSync(p, 'utf8') || 'null') ?? def } catch { return def }
}
function saveJson(p, obj) {
  const tmp = p + '.tmp'
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  renameSync(tmp, p)
}
function appendLedger(dataDir, text, task = '', extra = {}) {
  try {
    appendFileSync(join(dataDir, 'ledger.jsonl'), JSON.stringify({ ts: fmt(), task, runner: true, text, ...extra }) + '\n', 'utf8')
  } catch {}
}

export function due(task, nowMs = Date.now()) {
  if (!task || task.enabled === false) return false
  if (task.permission !== 'auto' || !task.command) return false
  const trig = String(task.trigger || '').trim().toLowerCase()
  const last = parseLast(task.lastRun)
  const m = /^every\s+(\d+)\s*min$/.exec(trig)
  if (m) return (nowMs - last) >= Number(m[1]) * 60000
  if (/^\d{2}:\d{2}$/.test(trig)) {
    const [hh, mm] = trig.split(':').map(Number)
    const d = new Date(nowMs)
    const nowMin = d.getHours() * 60 + d.getMinutes()
    if (nowMin < hh * 60 + mm) return false
    const lastSameDay = !!last && ymd(last) === ymd(nowMs)
    if (!lastSameDay) return true
    // A run forced before today's scheduled time must not swallow today's scheduled run.
    if (hm(last) < trig) return true
    const st = String(task.status || '')
    const failed = st.startsWith('FAIL') || st.startsWith('ESCALATE') || Number(task.failCount || 0) > 0
    if (failed) {
      const retryMin = task.retry_after_min === undefined || task.retry_after_min === null ? 5 : Number(task.retry_after_min)
      return (nowMs - last) >= retryMin * 60000
    }
    return false
  }
  return false // manual or unrecognized trigger
}

function expand(s, ctx) {
  return String(s)
    .replace(/\{YYYYMMDD\}/g, ctx.ymd)
    .replace(/\{YYYY-MM-DD\}/g, ctx.date)
    .replace(/\{DATA_DIR\}/g, ctx.dataSourceDir || '')
    .replace(/\{WORKSPACE\}/g, ctx.workspace || '')
    .replace(/\{AUTONOMY_DATA_DIR\}/g, ctx.autonomyDir || '')
}

function runCommand(command, timeoutSec, ctx) {
  const timeout = Math.max(1000, Number(timeoutSec || 300) * 1000)
  const opts = {
    cwd: ctx.workspace || process.cwd(),
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      AUTONOMY_DATA_DIR: ctx.autonomyDir,
      AUTONOMY_WORKSPACE: ctx.workspace || '',
      ...(ctx.dataSourceDir ? { AUTONOMY_DATA_SOURCE_DIR: ctx.dataSourceDir } : {}),
    },
  }
  let r
  try {
    if (Array.isArray(command)) {
      const parts = command.map((x) => expand(x, ctx))
      r = spawnSync(parts[0], parts.slice(1), opts)
    } else {
      const s = expand(String(command), ctx)
      if (s.includes('|')) {
        const parts = s.split('|').map((x) => x.trim()).filter(Boolean)
        r = spawnSync(parts[0], parts.slice(1), opts)
      } else if (process.platform === 'win32') {
        r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', s], opts)
      } else {
        r = spawnSync('/bin/sh', ['-c', s], opts)
      }
    }
  } catch (e) {
    return { rc: 9, out: `EXC ${String(e && e.message || e)}` }
  }
  if (r.error) {
    if (r.error.code === 'ETIMEDOUT') return { rc: 124, out: `TIMEOUT ${Math.round(timeout / 1000)}s` }
    return { rc: 9, out: `EXC ${String(r.error.message || r.error)}` }
  }
  const out = `${r.stdout || ''}${r.stderr ? '\n' + r.stderr : ''}`.trim()
  return { rc: r.status === null ? 9 : r.status, out }
}

export function verify(task, rc, out, nowMs, ctx) {
  if (rc !== 0) return { ok: false, detail: `rc=${rc}` }
  const v = task.verify ? expand(task.verify, ctx) : ''
  if (!v) {
    const t = String(out || '').trim()
    return { ok: t.length > 0, detail: t ? `stdout ${t.length} 字 (无 verify 声明，仅自检级)` : 'stdout 空' }
  }
  try {
    if (!existsSync(v)) return { ok: false, detail: `产物不存在: ${v}` }
    const st = statSync(v)
    const minBytes = Number(task.verify_min_bytes || 1)
    if (st.size < minBytes) return { ok: false, detail: `产物过小 ${st.size}<${minBytes}: ${v}` }
    const ageMin = (nowMs - st.mtimeMs) / 60000
    const maxAge = Number(task.verify_max_age_min || 180)
    if (ageMin > maxAge) return { ok: false, detail: `产物过旧 ${ageMin.toFixed(1)} 分钟 > ${maxAge} 分钟: ${v}` }
    let cond = task.verify_contains
    if (cond) {
      if (!Array.isArray(cond)) cond = [cond]
      const txt = readFileSync(v, 'utf8').slice(0, 300000)
      const miss = cond.filter((c) => !txt.includes(String(c)))
      if (miss.length) return { ok: false, detail: `产物缺少关键读数: ${miss.join(',')}` }
    }
    return { ok: true, detail: `产物OK size=${st.size} age=${ageMin.toFixed(1)}min` }
  } catch (e) {
    return { ok: false, detail: `verify EXC ${String(e && e.message || e)}` }
  }
}

function selftest() {
  let pass = 0, fail = 0
  const chk = (name, got, want) => { const ok = got === want; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} got=${got} want=${want}`); ok ? pass++ : fail++ }
  const day = new Date(); day.setHours(0, 0, 0, 0)
  const at = (h, m, dOffset = 0) => day.getTime() + dOffset * 86400000 + h * 3600000 + m * 60000
  // every Nmin
  chk('every 5min not due after 1min', due({ trigger: 'every 5min', permission: 'auto', command: 'x', lastRun: fmt(at(10, 0)) }, at(10, 1)), false)
  chk('every 5min due after 5min', due({ trigger: 'every 5min', permission: 'auto', command: 'x', lastRun: fmt(at(10, 0)) }, at(10, 5)), true)
  // daily HH:MM
  chk('daily not due before at', due({ trigger: '15:45', permission: 'auto', command: 'x', lastRun: fmt(at(15, 45, -1)) }, at(9, 0)), false)
  chk('daily due after at (yesterday lastRun)', due({ trigger: '15:45', permission: 'auto', command: 'x', lastRun: fmt(at(15, 45, -1)) }, at(15, 45)), true)
  chk('daily pre-schedule forced OK still due at at', due({ trigger: '15:45', permission: 'auto', command: 'x', lastRun: fmt(at(0, 30)), status: 'OK' }, at(15, 45)), true)
  chk('daily already run after at not due', due({ trigger: '15:45', permission: 'auto', command: 'x', lastRun: fmt(at(15, 45)), status: 'OK' }, at(16, 0)), false)
  chk('daily failed retries after retry_after_min', due({ trigger: '15:45', permission: 'auto', command: 'x', lastRun: fmt(at(15, 45)), status: 'FAIL(1)', failCount: 1, retry_after_min: 5 }, at(15, 50)), true)
  // manual & approval never due
  chk('manual trigger never due', due({ trigger: 'manual', permission: 'auto', command: 'x' }, at(15, 45)), false)
  chk('approval permission never due', due({ trigger: '15:45', permission: 'approval', command: 'x' }, at(15, 45)), false)
  // verify
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-autonomy-selftest-'))
  try {
    const f = join(tmp, 'out.md')
    writeFileSync(f, '# result\n判定：PASS\n', 'utf8')
    const ctx = { ymd: ymd(), date: dateStr(), workspace: tmp, autonomyDir: tmp, dataSourceDir: tmp }
    chk('verify rc!=0 fails', verify({ verify: f }, 1, '', Date.now(), ctx).ok, false)
    chk('verify file+contains passes', verify({ verify: f, verify_contains: ['判定：PASS'] }, 0, '', Date.now(), ctx).ok, true)
    chk('verify missing contains fails', verify({ verify: f, verify_contains: ['NOPE'] }, 0, '', Date.now(), ctx).ok, false)
    chk('verify missing file fails', verify({ verify: join(tmp, 'missing.md') }, 0, '', Date.now(), ctx).ok, false)
    chk('verify no-verify rc0 empty stdout fails', verify({}, 0, '', Date.now(), ctx).ok, false)
    chk('verify no-verify rc0 non-empty stdout passes', verify({}, 0, 'ok', Date.now(), ctx).ok, true)
  } finally { try { rmSync(tmp, { recursive: true, force: true }) } catch {} }
  console.log(`\nSELFTEST ${pass} PASS / ${fail} FAIL`)
  return fail === 0 ? 0 : 9
}

function main() {
  if (argv.includes('--selftest')) return selftest()
  mkdirSync(DATA_DIR, { recursive: true })
  const schPath = join(DATA_DIR, 'schedule.json')
  const cfg = loadJson(join(DATA_DIR, 'config.json'), {})
  const sc = loadJson(schPath, { version: 1, tasks: [] })
  const tasks = Array.isArray(sc.tasks) ? sc.tasks : []
  const ds = cfg.dataSource || {}
  const ctx = {
    ymd: ymd(), date: dateStr(),
    workspace: cfg.workspaceDir || process.env.AUTONOMY_WORKSPACE || process.cwd(),
    autonomyDir: DATA_DIR,
    dataSourceDir: ds.kind === 'directory' ? String(ds.path || '') : String(ds.dataDir || ''),
  }
  if (argv.includes('--status')) {
    const out = {
      dataDir: DATA_DIR, time: fmt(),
      tasks: tasks.map((t) => ({ id: t.id, trigger: t.trigger, enabled: t.enabled !== false, permission: t.permission, status: t.status || '', failCount: t.failCount || 0, lastRun: t.lastRun || '' })),
      heartbeat: loadJson(join(DATA_DIR, 'runner_heartbeat.json'), null),
    }
    console.log(JSON.stringify(out, null, 2))
    return 0
  }
  const nowMs = Date.now()
  const taskIdx = argv.indexOf('--task')
  const targetIds = taskIdx >= 0 ? argv.slice(taskIdx + 1).filter((x) => !x.startsWith('--')) : null
  const selected = (taskIdx >= 0) ? tasks.filter((t) => !targetIds || !targetIds.length || targetIds.includes(t.id)) : tasks.filter((t) => due(t, nowMs))
  const hb = { ts: fmt(nowMs), due: selected.map((t) => t.id), ran: [], ok: 0, fail: 0, escalated: [] }
  for (const t of selected) {
    if (t.permission !== 'auto' || !t.command) continue
    const timeout = Number(t.timeout || 300)
    let { rc, out } = runCommand(t.command, timeout, ctx)
    let v = verify(t, rc, out, Date.now(), ctx)
    const tried = [t.command]
    let healed = false
    if (!v.ok && t.fallback_command) {
      const r2 = runCommand(t.fallback_command, timeout, ctx)
      const v2 = verify(t, r2.rc, r2.out, Date.now(), ctx)
      tried.push(t.fallback_command)
      if (v2.ok) { healed = true; v.ok = true; v.detail = 'HEALED via fallback: ' + v2.detail; rc = r2.rc; out = r2.out }
      else { v.detail = v.detail + ' ； fallback FAIL: ' + v2.detail; if (r2.rc !== 0) rc = r2.rc }
    }
    t.lastRun = fmt(Date.now())
    t.lastAttempt = t.lastRun
    const maxFails = Number(t.max_fails || cfg.maxFails || 3)
    if (v.ok) {
      t.status = 'OK' + (healed ? ' (healed)' : '')
      t.failCount = 0
      hb.ok++
      appendLedger(DATA_DIR, `[${t.id}] ${t.status} detail=${v.detail}`, t.id)
    } else {
      const n = Number(t.failCount || 0) + 1
      t.failCount = n
      if (n >= maxFails) {
        t.status = `ESCALATE(${n} fails)`
        t.enabled = false
        hb.escalated.push(t.id)
        try { appendFileSync(join(DATA_DIR, 'alerts.md'), `- ${fmt()}｜${t.id}｜连续${n}次失败已停用需人工修：${String(v.detail).slice(0, 200)}\n`, 'utf8') } catch {}
      } else {
        t.status = `FAIL(${n}) rc=${rc}`
      }
      hb.fail++
      appendLedger(DATA_DIR, `[${t.id}] ${t.status} detail=${v.detail} tried=${tried.length}`, t.id)
    }
    t.lastDetail = String(v.detail).slice(0, 300)
    hb.ran.push({ id: t.id, ok: v.ok, detail: String(v.detail).slice(0, 200) })
    console.log(`[RUN] ${String(t.id).padEnd(22)} ok=${v.ok} ${String(v.detail).slice(0, 120)}`)
    saveJson(schPath, sc)
  }
  saveJson(join(DATA_DIR, 'runner_heartbeat.json'), hb)
  console.log(`[HB] ${hb.ts} due=${hb.due.length} ran=${hb.ran.length} ok=${hb.ok} fail=${hb.fail}`)
  return 0
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/').replace(/^\//, '')}` || process.argv[1]?.endsWith('runner.mjs')) {
  try { process.exit(main()) } catch (e) { console.error('[FATAL]', e && e.stack || e); process.exit(9) }
}
