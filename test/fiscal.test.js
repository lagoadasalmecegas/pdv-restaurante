'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

/* emissor de mentira: guarda o que recebe e responde o que o teste mandar */
const seen = []; let next = [];
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', c => { b += c; });
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: b ? JSON.parse(b) : null });
    const r = next.shift() || { http: 200, json: {} };
    if (r.drop) return req.socket.destroy();
    res.writeHead(r.http, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r.json));
  });
});

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-fisc-'));
process.env.DATA_DIR = DATA;
process.env.ADMIN_PASS = 'admin-123';
process.env.BACKUP_HOUR = '23';
let app, base;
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
const uid = () => Math.random().toString(36).slice(2, 10);
const AUTH = 'Basic ' + Buffer.from('TOKEN-SECRETO-123:').toString('base64');
const OK = (n = 1) => ({ http: 200, json: { status: 'autorizado', numero: String(n), serie: '1', chave_nfe: 'NFe' + '2'.repeat(44), qrcode_url: 'https://sefaz.ce.gov.br/qr?p=abc', url_consulta_nf: 'https://sefaz.ce.gov.br/consulta', caminho_xml_nota_fiscal: '/arquivos/x.xml', caminho_danfe: '/arquivos/x.html' } });

async function paidOrder(admin, lines, extra = {}) {
  const o = { id: uid(), table: 'Mesa 3', lines: lines.map(([item, qty]) => ({ id: uid(), item, name: 'x', price: 1, qty, sent: false, st: 'rascunho' })), status: 'aberto', createdAt: Date.now(), taxa: true, desc: 0, buggy: '', cust: '', ...extra };
  assert.equal((await admin.req('PUT', `/api/doc/orders/${o.id}`, { data: o })).status, 200);
  const r = await admin.req('POST', `/api/orders/${o.id}/pay`, { method: 'Pix' });
  assert.equal(r.status, 200);
  return o.id;
}
const getOrder = async (admin, id) => (await admin.req('GET', '/api/all')).body.orders[id];

test('nota fiscal: configuração, montagem, autorização, erros, pendência, cancelamento e impressão', async () => {
  await new Promise(r => fake.listen(0, r));
  process.env.FISCAL_BASE_URL = 'http://127.0.0.1:' + fake.address().port;
  app = require('../server');
  try {
    await app.start(0);
    base = 'http://127.0.0.1:' + app.server.address().port;
    const admin = client(); await admin.login('admin', 'admin-123');
    await admin.req('POST', '/api/users', { login: 'caixa1', name: 'c', role: 'caixa', pass: 'cx123456' });
    await admin.req('POST', '/api/users', { login: 'gar1', name: 'g', role: 'garcom', pass: 'gar12345' });
    const cx = client(); await cx.login('caixa1', 'cx123456');
    const gar = client(); await gar.login('gar1', 'gar12345');

    // desligada: não emite
    const id0 = await paidOrder(admin, [['m7', 1]]);
    let r = await cx.req('POST', `/api/fiscal/emit/${id0}`, {}); assert.equal(r.status, 400); assert.match(r.body.error, /desligada/);

    // configuração: só gerente, CNPJ conferido, token nunca volta para a tela
    const cfg = { on: true, regime: 'simples', ambiente: 'homologacao', cnpj: '11.222.333/0001-81', padrao: { ncm: '2106.90.90', cfop: '5102', origem: '0', cst: '102' }, tokens: { homologacao: 'TOKEN-SECRETO-123' } };
    assert.equal((await cx.req('POST', '/api/fiscal/config', cfg)).status, 403);
    assert.match((await admin.req('POST', '/api/fiscal/config', { ...cfg, cnpj: '11.222.333/0001-82' })).body.error, /CNPJ/);
    r = await admin.req('POST', '/api/fiscal/config', cfg); assert.equal(r.status, 200);
    for (const who of [admin, cx, gar]) { const all = JSON.stringify((await who.req('GET', '/api/all')).body); assert.ok(!all.includes('TOKEN-SECRETO-123')); }
    const f = (await admin.req('GET', '/api/all')).body.cfg.main.cfg.fiscal;
    assert.equal(f.cnpj, '11222333000181'); assert.equal(f.padrao.ncm, '21069090'); assert.equal(f.tokenSet.homologacao, true); assert.equal(f.tokenSet.producao, false);
    // um PUT comum em cfg não consegue mexer na configuração fiscal
    const main = (await admin.req('GET', '/api/all')).body.cfg.main; main.cfg.fiscal = { on: false, regime: 'mei' };
    await admin.req('PUT', '/api/doc/cfg/main', { data: main });
    assert.equal((await admin.req('GET', '/api/all')).body.cfg.main.cfg.fiscal.regime, 'simples');

    // regime indefinido bloqueia
    await admin.req('POST', '/api/fiscal/config', { ...cfg, regime: 'indefinido', tokens: {} });
    r = await cx.req('POST', `/api/fiscal/emit/${id0}`, {}); assert.equal(r.status, 400); assert.match(r.body.error, /regime/);
    await admin.req('POST', '/api/fiscal/config', { ...cfg, regime: 'outro', tokens: {} });
    assert.match((await cx.req('POST', `/api/fiscal/emit/${id0}`, {})).body.error, /MEI e Simples/);
    await admin.req('POST', '/api/fiscal/config', { ...cfg, tokens: {} });

    // conta aberta e CPF inválido
    const open = { id: uid(), table: 'Mesa 9', lines: [], status: 'aberto', createdAt: Date.now(), taxa: true, desc: 0, buggy: '', cust: '' };
    await admin.req('PUT', `/api/doc/orders/${open.id}`, { data: open });
    assert.match((await cx.req('POST', `/api/fiscal/emit/${open.id}`, {})).body.error, /paga/);
    assert.match((await cx.req('POST', `/api/fiscal/emit/${id0}`, { cpf: '111.111.111-11' })).body.error, /CPF/);
    assert.equal((await gar.req('POST', `/api/fiscal/emit/${id0}`, {})).status, 403);

    // emissão: 59 de itens, 1 de desconto, 5,90 de serviço -> total 63,90; as somas dos itens batem com o cabeçalho
    const id1 = await paidOrder(admin, [['m7', 1], ['m0', 3]], { desc: 1 });
    seen.length = 0; next = [OK(7)];
    r = await cx.req('POST', `/api/fiscal/emit/${id1}`, { cpf: '529.982.247-25' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.nfce.status, 'autorizada'); assert.equal(r.body.nfce.numero, '7');
    assert.equal(seen.length, 1); const s1 = seen[0];
    assert.equal(s1.method, 'POST'); assert.match(s1.url, /^\/v2\/nfce\?ref=pdv-/); assert.equal(s1.auth, AUTH);
    const b = s1.body, sum = k => Math.round(b.items.reduce((a, i) => a + (i[k] || 0), 0) * 100) / 100;
    assert.equal(b.cnpj_emitente, '11222333000181'); assert.equal(b.cpf_destinatario, '52998224725'); assert.equal(b.presenca_comprador, 1);
    assert.equal(b.valor_produtos, 59); assert.equal(b.valor_desconto, 1); assert.equal(b.valor_outras_despesas, 5.9); assert.equal(b.valor_total, 63.9);
    assert.equal(sum('valor_bruto'), b.valor_produtos); assert.equal(sum('valor_desconto'), b.valor_desconto); assert.equal(sum('valor_outras_despesas'), b.valor_outras_despesas);
    assert.deepEqual(b.formas_pagamento, [{ forma_pagamento: '17', valor_pagamento: 63.9 }]);
    assert.equal(b.items[0].codigo_ncm, '21069090'); assert.equal(b.items[0].icms_situacao_tributaria, '102'); assert.match(b.data_emissao, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    // o servidor, não a tela, é quem define preço e totais
    const o1 = await getOrder(admin, id1); assert.equal(o1.total, 63.9); assert.equal(o1.nfce.chave.length, 47);
    // pedir de novo não emite outra nota
    r = await cx.req('POST', `/api/fiscal/emit/${id1}`, {}); assert.equal(r.status, 200); assert.equal(r.body.dup, true); assert.equal(seen.length, 1);
    // conta paga não aceita edição pela tela: a nota fica intacta
    await cx.req('PUT', `/api/doc/orders/${id1}`, { data: { ...o1, nfce: null } });
    assert.equal((await getOrder(admin, id1)).nfce.status, 'autorizada');

    // rejeitada: mostra o motivo; ao tentar de novo usa outra referência
    const id2 = await paidOrder(admin, [['m7', 2]]);
    next = [{ http: 422, json: { status: 'erro_autorizacao', mensagem_sefaz: 'Rejeicao: NCM invalido' } }];
    r = await cx.req('POST', `/api/fiscal/emit/${id2}`, {}); assert.equal(r.body.nfce.status, 'rejeitada'); assert.match(r.body.nfce.msg, /NCM invalido/);
    const ref1 = (await getOrder(admin, id2)).nfce.ref;
    next = [OK(8)]; r = await cx.req('POST', `/api/fiscal/emit/${id2}`, {});
    assert.equal(r.body.nfce.status, 'autorizada'); assert.notEqual(r.body.nfce.ref, ref1);

    // chave recusada pelo emissor
    const id3 = await paidOrder(admin, [['m7', 1]]);
    next = [{ http: 401, json: { codigo: 'nao_autorizado' } }];
    r = await cx.req('POST', `/api/fiscal/emit/${id3}`, {}); assert.equal(r.body.nfce.status, 'rejeitada'); assert.match(r.body.nfce.msg, /chave de acesso/);

    // sem internet: fica pendente; ao voltar consulta antes de reenviar (404 = não chegou) e usa a mesma referência
    const id4 = await paidOrder(admin, [['m7', 1]]);
    next = [{ drop: true }];
    r = await cx.req('POST', `/api/fiscal/emit/${id4}`, {}); assert.equal(r.status, 200); assert.equal(r.body.nfce.status, 'pendente');
    const ref4 = (await getOrder(admin, id4)).nfce.ref;
    seen.length = 0; next = [{ http: 404, json: { codigo: 'nao_encontrado' } }, OK(9)];
    r = await cx.req('POST', `/api/fiscal/emit/${id4}`, {});
    assert.equal(r.body.nfce.status, 'autorizada'); assert.deepEqual(seen.map(x => x.method), ['GET', 'POST']); assert.ok(seen[1].url.includes(ref4));
    // se a nota já tinha sido autorizada sem a resposta chegar, a consulta resolve sem emitir em duplicidade
    const id5 = await paidOrder(admin, [['m7', 1]]);
    next = [{ drop: true }]; await cx.req('POST', `/api/fiscal/emit/${id5}`, {});
    seen.length = 0; next = [OK(10)];
    r = await cx.req('POST', `/api/fiscal/emit/${id5}`, {}); assert.equal(r.body.nfce.status, 'autorizada'); assert.deepEqual(seen.map(x => x.method), ['GET']);
    // consulta sem internet: não reenvia
    const id6 = await paidOrder(admin, [['m7', 1]]);
    next = [{ drop: true }]; await cx.req('POST', `/api/fiscal/emit/${id6}`, {});
    next = [{ drop: true }]; r = await cx.req('POST', `/api/fiscal/emit/${id6}`, {}); assert.equal(r.status, 503);

    // item sem NCM e sem NCM padrão
    await admin.req('POST', '/api/fiscal/config', { ...cfg, padrao: { ...cfg.padrao, ncm: '' }, tokens: {} });
    const id7 = await paidOrder(admin, [['m7', 1]]);
    r = await cx.req('POST', `/api/fiscal/emit/${id7}`, {}); assert.equal(r.status, 400); assert.match(r.body.error, /NCM/);
    // NCM no próprio item resolve
    const m7 = (await admin.req('GET', '/api/all')).body.menu.m7;
    assert.match((await admin.req('PUT', '/api/doc/menu/m7', { data: { ...m7, fiscal: { ncm: '123' } } })).body.error, /NCM/);
    assert.equal((await admin.req('PUT', '/api/doc/menu/m7', { data: { ...m7, fiscal: { ncm: '1905.90.90', cst: '500', cfop: '5405' } } })).status, 200);
    seen.length = 0; next = [OK(11)];
    r = await cx.req('POST', `/api/fiscal/emit/${id7}`, {}); assert.equal(r.body.nfce.status, 'autorizada');
    assert.deepEqual([seen[0].body.items[0].codigo_ncm, seen[0].body.items[0].icms_situacao_tributaria, seen[0].body.items[0].cfop], ['19059090', '500', '5405']);

    // impressão do cupom: só com nota autorizada; mostra chave e QR
    assert.equal((await cx.req('POST', `/api/print/order/${id4}`, { kind: 'nfce' })).status, 200);
    r = await cx.req('POST', `/api/print/order/${id1}`, { kind: 'nfce' });
    assert.equal(r.status, 200); assert.match(r.body.text, /NFC-e 7/); assert.match(r.body.text, /sefaz\.ce\.gov\.br\/qr/); assert.match(r.body.text, /HOMOLOGACAO/);
    assert.equal((await cx.req('POST', `/api/print/order/${id6}`, { kind: 'nfce' })).status, 400);

    // cancelamento: só gerente, com motivo, e a SEFAZ precisa aceitar
    assert.equal((await cx.req('POST', `/api/fiscal/cancel/${id1}`, { justificativa: 'Cliente desistiu da compra' })).status, 403);
    assert.match((await admin.req('POST', `/api/fiscal/cancel/${id1}`, { justificativa: 'curto' })).body.error, /15 letras/);
    seen.length = 0; next = [{ http: 200, json: { status: 'erro_cancelamento', mensagem_sefaz: 'Prazo excedido' } }];
    r = await admin.req('POST', `/api/fiscal/cancel/${id1}`, { justificativa: 'Cliente desistiu da compra' }); assert.equal(r.status, 400); assert.match(r.body.error, /Prazo excedido/);
    assert.equal((await getOrder(admin, id1)).nfce.status, 'autorizada');
    next = [{ http: 200, json: { status: 'cancelado' } }];
    r = await admin.req('POST', `/api/fiscal/cancel/${id1}`, { justificativa: 'Cliente desistiu da compra' }); assert.equal(r.status, 200);
    assert.equal(seen[1].method, 'DELETE'); assert.equal(seen[1].body.justificativa, 'Cliente desistiu da compra');
    assert.equal((await getOrder(admin, id1)).nfce.status, 'cancelada');
  } finally { app.stop(); fake.close(); fs.rmSync(DATA, { recursive: true, force: true }); }
});
