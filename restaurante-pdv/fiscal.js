'use strict';
/* NFC-e por meio de um emissor (Focus NFe). Tudo que depende do emissor fica neste arquivo:
   se o emissor pedir um campo diferente, é aqui que se ajusta. */

const BASES = { homologacao: 'https://homologacao.focusnfe.com.br', producao: 'https://api.focusnfe.com.br' };
const FORMAS = { Dinheiro: '01', 'Crédito': '03', 'Débito': '04', Pix: '17', Fiado: '05' };       /* 05 = crédito da loja */
const REGIMES = ['indefinido', 'mei', 'simples', 'outro'];
const PADRAO = { ncm: '', cfop: '5102', origem: '0', cst: '102' };

const cents = v => Math.round((+v || 0) * 100);
const money = c => Math.round(c) / 100;

/* data com o fuso do restaurante, no formato que a SEFAZ exige (2026-12-09T13:20:00-03:00) */
function isoLocal(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const off = Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
  const a = Math.abs(off);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${off < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/* reparte um valor (em centavos) entre os itens, proporcional ao valor de cada um; o resto fica no último */
function share(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!total || !sum) return weights.map(() => 0);
  const out = weights.map(w => Math.floor(total * w / sum));
  out[out.length - 1] += total - out.reduce((a, b) => a + b, 0);
  return out;
}

/* dados fiscais de cada linha: o do item do cardápio, completado pelo padrão da empresa */
function fiscalOf(menuItem, padrao) {
  const f = (menuItem && menuItem.fiscal) || {};
  const p = padrao || {};
  return { ncm: f.ncm || p.ncm || '', cfop: f.cfop || p.cfop || PADRAO.cfop, origem: f.origem !== undefined && f.origem !== '' ? String(f.origem) : (p.origem !== undefined && p.origem !== '' ? String(p.origem) : PADRAO.origem), cst: f.cst || p.cst || PADRAO.cst };
}

/* na nota: cortesia (R$ 0) não entra e o combo vira os seus itens, com o preço repartido pelo valor de cada um */
function fiscalLines(order, menuMap) {
  const out = [];
  order.lines.forEach(l => {
    if (!(l.qty > 0) || !(l.price > 0)) return;
    const cb = l.mods && l.mods.cb, bruto = Math.round(cents(l.price) * l.qty);
    if (!cb || !cb.length) { out.push({ ...l, bruto }); return; }
    const w = cb.map(c => { const m = menuMap && menuMap.get(c.i); return Math.max(1, cents(m && m.price)) * c.q; }), v = share(bruto, w);
    cb.forEach((c, i) => { if (v[i] > 0) out.push({ item: c.i, name: c.n, qty: l.qty * c.q, price: v[i] / 100 / (l.qty * c.q), bruto: v[i] }); });
  });
  return out;
}

/* confere se dá para emitir; devolve a lista de problemas em português */
function problemas(cfgFiscal, tokenSet, order, menuMap) {
  const out = [];
  const f = cfgFiscal || {};
  if (!f.on) out.push('A nota fiscal está desligada. Ligue em Ajustes > Nota fiscal.');
  else {
    if (!['mei', 'simples'].includes(f.regime)) out.push(f.regime === 'outro' ? 'Esta versão emite nota só para MEI e Simples Nacional. Para outros regimes o contador precisa informar as alíquotas e isso ainda não está disponível.' : 'Escolha o regime tributário em Ajustes > Nota fiscal (peça ao contador).');
    if (!f.cnpj) out.push('Informe o CNPJ do restaurante em Ajustes > Nota fiscal.');
    if (!tokenSet) out.push('Informe a chave de acesso do emissor em Ajustes > Nota fiscal.');
  }
  if (order) {
    const faltam = [];
    if (!fiscalLines(order, menuMap).length) out.push('Esta conta só tem cortesia: não há valor para a nota.');
    fiscalLines(order, menuMap).forEach(l => { const m = menuMap && menuMap.get(l.item); if (!/^\d{8}$/.test(fiscalOf(m, f.padrao).ncm)) faltam.push(l.name); });
    if (faltam.length) out.push('Falta o NCM (8 números) nos itens: ' + [...new Set(faltam)].join(', ') + '. Informe no Cardápio ou o NCM padrão em Ajustes > Nota fiscal.');
  }
  return out;
}

/* monta o JSON da NFC-e a partir de uma conta paga */
/* uma forma por pagamento; centavos de arredondamento vão para a última */
function formasOf(order, total) {
  const pays = Array.isArray(order.pays) && order.pays.length ? order.pays : [{ method: order.method, amount: total }];
  const f = pays.map(p => ({ forma_pagamento: FORMAS[p.method] || '99', valor_pagamento: Math.round(Number(p.amount) * 100) / 100 }));
  const diff = Math.round((total - f.reduce((a, x) => a + x.valor_pagamento, 0)) * 100) / 100;
  if (diff && f.length) f[f.length - 1].valor_pagamento = Math.round((f[f.length - 1].valor_pagamento + diff) * 100) / 100;
  return f;
}
function buildNfce({ order, menuMap, cfgFiscal, cpf, tz, now }) {
  const f = cfgFiscal;
  const lines = fiscalLines(order, menuMap);
  const bruto = lines.map(l => l.bruto), unit = l => Number(Number(l.price).toFixed(10));
  const prod = bruto.reduce((a, b) => a + b, 0);
  const desc = Math.min(cents(order.desc), prod);
  const outras = Math.max(0, cents(order.total) - (prod - desc));      /* taxa de serviço + entrega + couvert */
  const descItem = share(desc, bruto), outItem = share(outras, bruto);
  const items = lines.map((l, i) => {
    const m = menuMap && menuMap.get(l.item), fx = fiscalOf(m, f.padrao);
    const it = {
      numero_item: i + 1, codigo_produto: String(l.item).slice(0, 60), descricao: String(l.name).slice(0, 120), codigo_ncm: fx.ncm, cfop: fx.cfop,
      unidade_comercial: l.un === 'kg' ? 'KG' : 'un', quantidade_comercial: l.qty, valor_unitario_comercial: unit(l), valor_bruto: money(bruto[i]),
      unidade_tributavel: l.un === 'kg' ? 'KG' : 'un', quantidade_tributavel: l.qty, valor_unitario_tributavel: unit(l),
      icms_origem: fx.origem, icms_situacao_tributaria: fx.cst,
    };
    if (descItem[i]) it.valor_desconto = money(descItem[i]);
    if (outItem[i]) it.valor_outras_despesas = money(outItem[i]);
    return it;
  });
  const total = money(prod - desc + outras);
  const body = {
    natureza_operacao: 'VENDA AO CONSUMIDOR', data_emissao: isoLocal(now || Date.now(), tz), tipo_documento: 1, finalidade_emissao: 1, consumidor_final: 1,
    presenca_comprador: order.kind === 'entrega' ? 4 : 1, modalidade_frete: 9, local_destino: 1, cnpj_emitente: f.cnpj,
    valor_produtos: money(prod), valor_desconto: money(desc), valor_total: total,
    items, formas_pagamento: formasOf(order, total),
  };
  if (outras) body.valor_outras_despesas = money(outras);
  if (cpf) body.cpf_destinatario = cpf;
  if (order.table) body.informacoes_adicionais_contribuinte = String(order.table).slice(0, 60);
  return body;
}

function validCpf(d) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1+$/.test(d)) return false;
  for (const t of [9, 10]) { let s = 0; for (let i = 0; i < t; i++) s += +d[i] * (t + 1 - i); if ((s * 10) % 11 % 10 !== +d[t]) return false; }
  return true;
}

/* chamada HTTP ao emissor; erro de rede vira { net: true } */
async function call(method, url, token, body, timeoutMs = 30000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method, signal: ctl.signal,
      headers: { Authorization: 'Basic ' + Buffer.from(token + ':').toString('base64'), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let j = {}; try { j = await r.json(); } catch (e) { /* sem corpo */ }
    return { http: r.status, json: j || {} };
  } catch (e) { return { net: true, error: e.name === 'AbortError' ? 'O emissor demorou demais para responder.' : 'Sem conexão com o emissor.' }; }
  finally { clearTimeout(timer); }
}

function errText(j) {
  if (!j) return '';
  const extra = Array.isArray(j.erros) ? j.erros.map(e => e && (e.mensagem || e.message)).filter(Boolean).join('; ') : '';
  return String(j.mensagem_sefaz || j.mensagem || extra || j.codigo || '').slice(0, 300);
}

/* transforma a resposta do emissor no que guardamos na conta */
function toRecord(ref, ambiente, resp, base) {
  const at = Date.now();
  if (resp.net) return { ref, status: 'pendente', msg: resp.error, ambiente, at };
  const j = resp.json, st = String(j.status || '');
  const full = p => (p ? (/^https?:/.test(p) ? p : base + p) : '');
  if (st === 'autorizado') return { ref, status: 'autorizada', numero: j.numero, serie: j.serie, chave: j.chave_nfe || '', qr: j.qrcode_url || '', consulta: j.url_consulta_nf || '', xml: full(j.caminho_xml_nota_fiscal), danfe: full(j.caminho_danfe), msg: '', ambiente, at };
  if (st === 'processando_autorizacao') return { ref, status: 'pendente', msg: 'A SEFAZ ainda está processando a nota.', ambiente, at };
  if (st === 'cancelado') return { ref, status: 'cancelada', numero: j.numero, serie: j.serie, chave: j.chave_nfe || '', msg: '', ambiente, at };
  if (resp.http === 401 || resp.http === 403) return { ref, status: 'rejeitada', msg: 'O emissor recusou a chave de acesso. Confira em Ajustes > Nota fiscal.', ambiente, at };
  if (resp.http >= 500) return { ref, status: 'pendente', msg: 'O emissor está fora do ar no momento.', ambiente, at };
  return { ref, status: 'rejeitada', msg: errText(j) || 'A nota foi recusada (' + (st || resp.http) + ').', ambiente, at };
}

module.exports = { BASES, FORMAS, REGIMES, PADRAO, isoLocal, share, fiscalOf, fiscalLines, problemas, buildNfce, validCpf, call, toRecord, errText };
