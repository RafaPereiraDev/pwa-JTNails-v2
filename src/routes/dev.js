const express = require('express');
const router  = express.Router();
const { getOne } = require('../database/db');
const { authenticateToken, requireMaster } = require('../middleware/auth');
const { getDbUsage } = require('../utils/dbUsage');

// GET /api/dev/db-metrics — métricas completas do banco (somente master/dev)
router.get('/db-metrics', authenticateToken, requireMaster, async (req, res) => {
  try {
    const pingStart = process.hrtime.bigint();
    // Query trivial só para medir latência de ida e volta ao banco
    await getOne('SELECT 1 AS ok');
    const pingMs = Number(process.hrtime.bigint() - pingStart) / 1e6;

    const usage = await getDbUsage({ withTables: true });

    // Agendamentos do mês vigente (fuso de Brasília)
    let monthAppointments = 0;
    try {
      const apptRow = await getOne(
        `SELECT COUNT(*)::int AS count
         FROM appointments
         WHERE date_trunc('month', date::timestamp)
             = date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo'))`
      );
      monthAppointments = apptRow.count || 0;
    } catch (_) { /* tabela pode não existir em algum ambiente */ }

    res.json({
      database: usage.database,
      ping_ms: +pingMs.toFixed(1),
      online: true,
      total: usage.total,
      table_count: usage.table_count,
      total_records: usage.total_records,
      month_appointments: monthAppointments,
      tables: usage.tables,
      generated_at: new Date().toISOString(),
    });
  } catch (e) {
    console.error('[dev/db-metrics]', e.message);
    res.status(500).json({ error: 'Erro ao coletar métricas do banco' });
  }
});

// GET /api/dev/db-usage — versão leve (só o uso total) para o aviso no Dashboard
router.get('/db-usage', authenticateToken, requireMaster, async (req, res) => {
  try {
    const usage = await getDbUsage();
    res.json(usage.total);
  } catch (e) {
    console.error('[dev/db-usage]', e.message);
    res.status(500).json({ error: 'Erro ao consultar uso do banco' });
  }
});

module.exports = router;
