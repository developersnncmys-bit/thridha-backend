const { Product } = require('../models')
const { nextId } = require('../utils/genId')

// Keep the FAQ array well-formed: drop rows where both question and answer
// are blank, trim whitespace, cap the field so a malformed payload can't
// balloon the document.
function sanitizeFaqs(input) {
  if (!Array.isArray(input)) return []
  return input
    .map((row) => ({
      q: String(row?.q ?? '').trim(),
      a: String(row?.a ?? '').trim(),
    }))
    .filter((row) => row.q || row.a)
    .slice(0, 30)
}

// Normalise gallery entries. Accepts either `[{url, color}]` (new shape)
// or `["url", ...]` (legacy) and returns the canonical object form. Drops
// blanks / placeholder emoji and caps at 12 to keep documents reasonable.
function sanitizeImages(input) {
  if (!Array.isArray(input)) return []
  return input
    .map((entry) => {
      if (typeof entry === 'string') {
        return { url: entry.trim(), color: '' }
      }
      return {
        url: String(entry?.url ?? '').trim(),
        color: String(entry?.color ?? '').trim(),
      }
    })
    .filter((e) => e.url && e.url !== '🥻')
    .slice(0, 12)
}

// Fields omitted from the list endpoint — they're only needed on the
// product detail page and are the heaviest part of each document.
// `images: $slice 1` keeps only the first gallery entry: the storefront's
// getProductHero() falls back to images[0].url when `image` is empty, so
// we can't drop images[] entirely, but the full gallery (up to 12 URLs
// per doc) is only needed on the PDP / edit modal — both of which fetch
// the single doc via /products/:id separately.
const LIST_EXCLUDE = {
  _id: 0,
  __v: 0,
  styleTips: 0,
  fitTips: 0,
  shippingReturns: 0,
  faqs: 0,
  description: 0,
  images: { $slice: 1 },
}

const ALLOWED_STATUS = new Set(['active', 'draft', 'out_of_stock'])

// Build the Mongo filter from admin query params. `q` searches id, name,
// weave, color, region — same surface the admin's client-side filter used
// before the switch to server pagination.
function buildListFilter({ q, category, status, stockStatus }) {
  const filter = {}
  if (category && category !== 'all') filter.category = category
  if (status && ALLOWED_STATUS.has(status)) filter.status = status
  if (stockStatus === 'out') filter.stock = { $lte: 0 }
  else if (stockStatus === 'low') filter.stock = { $gt: 0, $lte: 5 }
  else if (stockStatus === 'active') filter.stock = { $gt: 5 }
  if (q) {
    const safe = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (safe) {
      const rx = new RegExp(safe, 'i')
      filter.$or = [
        { id: rx }, { name: rx }, { weave: rx }, { color: rx }, { region: rx },
      ]
    }
  }
  return filter
}

// Full-catalogue aggregate used by the Inventory + Categories + Occasions
// pages. One `$group` pass computes every total the admin UI needs so those
// pages don't have to ship the entire product list across the wire.
async function computeProductStats() {
  const [agg] = await Product.aggregate([
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        units: { $sum: { $ifNull: ['$stock', 0] } },
        value: { $sum: { $multiply: [{ $ifNull: ['$price', 0] }, { $ifNull: ['$stock', 0] }] } },
        max: { $max: { $ifNull: ['$stock', 0] } },
        low: { $sum: { $cond: [{ $and: [{ $gt: ['$stock', 0] }, { $lte: ['$stock', 5] }] }, 1, 0] } },
        out: { $sum: { $cond: [{ $lte: [{ $ifNull: ['$stock', 0] }, 0] }, 1, 0] } },
      },
    },
  ])

  const byCategoryRaw = await Product.aggregate([
    { $group: { _id: '$category', products: { $sum: 1 }, sold: { $sum: { $ifNull: ['$sold', 0] } } } },
  ])
  const byCategory = {}
  for (const r of byCategoryRaw) byCategory[r._id || ''] = { products: r.products, sold: r.sold }

  const byOccasionRaw = await Product.aggregate([
    { $group: { _id: '$occasion', products: { $sum: 1 }, sold: { $sum: { $ifNull: ['$sold', 0] } } } },
  ])
  const byOccasion = {}
  for (const r of byOccasionRaw) byOccasion[r._id || ''] = { products: r.products, sold: r.sold }

  return {
    total: agg?.total || 0,
    units: agg?.units || 0,
    value: agg?.value || 0,
    max: agg?.max || 0,
    low: agg?.low || 0,
    out: agg?.out || 0,
    byCategory,
    byOccasion,
  }
}

exports.list = async (req, res) => {
  const { q = '', category = 'all', status = '', stockStatus = '' } = req.query
  const rawPageSize = req.query.pageSize
  const rawPage = req.query.page

  // Backward compat: when no pagination/filter params are present, keep the
  // original behavior and return the bare array. The public storefront and
  // callers like Categories/Occasions count-reducers still get what they
  // expect. Any admin page that wants server pagination opts in by passing
  // page/pageSize.
  const hasPagingParams =
    rawPage != null || rawPageSize != null || q || category !== 'all' || status || stockStatus

  if (!hasPagingParams) {
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
    return res.json(await Product.find({}, LIST_EXCLUDE).sort({ createdAt: -1 }).lean())
  }

  const page = Math.max(1, parseInt(rawPage, 10) || 1)
  const wantsAll = rawPageSize === 'all'
  const pageSize = wantsAll
    ? 0
    : Math.min(100, Math.max(1, parseInt(rawPageSize, 10) || 12))

  const filter = buildListFilter({ q, category, status, stockStatus })

  const [total, rows, stats] = await Promise.all([
    Product.countDocuments(filter),
    wantsAll
      ? Product.find(filter, LIST_EXCLUDE).sort({ createdAt: -1 }).lean()
      : Product.find(filter, LIST_EXCLUDE)
          .sort({ createdAt: -1 })
          .skip((page - 1) * pageSize)
          .limit(pageSize)
          .lean(),
    computeProductStats(),
  ])

  res.set('Cache-Control', 'private, max-age=15')
  res.json({
    rows,
    total,
    page: wantsAll ? 1 : page,
    pageSize: wantsAll ? rows.length : pageSize,
    stats,
  })
}

exports.getOne = async (req, res) => {
  // Detail page needs every field including accordion content.
  const product = await Product.findOne({ id: req.params.id }, { _id: 0, __v: 0 }).lean()
  if (!product) return res.status(404).json({ message: 'Product not found' })
  res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  res.json(product)
}

exports.create = async (req, res) => {
  const d = req.body
  const stock = Number(d.stock) || 0
  // Gallery source of truth: prefer the images array; fall back to the
  // legacy single `image` field if that's all the client sent.
  const images = sanitizeImages(d.images?.length ? d.images : d.image ? [d.image] : [])
  const product = await Product.create({
    ...d,
    id: await nextId(Product, 'SAR-'),
    price: Number(d.price) || 0,
    mrp: Number(d.mrp) || 0,
    stock,
    sold: 0,
    rating: 0,
    images,
    image: images[0]?.url || '🥻',
    status: stock > 0 ? d.status || 'active' : 'out_of_stock',
    faqs: sanitizeFaqs(d.faqs),
  })
  res.status(201).json(product)
}

exports.bulkCreate = async (req, res) => {
  const items = (req.body.items || []).filter((d) => d && String(d.name || '').trim())
  if (!items.length) return res.json([])

  const docs = await Product.find({}, { _id: 0, id: 1 }).lean()
  let max = docs
    .map((d) => parseInt(String(d.id).replace(/\D/g, ''), 10))
    .filter((n) => !Number.isNaN(n))
    .reduce((a, b) => Math.max(a, b), 0)

  const toAdd = items.map((d) => {
    max += 1
    const stock = Number(d.stock) || 0
    return {
      ...d,
      id: `SAR-${max}`,
      name: String(d.name).trim(),
      price: Number(d.price) || 0,
      mrp: Number(d.mrp) || 0,
      stock,
      sold: 0,
      rating: 0,
      image: d.image || '🥻',
      status: stock > 0 ? 'active' : 'out_of_stock',
    }
  })
  res.status(201).json(await Product.insertMany(toAdd))
}

exports.update = async (req, res) => {
  const d = { ...req.body }
  delete d.id
  if (d.price !== undefined) d.price = Number(d.price)
  if (d.mrp !== undefined) d.mrp = Number(d.mrp)
  if (d.stock !== undefined) {
    d.stock = Number(d.stock)
    if (d.stock === 0) d.status = 'out_of_stock'
  }
  if (d.faqs !== undefined) d.faqs = sanitizeFaqs(d.faqs)
  if (d.images !== undefined) {
    d.images = sanitizeImages(d.images)
    // Keep the legacy single hero pointing at the gallery's first slot so
    // list views (product cards, etc.) that still read `image` stay in sync.
    d.image = d.images[0]?.url || '🥻'
  }
  const product = await Product.findOneAndUpdate({ id: req.params.id }, d, { new: true })
  if (!product) return res.status(404).json({ message: 'Product not found' })
  res.json(product)
}

exports.restock = async (req, res) => {
  const qty = Math.floor(Number(req.body.qty))
  if (!qty || qty < 1) return res.status(400).json({ message: 'Quantity must be 1 or more' })
  const product = await Product.findOne({ id: req.params.id })
  if (!product) return res.status(404).json({ message: 'Product not found' })
  product.stock += qty
  if (product.stock > 0 && product.status === 'out_of_stock') product.status = 'active'
  await product.save()
  res.json(product)
}

exports.remove = async (req, res) => {
  await Product.findOneAndDelete({ id: req.params.id })
  res.json({ ok: true })
}

// Live cart inventory: POST bypasses public GET caches.
exports.availability = async (req, res) => {
  const ids = req.body?.ids
  if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => typeof id !== 'string' || !id || id.length > 100)) {
    return res.status(400).json({ message: 'Invalid product IDs' })
  }
  res.set('Cache-Control', 'no-store')
  const rows = await Product.find({ id: { $in: ids } }, LIST_EXCLUDE).lean()
  res.json(rows.map(p => ({ ...p, stock: p.status === 'active' ? p.stock : 0 })))
}
