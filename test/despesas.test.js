'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-desp-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');

test('despesas, DRE, exportação CSV, perdas e inventário', async () => {
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; const raw = await r.text(); let j = null; try { j = JSON.parse(raw); } catch (e) {} return { status: r.status, body: j, raw, headers: r.headers }; }; };
    const adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
    await adm('POST', '/api/users', { name: 'Caixa', login: 'caixa1', pass: 'sal-e-mar7', role: 'caixa' });
    const cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'sal-e-mar7' });
    const a0 = (await adm('GET', '/api/all')).body;
    const mesa = a0.cfg.main.tables[0];
    const ym = new Date().toLocaleDateString('en-CA').slice(0, 7);

    // permissões
    assert.ok(a0.expenses && a0.losses && a0.inv);
    const ac = (await cx('GET', '/api/all')).body;
    assert.equal(ac.expenses, undefined); assert.equal(ac.losses, undefined);
    assert.equal((await cx('PUT', '/api/doc/expenses/x1', { data: { v: 10, date: ym + '-01' } })).status, 403);
    assert.equal((await adm('PUT', '/api/doc/losses/x1', { data: { v: 10 } })).status, 403);
    assert.equal((await cx('GET', '/api/dre')).status, 403);
    assert.equal((await cx('GET', '/api/export/vendas')).status, 403);

    // despesas
    assert.equal((await adm('PUT', '/api/doc/expenses/e0', { data: { v: 0, date: ym + '-01' } })).status, 400);
    assert.equal((await adm('PUT', '/api/doc/expenses/e0', { data: { v: 10, date: 'ontem' } })).status, 400);
    let r = await adm('PUT', '/api/doc/expenses/e1', { data: { v: '1500,50', date: ym + '-05', cat: 'Aluguel', desc: '=cmd', rec: 'mensal' } });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.v, 1500.5);
    await adm('PUT', '/api/doc/expenses/e2', { data: { v: 200, date: ym + '-10', cat: 'Energia' } });

    // venda: 2 x 40 com custo 5/un
    await adm('PUT', '/api/doc/stock/ins', { data: { id: 'ins', name: 'Insumo', unit: 'un', qty: 20, min: 1, cost: 5 } });
    await adm('PUT', '/api/doc/menu/m7', { data: { ...a0.menu.m7, price: 40, recipe: [{ stock: 'ins', qty: 1 }] } });
    await adm('PUT', '/api/doc/orders/o1', { data: { id: 'o1', table: mesa, lines: [{ id: 'l1', item: 'm7', qty: 2 }] } });
    r = await adm('POST', '/api/orders/o1/pay', { method: 'Pix' });
    assert.equal(r.status, 200);
    // item cancelado como perda
    await adm('PUT', '/api/doc/orders/o2', { data: { id: 'o2', table: a0.cfg.main.tables[1], lines: [{ id: 'l2', item: 'm7', qty: 1 }] } });
    await adm('POST', '/api/orders/o2/send', {});
    r = await adm('POST', '/api/orders/o2/cancel-line', { line: 'l2', motivo: 'Caiu no chão' });
    if (r.status === 200) { const c = r.body.docs.find(d => d.col === 'orders').data.canc[0]; assert.equal(c.cost, 5); }

    // perda de insumo e inventário
    assert.equal((await adm('POST', '/api/stock/ins/loss', { qty: 2, motivo: 'Coisa' })).status, 400);
    assert.equal((await adm('POST', '/api/stock/ins/loss', { qty: 0, motivo: 'Quebra' })).status, 400);
    r = await adm('POST', '/api/stock/ins/loss', { qty: 2, motivo: 'Vencimento' });
    assert.equal(r.status, 200);
    let st = (await adm('GET', '/api/all')).body;
    const qAntes = st.stock.ins.qty;
    r = await adm('POST', '/api/inventory', { counts: { ins: qAntes - 3, nao_existe: 4 }, opid: 'inv-1' });
    assert.equal(r.status, 200);
    const inv = r.body.docs.find(d => d.col === 'inv').data;
    assert.equal(inv.items.length, 1); assert.equal(inv.perda, 15);
    r = await adm('POST', '/api/inventory', { counts: { ins: 1 }, opid: 'inv-1' });
    assert.equal(r.body.dup, true);
    st = (await adm('GET', '/api/all')).body;
    assert.equal(st.stock.ins.qty, qAntes - 3);
    assert.equal(Object.keys(st.losses).length, 2);

    // DRE
    const d = (await adm('GET', '/api/dre?month=' + ym)).body;
    assert.equal(d.pedidos, 1); assert.equal(d.receita, 80); assert.equal(d.cmv, 10);
    assert.equal(d.despTotal, 1700.5); assert.equal(d.despesas.Aluguel, 1500.5);
    assert.ok(d.perdas >= 10 + 15);
    assert.equal(d.lucro, Math.round((80 - 10 - d.perdas - 1700.5) * 100) / 100);
    const d2 = (await adm('GET', '/api/dre?month=' + ym + '&taxa=1')).body;
    assert.equal(d2.receita, 88);
    assert.equal((await adm('GET', '/api/dre?month=2026-13')).status, 400);
    // mensal vale no mês seguinte, única não
    const [y, m] = ym.split('-').map(Number); const nx = new Date(y, m, 1).toLocaleDateString('en-CA').slice(0, 7);
    const dn = (await adm('GET', '/api/dre?month=' + nx)).body;
    assert.equal(dn.despTotal, 1500.5);

    // CSV
    let c = await adm('GET', '/api/export/vendas');
    assert.equal(c.status, 200);
    assert.match(c.headers.get('content-type'), /text\/csv/);
    const lines = c.raw.trim().split('\r\n');
    assert.equal(lines.length, 2);
    assert.match(lines[1], /;80,00;/);
    c = await adm('GET', '/api/export/itens');
    assert.match(c.raw, /;2;un;40,00;80,00/);
    c = await adm('GET', '/api/export/despesas');
    assert.match(c.raw, /Aluguel;'=cmd;1500,50;Mensal/);
    c = await adm('GET', '/api/export/perdas');
    assert.match(c.raw, /Vencimento/); assert.match(c.raw, /Contagem/);
    assert.equal((await adm('GET', '/api/export/xyz')).status, 404);
    assert.equal((await adm('GET', '/api/export/vendas?from=2026-02-01&to=2026-01-01')).status, 400);
    assert.equal((await adm('GET', '/api/export/vendas?from=2020-01-01&to=2026-01-01')).status, 400);
  } finally { app.server && app.server.close(); }
});
