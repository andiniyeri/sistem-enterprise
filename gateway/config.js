
// config.js
// Semua angka pengaturan ada di satu tempat, dan bisa diubah lewat environment variable.

function number(name, fallback) {
  const raw = process.env[name]

  if (raw === undefined || raw === '') return fallback

  const value = Number(raw)

  return Number.isFinite(value) ? value : fallback
}

export const config = {
  port: number('PORT', 8080),

  // Alamat service. Kuncinya dipakai oleh proxy, breaker, dan pesan error.
  services: {
    product: {
      name: 'product-service',
      url: process.env.PRODUCT_URL ?? 'http://localhost:3000',
    },

    cart: {
      name: 'cart-service',
      url: process.env.CART_URL ?? 'http://localhost:3001',
    },

    review: {
      name: 'review-service',
      url: process.env.REVIEW_URL ?? 'http://localhost:3002',
    },

    order: {
      name: 'order-service',
      url: process.env.ORDER_URL ?? 'http://localhost:3003',
    },
  },

  // Batas diam saat request diteruskan apa adanya oleh proxy (ms).
  proxyTimeoutMs: number('PROXY_TIMEOUT_MS', 3000),

  upstreamTimeoutMs: number('UPSTREAM_TIMEOUT_MS', 3000),
  budgetMs: number('UPSTREAM_BUDGET_MS', 3000),
  retries: number('UPSTREAM_RETRIES', 2),
  retryBaseMs: number('UPSTREAM_RETRY_BASE_MS', 100),
  retryCapMs: number('UPSTREAM_RETRY_CAP_MS', 500),
  breakerThreshold: number('BREAKER_THRESHOLD', 5),
  breakerResetMs: number('BREAKER_RESET_MS', 10_000),
  staleMaxMs: number('STALE_MAX_MS', 30_000),
}
