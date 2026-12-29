'use strict';
/* Versão 4.5: combos, couvert, cortesia, fiado e acerto de entregador */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-45-'));
process.env.ADMIN_PASS = 'lagoa-83k'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
const fiscal = require('../fiscal');
let base, adm, cx, gc, n = 0;
const mk = () => { let ck = ''; return async (m, u, b, ip) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}), ...(ip ? { 'X-Forwarded-For': ip } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
const all = async () => (await adm('GET', '/api/all')).body, order = async i => (await all()).orders[i], cust = async i => (await all()).customers[i];
const caixa = async () => (await cx('GET', '/api/cash/state')).body, dre = async () => (await adm('GET', '/api/dre')).body;
const L = (item, x = {}) => ({ id: 'z' + (++n), item, qty: 1, sent: true, ...x });
const put = (w, i, d) => w('PUT', '/api/doc/orders/' + i, { data: { taxa: false, ...d } });
const pay = (i, method, w = cx) => w('POST', `/api/orders/${i}/pay`, { method });
const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r; };
const papeis = () => { const db = new (require('better-sqlite3'))(path.join(process.env.DATA_DIR, 'restaurante.db'), { readonly: true }); const r = db.prepare('SELECT printer, text FROM print_jobs ORDER BY ts, rowid').all(); db.close(); return r; };

test.before(async () => {
  await app.start(0); base = 'http://127.0.0.1:' + app.server.address().port;
  adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'lagoa-83k' });
  for (const role of ['caixa', 'garcom']) await adm('POST', '/api/users', { name: role, login: role + '1', pass: 'praia-52x', role });
  cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'praia-52x' }); gc = mk(); await gc('POST', '/api/login', { login: 'garcom1', pass: 'praia-52x' });
  const a = await all(), c = a.cfg.main; c.tables = Array.from({ length: 30 }, (_, i) => 'Mesa ' + (i + 1));
  c.cfg.setores = ['cozinha', 'bar', 'caixa'].map(id => ({ id, ativo: true, cols: 48 })); c.cfg.couvert = { on: true, v: 10 };
  c.cfg.delivery = { on: true, retirada: true, minimo: 0, bairros: [{ name: 'Centro', fee: 6 }], entregadores: ['João'], ganho: { tipo: 'taxa' } };
  ok(await adm('PUT', '/api/doc/cfg/main', { data: c }));
  for (const i of ['m13', 'm12']) ok(await adm('PUT', '/api/doc/menu/' + i, { data: { ...a.menu[i], setor: 'bar' } }));
  for (const s of ['pao', 'bat', 'ref']) ok(await adm('PUT', '/api/doc/stock/' + s, { data: { ...a.stock[s], cost: 2 } }));
});
test.after(() => app.stop());

test('combo: estoque, escolha, preço, papel por setor e disponibilidade', async () => {
  const data = { name: 'Combo Bacon', cat: 'Combos', price: 40, combo: [{ q: 1, ops: ['m4'] }, { q: 2, ops: ['m10'] }, { n: 'Bebida', q: 1, ops: ['m13', 'm12', 'nao-existe', 'cb1'] }] };
  ok(await adm('PUT', '/api/doc/menu/cb1', { data })); const a = await all();
  assert.deepEqual(a.menu.cb1.combo[2].ops, ['m13', 'm12']);
  await put(cx, 'c1', { table: 'Mesa 1', lines: [L('cb1', { qty: 2, price: 1, mods: { cb: [null, null, { i: 'm12' }] } })] });
  const o = await order('c1'), b = await all(); assert.equal(o.lines[0].price, 40); assert.deepEqual(o.lines[0].mods.cb.map(x => x.i), ['m4', 'm10', 'm12']);
  assert.equal(b.stock.pao.qty, a.stock.pao.qty - 2); assert.equal(b.stock.bat.qty, Math.round((a.stock.bat.qty - 1.2) * 1000) / 1000); assert.equal(b.stock.lar.qty, a.stock.lar.qty - 8); assert.equal(b.stock.ref.qty, a.stock.ref.qty);
  const p = papeis(); const cz = p.find(x => x.printer === 'cozinha').text, bar = p.find(x => x.printer === 'bar').text;
  assert.match(cz, /X-Bacon/); assert.match(cz, /4x? .*Batata/); assert.doesNotMatch(cz, /Suco/); assert.match(bar, /Suco de laranja/);
  ok(await pay('c1', 'Pix')); assert.equal((await order('c1')).total, 80); assert.ok((await order('c1')).cmv > 0);
  assert.equal((await adm('PUT', '/api/doc/menu/cb2', { data: { name: 'x', price: 5, combo: [{ ops: ['nada'] }] } })).status, 400);
  await adm('POST', '/api/stock/pao/adjust', { set: 0 }); const pub = (await mk()('GET', '/api/public/menu')).body.items.find(x => x.id === 'cb1'); assert.equal(pub.max, 0); assert.equal(pub.combo.find(x => x.n === 'Bebida').ops.length, 2);
  await adm('POST', '/api/stock/pao/adjust', { set: 100 });
});
test('pausar um item não apaga a ficha técnica', async () => {
  const m = (await all()).menu.m4; delete m.recipe; m.stock = 'pao'; m.use = 1; ok(await adm('PUT', '/api/doc/menu/m4', { data: { ...m, off: false } })); assert.equal((await all()).menu.m4.recipe[0].stock, 'pao');
});
test('combo na nota fiscal vira os itens dele e soma o mesmo total; cortesia fica de fora', async () => {
  const m = new Map(Object.entries((await all()).menu)), o = { ...(await order('c1')) }; o.lines = [...o.lines, { id: 'k', item: 'm9', name: 'Peixe', price: 0, qty: 1, cort: { de: 68 } }];
  const nf = fiscal.buildNfce({ order: o, menuMap: m, cfgFiscal: { cnpj: '1', padrao: { ncm: '21069090' } }, tz: 'America/Sao_Paulo' });
  assert.equal(nf.items.length, 3); assert.equal(Math.round(nf.items.reduce((a, i) => a + i.valor_bruto, 0) * 100), 8000); assert.equal(nf.valor_total, 80);
  nf.items.forEach(i => assert.equal(Math.round(i.valor_unitario_comercial * i.quantidade_comercial * 100), Math.round(i.valor_bruto * 100)));
});
test('couvert: fora dos 10%, no papel, no lucro e no relatório', async () => {
  await put(gc, 'v1', { table: 'Mesa 2', taxa: true, lines: [L('m9')], couv: { n: 3, v: 999 } });                 // o valor vem dos Ajustes
  let o = await order('v1'); assert.deepEqual(o.couv, { n: 3, v: 10 });
  await put(gc, 'v1', { ...o, couv: { n: 4 } }); o = await order('v1'); assert.equal(o.couv.n, 4);
  const t = ok(await cx('POST', '/api/print/order/v1', { kind: 'conta' })).body.text; assert.match(t, /Couvert \(4 x/); assert.match(t, /114,80/);
  const d0 = await dre(); ok(await pay('v1', 'Crédito')); o = await order('v1'); assert.equal(o.total, 114.8); assert.equal(o.taxaV, 6.8); assert.equal(o.couvV, 40);
  const d1 = await dre(); assert.equal(d1.couvert - d0.couvert, 40); assert.equal(Math.round((d1.receita - d0.receita) * 100), 10800);
  const r = (await adm('GET', '/api/reports')).body.total; assert.equal(r.casa, d1.receita); assert.equal(r.couvert, 40); assert.equal(r.pessoas, 4);
  await put(cx, 'v2', { table: 'Balcão', lines: [L('m9')], couv: { n: 2 } }); assert.equal((await order('v2')).couv, undefined);
});
test('cortesia: gerente autoriza, divide a linha, não soma e dá para desfazer', async () => {
  const l = L('m9', { qty: 3 }); await put(cx, 'g1', { table: 'Mesa 3', taxa: true, lines: [l, L('m6', { sent: false })] });
  const c = b => cx('POST', '/api/orders/g1/courtesy', { line: l.id, motivo: 'Aniversário', auth: { login: 'admin', pass: 'lagoa-83k' }, ...b });
  assert.equal((await c({ auth: undefined })).status, 403); assert.equal((await c({ motivo: '' })).status, 400); assert.equal((await gc('POST', '/api/orders/g1/courtesy', {})).status, 403);
  ok(await c({ qty: 1 })); let o = await order('g1'); const k = o.lines.find(x => x.cort); assert.equal(o.lines.length, 3); assert.equal(k.price, 0); assert.equal(k.cort.de, 68);
  await put(cx, 'g1', { ...o, taxa: true, lines: o.lines.map(x => ({ ...x, price: 68 })) }); assert.equal((await order('g1')).lines.find(x => x.cort).price, 0);
  ok(await cx('POST', '/api/orders/g1/courtesy', { line: k.id, undo: true })); assert.equal((await order('g1')).lines.filter(x => x.cort).length, 0);
  ok(await c({ qty: 1 })); ok(await pay('g1', 'Pix')); o = await order('g1'); assert.equal(o.total, Math.round((136 + 15.6) * 110) / 100); assert.equal((await dre()).cortesias, 68);
});
test('fiado: limite, dívida, recebimento no caixa, estorno e permissões', async () => {
  ok(await cx('PUT', '/api/doc/customers/ana', { data: { name: 'Ana', lim: 9999, deb: -50 } })); let a = await cust('ana'); assert.deepEqual([a.lim, a.deb], [0, 0]);   // só o gerente libera
  const novo = async (i, t) => put(cx, i, { table: t, lines: [L('m9')], cust: 'ana' });
  await novo('f1', 'Mesa 4'); assert.match((await pay('f1', 'Fiado')).body.error, /não tem fiado liberado/);
  ok(await adm('PUT', '/api/doc/customers/ana', { data: { ...a, lim: '100,00' } })); const e0 = (await caixa()).esperado;
  ok(await pay('f1', 'Fiado')); assert.equal((await cust('ana')).deb, 68); assert.equal((await caixa()).esperado, e0);
  await novo('f2', 'Mesa 5'); assert.match((await pay('f2', 'Fiado')).body.error, /limite/);
  ok(await cx('POST', '/api/orders/f2/part', { method: 'Fiado', amount: 32 })); assert.equal((await cust('ana')).deb, 100);
  ok(await adm('POST', '/api/orders/f2/part/undo', {})); assert.equal((await cust('ana')).deb, 68);
  assert.equal((await cx('POST', '/api/fiado/ana/receive', { v: 100, how: 'Pix' })).status, 400);
  const rec = (await dre()).receita; ok(await cx('POST', '/api/fiado/ana/receive', { v: 20, how: 'Dinheiro', opid: 'r1' })); ok(await cx('POST', '/api/fiado/ana/receive', { v: 20, how: 'Dinheiro', opid: 'r1' }));
  assert.equal((await cust('ana')).deb, 48); assert.equal((await caixa()).esperado, e0 + 20); assert.equal((await dre()).receita, rec);            // não conta a venda de novo
  const m = (await cx('GET', '/api/fiado/ana')).body.movs; assert.equal(m.length, 2);
  assert.equal((await cx('POST', '/api/fiado/ana/undo', { mov: m.find(x => x.type === 'pagto').id })).status, 403); ok(await adm('POST', '/api/fiado/ana/undo', { mov: m.find(x => x.type === 'pagto').id })); assert.equal((await caixa()).esperado, e0);
  assert.equal((await adm('DELETE', '/api/doc/customers/ana')).status, 400);
  ok(await adm('POST', '/api/orders/f1/reopen', { motivo: 'erro' })); assert.equal((await cust('ana')).deb, 0); assert.equal((await gc('GET', '/api/fiado/ana')).status, 403);
  await put(cx, 'f3', { table: 'Mesa 6', lines: [L('m9')] }); assert.match((await pay('f3', 'Fiado')).body.error, /escolha o cliente/);
});
test('acerto de entregador: recebe as contas, paga o ganho e desfaz', async () => {
  const pedir = async (p, ip) => { const antes = new Set(Object.keys((await all()).orders)); ok(await mk()('POST', '/api/public/delivery', { kind: 'entrega', name: 'Bia', phone: '85912345678', bairro: 'Centro', address: 'Rua A, 10', pay: p, items: [{ id: 'm9', qty: 1 }] }, ip)); return Object.keys((await all()).orders).find(i => !antes.has(i)); };
  const [a, b, c] = [await pedir('Dinheiro', '1.1.1.1'), await pedir('Pix', '1.1.1.2'), await pedir('Dinheiro', '1.1.1.3')];
  for (const i of [a, b]) ok(await cx('POST', `/api/delivery/${i}/status`, { dst: 'saiu', courier: 'João' }));
  ok(await pay(b, 'Pix')); const e0 = (await caixa()).esperado, d0 = (await dre()).despTotal, g = (await cx('GET', '/api/couriers')).body;
  assert.deepEqual(g.itens.map(x => [x.id, x.pago, x.falta, x.ganho]), [[a, false, 74, 6], [b, true, 0, 6]]);
  const S = x => cx('POST', '/api/couriers/settle', { courier: 'João', itens: [{ id: a, method: 'Dinheiro' }, { id: b }], extra: 10, ...x });
  for (const x of [{ itens: [] }, { itens: [{ id: a }] }, { itens: [{ id: c, method: 'Pix' }] }, { itens: [{ id: a, method: 'Pix' }, { id: a, method: 'Pix' }] }, { courier: 'Zé' }]) assert.equal((await S(x)).status, 400);
  assert.equal((await order(a)).status, 'aberto');
  const r = ok(await S({})).body.acerto; assert.deepEqual([r.n, r.dinheiro, r.ganho], [2, 74, 22]);
  assert.equal((await order(a)).status, 'pago'); assert.equal((await caixa()).esperado, e0 + 74 - 22); assert.equal((await dre()).despesas.Entregadores, 22); assert.equal((await S({})).status, 400);
  assert.equal((await cx('POST', '/api/couriers/undo', { id: r.id })).status, 403); ok(await adm('POST', '/api/couriers/undo', { id: r.id }));
  assert.equal((await caixa()).esperado, e0 + 74); assert.equal((await dre()).despTotal, d0); assert.equal((await cx('GET', '/api/couriers')).body.itens.length, 2);
});
