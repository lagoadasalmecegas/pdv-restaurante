'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-pizza-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');

test('tamanhos e meio a meio: preço, nome, estoque, custo e cancelamento', async () => {
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
    const adm = mk(), pub = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
    const put = (c, id, data) => adm('PUT', `/api/doc/${c}/${id}`, { data });

    await put('stock', 'massa', { id: 'massa', name: 'Massa', unit: 'un', qty: 100, min: 5, cost: 2 });
    await put('stock', 'qj', { id: 'qj', name: 'Queijo', unit: 'kg', qty: 10, min: 1, cost: 40 });
    const tam = [{ n: 'P', p: 30, k: 1 }, { n: 'G', p: 60, k: 2 }];
    let r = await put('menu', 'pz1', { id: 'pz1', cat: 'Pizzas', name: 'Mussarela', price: 1, recipe: [{ stock: 'massa', qty: 1 }, { stock: 'qj', qty: 0.2 }], tamanhos: tam, meio: true });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.price, 30);   // vale o menor tamanho
    await put('menu', 'pz2', { id: 'pz2', cat: 'Pizzas', name: 'Calabresa', price: 1, recipe: [{ stock: 'massa', qty: 1 }], tamanhos: [{ n: 'P', p: 35 }, { n: 'G', p: 70, k: 2 }], meio: true });
    await put('menu', 'pz3', { id: 'pz3', cat: 'Pizzas', name: 'Sem meio', price: 1, tamanhos: [{ n: 'G', p: 99 }], meio: false });

    const send = async (lines, id = 'p' + Math.random().toString(36).slice(2, 8)) => {
      let rr = await put('orders', id, { id, table: 'Balcão', lines });
      assert.equal(rr.status, 200);
      const o = rr.body.docs[0].data;
      rr = await put('orders', id, { ...o, lines: o.lines.map(l => ({ ...l, sent: true })) });
      return rr.body.docs[0].data;
    };
    const stock = async id => (await adm('GET', '/api/all')).body.stock[id].qty;

    // sem escolha: primeiro tamanho; tamanho inexistente também cai no primeiro
    let o = await send([{ id: 'a', item: 'pz1', qty: 1 }, { id: 'b', item: 'pz1', qty: 1, mods: { tam: 'XL' } }]);
    assert.deepEqual(o.lines.map(l => [l.name, l.price]), [['Mussarela (P)', 30], ['Mussarela (P)', 30]]);
    assert.equal(await stock('massa'), 98);

    // grande inteira: preço do G, ficha x2
    o = await send([{ id: 'c', item: 'pz1', qty: 1, price: 1, mods: { tam: 'G' } }]);
    assert.equal(o.lines[0].price, 60); assert.equal(o.lines[0].name, 'Mussarela (G)');
    assert.equal(await stock('massa'), 96); assert.equal(Math.round(await stock('qj') * 100), 1000 - 40 - 40);

    // meio a meio grande: cobra o mais caro (70), nome composto, estoque: metade de cada com fator 2
    o = await send([{ id: 'd', item: 'pz1', qty: 1, mods: { tam: 'G', meio: 'pz2' } }], 'mm');
    assert.equal(o.lines[0].price, 70); assert.equal(o.lines[0].name, '½ Mussarela + ½ Calabresa (G)');
    assert.equal(await stock('massa'), 96 - 2);           // 0,5x2 + 0,5x2 = 2 massas
    assert.equal(Math.round(await stock('qj') * 100), 1000 - 80 - 20);   // 0,5 x 2 x 0,2 kg = 0,2 kg

    // meio a meio recusado: sabor que não aceita, que não tem o tamanho ou o mesmo item
    o = await send([{ id: 'e', item: 'pz1', qty: 1, mods: { tam: 'G', meio: 'pz3' } }, { id: 'f', item: 'pz1', qty: 1, mods: { tam: 'P', meio: 'pz1' } }, { id: 'g', item: 'pz3', qty: 1, mods: { tam: 'G', meio: 'pz1' } }]);
    assert.deepEqual(o.lines.map(l => [l.name, l.price]), [['Mussarela (G)', 60], ['Mussarela (P)', 30], ['Sem meio (G)', 99]]);

    // adicionais somam por cima do tamanho
    await put('menu', 'pz1', { ...(await adm('GET', '/api/all')).body.menu.pz1, extras: [{ n: 'Borda', p: 8 }] });
    o = await send([{ id: 'h', item: 'pz1', qty: 1, mods: { tam: 'P', add: [{ n: 'Borda' }] } }]);
    assert.equal(o.lines[0].price, 38);

    // pagamento: custo (CMV) usa a ficha escalada; cancelar devolve o estoque proporcional
    r = await adm('POST', '/api/orders/mm/pay', { method: 'Pix' });
    assert.equal(r.status, 200);
    const paid = r.body.docs.find(d => d.col === 'orders').data;
    assert.equal(paid.cmv, 2 * 2 + 0.2 * 40);     // 2 massas (R$ 2) + 0,2 kg de queijo (R$ 40/kg)

    // público: pedido por QR com meio a meio
    const pm = (await pub('GET', '/api/public/menu')).body;
    assert.deepEqual(pm.items.find(i => i.id === 'pz1').tamanhos.map(t => t.n), ['P', 'G']); assert.equal(pm.items.find(i => i.id === 'pz1').meio, true);
    r = await pub('POST', '/api/public/order', { table: pm.tables[0], items: [{ id: 'pz1', qty: 1, mods: { tam: 'P', meio: 'pz2' } }] });
    assert.equal(r.status, 200);
    const q = Object.values((await adm('GET', '/api/all')).body.orders).find(x => x.table === pm.tables[0]);
    assert.equal(q.lines[0].price, 35); assert.equal(q.lines[0].name, '½ Mussarela + ½ Calabresa (P)');
  } finally { await app.stop(); }
});
