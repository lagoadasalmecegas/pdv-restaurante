/* Leitura de cardápio colado ou de planilha CSV. Funciona no navegador e no Node (testes).
   Padrão: Categoria; Nome; Preço; NCM (opcional); Setor (opcional)
   Também aceita: 2 colunas (Nome; Preço) sob uma linha de título de categoria, ou "Nome ... 28,90". */
(function (root) {
  function parsePrice(s) {
    var t = String(s == null ? '' : s).replace(/R\$/gi, '').replace(/\s/g, '');
    if (!t) return NaN;
    if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
    else if (/^\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.');
    else if (!/^\d+(\.\d{1,2})?$/.test(t)) return NaN;
    var v = parseFloat(t);
    return isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : NaN;
  }
  function splitLine(line, d) {
    var out = [], cur = '', q = false;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === d) { out.push(cur.trim()); cur = ''; }
      else cur += c;
    }
    out.push(cur.trim());
    return out;
  }
  function setorOf(s) {
    var t = String(s || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    if (!t || t === 'cozinha') return 'cozinha';
    if (t === 'bar') return 'bar';
    if (/^(nao|n|-|nenhum|sem)/.test(t)) return '';
    return null;
  }
  function parse(text) {
    var lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
    var items = [], errors = [], cat = '';
    var delim = /\t/.test(text) ? '\t' : /;/.test(text) ? ';' : null;
    lines.forEach(function (raw, idx) {
      var line = raw.trim(), n = idx + 1;
      if (!line || /^(#|\/\/)/.test(line)) return;
      var cols;
      if (delim && line.indexOf(delim) >= 0) cols = splitLine(line, delim);
      else {
        var m = line.match(/^(.*?)[\s.:\-–—]*(?:R\$\s*)?(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)$/);   /* "X-Burger ..... 28,90" */
        if (m && m[1].trim() && !/^\d+$/.test(m[1].trim())) cols = [m[1].trim(), m[2]];
        else { if (line.length <= 40 && !/\d/.test(line)) { cat = line.replace(/[:\-–—]+$/, '').trim(); return; } errors.push({ line: n, text: line, msg: 'Não achei o preço nesta linha.' }); return; }
      }
      if (cols.length === 1) { cat = cols[0]; return; }   /* linha só com título de categoria */
      var c0 = cols[0].toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      if (idx === 0 || !items.length) { if (/^(categoria|nome|item|produto)$/.test(c0) && /pre[cç]o|valor/i.test(cols.join(' ').normalize('NFD').replace(/[̀-ͯ]/g, ''))) return; }
      var category, name, price, ncm = '', setor = 'cozinha';
      if (cols.length === 2) { category = cat; name = cols[0]; price = cols[1]; }
      else { category = cols[0] || cat; name = cols[1]; price = cols[2]; ncm = cols[3] || ''; if (cols.length > 4) { setor = setorOf(cols[4]); } }
      var err = '';
      var p = parsePrice(price);
      if (!name) err = 'Falta o nome do item.';
      else if (name.length > 80) err = 'Nome muito longo (máximo 80 letras).';
      else if (isNaN(p)) err = 'Preço inválido: "' + price + '". Use assim: 28,90';
      else if (ncm && String(ncm).replace(/\D/g, '').length !== 8) err = 'O NCM precisa ter 8 números (ou deixe vazio).';
      else if (setor === null) err = 'Setor inválido. Use cozinha, bar ou não.';
      if (err) { errors.push({ line: n, text: line, msg: err }); return; }
      items.push({ line: n, cat: (category || 'Outros').slice(0, 40), name: name, price: p, ncm: String(ncm).replace(/\D/g, ''), setor: setor });
    });
    return { items: items, errors: errors };
  }
  var TEMPLATE = 'Categoria;Nome;Preço;NCM;Setor da comanda\r\n' +
    'Lanches;X-Burger;28,90;;cozinha\r\n' +
    'Lanches;X-Bacon;32,00;;cozinha\r\n' +
    'Porções;Batata frita;24,00;;cozinha\r\n' +
    'Bebidas;Coca-Cola lata;7,00;22021000;bar\r\n' +
    'Bebidas;Água mineral;4,00;22021000;não\r\n';
  var api = { parse: parse, parsePrice: parsePrice, TEMPLATE: TEMPLATE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.MenuImport = api;
})(typeof window !== 'undefined' ? window : globalThis);
