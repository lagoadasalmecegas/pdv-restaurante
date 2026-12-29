'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-setup-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
const { PRESETS } = require('../presets');

test('assistente de tipo de negócio: modelos válidos, trocar/somar, proteções', async () => {
  try {
    await app.start(0);
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
    const adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
    const all = async () => (await adm('GET', '/api/all')).body;
    assert.equal((await adm('POST', '/api/setup/preset', { tipo: 'padaria' })).status, 400);

    // cada cartão da tela tem um modelo no servidor, e vice-versa
    const tela = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8').match(/var TIPOS=\[([\s\S]*?)\]\];/)[1];
    assert.deepEqual([...tela.matchAll(/\['([a-z]+)','/g)].map(x => x[1]).sort(), Object.keys(PRESETS).sort());
    assert.deepEqual(Object.keys((await adm('GET', '/api/setup/presets')).body.presets).sort(), Object.keys(PRESETS).sort());

    // todos os modelos passam pela validação do servidor com os campos esperados
    for (const t of Object.keys(PRESETS)) {
      const r = await adm('POST', '/api/setup/preset', { tipo: t, menu: 'trocar' });
      assert.equal(r.status, 200, t);
      const a = await all();
      assert.equal(Object.keys(a.menu).length, PRESETS[t].menu.length, t);
      assert.equal(a.cfg.main.cfg.tipoNegocio, t); assert.equal(a.cfg.main.cfg.taxa, PRESETS[t].taxa);
      assert.equal(a.cfg.main.tables.length, PRESETS[t].mesas[1]);
      Object.values(a.menu).forEach(m => assert.ok(m.price >= 0 && m.name && m.cat, t + ' ' + m.name));
    }
    // pizzaria: tamanhos e meio a meio; restaurante: peso; hamburgueria: adicionais
    await adm('POST', '/api/setup/preset', { tipo: 'pizzaria', menu: 'trocar' });
    let m = Object.values((await all()).menu).find(x => x.name === 'Mussarela');
    assert.equal(m.tamanhos.length, 3); assert.equal(m.meio, true); assert.equal(m.price, 35);
    await adm('POST', '/api/setup/preset', { tipo: 'selfservice', menu: 'trocar' });
    m = Object.values((await all()).menu).find(x => x.name === 'Prato por quilo'); assert.equal(m.peso, true); assert.deepEqual(m.tamanhos, []);
    await adm('POST', '/api/setup/preset', { tipo: 'hamburgueria', menu: 'trocar' });
    m = Object.values((await all()).menu).find(x => x.name === 'X-Bacon'); assert.equal(m.extras[0].n, 'Bacon'); assert.ok(m.sem.includes('Cebola'));

    // somar não duplica nem apaga
    const n0 = Object.keys((await all()).menu).length;
    let r = await adm('POST', '/api/setup/preset', { tipo: 'hamburgueria', menu: 'somar' });
    assert.equal(r.body.criados, 0); assert.equal(Object.keys((await all()).menu).length, n0);
    r = await adm('POST', '/api/setup/preset', { tipo: 'lanchonete', menu: 'somar' });
    assert.ok(r.body.criados > 0);
    // "nao" só ajusta taxa e mesas
    const n1 = Object.keys((await all()).menu).length;
    await adm('POST', '/api/setup/preset', { tipo: 'barraca', menu: 'nao' });
    assert.equal(Object.keys((await all()).menu).length, n1); assert.equal((await all()).cfg.main.tables[0], 'Ombrelone 1');

    // comanda aberta: não troca cardápio e não mexe nas mesas
    const mesa = (await all()).cfg.main.tables[0], anyItem = Object.keys((await all()).menu)[0];
    await adm('PUT', '/api/doc/orders/oo', { data: { id: 'oo', table: mesa, lines: [{ id: 'l', item: anyItem, qty: 1 }] } });
    assert.equal((await adm('POST', '/api/setup/preset', { tipo: 'pizzaria', menu: 'trocar' })).status, 400);
    r = await adm('POST', '/api/setup/preset', { tipo: 'pizzaria', menu: 'nao' });
    assert.equal(r.body.mesas, false); assert.equal((await all()).cfg.main.tables[0], 'Ombrelone 1');

    // dispensar o assistente e só gerente
    r = await adm('POST', '/api/setup/preset', { tipo: 'nenhum' });
    assert.equal(r.status, 200); assert.equal((await all()).cfg.main.cfg.tipoNegocio, 'nenhum');
    await adm('POST', '/api/users', { name: 'Caixa', login: 'caixa1', pass: 'sal-e-mar7', role: 'caixa' });
    const cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'sal-e-mar7' });
    assert.equal((await cx('POST', '/api/setup/preset', { tipo: 'pizzaria', menu: 'trocar' })).status, 403);
    // salvar ajustes depois não perde o tipo
    const cfg = (await all()).cfg.main; delete cfg.cfg.tipoNegocio;
    await adm('PUT', '/api/doc/cfg/main', { data: cfg });
    assert.equal((await all()).cfg.main.cfg.tipoNegocio, 'nenhum');
  } finally { await app.stop(); }
});
