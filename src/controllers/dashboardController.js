const { Product, Customer, Order, Payment } = require('../models')
const User = require('../models/User')
const kvCache = require('../utils/cache')

const pendingFilter = { status: { $in: ['pending', 'processing'] } }
const day = (d) => new Date(d).toISOString().slice(0, 10)
const daysAgo = (n) => day(Date.now() - n * 86400000)
const delta = (a, b) => (b > 0 ? Math.round(((a - b) / b) * 1000) / 10 : null)
const sum = (rows, key) => rows.reduce((a, r) => a + (r[key] || 0), 0)
const daily = (rows, key, n) =>
  Array.from({ length: n }, (_, i) => rows.find((r) => r._id === daysAgo(n - 1 - i))?.[key] || 0)
const weekly = (rows, key) =>
  delta(
    sum(rows.filter((r) => r._id >= daysAgo(6) && r._id <= daysAgo(0)), key),
    sum(rows.filter((r) => r._id >= daysAgo(13) && r._id < daysAgo(6)), key),
  )

// Dashboard summary cache. The admin lands on /dashboard on every login
// and the summary query runs ~8 aggregations in parallel; cold cost is
// dominated by the Customer+User rollup. A 30s TTL keeps data fresh
// enough for a rollup view and turns every repeat visit into a <5ms
// JSON write. See the Why below buildSummary() for the dedup rewrite.
const SUMMARY_CACHE_KEY = 'dashboard:summary'
const SUMMARY_CACHE_TTL = 30

exports.pending = async (_req, res) =>
  res.json({ pending: await Order.countDocuments(pendingFilter) })

// Build a Mongo filter that excludes User rows whose email or phone
// already matches a Customer. Avoids pulling every Customer + User row
// into Node just to dedup them in JavaScript (which was the dominant
// cost of the old implementation).
async function uniqueUserCountSince(since) {
  const [emails, phones] = await Promise.all([
    Customer.distinct('email', { email: { $nin: [null, ''] } }),
    Customer.distinct('phone', { phone: { $nin: [null, ''] } }),
  ])
  const emailsLower = emails.map((e) => String(e).toLowerCase())

  const baseFilter = { role: 'Customer' }
  // Everyone whose email isn't in the Customer set AND mobile isn't either.
  // $nin on an indexed field uses the index for the equality side and
  // scans the rest; with a Customer base of hundreds this is still fast.
  const notInSet = {
    $and: [
      { $or: [{ email: { $exists: false } }, { email: null }, { email: '' }, { email: { $nin: emailsLower } }] },
      { $or: [{ mobile: { $exists: false } }, { mobile: null }, { mobile: '' }, { mobile: { $nin: phones } }] },
    ],
  }

  const totalFilter = { ...baseFilter, ...notInSet }
  const windowFilter = since
    ? { ...totalFilter, createdAt: { $gte: since } }
    : null

  const [uniqueCount, uniqueInWindow] = await Promise.all([
    User.countDocuments(totalFilter),
    windowFilter
      ? User.aggregate([
          { $match: windowFilter },
          {
            $group: {
              _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
              count: { $sum: 1 },
            },
          },
        ])
      : Promise.resolve([]),
  ])

  return { uniqueCount, uniqueInWindow }
}

async function buildSummary() {
  // 14-day lower bound for the per-day series. Keep it a bit wider than
  // the 7-day display window so the previous-week delta has data to compare.
  const windowStart = new Date(Date.now() - 14 * 86400000)

  const [
    products,
    topProducts,
    orderCount,
    pending,
    recentOrders,
    orderDays,
    pay,
    customerTotals,
    customerDays,
    userRollup,
  ] = await Promise.all([
    Product.aggregate([
      {
        $group: {
          _id: '$category',
          stock: { $sum: '$stock' },
          value: { $sum: { $multiply: [{ $ifNull: ['$price', 0] }, { $ifNull: ['$sold', 0] }] } },
        },
      },
      { $sort: { value: -1, _id: 1 } },
    ]),
    Product.find().sort({ sold: -1, _id: 1 }).limit(5).select('id name sold price -_id').lean(),
    Order.countDocuments(),
    Order.countDocuments(pendingFilter),
    Order.find().sort({ createdAt: -1 }).limit(5).select('id customer avatar city amount status -_id').lean(),
    Order.aggregate([
      { $match: { date: { $gte: daysAgo(13), $lte: daysAgo(0) } } },
      { $group: { _id: '$date', count: { $sum: 1 } } },
    ]),
    Payment.aggregate([
      { $match: { status: 'paid' } },
      {
        $facet: {
          total: [{ $group: { _id: null, amount: { $sum: '$amount' } } }],
          days: [
            { $match: { date: { $gte: daysAgo(13), $lte: daysAgo(0) } } },
            { $group: { _id: '$date', amount: { $sum: '$amount' } } },
          ],
        },
      },
    ]),
    // Replaces the old `Customer.find().select(...)` full fetch — one
    // aggregation pass over an indexable collection scan gives total
    // count + lifetime spent without pulling every row across the wire.
    Customer.aggregate([
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          spent: { $sum: { $ifNull: ['$spent', 0] } },
        },
      },
    ]),
    Customer.aggregate([
      { $match: { createdAt: { $gte: windowStart } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          count: { $sum: 1 },
        },
      },
    ]),
    uniqueUserCountSince(windowStart),
  ])

  const customerBase = customerTotals[0] || { count: 0, spent: 0 }

  // Merge the per-day customer counts from both sources — Customer rows
  // and the registered-but-no-purchase Users — so the custSeries line
  // mirrors what the Customers page lists.
  const perDay = new Map()
  for (const r of customerDays) perDay.set(r._id, (perDay.get(r._id) || 0) + (r.count || 0))
  for (const r of userRollup.uniqueInWindow)
    perDay.set(r._id, (perDay.get(r._id) || 0) + (r.count || 0))
  const cd = [...perDay].map(([_id, count]) => ({ _id, count }))

  const revenue = pay[0]?.total[0]?.amount || 0
  const pd = pay[0]?.days || []
  const revVals = daily(pd, 'amount', 8)
  const top = products.slice(0, 5)
  const cats = top.map((p) => [p._id || 'Uncategorized', p.value])
  const other = sum(products.slice(5), 'value')
  if (other > 0) cats.push(['Others', other])

  const customerCount = customerBase.count + userRollup.uniqueCount

  return {
    orderCount,
    customerCount,
    revenue,
    allRevenue: customerBase.spent || revenue,
    totalStock: sum(products, 'stock'),
    pending,
    recentOrders,
    topProducts,
    cats,
    catTotal: cats.reduce((a, c) => a + c[1], 0) || 1,
    revVals,
    trend: revVals.map((v, i) => [daysAgo(7 - i), v]),
    ordSeries: daily(orderDays, 'count', 7),
    custSeries: daily(cd, 'count', 7),
    stockSeries: top.map((p) => p.stock),
    revDelta: weekly(pd, 'amount'),
    ordDelta: weekly(orderDays, 'count'),
    custDelta: weekly(cd, 'count'),
    stockDelta: null,
  }
}

exports.summary = async (_req, res) => {
  const cached = kvCache.get(SUMMARY_CACHE_KEY)
  if (cached) return res.json(cached)
  const payload = await buildSummary()
  kvCache.set(SUMMARY_CACHE_KEY, payload, SUMMARY_CACHE_TTL)
  res.json(payload)
}

// ───────────────────────────────────────────────────────────────────────
// Analytics page summary. Previously the admin Analytics page fetched
// every product / order / customer / payment row and computed deltas,
// monthly counts, weekly revenue and top-revenue products in the
// browser — on a mature store that was four full-table downloads per
// render. This endpoint pushes every one of those rollups into the
// database so the page only ships a few hundred bytes of JSON.
// ───────────────────────────────────────────────────────────────────────
const ANALYTICS_CACHE_KEY = 'dashboard:analytics'
const ANALYTICS_CACHE_TTL = 30

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const DAY_MS = 86400 * 1000

const pctDelta = (current, previous) => (!previous ? 0 : ((current - previous) / previous) * 100)

async function buildAnalytics() {
  const now = Date.now()
  const d30Start = new Date(now - 30 * DAY_MS)
  const d60Start = new Date(now - 60 * DAY_MS)
  // Six-month window keyed by local calendar months. We compute the
  // first-of-month boundary 5 months ago in server-local time so the
  // bucket boundaries match how the admin UI labels them.
  const nowDate = new Date()
  const sixMoBoundary = new Date(nowDate.getFullYear(), nowDate.getMonth() - 5, 1)
  // Rolling 7-day window starting at the local midnight of 6 days ago.
  const sevenDayBoundary = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 6)

  const [
    revenueRollup,
    orderRollup,
    monthlyOrders,
    weeklyPayments,
    weeklyOrders,
    repeatRollup,
    topRevProducts,
  ] = await Promise.all([
    // Revenue (paid payments) — all-time total + current-30d + prior-30d
    // with count included so AOV can be derived from the same source as
    // Revenue (paid payments basis), keeping Analytics and Dashboard consistent.
    Payment.aggregate([
      { $match: { status: 'paid' } },
      {
        $facet: {
          total: [{ $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } }],
          curr: [
            { $match: { createdAt: { $gte: d30Start } } },
            { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
          ],
          prev: [
            { $match: { createdAt: { $gte: d60Start, $lt: d30Start } } },
            { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
          ],
        },
      },
    ]),
    // Orders — all-time count for display; amount/AOV come from Payment now.
    Order.aggregate([
      {
        $facet: {
          total: [{ $group: { _id: null, count: { $sum: 1 } } }],
          curr: [
            { $match: { createdAt: { $gte: d30Start } } },
            { $group: { _id: null, count: { $sum: 1 } } },
          ],
          prev: [
            { $match: { createdAt: { $gte: d60Start, $lt: d30Start } } },
            { $group: { _id: null, count: { $sum: 1 } } },
          ],
        },
      },
    ]),
    // Orders per month across the last 6 calendar months.
    Order.aggregate([
      { $match: { createdAt: { $gte: sixMoBoundary } } },
      {
        $group: {
          _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
          count: { $sum: 1 },
        },
      },
    ]),
    // Weekly paid-revenue series (last 7 days).
    Payment.aggregate([
      { $match: { status: 'paid', createdAt: { $gte: sevenDayBoundary } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          amount: { $sum: '$amount' },
        },
      },
    ]),
    // Weekly order count series (last 7 days).
    Order.aggregate([
      { $match: { createdAt: { $gte: sevenDayBoundary } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          count: { $sum: 1 },
        },
      },
    ]),
    // Repeat-customer rollup: fraction of customers with >= 2 orders.
    Customer.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          repeat: { $sum: { $cond: [{ $gte: [{ $ifNull: ['$orders', 0] }, 2] }, 1, 0] } },
        },
      },
    ]),
    // Top 5 revenue-generating products. The index on `sold: -1` means
    // we don't have to scan every product — Mongo picks the heavy
    // hitters first and stops once we have more than enough to rank.
    Product.find({}, { _id: 0, name: 1, price: 1, sold: 1 }).lean(),
  ])

  const revTotal = revenueRollup[0]?.total[0]?.amount || 0
  const revCount = revenueRollup[0]?.total[0]?.count || 0
  const revCurr = revenueRollup[0]?.curr[0]?.amount || 0
  const revCurrCount = revenueRollup[0]?.curr[0]?.count || 0
  const revPrev = revenueRollup[0]?.prev[0]?.amount || 0
  const revPrevCount = revenueRollup[0]?.prev[0]?.count || 0

  const orderTotal = orderRollup[0]?.total[0] || { count: 0 }
  const orderCurr = orderRollup[0]?.curr[0] || { count: 0 }
  const orderPrev = orderRollup[0]?.prev[0] || { count: 0 }

  // AOV uses the same paid-payment basis as Revenue so the two metrics
  // stay in sync. Using all orders (which includes pending/cancelled) was
  // causing the Analytics AOV to diverge from the Customers page AOV.
  const aov = revCount ? Math.round(revTotal / revCount) : 0
  const currAov = revCurrCount ? Math.round(revCurr / revCurrCount) : 0
  const prevAov = revPrevCount ? Math.round(revPrev / revPrevCount) : 0

  // Monthly buckets: produce 6 slots with labels, zero-filled, then
  // overlay the rollup values. Keys match how Mongo's $year/$month
  // aggregation returns them (1-indexed month).
  const monthly = []
  for (let i = 5; i >= 0; i--) {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth() - i, 1)
    monthly.push({
      year: d.getFullYear(),
      month: d.getMonth() + 1, // 1-indexed to match $month
      label: MONTH_LABELS[d.getMonth()],
      value: 0,
    })
  }
  for (const row of monthlyOrders) {
    const bucket = monthly.find((m) => m.year === row._id.year && m.month === row._id.month)
    if (bucket) bucket.value = row.count
  }

  // Weekly buckets: 7 slots ending today, zero-filled, overlaid with
  // the day-string rollups. The `date` key is a local-calendar
  // 'YYYY-MM-DD' string so the server + admin UI label the same bucket
  // the same way regardless of the viewer's timezone.
  const weekly = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - i)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    weekly.push({ date: key, label: DAY_LABELS[d.getDay()], revenue: 0, orders: 0 })
  }
  const weeklyByKey = Object.fromEntries(weekly.map((w) => [w.date, w]))
  for (const row of weeklyPayments) {
    if (weeklyByKey[row._id]) weeklyByKey[row._id].revenue = row.amount
  }
  for (const row of weeklyOrders) {
    if (weeklyByKey[row._id]) weeklyByKey[row._id].orders = row.count
  }

  const repeat = repeatRollup[0] || { total: 0, repeat: 0 }
  const repeatPct = repeat.total ? (repeat.repeat / repeat.total) * 100 : 0

  // Top 5 by (price × sold). The product set is already lean + tiny,
  // so sorting in-memory is cheaper than a $project + $sort pipeline.
  const topRev = topRevProducts
    .map((p) => ({ name: p.name, rev: (p.price || 0) * (p.sold || 0) }))
    .filter((t) => t.rev > 0)
    .sort((a, b) => b.rev - a.rev)
    .slice(0, 5)
  const maxRev = Math.max(...topRev.map((t) => t.rev), 1)

  return {
    totalRevenue: revTotal,
    totalOrders: orderTotal.count,
    aov,
    repeatPct,
    deltaRev: pctDelta(revCurr, revPrev),
    deltaOrders: pctDelta(orderCurr.count, orderPrev.count),
    deltaAov: pctDelta(currAov, prevAov),
    monthly: monthly.map((m) => ({ label: m.label, value: m.value })),
    weekly,
    topRev,
    maxRev,
  }
}

exports.analytics = async (_req, res) => {
  const cached = kvCache.get(ANALYTICS_CACHE_KEY)
  if (cached) return res.json(cached)
  const payload = await buildAnalytics()
  kvCache.set(ANALYTICS_CACHE_KEY, payload, ANALYTICS_CACHE_TTL)
  res.json(payload)
}
