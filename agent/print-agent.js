#!/usr/bin/env node
'use strict';
/* Agente de impressão: roda no computador do restaurante (o que enxerga as impressoras).
   Pergunta ao servidor, a cada 2 s, se há comandas/contas para imprimir e envia para a impressora certa.
   Sem dependências: só precisa do Node 18 ou mais novo.   Uso:  node print-agent.js [config.json] */
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function loadConfig(file) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const k of ['server', 'login', 'pass', 'printers']) if (!cfg[k]) throw new Error('config.json: falta "' + k + '"');
  cfg.server = String(cfg.server).replace(/\/+$/, '');
  return cfg;
}

/* destinos aceitos:
   tcp://192.168.0.50:9100        impressora de rede (porta 9100)
   file:///dev/usb/lp0            USB no Linux (ou file://COM3 no Windows)
   win:\\\\localhost\\EPSON        impressora compartilhada no Windows
   cmd:lp -d EPSON -o raw         qualquer comando que leia os bytes pela entrada padrão */
function sendTo(dest, buf) {
  return new Promise((resolve, reject) => {
    if (dest.startsWith('tcp://')) {
      const u = new URL(dest);
      const s = net.connect({ host: u.hostname, port: +u.port || 9100 });
      const t = setTimeout(() => { s.destroy(); reject(new Error('impressora não respondeu (' + u.host + ')')); }, 8000);
      s.on('error', e => { clearTimeout(t); reject(new Error('impressora: ' + e.message)); });
      s.on('connect', () => s.end(buf));
      s.on('close', () => { clearTimeout(t); resolve(); });
    } else if (dest.startsWith('file://')) {
      let f = decodeURIComponent(dest.slice(7));
      if (/^\/[A-Za-z]:/.test(f)) f = f.slice(1);
      fs.writeFile(f, buf, e => (e ? reject(new Error('arquivo: ' + e.message)) : resolve()));
    } else if (dest.startsWith('win:')) {
      const tmp = path.join(os.tmpdir(), 'pdv-' + Date.now() + '.bin');
      fs.writeFileSync(tmp, buf);
      const p = spawn('cmd', ['/c', 'copy', '/b', tmp, dest.slice(4)], { windowsHide: true });
      p.on('close', c => { fs.unlink(tmp, () => {}); c === 0 ? resolve() : reject(new Error('copy falhou (' + c + ')')); });
      p.on('error', reject);
    } else if (dest.startsWith('cmd:')) {
      const p = spawn(dest.slice(4), { shell: true });
      let err = '';
      p.stderr.on('data', d => { err += d; });
      p.on('close', c => (c === 0 ? resolve() : reject(new Error('comando falhou (' + c + ') ' + err.trim()))));
      p.on('error', reject);
      p.stdin.end(buf);
    } else reject(new Error('destino desconhecido: ' + dest));
  });
}

function createAgent(cfg, log = console.log) {
  let cookie = '';
  async function raw(method, url, body) {
    const r = await fetch(cfg.server + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return r;
  }
  async function login() {
    const r = await raw('POST', '/api/login', { login: cfg.login, pass: cfg.pass });
    if (!r.ok) throw new Error('login recusado (' + r.status + '): confira usuário e senha do agente');
    log('conectado ao servidor');
  }
  async function api(method, url, body) {
    let r = await raw(method, url, body);
    if (r.status === 401) { await login(); r = await raw(method, url, body); }
    if (!r.ok) throw new Error(method + ' ' + url + ' → ' + r.status);
    return r.json();
  }
  async function tick() {
    const { jobs } = await api('POST', '/api/print/claim', { printers: Object.keys(cfg.printers) });
    for (const j of jobs) {
      const dest = cfg.printers[j.printer];
      try {
        await sendTo(dest, Buffer.from(j.data, 'base64'));
        await api('POST', '/api/print/' + j.id + '/ack', { ok: true });
        log('impresso: ' + j.title + ' (' + j.printer + ')');
      } catch (e) {
        log('FALHA: ' + j.title + ' → ' + e.message);
        await api('POST', '/api/print/' + j.id + '/ack', { ok: false, error: e.message }).catch(() => {});
      }
    }
    return jobs.length;
  }
  return { tick, login };
}

async function main() {
  const file = process.argv[2] || path.join(__dirname, 'config.json');
  let cfg;
  try { cfg = loadConfig(file); } catch (e) { console.error('Não consegui ler ' + file + ': ' + e.message + '\nCopie config.exemplo.json para config.json e edite.'); process.exit(1); }
  const stamp = () => new Date().toLocaleTimeString('pt-BR');
  const agent = createAgent(cfg, m => console.log('[' + stamp() + '] ' + m));
  let lastErr = '';
  for (;;) {
    try { await agent.tick(); lastErr = ''; }
    catch (e) { if (e.message !== lastErr) console.log('[' + stamp() + '] sem contato com o servidor: ' + e.message + ' (tentando de novo)'); lastErr = e.message; }
    await new Promise(r => setTimeout(r, lastErr ? 5000 : 2000));
  }
}
if (require.main === module) main();
module.exports = { createAgent, sendTo, loadConfig };
