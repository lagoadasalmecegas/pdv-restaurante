'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-print-'));
process.env.DATA_DIR = DATA;
process.env.ADMIN_PASS = 'admin-123';
process.env.BACKUP_HOUR = '23';
const app = require('../server');
const printing = require('../printing');
const { createAgent } = require('../agent/print-agent');

let base, admin, garcom, caixa, imp, printerServer, received = [];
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
const uidn = () => Math.random().toString(36).slice(2, 9);
const line = (item, qty = 1) => ({ id: uidn(), item, name: 'x', price: 1, qty, sent: false, st: 'rascunho' });
const order = (table, lines) => ({ id: uidn(), table, lines, status: 'aberto', createdAt: Date.now(), taxa: true, desc: 0, buggy: '', cust: '' });
const sendAll = async (cli, o) => {
  let r = await cli.req('PUT', `/api/doc/orders/${o.id}`, { data: o });
  const cur = r.body.docs[0].data; cur.lines.forEach(l => { l.sent = true; l.st = 'novo'; });
  r = await cli.req('PUT', `/api/doc/orders/${o.id}`, { data: cur });
  return r.body.docs[0].data;
};
const jobs = async () => (await admin.req('GET', '/api/print/status')).body.jobs;

test.before(async () => {
  await app.start(0);
  base = 'http://127.0.0.1:' + app.server.address().port;
  printerServer = net.createServer(s => { const ch = []; s.on('data', d => ch.push(d)); s.on('end', () => received.push(Buffer.concat(ch))); });
  await new Promise(r => printerServer.listen(0, '127.0.0.1', r));
  admin = client(); await admin.login('admin', 'admin-123');
  for (const [login, role, pass] of [['garcom1', 'garcom', 'gar123'], ['caixa1', 'caixa', 'praia-52x'], ['imp1', 'impressora', 'imp12345']]) await admin.req('POST', '/api/users', { login, name: login, role, pass });
  garcom = client(); await garcom.login('garcom1', 'gar123');
  caixa = client(); await caixa.login('caixa1', 'praia-52x');
  imp = client(); await imp.login('imp1', 'imp12345');
});
test.after(() => { app.stop(); printerServer.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

test('acentos saem na tabela CP860 e os comandos de corte estão presentes', () => {
  assert.deepEqual(printing.encode('ação é Ç Õ ü'), [0x61, 0x87, 0x84, 0x6F, 0x20, 0x82, 0x20, 0x80, 0x20, 0x99, 0x20, 0x81]);
  assert.deepEqual(printing.encode('R$ 1,00 × 2 — ok'), Array.from('R$ 1,00 x 2 - ok', c => c.charCodeAt(0)));
  assert.deepEqual(printing.encode('日'), [0x3F]);
  const e = printing.teste('Cozinha', 32, 3).bytes();
  assert.deepEqual([...e.subarray(0, 5)], [0x1B, 0x40, 0x1B, 0x74, 3]);
  assert.deepEqual([...e.subarray(-4)], [0x1D, 0x56, 0x42, 0x03]);
  const lines = printing.teste('Cozinha', 32, 3).text().split('\n');
  assert.ok(lines.every(l => l.length <= 32), 'nenhuma linha passa da largura');
});

test('com o setor desligado nada é enfileirado; ligado, sai um papel por setor', async () => {
  const o1 = await sendAll(garcom, order('Mesa 1', [line('m4')]));
  assert.equal((await jobs()).length, 0);
  const cfg = (await admin.req('GET', '/api/all')).body.cfg.main;
  cfg.cfg.setores = [{ id: 'cozinha', nome: 'Cozinha', ativo: true, cols: 48 }, { id: 'bar', nome: 'Bar', ativo: true, cols: 32 }, { id: 'caixa', nome: 'Caixa', ativo: true, cols: 48 }];
  assert.equal((await admin.req('PUT', '/api/doc/cfg/main', { data: cfg })).status, 200);
  // X-Bacon (cozinha) + Cerveja (bar) + Água (sem setor)
  const m = (await admin.req('GET', '/api/all')).body.menu.m15; // cerveja
  await admin.req('PUT', '/api/doc/menu/m15', { data: { ...m, setor: 'bar' } });
  const agua = (await admin.req('GET', '/api/all')).body.menu.m14;
  await admin.req('PUT', '/api/doc/menu/m14', { data: { ...agua, setor: '' } });
  const o2 = await sendAll(garcom, order('Mesa 2', [line('m4', 2), line('m15', 3), line('m14', 1)]));
  const js = await jobs();
  assert.equal(js.length, 2);
  assert.deepEqual(js.map(j => j.printer).sort(), ['bar', 'cozinha']);
  // reenviar não duplica
  await garcom.req('PUT', `/api/doc/orders/${o2.id}`, { data: o2 });
  assert.equal((await jobs()).length, 2);
});

test('o agente busca, imprime pela rede e confirma; sem agente nada some', async () => {
  const port = printerServer.address().port;
  const ag = createAgent({ server: base, login: 'imp1', pass: 'imp12345', printers: { cozinha: 'tcp://127.0.0.1:' + port, bar: 'tcp://127.0.0.1:' + port } }, () => {});
  assert.equal((await admin.req('GET', '/api/print/status')).body.agents.cozinha, false);
  assert.equal(await ag.tick(), 2);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(received.length, 2);
  const cozinha = received.find(b => b.includes(Buffer.from('2x X-Bacon')));
  const bar = received.find(b => b.includes(Buffer.from('3x Cerveja long neck')));
  assert.ok(cozinha && bar, 'cada setor recebeu só os seus itens');
  assert.ok(!cozinha.includes(Buffer.from('Cerveja')) && !bar.includes(Buffer.from('X-Bacon')));
  assert.ok(!cozinha.includes(Buffer.from('Agua')) && !bar.includes(Buffer.from('gua mineral')));
  assert.equal((await jobs()).filter(j => j.status === 'done').length, 2);
  assert.equal((await admin.req('GET', '/api/print/status')).body.agents.cozinha, true);
  assert.equal(await ag.tick(), 0);
});

test('impressora desligada: o trabalho volta para a fila e é tentado de novo', async () => {
  const o = await sendAll(garcom, order('Mesa 3', [line('m4')]));
  const ag = createAgent({ server: base, login: 'imp1', pass: 'imp12345', printers: { cozinha: 'tcp://127.0.0.1:1' } }, () => {});
  assert.equal(await ag.tick(), 1);
  let j = (await jobs()).find(x => x.title.startsWith('Mesa 3'));
  assert.equal(j.status, 'pending'); assert.match(j.error, /impressora/);
  // liga a impressora: o gerente manda tentar de novo e agora imprime
  await admin.req('POST', `/api/print/${j.id}/retry`);
  const port = printerServer.address().port;
  const ag2 = createAgent({ server: base, login: 'imp1', pass: 'imp12345', printers: { cozinha: 'tcp://127.0.0.1:' + port } }, () => {});
  const n = received.length;
  assert.equal(await ag2.tick(), 1);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(received.length, n + 1);
  assert.equal((await jobs()).find(x => x.id === j.id).status, 'done');
  assert.ok(o.id);
});

test('pedir a conta e recibo: imprime no caixa; sem impressora devolve o texto para o navegador', async () => {
  const o = await sendAll(garcom, order('Mesa 4', [line('m7', 2)]));
  const before = (await jobs()).length;
  const b = { ...o, bill: true };
  await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: b });
  const js = await jobs();
  assert.ok(js.length > before, 'o pedido da conta gerou um papel');
  const conta = js.find(j => j.kind === 'conta' && j.title.includes('Mesa 4'));
  assert.ok(conta && conta.printer === 'caixa');
  // pedir de novo com a conta já pedida não duplica
  const n = (await jobs()).filter(j => j.kind === 'conta').length;
  await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: { ...b, _rev: undefined } });
  assert.equal((await jobs()).filter(j => j.kind === 'conta').length, n);
  // impressão manual
  const r = await garcom.req('POST', `/api/print/order/${o.id}`, { kind: 'conta' });
  assert.equal(r.status, 200); assert.equal(r.body.queued, true);
  assert.match(r.body.text, /CONTA PARA CONFERENCIA/); assert.match(r.body.text, /Prato do dia/); assert.match(r.body.text, /TOTAL\s+R\$ 70,40/);
  assert.equal((await garcom.req('POST', `/api/print/order/${o.id}`, { kind: 'recibo' })).status, 400);
  const p = await caixa.req('POST', `/api/orders/${o.id}/pay`, { method: 'Dinheiro', recv: 100 });
  assert.equal(p.status, 200);
  const rec = await caixa.req('POST', `/api/print/order/${o.id}`, { kind: 'recibo' });
  assert.match(rec.body.text, /RECIBO/); assert.match(rec.body.text, /Troco\s+R\$ 29,60/);
  // caixa desligado → só o texto
  const cfg = (await admin.req('GET', '/api/all')).body.cfg.main;
  cfg.cfg.setores.find(x => x.id === 'caixa').ativo = false;
  await admin.req('PUT', '/api/doc/cfg/main', { data: cfg });
  const off = await caixa.req('POST', `/api/print/order/${o.id}`, { kind: 'recibo' });
  assert.equal(off.body.queued, false); assert.ok(off.body.text.length > 50);
});

test('permissões da impressão', async () => {
  assert.equal((await garcom.req('POST', '/api/print/claim', { printers: ['cozinha'] })).status, 403);
  assert.equal((await caixa.req('POST', '/api/print/claim', { printers: ['cozinha'] })).status, 403);
  assert.equal((await garcom.req('GET', '/api/print/status')).status, 403);
  assert.equal((await garcom.req('POST', '/api/print/test', { printer: 'cozinha' })).status, 403);
  assert.equal((await client().req('POST', '/api/print/claim', { printers: ['cozinha'] })).status, 401);
  // o usuário do agente não lê nem escreve dados
  assert.deepEqual(Object.keys((await imp.req('GET', '/api/all')).body), []);
  assert.equal((await imp.req('PUT', '/api/doc/menu/m0', { data: { name: 'x', price: 1 } })).status, 403);
  assert.equal((await imp.req('GET', '/api/users')).status, 403);
  assert.equal((await admin.req('POST', '/api/print/test', { printer: 'bar' })).status, 200);
  assert.equal((await admin.req('POST', '/api/print/test', { printer: 'xyz' })).status, 400);
});
