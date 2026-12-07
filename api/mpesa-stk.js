import { derivIds, entitlement, normalizePhone, price, sb, stkPush, markPayment, enc, fail, httpError } from './_lib.js'

// Starts the M-Pesa payment: the customer gets a prompt on their phone to enter the PIN.
export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') throw httpError(405, 'method not allowed')
    const { ids, primary } = await derivIds(req)
    const ent = await entitlement(ids)
    if (ent.ok) return res.status(200).json({ ok: true, access: true, message: 'You already have access' })
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}
    const phone = normalizePhone(body.phone)
    if (!phone) throw httpError(400, 'Enter a Safaricom number like 0712345678')

    // do not send a second prompt while the first one is only seconds old
    const recent = new Date(Date.now() - 30000).toISOString()
    const open = await sb('payments?deriv_id=in.(' + ids.join(',') + ')&status=eq.pending&checkout_id=not.is.null&created_at=gte.' + enc(recent) + '&select=checkout_id&limit=1')
    if (open && open.length) return res.status(200).json({ ok: true, checkout_id: open[0].checkout_id, message: 'A payment prompt was just sent, check your phone' })

    const amount = price()
    const row = await sb('payments', { method: 'POST', body: { deriv_id: primary, phone, amount, status: 'pending' }, prefer: 'return=representation' })
    const id = row[0].id
    const host = req.headers['x-forwarded-host'] || req.headers.host || ''
    const base = process.env.PUBLIC_URL || 'https://' + host
    let push
    try {
      push = await stkPush({ phone, amount, callback: base.replace(/\/$/, '') + '/api/mpesa-callback?k=' + enc(process.env.CALLBACK_SECRET || '') })
    } catch (e) {
      await sb('payments?id=eq.' + id, { method: 'PATCH', body: { status: 'failed', result_desc: e.message.slice(0, 200) } })
      throw e
    }
    await sb('payments?id=eq.' + id, { method: 'PATCH', body: { checkout_id: push.checkout_id, merchant_id: push.merchant_id } })
    res.status(200).json({ ok: true, checkout_id: push.checkout_id, message: 'Check your phone and enter your M-Pesa PIN' })
  } catch (e) { fail(res, e) }
}
