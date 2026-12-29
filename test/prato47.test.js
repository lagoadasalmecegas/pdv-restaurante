'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-prato-'));
process.env.DATA_DIR = DATA; process.env.ADMIN_PASS = 'lagoa-83k'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
let base, cookie = '';
const req = async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json().catch(() => null) };
};
const put = async (c, id, data) => { const r = await req('PUT', '/api/doc/' + c + '/' + id, { data: { id, ...data } }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.docs.find(d => d.id === id).data; };
test('ingrediente sem controle conta no custo, não baixa e não trava a venda', async t => {
  t.after(() => app.stop && app.stop());
  await app.start(0); base = 'http://127.0.0.1:' + app.server.address().port;
  await req('POST', '/api/login', { login: 'admin', pass: 'lagoa-83k' });
  let s = await put('stock', 'tila', { name: 'Tilápia', unit: 'kg', qty: 0, min: 0, cost: 25, livre: true });
  assert.equal(s.livre, true);
  await put('menu', 'peixe', { cat: 'PEIXE', name: 'Tilápia frita', price: 160, recipe: [{ stock: 'tila', qty: 1.2 }] });
  const max = async () => (await req('GET', '/api/public/menu')).body.items.find(x => x.id === 'peixe').max;
  assert.equal(await max(), 999);
  /* quem não manda o campo (tela antiga aberta) não religa o controle sem querer */
  s = await put('stock', 'tila', { name: 'Tilápia', unit: 'kg', min: 0, cost: 26 }); assert.equal(s.livre, true);
  /* ligar o controle passa a valer a quantidade */
  s = await put('stock', 'tila', { name: 'Tilápia', unit: 'kg', min: 0, cost: 26, livre: false }); assert.equal(s.livre, undefined);
  assert.equal(await max(), 0);
  await req('POST', '/api/stock/tila/adjust', { set: 6 }); assert.equal(await max(), 5);
});
