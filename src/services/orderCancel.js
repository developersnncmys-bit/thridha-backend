const { Order, Product } = require('../models')
const { cancelShiprocketOrder } = require('./shiprocket')

// Reverse the inventory impact of a storefront order: restock every
// line item, decrement sold (clamped at 0), flip status back to 'active'
// if restock pulls it out of out_of_stock, and clear `inventoryApplied`
// so a subsequent call is a no-op. Admin-created orders (no lineItems,
// flag never flipped) are also no-ops.
async function restoreInventory(order) {
  if (!order || !order.inventoryApplied) return
  const items = Array.isArray(order.lineItems) ? order.lineItems : []
  for (const it of items) {
    const productId = String(it.productId || '').trim()
    const qty = Math.max(1, Number(it.qty) || 1)
    if (!productId) continue
    try {
      const updated = await Product.findOneAndUpdate(
        { id: productId },
        { $inc: { stock: qty, sold: -qty } },
        { new: true },
      )
      if (updated) {
        const patch = {}
        if (typeof updated.sold === 'number' && updated.sold < 0) patch.sold = 0
        if (updated.status === 'out_of_stock' && (updated.stock || 0) > 0) patch.status = 'active'
        if (Object.keys(patch).length) {
          await Product.updateOne({ id: productId }, { $set: patch })
        }
      }
    } catch (e) {
      console.warn('[orderCancel] inventory restore failed for', productId, e.message)
    }
  }
  await Order.updateOne({ id: order.id }, { $set: { inventoryApplied: false } })
}

// Run every side-effect that must accompany an order going cancelled:
// restore inventory, and propagate the cancel to Shiprocket (soft-fail,
// stashing any upstream error on shiprocket.error so it stays visible).
// Idempotent — safe to call on an already-cancelled order; the inventory
// flag + Shiprocket status gate each sub-step.
async function cancelOrder(order) {
  if (!order) return
  await restoreInventory(order)

  const sr = order.shiprocket || {}
  if (sr.orderId && sr.status !== 'cancelled') {
    try {
      await cancelShiprocketOrder(sr.orderId)
      await Order.updateOne(
        { id: order.id },
        {
          $set: {
            'shiprocket.status': 'cancelled',
            'shiprocket.error': '',
            'shiprocket.pushedAt': new Date(),
          },
        },
      )
    } catch (err) {
      console.warn('[orderCancel] shiprocket cancel failed for', order.id, err.message)
      await Order.updateOne(
        { id: order.id },
        {
          $set: {
            'shiprocket.error': `cancel failed: ${(err.message || 'unknown').slice(0, 480)}`,
          },
        },
      )
    }
  }
}

module.exports = { restoreInventory, cancelOrder }
