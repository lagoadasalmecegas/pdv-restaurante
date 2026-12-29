'use strict';
/* Gera os comandos ESC/POS (impressoras térmicas de 58/80 mm) e a versão em texto da mesma impressão. */

/* Tabela CP860 (português), posições 0x80 a 0xAF */
const CP860_HIGH = [
  0xC7, 0xFC, 0xE9, 0xE2, 0xE3, 0xE0, 0xC1, 0xE7, 0xEA, 0xCA, 0xE8, 0xCD, 0xD4, 0xEC, 0xC3, 0xC2,
  0xC9, 0xC0, 0xC8, 0xF4, 0xF5, 0xF2, 0xDA, 0xF9, 0xCC, 0xD5, 0xDC, 0xA2, 0xA3, 0xD9, 0x20A7, 0xD3,
  0xE1, 0xED, 0xF3, 0xFA, 0xF1, 0xD1, 0xAA, 0xBA, 0xBF, 0xD2, 0xAC, 0xBD, 0xBC, 0xA1, 0xAB, 0xBB,
];
const MAP = new Map(CP860_HIGH.map((cp, i) => [cp, 0x80 + i]));
const SUBST = { '×': 'x', '·': '-', '—': '-', '–': '-', '’': "'", '‘': "'", '“': '"', '”': '"', '…': '...', '•': '*', ' ': ' ', '\t': ' ' };

function encode(s) {
  const out = [];
  for (const ch of String(s).normalize('NFC')) {
    const sub = SUBST[ch] !== undefined ? SUBST[ch] : ch;
    for (const c of sub) {
      const cp = c.codePointAt(0);
      if (cp >= 0x20 && cp < 0x7F) out.push(cp);
      else if (MAP.has(cp)) out.push(MAP.get(cp));
      else {
        const base = c.normalize('NFD').charAt(0);       /* letra sem acento, se houver */
        out.push(base && base.charCodeAt(0) >= 0x20 && base.charCodeAt(0) < 0x7F ? base.charCodeAt(0) : 0x3F);
      }
    }
  }
  return out;
}

const money = v => (+v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ');
const stamp = t => new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: process.env.TZ || 'America/Sao_Paulo' });

function wrap(s, w) {
  const out = []; let cur = '';
  for (const word of String(s).split(/\s+/).filter(Boolean)) {
    let wd = word;
    while (wd.length > w) { if (cur) { out.push(cur); cur = ''; } out.push(wd.slice(0, w)); wd = wd.slice(w); }
    if (!cur) cur = wd; else if (cur.length + 1 + wd.length <= w) cur += ' ' + wd; else { out.push(cur); cur = wd; }
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

class Esc {
  constructor(cols, codepage) {
    this.cols = cols; this.b = [0x1B, 0x40, 0x1B, 0x74, codepage === undefined ? 3 : codepage];
    this.t = []; this.al = 0; this.w = 1;
  }
  align(n) { this.b.push(0x1B, 0x61, n); this.al = n; return this; }
  bold(on) { this.b.push(0x1B, 0x45, on ? 1 : 0); return this; }
  size(w, h) { this.b.push(0x1D, 0x21, ((w - 1) << 4) | (h - 1)); this.w = w; return this; }
  get width() { return Math.floor(this.cols / this.w); }
  line(s = '') {
    const txt = String(s).slice(0, this.width);
    this.b.push(...encode(txt), 0x0A);
    const pad = this.al === 1 ? Math.max(0, Math.floor((this.width - txt.length) / 2)) : this.al === 2 ? Math.max(0, this.width - txt.length) : 0;
    this.t.push(' '.repeat(pad) + txt);
    return this;
  }
  wrapped(s) { wrap(s, this.width).forEach(l => this.line(l)); return this; }
  hr(c = '-') { return this.line(c.repeat(this.width)); }
  /* esquerda e direita na mesma linha; se o texto da esquerda não couber, quebra em mais linhas */
  lr(l, r) {
    const room = this.width - r.length - 1;
    const parts = wrap(l, Math.max(8, room));
    parts.forEach((p, i) => {
      if (i === parts.length - 1) this.line(p + ' '.repeat(Math.max(1, this.width - p.length - r.length)) + r);
      else this.line(p);
    });
    return this;
  }
  /* QR Code nativo da impressora (modelo 2, correção M); no texto aparece só a indicação */
  qr(data) {
    const d = Buffer.from(String(data), 'utf8'), n = d.length + 3;
    this.b.push(0x1D, 0x28, 0x6B, 4, 0, 49, 65, 50, 0, 0x1D, 0x28, 0x6B, 3, 0, 49, 67, 5, 0x1D, 0x28, 0x6B, 3, 0, 49, 69, 49, 0x1D, 0x28, 0x6B, n & 255, n >> 8, 49, 80, 48, ...d, 0x1D, 0x28, 0x6B, 3, 0, 49, 81, 48, 0x0A);
    this.t.push('[QR Code da nota]');
    return this;
  }
  /* linha que só aparece na versão em texto (tela / impressão pelo navegador) */
  textOnly(s) { this.t.push(s); return this; }
  feed(n = 1) { this.b.push(0x1B, 0x64, n); for (let i = 0; i < n; i++) this.t.push(''); return this; }
  cut() { this.b.push(0x1D, 0x56, 0x42, 0x03); return this; }
  bytes() { return Buffer.from(this.b); }
  text() { return this.t.join('\n'); }
}

/* ---------- modelos ---------- */
/* linhas de adicionais, retiradas e observação de um item, para comanda e conta */
function modLines(l) {
  const m = l.mods || {}, out = [];
  if (l.cort) out.push('CORTESIA (era ' + money(l.cort.de * l.qty) + ')');
  (m.cb || []).forEach(x => out.push('- ' + (x.q > 1 ? x.q + 'x ' : '') + x.n));
  (m.add || []).forEach(x => out.push('+ ' + x.n));
  (m.sem || []).forEach(x => out.push('SEM ' + x));
  if (m.obs) out.push('OBS: ' + m.obs);
  return out;
}
const qtyTxt = l => l.un === 'kg' ? String(+Number(l.qty).toFixed(3)).replace('.', ',') + ' kg' : l.qty + 'x';
function comanda(order, lines, setorNome, meta, cols, cp) {
  const e = new Esc(cols, cp);
  e.align(1).bold(1).size(2, 2).line(order.table).size(1, 1);
  if (order.senha) e.line('Senha ' + order.senha);
  e.line(String(setorNome).toUpperCase()).bold(0);
  e.line(stamp(meta.at || Date.now()) + (meta.who ? ' · ' + meta.who : ''));
  if (meta.origem) e.line(meta.origem);
  e.align(0).hr();
  lines.forEach(l => { e.bold(1).size(1, 2).wrapped(qtyTxt(l) + ' ' + l.name); e.size(1, 1).bold(0); modLines(l).forEach(t => e.bold(1).wrapped('   ' + t).bold(0)); });
  e.hr().feed(3).cut();
  return e;
}

function conta(order, tot, restaurante, kind, cols, cp) {
  const e = new Esc(cols, cp);
  const recibo = kind === 'recibo';
  e.align(1).bold(1).size(1, 2).wrapped(restaurante).size(1, 1).bold(0);
  e.line(recibo ? 'RECIBO' : 'CONTA PARA CONFERENCIA').line('*** NAO E DOCUMENTO FISCAL ***');
  e.line(order.table + (order.senha ? ' · Senha ' + order.senha : '')).line(stamp(recibo && order.paidAt ? order.paidAt : Date.now()));
  e.align(0).hr();
  if (order.cli) { e.wrapped(order.cli.name + (order.cli.phone ? ' · ' + order.cli.phone : '')); if (order.cli.address) e.wrapped(order.cli.address + (order.cli.bairro ? ' - ' + order.cli.bairro : '')); e.hr(); }
  order.lines.forEach(l => { e.lr(qtyTxt(l) + ' ' + l.name, money(l.price * l.qty)); modLines(l).forEach(t => e.wrapped('   ' + t)); });
  e.hr();
  e.lr('Subtotal', money(tot.sub));
  if (tot.taxa) e.lr('Servico', money(tot.taxa));
  if (tot.fee) e.lr('Entrega', money(tot.fee));
  if (tot.couv) e.lr('Couvert' + (order.couv ? ' (' + order.couv.n + ' x ' + money(order.couv.v) + ')' : ''), money(tot.couv));
  if (tot.desc) e.lr('Desconto', '-' + money(tot.desc));
  e.bold(1).size(1, 2).lr('TOTAL', money(tot.total)).size(1, 1).bold(0);
  if (recibo) {
    const pays = Array.isArray(order.pays) && order.pays.length ? order.pays : [{ method: order.method || '-', amount: tot.total, recv: order.recv }];
    e.hr();
    pays.forEach(p => {
      e.lr(pays.length > 1 ? p.method + (p.who ? ' (' + p.who + ')' : '') : 'Pagamento', pays.length > 1 ? money(p.amount) : p.method);
      if (p.method === 'Dinheiro' && p.recv) { e.lr('Recebido', money(p.recv)); e.lr('Troco', money(Math.max(0, p.recv - p.amount))); }
    });
  } else if (Array.isArray(order.parts) && order.parts.length) {
    const pago = order.parts.reduce((a, p) => a + Number(p.amount || 0), 0);
    e.hr();
    order.parts.forEach(p => e.lr('Pago ' + p.method + (p.who ? ' (' + p.who + ')' : ''), money(p.amount)));
    e.bold(1).lr('FALTA PAGAR', money(Math.max(0, tot.total - pago))).bold(0);
  }
  e.hr().align(1).line('Obrigado e volte sempre!').feed(3).cut();
  return e;
}

const fmtCnpj = c => String(c || '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
/* cupom da NFC-e (DANFE simplificado) */
function nfce(order, tot, restaurante, f, cols, cp) {
  const n = order.nfce || {}, e = new Esc(cols, cp);
  e.align(1).bold(1).size(1, 2).wrapped(restaurante).size(1, 1).bold(0);
  if (f.cnpj) e.line('CNPJ ' + fmtCnpj(f.cnpj));
  e.wrapped('DANFE NFC-e - Documento Auxiliar da Nota Fiscal de Consumidor Eletronica');
  if (n.ambiente === 'homologacao') e.bold(1).wrapped('EMITIDA EM HOMOLOGACAO - SEM VALOR FISCAL').bold(0);
  e.align(0).hr();
  order.lines.forEach(l => { e.lr(qtyTxt(l) + ' ' + l.name, money(l.price * l.qty)); modLines(l).forEach(t => e.wrapped('   ' + t)); });
  e.hr();
  e.lr('Subtotal', money(tot.sub));
  if (tot.taxa) e.lr('Servico', money(tot.taxa));
  if (tot.fee) e.lr('Entrega', money(tot.fee));
  if (tot.couv) e.lr('Couvert' + (order.couv ? ' (' + order.couv.n + ' x ' + money(order.couv.v) + ')' : ''), money(tot.couv));
  if (tot.desc) e.lr('Desconto', '-' + money(tot.desc));
  e.bold(1).lr('TOTAL', money(tot.total)).bold(0);
  e.lr('Pagamento', order.method || '-');
  e.hr().align(1).line('NFC-e ' + (n.numero || '') + '  Serie ' + (n.serie || ''));
  e.line(stamp(n.at || Date.now()));
  if (n.chave) { e.line('Chave de acesso'); e.wrapped(String(n.chave).replace(/(\d{4})(?=\d)/g, '$1 ')); }
  if (n.cpf) e.line('Consumidor CPF ' + String(n.cpf).replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4'));
  else e.line('Consumidor nao identificado');
  if (n.qr) { e.feed(1).qr(n.qr).textOnly(n.qr); }
  e.line('Consulte a nota pelo QR Code').feed(3).cut();
  return e;
}

function teste(nome, cols, cp) {
  const e = new Esc(cols, cp);
  e.align(1).bold(1).size(2, 2).line('TESTE').size(1, 1).bold(0).line(nome).line(stamp(Date.now()));
  e.align(0).hr().line('Acentos: ação, coração, é, ú, ç, Ã, Õ').line('Colunas: ' + cols).lr('Item', 'R$ 9,90').hr().feed(3).cut();
  return e;
}

module.exports = { Esc, encode, comanda, conta, nfce, teste, money, wrap };
