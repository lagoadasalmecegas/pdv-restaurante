'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-deliv-'));
process.env.DATA_DIR = DATA;
process.env.ADMIN_PASS = 'admin-123';
process.env.BACKUP_HOUR = '23';
const app = require('../server');

let base;
function client() {
  let cookie = '';
  const c = {
    async req(method, url, body) {
      const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
      let j = null; try { j = await r.json(); } catch (e) { /* sem corpo */ }
      return { status: r.status, body: j };
    },
    login: (l, p) => c.req('POST', '/api/login', { login: l, pass: p }),
  };
  return c;
}

test('delivery: pedido online, taxa, estoque, acompanhamento, status, pagamento e cancelamento', async () => {
  try {
    await app.start(0);
    base = 'http://127.0.0.1:' + app.server.address().port;
    const pub = client(), admin = client(); await admin.login('admin', 'admin-123');
    const order = body => pub.req('POST', '/api/public/delivery', body);
    const item = { id: 'm7', qty: 2 };            // Prato do dia, R$ 32 -> 64
    const ok = { kind: 'entrega', name: 'Maria', phone: '(98) 91234-5678', bairro: 'Centro', address: 'Rua das Flores, 10', pay: 'Pix', items: [item] };

    // fechado por padrão
    let r = await order(ok); assert.equal(r.status, 400); assert.match(r.body.error, /fechado/);
    assert.equal((await pub.req('GET', '/api/public/menu')).body.delivery, null);

    // só o gerente configura; WhatsApp inválido é recusado
    const cfg = (await admin.req('GET', '/api/all')).body.cfg.main;
    cfg.cfg.delivery = { on: true, retirada: true, minimo: 30, tempo: '40-50 min', whatsapp: '123', bairros: [{ name: 'Centro', fee: 6 }, { name: 'Praia', fee: 9.5 }], entregadores: ['João'] };
    assert.equal((await admin.req('PUT', '/api/doc/cfg/main', { data: cfg })).status, 400);
    cfg.cfg.delivery.whatsapp = '(98) 3222-1000';
    assert.equal((await admin.req('PUT', '/api/doc/cfg/main', { data: cfg })).status, 200);
    const menu = (await pub.req('GET', '/api/public/menu')).body;
    assert.equal(menu.delivery.bairros.length, 2); assert.equal(menu.delivery.whatsapp, '9832221000');

    // validações
    assert.match((await order({ ...ok, name: '' })).body.error, /nome/);
    assert.match((await order({ ...ok, phone: '12' })).body.error, /Telefone/);
    assert.match((await order({ ...ok, bairro: 'Lua' })).body.error, /bairro/);
    assert.match((await order({ ...ok, address: 'x' })).body.error, /rua/);
    assert.match((await order({ ...ok, items: [{ id: 'm7', qty: 0 }] })).body.error, /Quantidade/);
    assert.match((await order({ ...ok, items: [{ id: 'm0', qty: 1 }] })).body.error, /mínimo/);
    assert.match((await order({ ...ok, pay: 'Dinheiro', change: 10 })).body.error, /troco/);

    // pedido válido: preço e taxa vêm do servidor (o aparelho não manda nenhum preço)
    r = await order({ ...ok, items: [item], price: 1, fee: 0 });
    assert.equal(r.status, 200); assert.equal(r.body.total, 70); assert.equal(r.body.fee, 6); assert.equal(r.body.num, 1);
    const track = r.body.track;
    let all = (await admin.req('GET', '/api/all')).body;
    const o = Object.values(all.orders).find(x => x.track === track);
    assert.equal(o.table, 'Entrega 1'); assert.equal(o.dst, 'novo'); assert.equal(o.lines[0].sent, true); assert.equal(o.fee, 6); assert.equal(o.taxa, false);

    // acompanhamento público: sem endereço nem telefone
    r = await pub.req('GET', '/api/public/track/' + track);
    assert.equal(r.status, 200); assert.equal(r.body.dst, 'novo'); assert.equal(r.body.total, 70);
    assert.ok(!JSON.stringify(r.body).includes('Rua das Flores') && !JSON.stringify(r.body).includes('91234'));
    assert.equal((await pub.req('GET', '/api/public/track/naoexiste')).status, 404);

    // cozinha avança sozinho o status do delivery
    await admin.req('POST', '/api/users', { login: 'coz', name: 'c', role: 'cozinha', pass: 'coz12345' });
    await admin.req('POST', '/api/users', { login: 'caixa1', name: 'x', role: 'caixa', pass: 'cx123456' });
    await admin.req('POST', '/api/users', { login: 'gar', name: 'g', role: 'garcom', pass: 'gar12345' });
    const coz = client(); await coz.login('coz', 'coz12345');
    const cx = client(); await cx.login('caixa1', 'cx123456');
    const gar = client(); await gar.login('gar', 'gar12345');
    const lines = o.lines.map(l => ({ ...l, st: 'preparando' }));
    r = await coz.req('PUT', `/api/doc/orders/${o.id}`, { data: { ...o, lines } });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.dst, 'preparo');
    r = await coz.req('PUT', `/api/doc/orders/${o.id}`, { data: { ...o, lines: o.lines.map(l => ({ ...l, st: 'pronto' })), _rev: r.body.docs[0].data._rev } });
    assert.equal(r.body.docs[0].data.dst, 'pronto');

    // garçom não mexe no delivery; o caixa despacha e o cliente não pode forjar status
    assert.equal((await gar.req('POST', `/api/delivery/${o.id}/status`, { dst: 'saiu' })).status, 403);
    assert.equal((await pub.req('POST', `/api/delivery/${o.id}/status`, { dst: 'saiu' })).status, 401);
    assert.equal((await cx.req('POST', `/api/delivery/${o.id}/status`, { dst: 'voando' })).status, 400);
    r = await cx.req('POST', `/api/delivery/${o.id}/status`, { dst: 'saiu', courier: 'João' });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.courier, 'João');
    assert.equal((await pub.req('GET', '/api/public/track/' + track)).body.dst, 'saiu');

    // uma edição comum do pedido não apaga os dados do delivery
    const cur = r.body.docs[0].data;
    r = await cx.req('PUT', `/api/doc/orders/${o.id}`, { data: { ...cur, kind: 'x', fee: 0, cli: null, dst: 'novo' } });
    assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.fee, 6); assert.equal(r.body.docs[0].data.dst, 'saiu'); assert.equal(r.body.docs[0].data.cli.name, 'Maria');

    // pagamento: 64 de itens + 6 de entrega, sem taxa de serviço
    r = await cx.req('POST', `/api/orders/${o.id}/pay`, { method: 'Pix' });
    assert.equal(r.status, 200); const paid = r.body.doc || r.body.docs.find(d => d.col === 'orders').data;
    assert.equal(paid.total, 70); assert.equal(paid.fee, 6); assert.equal(paid.sub, 64);
    assert.equal((await cx.req('POST', `/api/delivery/${o.id}/status`, { dst: 'entregue' })).status, 400);

    // retirada e cancelamento devolvem o estoque
    const before = (await admin.req('GET', '/api/all')).body.stock;
    r = await order({ ...ok, kind: 'retirada', items: [{ id: 'm0', qty: 3 }, item] });
    assert.equal(r.status, 200); assert.equal(r.body.fee, 0); assert.equal(r.body.total, 64 + 3 * 9); assert.equal(r.body.num, 2);
    const mid = (await admin.req('GET', '/api/all')).body;
    const o2 = Object.values(mid.orders).find(x => x.track === r.body.track);
    assert.equal(o2.table, 'Retirada 2');
    assert.equal((await cx.req('POST', `/api/delivery/${o2.id}/status`, { dst: 'saiu' })).status, 400);
    const used = Object.keys(before).filter(k => mid.stock[k].qty < before[k].qty);
    assert.ok(used.length >= 1);
    assert.equal((await cx.req('POST', `/api/delivery/${o2.id}/cancel`, {})).status, 200);
    const after = (await admin.req('GET', '/api/all')).body;
    used.forEach(k => assert.equal(after.stock[k].qty, before[k].qty));
    assert.equal(after.orders[o2.id].status, 'cancelado');
    assert.equal((await pub.req('GET', '/api/public/track/' + o2.track)).body.dst, 'cancelado');

    // desligado de novo
    cfg.cfg.delivery.on = false;
    assert.equal((await admin.req('PUT', '/api/doc/cfg/main', { data: (await admin.req('GET', '/api/all')).body.cfg.main && { ...(await admin.req('GET', '/api/all')).body.cfg.main, cfg: { ...cfg.cfg } } })).status, 200);
    assert.match((await order(ok)).body.error, /fechado/);
  } finally { app.stop(); fs.rmSync(DATA, { recursive: true, force: true }); }
});
