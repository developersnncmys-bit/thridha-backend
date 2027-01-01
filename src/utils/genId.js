const mongoose = require('mongoose')

// Monotonic counter — one document per id prefix. The seq only ever goes
// up, so deleting a product with the highest id never causes the next new
// product to get that same code. Old orders that reference the deleted
// code continue to point at a real order, not a new unrelated product.
const Counter = mongoose.models.Counter ||
  mongoose.model('Counter', new mongoose.Schema({ _id: String, seq: { type: Number, default: 0 } }))

// Generate the next sequential id (e.g. SAR-1052, ORD-9922).
// Uses a Counter document so the high-water mark survives deletions.
// On first call after deploy, bootstraps the counter from the current
// max so existing ids are never re-issued.
async function nextId(Model, prefix, pad = 4) {
  // Bootstrap floor from existing docs (handles first deploy + migration).
  const docs = await Model.find({}, 'id').lean()
  const currentMax = docs
    .map((d) => parseInt(String(d.id).replace(/\D/g, ''), 10))
    .filter((n) => !Number.isNaN(n))
    .reduce((m, n) => (n > m ? n : m), 0)

  // Atomically: seq = max(storedSeq, currentMax) + 1.
  // The aggregation-pipeline update keeps this race-free in a single round-trip.
  const counter = await Counter.findOneAndUpdate(
    { _id: prefix },
    [{ $set: { seq: { $add: [{ $max: [{ $ifNull: ['$seq', 0] }, currentMax] }, 1] } } }],
    { upsert: true, new: true },
  )
  return `${prefix}${String(counter.seq).padStart(pad, '0')}`
}

const initials = (name) =>
  String(name || '')
    .trim()
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()

const today = () => new Date().toISOString().slice(0, 10)

module.exports = { nextId, initials, today }
