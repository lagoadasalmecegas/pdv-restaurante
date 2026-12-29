'use strict';
/* Versão 4.4: fornecedores, compras (à mão e por XML) e contas a pagar */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-44-'));
process.env.ADMIN_PASS = 'lagoa-83k'; process.env.BACKUP_HOUR = '23';
const app = require('../server');
const nfe = require('../nfe');
let base, adm, cx;
const mk = () => { let ck = ''; return async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; }; };
const dia = n => new Date(Date.now() + n * 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const stock = async i => (await adm('GET', '/api/all')).body.stock[i];
const caixa = async () => (await adm('GET', '/api/cash/state')).body;
const pay = q => adm('GET', '/api/payables' + (q || '')).then(r => r.body);
const chave = () => { const b = String(Math.floor(Math.random() * 1e12)).padStart(12, '0') + '2612'.padEnd(31, '7'); const k = b.slice(0, 43); for (let d = 0; d < 10; d++) if (nfe.chaveOk(k + d)) return k + d; };
const xml = (o = {}) => `<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe versao="4.00" Id="NFe${o.chave || chave()}"><ide><serie>1</serie><nNF>${o.nf || 321}</nNF><dhEmi>${dia(-1)}T10:00:00-03:00</dhEmi><tpAmb>1</tpAmb></ide>
<emit><CNPJ>11222333000181</CNPJ><xNome>DISTRIBUIDORA PEIXE &amp; CIA LTDA</xNome><enderEmit><fone>8533334444</fone></enderEmit></emit><dest><CNPJ>11444777000161</CNPJ></dest>
<det nItem="1"><prod><cProd>77</cProd><cEAN>SEM GTIN</cEAN><xProd>REFRIGERANTE LATA 350ML CX12</xProd><uCom>CX</uCom><qCom>4.0000</qCom><vProd>120.00</vProd><vDesc>10.00</vDesc><vFrete>4.00</vFrete></prod><imposto><ICMS><ICMS10><vICMSST>6.00</vICMSST><vFCPST>0.00</vFCPST></ICMS10></ICMS><IPI><IPITrib><vIPI>0.00</vIPI></IPITrib></IPI></imposto></det>
<det nItem="2"><prod><cProd>88</cProd><xProd><![CDATA[DETERGENTE <5L>]]></xProd><uCom>UN</uCom><qCom>2.0000</qCom><vProd>30.00</vProd></prod><imposto/></det>
<total><ICMSTot><vNF>150.00</vNF></ICMSTot></total>${o.semDup ? '' : `<cobr><dup><nDup>001</nDup><dVenc>${dia(10)}</dVenc><vDup>75.00</vDup></dup><dup><nDup>002</nDup><dVenc>${dia(40)}</dVenc><vDup>75.00</vDup></dup></cobr>`}</infNFe></NFe></nfeProc>`;

test.before(async () => {
  await app.start(0); base = 'http://127.0.0.1:' + app.server.address().port;
  adm = mk(); await adm('POST', '/api/login', { login: 'admin', pass: 'lagoa-83k' });
  await adm('POST', '/api/users', { name: 'cx', login: 'caixa1', pass: 'praia-52x', role: 'caixa' }); cx = mk(); await cx('POST', '/api/login', { login: 'caixa1', pass: 'praia-52x' });
  await adm('PUT', '/api/doc/suppliers/f1', { data: { name: 'Peixaria do Zé' } });
});
test.after(() => app.stop());

test('leitor do XML: custo com impostos, CDATA, e recusa de arquivo errado', () => {
  const n = nfe.readNfe(xml()); assert.equal(n.fornecedor.name, 'DISTRIBUIDORA PEIXE & CIA LTDA'); assert.equal(n.itens[1].name, 'DETERGENTE <5L>');
  assert.deepEqual(n.itens.map(i => i.v), [120, 30]); assert.equal(n.parcelas.length, 2); assert.equal(n.avisos.length, 0);
  for (const x of ['', '<html></html>', '%PDF-1.4', '<!DOCTYPE a [<!ENTITY b "c">]><infNFe/>', xml({ chave: '1'.repeat(44) })]) assert.throws(() => nfe.readNfe(x));
  assert.deepEqual(nfe.ratear(100, [1, 1, 1]), [33.34, 33.33, 33.33]);
});
test('compra à mão: frete e desconto no custo, custo médio, insumo novo, falta e parcelas', async () => {
  await adm('PUT', '/api/doc/stock/pei', { data: { name: 'Tilápia', unit: 'kg', qty: 10, min: 2, cost: 20 } });
  const p = { id: 'c1', sup: 'f1', nf: '55', date: dia(0), frete: 10, desc: 0, itens: [{ id: 'i1', name: 'Tilápia inteira', un: 'cx', q: 2, v: 300, stock: 'pei', f: 5, recv: 1 }, { id: 'i2', name: 'Limão', un: 'saco', q: 1, v: 100, stock: 'novo', novoNome: 'Limão', novoUn: 'kg', f: 20 }], parcelas: [{ venc: dia(5), v: 205 }, { venc: dia(35), v: 205 }] };
  assert.equal((await adm('POST', '/api/purchases', { purchase: { ...p, sup: '' } })).status, 200);                           // rascunho incompleto pode
  const go = x => adm('POST', '/api/purchases/c1/receive', { purchase: { ...p, ...x } });
  for (const x of [{ sup: '' }, { itens: [] }, { itens: [{ ...p.itens[0], stock: '' }] }, { itens: [{ ...p.itens[0], f: 0 }] }, { parcelas: [{ venc: dia(5), v: 400 }] }, { parcelas: [] }]) assert.equal((await go(x)).status, 400);
  assert.equal((await stock('pei')).qty, 10);                                                                                 // nada mudou nas recusas
  const r = await go({}); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.purchase.total, 410);
  const s = await stock('pei'); assert.equal(s.qty, 15); assert.equal(s.last, 30.75); assert.equal(s.cost, 23.5833);          // (10×20 + 5×30,75) ÷ 15
  const lim = Object.values((await adm('GET', '/api/all')).body.stock).find(x => x.name === 'Limão'); assert.equal(lim.qty, 20); assert.equal(lim.cost, 5.125);
  assert.equal(r.body.purchase.falta, 153.75);
  assert.equal((await go({})).status, 400);                                                                                   // duas entradas não
  const a = await pay('?dias=90'); assert.equal(a.abertas.length, 2); assert.equal(a.totalAberto.v, 410); assert.equal(a.resumo.semana.v, 205);
});
test('compra de insumo não é descontada duas vezes do lucro; item fora do estoque é', async () => {
  const d0 = (await adm('GET', '/api/dre')).body; assert.equal(d0.despTotal, 0);
  const p = { sup: 'f1', date: dia(0), itens: [{ id: 'a', name: 'Sabão', un: 'un', q: 2, v: 50, stock: '-' }], parcelas: [{ venc: dia(0), v: 50 }], paga: true, how: 'Dinheiro do caixa' };
  const antes = (await caixa()).esperado, r = await adm('POST', '/api/purchases/c2/receive', { purchase: p }); assert.equal(r.status, 200);
  const d = (await adm('GET', '/api/dre')).body; assert.equal(d.despTotal, 50); assert.equal(d.despesas['Compras fora do estoque'], 50);
  assert.equal((await caixa()).esperado, antes - 50);                                                                         // virou sangria
  assert.equal((await adm('POST', '/api/purchases/c2/undo', {})).status, 400);                                                // tem pagamento
});
test('desfazer a entrada devolve estoque, custo e apaga as contas', async () => {
  const r = await adm('POST', '/api/purchases/c1/undo', {}); assert.equal(r.status, 200);
  const s = await stock('pei'); assert.deepEqual([s.qty, s.cost, s.last], [10, 20, undefined]); assert.equal((await pay('?dias=90')).abertas.length, 0);
  assert.equal((await adm('POST', '/api/purchases/c1/delete', {})).status, 200); assert.equal((await adm('GET', '/api/purchases/c1')).status, 404);
});
test('XML: cadastra fornecedor, sugere insumo, não importa duas vezes e aprende para a próxima', async () => {
  const x = xml(), r = await adm('POST', '/api/purchases/xml', { xml: x }); assert.equal(r.status, 200, JSON.stringify(r.body));
  const p = r.body.purchase; assert.equal(r.body.novoFornecedor, true); assert.equal(p.total, 150); assert.equal(p.itens[0].stock, 'ref'); assert.equal(p.itens[0].sug, true); assert.equal(p.itens[0].f, 0);
  assert.equal((await adm('POST', '/api/purchases/xml', { xml: x })).status, 409);
  const q0 = (await stock('ref')).qty;
  p.itens[0].f = 12; p.itens[1].stock = '-'; p.itens[0].v = 1; p.itens[0].q = 999;                                            // valores da nota não mudam pela tela
  const e = await adm('POST', `/api/purchases/${p.id}/receive`, { purchase: p }); assert.equal(e.status, 200, JSON.stringify(e.body));
  const s = await stock('ref'); assert.equal(s.qty, q0 + 48); assert.equal(s.last, 2.5); assert.equal(e.body.purchase.fora, 30);
  const n = (await adm('POST', '/api/purchases/xml', { xml: xml({ nf: 322, semDup: true }) })).body.purchase;
  assert.equal(n.itens[0].stock, 'ref'); assert.equal(n.itens[0].f, 12); assert.equal(n.itens[0].sug, undefined); assert.equal(n.itens[1].stock, '-'); assert.ok(n.avisos.length);
  assert.equal(Object.values((await adm('GET', '/api/all')).body.suppliers).length, 2);
});
test('contas a pagar: despesa mensal, parcial, juros, desconto e desfazer', async () => {
  const mes = dia(0).slice(0, 7);
  await adm('PUT', '/api/doc/expenses/alu', { data: { v: '1.500,00', date: dia(0), cat: 'Aluguel', rec: 'mensal' } });
  assert.equal((await adm('GET', '/api/all')).body.expenses.alu.v, 1500);                                                     // 1.500,00 é mil e quinhentos
  const alu = async () => (await pay('?dias=7&q=aluguel')).abertas.filter(x => x.key === mes)[0], P = b => adm('POST', '/api/payables/pay', { kind: 'exp', id: 'alu', key: mes, how: 'Pix', ...b });
  assert.equal((await alu()).st, 'hoje');
  for (const b of [{ v: 0 }, { v: 10, how: 'Fiado' }, { v: 10, date: dia(2) }, { v: 1600 }, { v: 10, key: '2020-01' }]) assert.equal((await P(b)).status, 400);
  await P({ v: 500 }); assert.equal((await alu()).saldo, 1000);
  await P({ v: 1030, juros: true }); assert.equal(await alu(), undefined); assert.equal((await adm('GET', '/api/dre')).body.despesas['Juros e multas'], 30); assert.equal((await P({ v: 1 })).status, 400);
  const g = (await pay('?view=pagas&q=aluguel')).pagas; assert.deepEqual(g.map(x => x.ultimo), [true, false]);
  assert.equal((await adm('POST', '/api/payables/undo', { kind: 'exp', id: 'alu', key: mes, pay: g[1].p.id })).status, 400);  // só o último
  assert.equal((await adm('POST', '/api/payables/undo', { kind: 'exp', id: 'alu', key: mes, pay: g[0].p.id })).status, 200);
  await P({ v: 900, quit: true }); assert.equal(await alu(), undefined);
  const ex = (await adm('GET', '/api/all')).body.expenses.alu; await adm('PUT', '/api/doc/expenses/alu', { data: { ...ex, pg: {}, v: 1600 } });
  assert.equal((await adm('GET', '/api/all')).body.expenses.alu.pg[mes].length, 2); assert.equal(await alu(), undefined);      // aumentar o aluguel não reabre mês quitado
});
test('caixa não vê compras, fornecedores nem contas', async () => {
  for (const u of ['/api/payables', '/api/purchases']) assert.equal((await cx('GET', u)).status, 403);
  assert.equal((await cx('GET', '/api/all')).body.suppliers, undefined); assert.equal((await cx('POST', '/api/purchases', {})).status, 403);
});
