import { sb, enc, credit, markPayment, price } from './_lib.js'

const ack = (res) => res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' })

// Safaricom calls this when the customer has paid (or cancelled). The secret in the address keeps strangers out.
export default async function handler(req, res) {
  const secret = process.env.CALLBACK_SECRET || ''
  const k = (req.query && req.query.k) || ''
  if (!secret || k !== secret) return res.status(403).json({ error: 'forbidden' })
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}
    const cb = body.Body && body.Body.stkCallback
    if (!cb || !cb.CheckoutRequestID) return ack(res)
    const rows = await sb('payments?checkout_id=eq.' + enc(cb.CheckoutRequestID) + '&select=*&limit=1')
    const pay = rows && rows[0]
    if (!pay || pay.status !== 'pending') return ack(res)
    if (Number(cb.ResultCode) !== 0) {
      await markPayment(cb.CheckoutRequestID, Number(cb.ResultCode) === 1032 ? 'cancelled' : 'failed', cb.ResultDesc)
      return ack(res)
    }
    const items = (cb.CallbackMetadata && cb.CallbackMetadata.Item) || []
    const get = (n) => { const it = items.find((x) => x.Name === n); return it ? it.Value : undefined }
    const paid = Number(get('Amount'))
    if (!(paid + 0.001 >= price()) || !(paid + 0.001 >= pay.amount)) {
      await markPayment(cb.CheckoutRequestID, 'review', 'Paid ' + paid + ' but ' + pay.amount + ' was expected')
      return ack(res)
    }
    await credit(pay, get('MpesaReceiptNumber') ? String(get('MpesaReceiptNumber')) : null, paid)
    return ack(res)
  } catch (e) {
    // still answer Safaricom; the app also checks pending payments by itself
    return ack(res)
  }
}
