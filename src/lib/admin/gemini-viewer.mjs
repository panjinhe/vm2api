/**
 * Read-only Gemini audit for an external customer (panel role `gemini_viewer`).
 *
 * The customer checks that the Gemini accounts are real and traces each of
 * their own requests to the account that served it. Everything here is an
 * allowlist projection: a field not copied below never reaches the role.
 *
 *   accounts — every Gemini slot: slot code, masked email, plan, status,
 *              quota, egress country, 24h traffic. No proxy, supplier,
 *              credential, fingerprint, host or scheduling weight.
 *   logs     — only requests sent with the API keys an admin bound to the
 *              viewer, only Gemini traffic. No bodies, no error text, no
 *              other customer's key, user, IP or user agent.
 *   stats    — the same rows aggregated by model and by slot.
 */

export const GEMINI_VIEWER_ROLE = 'gemini_viewer'
export const GEMINI_VIEWER_BINDINGS_KEY = 'gemini_viewer.bindings'

const GEMINI_VIA = ['craggemini', 'gemini_api_key', 'gemini-images']
const GEMINI_PROTOCOLS = ['google.gemini', 'gemini']
const RANGE_MS = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
}
const LOG_LIMIT_MAX = 200
const LIVE_LIMIT_MAX = 300
const LIVE_MINUTES_MAX = 60
const KEY_ID_RE = /^[A-Za-z0-9_\-:.]{1,128}$/

// ---------------------------------------------------------------------------
// Bindings: panel username → API key ids whose requests the viewer may see.
// ---------------------------------------------------------------------------

export function normalizeBindings(raw) {
  let value = raw
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      value = null
    }
  }
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [user, keys] of Object.entries(value)) {
    const name = String(user || '').trim()
    if (!name || !Array.isArray(keys)) continue
    const ids = [...new Set(keys.map((k) => String(k || '').trim()).filter((k) => KEY_ID_RE.test(k)))]
    out[name] = ids
  }
  return out
}

export function boundKeyIds(bindings, username) {
  const name = String(username || '').trim()
  if (!name) return []
  return normalizeBindings(bindings)[name] || []
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

export function maskEmail(email) {
  const s = String(email || '').trim()
  const at = s.lastIndexOf('@')
  if (at <= 0) return s ? `${s.slice(0, 1)}***` : null
  const local = s.slice(0, at)
  const domain = s.slice(at + 1)
  const head = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2)
  return `${head}***@${domain}`
}

function isoOrNull(v) {
  if (v == null || v === '') return null
  if (typeof v === 'number') return Number.isFinite(v) ? new Date(v).toISOString() : null
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function strList(v) {
  return Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []
}

function timeOf(v) {
  if (!v) return null
  if (typeof v !== 'object') return isoOrNull(v)
  return isoOrNull(v.at ?? v.finished_at ?? v.completed_at ?? v.ts ?? v.started_at ?? null)
}

function projectCooldowns(list) {
  if (!Array.isArray(list)) return []
  return list
    .map((c) => {
      if (!c || typeof c !== 'object') return null
      const model = c.model ?? c.model_id ?? c.name ?? null
      if (!model) return null
      return {
        model: String(model),
        until: isoOrNull(c.until ?? c.cooldown_until ?? c.reset_at ?? c.expires_at),
      }
    })
    .filter(Boolean)
}

export function projectQuota(q) {
  if (!q || typeof q !== 'object') return null
  return {
    state: q.state ?? null,
    model_count: num(q.model_count),
    available_count: num(q.available_count),
    exhausted_models: strList(q.exhausted_models),
    reset_at: isoOrNull(q.reset_at),
    checked_at: isoOrNull(q.checked_at),
  }
}

export function slotKeyOfEnv(env) {
  return env?.id ? `gemini:${String(env.id).replace(/^gemini:/, '')}` : null
}

/** One Gemini environment as the customer sees it. */
export function projectAccount(env, traffic = null) {
  const geo = env?.computer_profile?.egress?.geo || {}
  const acct = env?.account && typeof env.account === 'object' ? env.account : {}
  const lifetime = env?.lifetime_usage && typeof env.lifetime_usage === 'object' ? env.lifetime_usage : {}
  return {
    slot: env?.slot_code || null,
    email: maskEmail(env?.email || acct.email || acct.principal_email),
    plan: acct.plan || null,
    status: env?.status || null,
    reasons: [...new Set([...strList(env?.unavailable_reasons), ...strList(env?.restrict_reasons)])],
    quota: projectQuota(env?.quota_status),
    model_cooldowns: projectCooldowns(env?.model_cooldowns),
    models: strList(env?.models),
    egress_country: geo.iso3166 || null,
    egress_country_name: geo.country || null,
    loaded_at: isoOrNull(env?.created_at),
    last_success_at: timeOf(env?.last_business_success) || traffic?.last_success_at || null,
    lifetime_requests: num(lifetime.requests),
    traffic_24h: traffic
      ? {
          requests: traffic.requests,
          success: traffic.success,
          success_rate: traffic.requests ? traffic.success / traffic.requests : null,
          avg_first_token_ms: traffic.avg_first_token_ms,
        }
      : {
          requests: 0,
          success: 0,
          success_rate: null,
          avg_first_token_ms: null,
        },
  }
}

/** One request log row, mapped to the slot code + masked email of the account that served it. */
export function projectLogRow(row, slotIndex = new Map()) {
  const slot = slotIndex.get(canonicalSlotKey(row?.vm_id, row?.via)) || null
  const requested = row?.requested_model || row?.model || null
  const upstream = row?.upstream_model || null
  return {
    request_id: row?.request_id || null,
    created_at: isoOrNull(row?.created_at),
    requested_model: requested,
    upstream_model: upstream,
    model_mismatch: Number(row?.model_mismatch) === 1 || row?.model_mismatch === true,
    slot: slot?.slot || null,
    account: slot?.email || null,
    account_retired: Boolean(slot?.retired),
    status: num(row?.status),
    final_state: row?.final_state || null,
    error_code: row?.error_code || null,
    attempts: num(row?.attempt_count),
    stream: row?.stream == null ? null : Number(row.stream) === 1 || row.stream === true,
    input_tokens: num(row?.input_tokens) ?? 0,
    output_tokens: num(row?.output_tokens) ?? 0,
    cache_read_tokens: num(row?.cache_read_tokens) ?? 0,
    reasoning_effort: row?.actual_reasoning_effort || row?.reasoning_effort || null,
    first_token_ms: num(row?.first_token_ms),
    duration_ms: num(row?.duration_ms),
    cost_usd: num(row?.actual_cost),
    session_id: row?.session_id || null,
  }
}

export function projectAttempt(a, slotIndex = new Map()) {
  const slot = slotIndex.get(canonicalSlotKey(a?.vm_id, 'craggemini')) || null
  return {
    attempt_no: num(a?.attempt_no),
    slot: slot?.slot || null,
    account: slot?.email || null,
    model: a?.model || null,
    upstream_status: num(a?.upstream_status),
    result: a?.terminal_state || a?.action || null,
    first_token_ms: num(a?.ttft_ms),
    latency_ms: num(a?.latency_ms),
    started_at: isoOrNull(a?.started_at),
  }
}

export function canonicalSlotKey(vmId, via) {
  const id = String(vmId || '').trim()
  if (!id) return null
  if (id.startsWith('gemini:')) return id
  if (GEMINI_VIA.includes(String(via || '').toLowerCase()) || id.startsWith('gemini-')) return `gemini:${id}`
  return id
}

// ---------------------------------------------------------------------------
// SQL (PostgreSQL `$n` or SQLite `?`)
// ---------------------------------------------------------------------------

function placeholders(pg) {
  let i = 0
  return () => (pg ? `$${++i}` : '?')
}

function geminiPredicate(ph, params) {
  const via = GEMINI_VIA.map((v) => {
    params.push(v)
    return ph()
  })
  const protos = GEMINI_PROTOCOLS.map((v) => {
    params.push(v)
    return ph()
  })
  return `(LOWER(COALESCE(via, '')) IN (${via.join(', ')}) OR protocol IN (${protos.join(', ')}) OR vm_id LIKE 'gemini:%')`
}

function keyPredicate(ph, params, keyIds) {
  const slots = keyIds.map((k) => {
    params.push(k)
    return ph()
  })
  return `api_key_id IN (${slots.join(', ')})`
}

export function normalizeRange(raw) {
  const r = String(raw || '24h').trim()
  return Object.hasOwn(RANGE_MS, r) ? r : null
}

export function buildLogsQuery({ pg, keyIds, sinceIso, untilIso = null, cursor = null, limit = 50 }) {
  const ph = placeholders(pg)
  const params = []
  const where = [keyPredicate(ph, params, keyIds), geminiPredicate(ph, params)]
  params.push(sinceIso)
  where.push(`created_at >= ${ph()}`)
  if (untilIso) {
    params.push(untilIso)
    where.push(`created_at < ${ph()}`)
  }
  if (cursor?.created_at && cursor?.id != null) {
    params.push(cursor.created_at)
    const a = ph()
    params.push(cursor.created_at)
    const b = ph()
    params.push(cursor.id)
    const c = ph()
    where.push(`(created_at < ${a} OR (created_at = ${b} AND id < ${c}))`)
  }
  params.push(Math.min(Math.max(Number(limit) || 50, 1), LOG_LIMIT_MAX) + 1)
  const sql = `SELECT id, request_id, created_at, model, requested_model, upstream_model, model_mismatch, vm_id, via,
    status, final_state, error_code, attempt_count, stream, input_tokens, output_tokens, cache_read_tokens,
    reasoning_effort, actual_reasoning_effort, first_token_ms, duration_ms, actual_cost, session_id
    FROM usage_logs WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${ph()}`
  return { sql, params }
}

export function buildStatsQuery({ pg, keyIds, sinceIso, dimension }) {
  const ph = placeholders(pg)
  const params = []
  const where = [keyPredicate(ph, params, keyIds), geminiPredicate(ph, params)]
  params.push(sinceIso)
  where.push(`created_at >= ${ph()}`)
  const col = dimension === 'slot' ? 'vm_id, via' : `COALESCE(NULLIF(requested_model, ''), model)`
  const sql = `SELECT ${dimension === 'slot' ? 'vm_id, MAX(via) AS via' : `${col} AS model`},
    COUNT(*) AS requests,
    SUM(CASE WHEN status = 200 THEN 1 ELSE 0 END) AS success,
    SUM(COALESCE(input_tokens, 0)) AS input_tokens,
    SUM(COALESCE(output_tokens, 0)) AS output_tokens,
    SUM(COALESCE(cache_read_tokens, 0)) AS cache_read_tokens,
    SUM(COALESCE(actual_cost, 0)) AS cost_usd,
    SUM(CASE WHEN model_mismatch = 1 THEN 1 ELSE 0 END) AS model_mismatch
    FROM usage_logs WHERE ${where.join(' AND ')}
    GROUP BY ${dimension === 'slot' ? 'vm_id' : col} ORDER BY requests DESC LIMIT 500`
  return { sql, params }
}

/** Platform-wide 24h traffic per Gemini slot (aggregates only; no customer data). */
export function buildTrafficQuery({ pg, sinceIso }) {
  const ph = placeholders(pg)
  const params = []
  const where = [geminiPredicate(ph, params)]
  params.push(sinceIso)
  where.push(`created_at >= ${ph()}`)
  const sql = `SELECT vm_id, MAX(via) AS via, COUNT(*) AS requests,
    SUM(CASE WHEN status = 200 THEN 1 ELSE 0 END) AS success,
    AVG(CASE WHEN status = 200 THEN first_token_ms END) AS avg_first_token_ms,
    MAX(CASE WHEN status = 200 THEN created_at END) AS last_success_at
    FROM usage_logs WHERE ${where.join(' AND ')} GROUP BY vm_id`
  return { sql, params }
}

/** Platform-wide Gemini traffic of the last minutes, for the live tab (projected without caller identity). */
export function buildLiveQuery({ pg, sinceIso, limit = 100 }) {
  const ph = placeholders(pg)
  const params = []
  const where = [geminiPredicate(ph, params), `LOWER(COALESCE(via, '')) <> 'health-cache'`]
  params.push(sinceIso)
  where.push(`created_at >= ${ph()}`)
  params.push(Math.min(Math.max(Number(limit) || 100, 1), LIVE_LIMIT_MAX))
  const sql = `SELECT id, request_id, created_at, model, requested_model, upstream_model, model_mismatch, vm_id, via,
    status, final_state, error_code, attempt_count, stream, input_tokens, output_tokens, cache_read_tokens,
    reasoning_effort, actual_reasoning_effort, first_token_ms, duration_ms
    FROM usage_logs WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${ph()}`
  return { sql, params }
}

export function buildLiveSummaryQuery({ pg, sinceIso }) {
  const ph = placeholders(pg)
  const params = []
  const where = [geminiPredicate(ph, params), `LOWER(COALESCE(via, '')) <> 'health-cache'`]
  params.push(sinceIso)
  where.push(`created_at >= ${ph()}`)
  return {
    sql: `SELECT COUNT(*) AS requests, SUM(CASE WHEN status = 200 THEN 1 ELSE 0 END) AS success,
      COUNT(DISTINCT vm_id) AS accounts, SUM(CASE WHEN model_mismatch = 1 THEN 1 ELSE 0 END) AS model_mismatch
      FROM usage_logs WHERE ${where.join(' AND ')}`,
    params,
  }
}

/** Retired Gemini accounts still name the slot that served old requests. */
export function buildRetiredSlotsQuery({ pg }) {
  void pg
  return {
    sql: `SELECT slot_id, slot_code, email FROM credential_lifecycles
      WHERE provider = 'gemini' AND slot_id IS NOT NULL AND slot_code IS NOT NULL ORDER BY loaded_at ASC`,
    params: [],
  }
}

/** A live row: no request id, session, cost or anything that names the caller. */
export function projectLiveRow(row, slotIndex = new Map()) {
  const v = projectLogRow(row, slotIndex)
  delete v.request_id
  delete v.session_id
  delete v.cost_usd
  return v
}

export function buildAttemptsQuery({ pg, requestId }) {
  const ph = placeholders(pg)
  return {
    sql: `SELECT attempt_no, vm_id, model, upstream_status, terminal_state, action, ttft_ms, latency_ms, started_at
      FROM request_attempts WHERE request_id = ${ph()} ORDER BY attempt_no ASC LIMIT 50`,
    params: [requestId],
  }
}

export function buildOwnsRequestQuery({ pg, keyIds, requestId }) {
  const ph = placeholders(pg)
  const params = []
  const where = [keyPredicate(ph, params, keyIds), geminiPredicate(ph, params)]
  params.push(requestId)
  where.push(`request_id = ${ph()}`)
  return {
    sql: `SELECT 1 AS ok FROM usage_logs WHERE ${where.join(' AND ')} LIMIT 1`,
    params,
  }
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

const ROUTE_RE = /^\/api\/panel\/gv\/(accounts|logs|stats|live|bindings|logs\/([^/]+)\/attempts)$/

export function isGeminiViewerPath(path) {
  return ROUTE_RE.test(String(path || ''))
}

/** Which /api/panel/gv/* calls a role may make (the rest of the panel stays closed to the viewer). */
export function geminiViewerRouteAllowed(method, path, role) {
  const m = String(method || 'GET').toUpperCase()
  const match = String(path || '').match(ROUTE_RE)
  if (!match) return false
  if (match[1] === 'bindings') return role === 'admin' && (m === 'GET' || m === 'PUT')
  return m === 'GET' && (role === 'admin' || role === GEMINI_VIEWER_ROLE)
}

// ---------------------------------------------------------------------------
// The viewer also opens the stock 虚拟机 and 日志 pages. These routes are read-only for it, and every payload
// passes through sanitizeViewerPayload before it leaves the server.

const VIEWER_LOG_SUBPATHS = new Set(['summary', 'filter-options', 'active-sessions', 'overview', 'session-suggestions'])

export function viewerPanelRouteAllowed(method, path) {
  const m = String(method || 'GET').toUpperCase()
  const p = String(path || '')
  if (p === '/api/panel/onboarding') return m === 'GET' || m === 'PUT'
  if (m !== 'GET') return false
  if (p === '/api/panel/vms' || p === '/api/panel/gemini' || p === '/api/panel/pool/stream') return true
  if (p === '/api/panel/usage-logs' || p === '/api/panel/request-logs/stats') return true
  const usage = p.match(/^\/api\/panel\/usage-logs\/([^/]+)$/)
  if (usage) return VIEWER_LOG_SUBPATHS.has(usage[1])
  const detail = p.match(/^\/api\/panel\/request-logs\/([^/]+)(\/attempts)?$/)
  if (detail) return detail[1] !== 'export' && detail[1] !== 'stats'
  return false
}

// Slot inventory: no money, no subscription, no supplier or owner, no host/fingerprint internals.
const VM_DENY_KEYS = new Set([
  'estimate_5h',
  'estimate_7d',
  'estimate_fable',
  'extra_usage',
  'plan',
  'plan_id',
  'plan_type',
  'chatgpt_plan_type',
  'chatgpt_subscription_active_until',
  'verified_subscription',
  'subscription_type',
  'subscription_expires_at',
  'subscription_expires_source',
  'subscription_expires_account',
  'rate_limit_tier',
  'account_tier',
  'account_tier_source',
  'seat_tier',
  'fable_requires_max',
  'plan_denied',
  'supplier',
  'supplier_id',
  'supplier_name',
  'supplier_email',
  'supplier_tier',
  'owner_user_id',
  'vm_owner_user_id',
  'computer_profile',
  'fingerprint',
  'physical_features',
  'node_id',
  'node_name',
  'node_platform',
  'node_key',
  'credential_key',
  'oauth_client_id',
  'oauth_registration',
  'crag_license',
  'crag_subscription',
  'main_pools',
  'proxy_pool',
  'credential_history',
])
const VM_COST_RE = /cost|_usd$|^usd_|price|multiplier/i

// Request logs: no bodies or headers, nothing that names the caller.
const LOG_DENY_KEYS = new Set([
  'userId',
  'userName',
  'keyId',
  'keyName',
  'clientIp',
  'userAgent',
  'inboundDeviceId',
  'apiKeyPresented',
  'providerName',
  'user_id',
  'user_name',
  'username',
  'api_key_id',
  'api_key_name',
  'api_key_kind',
  'api_key_presented',
  'key_id',
  'key_name',
  'client_ip',
  'ip_address',
  'user_agent',
  'inbound_device_id',
  'owner_user_id',
  'vm_owner_user_id',
  'headers',
  'inbound_body',
  'inbound_summary',
  'outbound_body',
  'outbound_body_source',
  'outbound_body_truncated',
  'outbound_headers',
  'outbound_headers_source',
  'request_body_snapshot',
  'response',
  'worker_envelope_headers',
  'hop_meta',
  'workspace',
  'group_id',
  'supplier',
  'supplier_id',
  'supplier_name',
])

function stripDeep(value, dropKey, depth = 0) {
  if (depth > 12 || value == null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => stripDeep(v, dropKey, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (dropKey(k)) continue
    out[k] = stripDeep(v, dropKey, depth + 1)
  }
  return out
}

const dropVmKey = (k) => VM_DENY_KEYS.has(k) || VM_COST_RE.test(k)
const dropLogKey = (k) => LOG_DENY_KEYS.has(k)

const PROXY_VIEW_KEYS = [
  'id',
  'host',
  'port',
  'label',
  'scheme',
  'status',
  'enabled',
  'blocked_reason',
  'latency_ms',
  'last_probe_at',
  'geo',
]

/** Proxy as the slot card shows it, without credentials or bindings. */
export function projectProxy(p) {
  if (!p || typeof p !== 'object') return null
  const out = {}
  for (const k of PROXY_VIEW_KEYS) if (p[k] !== undefined) out[k] = p[k]
  return out
}

/**
 * Sanitizes a successful payload for the viewer role, by route.
 * opts: { viewerUsage, proxyById: Map<id, proxy> }
 */
export function sanitizeViewerPayload(path, payload, opts = {}) {
  if (!payload || typeof payload !== 'object') return payload
  const p = String(path || '')
  if (p === '/api/panel/vms') {
    const out = stripDeep(payload, dropVmKey)
    const data = out.data && typeof out.data === 'object' ? out.data : out
    if (Array.isArray(data.items)) data.items = data.items.map((item) => ({ ...item, plan_hidden: true }))
    data.viewer_usage = opts.viewerUsage || null
    return out
  }
  if (p === '/api/panel/gemini') {
    const out = stripDeep(payload, dropVmKey)
    const data = out.data && typeof out.data === 'object' ? out.data : out
    if (Array.isArray(data.environments)) {
      data.environments = data.environments.map((env) => ({
        ...env,
        plan_hidden: true,
        proxy_view: projectProxy(opts.proxyById?.get?.(env?.proxy_id)) || null,
      }))
    }
    return out
  }
  if (p.startsWith('/api/panel/usage-logs') || p.startsWith('/api/panel/request-logs')) {
    const out = stripDeep(payload, dropLogKey)
    const data = out.data && typeof out.data === 'object' ? out.data : out
    if (p === '/api/panel/usage-logs/filter-options') {
      if (Array.isArray(data.users)) data.users = []
      if (Array.isArray(data.keys)) data.keys = []
    }
    if (p === '/api/panel/request-logs/stats' && 'config' in data) data.config = null
    return out
  }
  return payload
}

/** Spend of the viewer's own keys: today (Beijing day) and the last 7 days. */
export function buildViewerUsageQuery({ pg, keyIds, dayStartIso, weekStartIso }) {
  const ph = placeholders(pg)
  const params = []
  const keys = keyIds.map((k) => {
    params.push(k)
    return ph()
  })
  params.push(dayStartIso)
  const day = ph()
  params.push(weekStartIso)
  const week = ph()
  const sql = `SELECT
    SUM(CASE WHEN created_at >= ${day} THEN 1 ELSE 0 END) AS today_requests,
    SUM(CASE WHEN created_at >= ${day} THEN COALESCE(actual_cost, 0) ELSE 0 END) AS today_cost,
    SUM(CASE WHEN created_at >= ${day} THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
      + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0) ELSE 0 END) AS today_tokens,
    COUNT(*) AS week_requests,
    SUM(COALESCE(actual_cost, 0)) AS week_cost,
    SUM(CASE WHEN status = 200 THEN 1 ELSE 0 END) AS week_success
    FROM usage_logs WHERE api_key_id IN (${keys.join(', ')}) AND created_at >= ${week}
      AND LOWER(COALESCE(via, '')) <> 'health-cache'`
  return { sql, params }
}

/**
 * deps:
 *   query(sql, params)      → rows (engine-aware; `pg` says which placeholder style)
 *   pg                      → boolean
 *   loadEnvironments()      → raw /api/panel/gemini environments (admin view)
 *   getBindings()/setBindings(obj)
 *   now()                   → ms
 */
export function createGeminiViewerHandler(deps) {
  const now = deps.now || (() => Date.now())
  let accountCache = null

  async function trafficBySlot() {
    const sinceIso = new Date(now() - RANGE_MS['24h']).toISOString()
    const { sql, params } = buildTrafficQuery({ pg: deps.pg(), sinceIso })
    const rows = await deps.query(sql, params)
    const out = new Map()
    for (const r of rows || []) {
      const key = canonicalSlotKey(r.vm_id, r.via)
      if (!key) continue
      const prev = out.get(key) || {
        requests: 0,
        success: 0,
        ttftSum: 0,
        ttftN: 0,
        last_success_at: null,
      }
      const req = Number(r.requests) || 0
      const ok = Number(r.success) || 0
      const avg = num(r.avg_first_token_ms)
      prev.requests += req
      prev.success += ok
      if (avg != null && ok > 0) {
        prev.ttftSum += avg * ok
        prev.ttftN += ok
      }
      const last = isoOrNull(r.last_success_at)
      if (last && (!prev.last_success_at || last > prev.last_success_at)) prev.last_success_at = last
      out.set(key, prev)
    }
    for (const v of out.values()) {
      v.avg_first_token_ms = v.ttftN ? Math.round(v.ttftSum / v.ttftN) : null
      delete v.ttftSum
      delete v.ttftN
    }
    return out
  }

  async function accounts({ fresh = false } = {}) {
    if (!fresh && accountCache && now() - accountCache.at < 30_000) return accountCache
    const [envs, traffic] = await Promise.all([deps.loadEnvironments(), trafficBySlot().catch(() => new Map())])
    const list = []
    const index = new Map()
    // Retired accounts first, so a live environment with the same slot wins below.
    try {
      const q = buildRetiredSlotsQuery({ pg: deps.pg() })
      for (const r of (await deps.query(q.sql, q.params)) || []) {
        const key = canonicalSlotKey(r.slot_id, 'craggemini')
        if (key) index.set(key, { slot: r.slot_code, email: maskEmail(r.email), retired: true })
      }
    } catch {
      // Lifecycle history is optional; unknown slots stay unnamed.
    }
    for (const env of Array.isArray(envs) ? envs : []) {
      const key = slotKeyOfEnv(env)
      const view = projectAccount(env, key ? traffic.get(key) : null)
      list.push(view)
      if (key) index.set(key, { slot: view.slot, email: view.email })
    }
    list.sort((a, b) =>
      String(a.slot || '').localeCompare(String(b.slot || ''), 'en', {
        numeric: true,
      }),
    )
    accountCache = { at: now(), list, index }
    return accountCache
  }

  async function keysFor(req, identity) {
    const bindings = await deps.getBindings()
    if (identity.role === 'admin') {
      // Admins preview a viewer's page with ?as=<username>.
      const as = new URL(req.url, 'http://x').searchParams.get('as')
      return as ? boundKeyIds(bindings, as) : []
    }
    return boundKeyIds(bindings, identity.user)
  }

  const usageCache = new Map()
  async function viewerUsage(identity) {
    const empty = {
      today_cost: 0,
      today_requests: 0,
      today_tokens: 0,
      week_cost: 0,
      week_requests: 0,
      week_success: 0,
      week_errors: 0,
    }
    const keyIds = boundKeyIds(await deps.getBindings(), identity?.user)
    if (!keyIds.length) return { ...empty, keys: 0 }
    const cacheKey = keyIds.join(',')
    const hit = usageCache.get(cacheKey)
    if (hit && now() - hit.at < 15_000) return hit.value
    const t = now()
    const DAY = 86_400_000
    const BJ = 8 * 3_600_000
    const dayStartIso = new Date(Math.floor((t + BJ) / DAY) * DAY - BJ).toISOString()
    const weekStartIso = new Date(t - 7 * DAY).toISOString()
    const q = buildViewerUsageQuery({ pg: deps.pg(), keyIds, dayStartIso, weekStartIso })
    const row = ((await deps.query(q.sql, q.params)) || [])[0] || {}
    const n = (v) => Number(v) || 0
    const value = {
      keys: keyIds.length,
      today_cost: n(row.today_cost),
      today_requests: n(row.today_requests),
      today_tokens: n(row.today_tokens),
      week_cost: n(row.week_cost),
      week_requests: n(row.week_requests),
      week_success: n(row.week_success),
      week_errors: Math.max(0, n(row.week_requests) - n(row.week_success)),
    }
    usageCache.set(cacheKey, { at: now(), value })
    return value
  }

  async function handleGeminiViewer(req, res, url, identity, json) {
    const p = url.pathname
    const match = p.match(ROUTE_RE)
    if (!match) return false
    const ok = (data) => json(res, 200, { ok: true, data })
    const bad = (status, code, message) => json(res, status, { ok: false, error: { code, message } })

    if (match[1] === 'bindings') {
      if (req.method === 'GET') return ok({ bindings: normalizeBindings(await deps.getBindings()) })
      const body = await deps.readBody(req, 64 * 1024).catch(() => null)
      const next = normalizeBindings(body?.bindings ?? body)
      await deps.setBindings(next)
      return ok({ bindings: next })
    }

    if (match[1] === 'accounts') {
      const fresh = url.searchParams.get('refresh') === '1'
      const { list } = await accounts({ fresh })
      return ok({
        accounts: list,
        generated_at: new Date(now()).toISOString(),
      })
    }

    const keyIds = await keysFor(req, identity)
    const pg = deps.pg()

    if (match[1] === 'live') {
      const minutes = Math.min(Math.max(Number(url.searchParams.get('minutes')) || 10, 1), LIVE_MINUTES_MAX)
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), LIVE_LIMIT_MAX)
      const sinceIso = new Date(now() - minutes * 60_000).toISOString()
      const q = buildLiveQuery({ pg, sinceIso, limit })
      const sq = buildLiveSummaryQuery({ pg, sinceIso })
      const [rows, sum] = await Promise.all([deps.query(q.sql, q.params), deps.query(sq.sql, sq.params)])
      const { index } = await accounts()
      const agg = (sum && sum[0]) || {}
      return ok({
        minutes,
        generated_at: new Date(now()).toISOString(),
        items: (rows || []).map((r) => projectLiveRow(r, index)),
        summary: {
          requests: Number(agg.requests) || 0,
          success: Number(agg.success) || 0,
          accounts: Number(agg.accounts) || 0,
          model_mismatch: Number(agg.model_mismatch) || 0,
        },
      })
    }

    if (match[1] === 'logs') {
      const range = normalizeRange(url.searchParams.get('range') || '7d')
      if (!range) return bad(400, 'invalid_range', 'range must be 24h, 7d or 30d')
      if (!keyIds.length) return ok({ items: [], next_cursor: null, bound_keys: 0 })
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), LOG_LIMIT_MAX)
      const cAt = url.searchParams.get('cursor_created_at')
      const cId = url.searchParams.get('cursor_id')
      const cursor = cAt && cId && KEY_ID_RE.test(cId) ? { created_at: cAt, id: cId } : null
      const sinceIso = new Date(now() - RANGE_MS[range]).toISOString()
      const { sql, params } = buildLogsQuery({
        pg,
        keyIds,
        sinceIso,
        cursor,
        limit,
      })
      const rows = (await deps.query(sql, params)) || []
      const page = rows.slice(0, limit)
      const { index } = await accounts()
      const last = rows.length > limit ? page[page.length - 1] : null
      return ok({
        items: page.map((r) => projectLogRow(r, index)),
        next_cursor: last ? { created_at: last.created_at, id: String(last.id) } : null,
        bound_keys: keyIds.length,
      })
    }

    if (match[2]) {
      const requestId = decodeURIComponent(match[2])
      if (!keyIds.length) return bad(404, 'not_found', 'request not found')
      const own = buildOwnsRequestQuery({ pg, keyIds, requestId })
      const hit = await deps.query(own.sql, own.params)
      if (!hit?.length) return bad(404, 'not_found', 'request not found')
      const q = buildAttemptsQuery({ pg, requestId })
      const rows = (await deps.query(q.sql, q.params)) || []
      const { index } = await accounts()
      return ok({
        request_id: requestId,
        attempts: rows.map((a) => projectAttempt(a, index)),
      })
    }

    if (match[1] === 'stats') {
      const range = normalizeRange(url.searchParams.get('range') || '24h')
      if (!range) return bad(400, 'invalid_range', 'range must be 24h, 7d or 30d')
      if (!keyIds.length) return ok({ range, by_model: [], by_slot: [], bound_keys: 0 })
      const sinceIso = new Date(now() - RANGE_MS[range]).toISOString()
      const mq = buildStatsQuery({ pg, keyIds, sinceIso, dimension: 'model' })
      const sq = buildStatsQuery({ pg, keyIds, sinceIso, dimension: 'slot' })
      const [byModel, bySlotRaw] = await Promise.all([deps.query(mq.sql, mq.params), deps.query(sq.sql, sq.params)])
      const { index } = await accounts()
      const agg = (r) => ({
        requests: Number(r.requests) || 0,
        success: Number(r.success) || 0,
        input_tokens: Number(r.input_tokens) || 0,
        output_tokens: Number(r.output_tokens) || 0,
        cache_read_tokens: Number(r.cache_read_tokens) || 0,
        cost_usd: Number(r.cost_usd) || 0,
        model_mismatch: Number(r.model_mismatch) || 0,
      })
      const slotMap = new Map()
      for (const r of bySlotRaw || []) {
        const s = index.get(canonicalSlotKey(r.vm_id, r.via)) || null
        const name = s?.slot || '未分配'
        const prev = slotMap.get(name)
        const cur = agg(r)
        if (prev) for (const k of Object.keys(cur)) prev[k] += cur[k]
        else
          slotMap.set(name, {
            slot: s?.slot || null,
            account: s?.email || null,
            ...cur,
          })
      }
      return ok({
        range,
        bound_keys: keyIds.length,
        by_model: (byModel || []).map((r) => ({
          model: r.model || null,
          ...agg(r),
        })),
        by_slot: [...slotMap.values()].sort((a, b) => b.requests - a.requests),
      })
    }
    return false
  }
  handleGeminiViewer.viewerUsage = viewerUsage
  return handleGeminiViewer
}
