'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = process.env.PORT || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PUBLIC = fs.existsSync(path.join(ROOT, 'public'))
  ? path.join(ROOT, 'public')
  : ROOT;
const DB_PATH = path.join(ROOT, 'data', 'db.json');
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_SEC = 60 * 60 * 24 * 30; // 30 days

fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });

function loadDb() {
  try {
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  } catch {
    return { users: [], resets: [] };
  }
}
function saveDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

function scryptHash(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, s, 32).toString('hex');
  return { salt: s, hash };
}
function scryptVerify(password, salt, hash) {
  const h = crypto.scryptSync(password, salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(hash, 'hex'));
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function signToken(payload) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC }));
  const data = header + '.' + body;
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(data).digest();
  return data + '.' + b64url(sig);
}
function verifyToken(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const data = parts[0] + '.' + parts[1];
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(data).digest();
  const expected = b64url(sig);
  if (expected !== parts[2]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function getAuth(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m) return verifyToken(m[1].trim());
  // cookie fallback
  const cookie = req.headers.cookie || '';
  const cm = cookie.match(/(?:^|;\s*)nexbank_token=([^;]+)/);
  if (cm) return verifyToken(decodeURIComponent(cm[1]));
  return null;
}

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, emailVerified: !!u.emailVerified, createdAt: u.createdAt };
}

function mime(file) {
  const ext = path.extname(file).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.webmanifest': 'application/manifest+json',
  })[ext] || 'application/octet-stream';
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // SPA fallback
    const index = path.join(PUBLIC, 'index.html');
    if (fs.existsSync(index)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(index).pipe(res);
    }
    res.writeHead(404); return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': mime(file), 'Cache-Control': 'public, max-age=3600' });
  fs.createReadStream(file).pipe(res);
}

function sendEmailViaFormsubmit(to, subject, message) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({
      _subject: subject,
      _template: 'box',
      _captcha: 'false',
      name: 'NexBank',
      message,
    });
    const url = new URL('https://formsubmit.co/ajax/' + encodeURIComponent(to));
    const req = https.request({
      hostname: url.hostname,
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Origin': 'https://nexbank.app',
        'Referer': 'https://nexbank.app/',
      },
    }, (r) => {
      let data = '';
      r.on('data', (c) => data += c);
      r.on('end', () => {
        let json = {};
        try { json = JSON.parse(data); } catch {}
        const needsActivation = /activation|activate form/i.test(String(json.message || ''));
        const ok = r.statusCode >= 200 && r.statusCode < 300;
        resolve({ ok, needsActivation, status: r.statusCode, data: json });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.write(payload);
    req.end();
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    });
    return res.end();
  }

  try {
    // Health
    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, service: 'nexbank', time: new Date().toISOString() });
    }

    // Register
    if (pathname === '/api/auth/register' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!name) return sendJson(res, 400, { error: 'invalid_name' });
      if (!email || !email.includes('@')) return sendJson(res, 400, { error: 'invalid_email' });
      if (password.length < 8) return sendJson(res, 400, { error: 'password_too_short' });
      const db = loadDb();
      if (db.users.some((u) => u.email === email)) return sendJson(res, 409, { error: 'email_in_use' });
      const { salt, hash } = scryptHash(password);
      const user = {
        id: crypto.randomUUID(),
        name,
        email,
        salt,
        hash,
        emailVerified: false,
        verifyCode: String(Math.floor(100000 + Math.random() * 900000)),
        verifyExpires: Date.now() + 30 * 60 * 1000,
        data: null,
        createdAt: new Date().toISOString(),
      };
      db.users.push(user);
      saveDb(db);
      const token = signToken({ sub: user.id, email: user.email });
      // fire-and-forget confirmation email
      sendEmailViaFormsubmit(email, 'NexBank — código de confirmação',
        `Olá, ${name}!\n\nSeu código de confirmação NexBank é:\n\n${user.verifyCode}\n\nVale por 30 minutos.\n\n— NexBank`).catch(() => {});
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Set-Cookie': `nexbank_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TOKEN_TTL_SEC}`,
      });
      return res.end(JSON.stringify({ user: publicUser(user), token }));
    }

    // Login
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const db = loadDb();
      const user = db.users.find((u) => u.email === email);
      if (!user || !scryptVerify(password, user.salt, user.hash)) {
        return sendJson(res, 401, { error: 'invalid_credentials' });
      }
      const token = signToken({ sub: user.id, email: user.email });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Set-Cookie': `nexbank_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TOKEN_TTL_SEC}`,
      });
      return res.end(JSON.stringify({ user: publicUser(user), token }));
    }

    // Logout
    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Set-Cookie': 'nexbank_token=; Path=/; Max-Age=0',
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    // Me
    if (pathname === '/api/auth/me' && req.method === 'GET') {
      const auth = getAuth(req);
      if (!auth) return sendJson(res, 401, { error: 'unauthorized' });
      const db = loadDb();
      const user = db.users.find((u) => u.id === auth.sub);
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      return sendJson(res, 200, { user: publicUser(user) });
    }

    // Request email verification code
    if (pathname === '/api/auth/send-code' && req.method === 'POST') {
      const auth = getAuth(req);
      const body = await readBody(req);
      const db = loadDb();
      let user = auth ? db.users.find((u) => u.id === auth.sub) : null;
      const email = String(body.email || (user && user.email) || '').trim().toLowerCase();
      if (!email) return sendJson(res, 400, { error: 'invalid_email' });
      if (!user) user = db.users.find((u) => u.email === email);
      if (!user) return sendJson(res, 404, { error: 'not_found' });
      user.verifyCode = String(Math.floor(100000 + Math.random() * 900000));
      user.verifyExpires = Date.now() + 30 * 60 * 1000;
      user.emailVerified = false;
      saveDb(db);
      const sent = await sendEmailViaFormsubmit(user.email, 'NexBank — código de confirmação',
        `Olá, ${user.name}!\n\nSeu código NexBank é:\n\n${user.verifyCode}\n\nDigite no app/site em Lembretes por e-mail.\nVale 30 minutos.\n\n— NexBank`);
      return sendJson(res, 200, { ok: true, needsActivation: !!sent.needsActivation });
    }

    // Verify email code
    if (pathname === '/api/auth/verify-code' && req.method === 'POST') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const code = String(body.code || '').trim();
      const db = loadDb();
      const user = db.users.find((u) => u.email === email);
      if (!user) return sendJson(res, 404, { error: 'not_found' });
      if (!user.verifyCode || String(user.verifyCode) !== code) return sendJson(res, 400, { error: 'invalid_code' });
      if (user.verifyExpires && Date.now() > user.verifyExpires) return sendJson(res, 400, { error: 'code_expired' });
      user.emailVerified = true;
      user.verifyCode = '';
      user.verifyExpires = 0;
      saveDb(db);
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }

    // Forgot password
    if (pathname === '/api/auth/forgot' && req.method === 'POST') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const db = loadDb();
      const user = db.users.find((u) => u.email === email);
      // always ok (don't leak existence)
      if (user) {
        const code = String(Math.floor(100000 + Math.random() * 900000));
        db.resets = (db.resets || []).filter((r) => r.email !== email);
        db.resets.push({ email, code, expires: Date.now() + 30 * 60 * 1000 });
        saveDb(db);
        await sendEmailViaFormsubmit(email, 'NexBank — redefinir senha',
          `Olá, ${user.name}!\n\nCódigo para redefinir sua senha:\n\n${code}\n\nVale 30 minutos.\n\n— NexBank`);
      }
      return sendJson(res, 200, { ok: true });
    }

    // Reset password with code
    if (pathname === '/api/auth/reset' && req.method === 'POST') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const code = String(body.code || body.token || '').trim();
      const password = String(body.password || '');
      if (password.length < 8) return sendJson(res, 400, { error: 'password_too_short' });
      const db = loadDb();
      const reset = (db.resets || []).find((r) => r.email === email && String(r.code) === code);
      if (!reset || reset.expires < Date.now()) return sendJson(res, 400, { error: 'reset_expired' });
      const user = db.users.find((u) => u.email === email);
      if (!user) return sendJson(res, 404, { error: 'not_found' });
      const { salt, hash } = scryptHash(password);
      user.salt = salt;
      user.hash = hash;
      db.resets = db.resets.filter((r) => r.email !== email);
      saveDb(db);
      return sendJson(res, 200, { ok: true });
    }

    // Sync data GET
    if (pathname === '/api/data' && req.method === 'GET') {
      const auth = getAuth(req);
      if (!auth) return sendJson(res, 401, { error: 'unauthorized' });
      const db = loadDb();
      const user = db.users.find((u) => u.id === auth.sub);
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      return sendJson(res, 200, { data: user.data || null, updatedAt: user.dataUpdatedAt || null });
    }

    // Sync data PUT
    if (pathname === '/api/data' && req.method === 'PUT') {
      const auth = getAuth(req);
      if (!auth) return sendJson(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      const db = loadDb();
      const user = db.users.find((u) => u.id === auth.sub);
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      user.data = body.data || body;
      user.dataUpdatedAt = new Date().toISOString();
      saveDb(db);
      return sendJson(res, 200, { ok: true, updatedAt: user.dataUpdatedAt });
    }

    // Static site
    return serveStatic(req, res, pathname);
  } catch (e) {
    console.error(e);
    return sendJson(res, 500, { error: 'server_error', message: String(e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`NexBank server on http://${HOST}:${PORT}`);
  console.log(`Web app: open this URL in browser`);
  console.log(`DB file: ${DB_PATH}`);
});
