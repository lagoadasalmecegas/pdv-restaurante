'use strict';
/* Pix estático (BR Code, padrão do Banco Central): monta o "Pix copia e cola" com o valor da conta. */

function crc16(str) {                                   /* CRC16-CCITT (poly 0x1021, início 0xFFFF) */
  let crc = 0xFFFF;
  for (const b of Buffer.from(str, 'utf8')) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
function tlv(id, v) {
  const s = String(v);
  if (s.length > 99) throw new Error('campo Pix grande demais');
  return id + String(s.length).padStart(2, '0') + s;
}
const cleanText = (s, max) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase().slice(0, max);

function validCpf(d) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1+$/.test(d)) return false;
  for (const t of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < t; i++) sum += +d[i] * (t + 1 - i);
    if ((sum * 10) % 11 % 10 !== +d[t]) return false;
  }
  return true;
}
function validCnpj(d) {
  if (!/^\d{14}$/.test(d) || /^(\d)\1+$/.test(d)) return false;
  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], w2 = [6, ...w1];
  const dv = (ws) => { const s = ws.reduce((a, w, i) => a + w * +d[i], 0) % 11; return s < 2 ? 0 : 11 - s; };
  return dv(w1) === +d[12] && dv(w2) === +d[13];
}

/* confere e padroniza a chave; devolve { ok, value } ou { ok:false, error } */
function normalizeChave(tipo, raw) {
  const t = String(raw || '').trim();
  const fail = error => ({ ok: false, error });
  if (tipo === 'cpfcnpj') {
    const d = t.replace(/\D/g, '');
    if (d.length === 11) return validCpf(d) ? { ok: true, value: d } : fail('CPF inválido. Confira os números.');
    if (d.length === 14) return validCnpj(d) ? { ok: true, value: d } : fail('CNPJ inválido. Confira os números.');
    return fail('Digite o CPF (11 números) ou o CNPJ (14 números).');
  }
  if (tipo === 'celular') {
    let d = t.replace(/\D/g, '');
    if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
    if (!/^[1-9][1-9](9\d{8}|[2-5]\d{7})$/.test(d)) return fail('Celular inválido. Digite com DDD, por exemplo (11) 91234-5678.');
    return { ok: true, value: '+55' + d };
  }
  if (tipo === 'email') {
    const e = t.toLowerCase();
    if (e.length > 77 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return fail('E-mail inválido.');
    return { ok: true, value: e };
  }
  if (tipo === 'aleatoria') {
    const u = t.toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(u)) return fail('Chave aleatória inválida. Copie do app do banco (tem letras e números separados por traços).');
    return { ok: true, value: u };
  }
  return fail('Escolha o tipo da chave.');
}

function payload({ chave, nome, cidade, valor, txid }) {
  const mai = tlv('00', 'br.gov.bcb.pix') + tlv('01', chave);
  let p = tlv('00', '01') + tlv('01', '12') + tlv('26', mai) + tlv('52', '0000') + tlv('53', '986');
  if (valor > 0) p += tlv('54', Number(valor).toFixed(2));
  p += tlv('58', 'BR') + tlv('59', cleanText(nome, 25) || 'RESTAURANTE') + tlv('60', cleanText(cidade, 15) || 'BRASIL') + tlv('62', tlv('05', txid || '***'));
  p += '6304';
  return p + crc16(p);
}

module.exports = { crc16, payload, normalizeChave, cleanText, validCpf, validCnpj };
