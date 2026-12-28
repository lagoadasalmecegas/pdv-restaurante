'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-custo-'));
process.env.DATA_DIR = DATA;
process.env.ADMIN_PASS = 'admin-123';
process.env.BACKUP_HOUR = '23';
const app = require('../server');

let base;
function client() {
  let cookie = '';
  const c = {
    async req(method, url, body) {
      const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
      let j = null; try { j = await r.json(); } catch (e) { /* sem corpo */ }
      return { status: r.status, body: j };
    },
    login: (l, p) => c.req('POST', '/api/login', { login: l, pass: p }),
  };
  return c;
}
const uidn = () => Math.random().toString(36).slice(2, 9);

test('ficha técnica baixa cada ingrediente, calcula o custo e limita o cardápio público', async () => {
  await app.start(0);
  base = 'http://127.0.0.1:' + app.server.address().port;
  const admin = client(); await admin.login('admin', 'admin-123');
  // dois insumos com custo
  let r = await admin.req('PUT', '/api/doc/stock/carne', { data: { id: 'carne', name: 'Carne', unit: 'kg', qty: 2, min: 1, cost: 40 } });
  assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.cost, 40);
  await admin.req('PUT', '/api/doc/stock/queijo', { data: { id: 'queijo', name: 'Queijo', unit: 'kg', qty: 1, min: 0.2, cost: 50 } });
  // item com ficha: 0,2 kg de carne + 0,05 kg de queijo = R$ 10,50 de custo; insumo inexistente é descartado
  r = await admin.req('PUT', '/api/doc/menu/burger', { data: { id: 'burger', cat: 'Lanches', name: 'Burger', price: 30, recipe: [{ stock: 'carne', qty: 0.2 }, { stock: 'queijo', qty: 0.05 }, { stock: 'fantasma', qty: 1 }, { stock: 'carne', qty: 0 }] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.docs[0].data.recipe, [{ stock: 'carne', qty: 0.2 }, { stock: 'queijo', qty: 0.05 }]);
  // cardápio público: o limite vem do ingrediente mais escasso (queijo: 1/0,05 = 20; carne: 2/0,2 = 10)
  const pub = await (await fetch(base + '/api/public/menu')).json();
  assert.equal(pub.items.find(i => i.id === 'burger').max, 10);
  // vende 3: baixa 0,6 kg de carne e 0,15 kg de queijo; CMV = 3 x 10,50
  const o = { id: uidn(), table: 'Mesa 1', lines: [{ id: uidn(), item: 'burger', name: 'x', price: 1, qty: 3, sent: false, st: 'rascunho' }], status: 'aberto', createdAt: Date.now(), taxa: false, desc: 0, buggy: '', cust: '' };
  assert.equal((await admin.req('PUT', `/api/doc/orders/${o.id}`, { data: o })).status, 200);
  r = await admin.req('POST', `/api/orders/${o.id}/pay`, { method: 'Pix' });
  assert.equal(r.status, 200); const pd = (r.body.doc || r.body.docs.find(d => d.col === 'orders').data); assert.equal(pd.cmv, 31.5); assert.equal(pd.total, 90);
  const all = (await admin.req('GET', '/api/all')).body;
  assert.equal(all.stock.carne.qty, 1.4); assert.equal(all.stock.queijo.qty, 0.85);
  // sem estoque suficiente a linha é recusada no cardápio público (carne 1,4 / 0,2 = 7)
  assert.equal((await fetch(base + '/api/public/menu').then(x => x.json())).items.find(i => i.id === 'burger').max, 7);
  // itens antigos (um insumo só, sem recipe) seguem funcionando: o Café do cardápio inicial baixa o café em grão
  const m0 = all.menu.m0; assert.ok(m0.stock && !m0.recipe);
  app.stop(); fs.rmSync(DATA, { recursive: true, force: true });
});
