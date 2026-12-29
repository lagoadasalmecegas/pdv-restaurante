'use strict';
/* Versão 4.2: senha obrigatória e leitura só do período necessário */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-42-'));
process.env.ADMIN_PASS = 'admin123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
let base, adm, cx, gc;
const mk = () => { let ck = ''; return async (m, u, b, host) => { const r = await fetch((host || base) + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j, enc: r.headers.get('content-encoding') }; }; };
test.before(async () => { await app.start(0); base = 'http://127.0.0.1:' + app.server.address().port; adm = mk(); });
test.after(() => app.stop());

test('senha de fábrica só entra para criar uma nova', async () => {
  let r = await adm('POST', '/api/login', { login: 'admin', pass: 'admin123' });
  assert.equal(r.status, 200); assert.equal(r.body.user.must, true);
  for (const u of ['/api/all', '/api/users', '/api/backup', '/api/events']) { const x = await adm('GET', u); assert.equal(x.status, 403); assert.equal(x.body.mustChange, true); }
  for (const p of ['admin123', '123456', '111111', 'admin', 'senha123', '12']) assert.equal((await adm('POST', '/api/me/password', { new: p })).status, 400, p);
  assert.equal((await adm('POST', '/api/me/password', { new: 'lagoa-83k' })).status, 200);
  assert.equal((await adm('GET', '/api/all')).status, 200); assert.equal((await adm('GET', '/api/me')).body.user.must, false);
  assert.equal((await mk()('POST', '/api/login', { login: 'admin', pass: 'admin123' })).status, 401);
  assert.equal((await adm('POST', '/api/me/password', { new: 'outra-83k' })).status, 403);   // depois disso volta a pedir a atual
});
test('senhas fracas: caixa e gerente não; impressora e garçom seguem como antes', async () => {
  const novo = (login, role, pass) => adm('POST', '/api/users', { name: login, login, role, pass });
  assert.equal((await novo('caixa1', 'caixa', '123456')).status, 400); assert.equal((await novo('caixa1', 'caixa', 'caixa1')).status, 400);
  assert.equal((await novo('caixa1', 'caixa', 'praia-52x')).status, 200);
  assert.equal((await novo('garcom1', 'garcom', '1234')).status, 200); assert.equal((await novo('imp1', 'impressora', 'imp123')).status, 200);
  cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'praia-52x' });
  gc = mk(); assert.equal((await gc('POST', '/api/login', { login: 'garcom1', pass: '1234' })).body.user.must, false);
  assert.equal((await gc('GET', '/api/all')).status, 200);
});
test('histórico: aparelho recebe só o período; meses antigos e clientes vêm do servidor', async () => {
  const db = new (require('better-sqlite3'))(path.join(process.env.DATA_DIR, 'restaurante.db'));
  const now = Date.now(), D = 864e5, ins = (id, t, x) => db.prepare('INSERT INTO docs (col, id, data, updated) VALUES (?, ?, ?, ?)').run('orders', id, JSON.stringify({ id, table: 'Mesa 1', lines: [{ id: 'l' + id, item: 'm9', name: 'x', price: 10, qty: 1, sent: true, st: 'entregue' }], status: 'pago', createdAt: t, paidAt: t, method: 'Pix', sub: 10, total: 10, cust: 'ana', ...x }), t);
  ins('velha', now - 100 * D); ins('ontem', now - D); ins('semana', now - 6 * D);
  ins('aberta', now - 100 * D, { status: 'aberto', paidAt: undefined, table: 'Mesa 2' }); db.close();
  const g = (await adm('GET', '/api/all')); assert.equal(g.enc, 'gzip');
  assert.deepEqual(['velha', 'ontem', 'semana', 'aberta'].map(i => !!g.body.orders[i]), [false, true, true, true]);
  const w = (await gc('GET', '/api/all')).body.orders; assert.ok(w.aberta && w.ontem && !w.semana && !w.velha);
  const ym = new Date(now - 100 * D).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
  assert.deepEqual((await cx('GET', '/api/orders/month?m=' + ym)).body.orders.map(o => o.id), ['velha']);
  assert.equal((await gc('GET', '/api/orders/month?m=' + ym)).status, 403); assert.equal((await cx('GET', '/api/orders/month?m=x')).status, 400);
  assert.equal((await cx('GET', '/api/customers/stats')).body.stats.ana.n, 3);
});
test('número do delivery recomeça a cada dia, sem repetir o de um pedido ainda aberto', async () => {
  const c = (await adm('GET', '/api/all')).body.cfg.main; c.cfg.delivery = { on: true, retirada: true, minimo: 0, bairros: [], entregadores: [] };
  assert.equal((await adm('PUT', '/api/doc/cfg/main', { data: c })).status, 200);
  const db = new (require('better-sqlite3'))(path.join(process.env.DATA_DIR, 'restaurante.db')), t = Date.now() - 864e5;
  const ins = (n, status) => db.prepare('INSERT INTO docs (col, id, data, updated) VALUES (?, ?, ?, ?)').run('orders', 'dv' + n, JSON.stringify({ id: 'dv' + n, table: 'Retirada ' + n, kind: 'retirada', num: n, lines: [], status, createdAt: t }), Date.now());
  ins(1, 'pago'); ins(2, 'aberto'); ins(3, 'pago'); db.close();
  const pedir = async () => (await mk()('POST', '/api/public/delivery', { kind: 'retirada', name: 'Joao', phone: '85912345678', pay: 'Pix', items: [{ id: 'm9', qty: 1 }] })).body.num;
  assert.equal(await pedir(), 1); assert.equal(await pedir(), 3);
});
test('primeiro acesso é recusado em outro aparelho da rede', async t => {
  const real = os.networkInterfaces, ip = [].concat(...Object.values(real())).filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address)[0];
  if (!ip) return t.skip('sem rede neste computador');
  const lan = 'http://' + ip + ':' + app.server.address().port, Db = require('better-sqlite3');
  /* volta a senha de fábrica direto no banco */
  const salt = Buffer.alloc(16, 7), h = 's1$' + salt.toString('hex') + '$' + require('crypto').scryptSync('admin123', salt, 32).toString('hex');
  const db = new Db(path.join(process.env.DATA_DIR, 'restaurante.db')); db.prepare("UPDATE users SET hash = ?, must = 1 WHERE login = 'admin'").run(h); db.close();
  const entrar = (extra) => fetch(lan + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', ...extra }, body: '{"login":"admin","pass":"admin123"}' }).then(r => r.status);
  assert.equal(await entrar(), 200);                                   // o próprio computador, mesmo pelo endereço da rede
  os.networkInterfaces = () => ({});                                   // agora esse endereço passa a ser de outro aparelho
  try {
    assert.equal(await entrar(), 403);
    assert.equal(await entrar({ 'X-Forwarded-For': '127.0.0.1' }), 403);   // cabeçalho forjado não engana
  } finally { os.networkInterfaces = real; }
});
