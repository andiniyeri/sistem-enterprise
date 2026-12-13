
import cors from 'cors'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import { fixRequestBody } from 'http-proxy-middleware'
import { authenticate, login, rejectUnauthenticated } from './auth.js'
import { catalog } from './catalog.js'
import { config } from './config.js'
import { sendFailure } from './failures.js'
import { authorize } from './policy.js'
import { serviceProxy } from './proxy.js'
import { upstreams } from './upstream.js'

// Membuat aplikasi Express.
const app = express()

app.use(cors())

// Login dan profil ditangani langsung oleh Gateway,
// bukan diteruskan ke microservice.

// Membatasi percobaan login.
const loginLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.LOGIN_LIMIT ?? 10),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    message: 'Terlalu banyak percobaan login, coba lagi nanti',
  },
})

// Endpoint login.
app.post(
  '/auth/login',
  loginLimiter,
  express.json(),
  login
)

// Endpoint untuk mengambil profil pengguna.
app.get('/auth/me', authenticate, (req, res) => {
  if (!req.user) {
    return rejectUnauthenticated(req, res)
  }

  res.json({
    message: 'Berhasil mengambil profil',
    data: req.user,
  })
})

// Semua request lainnya:
// 1. Membaca dan memverifikasi token.
// 2. Memeriksa aturan akses.
app.use(authenticate)
app.use(authorize)
app.get('/health/circuits', (req, res) => {
  res.json({ message: 'Berhasil', data: Object.values(upstreams).map((upstream) => upstream.breaker.snapshot()) })
})
app.use(catalog)

// Meneruskan identitas pengguna ke microservice.
function forwardIdentity(proxyReq, req) {
  // Menghapus header identitas dari client.
  proxyReq.removeHeader('authorization')
  proxyReq.removeHeader('x-user-id')
  proxyReq.removeHeader('x-user-role')

  // Mengisi header berdasarkan identitas
  // yang sudah diverifikasi oleh Gateway.
  if (req.user) {
    proxyReq.setHeader(
      'X-User-Id',
      String(req.user.id)
    )

    proxyReq.setHeader(
      'X-User-Role',
      req.user.role
    )
  }

  // Mengirim ulang body jika sudah dibaca Gateway.
  fixRequestBody(proxyReq, req)
}

// Daftar alamat microservice.
const routes = {
  '/products': 'product',
  '/carts': 'cart',
  '/reviews': 'review',
  '/orders': 'order',
}

// Menghubungkan Gateway dengan masing-masing microservice.
for (const [path, service] of Object.entries(routes)) {
  app.use(serviceProxy({ path, service, forwardIdentity }))
}

// Menangani error pada Gateway.
app.use((error, req, res, next) => {
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({
      message: 'Body request harus berupa JSON yang valid',
    })
  }
  if (sendFailure(res, error)) return
  console.error(error)
  res.status(500).json({ message: 'Terjadi kesalahan di gateway' })
})

// Menjalankan API Gateway.
app.listen(config.port, (error) => {
  if (error) {
    console.error('Gagal menjalankan gateway: $(error.message)')
    process.exit(1)
  }
  console.log('Gateway berjalan di http://localhost:${config.port}')
})
