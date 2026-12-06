'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { openDb } = require('./db');
const printing = require('./printing');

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

const COLS = ['cfg', 'menu', 'stock', 'orders', 'customers', 'buggies', 'fichas', 'cash', 'senhas'];
const ID_RE = /^[A-Za-z0-9_\-.:~@+]{1,200}$/;
const METHODS = ['Dinheiro', 'Pix', 'Crédito', 'Débito'];
const KITCHEN_ST = ['novo', 'preparando', 'pronto', 'entregue'];
const ROLES = ['gerente', 'caixa', 'garcom', 'cozinha', 'impressora'];
const CODEPAGE = process.env.PRINT_CODEPAGE === undefined || process.env.PRINT_CODEPAGE === '' ? 3 : +process.env.PRINT_CODEPAGE;

/* Quem lê e quem escreve cada coleção */
const READ = {
  gerente: COLS,
  caixa: COLS,
  garcom: ['cfg', 'menu', 'stock', 'orders', 'senhas', 'buggies'],
  cozinha: ['cfg', 'menu', 'stock', 'orders'],
  impressora: [],
};
const WRITE = {
  gerente: COLS,
  caixa: ['orders', 'customers', 'buggies', 'fichas', 'cash', 'senhas'],
  garcom: ['orders', 'senhas'],
  cozinha: ['orders'],
  impressora: [],
};
const DELETE = { gerente: COLS, caixa: ['senhas', 'customers'], garcom: [], cozinha: [], impressora: [] };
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
  const pass = ADMIN_PASS || crypto.randomBytes(6).toString('base64url');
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

function calcOrder(o, taxaPct) {
  const sub = round2(o.lines.reduce((a, l) => a + l.price * l.qty, 0));
  const taxa = o.taxa === false ? 0 : round2(sub * taxaPct / 100);
  const desc = Math.min(round2(o.desc || 0), round2(sub + taxa));
  return { sub, taxa, desc, total: round2(sub + taxa - desc) };
}

/* Baixa de estoque feita no servidor, uma vez só, quando a linha passa de rascunho para enviada */
function deductLine(l, menu, side) {
  const m = menu.get(l.item);
  if (!m || !m.stock) return;
  const s = side.get(m.stock) || getDoc('stock', m.stock);
  if (!s) return;
  s.qty = Math.max(0, round3(s.qty - l.qty * (num(m.use, 1) || 1)));
  side.set(m.stock, s);
}
function flushStock(side, changes) {
  side.forEach((s, sid) => { s._rev = (s._rev || 0) + 1; putRaw('stock', sid, s); changes.push({ col: 'stock', id: sid, data: s }); });
}
function applyKitchen(l, r) {
  if (KITCHEN_ST.includes(r.st)) l.st = r.st;
  ['startedAt', 'readyAt'].forEach(k => { if (typeof r[k] === 'number' && Number.isFinite(r[k])) l[k] = r[k]; });
}

function putOrder(user, id, raw, changes) {
  const ex = getDoc('orders', id);
  if (ex && ex.status === 'pago') return { conflict: true, doc: ex };
  const menu = menuMap();
  const now = Date.now();
  const side = new Map();
  let out, merged = false;

  if (user.role === 'cozinha') {
    if (!ex) throw new HttpError(403, 'forbidden');
    out = clone(ex);
    const rl = new Map((Array.isArray(raw.lines) ? raw.lines : []).filter(l => l && typeof l === 'object').map(l => [l.id, l]));
    out.lines.forEach(l => { const r = rl.get(l.id); if (l.sent && r) applyKitchen(l, r); });
  } else {
    const table = ex ? ex.table : str(raw.table, 60);
    if (!ex && table !== 'Balcão' && !tablesOf().includes(table)) throw bad('mesa invalida');
    const exLines = new Map(ex ? ex.lines.map(l => [l.id, l]) : []);
    const stale = !!ex && (raw._rev || 0) !== (ex._rev || 0);
    const lines = [], seen = new Set(), sentNow = [];
    for (const r of (Array.isArray(raw.lines) ? raw.lines.slice(0, 300) : [])) {
      if (!r || typeof r !== 'object') continue;
      const exl = exLines.get(r.id);
      let l;
      if (exl) {
        l = { ...exl };
        if (!exl.sent) l.qty = clampQty(r.qty, exl.qty); else applyKitchen(l, r);
      } else {
        const lid = str(r.id, 60);
        if (!ID_RE.test(lid)) continue;
        const m = menu.get(str(r.item, 60));
        if (!m || m.off) continue;           /* o preço sempre vem do cardápio, nunca do aparelho */
        l = { id: lid, item: m.id, name: m.name, price: num(m.price), qty: clampQty(r.qty, 1), sent: false, st: 'rascunho' };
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
      buggy: str(raw.buggy, 60), cust: str(raw.cust, 60),
      senha: Math.max(0, Math.floor(num(raw.senha))), bill: !!raw.bill,
    };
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
      qty: ex ? ex.qty : Math.max(0, num(raw.qty)), min: Math.max(0, num(raw.min)),
    };
    if (!s.name) throw bad('nome obrigatorio');
    s._rev = (ex ? ex._rev || 0 : 0) + 1;
    putRaw(col, id, s); changes.push({ col, id, data: s });
    return { doc: s };
  }
  if (col === 'senhas') {
    if (!ex) throw bad('senha so e criada pelo servidor');
    const s = { ...ex, order: str(raw.order, 60) };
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
    d = { cfg: d.cfg, tables: d.tables };
    audit(user, 'ajustes', 'Ajustes do restaurante/parceiros alterados');
  } else if (col === 'menu') {
    const price = num(raw.price, NaN);
    if (!str(raw.name).trim() || !Number.isFinite(price) || price < 0) throw bad('item invalido');
    d = { id, cat: str(raw.cat, 40).trim() || 'Outros', name: str(raw.name, 80).trim(), price: round2(price), stock: str(raw.stock, 60), use: num(raw.use, 1) > 0 ? num(raw.use, 1) : 1, off: !!raw.off, setor: raw.setor === undefined ? (ex && ex.setor !== undefined ? ex.setor : 'cozinha') : (['cozinha', 'bar'].includes(raw.setor) ? raw.setor : '') };
    if (!ex || ex.price !== d.price || ex.name !== d.name) audit(user, 'cardapio', d.name + ' · R$ ' + d.price.toFixed(2) + (ex ? ' (antes R$ ' + num(ex.price).toFixed(2) + ')' : ' (novo)'));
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

function payOrder(user, id, body, changes) {
  const o = getDoc('orders', id);
  if (!o) throw new HttpError(404, 'pedido nao encontrado');
  if (o.status === 'pago') return { conflict: true, doc: o };
  const method = str(body.method, 20);
  if (!METHODS.includes(method)) throw bad('forma de pagamento invalida');
  if (!o.lines.length) throw bad('comanda vazia');
  const menu = menuMap(), side = new Map(), now = Date.now();
  const unsent = [];
  o.lines.forEach(l => { if (!l.sent) { l.sent = true; l.st = 'novo'; l.sentAt = now; deductLine(l, menu, side); unsent.push(l); } });
  enqueueComanda(o, unsent, user.name, 'Enviado ao fechar a conta');
  const cfgDoc = getDoc('cfg', 'main') || {};
  const c = calcOrder(o, num((cfgDoc.cfg || {}).taxa, 10));
  const recv = Math.max(0, round2(num(body.recv)));
  if (method === 'Dinheiro' && recv && recv < c.total - 0.005) throw bad('Valor recebido menor que o total');
  const b = o.buggy ? getDoc('buggies', o.buggy) : null;
  const comBase = round2(Math.max(0, c.sub - c.desc));
  const rate = o.buggy ? comRate(b, cfgDoc) : 0;
  Object.assign(o, {
    status: 'pago', bill: false, paidAt: now, method, sub: c.sub, taxaV: c.taxa, desc: c.desc, total: c.total, recv,
    comBase, comRate: rate, com: o.buggy ? Math.round(comBase * rate) / 100 : 0, payBy: user.name,
  });
  o._rev = (o._rev || 0) + 1;
  putRaw('orders', id, o); changes.push({ col: 'orders', id, data: o });
  flushStock(side, changes);
  audit(user, 'pagamento', o.table + ' · ' + method + ' · R$ ' + c.total.toFixed(2) + (c.desc ? ' · desconto R$ ' + c.desc.toFixed(2) : '') + (o.buggy ? ' · parceiro ' + (b ? b.name : o.buggy) : ''));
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
    ? { sub: order.sub, taxa: round2(order.total - order.sub + (order.desc || 0)), desc: order.desc || 0, total: order.total }
    : calcOrder(order, num((cfgDoc.cfg || {}).taxa, 10));
  return { esc: printing.conta(order, tot, (cfgDoc.cfg || {}).name || 'Restaurante', kind, cx.cols, CODEPAGE), caixa: cx };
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
  if (fs.existsSync(f)) return;
  backingUp = true;
  try { await backupTo(f + '.tmp'); fs.renameSync(f + '.tmp', f); audit(null, 'backup', path.basename(f)); pruneBackups(); }
  catch (e) { console.error('backup automatico falhou:', e.message); try { fs.unlinkSync(f + '.tmp'); } catch (x) { /* nada a limpar */ } }
  finally { backingUp = false; }
}
setInterval(autoBackup, 10 * 60 * 1000).unref();
setTimeout(autoBackup, 5000).unref();
setInterval(() => { try { db.prepare('DELETE FROM opids WHERE ts < ?').run(Date.now() - 3 * 86400000); db.prepare('DELETE FROM print_jobs WHERE ts < ?').run(Date.now() - 3 * 86400000); db.prepare("UPDATE print_jobs SET status = 'failed' WHERE status IN ('pending', 'sent') AND ts < ?").run(Date.now() - 6 * 3600 * 1000); db.prepare('DELETE FROM audit WHERE ts < ?').run(Date.now() - 400 * 86400000); } catch (e) { /* tenta depois */ } }, 6 * 3600 * 1000).unref();

/* ===================== HTTP ===================== */
const loginLimiter = limiter(8, 15 * 60 * 1000);
const loginIpLimiter = limiter(40, 15 * 60 * 1000);
const publicLimiter = limiter(12, 10 * 60 * 1000);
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
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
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

/* ---- impressão ---- */
route('POST', '/api/print/order/:id', ['gerente', 'caixa', 'garcom'], ({ params, body, user }) => {
  const o = getDoc('orders', params.id);
  if (!o) throw new HttpError(404, 'pedido nao encontrado');
  const kind = body && body.kind === 'recibo' ? 'recibo' : 'conta';
  if (kind === 'recibo' && o.status !== 'pago') throw bad('Só conta paga tem recibo.');
  if (!o.lines.length) throw bad('Comanda vazia.');
  const { esc, caixa } = contaDoc(o, kind);
  if (caixa.ativo) addJob('caixa', kind, (kind === 'recibo' ? 'Recibo ' : 'Conta ') + o.table, esc);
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
  const items = [...menuMap().values()].filter(m => !m.off).map(m => {
    const s = m.stock ? stock.get(m.stock) : null;
    return { id: m.id, cat: m.cat, name: m.name, price: m.price, max: s ? Math.floor(s.qty / (num(m.use, 1) || 1)) : 999 };
  });
  return { name: c.cfg.name || 'Restaurante PDV', tables: c.tables, direto: !!c.cfg.qrDireto, items };
});

route('POST', '/api/public/order', false, ({ body, ip }) => {
  if (!publicLimiter.hit(ip) || !publicGlobal.hit('all')) throw new HttpError(429, 'Muitos pedidos em pouco tempo. Chame o garçom.');
  const table = str(body && body.table, 60);
  const cfgDoc = getDoc('cfg', 'main');
  if (!cfgDoc || !cfgDoc.tables.includes(table)) throw bad('Mesa inválida.');
  const items = Array.isArray(body.items) ? body.items.slice(0, 40) : [];
  if (!items.length) throw bad('Pedido vazio.');
  const want = new Map();
  for (const it of items) {
    if (!it || typeof it.id !== 'string') continue;
    const q = Math.floor(num(it.qty));
    if (q < 1 || q > 20) throw bad('Quantidade inválida.');
    want.set(it.id, (want.get(it.id) || 0) + q);
  }
  if (!want.size) throw bad('Pedido vazio.');
  const direto = !!cfgDoc.cfg.qrDireto;
  const changes = [];
  tx(() => {
    const menu = menuMap(), side = new Map(), now = Date.now();
    let o = null;
    colMap('orders').forEach(x => { if (x.status === 'aberto' && x.table === table) o = x; });
    const prevRev = o ? o._rev || 0 : 0;
    if (!o) o = { id: uid(), table, lines: [], status: 'aberto', createdAt: now, taxa: true, desc: 0, buggy: '', cust: '', senha: 0, bill: false };
    for (const [id, q] of want) {
      const m = menu.get(id);
      if (!m || m.off) throw bad('Um dos itens não está disponível.');
      if (m.stock) {
        const s = getDoc('stock', m.stock);
        if (s && q > Math.floor(s.qty / (num(m.use, 1) || 1))) throw new HttpError(409, m.name + ' esgotou.');
      }
      let l = o.lines.find(x => x.item === id && !x.sent);
      if (l) l.qty = Math.min(999, l.qty + q);
      else { l = { id: uid(), item: id, name: m.name, price: num(m.price), qty: q, sent: false, st: 'rascunho', qr: true }; o.lines.push(l); }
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

/* ---- arquivos estáticos ---- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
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
    const body = req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE' ? null : await readBody(req, 256 * 1024);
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
  start(PORT);
  const bye = () => { stop(); process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}
module.exports = { start, stop, server };
