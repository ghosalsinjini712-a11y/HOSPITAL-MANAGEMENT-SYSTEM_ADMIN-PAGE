const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 3000;
const DB = process.env.DATABASE_URL;

let store;
if (DB) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: DB, ssl: /render\.com/.test(DB) ? { rejectUnauthorized: false } : false });
  store = {
    async init() {
      await pool.query('CREATE TABLE IF NOT EXISTS kv(key text PRIMARY KEY, value jsonb NOT NULL)');
      await pool.query('CREATE TABLE IF NOT EXISTS bookings(id bigint PRIMARY KEY, body jsonb NOT NULL)');
    },
    async getData() {
      const r = await pool.query("SELECT value FROM kv WHERE key='data'");
      if (!r.rowCount) return null;
      const b = await pool.query('SELECT body FROM bookings ORDER BY id');
      return Object.assign({}, r.rows[0].value, { bookings: b.rows.map(x => x.body) });
    },
    async putData(d) {
      const bookings = d.bookings || [];
      const rest = Object.assign({}, d); delete rest.bookings;
      const ex = await pool.query("SELECT 1 FROM kv WHERE key='data'");
      await pool.query("INSERT INTO kv(key,value) VALUES('data',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [rest]);
      if (!ex.rowCount) for (const b of bookings) await store.addBooking(b);
    },
    async addBooking(b) { await pool.query('INSERT INTO bookings(id,body) VALUES($1,$2) ON CONFLICT DO NOTHING', [b.id, b]); },
    async delBooking(id) { await pool.query('DELETE FROM bookings WHERE id=$1', [id]); }
  };
} else {
  console.log('WARNING: DATABASE_URL not set - using temporary in-memory storage.');
  let kv = null, bookings = [];
  store = {
    async init() {},
    async getData() { return kv ? Object.assign({}, kv, { bookings: bookings.slice().sort((a, b) => a.id - b.id) }) : null; },
    async putData(d) {
      const rest = Object.assign({}, d); delete rest.bookings;
      const first = !kv; kv = rest;
      if (first) (d.bookings || []).forEach(b => { if (!bookings.some(x => x.id === b.id)) bookings.push(b); });
    },
    async addBooking(b) { if (!bookings.some(x => x.id === b.id)) bookings.push(b); },
    async delBooking(id) { bookings = bookings.filter(b => String(b.id) !== String(id)); }
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 5e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    if (url === '/healthz') return send(res, 200, { ok: true });
    if (url === '/api/data' && req.method === 'GET') return send(res, 200, { data: await store.getData() });
    if (url === '/api/data' && req.method === 'PUT') {
      const b = await readBody(req);
      if (!b.data || typeof b.data !== 'object') return send(res, 400, { error: 'bad data' });
      await store.putData(b.data); return send(res, 200, { ok: true });
    }
    if (url === '/api/bookings' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.booking || b.booking.id == null) return send(res, 400, { error: 'bad booking' });
      await store.addBooking(b.booking); return send(res, 200, { ok: true });
    }
    const m = url.match(/^\/api\/bookings\/(.+)$/);
    if (m && req.method === 'DELETE') { await store.delBooking(decodeURIComponent(m[1])); return send(res, 200, { ok: true }); }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e); send(res, 500, { error: 'server error' });
  }
});

store.init().then(() => server.listen(PORT, () => console.log('Running on port ' + PORT)))
  .catch(e => { console.error('DB init failed', e); process.exit(1); });
