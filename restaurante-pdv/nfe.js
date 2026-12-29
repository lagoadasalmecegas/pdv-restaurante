'use strict';
/* Lê o XML da nota do fornecedor (NF-e/NFC-e) e devolve só o que a compra precisa. Sem dependências. */

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unesc = s => s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|\w{2,4});/g, (m, e) => {
  if (e[0] !== '#') return ENT[e] || m;
  const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1);
  return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : m;
});

/* leitor simples: anda no texto uma vez só; recusa DTD/entidades próprias (não existem em nota fiscal) */
function parseXml(src) {
  if (/<!DOCTYPE|<!ENTITY/i.test(src)) throw new Error('Arquivo XML não aceito.');
  const root = { n: '', a: '', c: [], t: '' }, stack = [root];
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i), top = stack[stack.length - 1];
    if (lt < 0) break;
    if (lt > i) top.t += unesc(src.slice(i, lt));
    if (src.startsWith('<![CDATA[', lt)) { const e = src.indexOf(']]>', lt); if (e < 0) break; top.t += src.slice(lt + 9, e); i = e + 3; continue; }
    if (src.startsWith('<!--', lt)) { const e = src.indexOf('-->', lt); if (e < 0) break; i = e + 3; continue; }
    const gt = src.indexOf('>', lt);
    if (gt < 0) break;
    const tag = src.slice(lt + 1, gt); i = gt + 1;
    if (tag[0] === '?' || tag[0] === '!') continue;
    if (tag[0] === '/') { if (stack.length > 1) stack.pop(); continue; }
    const self = tag.endsWith('/'), sp = tag.search(/[\s/]/), raw = sp < 0 ? tag : tag.slice(0, sp);
    const node = { n: raw.replace(/^.*:/, ''), a: sp < 0 ? '' : tag.slice(sp), c: [], t: '' };
    top.c.push(node);
    if (!self) { stack.push(node); if (stack.length > 60) throw new Error('Arquivo XML não aceito.'); }
  }
  return root;
}
const kid = (x, n) => x && x.c.find(k => k.n === n);
const kids = (x, n) => x ? x.c.filter(k => k.n === n) : [];
const txt = (x, ...path) => { for (const n of path) x = kid(x, n); return x ? x.t.trim() : ''; };
const val = (x, ...path) => { const n = parseFloat(txt(x, ...path)); return Number.isFinite(n) ? n : 0; };
function find(x, n) { if (x.n === n) return x; for (const k of x.c) { const r = find(k, n); if (r) return r; } return null; }
/* soma um campo em qualquer nível (ex.: vICMSST fica dentro do grupo do CST) */
function deep(x, n) { return !x ? 0 : (x.n === n ? parseFloat(x.t) || 0 : 0) + x.c.reduce((a, k) => a + deep(k, n), 0); }
const r2 = v => Math.round((v + Number.EPSILON) * 100) / 100;

function chaveOk(k) {
  if (!/^\d{44}$/.test(k)) return false;
  let s = 0, w = 2;
  for (let i = 42; i >= 0; i--) { s += +k[i] * w; w = w === 9 ? 2 : w + 1; }
  const d = 11 - s % 11;
  return +k[43] === (d >= 10 ? 0 : d);
}
/* reparte o total entre os itens conforme o peso de cada um; os centavos que sobram ficam no maior */
function ratear(total, pesos) {
  const sum = pesos.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return pesos.map(() => 0);
  const out = pesos.map(p => r2(total * p / sum)), dif = r2(total - out.reduce((a, b) => a + b, 0));
  if (dif) { const m = pesos.indexOf(Math.max(...pesos)); out[m] = r2(out[m] + dif); }
  return out;
}

function readNfe(src) {
  const inf = find(parseXml(String(src || '')), 'infNFe');
  if (!inf) throw new Error('Este arquivo não é o XML de uma nota fiscal. Peça ao fornecedor o arquivo .xml da NF-e (não o PDF).');
  const chave = ((/Id\s*=\s*["']NFe(\d{44})["']/.exec(inf.a) || [])[1]) || '';
  if (!chaveOk(chave)) throw new Error('A chave da nota está incompleta ou errada. Baixe o XML de novo.');
  const ide = kid(inf, 'ide'), emit = kid(inf, 'emit'), dest = kid(inf, 'dest'), tot = kid(kid(inf, 'total'), 'ICMSTot');
  const avisos = [];
  if (txt(ide, 'tpAmb') === '2') avisos.push('Nota de teste (homologação): não tem valor.');
  const itens = kids(inf, 'det').map(d => {
    const p = kid(d, 'prod'), imp = kid(d, 'imposto');
    const custo = val(p, 'vProd') - val(p, 'vDesc') + val(p, 'vFrete') + val(p, 'vSeg') + val(p, 'vOutro') + deep(kid(imp, 'IPI'), 'vIPI') + deep(kid(imp, 'ICMS'), 'vICMSST') + deep(kid(imp, 'ICMS'), 'vFCPST');
    return { code: txt(p, 'cProd').slice(0, 60), ean: (txt(p, 'cEAN').match(/^\d{8,14}$/) || [''])[0], name: txt(p, 'xProd').slice(0, 120), un: txt(p, 'uCom').slice(0, 12), q: val(p, 'qCom'), custo: Math.max(0, custo) };
  }).filter(x => x.q > 0);
  if (!itens.length) throw new Error('A nota não tem itens.');
  const total = r2(val(tot, 'vNF')) || r2(itens.reduce((a, x) => a + x.custo, 0)), soma = itens.reduce((a, x) => a + x.custo, 0);
  if (total > 0 && Math.abs(soma - total) > Math.max(0.05, total * 0.01)) avisos.push('A soma dos itens (R$ ' + soma.toFixed(2).replace('.', ',') + ') é diferente do total da nota. A diferença foi repartida entre os itens: confira.');
  const v = ratear(total, itens.map(x => x.custo));
  itens.forEach((x, i) => { x.v = v[i]; delete x.custo; });
  const cobr = kid(inf, 'cobr');
  const parcelas = kids(cobr, 'dup').map(d => ({ venc: txt(d, 'dVenc').slice(0, 10), v: r2(val(d, 'vDup')) })).filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.venc) && p.v > 0);
  const date = (txt(ide, 'dhEmi') || txt(ide, 'dEmi')).slice(0, 10);
  return {
    chave, nf: txt(ide, 'nNF'), serie: txt(ide, 'serie'), date, total, itens, parcelas, avisos,
    fornecedor: { doc: txt(emit, 'CNPJ') || txt(emit, 'CPF'), name: (txt(emit, 'xFant') || txt(emit, 'xNome')).slice(0, 80), phone: txt(emit, 'enderEmit', 'fone').slice(0, 24) },
    destDoc: txt(dest, 'CNPJ') || txt(dest, 'CPF'),
  };
}
module.exports = { readNfe, parseXml, chaveOk, ratear };
