'use strict';
/* Abre o banco SQLite. Usa better-sqlite3 (padrão em produção); se ele não estiver instalado,
   cai para o node:sqlite que já vem com o Node 22 (útil para testes e ambientes sem compilador). */
let Better = null;
try { Better = require('better-sqlite3'); } catch (e) { /* usa o fallback */ }

function openDb(file) {
  if (Better) return { engine: 'better-sqlite3', db: new Better(file) };
  const { DatabaseSync, backup } = require('node:sqlite');
  const d = new DatabaseSync(file);
  const db = {
    exec: s => d.exec(s),
    pragma: s => { d.exec('PRAGMA ' + s); },
    prepare: s => {
      const st = d.prepare(s);
      return { run: (...a) => st.run(...a), get: (...a) => st.get(...a), all: (...a) => st.all(...a) };
    },
    transaction: fn => (...a) => {
      d.exec('BEGIN IMMEDIATE');
      try { const r = fn(...a); d.exec('COMMIT'); return r; }
      catch (e) { try { d.exec('ROLLBACK'); } catch (x) { /* já desfeito */ } throw e; }
    },
    backup: f => backup(d, f),
    close: () => d.close(),
  };
  return { engine: 'node:sqlite', db };
}

module.exports = { openDb };
