'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const MI = require('../public/menu-import.js');

test('parser: padrões aceitos e erros por linha', () => {
  const r = MI.parse(['Categoria;Nome;Preço', 'Lanches; X-Bacon; 28,90', 'Bebidas;Coca;R$ 7,00;22021000;bar', 'Bebidas;Água;4;;não', 'Lanches;Sem preço;', 'Lanches;NCM ruim;5;123', 'Lanches;Setor ruim;5;;xyz', ';;'].join('\n'));
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.items.map(i => [i.cat, i.name, i.price, i.ncm, i.setor]), [['Lanches', 'X-Bacon', 28.9, '', 'cozinha'], ['Bebidas', 'Coca', 7, '22021000', 'bar'], ['Bebidas', 'Água', 4, '', '']]);
  assert.equal(r.errors.length, 4);
  assert.match(r.errors[0].msg, /Preço inválido/);
});
test('parser: título de categoria + Nome; Preço, e "Nome ..... 28,90"', () => {
  const r = MI.parse('LANCHES\nX-Burger; 28,90\nX-Tudo; 35\nPORÇÕES:\nBatata frita ..... 24,00\nMandioca - 1.234,50');
  assert.deepEqual(r.items.map(i => [i.cat, i.name, i.price]), [['LANCHES', 'X-Burger', 28.9], ['LANCHES', 'X-Tudo', 35], ['PORÇÕES', 'Batata frita', 24], ['PORÇÕES', 'Mandioca', 1234.5]]);
  assert.equal(r.errors.length, 0);
});
test('parser: planilha com tab, aspas e BOM; preços', () => {
  const r = MI.parse('﻿Lanches\t"Burger ""da casa"""\t30,00');
  assert.equal(r.items[0].name, 'Burger "da casa"');
  assert.ok(isNaN(MI.parsePrice('abc')) && isNaN(MI.parsePrice('-3')) && MI.parsePrice('1.000') === 1000);
  assert.equal(MI.parse(MI.TEMPLATE).items.length, 5);
});

test('rota /api/menu/import: cria, atualiza preço sem perder ficha, só gerente', async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-imp-'));
  process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
  const app = require('../server');
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
    const adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
    const items = [{ cat: 'Lanches', name: 'X-Novo', price: 21.5, ncm: '21069090', setor: 'cozinha' }, { cat: 'Bebidas', name: 'Suco', price: 8, ncm: '', setor: 'bar' }];
    let r = await adm('POST', '/api/menu/import', { items });
    assert.equal(r.status, 200); assert.equal(r.body.criados, 2); assert.equal(r.body.atualizados, 0);
    const novo = r.body.docs.find(d => d.data.name === 'X-Novo').data;
    assert.equal(novo.fiscal.ncm, '21069090'); assert.equal(novo.setor, 'cozinha');
    r = await adm('POST', '/api/menu/import', { items: [{ cat: 'lanches', name: 'x-novo', price: 25 }] });
    assert.equal(r.body.atualizados, 1); assert.equal(r.body.criados, 0);
    assert.equal(r.body.docs[0].data.id, novo.id); assert.equal(r.body.docs[0].data.price, 25); assert.equal(r.body.docs[0].data.fiscal.ncm, '21069090');
    assert.equal((await adm('POST', '/api/menu/import', { items: [{ cat: 'a', name: 'b', price: 'x' }] })).status, 400);
    assert.equal((await adm('POST', '/api/menu/import', { items: [{ cat: 'a', name: 'b', price: 1, ncm: '12' }] })).status, 400);
    assert.equal((await adm('POST', '/api/menu/import', { items: [] })).status, 400);
    await adm('POST', '/api/users', { name: 'Caixa', login: 'caixa1', pass: 'sal-e-mar7', role: 'caixa' });
    const cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'sal-e-mar7' });
    assert.equal((await cx('POST', '/api/menu/import', { items })).status, 403);
  } finally { await app.stop(); }
});
