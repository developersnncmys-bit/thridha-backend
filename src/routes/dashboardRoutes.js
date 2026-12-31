const router = require('express').Router()
const auth = require('../middleware/auth')
const ah = require('../utils/asyncHandler')
const c = require('../controllers/dashboardController')
router.use(auth, (req,res,next) => {
  res.set('Cache-Control','private, no-store')
  if (req.user.role !== 'Store Admin') return res.status(403).json({message:'Admin access required'})
  next()
})
router.get('/summary',ah(c.summary))
router.get('/pending',ah(c.pending))
router.get('/analytics',ah(c.analytics))
module.exports = router
