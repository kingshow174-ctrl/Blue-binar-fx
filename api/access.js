import { derivIds, entitlement, pendingFor, stkQuery, credit, markPayment, fail, price, days } from './_lib.js'

// Tells the app whether this Deriv login may use Match Box: a free pass or a paid pass.
export default async function handler(req, res) {
  try {
    const { ids } = await derivIds(req)
    let ent = await entitlement(ids)
    let pending = false
    if (!ent.ok) {
      // a payment may have gone through while the callback is late: ask Safaricom about it
      const pend = await pendingFor(ids)
      for (const p of pend || []) {
        if (!p.checkout_id) continue
        if (Date.now() - Date.parse(p.created_at) < 20000) { pending = true; continue }
        const q = await stkQuery(p.checkout_id)
        if (q.state === 'paid') await credit(p, null, p.amount)
        else if (q.state === 'failed') await markPayment(p.checkout_id, 'failed', q.desc)
        else pending = true
      }
      if (pend && pend.length) ent = await entitlement(ids)
    }
    res.status(200).json({ ok: ent.ok, plan: ent.plan, until: ent.until, pending: ent.ok ? false : pending, price: price(), days: days(), paybill: process.env.DARAJA_SHORTCODE || '' })
  } catch (e) { fail(res, e) }
}
