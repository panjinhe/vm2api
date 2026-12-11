import crypto from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { authorizePanelRoute, canViewPage, normalizePanelRole, viewsForRole } from '../../src/lib/admin/panel-acl.mjs'
import {
  boundKeyIds,
  createGeminiViewerHandler,
  maskEmail,
  normalizeBindings,
  projectAccount,
  projectLogRow,
  sanitizeViewerPayload,
} from '../../src/lib/admin/gemini-viewer.mjs'

const RAW_ENV = {
  id: 'gemini-aaa',
  slot_code: 'g-17',
  email: 'katafuku0314@gmail.com',
  proxy_id: 'px-secret',
  owner_user_id: 'owner-1',
  supplier: { supplier_id: 's1', supplier_name: 'supplier@gmail.com' },
  supplier_name: 'supplier@gmail.com',
  status: 'ready',
  unavailable_reasons: [],
  restrict_reasons: ['cooldown'],
  weight: 10,
  schedule_level: 10,
  computer_profile: {
    egress: {
      bound_ip: '63.88.220.2',
      geo: { country: 'United States', iso3166: 'US' },
    },
    device: { machine_id: 'm1', mac_address: '10:78' },
    account: { oauth_client_id: 'cid' },
  },
  account: {
    plan: 'Google AI Pro',
    email: 'katafuku0314@gmail.com',
    project_id: 'p1',
    quotas: { x: 1 },
  },
  quota_status: {
    state: 'available',
    model_count: 2,
    available_count: 1,
    exhausted_models: ['m2'],
    reset_at: null,
  },
  created_at: '2026-12-08T05:24:14+00:00',
  lifetime_usage: { requests: 583, cost: 12 },
  credential_lifecycle: { credential_key: 'secret' },
}

test('viewer role opens the stock VM and logs pages read-only', () => {
  assert.equal(normalizePanelRole('gemini_viewer'), 'gemini_viewer')
  assert.deepEqual(viewsForRole('gemini_viewer'), ['vm', 'logs'])
  assert.equal(canViewPage('gemini_viewer', 'statistics'), false)
  assert.equal(canViewPage('gemini_viewer', 'vm'), true)
  assert.equal(canViewPage('admin', 'gemini-audit'), true)

  const ok = (m, p, r = 'gemini_viewer') => authorizePanelRoute(m, p, r).ok
  for (const p of [
    '/api/panel/gv/accounts',
    '/api/panel/gv/logs',
    '/api/panel/gv/live',
    '/api/panel/vms',
    '/api/panel/gemini',
    '/api/panel/pool/stream',
    '/api/panel/usage-logs',
    '/api/panel/usage-logs/summary',
    '/api/panel/usage-logs/filter-options',
    '/api/panel/usage-logs/active-sessions',
    '/api/panel/usage-logs/overview',
    '/api/panel/request-logs/stats',
    '/api/panel/request-logs/abc',
    '/api/panel/request-logs/abc/attempts',
    '/api/panel/onboarding',
  ]) {
    assert.equal(ok('GET', p), true, p)
  }
  for (const p of [
    '/api/panel/request-logs/export',
    '/api/panel/request-logs',
    '/api/panel/vms/vm-a-1',
    '/api/panel/vms/vm-a-1/health',
    '/api/panel/gemini/environments/x/stats',
    '/api/panel/proxies',
    '/api/panel/statistics',
    '/api/panel/dashboard',
    '/api/panel/api-keys',
    '/api/panel/users',
    '/api/panel/crag-shop/plans',
    '/api/panel/gemini/crag-shop/quote',
    '/api/panel/gv/bindings',
  ]) {
    assert.equal(ok('GET', p), false, p)
  }
  for (const p of [
    '/api/panel/vms/vm-a-1/schedulable',
    '/api/panel/vms/vm-a-1/activate',
    '/api/panel/probe',
    '/api/panel/routing',
  ]) {
    assert.equal(ok('POST', p), false, p)
    assert.equal(ok('PUT', p), false, p)
  }
  assert.equal(ok('PUT', '/api/panel/gv/bindings'), false)
  assert.equal(ok('PUT', '/api/panel/gv/bindings', 'admin'), true)
  assert.equal(ok('GET', '/api/panel/gv/accounts', 'super'), false)
  assert.equal(ok('GET', '/api/panel/gv/logs', 'user'), false)
})

test('viewer payloads drop money, plan, supplier, owner and bodies', () => {
  const vms = {
    ok: true,
    data: {
      main_pools: { anthropic: {} },
      items: [
        {
          id: 'vm-a-1',
          email: 'a@b.com',
          today_cost: 3,
          window_7d_cost: 9,
          today_tokens: 100,
          utilization_5h: 20,
          plan_type: 'max',
          subscription_type: 'max',
          verified_subscription: { subscription_type: 'max' },
          supplier: { supplier_email: 's@x.com' },
          supplier_name: 'sup',
          owner_user_id: 'u1',
          estimate_7d: { spent_usd: 1 },
          lifetime_usage: { cost: 5, tokens: 9 },
          credential_lifecycle: { total_cost: 1, requests: 2, credential_key: 'k' },
          proxy: { host: '1.2.3.4', port: 80 },
          fingerprint: { hostname: 'h' },
          node_name: 'n',
        },
      ],
    },
  }
  const out = sanitizeViewerPayload('/api/panel/vms', vms, { viewerUsage: { today_cost: 0 } })
  const item = out.data.items[0]
  assert.equal(out.data.main_pools, undefined)
  assert.deepEqual(out.data.viewer_usage, { today_cost: 0 })
  assert.equal(item.plan_hidden, true)
  assert.equal(item.email, 'a@b.com')
  assert.equal(item.today_tokens, 100)
  assert.equal(item.utilization_5h, 20)
  assert.deepEqual(item.proxy, { host: '1.2.3.4', port: 80 })
  assert.deepEqual(item.lifetime_usage, { tokens: 9 })
  assert.deepEqual(item.credential_lifecycle, { requests: 2 })
  const text = JSON.stringify({ ...out.data, viewer_usage: null })
  for (const bad of [
    'today_cost',
    'window_7d_cost',
    'plan_type',
    'subscription_type',
    'supplier',
    's@x.com',
    'owner_user_id',
    'estimate_7d',
    'fingerprint',
    'node_name',
    'credential_key',
  ]) {
    assert.equal(text.includes(bad), false, bad)
  }

  const gem = sanitizeViewerPayload(
    '/api/panel/gemini',
    {
      ok: true,
      data: {
        environments: [
          {
            id: 'g',
            proxy_id: 'px1',
            account: { plan: 'Pro', email: 'e@g.com', project_id: 'p1' },
            usage: { today_cost: 1, today_tokens: 2 },
            supplier_id: 's',
          },
        ],
      },
    },
    {
      proxyById: new Map([
        ['px1', { id: 'px1', host: '9.9.9.9', port: 1, username: 'u', password: 'p', bound_vm_ids: ['x'] }],
      ]),
    },
  )
  const env = gem.data.environments[0]
  assert.deepEqual(env.account, { email: 'e@g.com', project_id: 'p1' })
  assert.deepEqual(env.usage, { today_tokens: 2 })
  assert.deepEqual(env.proxy_view, { id: 'px1', host: '9.9.9.9', port: 1 })
  assert.equal(env.supplier_id, undefined)

  const detail = sanitizeViewerPayload('/api/panel/request-logs/r1', {
    ok: true,
    item: {
      request_id: 'r1',
      actual_cost: 1,
      session_id: 's',
      error_message: 'boom',
      inbound_body: { messages: [] },
      outbound_body: {},
      headers: {},
      response: {},
      user_id: 'u',
      api_key_id: 'k',
      user_agent: 'ua',
      ip_address: '1.1.1.1',
    },
  })
  assert.deepEqual(detail.item, { request_id: 'r1', actual_cost: 1, session_id: 's', error_message: 'boom' })

  const rows = sanitizeViewerPayload('/api/panel/usage-logs', {
    ok: true,
    data: {
      items: [
        {
          requestId: 'r',
          costUsd: 1,
          sessionId: 's',
          errorMessage: 'e',
          userName: 'n',
          keyName: 'k',
          clientIp: 'i',
          userAgent: 'u',
          vmEmail: 'v@x',
        },
      ],
    },
  })
  assert.deepEqual(rows.data.items[0], {
    requestId: 'r',
    costUsd: 1,
    sessionId: 's',
    errorMessage: 'e',
    vmEmail: 'v@x',
  })

  const opts = sanitizeViewerPayload('/api/panel/usage-logs/filter-options', {
    ok: true,
    data: { users: [{ id: 1 }], keys: [{ id: 2 }], models: ['m'] },
  })
  assert.deepEqual(opts.data, { users: [], keys: [], models: ['m'] })
  const stats = sanitizeViewerPayload('/api/panel/request-logs/stats', {
    ok: true,
    data: { totals: { n: 1 }, config: { secret: 1 } },
  })
  assert.equal(stats.data.config, null)
})

test('account projection keeps only the approved fields', () => {
  const view = projectAccount(RAW_ENV, {
    requests: 10,
    success: 9,
    avg_first_token_ms: 1200,
    last_success_at: null,
  })
  assert.deepEqual(Object.keys(view).sort(), [
    'egress_country',
    'egress_country_name',
    'email',
    'last_success_at',
    'lifetime_requests',
    'loaded_at',
    'model_cooldowns',
    'models',
    'plan',
    'quota',
    'reasons',
    'slot',
    'status',
    'traffic_24h',
  ])
  assert.equal(view.slot, 'g-17')
  assert.equal(view.email, 'ka***@gmail.com')
  assert.equal(view.plan, 'Google AI Pro')
  assert.equal(view.egress_country, 'US')
  assert.equal(view.traffic_24h.success_rate, 0.9)
  const blob = JSON.stringify(view)
  for (const secret of [
    'px-secret',
    'owner-1',
    'supplier@gmail.com',
    '63.88.220.2',
    'katafuku0314',
    'cid',
    'm1',
    'p1',
  ]) {
    assert.equal(blob.includes(secret), false, secret)
  }
})

test('email masking', () => {
  assert.equal(maskEmail('ab@x.com'), 'a***@x.com')
  assert.equal(maskEmail('abcdef@x.com'), 'ab***@x.com')
  assert.equal(maskEmail(''), null)
})

test('log projection drops bodies, other customers and error text', () => {
  const index = new Map([['gemini:gemini-aaa', { slot: 'g-17', email: 'ka***@gmail.com' }]])
  const row = projectLogRow(
    {
      request_id: 'r1',
      created_at: '2026-12-11T10:00:00.000Z',
      vm_id: 'gemini:gemini-aaa',
      via: 'craggemini',
      requested_model: 'gemini-4-hydrogen',
      upstream_model: 'gemini-4-hydrogen',
      model_mismatch: 0,
      status: 200,
      error_message: 'proxy http://user:pw@1.2.3.4 failed',
      user_agent: 'x',
      ip_address: '9.9.9.9',
      api_key_id: 'key_other',
      actual_cost: 0.01,
      total_cost: 0.02,
    },
    index,
  )
  assert.equal(row.slot, 'g-17')
  assert.equal(row.account, 'ka***@gmail.com')
  assert.equal(row.cost_usd, 0.01)
  const blob = JSON.stringify(row)
  for (const s of ['1.2.3.4', '9.9.9.9', 'key_other', 'error_message']) assert.equal(blob.includes(s), false, s)
})

test('bindings normalize to username → key ids', () => {
  const b = normalizeBindings('{"cust":["key_a","key_a"," key_b ","bad id"],"x":"nope"}')
  assert.deepEqual(b, { cust: ['key_a', 'key_b'] })
  assert.deepEqual(boundKeyIds(b, 'cust'), ['key_a', 'key_b'])
  assert.deepEqual(boundKeyIds(b, 'other'), [])
})

function sqliteDeps(rows, bindings) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE usage_logs (id TEXT PRIMARY KEY, request_id TEXT, created_at TEXT, model TEXT,
    requested_model TEXT, upstream_model TEXT, model_mismatch INTEGER, vm_id TEXT, via TEXT, protocol TEXT,
    status INTEGER, final_state TEXT, error_code TEXT, attempt_count INTEGER, stream INTEGER, input_tokens INTEGER,
    output_tokens INTEGER, cache_read_tokens INTEGER, reasoning_effort TEXT, actual_reasoning_effort TEXT,
    first_token_ms INTEGER, duration_ms INTEGER, actual_cost REAL, session_id TEXT, api_key_id TEXT)`)
  db.exec(
    `CREATE TABLE credential_lifecycles (slot_id TEXT, slot_code TEXT, email TEXT, provider TEXT, loaded_at TEXT)`,
  )
  db.prepare(
    `INSERT INTO credential_lifecycles VALUES ('gemini:gemini-old', 'g-05', 'retired@gmail.com', 'gemini', '2026-12-01')`,
  ).run()
  db.exec(`CREATE TABLE request_attempts (request_id TEXT, attempt_no INTEGER, vm_id TEXT, model TEXT,
    upstream_status INTEGER, terminal_state TEXT, action TEXT, ttft_ms INTEGER, latency_ms INTEGER, started_at TEXT)`)
  const ins = db.prepare(`INSERT INTO usage_logs (id, request_id, created_at, model, requested_model, upstream_model,
    model_mismatch, vm_id, via, protocol, status, api_key_id, input_tokens, output_tokens, actual_cost)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 10, 5, 0.5)`)
  for (const r of rows)
    ins.run(
      r.id || crypto.randomUUID(),
      r.request_id,
      r.created_at,
      r.model,
      r.model,
      r.model,
      r.vm_id,
      r.via,
      r.protocol,
      r.status,
      r.key,
    )
  db.prepare(
    `INSERT INTO request_attempts VALUES ('own-1', 1, 'gemini:gemini-aaa', 'm', 200, 'ok', null, 900, 2000, ?)`,
  ).run(rows[0].created_at)
  let store = bindings
  return {
    pg: () => false,
    query: async (sql, params) => db.prepare(sql).all(...params),
    loadEnvironments: async () => [RAW_ENV],
    getBindings: async () => store,
    setBindings: async (v) => {
      store = v
    },
    readBody: async () => ({ bindings: { cust: ['key_cust'] } }),
    now: () => Date.parse('2026-12-11T12:00:00.000Z'),
  }
}

async function pgDeps(rows, bindings) {
  const { default: pg } = await import('pg')
  const pool = new pg.Pool({
    connectionString: process.env.VM2API_TEST_PG_URL,
    max: 2,
  })
  const schema = `gv_test_${process.pid}_${Date.now()}`
  await pool.query(`CREATE SCHEMA ${schema}`)
  pool.on('connect', (c) => c.query(`SET search_path TO ${schema}`))
  const c = await pool.connect()
  await c.query(`SET search_path TO ${schema}`)
  await c.query(`CREATE TABLE usage_logs (id TEXT PRIMARY KEY, request_id TEXT, created_at TEXT, model TEXT,
    requested_model TEXT, upstream_model TEXT, model_mismatch INTEGER, vm_id TEXT, via TEXT, protocol TEXT,
    status INTEGER, final_state TEXT, error_code TEXT, attempt_count INTEGER, stream INTEGER, input_tokens INTEGER,
    output_tokens INTEGER, cache_read_tokens INTEGER, reasoning_effort TEXT, actual_reasoning_effort TEXT,
    first_token_ms BIGINT, duration_ms BIGINT, actual_cost DOUBLE PRECISION, session_id TEXT, api_key_id TEXT)`)
  await c.query(
    `CREATE TABLE credential_lifecycles (slot_id TEXT, slot_code TEXT, email TEXT, provider TEXT, loaded_at TEXT)`,
  )
  await c.query(
    `INSERT INTO credential_lifecycles VALUES ('gemini:gemini-old', 'g-05', 'retired@gmail.com', 'gemini', '2026-12-01')`,
  )
  await c.query(`CREATE TABLE request_attempts (request_id TEXT, attempt_no INTEGER, vm_id TEXT, model TEXT,
    upstream_status INTEGER, terminal_state TEXT, action TEXT, ttft_ms BIGINT, latency_ms BIGINT, started_at TEXT)`)
  for (const r of rows) {
    await c.query(
      `INSERT INTO usage_logs (id, request_id, created_at, model, requested_model, upstream_model, model_mismatch, vm_id,
        via, protocol, status, api_key_id, input_tokens, output_tokens, actual_cost, first_token_ms)
        VALUES ($9, $1, $2, $3, $3, $3, 0, $4, $5, $6, $7, $8, 10, 5, 0.5, 800)`,
      [r.request_id, r.created_at, r.model, r.vm_id, r.via, r.protocol, r.status, r.key, r.id || crypto.randomUUID()],
    )
  }
  await c.query(
    `INSERT INTO request_attempts VALUES ('own-1', 1, 'gemini:gemini-aaa', 'm', 200, 'ok', null, 900, 2000, $1)`,
    [rows[0].created_at],
  )
  c.release()
  let store = bindings
  return {
    pg: () => true,
    query: async (sql, params) => {
      const cl = await pool.connect()
      try {
        await cl.query(`SET search_path TO ${schema}`)
        return (await cl.query(sql, params)).rows
      } finally {
        cl.release()
      }
    },
    loadEnvironments: async () => [RAW_ENV],
    getBindings: async () => store,
    setBindings: async (v) => {
      store = v
    },
    readBody: async () => ({}),
    now: () => Date.parse('2026-12-11T12:00:00.000Z'),
    close: async () => {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`)
      await pool.end()
    },
  }
}

async function call(handler, path, identity, method = 'GET') {
  let out = null
  const url = new URL(`http://x${path}`)
  await handler({ method, url: path }, {}, url, identity, (_res, status, body) => {
    out = { status, body }
  })
  return out
}

const ROWS = (t) => [
  {
    request_id: 'own-1',
    created_at: t,
    model: 'gemini-4-hydrogen',
    vm_id: 'gemini:gemini-aaa',
    via: 'craggemini',
    protocol: 'google.gemini',
    status: 200,
    key: 'key_cust',
  },
  {
    request_id: 'own-claude',
    created_at: t,
    model: 'claude-opus',
    vm_id: 'vm-1',
    via: 'crag-uds',
    protocol: 'anthropic.messages',
    status: 200,
    key: 'key_cust',
  },
  {
    request_id: 'own-2',
    created_at: t,
    model: 'gemini-4-neon',
    vm_id: 'gemini:gemini-aaa',
    via: 'craggemini',
    protocol: 'google.gemini',
    status: 200,
    key: 'key_cust',
  },
  {
    request_id: 'own-old',
    created_at: '2026-12-11T10:00:00.000Z',
    model: 'gemini-4-neon',
    vm_id: 'gemini:gemini-old',
    via: 'craggemini',
    protocol: 'google.gemini',
    status: 200,
    key: 'key_cust',
  },
  {
    request_id: 'other-1',
    created_at: t,
    model: 'gemini-4-hydrogen',
    vm_id: 'gemini:gemini-aaa',
    via: 'craggemini',
    protocol: 'google.gemini',
    status: 200,
    key: 'key_other',
  },
]

test('logs and stats only return the bound keys’ Gemini rows (sqlite placeholders)', async () => {
  await scenario(sqliteDeps(ROWS('2026-12-11T11:00:00.000Z'), { cust: ['key_cust'] }))
})

test(
  'logs and stats only return the bound keys’ Gemini rows (PostgreSQL)',
  { skip: !process.env.VM2API_TEST_PG_URL },
  async () => {
    const deps = await pgDeps(ROWS('2026-12-11T11:00:00.000Z'), {
      cust: ['key_cust'],
    })
    try {
      await scenario(deps)
    } finally {
      await deps.close()
    }
  },
)

async function scenario(deps) {
  const h = createGeminiViewerHandler(deps)
  const me = { user: 'cust', role: 'gemini_viewer' }

  const logs = await call(h, '/api/panel/gv/logs?range=24h', me)
  assert.equal(logs.status, 200)
  assert.deepEqual(logs.body.data.items.map((r) => r.request_id).sort(), ['own-1', 'own-2', 'own-old'])
  // Pages by (created_at, id) with text ids (production ids are UUIDs).
  const p1 = await call(h, '/api/panel/gv/logs?range=24h&limit=1', me)
  const c = p1.body.data.next_cursor
  assert.ok(c)
  const p2 = await call(
    h,
    `/api/panel/gv/logs?range=24h&limit=1&cursor_created_at=${encodeURIComponent(c.created_at)}&cursor_id=${encodeURIComponent(c.id)}`,
    me,
  )
  assert.equal(p2.body.data.items.length, 1)
  assert.notEqual(p2.body.data.items[0].request_id, p1.body.data.items[0].request_id)
  assert.ok(p2.body.data.next_cursor)
  assert.equal(logs.body.data.items[0].slot, 'g-17')

  const stats = await call(h, '/api/panel/gv/stats?range=24h', me)
  assert.equal(stats.body.data.by_model.length, 2)
  assert.ok(stats.body.data.by_slot.some((r) => r.slot === 'g-05'))
  assert.equal(stats.body.data.by_slot.find((r) => r.slot === 'g-17').requests, 2)
  assert.equal(stats.body.data.by_slot[0].slot, 'g-17')

  const att = await call(h, '/api/panel/gv/logs/own-1/attempts', me)
  assert.equal(att.body.data.attempts[0].slot, 'g-17')
  const foreign = await call(h, '/api/panel/gv/logs/other-1/attempts', me)
  assert.equal(foreign.status, 404)

  // An unbound viewer sees nothing; an admin without ?as= sees nothing either.
  const stranger = await call(h, '/api/panel/gv/logs', {
    user: 'nobody',
    role: 'gemini_viewer',
  })
  assert.deepEqual(stranger.body.data.items, [])
  const admin = await call(h, '/api/panel/gv/logs', {
    user: 'root',
    role: 'admin',
  })
  assert.deepEqual(admin.body.data.items, [])
  const preview = await call(h, '/api/panel/gv/logs?as=cust', {
    user: 'root',
    role: 'admin',
  })
  assert.equal(preview.body.data.items.length, 3)

  const accounts = await call(h, '/api/panel/gv/accounts', me)
  assert.equal(accounts.body.data.accounts[0].traffic_24h.requests, 3)

  // Retired slots keep their name in the customer's own logs.
  const old = logs.body.data.items.find((r) => r.request_id === 'own-old')
  assert.equal(old.slot, 'g-05')
  assert.equal(old.account, 're***@gmail.com')
  assert.equal(old.account_retired, true)

  // Live: all Gemini traffic in the window, nobody's identity, no Claude.
  const live = await call(h, '/api/panel/gv/live?minutes=120', me)
  assert.equal(live.status, 200)
  assert.equal(live.body.data.summary.requests, 3)
  assert.equal(live.body.data.items.length, 3)
  for (const r of live.body.data.items) {
    for (const k of ['request_id', 'session_id', 'cost_usd', 'api_key_id', 'user_id']) assert.equal(k in r, false, k)
    assert.notEqual(r.requested_model, 'claude-opus')
  }
}
