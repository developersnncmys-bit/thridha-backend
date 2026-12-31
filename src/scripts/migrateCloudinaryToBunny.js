// One-off migration: copy every Cloudinary-hosted image to Bunny Storage
// and rewrite the DB field that was pointing at Cloudinary.
//
// Usage (from Backend/):
//   node src/scripts/migrateCloudinaryToBunny.js --dry-run   # report, no writes
//   node src/scripts/migrateCloudinaryToBunny.js             # copy + rewrite
//
// Idempotent: a URL already pointing at the Bunny pull zone is skipped,
// and existing Bunny objects are overwritten (PUT) so a resumed run
// picks up where the last one failed.
//
// Cloudinary originals are left in place — we only copy. Once every URL
// in Mongo is on Bunny you can cancel Cloudinary separately.
//
// Required .env vars:
//   MONGODB_URI              — same cluster the app connects to
//   BUNNY_STORAGE_HOST       — e.g. storage.bunnycdn.com, sg.storage.bunnycdn.com
//   BUNNY_STORAGE_ZONE       — your storage zone name
//   BUNNY_STORAGE_PASSWORD   — "Password" shown on the zone's FTP & API panel
//   BUNNY_PULL_ZONE_HOST     — e.g. thridhavarnam.b-cdn.net

require('dotenv').config()
const path = require('path')
const mongoose = require('mongoose')
const axios = require('axios')
const { isConfigured, uploadBuffer, PULL_ZONE_HOST } = require('../config/bunny')

const DRY = process.argv.includes('--dry-run')
const CONCURRENCY = 4

// (collection, [string fields that may hold a Cloudinary URL]). The
// product `images[].url` subdocument array is handled separately below.
const FLAT_TARGETS = [
  { coll: 'products', fields: ['image'] },
  { coll: 'banners', fields: ['image'] },
  { coll: 'categories', fields: ['image'] },
  { coll: 'occasions', fields: ['image'] },
  { coll: 'stories', fields: ['image'] },
  { coll: 'pricebuckets', fields: ['image'] },
  { coll: 'users', fields: ['avatar'] },
  { coll: 'customers', fields: ['avatar'] },
  { coll: 'orders', fields: ['avatar'] },
  { coll: 'payments', fields: ['avatar'] },
]

// Matches a Cloudinary delivery URL and captures the path *after* the
// `/image/upload/` segment (minus any transformation prefix). That tail
// is what we'll store the asset under on Bunny — so the file ends up at
// `uploads/<cloud-name>/<public_id>.<ext>` and stays uniquely addressable.
const CLOUDINARY_RE = /^https:\/\/res\.cloudinary\.com\/([^/]+)\/image\/upload\/(.+)$/
const TRANSFORM_SEGMENT_RE = /^[a-z]_[^/,]+(?:,[a-z]_[^/,]+)*$/

function toBunnyPath(cloudinaryUrl) {
  const m = cloudinaryUrl.match(CLOUDINARY_RE)
  if (!m) return null
  const [, cloudName, rest] = m
  const slash = rest.indexOf('/')
  const head = slash >= 0 ? rest.slice(0, slash) : rest
  const body = slash >= 0 && TRANSFORM_SEGMENT_RE.test(head) ? rest.slice(slash + 1) : rest
  // Drop Cloudinary's version prefix (`v1697040000/...`) so re-uploads
  // of the same asset land at the same Bunny path and the rewrite is
  // idempotent across runs.
  const noVersion = body.replace(/^v\d+\//, '')
  return `legacy/${cloudName}/${noVersion}`
}

// Content-Type is sent by Cloudinary on the response; we trust it and
// fall back to a sensible default based on the extension.
function inferContentType(url, fromHeader) {
  if (fromHeader && fromHeader !== 'application/octet-stream') return fromHeader
  const ext = (path.extname(new URL(url).pathname).slice(1) || '').toLowerCase()
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'svg') return 'image/svg+xml'
  if (ext === 'avif') return 'image/avif'
  return 'application/octet-stream'
}

const stats = { scanned: 0, migrated: 0, skipped: 0, failed: 0, bytes: 0 }
const urlCache = new Map() // old Cloudinary URL -> new Bunny URL (one copy per asset)

// Download from Cloudinary and PUT to Bunny. Caches by source URL so
// multiple docs pointing at the same asset only incur one copy.
async function migrateUrl(cloudinaryUrl) {
  if (!cloudinaryUrl || typeof cloudinaryUrl !== 'string') return null
  if (cloudinaryUrl.includes(PULL_ZONE_HOST)) return cloudinaryUrl // already migrated
  const cached = urlCache.get(cloudinaryUrl)
  if (cached) return cached

  const bunnyPath = toBunnyPath(cloudinaryUrl)
  if (!bunnyPath) return null

  const newUrl = `https://${PULL_ZONE_HOST}/${bunnyPath}`
  if (DRY) {
    urlCache.set(cloudinaryUrl, newUrl)
    return newUrl
  }

  const resp = await axios.get(cloudinaryUrl, {
    responseType: 'arraybuffer',
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
  })
  const contentType = inferContentType(cloudinaryUrl, resp.headers['content-type'])
  await uploadBuffer(bunnyPath, Buffer.from(resp.data), contentType)
  stats.bytes += resp.data.byteLength
  urlCache.set(cloudinaryUrl, newUrl)
  return newUrl
}

// Simple fixed-concurrency worker pool so a few thousand assets don't
// all stream in parallel and OOM the box.
async function runPool(items, worker) {
  const queue = items.slice()
  const runners = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift()
      try {
        await worker(item)
      } catch (e) {
        stats.failed += 1
        console.error(`  ! failed: ${item.label}: ${e?.response?.status || ''} ${e.message}`)
      }
    }
  })
  await Promise.all(runners)
}

async function migrateFlatField(coll, field) {
  const c = mongoose.connection.db.collection(coll)
  const filter = { [field]: { $regex: 'res\\.cloudinary\\.com' } }
  const docs = await c.find(filter, { projection: { _id: 1, [field]: 1 } }).toArray()
  if (!docs.length) {
    console.log(`  ${coll}.${field}: 0 to migrate`)
    return
  }
  console.log(`  ${coll}.${field}: ${docs.length} docs`)

  await runPool(
    docs.map((d) => ({ label: `${coll}/${d._id}/${field}`, doc: d })),
    async ({ doc }) => {
      stats.scanned += 1
      const oldUrl = doc[field]
      const newUrl = await migrateUrl(oldUrl)
      if (!newUrl) { stats.skipped += 1; return }
      if (!DRY) {
        await c.updateOne({ _id: doc._id }, { $set: { [field]: newUrl } })
      }
      stats.migrated += 1
    },
  )
}

async function migrateProductImages() {
  const c = mongoose.connection.db.collection('products')
  const filter = { 'images.url': { $regex: 'res\\.cloudinary\\.com' } }
  const docs = await c.find(filter, { projection: { _id: 1, images: 1 } }).toArray()
  if (!docs.length) {
    console.log('  products.images[].url: 0 to migrate')
    return
  }
  console.log(`  products.images[].url: ${docs.length} docs`)

  await runPool(
    docs.map((d) => ({ label: `products/${d._id}/images`, doc: d })),
    async ({ doc }) => {
      const newImages = []
      let anyChanged = false
      for (const img of doc.images || []) {
        stats.scanned += 1
        const newUrl = await migrateUrl(img?.url)
        if (newUrl && newUrl !== img.url) {
          newImages.push({ ...img, url: newUrl })
          anyChanged = true
          stats.migrated += 1
        } else {
          newImages.push(img)
          if (!newUrl) stats.skipped += 1
        }
      }
      if (anyChanged && !DRY) {
        await c.updateOne({ _id: doc._id }, { $set: { images: newImages } })
      }
    },
  )
}

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set in .env')
  if (!isConfigured()) {
    throw new Error(
      'Bunny not configured. Set BUNNY_STORAGE_ZONE, BUNNY_STORAGE_PASSWORD, BUNNY_PULL_ZONE_HOST in .env',
    )
  }

  await mongoose.connect(process.env.MONGODB_URI)
  console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name}`)
  console.log(`Mode: ${DRY ? 'DRY-RUN (no downloads, no writes)' : 'LIVE'}`)
  console.log(`Target pull zone: ${PULL_ZONE_HOST}\n`)

  for (const { coll, fields } of FLAT_TARGETS) {
    for (const f of fields) await migrateFlatField(coll, f)
  }
  await migrateProductImages()

  console.log('\nSummary:')
  console.log(`  scanned : ${stats.scanned}`)
  console.log(`  migrated: ${stats.migrated}`)
  console.log(`  skipped : ${stats.skipped}`)
  console.log(`  failed  : ${stats.failed}`)
  if (!DRY) console.log(`  bytes   : ${(stats.bytes / 1024 / 1024).toFixed(2)} MB uploaded`)

  await mongoose.connection.close()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
