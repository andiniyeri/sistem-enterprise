import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { after, before, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { getContext, propagationHeaders, requestContext } from '../context.js'
import { UpstreamError } from '../failures.js'
import { createLogger, sanitize } from '../logger.js'
import { createRegistry, quantile, routeLabel, stats } from '../metrics.js'
import { createBreaker, retry } from '../resilience.js'
import { evaluate, windowOf } from '../tools/monitor.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const GATEWAY_DIR = join(__dirname, '..')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Parser sederhana format teks Prometheus untuk verifikasi uji
function parseMetrics(text) {
  const types = {}
  const samples = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('# TYPE ')) {
      const [, , name, type] = line.split(' ')
      types[name] = type
      continue
    }
    if (line.startsWith('#')) continue
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(.+)$/.exec(line)
    if (!match) continue
    const [, name, labelStr, valueStr] = match
    const labels = {}
    if (labelStr) {
      const pairRe = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g
      let pair
      while ((pair = pairRe.exec(labelStr)) !== null) {
        labels[pair[1]] = pair[2].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\')
      }
    }
    samples.push({ name, labels, value: Number(valueStr) })
  }
  return { types, samples }
}

// Helper membuat fake HTTP req/res untuk uji unit middleware requestContext
function fakeReqRes(headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const req = {
    get: (name) => lower[name.toLowerCase()],
  }
  const resHeaders = {}
  const res = {
    set: (name, value) => {
      resHeaders[name.toLowerCase()] = value
    },
    headers: resHeaders,
  }
  return { req, res }
}

// =====================================================================
// 1. logger (6 uji)
// =====================================================================
describe('logger', () => {
  it('menulis satu baris JSON dengan time, level, msg, base, dan field', () => {
    const lines = []
    const log = createLogger({ service: 'uji' }, { level: 'info', write: (l) => lines.push(l) })
    log.info('halo', { path: '/catalog', status: 200 })

    assert.equal(lines.length, 1)
    assert.ok(!lines[0].includes('\n'))
    const entry = JSON.parse(lines[0])
    assert.equal(entry.level, 'info')
    assert.equal(entry.msg, 'halo')
    assert.equal(entry.service, 'uji')
    assert.equal(entry.path, '/catalog')
    assert.equal(entry.status, 200)
    assert.ok(!Number.isNaN(Date.parse(entry.time)))
  })

  it('tidak menulis level di bawah batas LOG_LEVEL', () => {
    const lines = []
    const log = createLogger({}, { level: 'warn', write: (l) => lines.push(l) })
    log.debug('tidak tampil')
    log.info('juga tidak')
    log.warn('tampil warn')
    log.error('tampil error')

    assert.equal(lines.length, 2)
    assert.deepEqual(
      lines.map((l) => JSON.parse(l).level),
      ['warn', 'error'],
    )
  })

  it('menyembunyikan field rahasia tingkat pertama', () => {
    const cleaned = sanitize({
      userId: 1,
      password: 'rahasia',
      Authorization: 'Bearer abc',
      accessToken: 'xyz',
      clientSecret: 's3cr3t',
      cookie: 'sid=1',
      api_key: 'k1',
      'x-api-key': 'k2',
    })
    assert.equal(cleaned.userId, 1)
    for (const key of ['password', 'Authorization', 'accessToken', 'clientSecret', 'cookie', 'api_key', 'x-api-key']) {
      assert.equal(cleaned[key], '[disembunyikan]', `${key} harus disembunyikan`)
    }
  })

  it('mengubah objek Error menjadi objek biasa yang terbaca JSON', () => {
    const lines = []
    const log = createLogger({}, { level: 'error', write: (l) => lines.push(l) })
    const err = new Error('koneksi putus')
    err.code = 'ECONNRESET'
    log.error('gagal', { error: err })

    const entry = JSON.parse(lines[0])
    assert.deepEqual(entry.error, { name: 'Error', message: 'koneksi putus', code: 'ECONNRESET' })
  })

  it('child mewarisi field tetap dan menambah field baru', () => {
    const lines = []
    const parent = createLogger({ service: 'gateway' }, { level: 'info', write: (l) => lines.push(l) })
    const child = parent.child({ module: 'proxy' })
    child.info('meneruskan', { service: 'override' })

    const entry = JSON.parse(lines[0])
    assert.equal(entry.module, 'proxy')
    assert.equal(entry.service, 'override')
  })

  it('menggunakan level info sebagai bawaan jika level tidak dikenal', () => {
    const lines = []
    const log = createLogger({}, { level: 'ngawur', write: (l) => lines.push(l) })
    log.debug('terbuang')
    log.info('masuk')
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).msg, 'masuk')
  })
})

// =====================================================================
// 2. context dan request ID (5 uji)
// =====================================================================
describe('context dan request ID', () => {
  it('menerima X-Request-Id yang valid dan mengembalikannya di response', () => {
    const { req, res } = fakeReqRes({ 'x-request-id': 'pesanan-0042.abc_1' })
    let seen = null
    requestContext(req, res, () => {
      seen = { id: req.id, ctx: getContext(), headers: propagationHeaders() }
    })
    assert.equal(res.headers['x-request-id'], 'pesanan-0042.abc_1')
    assert.equal(seen.id, 'pesanan-0042.abc_1')
    assert.deepEqual(seen.ctx, { requestId: 'pesanan-0042.abc_1' })
    assert.deepEqual(seen.headers, { 'X-Request-Id': 'pesanan-0042.abc_1' })
  })

  it('membuat UUID jika header X-Request-Id tidak ada', () => {
    const { req, res } = fakeReqRes()
    requestContext(req, res, () => {
      assert.match(req.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    })
    assert.equal(res.headers['x-request-id'], req.id)
  })

  it('menolak ID tidak wajar (terlalu pendek, terlalu panjang, karakter aneh)', () => {
    const badIds = ['short', 'a'.repeat(65), 'bad id with space', 'evil\ninjected', 'bad/slash']
    for (const bad of badIds) {
      const { req, res } = fakeReqRes({ 'x-request-id': bad })
      requestContext(req, res, () => {
        assert.notEqual(req.id, bad, `ID tidak valid seharusnya diganti: ${JSON.stringify(bad)}`)
      })
    }
  })

  it('ID tetap terbaca setelah await dan dua request bersamaan tidak tertukar', async () => {
    const run = (id, delay) =>
      new Promise((resolve) => {
        const { req, res } = fakeReqRes({ 'x-request-id': id })
        requestContext(req, res, async () => {
          await sleep(delay)
          resolve({ expected: id, actual: getContext().requestId })
        })
      })

    const results = await Promise.all([run('req-pertama-111', 30), run('req-kedua-22222', 5)])
    for (const r of results) {
      assert.equal(r.actual, r.expected)
    }
  })

  it('propagationHeaders dan getContext kosong di luar request', () => {
    assert.deepEqual(getContext(), {})
    assert.deepEqual(propagationHeaders(), {})
  })
})

// =====================================================================
// 3. metrics (7 uji)
// =====================================================================
describe('metrics', () => {
  it('counter menghitung per kombinasi label tanpa bergantung urutan key', () => {
    const reg = createRegistry()
    const c = reg.counter('req_total', 'Jumlah request')
    c.inc({ method: 'GET', status: 200 })
    c.inc({ status: 200, method: 'GET' }, 2)
    c.inc({ method: 'POST', status: 201 })

    assert.equal(c.entries().length, 2)
    const getEntry = c.entries().find((e) => e.labels.method === 'GET')
    assert.equal(getEntry.value, 3)
  })

  it('gauge mendukung inc, dec, set, dan fungsi collect dinamis', () => {
    const reg = createRegistry()
    const g = reg.gauge('inflight', 'Sedang diproses')
    g.inc()
    g.inc(2)
    g.dec()
    assert.equal(g.entries()[0].value, 2)
    g.set(10)
    assert.equal(g.entries()[0].value, 10)

    let dynamic = 7
    const cg = reg.gauge('dyn', 'Dinamis', () => [{ labels: { svc: 'a' }, value: dynamic }])
    dynamic = 42
    assert.equal(cg.entries()[0].value, 42)
  })

  it('histogram menghasilkan bucket kumulatif valid dengan +Inf sama dengan _count', () => {
    const reg = createRegistry()
    const h = reg.histogram('dur_seconds', 'Lama request', [0.1, 0.5, 1])
    h.observe({ route: '/a' }, 0.05)
    h.observe({ route: '/a' }, 0.3)
    h.observe({ route: '/a' }, 2.0)

    const [entry] = h.entries()
    assert.equal(entry.count, 3)
    assert.equal(Number(entry.sum.toFixed(2)), 2.35)
    assert.deepEqual(entry.buckets, [
      { le: 0.1, count: 1 },
      { le: 0.5, count: 2 },
      { le: 1, count: 2 },
      { le: Infinity, count: 3 },
    ])

    const text = reg.render()
    assert.ok(text.includes('# TYPE dur_seconds histogram'))
    assert.ok(text.includes('dur_seconds_bucket{route="/a",le="+Inf"} 3'))
    assert.ok(text.includes('dur_seconds_count{route="/a"} 3'))
  })

  it('escape karakter khusus pada nilai label di output Prometheus', () => {
    const reg = createRegistry()
    const c = reg.counter('esc_total', 'Uji\nescape')
    c.inc({ msg: 'baris\n"kutip"\\garis' })
    const text = reg.render()
    assert.ok(text.includes('# HELP esc_total Uji\\nescape'))
    assert.ok(text.includes('esc_total{msg="baris\\n\\"kutip\\"\\\\garis"} 1'))
  })

  it('routeLabel menormalisasi ID angka dan menggabung path asing ke other', () => {
    assert.equal(routeLabel('/products/123'), '/products/:id')
    assert.equal(routeLabel('/reviews/product/42'), '/reviews/product/:id')
    assert.equal(routeLabel('/orders/9/pay'), '/orders/:id/pay')
    assert.equal(routeLabel('/catalog'), '/catalog')
    assert.equal(routeLabel('/tidak-dikenal/99'), 'other')
    assert.equal(routeLabel('/acak-xyz123'), 'other')
  })

  it('quantile menghitung interpolasi lurus, +Inf, dan data kosong', () => {
    assert.equal(quantile(0.95, []), null)
    assert.equal(quantile(0.95, [{ le: 0.1, count: 0 }, { le: Infinity, count: 0 }]), null)

    const buckets = [
      { le: 0.05, count: 60 },
      { le: 0.1, count: 85 },
      { le: 0.25, count: 95 },
      { le: 0.5, count: 98 },
      { le: 1, count: 99 },
      { le: 2.5, count: 100 },
      { le: Infinity, count: 100 },
    ]
    assert.ok(Math.abs(quantile(0.95, buckets) - 0.25) < 1e-9)
    // Interpolasi di tengah bucket (0.1..0.25): rank 90 => 0.1 + 0.15 * 5/10 = 0.175
    assert.ok(Math.abs(quantile(0.9, buckets) - 0.175) < 1e-9)

    // Di atas bucket terbesar (+Inf)
    const high = [
      { le: 1, count: 1 },
      { le: 5, count: 2 },
      { le: Infinity, count: 10 },
    ]
    assert.equal(quantile(0.95, high), 5)
  })

  it('stats mengembalikan struktur ringkasan JSON yang lengkap', () => {
    const s = stats()
    assert.equal(typeof s.uptimeSeconds, 'number')
    assert.equal(typeof s.inflight, 'number')
    assert.equal(typeof s.requests.total, 'number')
    assert.equal(typeof s.requests.serverErrors, 'number')
    assert.ok(Array.isArray(s.latency.buckets))
    assert.ok(Array.isArray(s.routes))
    assert.ok(Array.isArray(s.upstreams))
  })
})

// =====================================================================
// 4. hook resilience (5 uji)
// =====================================================================
describe('hook resilience', () => {
  it('onRetry dipanggil dengan attempt, delayMs, dan error saat mengulang', async () => {
    const events = []
    let calls = 0
    const result = await retry(
      async () => {
        if (++calls < 3) throw new UpstreamError('503', { service: 'svc', status: 503, code: 'HTTP' })
        return 'ok'
      },
      {
        retries: 2,
        baseMs: 100,
        capMs: 500,
        random: () => 0.5,
        wait: async () => {},
        onRetry: (ev) => events.push(ev),
      },
    )
    assert.equal(result, 'ok')
    assert.equal(events.length, 2)
    assert.equal(events[0].attempt, 1)
    assert.equal(events[0].delayMs, 50)
    assert.equal(events[0].error.status, 503)
    assert.equal(events[1].attempt, 2)
    assert.equal(events[1].delayMs, 100)
  })

  it('onRetry tidak dipanggil saat tidak retry atau anggaran waktu habis', async () => {
    const events = []
    await assert.rejects(
      retry(
        async () => {
          throw new UpstreamError('gagal', { service: 'svc', status: 503 })
        },
        {
          retries: 3,
          baseMs: 100,
          capMs: 200,
          budgetMs: 50,
          random: () => 0.9,
          wait: async () => {},
          now: () => 0,
          onRetry: (ev) => events.push(ev),
        },
      ),
    )
    assert.equal(events.length, 0)
  })

  it('onStateChange melaporkan closed -> open -> half-open -> closed', () => {
    let time = 0
    const transitions = []
    const breaker = createBreaker({
      name: 'product-service',
      failureThreshold: 2,
      resetMs: 1000,
      now: () => time,
      onStateChange: (ev) => transitions.push(ev),
    })

    breaker.recordFailure()
    breaker.recordFailure()
    time = 1000
    assert.equal(breaker.tryAcquire(), true)
    breaker.recordSuccess()

    assert.deepEqual(transitions, [
      { name: 'product-service', from: 'closed', to: 'open' },
      { name: 'product-service', from: 'open', to: 'half-open' },
      { name: 'product-service', from: 'half-open', to: 'closed' },
    ])
  })

  it('onStateChange tidak dipanggil jika state tidak berubah (closed -> closed)', () => {
    const transitions = []
    const breaker = createBreaker({
      name: 'review-service',
      onStateChange: (ev) => transitions.push(ev),
    })
    breaker.recordSuccess()
    breaker.recordSuccess()
    assert.equal(transitions.length, 0)
  })

  it('snapshot di dalam onStateChange sudah mencerminkan keadaan baru', () => {
    let seenState = null
    const breaker = createBreaker({
      name: 'cart-service',
      failureThreshold: 1,
      onStateChange: () => {
        seenState = breaker.snapshot().state
      },
    })
    breaker.recordFailure()
    assert.equal(seenState, 'open')
  })
})

// =====================================================================
// 5. monitor (7 uji)
// =====================================================================
describe('monitor', () => {
  const LIMITS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
  const slow = (count, value) => new Array(count).fill(value)
  function statsOf(samples, serverErrors = 0) {
    const counts = new Array(LIMITS.length + 1).fill(0)
    for (const v of samples) {
      const idx = LIMITS.findIndex((limit) => v <= limit)
      counts[idx === -1 ? LIMITS.length : idx]++
    }
    let running = 0
    const buckets = [...LIMITS, '+Inf'].map((le, i) => ({ le, count: (running += counts[i]) }))
    return {
      requests: { total: samples.length, serverErrors },
      latency: { buckets },
    }
  }

  it('tanpa pembacaan sebelumnya, memakai angka sejak awal dan perSecond null', () => {
    const current = statsOf(slow(20, 0.04), 2)
    const w = windowOf(null, current, 0)
    assert.equal(w.requests, 20)
    assert.equal(w.serverErrors, 2)
    assert.equal(w.perSecond, null)
    assert.equal(w.errorRate, 0.1)
    assert.ok(w.p95Ms > 0)
  })

  it('dengan pembacaan sebelumnya, hanya menghitung selisihnya', () => {
    const before = statsOf(slow(100, 0.03), 0)
    const after = statsOf([...slow(100, 0.03), ...slow(10, 0.8)], 4)
    const w = windowOf(before, after, 5)
    assert.equal(w.requests, 10)
    assert.equal(w.serverErrors, 4)
    assert.equal(w.perSecond, 2)
    assert.ok(w.p95Ms > 500, `p95 ${w.p95Ms}`) // 100 request cepat tidak menutupi 10 yang lambat
  })

  it('mendeteksi restart saat total request mengecil', () => {
    const before = statsOf(slow(50, 0.05), 10)
    const after = statsOf(slow(5, 0.02), 0)
    const w = windowOf(before, after, 3)
    assert.equal(w.requests, 5)
    assert.equal(w.serverErrors, 0)
    assert.equal(w.perSecond, null)
  })

  it('evaluate tidak memberi peringatan saat semua sehat', () => {
    const warnings = evaluate({
      gateway: { up: true, circuits: [{ name: 'product-service', state: 'closed' }] },
      services: [{ name: 'product-service', up: true }],
      window: { requests: 20, errorRate: 0.01, p95Ms: 120 },
    })
    assert.deepEqual(warnings, [])
  })

  it('evaluate memperingatkan jika gateway tidak bisa dihubungi', () => {
    const warnings = evaluate({
      gateway: { up: false, circuits: [] },
      services: [{ name: 'product-service', up: true }],
      window: { requests: 0, errorRate: 0, p95Ms: null },
    })
    assert.equal(warnings.length, 1)
    assert.ok(warnings[0].includes('gateway'))
  })

  it('evaluate selalu memperingatkan service down dan breaker terbuka walau request sedikit', () => {
    const warnings = evaluate({
      gateway: { up: true, circuits: [{ name: 'review-service', state: 'open' }] },
      services: [{ name: 'review-service', up: false }],
      window: { requests: 2, errorRate: 0.5, p95Ms: 50 },
    })
    assert.ok(warnings.some((w) => w.includes('review-service tidak menjawab /health')))
    assert.ok(warnings.some((w) => w.includes('circuit breaker review-service sedang open')))
    // 50% dari hanya 2 request tidak memicu batas errorRate (minRequests = 10)
    assert.ok(!warnings.some((w) => w.includes('berakhir 5xx')))
  })

  it('evaluate memperingatkan errorRate > 5% dan p95 > 1000 ms', () => {
    const warnings = evaluate({
      gateway: { up: true, circuits: [] },
      services: [],
      window: { requests: 20, errorRate: 0.25, p95Ms: 1500 },
    })
    assert.ok(warnings.some((w) => w.includes('25.0% request berakhir 5xx')))
    assert.ok(warnings.some((w) => w.includes('p95 1500 ms')))
  })
})

// =====================================================================
// 6. gateway sungguhan (14 uji)
// =====================================================================
describe('gateway sungguhan', () => {
  let child
  let gatewayUrl
  let services = {}
  let logs = []
  let rawOutput = ''
  const tokens = {}

  function createFakeService(name) {
    const state = {
      seen: [],
      mode: 'ok',
      failRemaining: 0,
      delayMs: 0,
      status: 503,
      handler: null,
    }
    const server = http.createServer(async (req, res) => {
      if (req.url === '/health') {
        res.writeHead(state.mode === 'healthFail' ? 503 : 200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ status: state.mode === 'healthFail' ? 'fail' : 'ok', service: name }))
      }
      state.seen.push({ url: req.url, requestId: req.headers['x-request-id'] })

      if (state.mode === 'fail') {
        res.writeHead(state.status, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ message: 'gagal' }))
      }
      if (state.mode === 'failFirst' && state.failRemaining > 0) {
        state.failRemaining--
        res.writeHead(state.status, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ message: 'gagal sementara' }))
      }
      if (state.mode === 'slow') {
        await sleep(state.delayMs)
      }
      if (state.handler) return state.handler(req, res)

      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (name === 'product' && req.url === '/products') {
        return res.end(JSON.stringify({ message: 'Berhasil', data: [{ id: 1, name: 'Kopi' }] }))
      }
      if (name === 'product') {
        return res.end(JSON.stringify({ message: 'Berhasil', data: { id: 1, name: 'Kopi' } }))
      }
      if (name === 'review') {
        return res.end(JSON.stringify({ message: 'Berhasil', data: { summary: { average_rating: 5, total_reviews: 1 }, reviews: [] } }))
      }
      return res.end(JSON.stringify({ message: 'Berhasil', data: {} }))
    })
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve({
          ...state,
          server,
          port: server.address().port,
          reset() {
            state.seen.length = 0
            state.mode = 'ok'
            state.failRemaining = 0
            state.delayMs = 0
            state.status = 503
          },
          setMode(mode, opts = {}) {
            state.mode = mode
            Object.assign(state, opts)
          },
          close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))),
        })
      })
    })
  }

  async function freePort() {
    return new Promise((resolve) => {
      const s = http.createServer().listen(0, '127.0.0.1', () => {
        const port = s.address().port
        s.close(() => resolve(port))
      })
    })
  }

  async function login(username, password = 'rahasia123') {
    const res = await fetch(`${gatewayUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    if (!res.ok) return undefined
    const body = await res.json()
    return body.data.token
  }

  async function get(path, { id, as } = {}) {
    const headers = {}
    if (id) headers['X-Request-Id'] = id
    if (as) headers.Authorization = `Bearer ${tokens[as]}`
    const res = await fetch(`${gatewayUrl}${path}`, { headers })
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: res.status, headers: res.headers, text, json }
  }

  async function logsOf(requestId) {
    await sleep(60)
    return logs.filter((entry) => entry.requestId === requestId)
  }

  async function waitForBreakerClosed(serviceName, timeoutMs = 2000) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const res = await get('/health/circuits', { as: 'admin' })
      const circuit = res.json?.data?.find((c) => c.name === serviceName)
      if (circuit?.state === 'closed') return
      await sleep(80)
    }
  }

  before(async () => {
    services.product = await createFakeService('product')
    services.review = await createFakeService('review')
    services.cart = await createFakeService('cart')
    services.order = await createFakeService('order')
    const port = await freePort()
    gatewayUrl = `http://127.0.0.1:${port}`

    const env = {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'rahasia-khusus-untuk-pengujian-saja-1234567890',
      PRODUCT_URL: `http://127.0.0.1:${services.product.port}`,
      REVIEW_URL: `http://127.0.0.1:${services.review.port}`,
      CART_URL: `http://127.0.0.1:${services.cart.port}`,
      ORDER_URL: `http://127.0.0.1:${services.order.port}`,
      UPSTREAM_TIMEOUT_MS: '300',
      RETRY_BASE_MS: '20',
      RETRY_CAP_MS: '100',
      BREAKER_THRESHOLD: '3',
      BREAKER_RESET_MS: '600',
      LOG_LEVEL: 'debug',
      LOGIN_LIMIT: '100',
    }

    child = spawn(process.execPath, ['index.js'], { cwd: GATEWAY_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let buffer = ''
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString()
      rawOutput += text
      buffer += text
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          logs.push(JSON.parse(line))
        } catch {}
      }
    })
    child.stderr.on('data', (chunk) => {
      rawOutput += chunk.toString()
    })

    // Tunggu sampai gateway siap menerima koneksi
    const started = Date.now()
    while (Date.now() - started < 5000) {
      if (logs.some((e) => e.msg?.includes('Gateway di '))) break
      await sleep(50)
    }
    assert.ok(logs.some((e) => e.msg?.includes('Gateway di ')), 'Gateway gagal menyala')

    tokens.budi = await login('budi')
    tokens.admin = await login('admin')
  })

  beforeEach(() => {
    for (const svc of Object.values(services)) svc.reset()
  })

  after(async () => {
    if (child && !child.killed) child.kill()
    await Promise.all(Object.values(services).map((svc) => svc.close()))
  })

  it('ID dari client dikembalikan, dicatat di log, dan sampai ke service lewat proxy', async () => {
    const res = await get('/products/1', { id: 'uji-proxy-0001' })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-request-id'), 'uji-proxy-0001')
    assert.deepEqual(services.product.seen, [{ url: '/products/1', requestId: 'uji-proxy-0001' }])

    const entries = await logsOf('uji-proxy-0001')
    const access = entries.find((entry) => entry.msg === 'request selesai')
    assert.equal(access.path, '/products/1')
    assert.equal(access.status, 200)
    assert.equal(access.service, 'gateway')
    assert.equal(typeof access.ms, 'number')
  })

  it('tanpa X-Request-Id, gateway membuat UUID dan meneruskannya ke service', async () => {
    const res = await get('/products/1')
    const id = res.headers.get('x-request-id')
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    assert.equal(services.product.seen[0].requestId, id)
  })

  it('ID tidak valid dari client diganti UUID', async () => {
    const res = await get('/products/1', { id: 'pendek' })
    const id = res.headers.get('x-request-id')
    assert.notEqual(id, 'pendek')
    assert.match(id, /^[0-9a-f-]{36}$/i)
    assert.equal(services.product.seen[0].requestId, id)
  })

  it('/catalog meneruskan ID yang sama ke product-service dan review-service', async () => {
    const res = await get('/catalog', { id: 'uji-catalog-0001' })
    assert.equal(res.status, 200)
    assert.equal(services.product.seen[0].requestId, 'uji-catalog-0001')
    assert.equal(services.review.seen[0].requestId, 'uji-catalog-0001')
  })

  it('konteks requestId tetap terbawa setelah middleware express.json()', async () => {
    const res = await fetch(`${gatewayUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'uji-json-body-01' },
      body: JSON.stringify({ username: 'budi', password: 'password-salah' }),
    })
    assert.equal(res.status, 401)
    const entries = await logsOf('uji-json-body-01')
    assert.ok(entries.some((e) => e.msg === 'login gagal'))
    assert.ok(entries.some((e) => e.msg === 'request selesai' && e.status === 401))
  })

  it('log tidak memuat password maupun token', async () => {
    const wrong = await login('budi', 'password-yang-salah-123')
    assert.equal(wrong, undefined)
    const token = await login('budi')
    await get('/auth/me', { as: 'budi' })
    await sleep(60)

    assert.ok(logs.some((entry) => entry.msg === 'login gagal'))
    assert.ok(logs.some((entry) => entry.msg === 'login berhasil' && entry.userId === 1))
    assert.ok(!rawOutput.includes('rahasia123'))
    assert.ok(!rawOutput.includes('password-yang-salah-123'))
    assert.ok(!rawOutput.includes(token))
  })

  it('retry tercatat di log dan di counter metrics saat kegagalan sementara', async () => {
    services.product.setMode('failFirst', { failRemaining: 2, status: 503 })
    const res = await get('/catalog', { id: 'uji-retry-0001' })
    assert.equal(res.status, 200)

    const entries = await logsOf('uji-retry-0001')
    const retries = entries.filter((e) => e.msg === 'mengulang panggilan ke service')
    assert.equal(retries.length, 2)
    assert.equal(retries[0].attempt, 1)
    assert.equal(retries[1].attempt, 2)

    const parsed = parseMetrics((await get('/metrics', { as: 'admin' })).text)
    const retrySample = parsed.samples.find(
      (s) => s.name === 'gateway_upstream_retries_total' && s.labels.upstream === 'product-service',
    )
    assert.ok(retrySample.value >= 2)
  })

  it('fallback tanpa rating tercatat saat review-service lambat dan breaker terbuka', async () => {
    services.review.setMode('slow', { delayMs: 800 })
    const res = await get('/catalog', { id: 'uji-degraded-001' })
    assert.equal(res.status, 200)
    assert.deepEqual(res.json.meta.degraded, ['review-service'])

    const entries = await logsOf('uji-degraded-001')
    assert.ok(entries.some((e) => e.msg === 'katalog dikirim tanpa rating' && e.level === 'warn'))
    assert.ok(entries.some((e) => e.msg === 'circuit breaker berpindah keadaan' && e.to === 'open'))

    // Pulihkan review-service dan tunggu breaker kembali closed
    services.review.reset()
    await sleep(700)
    await get('/catalog', { id: 'uji-recover-0001' })
    await waitForBreakerClosed('review-service')
  })

  it('fallback daftar produk cadangan tercatat saat product-service gagal', async () => {
    // Pastikan cache terisi dulu
    assert.equal((await get('/catalog', { id: 'uji-seed-cache-1' })).status, 200)

    services.product.setMode('fail', { status: 500 })
    const res = await get('/catalog', { id: 'uji-stale-0001' })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-cache'), 'stale')
    assert.equal(res.json.meta.stale, true)

    const entries = await logsOf('uji-stale-0001')
    assert.ok(entries.some((e) => e.msg === 'product-service gagal, memakai daftar produk cadangan' && e.level === 'warn'))
  })

  it('proxy mencatat penolakan ketika circuit breaker terbuka', async () => {
    services.product.setMode('fail', { status: 500 })
    for (let i = 0; i < 3; i++) await get('/products/1', { id: `uji-open-brk-00${i}` })
    const rejected = await get('/products/1', { id: 'uji-rejected-001' })
    assert.equal(rejected.status, 503)

    const entries = await logsOf('uji-rejected-001')
    assert.ok(entries.some((e) => e.msg === 'request ditolak circuit breaker' && e.upstream === 'product-service'))

    const parsed = parseMetrics((await get('/metrics', { as: 'admin' })).text)
    const rejSample = parsed.samples.find(
      (s) =>
        s.name === 'gateway_upstream_requests_total' &&
        s.labels.upstream === 'product-service' &&
        s.labels.outcome === 'rejected',
    )
    assert.ok(rejSample && rejSample.value >= 1)

    // Pulihkan product-service dan tunggu breaker kembali closed
    services.product.reset()
    await sleep(700)
    await get('/products/1', { id: 'uji-prod-rec-001' })
    await waitForBreakerClosed('product-service')
  })

  it('/metrics khusus admin dan mengembalikan format teks Prometheus', async () => {
    assert.equal((await get('/metrics')).status, 401)
    assert.equal((await get('/metrics', { as: 'budi' })).status, 403)
    const res = await get('/metrics', { as: 'admin' })
    assert.equal(res.status, 200)
    assert.ok(res.headers.get('content-type').includes('text/plain'))
    const parsed = parseMetrics(res.text)
    assert.equal(parsed.types.gateway_http_requests_total, 'counter')
    assert.equal(parsed.types.gateway_http_request_duration_seconds, 'histogram')
    assert.equal(parsed.types.gateway_http_requests_in_flight, 'gauge')
    assert.equal(parsed.types.gateway_breaker_state, 'gauge')
  })

  it('path karangan tidak menambah deret baru di metrics', async () => {
    for (let i = 0; i < 25; i++) await get(`/acak-${i}-${Math.random()}`)
    await sleep(60)
    const parsed = parseMetrics((await get('/metrics', { as: 'admin' })).text)
    const routes = new Set(parsed.samples.filter((s) => s.labels.route).map((s) => s.labels.route))
    assert.ok(routes.has('other'))
    assert.ok([...routes].every((route) => !route.includes('acak')))
    const other = parsed.samples.find(
      (s) => s.name === 'gateway_http_requests_total' && s.labels.route === 'other' && s.labels.status === '404',
    )
    assert.ok(other.value >= 25)
  })

  it('/health/stats khusus admin dan mengembalikan ringkasan JSON valid', async () => {
    assert.equal((await get('/health/stats')).status, 401)
    assert.equal((await get('/health/stats', { as: 'budi' })).status, 403)
    const res = await get('/health/stats', { as: 'admin' })
    assert.equal(res.status, 200)
    assert.equal(typeof res.json.data.requests.total, 'number')
    assert.ok(Array.isArray(res.json.data.latency.buckets))
    assert.equal(res.json.data.latency.buckets.at(-1).le, '+Inf')
  })

  it('tools/monitor.js --once keluar dengan kode 0 saat semua sehat', async () => {
    const exit = await new Promise((resolve) => {
      const m = spawn(process.execPath, ['tools/monitor.js', '--once', '--interval', '150'], {
        cwd: GATEWAY_DIR,
        env: {
          ...process.env,
          GATEWAY_URL: gatewayUrl,
          PRODUCT_URL: `http://127.0.0.1:${services.product.port}`,
          REVIEW_URL: `http://127.0.0.1:${services.review.port}`,
          CART_URL: `http://127.0.0.1:${services.cart.port}`,
          ORDER_URL: `http://127.0.0.1:${services.order.port}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      m.stdout.on('data', (c) => (output += c.toString()))
      m.stderr.on('data', (c) => (output += c.toString()))
      m.on('close', (code) => resolve({ code, output }))
    })
    assert.equal(exit.code, 0, exit.output)
    assert.ok(exit.output.includes('Tidak ada peringatan.'))
  })
})
