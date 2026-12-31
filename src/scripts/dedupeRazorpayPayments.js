// One-off cleanup: collapse duplicate Payment rows produced by the
// Razorpay checkout flow before the storefront order controller was
// fixed. Each successful Razorpay checkout wrote TWO rows:
//
//   verify row     — razorpayPaymentId usually set, orderId empty,
//                    method lowercase (whatever Razorpay returned)
//   storefront row — orderId set, razorpayPaymentId usually empty,
//                    method uppercase
//
// Pivot: any Payment with an EMPTY orderId is a leftover verify row —
// every real payment should be linked to an order. We pair each
// empty-orderId row to its storefront row by (customer + amount [or
// date] within a time window), copy any Razorpay bookkeeping fields
// onto the storefront row (so refunds keep working), and delete the
// empty-orderId row.
//
// Verify rows that match NO storefront row are left in place — that is
// real payment data that must not be dropped. The script reports why.
//
// Usage (from Backend/):
//   node src/scripts/dedupeRazorpayPayments.js --dry-run       # report
//   node src/scripts/dedupeRazorpayPayments.js                 # apply
//   node src/scripts/dedupeRazorpayPayments.js --verbose       # +trace
//   node src/scripts/dedupeRazorpayPayments.js --list-orphans  # inspect
//   node src/scripts/dedupeRazorpayPayments.js --purge-orphans # DELETE
//
// --list-orphans   Writes orphans-report.csv next to the script with one
//                  row per empty-orderId Payment, plus the closest
//                  customer-only storefront match (even if the matcher
//                  rejected it). Use this to decide what each orphan is.
//
// --purge-orphans  Deletes every empty-orderId Payment. Destructive —
//                  only run after reviewing orphans-report.csv.
//
// Reads MONGODB_URI from .env. Idempotent.

require('dotenv').config()
const fs = require('fs')
const path = require('path')
const mongoose = require('mongoose')
const { Payment } = require('../models')

const DRY = process.argv.includes('--dry-run')
const VERBOSE = process.argv.includes('--verbose')
const LIST_ORPHANS = process.argv.includes('--list-orphans')
const PURGE_ORPHANS = process.argv.includes('--purge-orphans')

// Pairing window around the empty-orderId row's createdAt. Bidirectional
// because the storefront's Payment.create usually fires AFTER verify,
// but we've seen edge cases where ids are consecutive yet createdAt
// orders flip under load.
const WINDOW_MS = 2 * 60 * 60 * 1000

function csvCell(v) {
  const s = v == null ? '' : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

async function listOrphans(emptyRows) {
  // For every empty-orderId row, pull the closest storefront row that
  // shares the customer name (any amount, any date). That's loose
  // enough to catch anything a human would recognize as a pair.
  const headers = [
    'orphanId', 'customer', 'amount', 'method', 'status', 'date', 'createdAt',
    'razorpayPaymentId',
    'nearestStorefrontId', 'nearestOrderId', 'nearestAmount', 'nearestMethod', 'nearestDate', 'nearestCreatedAt',
    'amountDelta', 'minutesApart', 'likelyDuplicate',
  ]
  const lines = [headers.join(',')]

  let likelyDupe = 0
  for (const v of emptyRows) {
    const trimmed = String(v.customer || '').trim()
    const nameRx = trimmed
      ? new RegExp(`^\\s*${trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i')
      : null
    const sibling = nameRx
      ? await Payment.find({
          customer: nameRx,
          orderId: { $exists: true, $ne: '' },
        }).lean()
      : []

    let nearest = null
    let minutesApart = ''
    let amountDelta = ''
    if (sibling.length) {
      sibling.sort((a, b) => Math.abs(new Date(a.createdAt) - new Date(v.createdAt)) - Math.abs(new Date(b.createdAt) - new Date(v.createdAt)))
      nearest = sibling[0]
      minutesApart = ((new Date(nearest.createdAt) - new Date(v.createdAt)) / 60000).toFixed(1)
      amountDelta = (Number(nearest.amount) || 0) - (Number(v.amount) || 0)
    }

    // Heuristic: if there's a nearest storefront row within the same
    // calendar day for this customer AND amount matches within 1 rupee,
    // it's almost certainly the duplicate pair the matcher missed.
    const likely = nearest && nearest.date === v.date && Math.abs(amountDelta) <= 1
    if (likely) likelyDupe++

    const row = [
      v.id, v.customer, v.amount, v.method, v.status, v.date,
      v.createdAt && v.createdAt.toISOString ? v.createdAt.toISOString() : String(v.createdAt || ''),
      v.razorpayPaymentId || '',
      nearest ? nearest.id : '',
      nearest ? nearest.orderId : '',
      nearest ? nearest.amount : '',
      nearest ? nearest.method : '',
      nearest ? nearest.date : '',
      nearest && nearest.createdAt && nearest.createdAt.toISOString ? nearest.createdAt.toISOString() : (nearest ? String(nearest.createdAt) : ''),
      amountDelta === '' ? '' : amountDelta,
      minutesApart,
      likely ? 'yes' : 'no',
    ]
    lines.push(row.map(csvCell).join(','))
  }

  const outPath = path.join(__dirname, 'orphans-report.csv')
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8')
  console.log(`Wrote ${emptyRows.length} orphans to ${outPath}`)
  console.log(`  likelyDuplicate=yes (same customer, same date, amount within ₹1): ${likelyDupe}`)
  console.log(`  likelyDuplicate=no  (no close customer match — probably real orphans): ${emptyRows.length - likelyDupe}`)
}

async function purgeOrphans(emptyRows) {
  console.log(`${DRY ? 'DRY-RUN: would delete' : 'Deleting'} ${emptyRows.length} empty-orderId Payment rows...`)
  if (DRY) return
  const ids = emptyRows.map((r) => r._id)
  const r = await Payment.deleteMany({ _id: { $in: ids } })
  console.log(`Deleted ${r.deletedCount} rows.`)
}

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set in .env')
  await mongoose.connect(process.env.MONGODB_URI)
  console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name}`)
  const modeLabel = PURGE_ORPHANS ? 'PURGE-ORPHANS' : LIST_ORPHANS ? 'LIST-ORPHANS' : (DRY ? 'DRY-RUN (no writes)' : 'LIVE (writing)')
  console.log(`Mode: ${modeLabel}${VERBOSE ? '  [verbose]' : ''}\n`)

  // Everything with no orderId. Covers verify rows whether or not
  // razorpayPaymentId was persisted.
  const emptyRows = await Payment.find({
    $or: [{ orderId: '' }, { orderId: { $exists: false } }, { orderId: null }],
  }).sort({ createdAt: 1 }).lean()

  console.log(`Found ${emptyRows.length} Payment rows with empty orderId.\n`)

  if (LIST_ORPHANS) {
    await listOrphans(emptyRows)
    await mongoose.connection.close()
    return
  }
  if (PURGE_ORPHANS) {
    await purgeOrphans(emptyRows)
    await mongoose.connection.close()
    return
  }

  let merged = 0
  let alreadyLinked = 0
  let orphans = 0

  // Each storefront row can only own one Razorpay payment id. Track
  // claims within this run so a second verify row that falls into the
  // same customer+date bucket is reported as a real orphan instead of
  // overwriting the first merge's razorpayPaymentId.
  const claimed = new Set()

  for (const v of emptyRows) {
    // If this verify row carries a razorpayPaymentId and a storefront
    // row already owns the same id, this row is a stale duplicate from
    // a prior partial run — just drop it.
    if (v.razorpayPaymentId) {
      const already = await Payment.findOne({
        _id: { $ne: v._id },
        razorpayPaymentId: v.razorpayPaymentId,
        orderId: { $exists: true, $ne: '' },
      }).lean()
      if (already) {
        alreadyLinked++
        console.log(`  ${v.id}: already linked via ${already.id} (orderId=${already.orderId}) — ${DRY ? 'would delete' : 'deleting'}`)
        if (!DRY) await Payment.deleteOne({ _id: v._id })
        continue
      }
    }

    // Pair to a storefront row. All name matches are trim-aware because
    // /razorpay/verify stores the customer name as-sent (often with
    // trailing whitespace) while /storefront/orders calls .trim() before
    // saving — the two never collate on an exact-equal query.
    const vCreated = new Date(v.createdAt)
    const windowStart = new Date(vCreated.getTime() - WINDOW_MS)
    const windowEnd = new Date(vCreated.getTime() + WINDOW_MS)
    const trimmedCustomer = String(v.customer || '').trim()
    const nameRx = trimmedCustomer
      ? new RegExp(`^\\s*${trimmedCustomer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i')
      : null

    const base = {
      orderId: { $exists: true, $ne: '' },
      createdAt: { $gte: windowStart, $lte: windowEnd },
      $or: [{ razorpayPaymentId: { $exists: false } }, { razorpayPaymentId: '' }, { razorpayPaymentId: null }],
    }

    // Try strict match (customer + amount) first.
    let candidates = nameRx
      ? await Payment.find({
          ...base,
          customer: nameRx,
          amount: v.amount,
        }).sort({ createdAt: 1 }).lean()
      : []

    // Fall back to customer + same calendar date (amount can diverge
    // when verify stored req.body.amount but storefront stored d.total
    // including fees).
    if (candidates.length === 0 && nameRx && v.date) {
      candidates = await Payment.find({
        ...base,
        customer: nameRx,
        date: v.date,
      }).sort({ createdAt: 1 }).lean()
    }

    // Pick the storefront row closest in time to this verify row that
    // hasn't already been claimed by an earlier verify row in this run.
    candidates = candidates.filter((c) => !claimed.has(String(c._id)))
    let storefrontRow = null
    if (candidates.length > 0) {
      candidates.sort((a, b) => Math.abs(new Date(a.createdAt) - vCreated) - Math.abs(new Date(b.createdAt) - vCreated))
      storefrontRow = candidates[0]
    }

    if (!storefrontRow) {
      orphans++
      console.log(`  ${v.id}: NO match (customer="${v.customer}" amount=${v.amount} date=${v.date} rpId=${v.razorpayPaymentId || '-'})`)
      continue
    }
    claimed.add(String(storefrontRow._id))

    const patch = {}
    if (v.razorpayOrderId) patch.razorpayOrderId = v.razorpayOrderId
    if (v.razorpayPaymentId) patch.razorpayPaymentId = v.razorpayPaymentId
    if (v.razorpayRefundId) patch.razorpayRefundId = v.razorpayRefundId
    if (v.status === 'refunded') {
      patch.status = 'refunded'
      patch.refundedAt = v.refundedAt || new Date()
    }

    const patchSummary = Object.keys(patch).length ? `patch=${Object.keys(patch).join(',')}` : 'no patch'
    console.log(`  ${v.id} -> ${storefrontRow.id} (orderId=${storefrontRow.orderId}) ${patchSummary} — ${DRY ? 'would merge+delete' : 'merging+deleting'}`)
    if (VERBOSE) console.log(`      v.customer="${v.customer}" v.amount=${v.amount} v.createdAt=${v.createdAt.toISOString?.() || v.createdAt}`)

    if (!DRY) {
      if (Object.keys(patch).length) {
        await Payment.updateOne({ _id: storefrontRow._id }, { $set: patch })
      }
      await Payment.deleteOne({ _id: v._id })
    }
    merged++
  }

  console.log('')
  console.log(`Summary: merged=${merged} alreadyLinked=${alreadyLinked} orphans=${orphans} total=${emptyRows.length}`)
  if (orphans > 0) {
    console.log('\nOrphans were left in place — these may be real payments with no linked order (manual admin recordings or crashed order placements). Review them in the admin UI before deleting manually.')
  }
  console.log(DRY ? '\nDry run complete — nothing written.' : '\nDone.')
  await mongoose.connection.close()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
