'use strict';
/* Versão 4.3: relatórios por período e lista de vendas */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-43-'));
process.env.ADMIN_PASS = 'lagoa-83k'; process.env.BACKUP_HOUR = '23'; process.env.TZ = 'America/Sao_Paulo';
const app = require('../server');
let base, adm, cx, gc;
const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
const at = s => Date.parse(s + ':00-03:00');
test.before(async () => {
  await app.start(0); base = 'http://127.0.0.1:' + app.server.address().port;
  adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'lagoa-83k' });
  for (const role of ['caixa', 'garcom']) await adm('POST', '/api/users', { name: role, login: role + '1', pass: 'praia-52x', role });
  cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'praia-52x' }); gc = mk(); await gc('POST', '/api/login', { login: 'garcom1', pass: 'praia-52x' });
  const db = new (require('better-sqlite3'))(path.join(process.env.DATA_DIR, 'restaurante.db'));
  const put = (col, d, t) => db.prepare('INSERT INTO docs (col, id, data, updated) VALUES (?, ?, ?, ?)').run(col, d.id, JSON.stringify(d), t || Date.now());
  put('buggies', { id: 'b1', name: 'Tião', tipo: 'bugueiro' }); put('buggies', { id: 'b2', name: 'Léo', tipo: 'moto' });
  const v = (id, quando, sub, x = {}) => { const t = at(quando), taxa = x.taxaV === undefined ? sub / 10 : x.taxaV, total = sub + taxa - (x.desc || 0) + (x.fee || 0); put('orders', { id, table: 'Mesa 1', lines: [{ id: 'l' + id, item: 'm9', name: 'Peixe', price: sub, qty: 1 }], status: 'pago', createdAt: t, paidAt: t, sub, taxaV: taxa, desc: 0, fee: 0, total, method: 'Pix', pays: [{ method: 'Pix', amount: total, at: t }], buggy: '', waiter: '', ...x }, t); };
  v('a', '2026-03-01T00:10', 100, { waiter: 'Lia' });                      // primeira hora do mês, no horário daqui
  v('b', '2026-03-31T23:50', 200, { waiter: 'Zé', buggy: 'b1' });          // última hora do mês
  v('c', '2026-03-10T12:30', 50, { table: 'Mesa 10', desc: 10, pays: [{ method: 'Pix', amount: 25 }, { method: 'Dinheiro', amount: 20 }], method: 'Misto' });
  v('d', '2026-03-10T12:40', 30, { table: 'Entrega 1', kind: 'entrega', taxaV: 0, fee: 5 });
  v('e', '2026-03-10T20:00', 40, { table: 'Balcão', taxaV: undefined, total: 40, pays: [{ method: 'Pix', amount: 40 }], buggy: 'b2' });
  v('f', '2026-04-01T00:05', 999); v('g', '2026-02-28T23:55', 400); v('h', '2026-02-10T12:00', 100);
  db.close();
});
test.after(() => app.stop());

test('totais: vendas da casa sem a taxa de serviço, virada do mês no horário local', async () => {
  const d = (await adm('GET', '/api/reports?from=2026-03-01&to=2026-03-31&cmp=1')).body, T = d.total;
  assert.equal(T.n, 5); assert.equal(T.fat, 110 + 220 + 45 + 35 + 44 - 4 + 4 - 4); assert.equal(T.taxa, 10 + 20 + 5 + 0 + 0);
  assert.equal(T.casa, T.fat - T.taxa); assert.equal(T.desc, 10); assert.equal(T.entrega, 5);
  assert.deepEqual([d.ant.from, d.ant.to, d.ant.total.n, d.ant.total.casa], ['2026-02-01', '2026-02-28', 2, 500]);
  assert.equal(d.dias.length, 31); assert.equal(d.dias[0].n, 1); assert.equal(d.dias[30].n, 1); assert.equal(d.dias[1].n, 0);
  // todo recorte soma o mesmo total
  for (const k of ['dias', 'horas', 'garcons', 'origem']) assert.equal(Math.round(d[k].reduce((a, x) => a + x.casa, 0) * 100) / 100, T.casa, k);
  assert.equal(d.formas.reduce((a, x) => a + x.v, 0), T.fat);
  assert.deepEqual(d.horas.map(h => h.k), [0, 12, 20, 23]); assert.equal(d.horas[1].n, 2);
});
test('origem separa parceiros, delivery, balcão e salão; dia da semana usa a média', async () => {
  const d = (await adm('GET', '/api/reports?from=2026-03-01&to=2026-03-31')).body, o = Object.fromEntries(d.origem.map(x => [x.k, x.n]));
  assert.deepEqual(o, { Bugueiros: 1, Mototaxistas: 1, Entrega: 1, 'Salão (mesas)': 2 }); assert.deepEqual(d.parceiros.map(p => p.nome), ['Tião', 'Léo']); assert.equal(d.ant, undefined);
  const ter = d.semana[2]; assert.equal(ter.dias, 5); assert.equal(ter.media, Math.round(ter.casa / 5 * 100) / 100);
});
test('período anterior: mês parcial compara os mesmos dias; semana compara 7 dias', async () => {
  const p = async (a, b) => { const x = (await adm('GET', `/api/reports?from=${a}&to=${b}&cmp=1`)).body.ant; return [x.from, x.to]; };
  assert.deepEqual(await p('2026-03-01', '2026-03-10'), ['2026-02-01', '2026-02-10']);
  assert.deepEqual(await p('2026-03-01', '2026-03-30'), ['2026-02-01', '2026-02-28']);
  assert.deepEqual(await p('2026-01-01', '2026-03-31'), ['2025-10-01', '2025-12-31']);
  assert.deepEqual(await p('2026-03-05', '2026-03-11'), ['2026-02-26', '2026-03-04']);
});
test('vendas: filtros, totais do filtro, páginas e permissões', async () => {
  const s = async q => (await cx('GET', '/api/sales?from=2026-03-01&to=2026-03-31' + q)).body;
  assert.deepEqual((await s('')).rows.map(o => o.id), ['b', 'e', 'd', 'c', 'a']);
  assert.deepEqual((await s('&q=mesa%201')).rows.map(o => o.id), ['b', 'a']); assert.equal((await s('&q=peixe')).total.n, 5);
  assert.deepEqual((await s('&method=Dinheiro')).rows.map(o => o.id), ['c']); assert.equal((await s('&waiter=-')).total.n, 3);
  assert.equal((await s('&waiter=Lia')).total.fat, 110); assert.equal((await s('&origem=Entrega')).rows[0].id, 'd'); assert.equal((await s('&page=99')).page, 1);
  assert.equal((await cx('GET', '/api/reports')).status, 403); assert.equal((await gc('GET', '/api/sales')).status, 403);
  for (const q of ['from=2026-03-10&to=2026-03-01', 'from=2024-01-01&to=2026-03-01', 'from=x']) assert.equal((await adm('GET', '/api/reports?' + q)).status, 400);
});
