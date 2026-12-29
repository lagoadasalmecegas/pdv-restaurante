'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-ficha-'));
process.env.DATA_DIR = DATA; process.env.ADMIN_PASS = 'lagoa-83k'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
let base, cookie = '';
const req = async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json().catch(() => null) };
};
const doc = (c, id, data) => req('PUT', '/api/doc/' + c + '/' + id, { data: { id, ...data } });
const put = async (c, id, data) => { const r = await doc(c, id, data); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.docs.find(d => d.id === id).data; };
const all = async () => (await req('GET', '/api/all')).body;
const perto = (a, b, t) => assert.ok(Math.abs(a - b) < 1e-6, (t || '') + ' esperado ' + b + ', veio ' + a);
test('ficha completa: perda, receita da casa, embalagem só na entrega, cancelamento e rendimento', async t => {
  t.after(() => app.stop && app.stop());
  await app.start(0); base = 'http://127.0.0.1:' + app.server.address().port;
  await req('POST', '/api/login', { login: 'admin', pass: 'lagoa-83k' });
  await put('stock', 'tila', { name: 'Tilápia', unit: 'kg', qty: 10, min: 0, cost: 25 });
  await put('stock', 'tom', { name: 'Tomate', unit: 'kg', qty: 8, min: 0, cost: 6 });
  await put('stock', 'cx', { name: 'Marmita', unit: 'un', qty: 30, min: 0, cost: 1.5 });
  /* 4 kg de tomate rendem 5 l de molho: R$ 4,80 o litro */
  let m = await put('stock', 'molho', { name: 'Molho da casa', unit: 'l', base: { rend: 5, itens: [{ stock: 'tom', qty: 4 }], modo: 'Cozinhe' } });
  assert.equal(m.livre, true); assert.equal(m.base.rend, 5);
  await put('stock', 'rose', { name: 'Molho rosé', unit: 'l', base: { rend: 2, itens: [{ stock: 'molho', qty: 1 }] } });
  /* não pode usar a si mesma, nem por dentro de outra */
  assert.equal((await doc('stock', 'molho', { name: 'Molho da casa', unit: 'l', base: { rend: 5, itens: [{ stock: 'rose', qty: 1 }] } })).status, 400);
  assert.equal((await doc('stock', 'molho', { name: 'Molho da casa', unit: 'l', base: { rend: 0, itens: [{ stock: 'tom', qty: 1 }] } })).status, 400);
  /* tela antiga, que não conhece a receita, não a apaga */
  assert.equal((await put('stock', 'molho', { name: 'Molho da casa', unit: 'l' })).base.itens.length, 1);
  /* 800 g limpos com 80% de aproveitamento = 1 kg; mais 60 ml de molho e 100 ml de rosé (50 ml de molho) */
  const p = await put('menu', 'peixe', { cat: 'Peixe', name: 'Tilápia', price: 100, rend: 10, recipe: [{ stock: 'tila', qty: 1, ap: 0.8 }, { stock: 'molho', qty: 0.06 }, { stock: 'rose', qty: 0.1 }], emb: [{ stock: 'cx', qty: 1 }], prep: { tempo: '25 min', modo: 'Frite', mont: 'Limão ao lado' } });
  assert.equal(p.rend, 10); assert.equal(p.recipe[0].ap, 0.8); assert.equal(p.prep.tempo, '25 min'); assert.equal(p.emb.length, 1);
  assert.equal((await req('GET', '/api/public/menu')).body.items.find(x => x.id === 'peixe').max, 10);
  assert.ok(!JSON.stringify((await req('GET', '/api/public/menu')).body).includes('Frite'));
  /* salão: sem embalagem */
  let r = await doc('orders', 'o1', { table: 'Mesa 1', status: 'aberto', createdAt: Date.now(), taxa: false, desc: 0, lines: [{ id: 'l1', item: 'peixe', name: 'Tilápia', price: 100, qty: 2, sent: true, st: 'novo' }] });
  assert.equal(r.status, 200);
  let s = (await all()).stock; perto(s.tila.qty, 8, 'tilápia'); perto(s.tom.qty, 8 - 2 * 0.11 * 0.8, 'tomate'); assert.equal(s.cx.qty, 30);
  r = await req('POST', '/api/orders/o1/pay', { method: 'Pix' }); assert.equal(r.status, 200);
  assert.equal(r.body.docs.find(d => d.col === 'orders').data.cmv, 51.06);     /* 2 × (25 + 0,528 → 25,53) */
  /* entrega: com embalagem, e cancelar devolve tudo */
  const cfg = (await all()).cfg.main; assert.equal(cfg.cfg.cmvAlvo === undefined || cfg.cfg.cmvAlvo === 30, true);
  cfg.cfg.delivery = { on: true, retirada: true, minimo: 0, bairros: [{ name: 'Centro', fee: 6 }], entregadores: [] };
  assert.equal((await req('PUT', '/api/doc/cfg/main', { data: cfg })).status, 200);
  r = await req('POST', '/api/public/delivery', { kind: 'entrega', name: 'Maria', phone: '(98) 91234-5678', bairro: 'Centro', address: 'Rua das Flores, 10', pay: 'Pix', items: [{ id: 'peixe', qty: 3 }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let a = await all(); perto(a.stock.cx.qty, 27); perto(a.stock.tila.qty, 5);
  const o = Object.values(a.orders).find(x => x.kind);
  r = await req('POST', '/api/delivery/' + o.id + '/cancel', { motivo: 'cliente desistiu' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  a = await all(); perto(a.stock.cx.qty, 30); perto(a.stock.tila.qty, 8); perto(a.stock.tom.qty, 8 - 2 * 0.11 * 0.8);
  /* mudar a receita da casa muda o prato na hora; excluir não quebra */
  await put('stock', 'molho', { name: 'Molho da casa', unit: 'l', base: { rend: 5, itens: [{ stock: 'tom', qty: 500 }] } });
  assert.equal((await req('GET', '/api/public/menu')).body.items.find(x => x.id === 'peixe').max, 0);
  assert.equal((await req('DELETE', '/api/doc/stock/molho')).status, 200);
  assert.equal((await req('GET', '/api/public/menu')).body.items.find(x => x.id === 'peixe').max, 8);
  /* tela antiga salva sem os campos novos: nada se perde */
  const v = await put('menu', 'peixe', { cat: 'Peixe', name: 'Tilápia', price: 110 });
  assert.equal(v.rend, 10); assert.equal(v.prep.modo, 'Frite'); assert.equal(v.emb.length, 1); assert.equal(v.recipe[0].ap, 0.8);
});
