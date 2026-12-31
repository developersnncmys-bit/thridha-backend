const { Payment, Order } = require('../models')
const { nextId, today } = require('../utils/genId')
const { getClient: getRazorpay } = require('./razorpayController')
const { cancelOrder } = require('../services/orderCancel')

const LIST_PROJECTION = {
  _id: 0,
  __v: 0,
  razorpayOrderId: 0,
  razorpayPaymentId: 0,
  razorpayRefundId: 0,
}
const ALLOWED_STATUS = new Set(['pending', 'paid', 'refunded'])

function buildListFilter({ q, status }) {
  const filter = {}
  if (status && ALLOWED_STATUS.has(status)) filter.status = status
  if (q) {
    const safe = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (safe) {
      const rx = new RegExp(safe, 'i')
      filter.$or = [
        { id: rx }, { orderId: rx }, { customer: rx }, { method: rx },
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

  // Stat cards aggregate the full ledger (not the filtered page) so the
  // admin always sees real collected/pending/refunded totals.
  const statsPromise = Payment.aggregate([
    {
      $group: {
        _id: '$status',
        amount: { $sum: '$amount' },
        count: { $sum: 1 },
      },
    },
  ])

  const [total, rows, statsRaw] = await Promise.all([
    Payment.countDocuments(filter),
    wantsAll
      ? Payment.find(filter, LIST_PROJECTION).sort({ createdAt: -1 }).lean()
      : Payment.find(filter, LIST_PROJECTION)
          .sort({ createdAt: -1 })
          .skip((page - 1) * pageSize)
          .limit(pageSize)
          .lean(),
    statsPromise,
  ])

  const stats = { collected: 0, pending: 0, refunded: 0, count: 0 }
  for (const row of statsRaw) {
    stats.count += row.count
    if (row._id === 'paid') stats.collected = row.amount
    else if (row._id === 'pending') stats.pending = row.amount
    else if (row._id === 'refunded') stats.refunded = row.amount
  }

  res.set('Cache-Control', 'private, max-age=15')
  res.json({
    rows,
    total,
    page: wantsAll ? 1 : page,
    pageSize: wantsAll ? rows.length : pageSize,
    stats,
  })
}

exports.record = async (req, res) => {
  const d = req.body
  const payment = await Payment.create({
    id: await nextId(Payment, 'PAY-'),
    orderId: d.orderId || '',
    customer: d.customer,
    avatar: d.avatar,
    amount: Number(d.amount) || 0,
    method: d.method || 'UPI',
    status: 'paid',
    date: today(),
  })
  if (d.orderId) await Order.findOneAndUpdate({ id: d.orderId }, { payment: 'paid' })
  res.status(201).json(payment)
}

exports.markPaid = async (req, res) => {
  const payment = await Payment.findOneAndUpdate({ id: req.params.id }, { status: 'paid' }, { new: true })
  if (!payment) return res.status(404).json({ message: 'Payment not found' })
  if (payment.orderId) await Order.findOneAndUpdate({ id: payment.orderId }, { payment: 'paid' })
  res.json(payment)
}

exports.refund = async (req, res) => {
  const payment = await Payment.findOne({ id: req.params.id })
  if (!payment) return res.status(404).json({ message: 'Payment not found' })
  if (payment.status === 'refunded') {
    return res.status(409).json({ message: 'Payment has already been refunded' })
  }
  if (payment.status !== 'paid') {
    return res.status(409).json({ message: `Cannot refund a payment in status "${payment.status}"` })
  }

  // Real refund via Razorpay when the payment was captured through
  // Checkout (we stored razorpayPaymentId on /verify). Payments
  // recorded manually by an admin (no razorpay id) fall back to
  // DB-only bookkeeping — the actual money movement is handled
  // out-of-band in that case.
  let razorpayRefundId
  if (payment.razorpayPaymentId) {
    try {
      const client = getRazorpay()
      const refund = await client.payments.refund(payment.razorpayPaymentId, {
        amount: Math.round((payment.amount || 0) * 100), // paise
        speed: 'normal',
        notes: { paymentId: payment.id, orderId: payment.orderId || '' },
      })
      razorpayRefundId = refund && refund.id
    } catch (e) {
      const status = e && e.statusCode ? e.statusCode : 502
      const message = (e && e.error && e.error.description) || e.message || 'Razorpay refund failed'
      return res.status(status).json({ message })
    }
  }

  payment.status = 'refunded'
  payment.refundedAt = new Date()
  if (razorpayRefundId) payment.razorpayRefundId = razorpayRefundId
  await payment.save()

  // Mirror the refund onto the linked order and run the same cancel
  // side-effects the admin cancel path uses — restore inventory and
  // cancel the Shiprocket shipment — so a refund doesn't silently
  // leave stock drifted or a package still in transit. cancelOrder is
  // idempotent, so re-refunding an already-cancelled order is safe.
  if (payment.orderId) {
    const prev = await Order.findOne({ id: payment.orderId })
    const order = await Order.findOneAndUpdate(
      { id: payment.orderId },
      { payment: 'refunded', status: 'cancelled' },
      { new: true },
    )
    if (order && prev && prev.status !== 'cancelled') {
      await cancelOrder(order)
    }
  }
  res.json(payment)
}
