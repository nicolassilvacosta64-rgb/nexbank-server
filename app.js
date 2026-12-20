/* NexBank — app logic (offline, localStorage) */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const uid = () => Math.random().toString(36).slice(2, 9);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KEY = 'nexbank.v1';
const AUTH_KEY = 'nexbank.auth';
const TOKEN_KEY = 'nexbank.token';
// Cloud server: on website uses same origin; on APK uses configured host
const CLOUD_HOST = 'https://nexbank-jgc7.onrender.com';
const API_ORIGIN = (location.protocol === 'http:' || location.protocol === 'https:')
  ? ''
  : CLOUD_HOST;
const apiUrl = (path) => `${API_ORIGIN}${path}`;
const getToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (_) { return ''; } };
const setToken = (t) => { try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch (_) {} };
async function api(path, { method = 'GET', body, auth = true } = {}) {
  const url = apiUrl(path);
  const payload = body != null ? JSON.stringify(body) : '{}';
  // Prefer native bridge on Android APK (file:// blocks or fails on plain fetch)
  if (window.AndroidBridge && typeof AndroidBridge.httpPost === 'function' && method !== 'GET') {
    try {
      const raw = String(AndroidBridge.httpPost(url, payload) || '');
      if (raw.startsWith('ERR:')) throw new Error(raw.slice(4));
      if (raw.startsWith('OK:')) {
        const nl = raw.indexOf('\n');
        const status = parseInt(raw.slice(3, nl < 0 ? undefined : nl), 10) || 0;
        const bodyText = nl < 0 ? '' : raw.slice(nl + 1);
        let d = {};
        try { d = JSON.parse(bodyText || '{}'); } catch (_) { d = { message: bodyText }; }
        return { r: { ok: status >= 200 && status < 300, status }, d };
      }
    } catch (e) {
      // fall through to fetch
    }
  }
  const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
  if (auth) {
    const t = getToken();
    if (t) headers.Authorization = 'Bearer ' + t;
  }
  const r = await fetch(url, {
    method,
    headers,
    credentials: 'include',
    body: body != null ? JSON.stringify(body) : undefined,
  });
  let d = {};
  try { d = await r.json(); } catch (_) {}
  return { r, d };
}
async function cloudAvailable() {
  try {
    const { r } = await api('/api/health', { auth: false });
    return r.ok;
  } catch (_) { return false; }
}
async function syncDataToCloud() {
  if (!getToken()) return false;
  try {
    const { r } = await api('/api/data', { method: 'PUT', body: { data: S } });
    return r.ok;
  } catch (_) { return false; }
}
async function pullDataFromCloud() {
  if (!getToken()) return false;
  try {
    const { r, d } = await api('/api/data');
    if (!r.ok || !d.data) return false;
    const hasRemote = (d.data.txs && d.data.txs.length) || (d.data.accounts && d.data.accounts.length);
    if (hasRemote) {
      S = d.data;
      save();
      return true;
    }
    return false;
  } catch (_) { return false; }
}

/* ---------------- local auth (offline) ---------------- */
const authLoad = () => {
  try { return JSON.parse(localStorage.getItem(AUTH_KEY)) || null; } catch (_) { return null; }
};
const authSave = (obj) => {
  try { localStorage.setItem(AUTH_KEY, JSON.stringify(obj)); } catch (_) { /* storage may be restricted */ }
};
const authClearSession = () => {
  const a = authLoad();
  if (a) { a.loggedIn = false; authSave(a); }
};
async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const saltBuf = enc.encode(String(salt));
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBuf, iterations: 120000, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return Array.from(new Uint8Array(bits)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
function makeSalt() {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

async function sendAppEmail(toEmail, subject, message) {
  const email = String(toEmail || '').trim().toLowerCase();
  if (!email || !email.includes('@')) return { ok: false, error: 'invalid_email' };
  const url = 'https://formsubmit.co/ajax/' + encodeURIComponent(email);
  const bodyObj = {
    _subject: subject,
    _template: 'box',
    _captcha: 'false',
    name: 'NexBank',
    message: message,
  };
  const body = JSON.stringify(bodyObj);

  // 1) Native Android bridge (bypasses file:// / CORS limits)
  try {
    if (window.AndroidBridge && typeof AndroidBridge.httpPost === 'function') {
      const raw = String(AndroidBridge.httpPost(url, body) || '');
      if (raw.startsWith('ERR:')) return { ok: false, error: 'network', detail: raw.slice(4) };
      if (raw.startsWith('OK:')) {
        const nl = raw.indexOf('\n');
        const status = parseInt(raw.slice(3, nl < 0 ? undefined : nl), 10) || 0;
        const bodyText = nl < 0 ? '' : raw.slice(nl + 1);
        let inner = {};
        try { inner = JSON.parse(bodyText || '{}'); } catch (_) { inner = { message: bodyText }; }
        const success = inner.success === true || inner.success === 'true';
        const needsActivation = /activation|activate form/i.test(String(inner.message || bodyText || ''));
        if ((status >= 200 && status < 300) && (success || needsActivation || !bodyText)) {
          return { ok: true, data: inner, needsActivation, status };
        }
        if (needsActivation) return { ok: true, data: inner, needsActivation, status };
        return { ok: false, error: inner.message || 'send_failed', data: inner, status };
      }
      return { ok: false, error: 'bridge_failed', detail: raw };
    }
  } catch (e) {
    /* fall through to fetch */
  }

  // 2) Browser fetch fallback
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body,
    });
    let d = {};
    try { d = await r.json(); } catch (_) {}
    const success = d.success === true || d.success === 'true';
    const needsActivation = /activation|activate form|html files/i.test(String(d.message || ''));
    if (r.ok && (success || needsActivation)) return { ok: true, data: d, needsActivation };
    if (/html files/i.test(String(d.message || ''))) {
      return { ok: false, error: 'webview_blocked', data: d };
    }
    return { ok: false, error: d.message || 'send_failed', status: r.status, data: d };
  } catch (e) {
    return { ok: false, error: 'network', detail: String(e && e.message || e) };
  }
}
function makeCode(len = 6) {
  const n = Math.floor(Math.random() * Math.pow(10, len));
  return String(n).padStart(len, '0');
}
function recoveryLoad() {
  try { return JSON.parse(localStorage.getItem('nexbank.recovery')) || null; } catch (_) { return null; }
}
function recoverySave(obj) {
  try {
    if (!obj) localStorage.removeItem('nexbank.recovery');
    else localStorage.setItem('nexbank.recovery', JSON.stringify(obj));
  } catch (_) {}
}


/* ---------------- formatting ---------------- */
const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const brl0 = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });
const fmt = (v) => brl.format(Number(v) || 0);
const fmt0 = (v) => brl0.format(Number(v) || 0);
const fmtShort = (v) => {
  const a = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (a >= 1e6) return sign + 'R$ ' + (a / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace('.', ',') + ' mi';
  if (a >= 1e3) return sign + 'R$ ' + (a / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace('.', ',') + ' mil';
  return sign + 'R$ ' + Math.round(a);
};
const parseMoney = (s) => {
  if (typeof s === 'number') return s;
  let t = String(s || '').replace(/[^\d,.-]/g, '');
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  else if ((t.match(/\./g) || []).length > 1) t = t.replace(/\./g, '');
  const n = parseFloat(t);
  return isNaN(n) ? 0 : n;
};
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const MONTHS_LONG = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const WEEK = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const iso = (d) => d.toISOString().slice(0, 10);
const today = () => iso(new Date());
const dateLabel = (s) => {
  const d = new Date(s + 'T12:00:00');
  const t = new Date(); t.setHours(12, 0, 0, 0);
  const diff = Math.round((t - d) / 864e5);
  if (diff === 0) return 'Hoje';
  if (diff === 1) return 'Ontem';
  return WEEK[d.getDay()] + ', ' + d.getDate() + ' ' + MONTHS[d.getMonth()];
};
const dayMonth = (s) => { const d = new Date(s + 'T12:00:00'); return d.getDate() + ' ' + MONTHS[d.getMonth()]; };

/* ---------------- domain ---------------- */
const CATS = {
  salario: { label: 'Salário', letter: 'S', kind: 'in' },
  freela: { label: 'Freelance', letter: 'F', kind: 'in' },
  rendimentos: { label: 'Rendimentos', letter: 'R', kind: 'in' },
  moradia: { label: 'Moradia', letter: 'M' },
  mercado: { label: 'Mercado', letter: 'C' },
  alimentacao: { label: 'Restaurantes', letter: 'R' },
  transporte: { label: 'Transporte', letter: 'T' },
  assinaturas: { label: 'Assinaturas', letter: 'A' },
  saude: { label: 'Saúde', letter: 'S' },
  lazer: { label: 'Lazer', letter: 'L' },
  educacao: { label: 'Educação', letter: 'E' },
  compras: { label: 'Compras', letter: 'C' },
  servicos: { label: 'Serviços', letter: 'S' },
  investimento: { label: 'Aporte', letter: 'I' },
  outros: { label: 'Outros', letter: 'O' },
};
const ACCT_TYPES = {
  checking: { label: 'Conta corrente', short: 'Corrente', icon: 'bank' },
  savings: { label: 'Poupança / Reserva', short: 'Reserva', icon: 'piggy' },
  credit: { label: 'Cartão de crédito', short: 'Cartão', icon: 'card', debt: true },
  cash: { label: 'Carteira', short: 'Carteira', icon: 'wallet' },
  investment: { label: 'Corretora', short: 'Investimentos', icon: 'chart' },
};
const ASSET_TYPES = ['checking', 'savings', 'cash', 'investment'];
const CLASSES = {
  acoes: { label: 'Ações', color: '#FF3D4D' },
  fiis: { label: 'Fundos imobiliários', color: '#B0101F' },
  renda: { label: 'Renda fixa', color: '#8E8E99' },
  crypto: { label: 'Cripto', color: '#F5B942' },
  exterior: { label: 'Exterior', color: '#5B8DEF' },
};

/* ---------------- seed ---------------- */
function seed() {
  const d = (n) => { const x = new Date(); x.setDate(x.getDate() - n); return iso(x); };
  const accounts = [
    { id: 'a1', name: 'Conta principal', inst: 'Apex Bank', type: 'checking', balance: 12480.35 },
    { id: 'a2', name: 'Reserva de emergência', inst: 'NexBank', type: 'savings', balance: 32000 },
    { id: 'a3', name: 'Cartão Black', inst: 'Apex Bank', type: 'credit', balance: 4280.9, limit: 18000 },
    { id: 'a4', name: 'Carteira', inst: 'Dinheiro', type: 'cash', balance: 420 },
  ];
  const holdings = [
    { id: 'h1', ticker: 'PETR4', name: 'Petrobras PN', cls: 'acoes', qty: 400, avg: 31.2, price: 38.75 },
    { id: 'h2', ticker: 'ITUB4', name: 'Itaú Unibanco PN', cls: 'acoes', qty: 300, avg: 28.4, price: 33.1 },
    { id: 'h3', ticker: 'VALE3', name: 'Vale ON', cls: 'acoes', qty: 150, avg: 64.9, price: 59.8 },
    { id: 'h4', ticker: 'KNRI11', name: 'Kinea Renda Imobiliária', cls: 'fiis', qty: 120, avg: 132.5, price: 141.9 },
    { id: 'h5', ticker: 'MXRF11', name: 'Maxi Renda FII', cls: 'fiis', qty: 900, avg: 10.1, price: 10.35 },
    { id: 'h6', ticker: 'TSELIC', name: 'Tesouro Selic 2029', cls: 'renda', qty: 25, avg: 1000, price: 1042.3 },
    { id: 'h7', ticker: 'BTC', name: 'Bitcoin', cls: 'crypto', qty: 0.085, avg: 295000, price: 352000 },
  ];
  const bills = [
    { id: 'b1', name: 'Aluguel', amount: 2100, due: 5, paid: true },
    { id: 'b2', name: 'Energia elétrica', amount: 248.7, due: 10, paid: true },
    { id: 'b3', name: 'Internet fibra', amount: 129.9, due: 12, paid: false },
    { id: 'b4', name: 'Plano de saúde', amount: 486, due: 18, paid: false },
    { id: 'b5', name: 'Streaming + música', amount: 55.9, due: 22, paid: false },
    { id: 'b6', name: 'Academia', amount: 139, due: 25, paid: false },
  ];
  const txs = [
    { id: 't1', date: d(0), desc: 'Café da manhã', cat: 'alimentacao', account: 'a1', amount: -24.5 },
    { id: 't2', date: d(0), desc: 'Uber', cat: 'transporte', account: 'a3', amount: -38.9 },
    { id: 't3', date: d(1), desc: 'Supermercado Pão de Açúcar', cat: 'mercado', account: 'a1', amount: -612.4 },
    { id: 't4', date: d(1), desc: 'Cinema', cat: 'lazer', account: 'a3', amount: -92 },
    { id: 't5', date: d(2), desc: 'Salário', cat: 'salario', account: 'a1', amount: 9800 },
    { id: 't6', date: d(2), desc: 'Farmácia', cat: 'saude', account: 'a1', amount: -87.3 },
    { id: 't7', date: d(3), desc: 'Posto Shell', cat: 'transporte', account: 'a3', amount: -220 },
    { id: 't8', date: d(4), desc: 'Projeto freelance', cat: 'freela', account: 'a1', amount: 2400 },
    { id: 't9', date: d(5), desc: 'Netflix', cat: 'assinaturas', account: 'a3', amount: -55.9 },
    { id: 't10', date: d(5), desc: 'Aporte KNRI11', cat: 'investimento', account: 'a1', amount: -1500 },
    { id: 't11', date: d(7), desc: 'Almoço no escritório', cat: 'alimentacao', account: 'a1', amount: -46 },
    { id: 't12', date: d(8), desc: 'Amazon — fone bluetooth', cat: 'compras', account: 'a3', amount: -349.9 },
    { id: 't13', date: d(9), desc: 'Energia elétrica', cat: 'moradia', account: 'a1', amount: -248.7 },
    { id: 't14', date: d(10), desc: 'Livraria', cat: 'educacao', account: 'a1', amount: -119.8 },
    { id: 't15', date: d(12), desc: 'Jantar com amigos', cat: 'alimentacao', account: 'a3', amount: -218.4 },
    { id: 't16', date: d(14), desc: 'Dividendos KNRI11', cat: 'rendimentos', account: 'a1', amount: 132.4 },
    { id: 't17', date: d(16), desc: 'Aluguel', cat: 'moradia', account: 'a1', amount: -2100 },
    { id: 't18', date: d(18), desc: 'Academia', cat: 'saude', account: 'a1', amount: -139 },
    { id: 't19', date: d(21), desc: 'Combustível', cat: 'transporte', account: 'a3', amount: -187.5 },
    { id: 't20', date: d(24), desc: 'Salário', cat: 'salario', account: 'a1', amount: 9800 },
    { id: 't21', date: d(26), desc: 'Mercado', cat: 'mercado', account: 'a1', amount: -489.2 },
    { id: 't22', date: d(28), desc: 'Aporte Tesouro Selic', cat: 'investimento', account: 'a1', amount: -2000 },
    { id: 't23', date: d(31), desc: 'Presente aniversário', cat: 'compras', account: 'a3', amount: -260 },
    { id: 't24', date: d(34), desc: 'Restaurante japonês', cat: 'alimentacao', account: 'a3', amount: -164.9 },
  ];
  return {
    profile: { name: 'Nícolas' },
    accounts, holdings, bills, txs,
    history: buildHistory(78, accounts, holdings),
  };
}

function emptyState() {
  return {
    profile: { name: '' },
    accounts: [],
    holdings: [],
    bills: [],
    txs: [],
    history: [],
  };
}

function isDemoState(s) {
  const ids = (items, prefix, count) => Array.isArray(items) && items.length === count && items.every((x) => /^\w+$/.test(x.id) && x.id.startsWith(prefix));
  return s && s.profile && s.profile.name === 'Nícolas'
    && ids(s.accounts, 'a', 4) && ids(s.holdings, 'h', 7)
    && ids(s.bills, 'b', 6) && ids(s.txs, 't', 24);
}

function portfolioValue(s) { return s.holdings.reduce((a, h) => a + h.qty * h.price, 0); }
function portfolioCost(s) { return s.holdings.reduce((a, h) => a + h.qty * h.avg, 0); }
function assetsTotal(s) {
  return s.accounts.filter((a) => ASSET_TYPES.includes(a.type)).reduce((a, x) => a + x.balance, 0) + portfolioValue(s);
}
function debtsTotal(s) { return s.accounts.filter((a) => a.type === 'credit').reduce((a, x) => a + x.balance, 0); }
function netWorth(s) { return assetsTotal(s) - debtsTotal(s); }

function buildHistory(months, accounts, holdings) {
  const nw = assetsTotal({ accounts, holdings }) - accounts.filter((a) => a.type === 'credit').reduce((a, x) => a + x.balance, 0);
  const out = [];
  const now = new Date();
  let v = nw;
  for (let i = 0; i < months; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    out.unshift({ m: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, v: Math.round(v) });
    const g = 0.007 + 0.011 * Math.abs(Math.sin(i * 1.7));
    v = v / (1 + g);
  }
  for (let k = 0; k < out.length - 2; k++) out[k].v = Math.round(out[k].v * (1 + 0.018 * Math.sin(k * 1.9)));
  out[out.length - 1].v = Math.round(nw);
  return out;
}

const moneyIn = (v) => (v ? Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '');

/* ---------------- state ---------------- */
let S;
try { S = JSON.parse(localStorage.getItem(KEY)) || emptyState(); } catch (e) { S = emptyState(); }
let migratedDemo = false;
if (isDemoState(S)) { S = emptyState(); migratedDemo = true; }
if (!S.history || !S.history.length) S.history = buildHistory(6, S.accounts, S.holdings);
if (!S.profile) S.profile = { name: '' };
if (S.profile.monthlyGoal == null) S.profile.monthlyGoal = 0;
if (S.profile.name === 'Nícolas') S.profile.name = '';
const save = () => {
  try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { }
  if (getToken()) {
    clearTimeout(window.__nexSyncTimer);
    window.__nexSyncTimer = setTimeout(() => { syncDataToCloud().catch(() => {}); }, 800);
  }
};
if (migratedDemo) save();
try {
  const a = JSON.parse(localStorage.getItem('nexbank.auth') || 'null');
  if (a && a.email && !S.profile.email) S.profile.email = a.email;
  if (a && a.name && !S.profile.name) S.profile.name = a.name;
} catch (_) {}
const liveHistory = () => {
  const h = S.history.map((x) => ({ ...x }));
  const key = today().slice(0, 7);
  const last = h[h.length - 1];
  if (last && last.m === key) last.v = Math.round(netWorth(S));
  return h;
};

let VIEW = 'home';
let chartRange = 6;

/* ---------------- icons ---------------- */
const ICONS = {
  bank: '<path d="M3 21h18"/><path d="M5 21V10l7-5 7 5v11"/><path d="M9 21v-6h6v6"/><path d="M9 13h.01M12 13h.01M15 13h.01"/>',
  piggy: '<path d="M19 11a5 5 0 0 0-4.5-4.9V5a1 1 0 0 0-1-1h-3a1 1 0 0 0-1 1v1.1A5 5 0 0 0 5 11v2l-2 1.5V17h2.2L6 21h3l.5-2h5l.5 2h3l.8-2.5H21v-2.5L19 13z"/><circle cx="15.5" cy="11.5" r="1"/>',
  card: '<rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M2 10h20"/><path d="M6 15h4"/>',
  wallet: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H18a2 2 0 0 1 2 2v1h-5.5a2.5 2.5 0 0 0 0 5H20v2a2 2 0 0 1-2 2H5.5A2.5 2.5 0 0 1 3 14.5z"/><circle cx="16.5" cy="12" r="1"/>',
  chart: '<path d="M4 19V10"/><path d="M10 19V5"/><path d="M16 19v-7"/><path d="M22 19V8"/><path d="M3 19h19"/>',
  bell: '<path d="M6 16v-5a6 6 0 1 1 12 0v5"/><path d="M5 16h14"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  download: '<path d="M12 4v12"/><path d="m7 12 5 5 5-5"/><path d="M5 20h14"/>',
  upload: '<path d="M12 20V8"/><path d="m7 12 5-5 5 5"/><path d="M5 4h14"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><path d="M12 8h.01"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  arrowup: '<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>',
  arrowdown: '<path d="M12 5v14"/><path d="m6 13 6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-3.2-3.2"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  sparkles: '<path d="M12 3l1.6 4.2L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.8z"/><path d="M19 14l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  /* semantic home tiles */
  finance: '<path d="M4 18V7"/><path d="M9 18V4"/><path d="M14 18v-6"/><path d="M19 18V9"/><path d="M3 18h17"/><path d="M16 6l3 3 3-3" stroke-width="1.6"/>',
  accounts: '<path d="M3 21h18"/><path d="M5 21V9.5L12 5l7 4.5V21"/><path d="M9 21v-5h6v5"/><rect x="9.5" y="11" width="2" height="2" rx=".3"/><rect x="12.5" y="11" width="2" height="2" rx=".3"/>',
  bills: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6M9 11h6M9 15h4"/><circle cx="16.5" cy="15.5" r="3.2"/><path d="m15.3 15.5 1 1 1.7-2"/>',
  invest: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
  newtx: '<rect x="4" y="3" width="12" height="18" rx="2"/><path d="M8 8h4M8 12h4M8 16h2"/><circle cx="17" cy="17" r="4.2"/><path d="M17 15v4M15 17h4"/>',
  remind: '<path d="M6 15v-4.5a6 6 0 1 1 12 0V15"/><path d="M5 15h14l1 2H4z"/><path d="M10 19a2 2 0 0 0 4 0"/><path d="M18 5l1.5-1.5M20.5 8H22"/>',
  money: '<circle cx="12" cy="12" r="9"/><path d="M12 7v10"/><path d="M15 9.5c0-1.2-1.3-2-3-2s-3 .8-3 2 1.3 1.8 3 2.2 3 1 3 2.3-1.3 2-3 2-3-.8-3-2"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  logout: '<path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/>',
};

const icon = (n, cls = '') => `<svg class="${cls}" viewBox="0 0 24 24">${ICONS[n] || ''}</svg>`;

/* ---------------- charts ---------------- */
function lineChart(data, w = 340, h = 118) {
  if (!data.length) return '';
  const vals = data.map((d) => d.v);
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pad = 10;
  const X = (i) => pad + (i * (w - pad * 2)) / Math.max(1, data.length - 1);
  const Y = (v) => h - pad - ((v - min) / span) * (h - pad * 2);
  const pts = data.map((d, i) => [X(i), Y(d.v)]);
  let path = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i], p1 = pts[i + 1];
    const cx = (p0[0] + p1[0]) / 2;
    path += ` C${cx},${p0[1]} ${cx},${p1[1]} ${p1[0]},${p1[1]}`;
  }
  const area = `${path} L${pts[pts.length - 1][0]},${h} L${pts[0][0]},${h} Z`;
  const last = pts[pts.length - 1];
  const labels = data.map((d, i) => {
    const [y, m] = d.m.split('-');
    return `<text x="${X(i)}" y="${h + 2}" fill="#6E6E79" font-size="9" text-anchor="middle" font-family="Inter">${MONTHS[+m - 1]}</text>`;
  }).join('');
  return `<svg class="chart" viewBox="0 0 ${w} ${h + 12}" preserveAspectRatio="none" role="img">
    <defs>
      <linearGradient id="ln" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#FF3D4D" stop-opacity=".38"/>
        <stop offset="100%" stop-color="#FF3D4D" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="st" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#A80F1D"/><stop offset="100%" stop-color="#FF3D4D"/>
      </linearGradient>
    </defs>
    <path d="${area}" fill="url(#ln)"/>
    <path d="${path}" fill="none" stroke="url(#st)" stroke-width="2.6" stroke-linecap="round"/>
    <circle cx="${last[0]}" cy="${last[1]}" r="4.5" fill="#FF3D4D" stroke="#0B0B0D" stroke-width="2.5"/>
    ${labels}
  </svg>`;
}

function donut(data, size = 132) {
  const total = data.reduce((a, d) => a + d.v, 0) || 1;
  const r = 46, c = 2 * Math.PI * r;
  let off = 0;
  const rings = data.map((d) => {
    const len = (d.v / total) * c;
    const el = `<circle cx="66" cy="66" r="${r}" fill="none" stroke="${d.color}" stroke-width="13"
      stroke-dasharray="${Math.max(0, len - 3)} ${c - Math.max(0, len - 3)}" stroke-dashoffset="${-off}"
      transform="rotate(-90 66 66)" stroke-linecap="round"/>`;
    off += len;
    return el;
  }).join('');
  return `<svg viewBox="0 0 132 132" width="${size}" height="${size}">
    <circle cx="66" cy="66" r="${r}" fill="none" stroke="rgba(255,255,255,.05)" stroke-width="13"/>
    ${rings}
  </svg>`;
}

/* ---------------- views ---------------- */
function render() {
  renderHome();
  renderAccounts();
  renderTx();
  renderInvest();
  renderMore();
  $$('.tab[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === VIEW));
}

function accountById(id) { return S.accounts.find((a) => a.id === id); }

function renderHome() {
  const nw = netWorth(S), assets = assetsTotal(S), debts = debtsTotal(S);
  const markStyle = S.profile.avatar
    ? `background-image:url('${esc(S.profile.avatar)}');background-size:cover;background-position:center`
    : 'background-image:none;background:var(--red-soft);display:grid;place-items:center;color:var(--red-2);font-weight:800;font-size:20px';
  const hist = liveHistory();
  const prev = hist[hist.length - 2] ? hist[hist.length - 2].v : nw;
  const delta = prev ? ((nw - prev) / Math.abs(prev)) * 100 : 0;
  const recent = [...S.txs].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, 5);
  const thisMonth = today().slice(0, 7);
  const spent = S.txs.filter((t) => t.date.slice(0, 7) === thisMonth && t.amount < 0 && t.cat !== 'investimento').reduce((a, t) => a + Math.abs(t.amount), 0);
  const income = S.txs.filter((t) => t.date.slice(0, 7) === thisMonth && t.amount > 0).reduce((a, t) => a + t.amount, 0);
  const billsOpen = S.bills.filter((b) => !b.paid).sort((a, b) => a.due - b.due);
  const rangeData = hist.slice(-chartRange);
  const insight = dailyInsight();
  const monthlyGoal = Number(S.profile.monthlyGoal) || 0;
  const budgetBase = monthlyGoal > 0 ? monthlyGoal : (income > 0 ? income : Math.max(spent, 1));
  const budgetPct = Math.min(100, Math.round((spent / budgetBase) * 100));
  const budgetClass = monthlyGoal > 0
    ? (spent <= monthlyGoal * 0.7 ? 'ok' : spent <= monthlyGoal ? 'warn' : '')
    : (income <= 0 ? (spent > 0 ? 'warn' : 'ok') : (spent <= income * 0.7 ? 'ok' : spent <= income ? 'warn' : ''));
  const hello = greetByHour();

  $('#view-home').innerHTML = `
    <header class="apphead anim-in">
      <div class="brandmark" style="${markStyle}">${S.profile.avatar ? '' : 'N'}</div>
      <div class="who">
        <div class="hello">${hello}</div>
        <div class="name">${esc(S.profile.name || 'Sua conta')}</div>
      </div>
      <button class="iconbtn" data-act="bills">${icon('bell')}</button>
    </header>

    <div class="hero">
      <div class="hero-top">
        <span class="hero-label">Patrimônio líquido</span>
        <span class="chip-delta ${delta < 0 ? 'neg' : ''}">${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(1)}%</span>
      </div>
      <div class="hero-value">${fmt(nw)}</div>
      <div class="hero-sub">vs. ${fmt(prev)} no mês passado</div>
      <div class="split">
        <div class="leg"><div class="k"><i class="dot g"></i>Ativos</div><div class="v">${fmt(assets)}</div></div>
        <div class="leg"><div class="k"><i class="dot r"></i>Dívidas</div><div class="v">${fmt(debts)}</div></div>
      </div>
    </div>

    <div class="quick-row stagger">
      <button class="quick-btn" data-act="new-tx"><span class="qi">${icon('newtx')}</span><span class="ql">Gasto rápido</span></button>
      <button class="quick-btn" data-act="bills"><span class="qi">${icon('bills')}</span><span class="ql">A pagar</span></button>
      <button class="quick-btn" data-act="go-tx"><span class="qi">${icon('finance')}</span><span class="ql">Extrato</span></button>
    </div>

    <div class="insight-card">
      <div class="k">Dica do dia</div>
      <div class="t">${esc(insight.title)}</div>
      <div class="sub">${esc(insight.sub)}</div>
    </div>

    <div class="budget-wrap anim-in" data-act="set-goal" style="cursor:pointer">
      <div class="budget-head">
        <span class="t">${monthlyGoal > 0 ? 'Meta de gastos' : 'Gastos do mês'} · editar</span>
        <span class="v">${fmt(spent)}${monthlyGoal > 0 ? ' / ' + fmt(monthlyGoal) : (income > 0 ? ' de ' + fmt(income) : '')}</span>
      </div>
      <div class="budget-bar ${budgetClass}"><i style="width:${budgetPct}%"></i></div>
    </div>

    <div class="card chart-card anim-in">
      <div class="chart-head">
        <span class="t">Evolução</span>
        <div class="seg">
          <button data-range="6" class="${chartRange === 6 ? 'on' : ''}">6M</button>
          <button data-range="12" class="${chartRange === 12 ? 'on' : ''}">1A</button>
        </div>
      </div>
      ${lineChart(rangeData)}
    </div>

    <div class="widget-grid stagger">
      <button class="widget-card widget-finance" data-act="go-tx">
        <span class="widget-art">${icon('finance')}</span>
        <span class="widget-body"><span class="widget-title">Finanças</span><span class="widget-sub">Entradas e saídas</span></span>
      </button>
      <button class="widget-card widget-accounts" data-act="go-accounts">
        <span class="widget-art">${icon('accounts')}</span>
        <span class="widget-body"><span class="widget-title">Contas</span><span class="widget-sub">Bancos e cartões</span></span>
      </button>
      <button class="widget-card widget-bills" data-act="bills">
        <span class="widget-art">${icon('bills')}</span>
        <span class="widget-body"><span class="widget-title">A pagar</span><span class="widget-sub">${billsOpen.length ? billsOpen.length + ' em aberto' : 'Tudo em dia'}</span></span>
      </button>
      <button class="widget-card widget-invest" data-view="invest">
        <span class="widget-art">${icon('invest')}</span>
        <span class="widget-body"><span class="widget-title">Investimentos</span><span class="widget-sub">Crescimento da carteira</span></span>
      </button>
      <button class="widget-card widget-add" data-act="new-tx">
        <span class="widget-art">${icon('newtx')}</span>
        <span class="widget-body"><span class="widget-title">Nova transação</span><span class="widget-sub">Registrar gasto ou renda</span></span>
      </button>
      <button class="widget-card widget-more" data-act="reminders">
        <span class="widget-art">${icon('remind')}</span>
        <span class="widget-body"><span class="widget-title">Lembretes</span><span class="widget-sub">Lembretes por e-mail</span></span>
      </button>
    </div>

    <div class="section-title"><h2>Suas contas</h2><a data-act="go-accounts">Ver todas</a></div>
    <div class="hscroll">
      ${S.accounts.map(acctCard).join('')}
      <button class="acct-card add" data-act="new-account"><span class="plus">+</span><span>Nova conta</span></button>
    </div>

    <div class="section-title"><h2>Últimas transações</h2><a data-act="go-tx">Extrato</a></div>
    <div class="card" style="padding:6px 12px">
      <div class="list">${recent.map(txItem).join('')}</div>
    </div>

    <div class="section-title"><h2>A pagar</h2><a data-act="bills">Gerenciar</a></div>
    ${billsOpen.slice(0, 3).map(billItem).join('') || '<div class="empty">Tudo em dia por aqui.</div>'}

    <div class="card" style="margin-top:16px;display:flex;gap:12px;align-items:flex-start">
      <span style="width:36px;height:36px;border-radius:11px;background:var(--red-soft);display:grid;place-items:center;flex:0 0 auto">${icon('sparkles')}</span>
      <div style="font-size:12.5px;color:var(--text-2);line-height:1.5">
        <b style="color:var(--text)">Insight do mês</b><br>
        Você recebeu ${fmt(income)} e gastou ${fmt(spent)} em ${MONTHS_LONG[new Date().getMonth()]}.
        ${income > spent ? 'Seu saldo do mês está positivo — que tal direcionar parte para a reserva?' : 'Os gastos superaram as entradas. Vale revisar as categorias maiores.'}
      </div>
    </div>
  `;
}

function acctCard(a) {
  const t = ACCT_TYPES[a.type];
  const debt = a.type === 'credit';
  const pct = debt && a.limit ? Math.min(100, (a.balance / a.limit) * 100) : null;
  return `<button class="acct-card ${debt ? 'debt' : ''}" data-account="${a.id}">
    <div class="row"><span class="tag">${t.short}</span><span style="width:30px;height:30px;border-radius:10px;background:rgba(232,28,46,.12);display:grid;place-items:center">${icon(t.icon)}</span></div>
    <div class="inst">${esc(a.inst)}</div>
    <div class="nm">${esc(a.name)}</div>
    <div class="bal">${debt ? '−' + fmt(a.balance) : fmt(a.balance)}</div>
    ${pct !== null ? `<div class="mini-bar"><i style="width:${pct}%"></i></div>` : ''}
  </button>`;
}

function txItem(t) {
  const c = CATS[t.cat] || CATS.outros;
  const a = accountById(t.account);
  const isIn = t.amount > 0;
  return `<button class="item" data-tx="${t.id}">
    <span class="av ${isIn ? 'income' : ''}">${c.letter}</span>
    <span class="mid"><span class="t1">${esc(t.desc)}</span><span class="t2">${c.label}${a ? ' · ' + esc(a.inst) : ''}</span></span>
    <span class="amt ${isIn ? 'in' : 'out'}">${isIn ? '+' : ''}${fmt(Math.abs(t.amount))}<span class="sub">${dayMonth(t.date)}</span></span>
  </button>`;
}

function billItem(b, manage = false) {
  return `<div class="bill ${b.paid ? 'paid' : ''}">
    <div class="date"><div><b>${b.due}</b><span>${MONTHS[new Date().getMonth()]}</span></div></div>
    <div class="mid"><div class="t1">${esc(b.name)}</div><div class="t2">${b.paid ? 'Pago' : 'Vence dia ' + b.due}</div></div>
    <div class="amt">${fmt(b.amount)}</div>
    ${manage ? `<button class="bill-edit" data-bill-edit="${b.id}" aria-label="Editar ${esc(b.name)}">Editar</button>` : ''}
    <button class="check" data-bill="${b.id}" aria-label="Alternar pago"><svg viewBox="0 0 24 24"><path d="m5 13 4 4L19 7"/></svg></button>
  </div>`;
}

/* -------- accounts view -------- */
function renderAccounts() {
  const groups = {};
  S.accounts.forEach((a) => { (groups[a.type] = groups[a.type] || []).push(a); });
  const order = ['checking', 'savings', 'cash', 'investment', 'credit'];
  $('#view-accounts').innerHTML = `
    <div class="pagehead">
      <div class="grow"><h1>Contas</h1><div class="sub">${S.accounts.length} contas conectadas</div></div>
      <button class="iconbtn" data-act="new-account">${icon('plus')}</button>
    </div>
    <div class="strip">
      <div class="s"><div class="k">Ativos</div><div class="v" style="color:var(--green)">${fmtShort(assetsTotal(S))}</div></div>
      <div class="s"><div class="k">Dívidas</div><div class="v" style="color:var(--red-2)">${fmtShort(debtsTotal(S))}</div></div>
      <div class="s"><div class="k">Portfólio</div><div class="v">${fmtShort(portfolioValue(S))}</div></div>
    </div>
    ${order.filter((t) => groups[t]).map((t) => `
      <div class="group-label">${ACCT_TYPES[t].label}</div>
      <div class="card" style="padding:6px 12px">
        ${groups[t].map((a) => `<button class="item" data-account="${a.id}">
          <span class="av">${icon(ACCT_TYPES[a.type].icon)}</span>
          <span class="mid"><span class="t1">${esc(a.name)}</span><span class="t2">${esc(a.inst)}${a.limit ? ' · limite ' + fmt0(a.limit) : ''}</span></span>
          <span class="amt ${a.type === 'credit' ? '' : 'in'}" style="${a.type === 'credit' ? 'color:var(--red-2)' : ''}">${a.type === 'credit' ? '−' : ''}${fmt(a.balance)}</span>
        </button>`).join('')}
      </div>`).join('')}
    <div class="card" style="margin-top:18px;padding:6px 12px">
      <button class="item" data-account="portfolio">
        <span class="av">${icon('chart')}</span>
        <span class="mid"><span class="t1">Investimentos</span><span class="t2">${S.holdings.length} ativos na carteira</span></span>
        <span class="amt in">${fmt(portfolioValue(S))}</span>
      </button>
    </div>
    <button class="btn ghost" data-act="new-account" style="margin-top:16px">${icon('plus')} Adicionar conta ou cartão</button>
  `;
}

/* -------- transactions view -------- */
let txFilter = 'all', txQuery = '', txMonth = today().slice(0, 7), txMonthDir = 0;
function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function renderTx() {
  const cats = ['all', ...Object.keys(CATS)];
  let list = S.txs.filter((t) => t.date.slice(0, 7) === txMonth);
  if (txFilter !== 'all') list = list.filter((t) => t.cat === txFilter);
  if (txQuery) {
    const q = txQuery.toLowerCase();
    list = list.filter((t) => (t.desc + ' ' + (CATS[t.cat] || {}).label).toLowerCase().includes(q));
  }
  list.sort((a, b) => (a.date < b.date ? 1 : -1));
  const byDay = {};
  list.forEach((t) => { (byDay[t.date] = byDay[t.date] || []).push(t); });
  const days = Object.keys(byDay).sort().reverse();
  const inSum = list.filter((t) => t.amount > 0).reduce((a, t) => a + t.amount, 0);
  const outSum = list.filter((t) => t.amount < 0).reduce((a, t) => a + Math.abs(t.amount), 0);
  const monthFlow = inSum - outSum;
  const accountCash = S.accounts
    .filter((a) => a.type !== 'credit')
    .reduce((sum, a) => sum + (Number(a.balance) || 0), 0);
  const [y, m] = txMonth.split('-');
  const slideClass = txMonthDir < 0 ? 'month-slide-left' : (txMonthDir > 0 ? 'month-slide-right' : 'anim-in');
  txMonthDir = 0;
  const goal = Number(S.profile.monthlyGoal) || 0;
  const goalPct = goal > 0 ? Math.min(100, Math.round((outSum / goal) * 100)) : 0;
  const goalClass = goal <= 0 ? '' : (outSum <= goal * 0.7 ? 'ok' : outSum <= goal ? 'warn' : '');

  $('#view-tx').innerHTML = `
    <div class="pagehead">
      <div class="grow"><h1>Extrato</h1></div>
      <button class="iconbtn" data-act="new-tx">${icon('plus')}</button>
    </div>
    <div class="month-nav">
      <button class="month-btn" data-act="tx-prev" aria-label="Mês anterior">‹</button>
      <div class="month-label ${slideClass}">${MONTHS_LONG[+m - 1]} de ${y}</div>
      <button class="month-btn" data-act="tx-next" aria-label="Próximo mês">›</button>
    </div>
    <div class="tx-month-panel ${slideClass}">
    <div class="strip">
      <div class="s"><div class="k">Entradas</div><div class="v" style="color:var(--green)">${fmtShort(inSum)}</div></div>
      <div class="s"><div class="k">Saídas</div><div class="v" style="color:var(--red-2)">${fmtShort(outSum)}</div></div>
      <div class="s"><div class="k">Nas contas</div><div class="v" style="color:${accountCash >= 0 ? 'var(--green)' : 'var(--red-2)'}">${fmtShort(accountCash)}</div></div>
    </div>
    <div class="card" style="padding:12px 14px;margin-top:10px;font-size:12.5px;color:var(--muted);line-height:1.45">
      <b style="color:var(--text)">Resultado do mês:</b>
      <span style="color:${monthFlow >= 0 ? 'var(--green)' : 'var(--red-2)'};font-weight:600"> ${fmt(monthFlow)}</span>
      <span> (entradas − saídas). <b style="color:var(--text)">Nas contas</b> é o saldo real cadastrado.</span>
    </div>
    ${goal > 0 ? `<div class="budget-wrap" style="margin-top:10px">
      <div class="budget-head"><span class="t">Meta de gastos</span><span class="v">${fmt(outSum)} / ${fmt(goal)} · ${goalPct}%</span></div>
      <div class="budget-bar ${goalClass}"><i style="width:${goalPct}%"></i></div>
    </div>` : ''}
    <div class="searchbar">${icon('search')}<input id="txq" placeholder="Buscar transação" value="${esc(txQuery)}"></div>
    <div class="chips">
      ${cats.map((c) => `<button class="chip ${txFilter === c ? 'on' : ''}" data-cat="${c}">${c === 'all' ? 'Tudo' : CATS[c].label}</button>`).join('')}
    </div>
    ${days.map((d) => `<div class="dayhead"><span>${dateLabel(d)}</span><span>${fmt(byDay[d].reduce((a, t) => a + t.amount, 0))}</span></div>
      <div class="card" style="padding:4px 12px">${byDay[d].map(txItem).join('')}</div>`).join('') ||
    `<div class="empty"><div class="big">Nenhuma transação</div>Tente outro mês ou categoria.</div>`}
    </div>
  `;
  const q = $('#txq');
  if (q) q.addEventListener('input', (e) => { txQuery = e.target.value; const p = e.target.selectionStart; renderTx(); const n = $('#txq'); n.focus(); n.setSelectionRange(p, p); });
}

/* -------- investments view -------- */
function renderInvest() {
  const total = portfolioValue(S), cost = portfolioCost(S), gain = total - cost;
  const pct = cost ? (gain / cost) * 100 : 0;
  const byClass = Object.keys(CLASSES).map((k) => ({
    k, label: CLASSES[k].label, color: CLASSES[k].color,
    v: S.holdings.filter((h) => h.cls === k).reduce((a, h) => a + h.qty * h.price, 0),
  })).filter((x) => x.v > 0);

  $('#view-invest').innerHTML = `
    <div class="pagehead"><div class="grow"><h1>Investir</h1><div class="sub">Carteira consolidada</div></div>
      <button class="iconbtn" data-act="new-holding">${icon('plus')}</button></div>

    <div class="hero" style="padding:18px">
      <div class="hero-top"><span class="hero-label">Portfólio</span>
        <span class="chip-delta ${gain < 0 ? 'neg' : ''}">${gain >= 0 ? '▲' : '▼'} ${Math.abs(pct).toFixed(1)}%</span></div>
      <div class="hero-value" style="font-size:32px">${fmt(total)}</div>
      <div class="hero-sub" style="margin-bottom:0">Investido ${fmt(cost)} · ${gain >= 0 ? 'ganho' : 'perda'} de <b style="color:${gain >= 0 ? 'var(--green)' : 'var(--red-2)'}">${fmt(Math.abs(gain))}</b></div>
    </div>

    <div class="card" style="margin-top:12px">
      <div class="section-title" style="margin:0 0 12px"><h2>Alocação</h2><span style="font-size:12px;color:var(--muted)">${byClass.length} classes</span></div>
      <div class="donut-wrap">
        ${donut(byClass)}
        <div class="legend">
          ${byClass.map((c) => `<div class="l"><i style="background:${c.color}"></i>${c.label}<b>${Math.round((c.v / (total || 1)) * 100)}%</b></div>`).join('')}
        </div>
      </div>
    </div>

    <div class="section-title"><h2>Ativos</h2><a data-act="new-holding">Adicionar</a></div>
    <div class="card" style="padding:6px 12px">
      ${S.holdings.map((h) => {
        const v = h.qty * h.price, g = (h.price - h.avg) / h.avg * 100;
        return `<button class="holding" data-holding="${h.id}">
          <span class="tk">${esc(h.ticker.slice(0, 5))}</span>
          <span class="mid"><span class="t1">${esc(h.ticker)}</span><span class="t2">${h.qty} un · ${fmt(h.price)}</span></span>
          <span class="right"><span class="v">${fmt(v)}</span><span class="pct ${g >= 0 ? 'up' : 'down'}">${g >= 0 ? '+' : ''}${g.toFixed(1)}%</span></span>
        </button>`;
      }).join('')}
    </div>
    <div class="card" style="margin-top:14px;display:flex;gap:12px;align-items:flex-start">
      <span style="width:36px;height:36px;border-radius:11px;background:var(--red-soft);display:grid;place-items:center;flex:0 0 auto">${icon('sparkles')}</span>
      <div style="font-size:12.5px;color:var(--text-2);line-height:1.5"><b style="color:var(--text)">Rentabilidade</b><br>
      Sua carteira rende ${pct.toFixed(1)}% sobre o custo. Ativos de renda fixa representam ${Math.round((byClass.find((c) => c.k === 'renda')?.v || 0) / (total || 1) * 100)}% do total.</div>
    </div>
  `;
}

/* -------- more view -------- */
function renderMore() {
  const avatarStyle = S.profile.avatar ? `background-image:url('${esc(S.profile.avatar)}');background-size:cover;background-position:center` : '';
  const markStyle = S.profile.avatar
    ? `background-image:url('${esc(S.profile.avatar)}');background-size:cover;background-position:center`
    : 'background-image:none;background:var(--red-soft);display:grid;place-items:center;color:var(--red-2);font-weight:800;font-size:18px';
  $('#view-more').innerHTML = `
    <div class="pagehead"><div class="grow"><h1>Ajustes</h1><div class="sub">Sua conta NexBank</div></div></div>
    <div class="profile">
      <div class="pic" style="${avatarStyle}"></div>
      <div><div class="n">${esc(S.profile.name)}</div><div class="e">${(authLoad() && authLoad().cloud) ? 'Sincronizado na nuvem' : 'Dados salvos neste aparelho'}</div></div>
    </div>
    <div class="card" style="margin-top:16px;padding:6px 14px">
      <button class="setrow" data-act="auth"><span class="ic">${icon('lock')}</span><span class="mid"><span class="t1">Conta NexBank</span><span class="t2">Cadastro, login e recuperação de senha</span></span><span class="chev">›</span></button>
      <button class="setrow" data-act="edit-profile"><span class="ic">${icon('user')}</span><span class="mid"><span class="t1">Perfil</span><span class="t2">Nome e foto</span></span><span class="chev">›</span></button>
      <button class="setrow" data-act="bills"><span class="ic">${icon('bills')}</span><span class="mid"><span class="t1">Contas a pagar</span><span class="t2">${S.bills.filter((b) => !b.paid).length} pendentes neste mês</span></span><span class="chev">›</span></button>
      <button class="setrow" data-act="reminders"><span class="ic">${icon('remind')}</span><span class="mid"><span class="t1">Lembretes</span><span class="t2">Lembretes por e-mail</span></span><span class="chev">›</span></button>
      ${installRow()}
      <button class="setrow" data-act="export"><span class="ic">${icon('download')}</span><span class="mid"><span class="t1">Exportar dados</span><span class="t2">Backup em arquivo JSON</span></span><span class="chev">›</span></button>
      <button class="setrow" data-act="import"><span class="ic">${icon('upload')}</span><span class="mid"><span class="t1">Importar dados</span><span class="t2">Restaurar de um backup</span></span><span class="chev">›</span></button>
      <button class="setrow danger" data-act="reset"><span class="ic">${icon('trash')}</span><span class="mid"><span class="t1">Limpar tudo</span><span class="t2">Apagar dados deste aparelho</span></span><span class="chev">›</span></button>
    </div>
    <div class="card" style="margin-top:16px">
      <div style="display:flex;align-items:center;gap:12px">
        <div class="brandmark" style="width:38px;height:38px;border-radius:11px;${markStyle}">${S.profile.avatar ? '' : 'N'}</div>
        <div><div style="font-weight:600;font-size:14px">NexBank</div><div style="font-size:11.5px;color:var(--muted)">Versão 1.1.1 · patrimônio pessoal</div></div>
      </div>
      <p style="font-size:11.5px;color:var(--muted);line-height:1.6;margin:14px 0 0">
        ${(authLoad() && authLoad().cloud) ? 'Sua conta está na nuvem. Os dados sincronizam entre aparelhos.' : 'Seus dados ficam salvos apenas neste aparelho. Entre em Conta NexBank para sincronizar na nuvem.'}
        Este app é uma ferramenta de controle pessoal e não substitui assessoria financeira.
      </p>
    </div>
    <input type="file" id="importfile" accept="application/json" style="display:none">
  `;
}

/* ---------------- sheets ---------------- */
const sheetRoot = $('#sheet-root');
let sheetOpen = false;

function openSheet(title, body, onMount) {
  closeSheet(true);
  haptic(8);
  sheetRoot.innerHTML = `<div class="scrim" data-close></div>
    <div class="sheet"><div class="grab"></div>
      <div class="sh"><h3>${esc(title)}</h3><button class="x" data-close aria-label="Fechar">✕</button></div>
      <div class="sb anim-in">${body}</div>
    </div>`;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const sc = $('.scrim', sheetRoot); const sh = $('.sheet', sheetRoot);
      if (sc) sc.classList.add('show');
      if (sh) sh.classList.add('show');
    });
  });
  sheetOpen = true;
  sheetRoot.onclick = (e) => { if (e.target.closest('[data-close]')) closeSheet(); };
  if (onMount) onMount($('.sheet', sheetRoot));
}
function closeSheet(instant) {
  if (!sheetOpen) { sheetRoot.innerHTML = ''; return; }
  const sc = $('.scrim', sheetRoot), sh = $('.sheet', sheetRoot);
  sheetOpen = false;
  if (instant) { sheetRoot.innerHTML = ''; return; }
  if (sc) sc.classList.remove('show');
  if (sh) sh.classList.remove('show');
  setTimeout(() => { if (!sheetOpen) sheetRoot.innerHTML = ''; }, 320);
}

let toastTimer;
function toast(msg, opts = {}) {
  const t = $('#toast');
  t.innerHTML = `<span class="d"></span>${esc(msg)}`;
  t.classList.remove('show');
  void t.offsetWidth;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), opts.ms || 2400);
  if (opts.success) successFlash();
  else haptic(8);
}

const catOptions = (sel) => Object.keys(CATS).map((k) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${CATS[k].label}</option>`).join('');
const acctOptions = (sel) => S.accounts.map((a) => `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.inst)} · ${esc(a.name)}</option>`).join('');

function txSheet(tx) {
  const isNew = !tx;
  const t = tx || { id: uid(), date: today(), desc: '', cat: 'mercado', account: S.accounts[0]?.id, amount: -0 };
  let dir = isNew ? 'out' : (t.amount >= 0 ? 'in' : 'out');
  openSheet(isNew ? 'Nova transação' : 'Editar transação', `
    <div class="seg2" id="dirseg"><button data-dir="out" class="${dir === 'out' ? 'on' : ''}">Saída</button><button data-dir="in" class="${dir === 'in' ? 'on' : ''}">Entrada</button></div>
    <div class="field"><label>Valor</label>
      <div class="amount-in"><span>R$</span><input id="f-amount" inputmode="decimal" placeholder="0,00" value="${t.amount ? moneyIn(Math.abs(t.amount)) : ''}"></div>
    </div>
    <div class="field"><label>Descrição</label><input id="f-desc" placeholder="Ex.: Supermercado" value="${esc(t.desc)}"></div>
    <div class="row2">
      <div class="field"><label>Categoria</label><select id="f-cat">${catOptions(t.cat)}</select></div>
      <div class="field"><label>Data</label><input id="f-date" type="date" value="${t.date}"></div>
    </div>
    <div class="field"><label>Conta</label><select id="f-account">${acctOptions(t.account)}</select></div>
    ${isNew ? '' : `<button class="btn danger" id="f-del" style="margin-top:10px">Excluir transação</button>`}
    <button class="btn" id="f-save">${isNew ? 'Salvar transação' : 'Salvar alterações'}</button>
  `, (el) => {
    $$('#dirseg button', el).forEach((b) => b.addEventListener('click', () => {
      dir = b.dataset.dir;
      $$('#dirseg button', el).forEach((x) => x.classList.toggle('on', x === b));
    }));
    $('#f-save', el).addEventListener('click', () => {
      const amount = parseMoney($('#f-amount', el).value) * (dir === 'in' ? 1 : -1);
      const desc = $('#f-desc', el).value.trim();
      if (!amount || !desc) return toast('Informe valor e descrição');
      const old = S.txs.find((x) => x.id === t.id);
      if (old) { adjustBalance(old.account, -old.amount); }
      const rec = { ...t, amount, desc, cat: $('#f-cat', el).value, date: $('#f-date', el).value, account: $('#f-account', el).value };
      if (old) Object.assign(old, rec); else S.txs.push(rec);
      adjustBalance(rec.account, amount);
      save(); closeSheet(); render(); toast(old ? 'Transação atualizada' : 'Transação registrada');
    });
    const del = $('#f-del', el);
    if (del) del.addEventListener('click', () => {
      S.txs = S.txs.filter((x) => x.id !== t.id);
      adjustBalance(t.account, -t.amount);
      save(); closeSheet(); render(); toast('Transação excluída');
    });
  });
}

function adjustBalance(accountId, delta) {
  const a = accountById(accountId);
  if (a) { a.balance = Math.round((a.balance + delta) * 100) / 100; }
}

function accountSheet(a) {
  const isNew = !a;
  const acc = a || { id: uid(), name: '', inst: '', type: 'checking', balance: 0, limit: 0 };
  openSheet(isNew ? 'Nova conta' : 'Editar conta', `
    <div class="field"><label>Tipo</label><select id="a-type">${Object.keys(ACCT_TYPES).map((k) => `<option value="${k}" ${k === acc.type ? 'selected' : ''}>${ACCT_TYPES[k].label}</option>`).join('')}</select></div>
    <div class="row2">
      <div class="field"><label>Instituição</label><input id="a-inst" placeholder="Apex Bank" value="${esc(acc.inst)}"></div>
      <div class="field"><label>Apelido</label><input id="a-name" placeholder="Conta principal" value="${esc(acc.name)}"></div>
    </div>
    <div class="field"><label>Saldo ${acc.type === 'credit' ? '(fatura atual)' : ''}</label>
      <div class="amount-in"><span>R$</span><input id="a-bal" inputmode="decimal" value="${moneyIn(acc.balance)}" placeholder="0,00"></div>
    </div>
    <div class="field" id="limit-wrap" style="${acc.type === 'credit' ? '' : 'display:none'}"><label>Limite do cartão</label><input id="a-limit" inputmode="decimal" value="${moneyIn(acc.limit)}" placeholder="0,00"></div>
    ${isNew ? '' : `<button class="btn danger" id="a-del">Excluir conta</button>`}
    <button class="btn" id="a-save">${isNew ? 'Criar conta' : 'Salvar'}</button>
  `, (el) => {
    $('#a-type', el).addEventListener('change', (e) => { $('#limit-wrap', el).style.display = e.target.value === 'credit' ? '' : 'none'; });
    $('#a-save', el).addEventListener('click', () => {
      const rec = {
        ...acc,
        type: $('#a-type', el).value,
        inst: $('#a-inst', el).value.trim() || 'Sem banco',
        name: $('#a-name', el).value.trim() || ACCT_TYPES[$('#a-type', el).value].short,
        balance: Math.abs(parseMoney($('#a-bal', el).value)),
        limit: parseMoney($('#a-limit', el).value) || 0,
      };
      const old = S.accounts.find((x) => x.id === acc.id);
      if (old) Object.assign(old, rec); else S.accounts.push(rec);
      save(); closeSheet(); render(); toast(old ? 'Conta atualizada' : 'Conta criada');
    });
    const del = $('#a-del', el);
    if (del) del.addEventListener('click', () => {
      S.accounts = S.accounts.filter((x) => x.id !== acc.id);
      S.txs = S.txs.filter((x) => x.account !== acc.id);
      save(); closeSheet(); render(); toast('Conta removida');
    });
  });
}

function holdingSheet(h) {
  const isNew = !h;
  const x = h || { id: uid(), ticker: '', name: '', cls: 'acoes', qty: 0, avg: 0, price: 0 };
  openSheet(isNew ? 'Novo ativo' : 'Editar ativo', `
    <div class="row2">
      <div class="field"><label>Ticker</label><input id="h-tk" placeholder="PETR4" value="${esc(x.ticker)}" style="text-transform:uppercase"></div>
      <div class="field"><label>Classe</label><select id="h-cls">${Object.keys(CLASSES).map((k) => `<option value="${k}" ${k === x.cls ? 'selected' : ''}>${CLASSES[k].label}</option>`).join('')}</select></div>
    </div>
    <div class="field"><label>Nome do ativo</label><input id="h-nm" placeholder="Petrobras PN" value="${esc(x.name)}"></div>
    <div class="row2">
      <div class="field"><label>Quantidade</label><input id="h-qty" inputmode="decimal" value="${x.qty ? moneyIn(x.qty) : ''}" placeholder="0"></div>
      <div class="field"><label>Preço médio</label><input id="h-avg" inputmode="decimal" value="${moneyIn(x.avg)}" placeholder="0,00"></div>
    </div>
    <div class="field"><label>Preço atual</label><input id="h-price" inputmode="decimal" value="${moneyIn(x.price)}" placeholder="0,00"></div>
    ${isNew ? '' : `<button class="btn danger" id="h-del">Remover ativo</button>`}
    <button class="btn" id="h-save">${isNew ? 'Adicionar à carteira' : 'Salvar'}</button>
  `, (el) => {
    $('#h-save', el).addEventListener('click', () => {
      const rec = {
        ...x,
        ticker: ($('#h-tk', el).value.trim() || 'ATIVO').toUpperCase(),
        name: $('#h-nm', el).value.trim() || $('#h-tk', el).value.trim(),
        cls: $('#h-cls', el).value,
        qty: parseMoney($('#h-qty', el).value),
        avg: parseMoney($('#h-avg', el).value),
        price: parseMoney($('#h-price', el).value),
      };
      const old = S.holdings.find((y) => y.id === x.id);
      if (old) Object.assign(old, rec); else S.holdings.push(rec);
      save(); closeSheet(); render(); toast(old ? 'Ativo atualizado' : 'Ativo adicionado');
    });
    const del = $('#h-del', el);
    if (del) del.addEventListener('click', () => {
      S.holdings = S.holdings.filter((y) => y.id !== x.id);
      save(); closeSheet(); render(); toast('Ativo removido');
    });
  });
}

function billsSheet() {
  openSheet('Contas a pagar', `
    <p style="font-size:12.5px;color:var(--muted);margin:2px 0 14px">Marque como pago ou edite qualquer conta.</p>
    ${S.bills.map((b) => billItem(b, true)).join('') || '<div class="empty">Nenhuma conta cadastrada.</div>'}
    <div class="row2" style="margin-top:14px">
      <div class="field"><label>Nova conta</label><input id="b-name" placeholder="Ex.: Água"></div>
      <div class="field"><label>Valor</label><input id="b-amount" inputmode="decimal" placeholder="0,00"></div>
    </div>
    <div class="field"><label>Dia do vencimento</label><input id="b-due" type="number" min="1" max="31" value="15"></div>
    <button class="btn" id="b-add">Adicionar conta</button>
  `, (el) => {
    $$('[data-bill]', el).forEach((btn) => btn.addEventListener('click', () => {
      const b = S.bills.find((x) => x.id === btn.dataset.bill);
      b.paid = !b.paid; save(); closeSheet(); render(); syncReminderData(); toast(b.paid ? 'Marcado como pago' : 'Reaberto');
      setTimeout(billsSheet, 160);
    }));
    $('#b-add', el).addEventListener('click', () => {
      const name = $('#b-name', el).value.trim(), amount = parseMoney($('#b-amount', el).value);
      if (!name || !amount) return toast('Informe nome e valor');
      S.bills.push({ id: uid(), name, amount, due: Math.min(31, Math.max(1, +$('#b-due', el).value || 1)), paid: false });
      save(); closeSheet(); render(); syncReminderData(); toast('Conta adicionada'); setTimeout(billsSheet, 160);
    });
  });
}

function profileSheet() {
  let avatar = S.profile.avatar || '';
  const previewStyle = avatar ? `background-image:url('${esc(avatar)}');background-size:cover;background-position:center` : '';
  openSheet('Seu perfil', `
    <div style="display:flex;align-items:center;gap:14px;margin-bottom:18px">
      <div id="p-avatar-preview" class="pic" style="width:64px;height:64px;border-radius:50%;background:#000;border:1px solid var(--line-strong);flex:0 0 auto;${previewStyle}"></div>
      <div style="flex:1"><div style="font-weight:600;margin-bottom:4px">Sua foto</div><div style="font-size:12px;color:var(--muted);line-height:1.45">Escolha uma imagem da galeria. Ela fica salva somente neste aparelho.</div></div>
    </div>
    <input id="p-avatar" type="file" accept="image/*" style="display:none">
    <div class="row2" style="margin-bottom:14px"><button class="btn ghost" id="p-avatar-pick">Escolher foto</button><button class="btn ghost" id="p-avatar-remove">Remover</button></div>
    <div class="field"><label>Nome</label><input id="p-name" value="${esc(S.profile.name)}" placeholder="Seu nome"></div>
    <button class="btn" id="p-save">Salvar</button>
  `, (el) => {
    $('#p-avatar-pick', el).addEventListener('click', () => $('#p-avatar', el).click());
    $('#p-avatar-remove', el).addEventListener('click', () => {
      avatar = '';
      const p = $('#p-avatar-preview', el);
      p.style.backgroundImage = '';
    });
    $('#p-avatar', el).addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const max = 512, scale = Math.min(1, max / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          avatar = canvas.toDataURL('image/jpeg', 0.82);
          $('#p-avatar-preview', el).style.backgroundImage = `url('${avatar}')`;
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
    $('#p-save', el).addEventListener('click', () => {
      S.profile.name = $('#p-name', el).value.trim();
      S.profile.avatar = avatar;
      save(); closeSheet(); render(); toast('Perfil atualizado');
    });
  });
}

function billEditSheet(b) {
  openSheet('Editar conta a pagar', `
    <div class="field"><label>Nome</label><input id="be-name" value="${esc(b.name)}"></div>
    <div class="field"><label>Valor</label><div class="amount-in"><span>R$</span><input id="be-amount" inputmode="decimal" value="${moneyIn(b.amount)}"></div></div>
    <div class="field"><label>Dia do vencimento</label><input id="be-due" type="number" min="1" max="31" value="${b.due}"></div>
    <label style="display:flex;align-items:center;gap:10px;margin:16px 0;font-size:13.5px;color:var(--text-2)"><input id="be-paid" type="checkbox" ${b.paid ? 'checked' : ''}> Conta já paga</label>
    <button class="btn" id="be-save">Salvar alterações</button>
  `, (el) => {
    $('#be-save', el).addEventListener('click', () => {
      const name = $('#be-name', el).value.trim();
      const amount = parseMoney($('#be-amount', el).value);
      if (!name || !amount) return toast('Informe nome e valor');
      b.name = name;
      b.amount = amount;
      b.due = Math.min(31, Math.max(1, +$('#be-due', el).value || 1));
      b.paid = $('#be-paid', el).checked;
      save(); closeSheet(); render(); syncReminderData(); toast('Conta atualizada');
    });
  });
}

let reminderStatus = { connected: false, gmail: false, email: '' };

async function syncReminderData(showToast = false) {
  try {
    const statusResponse = await fetch(apiUrl('/api/reminders/status'), { credentials: 'include' });
    if (!statusResponse.ok) return null;
    reminderStatus = await statusResponse.json();
    if (!reminderStatus.connected) return reminderStatus;
    const response = await fetch(apiUrl('/api/reminders/sync'), {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bills: S.bills }),
    });
    if (showToast && response.ok) toast('Lembretes sincronizados com segurança');
    return reminderStatus;
  } catch (_) { return null; }
}


function authSheet(resetToken = '', initial = false) {
  const existing = authLoad();
  const isLogged = !!(existing && existing.loggedIn);
  let mode = resetToken ? 'reset' : (initial && !isLogged ? 'register' : (isLogged ? 'account' : 'login'));

  const shell = () => {
    const titles = { login: 'Entrar na conta', register: 'Criar conta NexBank', forgot: 'Recuperar senha', code: 'Código do e-mail', reset: 'Nova senha', account: 'Sua conta' };
    openSheet(titles[mode] || 'Conta NexBank', renderBody(), bind);
  };

  const renderBody = () => {
    if (mode === 'account' && existing) {
      return `
        <div class="auth-card">
          <div class="auth-avatar">${esc((existing.name || 'N').slice(0, 1).toUpperCase())}</div>
          <div class="auth-name">${esc(existing.name || '')}</div>
          <div class="auth-email">${esc(existing.email || '')}</div>
          <p class="auth-hint">Sessão ativa neste aparelho. Senha protegida com hash local.</p>
          <button class="btn" id="auth-goto-channels" style="margin-top:14px">Configurar e-mail</button>
          <button class="btn ghost" id="auth-logout" style="margin-top:10px">Sair da conta</button>
          <button class="link" id="auth-to-forgot" style="display:block;margin:14px auto 0">Trocar senha por e-mail</button>
        </div>`;
    }
    if (mode === 'forgot') {
      return `
        <p class="auth-lead">Enviaremos um código de 6 dígitos para o e-mail cadastrado. Use o código para criar uma nova senha.</p>
        <div class="field"><label>E-mail da conta</label><input id="auth-email" type="email" autocomplete="email" placeholder="seu@gmail.com" value="${esc((existing && existing.email) || '')}"></div>
        <button class="btn" id="auth-send-code">Enviar código por e-mail</button>
        <button class="btn ghost" id="auth-to-login" style="margin-top:10px">Voltar ao login</button>
        <div id="auth-msg" class="auth-msg"></div>`;
    }
    if (mode === 'code') {
      return `
        <p class="auth-lead">Digite o código que chegou no seu e-mail e escolha a nova senha.</p>
        <div class="field"><label>Código (6 dígitos)</label><input id="auth-code" inputmode="numeric" maxlength="6" placeholder="000000"></div>
        <div class="field"><label>Nova senha</label><div class="password-wrap"><input id="auth-password" type="password" minlength="8" placeholder="Mínimo de 8 caracteres"><button type="button" class="password-toggle" id="auth-password-toggle">Mostrar</button></div></div>
        <button class="btn" id="auth-confirm-reset">Redefinir senha</button>
        <button class="btn ghost" id="auth-resend" style="margin-top:10px">Reenviar código</button>
        <button class="link" id="auth-to-forgot" style="display:block;margin:14px auto 0">Usar outro e-mail</button>
        <div id="auth-msg" class="auth-msg"></div>`;
    }
    if (mode === 'register') {
      return `
        <p class="auth-lead">Crie sua conta para proteger o acesso e ativar lembretes por e-mail.</p>
        <div class="auth-tabs">
          <button type="button" class="auth-tab" data-mode="login">Entrar</button>
          <button type="button" class="auth-tab on" data-mode="register">Cadastrar</button>
        </div>
        <div class="field"><label>Seu nome</label><input id="auth-name" autocomplete="name" placeholder="Como quer ser chamado" value="${esc((existing && existing.name) || S.profile.name || '')}"></div>
        <div class="field"><label>E-mail pessoal</label><input id="auth-email" type="email" autocomplete="email" placeholder="seu@gmail.com" value="${esc((existing && existing.email) || '')}"></div>
        <div class="field"><label>Senha</label><div class="password-wrap"><input id="auth-password" type="password" autocomplete="new-password" minlength="8" placeholder="Mínimo de 8 caracteres"><button type="button" class="password-toggle" id="auth-password-toggle">Mostrar</button></div></div>
        <button class="btn" id="auth-register">Cadastrar e enviar confirmação</button>
        <div id="auth-msg" class="auth-msg"></div>`;
    }
    // login default
    return `
      <p class="auth-lead">Entre com o e-mail e a senha cadastrados neste aparelho.</p>
      <div class="auth-tabs">
        <button type="button" class="auth-tab on" data-mode="login">Entrar</button>
        <button type="button" class="auth-tab" data-mode="register">Cadastrar</button>
      </div>
      <div class="field"><label>E-mail</label><input id="auth-email" type="email" autocomplete="email" placeholder="seu@gmail.com" value="${esc((existing && existing.email) || '')}"></div>
      <div class="field"><label>Senha</label><div class="password-wrap"><input id="auth-password" type="password" autocomplete="current-password" minlength="8" placeholder="Sua senha"><button type="button" class="password-toggle" id="auth-password-toggle">Mostrar</button></div></div>
      <button class="btn" id="auth-login">Entrar</button>
      <button class="link" id="auth-to-forgot" style="display:block;margin:16px auto 0">Esqueci minha senha</button>
      <div id="auth-msg" class="auth-msg"></div>`;
  };

  const bind = (el) => {
    const msg = (t) => { const n = $('#auth-msg', el); if (n) n.textContent = t; else toast(t); };
    const payload = () => ({
      email: ($('#auth-email', el)?.value || '').trim().toLowerCase(),
      password: $('#auth-password', el)?.value || '',
      name: ($('#auth-name', el)?.value || '').trim(),
    });
    el.querySelectorAll('.auth-tab').forEach((btn) => btn.addEventListener('click', () => { mode = btn.dataset.mode; shell(); }));
    const toggle = $('#auth-password-toggle', el);
    if (toggle) toggle.addEventListener('click', () => {
      const input = $('#auth-password', el);
      const vis = input.type === 'text';
      input.type = vis ? 'password' : 'text';
      toggle.textContent = vis ? 'Mostrar' : 'Ocultar';
    });

    const sendRecovery = async (email) => {
      const a = authLoad();
      if (!a || !a.email || a.email.toLowerCase() !== email) {
        msg('E-mail não encontrado neste aparelho. Cadastre-se primeiro.');
        return false;
      }
      const code = makeCode(6);
      const salt = makeSalt();
      const codeHash = await hashPassword(code, salt);
      recoverySave({ email, salt, codeHash, expires: Date.now() + 30 * 60 * 1000 });
      msg('Enviando código para o seu e-mail...');
      const subject = 'NexBank — código para redefinir senha';
      const body = `Olá${a.name ? ', ' + a.name : ''}!\n\nSeu código NexBank para redefinir a senha é:\n\n${code}\n\nEle vale por 30 minutos.\nSe você não pediu isso, ignore este e-mail.\n\n— NexBank`;
      const sent = await sendAppEmail(email, subject, body);
      if (!sent.ok) {
        // fallback: still allow code entry, and show code only if network failed hard
        msg(sent.error === 'network'
          ? 'Não foi possível falar com o servidor. Confira a internet ou tente mais tarde.'
          : 'Enviamos o pedido ao e-mail. Na primeira vez, confirme o link de ativação que chegar na caixa de entrada (e no spam). Depois toque em reenviar.');
        mode = 'code';
        shell();
        return true;
      }
      msg('Código enviado! Confira sua caixa de entrada e o spam.');
      mode = 'code';
      shell();
      return true;
    };

    const loginBtn = $('#auth-login', el);
    if (loginBtn) loginBtn.addEventListener('click', async () => {
      const p = payload();
      if (!p.email || !p.password) return msg('Informe e-mail e senha.');
      msg('Entrando...');
      // 1) Cloud login
      try {
        const { r, d } = await api('/api/auth/login', { method: 'POST', body: { email: p.email, password: p.password }, auth: false });
        if (r.ok && d.token) {
          setToken(d.token);
          const salt = makeSalt();
          const passHash = await hashPassword(p.password, salt);
          authSave({ email: d.user.email, name: d.user.name, salt, passHash, loggedIn: true, emailVerified: !!d.user.emailVerified, cloud: true, createdAt: Date.now() });
          S.profile.name = d.user.name || S.profile.name;
          S.profile.email = d.user.email;
          save();
          // Pull cloud data; if cloud is empty and we have local data, push local up
          const pulled = await pullDataFromCloud();
          if (!pulled || !(S.txs && S.txs.length)) {
            await syncDataToCloud();
          }
          try { localStorage.setItem('nexbank.authPrompted', '1'); } catch (_) {}
          closeSheet(); render(); toast('Login na nuvem realizado', { success: true });
          return;
        }
        if (r.status === 401) return msg('E-mail ou senha inválidos.');
      } catch (_) { /* offline fallback */ }
      // 2) Local fallback
      const a = authLoad();
      if (!a || !a.passHash) return msg('Sem acesso à nuvem e nenhuma conta local. Cadastre-se de novo ou tente quando o servidor estiver no ar.');
      if (a.email.toLowerCase() !== p.email) return msg('E-mail ou senha inválidos.');
      const h = await hashPassword(p.password, a.salt);
      if (!timingSafeEqual(h, a.passHash)) return msg('E-mail ou senha inválidos.');
      a.loggedIn = true;
      authSave(a);
      S.profile.name = a.name || S.profile.name;
      if (a.email) S.profile.email = a.email;
      save();
      try { localStorage.setItem('nexbank.authPrompted', '1'); } catch (_) {}
      closeSheet(); render(); toast('Login local realizado');
    });

    const regBtn = $('#auth-register', el);
    if (regBtn) regBtn.addEventListener('click', async () => {
      const p = payload();
      if (!p.name) return msg('Informe seu nome.');
      if (!p.email || !p.email.includes('@')) return msg('Informe um e-mail válido.');
      if (!p.password || p.password.length < 8) return msg('Use senha com pelo menos 8 caracteres.');
      regBtn.disabled = true;
      msg('Criando conta na nuvem...');
      try {
        const { r, d } = await api('/api/auth/register', { method: 'POST', body: { name: p.name, email: p.email, password: p.password }, auth: false });
        if (r.ok && d.token) {
          setToken(d.token);
          const salt = makeSalt();
          const passHash = await hashPassword(p.password, salt);
          authSave({ email: d.user.email, name: d.user.name, salt, passHash, loggedIn: true, emailVerified: !!d.user.emailVerified, cloud: true, createdAt: Date.now() });
          S.profile.name = d.user.name;
          S.profile.email = d.user.email;
          save();
          await syncDataToCloud();
          try { localStorage.setItem('nexbank.authPrompted', '1'); } catch (_) {}
          closeSheet(); render();
          toast('Conta criada na nuvem! Confira o e-mail.', { success: true });
          setTimeout(() => remindersSheet(), 400);
          return;
        }
        if (d.error === 'email_in_use') { regBtn.disabled = false; return msg('Este e-mail já está cadastrado. Use Entrar.'); }
        if (d.error === 'password_too_short') { regBtn.disabled = false; return msg('Use senha com pelo menos 8 caracteres.'); }
      } catch (_) { /* offline local */ }
      // Local fallback
      const prev = authLoad();
      if (prev && prev.email && prev.email.toLowerCase() === p.email && prev.passHash) {
        regBtn.disabled = false;
        return msg('Este e-mail já está cadastrado neste aparelho.');
      }
      const salt = makeSalt();
      const passHash = await hashPassword(p.password, salt);
      const verifyCode = makeCode(6);
      authSave({ email: p.email, name: p.name, salt, passHash, loggedIn: true, emailVerified: false, verifyCode, verifyExpires: Date.now() + 30*60*1000, createdAt: Date.now() });
      S.profile.name = p.name;
      S.profile.email = p.email;
      save();
      await sendAppEmail(p.email, 'NexBank — confirme seu e-mail', `Olá, ${p.name}!\n\nCódigo: ${verifyCode}\n\n— NexBank`);
      try { localStorage.setItem('nexbank.authPrompted', '1'); } catch (_) {}
      closeSheet(); render();
      toast('Conta local criada (sem nuvem).');
      setTimeout(() => remindersSheet(), 400);
    });

    const forgotBtn = $('#auth-to-forgot', el);
    if (forgotBtn) forgotBtn.addEventListener('click', () => { mode = 'forgot'; shell(); });
    const loginTab = $('#auth-to-login', el);
    if (loginTab) loginTab.addEventListener('click', () => { mode = 'login'; shell(); });
    const sendCode = $('#auth-send-code', el);
    if (sendCode) sendCode.addEventListener('click', async () => {
      const email = payload().email;
      if (!email) return msg('Informe o e-mail cadastrado.');
      sendCode.disabled = true;
      await sendRecovery(email);
      sendCode.disabled = false;
    });
    const resend = $('#auth-resend', el);
    if (resend) resend.addEventListener('click', async () => {
      const rec = recoveryLoad();
      const email = (rec && rec.email) || payload().email || (authLoad() || {}).email;
      if (!email) return msg('Informe o e-mail.');
      resend.disabled = true;
      await sendRecovery(email);
      resend.disabled = false;
    });
    const confirmReset = $('#auth-confirm-reset', el);
    if (confirmReset) confirmReset.addEventListener('click', async () => {
      const code = ($('#auth-code', el)?.value || '').trim();
      const password = payload().password;
      const rec = recoveryLoad();
      if (!rec || !rec.codeHash) return msg('Peça um novo código em Esqueci minha senha.');
      if (Date.now() > (rec.expires || 0)) return msg('Código expirado. Solicite outro.');
      if (!code || code.length < 6) return msg('Digite o código de 6 dígitos.');
      if (!password || password.length < 8) return msg('Nova senha com pelo menos 8 caracteres.');
      const h = await hashPassword(code, rec.salt);
      if (!timingSafeEqual(h, rec.codeHash)) return msg('Código inválido.');
      const a = authLoad();
      if (!a || a.email.toLowerCase() !== rec.email) return msg('Conta não encontrada.');
      const salt = makeSalt();
      a.salt = salt;
      a.passHash = await hashPassword(password, salt);
      a.loggedIn = true;
      authSave(a);
      recoverySave(null);
      closeSheet();
      toast('Senha redefinida com sucesso', { success: true });
    });
    const logout = $('#auth-logout', el);
    if (logout) logout.addEventListener('click', () => { authClearSession(); closeSheet(); toast('Sessão encerrada'); });
    const gotoCh = $('#auth-goto-channels', el);
    if (gotoCh) gotoCh.addEventListener('click', () => { closeSheet(); setTimeout(() => remindersSheet(), 220); });
  };

  shell();
}

function remindersSheet() {
  const a = authLoad() || {};
  const email = (S.profile.email || a.email || '').trim();
  const verified = !!(a.emailVerified);
  openSheet('Lembretes por e-mail', `
    <p class="auth-lead">Cadastre seu e-mail, receba o código de 6 dígitos e confirme abaixo para concluir a verificação.</p>

    <div class="channel-card">
      <div class="channel-head">
        <span class="channel-ic">${icon('remind')}</span>
        <div>
          <div class="channel-title">E-mail</div>
          <div class="channel-sub" id="email-state">${
            email
              ? (verified ? 'Verificado: ' + esc(email) : 'Pendente de verificação: ' + esc(email))
              : 'Nenhum e-mail cadastrado'
          }</div>
        </div>
      </div>
      <div class="field" style="margin-top:12px"><label>Seu e-mail pessoal</label><input id="ch-email" type="email" placeholder="seu@gmail.com" value="${esc(email)}"></div>
      <button class="btn ghost" id="ch-email-save">Salvar e-mail</button>
      <button class="btn ghost" id="ch-email-confirm" style="margin-top:8px">Enviar código de confirmação</button>

      <div class="field" style="margin-top:16px">
        <label>Código recebido no e-mail</label>
        <input id="ch-code" inputmode="numeric" maxlength="6" placeholder="000000" autocomplete="one-time-code">
      </div>
      <button class="btn" id="ch-email-verify">Confirmar código</button>
      <button class="btn ghost" id="ch-email-test" style="margin-top:8px">Enviar lembrete de teste</button>
    </div>

    <div id="ch-msg" class="auth-msg"></div>
  `, (el) => {
    const msg = (t) => { const n = $('#ch-msg', el); if (n) n.textContent = t; else toast(t); };
    const setState = (emailVal, isVerified) => {
      const node = $('#email-state', el);
      if (!node) return;
      if (!emailVal) node.textContent = 'Nenhum e-mail cadastrado';
      else node.textContent = (isVerified ? 'Verificado: ' : 'Pendente de verificação: ') + emailVal;
    };
    const openBillsText = () => {
      const open = (S.bills || []).filter((b) => !b.paid);
      if (!open.length) return 'NexBank: você não tem contas em aberto no momento.';
      const lines = open.slice(0, 8).map((b) => `• ${b.name}: ${fmt(b.amount)} (dia ${b.due})`);
      return 'NexBank — contas a pagar:\n' + lines.join('\n');
    };

    $('#ch-email-save', el).addEventListener('click', () => {
      const emailVal = ($('#ch-email', el).value || '').trim().toLowerCase();
      if (!emailVal || !emailVal.includes('@')) return msg('Informe um e-mail válido.');
      S.profile.email = emailVal;
      const acc = authLoad() || {};
      if (acc.email && acc.email !== emailVal) {
        acc.emailVerified = false;
        acc.verifyCode = '';
      }
      acc.email = emailVal;
      authSave(acc);
      save();
      setState(emailVal, !!acc.emailVerified);
      msg('E-mail salvo neste aparelho.');
      toast('E-mail salvo');
    });

    $('#ch-email-confirm', el).addEventListener('click', async () => {
      const emailVal = ($('#ch-email', el).value || '').trim().toLowerCase();
      if (!emailVal || !emailVal.includes('@')) return msg('Informe um e-mail válido.');
      msg('Enviando código...');
      try {
        const { r, d } = await api('/api/auth/send-code', { method: 'POST', body: { email: emailVal } });
        if (r.ok) {
          S.profile.email = emailVal; save();
          const acc = authLoad() || {}; acc.email = emailVal; acc.emailVerified = false; authSave(acc);
          setState(emailVal, false);
          msg(d.needsActivation
            ? 'Ative o e-mail pelo link (caixa de entrada/spam) e envie o código de novo.'
            : 'Código enviado! Verifique a caixa de entrada e o spam. Na 1ª vez pode chegar um e-mail de ativação — confirme o link e envie de novo.');
          toast('Código enviado');
          return;
        }
      } catch (_) {}
      const code = makeCode(6);
      const acc = authLoad() || {};
      acc.email = emailVal;
      acc.verifyCode = code;
      acc.verifyExpires = Date.now() + 30 * 60 * 1000;
      acc.emailVerified = false;
      authSave(acc);
      S.profile.email = emailVal;
      save();
      setState(emailVal, false);
      msg('Enviando código para o seu e-mail...');
      const sent = await sendAppEmail(
        emailVal,
        'NexBank — código de confirmação',
        `Olá!\n\nSeu código para confirmar o e-mail no NexBank é:\n\n${code}\n\nDigite este código no aplicativo (tela Lembretes por e-mail → "Código recebido no e-mail").\nO código vale por 30 minutos.\n\n— NexBank`
      );
      if (sent.ok) {
        msg(sent.needsActivation
          ? 'Chegou um e-mail de ativação do provedor. Confirme o link (caixa de entrada/spam) e toque de novo em "Enviar código".'
          : 'Código enviado! Abra seu e-mail, copie os 6 dígitos e cole no campo abaixo.');
        toast('Código enviado');
        const codeInput = $('#ch-code', el);
        if (codeInput) codeInput.focus();
      } else {
        msg(sent.error === 'network'
          ? 'Servidor da nuvem indisponível no momento. Tente de novo em alguns minutos.'
          : 'Não foi possível enviar agora. Verifique o e-mail e tente de novo.');
      }
    });

    $('#ch-email-verify', el).addEventListener('click', async () => {
      const code = ($('#ch-code', el).value || '').trim();
      const emailVal = ($('#ch-email', el).value || S.profile.email || '').trim().toLowerCase();
      if (!code || code.length < 6) return msg('Digite o código de 6 dígitos que chegou no e-mail.');
      // Cloud verify
      try {
        const { r, d } = await api('/api/auth/verify-code', { method: 'POST', body: { email: emailVal, code }, auth: false });
        if (r.ok) {
          const acc = authLoad() || {};
          acc.email = emailVal;
          acc.emailVerified = true;
          acc.verifyCode = '';
          authSave(acc);
          setState(emailVal, true);
          msg('E-mail confirmado com sucesso (nuvem)!');
          toast('E-mail verificado', { success: true });
          const codeInput = $('#ch-code', el);
          if (codeInput) codeInput.value = '';
          return;
        }
        if (d.error === 'invalid_code') return msg('Código inválido. Confira o e-mail e tente de novo.');
        if (d.error === 'code_expired') return msg('Código expirado. Envie um novo código.');
      } catch (_) {}
      // Local verify
      const acc = authLoad();
      if (!acc || !acc.verifyCode) return msg('Peça um código primeiro em "Enviar código de confirmação".');
      if (acc.verifyExpires && Date.now() > acc.verifyExpires) return msg('Código expirado. Envie um novo código.');
      if (code !== String(acc.verifyCode)) return msg('Código inválido. Confira o e-mail e tente de novo.');
      acc.emailVerified = true;
      acc.verifyCode = '';
      acc.verifyExpires = 0;
      authSave(acc);
      setState(acc.email || '', true);
      msg('E-mail confirmado com sucesso!');
      toast('E-mail verificado', { success: true });
      const codeInput = $('#ch-code', el);
      if (codeInput) codeInput.value = '';
    });

    $('#ch-email-test', el).addEventListener('click', async () => {
      const emailVal = ($('#ch-email', el).value || S.profile.email || '').trim().toLowerCase();
      if (!emailVal || !emailVal.includes('@')) return msg('Salve um e-mail primeiro.');
      const acc = authLoad() || {};
      if (!acc.emailVerified) return msg('Confirme o código do e-mail antes de enviar lembretes de teste.');
      msg('Enviando lembrete de teste...');
      const sent = await sendAppEmail(emailVal, 'NexBank — lembrete de contas', openBillsText() + '\n\n— Enviado pelo NexBank no seu aparelho');
      if (sent.ok) {
        msg(sent.needsActivation
          ? 'Ative o e-mail pelo link que chegou (caixa de entrada/spam) e tente de novo.'
          : 'Lembrete de teste enviado para o seu e-mail.');
        if (!sent.needsActivation) toast('Lembrete enviado');
      } else {
        msg(sent.error === 'network'
          ? 'Falha ao enviar. Verifique a internet.'
          : 'Falha no envio. Tente outra vez em instantes.');
      }
    });
  });
}

/* ---------------- actions ---------------- */
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act],[data-account],[data-tx],[data-holding],[data-bill],[data-bill-edit],[data-cat],[data-range],[data-view]');
  if (!t) return;

  if (t.dataset.view) { switchView(t.dataset.view); return; }
  if (t.dataset.range) { chartRange = +t.dataset.range; renderHome(); return; }
  if (t.dataset.cat) { txFilter = t.dataset.cat; renderTx(); return; }
  if (t.dataset.bill) {
    if (t.closest('#sheet-root')) return;
    const b = S.bills.find((x) => x.id === t.dataset.bill);
    b.paid = !b.paid; save(); render(); toast(b.paid ? 'Conta paga' : 'Conta reaberta'); return;
  }
  if (t.dataset.billEdit) { billEditSheet(S.bills.find((x) => x.id === t.dataset.billEdit)); return; }
  if (t.dataset.account) {
    if (t.dataset.account === 'portfolio') { switchView('invest'); return; }
    accountSheet(accountById(t.dataset.account)); return;
  }
  if (t.dataset.tx) { txSheet(S.txs.find((x) => x.id === t.dataset.tx)); return; }
  if (t.dataset.holding) { holdingSheet(S.holdings.find((x) => x.id === t.dataset.holding)); return; }

  switch (t.dataset.act) {
    case 'new-tx': txSheet(); break;
    case 'new-account': accountSheet(); break;
    case 'new-holding': holdingSheet(); break;
    case 'bills': billsSheet(); break;
    case 'reminders': remindersSheet(); break;
    case 'auth': authSheet(); break;
    case 'edit-profile': profileSheet(); break;
    case 'go-accounts': switchView('accounts'); break;
    case 'go-tx': switchView('tx'); break;
    case 'tx-prev':
      txMonthDir = -1; txMonth = shiftMonth(txMonth, -1); haptic(6); renderTx(); break;
    case 'tx-next': {
      const next = shiftMonth(txMonth, 1);
      if (next <= today().slice(0, 7)) { txMonthDir = 1; txMonth = next; haptic(6); renderTx(); }
      else toast('Já está no mês atual');
      break;
    }
    case 'set-goal': goalSheet(); break;
    case 'export': exportData(); break;
    case 'install': installApp(); break;
    case 'import': $('#importfile')?.click(); break;
    case 'reset': confirmReset(); break;
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'importfile' && e.target.files[0]) {
    const f = e.target.files[0];
    const r = new FileReader();
    r.onload = () => {
      try {
        const d = JSON.parse(r.result);
        if (!d.accounts || !d.txs) throw 0;
        S = d; save(); render(); toast('Backup restaurado');
      } catch (err) { toast('Arquivo inválido'); }
    };
    r.readAsText(f);
  }
});

function haptic(ms) { try { if (window.AndroidBridge && window.AndroidBridge.vibrate) window.AndroidBridge.vibrate(ms || 8); } catch (e) {} }
function greetByHour() {
  const h = new Date().getHours();
  if (h < 5) return 'Boa madrugada';
  if (h < 12) return 'Bom dia';
  if (h < 18) return 'Boa tarde';
  return 'Boa noite';
}
function successFlash() {
  haptic(14);
  const el = document.createElement('div');
  el.className = 'success-flash';
  el.innerHTML = '<div class="ring"><svg viewBox="0 0 24 24"><path d="M5 13l4 4L19 7" stroke-dasharray="30" stroke-dashoffset="30" style="animation:checkDraw .45s .1s forwards"/></svg></div>';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 700);
}
function dailyInsight() {
  const thisMonth = today().slice(0, 7);
  const spent = S.txs.filter((t) => t.date.slice(0, 7) === thisMonth && t.amount < 0 && t.cat !== 'investimento').reduce((a, t) => a + Math.abs(t.amount), 0);
  const income = S.txs.filter((t) => t.date.slice(0, 7) === thisMonth && t.amount > 0).reduce((a, t) => a + t.amount, 0);
  const billsOpen = (S.bills || []).filter((b) => !b.paid);
  const nextBill = billsOpen.slice().sort((a, b) => a.due - b.due)[0];
  const day = new Date().getDate();
  const cash = S.accounts.filter((a) => a.type !== 'credit').reduce((s, a) => s + (Number(a.balance) || 0), 0);
  if (nextBill && nextBill.due <= day + 3) {
    return { title: 'Conta perto do vencimento', sub: `${nextBill.name} · R$ ${Number(nextBill.amount).toFixed(2).replace('.', ',')} · dia ${nextBill.due}` };
  }
  if (income > 0 && spent > income * 0.85) {
    return { title: 'Atenção ao ritmo de gastos', sub: 'Você já usou boa parte das entradas do mês. Vale segurar compras extras.' };
  }
  if (income === 0 && spent > 0) {
    return { title: 'Registre suas entradas', sub: 'Há saídas neste mês, mas nenhuma entrada lançada. O extrato fica mais claro com o salário/PIX.' };
  }
  if (cash > 0 && billsOpen.length === 0) {
    return { title: 'Tudo em dia por aqui', sub: 'Nenhuma conta pendente. Que tal guardar uma parte do saldo em reserva?' };
  }
  if (spent === 0 && income === 0) {
    return { title: 'Comece pelo dia a dia', sub: 'Lance um gasto ou uma receita para ver o extrato e o patrimônio evoluírem.' };
  }
  const left = income - spent;
  if (left > 0) {
    return { title: 'Sobrou no mês até agora', sub: `Resultado parcial positivo de ${fmt(left)}. Bom momento para meta ou reserva.` };
  }
  return { title: 'Resumo do dia', sub: `Patrimônio líquido em ${fmt(netWorth(S))}. Toque em Nova transação para registrar o dia.` };
}

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
  if (VIEW === 'more') renderMore();
});
window.addEventListener('appinstalled', () => { deferredInstall = null; toast('NexBank instalado'); });

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
function installRow() {
  if (isStandalone()) return '';
  if (!deferredInstall && !/iphone|ipad|ipod/i.test(navigator.userAgent)) return '';
  return `<button class="setrow" data-act="install"><span class="ic">${icon('download')}</span><span class="mid"><span class="t1">Instalar aplicativo</span><span class="t2">Adicionar à tela inicial e usar offline</span></span><span class="chev">›</span></button>`;
}

function switchView(v) {
  VIEW = v;
  haptic(6);
  $$('.view').forEach((s) => {
    const on = s.id === 'view-' + v;
    s.classList.toggle('active', on);
  });
  $$('.tab[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  const el = $('#view-' + v);
  if (el) {
    el.scrollTop = 0;
    el.classList.remove('anim-in');
    void el.offsetWidth;
    el.classList.add('anim-in');
  }
}

function goalSheet() {
  const current = Number(S.profile.monthlyGoal) || 0;
  openSheet('Meta mensal de gastos', `
    <p class="auth-lead">Defina quanto pretende gastar no mês. A barra na home e no extrato mostra o progresso.</p>
    <div class="field"><label>Limite de gastos (R$)</label>
      <input id="goal-val" inputmode="decimal" placeholder="Ex: 2500" value="${current ? String(current).replace('.', ',') : ''}">
    </div>
    <button class="btn" id="goal-save">Salvar meta</button>
    <button class="btn ghost" id="goal-clear" style="margin-top:10px">Remover meta</button>
    <div id="goal-msg" class="auth-msg"></div>
  `, (el) => {
    const msg = (t) => { const n = $('#goal-msg', el); if (n) n.textContent = t; };
    $('#goal-save', el).addEventListener('click', () => {
      const raw = ($('#goal-val', el).value || '').replace(/\\s/g, '').replace(',', '.');
      const v = Number(raw);
      if (!v || v <= 0) return msg('Informe um valor maior que zero.');
      S.profile.monthlyGoal = Math.round(v * 100) / 100;
      save();
      closeSheet();
      render();
      toast('Meta mensal salva', { success: true });
    });
    $('#goal-clear', el).addEventListener('click', () => {
      S.profile.monthlyGoal = 0;
      save();
      closeSheet();
      render();
      toast('Meta removida');
    });
  });
}

function exportData() {
  if (window.AndroidBridge && window.AndroidBridge.share) {
    window.AndroidBridge.share('Backup NexBank', JSON.stringify(S));
    toast('Backup pronto para compartilhar');
    return;
  }
  try {
    const blob = new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'nexbank-backup.json'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    toast('Backup gerado');
  } catch (err) {
    if (window.AndroidBridge && window.AndroidBridge.share) {
      window.AndroidBridge.share('Backup NexBank', JSON.stringify(S, null, 2));
    } else toast('Não foi possível exportar');
  }
}

async function installApp() {
  if (deferredInstall) {
    deferredInstall.prompt();
    const choice = await deferredInstall.userChoice;
    if (choice && choice.outcome === 'accepted') toast('Instalando o NexBank');
    deferredInstall = null;
    renderMore();
    return;
  }
  openSheet('Instalar na tela inicial', `
    <p style="font-size:13.5px;color:var(--text-2);line-height:1.65;margin:2px 0 14px">
      O NexBank funciona como aplicativo, com ícone próprio e acesso offline, sem passar pela loja.
    </p>
    <div class="card" style="padding:14px 16px;background:var(--surface-2)">
      <p style="font-size:13px;color:var(--text-2);line-height:1.7;margin:0">
        <b style="color:var(--text)">iPhone / iPad</b><br>Toque em Compartilhar e depois em “Adicionar à Tela de Início”.<br><br>
        <b style="color:var(--text)">Android (Chrome)</b><br>Toque no menu ⋮ e escolha “Instalar aplicativo”.<br><br>
        <b style="color:var(--text)">Computador</b><br>Clique no ícone de instalação na barra de endereço.
      </p>
    </div>
    <button class="btn" data-close style="margin-top:16px">Entendi</button>
  `);
}

function confirmReset() {
  openSheet('Limpar dados', `
    <p style="font-size:13.5px;color:var(--text-2);line-height:1.6">Isso apagará contas, transações, investimentos e contas a pagar deste aparelho. O NexBank ficará vazio. Não dá para desfazer.</p>
    <button class="btn danger" id="c-yes" style="margin-top:18px">Sim, apagar tudo</button>
    <button class="btn ghost" data-close style="margin-top:10px">Cancelar</button>
  `, (el) => {
    $('#c-yes', el).addEventListener('click', () => {
      try { localStorage.removeItem(KEY); } catch (e) { /* storage may be restricted */ }
      S = emptyState();
      save();
      closeSheet();
      render();
      switchView('home');
      toast('Todos os dados foram apagados');
    });
  });
}

$('#fab').addEventListener('click', () => { haptic(12); txSheet(); });

/* back button from Android */
window.nexBack = function () {
  if (sheetOpen) { closeSheet(); return true; }
  if (VIEW !== 'home') { switchView('home'); return true; }
  return false;
};

/* boot */
render();
const boot = (location.hash || '#home').slice(1);
switchView(['home', 'accounts', 'tx', 'invest', 'more'].includes(boot) ? boot : 'home');
window.addEventListener('hashchange', () => switchView((location.hash || '#home').slice(1)));
if (new URLSearchParams(location.search).get('gmail') === 'connected') {
  history.replaceState({}, '', location.pathname + location.hash);
  setTimeout(() => { toast('Gmail conectado com sucesso'); syncReminderData(true); }, 350);
}
setTimeout(() => syncReminderData(false), 500);
const resetToken = new URLSearchParams(location.search).get('reset');
if (resetToken) setTimeout(() => authSheet(resetToken), 400);
else {
  let authPrompted = false;
  try { authPrompted = localStorage.getItem('nexbank.authPrompted') === '1'; } catch (_) { /* storage may be restricted */ }
  if (!authPrompted && !S.profile.name) setTimeout(() => authSheet('', true), 450);
}
