const mongoose = require('mongoose')

// Shared schema options: keep the custom string `id`, drop Mongo internals
// from JSON responses so the frontend can rely on `id` exactly as before.
const opts = {
  timestamps: true,
  toJSON: {
    transform: (_doc, ret) => {
      delete ret._id
      delete ret.__v
      return ret
    },
  },
}

const productSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true },
    name: String,
    category: { type: String, index: true },
    occasion: { type: String, index: true },
    fabric: String,
    color: String,
    description: String,
    price: Number,
    mrp: Number,
    stock: Number,
    sold: { type: Number, default: 0 },
    rating: { type: Number, default: 0 },
    status: { type: String, index: true },
      // Stock/availability ribbons shown on the storefront card.
      // Allowed values: 'ready' | 'fast' | 'last'. Admin can override the
      // auto-derived-from-stock defaults by picking specific ones here.
      badges: { type: [String], default: [] },
      // Homepage / nav curation flags. Allowed values:
      //   'bestseller' — appears in the Bestsellers rail
      //   'new_in'    — appears under Featured > "New In"
      //   'sale'      — appears in the nav "Sale" and shop "On sale" filter
      flags: { type: [String], default: [] },
      // `image` remains the single hero used everywhere legacy code reads
      // one image. `images` is the full gallery: each entry pairs an image
      // URL / data URL with a color label so the storefront can group
      // variants by colorway. The controller keeps `image` synced to
      // `images[0].url`.
      image: String,
      images: {
        type: [{ url: String, color: String, _id: false }],
        default: [],
      },

      // Product Details section on the storefront accordion
      styleNo: String,
      designNo: String,
      weave: String,
      region: String,
      length: String,
      blouse: String,
      zari: String,
      weight: String,
      packContains: String,
      manufactured: String,

      // Product Speciality (long-form paragraph)
      story: String,

      // Style & Fit Tips (two separate paragraphs)
      styleTips: String,
      fitTips: String,

      // Shipping & Returns copy — free-form, newline-separated paragraphs
      shippingReturns: String,

      // FAQs — per-product question/answer list
      faqs: {
        type: [{ q: String, a: String, _id: false }],
        default: [],
      },
    },
    opts
)
// Compound index for the default product list sort (no index = full scan).
productSchema.index({ createdAt: -1 })
// Multikey indexes for the flags array and common filter fields.
productSchema.index({ flags: 1 })
// Dashboard top-5 best sellers sorts by sold desc; without this it runs a
// full collection scan + in-memory sort every render.
productSchema.index({ sold: -1 })

const Product = mongoose.model('Product', productSchema)

// Apparels (Kurtas / Lehengas / Anarkalis / Churidars / Shararas). Shares
// most of the Product shape but the long-form Product Details that
// matter for a saree (weave / region / length / blouse / zari / pack
// contains) are dropped in favour of per-size stock. The aggregate
// `stock` stays in sync with the sum of `sizes[i].stock` so the
// inventory UI can stay generic.
const apparelSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true },
    name: String,
    category: { type: String, index: true },
    occasion: { type: String, index: true },
    color: String,
    description: String,
    price: Number,
    mrp: Number,
    stock: Number,
    sold: { type: Number, default: 0 },
    rating: { type: Number, default: 0 },
    status: { type: String, index: true },
    badges: { type: [String], default: [] },
    flags: { type: [String], default: [] },
    image: String,
    images: {
      type: [{ url: String, color: String, _id: false }],
      default: [],
    },
    // Size inventory — admin picks any subset of S/M/L/XL/XXL/3XL and sets
    // a stock number against each. Rows with stock=0 are stripped at the
    // controller boundary so the stored array only contains available
    // sizes. The aggregate `stock` above is kept in sync with the sum.
    sizes: {
      type: [{ size: String, stock: Number, _id: false }],
      default: [],
    },
    // Per-colour size inventory. When present (non-empty), this supersedes
    // the global `sizes` array — each colour variant carries its own stock
    // grid so Sky Blue M:10 and Lavender M:3 are tracked independently.
    // `stock` is always kept as the cross-colour aggregate for inventory
    // dashboards and listing queries that don't care about colour.
    colorSizes: {
      type: [{
        color: { type: String, default: '' },
        // Optional per-colour price override. When 0 / absent the
        // apparel's root price and mrp apply for this colour.
        price: { type: Number, default: 0 },
        mrp:   { type: Number, default: 0 },
        sizes: { type: [{ size: String, stock: { type: Number, default: 0 }, _id: false }], default: [] },
        _id: false,
      }],
      default: [],
    },
    // Shared product-detail fields that still make sense for apparels.
    styleNo: String,
    designNo: String,
    weight: String,
    manufactured: String,
    // Shared long-form sections (reused across both product types).
    story: String,
    styleTips: String,
    fitTips: String,
    shippingReturns: String,
    faqs: {
      type: [{ q: String, a: String, _id: false }],
      default: [],
    },
  },
  opts,
)
apparelSchema.index({ createdAt: -1 })
apparelSchema.index({ flags: 1 })
apparelSchema.index({ sold: -1 })
const Apparel = mongoose.model('Apparel', apparelSchema)

const customerSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true },
    name: String,
    email: String,
    phone: String,
    city: String,
    orders: { type: Number, default: 0 },
    spent: { type: Number, default: 0 },
    segment: { type: String, default: 'New', index: true },
    joined: String,
    avatar: String,
  },
  opts
)
// Default admin sort is newest-first; without this a full scan runs on every list.
customerSchema.index({ createdAt: -1 })
const Customer = mongoose.model('Customer', customerSchema)

const Category = mongoose.model(
  'Category',
  new mongoose.Schema(
    {
      id: { type: String, unique: true, index: true },
      name: String,
      // Discriminator used by the admin to route the category into the
      // right tab (Sarees vs Apparels) and by the storefront to pick the
      // right PDP branch. Legacy rows predate the field, so the default
      // is 'saree' — no existing category disappears from its usual
      // place after this migration.
      type: {
        type: String,
        enum: ['saree', 'apparel'],
        default: 'saree',
        index: true,
      },
      color: { type: String, default: 'maroon' },
      // Storefront "Shop by weave" rail — Categories double as the weave
      // list. `image` is the tile background (Cloudinary), `region` is the
      // subtitle shown under the name ("Kanchipuram"), `order` controls
      // display sequence (ascending), `active: false` hides the tile.
      image: { type: String, default: '' },
      region: { type: String, default: '' },
      order: { type: Number, default: 0 },
      active: { type: Boolean, default: true },
    },
    opts
  )
)

const Occasion = mongoose.model(
  'Occasion',
  new mongoose.Schema(
    {
      id: { type: String, unique: true, index: true },
      name: String,
      color: { type: String, default: 'maroon' },
      image: { type: String, default: '' },      // Cloudinary URL for the storefront tile
      fromAmount: { type: Number, default: 0 },  // Range floor for the home tile ("₹X – ₹Y")
      toAmount: { type: Number, default: 0 },    // Range ceiling; 0 means open-ended ("From ₹X")
    },
    opts
  )
)

// Product review — left by a shopper on a product detail page. `name`
// is the reviewer's display name (not tied to any user account), and
// `comment` is optional so star-only reviews are valid.
const Review = mongoose.model(
  'Review',
  new mongoose.Schema(
    {
      id: { type: String, unique: true, index: true },
      productId: { type: String, index: true },
      productName: String,
      name: String,
      rating: { type: Number, min: 1, max: 5 },
      comment: String,
    },
    opts
  )
)

// Home "Shop by price" tile — one entry per price bucket shown on the
// storefront home page. Admin manages the image + label + subtitle +
// min/max price so the storefront filter matches the tile label
// exactly (and keeps matching when the admin changes the numbers).
// The tile href is derived from min/max on the storefront side.
const PriceBucket = mongoose.model(
  'PriceBucket',
  new mongoose.Schema(
    {
      id: { type: String, unique: true, index: true },
      label: String,               // "Under ₹5,000"
      subtitle: String,            // "Everyday Drapes"
      image: String,               // Cloudinary URL
      // Which storefront tab the tile lives under. Legacy records
      // predate this field — the migration-free default is 'saree' so
      // the existing home-page tiles keep showing up where they always
      // have without the admin having to touch them.
      type: { type: String, enum: ['saree', 'apparel'], default: 'saree', index: true },
      // Price range the tile filters by. 0 (or absent) on either side
      // means "unbounded on that side": minPrice=0 → from zero;
      // maxPrice=0 → no upper limit.
      minPrice: { type: Number, default: 0 },
      maxPrice: { type: Number, default: 0 },
      startingPrice: { type: Number, default: 0 }, // "Starting at ₹X"; 0 hides
      order: { type: Number, default: 0 },
      active: { type: Boolean, default: true },
    },
    opts
  )
)

// Home hero banner — one entry per slide on the storefront Hero
// carousel. `order` controls the rotation sequence (ascending). If any
// banners exist the storefront renders them as slides in place of the
// hard-coded product-driven fallback.
const Banner = mongoose.model(
  'Banner',
  new mongoose.Schema(
    {
      id: { type: String, unique: true, index: true },
      // Where the banner shows on the storefront:
      //   'hero'     → rotating hero carousel on the home page (default)
      //   'weave'    → tile image for a specific weave in the Shop by weave rail
      //   'parallax' → mid-page Feature banner (ParallaxBanner.tsx)
      type: { type: String, default: 'hero' },
      // For type='weave' this is the category name. For type='parallax' it
      // doubles as the eyebrow/chip label shown above the title.
      weave: { type: String, default: '' },
      title: String,       // headline shown over the image (hero)
      subtitle: String,    // supporting copy below the headline (hero)
      image: String,       // Cloudinary URL
      ctaLabel: String,    // button text (hero)
      ctaHref: String,     // URL the button links to (hero)
      order: { type: Number, default: 0 },
      active: { type: Boolean, default: true },
    },
    opts
  )
)

// Heritage Story — one entry per weave shown on the storefront intro
// scroll (HeritageScroll.tsx). All copy fields are admin-editable so
// the marketing team can refresh imagery / narrative without a code
// change. `order` controls the display sequence (ascending).
const Story = mongoose.model(
  'Story',
  new mongoose.Schema(
    {
      id: { type: String, unique: true, index: true },
      name: String,          // 'Kanjeevaram'
      region: String,        // 'Kanchipuram'
      state: String,         // 'Tamil Nadu'
      era: String,           // 'since the Chola dynasty · 9th century'
      image: String,         // Cloudinary URL
      palette: { type: [String], default: [] }, // three hex colours
      intro: String,         // one-line hook
      origins: String,       // paragraph
      technique: String,     // paragraph
      look_for: { type: [String], default: [] }, // three authentication bullets
      pull_quote: String,    // one-line pull quote
      order: { type: Number, default: 0 },
    },
    opts
  )
)

const orderSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true },
    customer: String,
    avatar: String,
    city: String,
    product: String,
    items: { type: Number, default: 1 },
    amount: { type: Number, default: 0 },
    status: { type: String, default: 'pending', index: true },
    payment: { type: String, default: 'pending', index: true },
    date: String,

      // Full storefront-order payload — populated when the order comes
      // from the checkout popup (POST /api/storefront/orders). The admin
      // Orders table still reads the flat summary fields above; these
      // extras drive Shiprocket + the customer-facing order detail page.
      email: String,
      phone: String,
      address: {
        line1: String,
        line2: String,
        city: String,
        state: String,
        pincode: String,
        country: { type: String, default: 'India' },
        _id: false,
      },
      lineItems: {
        type: [
          {
            productId: String,
            name: String,
            sku: String,
            qty: Number,
            unitPrice: Number,
            // Captured at checkout so the storefront's "My orders" page
            // can render the thumbnail + weave label without an extra
            // round-trip to the products API (and so the data survives
            // the product being renamed / re-imaged later).
            weave: String,
            image: String,
            // Apparel-only: size variant picked on the PDP (S–3XL).
            // Sarees have no size, so the field is omitted on those
            // lines rather than stored as an empty string. The admin
            // orders view uses this to show "Size · M" per line.
            size: String,
            // Apparel-only: the colour variant the shopper selected
            // (lowercase name, e.g. "blue"). Stored so cancel() can
            // restore the exact per-colour per-size stock bucket.
            colorId: String,
            _id: false,
          },
        ],
        default: [],
      },
      payMethod: String,       // 'upi' | 'card' | 'netbanking'
      shipMethod: String,      // 'standard' | 'express'
      promoCode: String,
      subtotal: Number,
      discount: Number,
      shippingFee: Number,
      tax: Number,
      total: Number,
      razorpay: {
        orderId: String,
        paymentId: String,
        signature: String,
        _id: false,
      },
      shiprocket: {
        orderId: String,       // Shiprocket order_id (numeric)
        shipmentId: String,    // Shiprocket shipment_id
        awbCode: String,       // AWB assigned after courier is picked
        courier: String,
        status: String,        // 'created' | 'failed' | 'pending'
        error: String,         // last error message if push failed
        pushedAt: Date,
        _id: false,
      },

    // True when this order has decremented Product.stock + bumped
    // Product.sold for its lineItems. Flipped by the storefront
    // checkout flow, cleared by orderController when the order is
    // cancelled or deleted so inventory rolls back exactly once.
    // Admin-created orders (no lineItems) never set this true, so
    // their delete/cancel skips the rollback.
    inventoryApplied: { type: Boolean, default: false },

    // Client-supplied checkout key — stored here for idempotency (retry
    // detection) ONLY. Never used as the canonical order id. The primary
    // `id` field above is always server-generated via nextId().
    clientRef: { type: String, sparse: true, index: true },
  },
  opts
)
// Default admin sort is newest-first; without this a full scan runs on every list.
orderSchema.index({ createdAt: -1 })
// Dashboard groups the last-14-days orders by `date` (stored as a
// `YYYY-MM-DD` string). Without an index on it the range match is a full
// collection scan.
orderSchema.index({ date: 1 })
const Order = mongoose.model('Order', orderSchema)

const paymentSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true },
    orderId: { type: String, index: true },
    customer: String,
    avatar: String,
    amount: { type: Number, default: 0 },
    method: String,
    status: { type: String, default: 'paid', index: true },
    date: String,
    // Razorpay bookkeeping — populated by /razorpay/verify when the
    // payment comes through Checkout. `razorpayPaymentId` is required
    // to issue a real refund via the Razorpay API.
    razorpayOrderId: String,
    razorpayPaymentId: String,
    razorpayRefundId: String,
    refundedAt: Date,
  },
  opts
)
// Default admin sort is newest-first; without this a full scan runs on every list.
paymentSchema.index({ createdAt: -1 })
// Dashboard groups last-14-days paid payments by `date` string; without an
// index on it the range match is a full collection scan.
paymentSchema.index({ status: 1, date: 1 })
const Payment = mongoose.model('Payment', paymentSchema)

const Coupon = mongoose.model(
  'Coupon',
  new mongoose.Schema(
    {
      id: { type: String, unique: true, index: true },
      code: { type: String, unique: true, index: true },
      description: String,
      // 'percent' — value is a percentage 0-100; 'fixed' — value is an INR amount
      type: { type: String, default: 'percent' },
      value: { type: Number, default: 0 },
      minOrder: { type: Number, default: 0 },
      // Optional cap for percent coupons (INR).
      maxDiscount: Number,
      startDate: String,
      expiryDate: String,
      usageLimit: { type: Number, default: 0 }, // 0 = unlimited
      usageCount: { type: Number, default: 0 },
      active: { type: Boolean, default: true },
    },
    opts
  )
)

// Dashboard and list query indexes (non-unique).
Order.schema.index({ createdAt: -1 })
Order.schema.index({ status: 1 })
Order.schema.index({ date: 1 })
Payment.schema.index({ status: 1, date: 1 })
Payment.schema.index({ createdAt: -1 })
Customer.schema.index({ createdAt: -1 })

module.exports = { Product, Apparel, Customer, Category, Occasion, Story, Review, Banner, PriceBucket, Order, Payment, Coupon }
