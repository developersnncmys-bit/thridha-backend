// Vercel serverless entry. Vercel invokes this on every request after
// the rewrite in `vercel.json` sends `/api/*` here. The Express app
// mounts its routes at `/api/*` already, so `req.url` passes through
// unchanged and Express matches the correct handler.
//
// Cold-start pattern:
//   1. Build the Express app once per function instance (idempotent — if
//      the instance stays warm, subsequent requests reuse this app).
//   2. Connect to MongoDB once per instance, memoised through a module-
//      level promise so parallel invocations converge on a single open
//      connection instead of racing.
require('dotenv').config()
const mongoose = require('mongoose')
const buildApp = require('../src/app')

let appInstance = null
let dbPromise = null

function ensureApp() {
  if (!appInstance) appInstance = buildApp({ dev: false })
  return appInstance
}

function ensureDB() {
  // mongoose.connection.readyState: 0 disconnected, 1 connected, 2 connecting, 3 disconnecting.
  // If a previous warm-instance connection dropped, wipe the cache so we
  // reconnect on this request instead of sending queries into a dead socket.
  if (mongoose.connection.readyState === 1) return Promise.resolve(mongoose.connection)
  if (dbPromise) return dbPromise
  const uri = process.env.MONGODB_URI
  if (!uri) return Promise.reject(new Error('MONGODB_URI is not set'))
  mongoose.set('strictQuery', true)
  dbPromise = mongoose
    .connect(uri, {
      // Smaller pool than the dedicated server (which used 20): each
      // warm Vercel instance only serves one request at a time, so a
      // single pooled connection is enough for the hot path.
      maxPoolSize: 5,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
    })
    .catch((err) => {
      // Reset the cache on failure so a retried invocation can try again
      // instead of attaching to a rejected promise forever.
      dbPromise = null
      throw err
    })
  return dbPromise
}

module.exports = async (req, res) => {
  try {
    await ensureDB()
    const app = ensureApp()
    return app(req, res)
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to initialise handler' })
  }
}
