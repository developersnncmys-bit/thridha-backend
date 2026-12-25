const router = require('express').Router()
const ah = require('../utils/asyncHandler')
const auth = require('../middleware/auth')
const c = require('../controllers/apparelController')

// Mirrors productRoutes: reads are public so the Next.js storefront can
// browse and render PDPs without a token; writes stay behind admin auth.
router.get('/', ah(c.list))
router.get('/:id', ah(c.getOne))

router.post('/availability', ah(c.availability))
router.post('/', auth, ah(c.create))
router.put('/:id', auth, ah(c.update))
router.patch('/:id/restock', auth, ah(c.restock))
router.delete('/:id', auth, ah(c.remove))

module.exports = router
