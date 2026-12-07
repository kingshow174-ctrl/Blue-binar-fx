import { useEffect, useRef, useState } from 'react'

// Lock around the Match Box tab: a free pass, or a paid pass bought with M-Pesa (STK push).
export default function BoxGate({ token, active, children }) {
  const [info, setInfo] = useState(null)
  const [busy, setBusy] = useState(false)
  const [phone, setPhone] = useState(() => { try { return localStorage.bbfx_phone || '' } catch (e) { return '' } })
  const [msg, setMsg] = useState('')
  const [paying, setPaying] = useState(false)
  const poll = useRef(null)
  const alive = useRef(true)
  const tokenRef = useRef(token)
  tokenRef.current = token

  const hdr = () => ({ Authorization: 'Bearer ' + tokenRef.current, 'Deriv-App-ID': import.meta.env.VITE_DERIV_CLIENT_ID || '' })
  const check = async (quiet) => {
    if (!tokenRef.current) return null
    if (!quiet) setBusy(true)
    try {
      const r = await fetch('/api/access', { headers: hdr() })
      let j = null
      try { j = await r.json() } catch (e) { j = null }
      if (!alive.current) return null
      if (!r.ok || !j || typeof j.ok !== 'boolean') {
        if (!quiet) setMsg(j && j.error ? j.error : 'The access check is not working on the server (HTTP ' + r.status + '). Open /api/access on your site to see why.')
        return null
      }
      setInfo(j)
      if (j.ok) { setMsg(''); setPaying(false) }
      return j
    } catch (e) {
      if (alive.current && !quiet) setMsg('No internet connection, try again')
      return null
    } finally {
      if (alive.current && !quiet) setBusy(false)
    }
  }
  useEffect(() => { alive.current = true; return () => { alive.current = false; clearInterval(poll.current) } }, [])
  useEffect(() => { if (token && active && !(info && info.ok)) check() }, [token, active])
  // an unlocked tab keeps checking, so a pass that ran out or was removed locks again
  useEffect(() => {
    if (!info || !info.ok) return undefined
    const wait = info.until ? Math.max(5000, Math.min(Date.parse(info.until) - Date.now() + 1000, 300000)) : 600000
    const t = setTimeout(() => check(true), wait)
    return () => clearTimeout(t)
  }, [info])

  const startPoll = () => {
    clearInterval(poll.current)
    let n = 0
    poll.current = setInterval(async () => {
      n += 1
      const j = await check(true)
      if (j && j.ok) { clearInterval(poll.current); return }
      if (n >= 30) {
        clearInterval(poll.current)
        if (alive.current) { setPaying(false); setMsg('Still waiting. If you have paid, tap Check payment.') }
      }
    }, 3000)
  }
  const pay = async () => {
    setMsg('')
    setPaying(true)
    try {
      const r = await fetch('/api/mpesa-stk', { method: 'POST', headers: { ...hdr(), 'Content-Type': 'application/json' }, body: JSON.stringify({ phone }) })
      let j = null
      try { j = await r.json() } catch (e) { j = null }
      if (!r.ok || !j || !j.ok) { setMsg(j && j.error ? j.error : 'The payment service is not working on the server (HTTP ' + r.status + '). Open /api/mpesa-stk on your site to see why.'); setPaying(false); return }
      try { localStorage.bbfx_phone = phone } catch (e) { /* ignore */ }
      if (j.access) { await check(); return }
      setMsg(j.message || 'Check your phone and enter your M-Pesa PIN')
      startPoll()
    } catch (e) {
      setMsg('No connection, try again')
      setPaying(false)
    }
  }

  if (info && info.ok) {
    return (
      <>
        <div className="gate-bar">
          {info.plan === 'free' ? 'Match Box · free pass' : 'Match Box · paid until ' + new Date(info.until).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}
        </div>
        {children}
      </>
    )
  }
  return (
    <div className="ou">
      <section className="ou-card gate">
        <div className="ou-h"><b>MATCH BOX</b><span>locked</span></div>
        {!token ? (
          <div className="ou-note">Log in with Deriv first. Your Deriv account is how we check your access.</div>
        ) : !info ? (
          <>
            <div className="ou-note">{busy ? 'Checking your access…' : msg || 'Checking your access…'}</div>
            {!busy && msg && <button className="ou-chip2" onClick={() => check()}>Try again</button>}
          </>
        ) : (
          <>
            <div className="gate-price"><b>KES {info.price}</b><span>for {info.days} days of Match Box</span></div>
            <div className="ou-note">Pay with M-Pesa. You will get a prompt on your phone to enter your PIN, and the tab unlocks by itself.</div>
            <label>M-Pesa phone number
              <input type="tel" inputMode="numeric" placeholder="0712345678" value={phone} disabled={paying} onChange={(e) => setPhone(e.target.value)} />
            </label>
            <button className="ou-go" disabled={paying || !phone.trim()} onClick={pay}>{paying ? 'WAITING FOR PAYMENT…' : 'PAY KES ' + info.price + ' WITH M-PESA'}</button>
            <button className="ou-chip2" disabled={busy} onClick={() => check()}>Check payment</button>
            {info.pending && !paying && <div className="ou-note">A payment is being confirmed…</div>}
          </>
        )}
        {msg && info && <div className="ou-note gate-msg">{msg}</div>}
      </section>
    </div>
  )
}
