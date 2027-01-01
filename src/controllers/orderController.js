const { Order, Payment } = require('../models')
const { nextId, initials, today } = require('../utils/genId')
const { trackShipment } = require('../services/shiprocket')
const { restoreInventory, cancelOrder } = require('../services/orderCancel')

// Map a free-form Shiprocket status string to our 5-step tracker index.
// Mirrors the mapping used by the storefront's thank-you tracker so
// both surfaces agree on what "Shipped" vs "Out for delivery" means.
// Returns -1 for cancelled/RTO.
function mapShiprocketStatusToStep(statusRaw) {
  const s = String(statusRaw || '').toLowerCase()
  if (!s) return 0
  if (s.includes('cancel') || s.includes('rto')) return -1
  if (s.includes('delivered')) return 4
  if (s.includes('out for delivery') || s.includes('out_for_delivery')) return 3
  if (s.includes('transit') || s.includes('shipped') || s.includes('reached')) return 2
  if (
    s.includes('pickup') ||
    s.includes('manifest') ||
    s.includes('packed') ||
    s.includes('label') ||
    s.includes('awb assigned')
  ) {
    return 1
  }
  return 0
}

// Internal fulfilment-flow label for each Shiprocket step. Keeps the
// admin table's badge wording consistent with the existing status chip
// filters (`pending/processing/shipped/delivered/cancelled`) so filters
// and badges tell the same story.
function stepToInternalStatus(step) {
  if (step === -1) return 'cancelled'
  if (step >= 4) return 'delivered'
  if (step >= 2) return 'shipped'
  if (step >= 1) return 'processing'
  return 'pending'
}

// Forward-only rank used to decide whether a live Shiprocket status
// should be persisted back to Order.status. We only ever move an order
// forward in the pipeline — never regress — and we never auto-cancel
// from a tracking poll (cancellation has side effects like inventory
// restore + a Shiprocket cancel call, which must stay manual).
const STATUS_RANK = { pending: 0, processing: 1, shipped: 2, delivered: 3 }

// Fields returned in the paged list view. Drops `address`, `razorpay`,
// `payMethod`, `shipMethod`, `promoCode`, `subtotal`, `discount`,
// `shippingFee`, `tax`, `total`, `email`, `phone` — the admin table never
// renders those and including them per row inflated /orders to 166 kB and
// 15 s on a mature store. `lineItems` stays (secondary search matches it),
// `shiprocket` stays (row badge needs courier + awb for the tooltip).
const LIST_PROJECTION = {
  _id: 0,
  __v: 0,
  address: 0,
  razorpay: 0,
  payMethod: 0,
  shipMethod: 0,
  promoCode: 0,
  subtotal: 0,
  discount: 0,
  shippingFee: 0,
  tax: 0,
  total: 0,
  email: 0,
  phone: 0,
}

const ALLOWED_STATUS = new Set(['pending', 'processing', 'shipped', 'delivered', 'cancelled'])

// Mongo filter built from admin query params. `q` searches id, customer,
// product, city, and lineItems.{productId,sku,name} — same surface the
// client-side search covered before, now executed in Mongo so the whole
// table doesn't have to cross the wire first.
function buildListFilter({ q, status }) {
  const filter = {}
  if (status && ALLOWED_STATUS.has(status)) filter.status = status
  if (q) {
    const safe = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (safe) {
      const rx = new RegExp(safe, 'i')
      filter.$or = [
        { id: rx },
        { customer: rx },
        { product: rx },
        { city: rx },
        { 'lineItems.productId': rx },
        { 'lineItems.sku': rx },
        { 'lineItems.name': rx },
      ]
    }
  }
  return filter
}

exports.list = async (req, res) => {
  const { q = '', status = 'all' } = req.query
  const page = Math.max(1, parseInt(req.query.page, 10) || 1)
  const rawPageSize = req.query.pageSize
  const wantsAll = rawPageSize === 'all'
  const pageSize = wantsAll
    ? 0
    : Math.min(100, Math.max(1, parseInt(rawPageSize, 10) || 10))

  const filter = buildListFilter({ q, status: status === 'all' ? '' : status })

  // Chip counts show totals for every order, not the filtered page — so
  // the admin sees real pending/shipped/delivered volume while filtering.
  // One aggregation covers all five buckets.
  const statsPromise = Order.aggregate([
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ])

  const [total, rows, statsRaw] = await Promise.all([
    Order.countDocuments(filter),
    wantsAll
      ? Order.find(filter, LIST_PROJECTION).sort({ createdAt: -1 }).lean()
      : Order.find(filter, LIST_PROJECTION)
          .sort({ createdAt: -1 })
          .skip((page - 1) * pageSize)
          .limit(pageSize)
          .lean(),
    statsPromise,
  ])

  const byStatus = {}
  for (const s of ALLOWED_STATUS) byStatus[s] = 0
  let allTotal = 0
  for (const row of statsRaw) {
    const k = row._id || 'pending'
    byStatus[k] = row.count
    allTotal += row.count
  }

  // Short-lived browser cache — the admin reopens /orders frequently and
  // we don't want to re-aggregate on every mount.
  res.set('Cache-Control', 'private, max-age=15')
  res.json({
    rows,
    total,
    page: wantsAll ? 1 : page,
    pageSize: wantsAll ? rows.length : pageSize,
    stats: { byStatus, all: allTotal },
  })
}

// GET /api/orders/tracking — batched live Shiprocket statuses for the
// admin orders table. Optional `ids` query filters to a subset
// (comma-separated); omit it to pull every order that has a Shiprocket
// shipment attached. Response shape:
//   { tracking: { [orderId]: { step, currentStatus, courier, awbCode,
//                              internalStatus, cancelled } } }
// Entries are only returned for orders where we have an AWB or
// shipmentId — admin-created orders with no Shiprocket push are
// skipped so the admin UI can keep showing their internal status.
exports.tracking = async (req, res) => {
  const idsParam = String(req.query.ids || '').trim()
  const idFilter = idsParam
    ? idsParam.split(',').map((s) => s.trim()).filter(Boolean)
    : null

  // Terminal-state orders never change — polling Shiprocket for them
  // just burns the rate limit. Delivered + cancelled are reported from
  // their stored internal status (handled below) without an upstream
  // call. The admin can still explicitly request them via ?ids=.
  const query = idFilter
    ? { id: { $in: idFilter } }
    : { status: { $nin: ['delivered', 'cancelled'] } }

  // Pull just the fields we need — the full Order record is heavy and
  // we're potentially iterating every row in the DB.
  const orders = await Order.find(query, {
    id: 1,
    status: 1,
    shiprocket: 1,
  }).lean()

  // Fan out tracking calls with a bounded concurrency pool so a 50-row
  // admin page doesn't open 50 parallel sockets to Shiprocket. The
  // service layer caches per-identifier for 60s, so most of these
  // return instantly after the first pass.
  const CONCURRENCY = 5
  const results = {}
  const queue = orders.slice()

  async function worker() {
    while (queue.length) {
      const o = queue.shift()
      if (!o) return
      const sr = o.shiprocket || {}

      // Admin-cancelled orders — surface as cancelled regardless of
      // what Shiprocket last said. Keeps the badge in sync with the
      // internal state.
      if (o.status === 'cancelled') {
        results[o.id] = {
          step: -1,
          currentStatus: 'Cancelled',
          internalStatus: 'cancelled',
          courier: sr.courier || '',
          awbCode: sr.awbCode || '',
          source: 'internal',
          cancelled: true,
        }
        continue
      }

      if (!sr.awbCode && !sr.shipmentId) {
        // No shipment yet — skip. Caller falls back to internal status.
        continue
      }

      try {
        const tr = await trackShipment({ awbCode: sr.awbCode, shipmentId: sr.shipmentId })
        const step = mapShiprocketStatusToStep(tr.status)
        const internalStatus = stepToInternalStatus(step)
        results[o.id] = {
          step,
          currentStatus: tr.status || 'Confirmed',
          internalStatus,
          courier: tr.courier || sr.courier || '',
          awbCode: tr.awbCode || sr.awbCode || '',
          source: 'shiprocket',
          cancelled: step === -1,
        }

        // Persist forward-progress transitions back to the stored
        // status so the admin's chip counts stay in sync even for
        // orders that aren't on the currently-visible page. Skips
        // cancellation (handled manually) and no-op / regression
        // transitions. Fire-and-forget so a slow Mongo write doesn't
        // extend the admin response.
        const oldRank = STATUS_RANK[o.status]
        const newRank = STATUS_RANK[internalStatus]
        if (
          internalStatus !== 'cancelled' &&
          Number.isInteger(newRank) &&
          Number.isInteger(oldRank) &&
          newRank > oldRank
        ) {
          Order.updateOne({ id: o.id }, { $set: { status: internalStatus } })
            .catch((e) => console.warn('[orders/tracking] persist status failed for', o.id, e.message))
        }
      } catch (err) {
        // 429 cool-down is a known, expected state — the service is
        // deliberately skipping Shiprocket calls to let the quota
        // recover. Logging every skipped row drowns the console.
        if (err.status !== 429) {
          console.warn('[orders/tracking] shiprocket track failed for', o.id, err.message)
        }
        // Soft-fail — leave this order out of the results map so the
        // admin UI keeps showing the stored internal status for it.
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))

  res.json({ tracking: results })
}

exports.getOne = async (req, res) => {
  const order = await Order.findOne({ id: req.params.id }).lean()
  if (!order) return res.status(404).json({ message: 'Order not found' })
  res.json(order)
}

exports.create = async (req, res) => {
  const d = req.body
  const id = await nextId(Order, 'ORD-')
  const customer = String(d.customer || '').trim()

  const order = await Order.create({
    id,
    customer,
    avatar: d.avatar || initials(customer),
    city: d.city || '',
    product: d.product || '',
    items: Number(d.items) || 1,
    amount: Number(d.amount) || 0,
    status: d.status || 'pending',
    payment: d.payment || 'pending',
    date: d.date || today(),
  })

  // Mirror the order into the payments ledger so Payments stays in sync.
  await Payment.create({
    id: await nextId(Payment, 'PAY-'),
    orderId: id,
    customer: order.customer,
    avatar: order.avatar,
    amount: order.amount,
    method: order.payment === 'pending' ? '—' : 'UPI',
    status: order.payment,
    date: order.date,
  })

  res.status(201).json(order)
}

exports.update = async (req, res) => {
  const d = { ...req.body }
  delete d.id
  if (d.items !== undefined) d.items = Number(d.items)
  if (d.amount !== undefined) d.amount = Number(d.amount)

  // Fetch the pre-update state so we can detect a non-cancelled → cancelled
  // transition and roll back inventory exactly once.
  const prev = await Order.findOne({ id: req.params.id })
  if (!prev) return res.status(404).json({ message: 'Order not found' })

  const order = await Order.findOneAndUpdate({ id: req.params.id }, d, { new: true })

  const transitionedToCancelled =
    d.status === 'cancelled' && prev.status !== 'cancelled'

  if (transitionedToCancelled) {
    await cancelOrder(order)
    // Re-read so the response reflects both the inventory flag reset
    // and any shiprocket-subdoc changes made inside cancelOrder.
    const fresh = await Order.findOne({ id: req.params.id })
    return res.json(fresh || order)
  }

  res.json(order)
}

exports.remove = async (req, res) => {
  const order = await Order.findOne({ id: req.params.id })
  if (!order) return res.json({ ok: true })
  // Roll back before deleting — once the order document is gone we lose
  // the lineItems and can no longer compute the restock amounts.
  if (order.inventoryApplied) await restoreInventory(order)
  await Order.deleteOne({ id: req.params.id })
  res.json({ ok: true })
}
