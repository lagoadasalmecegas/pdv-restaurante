'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-pix-'));
process.env.DATA_DIR = DATA;
process.env.ADMIN_PASS = 'admin-123';
process.env.BACKUP_HOUR = '23';
const app = require('../server');
const pix = require('../pix');

/* lê o código campo a campo (ID + tamanho + valor) */
function parse(s) { const o = {}; for (let i = 0; i < s.length;) { const id = s.slice(i, i + 2), n = +s.slice(i + 2, i + 4); o[id] = s.slice(i + 4, i + 4 + n); i += 4 + n; } return o; }

test('CRC16 confere com o vetor de referência e o código se lê de ponta a ponta', () => {
  assert.equal(pix.crc16('123456789'), '29B1');
  const p = pix.payload({ chave: '52998224725', nome: 'Restaurante Pé de Moleque do Maranhão', cidade: 'São Luís', valor: 70.4 });
  assert.equal(pix.crc16(p.slice(0, -4)), p.slice(-4));
  const f = parse(p);
  assert.equal(f['00'], '01'); assert.equal(f['52'], '0000'); assert.equal(f['53'], '986'); assert.equal(f['54'], '70.40'); assert.equal(f['58'], 'BR');
  assert.equal(f['59'], 'RESTAURANTE PE DE MOLEQUE');  // corta em 25, sem acento, maiúsculas
  assert.equal(f['60'], 'SAO LUIS');
  assert.deepEqual(parse(f['26']), { '00': 'br.gov.bcb.pix', '01': '52998224725' });
  assert.equal(parse(f['62'])['05'], '***');
  assert.ok(!('54' in parse(pix.payload({ chave: 'a@b.co', nome: 'X', cidade: 'Y' }))), 'sem valor, sem campo 54');
});

test('validação das chaves', () => {
  const n = pix.normalizeChave;
  assert.deepEqual(n('cpfcnpj', '529.982.247-25'), { ok: true, value: '52998224725' });
  assert.equal(n('cpfcnpj', '529.982.247-26').ok, false);
  assert.equal(n('cpfcnpj', '111.111.111-11').ok, false);
  assert.deepEqual(n('cpfcnpj', '11.222.333/0001-81'), { ok: true, value: '11222333000181' });
  assert.equal(n('cpfcnpj', '11.222.333/0001-82').ok, false);
  assert.equal(n('cpfcnpj', '123').ok, false);
  assert.deepEqual(n('celular', '(98) 91234-5678'), { ok: true, value: '+5598912345678' });
  assert.deepEqual(n('celular', '+55 98 91234-5678'), { ok: true, value: '+5598912345678' });
  assert.equal(n('celular', '98 1234-5678').ok, false);   // 10 dígitos começando com 1 não é fixo/celular válido
  assert.deepEqual(n('email', ' Loja@Exemplo.com.br '), { ok: true, value: 'loja@exemplo.com.br' });
  assert.equal(n('email', 'sem-arroba').ok, false);
  assert.equal(n('aleatoria', '123e4567-e89b-12d3-a456-426614174000').ok, true);
  assert.equal(n('aleatoria', 'abc').ok, false);
  assert.equal(n('xyz', 'a').ok, false);
});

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
const uidn = () => Math.random().toString(36).slice(2, 9);

test('cadastro da chave, QR da conta com o valor certo e permissões', async () => {
  await app.start(0);
  base = 'http://127.0.0.1:' + app.server.address().port;
  const admin = client(); await admin.login('admin', 'admin-123');
  await admin.req('POST', '/api/users', { login: 'caixa1', name: 'c', role: 'caixa', pass: 'praia-52x' });
  await admin.req('POST', '/api/users', { login: 'garcom1', name: 'g', role: 'garcom', pass: 'gar123' });
  const caixa = client(); await caixa.login('caixa1', 'praia-52x');
  const garcom = client(); await garcom.login('garcom1', 'gar123');
  // uma conta de 2 x Prato do dia (R$ 32) com 10% de serviço = 70,40
  const o = { id: uidn(), table: 'Mesa 1', lines: [{ id: uidn(), item: 'm7', name: 'x', price: 1, qty: 2, sent: false, st: 'rascunho' }], status: 'aberto', createdAt: Date.now(), taxa: true, desc: 0, buggy: '', cust: '' };
  assert.equal((await caixa.req('PUT', `/api/doc/orders/${o.id}`, { data: o })).status, 200);
  // sem chave cadastrada
  let r = await caixa.req('GET', `/api/pix/order/${o.id}`);
  assert.equal(r.status, 400); assert.match(r.body.error, /não cadastrada/);
  // só o gerente cadastra; chave errada é recusada com mensagem clara
  assert.equal((await caixa.req('POST', '/api/pix/config', { tipo: 'cpfcnpj', chave: '52998224725', cidade: 'Sao Luis' })).status, 403);
  r = await admin.req('POST', '/api/pix/config', { tipo: 'cpfcnpj', chave: '529.982.247-26', cidade: 'Sao Luis' });
  assert.equal(r.status, 400); assert.match(r.body.error, /CPF inválido/);
  r = await admin.req('POST', '/api/pix/config', { tipo: 'cpfcnpj', chave: '529.982.247-25', cidade: '' });
  assert.equal(r.status, 400); assert.match(r.body.error, /cidade/);
  r = await admin.req('POST', '/api/pix/config', { tipo: 'cpfcnpj', chave: '529.982.247-25', nome: 'Bar do Zé', cidade: 'São Luís' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.docs[0].data.cfg.pix, { tipo: 'cpfcnpj', chave: '52998224725', nome: 'BAR DO ZE', cidade: 'SAO LUIS' });
  // o caixa e o gerente geram o QR; o valor vem do servidor, não do aparelho
  r = await caixa.req('GET', `/api/pix/order/${o.id}`);
  assert.equal(r.status, 200); assert.equal(r.body.total, 70.4);
  const f = parse(r.body.payload);
  assert.equal(f['54'], '70.40'); assert.equal(pix.crc16(r.body.payload.slice(0, -4)), r.body.payload.slice(-4));
  assert.equal(parse(f['26'])['01'], '52998224725');
  assert.equal((await garcom.req('GET', `/api/pix/order/${o.id}`)).status, 403);
  // PUT de cfg pelo caminho antigo também não deixa passar chave inválida
  const cfg = (await admin.req('GET', '/api/all')).body.cfg.main;
  cfg.cfg.pix = { tipo: 'email', chave: 'sem-arroba', cidade: 'X' };
  assert.equal((await admin.req('PUT', '/api/doc/cfg/main', { data: cfg })).status, 400);
  // conta paga não gera mais QR
  assert.equal((await caixa.req('POST', `/api/orders/${o.id}/pay`, { method: 'Pix' })).status, 200);
  assert.equal((await caixa.req('GET', `/api/pix/order/${o.id}`)).status, 400);
  // desligar: chave vazia
  assert.equal((await admin.req('POST', '/api/pix/config', { tipo: 'cpfcnpj', chave: '' })).body.docs[0].data.cfg.pix, null);
  const log = (await admin.req('GET', '/api/audit')).body.items;
  assert.ok(log.some(x => x.action === 'pix'));
  app.stop(); fs.rmSync(DATA, { recursive: true, force: true });
});
