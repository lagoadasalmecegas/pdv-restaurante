'use strict';
/* Um teste para cada erro corrigido na versão 4.1 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-41-'));
process.env.ADMIN_PASS = 'admin-123'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
let base, adm, cx, gc, cz, n = 0;
const mk = () => { let ck = ''; return async (m, u, b, ip) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}), ...(ip ? { 'X-Forwarded-For': ip } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
const all = async () => (await adm('GET', '/api/all')).body;
const id = () => 'z' + (++n);
const L = (item, x = {}) => ({ id: id(), item, qty: 1, sent: true, ...x });
const put = (who, i, d) => who('PUT', '/api/doc/orders/' + i, { data: d });
const jobs = async () => (await adm('GET', '/api/print/status')).body.jobs;
const caixa = async () => (await cx('GET', '/api/cash/state')).body;
const fechar = async (counted, fundo) => { await new Promise(r => setTimeout(r, 3)); assert.equal((await cx('POST', '/api/cash/close', { counted, fundo, note: 'teste' })).status, 200); await new Promise(r => setTimeout(r, 3)); };
const order = async i => (await all()).orders[i];
const pts = async i => (await all()).customers[i].pts;

test.before(async () => {
  await app.start(0); base = 'http://127.0.0.1:' + app.server.address().port;
  adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'admin-123' });
  for (const role of ['caixa', 'garcom', 'cozinha']) await adm('POST', '/api/users', { name: role, login: role, pass: 'sal-e-mar7', role });
  cx = mk(); await cx('POST', '/api/login', { login: 'caixa', pass: 'sal-e-mar7' });
  gc = mk(); await gc('POST', '/api/login', { login: 'garcom', pass: 'sal-e-mar7' });
  cz = mk(); await cz('POST', '/api/login', { login: 'cozinha', pass: 'sal-e-mar7' });
  const c = (await all()).cfg.main;
  c.tables = Array.from({ length: 40 }, (_, i) => 'Mesa ' + (i + 1));
  c.cfg.setores = [{ id: 'cozinha', ativo: true, cols: 48 }];
  c.cfg.fid = { on: true, ptsReal: 1, resgPts: 10, resgVal: 10 };
  c.cfg.delivery = { on: true, retirada: true, minimo: 0, bairros: [], entregadores: [] };
  assert.equal((await adm('PUT', '/api/doc/cfg/main', { data: c })).status, 200);
});
test.after(() => app.server.close());

const cliente = async (i, conta) => {
  await adm('PUT', '/api/doc/customers/' + i, { data: { name: i } });
  await put(cx, 'pg' + i, { table: conta, lines: [L('m9')], cust: i, taxa: false });
  assert.equal((await cx('POST', `/api/orders/pg${i}/pay`, { method: 'Pix' })).status, 200);
  assert.equal(await pts(i), 68);
};

test('1. pontos: tirar o cliente tira o desconto; desconto digitado à mão continua', async () => {
  await cliente('ana', 'Mesa 1');
  await put(cx, 'p1', { table: 'Mesa 1', lines: [L('m9')], cust: 'ana', taxa: false, desc: 3 });
  assert.equal((await cx('POST', '/api/orders/p1/redeem', { n: 5 })).status, 200);
  let o = await order('p1'); assert.equal(o.desc, 53);
  // aparelho que ainda mostra o resgate
  await put(cx, 'p1', { ...o, cust: '' });
  let p = await order('p1'); assert.equal(p.desc, 3); assert.equal(p.resg, undefined);
  // segunda gravação do mesmo aparelho, ainda com os dados antigos, não traz o desconto de volta
  await put(cx, 'p1', { ...o, cust: '', _rev: p._rev });
  assert.equal((await order('p1')).desc, 3);
  assert.equal((await cx('POST', '/api/orders/p1/pay', { method: 'Pix' })).status, 200);
  assert.equal((await order('p1')).total, 65); assert.equal(await pts('ana'), 68);
});
test('1b. pontos: baixar o desconto na mão não desfaz o vínculo e os pontos são cobrados', async () => {
  await put(cx, 'p2', { table: 'Mesa 1', lines: [L('m9')], cust: 'ana', taxa: false });
  await cx('POST', '/api/orders/p2/redeem', { n: 6 });
  const o = await order('p2'); await put(cx, 'p2', { ...o, desc: 59 });
  await cx('POST', '/api/orders/p2/pay', { method: 'Pix' });
  assert.equal((await order('p2')).total, 8); assert.equal(await pts('ana'), 68 - 60 + 8);
});
test('1c. pontos seguem ao juntar mesas; com outro cliente, o desconto sai', async () => {
  await cliente('bia', 'Mesa 2'); await cliente('caio', 'Mesa 2');
  await put(cx, 'p3', { table: 'Mesa 2', lines: [L('m9')], cust: 'bia', taxa: false });
  await cx('POST', '/api/orders/p3/redeem', { n: 6 });
  await put(cx, 'p4', { table: 'Mesa 3', lines: [L('m8')], taxa: false });
  assert.equal((await cx('POST', '/api/orders/p3/move', { to: 'Mesa 3', merge: true })).status, 200);
  assert.equal((await cx('POST', '/api/orders/p4/pay', { method: 'Pix' })).status, 200);
  const o = await order('p4'); assert.equal(o.desc, 60); assert.equal(await pts('bia'), 68 - 60 + Math.floor(o.sub - 60));
  await cx('PUT', '/api/doc/orders/p5', { data: { table: 'Mesa 2', lines: [L('m9')], cust: 'caio', taxa: false } });
  await cx('POST', '/api/orders/p5/redeem', { n: 6 });
  await put(cx, 'p6', { table: 'Mesa 3', lines: [L('m8')], cust: 'ana', taxa: false });
  const r = await cx('POST', '/api/orders/p5/move', { to: 'Mesa 3', merge: true });
  assert.match(r.body.aviso, /clientes diferentes/); assert.equal((await order('p6')).desc, 0); assert.equal(await pts('caio'), 68);
});
test('2. caixa: parte em dinheiro conta no turno em que entrou', async () => {
  await fechar(0, 0);
  await put(cx, 'c1', { table: 'Mesa 4', lines: [L('m9')], taxa: false });
  await cx('POST', '/api/orders/c1/part', { method: 'Dinheiro', amount: 30 });
  assert.equal((await caixa()).esperado, 30);
  await fechar(30, 0);
  await cx('POST', '/api/orders/c1/pay', { method: 'Pix' });
  const s = await caixa(); assert.equal(s.esperado, 0); assert.equal(s.porForma.Pix, 38);
});
test('3. caixa: estorno sai do caixa, no mesmo turno e em outro', async () => {
  await fechar(0, 0);
  await put(cx, 'e1', { table: 'Mesa 5', lines: [L('m9')], taxa: false });
  await cx('POST', '/api/orders/e1/pay', { method: 'Dinheiro' });
  assert.equal((await caixa()).esperado, 68);
  await adm('POST', '/api/orders/e1/reopen', { motivo: 'erro' });
  let s = await caixa(); assert.equal(s.esperado, 0); assert.equal(s.est, 68);
  await cx('POST', '/api/orders/e1/pay', { method: 'Dinheiro' }); assert.equal((await caixa()).esperado, 68);
  await fechar(68, 68);
  await adm('POST', '/api/orders/e1/reopen', { motivo: 'erro' }); assert.equal((await caixa()).esperado, 0);
  await cx('POST', '/api/orders/e1/part', { method: 'Dinheiro', amount: 20 }); assert.equal((await caixa()).esperado, 20);
  await adm('POST', '/api/orders/e1/part/undo', {}); assert.equal((await caixa()).esperado, 0);
});
const delivery = async (x = {}, ip = '9.9.9.1') => { const antes = new Set(Object.keys((await all()).orders)); const r = await mk()('POST', '/api/public/delivery', { kind: 'retirada', name: 'Joao', phone: '85912345678', pay: 'Pix', items: [{ id: 'm9', qty: 1 }], ...x }, ip); assert.equal(r.status, 200); return Object.values((await all()).orders).find(o => !antes.has(o.id)); };
test('4. delivery cancelado não é pago nem reaberto, devolve o cupom e avisa a cozinha', async () => {
  await adm('PUT', '/api/doc/coupons/k1', { data: { code: 'UNICO', kind: 'val', v: 2, max: 1 } });
  const o = await delivery({ cupom: 'UNICO' }); assert.equal((await all()).coupons.k1.used, 1);
  const antes = (await jobs()).length;
  assert.equal((await cx('POST', `/api/delivery/${o.id}/cancel`, {})).status, 200);
  assert.equal((await jobs()).length, antes + 1);
  assert.equal((await all()).coupons.k1.used, 0);
  assert.equal((await cx('POST', `/api/orders/${o.id}/pay`, { method: 'Pix' })).status, 400);
  assert.equal((await cx('POST', `/api/orders/${o.id}/part`, { method: 'Pix', amount: 1 })).status, 400);
  assert.equal((await put(cx, o.id, o)).status, 409); assert.equal((await put(cz, o.id, o)).status, 409);
  assert.equal((await order(o.id)).status, 'cancelado');
  const p = await delivery({}, '9.9.9.2'); await cx('POST', `/api/orders/${p.id}/part`, { method: 'Pix', amount: 5 });
  assert.equal((await cx('POST', `/api/delivery/${p.id}/cancel`, {})).status, 400);
});
test('5. cozinha recebe o CANCELADO também com o prato em preparo', async () => {
  const l = L('m9'); await put(gc, 'k5', { table: 'Mesa 6', lines: [l] });
  const o = await order('k5'); o.lines[0].st = 'preparando'; await put(cz, 'k5', o);
  await adm('POST', '/api/orders/k5/cancel-line', { line: l.id, motivo: 'desistiu' });
  const db = new (require('better-sqlite3'))(path.join(process.env.DATA_DIR, 'restaurante.db'), { readonly: true });
  assert.ok(db.prepare("SELECT text FROM print_jobs WHERE title LIKE 'Mesa 6 %'").all().some(j => /CANCELADO/.test(j.text))); db.close();
});
test('6. QR: casa cheia no mesmo Wi-Fi não trava, mas uma mesa só tem limite', async () => {
  const p = mk(); let ok = 0;
  for (let i = 0; i < 60; i++) if ((await p('POST', '/api/public/order', { table: 'Mesa ' + (10 + i % 20), items: [{ id: 'm14', qty: 1 }] }, '200.1.1.1')).status === 200) ok++;
  assert.equal(ok, 60);
  let last; for (let i = 0; i < 13; i++) last = await p('POST', '/api/public/order', { table: 'Mesa 31', items: [{ id: 'm14', qty: 1 }] }, '200.1.1.1');
  assert.equal(last.status, 429);
});
test('7. dois aparelhos na mesma mesa: uma comanda só, sem perder nem repetir item', async () => {
  const a = L('m9'), b = L('m8', { sent: false });
  await put(gc, 'd1', { table: 'Mesa 32', lines: [a] });
  let r = await put(cx, 'd2', { table: 'Mesa 32', lines: [b], cust: 'ana' });
  assert.equal(r.status, 200); assert.ok(r.body.docs.some(d => d.id === 'd2' && d.data === null));
  await put(cx, 'd2', { table: 'Mesa 32', lines: [{ ...b, qty: 2, sent: true }] });       // o aparelho ainda usa o número antigo
  const abertas = Object.values((await all()).orders).filter(o => o.table === 'Mesa 32' && o.status === 'aberto');
  assert.equal(abertas.length, 1); assert.equal(abertas[0].lines.length, 2); assert.equal(abertas[0].cust, 'ana');
  assert.equal(abertas[0].lines.find(l => l.id === b.id).qty, 2); assert.equal(abertas[0].lines.find(l => l.id === b.id).sent, true);
  assert.equal((await cx('POST', '/api/orders/d2/pay', { method: 'Pix' })).status, 400);   // não cobra a conta juntada sem conferir
  assert.equal((await cx('POST', '/api/orders/d1/pay', { method: 'Pix' })).status, 200);
});
test('7b. estornar conta de mesa ocupada pede para liberar a mesa; Balcão aceita vários', async () => {
  await put(cx, 'd3', { table: 'Mesa 32', lines: [L('m8')] });
  const r = await adm('POST', '/api/orders/d1/reopen', { motivo: 'erro' }); assert.equal(r.status, 400); assert.match(r.body.error, /outra comanda/);
  await put(cx, 'b1', { table: 'Balcão', lines: [L('m8')] }); await put(cx, 'b2', { table: 'Balcão', lines: [L('m8')] });
  assert.ok(await order('b1')); assert.ok(await order('b2'));
});
test('8. mesa juntada não reaparece; item novo do celular atrasado vai para a conta certa', async () => {
  const a = L('m9'), novo = L('m7');
  await put(gc, 'j1', { table: 'Mesa 33', lines: [a] }); await put(gc, 'j2', { table: 'Mesa 34', lines: [L('m8')] });
  const velho = await order('j1');
  await gc('POST', '/api/orders/j1/move', { to: 'Mesa 34', merge: true });
  assert.equal((await put(gc, 'j1', velho)).status, 200);
  assert.equal(await order('j1'), undefined); assert.equal((await order('j2')).lines.length, 2);
  await put(gc, 'j1', { ...velho, lines: [...velho.lines, novo] }); assert.equal((await order('j2')).lines.length, 3);
  await cx('POST', '/api/orders/j2/pay', { method: 'Pix' });
  // depois de paga: itens já cobrados não voltam, mas item novo não se perde
  await put(gc, 'j1', { ...velho, lines: [...velho.lines, novo] }); assert.equal(await order('j1'), undefined);
  const tarde = L('m6'); await put(gc, 'j1', { ...velho, lines: [...velho.lines, novo, tarde] });
  assert.deepEqual((await order('j1')).lines.map(l => l.id), [tarde.id]);
});
