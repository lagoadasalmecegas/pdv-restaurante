'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-x40-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');

test('cupons, pontos, comissão do garçom, fotos e reservas', async () => {
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; const raw = Buffer.from(await r.arrayBuffer()); let j = null; try { j = JSON.parse(raw.toString()); } catch (e) {} return { status: r.status, body: j, raw, headers: r.headers }; }; };
    const adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
    await adm('POST', '/api/users', { name: 'Gar', login: 'garcom1', pass: 'sal-e-mar7', role: 'garcom' });
    await adm('POST', '/api/users', { name: 'Caixa', login: 'caixa1', pass: 'sal-e-mar7', role: 'caixa' });
    const gc = mk(); await gc('POST', '/api/login', { login: 'garcom1', pass: 'sal-e-mar7' });
    const cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'sal-e-mar7' });
    let a0 = (await adm('GET', '/api/all')).body; const mesas = a0.cfg.main.tables;
    // config: comissão 10% e pontos 1/real, 50 pts = R$ 5
    const cfg = a0.cfg.main; cfg.cfg.comGarcom = 10; cfg.cfg.fid = { on: true, ptsReal: 1, resgPts: 50, resgVal: 5 };
    assert.equal((await adm('PUT', '/api/doc/cfg/main', { data: cfg })).status, 200);
    await adm('PUT', '/api/doc/menu/m7', { data: { ...a0.menu.m7, price: 100 } });

    // cupons
    assert.equal((await cx('PUT', '/api/doc/coupons/c1', { data: { code: 'bem10', kind: 'pct', v: 10 } })).status, 403);
    assert.equal((await adm('PUT', '/api/doc/coupons/c1', { data: { code: 'x', kind: 'pct', v: 10 } })).status, 400);
    assert.equal((await adm('PUT', '/api/doc/coupons/c1', { data: { code: 'bem-10', kind: 'pct', v: 150 } })).status, 400);
    let r = await adm('PUT', '/api/doc/coupons/c1', { data: { code: 'bem-10', kind: 'pct', v: 10, max: 1, used: 99 } });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.code, 'BEM10'); assert.equal(r.body.docs[0].data.used, 0);
    assert.equal((await adm('PUT', '/api/doc/coupons/c2', { data: { code: 'BEM10', kind: 'val', v: 5 } })).status, 400);
    assert.ok((await cx('GET', '/api/all')).body.coupons);

    // cliente + venda do garçom
    await cx('PUT', '/api/doc/customers/cl1', { data: { id: 'cl1', name: 'Ana', phone: '', obs: '', pts: 9999 } });
    assert.equal((await adm('GET', '/api/all')).body.customers.cl1.pts, 0);
    await gc('PUT', '/api/doc/orders/o1', { data: { id: 'o1', table: mesas[0], lines: [{ id: 'l1', item: 'm7', qty: 1 }] } });
    let o = (await adm('GET', '/api/all')).body.orders.o1; assert.equal(o.waiter, 'Gar');
    await adm('PUT', '/api/doc/orders/o1', { data: { ...o, cust: 'cl1' } });
    assert.equal((await gc('POST', '/api/orders/o1/coupon', { code: 'BEM10' })).status, 403);
    assert.equal((await cx('POST', '/api/orders/o1/coupon', { code: 'NAOEXISTE' })).status, 400);
    r = await cx('POST', '/api/orders/o1/coupon', { code: 'bem10' });
    assert.equal(r.status, 200); o = r.body.docs.find(d => d.col === 'orders').data; assert.equal(o.desc, 10); assert.equal(o.cupom.v, 10);
    // reaplicar o mesmo cupom não soma duas vezes
    r = await cx('POST', '/api/orders/o1/coupon', { code: 'BEM10' }); assert.equal(r.body.docs[0].data.desc, 10);
    // o garçom editando a comanda não derruba o cupom
    o = (await adm('GET', '/api/all')).body.orders.o1;
    assert.equal(o.cupom.code, 'BEM10'); assert.equal(o.waiter, 'Gar');
    // pagar: total 90 + taxa 10% do subtotal? (taxa de mesa) -> usa o total do servidor
    r = await cx('POST', '/api/orders/o1/pay', { method: 'Pix' });
    assert.equal(r.status, 200); o = r.body.docs.find(d => d.col === 'orders').data;
    assert.equal(o.comG, 9); assert.equal(o.ptsG, 90);
    let all = (await adm('GET', '/api/all')).body;
    assert.equal(all.coupons.c1.used, 1); assert.equal(all.customers.cl1.pts, 90);
    // cupom esgotado
    await gc('PUT', '/api/doc/orders/o2', { data: { id: 'o2', table: mesas[1], lines: [{ id: 'l2', item: 'm7', qty: 1 }] } });
    assert.equal((await cx('POST', '/api/orders/o2/coupon', { code: 'BEM10' })).status, 400);

    // resgate de pontos
    await adm('PUT', '/api/doc/orders/o2', { data: { ...(await adm('GET', '/api/all')).body.orders.o2, cust: 'cl1' } });
    r = await cx('POST', '/api/orders/o2/redeem', { n: 1 });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.desc, 5);
    assert.equal((await cx('POST', '/api/orders/o2/redeem', { n: 5 })).status, 400);       // 250 pts > 90
    r = await cx('POST', '/api/orders/o2/pay', { method: 'Dinheiro' }); assert.equal(r.status, 200);
    all = (await adm('GET', '/api/all')).body;
    assert.equal(all.customers.cl1.pts, 90 - 50 + 95);
    // estorno devolve pontos
    r = await adm('POST', '/api/orders/o2/reopen', { motivo: 'teste de estorno' }); assert.equal(r.status, 200);
    assert.equal((await adm('GET', '/api/all')).body.customers.cl1.pts, 90);
    // remover desconto
    r = await cx('POST', '/api/orders/o2/discount-clear', {}); assert.equal(r.body.docs[0].data.desc, 0);

    // comissão e DRE
    const ym = new Date().toLocaleDateString('en-CA').slice(0, 7);
    const cm = (await adm('GET', '/api/comissao?month=' + ym)).body;
    assert.equal(cm.lista[0].name, 'Gar'); assert.equal(cm.lista[0].comissao, 9); assert.equal(cm.pct, 10);
    assert.equal((await cx('GET', '/api/comissao')).status, 403);
    assert.equal((await adm('GET', '/api/dre?month=' + ym)).body.comG, 9);

    // delivery com cupom
    await adm('PUT', '/api/doc/coupons/c3', { data: { code: 'ENTREGA5', kind: 'val', v: 5 } });
    r = await fetch(base + '/api/public/coupon', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'entrega5', sub: 50 }) });
    assert.equal((await r.json()).desc, 5);
    r = await fetch(base + '/api/public/coupon', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'zzzz', sub: 50 }) });
    assert.equal(r.status, 400);

    // fotos
    const jpg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(400, 7), Buffer.from([0xFF, 0xD9])]);
    assert.equal((await cx('POST', '/api/menu/m7/foto', { img: 'data:image/jpeg;base64,' + jpg.toString('base64') })).status, 403);
    assert.equal((await adm('POST', '/api/menu/m7/foto', { img: 'data:image/png;base64,AAAA' })).status, 400);
    r = await adm('POST', '/api/menu/m7/foto', { img: 'data:image/jpeg;base64,' + jpg.toString('base64') });
    assert.equal(r.status, 200); assert.ok(r.body.docs[0].data.foto);
    r = await fetch(base + '/foto/m7'); assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/jpeg');
    assert.equal((await fetch(base + '/foto/..%2Fx')).status, 404);
    // salvar o item de novo pelo cardápio não perde a foto
    const m = (await adm('GET', '/api/all')).body.menu.m7;
    await adm('PUT', '/api/doc/menu/m7', { data: { ...m, foto: 0, price: 101 } });
    assert.ok((await adm('GET', '/api/all')).body.menu.m7.foto);
    assert.equal((await adm('DELETE', '/api/menu/m7/foto')).status, 200);
    assert.equal((await fetch(base + '/foto/m7')).status, 404);

    // reservas
    const hoje = new Date().toLocaleDateString('en-CA');
    assert.equal((await gc('PUT', '/api/doc/reservas/r1', { data: { name: '', date: hoje, time: '20:00' } })).status, 400);
    assert.equal((await gc('PUT', '/api/doc/reservas/r1', { data: { name: 'Carlos', date: hoje, time: '25:00' } })).status, 400);
    r = await gc('PUT', '/api/doc/reservas/r1', { data: { name: 'Carlos', date: hoje, time: '20:00', people: 4, table: mesas[0], status: 'aguardando' } });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.people, 4);
    r = await cx('PUT', '/api/doc/reservas/r1', { data: { ...r.body.docs[0].data, status: 'chegou' } });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.status, 'chegou');
    assert.equal((await gc('GET', '/api/all')).body.reservas.r1.name, 'Carlos');
  } finally { app.server && app.server.close(); }
});
