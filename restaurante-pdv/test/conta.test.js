'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-conta-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
const printing = require('../printing');
const fiscal = require('../fiscal');

test('pagamento dividido, trocar/juntar mesas, cancelar item e estorno', async () => {
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
    const adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
    await adm('POST', '/api/users', { name: 'Caixa', login: 'caixa1', pass: 'sal-e-mar7', role: 'caixa' });
    await adm('POST', '/api/users', { name: 'Gar', login: 'garcom1', pass: 'sal-e-mar7', role: 'garcom' });
    const cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'sal-e-mar7' });
    const gc = mk(); await gc('POST', '/api/login', { login: 'garcom1', pass: 'sal-e-mar7' });
    const all = async () => (await adm('GET', '/api/all')).body;
    const a0 = await all(); const mesas = a0.cfg.main.tables;
    await adm('PUT', '/api/doc/stock/arroz', { data: { id: 'arroz', name: 'Insumo', unit: 'un', qty: 10, min: 1, cost: 5 } });
    await adm('PUT', '/api/doc/menu/m7', { data: { ...a0.menu.m7, price: 40, recipe: [{ stock: 'arroz', qty: 1 }] } });
    const open = async (id, table, lines, who = adm) => { const r = await who('PUT', `/api/doc/orders/${id}`, { data: { id, table, lines } }); assert.equal(r.status, 200); return r.body.docs[0].data; };

    // ---------- pagamento dividido ----------
    let o = await open('o1', mesas[0], [{ id: 'l1', item: 'm7', qty: 3 }]);      // 3 x 40 = 120 + 10% = 132
    let r = await cx('POST', '/api/orders/o1/part', { method: 'Pix', amount: 44, who: 'Ana' });
    assert.equal(r.status, 200);
    o = r.body.docs.find(d => d.col === 'orders').data;
    assert.equal(o.status, 'aberto'); assert.equal(o.parts.length, 1); assert.equal(o.lines[0].sent, true);   // enviou os itens ao registrar a 1ª parte
    assert.equal((await all()).stock.arroz.qty, 7);
    // parte maior que o que falta, valor zero e forma inválida
    assert.equal((await cx('POST', '/api/orders/o1/part', { method: 'Pix', amount: 100 })).status, 400);
    assert.equal((await cx('POST', '/api/orders/o1/part', { method: 'Pix', amount: 0 })).status, 400);
    assert.equal((await cx('POST', '/api/orders/o1/part', { method: 'Fiado', amount: 10 })).status, 400);
    // dinheiro com valor recebido menor que a parte
    assert.equal((await cx('POST', '/api/orders/o1/part', { method: 'Dinheiro', amount: 44, recv: 20 })).status, 400);
    r = await cx('POST', '/api/orders/o1/part', { method: 'Dinheiro', amount: 44, recv: 50, who: 'Beto' });
    assert.equal(r.body.docs[0].data.parts.length, 2);
    // Pix de QR com o valor da parte e limite no que falta
    assert.equal((await cx('GET', '/api/pix/order/o1?amount=30')).status, 400);                   // sem chave Pix cadastrada
    // editar a comanda pelo aparelho não apaga os pagamentos parciais
    r = await cx('PUT', '/api/doc/orders/o1', { data: { ...o, _rev: r.body.docs[0].data._rev, lines: r.body.docs[0].data.lines } });
    assert.equal(r.body.docs[0].data.parts.length, 2);
    // fechar a conta paga só o que falta (44) no cartão
    r = await cx('POST', '/api/orders/o1/pay', { method: 'Crédito' });
    assert.equal(r.status, 200);
    o = r.body.docs.find(d => d.col === 'orders').data;
    assert.equal(o.status, 'pago'); assert.equal(o.method, 'Misto'); assert.equal(o.total, 132);
    assert.deepEqual(o.pays.map(p => [p.method, p.amount, p.who || '']), [['Pix', 44, 'Ana'], ['Dinheiro', 44, 'Beto'], ['Crédito', 44, '']]);
    assert.equal(o.parts, undefined);
    // impressão do recibo e nota fiscal com várias formas
    const t = printing.conta(o, { sub: 120, taxa: 12, desc: 0, fee: 0, total: 132 }, 'T', 'recibo', 48, 'cp860').text();
    assert.match(t, /Pix \(Ana\)/); assert.match(t, /Troco/); assert.match(t, /Crédito/);
    const nf = fiscal.buildNfce({ order: { ...o, lines: o.lines }, menuMap: new Map(), cfgFiscal: { cnpj: '12345678000195', padrao: { ncm: '21069090', cfop: '5102', origem: '0', cst: '102' }, regime: 'mei', ambiente: 'homologacao' }, cpf: '', now: Date.now() });
    assert.deepEqual(nf.formas_pagamento.map(f => [f.forma_pagamento, f.valor_pagamento]), [['17', 44], ['01', 44], ['03', 44]]);

    // pagamento único continua igual
    o = await open('o2', mesas[1], [{ id: 'l1', item: 'm7', qty: 1 }]);
    r = await cx('POST', '/api/orders/o2/pay', { method: 'Dinheiro', recv: 100 });
    o = r.body.docs.find(d => d.col === 'orders').data;
    assert.equal(o.method, 'Dinheiro'); assert.equal(o.total, 44); assert.equal(o.pays.length, 1); assert.equal(o.recv, 100);

    // parte estornada volta a faltar; as demais seguem
    o = await open('o3', mesas[2], [{ id: 'l1', item: 'm7', qty: 1 }]);
    await cx('POST', '/api/orders/o3/part', { method: 'Pix', amount: 20 });
    assert.equal((await cx('POST', '/api/orders/o3/part/undo', {})).status, 403);                    // caixa precisa de gerente
    assert.equal((await cx('POST', '/api/orders/o3/part/undo', { auth: { login: 'caixa1', pass: 'sal-e-mar7' } })).status, 403);   // senha de quem não é gerente
    assert.equal((await cx('POST', '/api/orders/o3/part/undo', { auth: { login: 'admin', pass: 'errada' } })).status, 403);
    r = await cx('POST', '/api/orders/o3/part/undo', { auth: { login: 'admin', pass: 'admin-123' }, motivo: 'Cartão recusado' });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.parts, undefined); assert.equal(r.body.docs[0].data.estornos[0].auth, 'Administrador');

    // ---------- trocar de mesa e juntar ----------
    o = await open('m1', mesas[3], [{ id: 'a', item: 'm7', qty: 1 }]);
    r = await gc('POST', '/api/orders/m1/move', { to: mesas[4] });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.table, mesas[4]);
    assert.equal((await gc('POST', '/api/orders/m1/move', { to: 'Mesa que não existe' })).status, 400);
    assert.equal((await gc('POST', '/api/orders/m1/move', { to: mesas[4] })).status, 400);
    await open('m2', mesas[5], [{ id: 'b', item: 'm7', qty: 2 }]);
    r = await gc('POST', '/api/orders/m1/move', { to: mesas[5] });
    assert.equal(r.status, 409);                                                                   // pede confirmação para juntar
    r = await gc('POST', '/api/orders/m1/move', { to: mesas[5], merge: true });
    assert.equal(r.status, 200);
    const ab = Object.values((await all()).orders).filter(x => x.status === 'aberto' && x.table === mesas[5]);
    assert.equal(ab.length, 1); assert.deepEqual(ab[0].lines.map(l => l.id).sort(), ['a', 'b']);
    assert.ok(!(await all()).orders.m1);                                                            // a comanda de origem sumiu
    // Balcão não cobra serviço e delivery não troca de mesa
    r = await gc('POST', '/api/orders/m2/move', { to: 'Balcão' });
    assert.equal(r.body.docs[0].data.taxa, false);
    // pago não troca
    assert.equal((await gc('POST', '/api/orders/o2/move', { to: mesas[7] })).status, 400);

    // ---------- cancelar item enviado ----------
    o = await open('c1', mesas[8], [{ id: 'x', item: 'm7', qty: 2, sent: true }]);
    const stockAntes = (await all()).stock.arroz.qty;
    await open('d1', mesas[9], [{ id: 'y', item: 'm7', qty: 1 }]);                                    // rascunho
    assert.equal((await gc('POST', '/api/orders/d1/cancel-line', { line: 'y', motivo: 'Desistiu' })).status, 403);   // garçom sem gerente
    assert.equal((await adm('POST', '/api/orders/d1/cancel-line', { line: 'y', motivo: 'Desistiu' })).status, 400);  // ainda é rascunho
    assert.equal((await adm('POST', '/api/orders/c1/cancel-line', { line: 'x', motivo: 'a' })).status, 400);         // motivo curto
    r = await gc('POST', '/api/orders/c1/cancel-line', { line: 'x', qty: 1, motivo: 'Cliente desistiu', back: true, auth: { login: 'admin', pass: 'admin-123' } });
    assert.equal(r.status, 200);
    o = r.body.docs.find(d => d.col === 'orders').data;
    assert.equal(o.lines[0].qty, 1); assert.equal(o.canc.length, 1);
    assert.deepEqual([o.canc[0].qty, o.canc[0].motivo, o.canc[0].by, o.canc[0].auth, o.canc[0].back], [1, 'Cliente desistiu', 'Gar', 'Administrador', true]);
    assert.equal((await all()).stock.arroz.qty, stockAntes + 1);                                     // voltou ao estoque
    r = await adm('POST', '/api/orders/c1/cancel-line', { line: 'x', motivo: 'Queimou na chapa' });  // restante, sem devolver (perda)
    o = r.body.docs.find(d => d.col === 'orders').data;
    assert.equal(o.lines.length, 0); assert.equal(o.canc.length, 2); assert.equal(o.canc[1].back, false);
    assert.equal((await all()).stock.arroz.qty, stockAntes + 1);
    // aparelho desatualizado reenviando a linha cancelada não a ressuscita nem baixa estoque de novo
    r = await adm('PUT', '/api/doc/orders/c1', { data: { id: 'c1', table: mesas[8], _rev: 0, lines: [{ id: 'x', item: 'm7', qty: 2, sent: true }] } });
    assert.equal(r.body.docs[0].data.lines.length, 0); assert.equal((await all()).stock.arroz.qty, stockAntes + 1);
    // total sai sem o item cancelado
    o = await open('c2', mesas[10], [{ id: 'p', item: 'm7', qty: 1, sent: true }, { id: 'q', item: 'm7', qty: 1, sent: true }]);
    r = await adm('POST', '/api/orders/c2/cancel-line', { line: 'q', motivo: 'Erro de lançamento', back: true });
    r = await cx('POST', '/api/orders/c2/pay', { method: 'Pix' });
    assert.equal(r.body.docs.find(d => d.col === 'orders').data.total, 44);
    // pago não cancela item
    assert.equal((await adm('POST', '/api/orders/c2/cancel-line', { line: 'p', motivo: 'Teste teste' })).status, 400);

    // ---------- estorno da conta paga ----------
    assert.equal((await cx('POST', '/api/orders/c2/reopen', { motivo: 'Erro no valor' })).status, 403);
    r = await cx('POST', '/api/orders/c2/reopen', { motivo: 'Erro no valor', auth: { login: 'admin', pass: 'admin-123' } });
    assert.equal(r.status, 200);
    o = r.body.docs[0].data;
    assert.equal(o.status, 'aberto'); assert.equal(o.paidAt, undefined); assert.equal(o.pays, undefined); assert.equal(o.estornos[0].total, 44);
    assert.equal((await adm('POST', '/api/orders/c2/reopen', { motivo: 'Erro no valor' })).status, 400);   // já está aberta
    const log = (await adm('GET', '/api/audit?limit=60')).body.items.map(i => i.action);
    ['pagamento parcial', 'estorno de parte', 'trocou de mesa', 'juntou contas', 'cancelou item', 'estorno de conta'].forEach(a => assert.ok(log.includes(a), a));
  } finally { await app.stop(); }
});
