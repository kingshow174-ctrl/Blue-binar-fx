import { useEffect, useRef, useState } from 'react'
import { bus } from './bus.js'

const PUBLIC_WS = 'wss://api.derivws.com/trading/v1/options/ws/public'
const SYMS = [
  ['R_10', 'Volatility 10'], ['R_25', 'Volatility 25'], ['R_50', 'Volatility 50'],
  ['R_75', 'Volatility 75'], ['R_100', 'Volatility 100'],
]
const SYMN = Object.fromEntries(SYMS)
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const DEF = {
  syms: ['R_10', 'R_25', 'R_50', 'R_75', 'R_100'], auto: true, msym: 'R_100', digit: 5, win: 100, box: 10, dur: 1,
  stake: 1, mult: 5, rtrades: 5, rwin: true, sl: 50, tp: 0, maxT: 0, maxL: 0, instant: true, kind: 'differ',
}
const loadCfg = () => {
  try {
    const c = { ...DEF, ...JSON.parse(localStorage.bbfx_mb || '{}') }
    c.syms = (c.syms || []).filter((x) => SYMN[x])
    if (!c.syms.length) c.syms = DEF.syms
    if (!SYMN[c.msym]) c.msym = DEF.msym
    return c
  } catch (e) { return DEF }
}
const isDone = (c) => !!c && (Boolean(c.is_sold) || c.status === 'won' || c.status === 'lost')
const pnl = (c) => {
  if (c.profit !== undefined && c.profit !== null && c.profit !== '') {
    const p = Number(c.profit)
    if (!Number.isNaN(p)) return p
  }
  const buy = Number(c.buy_price)
  const pay = Number(c.payout)
  if (c.status === 'won' && Number.isFinite(buy) && Number.isFinite(pay)) return pay - buy
  if (c.status === 'lost' && Number.isFinite(buy)) return -buy
  return NaN
}
// share of every digit over the last L ticks and the least frequent digit
const share = (a, L) => {
  const have = Math.min(a.length, L)
  const cnt = new Array(10).fill(0)
  for (let i = a.length - have; i < a.length; i++) cnt[a[i]] += 1
  const pct = cnt.map((x) => (have ? (x * 100) / have : 0))
  let low = 0
  for (let d = 1; d < 10; d++) if (cnt[d] < cnt[low]) low = d
  return { have, L, ready: have >= L, pct, low, lowPct: pct[low] }
}

export default function MatchBox({ active, tradeOn, send, cur, demo, addHist, updHist }) {
  const [cfg, setCfg] = useState(loadCfg)
  const [, force] = useState(0)
  const [running, setRunning] = useState(false)
  const [stats, setStats] = useState({ net: 0, trades: 0, wins: 0, losses: 0 })
  const [log, setLog] = useState([])
  const [msg, setMsg] = useState('')

  const cfgRef = useRef(cfg)
  const runRef = useRef(false)
  const netRef = useRef(0)
  const doneN = useRef(0)
  const lossN = useRef(0)
  const recRef = useRef({ on: false, left: 0 })
  const errs = useRef(0)
  const digs = useRef({})
  const pip = useRef({})
  const lock = useRef(null)
  const reqs = useRef({})
  const pend = useRef(new Set())
  const openMap = useRef({})
  const armReq = useRef({})
  const armLatest = useRef({})
  const armP = useRef({})
  const armTs = useRef({})
  const armTries = useRef({})
  const settled = useRef({})
  const tb = useRef({})
  const lastEp = useRef({})
  const tickAt = useRef({})
  const pollAt = useRef({})
  const seq = useRef(1800000)
  const raf = useRef(0)
  const holds = useRef(0)
  const paused = useRef(false)
  const pauseTimer = useRef(null)
  const rateUntil = useRef(0)
  const sendRef = useRef(send)
  const tradeOnRef = useRef(tradeOn)
  const curRef = useRef(cur)
  const helpers = useRef({})
  cfgRef.current = cfg
  sendRef.current = send
  tradeOnRef.current = tradeOn
  curRef.current = cur
  helpers.current = { addHist, updHist }

  const L = clamp(Math.round(+cfg.win || 100), 50, 1000)
  const BOX = clamp(Math.round(+cfg.box || 10), 3, 10)
  const keepNow = Math.min(1000, L + 12)
  const [keep, setKeep] = useState(keepNow)
  useEffect(() => {
    const t = setTimeout(() => setKeep(keepNow), 600)
    return () => clearTimeout(t)
  }, [keepNow])
  const feedOn = !!active || running

  useEffect(() => { localStorage.bbfx_mb = JSON.stringify(cfg) }, [cfg])
  const setC = (p) => setCfg((c) => ({ ...c, ...p }))
  const addLog = (t) => setLog((l) => [t, ...l].slice(0, 16))
  const bump = () => {
    if (raf.current) return
    raf.current = requestAnimationFrame(() => { raf.current = 0; force((x) => x + 1) })
  }
  const togSym = (v) => {
    const has = cfg.syms.includes(v)
    if (has && cfg.syms.length === 1) return
    setC({ syms: has ? cfg.syms.filter((x) => x !== v) : [...cfg.syms, v] })
  }
  const shareOf = (sym) => share(digs.current[sym] || [], L)

  // ---------- stake: normal, or times 5 for a few trades after a loss ----------
  const baseStake = () => Math.max(0.35, Math.round((+cfgRef.current.stake || 0.35) * 100) / 100)
  const curStake = () => (recRef.current.on ? Math.max(0.35, Math.round(baseStake() * (+cfgRef.current.mult || 1) * 100) / 100) : baseStake())
  const kindOf = () => (cfgRef.current.kind === 'match' ? { type: 'DIGITMATCH', word: 'Matches' } : { type: 'DIGITDIFF', word: 'Differs' })
  const keyOf = (sym, x, stake) => [kindOf().type, sym, x, +cfgRef.current.dur || 1, stake, curRef.current].join('|')
  const botOpen = () => Object.keys(openMap.current).length + pend.current.size
  const slots = () => botOpen() + holds.current
  const forget = (id) => { if (id) sendRef.current({ forget: id }) }

  const stopBot = (why) => {
    paused.current = false
    clearTimeout(pauseTimer.current)
    runRef.current = false
    lock.current = null
    setRunning(false)
    Object.values(armP.current).forEach((a) => forget(a.subId))
    armP.current = {}
    armLatest.current = {}
    pend.current.clear()
    setMsg(why ? '■ ' + why : 'Stopped')
    if (why) addLog('■ ' + why)
  }

  // ---------- ready-to-buy price while an M is on its way to the entry box ----------
  const armOne = (sym, x, stake, key) => {
    const rid = ++seq.current
    armReq.current[rid] = { sym, key }
    armLatest.current[sym] = rid
    sendRef.current({
      proposal: 1, subscribe: 1, req_id: rid, amount: stake, basis: 'stake', contract_type: kindOf().type,
      currency: curRef.current || 'USD', duration: +cfgRef.current.dur || 1, duration_unit: 't',
      underlying_symbol: sym, barrier: String(x),
    })
  }
  const ensureArm = (sym, x) => {
    if (!runRef.current || !tradeOnRef.current || paused.current) return
    if (Date.now() < rateUntil.current) return
    const key = keyOf(sym, x, curStake())
    const a = armP.current[sym]
    if (a && a.key === key) return
    if (a) { forget(a.subId); delete armP.current[sym] }
    if (Date.now() - (armTs.current[sym] || 0) < 800) return
    armTs.current[sym] = Date.now()
    armOne(sym, x, curStake(), key)
  }
  const disarm = (sym) => {
    const a = armP.current[sym]
    if (a) { forget(a.subId); delete armP.current[sym] }
    delete armLatest.current[sym]
  }
  const refreshArms = () => {
    const lk = lock.current
    if (!lk || !runRef.current) return
    const a = digs.current[lk.sym] || []
    if (a.slice(-BOX).includes(lk.digit)) ensureArm(lk.sym, lk.digit)
  }

  const sendBuy = (meta, pid, ask, subId, armed, retried) => {
    const rid = ++seq.current
    reqs.current[rid] = { kind: 'buy', meta, subId, armed, retried, t: Date.now() }
    pend.current.add(rid)
    sendRef.current({ buy: pid, price: Number(ask) || meta.stake, req_id: rid })
  }
  const slow = (meta, retried) => {
    const rid = ++seq.current
    reqs.current[rid] = { kind: 'proposal', meta, retried, t: Date.now() }
    pend.current.add(rid)
    sendRef.current({
      proposal: 1, subscribe: 1, req_id: rid, amount: meta.stake, basis: 'stake', contract_type: meta.type,
      currency: curRef.current || 'USD', duration: meta.dur, duration_unit: 't',
      underlying_symbol: meta.sym, barrier: String(meta.x),
    })
  }

  const fire = (sym, x) => {
    const c = cfgRef.current
    if (slots() >= 1) return false
    if (Date.now() < rateUntil.current) return false
    if (+c.maxT > 0 && doneN.current >= +c.maxT) return false
    const stake = curStake()
    if (netRef.current - stake <= -Math.abs(+c.sl)) {
      stopBot('Next stake ' + stake + ' could pass your stop loss, stopped')
      return false
    }
    const meta = {
      sym, x, stake, type: kindOf().type, word: kindOf().word, dur: +c.dur || 1, rec: recRef.current.on, t0: Date.now(),
      trig: (digs.current[sym] || []).slice(-4).join(''),
    }
    const a = armP.current[sym]
    if (a && a.id && a.key === keyOf(sym, x, stake)) {
      delete armP.current[sym]
      delete armLatest.current[sym]
      sendBuy(meta, a.id, a.ask, a.subId, true, false)
    } else {
      slow(meta, false)
    }
    if (navigator.vibrate) navigator.vibrate(40)
    return true
  }

  // ---------- the picker: the volatility whose least frequent digit is the lowest ----------
  const pickNow = () => {
    const c = cfgRef.current
    if (!c.auto) {
      const d = clamp(Math.round(+c.digit), 0, 9)
      return { sym: c.msym, digit: d, pct: shareOf(c.msym).pct[d], manual: true }
    }
    let best = null
    c.syms.forEach((sym) => {
      const sh = shareOf(sym)
      if (!sh.ready) return
      if (!best || sh.lowPct < best.pct - 1e-9) best = { sym, digit: sh.low, pct: sh.lowPct }
    })
    return best
  }

  const lockOn = (p) => {
    lock.current = p
    addLog('🔍 Picked ' + SYMN[p.sym] + ': digit ' + p.digit + ' is the lowest at ' + p.pct.toFixed(1) + '%, watching its M')
    refreshArms()
  }

  // every tick of the locked market: watch the M travel along the first row, enter when it reaches the entry box
  const boxStep = (sym) => {
    if (!runRef.current || !tradeOnRef.current || paused.current) return
    if (slots() >= 1) return
    if (!lock.current) {
      const p = pickNow()
      if (!p) return
      lockOn(p)
    }
    const lk = lock.current
    if (lk.sym !== sym) return
    const a = digs.current[sym] || []
    if (a.length < BOX) return
    const x = lk.digit
    if (a.slice(-BOX).includes(x)) ensureArm(sym, x)
    else disarm(sym)
    if (a[a.length - BOX] === x) {
      if (fire(sym, x)) {
        addLog('🎯 ' + SYMN[sym] + ': M reached box ' + BOX + ', ' + kindOf().word + ' ' + x + ' bought')
        disarm(sym)
      }
    }
  }

  // ---------- results ----------
  const finish = (c, o, prov) => {
    const cid = String(c.contract_id)
    delete openMap.current[cid]
    const profit = pnl(c)
    if (Number.isNaN(profit)) return
    if (prov) settled.current[cid] = { meta: o.meta, profit, win: profit >= 0, t: Date.now() }
    const ex = prov ? c.exit_digit : typeof c.exit_tick_display_value === 'string' ? +c.exit_tick_display_value.slice(-1) : NaN
    helpers.current.updHist(c.contract_id, { status: profit >= 0 ? 'win' : 'loss', profit, exit: Number.isNaN(ex) ? undefined : ex })
    netRef.current += profit
    doneN.current += 1
    if (profit < 0) lossN.current += 1
    const cf = cfgRef.current
    // times 5 after a loss for a few trades, then back to the normal stake
    const rec = recRef.current
    let note = ''
    if (!rec.on) {
      if (profit < 0) {
        rec.on = true
        rec.left = Math.max(1, Math.round(+cf.rtrades || 1))
        note = ' · recovery: next ' + rec.left + ' trades at ' + curStake()
      }
    } else {
      rec.left -= 1
      if (profit >= 0 && cf.rwin !== false) { rec.on = false; rec.left = 0; note = ' · recovered, back to the normal stake' }
      else if (rec.left <= 0) { rec.on = false; note = ' · recovery trades used up, back to the normal stake' }
      else note = ' · recovery ' + (Math.max(1, Math.round(+cf.rtrades || 1)) - rec.left) + ' of ' + Math.max(1, Math.round(+cf.rtrades || 1)) + ' done'
    }
    setStats((st) => ({
      net: netRef.current, trades: st.trades + 1, wins: st.wins + (profit >= 0 ? 1 : 0), losses: st.losses + (profit < 0 ? 1 : 0),
    }))
    const ret = profit >= 0 && Number.isFinite(o.cost) ? o.cost + profit : 0
    addLog(
      (profit >= 0 ? '✅ ' : '❌ ') + SYMN[o.meta.sym] + ' ' + (o.meta.word || 'Matches') + ' ' + o.meta.x + ' · stake ' + o.meta.stake + (o.meta.trig ? ' · digits ' + o.meta.trig : '') +
      (ex == null || Number.isNaN(ex) ? '' : ' · exit ' + ex) + (o.lat != null ? ' · ' + o.lat + 'ms' : '') + ' · ' + (profit >= 0 ? '+' : '') + profit.toFixed(2) +
      (ret > 0 ? ' · total return ' + ret.toFixed(2) : '') + note
    )
    // the result is in: look for the next market and entry
    lock.current = null
    bump()
    if (!runRef.current) return
    if (netRef.current <= -Math.abs(+cf.sl)) return stopBot('Stop loss reached')
    if (+cf.tp > 0 && netRef.current >= +cf.tp) return stopBot('Take profit reached')
    if (+cf.maxT > 0 && doneN.current >= +cf.maxT) return stopBot('Finished ' + cf.maxT + ' trades')
    if (+cf.maxL > 0 && lossN.current >= +cf.maxL) return stopBot('Stopped after ' + cf.maxL + ' losses')
    const np = pickNow()
    if (np) lockOn(np)
  }
  const tryTick = (o, id, ep, d) => {
    if (cfgRef.current.instant === false) return
    if (o.noProv || !o.pt || !(o.payout > 0) || !(o.cost > 0)) return
    if (!(Number(ep) > o.pt)) return
    if (o.seen === 0 && Number(ep) - o.pt > 6) { o.noProv = true; return }
    o.seen += 1
    if (o.seen < (o.meta.dur || 1)) return
    const win = o.meta.type === 'DIGITDIFF' ? d !== o.meta.x : d === o.meta.x
    finish({ contract_id: id, profit: win ? o.payout - o.cost : -o.cost, exit_digit: d }, o, true)
  }
  const settleByTick = (sym, ep, d) => {
    const now = Date.now()
    Object.keys(settled.current).forEach((k) => { if (now - settled.current[k].t > 120000) delete settled.current[k] })
    const buf = (tb.current[sym] = (tb.current[sym] || []).slice(-12))
    buf.push({ ep: Number(ep), d })
    Object.keys(openMap.current).forEach((id) => {
      const o = openMap.current[id]
      if (!o || o.meta.sym !== sym) return
      tryTick(o, id, ep, d)
    })
  }
  const replayTicks = (id) => {
    const o = openMap.current[id]
    if (!o) return
    const buf = (tb.current[o.meta.sym] || []).slice()
    for (let i = 0; i < buf.length; i++) {
      if (!openMap.current[id]) return
      tryTick(o, id, buf[i].ep, buf[i].d)
    }
  }
  const reconcile = (c) => {
    const id = String(c.contract_id)
    const sm = settled.current[id]
    if (!sm) return
    delete settled.current[id]
    const real = pnl(c)
    if (Number.isNaN(real)) return
    const flip = (real >= 0) !== sm.win
    const ex = typeof c.exit_tick_display_value === 'string' ? +c.exit_tick_display_value.slice(-1) : NaN
    helpers.current.updHist(id, { status: real >= 0 ? 'win' : 'loss', profit: real, exit: Number.isNaN(ex) ? undefined : ex })
    netRef.current += real - sm.profit
    if (flip) lossN.current += real >= 0 ? -1 : 1
    setStats((st) => ({
      ...st, net: netRef.current, wins: st.wins + (flip ? (real >= 0 ? 1 : -1) : 0), losses: st.losses + (flip ? (real >= 0 ? -1 : 1) : 0),
    }))
    if (flip) addLog('⚠ Deriv corrected ' + SYMN[sm.meta.sym] + ' to ' + (real >= 0 ? 'WIN ' : 'LOSS ') + real.toFixed(2))
    if (!runRef.current) return
    const c2 = cfgRef.current
    if (netRef.current <= -Math.abs(+c2.sl)) stopBot('Stop loss reached')
    else if (+c2.tp > 0 && netRef.current >= +c2.tp) stopBot('Take profit reached')
    else if (+c2.maxL > 0 && lossN.current >= +c2.maxL) stopBot('Stopped after ' + c2.maxL + ' losses')
  }

  // ---------- messages from the trading socket ----------
  useEffect(() => {
    const already = (e) => e.code === 'AlreadySubscribed' || /already subscribed/i.test(e.message || '')
    const isRate = (e) => e.code === 'RateLimit' || /rate limit/i.test(e.message || '')
    const h = (m) => {
      if (m.msg_type === 'proposal_open_contract') {
        const c = m.proposal_open_contract
        if (c && isDone(c)) {
          const cid = String(c.contract_id)
          const o = openMap.current[cid]
          if (m.subscription) forget(m.subscription.id)
          if (o) finish(c, o)
          else if (settled.current[cid]) reconcile(c)
        }
        return
      }
      const rid = m.req_id || (m.echo_req && m.echo_req.req_id)
      if (!rid || rid < 1800000 || rid >= 1900000) return

      const ar = armReq.current[rid]
      if (ar) {
        const sym = ar.sym
        if (m.error) {
          if (isRate(m.error)) { rateUntil.current = Date.now() + 5000; addLog('Deriv asked to slow down, pausing 5s'); return }
          if (already(m.error)) {
            const n = (armTries.current[sym] || 0) + 1
            armTries.current[sym] = n
            if (n <= 5) setTimeout(() => { armTs.current[sym] = 0; refreshArms() }, 600)
            return
          }
          addLog('⚠ ' + SYMN[sym] + ': ' + m.error.message)
          return
        }
        if (m.msg_type === 'proposal') {
          if (!runRef.current || armLatest.current[sym] !== rid) {
            if (m.subscription) forget(m.subscription.id)
            return
          }
          const old = armP.current[sym]
          if (old && old.subId && m.subscription && old.subId !== m.subscription.id) forget(old.subId)
          armTries.current[sym] = 0
          armP.current[sym] = { id: m.proposal.id, ask: m.proposal.ask_price, subId: m.subscription && m.subscription.id, key: ar.key }
        }
        return
      }

      const r = reqs.current[rid]
      if (!r) return
      if (m.error) {
        pend.current.delete(rid)
        if (isRate(m.error)) { rateUntil.current = Date.now() + 5000; addLog('Deriv asked to slow down, pausing 5s'); return }
        if (r.kind === 'proposal' && already(m.error) && (r.meta.tries || 0) < 4) {
          holds.current += 1
          r.meta.tries = (r.meta.tries || 0) + 1
          setTimeout(() => { holds.current -= 1; slow(r.meta, r.retried) }, 450)
          return
        }
        if (r.kind === 'buy' && r.armed && !r.retried) {
          addLog('Fast price expired, retrying')
          slow(r.meta, true)
          return
        }
        addLog('⚠ ' + (m.error.code || '') + ' ' + m.error.message)
        errs.current += 1
        lock.current = null
        if (errs.current >= 3) stopBot('Stopped after repeated errors')
        return
      }
      if (m.msg_type === 'proposal' && r.kind === 'proposal') {
        if (r.done) return
        r.done = true
        pend.current.delete(rid)
        sendBuy(r.meta, m.proposal.id, m.proposal.ask_price, m.subscription && m.subscription.id, false, r.retried)
      } else if (m.msg_type === 'buy' && r.kind === 'buy') {
        pend.current.delete(rid)
        errs.current = 0
        const id = m.buy.contract_id
        openMap.current[String(id)] = {
          meta: r.meta, t: Date.now(), pt: Number(m.buy.purchase_time) || 0, seen: 0,
          lat: Date.now() - (r.meta.t0 || Date.now()), payout: Number(m.buy.payout), cost: Number(m.buy.buy_price),
        }
        sendRef.current({ proposal_open_contract: 1, contract_id: id, subscribe: 1, req_id: ++seq.current })
        helpers.current.addHist({
          id, t: Date.now(), symbol: r.meta.sym, type: r.meta.type || 'DIGITMATCH', barrier: r.meta.x, stake: Number(m.buy.buy_price), status: 'open',
        })
        forget(r.subId)
        replayTicks(String(id))
        bump()
      }
    }
    bus.fns.add(h)
    return () => bus.fns.delete(h)
  }, [])

  // ---------- watchdog ----------
  useEffect(() => {
    if (!running) return undefined
    const t = setInterval(() => {
      const now = Date.now()
      pend.current.forEach((rid) => {
        const r = reqs.current[rid]
        if (!r || now - r.t > 8000) {
          pend.current.delete(rid)
          lock.current = null
          addLog('No reply to a trade request, skipped')
        }
      })
      Object.entries(openMap.current).forEach(([id, o]) => {
        const age = now - o.t
        const expect = ((o.meta.dur || 1) * 2.5 + 5) * 1000
        if (age > expect && now - (pollAt.current[id] || 0) > 3000 && !paused.current) {
          pollAt.current[id] = now
          sendRef.current({ proposal_open_contract: 1, contract_id: Number(id), req_id: ++seq.current })
        }
        if (age > 90000) {
          delete openMap.current[id]
          stopBot('No result received for a trade, stopped for safety')
        }
      })
      refreshArms()
    }, 2000)
    return () => clearInterval(t)
  }, [running])

  // ---------- tick monitor: all picked volatilities, so the picker can compare them ----------
  const symKey = cfg.syms.join(',')
  useEffect(() => {
    const syms = Array.from(new Set([...cfgRef.current.syms, cfgRef.current.msym]))
    if (!feedOn || !syms.length) return undefined
    let dead = false
    let retry
    let sock
    const connect = () => {
      sock = new WebSocket(PUBLIC_WS)
      const subd = new Set()
      const sub = (sym) => {
        if (subd.has(sym) || sock.readyState !== 1) return
        subd.add(sym)
        sock.send(JSON.stringify({ ticks: sym, subscribe: 1 }))
      }
      sock.onopen = () => {
        tickAt.current = { __open: Date.now() }
        lastEp.current = {}
        tb.current = {}
        digs.current = {}
        syms.forEach((sym) => {
          sock.send(JSON.stringify({ ticks_history: sym, count: keep, end: 'latest', style: 'ticks' }))
          setTimeout(() => sub(sym), 3000)
        })
      }
      sock.onclose = () => { if (!dead) retry = setTimeout(connect, 2000) }
      sock.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.msg_type === 'history') {
          const sym = m.echo_req && m.echo_req.ticks_history
          if (!sym) return
          const hh = m.history || {}
          const pp = m.pip_size ?? hh.pip_size ?? pip.current[sym] ?? 2
          pip.current[sym] = pp
          digs.current[sym] = (hh.prices || []).map((p) => +Number(p).toFixed(pp).slice(-1)).slice(-keep)
          sub(sym)
          bump()
          return
        }
        if (m.error) {
          const sym = m.echo_req && m.echo_req.ticks_history
          if (sym) sub(sym)
          return
        }
        if (m.msg_type === 'tick') {
          const t = m.tick
          const sym = t.symbol ?? t.underlying_symbol ?? (m.echo_req && m.echo_req.ticks)
          if (!sym) return
          const ep0 = Number(t.epoch)
          if (ep0 && lastEp.current[sym] && ep0 <= lastEp.current[sym]) return
          if (ep0) lastEp.current[sym] = ep0
          pip.current[sym] = t.pip_size
          const d = +t.quote.toFixed(t.pip_size).slice(-1)
          digs.current[sym] = [...(digs.current[sym] || []).slice(-(keep - 1)), d]
          tickAt.current[sym] = Date.now()
          settleByTick(sym, t.epoch, d)
          boxStep(sym)
          bump()
        }
      }
    }
    connect()
    const refresh = setInterval(() => force((x) => x + 1), 1000)
    const stale = setInterval(() => {
      if (document.visibilityState !== 'visible' || !sock || sock.readyState !== 1) return
      const now = Date.now()
      const opened = tickAt.current.__open || now
      if (syms.some((sym) => now - (tickAt.current[sym] || opened) > 7000)) {
        addLog('Tick feed stalled, reconnecting')
        sock.close()
      }
    }, 2000)
    const vis = () => { if (document.visibilityState === 'visible' && sock) sock.close() }
    document.addEventListener('visibilitychange', vis)
    return () => {
      dead = true
      clearTimeout(retry)
      clearInterval(refresh)
      clearInterval(stale)
      document.removeEventListener('visibilitychange', vis)
      if (sock) sock.close()
    }
  }, [feedOn, symKey, cfg.msym, keep])

  useEffect(() => {
    if (!runRef.current) return
    if (!tradeOn) {
      paused.current = true
      pend.current.clear()
      armP.current = {}
      armLatest.current = {}
      armTs.current = {}
      setMsg('Connection lost, reconnecting… the bot resumes by itself')
      addLog('Connection lost, waiting to reconnect')
      pauseTimer.current = setTimeout(() => {
        if (runRef.current && paused.current) stopBot('Could not reconnect in 60 seconds, bot stopped')
      }, 60000)
    } else if (paused.current) {
      paused.current = false
      clearTimeout(pauseTimer.current)
      setMsg('Running')
      addLog('Reconnected, resuming')
      refreshArms()
    }
  }, [tradeOn])

  useEffect(() => {
    if (!running) return undefined
    let wl
    const get = () => {
      if (navigator.wakeLock) navigator.wakeLock.request('screen').then((l) => { wl = l }).catch(() => {})
    }
    get()
    const v = () => { if (document.visibilityState === 'visible') get() }
    document.addEventListener('visibilitychange', v)
    return () => {
      document.removeEventListener('visibilitychange', v)
      if (wl && wl.release) wl.release()
    }
  }, [running])

  const start = () => {
    const c = cfgRef.current
    if (!tradeOnRef.current) return setMsg('Log in first')
    if (!c.syms.length) return setMsg('Pick at least one market')
    if (!(+c.stake >= 0.35)) return setMsg('Stake must be at least 0.35')
    if (!(+c.sl > 0)) return setMsg('Set a stop loss above 0')
    if (!demo && !confirm('REAL account. The bot will trade automatically with real money. Start?')) return
    netRef.current = 0
    doneN.current = 0
    lossN.current = 0
    errs.current = 0
    recRef.current = { on: false, left: 0 }
    lock.current = null
    setStats({ net: 0, trades: 0, wins: 0, losses: 0 })
    runRef.current = true
    setRunning(true)
    setMsg('Looking for the market with the lowest digit')
    addLog('▶ Bot started')
    const sp = pickNow()
    if (sp) lockOn(sp)
  }
  const repick = () => {
    if (!runRef.current || slots() >= 1) return
    if (lock.current) disarm(lock.current.sym)
    lock.current = null
    addLog('↻ Looking for a new market')
    bump()
  }

  // ---------- screen ----------
  const scan = cfg.syms.map((sym) => ({ sym, ...shareOf(sym) }))
  const cand = pickNow()
  const lk = lock.current
  const view = lk || cand
  const vsym = view ? view.sym : cfg.syms[0]
  const vdig = view ? view.digit : 0
  const arr = digs.current[vsym] || []
  const sh = shareOf(vsym)
  const boxes = Array.from({ length: 30 }, (_, i) => arr[arr.length - 1 - i])
  const mPos = (() => {
    for (let i = 0; i < BOX; i++) if (arr[arr.length - 1 - i] === vdig) return i + 1
    return 0
  })()
  const openNow = botOpen()
  const rec = recRef.current
  const phase = !running ? 'idle' : paused.current ? 'paused' : openNow > 0 ? 'trading' : lk ? (mPos ? 'armed' : 'watching') : 'waiting'
  const PHASE_TXT = {
    idle: 'READY', paused: 'RECONNECTING', trading: 'TRADE OPEN · waiting for the result',
    armed: 'M at box ' + mPos + ' · ' + (BOX - mPos) + ' to go', watching: 'WATCHING · waiting for an M', waiting: 'LOOKING FOR A MARKET',
  }
  const cls = (() => {
    const mx = Math.max(...sh.pct)
    const mn = Math.min(...sh.pct)
    return (p) => (p === mx ? 'g' : p === mn ? 'r' : '')
  })()
  const recTxt = rec.on ? 'Recovery: trade ' + (Math.max(1, Math.round(+cfg.rtrades || 1)) - rec.left + 1) + ' of ' + Math.max(1, Math.round(+cfg.rtrades || 1)) + ' at ' + curStake() : 'Normal stake ' + curStake()

  return (
    <div className="ou">
      <section className="ou-hero">
        <div className="ou-orb" />
        <div className="ou-head">
          <div className="ou-hl">
            <div className="ou-eye">MATCH BOX · ENTRY AT BOX {BOX}</div>
            <h2 className="ou-title">Watch the M. Enter at {BOX}.</h2>
            <div className={'ou-pill ' + (phase === 'armed' ? 'armed' : phase === 'trading' ? 'trading' : phase === 'idle' ? 'idle' : phase === 'paused' ? 'paused' : 'watching')}><i />{PHASE_TXT[phase]}</div>
          </div>
          <div className={'ou-big ' + (view ? 'w' : '')}>
            <b>{view ? vdig : '–'}</b>
            <small>{view ? 'lowest ' + sh.pct[vdig].toFixed(1) + '%' : 'loading'}</small>
          </div>
        </div>
        <div className="ou-leg">
          <span className="w">{SYMN[vsym]}</span>
          <span className="o">{lk ? 'locked until the result' : cfg.auto ? 'best market right now' : 'your market'}</span>
        </div>
      </section>

      <section className="ou-card">
        <div className="ou-h"><b>BOXES</b><span>newest top-left · M = digit {vdig}</span></div>
        <div className="mb-grid">
          {boxes.map((d, i) => (
            <b key={i} className={'mb-box ' + (d === undefined ? 'x' : d === vdig ? 'm' : 'd') + (i === BOX - 1 ? ' entry' : '') + (i === 0 ? ' new' : '')}>
              {d === undefined ? '·' : d === vdig ? 'M' : 'D'}
            </b>
          ))}
        </div>
        <div className="mb-track">
          {Array.from({ length: BOX }, (_, i) => <i key={i} className={(mPos === i + 1 ? 'on' : '') + (i === BOX - 1 ? ' end' : '')}>{i + 1}</i>)}
        </div>
        <div className="ou-note">
          {mPos ? 'M is at box ' + mPos + (mPos < BOX ? ': ' + (BOX - mPos) + ' more tick' + (BOX - mPos > 1 ? 's' : '') + ' to the entry box' : ': entry box!') : 'No M in the first ' + BOX + ' boxes yet. The bot starts watching as soon as one appears.'}
        </div>
        <div className="mb-pct">
          <div><span>MATCH {vdig}</span><div className="bar"><b className="m" style={{ width: Math.max(4, sh.pct[vdig]) + '%' }}>{sh.ready ? Math.round(sh.pct[vdig]) + '%' : '…'}</b></div></div>
          <div><span>DIFFERS {vdig}</span><div className="bar"><b className="d" style={{ width: Math.max(4, 100 - sh.pct[vdig]) + '%' }}>{sh.ready ? Math.round(100 - sh.pct[vdig]) + '%' : '…'}</b></div></div>
        </div>
      </section>

      <section className="ou-card">
        <div className="ou-h"><b>MARKET PICKER</b><span>lowest digit over {L} ticks</span></div>
        <div className="ou-scan">
          {scan.map((x) => (
            <div key={x.sym} className={'r' + (lk && lk.sym === x.sym ? ' ok act' : cand && cand.sym === x.sym && !lk ? ' ok' : '')}>
              <span className="nm">{SYMN[x.sym]}</span>
              <span className="pc">{x.ready ? 'digit ' + x.low + ': ' + x.lowPct.toFixed(1) + '%' : 'loading ' + x.have + '/' + x.L}</span>
              <span className={'tg' + (lk && lk.sym === x.sym ? ' g' : cand && cand.sym === x.sym && !lk ? ' g' : '')}>{lk && lk.sym === x.sym ? 'LOCKED' : cand && cand.sym === x.sym && !lk ? 'BEST' : ''}</span>
            </div>
          ))}
        </div>
        <button className="ou-chip2" disabled={!running || openNow > 0 || !lk} onClick={repick}>Pick again</button>
        <div className="ou-note">
          {cfg.auto
            ? 'The bot picks the volatility whose least frequent digit has the lowest percentage and trades that digit. It stays on it until the trade has a result, then looks again.'
            : 'Auto pick is off: the bot uses ' + SYMN[cfg.msym] + ' and digit ' + clamp(Math.round(+cfg.digit), 0, 9) + '.'}
        </div>
      </section>

      <section className="ou-card">
        <div className="ou-h"><b>CIRCLES</b><span>{SYMN[vsym]}</span></div>
        <div className="ou-circles">
          {sh.pct.map((p, d) => (
            <div className="ou-cw" key={d}>
              <div className={'ou-c ' + cls(p) + (sh.ready ? '' : ' empty')}>
                <svg viewBox="0 0 64 64" aria-hidden="true">
                  <circle cx="32" cy="32" r="27" className="t" />
                  <circle cx="32" cy="32" r="27" className="p" strokeDasharray={2 * Math.PI * 27} strokeDashoffset={2 * Math.PI * 27 * (1 - clamp(p / 20, 0, 1))} transform="rotate(-90 32 32)" />
                </svg>
                <b>{d}</b>
                <small>{sh.ready ? p.toFixed(1) + '%' : '…'}</small>
              </div>
              <i className="ou-tri">{d === vdig ? '▲' : ''}</i>
            </div>
          ))}
        </div>
        <div className="ou-note">▲ = the digit the bot trades · green most · red least</div>
      </section>

      <section className="ou-card">
        <div className="ou-h"><b>BOT</b><span className={'ou-badge ' + (phase === 'armed' ? 'armed' : phase === 'trading' ? 'trading' : 'watching')}>{running ? 'RUNNING' : 'STOPPED'}</span></div>
        <button className={'ou-go ' + (running ? 'stop' : '')} onClick={() => (running ? stopBot('') : start())}>{running ? 'STOP BOT' : 'START BOT'}</button>
        {msg && <div className="ou-note">{msg}</div>}
        <div className="ou-stats">
          <div><small>Net P/L</small><b className={stats.net >= 0 ? 'win' : 'loss'}>{stats.net >= 0 ? '+' : ''}{stats.net.toFixed(2)}</b></div>
          <div><small>Win / Loss</small><b>{stats.wins} / {stats.losses}</b></div>
          <div><small>Next stake</small><b>{curStake()}</b></div>
        </div>
        <div className="ou-note">{recTxt} · open trades: {openNow > 0 ? 1 : 0} / 1 · trades done {stats.trades}{+cfg.maxT > 0 ? ' of ' + cfg.maxT : ''}</div>
      </section>

      <section className="ou-card">
        <div className="ou-h"><b>SETTINGS</b><span>picker and entry</span></div>
        <div className="ou-chips">
          {SYMS.map(([v, l]) => (
            <button key={v} className={cfg.syms.includes(v) ? 'on' : ''} disabled={running} onClick={() => togSym(v)}>{l}</button>
          ))}
        </div>
        <div className="ou-grid">
          <label>Trade
            <select disabled={running} value={cfg.kind === 'match' ? 'match' : 'differ'} onChange={(e) => setC({ kind: e.target.value })}>
              <option value="differ">Differs (wins when the next digit is different)</option>
              <option value="match">Matches (wins when the next digit is the same)</option>
            </select>
          </label>
          <label>Pick the market automatically
            <select disabled={running} value={cfg.auto ? 'on' : 'off'} onChange={(e) => setC({ auto: e.target.value === 'on' })}>
              <option value="on">On: lowest digit percentage</option>
              <option value="off">Off: use my market and digit</option>
            </select>
          </label>
          <label>Ticks for the percentages
            <input type="number" min="50" max="1000" disabled={running} value={cfg.win} onChange={(e) => setC({ win: e.target.value })} />
          </label>
          {!cfg.auto && (
            <>
              <label>My market
                <select disabled={running} value={cfg.msym} onChange={(e) => setC({ msym: e.target.value })}>
                  {SYMS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </label>
              <label>My digit
                <input type="number" min="0" max="9" disabled={running} value={cfg.digit} onChange={(e) => setC({ digit: e.target.value })} />
              </label>
            </>
          )}
          <label>Enter when the M is at box
            <input type="number" min="3" max="10" disabled={running} value={cfg.box} onChange={(e) => setC({ box: e.target.value })} />
          </label>
          <label>Contract length (ticks)
            <input type="number" min="1" max="10" disabled={running} value={cfg.dur} onChange={(e) => setC({ dur: e.target.value })} />
          </label>
        </div>
        <div className="ou-how">
          <b>How it trades</b>
          <span>Each tick a box is added at the top-left of the grid and the older ones move along. An M is a tick with the digit the bot trades.</span>
          <span>When an M reaches box {BOX} the bot buys <em>{kindOf().word}</em> on that digit. It then waits for the result before it looks for another market or another entry.</span>
          <span>After a loss the stake is multiplied by {+cfg.mult || 1} for the next {Math.max(1, Math.round(+cfg.rtrades || 1))} trades{cfg.rwin !== false ? ' (or until one wins)' : ''}, then it goes back to the normal stake.</span>
        </div>
      </section>

      <section className="ou-card">
        <div className="ou-h"><b>STAKE &amp; RISK</b></div>
        <div className="ou-grid">
          <label>Stake
            <input type="number" min="0.35" step="0.05" disabled={running} value={cfg.stake} onChange={(e) => setC({ stake: e.target.value })} />
          </label>
          <label>Multiply after a loss by
            <input type="number" min="1" max="20" step="0.5" disabled={running} value={cfg.mult} onChange={(e) => setC({ mult: e.target.value })} />
          </label>
          <label>Recovery trades
            <input type="number" min="1" max="30" disabled={running} value={cfg.rtrades} onChange={(e) => setC({ rtrades: e.target.value })} />
          </label>
          <label>A win ends the recovery
            <select disabled={running} value={cfg.rwin === false ? 'no' : 'yes'} onChange={(e) => setC({ rwin: e.target.value === 'yes' })}>
              <option value="yes">Yes, back to the normal stake</option>
              <option value="no">No, finish all recovery trades</option>
            </select>
          </label>
          <label>Stop loss
            <input type="number" min="0" step="0.5" disabled={running} value={cfg.sl} onChange={(e) => setC({ sl: e.target.value })} />
          </label>
          <label>Take profit (0 = off)
            <input type="number" min="0" step="0.5" disabled={running} value={cfg.tp} onChange={(e) => setC({ tp: e.target.value })} />
          </label>
          <label>Stop after trades (0 = off)
            <input type="number" min="0" max="1000" disabled={running} value={cfg.maxT} onChange={(e) => setC({ maxT: e.target.value })} />
          </label>
          <label>Stop after losses (0 = off)
            <input type="number" min="0" max="1000" disabled={running} value={cfg.maxL} onChange={(e) => setC({ maxL: e.target.value })} />
          </label>
          <label>Result speed
            <select disabled={running} value={cfg.instant === false ? 'safe' : 'instant'} onChange={(e) => setC({ instant: e.target.value === 'instant' })}>
              <option value="instant">Instant (from the tick feed)</option>
              <option value="safe">Safe (wait for Deriv)</option>
            </select>
          </label>
        </div>
      </section>

      <section className="ou-card">
        <div className="ou-h"><b>ACTIVITY</b></div>
        {log.length ? log.map((l, i) => <div className="ou-log" key={i}>{l}</div>) : <div className="ou-note">Nothing yet</div>}
      </section>
    </div>
  )
}
