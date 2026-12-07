// Shared helpers for the Match Box lock: Supabase (REST), Deriv login check and Safaricom Daraja
const env = (k, d = '') => process.env[k] || d

export const FREE_MAX = 3
export const price = () => Math.max(1, Math.round(Number(env('PRICE_KES', '500')) || 500))
export const days = () => Math.max(1, Math.round(Number(env('PASS_DAYS', '30')) || 30))
export const enc = encodeURIComponent
export const httpError = (status, message) => Object.assign(new Error(message), { status })
export const fail = (res, e) => res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Server error: ' + e.message })

// ---------- Supabase over REST, with the service key (kept on the server only) ----------
export const sb = async (path, { method = 'GET', body, prefer } = {}) => {
  const url = env('SUPABASE_URL').replace(/\/$/, '') + '/rest/v1/' + path
  const key = env('SUPABASE_SERVICE_KEY')
  if (!url.startsWith('http') || !key) throw httpError(500, 'Supabase is not set up (SUPABASE_URL and SUPABASE_SERVICE_KEY)')
  const r = await fetch(url, {
    method,
    headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const t = await r.text()
  let j = null
  try { j = t ? JSON.parse(t) : null } catch (e) { j = null }
  if (!r.ok) throw httpError(500, 'Database error ' + r.status + ': ' + (j && j.message ? j.message : t.slice(0, 160)))
  return j
}
const idList = (ids) => '(' + ids.filter((i) => /^[A-Za-z0-9_-]+$/.test(i)).join(',') + ')'

// ---------- who is this? The Deriv login is checked with Deriv itself, so an ID cannot be borrowed ----------
export const derivIds = async (req) => {
  const auth = req.headers.authorization || ''
  if (!/^Bearer\s+\S+/.test(auth)) throw httpError(401, 'Log in with Deriv first')
  const r = await fetch('https://api.derivws.com/trading/v1/options/accounts', {
    headers: { Authorization: auth, 'Deriv-App-ID': req.headers['deriv-app-id'] || '' },
  })
  if (!r.ok) throw httpError(401, 'Deriv did not accept your login, please log in again')
  const j = await r.json()
  const list = (j.data || j.accounts || []).map((a) => ({
    id: a.account_id || a.accountId || a.loginid || a.id,
    demo: String(a.account_type || a.type || '').toLowerCase() === 'demo' || /^(DOT|VRT)/.test(a.account_id || a.accountId || a.loginid || a.id || ''),
  })).filter((a) => a.id && /^[A-Za-z0-9_-]+$/.test(a.id))
  if (!list.length) throw httpError(401, 'No Deriv account found for this login')
  const real = list.find((a) => !a.demo)
  return { ids: list.map((a) => a.id), primary: (real || list[0]).id }
}

// ---------- the entitlement: a free pass, or a paid pass that has not run out ----------
export const entitlement = async (ids) => {
  const l = idList(ids)
  const free = await sb('free_passes?deriv_id=in.' + l + '&select=deriv_id')
  if (free && free.length) return { ok: true, plan: 'free', until: null }
  const paid = await sb('access?deriv_id=in.' + l + '&paid_until=gt.' + enc(new Date().toISOString()) + '&select=deriv_id,paid_until&order=paid_until.desc&limit=1')
  if (paid && paid.length) return { ok: true, plan: 'paid', until: paid[0].paid_until }
  return { ok: false, plan: 'none', until: null }
}

// ---------- Safaricom Daraja ----------
const darajaBase = () => (env('DARAJA_ENV', 'sandbox') === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke')
let tokenCache = { v: '', exp: 0, base: '' }
export const darajaToken = async () => {
  if (tokenCache.v && Date.now() < tokenCache.exp && tokenCache.base === darajaBase()) return tokenCache.v
  const basic = Buffer.from(env('DARAJA_CONSUMER_KEY') + ':' + env('DARAJA_CONSUMER_SECRET')).toString('base64')
  const r = await fetch(darajaBase() + '/oauth/v1/generate?grant_type=client_credentials', { headers: { Authorization: 'Basic ' + basic } })
  let j = {}
  try { j = await r.json() } catch (e) { j = {} }
  if (!j.access_token) throw httpError(502, 'M-Pesa login failed, check the Daraja key and secret')
  tokenCache = { v: j.access_token, exp: Date.now() + (Number(j.expires_in || 3599) - 60) * 1000, base: darajaBase() }
  return j.access_token
}
export const stamp = () => {
  const d = new Date(Date.now() + 3 * 3600 * 1000) // Nairobi time
  const p = (n) => String(n).padStart(2, '0')
  return d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds())
}
const stkPassword = (ts) => Buffer.from(env('DARAJA_SHORTCODE') + env('DARAJA_PASSKEY') + ts).toString('base64')

export const normalizePhone = (p) => {
  let d = String(p || '').replace(/\D/g, '')
  if (d.startsWith('254')) d = d.slice(0)
  else if (d.startsWith('0')) d = '254' + d.slice(1)
  else if (d.length === 9) d = '254' + d
  return /^254[71]\d{8}$/.test(d) ? d : ''
}

export const stkPush = async ({ phone, amount, callback }) => {
  const token = await darajaToken()
  const ts = stamp()
  const r = await fetch(darajaBase() + '/mpesa/stkpush/v1/processrequest', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: env('DARAJA_SHORTCODE'),
      Password: stkPassword(ts),
      Timestamp: ts,
      TransactionType: env('DARAJA_TXN_TYPE', 'CustomerPayBillOnline'),
      Amount: amount,
      PartyA: phone,
      PartyB: env('DARAJA_SHORTCODE'),
      PhoneNumber: phone,
      CallBackURL: callback,
      AccountReference: 'MATCHBOX',
      TransactionDesc: 'Match Box pass',
    }),
  })
  let j = {}
  try { j = await r.json() } catch (e) { j = {} }
  if (String(j.ResponseCode) !== '0' || !j.CheckoutRequestID) {
    throw httpError(502, 'M-Pesa could not start the payment: ' + (j.errorMessage || j.ResponseDescription || j.CustomerMessage || 'unknown error'))
  }
  return { checkout_id: j.CheckoutRequestID, merchant_id: j.MerchantRequestID }
}

// asks Safaricom how a payment ended (used when the callback is slow). 'paid', 'failed' or 'pending'
export const stkQuery = async (checkoutId) => {
  const token = await darajaToken()
  const ts = stamp()
  const r = await fetch(darajaBase() + '/mpesa/stkpushquery/v1/query', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ BusinessShortCode: env('DARAJA_SHORTCODE'), Password: stkPassword(ts), Timestamp: ts, CheckoutRequestID: checkoutId }),
  })
  let j = {}
  try { j = await r.json() } catch (e) { j = {} }
  if (j.errorCode || j.ResultCode === undefined) return { state: 'pending', desc: j.errorMessage || '' }
  return String(j.ResultCode) === '0' ? { state: 'paid', desc: j.ResultDesc || '' } : { state: 'failed', desc: j.ResultDesc || 'Payment not completed' }
}

// moves one payment from pending to paid (only one caller can do this) and adds the days to the pass
export const credit = async (payment, receipt, paidAmount) => {
  const rows = await sb('payments?checkout_id=eq.' + enc(payment.checkout_id) + '&status=eq.pending', {
    method: 'PATCH',
    body: { status: 'paid', receipt: receipt || null, paid_amount: paidAmount, paid_at: new Date().toISOString() },
    prefer: 'return=representation',
  })
  if (!rows || !rows.length) return false
  const cur = await sb('access?deriv_id=eq.' + enc(payment.deriv_id) + '&select=paid_until')
  const now = Date.now()
  const from = cur && cur[0] && cur[0].paid_until && Date.parse(cur[0].paid_until) > now ? Date.parse(cur[0].paid_until) : now
  await sb('access?on_conflict=deriv_id', {
    method: 'POST',
    body: { deriv_id: payment.deriv_id, paid_until: new Date(from + days() * 86400000).toISOString(), updated_at: new Date().toISOString() },
    prefer: 'resolution=merge-duplicates',
  })
  return true
}
export const markPayment = (checkoutId, status, desc) =>
  sb('payments?checkout_id=eq.' + enc(checkoutId) + '&status=eq.pending', { method: 'PATCH', body: { status, result_desc: desc || null }, prefer: 'return=representation' })
export const pendingFor = async (ids) => {
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString()
  return sb('payments?deriv_id=in.' + idList(ids) + '&status=eq.pending&created_at=gte.' + enc(since) + '&select=*&order=created_at.desc&limit=3')
}
