import { sb, enc, fail, httpError, FREE_MAX } from './_lib.js'

// You manage the 3 free passes here (list, add, remove). Protected by ADMIN_KEY.
export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') throw httpError(405, 'method not allowed')
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}
    const key = process.env.ADMIN_KEY || ''
    if (!key || body.key !== key) throw httpError(403, 'wrong admin key')
    const id = String(body.deriv_id || '').trim()
    const list = async () => sb('free_passes?select=deriv_id,note,created_at&order=created_at.asc')
    if (body.action === 'list') return res.status(200).json({ ok: true, max: FREE_MAX, passes: await list() })
    if (!/^[A-Za-z0-9_-]{3,20}$/.test(id)) throw httpError(400, 'Enter a Deriv account ID like CR1234567')
    if (body.action === 'add') {
      const now = await list()
      if (!now.some((p) => p.deriv_id === id)) {
        if (now.length >= FREE_MAX) throw httpError(409, 'Only ' + FREE_MAX + ' free passes are allowed. Remove one first.')
        await sb('free_passes', { method: 'POST', body: { deriv_id: id, note: String(body.note || '').slice(0, 60) } })
      }
      return res.status(200).json({ ok: true, max: FREE_MAX, passes: await list() })
    }
    if (body.action === 'remove') {
      await sb('free_passes?deriv_id=eq.' + enc(id), { method: 'DELETE' })
      return res.status(200).json({ ok: true, max: FREE_MAX, passes: await list() })
    }
    throw httpError(400, 'action must be list, add or remove')
  } catch (e) { fail(res, e) }
}
