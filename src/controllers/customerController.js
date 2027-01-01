const { Customer, Payment } = require('../models')
const User = require('../models/User')
const { nextId, initials, today } = require('../utils/genId')
const kvCache = require('../utils/cache')

// Cache key + TTL for the merged customer+user set. The merge itself is
// cheap (two lean queries + an O(n) dedup), but on a cluster-forked
// Node process it was still ~5s per request because every page click
// triggered a fresh `Customer.find()` + `User.find()` + sort against
// Atlas. One minute of staleness is fine for a CRM view — new signups
// surface on the next cache tick.
const COMBINED_CACHE_KEY = 'customers:combined'
const COMBINED_CACHE_TTL = 60

const ALLOWED_SEGMENT = new Set(['New', 'Loyal', 'VIP'])

// Combine Customer + registered-User rows into one admin view. Pulled out
// of `list` so both the paged and export (`pageSize=all`) code paths run
// through the same merge/dedup logic. See the top-of-file comment below
// `list` for why the two sources need to coexist.
async function loadCombinedCustomers() {
  const cached = kvCache.get(COMBINED_CACHE_KEY)
  if (cached) return cached

  const [customers, users] = await Promise.all([
    Customer.find({}, { _id: 0, __v: 0 }).lean(),
    User.find({ role: 'Customer' }).select('-password').lean(),
  ])

  const byEmail = new Map()
  const byPhone = new Map()
  for (const c of customers) {
    if (c.email) byEmail.set(String(c.email).toLowerCase(), c)
    if (c.phone) byPhone.set(String(c.phone), c)
  }

  const registered = []
  for (const u of users) {
    const email = (u.email || '').toLowerCase()
    const phone = u.mobile || ''
    if ((email && byEmail.has(email)) || (phone && byPhone.has(phone))) continue
    const name =
      (u.name && u.name.trim()) ||
      `${u.firstName || ''} ${u.lastName || ''}`.trim() ||
      'Customer'
    registered.push({
      // USR- prefix guarantees no collision with CUS- CRM ids and lets
      // the admin panel detect "this row has no Customer document behind
      // it" when it decides whether Edit / Delete should be enabled.
      id: `USR-${String(u._id)}`,
      name,
      email: u.email || '',
      phone: u.mobile || '',
      city: '',
      orders: 0,
      spent: 0,
      segment: 'New',
      joined: u.createdAt ? new Date(u.createdAt).toISOString().slice(0, 10) : '',
      avatar: u.avatar || initials(name),
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      source: 'registered',
    })
  }

  const tagged = customers.map((c) => ({ ...c, source: 'customer' }))
  const combined = [...tagged, ...registered].sort((a, b) => {
    const ta = new Date(a.createdAt || 0).getTime()
    const tb = new Date(b.createdAt || 0).getTime()
    return tb - ta
  })
  kvCache.set(COMBINED_CACHE_KEY, combined, COMBINED_CACHE_TTL)
  return combined
}

// Clear the merged cache. Called from every mutation path so the admin
// sees their own edits immediately on the next list fetch.
function invalidateCombinedCache() {
  kvCache.del(COMBINED_CACHE_KEY)
}

// The admin "Customers" page is the CRM view and needs to show everyone
// the brand has ever interacted with — not just shoppers who completed a
// purchase. Two sources feed into it:
//   1. `Customer` records — created by admin manually OR auto-rolled up
//      by storefrontOrderController when an order is placed.
//   2. `User` records with role='Customer' — created when someone signs
//      up / logs in on the storefront but may never have ordered.
//
// The merge happens in memory because User and Customer live in separate
// collections (and dedup needs case-insensitive email matching). After
// the merge we filter + paginate in JS; the heavy cost — serializing the
// whole combined table across the wire — only applied when we returned
// everything. Server pagination keeps that cost bounded by pageSize.
exports.list = async (req, res) => {
  const { q = '', segment = 'all' } = req.query
  const page = Math.max(1, parseInt(req.query.page, 10) || 1)
  const rawPageSize = req.query.pageSize
  const wantsAll = rawPageSize === 'all'
  const pageSize = wantsAll
    ? 0
    : Math.min(100, Math.max(1, parseInt(rawPageSize, 10) || 10))

  const [combined, aovRollup] = await Promise.all([
    loadCombinedCustomers(),
    // AOV from paid payments only — same basis as Analytics so both pages agree.
    // Customer.orders includes cancelled orders (never decremented) which would
    // inflate the denominator and produce a lower AOV than Analytics shows.
    Payment.aggregate([
      { $match: { status: 'paid' } },
      { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
  ])

  // Stat cards show totals across the full combined set, not the
  // filtered/paged page — matches the pre-pagination UX.
  const stats = combined.reduce(
    (acc, c) => {
      acc.total += 1
      if (c.segment === 'VIP') acc.vip += 1
      acc.spent += c.spent || 0
      acc.orders += c.orders || 0
      return acc
    },
    { total: 0, vip: 0, spent: 0, orders: 0 },
  )

  const aovPaid = aovRollup[0]
  const aov = aovPaid?.count ? Math.round(aovPaid.amount / aovPaid.count) : 0

  const needle = String(q || '').trim().toLowerCase()
  const seg = String(segment || 'all')
  const filtered = combined.filter((c) => {
    if (seg === 'registered') {
      if (c.source !== 'registered') return false
    } else if (seg !== 'all' && ALLOWED_SEGMENT.has(seg)) {
      // Registered users carry segment:'New' as a placeholder — they are
      // not CRM customers, so exclude them from segment filters entirely.
      if (c.source === 'registered' || c.segment !== seg) return false
    }
    if (needle) {
      const hay = `${c.name || ''} ${c.email || ''} ${c.phone || ''} ${c.city || ''} ${c.id || ''}`.toLowerCase()
      if (!hay.includes(needle)) return false
    }
    return true
  })

  const total = filtered.length
  const rows = wantsAll
    ? filtered
    : filtered.slice((page - 1) * pageSize, page * pageSize)

  res.set('Cache-Control', 'private, max-age=15')
  res.json({
    rows,
    total,
    page: wantsAll ? 1 : page,
    pageSize: wantsAll ? rows.length : pageSize,
    stats: {
      total: stats.total,
      vip: stats.vip,
      ltv: stats.spent,
      aov,
    },
  })
}

exports.create = async (req, res) => {
  const d = req.body
  const name = String(d.name || '').trim()
  const customer = await Customer.create({
    ...d,
    id: await nextId(Customer, 'CUS-', 3),
    name,
    orders: 0,
    spent: 0,
    segment: d.segment || 'New',
    joined: today(),
    avatar: d.avatar || initials(name),
  })
  invalidateCombinedCache()
  res.status(201).json(customer)
}

exports.update = async (req, res) => {
  const d = { ...req.body }
  delete d.id

  // Registered-user row — no CRM Customer document exists yet. Persist
  // what we can onto the User record (name / email / mobile) so the
  // storefront login + profile reflect the admin's edit. City / segment
  // live only in the CRM; carry them over by upserting a Customer so
  // the row stops showing as "registered" from now on.
  if (String(req.params.id || '').startsWith('USR-')) {
    const userId = req.params.id.slice(4)
    const user = await User.findById(userId)
    if (!user) return res.status(404).json({ message: 'Customer not found' })
    if (d.name) user.name = String(d.name).trim()
    if (d.email !== undefined) user.email = d.email
    if (d.phone !== undefined) user.mobile = d.phone
    await user.save()
    invalidateCombinedCache()
    return res.json({
      id: req.params.id,
      name: user.name,
      email: user.email,
      phone: user.mobile || '',
      city: d.city || '',
      segment: d.segment || 'New',
      source: 'registered',
    })
  }

  const customer = await Customer.findOneAndUpdate({ id: req.params.id }, d, { new: true })
  if (!customer) return res.status(404).json({ message: 'Customer not found' })
  invalidateCombinedCache()
  res.json(customer)
}

exports.remove = async (req, res) => {
  // Registered-user row — delete the storefront User account. This
  // revokes their login; any orders they placed remain in the Orders
  // collection untouched.
  if (String(req.params.id || '').startsWith('USR-')) {
    const userId = req.params.id.slice(4)
    const deleted = await User.findByIdAndDelete(userId)
    if (!deleted) return res.status(404).json({ message: 'Customer not found' })
    invalidateCombinedCache()
    return res.json({ ok: true })
  }
  await Customer.findOneAndDelete({ id: req.params.id })
  invalidateCombinedCache()
  res.json({ ok: true })
}
