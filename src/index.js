require('dotenv').config()
const cluster = require('cluster')
const os = require('os')

// --dev (used by `npm run dev`): single process + log every request.
const DEV = process.argv.includes('--dev')

// One Node process uses one CPU core. In production we fork one worker per
// core (override with WEB_CONCURRENCY) so the API can use the whole server.
// Under PM2 cluster mode this file already runs inside a cluster worker, so
// cluster.isPrimary is false and we simply start the server.
const WORKERS = DEV
  ? 1
  : Number(process.env.WEB_CONCURRENCY) ||
    Math.min(os.availableParallelism ? os.availableParallelism() : os.cpus().length, 8)

if (cluster.isPrimary && WORKERS > 1) {
  startPrimary()
} else {
  startServer()
}

function startPrimary() {
  const { INVALIDATE_MSG } = require('./utils/responseCache')
  let shuttingDown = false
  const indexOf = new Map() // worker.id -> WORKER_INDEX

  const fork = (index) => {
    const worker = cluster.fork({ THV_CLUSTER_WORKER: '1', WORKER_INDEX: String(index) })
    indexOf.set(worker.id, index)
  }

  console.log(`🧵 Primary ${process.pid} starting ${WORKERS} API workers`)
  for (let i = 0; i < WORKERS; i++) fork(i)

  // A write in one worker must invalidate the cache in all the others.
  cluster.on('message', (from, msg) => {
    if (!msg || msg.type !== INVALIDATE_MSG) return
    for (const w of Object.values(cluster.workers)) {
      if (w && w.id !== from.id && w.isConnected()) w.send(msg)
    }
  })

  cluster.on('exit', (worker, code, signal) => {
    const index = indexOf.get(worker.id)
    indexOf.delete(worker.id)
    if (shuttingDown) return
    console.error(`⚠️  Worker ${worker.process.pid} exited (${signal || code}); restarting`)
    setTimeout(() => fork(index), 1000)
  })

  const shutdown = () => {
    shuttingDown = true
    for (const w of Object.values(cluster.workers)) w && w.process.kill('SIGTERM')
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

function startServer() {
  const connectDB = require('./config/db')
  const { seedIfEmpty } = require('./seed')
  const redis = require('./config/redis')
  const buildApp = require('./app')

  // If our cluster primary goes away, exit instead of lingering orphaned.
  if (process.env.THV_CLUSTER_WORKER === '1') process.on('disconnect', () => process.exit(0))

  const app = buildApp({ dev: DEV })

  const PORT = process.env.PORT || 5000
  const isFirstWorker = (process.env.WORKER_INDEX || '0') === '0'

  connectDB()
    .then(async () => {
      if (isFirstWorker) await seedIfEmpty()
      // backlog: how many not-yet-accepted connections the kernel may queue.
      // Node's default (511) overflows when thousands of shoppers connect at
      // once, and the overflow shows up as connection timeouts. On Linux the
      // effective value is capped by net.core.somaxconn (see deploy/).
      const server = app.listen(
        { port: Number(PORT), backlog: Number(process.env.LISTEN_BACKLOG) || 4096 },
        () => console.log(`🚀 API ${process.pid} running on http://localhost:${PORT}`),
      )
      // Keep idle keep-alive sockets open longer than nginx's upstream
      // keepalive_timeout so nginx never reuses a socket Node just closed.
      server.keepAliveTimeout = 65000
      server.headersTimeout = 66000
      process.on('SIGTERM', () => {
        server.close(() => redis.quit().finally(() => process.exit(0)))
        setTimeout(() => process.exit(0), 10000).unref()
      })
    })
    .catch((err) => {
      console.error('Failed to start server:', err.message)
      process.exit(1)
    })
}
