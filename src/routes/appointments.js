const express = require('express');
const router  = express.Router();
const { query, getOne, getAll, withTransaction } = require('../database/db');
const { authenticateToken }                      = require('../middleware/auth');

// Dias fechados: 0=Domingo, 1=Segunda. Usa meio-dia para não sofrer com fuso.
function isClosedDay(dateStr) {
  const dow = new Date(`${dateStr}T12:00:00`).getDay();
  return dow === 0 || dow === 1;
}

function calcEndTime(start, mins) {
  const [h, m] = start.split(':').map(Number);
  const t = h * 60 + m + mins;
  return `${String(Math.floor(t / 60) % 24).padStart(2,'0')}:${String(t % 60).padStart(2,'0')}`;
}

// ── RECORRÊNCIA E PLANOS ─────────────────────────────────────────────────────
// Frequências suportadas: cada uma define o passo (em dias, ou 'month') e o total
// padrão de sessões.
// 1. Semanal (a cada 7 dias, default 52 sessões)
// 2. Quinzenal (a cada 14 dias, default 26 sessões)
// 3. A cada 21 dias (default 17 sessões)
// 4. Mensal (mesmo dia do mês, default 12 sessões)
// 5. Plano Anual (52 semanas consecutivas)
// 6. Pacote Personalizado (N sessões com intervalo configurado)
const RECURRENCE_FREQUENCIES = {
  weekly:      { stepDays: 7,  defaultCount: 52, label: 'Semanal' },
  biweekly:    { stepDays: 14, defaultCount: 26, label: 'Quinzenal' },
  every21:     { stepDays: 21, defaultCount: 17, label: 'A cada 21 dias' },
  monthly:     { stepMonth: true, defaultCount: 12, label: 'Mensal' },
  annual:      { stepDays: 7,  defaultCount: 52, label: 'Plano Anual' },
  plan_annual: { stepDays: 7,  defaultCount: 52, label: 'Plano Anual' },
  custom:      { stepDays: 7,  defaultCount: 10, label: 'Personalizado' },
};

// Retrocompatibilidade para endpoints legados
const PLAN_FREQUENCIES = {
  weekly:      { stepDays: 7,  count: 52 },
  biweekly:    { stepDays: 14, count: 26 },
  every21:     { stepDays: 21, count: 17 },
  monthly:     { stepMonth: true, count: 12 },
  annual:      { stepDays: 7,  count: 52 },
  plan_annual: { stepDays: 7,  count: 52 },
  custom:      { stepDays: 7,  count: 10 },
};

// Soma dias a uma data 'YYYY-MM-DD' e devolve 'YYYY-MM-DD' (sem fuso: usa UTC).
function addDaysStr(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
// Soma meses mantendo o dia (com clamp no fim do mês).
function addMonthsStr(dateStr, months) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.toISOString().slice(0, 10);
}

// Gera as datas da série a partir da data inicial (inclusive), conforme a frequência e quantidade de sessões.
function generateRecurrenceDates(startDate, freqKey, countOverride, intervalOverride) {
  const cfg = RECURRENCE_FREQUENCIES[freqKey] || PLAN_FREQUENCIES[freqKey];
  if (!cfg) return [startDate];
  const count = (countOverride && parseInt(countOverride, 10) > 0)
    ? parseInt(countOverride, 10)
    : (cfg.defaultCount || cfg.count || 1);
  const stepDays = (intervalOverride && parseInt(intervalOverride, 10) > 0)
    ? parseInt(intervalOverride, 10)
    : (cfg.stepDays || 7);
  const dates = [];
  for (let i = 0; i < count; i++) {
    dates.push(cfg.stepMonth ? addMonthsStr(startDate, i) : addDaysStr(startDate, i * stepDays));
  }
  return dates;
}

function generatePlanDates(startDate, plan, customCount = null, customStepDays = null) {
  return generateRecurrenceDates(startDate, plan, customCount, customStepDays);
}

async function recalculateClientReliability(client_id) {
  const stats = await getOne(`
    SELECT
      COUNT(*) FILTER (WHERE status IN ('completed','no_show','cancelled')) AS total_closed,
      COUNT(*) FILTER (WHERE status = 'completed')  AS completed,
      COUNT(*) FILTER (WHERE status = 'no_show')    AS no_shows
    FROM appointments WHERE client_id = $1
  `, [client_id]);

  const closed    = parseInt(stats.total_closed) || 0;
  const completed = parseInt(stats.completed)    || 0;
  const noShows   = parseInt(stats.no_shows)     || 0;

  let reliability;
  if (closed < 3)                                           reliability = 'new';
  else if (noShows === 0)                                   reliability = 'good';
  else if (noShows >= 2 || (completed / closed) < 0.6)     reliability = 'unreliable';
  else                                                      reliability = 'irregular';

  await query('UPDATE clients SET reliability = $1 WHERE id = $2', [reliability, client_id]);
}

async function hasConflict(professional_id, date, start_time, end_time, exclude_id = null) {
  let sql = `
    SELECT id FROM appointments
    WHERE professional_id = $1 AND date = $2
      AND status NOT IN ('cancelled','no_show')
      AND ((start_time < $3 AND end_time > $4) OR (start_time >= $4 AND start_time < $3))
  `;
  const args = [professional_id, date, end_time, start_time];
  if (exclude_id) { sql += ` AND id != $${args.length + 1}`; args.push(exclude_id); }
  if (await getOne(sql, args)) return true;

  const blocked = await getOne(`
    SELECT id FROM blocked_times
    WHERE professional_id = $1 AND date = $2
      AND ((start_time < $3 AND end_time > $4) OR (start_time >= $4 AND start_time < $3))
  `, [professional_id, date, end_time, start_time]);
  return !!blocked;
}

const APPT_SELECT = `
  SELECT
    a.id, a.client_id, a.professional_id, a.service_id,
    a.date::text        AS date,
    a.start_time::text  AS start_time,
    a.end_time::text    AS end_time,
    a.price, a.status, a.payment_method, a.notes, a.created_at,
    a.series_id, a.group_id, a.is_encaixe, a.services_summary,
    COALESCE(a.extra_minutes, 0) AS extra_minutes,
    c.name  AS client_name,  c.phone AS client_phone,
    COALESCE(NULLIF(a.services_summary, ''), s.name, 'Serviço Removido') AS service_name,
    COALESCE(
      (SELECT SUM(asv.duration) FROM appointment_services asv WHERE asv.appointment_id = a.id),
      s.duration,
      60
    ) AS service_duration,
    p.name  AS professional_name, p.color AS professional_color
  FROM appointments a
  JOIN clients      c ON a.client_id       = c.id
  LEFT JOIN services s ON a.service_id     = s.id
  JOIN professionals p ON a.professional_id = p.id
`;

// GET /api/appointments/pending-confirmation
router.get('/pending-confirmation', authenticateToken, async (req, res) => {
  try {
    const isMaster = req.user.role === 'master';
    const profId   = isMaster
      ? (req.query.professional_id ? parseInt(req.query.professional_id, 10) : null)
      : (req.user.professional_id ? parseInt(req.user.professional_id, 10) : -1);

    // Usuárias autenticadas sem vínculo com profissional (e não-master) não possuem agendamentos
    if (!isMaster && profId === -1) {
      return res.json([]);
    }

    let sql = APPT_SELECT + `
      WHERE a.status IN ('scheduled','confirmed','in_progress')
        AND (a.date::text || ' ' || a.end_time::text)::timestamp
              < (NOW() AT TIME ZONE 'America/Sao_Paulo')
    `;
    const params = [];
    if (profId && profId !== -1) {
      sql += ` AND a.professional_id = $1`;
      params.push(profId);
    }
    sql += ' ORDER BY a.date, a.start_time';
    res.json(await getAll(sql, params));
  } catch (e) {
    console.error('[appointments pending-confirmation]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// GET /api/appointments/plans-ending — planos anuais em que resta apenas 1
// agendamento futuro pendente ou o plano expira em menos de 30 dias.
router.get('/plans-ending', authenticateToken, async (req, res) => {
  try {
    const isMaster = req.user.role === 'master' || req.user.role === 'admin';
    const profId   = isMaster
      ? (req.query.professional_id ? parseInt(req.query.professional_id, 10) : null)
      : (req.user.professional_id ? parseInt(req.user.professional_id, 10) : -1);

    if (!isMaster && profId === -1) {
      return res.json([]);
    }

    const params = [];
    let profFilter = '';
    if (profId && profId !== -1) {
      params.push(profId);
      profFilter = `AND a.professional_id = $${params.length}`;
    }

    const rows = await getAll(`
      WITH client_plan_stats AS (
        SELECT
          c.id AS client_id,
          c.name AS client_name,
          a.professional_id,
          MAX(a.series_id) AS series_id,
          COUNT(a.id) FILTER (WHERE a.status NOT IN ('cancelled', 'removido'))::integer AS total_validos,
          COUNT(a.id) FILTER (
            WHERE a.status NOT IN ('cancelled', 'removido')
              AND a.date >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
          )::integer AS restantes,
          MAX(a.date) FILTER (WHERE a.status NOT IN ('cancelled', 'removido')) AS data_fim,
          MAX(a.date) FILTER (WHERE a.series_id IS NOT NULL) AS data_fim_serie
        FROM clients c
        JOIN appointments a ON a.client_id = c.id
        WHERE EXISTS (
          SELECT 1 FROM appointments a2
          WHERE a2.client_id = c.id
            AND a2.series_id IS NOT NULL
            AND a2.professional_id = a.professional_id
        )
        ${profFilter}
        GROUP BY c.id, c.name, a.professional_id
      )
      SELECT
        client_id,
        client_name,
        professional_id,
        series_id,
        restantes,
        data_fim::text AS data_fim,
        data_fim_serie::text AS data_fim_serie
      FROM client_plan_stats
      WHERE total_validos > 0
        AND (
          (restantes = 1)
          OR (restantes = 0 AND data_fim >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date - INTERVAL '30 days')
          OR (
            data_fim >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
            AND data_fim <= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date + INTERVAL '30 days'
          )
        )
      ORDER BY client_name
    `, params);
    res.json(rows);
  } catch (e) {
    console.error('[appointments plans-ending]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// POST /api/appointments/bulk-confirm
router.post('/bulk-confirm', authenticateToken, async (req, res) => {
  try {
    const updates = req.body;
    if (!Array.isArray(updates) || updates.length === 0)
      return res.status(400).json({ error: 'Envie um array com as confirmações' });

    const isMaster = req.user.role === 'master';
    const profId   = isMaster ? null : (req.user.professional_id ? parseInt(req.user.professional_id, 10) : -1);

    await withTransaction(async (client) => {
      for (const { id, status, payment_method, price } of updates) {
        if (!id || !['completed','no_show','cancelled'].includes(status)) continue;

        const appt = (await client.query(
          `SELECT *, date::text AS date, start_time::text AS start_time, end_time::text AS end_time
           FROM appointments WHERE id = $1`,
          [id]
        )).rows[0];
        if (!appt) continue;

        // Se não for master, garante que só pode confirmar agendamentos da própria profissional autenticada
        if (!isMaster && (!profId || appt.professional_id !== profId)) {
          continue;
        }

        const finalPrice = (price !== undefined && price !== null && !isNaN(Number(price))) ? Number(price) : appt.price;

        await client.query(
          'UPDATE appointments SET status=$1, payment_method=COALESCE($2, payment_method), price=$3 WHERE id=$4',
          [status, payment_method || null, finalPrice, id]
        );
        appt.price = finalPrice;

        if (status === 'completed') {
          const existing = (await client.query(
            `SELECT id FROM transactions WHERE appointment_id=$1 AND type='income'`, [id]
          )).rows[0];
          const cl = (await client.query('SELECT name FROM clients WHERE id=$1', [appt.client_id])).rows[0];
          const sv = appt.service_id ? (await client.query('SELECT name FROM services WHERE id=$1', [appt.service_id])).rows[0] : null;
          const svcTitle = appt.services_summary || sv?.name || 'Serviço';
          const clTitle  = cl?.name || 'Cliente';
          const finalPay = payment_method || appt.payment_method || null;
          if (!existing) {
            await client.query(
              `INSERT INTO transactions
                 (type,appointment_id,professional_id,description,category,amount,payment_method,date)
               VALUES ('income',$1,$2,$3,'Serviço',$4,$5,$6)`,
              [id, appt.professional_id, `${svcTitle} - ${clTitle}`,
               appt.price, finalPay, appt.date]
            );
          } else {
            await client.query(
              `UPDATE transactions
               SET description=$1, amount=$2, payment_method=$3, professional_id=$4, date=$5
               WHERE id=$6`,
              [`${svcTitle} - ${clTitle}`, appt.price, finalPay, appt.professional_id, appt.date, existing.id]
            );
          }
        }

        if (['no_show','cancelled'].includes(status)) {
          await client.query(
            `DELETE FROM transactions WHERE appointment_id=$1 AND type='income'`, [id]
          );
        }

        await recalculateClientReliability(appt.client_id);
      }
    });

    res.json({ message: 'Confirmações salvas com sucesso' });
  } catch (e) {
    console.error('[appointments bulk-confirm]', e.message);
    res.status(500).json({ error: 'Erro ao salvar confirmações' });
  }
});

// GET /api/appointments/today
router.get('/today', authenticateToken, async (req, res) => {
  try {
    const tzRow = await getOne(`SELECT (NOW() AT TIME ZONE 'America/Sao_Paulo')::date::text AS today`);
    const today = tzRow.today;
    let sql = APPT_SELECT + ` WHERE a.date = $1 AND a.status NOT IN ('cancelled','no_show')`;
    const params = [today];
    // Agenda compartilhada: opcionalmente filtra por profissional via query.
    if (req.query.professional_id) {
      sql += ` AND a.professional_id = $2`; params.push(req.query.professional_id);
    }
    sql += ' ORDER BY a.start_time';
    res.json(await getAll(sql, params));
  } catch (e) {
    console.error('[appointments today]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// GET /api/appointments
router.get('/', authenticateToken, async (req, res) => {
  try {
    const { date, professional_id, status, start_date, end_date } = req.query;
    // Agenda compartilhada: qualquer usuária do painel pode ver a agenda de
    // qualquer profissional. O filtro `professional_id` vem do seletor da tela.
    const prof = professional_id;

    let sql = APPT_SELECT + ' WHERE 1=1';
    const p = [];
    let i = 1;
    if (prof)       { sql += ` AND a.professional_id = $${i++}`; p.push(prof); }
    if (date)       { sql += ` AND a.date = $${i++}`;            p.push(date); }
    if (start_date) { sql += ` AND a.date >= $${i++}`;           p.push(start_date); }
    if (end_date)   { sql += ` AND a.date <= $${i++}`;           p.push(end_date); }

    if (status) {
      sql += ` AND a.status = $${i++}`; p.push(status);
    } else {
      // Usa fuso de Brasília para calcular "hoje" corretamente no servidor em UTC
      const todayRow = await getOne(`SELECT (NOW() AT TIME ZONE 'America/Sao_Paulo')::date::text AS today`);
      const today    = todayRow.today;
      const isDayView = date && !start_date && !end_date;
      const isPast    = isDayView && date < today;
      if (!isPast) sql += ` AND a.status NOT IN ('cancelled','no_show')`;
    }
    sql += ' ORDER BY a.date, a.start_time';
    res.json(await getAll(sql, p));
  } catch (e) {
    console.error('[appointments GET /]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// GET /api/appointments/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const a = await getOne(APPT_SELECT + ' WHERE a.id = $1', [req.params.id]);
    if (!a) return res.status(404).json({ error: 'Agendamento não encontrado' });
    const svcRows = await getAll(
      'SELECT service_id FROM appointment_services WHERE appointment_id = $1 ORDER BY id',
      [a.id]
    );
    a.service_ids = svcRows.length > 0 ? svcRows.map(r => r.service_id) : (a.service_id ? [a.service_id] : []);
    res.json(a);
  } catch (e) {
    console.error('[appointments GET /:id]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// POST /api/appointments
router.post('/', authenticateToken, async (req, res) => {
  try {
    const { client_id, professional_id, service_id, service_ids, date, start_time,
            price, payment_method, notes, status, plan, allow_overlap, simultaneous,
            recurrence, frequency, sessions_count, recurrence_count, count, interval_days, step_days } = req.body;

    if (!client_id || !date || !start_time)
      return res.status(400).json({ error: 'Cliente, data e horário são obrigatórios' });

    // Valida formato de data e hora (igual ao endpoint público)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
      return res.status(400).json({ error: 'Data inválida. Use o formato YYYY-MM-DD' });
    if (!/^\d{2}:\d{2}$/.test(String(start_time).slice(0, 5)))
      return res.status(400).json({ error: 'Horário inválido. Use o formato HH:MM' });

    // Não permite agendar em datas/horários que já passaram (usa fuso de Brasília)
    const nowRow    = await getOne(`SELECT NOW() AT TIME ZONE 'America/Sao_Paulo' AS now_local`);
    const nowLocal  = new Date(nowRow.now_local);
    const today     = nowLocal.toLocaleDateString('en-CA');
    const nowMin    = nowLocal.getHours() * 60 + nowLocal.getMinutes();
    const startMin  = (() => {
      const [h, m] = String(start_time).slice(0, 5).split(':').map(Number);
      return h * 60 + m;
    })();
    if (date < today)
      return res.status(400).json({ error: 'Não é possível agendar em uma data que já passou' });
    if (date === today && startMin <= nowMin)
      return res.status(400).json({ error: 'Não é possível agendar em um horário que já passou hoje' });

    // ── RECORRÊNCIA: extrai e unifica parâmetros de frequência e quantidade ──
    const recFreq = (recurrence && typeof recurrence === 'object' ? recurrence.frequency : null)
      || frequency
      || req.body.recurrence_frequency
      || plan
      || (typeof recurrence === 'string' ? recurrence : null);

    const rawCount = (recurrence && typeof recurrence === 'object' ? recurrence.count : null)
      || sessions_count
      || recurrence_count
      || count
      || req.body.sessions;
    const parsedCount = rawCount ? parseInt(rawCount, 10) : null;

    const rawInterval = (recurrence && typeof recurrence === 'object' ? recurrence.interval_days : null)
      || interval_days
      || step_days
      || req.body.custom_interval;
    const customIntervalDays = rawInterval ? parseInt(rawInterval, 10) : null;

    const hasRecurrence = Boolean(recFreq && (RECURRENCE_FREQUENCIES[recFreq] || PLAN_FREQUENCIES[recFreq]));
    const overlap = allow_overlap === true || allow_overlap === 'true';

    // ── AGENDAMENTO SIMULTÂNEO (2 profissionais no mesmo horário) ───────────
    const isSimultaneous = Array.isArray(simultaneous) && simultaneous.length >= 2 &&
      simultaneous.every(item => item.professional_id && (
        (Array.isArray(item.service_ids) && item.service_ids.length > 0) || item.service_id
      ));

    if (isSimultaneous) {
      const profIds = simultaneous.map(s => parseInt(s.professional_id, 10));
      if (new Set(profIds).size !== profIds.length) {
        return res.status(400).json({ error: 'Selecione profissionais distintas para o agendamento simultâneo' });
      }

      const simultaneousItems = [];

      for (const item of simultaneous) {
        const pId = parseInt(item.professional_id, 10);
        let itemSIds = Array.isArray(item.service_ids) ? item.service_ids.map(Number).filter(Boolean) : [];
        if (itemSIds.length === 0 && item.service_id) {
          itemSIds = [parseInt(item.service_id, 10)].filter(Boolean);
        }
        if (itemSIds.length === 0) {
          return res.status(400).json({ error: 'Cada profissional deve ter ao menos um serviço selecionado' });
        }

        const prof = await getOne(
          'SELECT id, name, work_start_time::text AS work_start_time, work_end_time::text AS work_end_time FROM professionals WHERE id = $1',
          [pId]
        );
        if (!prof) {
          return res.status(404).json({ error: `Profissional #${pId} não encontrada` });
        }

        const svcs = await getAll('SELECT * FROM services WHERE id = ANY($1::int[]) AND active = TRUE ORDER BY id', [itemSIds]);
        if (!svcs || svcs.length === 0) {
          return res.status(404).json({ error: `Nenhum serviço válido ou ativo selecionado para ${prof.name}` });
        }

        const totalDuration = svcs.reduce((acc, s) => acc + (parseInt(s.duration, 10) || 60), 0);
        const totalDefaultPrice = svcs.reduce((acc, s) => acc + parseFloat(s.price || 0), 0);
        const servicesSummary = svcs.map(s => s.name).join(' + ');
        const primaryServiceId = svcs[0].id;
        const finalPrice = item.price !== undefined && item.price !== null && item.price !== '' ? parseFloat(item.price) : totalDefaultPrice;
        const end_time = calcEndTime(start_time, totalDuration);

        // Valida expediente de cada profissional se não for encaixe
        if (!overlap) {
          const profEndStr = (prof.work_end_time || '19:30').slice(0, 5);
          const [peh, pem] = profEndStr.split(':').map(Number);
          const profEndMins = peh * 60 + pem;
          const [eh, em] = end_time.split(':').map(Number);
          const endMins = eh * 60 + em;
          if (endMins > profEndMins) {
            return res.status(400).json({
              error: `O término previsto (${end_time}) ultrapassa o encerramento do expediente de ${prof.name} (${profEndStr}). Marque "Permitir encaixe" para confirmar.`
            });
          }
        }

        simultaneousItems.push({
          professional_id: pId,
          prof,
          svcs,
          primaryServiceId,
          totalDuration,
          finalPrice,
          end_time,
          servicesSummary
        });
      }

      // Cálculo das datas da série (1 data se sem recorrência, N datas se recorrente)
      const dates = hasRecurrence
        ? generateRecurrenceDates(date, recFreq, parsedCount, customIntervalDays)
        : [date];

      // Se "Permitir encaixe" estiver desmarcado, valida conflitos para ambas as profissionais em cada uma das datas
      if (!overlap) {
        const conflictingDates = [];
        const conflictsDetail = [];

        for (const d of dates) {
          let dateHasConflict = false;
          for (const item of simultaneousItems) {
            if (await hasConflict(item.professional_id, d, start_time, item.end_time)) {
              dateHasConflict = true;
              conflictsDetail.push({
                date: d,
                professional_id: item.professional_id,
                professional_name: item.prof.name
              });
            }
          }
          if (dateHasConflict) {
            conflictingDates.push(d);
          }
        }

        if (conflictingDates.length > 0) {
          const uniqueDates = [...new Set(conflictingDates)];
          const dateListStr = uniqueDates.slice(0, 5).join(', ') + (uniqueDates.length > 5 ? ` e mais ${uniqueDates.length - 5} data(s)` : '');
          const profNames = [...new Set(conflictsDetail.map(c => c.professional_name))].join(' e ');
          return res.status(409).json({
            error: `Conflito de horários para ${profNames} na(s) data(s): ${dateListStr}. Marque "Permitir encaixe" para agendar mesmo assim.`,
            conflicting_dates: uniqueDates,
            conflicts: conflictsDetail
          });
        }
      }

      // Identificador único da série para permitir alterações em lote futuras ("deste em diante")
      const seriesId = (hasRecurrence || dates.length > 1)
        ? `series_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        : null;

      // Criação em Paralelo e Atômica: executa a criação de todas as sessões dentro de withTransaction
      const createdApptIds = await withTransaction(async (client) => {
        const ids = [];

        for (let idx = 0; idx < dates.length; idx++) {
          const d = dates[idx];
          // Vincula o par daquela data com o mesmo group_id (para exibir a badge de "👥 Simultâneo")
          const groupId = `grp_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 8)}`;

          for (const item of simultaneousItems) {
            const result = await client.query(`
              INSERT INTO appointments
                (client_id,professional_id,service_id,date,start_time,end_time,price,status,payment_method,notes,series_id,group_id,is_encaixe,services_summary)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
              RETURNING id
            `, [
              client_id,
              item.professional_id,
              item.primaryServiceId,
              d,
              start_time,
              item.end_time,
              item.finalPrice,
              status || 'scheduled',
              payment_method || null,
              notes || null,
              seriesId,
              groupId,
              overlap,
              item.servicesSummary
            ]);

            const apptId = result.rows[0].id;
            ids.push(apptId);

            for (const s of item.svcs) {
              await client.query(`
                INSERT INTO appointment_services (appointment_id, service_id, price, duration)
                VALUES ($1, $2, $3, $4)
              `, [apptId, s.id, s.price, s.duration]);
            }
          }
        }

        return ids;
      });

      const createdRows = await getAll(APPT_SELECT + ' WHERE a.id = ANY($1::int[]) ORDER BY a.date, a.start_time, a.id', [createdApptIds]);

      return res.status(201).json({
        message: hasRecurrence
          ? `Série simultânea criada com sucesso: ${dates.length} sessões (${createdRows.length} agendamentos).`
          : 'Agendamentos simultâneos criados com sucesso!',
        simultaneous: true,
        series_id: seriesId,
        sessions_count: dates.length,
        total_appointments: createdRows.length,
        created: createdRows.length,
        appointments: createdRows,
        primary: createdRows[0] || null
      });
    }

    // ── Validação para agendamento individual (1 profissional) ──────────────
    let sIds = Array.isArray(service_ids) ? service_ids.map(Number).filter(Boolean) : [];
    if (sIds.length === 0 && service_id) {
      sIds = [parseInt(service_id, 10)].filter(Boolean);
    }
    if (!professional_id || sIds.length === 0)
      return res.status(400).json({ error: 'Profissional e serviço são obrigatórios' });

    const svcs = await getAll('SELECT * FROM services WHERE id = ANY($1::int[]) AND active = TRUE ORDER BY id', [sIds]);
    if (!svcs || svcs.length === 0) return res.status(404).json({ error: 'Nenhum serviço válido ou ativo selecionado' });

    const totalDuration = svcs.reduce((acc, s) => acc + (parseInt(s.duration, 10) || 60), 0);
    const totalDefaultPrice = svcs.reduce((acc, s) => acc + parseFloat(s.price || 0), 0);
    const servicesSummary = svcs.map(s => s.name).join(' + ');
    const primaryServiceId = svcs[0].id;

    const finalPrice = price !== undefined && price !== null && price !== '' ? parseFloat(price) : totalDefaultPrice;
    const end_time   = calcEndTime(start_time, totalDuration);

    // Valida encerramento de expediente da profissional se não for encaixe
    const prof = await getOne(
      'SELECT id, name, work_start_time::text AS work_start_time, work_end_time::text AS work_end_time FROM professionals WHERE id = $1',
      [professional_id]
    );
    if (prof) {
      const profEndStr = (prof.work_end_time || '19:30').slice(0, 5);
      const [peh, pem] = profEndStr.split(':').map(Number);
      const profEndMins = peh * 60 + pem;
      const [eh, em] = end_time.split(':').map(Number);
      const endMins = eh * 60 + em;
      if (!overlap && endMins > profEndMins) {
        return res.status(400).json({
          error: `O término previsto (${end_time}) ultrapassa o encerramento do expediente de ${prof.name} (${profEndStr}). Marque "Permitir encaixe" para confirmar.`
        });
      }
    }

    // ── RECORRÊNCIA INDIVIDUAL: cria a série inteira numa transação ──────────
    if (hasRecurrence) {
      const dates = generateRecurrenceDates(date, recFreq, parsedCount, customIntervalDays);
      const seriesId = `series_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      if (!overlap) {
        const conflictingDates = [];
        for (const d of dates) {
          if (await hasConflict(professional_id, d, start_time, end_time)) {
            conflictingDates.push(d);
          }
        }
        if (conflictingDates.length > 0) {
          const uniqueDates = [...new Set(conflictingDates)];
          const dateListStr = uniqueDates.slice(0, 5).join(', ') + (uniqueDates.length > 5 ? ` e mais ${uniqueDates.length - 5} data(s)` : '');
          return res.status(409).json({
            error: `Horário conflitante para ${prof.name} na(s) data(s): ${dateListStr}. Marque "Permitir encaixe" para agendar mesmo assim.`,
            conflicting_dates: uniqueDates
          });
        }
      }

      const created = await withTransaction(async (client) => {
        const insertedIds = [];
        for (const d of dates) {
          const r = await client.query(`
            INSERT INTO appointments
              (client_id,professional_id,service_id,date,start_time,end_time,price,status,payment_method,notes,series_id,is_encaixe,services_summary)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
            RETURNING id
          `, [client_id, professional_id, primaryServiceId, d, start_time, end_time,
              finalPrice, status || 'scheduled', payment_method || null, notes || null,
              seriesId, overlap, servicesSummary]);

          const apptId = r.rows[0].id;
          insertedIds.push(apptId);
          for (const s of svcs) {
            await client.query(
              `INSERT INTO appointment_services (appointment_id, service_id, price, duration) VALUES ($1, $2, $3, $4)`,
              [apptId, s.id, s.price, s.duration]
            );
          }
        }
        return { insertedIds, skipped: [] };
      });

      return res.status(201).json({
        message: `Plano criado: ${created.insertedIds.length} agendamento(s).`,
        series_id: seriesId,
        created: created.insertedIds.length,
        sessions_count: dates.length,
        skipped: created.skipped,
      });
    }

    // ── Agendamento único (1 profissional) ───────────────────────────────────
    if (!overlap && await hasConflict(professional_id, date, start_time, end_time))
      return res.status(409).json({ error: 'Horário conflitante. A profissional já tem um compromisso neste horário.' });

    const createdAppt = await withTransaction(async (client) => {
      const result = await client.query(`
        INSERT INTO appointments
          (client_id,professional_id,service_id,date,start_time,end_time,price,status,payment_method,notes,is_encaixe,services_summary)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        RETURNING id
      `, [client_id, professional_id, primaryServiceId, date, start_time, end_time,
          finalPrice, status || 'scheduled', payment_method || null, notes || null, overlap, servicesSummary]);

      const apptId = result.rows[0].id;
      for (const s of svcs) {
        await client.query(
          `INSERT INTO appointment_services (appointment_id, service_id, price, duration) VALUES ($1, $2, $3, $4)`,
          [apptId, s.id, s.price, s.duration]
        );
      }
      return apptId;
    });

    res.status(201).json(await getOne(APPT_SELECT + ' WHERE a.id = $1', [createdAppt]));
  } catch (e) {
    console.error('[appointments POST]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// PUT /api/appointments/:id
router.put('/:id', authenticateToken, async (req, res) => {
  try {
    const appt = await getOne(
      `SELECT *, date::text AS date, start_time::text AS start_time, end_time::text AS end_time
       FROM appointments WHERE id = $1`,
      [req.params.id]
    );
    if (!appt) return res.status(404).json({ error: 'Agendamento não encontrado' });

    const { client_id, professional_id, service_id, service_ids, services_summary, date, start_time,
            price, payment_method, notes, status, update_scope } = req.body;

    // Valida formato de data e hora se fornecidos
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date))
      return res.status(400).json({ error: 'Data inválida. Use o formato YYYY-MM-DD' });
    if (start_time && !/^\d{2}:\d{2}$/.test(String(start_time).slice(0, 5)))
      return res.status(400).json({ error: 'Horário inválido. Use o formato HH:MM' });

    const newProfId = professional_id || appt.professional_id;
    const newDate   = date       || appt.date;
    const newStart  = start_time || String(appt.start_time).slice(0, 5);

    let sIds = Array.isArray(service_ids) ? service_ids.map(Number).filter(Boolean) : null;
    if (!sIds && service_id) {
      sIds = [parseInt(service_id, 10)].filter(Boolean);
    }

    let svcs = [];
    let newDuration = 60;
    let newSummary = appt.services_summary;
    let newSvcId = appt.service_id;

    // Nenhum serviço enviado (ex.: só mudou o status por "Confirmar"/"Iniciar"):
    // se o agendamento tem VÁRIOS serviços, mantém todos e usa a soma das durações.
    // Antes ele caía no ramo do serviço único, encurtava o horário para o 1º
    // serviço e apagava os demais de appointment_services.
    let keepCurrentServices = false;
    if (!(sIds && sIds.length > 0)) {
      const cur = await getOne(
        `SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(duration, 60)), 0) AS total
         FROM appointment_services WHERE appointment_id = $1`,
        [appt.id]
      );
      if (parseInt(cur.n, 10) > 1) {
        keepCurrentServices = true;
        newDuration = parseInt(cur.total, 10) || 60;
      }
    }

    if (sIds && sIds.length > 0) {
      svcs = await getAll('SELECT * FROM services WHERE id = ANY($1::int[])', [sIds]);
      if (svcs.length > 0) {
        newDuration = svcs.reduce((acc, s) => acc + (parseInt(s.duration, 10) || 60), 0);
        newSummary = svcs.map(s => s.name).join(' + ');
        newSvcId = svcs[0].id;
      }
    } else if (keepCurrentServices) {
      // durações já somadas acima; appointment_services fica intacto
    } else if (newSvcId) {
      const svc = await getOne('SELECT * FROM services WHERE id = $1', [newSvcId]);
      newDuration = svc ? svc.duration : 60;
      newSummary = appt.services_summary || svc?.name || null;
      if (svc) {
        svcs = [svc];
      }
    }

    if (services_summary !== undefined && services_summary !== null) {
      newSummary = services_summary;
    }

    const nowRow   = await getOne(`SELECT NOW() AT TIME ZONE 'America/Sao_Paulo' AS now_local`);
    const nowLocal = new Date(nowRow.now_local);
    const today    = nowLocal.toLocaleDateString('en-CA');
    const nowMin   = nowLocal.getHours() * 60 + nowLocal.getMinutes();

    const isPastAppt = appt.date < today || (
      appt.date === today && (() => {
        const [ah, am] = String(appt.end_time || appt.start_time).slice(0, 5).split(':').map(Number);
        return (ah * 60 + am) <= nowMin;
      })()
    );

    // Se a data/horário estiver sendo ALTERADA, não permite mover agendamento futuro para o passado.
    // Edições em agendamentos que já transcorreram são sempre permitidas.
    const dateOrTimeChanged = (date && date !== appt.date) ||
      (start_time && String(start_time).slice(0, 5) !== String(appt.start_time).slice(0, 5));
    if (dateOrTimeChanged && !isPastAppt) {
      const [sh, sm] = String(newStart).slice(0, 5).split(':').map(Number);
      const startMin = sh * 60 + sm;
      if (newDate < today || (newDate === today && startMin <= nowMin))
        return res.status(400).json({ error: 'Não é possível remarcar para uma data ou horário que já passou' });
    }

    // Minutos extras adicionados no atendimento continuam valendo após qualquer edição
    const extraMin = parseInt(appt.extra_minutes, 10) || 0;
    const newEnd   = calcEndTime(String(newStart).slice(0,5), (parseInt(newDuration, 10) || 60) + extraMin);
    const newPrice = price !== undefined && price !== null && price !== '' ? parseFloat(price) : parseFloat(appt.price);

    const allowOverlap = req.body.allow_overlap === true || req.body.allow_overlap === 'true';

    // Valida encerramento de expediente da profissional se não for encaixe e se o agendamento não for passado
    if (!isPastAppt && !allowOverlap) {
      const prof = await getOne(
        'SELECT id, name, work_start_time::text AS work_start_time, work_end_time::text AS work_end_time FROM professionals WHERE id = $1',
        [newProfId]
      );
      if (prof) {
        const profEndStr = (prof.work_end_time || '19:30').slice(0, 5);
        const [peh, pem] = profEndStr.split(':').map(Number);
        const profEndMins = peh * 60 + pem;
        const [eh, em] = newEnd.split(':').map(Number);
        const endMins = eh * 60 + em;
        if (endMins > profEndMins) {
          return res.status(400).json({
            error: `O término previsto (${newEnd}) ultrapassa o encerramento do expediente de ${prof.name} (${profEndStr}). Marque "Permitir encaixe" para salvar.`
          });
        }
      }

      if (await hasConflict(newProfId, newDate, newStart, newEnd, appt.id))
        return res.status(409).json({ error: 'Horário conflitante. A profissional já tem um compromisso neste horário.' });
    }

    const targetScope = (update_scope === 'future') ? 'future' : 'single';
    let futureCount = 0;

    await withTransaction(async (client) => {
      await client.query(`
        UPDATE appointments SET
          client_id=$1, professional_id=$2, service_id=$3, date=$4,
          start_time=$5, end_time=$6, price=$7, status=$8,
          payment_method=$9, notes=$10, services_summary=$11
        WHERE id=$12
      `, [
        client_id || appt.client_id,
        newProfId, newSvcId, newDate, newStart, newEnd, newPrice,
        status || appt.status,
        payment_method !== undefined ? payment_method : appt.payment_method,
        notes          !== undefined ? notes          : appt.notes,
        newSummary,
        req.params.id,
      ]);

      if (svcs.length > 0) {
        await client.query('DELETE FROM appointment_services WHERE appointment_id = $1', [req.params.id]);
        for (const s of svcs) {
          const itemPrice = svcs.length === 1 && newPrice !== undefined ? newPrice : s.price;
          await client.query(
            'INSERT INTO appointment_services (appointment_id, service_id, price, duration) VALUES ($1, $2, $3, $4)',
            [req.params.id, s.id, itemPrice, s.duration]
          );
        }
      }

      if (targetScope === 'future' && appt.series_id) {
        // Localiza agendamentos futuros da mesma série
        // Preserva datas anteriores à data do agendamento atual
        const futureRes = await client.query(`
          SELECT id, date::text AS date, start_time::text AS start_time,
                 COALESCE(extra_minutes, 0) AS extra_minutes
          FROM appointments
          WHERE series_id = $1
            AND id != $2
            AND (date > $3::date OR (date = $3::date AND start_time > $4::time))
            AND status != 'cancelled'
          ORDER BY date ASC, start_time ASC
        `, [appt.series_id, req.params.id, appt.date, appt.start_time]);

        const futureAppts = futureRes.rows;
        futureCount = futureAppts.length;

        for (const fut of futureAppts) {
          const futStart = String(fut.start_time).slice(0, 5);
          const futEnd = calcEndTime(futStart, (parseInt(newDuration, 10) || 60) + (parseInt(fut.extra_minutes, 10) || 0));

          await client.query(`
            UPDATE appointments SET
              service_id = $1,
              services_summary = $2,
              price = $3,
              end_time = $4
            WHERE id = $5
          `, [newSvcId, newSummary, newPrice, futEnd, fut.id]);

          if (svcs.length > 0) {
            await client.query('DELETE FROM appointment_services WHERE appointment_id = $1', [fut.id]);
            for (const s of svcs) {
              await client.query(
                'INSERT INTO appointment_services (appointment_id, service_id, price, duration) VALUES ($1, $2, $3, $4)',
                [fut.id, s.id, s.price, s.duration]
              );
            }
          }
        }
      }
    });

    const finalStatus = status || appt.status;
    const existingTx = await getOne(
      `SELECT id FROM transactions WHERE appointment_id=$1 AND type='income'`, [req.params.id]
    );

    // Sincronização financeira: gera ou atualiza receita caso o status final seja completed
    if (finalStatus === 'completed') {
      const updated = await getOne(
        `SELECT *, date::text AS date FROM appointments WHERE id = $1`,
        [req.params.id]
      );
      const cl = await getOne('SELECT name FROM clients WHERE id = $1', [updated.client_id]);
      const sv = updated.service_id ? await getOne('SELECT name FROM services WHERE id = $1', [updated.service_id]) : null;
      const svcTitle = updated.services_summary || sv?.name || 'Serviço';
      const clTitle  = cl?.name || 'Cliente';
      const payMethod = payment_method !== undefined ? payment_method : (updated.payment_method || null);

      if (!existingTx) {
        await query(`
          INSERT INTO transactions
            (type,appointment_id,professional_id,description,category,amount,payment_method,date)
          VALUES ('income',$1,$2,$3,'Serviço',$4,$5,$6)
        `, [req.params.id, updated.professional_id, `${svcTitle} - ${clTitle}`,
            updated.price, payMethod, updated.date]);
      } else {
        await query(`
          UPDATE transactions
          SET description=$1, amount=$2, payment_method=$3, professional_id=$4, date=$5
          WHERE id=$6
        `, [`${svcTitle} - ${clTitle}`, updated.price, payMethod, updated.professional_id, updated.date, existingTx.id]);
      }
    }

    // Remove receita se revertido para cancelado/no_show
    if (existingTx && (finalStatus === 'cancelled' || finalStatus === 'no_show')) {
      await query(`DELETE FROM transactions WHERE appointment_id=$1 AND type='income'`, [req.params.id]);
    }

    // Recalcula confiabilidade da cliente
    const terminalStatuses = ['completed','no_show','cancelled'];
    if (status && terminalStatuses.includes(status) && status !== appt.status) {
      await recalculateClientReliability(client_id || appt.client_id);
    }

    if (targetScope === 'future' && futureCount > 0) {
      return res.json({
        message: `Este e mais ${futureCount} agendamentos futuros foram atualizados com o novo serviço!`,
        updated_count: futureCount + 1,
        future_count: futureCount,
        scope: 'future'
      });
    }

    res.json({
      message: 'Agendamento atualizado com sucesso!',
      updated_count: 1,
      future_count: 0,
      scope: 'single'
    });
  } catch (e) {
    console.error('[appointments PUT /:id]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// POST /api/appointments/:id/extra-time  { minutes, force }
// Adiciona (minutes > 0) ou remove (minutes < 0) tempo extra de um atendimento
// ainda não finalizado — ex.: a cliente pediu algo a mais na hora.
// Só o término (end_time) muda; o preço continua o mesmo.
// Se o novo término encostar no próximo horário, num bloqueio ou passar do
// expediente, responde 409 com os avisos; o painel pergunta e reenvia com force=true.
router.post('/:id/extra-time', authenticateToken, async (req, res) => {
  try {
    const minutes = parseInt(req.body.minutes, 10);
    const force   = req.body.force === true || req.body.force === 'true';
    if (!Number.isInteger(minutes) || minutes === 0 || Math.abs(minutes) > 240)
      return res.status(400).json({ error: 'Informe uma quantidade de minutos válida (até 4 horas).' });

    const appt = await getOne(`
      SELECT id, professional_id, status,
             date::text AS date, start_time::text AS start_time, end_time::text AS end_time,
             COALESCE(extra_minutes, 0) AS extra_minutes
      FROM appointments WHERE id = $1
    `, [req.params.id]);
    if (!appt) return res.status(404).json({ error: 'Agendamento não encontrado' });

    if (['cancelled', 'no_show', 'completed'].includes(appt.status))
      return res.status(400).json({ error: 'Só é possível ajustar o tempo de atendimentos que ainda não foram finalizados.' });

    const toMin  = (t) => { const [h, m] = String(t).slice(0, 5).split(':').map(Number); return h * 60 + m; };
    const toHHMM = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

    const currentExtra = parseInt(appt.extra_minutes, 10) || 0;
    const newExtra     = currentExtra + minutes;
    if (newExtra < 0)
      return res.status(400).json({ error: `Este atendimento só tem ${currentExtra} min de tempo extra para remover.` });

    const startMin  = toMin(appt.start_time);
    const oldEnd    = String(appt.end_time).slice(0, 5);
    const newEndMin = toMin(oldEnd) + minutes;
    if (newEndMin <= startMin)
      return res.status(400).json({ error: 'O término não pode ficar antes do início do atendimento.' });
    if (newEndMin > 23 * 60 + 59)
      return res.status(400).json({ error: 'O atendimento não pode passar da meia-noite.' });
    const newEnd = toHHMM(newEndMin);

    // Avisos só fazem sentido quando o atendimento cresce
    if (minutes > 0 && !force) {
      const warnings = [];

      const nextAppt = await getOne(`
        SELECT a.start_time::text AS start_time, c.name AS client_name
        FROM appointments a JOIN clients c ON c.id = a.client_id
        WHERE a.professional_id = $1 AND a.date = $2 AND a.id <> $3
          AND a.status NOT IN ('cancelled','no_show')
          AND a.start_time >= $4 AND a.start_time < $5
        ORDER BY a.start_time LIMIT 1
      `, [appt.professional_id, appt.date, appt.id, oldEnd, newEnd]);
      if (nextAppt)
        warnings.push(`O próximo atendimento (${nextAppt.client_name}, às ${String(nextAppt.start_time).slice(0, 5)}) vai ficar sobreposto.`);

      const block = await getOne(`
        SELECT start_time::text AS start_time, reason FROM blocked_times
        WHERE professional_id = $1 AND date = $2
          AND start_time < $3 AND end_time > $4
        ORDER BY start_time LIMIT 1
      `, [appt.professional_id, appt.date, newEnd, oldEnd]);
      if (block)
        warnings.push(`Vai invadir um horário bloqueado (${String(block.start_time).slice(0, 5)}${block.reason ? ' – ' + block.reason : ''}).`);

      const prof = await getOne(
        `SELECT name, work_end_time::text AS work_end_time FROM professionals WHERE id = $1`,
        [appt.professional_id]
      );
      const workEnd = String(prof?.work_end_time || '19:30').slice(0, 5);
      if (newEndMin > toMin(workEnd))
        warnings.push(`Vai passar do fim do expediente${prof?.name ? ' de ' + prof.name : ''} (${workEnd}).`);

      if (warnings.length > 0)
        return res.status(409).json({ error: warnings.join(' '), needs_confirmation: true, warnings, new_end_time: newEnd });
    }

    await query(
      'UPDATE appointments SET end_time = $1, extra_minutes = $2 WHERE id = $3',
      [newEnd, newExtra, appt.id]
    );

    res.json({
      message: minutes > 0
        ? `+${minutes} min adicionados. Novo término: ${newEnd}.`
        : `${Math.abs(minutes)} min removidos. Novo término: ${newEnd}.`,
      end_time: newEnd,
      extra_minutes: newExtra,
    });
  } catch (e) {
    console.error('[appointments extra-time]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// DELETE /api/appointments/:id
// Aceita ?tipo_cancelamento=APENAS_ESTE (padrão) ou SERIE_COMPLETA.
//  - APENAS_ESTE:   cancela somente este agendamento.
//  - SERIE_COMPLETA: cancela este E todos os agendamentos posteriores da mesma
//                    série (series_id), a partir da data/hora deste (inclusive).
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const tipo = String(req.query.tipo_cancelamento || 'APENAS_ESTE').toUpperCase();
    const appt = await getOne(
      `SELECT id, professional_id, series_id,
              date::text AS date, start_time::text AS start_time
       FROM appointments WHERE id = $1`,
      [req.params.id]
    );
    if (!appt) return res.status(404).json({ error: 'Agendamento não encontrado' });

    if (tipo === 'SERIE_COMPLETA' && appt.series_id) {
      // Cancela este e todos os futuros da série (mesma série, data/hora >= a deste).
      const result = await withTransaction(async (client) => {
        const rows = (await client.query(
          `SELECT id FROM appointments
           WHERE series_id = $1
             AND (date::text || ' ' || start_time::text) >= ($2 || ' ' || $3)`,
          [appt.series_id, appt.date, appt.start_time]
        )).rows;
        const ids = rows.map(r => r.id);
        if (ids.length) {
          await client.query(
            `DELETE FROM transactions WHERE appointment_id = ANY($1) AND type='income'`, [ids]
          );
          await client.query(
            `UPDATE appointments SET status='cancelled' WHERE id = ANY($1)`, [ids]
          );
        }
        return ids.length;
      });
      return res.json({ message: `${result} agendamento(s) da série cancelado(s).`, cancelled: result });
    }

    // Padrão: cancela apenas este agendamento.
    await query(`DELETE FROM transactions WHERE appointment_id=$1 AND type='income'`, [req.params.id]);
    await query(`UPDATE appointments SET status='cancelled' WHERE id=$1`, [req.params.id]);
    res.json({ message: 'Agendamento cancelado com sucesso', cancelled: 1 });
  } catch (e) {
    console.error('[appointments DELETE]', e.message);
    res.status(500).json({ error: 'Erro interno' });
  }
});

module.exports = router;
