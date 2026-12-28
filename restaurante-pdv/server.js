'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { openDb } = require('./db');
const { PRESETS } = require('./presets');
const printing = require('./printing');
const pix = require('./pix');
const fiscal = require('./fiscal');

/* ===================== configuração ===================== */
const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_USER = (process.env.ADMIN_USER || 'admin').trim().toLowerCase();
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const SESSION_HOURS = +process.env.SESSION_HOURS || 14;
const BACKUP_KEEP = +process.env.BACKUP_KEEP || 14;
const BACKUP_HOUR = process.env.BACKUP_HOUR === undefined || process.env.BACKUP_HOUR === '' ? 4 : +process.env.BACKUP_HOUR;
const TRUST_PROXY = process.env.TRUST_PROXY !== '0';
const PUBLIC_DIR = path.join(__dirname, 'public');
let TZ = process.env.TZ || 'America/Sao_Paulo';
try { new Intl.DateTimeFormat('en-CA', { timeZone: TZ }); } catch (e) { TZ = 'America/Sao_Paulo'; }

const COLS = ['cfg', 'menu', 'stock', 'orders', 'customers', 'buggies', 'fichas', 'cash', 'senhas', 'expenses', 'losses', 'inv', 'closings', 'coupons', 'reservas'];
const PRIV = ['expenses', 'losses', 'inv'];            /* só o gerente enxerga */
const SRV_ONLY = ['losses', 'inv', 'closings'];
const ID_RE = /^[A-Za-z0-9_\-.:~@+]{1,200}$/;
const METHODS = ['Dinheiro', 'Pix', 'Crédito', 'Débito'];
const KITCHEN_ST = ['novo', 'preparando', 'pronto', 'entregue'];
const ROLES = ['gerente', 'caixa', 'garcom', 'cozinha', 'impressora'];
const CODEPAGE = process.env.PRINT_CODEPAGE === undefined || process.env.PRINT_CODEPAGE === '' ? 3 : +process.env.PRINT_CODEPAGE;

/* Quem lê e quem escreve cada coleção */
const READ = {
  gerente: COLS,
  caixa: COLS.filter(c => !PRIV.includes(c)),
  garcom: ['cfg', 'menu', 'stock', 'orders', 'senhas', 'buggies', 'reservas'],
  cozinha: ['cfg', 'menu', 'stock', 'orders'],
  impressora: [],
};
const WRITE = {
  gerente: COLS.filter(c => !SRV_ONLY.includes(c)),
  caixa: ['orders', 'customers', 'buggies', 'fichas', 'cash', 'senhas', 'reservas'],
  garcom: ['orders', 'senhas', 'reservas'],
  cozinha: ['orders'],
  impressora: [],
};
const DELETE = { gerente: COLS.filter(c => !SRV_ONLY.includes(c)), caixa: ['senhas', 'customers', 'reservas'], garcom: ['reservas'], cozinha: [], impressora: [] };
const can = (map, role, col) => !!(map[role] && map[role].includes(col));

/* ===================== utilidades ===================== */
const num = (v, d = 0) => { const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.')); return Number.isFinite(n) ? n : d; };
const round2 = v => Math.round(v * 100) / 100;
const round3 = v => Math.round(v * 1000) / 1000;
const str = (v, max = 200) => typeof v === 'string' ? v.slice(0, max) : '';
const uid = () => Array.from(crypto.randomBytes(8), b => (b % 36).toString(36)).join('');
const clone = o => JSON.parse(JSON.stringify(o));
const dayKey = t => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });
const hourNow = () => +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date());
const clampKg = (v, d) => { const n = round3(num(v, d)); return n < 0.001 ? 0.001 : n > 50 ? 50 : n; };
const clampQty = (v, d) => { const n = Math.floor(num(v, d)); return n < 1 ? 1 : n > 999 ? 999 : n; };

class HttpError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra || {}; } }
const bad = (m, extra) => new HttpError(400, m, extra);
class Reply { constructor(status, body, headers) { this.status = status; this.body = body; this.headers = headers || {}; } }

function limiter(max, windowMs) {
  const m = new Map();
  const t = setInterval(() => { const n = Date.now(); m.forEach((e, k) => { if (n - e.t > windowMs) m.delete(k); }); }, 5 * 60 * 1000);
  t.unref();
  const get = k => { const e = m.get(k); return e && Date.now() - e.t <= windowMs ? e : null; };
  return {
    blocked: k => { const e = get(k); return !!e && e.c >= max; },
    hit: k => { let e = get(k); if (!e) { e = { t: Date.now(), c: 0 }; m.set(k, e); } e.c++; return e.c <= max; },
    reset: k => m.delete(k),
  };
}

/* ===================== banco ===================== */
fs.mkdirSync(DATA_DIR, { recursive: true });
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const { engine, db } = openDb(path.join(DATA_DIR, 'restaurante.db'));
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.exec(`
CREATE TABLE IF NOT EXISTS docs (
  col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL,
  PRIMARY KEY (col, id));
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, login TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL,
  hash TEXT NOT NULL, tv INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, user TEXT NOT NULL, role TEXT NOT NULL,
  action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS opids (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, res TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS print_jobs (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, printer TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
  data TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
  lease INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS joined (id TEXT PRIMARY KEY, dest TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS print_jobs_status ON print_jobs (status, printer);
`);

const qAllDocs = db.prepare('SELECT col, id, data FROM docs');
const qGetDoc = db.prepare('SELECT data FROM docs WHERE col = ? AND id = ?');
const qColDocs = db.prepare('SELECT id, data FROM docs WHERE col = ?');
const qPutDoc = db.prepare(`INSERT INTO docs (col, id, data, updated) VALUES (?, ?, ?, ?)
  ON CONFLICT (col, id) DO UPDATE SET data = excluded.data, updated = excluded.updated`);
const qDelDoc = db.prepare('DELETE FROM docs WHERE col = ? AND id = ?');
const qDelCol = db.prepare('DELETE FROM docs WHERE col = ?');
const qUserById = db.prepare('SELECT * FROM users WHERE id = ?');
const qUserByLogin = db.prepare('SELECT * FROM users WHERE login = ?');
const qUsers = db.prepare('SELECT * FROM users ORDER BY name COLLATE NOCASE');
const qUserIns = db.prepare('INSERT INTO users (id, login, name, role, hash, tv, active, created) VALUES (?, ?, ?, ?, ?, 1, 1, ?)');
const qUserUpd = db.prepare('UPDATE users SET name = ?, role = ?, active = ?, hash = ?, tv = ? WHERE id = ?');
const qUserDel = db.prepare('DELETE FROM users WHERE id = ?');
const qUserCount = db.prepare('SELECT COUNT(*) n FROM users');
const qAudit = db.prepare('INSERT INTO audit (ts, user, role, action, detail) VALUES (?, ?, ?, ?, ?)');
const qAuditList = db.prepare('SELECT ts, user, role, action, detail FROM audit ORDER BY id DESC LIMIT ?');
const qOpGet = db.prepare('SELECT res FROM opids WHERE id = ?');
const qOpIns = db.prepare('INSERT INTO opids (id, ts, res) VALUES (?, ?, ?)');

const qOpenDocs = db.prepare("SELECT data FROM docs WHERE col = 'orders' AND data LIKE '%\"status\":\"aberto\"%'");
const qJoinGet = db.prepare('SELECT dest FROM joined WHERE id = ?');
const qJoinPut = db.prepare('INSERT INTO joined (id, dest, ts) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET dest = excluded.dest, ts = excluded.ts');
const getDoc = (col, id) => { const r = qGetDoc.get(col, id); return r ? JSON.parse(r.data) : null; };
const putRaw = (col, id, data) => qPutDoc.run(col, id, JSON.stringify(data), Date.now());
const colMap = col => new Map(qColDocs.all(col).map(r => [r.id, JSON.parse(r.data)]));
const tx = fn => db.transaction(fn);
const audit = (u, action, detail) => { try { qAudit.run(Date.now(), u ? u.name : '(sistema)', u ? u.role : '-', action, String(detail || '').slice(0, 400)); } catch (e) { console.error('audit', e.message); } };

/* ---------- dados iniciais (só na primeira vez) ---------- */
function seed() {
  if (db.prepare("SELECT COUNT(*) n FROM docs WHERE col = 'cfg'").get().n) return;
  const tables = []; for (let i = 1; i <= 12; i++) tables.push('Mesa ' + i);
  const stock = [['caf', 'Café em grão', 'kg', 6, 2], ['pao', 'Pão de hambúrguer', 'un', 40, 15], ['bat', 'Batata', 'kg', 12, 4],
    ['lar', 'Laranja', 'un', 90, 30], ['ref', 'Refrigerante lata', 'un', 48, 24], ['cer', 'Cerveja long neck', 'un', 60, 24]];
  const menu = [
    ['Cafés', 'Cappuccino', 9, 'caf', .02], ['Cafés', 'Latte', 10, 'caf', .02], ['Cafés', 'Americano', 7, 'caf', .015], ['Cafés', 'Mocha', 12, 'caf', .02],
    ['Lanches', 'X-Bacon', 29.9, 'pao', 1], ['Lanches', 'Sanduíche natural', 18, '', 1], ['Lanches', 'Bagel', 15.6, '', 1],
    ['Pratos', 'Prato do dia', 32, '', 1], ['Pratos', 'Salada Caesar', 26.5, '', 1], ['Pratos', 'Peixe frito com baião', 68, '', 1],
    ['Porções', 'Batata frita', 22, 'bat', .3], ['Porções', 'Isca de peixe', 42, '', 1],
    ['Bebidas', 'Suco de laranja', 9, 'lar', 4], ['Bebidas', 'Refrigerante lata', 6, 'ref', 1], ['Bebidas', 'Água mineral', 4, '', 1], ['Bebidas', 'Cerveja long neck', 12, 'cer', 1],
    ['Sobremesas', 'Muffin', 8, '', 1], ['Sobremesas', 'Pudim', 12, '', 1]];
  db.transaction(() => {
    putRaw('cfg', 'main', { cfg: { name: 'Restaurante PDV', taxa: 10, meta: 5000, prizes: [500, 300, 100], qrDireto: false }, tables, _rev: 1 });
    stock.forEach(s => putRaw('stock', s[0], { id: s[0], name: s[1], unit: s[2], qty: s[3], min: s[4], _rev: 1 }));
    menu.forEach((m, i) => putRaw('menu', 'm' + i, { id: 'm' + i, cat: m[0], name: m[1], price: m[2], stock: m[3], use: m[4], off: false, _rev: 1 }));
  })();
}
seed();

/* ===================== senhas de acesso e sessões ===================== */
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  return 's1$' + salt.toString('hex') + '$' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function checkPw(pw, stored) {
  const p = String(stored).split('$');
  if (p[0] !== 's1' || p.length !== 3) return false;
  const h = crypto.scryptSync(pw, Buffer.from(p[1], 'hex'), 32);
  const want = Buffer.from(p[2], 'hex');
  return want.length === h.length && crypto.timingSafeEqual(h, want);
}
const DUMMY_HASH = hashPw(crypto.randomBytes(8).toString('hex'));

const keyFile = path.join(DATA_DIR, 'session.key');
let SECRET;
try { SECRET = fs.readFileSync(keyFile); } catch (e) { SECRET = null; }
if (!SECRET || SECRET.length < 32) { SECRET = crypto.randomBytes(48); fs.writeFileSync(keyFile, SECRET, { mode: 0o600 }); }
const b64u = b => Buffer.from(b).toString('base64url');
const mac = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
function signSession(u) {
  const p = b64u(JSON.stringify({ u: u.id, tv: u.tv, exp: Date.now() + SESSION_HOURS * 3600 * 1000 }));
  return p + '.' + mac(p);
}
function parseCookies(req) {
  const o = {};
  String(req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) { try { o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (e) { /* ignora */ } }
  });
  return o;
}
function userFromToken(tok) {
  if (!tok || typeof tok !== 'string') return null;
  const i = tok.indexOf('.');
  if (i < 1) return null;
  const p = tok.slice(0, i), sig = tok.slice(i + 1);
  const want = mac(p);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  let d; try { d = JSON.parse(Buffer.from(p, 'base64url').toString()); } catch (e) { return null; }
  if (!d || d.exp < Date.now()) return null;
  const u = qUserById.get(d.u);
  if (!u || !u.active || u.tv !== d.tv) return null;
  return u;
}
const publicUser = u => ({ id: u.id, login: u.login, name: u.name, role: u.role, active: !!u.active });

function ensureAdmin() {
  if (qUserCount.get().n) return;
  const pass = ADMIN_PASS || Array.from(crypto.randomBytes(8), b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  qUserIns.run(uid(), ADMIN_USER, 'Administrador', 'gerente', hashPw(pass), Date.now());
  const line = '='.repeat(60);
  console.log(line + '\n PRIMEIRO ACESSO\n usuário: ' + ADMIN_USER + '\n senha:   ' + pass +
    (ADMIN_PASS ? '' : '\n (senha gerada automaticamente: troque em Ajustes > Minha conta)') + '\n' + line);
}
ensureAdmin();

/* ===================== tempo real (SSE) ===================== */
const clients = new Set();
function broadcast(ev) {
  const msg = 'data: ' + JSON.stringify(ev) + '\n\n';
  clients.forEach(c => {
    if (ev.col && !can(READ, c.role, ev.col)) return;
    try { c.res.write(msg); } catch (e) { clients.delete(c); }
  });
}
const broadcastChanges = (changes, by) => changes.forEach(c => broadcast({ col: c.col, id: c.id, data: c.data, by: by || '' }));
function kickUser(userId) { clients.forEach(c => { if (c.uid === userId) { try { c.res.end(); } catch (e) { /* já fechado */ } clients.delete(c); } }); }
setInterval(() => {
  clients.forEach(c => {
    const u = qUserById.get(c.uid);
    if (!u || !u.active || u.tv !== c.tv) { try { c.res.end(); } catch (e) { /* já fechado */ } clients.delete(c); }
  });
}, 60000).unref();

/* ===================== regras de negócio ===================== */
const menuMap = () => colMap('menu');
/* a comanda aberta de uma mesa (se houver mais de uma, vale a que tem itens) */
function openAt(table, exceptId) {
  const l = qOpenDocs.all().map(r => JSON.parse(r.data)).filter(o => o.status === 'aberto' && o.table === table && !o.kind && o.id !== exceptId);
  return l.find(o => o.lines.length) || l[0] || null;
}
/* comanda que foi juntada em outra: devolve o id da que ficou valendo */
function joinedTo(id) {
  let cur = id, n = 0, r;
  while (n++ < 20 && (r = qJoinGet.get(cur))) { cur = r.dest; if (qGetDoc.get('orders', cur)) break; }
  return cur === id ? '' : cur;
}
/* a senha do parceiro acompanha a comanda quando ela é juntada */
function moveSenhas(from, to, changes) {
  colMap('senhas').forEach((s, sid) => { if (s.order === from) { s.order = to; s._rev = (s._rev || 0) + 1; putRaw('senhas', sid, s); changes.push({ col: 'senhas', id: sid, data: s }); } });
}
const tablesOf = () => { const c = getDoc('cfg', 'main'); return (c && c.tables) || []; };

/* tipos de parceiros: mesma lógica do front para calcular a comissão */
function tiposOf(cfgDoc) {
  const c = (cfgDoc && cfgDoc.cfg) || {};
  return c.tipos && c.tipos.length ? c.tipos
    : [{ id: 'bugueiro', comissao: c.comissao == null ? 10 : c.comissao }, { id: 'moto', comissao: 10 }];
}
function comRate(b, cfgDoc) {
  const ts = tiposOf(cfgDoc);
  const t = ts.find(x => x.id === ((b && b.tipo) || 'bugueiro')) || ts[0];
  if (b && b.com !== '' && b.com != null) return +b.com;
  return t && t.comissao != null ? +t.comissao : 10;
}

/* adicionais (com preço), retiradas (grátis) e observação livre de uma linha; tudo validado contra o cardápio */
function cleanExtras(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, 30).map(x => ({ n: str(x && x.n, 40).trim(), p: Math.max(0, round2(num(x && x.p))) })).filter(x => x.n);
}
function cleanSem(raw) { return (Array.isArray(raw) ? raw : []).slice(0, 30).map(x => str(x, 30).trim()).filter(Boolean); }
function cleanTamanhos(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, 8).map(x => { const k = num(x && x.k, 1); return { n: str(x && x.n, 20).trim(), p: Math.max(0, round2(num(x && x.p))), k: k > 0 && k <= 20 ? round3(k) : 1 }; }).filter(x => x.n);
}
const sizeOf = (m, n) => m && Array.isArray(m.tamanhos) ? m.tamanhos.find(x => x.n === n) : undefined;
function cleanMods(raw, m, menu) {
  if (!raw || typeof raw !== 'object') raw = {};
  const wantAdd = new Set((Array.isArray(raw.add) ? raw.add : []).map(x => str(x && typeof x === 'object' ? x.n : x, 40).trim()));
  const wantSem = new Set((Array.isArray(raw.sem) ? raw.sem : []).map(x => str(x, 30).trim()));
  const add = (m.extras || []).filter(x => wantAdd.has(x.n)).map(x => ({ n: x.n, p: x.p }));
  const sem = (m.sem || []).filter(x => wantSem.has(x));
  const obs = str(raw.obs, 80).replace(/\s+/g, ' ').trim();
  const out = {};
  if (m.tamanhos && m.tamanhos.length) {                       /* item com tamanhos: sempre tem um tamanho (o primeiro, se nada válido) */
    const t = sizeOf(m, str(raw.tam, 20).trim()) || m.tamanhos[0];
    out.tam = t.n;
    const id2 = str(raw.meio, 60), m2 = m.meio && id2 && id2 !== m.id && menu ? menu.get(id2) : null;
    if (m2 && !m2.off && m2.meio && sizeOf(m2, t.n)) out.meio = m2.id;
  }
  if (add.length) out.add = add; if (sem.length) out.sem = sem; if (obs) out.obs = obs;
  return Object.keys(out).length ? out : undefined;
}
function modsPrice(m, mods, menu) {
  let base = num(m.price);
  const t = mods && mods.tam && sizeOf(m, mods.tam);
  if (t) {
    base = t.p;
    if (mods.meio) { const s2 = sizeOf(menu && menu.get(mods.meio), mods.tam); if (s2) base = Math.max(base, s2.p); }
  }
  return round2(base + ((mods && mods.add) || []).reduce((a, x) => a + num(x.p), 0));
}
function lineName(m, mods, menu) {
  let n = m.name;
  const m2 = mods && mods.meio && menu && menu.get(mods.meio);
  if (m2) n = '½ ' + m.name + ' + ½ ' + m2.name;
  return mods && mods.tam ? n + ' (' + mods.tam + ')' : n;
}
const modsKey = mods => mods ? JSON.stringify([(mods.add || []).map(x => x.n).sort(), (mods.sem || []).slice().sort(), mods.obs || '', mods.tam || '', mods.meio || '']) : '';
/* ficha técnica de UMA unidade da linha: tamanho multiplica (fator k) e meio a meio usa metade de cada sabor */
function lineRecipe(l, menu) {
  const m = menu.get(l.item); if (!m) return [];
  const mods = l.mods || {}, half = mods.meio ? 0.5 : 1, out = [];
  const kOf = (mm) => { const t = mods.tam && sizeOf(mm, mods.tam); return t ? num(t.k, 1) : 1; };
  recipeOf(m).forEach(r => out.push({ stock: r.stock, qty: r.qty * kOf(m) * half }));
  if (mods.meio) { const m2 = menu.get(mods.meio); if (m2) recipeOf(m2).forEach(r => out.push({ stock: r.stock, qty: r.qty * kOf(m2) * half })); }
  return out;
}
const recCost = (rec, stockMap) => round2(rec.reduce((a, r) => { const s = stockMap.get(r.stock); return a + (s ? num(s.cost) * r.qty : 0); }, 0));

function calcOrder(o, taxaPct) {
  const sub = round2(o.lines.reduce((a, l) => a + l.price * l.qty, 0));
  const taxa = o.taxa === false ? 0 : round2(sub * taxaPct / 100);
  const desc = Math.min(round2(o.desc || 0), round2(sub + taxa));
  const fee = round2(num(o.fee));
  return { sub, taxa, desc, fee, total: round2(sub + taxa - desc + fee) };
}

/* Baixa de estoque feita no servidor, uma vez só, quando a linha passa de rascunho para enviada */
/* ficha técnica: lista de { stock, qty } por unidade vendida (itens antigos têm um único insumo em stock/use) */
function recipeOf(m) {
  if (m && Array.isArray(m.recipe) && m.recipe.length) return m.recipe.filter(r => r && r.stock && num(r.qty) > 0);
  return m && m.stock ? [{ stock: m.stock, qty: num(m.use, 1) || 1 }] : [];
}
function recipeCost(m, stockMap) {
  return round2(recipeOf(m).reduce((a, r) => { const s = stockMap.get(r.stock); return a + (s ? num(s.cost) * r.qty : 0); }, 0));
}
function availOf(m, stockMap) {
  const rec = recipeOf(m);
  if (!rec.length) return 999;
  return Math.max(0, Math.min(...rec.map(r => { const s = stockMap.get(r.stock); return s ? Math.floor(s.qty / r.qty + 1e-9) : 999; })));
}
function deductLine(l, menu, side) {
  if (!menu.get(l.item)) return;
  lineRecipe(l, menu).forEach(r => {
    const s = side.get(r.stock) || getDoc('stock', r.stock);
    if (!s) return;
    s.qty = Math.max(0, round3(s.qty - l.qty * r.qty));
    side.set(r.stock, s);
  });
}
function flushStock(side, changes) {
  side.forEach((s, sid) => { s._rev = (s._rev || 0) + 1; putRaw('stock', sid, s); changes.push({ col: 'stock', id: sid, data: s }); });
}
function applyKitchen(l, r) {
  if (KITCHEN_ST.includes(r.st)) l.st = r.st;
  ['startedAt', 'readyAt'].forEach(k => { if (typeof r[k] === 'number' && Number.isFinite(r[k])) l[k] = r[k]; });
}

const DELIV_KEYS = ['kind', 'cli', 'fee', 'dst', 'courier', 'num', 'track', 'via'];
/* o status do delivery acompanha a cozinha: tudo pronto -> pronto; qualquer item em preparo -> em preparo */
function syncDelivery(o) {
  if (!o.kind || !['novo', 'preparo'].includes(o.dst)) return;
  const sent = o.lines.filter(l => l.sent);
  if (!sent.length) return;
  if (sent.every(l => l.st === 'pronto' || l.st === 'entregue')) o.dst = 'pronto';
  else if (sent.some(l => l.st !== 'novo')) o.dst = 'preparo';
}
function putOrder(user, id, raw, changes) {
  let ex = getDoc('orders', id);
  if (ex && ex.status !== 'aberto') return { conflict: true, doc: ex };          /* paga ou cancelada: ninguém mais altera */
  let redirected = false;
  const oldId = id, destId = joinedTo(id);
  const lineIds = o => new Set([...(o.lines || []).map(l => l.id), ...(o.canc || []).filter(c => c.full).map(c => c.id)]);
  if (destId) {                                                                   /* esta comanda já foi juntada em outra */
    const dest = getDoc('orders', destId);
    if (dest && dest.status === 'aberto' && !ex) { ex = dest; redirected = true; }
    else {                                                                        /* a outra já fechou: só aproveita itens que ela não tinha */
      const known = dest ? lineIds(dest) : null;
      const left = known ? (Array.isArray(raw.lines) ? raw.lines : []).filter(l => l && !known.has(l.id)) : [];
      if (!ex && (!left.length || user.role === 'cozinha')) { changes.push({ col: 'orders', id, data: null }); if (dest) changes.push({ col: 'orders', id: dest.id, data: dest }); return { doc: dest, merged: true }; }
      raw = { ...raw, lines: left };
    }
  }
  if (!ex && user.role !== 'cozinha' && str(raw.table, 60) !== 'Balcão') {        /* dois aparelhos abriram a mesma mesa: fica uma comanda só */
    const other = openAt(str(raw.table, 60));
    if (other) { ex = other; redirected = true; }
  }
  if (redirected) {
    id = ex.id;
    qJoinPut.run(oldId, id, Date.now());
    moveSenhas(oldId, id, changes);
    changes.push({ col: 'orders', id: oldId, data: null });
  }
  const menu = menuMap();
  const now = Date.now();
  const side = new Map();
  let out, merged = false;

  if (user.role === 'cozinha') {
    if (!ex) throw new HttpError(403, 'forbidden');
    out = clone(ex);
    const rl = new Map((Array.isArray(raw.lines) ? raw.lines : []).filter(l => l && typeof l === 'object').map(l => [l.id, l]));
    out.lines.forEach(l => { const r = rl.get(l.id); if (l.sent && r) applyKitchen(l, r); });
    syncDelivery(out);
  } else {
    const table = ex ? ex.table : str(raw.table, 60);
    if (!ex && table !== 'Balcão' && !tablesOf().includes(table)) throw bad('mesa invalida');
    const exLines = new Map(ex ? ex.lines.map(l => [l.id, l]) : []);
    const stale = redirected || (!!ex && (raw._rev || 0) !== (ex._rev || 0));
    const lines = [], seen = new Set(), sentNow = [];
    for (const r of (Array.isArray(raw.lines) ? raw.lines.slice(0, 300) : [])) {
      if (!r || typeof r !== 'object') continue;
      const exl = exLines.get(r.id);
      let l;
      if (exl) {
        l = { ...exl };
        if (!exl.sent) {
          l.qty = exl.un === 'kg' ? clampKg(r.qty, exl.qty) : clampQty(r.qty, exl.qty);
          const mm = menu.get(exl.item);
          if (mm && r.mods !== undefined) { const mods = cleanMods(r.mods, mm, menu); if (mods) l.mods = mods; else delete l.mods; l.price = modsPrice(mm, mods, menu); l.name = lineName(mm, mods, menu); }
        } else if (!redirected) applyKitchen(l, r);           /* aparelho atrasado não volta o andamento da cozinha */
      } else {
        const lid = str(r.id, 60);
        if (!ID_RE.test(lid)) continue;
        if (ex && Array.isArray(ex.canc) && ex.canc.some(x => x.id === lid && x.full)) continue;     /* já foi cancelada: aparelho desatualizado não a ressuscita */
        const m = menu.get(str(r.item, 60));
        if (!m || m.off) continue;           /* o preço sempre vem do cardápio, nunca do aparelho */
        const mods = cleanMods(r.mods, m, menu);
        l = { id: lid, item: m.id, name: lineName(m, mods, menu), price: modsPrice(m, mods, menu), qty: m.peso ? clampKg(r.qty, 1) : clampQty(r.qty, 1), sent: false, st: 'rascunho' };
        if (m.peso) l.un = 'kg';
        if (mods) l.mods = mods;
      }
      if (seen.has(l.id)) continue;
      seen.add(l.id);
      if (!l.sent && r.sent) {
        l.sent = true; l.st = 'novo';
        l.sentAt = typeof r.sentAt === 'number' && r.sentAt > 0 && r.sentAt <= now ? r.sentAt : now;
        sentNow.push(l);
      }
      lines.push(l);
    }
    /* linhas que o servidor já tem e este aparelho não mostrou: enviadas nunca somem; em conflito, as de outra pessoa são mantidas */
    if (ex) for (const l of ex.lines) if (!seen.has(l.id) && (l.sent || stale)) lines.push(l);
    merged = stale;
    const priv = user.role === 'gerente' || user.role === 'caixa';
    out = {
      id, table, lines, status: 'aberto', createdAt: ex ? ex.createdAt : now,
      taxa: priv ? raw.taxa !== false : (ex ? ex.taxa !== false : table !== 'Balcão'),
      desc: priv ? Math.max(0, round2(num(raw.desc))) : (ex ? ex.desc || 0 : 0),
      buggy: str(raw.buggy, 60), cust: str(raw.cust, 60), waiter: ex ? ex.waiter || '' : (user.role === 'garcom' ? user.name : ''),
      senha: Math.max(0, Math.floor(num(raw.senha))), bill: !!raw.bill,
    };
    if (ex && ex.kind) DELIV_KEYS.forEach(k => { if (ex[k] !== undefined) out[k] = ex[k]; });
    if (ex && ex.nfce) out.nfce = ex.nfce;
    ['parts', 'canc', 'estornos', 'cupom', 'resg'].forEach(k => { if (ex && ex[k] !== undefined) out[k] = ex[k]; });
    if (redirected) {                                          /* os dados da mesa são os da comanda que ficou; completa só o que faltava */
      out.taxa = ex.taxa !== false; out.buggy = ex.buggy || out.buggy; out.cust = ex.cust || out.cust; out.senha = ex.senha || out.senha; out.bill = !!ex.bill || !!raw.bill;
      out.desc = round2(num(ex.desc) + (priv && !destId ? Math.max(0, num(raw.desc) - discExtra(raw)) : 0));
    } else if (ex) {
      if (ex.resg && out.cust !== (ex.cust || '')) {
        if (!priv || stale) out.cust = ex.cust || '';
        else { delete out.resg; audit(user, 'pontos devolvidos', out.table + ' · cliente trocado, desconto dos pontos retirado'); }
      }
      /* o desconto de cupom e pontos só sai por "Remover desconto": aqui só muda a parte digitada à mão */
      if (priv) out.desc = round2(Math.max(0, num(raw.desc) - discExtra(raw)) + discExtra(out));
    } else if (priv) out.desc = Math.max(0, round2(num(raw.desc) - discExtra(raw)));
    syncDelivery(out);
    sentNow.forEach(l => deductLine(l, menu, side));
    enqueueComanda(out, sentNow, user.name, 'Pedido lançado por ' + user.name);
    if (out.bill && !(ex && ex.bill)) enqueueConta(out, 'conta');
  }
  out._rev = (ex ? ex._rev || 0 : 0) + 1;
  putRaw('orders', id, out);
  changes.push({ col: 'orders', id, data: out });
  flushStock(side, changes);
  return { doc: out, merged };
}

function putGeneric(user, col, id, raw, changes) {
  const ex = getDoc(col, id);
  if (col === 'stock') {
    /* a quantidade só muda por entrada/ajuste e pelas vendas; edição de nome, unidade e mínimo é livre */
    const s = {
      id, name: str(raw.name, 80).trim(), unit: str(raw.unit, 12).trim() || 'un',
      qty: ex ? ex.qty : Math.max(0, num(raw.qty)), min: Math.max(0, num(raw.min)), cost: Math.max(0, round3(num(raw.cost))),
    };
    if (!s.name) throw bad('nome obrigatorio');
    s._rev = (ex ? ex._rev || 0 : 0) + 1;
    putRaw(col, id, s); changes.push({ col, id, data: s });
    return { doc: s };
  }
  if (col === 'senhas') {
    if (!ex) throw bad('senha so e criada pelo servidor');
    const so = str(raw.order, 60), s = { ...ex, order: joinedTo(so) || so };
    s._rev = (ex._rev || 0) + 1;
    putRaw(col, id, s); changes.push({ col, id, data: s });
    return { doc: s };
  }
  /* cfg e cardápio são editados só pelo gerente: vale a última gravação; as demais coleções avisam do conflito */
  if (ex && col !== 'cfg' && col !== 'menu' && (raw._rev || 0) !== (ex._rev || 0)) return { conflict: true, doc: ex };
  let d = clone(raw);
  if (col === 'cfg') {
    if (id !== 'main' || !d.cfg || typeof d.cfg !== 'object' || !Array.isArray(d.tables)) throw bad('cfg invalida');
    d.tables = d.tables.map(t => str(t, 60).trim()).filter(Boolean).slice(0, 300);
    d.cfg.taxa = Math.min(100, Math.max(0, num(d.cfg.taxa)));
    d.cfg.name = str(d.cfg.name, 80).trim() || 'Restaurante PDV';
    if (d.cfg.setores !== undefined) d.cfg.setores = cleanSetores(d.cfg.setores);
    if (d.cfg.delivery !== undefined) d.cfg.delivery = cleanDelivery(d.cfg.delivery);
    if (d.cfg.pix !== undefined) { const before = JSON.stringify(ex && ex.cfg && ex.cfg.pix || null); d.cfg.pix = cleanPix(d.cfg.pix, d.cfg.name); if (JSON.stringify(d.cfg.pix) !== before) audit(user, 'pix', d.cfg.pix ? 'Chave Pix alterada (' + d.cfg.pix.tipo + ')' : 'Pix desligado'); }
    d.cfg.comGarcom = Math.min(30, Math.max(0, round2(num(d.cfg.comGarcom))));
    d.cfg.fid = cleanFid(d.cfg.fid);
    if (ex && ex.cfg && ex.cfg.tipoNegocio) d.cfg.tipoNegocio = ex.cfg.tipoNegocio;
    if (ex && ex.cfg && ex.cfg.fiscal) d.cfg.fiscal = ex.cfg.fiscal; else delete d.cfg.fiscal;   /* só a rota /api/fiscal/config altera */
    d = { cfg: d.cfg, tables: d.tables };
    audit(user, 'ajustes', 'Ajustes do restaurante/parceiros alterados');
  } else if (col === 'menu') {
    const price = num(raw.price, NaN);
    if (!str(raw.name).trim() || !Number.isFinite(price) || price < 0) throw bad('item invalido');
    const recipe = (Array.isArray(raw.recipe) ? raw.recipe.slice(0, 30) : []).map(r => ({ stock: str(r && r.stock, 60), qty: round3(num(r && r.qty)) })).filter(r => r.stock && r.qty > 0 && getDoc('stock', r.stock));
    d = { id, cat: str(raw.cat, 40).trim() || 'Outros', name: str(raw.name, 80).trim(), price: round2(price), recipe, fiscal: cleanItemFiscal(raw.fiscal), stock: recipe.length ? recipe[0].stock : '', use: recipe.length ? recipe[0].qty : 1, peso: raw.peso === undefined ? !!(ex && ex.peso) : !!raw.peso, tamanhos: raw.tamanhos === undefined ? (ex && ex.tamanhos) || [] : cleanTamanhos(raw.tamanhos), meio: raw.meio === undefined ? !!(ex && ex.meio) : !!raw.meio, extras: raw.extras === undefined ? (ex && ex.extras) || [] : cleanExtras(raw.extras), sem: raw.sem === undefined ? (ex && ex.sem) || [] : cleanSem(raw.sem), off: !!raw.off, setor: raw.setor === undefined ? (ex && ex.setor !== undefined ? ex.setor : 'cozinha') : (['cozinha', 'bar'].includes(raw.setor) ? raw.setor : '') };
    if (ex && ex.foto) d.foto = ex.foto;                 /* a foto só muda pela rota de upload */
    if (d.peso) { d.tamanhos = []; d.meio = false; }
    if (d.tamanhos.length) d.price = Math.min(...d.tamanhos.map(x => x.p));
    if (!ex || ex.price !== d.price || ex.name !== d.name) audit(user, 'cardapio', d.name + ' · R$ ' + d.price.toFixed(2) + (ex ? ' (antes R$ ' + num(ex.price).toFixed(2) + ')' : ' (novo)'));
  } else if (col === 'coupons') {
    const code = str(raw.code, 20).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 3) throw bad('O código do cupom precisa ter pelo menos 3 letras ou números.');
    if ([...colMap('coupons').values()].some(c => c.code === code && c.id !== id)) throw bad('Já existe um cupom com este código.');
    const kind = raw.kind === 'val' ? 'val' : 'pct', v = round2(num(raw.v));
    if (!(v > 0) || (kind === 'pct' && v > 100)) throw bad(kind === 'pct' ? 'O desconto deve ficar entre 1% e 100%.' : 'Informe o valor do desconto.');
    d = { id, code, kind, v, min: Math.max(0, round2(num(raw.min))), ate: dateOk(str(raw.ate, 10)) ? raw.ate : '', max: Math.max(0, Math.floor(num(raw.max))), off: !!raw.off, used: ex ? num(ex.used) : 0 };
    audit(user, 'cupom', code + ' · ' + (kind === 'pct' ? v + '%' : 'R$ ' + v.toFixed(2)) + (d.off ? ' (desligado)' : ''));
  } else if (col === 'customers') {
    const name = str(raw.name, 80).trim();
    if (!name) throw bad('Informe o nome do cliente.');
    d = { id, name, phone: str(raw.phone, 24).trim(), obs: str(raw.obs, 200).trim(), pts: ex ? Math.max(0, Math.floor(num(ex.pts))) : 0 };
  } else if (col === 'reservas') {
    const date = str(raw.date, 10), time = str(raw.time, 5), name = str(raw.name, 60).trim();
    if (!name) throw bad('Informe o nome de quem reservou.');
    if (!dateOk(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw bad('Informe a data e a hora da reserva.');
    const table = str(raw.table, 60);
    d = { id, name, phone: str(raw.phone, 24).trim(), date, time, people: Math.min(200, Math.max(1, Math.floor(num(raw.people, 2)))), table: table && tablesOf().includes(table) ? table : '', note: str(raw.note, 120).trim(), status: ['aguardando', 'chegou', 'cancelada', 'faltou'].includes(raw.status) ? raw.status : 'aguardando', by: ex ? ex.by : user.name };
    if (!ex) audit(user, 'reserva', name + ' · ' + isoToBr(date) + ' ' + time + ' · ' + d.people + ' pessoa(s)');
  } else if (col === 'expenses') {
    const v = round2(num(raw.v)), date = str(raw.date, 10);
    if (!(v > 0) || v > 1e7 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw bad('Informe um valor e uma data válidos.');
    const fim = /^\d{4}-(0[1-9]|1[0-2])$/.test(str(raw.fim, 7)) ? raw.fim : '';
    d = { id, date, cat: str(raw.cat, 30).trim() || 'Outros', desc: str(raw.desc, 80).trim(), v, rec: raw.rec === 'mensal' ? 'mensal' : 'unica', fim: raw.rec === 'mensal' ? fim : '' };
    audit(user, 'despesa', d.cat + ' · R$ ' + v.toFixed(2) + (d.rec === 'mensal' ? ' (mensal)' : '') + (d.desc ? ' · ' + d.desc : ''));
  } else if (col === 'cash') {
    if (ex) throw bad('movimento nao pode ser alterado');
    d = { id, type: raw.type === 'sangria' ? 'sangria' : 'suprimento', v: Math.max(0, round2(num(raw.v))), note: str(raw.note, 120), at: Date.now() };
    audit(user, d.type, 'R$ ' + d.v.toFixed(2) + (d.note ? ' · ' + d.note : ''));
  } else if (col === 'buggies' && ex) {
    if (JSON.stringify(ex.pagos || {}) !== JSON.stringify(d.pagos || {})) audit(user, 'comissao', (d.name || id) + ': pagamento de comissão alterado');
  }
  d._rev = (ex ? ex._rev || 0 : 0) + 1;
  d.id = col === 'cfg' ? undefined : id;
  if (col === 'cfg') delete d.id;
  putRaw(col, id, d); changes.push({ col, id, data: d });
  return { doc: d };
}

/* idempotência: o mesmo pedido (opid) repetido por queda de rede não é aplicado duas vezes */
function once(opid, fn) {
  if (typeof opid === 'string' && opid.length > 0 && opid.length <= 64) {
    const r = qOpGet.get(opid);
    if (r) return { ...JSON.parse(r.res), dup: true };
    const out = fn();
    if (!out.conflict) qOpIns.run(opid, Date.now(), JSON.stringify({ docs: out.docs }));
    return out;
  }
  return fn();
}
const docsOf = changes => changes.map(c => ({ col: c.col, id: c.id, data: c.data }));

const paysOf = o => Array.isArray(o.pays) && o.pays.length ? o.pays : o.method ? [{ method: o.method, amount: num(o.total), recv: o.recv }] : [];
/* tudo que entrou e saiu de uma conta, com a hora: pagamentos, partes de conta ainda aberta e estornos */
function payMoves(o) {
  const out = [];
  (o.status === 'pago' ? paysOf(o) : o.parts || []).forEach(p => out.push({ t: p.at || o.paidAt, p }));
  (o.estornos || []).forEach(e => (e.pays || []).forEach(p => { if (p.at) out.push({ t: p.at, p }); out.push({ t: e.at, p, out: true }); }));
  return out;
}
/* ---- cupons, fidelidade e comissão do garçom ---- */
const cleanFid = f => { f = f && typeof f === 'object' ? f : {}; return { on: !!f.on, ptsReal: Math.min(10, Math.max(0.1, round2(num(f.ptsReal, 1)))), resgPts: Math.min(100000, Math.max(1, Math.floor(num(f.resgPts, 100)))), resgVal: Math.min(10000, Math.max(0.5, round2(num(f.resgVal, 10)))) }; };
const fidOf = () => { const c = getDoc('cfg', 'main'); return cleanFid(c && c.cfg && c.cfg.fid); };
const findCoupon = code => { const k = str(code, 20).toUpperCase().replace(/[^A-Z0-9]/g, ''); return k ? [...colMap('coupons').values()].find(c => c.code === k) : null; };
function couponCheck(c, sub) {
  if (!c || c.off) throw bad('Cupom inválido ou desligado.');
  if (c.ate && c.ate < dayKey(Date.now())) throw bad('Este cupom venceu.');
  if (c.max && num(c.used) >= c.max) throw bad('Este cupom já foi usado o máximo de vezes.');
  if (c.min && sub < c.min) throw bad('Este cupom vale para pedidos a partir de R$ ' + c.min.toFixed(2).replace('.', ',') + '.');
  const disc = c.kind === 'pct' ? round2(sub * c.v / 100) : Math.min(c.v, sub);
  if (!(disc > 0)) throw bad('Este cupom não gera desconto neste pedido.');
  return disc;
}
const subOf = o => round2(o.lines.reduce((a, l) => a + l.price * l.qty, 0));
const discExtra = o => round2(Math.max(0, num(o.cupom && o.cupom.v)) + Math.max(0, num(o.resg && o.resg.v)));
/* pedido encerrado (pago ou cancelado) não aceita mais mudanças */
function mustBeOpen(o, id) {
  if (!o) throw joinedTo(id) ? bad('Esta comanda foi juntada com outra. Abra a mesa de novo e confira antes de continuar.') : new HttpError(404, 'pedido nao encontrado');
  if (o.status === 'cancelado') throw bad('Este pedido foi cancelado.');
}
/* no fechamento: confere cupom e pontos, soma pontos ganhos e calcula a comissão do garçom */
function settleBonuses(o, c, cfgDoc, changes) {
  if (o.desc + 0.005 < discExtra(o)) throw bad('O desconto não confere com o cupom ou os pontos usados. Toque em "Remover desconto" e aplique de novo.');
  const f = cleanFid(cfgDoc.cfg && cfgDoc.cfg.fid), cu = o.cust ? getDoc('customers', o.cust) : null;
  if (o.cupom && !o.cupom.counted) {
    const cp = findCoupon(o.cupom.code);
    if (!cp || cp.off || (cp.max && num(cp.used) >= cp.max)) throw bad('O cupom ' + o.cupom.code + ' não vale mais. Remova o desconto e tente de novo.');
    cp.used = num(cp.used) + 1; cp._rev = (cp._rev || 0) + 1; putRaw('coupons', cp.id, cp); changes.push({ col: 'coupons', id: cp.id, data: cp });
    o.cupom.counted = true;
  }
  if (cu && f.on) {
    let pts = Math.max(0, Math.floor(num(cu.pts)));
    if (o.resg) { const cost = o.resg.n * f.resgPts; if (cost > pts) throw bad(cu.name + ' não tem pontos suficientes. Remova o resgate.'); pts -= cost; o.resg.pts = cost; }
    const earned = Math.floor(Math.max(0, c.sub - c.desc) * f.ptsReal + 1e-9);
    pts += earned; o.ptsG = earned;
    cu.pts = pts; cu._rev = (cu._rev || 0) + 1; putRaw('customers', cu.id, cu); changes.push({ col: 'customers', id: cu.id, data: cu });
  } else if (o.resg) throw bad('Esta conta usa pontos, mas está sem cliente ou o programa de pontos foi desligado. Toque em "Remover desconto" e tente de novo.');
  const pct = num(cfgDoc.cfg && cfgDoc.cfg.comGarcom);
  if (o.waiter && pct > 0) { o.comGRate = pct; o.comG = round2(Math.max(0, c.sub - c.desc) * pct / 100); } else { delete o.comG; delete o.comGRate; }
}
function payOrder(user, id, body, changes) {
  const o = getDoc('orders', id);
  mustBeOpen(o, id);
  if (o.status === 'pago') return { conflict: true, doc: o };
  if (!o.lines.length) throw bad('comanda vazia');
  const partial = !!body.partial;
  const menu = menuMap(), side = new Map(), now = Date.now(), stockM = colMap('stock');
  const unsent = [];
  o.lines.forEach(l => { if (!l.sent) { l.sent = true; l.st = 'novo'; l.sentAt = now; deductLine(l, menu, side); unsent.push(l); } });
  enqueueComanda(o, unsent, user.name, 'Enviado ao fechar a conta');
  const cfgDoc = getDoc('cfg', 'main') || {};
  const c = calcOrder(o, num((cfgDoc.cfg || {}).taxa, 10));
  /* pagamentos parciais já recebidos (cada pessoa paga a sua parte); o que falta é pago agora */
  const parts = Array.isArray(o.parts) ? o.parts : [];
  const rest = round2(c.total - round2(parts.reduce((a, p) => a + num(p.amount), 0)));
  if (rest < -0.005) throw bad('Os pagamentos parciais passam do total da conta. Estorne uma parte antes de fechar.');
  let entry = null;
  if (partial || rest > 0.005 || !parts.length) {
    const method = str(body.method, 20);
    if (!METHODS.includes(method)) throw bad('forma de pagamento invalida');
    const amount = partial ? round2(num(body.amount)) : Math.max(0, rest);
    if (partial && !(amount > 0.004)) throw bad('Informe o valor desta parte.');
    if (amount > rest + 0.005) throw bad('Esta parte passa do que falta pagar (R$ ' + Math.max(0, rest).toFixed(2).replace('.', ',') + ').');
    const recv = Math.max(0, round2(num(body.recv)));
    if (method === 'Dinheiro' && recv && recv < amount - 0.005) throw bad('Valor recebido menor que o valor a pagar');
    entry = { method, amount, by: user.name, at: now };
    if (method === 'Dinheiro' && recv) entry.recv = recv;
    if (partial && body.who) entry.who = str(body.who, 30).trim();
  }
  if (partial && round2(rest - entry.amount) > 0.005) {            /* ainda falta: a comanda segue aberta */
    o.parts = [...parts, entry]; o.bill = false;
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', id, o); changes.push({ col: 'orders', id, data: o });
    flushStock(side, changes);
    audit(user, 'pagamento parcial', o.table + ' · ' + entry.method + ' · R$ ' + entry.amount.toFixed(2) + (entry.who ? ' · ' + entry.who : '') + ' · falta R$ ' + round2(rest - entry.amount).toFixed(2));
    return { doc: o };
  }
  const pays = entry ? [...parts, entry] : parts;
  settleBonuses(o, c, cfgDoc, changes);
  const b = o.buggy ? getDoc('buggies', o.buggy) : null;
  const comBase = round2(Math.max(0, c.sub - c.desc));
  const rate = o.buggy ? comRate(b, cfgDoc) : 0;
  Object.assign(o, {
    status: 'pago', bill: false, paidAt: now, method: pays.length === 1 ? pays[0].method : 'Misto', pays, sub: c.sub, taxaV: c.taxa, desc: c.desc, fee: c.fee, total: c.total,
    recv: pays.length === 1 ? num(pays[0].recv) : 0,
    comBase, comRate: rate, com: o.buggy ? Math.round(comBase * rate) / 100 : 0, payBy: user.name,
    cmv: round2(o.lines.reduce((a, l) => a + l.qty * recCost(lineRecipe(l, menu), stockM), 0)),
  });
  delete o.parts;
  o._rev = (o._rev || 0) + 1;
  putRaw('orders', id, o); changes.push({ col: 'orders', id, data: o });
  flushStock(side, changes);
  audit(user, 'pagamento', o.table + ' · ' + (pays.length === 1 ? pays[0].method : pays.map(p => p.method + ' R$ ' + num(p.amount).toFixed(2)).join(' + ')) + ' · R$ ' + c.total.toFixed(2) + (c.desc ? ' · desconto R$ ' + c.desc.toFixed(2) : '') + (o.buggy ? ' · parceiro ' + (b ? b.name : o.buggy) : ''));
  return { doc: o };
}

function newSenha(user, body, changes) {
  const buggy = str(body.buggy, 60);
  if (!getDoc('buggies', buggy)) throw bad('parceiro nao encontrado');
  const k = dayKey(Date.now());
  let n = 0;
  qColDocs.all('senhas').forEach(r => { const s = JSON.parse(r.data); if (dayKey(s.at) === k && s.n > n) n = s.n; });
  const id = uid();
  const s = { id, n: n + 1, buggy, at: Date.now(), order: '', _rev: 1 };
  putRaw('senhas', id, s); changes.push({ col: 'senhas', id, data: s });
  return { doc: s };
}

function adjustStock(user, id, body, changes) {
  const s = getDoc('stock', id);
  if (!s) throw new HttpError(404, 'insumo nao encontrado');
  const before = s.qty;
  if (body.set !== undefined) s.qty = Math.max(0, round3(num(body.set)));
  else s.qty = Math.max(0, round3(s.qty + num(body.delta)));
  s._rev = (s._rev || 0) + 1;
  putRaw('stock', id, s); changes.push({ col: 'stock', id, data: s });
  audit(user, 'estoque', s.name + ': ' + before + ' → ' + s.qty + ' ' + s.unit);
  return { doc: s };
}

/* ===================== Pix ===================== */
const PHONE_RE = /^[1-9][1-9]\d{8,9}$/;
const cleanPhone = v => str(v, 24).replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
function cleanDelivery(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const bairros = (Array.isArray(raw.bairros) ? raw.bairros : []).slice(0, 100).map(b => ({ name: str(b && b.name, 60).trim(), fee: Math.max(0, round2(num(b && b.fee))) })).filter(b => b.name);
  const entregadores = (Array.isArray(raw.entregadores) ? raw.entregadores : []).slice(0, 30).map(x => str(x, 40).trim()).filter(Boolean);
  const wa = cleanPhone(raw.whatsapp);
  if (wa && !PHONE_RE.test(wa)) throw bad('WhatsApp inválido. Digite com DDD, por exemplo (98) 91234-5678.');
  return { on: !!raw.on, retirada: raw.retirada !== false, minimo: Math.max(0, round2(num(raw.minimo))), tempo: str(raw.tempo, 30).trim(), whatsapp: wa, bairros, entregadores };
}
function cleanItemFiscal(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  const ncm = str(f.ncm, 12).replace(/\D/g, '');
  if (ncm) { if (ncm.length !== 8) throw bad('O NCM precisa ter 8 números.'); out.ncm = ncm; }
  const cfop = str(f.cfop, 8).replace(/\D/g, '');
  if (cfop) { if (cfop.length !== 4) throw bad('O CFOP precisa ter 4 números.'); out.cfop = cfop; }
  const cst = str(f.cst, 6).replace(/\D/g, '');
  if (cst) { if (!/^\d{2,3}$/.test(cst)) throw bad('O CST/CSOSN precisa ter 2 ou 3 números.'); out.cst = cst; }
  if (/^[0-8]$/.test(str(f.origem, 2))) out.origem = str(f.origem, 1);
  return out;
}
function cleanFiscal(raw, prev) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const cnpj = str(r.cnpj, 24).replace(/\D/g, '');
  if (cnpj && !pix.validCnpj(cnpj)) throw bad('CNPJ inválido. Confira os 14 números.');
  const p = cleanItemFiscal(r.padrao);
  return {
    on: !!r.on, regime: fiscal.REGIMES.includes(r.regime) ? r.regime : 'indefinido', ambiente: r.ambiente === 'producao' ? 'producao' : 'homologacao', cnpj,
    padrao: { ncm: p.ncm || '', cfop: p.cfop || '5102', origem: p.origem || '0', cst: p.cst || '102' },
    tokenSet: (prev && prev.tokenSet) || { homologacao: false, producao: false },
  };
}
function cleanPix(raw, restaurante) {
  if (!raw || typeof raw !== 'object' || !str(raw.chave).trim()) return null;
  const n = pix.normalizeChave(raw.tipo, raw.chave);
  if (!n.ok) throw bad(n.error);
  const cidade = pix.cleanText(raw.cidade, 15);
  if (!cidade) throw bad('Informe a cidade do recebedor (sem acento, até 15 letras).');
  return { tipo: raw.tipo, chave: n.value, nome: pix.cleanText(raw.nome || restaurante, 25) || 'RESTAURANTE', cidade };
}

/* ===================== impressão ===================== */
const SETOR_IDS = ['cozinha', 'bar', 'caixa'];
const DEF_SETORES = [
  { id: 'cozinha', nome: 'Cozinha', ativo: false, cols: 48 },
  { id: 'bar', nome: 'Bar', ativo: false, cols: 48 },
  { id: 'caixa', nome: 'Caixa (contas e recibos)', ativo: false, cols: 48 },
];
const setoresOf = cfgDoc => { const s = cfgDoc && cfgDoc.cfg && cfgDoc.cfg.setores; return Array.isArray(s) && s.length ? s : DEF_SETORES; };
function cleanSetores(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  return DEF_SETORES.map(d => {
    const r = arr.find(x => x && x.id === d.id) || {};
    return { id: d.id, nome: str(r.nome, 40).trim() || d.nome, ativo: !!r.ativo, cols: [32, 42, 48].includes(+r.cols) ? +r.cols : 48 };
  });
}
const qJobIns = db.prepare('INSERT INTO print_jobs (id, ts, printer, kind, title, data, text, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
const agentSeen = new Map();
function addJob(printer, kind, title, esc) {
  const id = uid();
  qJobIns.run(id, Date.now(), printer, kind, String(title).slice(0, 120), esc.bytes().toString('base64'), esc.text(), 'pending');
  return id;
}
/* um papel por setor (cozinha, bar), só dos itens que acabaram de ser enviados; item com setor vazio não imprime */
function enqueueComanda(order, lines, who, origem) {
  if (!lines.length) return;
  const cfgDoc = getDoc('cfg', 'main'), setores = setoresOf(cfgDoc), menu = menuMap();
  const by = new Map();
  for (const l of lines) {
    const m = menu.get(l.item);
    const sid = m && m.setor !== undefined ? m.setor : 'cozinha';
    if (!sid || sid === 'caixa') continue;
    if (!by.has(sid)) by.set(sid, []);
    by.get(sid).push(l);
  }
  by.forEach((ls, sid) => {
    const st = setores.find(x => x.id === sid);
    if (!st || !st.ativo) return;
    addJob(sid, 'comanda', order.table + ' · ' + st.nome, printing.comanda(order, ls, st.nome, { who, origem, at: Date.now() }, st.cols, CODEPAGE));
  });
}
function contaDoc(order, kind) {
  const cfgDoc = getDoc('cfg', 'main') || { cfg: {} };
  const cx = setoresOf(cfgDoc).find(x => x.id === 'caixa') || DEF_SETORES[2];
  const tot = order.status === 'pago'
    ? { sub: order.sub, taxa: round2(order.total - order.sub + (order.desc || 0) - (order.fee || 0)), desc: order.desc || 0, fee: order.fee || 0, total: order.total }
    : calcOrder(order, num((cfgDoc.cfg || {}).taxa, 10));
  const nome = (cfgDoc.cfg || {}).name || 'Restaurante';
  if (kind === 'nfce') return { esc: printing.nfce(order, tot, nome, (cfgDoc.cfg || {}).fiscal || {}, cx.cols, CODEPAGE), caixa: cx };
  return { esc: printing.conta(order, tot, nome, kind, cx.cols, CODEPAGE), caixa: cx };
}
function enqueueConta(order, kind) {
  if (!order.lines.length) return false;
  const { esc, caixa } = contaDoc(order, kind);
  if (!caixa.ativo) return false;
  addJob('caixa', kind, (kind === 'recibo' ? 'Recibo ' : 'Conta ') + order.table, esc);
  return true;
}

/* ===================== backup ===================== */
async function backupTo(file) { await db.backup(file); return file; }
/* cópia extra do backup diário em outra pasta (pen drive, HD externo, pasta sincronizada). Configure BACKUP_EXTRA_DIR. */
const BACKUP_EXTRA_DIR = (process.env.BACKUP_EXTRA_DIR || '').trim();
let extraStatus = { dir: BACKUP_EXTRA_DIR, ok: null, at: 0, msg: BACKUP_EXTRA_DIR ? 'Ainda não copiou.' : '' };
function copyExtra(file) {
  if (!BACKUP_EXTRA_DIR) return;
  try {
    fs.mkdirSync(BACKUP_EXTRA_DIR, { recursive: true });
    fs.copyFileSync(file, path.join(BACKUP_EXTRA_DIR, path.basename(file)));
    const old = fs.readdirSync(BACKUP_EXTRA_DIR).filter(f => /^restaurante-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().reverse().slice(BACKUP_KEEP);
    old.forEach(f => fs.unlink(path.join(BACKUP_EXTRA_DIR, f), () => {}));
    extraStatus = { dir: BACKUP_EXTRA_DIR, ok: true, at: Date.now(), msg: 'Cópia feita.' };
  } catch (e) {
    extraStatus = { dir: BACKUP_EXTRA_DIR, ok: false, at: Date.now(), msg: 'Não foi possível copiar: ' + e.message };
    console.error('backup extra', e.message);
  }
}
function pruneBackups() {
  try {
    const fs2 = fs.readdirSync(BACKUP_DIR);
    const prune = (re, keep) => fs2.filter(f => re.test(f)).sort().reverse().slice(keep).forEach(f => fs.unlink(path.join(BACKUP_DIR, f), () => {}));
    prune(/^restaurante-\d{4}-\d{2}-\d{2}\.db$/, BACKUP_KEEP);
    prune(/^antes-de-zerar-/, 10);
  } catch (e) { console.error('prune backups', e.message); }
}
let backingUp = false;
async function autoBackup() {
  if (backingUp || hourNow() < BACKUP_HOUR) return;
  const f = path.join(BACKUP_DIR, 'restaurante-' + dayKey(Date.now()) + '.db');
  if (fs.existsSync(f)) { if (BACKUP_EXTRA_DIR && extraStatus.ok !== true) copyExtra(f); return; }   /* tenta de novo se o pen drive não estava ligado */
  backingUp = true;
  try { await backupTo(f + '.tmp'); fs.renameSync(f + '.tmp', f); audit(null, 'backup', path.basename(f)); pruneBackups(); copyExtra(f); }
  catch (e) { console.error('backup automatico falhou:', e.message); try { fs.unlinkSync(f + '.tmp'); } catch (x) { /* nada a limpar */ } }
  finally { backingUp = false; }
}
setInterval(autoBackup, 10 * 60 * 1000).unref();
setTimeout(autoBackup, 5000).unref();
setInterval(() => { try { db.prepare('DELETE FROM opids WHERE ts < ?').run(Date.now() - 3 * 86400000); db.prepare('DELETE FROM joined WHERE ts < ?').run(Date.now() - 30 * 86400000); db.prepare('DELETE FROM print_jobs WHERE ts < ?').run(Date.now() - 3 * 86400000); db.prepare("UPDATE print_jobs SET status = 'failed' WHERE status IN ('pending', 'sent') AND ts < ?").run(Date.now() - 6 * 3600 * 1000); db.prepare('DELETE FROM audit WHERE ts < ?').run(Date.now() - 400 * 86400000); } catch (e) { /* tenta depois */ } }, 6 * 3600 * 1000).unref();

/* ===================== HTTP ===================== */
const loginLimiter = limiter(8, 15 * 60 * 1000);
const loginIpLimiter = limiter(40, 15 * 60 * 1000);
const publicLimiter = limiter(12, 10 * 60 * 1000);
const qrIpLimiter = limiter(200, 10 * 60 * 1000);      /* no restaurante todos saem pelo mesmo Wi-Fi: o limite apertado é por mesa */
const qrTableLimiter = limiter(12, 10 * 60 * 1000);
const couponLimiter = limiter(20, 10 * 60 * 1000);
const publicGlobal = limiter(300, 10 * 60 * 1000);

const clientIp = req => {
  if (TRUST_PROXY) { const x = req.headers['x-forwarded-for']; if (x) return String(x).split(',')[0].trim(); }
  return req.socket.remoteAddress || '';
};
const isHttps = req => !!req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
}
function sendJson(res, status, obj, headers) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store', ...headers });
  res.end(b);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new HttpError(413, 'corpo muito grande')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!n) return resolve(null);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(bad('json invalido')); }
    });
    req.on('error', reject);
  });
}

const routes = [];
function route(method, pattern, auth, fn) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:([a-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, auth, fn });
}
/* resposta padrão das operações que mexem em documentos */
function docsReply(changes, by, extra) { broadcastChanges(changes, by); return { ok: true, docs: docsOf(changes), ...extra }; }
function conflictReply(r) { return new Reply(409, { conflict: true, docs: [{ col: r.col, id: r.id, data: r.doc }] }); }

/* ---- sessão ---- */
route('GET', '/api/public/info', false, () => { const c = getDoc('cfg', 'main'); return { name: (c && c.cfg && c.cfg.name) || 'Restaurante PDV' }; });

route('POST', '/api/login', false, ({ body, req, ip }) => {
  const login = str(body && body.login, 40).trim().toLowerCase();
  const pass = body && typeof body.pass === 'string' ? body.pass.slice(0, 200) : '';
  const kU = 'u:' + login, kI = 'i:' + ip;
  if (loginLimiter.blocked(kU) || loginIpLimiter.blocked(kI)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos e tente de novo.');
  const u = login ? qUserByLogin.get(login) : null;
  const ok = checkPw(pass, u ? u.hash : DUMMY_HASH) && u && u.active;
  if (!ok) {
    loginLimiter.hit(kU); loginIpLimiter.hit(kI);
    audit(u ? { name: u.name, role: u.role } : null, 'login falhou', login + ' · ' + ip);
    throw new HttpError(401, 'Usuário ou senha incorretos.');
  }
  loginLimiter.reset(kU);
  audit(u, 'login', ip);
  const cookie = 'pdv_session=' + encodeURIComponent(signSession(u)) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + SESSION_HOURS * 3600 + (isHttps(req) ? '; Secure' : '');
  return new Reply(200, { ok: true, user: publicUser(u) }, { 'Set-Cookie': cookie });
});
route('POST', '/api/logout', false, ({ user }) => {
  if (user) audit(user, 'logout', '');
  return new Reply(200, { ok: true }, { 'Set-Cookie': 'pdv_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
});
route('GET', '/api/me', true, ({ user }) => ({ user: publicUser(user) }));
route('POST', '/api/me/password', true, ({ body, user, req }) => {
  const oldP = body && typeof body.old === 'string' ? body.old : '', neu = body && typeof body.new === 'string' ? body.new : '';
  if (!checkPw(oldP, user.hash)) throw new HttpError(403, 'Senha atual incorreta.');
  checkStrength(neu, user.role);
  const tv = user.tv + 1;
  qUserUpd.run(user.name, user.role, 1, hashPw(neu), tv, user.id);
  audit(user, 'senha trocada', '');
  const nu = qUserById.get(user.id);
  kickUser(user.id);
  return new Reply(200, { ok: true }, { 'Set-Cookie': 'pdv_session=' + encodeURIComponent(signSession(nu)) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + SESSION_HOURS * 3600 + (isHttps(req) ? '; Secure' : '') });
});

/* ---- dados ---- */
route('GET', '/api/all', true, ({ user }) => {
  const out = {}; COLS.forEach(c => { if (can(READ, user.role, c)) out[c] = {}; });
  qAllDocs.all().forEach(r => { if (out[r.col]) out[r.col][r.id] = JSON.parse(r.data); });
  return out;
});

route('PUT', '/api/doc/:col/:id', true, ({ params, body, user }) => {
  const { col, id } = params;
  if (!COLS.includes(col) || !ID_RE.test(id)) throw bad('invalid');
  if (!can(WRITE, user.role, col)) throw new HttpError(403, 'Sem permissão para esta ação.');
  const data = body && body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('invalid');
  const changes = [];
  const r = tx(() => col === 'orders' ? putOrder(user, id, data, changes) : putGeneric(user, col, id, data, changes))();
  if (r.conflict) return conflictReply({ col, id, doc: r.doc });
  return docsReply(changes, str(body.by, 40), r.merged ? { merged: true } : {});
});

route('DELETE', '/api/doc/:col/:id', true, ({ params, query, user }) => {
  const { col, id } = params;
  if (!COLS.includes(col) || !ID_RE.test(id)) throw bad('invalid');
  if (!can(DELETE, user.role, col)) throw new HttpError(403, 'Sem permissão para excluir.');
  const ex = getDoc(col, id);
  if (!ex) return { ok: true, docs: [] };
  if (col === 'cfg') throw bad('cfg nao pode ser excluida');
  tx(() => qDelDoc.run(col, id))();
  const label = ex.name || ex.table || (ex.n ? 'senha ' + ex.n : id);
  audit(user, 'excluiu', col + ' · ' + label + (col === 'orders' && ex.total ? ' · R$ ' + num(ex.total).toFixed(2) : ''));
  const changes = [{ col, id, data: null }];
  broadcastChanges(changes, str(query.get('by'), 40));
  return { ok: true, docs: docsOf(changes) };
});

route('POST', '/api/orders/:id/pay', ['gerente', 'caixa'], ({ params, body, user }) => {
  if (!ID_RE.test(params.id)) throw bad('invalid');
  const changes = [];
  const out = tx(() => once(body && body.opid, () => {
    const r = payOrder(user, params.id, body || {}, changes);
    return r.conflict ? r : { docs: docsOf(changes) };
  }))();
  if (out.conflict) return conflictReply({ col: 'orders', id: params.id, doc: out.doc });
  if (!out.dup) broadcastChanges(changes, str(body && body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});

route('POST', '/api/senhas', ['gerente', 'caixa', 'garcom'], ({ body, user }) => {
  const changes = [];
  const out = tx(() => once(body && body.opid, () => { newSenha(user, body || {}, changes); return { docs: docsOf(changes) }; }))();
  if (!out.dup) broadcastChanges(changes, str(body && body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});

route('POST', '/api/stock/:id/adjust', ['gerente'], ({ params, body, user }) => {
  if (!ID_RE.test(params.id) || !body || (body.set === undefined && body.delta === undefined)) throw bad('invalid');
  const changes = [];
  const out = tx(() => once(body.opid, () => { adjustStock(user, params.id, body, changes); return { docs: docsOf(changes) }; }))();
  if (!out.dup) broadcastChanges(changes, str(body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});

/* ===================== fechamento de caixa ===================== */
function cashState() {
  const all = [...colMap('closings').values()].sort((a, b) => b.at - a.at);
  const last = all[0] || null, now = Date.now();
  const inShift = t => last ? t > last.at : t > now - 26 * 3600 * 1000 && dayKey(t) === dayKey(now);
  let vendas = 0, est = 0, sup = 0, san = 0; const porForma = {};
  /* o dinheiro conta no turno em que entrou (ou saiu), mesmo que a conta feche em outro turno */
  const add = (p, v) => { porForma[p.method] = round2((porForma[p.method] || 0) + v); };
  colMap('orders').forEach(o => payMoves(o).forEach(m => {
    if (!m.t || !inShift(m.t)) return;
    if (m.out) { add(m.p, -num(m.p.amount)); if (m.p.method === 'Dinheiro') est += num(m.p.amount); }
    else { add(m.p, num(m.p.amount)); if (m.p.method === 'Dinheiro') vendas += num(m.p.amount); }
  }));
  colMap('cash').forEach(c => { if (inShift(c.at)) { if (c.type === 'sangria') san += num(c.v); else sup += num(c.v); } });
  const fundo = last ? num(last.fundo) : 0;
  return { desde: last ? last.at : null, fundo, vendas: round2(vendas), est: round2(est), sup: round2(sup), san: round2(san), esperado: round2(fundo + vendas - est + sup - san), porForma };
}
route('GET', '/api/cash/state', ['gerente', 'caixa'], () => cashState());
route('POST', '/api/cash/close', ['gerente', 'caixa'], ({ body, user }) => {
  if (!body || body.counted === undefined || body.counted === '') throw bad('Informe quanto dinheiro há na gaveta.');
  const counted = round2(num(body.counted, NaN)), fundo = round2(num(body.fundo));
  if (!Number.isFinite(counted) || counted < 0) throw bad('Valor contado inválido.');
  if (fundo < 0 || fundo > counted + 0.005) throw bad('O troco que fica na gaveta não pode passar do que foi contado.');
  const changes = [];
  const out = tx(() => once(body.opid, () => {
    const st = cashState(), id = uid(), diff = round2(counted - st.esperado);
    const note = str(body.note, 120).trim();
    if (Math.abs(diff) > 0.004 && note.length < 3) throw bad('Há diferença no caixa: explique o motivo na observação.');
    const c = { id, at: Date.now(), desde: st.desde, by: user.name, fundoAnt: st.fundo, vendas: st.vendas, est: st.est, sup: st.sup, san: st.san, esperado: st.esperado, counted, diff, fundo, retirado: round2(counted - fundo), porForma: st.porForma, note, _rev: 1 };
    putRaw('closings', id, c); changes.push({ col: 'closings', id, data: c });
    audit(user, 'fechou caixa', 'esperado R$ ' + st.esperado.toFixed(2) + ' · contado R$ ' + counted.toFixed(2) + ' · diferença R$ ' + diff.toFixed(2));
    return { docs: docsOf(changes) };
  }))();
  if (!out.dup) broadcastChanges(changes, str(body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});

/* ===================== despesas, DRE, exportação, perdas e inventário ===================== */
const monthOf = t => dayKey(t).slice(0, 7);
const ymOk = v => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const dateOk = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const addMonths = (ym, n) => { const [y, m] = ym.split('-').map(Number); const t = y * 12 + (m - 1) + n; return Math.floor(t / 12) + '-' + String(t % 12 + 1).padStart(2, '0'); };
/* uma despesa mensal vale do mês em que começou até o mês final (se houver) */
const expenseIn = (e, ym) => e.rec === 'mensal' ? (e.date.slice(0, 7) <= ym && (!e.fim || e.fim >= ym)) : e.date.slice(0, 7) === ym;
const expenseDate = (e, ym) => { if (e.rec !== 'mensal') return e.date; const [y, m] = ym.split('-').map(Number); const last = new Date(y, m, 0).getDate(); return ym + '-' + String(Math.min(+e.date.slice(8, 10), last)).padStart(2, '0'); };
const monthsBetween = (a, b) => { const out = []; for (let m = a; m <= b && out.length < 24; m = addMonths(m, 1)) out.push(m); return out; };
function perdasDoMes(ym) {
  let total = 0; const porMotivo = {};
  const add = (k, v) => { total += v; porMotivo[k] = round2((porMotivo[k] || 0) + v); };
  colMap('orders').forEach(o => (o.canc || []).forEach(c => { if (!c.back && c.cost && monthOf(c.at) === ym) add('Itens cancelados', num(c.cost)); }));
  colMap('losses').forEach(l => { if (monthOf(l.at) === ym) add(l.motivo || 'Outro', num(l.cost)); });
  return { total: round2(total), porMotivo };
}
function dre(ym, incluirTaxa) {
  const r = { mes: ym, pedidos: 0, bruto: 0, desc: 0, entrega: 0, taxa: 0, receita: 0, cmv: 0, com: 0, comG: 0, perdas: 0, perdasPor: {}, despesas: {}, despTotal: 0, lucro: 0, margem: 0, ticket: 0, incluirTaxa: !!incluirTaxa };
  colMap('orders').forEach(o => {
    if (o.status !== 'pago' || !o.paidAt || monthOf(o.paidAt) !== ym) return;
    r.pedidos++; r.bruto += num(o.sub); r.desc += num(o.desc); r.entrega += num(o.fee); r.taxa += num(o.taxaV); r.cmv += num(o.cmv); r.com += num(o.com); r.comG += num(o.comG);
  });
  r.receita = r.bruto - r.desc + r.entrega + (incluirTaxa ? r.taxa : 0);
  const pd = perdasDoMes(ym); r.perdas = pd.total; r.perdasPor = pd.porMotivo;
  colMap('expenses').forEach(e => { if (expenseIn(e, ym)) { r.despesas[e.cat] = round2((r.despesas[e.cat] || 0) + e.v); r.despTotal += e.v; } });
  r.lucro = r.receita - r.cmv - r.com - r.comG - r.perdas - r.despTotal;
  r.margem = r.receita > 0 ? Math.round(r.lucro / r.receita * 1000) / 10 : 0;
  r.ticket = r.pedidos ? (r.bruto - r.desc + r.entrega + r.taxa) / r.pedidos : 0;
  ['bruto', 'desc', 'entrega', 'taxa', 'receita', 'cmv', 'com', 'comG', 'perdas', 'despTotal', 'lucro', 'ticket'].forEach(k => { r[k] = round2(r[k]); });
  return r;
}
route('GET', '/api/dre', ['gerente'], ({ query }) => {
  const ym = query.get('month') || monthOf(Date.now());
  if (!ymOk(ym)) throw bad('Mês inválido.');
  return dre(ym, query.get('taxa') === '1');
});

/* ---- exportação para o contador (CSV que abre direto no Excel) ---- */
const csvNum = v => num(v).toFixed(2).replace('.', ',');
const csvQty = v => String(round3(num(v))).replace('.', ',');
const csvTxt = v => { let t = String(v == null ? '' : v).replace(/[\r\n]+/g, ' '); if (/^[=+\-@\t]/.test(t)) t = "'" + t; return /[;"]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
const brDate = t => new Date(t).toLocaleDateString('pt-BR', { timeZone: TZ });
const brTime = t => new Date(t).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const isoToBr = d => d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4);
const csvBody = (head, rows) => '﻿' + [head, ...rows].map(r => r.map(csvTxt).join(';')).join('\r\n') + '\r\n';
function exportCsv(kind, from, to) {
  const inRange = t => { const k = dayKey(t); return k >= from && k <= to; };
  const paid = [...colMap('orders').values()].filter(o => o.status === 'pago' && o.paidAt && inRange(o.paidAt)).sort((a, b) => a.paidAt - b.paidAt);
  if (kind === 'vendas') {
    return csvBody(['Data', 'Hora', 'Mesa/Origem', 'Subtotal', 'Desconto', 'Taxa de serviço', 'Entrega', 'Total', ...METHODS, 'Custo (CMV)', 'Comissão parceiro', 'Caixa', 'NFC-e', 'NFC-e número', 'NFC-e chave'],
      paid.map(o => {
        const by = {}; paysOf(o).forEach(p => { by[p.method] = (by[p.method] || 0) + num(p.amount); });
        return [brDate(o.paidAt), brTime(o.paidAt), o.table, csvNum(o.sub), csvNum(o.desc), csvNum(o.taxaV), csvNum(o.fee), csvNum(o.total), ...METHODS.map(m => csvNum(by[m] || 0)), csvNum(o.cmv), csvNum(o.com), o.payBy || '', o.nfce ? o.nfce.status : '', o.nfce && o.nfce.numero || '', o.nfce && o.nfce.chave || ''];
      }));
  }
  if (kind === 'itens') {
    const menu = menuMap(); const rows = [];
    paid.forEach(o => (o.lines || []).forEach(l => { const m = menu.get(l.item); rows.push([brDate(o.paidAt), o.table, m ? m.cat : '', l.name, csvQty(l.qty), l.un === 'kg' ? 'kg' : 'un', csvNum(l.price), csvNum(round2(l.price * l.qty))]); }));
    return csvBody(['Data', 'Mesa/Origem', 'Categoria', 'Item', 'Quantidade', 'Unidade', 'Preço', 'Total'], rows);
  }
  if (kind === 'despesas') {
    const rows = [];
    colMap('expenses').forEach(e => monthsBetween(from.slice(0, 7), to.slice(0, 7)).forEach(ym => { if (!expenseIn(e, ym)) return; const d = expenseDate(e, ym); if (d >= from && d <= to) rows.push([d, isoToBr(d), e.cat, e.desc, csvNum(e.v), e.rec === 'mensal' ? 'Mensal' : 'Única']); }));
    rows.sort((a, b) => a[0] < b[0] ? -1 : 1);
    return csvBody(['Data', 'Data', 'Categoria', 'Descrição', 'Valor', 'Recorrência'].slice(1), rows.map(r => r.slice(1)));
  }
  if (kind === 'perdas') {
    const rows = [];
    colMap('losses').forEach(l => { if (inRange(l.at)) rows.push([l.at, brDate(l.at), l.name, csvQty(l.qty) + ' ' + (l.unit || ''), csvNum(l.cost), l.motivo + (l.note ? ' · ' + l.note : ''), l.by || '']); });
    colMap('orders').forEach(o => (o.canc || []).forEach(c => { if (!c.back && c.cost && inRange(c.at)) rows.push([c.at, brDate(c.at), c.name, csvQty(c.qty) + (c.un === 'kg' ? ' kg' : ' un'), csvNum(c.cost), 'Item cancelado · ' + c.motivo, c.by || '']); }));
    rows.sort((a, b) => a[0] - b[0]);
    return csvBody(['Data', 'Item/Insumo', 'Quantidade', 'Custo', 'Motivo', 'Registrado por'], rows.map(r => r.slice(1)));
  }
  return null;
}
route('GET', '/api/export/:kind', ['gerente'], ({ res, params, query, user }) => {
  const today = dayKey(Date.now());
  const from = query.get('from') || today.slice(0, 8) + '01', to = query.get('to') || today;
  if (!dateOk(from) || !dateOk(to) || from > to) throw bad('Período inválido.');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 400) throw bad('Escolha um período de até 13 meses.');
  const csv = exportCsv(params.kind, from, to);
  if (csv === null) throw new HttpError(404, 'Relatório não encontrado.');
  audit(user, 'exportou', params.kind + ' ' + from + ' a ' + to);
  const buf = Buffer.from(csv, 'utf8');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Length': buf.length, 'Content-Disposition': 'attachment; filename="' + params.kind + '-' + from + '-a-' + to + '.csv"', 'Cache-Control': 'no-store' });
  res.end(buf);
  return new Reply(-1);
});

route('POST', '/api/public/coupon', false, ({ body, ip }) => {
  if (!couponLimiter.hit(ip)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
  const c = findCoupon(body && body.code);
  return { ok: true, desc: couponCheck(c, Math.max(0, round2(num(body && body.sub)))), code: c.code };
});
route('POST', '/api/orders/:id/coupon', ['gerente', 'caixa'], ({ params, body, user }) => {
  const changes = [];
  tx(() => {
    const o = getDoc('orders', params.id);
    mustBeOpen(o, params.id);
    if (o.status === 'pago') throw bad('A conta já foi paga.');
    const c = findCoupon(body && body.code);
    if (!c) throw bad('Cupom não encontrado.');
    const old = num(o.cupom && o.cupom.v);
    const disc = couponCheck(c, subOf(o));
    o.desc = round2(Math.max(0, num(o.desc) - old) + disc);
    o.cupom = { code: c.code, v: disc };
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    audit(user, 'cupom aplicado', o.table + ' · ' + c.code + ' · R$ ' + disc.toFixed(2));
  })();
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes) };
});
route('POST', '/api/orders/:id/redeem', ['gerente', 'caixa'], ({ params, body, user }) => {
  const changes = [];
  tx(() => {
    const o = getDoc('orders', params.id);
    mustBeOpen(o, params.id);
    if (o.status === 'pago') throw bad('A conta já foi paga.');
    const f = fidOf(); if (!f.on) throw bad('O programa de pontos está desligado em Ajustes.');
    const cu = o.cust ? getDoc('customers', o.cust) : null;
    if (!cu) throw bad('Escolha o cliente na comanda para usar pontos.');
    const n = Math.max(0, Math.floor(num(body && body.n, 1)));
    if (n * f.resgPts > num(cu.pts)) throw bad(cu.name + ' tem ' + num(cu.pts) + ' pontos e precisa de ' + (n * f.resgPts) + '.');
    const sub = subOf(o), old = num(o.resg && o.resg.v);
    const room = Math.max(0, sub - Math.max(0, num(o.desc) - old));
    const v = Math.min(round2(n * f.resgVal), room), used = f.resgVal > 0 ? Math.ceil(v / f.resgVal - 1e-9) : 0;
    o.desc = round2(Math.max(0, num(o.desc) - old) + v);
    if (n > 0 && v > 0) o.resg = { n: used, v }; else delete o.resg;
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    audit(user, 'pontos resgatados', o.table + ' · ' + cu.name + ' · ' + (used * f.resgPts) + ' pts · R$ ' + v.toFixed(2));
  })();
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes) };
});
route('POST', '/api/orders/:id/discount-clear', ['gerente', 'caixa'], ({ params, user }) => {
  const changes = [];
  tx(() => {
    const o = getDoc('orders', params.id);
    mustBeOpen(o, params.id);
    if (o.status === 'pago') throw bad('A conta já foi paga.');
    o.desc = 0; delete o.cupom; delete o.resg;
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    audit(user, 'desconto removido', o.table);
  })();
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes) };
});
/* ---- comissão dos garçons ---- */
route('GET', '/api/comissao', ['gerente'], ({ query }) => {
  const ym = query.get('month') || monthOf(Date.now());
  if (!ymOk(ym)) throw bad('Mês inválido.');
  const by = new Map();
  colMap('orders').forEach(o => {
    if (o.status !== 'pago' || !o.paidAt || !o.waiter || monthOf(o.paidAt) !== ym) return;
    const w = by.get(o.waiter) || { name: o.waiter, contas: 0, base: 0, comissao: 0 };
    w.contas++; w.base += Math.max(0, num(o.sub) - num(o.desc)); w.comissao += num(o.comG);
    by.set(o.waiter, w);
  });
  const lista = [...by.values()].map(w => ({ ...w, base: round2(w.base), comissao: round2(w.comissao) })).sort((a, b) => b.base - a.base);
  const cfg = getDoc('cfg', 'main');
  return { mes: ym, pct: num(cfg && cfg.cfg && cfg.cfg.comGarcom), lista, total: round2(lista.reduce((a, w) => a + w.comissao, 0)) };
});

/* ---- fotos do cardápio (arquivos em data/fotos, servidas sem login em /foto/ID) ---- */
const FOTO_DIR = path.join(DATA_DIR, 'fotos');
route('POST', '/api/menu/:id/foto', ['gerente'], ({ params, body, user }) => {
  if (!ID_RE.test(params.id)) throw bad('invalid');
  const m = getDoc('menu', params.id);
  if (!m) throw new HttpError(404, 'item nao encontrado');
  const mt = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(str(body && body.img, 700000));
  if (!mt) throw bad('Envie uma foto em JPEG.');
  const buf = Buffer.from(mt[1], 'base64');
  if (buf.length < 200 || buf.length > 420 * 1024 || buf[0] !== 0xFF || buf[1] !== 0xD8) throw bad('Foto inválida ou grande demais.');
  fs.mkdirSync(FOTO_DIR, { recursive: true });
  fs.writeFileSync(path.join(FOTO_DIR, params.id + '.jpg'), buf);
  const changes = [];
  tx(() => { m.foto = Date.now(); m._rev = (m._rev || 0) + 1; putRaw('menu', m.id, m); changes.push({ col: 'menu', id: m.id, data: m }); })();
  audit(user, 'foto do cardápio', m.name);
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes) };
});
route('DELETE', '/api/menu/:id/foto', ['gerente'], ({ params, user }) => {
  const m = ID_RE.test(params.id) ? getDoc('menu', params.id) : null;
  if (!m) throw new HttpError(404, 'item nao encontrado');
  try { fs.unlinkSync(path.join(FOTO_DIR, params.id + '.jpg')); } catch (e) { /* já não existia */ }
  const changes = [];
  tx(() => { delete m.foto; m._rev = (m._rev || 0) + 1; putRaw('menu', m.id, m); changes.push({ col: 'menu', id: m.id, data: m }); })();
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes) };
});
function serveFoto(req, res, pathname) {
  const id = decodeURIComponent(pathname.slice(6)).replace(/\.jpg$/, '');
  const m = ID_RE.test(id) ? getDoc('menu', id) : null;
  if (!m || !m.foto) { res.writeHead(404); return res.end(); }
  fs.readFile(path.join(FOTO_DIR, id + '.jpg'), (err, buf) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=31536000, immutable' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

/* ---- perdas e inventário ---- */
const LOSS_MOTIVOS = ['Vencimento', 'Quebra', 'Sobra de preparo', 'Uso interno', 'Outro'];
route('POST', '/api/stock/:id/loss', ['gerente'], ({ params, body, user }) => {
  if (!ID_RE.test(params.id) || !body) throw bad('invalid');
  const qty = round3(num(body.qty)), motivo = LOSS_MOTIVOS.includes(body.motivo) ? body.motivo : '';
  if (!(qty > 0)) throw bad('Informe a quantidade perdida.');
  if (!motivo) throw bad('Escolha o motivo da perda.');
  const changes = [];
  const out = tx(() => once(body.opid, () => {
    const s = getDoc('stock', params.id);
    if (!s) throw new HttpError(404, 'insumo nao encontrado');
    const q = Math.min(qty, s.qty);
    if (!(q > 0)) throw bad('Este insumo está sem saldo no estoque.');
    s.qty = round3(s.qty - q); s._rev = (s._rev || 0) + 1;
    putRaw('stock', params.id, s); changes.push({ col: 'stock', id: params.id, data: s });
    const id = uid(), l = { id, at: Date.now(), stock: params.id, name: s.name, unit: s.unit, qty: q, cost: round2(q * num(s.cost)), motivo, note: str(body.note, 80).trim(), by: user.name, _rev: 1 };
    putRaw('losses', id, l); changes.push({ col: 'losses', id, data: l });
    audit(user, 'perda', s.name + ' · ' + q + ' ' + s.unit + ' · R$ ' + l.cost.toFixed(2) + ' · ' + motivo);
    return { docs: docsOf(changes) };
  }))();
  if (!out.dup) broadcastChanges(changes, str(body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});
route('POST', '/api/inventory', ['gerente'], ({ body, user }) => {
  const counts = body && body.counts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) throw bad('invalid');
  const ids = Object.keys(counts).slice(0, 500);
  const changes = [];
  const out = tx(() => once(body.opid, () => {
    const at = Date.now(), items = []; let perda = 0, sobra = 0;
    ids.forEach(id => {
      const s = ID_RE.test(id) ? getDoc('stock', id) : null;
      const raw = counts[id];
      if (!s || raw === '' || raw === null || raw === undefined) return;
      const after = Math.max(0, round3(num(raw, NaN)));
      if (!Number.isFinite(after)) return;
      const diff = round3(after - s.qty);
      if (Math.abs(diff) < 0.0005) return;
      const val = round2(Math.abs(diff) * num(s.cost));
      items.push({ stock: id, name: s.name, unit: s.unit, before: s.qty, after, diff, val });
      if (diff < 0) {
        perda += val;
        const lid = uid(), l = { id: lid, at, stock: id, name: s.name, unit: s.unit, qty: -diff, cost: val, motivo: 'Contagem', note: 'Diferença no inventário', by: user.name, _rev: 1 };
        putRaw('losses', lid, l); changes.push({ col: 'losses', id: lid, data: l });
      } else sobra += val;
      s.qty = after; s._rev = (s._rev || 0) + 1;
      putRaw('stock', id, s); changes.push({ col: 'stock', id, data: s });
    });
    const iid = uid(), inv = { id: iid, at, by: user.name, note: str(body.note, 80).trim(), contados: ids.length, items, perda: round2(perda), sobra: round2(sobra), _rev: 1 };
    putRaw('inv', iid, inv); changes.push({ col: 'inv', id: iid, data: inv });
    audit(user, 'inventário', items.length + ' diferença(s) · perda R$ ' + inv.perda.toFixed(2) + ' · sobra R$ ' + inv.sobra.toFixed(2));
    return { docs: docsOf(changes) };
  }))();
  if (!out.dup) broadcastChanges(changes, str(body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});

route('POST', '/api/admin/reset-sales', ['gerente'], async ({ body, user }) => {
  if (!body || body.confirm !== 'ZERAR') throw bad('confirmacao ausente');
  const file = await backupTo(path.join(BACKUP_DIR, 'antes-de-zerar-' + new Date().toISOString().replace(/[:.]/g, '-') + '.db'));
  tx(() => ['orders', 'customers', 'buggies', 'fichas', 'cash', 'senhas'].forEach(c => qDelCol.run(c)))();
  audit(user, 'zerou vendas', 'backup: ' + path.basename(file));
  pruneBackups();
  broadcast({ reset: true });
  return { ok: true, backup: path.basename(file) };
});

route('GET', '/api/events', true, ({ req, res, user }) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  const c = { res, uid: user.id, tv: user.tv, role: user.role };
  clients.add(c);
  const ka = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* conexão caiu */ } }, 25000);
  req.on('close', () => { clearInterval(ka); clients.delete(c); });
  return new Reply(-1);
});

/* ---- Pix ---- */
route('POST', '/api/pix/config', ['gerente'], ({ body, user }) => {
  const changes = [];
  tx(() => {
    const c = getDoc('cfg', 'main');
    if (!c) throw new HttpError(404, 'configuracao nao encontrada');
    const novo = cleanPix(body, c.cfg.name);
    const before = JSON.stringify(c.cfg.pix || null);
    c.cfg.pix = novo;
    c._rev = (c._rev || 0) + 1;
    putRaw('cfg', 'main', c); changes.push({ col: 'cfg', id: 'main', data: c });
    if (JSON.stringify(novo) !== before) audit(user, 'pix', novo ? 'Chave Pix alterada (' + novo.tipo + ')' : 'Pix desligado');
  })();
  broadcastChanges(changes, str(body && body.by, 40));
  return { ok: true, docs: docsOf(changes) };
});
route('GET', '/api/pix/order/:id', ['gerente', 'caixa'], ({ params, query }) => {
  const o = getDoc('orders', params.id);
  if (!o) throw new HttpError(404, 'pedido nao encontrado');
  if (o.status === 'pago') throw bad('Esta conta já foi paga.');
  const cfgDoc = getDoc('cfg', 'main') || { cfg: {} };
  const px = cfgDoc.cfg.pix;
  if (!px || !px.chave) throw bad('Chave Pix não cadastrada. Cadastre em Ajustes.');
  const tot = calcOrder(o, num(cfgDoc.cfg.taxa, 10));
  const rest = round2(tot.total - (Array.isArray(o.parts) ? o.parts : []).reduce((a, p) => a + num(p.amount), 0));
  if (!(rest > 0)) throw bad('A conta está sem valor a pagar.');
  const want = query.get('amount') ? round2(num(query.get('amount'))) : rest;
  if (!(want > 0) || want > rest + 0.005) throw bad('Valor da parte inválido.');
  return { payload: pix.payload({ chave: px.chave, nome: px.nome, cidade: px.cidade, valor: want }), total: want, falta: rest, nome: px.nome };
});

/* ---- impressão ---- */
route('POST', '/api/print/order/:id', ['gerente', 'caixa', 'garcom'], ({ params, body, user }) => {
  const o = getDoc('orders', params.id);
  if (!o) throw new HttpError(404, 'pedido nao encontrado');
  const kind = body && body.kind === 'nfce' ? 'nfce' : body && body.kind === 'recibo' ? 'recibo' : 'conta';
  if (kind === 'recibo' && o.status !== 'pago') throw bad('Só conta paga tem recibo.');
  if (kind === 'nfce' && !(o.nfce && o.nfce.status === 'autorizada')) throw bad('Esta conta não tem nota fiscal autorizada.');
  if (!o.lines.length) throw bad('Comanda vazia.');
  const { esc, caixa } = contaDoc(o, kind);
  if (caixa.ativo) addJob('caixa', kind, (kind === 'nfce' ? 'Nota ' : kind === 'recibo' ? 'Recibo ' : 'Conta ') + o.table, esc);
  audit(user, 'imprimiu ' + kind, o.table);
  return { ok: true, queued: !!caixa.ativo, text: esc.text(), cols: caixa.cols };
});
route('POST', '/api/print/claim', ['impressora', 'gerente'], ({ body }) => {
  const ids = Array.isArray(body && body.printers) ? body.printers.filter(p => SETOR_IDS.includes(p)).slice(0, 5) : [];
  if (!ids.length) return { jobs: [] };
  const now = Date.now();
  ids.forEach(i => agentSeen.set(i, now));
  const ph = ids.map(() => '?').join(',');
  const jobs = tx(() => {
    const rows = db.prepare("SELECT id, printer, kind, title, data, tries FROM print_jobs WHERE status IN ('pending', 'sent') AND lease < ? AND ts > ? AND printer IN (" + ph + ') ORDER BY ts LIMIT 5').all(now, now - 6 * 3600 * 1000, ...ids);
    const out = [];
    rows.forEach(r => {
      if (r.tries >= 6) { db.prepare("UPDATE print_jobs SET status = 'failed', lease = 0 WHERE id = ?").run(r.id); return; }
      db.prepare("UPDATE print_jobs SET status = 'sent', lease = ?, tries = tries + 1 WHERE id = ?").run(now + 45000, r.id);
      out.push({ id: r.id, printer: r.printer, kind: r.kind, title: r.title, data: r.data });
    });
    return out;
  })();
  return { jobs };
});
route('POST', '/api/print/:id/ack', ['impressora', 'gerente'], ({ params, body }) => {
  const j = db.prepare('SELECT id, tries FROM print_jobs WHERE id = ?').get(params.id);
  if (!j) throw new HttpError(404, 'trabalho nao encontrado');
  if (body && body.ok) db.prepare("UPDATE print_jobs SET status = 'done', lease = 0, error = '' WHERE id = ?").run(j.id);
  else db.prepare('UPDATE print_jobs SET status = ?, lease = ?, error = ? WHERE id = ?').run(j.tries >= 6 ? 'failed' : 'pending', Date.now() + 5000, str(body && body.error, 200), j.id);
  return { ok: true };
});
route('GET', '/api/print/status', ['gerente'], () => {
  const now = Date.now(), agents = {};
  SETOR_IDS.forEach(i => { agents[i] = !!agentSeen.get(i) && now - agentSeen.get(i) < 15000; });
  const jobs = db.prepare('SELECT id, ts, printer, kind, title, status, tries, error FROM print_jobs ORDER BY ts DESC LIMIT 15').all();
  return { agents, jobs };
});
route('POST', '/api/print/test', ['gerente'], ({ body, user }) => {
  const sid = body && body.printer;
  const st = setoresOf(getDoc('cfg', 'main')).find(x => x.id === sid);
  if (!st) throw bad('setor invalido');
  addJob(sid, 'teste', 'Teste · ' + st.nome, printing.teste(st.nome, st.cols, CODEPAGE));
  audit(user, 'teste de impressão', st.nome);
  return { ok: true };
});
route('POST', '/api/print/:id/retry', ['gerente'], ({ params }) => {
  db.prepare("UPDATE print_jobs SET status = 'pending', tries = 0, lease = 0, error = '', ts = ? WHERE id = ?").run(Date.now(), params.id);
  return { ok: true };
});

/* ---- backup e auditoria ---- */
route('GET', '/api/backup', ['gerente'], async ({ res, user }) => {
  const f = path.join(BACKUP_DIR, 'download-' + Date.now() + '.db');
  await backupTo(f);
  audit(user, 'baixou backup', '');
  const st = fs.statSync(f);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Content-Disposition': 'attachment; filename="restaurante-' + dayKey(Date.now()) + '.db"', 'Cache-Control': 'no-store' });
  const rs = fs.createReadStream(f);
  rs.pipe(res);
  const clean = () => fs.unlink(f, () => {});
  rs.on('close', clean); res.on('close', clean);
  return new Reply(-1);
});
route('GET', '/api/backup/extra', ['gerente'], () => extraStatus);
route('GET', '/api/audit', ['gerente'], ({ query }) => ({ items: qAuditList.all(Math.min(500, Math.max(1, +query.get('limit') || 150))) }));

/* ---- usuários ---- */
function checkStrength(p, role) {
  const min = role === 'gerente' || role === 'caixa' || role === 'impressora' ? 6 : 4;
  if (typeof p !== 'string' || p.length < min || p.length > 100) throw bad('A senha precisa ter pelo menos ' + min + ' caracteres.');
}
const activeManagers = () => qUsers.all().filter(u => u.role === 'gerente' && u.active).length;
route('GET', '/api/users', ['gerente'], () => ({ users: qUsers.all().map(publicUser) }));
route('POST', '/api/users', ['gerente'], ({ body, user }) => {
  const login = str(body && body.login, 30).trim().toLowerCase();
  const name = str(body && body.name, 60).trim();
  const role = body && body.role;
  if (!/^[a-z0-9._-]{3,30}$/.test(login)) throw bad('Usuário: de 3 a 30 letras minúsculas, números, ponto, traço ou sublinhado.');
  if (!name) throw bad('Informe o nome.');
  if (!ROLES.includes(role)) throw bad('Cargo inválido.');
  checkStrength(body.pass, role);
  if (qUserByLogin.get(login)) throw new HttpError(409, 'Já existe um usuário com esse login.');
  const id = uid();
  qUserIns.run(id, login, name, role, hashPw(body.pass), Date.now());
  audit(user, 'criou usuário', login + ' (' + role + ')');
  return { ok: true, user: publicUser(qUserById.get(id)) };
});
route('PUT', '/api/users/:id', ['gerente'], ({ params, body, user }) => {
  const u = qUserById.get(params.id);
  if (!u) throw new HttpError(404, 'Usuário não encontrado.');
  const name = body && body.name !== undefined ? str(body.name, 60).trim() : u.name;
  const role = body && body.role !== undefined ? body.role : u.role;
  const active = body && body.active !== undefined ? (body.active ? 1 : 0) : u.active;
  if (!name || !ROLES.includes(role)) throw bad('Dados inválidos.');
  if (u.role === 'gerente' && u.active && (role !== 'gerente' || !active) && activeManagers() <= 1) throw bad('Precisa existir pelo menos um gerente ativo.');
  if (u.id === user.id && !active) throw bad('Você não pode desativar o próprio usuário.');
  let hash = u.hash, tv = u.tv;
  if (body && body.pass) { checkStrength(body.pass, role); hash = hashPw(body.pass); tv++; }
  if (role !== u.role || active !== u.active) tv++;
  qUserUpd.run(name, role, active, hash, tv, u.id);
  if (tv !== u.tv) kickUser(u.id);
  audit(user, 'alterou usuário', u.login + (role !== u.role ? ' · cargo ' + role : '') + (active !== u.active ? (active ? ' · reativado' : ' · desativado') : '') + (body && body.pass ? ' · nova senha' : ''));
  return { ok: true, user: publicUser(qUserById.get(u.id)) };
});
route('DELETE', '/api/users/:id', ['gerente'], ({ params, user }) => {
  const u = qUserById.get(params.id);
  if (!u) return { ok: true };
  if (u.id === user.id) throw bad('Você não pode excluir o próprio usuário.');
  if (u.role === 'gerente' && u.active && activeManagers() <= 1) throw bad('Precisa existir pelo menos um gerente ativo.');
  qUserDel.run(u.id);
  kickUser(u.id);
  audit(user, 'excluiu usuário', u.login);
  return { ok: true };
});

/* ---- cardápio digital (sem login; só lê o cardápio e cria pedido pendente) ---- */
route('GET', '/api/public/menu', false, () => {
  const c = getDoc('cfg', 'main') || { cfg: {}, tables: [] };
  const stock = colMap('stock');
  const items = [...menuMap().values()].filter(m => !m.off && !m.peso).map(m => {
    return { id: m.id, cat: m.cat, name: m.name, price: m.price, max: availOf(m, stock), extras: m.extras || [], sem: m.sem || [], tamanhos: m.tamanhos || [], meio: !!m.meio, foto: m.foto || 0 };
  });
  const dl = c.cfg.delivery;
  return { name: c.cfg.name || 'Restaurante PDV', tables: c.tables, direto: !!c.cfg.qrDireto, items, delivery: dl && dl.on ? { retirada: dl.retirada, minimo: dl.minimo, tempo: dl.tempo, whatsapp: dl.whatsapp, bairros: dl.bairros } : null };
});

route('POST', '/api/public/order', false, ({ body, ip }) => {
  if (!qrIpLimiter.hit(ip)) throw new HttpError(429, 'Muitos pedidos em pouco tempo. Chame o garçom.');
  const table = str(body && body.table, 60);
  const cfgDoc = getDoc('cfg', 'main');
  if (!cfgDoc || !cfgDoc.tables.includes(table)) throw bad('Mesa inválida.');
  if (!qrTableLimiter.hit(table) || !publicGlobal.hit('qr')) throw new HttpError(429, 'Muitos pedidos em pouco tempo. Chame o garçom.');
  const items = Array.isArray(body.items) ? body.items.slice(0, 40) : [];
  if (!items.length) throw bad('Pedido vazio.');
  const want = new Map();
  for (const it of items) {
    if (!it || typeof it.id !== 'string') continue;
    const q = Math.floor(num(it.qty));
    if (q < 1 || q > 20) throw bad('Quantidade inválida.');
    const k = it.id + '|' + modsKey(it.mods);
    const w = want.get(k) || { id: it.id, mods: it.mods, q: 0 };
    w.q += q; want.set(k, w);
  }
  if (!want.size) throw bad('Pedido vazio.');
  const direto = !!cfgDoc.cfg.qrDireto;
  const changes = [];
  tx(() => {
    const menu = menuMap(), side = new Map(), now = Date.now();
    let o = openAt(table);
    const prevRev = o ? o._rev || 0 : 0;
    if (!o) o = { id: uid(), table, lines: [], status: 'aberto', createdAt: now, taxa: true, desc: 0, buggy: '', cust: '', senha: 0, bill: false };
    const totId = new Map(); for (const w of want.values()) totId.set(w.id, (totId.get(w.id) || 0) + w.q);
    for (const w of want.values()) {
      const m = menu.get(w.id), q = w.q;
      if (!m || m.off || m.peso) throw bad('Um dos itens não está disponível.');
      if (totId.get(w.id) > availOf(m, colMap('stock'))) throw new HttpError(409, m.name + ' esgotou.');
      const mods = cleanMods(w.mods, m, menu);
      let l = o.lines.find(x => x.item === w.id && !x.sent && modsKey(x.mods) === modsKey(mods));
      if (l) l.qty = Math.min(999, l.qty + q);
      else { l = { id: uid(), item: w.id, name: lineName(m, mods, menu), price: modsPrice(m, mods, menu), qty: q, sent: false, st: 'rascunho', qr: true }; if (mods) l.mods = mods; o.lines.push(l); }
    }
    if (o.lines.filter(l => !l.sent).reduce((a, l) => a + l.qty, 0) > 100) throw bad('Pedido grande demais. Chame o garçom.');
    if (direto) { const sentQr = []; o.lines.forEach(l => { if (!l.sent) { l.sent = true; l.st = 'novo'; l.sentAt = now; deductLine(l, menu, side); sentQr.push(l); } }); enqueueComanda(o, sentQr, 'cliente', 'Pedido do cliente (QR)'); }
    o._rev = prevRev + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    flushStock(side, changes);
    audit(null, 'pedido pelo cardápio', table + ' · ' + [...want.values()].reduce((a, b) => a + b, 0) + ' item(ns)' + (direto ? ' · direto à cozinha' : ' · aguardando garçom'));
  })();
  broadcastChanges(changes, '');
  return { ok: true, direto };
});

/* ---- gerente aprova: o gerente logado vale por si; os demais informam login e senha de um gerente ---- */
const authLimiter = limiter(6, 10 * 60 * 1000);
function approver(user, auth, ip) {
  if (user.role === 'gerente') return user.name;
  const login = str(auth && auth.login, 40).trim().toLowerCase(), pass = auth && typeof auth.pass === 'string' ? auth.pass.slice(0, 200) : '';
  if (!login || !pass) throw new HttpError(403, 'Precisa da autorização de um gerente (login e senha).');
  const k = 'a:' + ip;
  if (authLimiter.blocked(k)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
  const u = qUserByLogin.get(login);
  const ok = checkPw(pass, u ? u.hash : DUMMY_HASH) && u && u.active && u.role === 'gerente';
  if (!ok) { authLimiter.hit(k); audit(user, 'autorizacao negada', login); throw new HttpError(403, 'Login ou senha de gerente incorretos.'); }
  authLimiter.reset(k);
  return u.name;
}

/* ---- pagamento parcial (cada pessoa paga a sua parte) ---- */
route('POST', '/api/orders/:id/part', ['gerente', 'caixa'], ({ params, body, user }) => {
  if (!ID_RE.test(params.id)) throw bad('invalid');
  const changes = [];
  const out = tx(() => once(body && body.opid, () => {
    const r = payOrder(user, params.id, { ...(body || {}), partial: true }, changes);
    return r.conflict ? r : { docs: docsOf(changes) };
  }))();
  if (out.conflict) return conflictReply({ col: 'orders', id: params.id, doc: out.doc });
  if (!out.dup) broadcastChanges(changes, str(body && body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});
route('POST', '/api/orders/:id/part/undo', ['gerente', 'caixa'], ({ params, body, user, ip }) => {
  const who = approver(user, body && body.auth, ip);
  const changes = [];
  tx(() => {
    const o = getDoc('orders', params.id);
    if (!o) throw new HttpError(404, 'pedido nao encontrado');
    if (o.status !== 'aberto' || !Array.isArray(o.parts) || !o.parts.length) throw bad('Não há pagamento parcial para estornar.');
    const p = o.parts.pop();
    if (!o.parts.length) delete o.parts;
    o.estornos = [...(o.estornos || []), { at: Date.now(), by: user.name, auth: who, motivo: str(body && body.motivo, 80).trim() || 'Parte estornada', total: p.amount, pays: [p] }].slice(-50);
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    audit(user, 'estorno de parte', o.table + ' · ' + p.method + ' R$ ' + num(p.amount).toFixed(2) + ' · autorizado por ' + who);
  })();
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes) };
});

/* ---- cancelar item já enviado (com motivo; fora do total) ---- */
route('POST', '/api/orders/:id/cancel-line', ['gerente', 'caixa', 'garcom'], ({ params, body, user, ip }) => {
  const motivo = str(body && body.motivo, 80).replace(/\s+/g, ' ').trim();
  if (motivo.length < 3) throw bad('Informe o motivo do cancelamento.');
  const who = approver(user, body && body.auth, ip);
  const changes = [];
  const out = tx(() => once(body && body.opid, () => {
    const o = getDoc('orders', params.id);
    if (!o) throw new HttpError(404, 'pedido nao encontrado');
    if (o.status === 'pago') throw bad('A conta já foi paga. Use o estorno da conta.');
    if (o.status === 'cancelado') throw bad('Este pedido foi cancelado.');
    const l = o.lines.find(x => x.id === str(body && body.line, 60));
    if (!l) throw new HttpError(404, 'Item não encontrado nesta comanda.');
    if (!l.sent) throw bad('Este item ainda não foi enviado: basta removê-lo.');
    const q = l.un === 'kg' ? l.qty : Math.min(l.qty, Math.max(1, Math.floor(num(body && body.qty, l.qty))));
    const full = q >= l.qty - 1e-9;
    const menu = menuMap(), side = new Map();
    const back = !!(body && body.back);
    const e = { id: l.id, item: l.item, name: l.name, price: l.price, qty: q, st: l.st, motivo, by: user.name, auth: who, at: Date.now(), back, full };
    if (l.un) e.un = l.un; if (l.mods) e.mods = l.mods;
    if (!back) e.cost = round2(q * recCost(lineRecipe(l, menu), colMap('stock')));
    if (back) lineRecipe(l, menu).forEach(r => { const s = side.get(r.stock) || getDoc('stock', r.stock); if (s) { s.qty = round3(s.qty + q * r.qty); side.set(r.stock, s); } });
    if (['novo', 'preparando', 'pronto'].includes(l.st)) enqueueComanda(o, [{ ...l, qty: q }], user.name, '*** CANCELADO *** ' + motivo);
    if (full) o.lines = o.lines.filter(x => x.id !== l.id); else l.qty = round3(l.qty - q);
    o.canc = [...(o.canc || []), e].slice(-200);
    syncDelivery(o);
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    flushStock(side, changes);
    audit(user, 'cancelou item', o.table + ' · ' + q + 'x ' + l.name + ' · R$ ' + round2(l.price * q).toFixed(2) + ' · ' + motivo + (back ? ' · voltou ao estoque' : ' · perda') + ' · autorizado por ' + who);
    return { docs: docsOf(changes) };
  }))();
  if (!out.dup) broadcastChanges(changes, str(body && body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});

/* ---- estornar uma conta já paga: reabre a comanda (a nota fiscal precisa estar cancelada) ---- */
route('POST', '/api/orders/:id/reopen', ['gerente', 'caixa'], ({ params, body, user, ip }) => {
  const motivo = str(body && body.motivo, 80).replace(/\s+/g, ' ').trim();
  if (motivo.length < 3) throw bad('Informe o motivo do estorno.');
  const who = approver(user, body && body.auth, ip);
  const changes = [];
  tx(() => {
    const o = getDoc('orders', params.id);
    if (!o) throw new HttpError(404, 'pedido nao encontrado');
    if (o.status !== 'pago') throw bad('Esta conta não está paga.');
    if (o.nfce && o.nfce.status === 'autorizada') throw bad('Cancele a nota fiscal desta conta antes de estornar.');
    if (o.table !== 'Balcão' && !o.kind) {
      const busy = openAt(o.table, o.id);
      if (busy && busy.lines.length) throw bad(o.table + ' já está com outra comanda aberta. Troque essa comanda de mesa (ou receba) antes de estornar.');
      if (busy) { qDelDoc.run('orders', busy.id); qJoinPut.run(busy.id, o.id, Date.now()); moveSenhas(busy.id, o.id, changes); changes.push({ col: 'orders', id: busy.id, data: null }); }
    }
    const tot = num(o.total), pays = paysOf(o).map(p => ({ ...p, at: p.at || o.paidAt }));
    o.estornos = [...(o.estornos || []), { at: Date.now(), by: user.name, auth: who, motivo, total: tot, pays }].slice(-50);
    if (o.cust && (o.ptsG || (o.resg && o.resg.pts))) { const cu = getDoc('customers', o.cust); if (cu) { cu.pts = Math.max(0, num(cu.pts) - num(o.ptsG) + num(o.resg && o.resg.pts)); cu._rev = (cu._rev || 0) + 1; putRaw('customers', cu.id, cu); changes.push({ col: 'customers', id: cu.id, data: cu }); } }
    if (o.cupom && o.cupom.counted) { const cp = findCoupon(o.cupom.code); if (cp) { cp.used = Math.max(0, num(cp.used) - 1); cp._rev = (cp._rev || 0) + 1; putRaw('coupons', cp.id, cp); changes.push({ col: 'coupons', id: cp.id, data: cp }); } delete o.cupom.counted; }
    if (o.resg) delete o.resg.pts;
    ['paidAt', 'method', 'pays', 'recv', 'sub', 'taxaV', 'total', 'comBase', 'comRate', 'com', 'payBy', 'cmv', 'ptsG', 'comG', 'comGRate'].forEach(k => delete o[k]);
    o.status = 'aberto';
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    audit(user, 'estorno de conta', o.table + ' · R$ ' + tot.toFixed(2) + ' · ' + motivo + ' · autorizado por ' + who);
  })();
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes) };
});

/* ---- trocar de mesa / juntar contas ---- */
route('POST', '/api/orders/:id/move', ['gerente', 'caixa', 'garcom'], ({ params, body, user }) => {
  const to = str(body && body.to, 60), merge = !!(body && body.merge); let aviso = '';
  const changes = [];
  tx(() => {
    const o = getDoc('orders', params.id);
    if (!o) throw new HttpError(404, 'pedido nao encontrado');
    if (o.status !== 'aberto') throw bad(o.status === 'pago' ? 'A conta já foi paga.' : 'Este pedido foi cancelado.');
    if (o.kind) throw bad('Pedidos de delivery não trocam de mesa.');
    if (to === o.table) throw bad('A comanda já está nesta mesa.');
    if (to !== 'Balcão' && !tablesOf().includes(to)) throw bad('mesa invalida');
    const dest = to === 'Balcão' ? [...colMap('orders').values()].find(x => x.status === 'aberto' && x.table === to && !x.kind && x.id !== o.id) : openAt(to, o.id);
    if (dest && dest.lines.length && !merge) throw new HttpError(409, to + ' já tem uma comanda aberta. Confirme para juntar as duas.');
    if (dest) {
      const from = o.table, n = o.lines.length;
      dest.lines = [...dest.lines, ...o.lines];
      if (o.canc) dest.canc = [...(dest.canc || []), ...o.canc].slice(-200);
      if (o.parts) dest.parts = [...(dest.parts || []), ...o.parts];
      if (o.estornos) dest.estornos = [...(dest.estornos || []), ...o.estornos].slice(-50);
      /* desconto digitado à mão soma; cupom vale um por conta; pontos só seguem se forem do mesmo cliente */
      let desc = num(dest.desc) + Math.max(0, num(o.desc) - discExtra(o));
      if (o.cupom) { if (!dest.cupom) { dest.cupom = o.cupom; desc += num(o.cupom.v); } else aviso = 'Só vale um cupom por conta: ficou o ' + dest.cupom.code + '.'; }
      if (o.resg) {
        if (!dest.cust || dest.cust === o.cust) { dest.resg = { n: num(dest.resg && dest.resg.n) + num(o.resg.n), v: round2(num(dest.resg && dest.resg.v) + num(o.resg.v)) }; desc += num(o.resg.v); }
        else aviso = (aviso ? aviso + ' ' : '') + 'O desconto de pontos saiu, porque as contas são de clientes diferentes.';
      }
      dest.desc = round2(desc);
      if (!dest.waiter && o.waiter) dest.waiter = o.waiter;
      if (!dest.buggy && o.buggy) dest.buggy = o.buggy;
      if (!dest.cust && o.cust) dest.cust = o.cust;
      if (!dest.senha && o.senha) dest.senha = o.senha;
      dest.bill = false;
      dest._rev = (dest._rev || 0) + 1;
      putRaw('orders', dest.id, dest); changes.push({ col: 'orders', id: dest.id, data: dest });
      qDelDoc.run('orders', o.id); changes.push({ col: 'orders', id: o.id, data: null });
      qJoinPut.run(o.id, dest.id, Date.now()); moveSenhas(o.id, dest.id, changes);
      audit(user, 'juntou contas', from + ' → ' + to + ' · ' + n + ' linha(s)');
    } else {
      const from = o.table;
      if ((from === 'Balcão') !== (to === 'Balcão')) o.taxa = to !== 'Balcão';       /* Balcão não cobra serviço */
      o.table = to; o.bill = false;
      o._rev = (o._rev || 0) + 1;
      putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
      audit(user, 'trocou de mesa', from + ' → ' + to);
    }
  })();
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes), aviso };
});

/* ---- assistente: aplica um modelo de negócio (taxa, mesas e cardápio de exemplo) ---- */
route('POST', '/api/setup/preset', ['gerente'], ({ body, user }) => {
  const tipo = str(body && body.tipo, 30), modo = ['trocar', 'somar', 'nao'].includes(body && body.menu) ? body.menu : 'nao';
  if (tipo !== 'nenhum' && !PRESETS[tipo]) throw bad('Escolha um tipo de negócio.');
  let criados = 0, mesas = false;
  tx(() => {
    const c = getDoc('cfg', 'main');
    if (!c) throw new HttpError(404, 'configuracao nao encontrada');
    c.cfg.tipoNegocio = tipo;
    if (tipo !== 'nenhum') {
      const pr = PRESETS[tipo];
      const abertas = [...colMap('orders').values()].some(o => o.status === 'aberto' && o.lines && o.lines.length);
      if (modo === 'trocar' && abertas) throw bad('Feche ou pague as comandas abertas antes de trocar o cardápio.');
      c.cfg.taxa = pr.taxa;
      if (!abertas) { c.tables = Array.from({ length: pr.mesas[1] }, (_, i) => pr.mesas[0] + ' ' + (i + 1)); mesas = true; }
      if (modo === 'trocar') qDelCol.run('menu');
      if (modo !== 'nao') {
        const have = new Set([...menuMap().values()].map(m => (m.cat + '|' + m.name).toLowerCase()));
        pr.menu.forEach(it => {
          if (have.has((it.cat + '|' + it.name).toLowerCase())) return;
          const tamanhos = cleanTamanhos(it.tamanhos), peso = !!it.peso;
          const d = { id: uid(), cat: it.cat, name: it.name, price: round2(tamanhos.length ? Math.min(...tamanhos.map(x => x.p)) : it.price), recipe: [], fiscal: {}, stock: '', use: 1, off: false,
            setor: it.setor === undefined ? 'cozinha' : it.setor, extras: cleanExtras(it.extras), sem: cleanSem(it.sem), tamanhos: peso ? [] : tamanhos, meio: !peso && !!it.meio, peso, _rev: 1 };
          putRaw('menu', d.id, d); criados++;
        });
      }
    }
    c._rev = (c._rev || 0) + 1;
    putRaw('cfg', 'main', c);
    audit(user, 'assistente', tipo === 'nenhum' ? 'Assistente dispensado' : 'Modelo ' + tipo + ' aplicado · cardápio: ' + modo + ' (' + criados + ' itens)');
  })();
  broadcast({ reset: true });
  return { ok: true, criados, mesas };
});

/* ---- importar cardápio em lote: item novo é criado; mesmo nome na mesma categoria só atualiza preço (mantém ficha técnica) ---- */
route('POST', '/api/menu/import', ['gerente'], ({ body, user }) => {
  const list = body && Array.isArray(body.items) ? body.items : null;
  if (!list || !list.length) throw bad('Nada para importar.');
  if (list.length > 1000) throw bad('Importe no máximo 1000 itens por vez.');
  const changes = []; let criados = 0, atualizados = 0;
  tx(() => {
    const key = (c, n) => (c + '|' + n).toLowerCase();
    const have = new Map([...menuMap().values()].map(m => [key(m.cat, m.name), m]));
    list.forEach((raw, i) => {
      const name = str(raw && raw.name, 80).trim(), cat = str(raw && raw.cat, 40).trim() || 'Outros', price = num(raw && raw.price, NaN);
      if (!name || !Number.isFinite(price) || price < 0) throw bad('Item ' + (i + 1) + ' inválido.');
      const fiscal = cleanItemFiscal({ ncm: raw.ncm });
      const setor = ['cozinha', 'bar'].includes(raw.setor) ? raw.setor : '';
      const ex = have.get(key(cat, name));
      let d;
      if (ex) { d = { ...ex, price: round2(price) }; if (fiscal.ncm) d.fiscal = { ...(ex.fiscal || {}), ...fiscal }; atualizados++; }
      else { d = { id: uid(), cat, name, price: round2(price), recipe: [], fiscal, stock: '', use: 1, off: false, setor }; criados++; have.set(key(cat, name), d); }
      d._rev = (ex ? ex._rev || 0 : 0) + 1;
      putRaw('menu', d.id, d); changes.push({ col: 'menu', id: d.id, data: d });
    });
    audit(user, 'cardapio', 'Importação: ' + criados + ' novos, ' + atualizados + ' com preço atualizado');
  })();
  return docsReply(changes, '', { criados, atualizados });
});

/* ---- nota fiscal (NFC-e) ---- */
const fiscalBusy = new Set();
const fiscalBase = amb => process.env.FISCAL_BASE_URL || fiscal.BASES[amb];
const fiscalToken = amb => (getDoc('secrets', 'fiscal') || {})[amb] || '';
route('POST', '/api/fiscal/config', ['gerente'], ({ body, user }) => {
  const changes = [];
  tx(() => {
    const c = getDoc('cfg', 'main');
    if (!c) throw new HttpError(404, 'configuracao nao encontrada');
    const novo = cleanFiscal(body, c.cfg.fiscal);
    const sec = getDoc('secrets', 'fiscal') || {};
    const toks = (body && body.tokens) || {};
    ['homologacao', 'producao'].forEach(a => {
      const t = str(toks[a], 200).trim();
      if (t) { if (/\s/.test(t)) throw bad('A chave de acesso não pode ter espaços.'); sec[a] = t; }
      if (toks['limpar_' + a]) delete sec[a];
      novo.tokenSet[a] = !!sec[a];
    });
    putRaw('secrets', 'fiscal', sec);
    const before = JSON.stringify(c.cfg.fiscal || null);
    c.cfg.fiscal = novo;
    c._rev = (c._rev || 0) + 1;
    putRaw('cfg', 'main', c); changes.push({ col: 'cfg', id: 'main', data: c });
    if (JSON.stringify(novo) !== before) audit(user, 'nota fiscal', (novo.on ? 'ligada' : 'desligada') + ' · ' + novo.regime + ' · ' + novo.ambiente);
  })();
  broadcastChanges(changes, str(body && body.by, 40));
  return { ok: true, docs: docsOf(changes) };
});

function saveNfce(orderId, rec, user, extra) {
  const changes = [];
  tx(() => {
    const o = getDoc('orders', orderId);
    o.nfce = { ...(o.nfce || {}), ...rec, ...extra };
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    audit(user, 'nota fiscal', o.table + ' · ' + rec.status + (rec.numero ? ' nº ' + rec.numero : '') + (rec.msg ? ' · ' + rec.msg : ''));
  })();
  return changes;
}

route('POST', '/api/fiscal/emit/:id', ['gerente', 'caixa'], async ({ params, body, user }) => {
  if (!ID_RE.test(params.id)) throw bad('invalid');
  if (fiscalBusy.has(params.id)) throw new HttpError(409, 'Esta nota já está sendo enviada. Aguarde alguns segundos.');
  fiscalBusy.add(params.id);
  try {
    const o = getDoc('orders', params.id);
    if (!o) throw new HttpError(404, 'pedido nao encontrado');
    if (o.status !== 'pago') throw bad('Só conta paga pode ter nota fiscal.');
    if (o.nfce && o.nfce.status === 'autorizada') return { ok: true, docs: docsOf([{ col: 'orders', id: o.id, data: o }]), nfce: o.nfce, dup: true };
    const f = ((getDoc('cfg', 'main') || {}).cfg || {}).fiscal || {};
    const token = fiscalToken(f.ambiente);
    const probs = fiscal.problemas(f, !!token, o, menuMap());
    if (probs.length) throw bad(probs[0]);
    const cpf = String((body && body.cpf) || '').replace(/\D/g, '');
    if (cpf && !fiscal.validCpf(cpf)) throw bad('CPF inválido. Confira os 11 números ou deixe em branco.');
    const base = fiscalBase(f.ambiente);
    const prev = o.nfce || null;
    let tries = (prev && prev.tries) || 0, ref = prev && prev.ref, rec = null;
    if (prev && prev.status === 'pendente' && ref) {                       /* pode ter sido autorizada sem a resposta chegar */
      const q = await fiscal.call('GET', base + '/v2/nfce/' + encodeURIComponent(ref), token);
      if (q.net) throw new HttpError(503, 'Sem conexão com o emissor. A nota continua pendente; tente de novo quando a internet voltar.');
      if (q.http === 200 && q.json && q.json.status) rec = fiscal.toRecord(ref, f.ambiente, q, base);
    }
    if (!rec || rec.status === 'rejeitada') {
      if (!ref || (prev && prev.status !== 'pendente') || rec) { tries += 1; ref = 'pdv-' + o.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 24) + '-' + tries; }
      const payload = fiscal.buildNfce({ order: o, menuMap: menuMap(), cfgFiscal: f, cpf, tz: process.env.TZ || 'America/Sao_Paulo' });
      const resp = await fiscal.call('POST', base + '/v2/nfce?ref=' + encodeURIComponent(ref), token, payload);
      rec = fiscal.toRecord(ref, f.ambiente, resp, base);
    }
    const changes = saveNfce(o.id, rec, user, { tries, cpf });
    broadcastChanges(changes, str(body && body.by, 40));
    return { ok: true, docs: docsOf(changes), nfce: rec };
  } finally { fiscalBusy.delete(params.id); }
});

route('POST', '/api/fiscal/cancel/:id', ['gerente'], async ({ params, body, user }) => {
  if (!ID_RE.test(params.id)) throw bad('invalid');
  if (fiscalBusy.has(params.id)) throw new HttpError(409, 'Aguarde: esta nota está em processamento.');
  fiscalBusy.add(params.id);
  try {
    const o = getDoc('orders', params.id);
    if (!o || !o.nfce || o.nfce.status !== 'autorizada') throw bad('Esta conta não tem nota autorizada para cancelar.');
    const just = str(body && body.justificativa, 255).trim();
    if (just.length < 15) throw bad('Explique o motivo do cancelamento com pelo menos 15 letras.');
    const f = ((getDoc('cfg', 'main') || {}).cfg || {}).fiscal || {};
    const token = fiscalToken(o.nfce.ambiente || f.ambiente);
    if (!token) throw bad('Informe a chave de acesso do emissor em Ajustes > Nota fiscal.');
    const resp = await fiscal.call('DELETE', fiscalBase(o.nfce.ambiente || f.ambiente) + '/v2/nfce/' + encodeURIComponent(o.nfce.ref), token, { justificativa: just });
    if (resp.net) throw new HttpError(503, resp.error + ' O cancelamento não foi feito.');
    const j = resp.json || {};
    if (!(resp.http >= 200 && resp.http < 300 && (j.status === 'cancelado' || j.status_sefaz === '135' || j.status_sefaz === '101'))) throw bad('A SEFAZ não aceitou o cancelamento: ' + (fiscal.errText(j) || 'tente de novo mais tarde') + '. O prazo para cancelar é curto; fale com o contador.');
    const changes = saveNfce(o.id, { status: 'cancelada', msg: '' }, user, { motivo: just, canceladaEm: Date.now() });
    broadcastChanges(changes, str(body && body.by, 40));
    return { ok: true, docs: docsOf(changes) };
  } finally { fiscalBusy.delete(params.id); }
});

/* ---- delivery ---- */
const trackLimiter = limiter(240, 10 * 60 * 1000);
route('POST', '/api/public/delivery', false, ({ body, ip }) => {
  if (!publicLimiter.hit(ip) || !publicGlobal.hit('all')) throw new HttpError(429, 'Muitos pedidos em pouco tempo. Tente de novo em alguns minutos.');
  const cfgDoc = getDoc('cfg', 'main');
  const dl = cfgDoc && cfgDoc.cfg.delivery;
  if (!dl || !dl.on) throw bad('O delivery está fechado no momento.');
  body = body || {};
  const kind = body.kind === 'retirada' ? 'retirada' : 'entrega';
  if (kind === 'retirada' && !dl.retirada) throw bad('A retirada no balcão não está disponível.');
  const name = str(body.name, 60).trim();
  if (name.length < 2) throw bad('Informe seu nome.');
  const phone = cleanPhone(body.phone);
  if (!PHONE_RE.test(phone)) throw bad('Telefone inválido. Digite com DDD.');
  let bairro = '', address = '', fee = 0;
  if (kind === 'entrega') {
    const b = dl.bairros.find(x => x.name === str(body.bairro, 60));
    if (!b) throw bad('Escolha o bairro da entrega.');
    bairro = b.name; fee = b.fee;
    address = str(body.address, 140).trim();
    if (address.length < 5) throw bad('Informe a rua e o número.');
  }
  const pay = ['Pix', 'Dinheiro', 'Cartão'].includes(body.pay) ? body.pay : 'Pix';
  const change = pay === 'Dinheiro' ? Math.max(0, round2(num(body.change))) : 0;
  const want = new Map();
  for (const it of (Array.isArray(body.items) ? body.items.slice(0, 40) : [])) {
    if (!it || typeof it.id !== 'string') continue;
    const q = Math.floor(num(it.qty));
    if (q < 1 || q > 20) throw bad('Quantidade inválida.');
    const k = it.id + '|' + modsKey(it.mods);
    const w = want.get(k) || { id: it.id, mods: it.mods, q: 0 };
    w.q += q; want.set(k, w);
  }
  if (!want.size) throw bad('Seu pedido está vazio.');
  const changes = []; let result;
  tx(() => {
    const menu = menuMap(), side = new Map(), now = Date.now(), stockM = colMap('stock');
    const lines = []; let sub = 0;
    const totId = new Map(); for (const w of want.values()) totId.set(w.id, (totId.get(w.id) || 0) + w.q);
    for (const w of want.values()) {
      const m = menu.get(w.id), q = w.q;
      if (!m || m.off || m.peso) throw bad('Um dos itens não está disponível.');
      if (totId.get(w.id) > availOf(m, stockM)) throw new HttpError(409, m.name + ' esgotou.');
      const mods = cleanMods(w.mods, m, menu), price = modsPrice(m, mods, menu);
      const ln = { id: uid(), item: w.id, name: lineName(m, mods, menu), price, qty: q, sent: true, st: 'novo', sentAt: now };
      if (mods) ln.mods = mods;
      lines.push(ln);
      sub += price * q;
    }
    sub = round2(sub);
    let dsc = 0, cupom;
    if (str(body.cupom, 20).trim()) { const cp = findCoupon(body.cupom); dsc = couponCheck(cp, sub); cupom = { code: cp.code, v: dsc, counted: true }; cp.used = num(cp.used) + 1; cp._rev = (cp._rev || 0) + 1; putRaw('coupons', cp.id, cp); changes.push({ col: 'coupons', id: cp.id, data: cp }); }
    if (dl.minimo && sub < dl.minimo) throw bad('O pedido mínimo é de R$ ' + dl.minimo.toFixed(2).replace('.', ',') + '.');
    if (change && change < round2(sub - dsc + fee)) throw bad('O valor para troco precisa ser maior que o total do pedido.');
    const k = dayKey(now); let n = 0; const used = new Set();
    colMap('orders').forEach(x => { used.add(x.table); if (x.kind && dayKey(x.createdAt) === k && x.num > n) n = x.num; });
    let table; do { n++; table = (kind === 'entrega' ? 'Entrega ' : 'Retirada ') + n; } while (used.has(table));
    const o = {
      id: uid(), table, lines, status: 'aberto', createdAt: now, taxa: false, desc: dsc, buggy: '', cust: '', senha: 0, bill: false,
      kind, fee, dst: 'novo', courier: '', num: n, via: 'online', track: crypto.randomBytes(9).toString('base64url'),
      cli: { name, phone, address, bairro, obs: str(body.obs, 200).trim(), pay, change },
      _rev: 1,
    };
    if (cupom) o.cupom = cupom;
    lines.forEach(l => deductLine(l, menu, side));
    enqueueComanda(o, lines, 'cliente', 'Delivery' + (kind === 'entrega' ? ' · ' + bairro : ' · retirada'));
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    flushStock(side, changes);
    audit(null, 'delivery', table + ' · ' + name + ' · R$ ' + round2(sub - dsc + fee).toFixed(2) + (cupom ? ' · cupom ' + cupom.code : ''));
    result = { ok: true, num: n, kind, track: o.track, total: round2(sub - dsc + fee), desc: dsc, fee, tempo: dl.tempo || '' };
  })();
  broadcastChanges(changes, '');
  return result;
});

route('GET', '/api/public/track/:t', false, ({ params, ip }) => {
  if (!trackLimiter.hit(ip)) throw new HttpError(429, 'Muitas consultas. Aguarde um pouco.');
  let o = null;
  colMap('orders').forEach(x => { if (x.track && x.track === params.t) o = x; });
  if (!o) throw new HttpError(404, 'Pedido não encontrado.');
  const c = getDoc('cfg', 'main') || { cfg: {} };
  return {
    name: c.cfg.name || 'Restaurante PDV', num: o.num, kind: o.kind, dst: o.status === 'cancelado' ? 'cancelado' : o.dst, total: calcOrder(o, 0).total, fee: o.fee || 0,
    tempo: (c.cfg.delivery && c.cfg.delivery.tempo) || '', whatsapp: (c.cfg.delivery && c.cfg.delivery.whatsapp) || '', lines: o.lines.map(l => ({ name: l.name, qty: l.qty, mods: l.mods })),
  };
});

const DST_ORDER = ['novo', 'preparo', 'pronto', 'saiu', 'entregue'];
route('POST', '/api/delivery/:id/status', ['gerente', 'caixa'], ({ params, body, user }) => {
  if (!ID_RE.test(params.id) || !body) throw bad('invalid');
  const changes = [];
  const out = tx(() => once(body.opid, () => {
    const o = getDoc('orders', params.id);
    if (!o || !o.kind) throw new HttpError(404, 'Pedido de delivery não encontrado.');
    if (o.status !== 'aberto') throw bad('Este pedido já foi encerrado.');
    const next = str(body.dst, 12);
    if (!DST_ORDER.includes(next)) throw bad('Status inválido.');
    if (o.kind === 'retirada' && next === 'saiu') throw bad('Pedido para retirada não sai para entrega.');
    o.dst = next;
    if (body.courier !== undefined) o.courier = str(body.courier, 40).trim();
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    audit(user, 'delivery', o.table + ' → ' + next + (o.courier && next === 'saiu' ? ' · ' + o.courier : ''));
    return { docs: docsOf(changes) };
  }))();
  if (!out.dup) broadcastChanges(changes, str(body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});

route('POST', '/api/delivery/:id/cancel', ['gerente', 'caixa'], ({ params, body, user }) => {
  if (!ID_RE.test(params.id)) throw bad('invalid');
  const changes = [];
  const out = tx(() => once(body && body.opid, () => {
    const o = getDoc('orders', params.id);
    if (!o || !o.kind) throw new HttpError(404, 'Pedido de delivery não encontrado.');
    if (o.status !== 'aberto') throw bad('Este pedido já foi encerrado.');
    if (o.parts && o.parts.length) throw bad('Este pedido já tem um pagamento recebido. Estorne essa parte antes de cancelar.');
    const menu = menuMap(), side = new Map();
    enqueueComanda(o, o.lines.filter(l => l.sent && l.st !== 'entregue'), user.name, '*** CANCELADO *** Pedido cancelado');
    if (o.cupom && o.cupom.counted) { const cp = findCoupon(o.cupom.code); if (cp) { cp.used = Math.max(0, num(cp.used) - 1); cp._rev = (cp._rev || 0) + 1; putRaw('coupons', cp.id, cp); changes.push({ col: 'coupons', id: cp.id, data: cp }); } delete o.cupom.counted; }
    o.lines.forEach(l => { if (l.sent) lineRecipe(l, menu).forEach(r => { const s = side.get(r.stock) || getDoc('stock', r.stock); if (s) { s.qty = round3(s.qty + l.qty * r.qty); side.set(r.stock, s); } }); });
    o.status = 'cancelado'; o.cancelAt = Date.now(); o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    flushStock(side, changes);
    audit(user, 'delivery', o.table + ' cancelado');
    return { docs: docsOf(changes) };
  }))();
  if (!out.dup) broadcastChanges(changes, str(body && body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup };
});

/* ---- arquivos estáticos ---- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2' };
function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
  let p;
  try { p = decodeURIComponent(pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (p.includes('\0')) { res.writeHead(400); return res.end(); }
  if (p.endsWith('/')) p += 'index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  if (path.basename(file).startsWith('.')) { res.writeHead(404); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Não encontrado'); }
    const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    const headers = { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', ETag: etag, 'Cache-Control': 'no-cache' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/* ---- despacho ---- */
async function handleApi(req, res, url) {
  const route0 = routes.find(r => r.method === req.method && r.re.test(url.pathname));
  if (!route0) {
    if (routes.some(r => r.re.test(url.pathname))) return sendJson(res, 405, { error: 'metodo' });
    return sendJson(res, 404, { error: 'nao encontrado' });
  }
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const o = req.headers.origin;
      if (o) { let h = ''; try { h = new URL(o).host; } catch (e) { /* inválido */ } if (h !== req.headers.host) throw new HttpError(403, 'origem nao permitida'); }
    }
    const user = userFromToken(parseCookies(req).pdv_session);
    if (route0.auth !== false) {
      if (!user) throw new HttpError(401, 'login necessario');
      if (Array.isArray(route0.auth) && !route0.auth.includes(user.role)) throw new HttpError(403, 'Sem permissão para esta ação.');
    }
    const m = url.pathname.match(route0.re);
    const params = {}; route0.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    const body = req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE' ? null : await readBody(req, url.pathname.endsWith('/foto') ? 700 * 1024 : 256 * 1024);
    const out = await route0.fn({ req, res, params, query: url.searchParams, body, user, ip: clientIp(req) });
    if (out instanceof Reply) { if (out.status >= 0) sendJson(res, out.status, out.body, out.headers); return; }
    sendJson(res, 200, out === undefined ? { ok: true } : out);
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch (x) { /* já fechado */ } return; }
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message, ...e.extra });
    console.error('erro em', req.method, url.pathname, e);
    sendJson(res, 500, { error: 'erro interno' });
  }
}

const server = http.createServer((req, res) => {
  setSecurityHeaders(res);
  let url;
  try { url = new URL(req.url, 'http://x'); } catch (e) { return sendJson(res, 400, { error: 'url' }); }
  if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  if (url.pathname.startsWith('/foto/') && (req.method === 'GET' || req.method === 'HEAD')) return serveFoto(req, res, url.pathname);
  serveStatic(req, res, url.pathname);
});
server.keepAliveTimeout = 65000;

function start(port) {
  return new Promise(resolve => server.listen(port, () => { console.log('Restaurante PDV rodando na porta ' + server.address().port + ' (login por cargo · banco: ' + engine + ')'); resolve(server); }));
}
function stop() {
  clients.forEach(c => { try { c.res.end(); } catch (e) { /* já fechado */ } });
  server.close();
  try { db.close(); } catch (e) { /* já fechado */ }
}
if (require.main === module) {
  start(PORT).then(() => {
    try {
      const ips = [].concat(...Object.values(require('os').networkInterfaces())).filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address);
      if (ips.length) console.log('Celulares e tablets na mesma rede Wi-Fi: ' + ips.map(ip => 'http://' + ip + ':' + server.address().port).join('  ou  '));
    } catch (e) { /* sem rede: segue funcionando neste computador */ }
  });
  const bye = () => { stop(); process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}
module.exports = { start, stop, server };
