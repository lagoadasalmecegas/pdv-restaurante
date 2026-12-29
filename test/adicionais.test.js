'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-mods-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
const printing = require('../printing');

test('adicionais, retiradas e observação: preço do servidor, QR, delivery, comanda', async () => {
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
    const adm = mk(), pub = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });

    // cadastro: adicionais com preço e retiradas; preço negativo vira 0 e linhas vazias somem
    const all = (await adm('GET', '/api/all')).body;
    const item = { ...all.menu.m7, extras: [{ n: 'Bacon', p: 4 }, { n: 'Queijo', p: '3,5' }, { n: '', p: 9 }, { n: 'Grátis?', p: -5 }], sem: ['Cebola', '  ', 'Tomate'] };
    let r = await adm('PUT', '/api/doc/menu/m7', { data: item });
    assert.equal(r.status, 200);
    const m7 = r.body.docs[0].data;
    assert.deepEqual(m7.extras.map(x => [x.n, x.p]), [['Bacon', 4], ['Queijo', 3.5], ['Grátis?', 0]]);   // vírgula decimal é aceita; preço negativo vira 0
    assert.deepEqual(m7.sem, ['Cebola', 'Tomate']);
    // editar sem mandar extras mantém os existentes
    const keep = { ...m7 }; delete keep.extras; delete keep.sem;
    r = await adm('PUT', '/api/doc/menu/m7', { data: keep });
    assert.equal(r.body.docs[0].data.extras.length, 3);

    // comanda: servidor recalcula o preço; adicional inventado é ignorado; mesmo com preço falso do aparelho
    const line = { id: 'l1', item: 'm7', qty: 2, price: 1, mods: { add: [{ n: 'Bacon', p: 0 }, { n: 'Foguete', p: 0 }], sem: ['Cebola', 'Alface'], obs: '  ao   ponto ' } };
    r = await adm('PUT', '/api/doc/orders/o1', { data: { id: 'o1', table: 'Balcão', lines: [line] } });
    assert.equal(r.status, 200);
    let l = r.body.docs[0].data.lines[0];
    assert.equal(l.price, 36); assert.deepEqual(l.mods, { add: [{ n: 'Bacon', p: 4 }], sem: ['Cebola'], obs: 'ao ponto' });
    // linha ainda não enviada pode ter os adicionais trocados
    const o1 = r.body.docs[0].data;
    r = await adm('PUT', '/api/doc/orders/o1', { data: { ...o1, lines: [{ ...l, mods: { obs: 'sem sal' } }] } });
    l = r.body.docs[0].data.lines[0];
    assert.equal(l.price, 32); assert.deepEqual(l.mods, { obs: 'sem sal' });
    // linha enviada não muda mais
    const o2 = r.body.docs[0].data;
    r = await adm('PUT', '/api/doc/orders/o1', { data: { ...o2, lines: [{ ...l, sent: true }] } });
    const sent = r.body.docs[0].data.lines[0];
    assert.equal(sent.sent, true);
    const o3 = r.body.docs[0].data;
    r = await adm('PUT', '/api/doc/orders/o1', { data: { ...o3, lines: [{ ...sent, price: 1, mods: { add: [{ n: 'Bacon' }] } }] } });
    assert.equal(r.body.docs[0].data.lines[0].price, 32); assert.deepEqual(r.body.docs[0].data.lines[0].mods, { obs: 'sem sal' });

    // texto da comanda e da conta
    const sample = { id: 'x', table: 'Mesa 1', lines: [{ qty: 2, name: 'X-Bacon', price: 36, mods: { add: [{ n: 'Bacon', p: 4 }], sem: ['Cebola'], obs: 'ao ponto' } }] };
    const t = printing.comanda(sample, sample.lines, 'Cozinha', {}, 48, 'cp860').text();
    assert.match(t, /2x X-Bacon/); assert.match(t, /\+ Bacon/); assert.match(t, /SEM Cebola/); assert.match(t, /OBS: ao ponto/);
    assert.match(printing.conta(sample, { sub: 72, taxa: 0, desc: 0, fee: 0, total: 72 }, 'Teste', 'conta', 48, 'cp860').text(), /\+ Bacon/);

    // público: o cardápio traz as opções; pedido QR com mods tem o preço certo e agrupa por combinação
    const pm = (await pub('GET', '/api/public/menu')).body;
    assert.equal(pm.items.find(i => i.id === 'm7').extras[0].n, 'Bacon');
    const mesa = pm.tables[0];
    r = await pub('POST', '/api/public/order', { table: mesa, items: [{ id: 'm7', qty: 1, mods: { add: [{ n: 'Queijo' }, { n: 'Bacon' }] } }, { id: 'm7', qty: 1, mods: { add: [{ n: 'Bacon' }, { n: 'Queijo' }] } }, { id: 'm7', qty: 1 }] });
    assert.equal(r.status, 200);
    const ordQr = Object.values((await adm('GET', '/api/all')).body.orders).find(o => o.table === mesa);
    assert.equal(ordQr.lines.length, 2);
    assert.deepEqual(ordQr.lines.map(x => [x.qty, x.price]).sort(), [[1, 32], [2, 39.5]]);

    // delivery com mods: total e acompanhamento
    const cfg = (await adm('GET', '/api/all')).body.cfg.main;
    cfg.cfg.delivery = { on: true, retirada: true, minimo: 0, tempo: '', whatsapp: '', bairros: [{ name: 'Centro', fee: 5 }], entregadores: [] };
    await adm('PUT', '/api/doc/cfg/main', { data: cfg });
    r = await pub('POST', '/api/public/delivery', { kind: 'entrega', name: 'Ana', phone: '(98) 91234-5678', bairro: 'Centro', address: 'Rua A, 1', pay: 'Pix', items: [{ id: 'm7', qty: 2, mods: { add: [{ n: 'Bacon' }], sem: ['Tomate'], obs: 'bem passado' } }] });
    assert.equal(r.status, 200); assert.equal(r.body.total, 77);   // 2 x 36 + 5
    const tr = await pub('GET', '/api/public/track/' + r.body.track);
    assert.equal(tr.body.lines[0].mods.obs, 'bem passado');
  } finally { await app.stop(); }
});
