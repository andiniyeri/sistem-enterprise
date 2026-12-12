import assert from 'node:assert/strict'
import test from 'node:test'

import { CircuitOpenError } from '../failures.js'
import { backoffDelay, createBreaker, retry } from '../resilience.js'

test('backoffDelay applies full jitter and caps exponential growth', () => {
  const options = { baseMs: 100, capMs: 500 }

  assert.equal(backoffDelay(0, options, () => 0), 0)
  assert.equal(backoffDelay(0, options, () => 0.5), 50)
  assert.equal(backoffDelay(2, options, () => 0.5), 200)
  assert.equal(backoffDelay(5, options, () => 0.999), 499)
})

test('retry passes attempt and remaining budget and returns on success', async () => {
  let time = 1000
  const attempts = []
  const waits = []

  const result = await retry(
    async ({ attempt, remainingMs }) => {
      attempts.push({ attempt, remainingMs })
      if (attempt === 0) throw new Error('temporary failure')
      return 'ok'
    },
    {
      retries: 2,
      baseMs: 100,
      capMs: 500,
      budgetMs: 100,
      shouldRetry: () => true,
      random: () => 0.5,
      wait: async (ms) => {
        waits.push(ms)
        time += ms
      },
      now: () => time,
    },
  )

  assert.equal(result, 'ok')
  assert.deepEqual(attempts, [
    { attempt: 0, remainingMs: 100 },
    { attempt: 1, remainingMs: 50 },
  ])
  assert.deepEqual(waits, [50])
})

test('retry stops when waiting would consume the remaining budget', async () => {
  const failure = Object.assign(new Error('wait would exhaust budget'), {
    retryAfterMs: 100,
  })
  let calls = 0
  let waits = 0

  await assert.rejects(
    retry(
      async () => {
        calls += 1
        throw failure
      },
      {
        retries: 3,
        baseMs: 10,
        capMs: 20,
        budgetMs: 100,
        shouldRetry: () => true,
        random: () => 0.5,
        wait: async () => {
          waits += 1
        },
        now: () => 0,
      },
    ),
    (error) => error === failure,
  )

  assert.equal(calls, 1)
  assert.equal(waits, 0)
})

test('retry does not exceed the configured retry count', async () => {
  let calls = 0
  const failure = new Error('permanent failure')

  await assert.rejects(
    retry(
      async () => {
        calls += 1
        throw failure
      },
      {
        retries: 1,
        baseMs: 10,
        capMs: 20,
        shouldRetry: () => true,
        random: () => 0,
        wait: async () => {},
        now: () => 0,
      },
    ),
    (error) => error === failure,
  )

  assert.equal(calls, 2)
})

test('breaker opens after its failure threshold and rejects calls while open', async () => {
  let time = 1000
  const breaker = createBreaker({
    name: 'review-service',
    failureThreshold: 2,
    resetMs: 500,
    now: () => time,
  })
  const failure = new Error('service failed')

  await assert.rejects(
    breaker.execute(async () => {
      throw failure
    }),
    (error) => error === failure,
  )
  assert.equal(breaker.snapshot().state, 'closed')
  assert.equal(breaker.snapshot().failures, 1)

  await assert.rejects(
    breaker.execute(async () => {
      throw failure
    }),
    (error) => error === failure,
  )
  assert.deepEqual(breaker.snapshot(), {
    name: 'review-service',
    state: 'open',
    failures: 2,
    retryAfterMs: 500,
  })

  let called = false
  await assert.rejects(
    breaker.execute(async () => {
      called = true
    }),
    (error) =>
      error instanceof CircuitOpenError &&
      error.service === 'review-service' &&
      error.retryAfterMs === 500,
  )
  assert.equal(called, false)

  time += 200
  assert.equal(breaker.snapshot().retryAfterMs, 300)
})

test('breaker permits one half-open probe and closes after success', async () => {
  let time = 0
  const breaker = createBreaker({
    name: 'product-service',
    failureThreshold: 1,
    resetMs: 100,
    now: () => time,
  })
  breaker.recordFailure()
  time = 100

  let resolveProbe
  const probe = breaker.execute(
    () =>
      new Promise((resolve) => {
        resolveProbe = resolve
      }),
  )

  assert.equal(breaker.snapshot().state, 'half-open')
  await assert.rejects(
    breaker.execute(async () => 'should not run'),
    (error) =>
      error instanceof CircuitOpenError && error.retryAfterMs === 0,
  )

  resolveProbe('healthy')
  assert.equal(await probe, 'healthy')
  assert.deepEqual(breaker.snapshot(), {
    name: 'product-service',
    state: 'closed',
    failures: 0,
    retryAfterMs: 0,
  })
})

test('breaker reopens when its half-open probe fails', async () => {
  let time = 0
  const breaker = createBreaker({
    name: 'review-service',
    failureThreshold: 1,
    resetMs: 100,
    now: () => time,
  })
  const failure = new Error('probe failed')

  breaker.recordFailure()
  time = 100

  await assert.rejects(
    breaker.execute(async () => {
      throw failure
    }),
    (error) => error === failure,
  )

  assert.deepEqual(breaker.snapshot(), {
    name: 'review-service',
    state: 'open',
    failures: 1,
    retryAfterMs: 100,
  })
})