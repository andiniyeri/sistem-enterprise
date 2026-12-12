import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const gatewayRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)

const serviceProcesses = []
let productChaosUrl
let reviewChaosUrl

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function allocatePorts(count) {
  const servers = []

  try {
    for (let index = 0; index < count; index += 1) {
      const server = createServer()
      servers.push(server)
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
    }

    return servers.map((server) => server.address().port)
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolve) => {
            if (!server.listening) return resolve()
            server.close(resolve)
          }),
      ),
    )
  }
}

function startNode(args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: gatewayRoot,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  child.output = ''
  child.stdout.on('data', (chunk) => {
    child.output += chunk.toString()
  })
  child.stderr.on('data', (chunk) => {
    child.output += chunk.toString()
  })
  child.on('error', (error) => {
    child.output += error.message
  })

  return child
}

async function stopNode(child) {
  if (!child || child.exitCode !== null) return

  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill()

  const stopped = await Promise.race([
    exited.then(() => true),
    delay(1500).then(() => false),
  ])

  if (!stopped) {
    child.kill()
    await Promise.race([exited, delay(1000)])
  }
}

async function waitForStatus(url, expectedStatuses, child) {
  const deadline = Date.now() + 5000
  let lastError = 'no response'

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Child process exited early:\n${child.output}`)
    }

    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(250),
      })
      await response.arrayBuffer()

      if (expectedStatuses.includes(response.status)) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error.message
    }

    await delay(25)
  }

  throw new Error(`Timed out waiting for ${url}: ${lastError}\n${child.output}`)
}

async function setChaosMode(url, settings) {
  const response = await fetch(`${url}/__chaos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  })

  assert.equal(response.status, 200)
  return response.json()
}

async function readChaosState(url) {
  const response = await fetch(`${url}/__chaos`)
  assert.equal(response.status, 200)
  return response.json()
}

async function readJson(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(4000),
  })
  return { response, body: await response.json() }
}

async function startGateway(t) {
  const [port] = await allocatePorts(1)
  const child = startNode(['index.js'], {
    JWT_SECRET: 'scenario-test-secret',
    PORT: String(port),
    PRODUCT_URL: `${productChaosUrl}`,
    REVIEW_URL: `${reviewChaosUrl}`,
    PROXY_TIMEOUT_MS: '500',
    UPSTREAM_TIMEOUT_MS: '500',
    UPSTREAM_BUDGET_MS: '500',
    UPSTREAM_RETRIES: '0',
    UPSTREAM_RETRY_BASE_MS: '10',
    UPSTREAM_RETRY_CAP_MS: '50',
    BREAKER_THRESHOLD: '2',
    BREAKER_RESET_MS: '700',
    STALE_MAX_MS: '5000',
  })

  t.after(() => stopNode(child))

  const baseUrl = `http://127.0.0.1:${port}`
  await waitForStatus(`${baseUrl}/auth/me`, [401], child)
  return baseUrl
}

before(async () => {
  const [productPort, reviewPort, productProxyPort, reviewProxyPort] =
    await allocatePorts(4)

  const stubs = startNode(['tools/stubs.js'], {
    PRODUCT_PORT: String(productPort),
    REVIEW_PORT: String(reviewPort),
  })
  serviceProcesses.push(stubs)
  await waitForStatus(
    `http://127.0.0.1:${productPort}/products`,
    [200],
    stubs,
  )

  const productProxy = startNode(
    [
      'tools/chaos.js',
      '--target',
      `http://127.0.0.1:${productPort}`,
      '--port',
      String(productProxyPort),
    ],
  )
  serviceProcesses.push(productProxy)
  productChaosUrl = `http://127.0.0.1:${productProxyPort}`
  await waitForStatus(`${productChaosUrl}/__chaos`, [200], productProxy)

  const reviewProxy = startNode(
    [
      'tools/chaos.js',
      '--target',
      `http://127.0.0.1:${reviewPort}`,
      '--port',
      String(reviewProxyPort),
    ],
  )
  serviceProcesses.push(reviewProxy)
  reviewChaosUrl = `http://127.0.0.1:${reviewProxyPort}`
  await waitForStatus(`${reviewChaosUrl}/__chaos`, [200], reviewProxy)
})

after(async () => {
  await Promise.all([...serviceProcesses].reverse().map(stopNode))
})

test(
  'proxy breaker opens after failures and closes after a successful half-open probe',
  { timeout: 10_000 },
  async (t) => {
    await setChaosMode(productChaosUrl, { mode: 'fail', status: 503 })
    const gatewayUrl = await startGateway(t)

    for (let index = 0; index < 2; index += 1) {
      const { response, body } = await readJson(
        `${gatewayUrl}/products/1`,
      )
      assert.equal(response.status, 503)
      assert.equal(body.message, 'Kegagalan buatan dari chaos')
    }

    const blocked = await readJson(`${gatewayUrl}/products/1`)
    assert.equal(blocked.response.status, 503)
    assert.equal(
      blocked.body.message,
      'product-service sedang tidak tersedia, coba lagi sebentar lagi',
    )
    assert.equal(blocked.response.headers.get('retry-after'), '1')
    assert.equal((await readChaosState(productChaosUrl)).hits, 2)

    await setChaosMode(productChaosUrl, { mode: 'ok' })
    await delay(750)

    const probe = await readJson(`${gatewayUrl}/products/1`)
    assert.equal(probe.response.status, 200)

    const recovered = await readJson(`${gatewayUrl}/products/1`)
    assert.equal(recovered.response.status, 200)
  },
)

test(
  'catalog keeps products and marks ratings degraded when reviews time out',
  { timeout: 10_000 },
  async (t) => {
    await setChaosMode(productChaosUrl, { mode: 'ok' })
    await setChaosMode(reviewChaosUrl, {
      mode: 'slow',
      delayMs: 1000,
    })
    const gatewayUrl = await startGateway(t)
    const started = Date.now()

    const { response, body } = await readJson(`${gatewayUrl}/catalog`)

    assert.equal(response.status, 200)
    assert.ok(Date.now() - started < 1500)
    assert.equal(body.data.length, 3)
    assert.ok(body.data.every((product) => product.rating === null))
    assert.deepEqual(body.meta.degraded, ['review-service'])
    assert.equal(body.meta.stale, false)
  },
)

test(
  'catalog serves its cached product list when product service fails',
  { timeout: 10_000 },
  async (t) => {
    await setChaosMode(productChaosUrl, { mode: 'ok' })
    await setChaosMode(reviewChaosUrl, { mode: 'ok' })
    const gatewayUrl = await startGateway(t)

    const initial = await readJson(`${gatewayUrl}/catalog`)
    assert.equal(initial.response.status, 200)
    assert.equal(initial.body.meta.stale, false)
    assert.equal(initial.body.data.length, 3)

    await setChaosMode(productChaosUrl, {
      mode: 'fail',
      status: 503,
    })
    const stale = await readJson(`${gatewayUrl}/catalog`)

    assert.equal(stale.response.status, 200)
    assert.equal(stale.response.headers.get('x-cache'), 'stale')
    assert.equal(stale.body.meta.stale, true)
    assert.equal(stale.body.data.length, 3)
    assert.ok(stale.body.data.every((product) => product.rating))
  },
)