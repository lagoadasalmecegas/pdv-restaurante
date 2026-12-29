'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');
const { openDb } = require('./db');
const { PRESETS } = require('./presets');
const printing = require('./printing');
const pix = require('./pix');
const fiscal = require('./fiscal');
const nfe = require('./nfe');

/* ===================== configuração ===================== */
const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_USER = (process.env.ADMIN_USER || 'admin').trim().toLowerCase();
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const SESSION_HOURS = +process.env.SESSION_HOURS || 14;
const BACKUP_KEEP = +process.env.BACKUP_KEEP || 14;
const BACKUP_HOUR = process.env.BACKUP_HOUR === undefined || process.env.BACKUP_HOUR === '' ? 4 : +process.env.BACKUP_HOUR;
const PRODUCTION = process.env.NODE_ENV === 'production';
const TRUST_PROXY = process.env.TRUST_PROXY || '';             /* '1' sempre, '0' nunca, vazio: só na VPS ou vindo desta máquina */
const PUBLIC_DIR = path.join(__dirname, 'public');
let TZ = process.env.TZ || 'America/Sao_Paulo';
try { new Intl.DateTimeFormat('en-CA', { timeZone: TZ }); } catch (e) { TZ = 'America/Sao_Paulo'; }

const COLS = ['cfg', 'menu', 'stock', 'orders', 'customers', 'buggies', 'fichas', 'cash', 'senhas', 'expenses', 'losses', 'inv', 'closings', 'coupons', 'reservas', 'suppliers'];
const PRIV = ['expenses', 'losses', 'inv', 'suppliers'];            /* só o gerente enxerga */
const SRV_ONLY = ['losses', 'inv', 'closings'];
const ID_RE = /^[A-Za-z0-9_\-.:~@+]{1,200}$/;
const METHODS = ['Dinheiro', 'Pix', 'Crédito', 'Débito', 'Fiado'];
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
/* aceita 1500, 1500,50 e 1.500,50 (com vírgula, o ponto é separador de milhar) */
const num = (v, d = 0) => { const t = String(v), n = typeof v === 'number' ? v : parseFloat(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t); return Number.isFinite(n) ? n : d; };
const round2 = v => Math.round(v * 100) / 100;
const round6 = v => Math.round(v * 1e6) / 1e6;
const round4 = v => Math.round(v * 10000) / 10000;
const round3 = v => Math.round(v * 1000) / 1000;
const str = (v, max = 200) => typeof v === 'string' ? v.slice(0, max) : '';
const uid = () => Array.from(crypto.randomBytes(8), b => (b % 36).toString(36)).join('');
const clone = o => JSON.parse(JSON.stringify(o));
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });   /* criado uma vez só: é caro */
const dayKey = t => dayFmt.format(t);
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
CREATE INDEX IF NOT EXISTS docs_updated ON docs (col, updated);
CREATE INDEX IF NOT EXISTS orders_status ON docs (json_extract(data, '$.status')) WHERE col = 'orders';
CREATE INDEX IF NOT EXISTS orders_paid ON docs (json_extract(data, '$.paidAt')) WHERE col = 'orders';
CREATE INDEX IF NOT EXISTS orders_track ON docs (json_extract(data, '$.track')) WHERE col = 'orders';
`);

try { db.exec('ALTER TABLE users ADD COLUMN must INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* já existe */ }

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

const qOpenDocs = db.prepare("SELECT data FROM docs WHERE col = 'orders' AND json_extract(data, '$.status') = 'aberto'");
/* o histórico cresce todo dia: cada consulta lê só o período de que precisa */
const qSince = db.prepare('SELECT id, data FROM docs WHERE col = ? AND updated >= ?');
const qLatest = db.prepare('SELECT id, data FROM docs WHERE col = ? ORDER BY updated DESC LIMIT ?');
const qPaid = db.prepare("SELECT data FROM docs WHERE col = 'orders' AND json_extract(data, '$.paidAt') >= ? AND json_extract(data, '$.paidAt') < ?");
const qCanc = db.prepare("SELECT data FROM docs WHERE col = 'orders' AND updated >= ? AND data LIKE '%\"canc\":%'");
const qTrack = db.prepare("SELECT data FROM docs WHERE col = 'orders' AND json_extract(data, '$.track') = ?");
const qReservas = db.prepare("SELECT id, data FROM docs WHERE col = 'reservas' AND json_extract(data, '$.date') >= ?");
const qFiados = db.prepare("SELECT data FROM docs WHERE col = 'fiados' AND json_extract(data, '$.cust') = ? ORDER BY updated DESC LIMIT 200");
const qSenhasOf = db.prepare("SELECT id, data FROM docs WHERE col = 'senhas' AND json_extract(data, '$.order') = ?");
const qCustStats = db.prepare("SELECT json_extract(data, '$.cust') cust, COUNT(*) n, SUM(json_extract(data, '$.total')) total, MAX(json_extract(data, '$.paidAt')) last FROM docs WHERE col = 'orders' AND json_extract(data, '$.status') = 'pago' AND json_extract(data, '$.cust') <> '' GROUP BY 1");
const DAY = 864e5;
const parseRows = rows => rows.map(r => JSON.parse(r.data));
const openOrders = () => parseRows(qOpenDocs.all()).filter(o => o.status === 'aberto');
/* tudo que foi gravado desde t (qualquer pagamento, estorno ou cancelamento feito depois de t está aqui) */
const docsSince = (col, t) => parseRows(qSince.all(col, t));
const paidBetween = (a, b) => parseRows(qPaid.all(a, b)).filter(o => o.status === 'pago');
const paidInMonth = ym => { const [y, m] = ym.split('-').map(Number); return paidBetween(Date.UTC(y, m - 1, 1) - DAY, Date.UTC(y, m, 1) + DAY).filter(o => monthOf(o.paidAt) === ym); };
const cancSince = t => parseRows(qCanc.all(t));
const qJoinGet = db.prepare('SELECT dest FROM joined WHERE id = ?');
const qJoinPut = db.prepare('INSERT INTO joined (id, dest, ts) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET dest = excluded.dest, ts = excluded.ts');
const getDoc = (col, id) => { const r = qGetDoc.get(col, id); return r ? JSON.parse(r.data) : null; };
const putRaw = (col, id, data) => { if (col === 'stock') basesC = null; return qPutDoc.run(col, id, JSON.stringify(data), Date.now()); };
/* receitas base (molho, purê, tempero): insumo com a própria receita; guardadas na memória porque entram em todo cálculo de custo */
let basesC = null;
const bases = () => basesC || (basesC = new Map([...colMap('stock')].filter(([, x]) => x.base)));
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
/* senhas que qualquer um tenta primeiro */
const WEAK = new Set(['admin', 'admin1', 'admin12', 'admin123', 'admin1234', 'administrador', 'gerente', 'gerente123', 'caixa123', 'senha', 'senha1', 'senha12', 'senha123', 'senha1234', 'mudar123', 'teste123', 'restaurante', 'password', 'qwerty', 'qwerty123', 'abc123', '123abc', '123123', '123321', '654321', '102030', '010203', '112233', '121212']);
function isWeak(pass, login) {
  const p = String(pass).toLowerCase();
  return WEAK.has(p) || (!!login && (p === login || p === login + '123')) || /^(.)\1*$/.test(p) || '01234567890123456789'.includes(p) || '98765432109876543210'.includes(p);
}
const strongRole = role => role === 'gerente' || role === 'caixa';       /* quem mexe com dinheiro precisa de senha difícil */
const qUserMust = db.prepare('UPDATE users SET must = ?, tv = tv + ? WHERE id = ?');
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
const publicUser = u => ({ id: u.id, login: u.login, name: u.name, role: u.role, active: !!u.active, must: !!u.must });

function ensureAdmin() {
  if (qUserCount.get().n) return;
  const given = ADMIN_PASS && !(PRODUCTION && isWeak(ADMIN_PASS, ADMIN_USER)) ? ADMIN_PASS : '';     /* na VPS não aceita senha fraca nem no começo */
  const pass = given || Array.from(crypto.randomBytes(8), b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  qUserIns.run(uid(), ADMIN_USER, 'Administrador', 'gerente', hashPw(pass), Date.now());
  const line = '='.repeat(60);
  console.log(line + '\n PRIMEIRO ACESSO\n usuário: ' + ADMIN_USER + '\n senha:   ' + pass +
    (isWeak(pass, ADMIN_USER) ? '\n (vale só para o primeiro acesso, neste computador: o sistema vai pedir uma senha nova)' : given ? '' : '\n (senha gerada automaticamente: troque em Ajustes > Minha conta)') + '\n' + line);
}
ensureAdmin();
/* quem ainda usa a senha de fábrica precisa trocar: encerra as sessões antigas */
qUsers.all().filter(u => u.role === 'gerente' && !u.must && checkPw('admin123', u.hash)).forEach(u => qUserMust.run(1, 1, u.id));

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
  const l = openOrders().filter(o => o.table === table && !o.kind && o.id !== exceptId);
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
  qSenhasOf.all(from).forEach(r => { const s = JSON.parse(r.data); s.order = to; s._rev = (s._rev || 0) + 1; putRaw('senhas', r.id, s); changes.push({ col: 'senhas', id: r.id, data: s }); });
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
  if (isCombo(m)) out.cb = comboChoice(m, raw.cb, menu);
  if (add.length) out.add = add; if (sem.length) out.sem = sem; if (obs) out.obs = obs;
  return Object.keys(out).length ? out : undefined;
}
/* combo: cada parte (slot) tem quantidade e uma ou mais opções; o cliente escolhe uma de cada */
function cleanCombo(raw, id) {
  return (Array.isArray(raw) ? raw : []).slice(0, 12).map(x => ({ n: str(x && x.n, 30).trim(), q: Math.min(20, Math.max(1, Math.floor(num(x && x.q, 1)))),
    ops: [...new Set((Array.isArray(x && x.ops) ? x.ops : []).map(o => str(o, 60)))].slice(0, 30).filter(o => { const c = o !== id && ID_RE.test(o) && getDoc('menu', o); return c && !c.peso && !(c.combo && c.combo.length); }) })).filter(x => x.ops.length);
}
const isCombo = m => !!(m && Array.isArray(m.combo) && m.combo.length);
function comboChoice(m, raw, menu) {
  const want = Array.isArray(raw) ? raw : [];
  return m.combo.map((slot, i) => {
    const ops = slot.ops.map(o => menu && menu.get(o)).filter(Boolean), w = want[i] && str(want[i].i, 60);
    const c = ops.find(o => o.id === w) || ops.find(o => !o.off) || ops[0];
    return c ? { i: c.id, n: c.name, q: slot.q } : null;
  }).filter(Boolean);
}
const kFirst = m => m && m.tamanhos && m.tamanhos.length ? num(m.tamanhos[0].k, 1) : 1;      /* dentro do combo vale o primeiro tamanho */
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
const modsKey = mods => mods ? JSON.stringify([(mods.add || []).map(x => x.n).sort(), (mods.sem || []).slice().sort(), mods.obs || '', mods.tam || '', mods.meio || '', (Array.isArray(mods.cb) ? mods.cb : []).map(x => x && x.i).join()]) : '';
/* ficha técnica de UMA unidade da linha: tamanho multiplica (fator k) e meio a meio usa metade de cada sabor */
function lineRecipe(l, menu, o) {
  const m = menu.get(l.item); if (!m) return [];
  const mods = l.mods || {}, half = mods.meio ? 0.5 : 1, out = [], leva = !!(o && o.kind);   /* entrega e retirada levam embalagem */
  const poe = (rec, k) => rec.forEach(r => out.push({ stock: r.stock, qty: r.qty * k }));
  if (isCombo(m)) { (mods.cb || comboChoice(m, null, menu)).forEach(x => { const c = menu.get(x.i); if (!c) return; poe(recipeOf(c), kFirst(c) * x.q); if (leva) poe(abre(c.emb), x.q); }); return out; }
  const kOf = (mm) => { const t = mods.tam && sizeOf(mm, mods.tam); return t ? num(t.k, 1) : 1; };
  poe(recipeOf(m), kOf(m) * half);
  if (mods.meio) { const m2 = menu.get(mods.meio); if (m2) poe(recipeOf(m2), kOf(m2) * half); }
  if (leva) poe(abre(m.emb), l.un === 'kg' ? 1 / Math.max(0.001, num(l.qty)) : 1);
  return out;
}
const recCost = (rec, stockMap) => round2(rec.reduce((a, r) => { const s = stockMap.get(r.stock); return a + (s ? num(s.cost) * r.qty : 0); }, 0));

/* couvert: valor por pessoa; não entra na base da taxa de serviço, do cupom nem da comissão */
const couvOf = o => o.couv ? round2(num(o.couv.n) * num(o.couv.v)) : 0;
function calcOrder(o, taxaPct) {
  const sub = round2(o.lines.reduce((a, l) => a + l.price * l.qty, 0));
  const taxa = o.taxa === false ? 0 : round2(sub * taxaPct / 100);
  const desc = Math.min(round2(o.desc || 0), round2(sub + taxa));
  const fee = round2(num(o.fee)), couv = couvOf(o);
  return { sub, taxa, desc, fee, couv, total: round2(sub + taxa - desc + fee + couv) };
}

/* Baixa de estoque feita no servidor, uma vez só, quando a linha passa de rascunho para enviada */
/* ficha técnica: lista de { stock, qty } por unidade vendida (itens antigos têm um único insumo em stock/use) */
function fichaOf(m) {
  if (m && Array.isArray(m.recipe) && m.recipe.length) return m.recipe.filter(r => r && r.stock && num(r.qty) > 0);
  return m && m.stock ? [{ stock: m.stock, qty: num(m.use, 1) || 1 }] : [];
}
/* troca cada receita base pelos ingredientes dela, na proporção usada */
function abre(rec, nivel) {
  const B = bases(), n = nivel || 0, out = [];
  (rec || []).forEach(r => {
    const b = B.get(r.stock);
    if (!b) return out.push({ stock: r.stock, qty: r.qty });
    if (n < 6 && b.base.rend > 0) abre(b.base.itens, n + 1).forEach(x => out.push({ stock: x.stock, qty: x.qty * r.qty / b.base.rend }));
  });
  return out;
}
const recipeOf = m => abre(fichaOf(m));
function recipeCost(m, stockMap) {
  return round2(recipeOf(m).reduce((a, r) => { const s = stockMap.get(r.stock); return a + (s ? num(s.cost) * r.qty : 0); }, 0));
}
function availOf(m, stockMap) {
  if (isCombo(m)) { const menu = menuMap(); return Math.min(999, ...m.combo.map(s => Math.max(0, ...s.ops.map(o => { const c = menu.get(o); return c && !c.off ? Math.floor(availOf(c, stockMap) / (kFirst(c) * s.q)) : 0; })))); }
  const junto = new Map(); recipeOf(m).forEach(r => junto.set(r.stock, (junto.get(r.stock) || 0) + r.qty));
  const rec = [...junto].map(([stock, qty]) => ({ stock, qty }));
  if (!rec.length) return 999;
  return Math.max(0, Math.min(...rec.map(r => { const s = stockMap.get(r.stock); return s && !s.livre ? Math.floor(s.qty / r.qty + 1e-9) : 999; })));
}
function deductLine(l, menu, side, o) {
  if (!menu.get(l.item)) return;
  lineRecipe(l, menu, o).forEach(r => {
    const s = side.get(r.stock) || getDoc('stock', r.stock);
    if (!s || s.livre) return;                           /* sem controle: conta no custo, mas não baixa nem trava */
    s.qty = Math.max(0, round6(s.qty - l.qty * r.qty));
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

const DELIV_KEYS = ['acerto', 'kind', 'cli', 'fee', 'dst', 'courier', 'num', 'track', 'via'];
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
    const cv = ((getDoc('cfg', 'main') || {}).cfg || {}).couvert;
    if (ex && (redirected || stale || raw.couv === undefined)) { if (ex.couv) out.couv = ex.couv; }
    else if (raw.couv && !(ex && ex.kind) && table !== 'Balcão') { const n = Math.min(500, Math.max(0, Math.floor(num(raw.couv.n)))), v = ex && ex.couv ? num(ex.couv.v) : cv && cv.on ? num(cv.v) : 0; if (n && v > 0) out.couv = { n, v }; }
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
    sentNow.forEach(l => deductLine(l, menu, side, out));
    enqueueComanda(out, sentNow, user.name, 'Pedido lançado por ' + user.name);
    if (out.bill && !(ex && ex.bill)) enqueueConta(out, 'conta');
  }
  out._rev = (ex ? ex._rev || 0 : 0) + 1;
  putRaw('orders', id, out);
  changes.push({ col: 'orders', id, data: out });
  flushStock(side, changes);
  return { doc: out, merged };
}

/* linhas da ficha: qty é o que sai do estoque (já com a perda); ap é o quanto se aproveita depois de limpar */
const cleanRec = (l, max) => (Array.isArray(l) ? l : []).slice(0, max || 40).map(r => {
  const o = { stock: str(r && r.stock, 60), qty: round6(num(r && r.qty)) }, ap = round4(num(r && r.ap));
  if (ap > 0 && ap < 1) o.ap = Math.max(0.01, ap);
  return o;
}).filter(r => r.stock && r.qty > 0 && r.qty < 1e6 && getDoc('stock', r.stock));
const cleanPrep = p => { const x = p && typeof p === 'object' ? p : {}; return { tempo: str(x.tempo, 40).trim(), modo: str(x.modo, 4000).trim(), mont: str(x.mont, 1000).trim() }; };
/* a receita base não pode usar a si mesma, nem por dentro de outra */
function usaBase(itens, alvo, n) {
  return (n || 0) > 6 || itens.some(r => r.stock === alvo || (bases().has(r.stock) && usaBase(bases().get(r.stock).base.itens, alvo, (n || 0) + 1)));
}

function putGeneric(user, col, id, raw, changes) {
  const ex = getDoc(col, id);
  if (col === 'stock') {
    /* a quantidade só muda por entrada/ajuste e pelas vendas; edição de nome, unidade e mínimo é livre */
    const s = {
      id, name: str(raw.name, 80).trim(), unit: str(raw.unit, 12).trim() || 'un',
      qty: ex ? ex.qty : Math.max(0, num(raw.qty)), min: Math.max(0, num(raw.min)), cost: Math.max(0, round4(num(raw.cost))),
    };
    if (raw.livre === undefined ? ex && ex.livre : raw.livre) s.livre = true;   /* ingrediente sem controle de quantidade */
    if (ex && ex.last) s.last = ex.last;                 /* preço da última compra */
    if (!s.name) throw bad('nome obrigatorio');
    if (raw.base && typeof raw.base === 'object') {
      const rend = round6(num(raw.base.rend)), itens = cleanRec(raw.base.itens);
      if (!(rend > 0)) throw bad('Informe quanto a receita rende.');
      if (!itens.length) throw bad('Coloque os ingredientes da receita.');
      if (usaBase(itens, id)) throw bad('Uma receita base não pode usar a si mesma.');
      s.base = { rend, itens, ...cleanPrep(raw.base) };
    } else if (ex && ex.base) s.base = ex.base;
    if (s.base) { s.livre = true; s.qty = 0; s.min = 0; s.cost = 0; delete s.last; }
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
    d.cfg.cmvAlvo = Math.min(95, Math.max(5, round2(num(d.cfg.cmvAlvo, 30)) || 30));
    { const cv = d.cfg.couvert && typeof d.cfg.couvert === 'object' ? d.cfg.couvert : {}, v = Math.min(1000, Math.max(0, round2(num(cv.v)))); d.cfg.couvert = { on: !!cv.on && v > 0, v }; }
    if (ex && ex.cfg && ex.cfg.tipoNegocio) d.cfg.tipoNegocio = ex.cfg.tipoNegocio;
    if (ex && ex.cfg && ex.cfg.fiscal) d.cfg.fiscal = ex.cfg.fiscal; else delete d.cfg.fiscal;   /* só a rota /api/fiscal/config altera */
    d = { cfg: d.cfg, tables: d.tables };
    audit(user, 'ajustes', 'Ajustes do restaurante/parceiros alterados');
  } else if (col === 'menu') {
    const price = num(raw.price, NaN);
    if (!str(raw.name).trim() || !Number.isFinite(price) || price < 0) throw bad('item invalido');
    /* sem a lista (itens antigos têm um insumo só), mantém a ficha que já existe */
    const recipe = cleanRec(Array.isArray(raw.recipe) ? raw.recipe : fichaOf(raw.stock !== undefined ? raw : ex));
    d = { id, cat: str(raw.cat, 40).trim() || 'Outros', name: str(raw.name, 80).trim(), price: round2(price), recipe, fiscal: cleanItemFiscal(raw.fiscal), stock: recipe.length ? recipe[0].stock : '', use: recipe.length ? recipe[0].qty : 1, peso: raw.peso === undefined ? !!(ex && ex.peso) : !!raw.peso, tamanhos: raw.tamanhos === undefined ? (ex && ex.tamanhos) || [] : cleanTamanhos(raw.tamanhos), meio: raw.meio === undefined ? !!(ex && ex.meio) : !!raw.meio, extras: raw.extras === undefined ? (ex && ex.extras) || [] : cleanExtras(raw.extras), sem: raw.sem === undefined ? (ex && ex.sem) || [] : cleanSem(raw.sem), off: !!raw.off, setor: raw.setor === undefined ? (ex && ex.setor !== undefined ? ex.setor : 'cozinha') : (['cozinha', 'bar'].includes(raw.setor) ? raw.setor : '') };
    d.rend = Math.min(1000, Math.max(0.001, round3(num(raw.rend === undefined ? ex && ex.rend : raw.rend, 1)) || 1));   /* quantas porções a receita digitada rende */
    d.emb = raw.emb === undefined ? (ex && ex.emb) || [] : cleanRec(raw.emb, 20);
    d.prep = raw.prep === undefined ? (ex && ex.prep) || cleanPrep() : cleanPrep(raw.prep);
    const combo = raw.combo === undefined ? (ex && ex.combo) || [] : cleanCombo(raw.combo, id);
    if (Array.isArray(raw.combo) && raw.combo.length && !combo.length) throw bad('Escolha os itens do combo.');
    if (combo.length) { Object.assign(d, { combo, recipe: [], stock: '', use: 1, tamanhos: [], meio: false, peso: false }); d.price = round2(price); }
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
    d.deb = ex ? num(ex.deb) : 0;                        /* a dívida só muda por venda, recebimento e estorno */
    d.lim = user.role === 'gerente' && raw.lim !== undefined ? Math.min(1e6, Math.max(0, round2(num(raw.lim)))) : ex ? num(ex.lim) : 0;
    if (d.lim !== (ex ? num(ex.lim) : 0)) audit(user, 'limite de fiado', name + ' · ' + reais(d.lim));
  } else if (col === 'reservas') {
    const date = str(raw.date, 10), time = str(raw.time, 5), name = str(raw.name, 60).trim();
    if (!name) throw bad('Informe o nome de quem reservou.');
    if (!dateOk(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw bad('Informe a data e a hora da reserva.');
    const table = str(raw.table, 60);
    d = { id, name, phone: str(raw.phone, 24).trim(), date, time, people: Math.min(200, Math.max(1, Math.floor(num(raw.people, 2)))), table: table && tablesOf().includes(table) ? table : '', note: str(raw.note, 120).trim(), status: ['aguardando', 'chegou', 'cancelada', 'faltou'].includes(raw.status) ? raw.status : 'aguardando', by: ex ? ex.by : user.name };
    if (!ex) audit(user, 'reserva', name + ' · ' + isoToBr(date) + ' ' + time + ' · ' + d.people + ' pessoa(s)');
  } else if (col === 'suppliers') {
    const name = str(raw.name, 80).trim(), doc = str(raw.doc, 24).replace(/\D/g, '');
    if (!name) throw bad('Informe o nome do fornecedor.');
    if (doc && !(doc.length === 14 ? pix.validCnpj(doc) : pix.validCpf(doc))) throw bad('CNPJ ou CPF inválido. Confira os números ou deixe em branco.');
    if (doc && [...colMap('suppliers').values()].some(x => x.doc === doc && x.id !== id)) throw bad('Já existe um fornecedor com este CNPJ/CPF.');
    d = { id, name, doc, phone: str(raw.phone, 24).trim(), obs: str(raw.obs, 200).trim() };
    if (ex && ex.map) d.map = ex.map;                    /* qual insumo é cada produto dele: aprendido nas compras */
  } else if (col === 'expenses') {
    const v = round2(num(raw.v)), date = str(raw.date, 10);
    if (!(v > 0) || v > 1e7 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw bad('Informe um valor e uma data válidos.');
    const fim = /^\d{4}-(0[1-9]|1[0-2])$/.test(str(raw.fim, 7)) ? raw.fim : '';
    d = { id, date, cat: str(raw.cat, 30).trim() || 'Outros', desc: str(raw.desc, 80).trim(), v, rec: raw.rec === 'mensal' ? 'mensal' : 'unica', fim: raw.rec === 'mensal' ? fim : '' };
    /* pagamentos (pg) só mudam por /api/payables; cp = desde quando esta despesa aparece em Contas a pagar */
    if (ex && ex.pg) d.pg = ex.pg;
    d.cp = ex && ex.cp !== undefined ? ex.cp : d.rec === 'mensal' ? dayKey(Date.now()).slice(0, 8) + '01' : '';
    if (ex && ex.rec !== d.rec && d.pg) throw bad('Esta despesa já tem pagamento: crie outra em vez de mudar a repetição.');
    if (ex && d.pg && d.rec === 'unica' && round2((d.pg.u || []).reduce((a, p) => a + p.v - num(p.juros), 0)) > d.v + 0.004) throw bad('O valor não pode ficar menor do que já foi pago.');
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
/* ---- fiado: o que o cliente deve fica no cadastro (deb) e cada movimento na lista "fiados" ---- */
function fiadoMov(cu, x, changes) {
  putRaw('fiados', x.id, { ...x, cust: cu.id });
  cu.deb = round2(num(cu.deb) + (x.type === 'compra' ? x.v : -x.v)); cu._rev = (cu._rev || 0) + 1;
  putRaw('customers', cu.id, cu); changes.push({ col: 'customers', id: cu.id, data: cu });
}
const reais = v => 'R$ ' + num(v).toFixed(2).replace('.', ',');
function fiadoCompra(user, o, entry, changes) {
  const cu = o.cust ? getDoc('customers', o.cust) : null;
  if (!cu) throw bad('Para vender fiado, escolha o cliente na comanda.');
  if (!(entry.amount > 0)) throw bad('Não há valor para deixar no fiado.');
  if (!(num(cu.lim) > 0)) throw bad(cu.name + ' não tem fiado liberado. O gerente define o limite em Clientes.');
  const livre = round2(num(cu.lim) - num(cu.deb));
  if (entry.amount > livre + 0.004) throw bad('Passa do limite de ' + cu.name + ': deve ' + reais(cu.deb) + ' de ' + reais(cu.lim) + '. Livre: ' + reais(Math.max(0, livre)) + '.');
  entry.cust = cu.id; entry.fid = uid(); entry.who = cu.name.slice(0, 30);
  fiadoMov(cu, { id: entry.fid, type: 'compra', v: entry.amount, at: entry.at, by: user.name, order: o.id, table: o.table }, changes);
}
/* estorno de um pagamento no fiado: a dívida sai do cliente */
function fiadoEstorno(p, changes) {
  if (!p.fid || !getDoc('fiados', p.fid)) return;
  qDelDoc.run('fiados', p.fid);
  const cu = getDoc('customers', p.cust); if (!cu) return;
  cu.deb = round2(num(cu.deb) - num(p.amount)); cu._rev = (cu._rev || 0) + 1; putRaw('customers', cu.id, cu); changes.push({ col: 'customers', id: cu.id, data: cu });
}
function payOrder(user, id, body, changes) {
  const o = getDoc('orders', id);
  mustBeOpen(o, id);
  if (o.status === 'pago') return { conflict: true, doc: o };
  if (!o.lines.length) throw bad('comanda vazia');
  const partial = !!body.partial;
  const menu = menuMap(), side = new Map(), now = Date.now(), stockM = colMap('stock');
  const unsent = [];
  o.lines.forEach(l => { if (!l.sent) { l.sent = true; l.st = 'novo'; l.sentAt = now; deductLine(l, menu, side, o); unsent.push(l); } });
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
    if (method === 'Fiado') fiadoCompra(user, o, entry, changes);
    if (method === 'Dinheiro' && recv) entry.recv = recv;
    if (partial && body.who && !entry.fid) entry.who = str(body.who, 30).trim();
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
    status: 'pago', bill: false, paidAt: now, method: pays.length === 1 ? pays[0].method : 'Misto', pays, sub: c.sub, taxaV: c.taxa, desc: c.desc, fee: c.fee, couvV: c.couv, total: c.total,
    recv: pays.length === 1 ? num(pays[0].recv) : 0,
    comBase, comRate: rate, com: o.buggy ? Math.round(comBase * rate) / 100 : 0, payBy: user.name,
    cmv: round2(o.lines.reduce((a, l) => a + l.qty * recCost(lineRecipe(l, menu, o), stockM), 0)),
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
  docsSince('senhas', Date.now() - 26 * 3600 * 1000).forEach(s => { if (dayKey(s.at) === k && s.n > n) n = s.n; });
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
  return { on: !!raw.on, retirada: raw.retirada !== false, minimo: Math.max(0, round2(num(raw.minimo))), tempo: str(raw.tempo, 30).trim(), whatsapp: wa, bairros, entregadores, ganho: { tipo: raw.ganho && ['taxa', 'fixo'].includes(raw.ganho.tipo) ? raw.ganho.tipo : 'nao', v: Math.max(0, round2(num(raw.ganho && raw.ganho.v))) } };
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
  /* combo: cada parte sai no papel do setor dela (o lanche na cozinha, a bebida no bar) */
  const parts = [].concat(...lines.map(l => isCombo(menu.get(l.item)) && l.mods && l.mods.cb ? l.mods.cb.map(c => ({ ...l, item: c.i, name: c.n + ' (' + l.name + ')', qty: l.qty * c.q, mods: l.mods.obs ? { obs: l.mods.obs } : undefined })) : [l]));
  for (const l of parts) {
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
    ? { sub: order.sub, taxa: taxaOf(order), desc: order.desc || 0, fee: order.fee || 0, couv: order.couvV || 0, total: order.total }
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

const cleanIp = ip => String(ip || '').replace(/^::ffff:/, '');
const isLoop = ip => ip === '::1' || ip.startsWith('127.');
/* o pedido saiu do próprio computador do restaurante? (olha a conexão, não o cabeçalho, que pode ser forjado) */
function fromThisPc(req) {
  const ip = cleanIp(req.socket.remoteAddress);
  return isLoop(ip) || Object.values(os.networkInterfaces()).some(l => l.some(i => i.address === ip));
}
const viaProxy = req => TRUST_PROXY === '1' || (TRUST_PROXY !== '0' && (PRODUCTION || isLoop(cleanIp(req.socket.remoteAddress))));
const clientIp = req => {
  if (viaProxy(req)) { const x = req.headers['x-forwarded-for']; if (x) return String(x).split(',')[0].trim(); }
  return req.socket.remoteAddress || '';
};
const isHttps = req => !!req.socket.encrypted || (viaProxy(req) && req.headers['x-forwarded-proto'] === 'https');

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
  if (u.role === 'gerente' && pass === 'admin123' && !PRODUCTION && !fromThisPc(req)) {
    audit({ name: u.name, role: u.role }, 'login recusado', 'senha de fábrica em outro aparelho · ' + ip);
    throw new HttpError(403, 'Primeiro acesso: entre no computador onde o sistema está instalado e crie a sua senha. Depois use a senha nova neste aparelho.');
  }
  loginLimiter.reset(kU);
  if (strongRole(u.role) && !u.must && isWeak(pass, u.login)) { qUserMust.run(1, 0, u.id); u.must = 1; }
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
  if (!user.must && !checkPw(oldP, user.hash)) throw new HttpError(403, 'Senha atual incorreta.');
  checkStrength(neu, user.role, user.login);
  if (user.must && checkPw(neu, user.hash)) throw bad('Escolha uma senha diferente da atual.');
  const tv = user.tv + 1;
  qUserUpd.run(user.name, user.role, 1, hashPw(neu), tv, user.id);
  qUserMust.run(0, 0, user.id);
  audit(user, 'senha trocada', '');
  const nu = qUserById.get(user.id);
  kickUser(user.id);
  return new Reply(200, { ok: true }, { 'Set-Cookie': 'pdv_session=' + encodeURIComponent(signSession(nu)) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + SESSION_HOURS * 3600 + (isHttps(req) ? '; Secure' : '') });
});

/* ---- dados ---- */
route('GET', '/api/all', true, ({ user }) => {
  const out = {}; COLS.forEach(c => { if (can(READ, user.role, c)) out[c] = {}; });
  const now = Date.now(), put = (col, rows) => { if (out[col]) rows.forEach(r => { out[col][r.id] = JSON.parse(r.data); }); };
  /* gerente e caixa recebem o mês atual (no mínimo 9 dias); garçom e cozinha, só o movimento recente. Meses antigos: /api/orders/month */
  const [y, m] = monthOf(now).split('-').map(Number);
  const hist = user.role === 'gerente' || user.role === 'caixa' ? Math.min(Date.UTC(y, m - 1, 1) - DAY, now - 9 * DAY) : now - 1.5 * DAY;
  const how = {
    orders: () => [...qSince.all('orders', hist), ...openOrders().map(o => ({ id: o.id, data: JSON.stringify(o) }))],
    cash: () => qSince.all('cash', hist), senhas: () => qSince.all('senhas', now - 3 * DAY), fichas: () => qSince.all('fichas', now - 3 * DAY),
    losses: () => qLatest.all('losses', 200), inv: () => qLatest.all('inv', 20), closings: () => qLatest.all('closings', 60),
    reservas: () => qReservas.all(dayKey(now - 90 * DAY)),
  };
  Object.keys(out).forEach(c => put(c, how[c] ? how[c]() : qColDocs.all(c)));
  return out;
});
/* contas pagas de um mês que não está mais no aparelho (extrato de parceiros) */
route('GET', '/api/orders/month', ['gerente', 'caixa'], ({ query }) => {
  const ym = query.get('m');
  if (!ymOk(ym)) throw bad('Mês inválido.');
  return { orders: paidInMonth(ym) };
});
route('GET', '/api/customers/stats', ['gerente', 'caixa'], () => {
  const out = {};
  qCustStats.all().forEach(r => { out[r.cust] = { n: r.n, total: round2(r.total || 0), last: r.last || 0 }; });
  return { stats: out };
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
  if (col === 'customers' && Math.abs(num(ex.deb)) > 0.004) throw bad(ex.name + ' tem ' + reais(ex.deb) + ' no fiado. Acerte antes de excluir.');
  tx(() => qDelDoc.run(col, id))(); basesC = null;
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
  const last = parseRows(qLatest.all('closings', 5)).sort((a, b) => b.at - a.at)[0] || null, now = Date.now();
  const since = last ? last.at : now - 26 * 3600 * 1000;
  const inShift = t => last ? t > last.at : t > now - 26 * 3600 * 1000 && dayKey(t) === dayKey(now);
  let vendas = 0, est = 0, sup = 0, san = 0; const porForma = {};
  /* o dinheiro conta no turno em que entrou (ou saiu), mesmo que a conta feche em outro turno */
  const add = (p, v) => { porForma[p.method] = round2((porForma[p.method] || 0) + v); };
  docsSince('orders', since).forEach(o => payMoves(o).forEach(m => {
    if (!m.t || !inShift(m.t)) return;
    if (m.out) { add(m.p, -num(m.p.amount)); if (m.p.method === 'Dinheiro') est += num(m.p.amount); }
    else { add(m.p, num(m.p.amount)); if (m.p.method === 'Dinheiro') vendas += num(m.p.amount); }
  }));
  docsSince('cash', since).forEach(c => { if (inShift(c.at)) { if (c.type === 'sangria') san += num(c.v); else sup += num(c.v); } });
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
  const [y, m] = ym.split('-').map(Number), ini = Date.UTC(y, m - 1, 1) - DAY;
  cancSince(ini).forEach(o => (o.canc || []).forEach(c => { if (!c.back && c.cost && monthOf(c.at) === ym) add('Itens cancelados', num(c.cost)); }));
  docsSince('losses', ini).forEach(l => { if (monthOf(l.at) === ym) add(l.motivo || 'Outro', num(l.cost)); });
  return { total: round2(total), porMotivo };
}
const ini0 = ym => { const [y, m] = ym.split('-').map(Number); return Date.UTC(y, m - 1, 1) - DAY; };
const cortesiaOf = o => (o.lines || []).reduce((a, l) => a + (l.cort ? num(l.cort.de) * l.qty : 0), 0);
function dre(ym, incluirTaxa) {
  const r = { mes: ym, pedidos: 0, bruto: 0, desc: 0, entrega: 0, couvert: 0, cortesias: 0, taxa: 0, receita: 0, cmv: 0, com: 0, comG: 0, perdas: 0, perdasPor: {}, despesas: {}, despTotal: 0, lucro: 0, margem: 0, ticket: 0, incluirTaxa: !!incluirTaxa };
  paidInMonth(ym).forEach(o => {
    r.pedidos++; r.bruto += num(o.sub); r.desc += num(o.desc); r.entrega += num(o.fee); r.taxa += num(o.taxaV); r.couvert += num(o.couvV); r.cortesias += cortesiaOf(o); r.cmv += num(o.cmv); r.com += num(o.com); r.comG += num(o.comG);
  });
  r.receita = r.bruto - r.desc + r.entrega + r.couvert + (incluirTaxa ? r.taxa : 0);
  const pd = perdasDoMes(ym); r.perdas = pd.total; r.perdasPor = pd.porMotivo;
  colMap('expenses').forEach(e => { if (expenseIn(e, ym)) { r.despesas[e.cat] = round2((r.despesas[e.cat] || 0) + e.v); r.despTotal += e.v; } });
  const extra = (k, v) => { if (v > 0) { r.despesas[k] = round2((r.despesas[k] || 0) + v); r.despTotal += v; } };
  extra(FORA_CAT, comprasFora(ym + '-01', ym + '-31').reduce((a, p) => a + p.fora, 0)); extra('Juros e multas', juros(ym));
  extra('Entregadores', docsSince('acertos', ini0(ym)).reduce((a, x) => a + (monthOf(x.at) === ym ? num(x.ganho) : 0), 0));
  r.lucro = r.receita - r.cmv - r.com - r.comG - r.perdas - r.despTotal;
  r.margem = r.receita > 0 ? Math.round(r.lucro / r.receita * 1000) / 10 : 0;
  r.ticket = r.pedidos ? (r.bruto - r.desc + r.entrega + r.couvert + r.taxa) / r.pedidos : 0;
  ['bruto', 'desc', 'entrega', 'couvert', 'cortesias', 'taxa', 'receita', 'cmv', 'com', 'comG', 'perdas', 'despTotal', 'lucro', 'ticket'].forEach(k => { r[k] = round2(r[k]); });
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
  const ini = Date.parse(from) - DAY;
  const paid = kind !== 'vendas' && kind !== 'itens' ? [] : paidBetween(ini, Date.parse(to) + 2 * DAY).filter(o => inRange(o.paidAt)).sort((a, b) => a.paidAt - b.paidAt);
  if (kind === 'vendas') {
    return csvBody(['Data', 'Hora', 'Mesa/Origem', 'Subtotal', 'Desconto', 'Taxa de serviço', 'Entrega', 'Couvert', 'Total', ...METHODS, 'Custo (CMV)', 'Comissão parceiro', 'Caixa', 'NFC-e', 'NFC-e número', 'NFC-e chave'],
      paid.map(o => {
        const by = {}; paysOf(o).forEach(p => { by[p.method] = (by[p.method] || 0) + num(p.amount); });
        return [brDate(o.paidAt), brTime(o.paidAt), o.table, csvNum(o.sub), csvNum(o.desc), csvNum(o.taxaV), csvNum(o.fee), csvNum(o.couvV), csvNum(o.total), ...METHODS.map(m => csvNum(by[m] || 0)), csvNum(o.cmv), csvNum(o.com), o.payBy || '', o.nfce ? o.nfce.status : '', o.nfce && o.nfce.numero || '', o.nfce && o.nfce.chave || ''];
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
    docsSince('acertos', Date.parse(from) - DAY).forEach(a => { const k = dayKey(a.at); if (a.ganho > 0 && k >= from && k <= to) rows.push([k, isoToBr(k), 'Entregadores', a.courier + ' · ' + a.n + ' entrega(s)', csvNum(a.ganho), 'Acerto']); });
    comprasFora(from, to).forEach(p => rows.push([p.recebidaDia, isoToBr(p.recebidaDia), FORA_CAT, p.supName + (p.nf ? ' · nota ' + p.nf : ''), csvNum(p.fora), 'Compra']));
    rows.sort((a, b) => a[0] < b[0] ? -1 : 1);
    return csvBody(['Data', 'Data', 'Categoria', 'Descrição', 'Valor', 'Recorrência'].slice(1), rows.map(r => r.slice(1)));
  }
  if (kind === 'perdas') {
    const rows = [];
    docsSince('losses', ini).forEach(l => { if (inRange(l.at)) rows.push([l.at, brDate(l.at), l.name, csvQty(l.qty) + ' ' + (l.unit || ''), csvNum(l.cost), l.motivo + (l.note ? ' · ' + l.note : ''), l.by || '']); });
    cancSince(ini).forEach(o => (o.canc || []).forEach(c => { if (!c.back && c.cost && inRange(c.at)) rows.push([c.at, brDate(c.at), c.name, csvQty(c.qty) + (c.un === 'kg' ? ' kg' : ' un'), csvNum(c.cost), 'Item cancelado · ' + c.motivo, c.by || '']); }));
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

/* ===================== fornecedores, compras e contas a pagar ===================== */
/* despesas que já existiam antes da 4.4 não têm registro de pagamento: não aparecem como atrasadas */
(() => { const hoje = dayKey(Date.now()); colMap('expenses').forEach((e, id) => { if (e.cp === undefined) { e.cp = hoje; putRaw('expenses', id, e); } }); })();
const PAY_HOW = ['Pix', 'Dinheiro do caixa', 'Dinheiro (fora do caixa)', 'Boleto', 'Transferência', 'Cartão'];
const pagoDe = pg => round2((pg || []).reduce((a, p) => a + num(p.v) - num(p.juros), 0));
/* uma conta = uma parcela de compra, ou uma despesa em um mês */
function contaRow(kind, id, key, x, due, pg, hoje) {
  const pago = pagoDe(pg), quit = (pg || []).some(p => p.quit), saldo = quit ? 0 : Math.max(0, round2(x.v - pago));
  return { kind, id, key, desc: x.desc || '', cat: x.cat || '', sup: x.sup || '', supName: x.supName || '', nf: x.nf || '', purchase: x.purchase || '', rec: x.rec === 'mensal', due, v: x.v, pago, saldo, pays: pg || [], st: saldo <= 0.004 ? 'paga' : due < hoje ? 'atrasada' : due === hoje ? 'hoje' : 'aberta' };
}
function contas(ate) {
  const hoje = dayKey(Date.now()), out = [], fimMes = ate.slice(0, 7);
  colMap('expenses').forEach((e, id) => {
    const add = ym => {
      const key = e.rec === 'mensal' ? ym : 'u', due = expenseDate(e, ym), pg = e.pg && e.pg[key];
      if (due > ate && !pg) return;
      if (e.cp && due < e.cp && !pg) return;
      out.push(contaRow('exp', id, key, e, due, pg, hoje));
    };
    if (e.rec !== 'mensal') return add(e.date.slice(0, 7));
    const ini = [e.date.slice(0, 7), (e.cp || '').slice(0, 7), ...(e.pg ? Object.keys(e.pg) : [])], a = e.pg ? ini.filter(Boolean).sort()[0] : ini[0] > ini[1] ? ini[0] : ini[1];
    for (let m = a, n = 0; m <= fimMes && n < 240; m = addMonths(m, 1), n++) if (expenseIn(e, m)) add(m);
  });
  colMap('bills').forEach((b, id) => { if (b.due <= ate || (b.pg && b.pg.length)) out.push(contaRow('bill', id, '', b, b.due, b.pg, hoje)); });
  return out;
}
const juros = (ym) => { let v = 0; const add = pg => (pg || []).forEach(p => { if (p.juros && p.date.slice(0, 7) === ym) v += p.juros; }); colMap('bills').forEach(b => add(b.pg)); colMap('expenses').forEach(e => Object.values(e.pg || {}).forEach(add)); return round2(v); };
route('GET', '/api/payables', ['gerente'], ({ query }) => {
  const hoje = dayKey(Date.now()), dias = [7, 30, 90, 365].includes(+query.get('dias')) ? +query.get('dias') : 30, all = contas(keyAdd(hoje, Math.max(dias, 31)));
  const soma = l => ({ n: l.length, v: round2(l.reduce((a, x) => a + x.saldo, 0)) }), sem = keyAdd(hoje, 7), mes = hoje.slice(0, 7);
  const resumo = { atrasadas: soma(all.filter(x => x.st === 'atrasada')), hoje: soma(all.filter(x => x.st === 'hoje')), semana: soma(all.filter(x => x.st === 'aberta' && x.due <= sem)), pagoMes: round2(all.reduce((a, x) => a + x.pays.reduce((b, p) => b + (p.date.slice(0, 7) === mes ? num(p.v) : 0), 0), 0)) };
  if (query.get('only') === 'resumo') return { resumo };
  const q = str(query.get('q') || '', 60).trim().toLowerCase(), ok = x => !q || [x.desc, x.cat, x.supName, x.nf].some(t => String(t).toLowerCase().includes(q));
  const lim = keyAdd(hoje, dias), abertas = all.filter(x => x.st !== 'paga' && x.due <= lim && ok(x)).sort((a, b) => a.due < b.due ? -1 : a.due > b.due ? 1 : 0);
  const pagas = [];
  if (query.get('view') === 'pagas') all.filter(ok).forEach(x => x.pays.forEach((p, i) => pagas.push({ ...x, pays: undefined, i, p, ultimo: i === x.pays.length - 1 })));
  pagas.sort((a, b) => a.p.date === b.p.date ? b.p.at - a.p.at : a.p.date < b.p.date ? 1 : -1);
  return { resumo, dias, abertas, totalAberto: soma(abertas), pagas: pagas.slice(0, 200) };
});
/* registra o pagamento na conta; dinheiro do caixa também vira sangria, para a gaveta bater */
function novoPag(user, body, saldo, titulo, changes) {
  const v = round2(num(body.v, NaN)), how = PAY_HOW.includes(body.how) ? body.how : '', hoje = dayKey(Date.now());
  const date = how === 'Dinheiro do caixa' ? hoje : body.date || hoje;
  if (!(v > 0)) throw bad('Informe o valor pago.');
  if (!how) throw bad('Escolha como foi pago.');
  if (!dateOk(date) || date > hoje) throw bad('A data do pagamento não pode ser depois de hoje.');
  const j = v > saldo + 0.004 ? round2(v - saldo) : 0;
  if (j && !body.juros) throw bad('O valor passa do que falta pagar (R$ ' + saldo.toFixed(2).replace('.', ',') + '). Se houve juros ou multa, marque a opção.');
  const p = { id: uid(), at: Date.now(), date, v, how, by: user.name };
  if (j) p.juros = j;
  if (body.quit && v < saldo - 0.004) p.quit = round2(saldo - v);
  if (how === 'Dinheiro do caixa') { const c = { id: uid(), type: 'sangria', v, note: ('Pagamento: ' + titulo).slice(0, 120), at: Date.now(), _rev: 1 }; putRaw('cash', c.id, c); changes.push({ col: 'cash', id: c.id, data: c }); }
  audit(user, 'pagou conta', titulo + ' · R$ ' + v.toFixed(2) + ' · ' + how + (j ? ' · juros R$ ' + j.toFixed(2) : '') + (p.quit ? ' · desconto R$ ' + p.quit.toFixed(2) : ''));
  return p;
}
function contaDocDe(body) {
  const kind = body && body.kind === 'bill' ? 'bill' : 'exp', col = kind === 'bill' ? 'bills' : 'expenses', id = str(body && body.id, 200), d = ID_RE.test(id) ? getDoc(col, id) : null;
  if (!d) throw new HttpError(404, 'Conta não encontrada.');
  let key = '';
  if (kind === 'exp') { key = d.rec === 'mensal' ? str(body.key, 7) : 'u'; if (d.rec === 'mensal' && (!ymOk(key) || !expenseIn(d, key))) throw bad('Mês inválido para esta despesa.'); }
  const pg = kind === 'bill' ? d.pg || [] : (d.pg && d.pg[key]) || [];
  const titulo = (d.supName ? d.supName + (d.nf ? ' · nota ' + d.nf : '') : d.cat + (d.desc ? ' · ' + d.desc : '')) + (key && key !== 'u' ? ' · ' + key.slice(5) + '/' + key.slice(0, 4) : '');
  return { col, id, d, key, pg, titulo, row: contaRow(kind, id, key, d, kind === 'bill' ? d.due : expenseDate(d, key === 'u' ? d.date.slice(0, 7) : key), pg, dayKey(Date.now())),
    save(list, changes) { if (kind === 'bill') d.pg = list; else { d.pg = { ...(d.pg || {}) }; if (list.length) d.pg[key] = list; else delete d.pg[key]; if (!Object.keys(d.pg).length) delete d.pg; } d._rev = (d._rev || 0) + 1; putRaw(col, id, d); changes.push({ col, id, data: d }); } };
}
/* só devolve e avisa sobre coleções que a tela acompanha */
const visible = changes => changes.filter(c => COLS.includes(c.col));
function doOnce(body, fn) {
  const changes = []; let extra = {};
  const out = tx(() => once(body && body.opid, () => { extra = fn(changes) || {}; return { docs: docsOf(visible(changes)) }; }))();
  if (!out.dup) broadcastChanges(visible(changes), str(body && body.by, 40));
  return { ok: true, docs: out.docs, dup: !!out.dup, ...extra };
}
route('POST', '/api/payables/pay', ['gerente'], ({ body, user }) => doOnce(body, changes => {
  const c = contaDocDe(body);
  if (c.row.saldo <= 0.004) throw bad('Esta conta já está paga.');
  c.save([...c.pg, novoPag(user, body, c.row.saldo, c.titulo, changes)], changes);
}));
route('POST', '/api/payables/undo', ['gerente'], ({ body, user }) => doOnce(body, changes => {
  const c = contaDocDe(body), p = c.pg[c.pg.length - 1];
  if (!p || p.id !== body.pay) throw bad('Este pagamento já foi desfeito ou não é o último desta conta.');
  if (p.how === 'Dinheiro do caixa') { const m = { id: uid(), type: 'suprimento', v: p.v, note: ('Desfeito: ' + c.titulo).slice(0, 120), at: Date.now(), _rev: 1 }; putRaw('cash', m.id, m); changes.push({ col: 'cash', id: m.id, data: m }); }
  c.save(c.pg.slice(0, -1), changes);
  audit(user, 'desfez pagamento', c.titulo + ' · R$ ' + p.v.toFixed(2));
}));

/* ---- compras ---- */
const normTxt = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const mapKey = it => (it.code ? 'c:' + it.code : 'n:' + normTxt(it.name)).slice(0, 100);
function cleanItens(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, 500).filter(x => x && typeof x === 'object').map(x => {
    const q = Math.max(0, round4(num(x.q))), dest = x.stock === 'novo' || x.stock === '-' ? x.stock : (ID_RE.test(str(x.stock, 60)) && getDoc('stock', x.stock) ? x.stock : '');
    const it = { id: ID_RE.test(str(x.id, 40)) ? x.id : uid(), code: str(x.code, 60), name: str(x.name, 120).trim(), un: str(x.un, 12).trim(), q, v: Math.max(0, round2(num(x.v))), stock: dest, f: Math.max(0, round4(num(x.f))), recv: x.recv === undefined || x.recv === '' || x.recv === null ? q : Math.max(0, round4(num(x.recv))) };
    if (dest === 'novo') { it.novoNome = str(x.novoNome, 80).trim(); it.novoUn = str(x.novoUn, 12).trim(); }
    if (x.sug) it.sug = true;
    return it;
  });
}
/* total da compra e custo de cada item, já com frete e desconto repartidos */
function calcCompra(p) {
  const soma = round2(p.itens.reduce((a, i) => a + i.v, 0)), total = round2(Math.max(0, soma + num(p.frete) - num(p.desc)));
  return { soma, total, custos: nfe.ratear(total, p.itens.map(i => i.v)) };
}
function cleanCompra(raw, ex) {
  const sup = ID_RE.test(str(raw.sup, 60)) ? getDoc('suppliers', raw.sup) : null, xml = !!(ex && ex.origem === 'xml');
  const p = {
    id: ex.id, status: 'conferencia', origem: ex.origem || 'manual', chave: ex.chave || '', at: ex.at || Date.now(), by: ex.by, avisos: ex.avisos || [],
    sup: sup ? sup.id : '', supName: sup ? sup.name : '', nf: str(raw.nf, 20).trim(), date: dateOk(raw.date) ? raw.date : dayKey(Date.now()),
    itens: cleanItens(raw.itens), frete: xml ? 0 : Math.max(0, round2(num(raw.frete))), desc: xml ? 0 : Math.max(0, round2(num(raw.desc))), note: str(raw.note, 200).trim(),
    parcelas: (Array.isArray(raw.parcelas) ? raw.parcelas : []).slice(0, 48).map(x => ({ venc: dateOk(x && x.venc) ? x.venc : '', v: Math.max(0, round2(num(x && x.v))) })),
    paga: !!raw.paga, how: PAY_HOW.includes(raw.how) ? raw.how : '',
  };
  /* na nota importada, produto, quantidade e valor são os da nota: só muda o destino e o que chegou */
  if (xml) { const de = new Map(ex.itens.map(i => [i.id, i])); p.itens = p.itens.filter(i => de.has(i.id)).map(i => { const o = de.get(i.id); return { ...i, code: o.code, name: o.name, un: o.un, q: o.q, v: o.v }; }); ex.itens.forEach(o => { if (!p.itens.some(i => i.id === o.id)) p.itens.push(o); }); }
  p.total = calcCompra(p).total;
  return p;
}
const comPreco = p => ({ ...p, custos: calcCompra(p).custos });
/* sugere o insumo: primeiro o que já foi usado com este fornecedor; depois, nome parecido (marcado para conferir) */
function sugerir(it, sup, stockM) {
  const known = sup && sup.map && sup.map[mapKey(it)];
  if (known && (known.stock === '-' || stockM.has(known.stock))) return { ...it, stock: known.stock, f: known.f };
  const words = new Set(normTxt(it.name).split(' '));
  let best = null, bn = 0;
  stockM.forEach((s, id) => { if (s.base) return; const w = normTxt(s.name).split(' ').filter(x => x.length > 2); if (w.length && w.every(x => words.has(x)) && w.length > bn) { best = [id, s]; bn = w.length; } });
  if (!best) return it;
  const same = normTxt(best[1].unit) === normTxt(it.un);
  return { ...it, stock: best[0], f: same ? 1 : 0, sug: true };
}
route('GET', '/api/purchases', ['gerente'], ({ query }) => {
  const st = query.get('st') === 'recebida' ? 'recebida' : 'conferencia', q = str(query.get('q') || '', 60).trim().toLowerCase();
  const all = [...colMap('purchases').values()], list = all.filter(p => p.status === st && (!q || p.supName.toLowerCase().includes(q) || p.nf.includes(q) || p.itens.some(i => i.name.toLowerCase().includes(q)))).sort((a, b) => a.date === b.date ? b.at - a.at : a.date < b.date ? 1 : -1);
  return { pendentes: all.filter(p => p.status === 'conferencia').length, n: list.length, rows: list.slice(0, 100).map(p => ({ id: p.id, date: p.date, supName: p.supName, nf: p.nf, origem: p.origem, itens: p.itens.length, total: p.total, status: p.status, falta: p.falta || 0 })) };
});
route('GET', '/api/purchases/:id', ['gerente'], ({ params }) => { const p = getDoc('purchases', params.id); if (!p) throw new HttpError(404, 'Compra não encontrada.'); return { purchase: comPreco(p) }; });
route('POST', '/api/purchases/xml', ['gerente'], ({ body, user }) => {
  let n; try { n = nfe.readNfe(body && body.xml); } catch (e) { throw bad(e.message); }
  const dup = [...colMap('purchases').values()].find(p => p.chave === n.chave);
  if (dup) throw new HttpError(409, dup.status === 'recebida' ? 'Esta nota já teve a entrada feita.' : 'Esta nota já foi importada e está esperando conferência.', { id: dup.id });
  return doOnce(body, changes => {
    let sup = n.fornecedor.doc ? [...colMap('suppliers').values()].find(s => s.doc === n.fornecedor.doc) : null, novo = false;
    if (!sup) { sup = { id: uid(), name: n.fornecedor.name || 'Fornecedor', doc: n.fornecedor.doc, phone: n.fornecedor.phone, obs: '', _rev: 1 }; putRaw('suppliers', sup.id, sup); changes.push({ col: 'suppliers', id: sup.id, data: sup }); novo = true; }
    const meu = (((getDoc('cfg', 'main') || {}).cfg || {}).fiscal || {}).cnpj, avisos = [...n.avisos], stockM = colMap('stock');
    if (meu && n.destDoc && n.destDoc !== meu) avisos.push('Esta nota foi emitida para outro CNPJ/CPF. Confira se a compra é deste restaurante.');
    if (!n.parcelas.length) avisos.push('A nota não informa vencimento: confira a data e se já foi paga.');
    else if (Math.abs(n.parcelas.reduce((a, p) => a + p.v, 0) - n.total) > 0.01) avisos.push('As parcelas da nota não somam o total: confira.');
    const p = { id: uid(), status: 'conferencia', origem: 'xml', chave: n.chave, at: Date.now(), by: user.name, avisos, sup: sup.id, supName: sup.name, nf: n.nf, date: dateOk(n.date) ? n.date : dayKey(Date.now()), frete: 0, desc: 0, note: '', paga: false, how: '',
      itens: cleanItens(n.itens.map(i => sugerir(i, sup, stockM))), parcelas: n.parcelas.length ? n.parcelas : [{ venc: dateOk(n.date) ? n.date : dayKey(Date.now()), v: n.total }], total: n.total };
    putRaw('purchases', p.id, p);
    audit(user, 'importou nota', sup.name + ' · nota ' + n.nf + ' · R$ ' + n.total.toFixed(2));
    return { purchase: comPreco(p), novoFornecedor: novo };
  });
});
route('POST', '/api/purchases', ['gerente'], ({ body, user }) => doOnce(body, () => {
  const raw = (body && body.purchase) || {}, id = ID_RE.test(str(raw.id, 60)) ? raw.id : uid(), ex = getDoc('purchases', id);
  if (ex && ex.status !== 'conferencia') throw bad('Esta compra já teve a entrada feita. Desfaça a entrada para alterar.');
  const p = cleanCompra(raw, ex || { id, by: user.name });
  putRaw('purchases', id, p);
  return { purchase: comPreco(p) };
}));
route('POST', '/api/purchases/:id/receive', ['gerente'], ({ params, body, user }) => doOnce(body, changes => {
  const ex = getDoc('purchases', params.id);
  if (ex && ex.status !== 'conferencia') throw bad('A entrada desta compra já foi feita.');
  if (!ID_RE.test(params.id)) throw bad('invalid');
  const p = cleanCompra((body && body.purchase) || ex || {}, ex || { id: params.id, by: user.name });
  if (!p.sup) throw bad('Escolha o fornecedor.');
  if (!p.itens.length) throw bad('Coloque pelo menos um item.');
  p.itens.forEach((i, n) => {
    const nome = i.name || 'Item ' + (n + 1);
    if (!i.name && i.stock !== 'novo' && i.stock !== '-') i.name = i.stock ? (getDoc('stock', i.stock) || {}).name || '' : '';
    if (!i.stock) throw bad(nome + ': escolha para qual insumo do estoque ele vai.');
    if (!(i.q > 0)) throw bad(nome + ': informe a quantidade.');
    if (i.stock === '-') { if (!i.name) throw bad('Escreva o nome do item ' + (n + 1) + '.'); return; }
    if (i.stock === 'novo' && (!i.novoNome || !i.novoUn)) throw bad(nome + ': informe o nome e a unidade do novo insumo.');
    if (!(i.f > 0)) throw bad(nome + ': informe quanto vem em cada ' + (i.un || 'unidade') + '.');
  });
  const { total, custos } = calcCompra(p);
  p.total = total;
  if (total > 0) {
    if (!p.parcelas.length || p.parcelas.some(x => !x.venc || !(x.v > 0))) throw bad('Informe o vencimento e o valor de cada parcela.');
    const sp = round2(p.parcelas.reduce((a, x) => a + x.v, 0));
    if (Math.abs(sp - total) > 0.004) throw bad('As parcelas somam R$ ' + sp.toFixed(2).replace('.', ',') + ' e a compra é de R$ ' + total.toFixed(2).replace('.', ',') + '. Ajuste os valores.');
    if (p.paga && !p.how) throw bad('Escolha como a compra foi paga.');
  } else p.parcelas = [];
  const sup = getDoc('suppliers', p.sup), map = { ...(sup.map || {}) }, efeito = [], criados = new Map();
  let fora = 0, falta = 0;
  p.itens.forEach((i, n) => {
    const custo = custos[n], parte = Math.min(1, i.recv / i.q);
    falta += custo * (1 - parte);
    if (i.stock === '-') { fora += custo * parte; map[mapKey(i)] = { stock: '-', f: 1 }; return; }
    let s;
    if (i.stock === 'novo') {
      const k = normTxt(i.novoNome), igual = criados.get(k) || [...colMap('stock').values()].find(x => normTxt(x.name) === k);
      s = igual ? getDoc('stock', igual.id) : { id: uid(), name: i.novoNome, unit: i.novoUn, qty: 0, min: 0, cost: 0 };
      if (igual && normTxt(s.unit) !== normTxt(i.novoUn)) throw bad('Já existe o insumo "' + s.name + '" em ' + s.unit + '. Escolha ele na lista.');
      if (s.base) throw bad('"' + s.name + '" é uma receita da casa. Use outro nome para o insumo comprado.');
      criados.set(k, s); i.stock = s.id; delete i.novoNome; delete i.novoUn;
    } else s = getDoc('stock', i.stock);
    const chega = round3(i.recv * i.f), add = s.livre ? 0 : chega, unit = custo / (i.q * i.f), antes = { cost: num(s.cost), last: s.last || 0 };
    if (s.livre) { if (chega > 0 && custo > 0) { s.cost = round4(unit); s.last = s.cost; } }
    else if (add > 0) {
      /* custo médio: mistura o que já tinha com o que chegou */
      if (custo > 0) { s.cost = round4(s.qty > 0 && num(s.cost) > 0 ? (s.qty * s.cost + add * unit) / (s.qty + add) : unit); s.last = round4(unit); }
      s.qty = round3(s.qty + add);
    }
    s._rev = (s._rev || 0) + 1; putRaw('stock', s.id, s); changes.push({ col: 'stock', id: s.id, data: s });
    efeito.push({ stock: s.id, add, antes, depois: num(s.cost) });
    delete i.sug; map[mapKey(i)] = { stock: s.id, f: i.f };
  });
  const ks = Object.keys(map); ks.slice(0, Math.max(0, ks.length - 2000)).forEach(k => delete map[k]);
  sup.map = map; sup._rev = (sup._rev || 0) + 1; putRaw('suppliers', sup.id, sup); changes.push({ col: 'suppliers', id: sup.id, data: sup });
  p.status = 'recebida'; p.recebidaEm = Date.now(); p.recebidaDia = dayKey(Date.now()); p.recebidaPor = user.name; p.efeito = efeito; p.fora = round2(fora); p.falta = round2(falta);
  p.bills = p.parcelas.map((x, n) => {
    const b = { id: uid(), purchase: p.id, sup: sup.id, supName: sup.name, nf: p.nf, cat: 'Compra', desc: 'Compra' + (p.nf ? ' · nota ' + p.nf : '') + (p.parcelas.length > 1 ? ' (' + (n + 1) + '/' + p.parcelas.length + ')' : ''), due: x.venc, v: x.v, at: Date.now(), _rev: 1 };
    if (p.paga) b.pg = [novoPag(user, { v: x.v, how: p.how }, x.v, sup.name + (p.nf ? ' · nota ' + p.nf : ''), changes)];
    putRaw('bills', b.id, b); return b.id;
  });
  putRaw('purchases', p.id, p);
  audit(user, 'entrada de compra', sup.name + (p.nf ? ' · nota ' + p.nf : '') + ' · ' + p.itens.length + ' item(ns) · R$ ' + total.toFixed(2) + (p.falta ? ' · faltou R$ ' + p.falta.toFixed(2) : ''));
  return { purchase: comPreco(p) };
}));
/* ---- fiado: extrato e recebimento ---- */
route('GET', '/api/fiado/:cust', ['gerente', 'caixa'], ({ params }) => {
  const cu = getDoc('customers', params.cust); if (!cu) throw new HttpError(404, 'Cliente não encontrado.');
  return { deb: num(cu.deb), lim: num(cu.lim), movs: parseRows(qFiados.all(cu.id)) };
});
route('POST', '/api/fiado/:cust/receive', ['gerente', 'caixa'], ({ params, body, user }) => doOnce(body, changes => {
  const cu = getDoc('customers', params.cust); if (!cu) throw new HttpError(404, 'Cliente não encontrado.');
  const v = round2(num(body.v)), how = ['Dinheiro', 'Pix', 'Crédito', 'Débito'].includes(body.how) ? body.how : '', deb = num(cu.deb);
  if (!how) throw bad('Escolha como o cliente pagou.');
  if (!(v > 0)) throw bad('Informe o valor recebido.');
  if (v > deb + 0.004) throw bad(cu.name + ' deve ' + reais(deb) + '. O valor não pode ser maior.');
  fiadoMov(cu, { id: uid(), type: 'pagto', v, how, at: Date.now(), by: user.name }, changes);
  /* dinheiro entra na gaveta como suprimento; não é venda nova, porque a venda já foi contada no dia */
  if (how === 'Dinheiro') { const c = { id: uid(), type: 'suprimento', v, note: ('Fiado recebido: ' + cu.name).slice(0, 120), at: Date.now(), _rev: 1 }; putRaw('cash', c.id, c); changes.push({ col: 'cash', id: c.id, data: c }); }
  audit(user, 'recebeu fiado', cu.name + ' · ' + reais(v) + ' · ' + how + ' · resta ' + reais(cu.deb));
}));
route('POST', '/api/fiado/:cust/undo', ['gerente'], ({ params, body, user }) => doOnce(body, changes => {
  const cu = getDoc('customers', params.cust), m = ID_RE.test(str(body.mov, 60)) ? getDoc('fiados', body.mov) : null;
  if (!cu || !m || m.cust !== cu.id || m.type !== 'pagto') throw bad('Recebimento não encontrado.');
  qDelDoc.run('fiados', m.id);
  cu.deb = round2(num(cu.deb) + m.v); cu._rev = (cu._rev || 0) + 1; putRaw('customers', cu.id, cu); changes.push({ col: 'customers', id: cu.id, data: cu });
  if (m.how === 'Dinheiro') { const c = { id: uid(), type: 'sangria', v: m.v, note: ('Desfeito: fiado de ' + cu.name).slice(0, 120), at: Date.now(), _rev: 1 }; putRaw('cash', c.id, c); changes.push({ col: 'cash', id: c.id, data: c }); }
  audit(user, 'desfez recebimento de fiado', cu.name + ' · ' + reais(m.v));
}));

/* ---- acerto de entregador ---- */
const ganhoCfg = () => { const d = ((getDoc('cfg', 'main') || {}).cfg || {}).delivery || {}; return d.ganho || { tipo: 'nao', v: 0 }; };
const ganhoDe = (o, g) => g.tipo === 'taxa' ? num(o.fee) : g.tipo === 'fixo' ? num(g.v) : 0;
/* entregas ainda sem acerto: as que saíram e as já recebidas nos últimos 15 dias */
function semAcerto() {
  const m = new Map();
  [...docsSince('orders', Date.now() - 15 * DAY), ...openOrders()].forEach(o => { if (o.kind === 'entrega' && o.courier && !o.acerto && (o.status === 'pago' || (o.status === 'aberto' && ['saiu', 'entregue'].includes(o.dst)))) m.set(o.id, o); });
  return [...m.values()].sort((a, b) => a.createdAt - b.createdAt);
}
route('GET', '/api/couriers', ['gerente', 'caixa'], () => {
  const g = ganhoCfg(), taxa = num(((getDoc('cfg', 'main') || {}).cfg || {}).taxa, 10);
  return { ganho: g, itens: semAcerto().map(o => ({ id: o.id, courier: o.courier, table: o.table, bairro: (o.cli && o.cli.bairro) || '', at: o.createdAt, pago: o.status === 'pago', method: o.method || '', pay: (o.cli && o.cli.pay) || '', falta: o.status === 'pago' ? 0 : round2(calcOrder(o, taxa).total - (o.parts || []).reduce((a, p) => a + num(p.amount), 0)), ganho: ganhoDe(o, g) })),
    ultimos: parseRows(qLatest.all('acertos', 20)).sort((a, b) => b.at - a.at) };
});
route('POST', '/api/couriers/settle', ['gerente', 'caixa'], ({ body, user }) => doOnce(body, changes => {
  const courier = str(body.courier, 40).trim(), g = ganhoCfg(), id = uid(), elig = new Map(semAcerto().filter(o => o.courier === courier).map(o => [o.id, o]));
  const itens = (Array.isArray(body.itens) ? body.itens : []).slice(0, 300), extra = Math.max(0, round2(num(body.extra))), how = body.how === 'Pix' ? 'Pix' : 'Dinheiro do caixa';
  if (!itens.length) throw bad('Escolha pelo menos uma entrega.');
  if (new Set(itens.map(i => i && i.id)).size !== itens.length) throw bad('Entrega repetida.');
  let dinheiro = 0, ganho = 0;
  itens.forEach(i => {
    const o0 = elig.get(i && i.id);
    if (!o0) throw bad('Uma das entregas já foi acertada ou mudou. Abra o acerto de novo.');
    if (o0.status === 'aberto') {
      const method = ['Dinheiro', 'Pix', 'Crédito', 'Débito'].includes(i.method) ? i.method : '';
      if (!method) throw bad(o0.table + ': escolha como o cliente pagou.');
      const x = payOrder(user, o0.id, { method }, changes);
      if (x.conflict) throw bad(o0.table + ' já foi recebida. Abra o acerto de novo.');
      if (method === 'Dinheiro') dinheiro += num(x.doc.pays[x.doc.pays.length - 1].amount);
    }
    const o = getDoc('orders', o0.id); o.dst = 'entregue'; o.acerto = id; o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    ganho += ganhoDe(o, g);
  });
  ganho = round2(ganho + extra); dinheiro = round2(dinheiro);
  if (ganho > 0 && how === 'Dinheiro do caixa') { const c = { id: uid(), type: 'sangria', v: ganho, note: ('Acerto de entrega: ' + courier).slice(0, 120), at: Date.now(), _rev: 1 }; putRaw('cash', c.id, c); changes.push({ col: 'cash', id: c.id, data: c }); }
  const a = { id, courier, at: Date.now(), by: user.name, n: itens.length, dinheiro, ganho, extra, how, troco: Math.max(0, round2(num(body.troco))), orders: itens.map(i => i.id) };
  putRaw('acertos', id, a);
  audit(user, 'acerto de entregador', courier + ' · ' + a.n + ' entrega(s) · dinheiro ' + reais(dinheiro) + ' · ganho ' + reais(ganho));
  return { acerto: a };
}));
route('POST', '/api/couriers/undo', ['gerente'], ({ body, user }) => doOnce(body, changes => {
  const a = ID_RE.test(str(body.id, 60)) ? getDoc('acertos', body.id) : null;
  if (!a) throw bad('Este acerto não existe mais.');
  a.orders.forEach(i => { const o = getDoc('orders', i); if (o && o.acerto === a.id) { delete o.acerto; o._rev = (o._rev || 0) + 1; putRaw('orders', i, o); changes.push({ col: 'orders', id: i, data: o }); } });
  if (a.ganho > 0 && a.how === 'Dinheiro do caixa') { const c = { id: uid(), type: 'suprimento', v: a.ganho, note: ('Desfeito: acerto de ' + a.courier).slice(0, 120), at: Date.now(), _rev: 1 }; putRaw('cash', c.id, c); changes.push({ col: 'cash', id: c.id, data: c }); }
  qDelDoc.run('acertos', a.id); audit(user, 'desfez acerto', a.courier + ' · ganho ' + reais(a.ganho));
}));

route('POST', '/api/purchases/:id/undo', ['gerente'], ({ params, body, user }) => doOnce(body, changes => {
  const p = getDoc('purchases', params.id);
  if (!p || p.status !== 'recebida') throw bad('Esta compra não tem entrada para desfazer.');
  const bills = (p.bills || []).map(id => getDoc('bills', id)).filter(Boolean);
  if (bills.some(b => b.pg && b.pg.length)) throw bad('Há parcela paga desta compra. Desfaça o pagamento em Contas a pagar antes.');
  bills.forEach(b => qDelDoc.run('bills', b.id));
  [...(p.efeito || [])].reverse().forEach(e => {
    const s = getDoc('stock', e.stock); if (!s) return;
    if (Math.abs(num(s.cost) - e.depois) < 0.00005) { s.cost = e.antes.cost; if (e.antes.last) s.last = e.antes.last; else delete s.last; }
    s.qty = Math.max(0, round3(s.qty - e.add)); s._rev = (s._rev || 0) + 1; putRaw('stock', s.id, s); changes.push({ col: 'stock', id: s.id, data: s });
  });
  ['efeito', 'bills', 'recebidaEm', 'recebidaDia', 'recebidaPor', 'fora', 'falta'].forEach(k => delete p[k]);
  p.status = 'conferencia'; p.paga = false; putRaw('purchases', p.id, p);
  audit(user, 'desfez entrada', p.supName + (p.nf ? ' · nota ' + p.nf : '') + ' · R$ ' + num(p.total).toFixed(2));
  return { purchase: comPreco(p) };
}));
route('POST', '/api/purchases/:id/delete', ['gerente'], ({ params, body, user }) => doOnce(body, () => {
  const p = getDoc('purchases', params.id);
  if (!p) return;
  if (p.status !== 'conferencia') throw bad('Desfaça a entrada antes de excluir a compra.');
  qDelDoc.run('purchases', p.id); audit(user, 'excluiu compra', (p.supName || 'sem fornecedor') + ' · R$ ' + num(p.total).toFixed(2));
}));
/* compras que não vão para o estoque (limpeza, descartáveis...) não passam pelo custo do prato: entram como gasto do mês */
const FORA_CAT = 'Compras fora do estoque';
const comprasFora = (de, ate) => [...colMap('purchases').values()].filter(p => p.status === 'recebida' && p.fora > 0 && p.recebidaDia >= de && p.recebidaDia <= ate);

/* ===================== relatórios e lista de vendas ===================== */
const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' });
/* os 10% (taxa de serviço) da conta: não são venda da casa */
const taxaOf = o => o.taxaV != null ? num(o.taxaV) : Math.max(0, round2(num(o.total) - num(o.sub) + num(o.desc) - num(o.fee) - num(o.couvV)));
const keyAdd = (k, n) => new Date(Date.parse(k + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY) + 1;
const lastOf = ym => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
/* período anterior: começando no dia 1, compara com os mesmos dias dos meses anteriores; senão, com os N dias de antes */
function previousPeriod(from, to) {
  if (from.slice(8) !== '01') { const n = daysBetween(from, to); return { from: keyAdd(from, -n), to: keyAdd(from, -1) }; }
  const a = from.slice(0, 7), b = to.slice(0, 7);
  let n = 1; for (let m = a; m < b; m = addMonths(m, 1)) n++;
  const pb = addMonths(b, -n), d = +to.slice(8), end = d >= lastOf(b) ? lastOf(pb) : Math.min(d, lastOf(pb));
  return { from: addMonths(a, -n) + '-01', to: pb + '-' + String(end).padStart(2, '0') };
}
function periodOf(query) {
  const today = dayKey(Date.now()), from = query.get('from') || today.slice(0, 8) + '01', to = query.get('to') || today;
  if (!dateOk(from) || !dateOk(to) || from > to) throw bad('Período inválido: a data inicial deve ser anterior à final.');
  if (daysBetween(from, to) > 400) throw bad('Escolha um período de até 13 meses.');
  return { from, to };
}
const paidDays = (from, to) => paidBetween(Date.parse(from) - DAY, Date.parse(to) + 2 * DAY).filter(o => { const k = dayKey(o.paidAt); return k >= from && k <= to; });
function origemOf(o, tipos, buggies) {
  if (o.buggy) { const b = buggies.get(o.buggy), t = tipos.find(x => x.id === ((b && b.tipo) || 'bugueiro')) || tipos[0]; return t.plural || t.nome || ({ bugueiro: 'Bugueiros', moto: 'Mototaxistas' })[t.id] || 'Parceiros'; }
  if (o.kind) return o.kind === 'retirada' ? 'Retirada' : 'Entrega';
  return o.table === 'Balcão' ? 'Balcão' : 'Salão (mesas)';
}
const itemsOf = o => (o.lines || []).reduce((a, l) => a + (l.un === 'kg' ? 1 : num(l.qty)), 0);
function sumSales(list) {
  const r = { n: list.length, fat: 0, taxa: 0, desc: 0, entrega: 0, itens: 0, couvert: 0, pessoas: 0, cortesias: 0 };
  list.forEach(o => { r.fat += num(o.total); r.taxa += taxaOf(o); r.desc += num(o.desc); r.entrega += num(o.fee); r.couvert += num(o.couvV); r.pessoas += o.couvV ? num(o.couv && o.couv.n) : 0; r.cortesias += cortesiaOf(o); r.itens += itemsOf(o); });
  r.casa = r.fat - r.taxa; r.ticket = r.n ? r.casa / r.n : 0;
  ['fat', 'taxa', 'desc', 'entrega', 'couvert', 'cortesias', 'casa', 'ticket', 'itens'].forEach(k => { r[k] = round2(r[k]); });
  return r;
}
route('GET', '/api/reports', ['gerente'], ({ query }) => {
  const { from, to } = periodOf(query), list = paidDays(from, to), cfg = getDoc('cfg', 'main');
  const buggies = colMap('buggies'), tipos = tiposOf(cfg), menu = menuMap();
  const group = () => { const m = new Map(); return { m, add(k, o, extra) { const g = m.get(k) || { k, n: 0, fat: 0, taxa: 0, itens: 0 }; g.n++; g.fat += num(o.total); g.taxa += taxaOf(o); g.itens += itemsOf(o); if (extra) Object.assign(g, extra); m.set(k, g); },
    out() { return [...m.values()].map(g => ({ ...g, fat: round2(g.fat), taxa: round2(g.taxa), casa: round2(g.fat - g.taxa), itens: round2(g.itens), ticket: round2((g.fat - g.taxa) / g.n) })); } }; };
  const dias = group(), horas = group(), garcons = group(), origem = group(), parceiros = group(), prod = new Map(), formas = {};
  list.forEach(o => {
    dias.add(dayKey(o.paidAt), o); horas.add(+hourFmt.format(o.paidAt), o); garcons.add(o.waiter || '', o); origem.add(origemOf(o, tipos, buggies), o);
    if (o.buggy) parceiros.add(o.buggy, o, { nome: (buggies.get(o.buggy) || {}).name || 'Parceiro excluído' });
    paysOf(o).forEach(p => { const f = formas[p.method] = formas[p.method] || { k: p.method, n: 0, v: 0 }; f.n++; f.v += num(p.amount); });
    (o.lines || []).forEach(l => { const k = l.item + '|' + l.name, g = prod.get(k) || { k: l.name, cat: (menu.get(l.item) || {}).cat || '', un: l.un || '', q: 0, v: 0 }; g.q += num(l.qty); g.v += num(l.qty) * num(l.price); prod.set(k, g); });
  });
  /* todos os dias do período, inclusive os sem venda */
  const byDay = new Map(dias.out().map(d => [d.k, d])), allDays = [];
  for (let k = from; k <= to; k = keyAdd(k, 1)) allDays.push(byDay.get(k) || { k, n: 0, fat: 0, taxa: 0, casa: 0, itens: 0, ticket: 0 });
  /* média por dia da semana: só conta os dias que já aconteceram */
  const today = dayKey(Date.now()), semana = Array.from({ length: 7 }, (_, d) => ({ k: d, dias: 0, n: 0, casa: 0 }));
  allDays.forEach(d => { if (d.k > today) return; const w = semana[new Date(d.k + 'T12:00:00Z').getUTCDay()]; w.dias++; w.n += d.n; w.casa += d.casa; });
  semana.forEach(w => { w.casa = round2(w.casa); w.media = w.dias ? round2(w.casa / w.dias) : 0; w.contasDia = w.dias ? round2(w.n / w.dias) : 0; });
  const desc = (a, b) => b.casa - a.casa, out = {
    from, to, total: sumSales(list), dias: allDays, horas: horas.out().sort((a, b) => a.k - b.k), semana,
    garcons: garcons.out().sort(desc), origem: origem.out().sort(desc), parceiros: parceiros.out().sort(desc),
    produtos: [...prod.values()].map(p => ({ ...p, q: round3(p.q), v: round2(p.v) })).sort((a, b) => b.v - a.v).slice(0, 300),
    formas: Object.values(formas).map(f => ({ ...f, v: round2(f.v) })).sort((a, b) => b.v - a.v),
  };
  if (query.get('cmp') === '1') { const p = previousPeriod(from, to); out.ant = { ...p, total: sumSales(paidDays(p.from, p.to)) }; }
  return out;
});
route('GET', '/api/sales', ['gerente', 'caixa'], ({ query }) => {
  const { from, to } = periodOf(query), buggies = colMap('buggies'), tipos = tiposOf(getDoc('cfg', 'main'));
  const all = paidDays(from, to), org = new Map(all.map(o => [o.id, origemOf(o, tipos, buggies)]));
  const want = k => str(query.get(k) || '', 80), q = want('q').trim().toLowerCase(), met = want('method'), wt = want('waiter'), og = want('origem');
  const exact = all.some(o => o.table.toLowerCase() === q);          /* "Mesa 1" não traz a Mesa 10 */
  const list = all.filter(o => (!met || paysOf(o).some(p => p.method === met)) && (!wt || (wt === '-' ? !o.waiter : o.waiter === wt)) && (!og || org.get(o.id) === og)
    && (!q || (exact ? o.table.toLowerCase() === q : o.table.toLowerCase().includes(q) || (o.lines || []).some(l => String(l.name).toLowerCase().includes(q))))).sort((a, b) => b.paidAt - a.paidAt);
  const PAGE = 50, pages = Math.max(1, Math.ceil(list.length / PAGE)), page = Math.min(pages, Math.max(1, Math.floor(num(query.get('page'), 1))));
  return { from, to, total: sumSales(list), page, pages, garcons: [...new Set(all.map(o => o.waiter).filter(Boolean))].sort(), origens: [...new Set(org.values())].sort(), semGarcom: all.some(o => !o.waiter),
    rows: list.slice((page - 1) * PAGE, page * PAGE).map(o => ({ ...o, origem: org.get(o.id), taxaCalc: taxaOf(o) })) };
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
  paidInMonth(ym).forEach(o => {
    if (!o.waiter) return;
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
  tx(() => ['orders', 'customers', 'buggies', 'fichas', 'cash', 'senhas', 'fiados', 'acertos'].forEach(c => qDelCol.run(c)))();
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
function checkStrength(p, role, login) {
  const min = role === 'gerente' || role === 'caixa' || role === 'impressora' ? 6 : 4;
  if (typeof p !== 'string' || p.length < min || p.length > 100) throw bad('A senha precisa ter pelo menos ' + min + ' caracteres.');
  if (strongRole(role) && isWeak(p, login)) throw bad('Esta senha é fácil de adivinhar. Misture letras e números que só você saiba.');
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
  checkStrength(body.pass, role, login);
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
  if (body && body.pass) { checkStrength(body.pass, role, u.login); hash = hashPw(body.pass); tv++; }
  if (role !== u.role || active !== u.active) tv++;
  qUserUpd.run(name, role, active, hash, tv, u.id);
  if (body && body.pass) qUserMust.run(0, 0, u.id);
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
  const all = menuMap(), items = [...all.values()].filter(m => !m.off && !m.peso).map(m => {
    const out = { id: m.id, cat: m.cat, name: m.name, price: m.price, max: availOf(m, stock), extras: m.extras || [], sem: m.sem || [], tamanhos: m.tamanhos || [], meio: !!m.meio, foto: m.foto || 0 };
    if (isCombo(m)) out.combo = m.combo.map(s => ({ n: s.n, q: s.q, ops: s.ops.map(o => all.get(o)).filter(c => c && !c.off && availOf(c, stock) >= s.q).map(c => ({ i: c.id, n: c.name })) })).filter(s => s.ops.length);
    return out;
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
  if (u.must || isWeak(pass, login)) throw new HttpError(403, 'Este gerente precisa entrar no sistema e trocar a senha antes de autorizar.');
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
    fiadoEstorno(p, changes);
    if (!o.parts.length) delete o.parts;
    o.estornos = [...(o.estornos || []), { at: Date.now(), by: user.name, auth: who, motivo: str(body && body.motivo, 80).trim() || 'Parte estornada', total: p.amount, pays: [p] }].slice(-50);
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
    audit(user, 'estorno de parte', o.table + ' · ' + p.method + ' R$ ' + num(p.amount).toFixed(2) + ' · autorizado por ' + who);
  })();
  broadcastChanges(changes, '');
  return { ok: true, docs: docsOf(changes) };
});

/* ---- cortesia: o item fica na conta por R$ 0,00, com motivo e quem autorizou (e dá para desfazer) ---- */
route('POST', '/api/orders/:id/courtesy', ['gerente', 'caixa'], ({ params, body, user, ip }) => {
  const undo = !!(body && body.undo), motivo = str(body && body.motivo, 80).replace(/\s+/g, ' ').trim();
  if (!undo && motivo.length < 3) throw bad('Informe o motivo da cortesia.');
  const who = undo ? '' : approver(user, body && body.auth, ip);
  return doOnce(body, changes => {
    const o = getDoc('orders', params.id);
    mustBeOpen(o, params.id);
    if (o.status !== 'aberto') throw bad('A conta já foi paga.');
    const l = o.lines.find(x => x.id === str(body.line, 60));
    if (!l) throw new HttpError(404, 'Item não encontrado nesta comanda.');
    if (undo) {
      if (!l.cort) throw bad('Este item não é cortesia.');
      audit(user, 'desfez cortesia', o.table + ' · ' + l.name + ' · ' + reais(l.cort.de * l.qty));
      l.price = l.cort.de; delete l.cort;
    } else {
      if (!l.sent) throw bad('Envie o item à cozinha antes de dar a cortesia.');
      if (l.cort) throw bad('Este item já é cortesia.');
      const q = l.un === 'kg' ? l.qty : Math.min(l.qty, Math.max(1, Math.floor(num(body.qty, l.qty))));
      let alvo = l;
      if (q < l.qty) { l.qty = round3(l.qty - q); alvo = { ...clone(l), id: uid(), qty: q }; o.lines.splice(o.lines.indexOf(l) + 1, 0, alvo); }
      alvo.cort = { de: alvo.price, motivo, by: user.name, auth: who, at: Date.now() }; alvo.price = 0;
      audit(user, 'cortesia', o.table + ' · ' + q + 'x ' + l.name + ' · ' + reais(alvo.cort.de * q) + ' · ' + motivo + ' · autorizado por ' + who);
    }
    const tot = calcOrder(o, num(((getDoc('cfg', 'main') || {}).cfg || {}).taxa, 10)).total, pago = round2((o.parts || []).reduce((a, p) => a + num(p.amount), 0));
    if (pago > tot + 0.004) throw bad('Já foram pagos ' + reais(pago) + ' desta conta: a cortesia deixaria o total menor que isso. Estorne uma parte antes.');
    o._rev = (o._rev || 0) + 1;
    putRaw('orders', o.id, o); changes.push({ col: 'orders', id: o.id, data: o });
  });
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
    if (!back) e.cost = round2(q * recCost(lineRecipe(l, menu, o), colMap('stock')));
    if (back) lineRecipe(l, menu, o).forEach(r => { const s = side.get(r.stock) || getDoc('stock', r.stock); if (s && !s.livre) { s.qty = round6(s.qty + q * r.qty); side.set(r.stock, s); } });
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
    pays.forEach(p => fiadoEstorno(p, changes));
    o.estornos = [...(o.estornos || []), { at: Date.now(), by: user.name, auth: who, motivo, total: tot, pays }].slice(-50);
    if (o.cust && (o.ptsG || (o.resg && o.resg.pts))) { const cu = getDoc('customers', o.cust); if (cu) { cu.pts = Math.max(0, num(cu.pts) - num(o.ptsG) + num(o.resg && o.resg.pts)); cu._rev = (cu._rev || 0) + 1; putRaw('customers', cu.id, cu); changes.push({ col: 'customers', id: cu.id, data: cu }); } }
    if (o.cupom && o.cupom.counted) { const cp = findCoupon(o.cupom.code); if (cp) { cp.used = Math.max(0, num(cp.used) - 1); cp._rev = (cp._rev || 0) + 1; putRaw('coupons', cp.id, cp); changes.push({ col: 'coupons', id: cp.id, data: cp }); } delete o.cupom.counted; }
    if (o.resg) delete o.resg.pts;
    ['paidAt', 'method', 'pays', 'recv', 'sub', 'taxaV', 'total', 'comBase', 'comRate', 'com', 'payBy', 'cmv', 'couvV', 'ptsG', 'comG', 'comGRate'].forEach(k => delete o[k]);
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
    const dest = to === 'Balcão' ? openOrders().find(x => x.table === to && !x.kind && x.id !== o.id) : openAt(to, o.id);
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
      if (o.couv) dest.couv = dest.couv ? { n: num(dest.couv.n) + num(o.couv.n), v: dest.couv.v } : o.couv;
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
route('GET', '/api/setup/presets', ['gerente'], () => ({ presets: Object.fromEntries(Object.entries(PRESETS).map(([k, p]) => [k, { nome: p.nome, taxa: p.taxa, mesas: p.mesas, itens: p.menu.length }])) }));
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
      const abertas = openOrders().some(o => o.lines && o.lines.length);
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
    [...docsSince('orders', now - 26 * 3600 * 1000), ...openOrders()].forEach(x => { if (x.status === 'aberto' || dayKey(x.createdAt) === k) used.add(x.table); if (x.kind && dayKey(x.createdAt) === k && x.num > n) n = x.num; });
    let table; do { n++; table = (kind === 'entrega' ? 'Entrega ' : 'Retirada ') + n; } while (used.has(table));
    const o = {
      id: uid(), table, lines, status: 'aberto', createdAt: now, taxa: false, desc: dsc, buggy: '', cust: '', senha: 0, bill: false,
      kind, fee, dst: 'novo', courier: '', num: n, via: 'online', track: crypto.randomBytes(9).toString('base64url'),
      cli: { name, phone, address, bairro, obs: str(body.obs, 200).trim(), pay, change },
      _rev: 1,
    };
    if (cupom) o.cupom = cupom;
    lines.forEach(l => deductLine(l, menu, side, o));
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
  const tr = qTrack.get(params.t); if (tr) o = JSON.parse(tr.data);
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
    o.lines.forEach(l => { if (l.sent) lineRecipe(l, menu, o).forEach(r => { const s = side.get(r.stock) || getDoc('stock', r.stock); if (s && !s.livre) { s.qty = round6(s.qty + l.qty * r.qty); side.set(r.stock, s); } }); });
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
      if (user.must && !['/api/me', '/api/me/password'].includes(url.pathname)) throw new HttpError(403, 'Crie uma senha nova para continuar.', { mustChange: true });
    }
    const m = url.pathname.match(route0.re);
    const params = {}; route0.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    const body = req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE' ? null : await readBody(req, url.pathname === '/api/purchases/xml' ? 3 * 1024 * 1024 : url.pathname.endsWith('/foto') ? 700 * 1024 : 256 * 1024);
    const out = await route0.fn({ req, res, params, query: url.searchParams, body, user, ip: clientIp(req) });
    if (out instanceof Reply) { if (out.status >= 0) sendJson(res, out.status, out.body, out.headers); return; }
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '') && (url.pathname === '/api/all' || ['/api/orders/month', '/api/reports', '/api/sales'].includes(url.pathname))) {      /* listas grandes vão compactadas */
      const z = await new Promise((ok, no) => zlib.gzip(JSON.stringify(out), { level: 4 }, (e, b) => (e ? no(e) : ok(b))));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Content-Length': z.length, 'Cache-Control': 'no-store' });
      return res.end(z);
    }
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
      const ips = [].concat(...Object.values(os.networkInterfaces())).filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address);
      if (ips.length) console.log('Celulares e tablets na mesma rede Wi-Fi: ' + ips.map(ip => 'http://' + ip + ':' + server.address().port).join('  ou  '));
    } catch (e) { /* sem rede: segue funcionando neste computador */ }
  });
  const bye = () => { stop(); process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}
module.exports = { start, stop, server };
