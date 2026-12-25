// Express app factory — the whole middleware + route stack, with no
// server lifecycle concerns baked in. `src/index.js` wires this into
// cluster + listen for local dev; `api/index.js` wires it into a
// Vercel serverless handler. Keep the two paths in sync by only
// touching the app surface here.
const express = require('express')
const compression = require('compression')
const cors = require('cors')
const morgan = require('morgan')
const rateLimit = require('express-rate-limit')
const errorHandler = require('./middleware/error')
const redis = require('./config/redis')
const { cachePublicGet, invalidateOnWrite, attachRedis } = require('./utils/responseCache')

const allowedOrigins = [
  'https://admin.thridhavarnam.com',
  'https://www.thridhavarnam.com',
  'https://thridhavarnam.com',
  'https://thridha-adminpanel.vercel.app',
  'https://thridha-frontend.vercel.app',
  'http://localhost:3001',
  'http://localhost:5173',
]

// Match Vercel subdomains for the admin + storefront projects, including
// git-branch previews like `thridha-adminpanel-git-feature-x-abc.vercel.app`
// and deployment URLs like `thridha-adminpanel-abc123.vercel.app`. Scoped
// to our two project prefixes so random *.vercel.app sites can't access
// the API.
const vercelOriginAllowed = /^https:\/\/thridha-(adminpanel|frontend)(-[a-z0-9-]+)?\.vercel\.app$/

function buildApp({ dev = false } = {}) {
  // Optional shared cache (REDIS_URL). The API runs fine without it.
  // Safe to call repeatedly — the module memoises inside `init`.
  redis.init()
  attachRedis()

  const app = express()
  app.set('trust proxy', 1) // behind nginx or Vercel's edge
  app.disable('x-powered-by')

  app.use(compression()) // gzip all responses — biggest single bandwidth win

  app.use(
    cors({
      origin: function (origin, callback) {
        if (!origin || allowedOrigins.includes(origin) || vercelOriginAllowed.test(origin)) {
          callback(null, true)
        } else {
          callback(new Error(`CORS blocked origin: ${origin}`))
        }
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    }),
  )
  app.use(express.json({ limit: '12mb' })) // large limit so base64 saree images fit

  // Writing a log line for every successful request is a measurable cost at
  // thousands of requests per second. Outside dev, log only failures, or
  // everything when LOG_REQUESTS=1.
  const logAll = dev || process.env.LOG_REQUESTS === '1'
  app.use(morgan(logAll ? 'dev' : 'combined', { skip: (_req, res) => !logAll && res.statusCode < 400 }))
  app.use(invalidateOnWrite)

  // ── Rate limiting ────────────────────────────────────────────────────
  // Per-instance in-memory counters. Protects the public API from
  // scrapers that would otherwise enumerate /api/products and harvest
  // every image URL. Authenticated admin traffic (JWT) skips the limit.
  const isAuthenticated = (req) => Boolean(req.headers.authorization)
  const publicApiLimiter = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => req.method === 'OPTIONS' || isAuthenticated(req),
    handler: (_req, res) =>
      res.status(429).json({ message: 'Too many requests. Slow down and try again shortly.' }),
  })
  const loginLimiter = rateLimit({
    windowMs: 5 * 60_000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `${req.ip}:${String(req.body?.email || '').toLowerCase()}`,
    handler: (_req, res) =>
      res.status(429).json({ message: 'Too many login attempts. Try again in a few minutes.' }),
  })
  app.use('/api/auth/login', loginLimiter)
  app.use('/api', publicApiLimiter)

  app.get('/api/health', (_req, res) =>
    res.json({
      ok: true,
      service: 'vastra-crm-api',
      redis: redis.isEnabled() ? (redis.isReady() ? 'up' : 'down') : 'disabled',
    }),
  )

  // Public read endpoints used by the storefront are served through the
  // response cache (see utils/responseCache.js). Writes on these routers
  // still go straight to their handlers.
  const cached = cachePublicGet

  app.use('/api/auth', require('./routes/authRoutes'))
  app.use('/api/products', cached, require('./routes/productRoutes'))
  app.use('/api/apparels', cached, require('./routes/apparelRoutes'))
  app.use('/api/dashboard', require('./routes/dashboardRoutes'))
  app.use('/api/customers', require('./routes/customerRoutes'))
  app.use('/api/enquiries', require('./routes/enquiryRoutes'))
  app.use('/api/categories', cached, require('./routes/categoryRoutes'))
  app.use('/api/occasions', cached, require('./routes/occasionRoutes'))
  app.use('/api/stories', cached, require('./routes/storyRoutes'))
  app.use('/api/reviews', cached, require('./routes/reviewRoutes'))
  app.use('/api/banners', cached, require('./routes/bannerRoutes'))
  app.use('/api/price-buckets', cached, require('./routes/priceBucketRoutes'))
  app.use('/api/colorways', cached, require('./routes/colorwayRoutes'))
  app.use('/api/coupons', require('./routes/couponRoutes'))
  app.use('/api/orders', require('./routes/orderRoutes'))
  app.use('/api/storefront/orders', require('./routes/storefrontOrderRoutes'))
  app.use('/api/storefront/init', cached, require('./routes/storefrontInitRoutes'))
  app.use('/api/payments', require('./routes/paymentRoutes'))
  app.use('/api/upload', require('./routes/uploadRoutes'))

  app.use((req, res) => res.status(404).json({ message: `Route not found: ${req.method} ${req.path}` }))
  app.use(errorHandler)

  return app
}

module.exports = buildApp
