'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-peso-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
const printing = require('../printing');
const fiscal = require('../fiscal');

test('venda por peso: quantidade em kg, total, estoque, impressão, nota e fora do público', async () => {
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
    const adm = mk(), pub = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
    const put = (c, id, data) => adm('PUT', `/api/doc/${c}/${id}`, { data });
    await put('stock', 'arroz', { id: 'arroz', name: 'Comida self-service', unit: 'kg', qty: 5, min: 1, cost: 20 });
    let r = await put('menu', 'kg1', { id: 'kg1', cat: 'Self-service', name: 'Prato por kg', price: 59.9, recipe: [{ stock: 'arroz', qty: 1 }], peso: true, tamanhos: [{ n: 'P', p: 1 }], meio: true });
    assert.equal(r.body.docs[0].data.peso, true); assert.deepEqual(r.body.docs[0].data.tamanhos, []); assert.equal(r.body.docs[0].data.meio, false);

    const put2 = async (lines, id) => { const x = await put('orders', id, { id, table: 'Balcão', taxa: false, lines }); assert.equal(x.status, 200); return x.body.docs[0].data; };
    let o = await put2([{ id: 'a', item: 'kg1', qty: 0.4524 }, { id: 'b', item: 'kg1', qty: 0 }, { id: 'c', item: 'kg1', qty: 999 }], 'p1');
    assert.deepEqual(o.lines.map(l => [l.qty, l.un]), [[0.452, 'kg'], [0.001, 'kg'], [50, 'kg']]);
    // item comum continua inteiro
    o = await put2([{ id: 'a', item: 'm7', qty: 2.9 }, { id: 'k', item: 'kg1', qty: 0.452 }], 'p2');
    assert.equal(o.lines[0].qty, 2); assert.equal(o.lines[0].un, undefined);
    // linha ainda não enviada: trocar o peso mantém kg
    o = await put('orders', 'p2', { ...o, lines: o.lines.map(l => l.item === 'kg1' ? { ...l, qty: 0.6 } : l) }).then(x => x.body.docs[0].data);
    assert.equal(o.lines[1].qty, 0.6);
    // enviar: baixa de estoque fracionada e total sem erro de centavos
    o = await put('orders', 'p2', { ...o, lines: o.lines.map(l => ({ ...l, sent: true })) }).then(x => x.body.docs[0].data);
    assert.equal((await adm('GET', '/api/all')).body.stock.arroz.qty, 4.4);
    const pay = await adm('POST', '/api/orders/p2/pay', { method: 'Pix' });
    assert.equal(pay.status, 200);
    const paid = pay.body.docs.find(d => d.col === 'orders').data;
    assert.equal(paid.total, Math.round((2 * 32 + 0.6 * 59.9) * 100) / 100);   // 64 + 35,94 (sem taxa no Balcão)
    assert.equal(paid.cmv, 12);                                                   // 0,6 kg x R$ 20

    // impressão e nota
    const l = { qty: 0.452, un: 'kg', name: 'Prato por kg', price: 59.9 };
    assert.match(printing.conta({ id: 'x', table: 'Balcão', lines: [l] }, { sub: 27.07, taxa: 0, desc: 0, fee: 0, total: 27.07 }, 'T', 'conta', 48, 'cp860').text(), /0,452 kg Prato por kg/);
    const nf = fiscal.buildNfce({ order: { lines: [{ ...l, item: 'kg1' }], desc: 0, total: 27.07, id: 'x' }, menuMap: new Map(), cfgFiscal: { cnpj: '12345678000195', padrao: { ncm: '21069090', cfop: '5102', origem: '0', cst: '102' }, regime: 'mei', ambiente: 'homologacao' }, cpf: '', now: Date.now() });
    const it = nf.items[0]; assert.equal(it.unidade_comercial, 'KG'); assert.equal(it.quantidade_comercial, 0.452); assert.equal(Number(it.valor_bruto), 27.07);

    // público não enxerga nem aceita item por peso
    const pm = (await pub('GET', '/api/public/menu')).body;
    assert.ok(!pm.items.some(i => i.id === 'kg1'));
    r = await pub('POST', '/api/public/order', { table: pm.tables[0], items: [{ id: 'kg1', qty: 1 }] });
    assert.equal(r.status, 400);
  } finally { await app.stop(); }
});
