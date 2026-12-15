const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const DB = process.env.DATABASE_URL;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';

if (!DB) throw new Error('DATABASE_URL environment variable is required.');
if (!ADMIN_EMAIL || !ADMIN_PASSWORD || !SESSION_SECRET || SESSION_SECRET.length < 32) {
  throw new Error('Set ADMIN_EMAIL, ADMIN_PASSWORD and SESSION_SECRET (at least 32 characters) in Render environment variables.');
}

const pool = new Pool({
  connectionString: DB,
  ssl: /render\.com/.test(DB) ? { rejectUnauthorized: false } : false,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

function send(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}
function makeSession() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + 8 * 60 * 60 * 1000 })).toString('base64url');
  return payload + '.' + sign(payload);
}
function validSession(req) {
  const cookie = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('arogya_session='));
  if (!cookie) return false;
  const token = decodeURIComponent(cookie.slice('arogya_session='.length));
  const parts = token.split('.');
  if (parts.length !== 2 || !safeEqual(sign(parts[0]), parts[1])) return false;
  try { return JSON.parse(Buffer.from(parts[0], 'base64url').toString()).exp > Date.now(); }
  catch { return false; }
}
function setSession(res, token) {
  res.setHeader('Set-Cookie', `arogya_session=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=28800`);
}
function clearSession(res) {
  res.setHeader('Set-Cookie', 'arogya_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
}
async function init() {
  await pool.query(`CREATE TABLE IF NOT EXISTS app_state (
    id integer PRIMARY KEY CHECK (id = 1),
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS bookings (
    id text PRIMARY KEY,
    body jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  // Upgrade the previous schema's numeric booking IDs to text IDs.
  await pool.query('ALTER TABLE bookings ALTER COLUMN id TYPE text USING id::text');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()');
  // One-time migration from the earlier version's tables, if present.
  const legacy = await pool.query("SELECT to_regclass('public.kv') AS kv, to_regclass('public.bookings') AS bookings");
  const exists = await pool.query('SELECT 1 FROM app_state WHERE id=1');
  if (!exists.rowCount && legacy.rows[0].kv) {
    const old = await pool.query("SELECT value FROM kv WHERE key='data'");
    if (old.rowCount) {
      await pool.query('INSERT INTO app_state(id,data) VALUES(1,$1) ON CONFLICT(id) DO NOTHING', [old.rows[0].value]);
    }
  }
  if (legacy.rows[0].bookings) {
    const oldBookings = await pool.query('SELECT body FROM bookings');
    for (const row of oldBookings.rows) {
      if (row.body && row.body.id != null) {
        await pool.query('INSERT INTO bookings(id,body) VALUES($1,$2) ON CONFLICT(id) DO NOTHING',
          [String(row.body.id), row.body]);
      }
    }
  }
}
async function getAllData() {
  const state = await pool.query('SELECT data FROM app_state WHERE id=1');
  const bookings = await pool.query('SELECT body FROM bookings ORDER BY created_at DESC');
  const data = state.rowCount ? state.rows[0].data : {};
  return { ...data, bookings: bookings.rows.map(row => row.body) };
}
async function requireAdmin(req, res) {
  if (!validSession(req)) {
    send(res, 401, { error: 'Admin login required' });
    return false;
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;

    if (req.method === 'GET' && (route === '/' || route === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin'
      });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    if (req.method === 'GET' && route === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && route === '/api/public') {
      const state = await pool.query('SELECT data FROM app_state WHERE id=1');
      const data = state.rowCount ? state.rows[0].data : {};
      return send(res, 200, { data: { departments: data.departments, services: data.services } });
    }
    if (req.method === 'POST' && route === '/api/login') {
      const body = await readBody(req);
      if (!safeEqual(String(body.email || '').trim().toLowerCase(), ADMIN_EMAIL) ||
          !safeEqual(String(body.password || ''), ADMIN_PASSWORD)) {
        return send(res, 401, { error: 'Invalid credentials' });
      }
      setSession(res, makeSession());
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && route === '/api/logout') {
      clearSession(res);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && route === '/api/public/bookings') {
      const body = await readBody(req);
      const booking = body.booking;
      if (!booking || booking.id == null || !booking.patient || !booking.date || !booking.ref) {
        return send(res, 400, { error: 'Invalid booking details' });
      }
      await pool.query('INSERT INTO bookings(id,body) VALUES($1,$2) ON CONFLICT(id) DO NOTHING',
        [String(booking.id), booking]);
      return send(res, 201, { ok: true });
    }
    if (route.startsWith('/api/')) {
      if (!(await requireAdmin(req, res))) return;
      if (req.method === 'GET' && route === '/api/data') {
        return send(res, 200, { data: await getAllData() });
      }
      if (req.method === 'PUT' && route === '/api/data') {
        const body = await readBody(req);
        if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
          return send(res, 400, { error: 'Invalid data' });
        }
        const state = { ...body.data };
        delete state.bookings;
        await pool.query(
          `INSERT INTO app_state(id,data,updated_at) VALUES(1,$1,now())
           ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`,
          [state]
        );
        return send(res, 200, { ok: true });
      }
      const match = route.match(/^\/api\/bookings\/([^/]+)$/);
      if (req.method === 'DELETE' && match) {
        await pool.query('DELETE FROM bookings WHERE id=$1', [decodeURIComponent(match[1])]);
        return send(res, 200, { ok: true });
      }
    }
    return send(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error('Request failed:', error.message);
    return send(res, 500, { error: 'Server error' });
  }
});

init().then(() => server.listen(PORT, () => console.log(`Arogya server listening on ${PORT}`)))
  .catch(error => { console.error('Database initialization failed:', error); process.exit(1); });

process.on('SIGTERM', async () => {
  await pool.end();
  process.exit(0);
});
