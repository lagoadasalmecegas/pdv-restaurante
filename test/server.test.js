'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-test-'));
process.env.DATA_DIR = DATA;
process.env.ADMIN_PASS = 'admin-123';
process.env.BACKUP_HOUR = '0';
const app = require('../server');

let base;
function client() {
  let cookie = '';
  const c = {
    async req(method, url, body, extra) {
      const r = await fetch(base + url, {
        method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(extra || {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const sc = r.headers.get('set-cookie');
      if (sc) { const v = sc.split(';')[0]; cookie = v.endsWith('=') ? '' : v; }
      let j = null; try { j = await r.json(); } catch (e) { /* sem corpo */ }
      return { status: r.status, body: j, headers: r.headers };
    },
    login: async (login, pass) => c.req('POST', '/api/login', { login, pass }),
  };
  return c;
}
const uidn = () => Math.random().toString(36).slice(2, 9);
const line = (item, qty = 1, extra) => ({ id: uidn(), item, name: 'x', price: 0.01, qty, sent: false, st: 'rascunho', ...extra });
const order = (table, lines, extra) => ({ id: uidn(), table, lines, status: 'aberto', createdAt: Date.now(), taxa: true, desc: 0, buggy: '', cust: '', ...extra });

let admin, caixa, garcom, cozinha;
test.before(async () => {
  await app.start(0);
  base = 'http://127.0.0.1:' + app.server.address().port;
  admin = client();
  assert.equal((await admin.login('admin', 'admin-123')).status, 200);
  for (const [login, role, pass] of [['caixa1', 'caixa', 'praia-52x'], ['garcom1', 'garcom', 'gar123'], ['cozinha1', 'cozinha', 'coz123']]) {
    const r = await admin.req('POST', '/api/users', { login, name: login, role, pass });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  caixa = client(); garcom = client(); cozinha = client();
  assert.equal((await caixa.login('caixa1', 'praia-52x')).status, 200);
  assert.equal((await garcom.login('garcom1', 'gar123')).status, 200);
  assert.equal((await cozinha.login('cozinha1', 'coz123')).status, 200);
});
test.after(() => { app.stop(); fs.rmSync(DATA, { recursive: true, force: true }); });

test('sem login nada é acessível', async () => {
  const c = client();
  assert.equal((await c.req('GET', '/api/all')).status, 401);
  assert.equal((await c.req('PUT', '/api/doc/menu/x', { data: { name: 'a', price: 1 } })).status, 401);
  assert.equal((await c.req('GET', '/api/backup')).status, 401);
  assert.equal((await c.req('GET', '/api/events')).status, 401);
  assert.equal((await c.login('admin', 'errada')).status, 401);
});

test('cada cargo lê só o que precisa', async () => {
  const a = (await admin.req('GET', '/api/all')).body;
  assert.ok(a.customers && a.cash && a.senhas);
  const g = (await garcom.req('GET', '/api/all')).body;
  assert.ok(g.menu && g.orders && !g.customers && !g.cash && !g.fichas);
  const k = (await cozinha.req('GET', '/api/all')).body;
  assert.ok(k.orders && !k.senhas && !k.buggies && !k.customers);
});

test('permissões de escrita por cargo', async () => {
  assert.equal((await garcom.req('PUT', '/api/doc/menu/m0', { data: { name: 'Hack', price: 0 } })).status, 403);
  assert.equal((await garcom.req('PUT', '/api/doc/cfg/main', { data: { cfg: {}, tables: [] } })).status, 403);
  assert.equal((await caixa.req('PUT', '/api/doc/menu/m0', { data: { name: 'Hack', price: 0 } })).status, 403);
  assert.equal((await garcom.req('DELETE', '/api/doc/menu/m0')).status, 403);
  assert.equal((await caixa.req('DELETE', '/api/doc/menu/m0')).status, 403);
  assert.equal((await garcom.req('GET', '/api/users')).status, 403);
  assert.equal((await garcom.req('GET', '/api/audit')).status, 403);
  assert.equal((await garcom.req('POST', '/api/stock/pao/adjust', { delta: 100 })).status, 403);
  assert.equal((await caixa.req('POST', '/api/stock/pao/adjust', { delta: 100 })).status, 403);
  assert.equal((await garcom.req('POST', '/api/admin/reset-sales', { confirm: 'ZERAR' })).status, 403);
});

test('preço vem do cardápio e a baixa de estoque é feita no servidor', async () => {
  const stockBefore = (await admin.req('GET', '/api/all')).body.stock.pao.qty;
  const l = line('m4', 2);                         // X-Bacon, preço adulterado para 0,01
  const o = order('Mesa 1', [l]);
  let r = await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: o });
  assert.equal(r.status, 200);
  assert.equal(r.body.docs[0].data.lines[0].price, 29.9);
  assert.equal(r.body.docs[0].data.lines[0].name, 'X-Bacon');
  // enviar à cozinha
  const cur = r.body.docs[0].data;
  cur.lines[0].sent = true; cur.lines[0].st = 'novo';
  r = await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: cur });
  assert.equal(r.status, 200);
  const stock = r.body.docs.find(d => d.col === 'stock');
  assert.equal(stock.data.qty, stockBefore - 2);
  // reenviar o mesmo pedido não baixa de novo
  r = await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: r.body.docs[0].data });
  assert.equal(r.body.docs.find(d => d.col === 'stock'), undefined);
  // o aparelho não consegue gravar estoque
  assert.equal((await garcom.req('PUT', '/api/doc/stock/pao', { data: { name: 'Pão', unit: 'un', qty: 999, min: 1 } })).status, 403);
  assert.equal((await admin.req('GET', '/api/all')).body.stock.pao.qty, stockBefore - 2);
  // gerente edita o insumo mas não consegue mudar a quantidade pelo PUT
  const rr = await admin.req('PUT', '/api/doc/stock/pao', { data: { name: 'Pão de hambúrguer', unit: 'un', qty: 9999, min: 20 } });
  assert.equal(rr.status, 200);
  assert.equal(rr.body.docs[0].data.qty, stockBefore - 2);
  assert.equal(rr.body.docs[0].data.min, 20);
});

test('edição simultânea da mesma conta não perde itens', async () => {
  const o = order('Mesa 2', [line('m0')]);
  let r = await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: o });
  const base0 = r.body.docs[0].data;
  // aparelho A adiciona um item
  const a = JSON.parse(JSON.stringify(base0)); a.lines.push(line('m1'));
  r = await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: a });
  assert.equal(r.status, 200); assert.equal(r.body.docs[0].data.lines.length, 2);
  // aparelho B (com a versão antiga) adiciona outro item
  const b = JSON.parse(JSON.stringify(base0)); b.lines.push(line('m2'));
  r = await caixa.req('PUT', `/api/doc/orders/${o.id}`, { data: b });
  assert.equal(r.status, 200);
  assert.equal(r.body.merged, true);
  assert.deepEqual(r.body.docs[0].data.lines.map(l => l.item).sort(), ['m0', 'm1', 'm2']);
});

test('garçom não altera desconto nem fecha a conta; cozinha só muda o andamento', async () => {
  const o = order('Mesa 3', [line('m7')], { desc: 50 });
  let r = await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: { ...o, status: 'pago', total: 0 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.docs[0].data.status, 'aberto');
  assert.equal(r.body.docs[0].data.desc, 0);
  assert.equal((await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: { ...r.body.docs[0].data, status: 'pago' } })).body.docs[0].data.status, 'aberto');
  // envia
  const cur = r.body.docs[0].data; cur.lines[0].sent = true;
  r = await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: cur });
  const sent = r.body.docs[0].data;
  // cozinha move para "preparando" e tenta mexer em preço/quantidade
  const k = JSON.parse(JSON.stringify(sent)); k.lines[0].st = 'preparando'; k.lines[0].price = 1; k.lines[0].qty = 50; k.desc = 99;
  r = await cozinha.req('PUT', `/api/doc/orders/${o.id}`, { data: k });
  assert.equal(r.status, 200);
  const d = r.body.docs[0].data;
  assert.equal(d.lines[0].st, 'preparando'); assert.equal(d.lines[0].price, 32); assert.equal(d.lines[0].qty, 1); assert.equal(d.desc, 0);
  // cozinha não cria pedido
  assert.equal((await cozinha.req('PUT', `/api/doc/orders/${uidn()}`, { data: order('Mesa 4', [line('m0')]) })).status, 403);
});

test('pagamento calculado no servidor, com comissão, e sem pagar duas vezes', async () => {
  // parceiro com comissão padrão (10%) e conta com desconto
  const b = { id: 'b1', name: 'Zé', tipo: 'bugueiro', com: '' };
  assert.equal((await caixa.req('PUT', '/api/doc/buggies/b1', { data: b })).status, 200);
  const o = order('Mesa 5', [line('m7', 2)], { buggy: 'b1', desc: 4 });  // 2 x 32 = 64
  let r = await caixa.req('PUT', `/api/doc/orders/${o.id}`, { data: o });
  assert.equal(r.body.docs[0].data.desc, 4);
  assert.equal((await garcom.req('POST', `/api/orders/${o.id}/pay`, { method: 'Pix' })).status, 403);
  assert.equal((await caixa.req('POST', `/api/orders/${o.id}/pay`, { method: 'Cheque' })).status, 400);
  assert.equal((await caixa.req('POST', `/api/orders/${o.id}/pay`, { method: 'Dinheiro', recv: 10 })).status, 400);
  const opid = 'op-' + uidn();
  r = await caixa.req('POST', `/api/orders/${o.id}/pay`, { method: 'Pix', opid });
  assert.equal(r.status, 200);
  const p = r.body.docs.find(d => d.col === 'orders').data;
  assert.equal(p.status, 'pago'); assert.equal(p.sub, 64); assert.equal(p.total, 66.4);   // 64 + 6,40 − 4
  assert.equal(p.comBase, 60); assert.equal(p.comRate, 10); assert.equal(p.com, 6);
  // mesma operação repetida (queda de rede) → mesma resposta, sem erro
  r = await caixa.req('POST', `/api/orders/${o.id}/pay`, { method: 'Pix', opid });
  assert.equal(r.status, 200); assert.equal(r.body.dup, true);
  // outra tentativa de pagar → conflito
  assert.equal((await caixa.req('POST', `/api/orders/${o.id}/pay`, { method: 'Dinheiro', recv: 100 })).status, 409);
  // conta paga é imutável
  assert.equal((await garcom.req('PUT', `/api/doc/orders/${o.id}`, { data: { ...o, desc: 0 } })).status, 409);
  assert.equal((await caixa.req('DELETE', `/api/doc/orders/${o.id}`)).status, 403);
});

test('número da senha é sequencial e gerado pelo servidor', async () => {
  const a = await garcom.req('POST', '/api/senhas', { buggy: 'b1' });
  const b = await caixa.req('POST', '/api/senhas', { buggy: 'b1' });
  assert.equal(a.status, 200);
  assert.equal(b.body.docs[0].data.n, a.body.docs[0].data.n + 1);
  assert.equal((await caixa.req('POST', '/api/senhas', { buggy: 'nao-existe' })).status, 400);
  // o aparelho só consegue vincular a senha a uma conta, não mudar número nem dono
  const s = a.body.docs[0].data;
  const r = await garcom.req('PUT', `/api/doc/senhas/${s.id}`, { data: { ...s, n: 999, buggy: 'x', order: 'ord1' } });
  assert.equal(r.body.docs[0].data.n, s.n); assert.equal(r.body.docs[0].data.buggy, 'b1'); assert.equal(r.body.docs[0].data.order, 'ord1');
  assert.equal((await garcom.req('PUT', `/api/doc/senhas/${uidn()}`, { data: { n: 1, buggy: 'b1' } })).status, 400);
});

test('ajuste de estoque só pelo gerente, com idempotência', async () => {
  const before = (await admin.req('GET', '/api/all')).body.stock.caf.qty;
  const opid = 'adj-' + uidn();
  let r = await admin.req('POST', '/api/stock/caf/adjust', { delta: 5, opid });
  assert.equal(r.body.docs[0].data.qty, before + 5);
  r = await admin.req('POST', '/api/stock/caf/adjust', { delta: 5, opid });
  assert.equal(r.body.dup, true);
  assert.equal((await admin.req('GET', '/api/all')).body.stock.caf.qty, before + 5);
  r = await admin.req('POST', '/api/stock/caf/adjust', { set: 1 });
  assert.equal(r.body.docs[0].data.qty, 1);
  r = await admin.req('POST', '/api/stock/caf/adjust', { delta: -100 });
  assert.equal(r.body.docs[0].data.qty, 0);
});

test('cardápio digital: sem login, só cria pedido pendente, com validação', async () => {
  const pub = client();
  const m = await pub.req('GET', '/api/public/menu');
  assert.equal(m.status, 200);
  assert.ok(m.body.items.length > 5 && m.body.tables.includes('Mesa 6'));
  assert.equal(m.body.items[0].stock, undefined);
  const st0 = (await admin.req('GET', '/api/all')).body.stock.ref.qty;
  assert.equal((await pub.req('POST', '/api/public/order', { table: 'Mesa 999', items: [{ id: 'm13', qty: 1 }] })).status, 400);
  assert.equal((await pub.req('POST', '/api/public/order', { table: 'Mesa 6', items: [{ id: 'm13', qty: 500 }] })).status, 400);
  assert.equal((await pub.req('POST', '/api/public/order', { table: 'Mesa 6', items: [{ id: 'inexistente', qty: 1 }] })).status, 400);
  assert.equal((await pub.req('POST', '/api/public/order', { table: 'Mesa 6', items: [] })).status, 400);
  const r = await pub.req('POST', '/api/public/order', { table: 'Mesa 6', items: [{ id: 'm13', qty: 2 }, { id: 'm14', qty: 1 }] });
  assert.equal(r.status, 200); assert.equal(r.body.direto, false);
  const all = (await admin.req('GET', '/api/all')).body;
  const o = Object.values(all.orders).find(x => x.table === 'Mesa 6');
  assert.equal(o.lines.length, 2); assert.ok(o.lines.every(l => !l.sent && l.qr));
  assert.equal(all.stock.ref.qty, st0);                       // ainda não baixou
  // o cliente não alcança nenhuma rota interna
  assert.equal((await pub.req('GET', '/api/all')).status, 401);
  assert.equal((await pub.req('PUT', '/api/doc/orders/zzz', { data: o })).status, 401);
  // modo direto: vai para a cozinha e baixa o estoque
  const cfg = all.cfg.main; cfg.cfg.qrDireto = true;
  assert.equal((await admin.req('PUT', '/api/doc/cfg/main', { data: cfg })).status, 200);
  const r2 = await pub.req('POST', '/api/public/order', { table: 'Mesa 7', items: [{ id: 'm13', qty: 3 }] });
  assert.equal(r2.body.direto, true);
  const a2 = (await admin.req('GET', '/api/all')).body;
  assert.equal(a2.stock.ref.qty, st0 - 3);
  assert.ok(Object.values(a2.orders).find(x => x.table === 'Mesa 7').lines[0].sent);
});

test('usuários: último gerente protegido e sessão invalidada ao trocar a senha', async () => {
  const users = (await admin.req('GET', '/api/users')).body.users;
  const me = users.find(u => u.login === 'admin');
  assert.equal((await admin.req('DELETE', `/api/users/${me.id}`)).status, 400);
  assert.equal((await admin.req('PUT', `/api/users/${me.id}`, { role: 'caixa' })).status, 400);
  assert.equal((await admin.req('POST', '/api/users', { login: 'x', name: 'x', role: 'gerente', pass: '123456' })).status, 400);
  assert.equal((await admin.req('POST', '/api/users', { login: 'fraco', name: 'F', role: 'caixa', pass: '12' })).status, 400);
  const g = users.find(u => u.login === 'garcom1');
  const old = client(); await old.login('garcom1', 'gar123');
  assert.equal((await old.req('GET', '/api/me')).status, 200);
  assert.equal((await admin.req('PUT', `/api/users/${g.id}`, { pass: 'nova1234' })).status, 200);
  assert.equal((await old.req('GET', '/api/me')).status, 401);
  assert.equal((await client().login('garcom1', 'gar123')).status, 401);
  assert.equal((await client().login('garcom1', 'nova1234')).status, 200);
  // desativar bloqueia o acesso
  assert.equal((await admin.req('PUT', `/api/users/${g.id}`, { active: false })).status, 200);
  assert.equal((await client().login('garcom1', 'nova1234')).status, 401);
  // troca da própria senha mantém a sessão
  assert.equal((await caixa.req('POST', '/api/me/password', { old: 'errada', new: 'abcdef' })).status, 403);
  assert.equal((await caixa.req('POST', '/api/me/password', { old: 'praia-52x', new: 'abcdef' })).status, 200);
  assert.equal((await caixa.req('GET', '/api/me')).status, 200);
});

test('zerar vendas exige confirmação e faz backup antes', async () => {
  assert.equal((await admin.req('POST', '/api/admin/reset-sales', {})).status, 400);
  assert.equal((await admin.req('POST', '/api/admin/reset-sales', { confirm: 'zerar' })).status, 400);
  const r = await admin.req('POST', '/api/admin/reset-sales', { confirm: 'ZERAR' });
  assert.equal(r.status, 200);
  assert.ok(fs.existsSync(path.join(DATA, 'backups', r.body.backup)));
  const all = (await admin.req('GET', '/api/all')).body;
  assert.equal(Object.keys(all.orders).length, 0); assert.equal(Object.keys(all.buggies).length, 0);
  assert.ok(Object.keys(all.menu).length > 0);                 // cardápio e estoque ficam
  const log = (await admin.req('GET', '/api/audit')).body.items;
  assert.ok(log.some(x => x.action === 'zerou vendas') && log.some(x => x.action === 'pagamento'));
});

test('backup automático do dia é criado e o download exige gerente', async () => {
  await new Promise(r => setTimeout(r, 6500));
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  assert.ok(fs.existsSync(path.join(DATA, 'backups', `restaurante-${day}.db`)), fs.readdirSync(path.join(DATA, 'backups')).join(','));
  const r = await fetch(base + '/api/backup', { headers: { Cookie: '' } });
  assert.equal(r.status, 401);
});

test('arquivos estáticos: sem travessia de pasta e com cabeçalhos de segurança', async () => {
  let r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  for (const p of ['/..%2Fserver.js', '/%2e%2e/server.js', '/../data/restaurante.db', '/data/session.key', '/server.js', '/db.js', '/package.json']) {
    r = await fetch(base + p);
    assert.ok([403, 404].includes(r.status) || (await r.text()).indexOf('createServer') < 0, p + ' → ' + r.status);
    assert.notEqual(r.status, 200, p);
  }
  assert.equal((await fetch(base + '/health')).status, 200);
});

test('proteções: origem diferente e excesso de tentativas de login', async () => {
  const r = await admin.req('POST', '/api/users', { login: 'zz', name: 'z', role: 'caixa', pass: '123456' }, { Origin: 'https://site-malicioso.com' });
  assert.equal(r.status, 403);
  const c = client();
  let last;
  for (let i = 0; i < 10; i++) last = await c.login('alguem', 'errada' + i);
  assert.equal(last.status, 429);
  assert.equal((await c.login('alguem', 'errada')).status, 429);
});
