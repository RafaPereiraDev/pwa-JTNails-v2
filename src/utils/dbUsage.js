/**
 * Uso do banco de dados (PostgreSQL no Railway).
 *
 * O limite vem da variável DB_PLAN_LIMIT_MB e deve ser o TAMANHO DO VOLUME do
 * Postgres no Railway (serviço Postgres → Volume). O Railway mede em MB decimais
 * (1 MB = 1.000.000 bytes; 5 GB = 5000 MB), então aqui também.
 * Referência de tamanhos: Free/Trial 500 MB, Hobby até 5000 MB, Pro 50000 MB.
 *
 * Obs.: o volume guarda também arquivos internos do Postgres (WAL etc.), então
 * ele enche um pouco antes do que o tamanho do banco indica — por isso os
 * avisos começam com folga (70% amarelo, 80% notificação, 85% vermelho).
 */
const { getOne, getAll } = require('../database/db');

const MB = 1000 * 1000;
const LIMIT_MB = (() => {
  const v = parseInt(process.env.DB_PLAN_LIMIT_MB || '500', 10);
  return Number.isFinite(v) && v > 0 ? v : 500;
})();

const LEVEL_WARN = 70;   // amarelo
const LEVEL_ALERT = 80;  // notificação no celular do administrador mestre
const LEVEL_CRIT = 85;   // vermelho

function levelFor(percent) {
  if (percent >= LEVEL_CRIT) return 'crit';
  if (percent >= LEVEL_WARN) return 'warn';
  return 'ok';
}

async function getDbUsage({ withTables = false } = {}) {
  const sizeRow = await getOne(
    'SELECT pg_database_size(current_database()) AS bytes, current_database() AS name'
  );
  const totalBytes = Number(sizeRow.bytes) || 0;
  const totalMB = totalBytes / MB;
  const percent = +((totalMB / LIMIT_MB) * 100).toFixed(1);

  const out = {
    database: sizeRow.name,
    total: {
      bytes: totalBytes,
      mb: +totalMB.toFixed(2),
      limit_mb: LIMIT_MB,
      percent,
      level: levelFor(percent),
    },
  };

  if (withTables) {
    const tables = await getAll(`
      SELECT c.relname AS name, pg_total_relation_size(c.oid) AS bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY pg_total_relation_size(c.oid) DESC
    `);
    // Contagem EXATA de linhas (a estimativa do Postgres pode ficar desatualizada
    // e mostrar 0). O nome vem do catálogo, mas validamos mesmo assim.
    for (const t of tables) {
      if (!/^[a-z_][a-z0-9_]*$/.test(t.name)) { t.rows = 0; continue; }
      const r = await getOne(`SELECT COUNT(*)::bigint AS c FROM "${t.name}"`);
      t.rows = Number(r.c) || 0;
    }
    out.tables = tables.map(t => {
      const bytes = Number(t.bytes) || 0;
      return {
        name: t.name,
        bytes,
        mb: +(bytes / MB).toFixed(3),
        kb: +(bytes / 1000).toFixed(1),
        rows: t.rows,
        percent: totalBytes > 0 ? +((bytes / totalBytes) * 100).toFixed(1) : 0,
      };
    });
    out.table_count = tables.length;
    out.total_records = tables.reduce((s, t) => s + t.rows, 0);
  }
  return out;
}

module.exports = { getDbUsage, LIMIT_MB, LEVEL_WARN, LEVEL_ALERT, LEVEL_CRIT };
