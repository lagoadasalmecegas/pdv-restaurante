'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-fech-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');

test('fechamento de caixa', async () => {
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
    const adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
    await adm('POST', '/api/users', { name: 'Caixa', login: 'caixa1', pass: 'sal-e-mar7', role: 'caixa' });
    await adm('POST', '/api/users', { name: 'Gar', login: 'garcom1', pass: 'sal-e-mar7', role: 'garcom' });
    const cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'sal-e-mar7' });
    const gc = mk(); await gc('POST', '/api/login', { login: 'garcom1', pass: 'sal-e-mar7' });
    const a0 = (await adm('GET', '/api/all')).body; const mesas = a0.cfg.main.tables;
    assert.equal((await gc('GET', '/api/cash/state')).status, 403);
    assert.equal((await gc('POST', '/api/cash/close', { counted: 1 })).status, 403);
    assert.equal((await cx('PUT', '/api/doc/closings/x', { data: { a: 1 } })).status, 403);

    await cx('PUT', '/api/doc/cash/s1', { data: { id: 's1', type: 'suprimento', v: 100, note: 'troco' } });
    await cx('PUT', '/api/doc/cash/s2', { data: { id: 's2', type: 'sangria', v: 30, note: '' } });
    await adm('PUT', '/api/doc/orders/o1', { data: { id: 'o1', table: mesas[0], lines: [{ id: 'l1', item: 'm7', qty: 1 }] } });
    const o = (await adm('GET', '/api/all')).body.orders.o1;
    await adm('POST', '/api/orders/o1/pay', { method: 'Dinheiro' });
    await adm('PUT', '/api/doc/orders/o2', { data: { id: 'o2', table: mesas[1], lines: [{ id: 'l2', item: 'm7', qty: 1 }] } });
    await adm('POST', '/api/orders/o2/pay', { method: 'Pix' });
    const total = (await adm('GET', '/api/all')).body.orders.o1.total;
    let st = (await cx('GET', '/api/cash/state')).body;
    assert.equal(st.vendas, total); assert.equal(st.sup, 100); assert.equal(st.san, 30);
    assert.equal(st.esperado, Math.round((total + 70) * 100) / 100);
    assert.ok(st.porForma.Pix > 0);

    assert.equal((await cx('POST', '/api/cash/close', {})).status, 400);
    assert.equal((await cx('POST', '/api/cash/close', { counted: 50, fundo: 80 })).status, 400);
    // diferença sem motivo
    assert.equal((await cx('POST', '/api/cash/close', { counted: st.esperado - 5, fundo: 50 })).status, 400);
    let r = await cx('POST', '/api/cash/close', { counted: st.esperado - 5, fundo: 50, note: 'troco errado', opid: 'c1' });
    assert.equal(r.status, 200);
    const c = r.body.docs.find(d => d.col === 'closings').data;
    assert.equal(c.diff, -5); assert.equal(c.retirado, Math.round((st.esperado - 5 - 50) * 100) / 100);
    assert.equal((await cx('POST', '/api/cash/close', { counted: 1, opid: 'c1' })).body.dup, true);
    // novo turno começa do fundo deixado
    st = (await cx('GET', '/api/cash/state')).body;
    assert.equal(st.fundo, 50); assert.equal(st.vendas, 0); assert.equal(st.esperado, 50);
    r = await cx('POST', '/api/cash/close', { counted: 50, fundo: 50 });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.diff, 0);
    assert.equal(Object.keys((await cx('GET', '/api/all')).body.closings).length, 2);
  } finally { app.server && app.server.close(); }
});
