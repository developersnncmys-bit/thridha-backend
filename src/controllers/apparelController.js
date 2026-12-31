const { Apparel } = require('../models')
const { nextId } = require('../utils/genId')

// Mirrors productController's sanitiseFaqs — kept local rather than
// shared so a schema tweak in one domain can't silently break the other.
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
    .filter((e) => e.url && e.url !== '👗' && e.url !== '🥻')
    .slice(0, 12)
}

const VALID_SIZES = new Set(['S', 'M', 'L', 'XL', 'XXL', '3XL'])

// Normalise the admin's size grid payload. Drops rows outside the allowed
// S–3XL set, floors stock to a non-negative integer, strips zero-stock
// rows so the stored array only contains sizes the shopper can actually
// pick, and sorts canonically so inventory displays line up across runs.
function sanitizeSizes(input) {
  if (!Array.isArray(input)) return []
  const order = ['S', 'M', 'L', 'XL', 'XXL', '3XL']
  const seen = new Map()
  for (const row of input) {
    const size = String(row?.size ?? '').toUpperCase()
    if (!VALID_SIZES.has(size)) continue
    const stock = Math.max(0, Math.floor(Number(row?.stock) || 0))
    if (stock <= 0) continue
    // Collapse duplicates — last writer wins, which matches how the admin
    // form overwrites existing entries when the user edits a tile.
    seen.set(size, { size, stock })
  }
  return [...seen.values()].sort(
    (a, b) => order.indexOf(a.size) - order.indexOf(b.size),
  )
}

// Keep the aggregate `stock` row-level column in sync with the per-size
// sum so downstream queries (inventory, cart availability) can treat
// apparels and sarees uniformly. Called whenever sizes mutates.
function sumSizes(sizes) {
  return sizes.reduce((sum, s) => sum + (Number(s.stock) || 0), 0)
}

// Legacy records written before the XS-XXL → S-3XL migration can still
// carry disallowed size rows (e.g. XS) in Mongo. Strip them at read time
// and rebase the aggregate stock on the surviving rows so every client
// sees a clean, consistent view without waiting for the admin to re-save.
// The on-disk record is left untouched — the next write re-applies
// sanitizeSizes and persists the cleaned shape.
function filterLegacySizes(apparel) {
  if (!apparel || !Array.isArray(apparel.sizes)) return apparel
  const cleaned = apparel.sizes.filter((s) => VALID_SIZES.has(String(s.size).toUpperCase()))
  if (cleaned.length === apparel.sizes.length) return apparel
  return { ...apparel, sizes: cleaned, stock: sumSizes(cleaned) }
}

// Sanitise the per-colour size grid. Each entry must have a non-empty
// colour string and at least one stocked size after sanitizeSizes runs.
function sanitizeColorSizes(input) {
  if (!Array.isArray(input)) return []
  return input
    .map(cs => ({
      color: String(cs?.color ?? '').trim(),
      price: Math.max(0, Number(cs?.price) || 0),
      mrp:   Math.max(0, Number(cs?.mrp)   || 0),
      sizes: sanitizeSizes(cs?.sizes ?? []),
    }))
    .filter(cs => cs.color && cs.sizes.length > 0)
}

// Compute aggregate stock from colorSizes (sum of all colours × sizes)
// or fall back to the global sizes array.
function stockFromColorSizes(colorSizes, fallbackSizes) {
  if (colorSizes && colorSizes.length > 0) {
    return colorSizes.reduce((sum, cs) => sum + sumSizes(cs.sizes), 0)
  }
  return sumSizes(fallbackSizes)
}

// Fields omitted from the list endpoint for perf — mirror of
// productController.LIST_EXCLUDE. Sizes stay in the list response
// because inventory UI needs to render per-size badges in the row.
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
      filter.$or = [{ id: rx }, { name: rx }, { category: rx }, { color: rx }]
    }
  }
  return filter
}

async function computeApparelStats() {
  const [agg] = await Apparel.aggregate([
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

  const byCategoryRaw = await Apparel.aggregate([
    { $group: { _id: '$category', products: { $sum: 1 }, sold: { $sum: { $ifNull: ['$sold', 0] } } } },
  ])
  const byCategory = {}
  for (const r of byCategoryRaw) byCategory[r._id || ''] = { products: r.products, sold: r.sold }

  return {
    total: agg?.total || 0,
    units: agg?.units || 0,
    value: agg?.value || 0,
    max: agg?.max || 0,
    low: agg?.low || 0,
    out: agg?.out || 0,
    byCategory,
  }
}

exports.list = async (req, res) => {
  const { q = '', category = 'all', status = '', stockStatus = '' } = req.query
  const rawPageSize = req.query.pageSize
  const rawPage = req.query.page

  // Backward-compat with productController: no pagination params → bare
  // array. Keeps storefront init calls and count reducers thin.
  const hasPagingParams =
    rawPage != null || rawPageSize != null || q || category !== 'all' || status || stockStatus

  if (!hasPagingParams) {
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
    const rows = await Apparel.find({}, LIST_EXCLUDE).sort({ createdAt: -1 }).lean()
    return res.json(rows.map(filterLegacySizes))
  }

  const page = Math.max(1, parseInt(rawPage, 10) || 1)
  const wantsAll = rawPageSize === 'all'
  const pageSize = wantsAll
    ? 0
    : Math.min(100, Math.max(1, parseInt(rawPageSize, 10) || 12))

  const filter = buildListFilter({ q, category, status, stockStatus })

  const [total, rows, stats] = await Promise.all([
    Apparel.countDocuments(filter),
    wantsAll
      ? Apparel.find(filter, LIST_EXCLUDE).sort({ createdAt: -1 }).lean()
      : Apparel.find(filter, LIST_EXCLUDE)
          .sort({ createdAt: -1 })
          .skip((page - 1) * pageSize)
          .limit(pageSize)
          .lean(),
    computeApparelStats(),
  ])

  res.set('Cache-Control', 'private, max-age=15')
  res.json({
    rows: rows.map(filterLegacySizes),
    total,
    page: wantsAll ? 1 : page,
    pageSize: wantsAll ? rows.length : pageSize,
    stats,
  })
}

exports.getOne = async (req, res) => {
  const apparel = await Apparel.findOne({ id: req.params.id }, { _id: 0, __v: 0 }).lean()
  if (!apparel) return res.status(404).json({ message: 'Apparel not found' })
  res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  res.json(filterLegacySizes(apparel))
}

exports.create = async (req, res) => {
  const d = req.body
  const colorSizes = sanitizeColorSizes(d.colorSizes)
  const sizes = colorSizes.length ? [] : sanitizeSizes(d.sizes)
  const stock = stockFromColorSizes(colorSizes, sizes) || Number(d.stock) || 0
  const images = sanitizeImages(d.images?.length ? d.images : d.image ? [d.image] : [])
  const styleId = typeof d.styleNo === 'string' ? d.styleNo.trim() : ''
  const id = styleId || await nextId(Apparel, 'TDRS-')
  const apparel = await Apparel.create({
    ...d,
    id,
    price: Number(d.price) || 0,
    mrp: Number(d.mrp) || 0,
    stock,
    sizes,
    colorSizes,
    sold: 0,
    rating: 0,
    images,
    image: images[0]?.url || '',
    status: stock > 0 ? d.status || 'active' : 'out_of_stock',
    faqs: sanitizeFaqs(d.faqs),
  })
  res.status(201).json(apparel)
}

exports.update = async (req, res) => {
  const d = { ...req.body }
  delete d.id
  if (d.price !== undefined) d.price = Number(d.price)
  if (d.mrp !== undefined) d.mrp = Number(d.mrp)

  // colorSizes takes precedence when provided. If the payload carries
  // per-colour sizes, the global `sizes` array is replaced with [] so the
  // two sources never diverge. When only `sizes` arrives (old-style save),
  // colorSizes is cleared so the UI doesn't show stale per-colour data.
  if (d.colorSizes !== undefined) {
    d.colorSizes = sanitizeColorSizes(d.colorSizes)
    if (d.colorSizes.length > 0) {
      d.sizes = []
      d.stock = stockFromColorSizes(d.colorSizes, [])
    } else {
      // colorSizes is explicitly empty — fall through to global sizes
      if (d.sizes !== undefined) {
        d.sizes = sanitizeSizes(d.sizes)
        d.stock = sumSizes(d.sizes)
      }
    }
    if ((d.stock ?? 0) === 0) d.status = 'out_of_stock'
  } else if (d.sizes !== undefined) {
    d.sizes = sanitizeSizes(d.sizes)
    d.stock = sumSizes(d.sizes)
    d.colorSizes = []
    if (d.stock === 0) d.status = 'out_of_stock'
  } else if (d.stock !== undefined) {
    d.stock = Number(d.stock)
    if (d.stock === 0) d.status = 'out_of_stock'
  }

  if (d.faqs !== undefined) d.faqs = sanitizeFaqs(d.faqs)
  if (d.images !== undefined) {
    d.images = sanitizeImages(d.images)
    d.image = d.images[0]?.url || ''
  }
  const apparel = await Apparel.findOneAndUpdate({ id: req.params.id }, d, { new: true })
  if (!apparel) return res.status(404).json({ message: 'Apparel not found' })
  res.json(apparel)
}

exports.restock = async (req, res) => {
  const qty = Math.floor(Number(req.body.qty))
  if (!qty || qty < 1) return res.status(400).json({ message: 'Quantity must be 1 or more' })
  const apparel = await Apparel.findOne({ id: req.params.id })
  if (!apparel) return res.status(404).json({ message: 'Apparel not found' })
  // Restock flows don't know which size to credit, so the aggregate stock
  // moves without changing the per-size breakdown. Admin can rebalance
  // the size grid on the next edit if needed.
  apparel.stock = (apparel.stock || 0) + qty
  if (apparel.stock > 0 && apparel.status === 'out_of_stock') apparel.status = 'active'
  await apparel.save()
  res.json(apparel)
}

exports.remove = async (req, res) => {
  await Apparel.findOneAndDelete({ id: req.params.id })
  res.json({ ok: true })
}

exports.availability = async (req, res) => {
  const ids = req.body?.ids
  if (!Array.isArray(ids) || ids.length > 200 || ids.some((id) => typeof id !== 'string' || !id || id.length > 100)) {
    return res.status(400).json({ message: 'Invalid apparel IDs' })
  }
  res.set('Cache-Control', 'no-store')
  const rows = await Apparel.find({ id: { $in: ids } }, LIST_EXCLUDE).lean()
  res.json(rows.map((p) => ({ ...p, stock: p.status === 'active' ? p.stock : 0 })))
}
