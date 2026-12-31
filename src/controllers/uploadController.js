const crypto = require('crypto')
const sharp = require('sharp')
const { isConfigured, uploadBuffer } = require('../config/bunny')

// Maps the uploaded file's MIME type to a safe file extension. Bunny
// Storage is a dumb object store — it serves whatever extension you
// give the path, so getting this right matters for browsers that sniff
// by extension (and for the CDN's Content-Type header on delivery).
const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/heic': 'heic',
}

// Max long edge (in CSS px) we store on Bunny. A 1920 px-wide image
// covers full-screen hero banners on 1440 CSS-px desktops with retina
// comfort to spare, and Bunny Optimizer can resize *down* from this
// cheaply on every request. Uploading originals of 4000-6000 px was
// the single biggest driver of the Bunny bill — a 15 MB camera JPEG
// becomes a ~350 KB WebP after this pass.
const MAX_LONG_EDGE_PX = 1920

// WebP quality — the sweet spot for luxury saree photography. Lower
// than 78 starts to hurt fabric texture + zari detail; higher adds
// ~15% bytes for a quality improvement most shoppers won't notice.
const WEBP_QUALITY = 82

// MIME types we pipe through Sharp. Anything else (SVG, PDF-as-image,
// etc.) is uploaded verbatim so we don't rasterise vector content.
const SHARP_SAFE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/gif', // first frame only — GIFs are rare in product photography
])

// Process a raw upload buffer. Returns { buffer, ext, mime } ready for
// Bunny Storage. Guarantees:
//   - EXIF orientation applied before resize (phones save landscape
//     photos as portrait with a rotate flag; Sharp honours it)
//   - EXIF stripped from the output (privacy + a few KB saved)
//   - Long edge capped at MAX_LONG_EDGE_PX, aspect ratio preserved
//   - Output is WebP at WEBP_QUALITY
// Falls back to the raw buffer on any Sharp error (corrupt image, OOM,
// unsupported format edge case) so the upload still succeeds.
async function processImage(rawBuffer, mime) {
  if (!SHARP_SAFE_MIMES.has(mime)) {
    return { buffer: rawBuffer, ext: MIME_TO_EXT[mime] || 'bin', mime }
  }
  try {
    const pipeline = sharp(rawBuffer, { animated: false, failOn: 'none' })
      .rotate() // auto-orient from EXIF, strip the orientation tag
      .resize({
        width: MAX_LONG_EDGE_PX,
        height: MAX_LONG_EDGE_PX,
        fit: 'inside',       // don't crop; preserve aspect
        withoutEnlargement: true, // small source images stay small
      })
      .webp({ quality: WEBP_QUALITY, effort: 4 })
    const buffer = await pipeline.toBuffer()
    return { buffer, ext: 'webp', mime: 'image/webp' }
  } catch (err) {
    // Log but don't fail — uploading the raw file is still better than
    // rejecting it outright. Covers corrupt EXIF, truncated JPEGs, etc.
    console.warn('[upload] Sharp processing failed, storing original:', err?.message || err)
    return { buffer: rawBuffer, ext: MIME_TO_EXT[mime] || 'bin', mime }
  }
}

// POST /api/upload
// multipart/form-data with field name "file". Streams the buffer
// (held in memory by multer) through Sharp (resize + WebP) then up to
// Bunny Storage under `uploads/<yyyy>/<mm>/<random>.webp` and returns
// the CDN URL the admin panel then stores on the product.
exports.uploadOne = async (req, res) => {
  if (!isConfigured()) {
    return res
      .status(500)
      .json({ message: 'Bunny Storage is not configured on the server' })
  }
  if (!req.file) {
    return res.status(400).json({ message: 'No file provided (field: "file")' })
  }

  const inputMime = req.file.mimetype || 'application/octet-stream'
  const { buffer, ext, mime } = await processImage(req.file.buffer, inputMime)

  const now = new Date()
  const yyyy = String(now.getUTCFullYear())
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0')
  const id = crypto.randomBytes(12).toString('hex')
  const path = `uploads/${yyyy}/${mm}/${id}.${ext}`

  try {
    const url = await uploadBuffer(path, buffer, mime, {
      // Random hex filename → URL is immutable. Browsers can cache for
      // a year without ever risking a stale image.
      cacheControl: 'public, max-age=31536000, immutable',
    })
    return res.json({
      url,
      path,
      // bytes reflects what actually went to Bunny, not what the admin
      // uploaded — admins can see their phone uploaded a 4 MB file and
      // we stored a 350 KB WebP, confirming the pipeline is working.
      bytes: buffer.length,
      originalBytes: req.file.size,
      format: ext,
    })
  } catch (err) {
    const status = err?.response?.status
    const message = err?.response?.data?.Message || err?.message || 'Upload failed'
    return res.status(status && status >= 400 && status < 600 ? 502 : 502).json({ message })
  }
}
