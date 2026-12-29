const db = require('../config/db');

// ─── Helpers ────────────────────────────────────────────────────────────────

const dbRun = (sql, params = []) =>
  new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
const dbAll = (sql, params = []) =>
  new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });

const dbGet = (sql, params = []) =>
  new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });

/**
 * Calculates Estimated 1RM using Brzycki formula with RPE adjustment.
 * Effective reps = actual_reps + (10 - RPE)
 * e1RM = weight / (1.0278 - 0.0278 * effective_reps)
 */
const calculateE1RM = (weight, reps, rpe) => {
  if (!weight || !reps) return null;
  const effectiveReps = reps + (10 - (rpe || 10));
  if (effectiveReps > 36) return null; // Formula breaks down at high reps
  return weight / (1.0278 - 0.0278 * effectiveReps);
};

/**
 * Given a target reps and target RPE, suggests a weight based on a known e1RM.
 * weight = e1RM * (1.0278 - 0.0278 * effective_reps)
 */
const suggestWeight = (e1RM, targetReps, targetRPE) => {
  if (!e1RM || !targetReps) return null;
  const effectiveReps = targetReps + (10 - (targetRPE || 10));
  return e1RM * (1.0278 - 0.0278 * effectiveReps);
};

// ─── Schema upgrades (safe – runs once at startup) ───────────────────────────
db.serialize(() => {
  db.run(`ALTER TABLE workout_sessions ADD COLUMN notes TEXT`, () => {});
  db.run(`ALTER TABLE workout_sessions ADD COLUMN name TEXT`, () => {});
  db.run(`ALTER TABLE workout_session_logs ADD COLUMN notes TEXT`, () => {});
  db.run(`ALTER TABLE workout_session_logs ADD COLUMN rpe REAL`, () => {});
  db.run(
    `ALTER TABLE workout_day_exercises ADD COLUMN exercise_type TEXT DEFAULT 'weighted'`,
    () => {}
  );
  db.run(
    `ALTER TABLE workout_session_logs ADD COLUMN duration_seconds INTEGER`,
    () => {}
  );
  db.run(
    `ALTER TABLE workout_session_logs ADD COLUMN is_pr INTEGER DEFAULT 0`,
    () => {}
  );
});

// Tells the client whether it may edit an exercise, without exposing the owner
const forUser = ({ user_id, ...exercise }, req) => ({
  ...exercise,
  is_mine: user_id === req.session.user.id,
});

// ─── Exercises ───────────────────────────────────────────────────────────────

exports.getAllExercises = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const { search, category, muscle, equipment, level, mechanic, force } =
      req.query;
    let sql = `SELECT * FROM exercises WHERE 1=1`;
    const params = [];
    if (search) {
      sql += ` AND (name LIKE ? OR primary_muscles LIKE ? OR secondary_muscles LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (category) {
      sql += ` AND category = ?`;
      params.push(category);
    }
    if (muscle) {
      sql += ` AND (primary_muscles LIKE ? OR secondary_muscles LIKE ?)`;
      params.push(`%${muscle}%`, `%${muscle}%`);
    }
    if (equipment) {
      sql += ` AND equipment = ?`;
      params.push(equipment);
    }
    if (level) {
      sql += ` AND level = ?`;
      params.push(level);
    }
    if (mechanic) {
      sql += ` AND mechanic = ?`;
      params.push(mechanic);
    }
    if (force) {
      sql += ` AND force = ?`;
      params.push(force);
    }
    sql += ` ORDER BY name ASC`;
    const rows = await dbAll(sql, params);
    res.json(rows.map((row) => forUser(row, req)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getExerciseById = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const rows = await dbAll(`SELECT * FROM exercises WHERE id = ?`, [
      req.params.id,
    ]);
    if (!rows.length)
      return res.status(404).json({ error: 'Exercise not found' });
    const ex = rows[0];
    if (ex.instructions) {
      try {
        ex.instructions = JSON.parse(ex.instructions);
      } catch (_) {}
    }
    res.json(forUser(ex, req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getExerciseFilters = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const [categories, equipment, levels, mechanics, forces] =
      await Promise.all([
        dbAll(
          `SELECT DISTINCT category FROM exercises WHERE category IS NOT NULL ORDER BY category`
        ),
        dbAll(
          `SELECT DISTINCT equipment FROM exercises WHERE equipment IS NOT NULL ORDER BY equipment`
        ),
        dbAll(
          `SELECT DISTINCT level FROM exercises WHERE level IS NOT NULL ORDER BY level`
        ),
        dbAll(
          `SELECT DISTINCT mechanic FROM exercises WHERE mechanic IS NOT NULL ORDER BY mechanic`
        ),
        dbAll(
          `SELECT DISTINCT force FROM exercises WHERE force IS NOT NULL ORDER BY force`
        ),
      ]);
    // Collect all unique muscle names from primary + secondary
    const muscleRows = await dbAll(
      `SELECT primary_muscles, secondary_muscles FROM exercises`
    );
    const muscleSet = new Set();
    muscleSet.clear();
    muscleRows.forEach((r) => {
      (r.primary_muscles || '').split(',').forEach((m) => {
        const t = m.trim();
        if (t) muscleSet.add(t);
      });
      (r.secondary_muscles || '').split(',').forEach((m) => {
        const t = m.trim();
        if (t) muscleSet.add(t);
      });
    });
    res.json({
      categories: categories.map((r) => r.category),
      equipment: equipment.map((r) => r.equipment),
      levels: levels.map((r) => r.level),
      mechanics: mechanics.map((r) => r.mechanic),
      forces: forces.map((r) => r.force),
      muscles: Array.from(muscleSet).sort(),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// ─── Custom exercise creation ───────────────────────────────────────────────

const slugify = (name) =>
  name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

const toCsv = (val) => {
  if (Array.isArray(val))
    return val
      .map((v) => v.trim())
      .filter(Boolean)
      .join(', ');
  if (typeof val === 'string') return val.trim();
  return '';
};

exports.createExercise = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const {
      name,
      category,
      equipment,
      primary_muscles,
      secondary_muscles,
      force,
      level,
      mechanic,
      instructions,
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Exercise name is required' });
    }

    let id = `custom-${slugify(name)}`;
    if (!id || id === 'custom-') {
      return res
        .status(400)
        .json({ error: 'Could not generate a valid id from that name' });
    }
    // Avoid clobbering an existing exercise (custom or seeded) with the same slug.
    let candidate = id;
    let suffix = 2;
    while (await dbGet(`SELECT id FROM exercises WHERE id = ?`, [candidate])) {
      candidate = `${id}-${suffix}`;
      suffix += 1;
    }
    id = candidate;

    const instructionsJson = Array.isArray(instructions)
      ? JSON.stringify(instructions.filter((s) => s && s.trim()))
      : instructions && instructions.trim()
        ? JSON.stringify([instructions.trim()])
        : null;

    await dbRun(
      `INSERT INTO exercises
        (id, name, category, equipment, primary_muscles, secondary_muscles, force, level, mechanic, instructions, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name.trim(),
        category || null,
        equipment || null,
        toCsv(primary_muscles) || null,
        toCsv(secondary_muscles) || null,
        force || null,
        level || null,
        mechanic || null,
        instructionsJson,
        req.session.user.id,
      ]
    );

    const created = await dbGet(`SELECT * FROM exercises WHERE id = ?`, [id]);
    res.status(201).json(forUser(created, req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.updateExercise = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const existing = await dbGet(`SELECT * FROM exercises WHERE id = ?`, [
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ error: 'Exercise not found' });
    if (existing.user_id !== req.session.user.id) {
      return res
        .status(403)
        .json({ error: 'You can only change exercises you created' });
    }

    const {
      name,
      category,
      equipment,
      primary_muscles,
      secondary_muscles,
      force,
      level,
      mechanic,
      instructions,
    } = req.body;

    const instructionsJson =
      instructions === undefined
        ? existing.instructions
        : Array.isArray(instructions)
          ? JSON.stringify(instructions.filter((s) => s && s.trim()))
          : instructions && instructions.trim()
            ? JSON.stringify([instructions.trim()])
            : null;

    await dbRun(
      `UPDATE exercises SET
        name = ?, category = ?, equipment = ?, primary_muscles = ?,
        secondary_muscles = ?, force = ?, level = ?, mechanic = ?, instructions = ?
       WHERE id = ?`,
      [
        name?.trim() || existing.name,
        category ?? existing.category,
        equipment ?? existing.equipment,
        primary_muscles !== undefined
          ? toCsv(primary_muscles)
          : existing.primary_muscles,
        secondary_muscles !== undefined
          ? toCsv(secondary_muscles)
          : existing.secondary_muscles,
        force ?? existing.force,
        level ?? existing.level,
        mechanic ?? existing.mechanic,
        instructionsJson,
        req.params.id,
      ]
    );

    const updated = await dbGet(`SELECT * FROM exercises WHERE id = ?`, [
      req.params.id,
    ]);
    res.json(forUser(updated, req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.deleteExercise = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const { id } = req.params;
    const existing = await dbGet(`SELECT user_id FROM exercises WHERE id = ?`, [
      id,
    ]);
    if (!existing) return res.status(404).json({ error: 'Exercise not found' });
    if (existing.user_id !== req.session.user.id) {
      return res
        .status(403)
        .json({ error: 'You can only change exercises you created' });
    }
    const [inPlans] = await dbAll(
      `SELECT COUNT(*) as cnt FROM workout_day_exercises WHERE exercise_id = ?`,
      [id]
    );
    const [inLogs] = await dbAll(
      `SELECT COUNT(*) as cnt FROM workout_session_logs WHERE exercise_id = ?`,
      [id]
    );
    if ((inPlans?.cnt || 0) > 0 || (inLogs?.cnt || 0) > 0) {
      return res.status(400).json({
        error:
          'This exercise is used in a workout plan or logged session, so it can\u2019t be deleted.',
      });
    }
    await dbRun(`DELETE FROM exercises WHERE id = ?`, [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// ─── Plans ────────────────────────────────────────────────────────────────────

// Logged workouts outlive their plan day, under the name the day had
const detachSessions = (tx, where, param) =>
  tx.run(
    `UPDATE workout_sessions
     SET name = COALESCE(name, (SELECT d.name FROM workout_days d WHERE d.id = day_id)),
         day_id = NULL
     WHERE ${where}`,
    [param]
  );

exports.getPlans = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const rows = await dbAll(
      `
      SELECT
        wp.id as plan_id, wp.name as plan_name, wp.description,
        wd.id as day_id, wd.name as day_name, wd.day_order, wd.scheduled_days,
        wde.id as wde_id, wde.exercise_id, wde.default_sets,
        wde.default_reps, wde.default_weight, wde.exercise_order,
        wde.exercise_type, wde.target_rpe, wde.reps_min, wde.reps_max,
        wde.notes as exercise_notes, wde.rest_seconds, wde.tempo,
        e.name as exercise_name, e.primary_muscles, e.category
      FROM workout_plans wp
      LEFT JOIN workout_days wd ON wp.id = wd.plan_id
      LEFT JOIN workout_day_exercises wde ON wd.id = wde.day_id
      LEFT JOIN exercises e ON wde.exercise_id = e.id
      WHERE wp.user_id = ?
      ORDER BY wp.id, wd.day_order, wde.exercise_order
    `,
      [req.session.user.id]
    );

    const plansMap = {};
    rows.forEach((row) => {
      if (!plansMap[row.plan_id]) {
        plansMap[row.plan_id] = {
          id: row.plan_id,
          name: row.plan_name,
          description: row.description,
          days: [],
        };
      }
      if (row.day_id) {
        let day = plansMap[row.plan_id].days.find((d) => d.id === row.day_id);
        if (!day) {
          day = {
            id: row.day_id,
            name: row.day_name,
            day_order: row.day_order,
            scheduled_days: row.scheduled_days
              ? row.scheduled_days.split(',')
              : [],
            exercises: [],
          };
          plansMap[row.plan_id].days.push(day);
        }
        if (row.wde_id) {
          day.exercises.push({
            id: row.wde_id,
            exercise_id: row.exercise_id,
            name: row.exercise_name,
            primary_muscles: row.primary_muscles,
            category: row.category,
            sets: row.default_sets,
            reps: row.default_reps,
            weight: row.default_weight,
            exercise_type: row.exercise_type || 'weighted',
            target_rpe: row.target_rpe,
            reps_min: row.reps_min,
            reps_max: row.reps_max,
            notes: row.exercise_notes,
            rest_seconds: row.rest_seconds,
            tempo: row.tempo,
            order: row.exercise_order,
          });
        }
      }
    });

    res.json(Object.values(plansMap));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.createPlan = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const { name, description, days } = req.body;
  if (!name) return res.status(400).json({ error: 'Plan name is required' });

  try {
    const planId = await db.transaction(async (tx) => {
      const { lastID: planId } = await tx.run(
        `INSERT INTO workout_plans (user_id, name, description) VALUES (?, ?, ?)`,
        [req.session.user.id, name, description]
      );

      if (days && days.length > 0) {
        for (let dayIndex = 0; dayIndex < days.length; dayIndex++) {
          const day = days[dayIndex];
          const scheduledStr = Array.isArray(day.scheduled_days)
            ? day.scheduled_days.join(',')
            : '';
          const { lastID: dayId } = await tx.run(
            `INSERT INTO workout_days (plan_id, name, day_order, scheduled_days) VALUES (?, ?, ?, ?)`,
            [planId, day.name, dayIndex, scheduledStr]
          );
          if (day.exercises && day.exercises.length > 0) {
            for (let exIdx = 0; exIdx < day.exercises.length; exIdx++) {
              const ex = day.exercises[exIdx];
              await tx.run(
                `INSERT INTO workout_day_exercises
                (day_id, exercise_id, default_sets, default_reps, default_weight, exercise_order, exercise_type, target_rpe, reps_min, reps_max, notes, rest_seconds, tempo)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  dayId,
                  ex.exercise_id,
                  ex.sets || null,
                  ex.reps || null,
                  ex.weight || 0,
                  exIdx,
                  ex.exercise_type || 'weighted',
                  ex.target_rpe || null,
                  ex.reps_min || null,
                  ex.reps_max || null,
                  ex.notes || null,
                  ex.rest_seconds || null,
                  ex.tempo || null,
                ]
              );
            }
          }
        }
      }

      return planId;
    });
    res.json({ id: planId, message: 'Workout plan created successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.updatePlan = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const { id } = req.params;
  const { name, description, days } = req.body;

  try {
    await db.transaction(async (tx) => {
      // Verify ownership
      const plan = await tx.all(
        'SELECT id FROM workout_plans WHERE id = ? AND user_id = ?',
        [id, req.session.user.id]
      );
      if (!plan.length) {
        throw new Error('Plan not found or not authorized');
      }

      // Update plan info
      await tx.run(
        'UPDATE workout_plans SET name = ?, description = ? WHERE id = ?',
        [name, description, id]
      );

      // Get existing days to manage them surgically
      const existingDays = await tx.all(
        'SELECT id FROM workout_days WHERE plan_id = ?',
        [id]
      );
      const existingDayIds = existingDays.map((d) => d.id);
      const processedDayIds = [];

      if (days && days.length > 0) {
        for (let dayIndex = 0; dayIndex < days.length; dayIndex++) {
          const day = days[dayIndex];
          const scheduledStr = Array.isArray(day.scheduled_days)
            ? day.scheduled_days.join(',')
            : '';

          let currentDayId;

          if (day.id && existingDayIds.includes(day.id)) {
            // Update existing day
            await tx.run(
              'UPDATE workout_days SET name = ?, day_order = ?, scheduled_days = ? WHERE id = ?',
              [day.name, dayIndex, scheduledStr, day.id]
            );
            currentDayId = day.id;
            processedDayIds.push(currentDayId);
          } else {
            // Insert new day
            const { lastID } = await tx.run(
              `INSERT INTO workout_days (plan_id, name, day_order, scheduled_days) VALUES (?, ?, ?, ?)`,
              [id, day.name, dayIndex, scheduledStr]
            );
            currentDayId = lastID;
          }

          // Surgical update for exercises within the day: delete and re-insert (safe as nothing links to wde_id)
          await tx.run('DELETE FROM workout_day_exercises WHERE day_id = ?', [
            currentDayId,
          ]);
          if (day.exercises && day.exercises.length > 0) {
            for (let exIdx = 0; exIdx < day.exercises.length; exIdx++) {
              const ex = day.exercises[exIdx];
              await tx.run(
                `INSERT INTO workout_day_exercises
                (day_id, exercise_id, default_sets, default_reps, default_weight, exercise_order, exercise_type, target_rpe, reps_min, reps_max, notes, rest_seconds, tempo)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  currentDayId,
                  ex.exercise_id,
                  ex.sets || null,
                  ex.reps || null,
                  ex.weight || 0,
                  exIdx,
                  ex.exercise_type || 'weighted',
                  ex.target_rpe || null,
                  ex.reps_min || null,
                  ex.reps_max || null,
                  ex.notes || null,
                  ex.rest_seconds || null,
                  ex.tempo || null,
                ]
              );
            }
          }
        }
      }

      // Delete days that were removed from the plan
      const daysToDelete = existingDayIds.filter(
        (oldId) => !processedDayIds.includes(oldId)
      );
      for (const deleteId of daysToDelete) {
        await detachSessions(tx, 'day_id = ?', deleteId);
        await tx.run('DELETE FROM workout_days WHERE id = ?', [deleteId]);
      }
    });
    res.json({ message: 'Plan updated successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.updateDayExercises = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const { day_id } = req.params;
  const { exercises } = req.body;

  try {
    await db.transaction(async (tx) => {
      // Verify ownership via plan
      const day = await tx.all(
        `SELECT wd.id FROM workout_days wd
       JOIN workout_plans wp ON wd.plan_id = wp.id
       WHERE wd.id = ? AND wp.user_id = ?`,
        [day_id, req.session.user.id]
      );
      if (!day.length) {
        throw new Error('Day not found or not authorized');
      }

      // Delete existing exercises for this day
      await tx.run('DELETE FROM workout_day_exercises WHERE day_id = ?', [
        day_id,
      ]);

      // Insert new exercises
      if (exercises && exercises.length > 0) {
        for (let exIdx = 0; exIdx < exercises.length; exIdx++) {
          const ex = exercises[exIdx];
          await tx.run(
            `INSERT INTO workout_day_exercises
        (day_id, exercise_id, default_sets, default_reps, default_weight, exercise_order, exercise_type, target_rpe, reps_min, reps_max, notes, rest_seconds, tempo)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              day_id,
              ex.exercise_id,
              ex.sets || null,
              ex.reps || null,
              ex.weight || 0,
              exIdx,
              ex.exercise_type || 'weighted',
              ex.target_rpe || null,
              ex.reps_min || null,
              ex.reps_max || null,
              ex.notes || null,
              ex.rest_seconds || null,
              ex.tempo || null,
            ]
          );
        }
      }
    });
    res.json({ message: 'Day exercises updated successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.deletePlan = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const { id } = req.params;
    const userId = req.session.user.id;
    await db.transaction(async (tx) => {
      const plan = await tx.get(
        `SELECT id FROM workout_plans WHERE id = ? AND user_id = ?`,
        [id, userId]
      );
      if (!plan) return;
      await detachSessions(
        tx,
        'day_id IN (SELECT id FROM workout_days WHERE plan_id = ?)',
        id
      );
      await tx.run(`DELETE FROM workout_plans WHERE id = ?`, [id]);
    });
    res.json({ message: 'Plan deleted' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getLastTrainedMuscles = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const rows = await dbAll(
      `
      SELECT e.primary_muscles, e.secondary_muscles, ws.date
      FROM workout_sessions ws
      JOIN workout_session_logs wsl ON ws.id = wsl.session_id
      JOIN exercises e ON wsl.exercise_id = e.id
      WHERE ws.user_id = ?
      ORDER BY ws.date DESC
    `,
      [req.session.user.id]
    );

    const muscleLastDate = {};
    rows.forEach((row) => {
      const muscles = [
        ...(row.primary_muscles || '').split(','),
        ...(row.secondary_muscles || '').split(','),
      ]
        .map((m) => m.trim().toLowerCase())
        .filter(Boolean);

      muscles.forEach((m) => {
        if (!muscleLastDate[m] || row.date > muscleLastDate[m]) {
          muscleLastDate[m] = row.date;
        }
      });
    });

    res.json(muscleLastDate);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// ─── Sessions ────────────────────────────────────────────────────────────────

/** Marks each set that beat all earlier ones of its exercise, in date order. */
const updateRecords = async (tx, userId, exerciseIds) => {
  for (const exerciseId of new Set(exerciseIds)) {
    const sets = await tx.all(
      `SELECT wsl.id, wsl.weight, wsl.is_pr
       FROM workout_session_logs wsl
       JOIN workout_sessions ws ON wsl.session_id = ws.id
       WHERE wsl.exercise_id = ? AND ws.user_id = ?
       ORDER BY ws.date, ws.id, wsl.set_number`,
      [exerciseId, userId]
    );
    let best = 0;
    for (const set of sets) {
      const isPR = set.weight > best ? 1 : 0;
      if (isPR) best = set.weight;
      if (isPR !== set.is_pr) {
        await tx.run('UPDATE workout_session_logs SET is_pr = ? WHERE id = ?', [
          isPR,
          set.id,
        ]);
      }
    }
  }
};

const saveLogs = async (tx, userId, sessionId, logs) => {
  for (const log of logs) {
    await tx.run(
      `INSERT INTO workout_session_logs
        (session_id, exercise_id, set_number, weight, reps, rpe, notes, duration_seconds, tempo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        log.exercise_id,
        log.set_number,
        log.weight ?? null,
        log.reps ?? null,
        log.rpe ?? null,
        log.notes ?? null,
        log.duration_seconds ?? null,
        log.tempo ?? null,
      ]
    );
  }
  await updateRecords(
    tx,
    userId,
    logs.map((log) => log.exercise_id)
  );
};
exports.saveLogs = saveLogs;

exports.saveSession = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const { day_id, date, name, notes, logs } = req.body;
  if (!date) return res.status(400).json({ error: 'date is required' });

  try {
    const sessionId = await db.transaction(async (tx) => {
      const { lastID: sessionId } = await tx.run(
        `INSERT INTO workout_sessions (user_id, day_id, date, name, notes) VALUES (?, ?, ?, ?, ?)`,
        [req.session.user.id, day_id || null, date, name || null, notes || null]
      );

      await saveLogs(tx, req.session.user.id, sessionId, logs || []);

      return sessionId;
    });
    res.json({ id: sessionId, message: 'Workout session saved successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.updateSession = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const userId = req.session.user.id;
  const { id } = req.params;
  const { date, name, notes, logs } = req.body;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
    return res.status(400).json({ error: 'date must be like 2026-12-31' });
  }
  // Without this check, a request that forgot the sets would delete them all
  if (!Array.isArray(logs)) {
    return res.status(400).json({ error: 'logs are required' });
  }

  try {
    const found = await db.transaction(async (tx) => {
      const { changes } = await tx.run(
        'UPDATE workout_sessions SET date = ?, name = ?, notes = ? WHERE id = ? AND user_id = ?',
        [date, name || null, notes || null, id, userId]
      );
      if (!changes) return false;

      const old = await tx.all(
        'SELECT DISTINCT exercise_id FROM workout_session_logs WHERE session_id = ?',
        [id]
      );
      await tx.run('DELETE FROM workout_session_logs WHERE session_id = ?', [
        id,
      ]);
      await saveLogs(tx, userId, id, logs);
      await updateRecords(
        tx,
        userId,
        old.map((log) => log.exercise_id)
      );
      return true;
    });
    if (!found) return res.status(404).json({ error: 'Workout not found' });
    res.json({ message: 'Workout updated' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getSessionHistory = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const { limit = 50 } = req.query;
    const rows = await dbAll(
      `
      SELECT
        ws.id as session_id, ws.date, ws.name as session_custom_name, ws.notes as session_notes,
        COALESCE(wd.name, ws.name, CASE WHEN ws.day_id IS NULL THEN 'Ad-hoc' ELSE 'Deleted Day' END) as day_name,
        CASE 
          WHEN ws.day_id IS NULL THEN NULL 
          ELSE COALESCE(wp.name, 'Deleted Plan') 
        END as plan_name,
        wsl.id as log_id, wsl.exercise_id, wsl.set_number,
        wsl.weight, wsl.reps, wsl.rpe, wsl.notes as log_notes,
        wsl.duration_seconds, wsl.is_pr, wsl.tempo,
        e.name as exercise_name, e.primary_muscles, e.secondary_muscles
      FROM workout_sessions ws
      LEFT JOIN workout_days wd ON ws.day_id = wd.id
      LEFT JOIN workout_plans wp ON wd.plan_id = wp.id
      LEFT JOIN workout_session_logs wsl ON ws.id = wsl.session_id
      LEFT JOIN exercises e ON wsl.exercise_id = e.id
      WHERE ws.user_id = ?
      ORDER BY ws.date DESC, ws.id DESC, wsl.exercise_id, wsl.set_number
    `,
      [req.session.user.id]
    );

    const sessions = [];
    const sessionsMap = {};
    rows.forEach((row) => {
      if (!sessionsMap[row.session_id]) {
        const session = {
          id: row.session_id,
          date: row.date,
          session_custom_name: row.session_custom_name,
          notes: row.session_notes,
          day_name: row.day_name,
          plan_name: row.plan_name,
          logs: [],
        };
        sessionsMap[row.session_id] = session;
        sessions.push(session);
      }
      if (row.log_id) {
        sessionsMap[row.session_id].logs.push({
          id: row.log_id,
          exercise_id: row.exercise_id,
          exercise_name: row.exercise_name,
          primary_muscles: row.primary_muscles,
          secondary_muscles: row.secondary_muscles,
          set_number: row.set_number,
          weight: row.weight,
          reps: row.reps,
          rpe: row.rpe,
          notes: row.log_notes,
          duration_seconds: row.duration_seconds,
          is_pr: row.is_pr,
          tempo: row.tempo,
        });
      }
    });

    res.json(sessions.slice(0, parseInt(limit)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getLastSessionForDay = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const { day_id } = req.params;
    let sessions = await dbAll(
      `SELECT id, date, name, notes FROM workout_sessions WHERE day_id = ? AND user_id = ? ORDER BY date DESC LIMIT 1`,
      [day_id, req.session.user.id]
    );

    // If not found by exact day_id (e.g. plan was updated and days re-inserted), try matching by name
    if (!sessions.length) {
      const day = await dbAll(`SELECT name FROM workout_days WHERE id = ?`, [
        day_id,
      ]);
      if (day.length) {
        sessions = await dbAll(
          `SELECT ws.id, ws.date, ws.name, ws.notes
           FROM workout_sessions ws
           JOIN workout_days wd ON ws.day_id = wd.id
           WHERE wd.name = ? AND ws.user_id = ?
           ORDER BY ws.date DESC LIMIT 1`,
          [day[0].name, req.session.user.id]
        );
      }
    }

    if (!sessions.length) return res.json(null);
    const logs = await dbAll(
      `
      SELECT wsl.*, e.name as exercise_name
      FROM workout_session_logs wsl
      JOIN exercises e ON wsl.exercise_id = e.id
      WHERE wsl.session_id = ?
      ORDER BY wsl.exercise_id, wsl.set_number
    `,
      [sessions[0].id]
    );
    res.json({ ...sessions[0], logs });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getLastPerformance = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const { exercise_ids } = req.query;
    if (!exercise_ids) {
      return res.status(400).json({ error: 'exercise_ids required' });
    }
    const ids = exercise_ids.split(',');

    // For each exercise, find the most recent session's logs
    const results = {};

    for (const id of ids) {
      const logs = await dbAll(
        `SELECT weight, reps, rpe, notes
         FROM workout_session_logs
         WHERE exercise_id = ?
         AND session_id = (
           SELECT ws.id
           FROM workout_sessions ws
           JOIN workout_session_logs wsl ON ws.id = wsl.session_id
           WHERE wsl.exercise_id = ? AND ws.user_id = ?
           ORDER BY ws.date DESC, ws.id DESC LIMIT 1
         )
         ORDER BY set_number ASC`,
        [id, id, req.session.user.id]
      );
      if (logs.length > 0) {
        results[id] = logs;
      }
    }

    res.json(results);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getExerciseProgress = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const rows = await dbAll(
      `
      SELECT
        ws.date,
        MAX(wsl.weight) as max_weight,
        MAX(wsl.reps) as max_reps,
        SUM(COALESCE(wsl.weight,0) * COALESCE(wsl.reps,0)) as total_volume,
        COUNT(*) as total_sets,
        MAX(wsl.is_pr) as had_pr
      FROM workout_session_logs wsl
      JOIN workout_sessions ws ON wsl.session_id = ws.id
      WHERE wsl.exercise_id = ? AND ws.user_id = ?
      GROUP BY ws.id, ws.date
      ORDER BY ws.date ASC
    `,
      [req.params.exercise_id, req.session.user.id]
    );
    res.json(rows);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getExerciseSuggestion = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const { exercise_id } = req.params;
    const { target_reps, target_rpe } = req.query;

    if (!exercise_id)
      return res.status(400).json({ error: 'exercise_id is required' });

    // Get the most recent session for this exercise for this user
    const logs = await dbAll(
      `
      SELECT weight, reps, rpe
      FROM workout_session_logs
      WHERE exercise_id = ?
      AND session_id = (
        SELECT ws.id
        FROM workout_sessions ws
        JOIN workout_session_logs wsl ON ws.id = wsl.session_id
        WHERE wsl.exercise_id = ? AND ws.user_id = ?
        ORDER BY ws.date DESC, ws.id DESC LIMIT 1
      )
      ORDER BY set_number ASC
    `,
      [exercise_id, exercise_id, req.session.user.id]
    );

    if (!logs.length) {
      return res.json({
        suggestion: null,
        message: 'No previous data found for this exercise',
      });
    }

    // Calculate e1RM for each set and find the max
    let maxE1RM = 0;
    logs.forEach((log) => {
      const e1RM = calculateE1RM(log.weight, log.reps, log.rpe);
      if (e1RM && e1RM > maxE1RM) maxE1RM = e1RM;
    });

    if (maxE1RM === 0) {
      return res.json({
        suggestion: null,
        message: 'Could not calculate e1RM from previous data',
      });
    }

    const tReps = parseInt(target_reps) || 8;
    const tRPE = parseFloat(target_rpe) || 8;

    const suggestedWeightValue = suggestWeight(maxE1RM, tReps, tRPE);

    res.json({
      exercise_id,
      max_e1rm: maxE1RM,
      suggested_weight: suggestedWeightValue
        ? Math.round(suggestedWeightValue * 4) / 4
        : null, // Round to nearest 0.25
      target_reps: tReps,
      target_rpe: tRPE,
      last_session_logs: logs,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getStats = async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  try {
    const [{ count: totalSessions }] = await dbAll(
      `SELECT COUNT(*) as count FROM workout_sessions WHERE user_id = ?`,
      [req.session.user.id]
    );
    const [{ count: totalSets }] = await dbAll(
      `SELECT COUNT(*) as count
       FROM workout_session_logs wsl
       JOIN workout_sessions ws ON wsl.session_id = ws.id
       WHERE ws.user_id = ?`,
      [req.session.user.id]
    );
    const [{ count: totalPRs }] = await dbAll(
      `SELECT COUNT(*) as count
       FROM workout_session_logs wsl
       JOIN workout_sessions ws ON wsl.session_id = ws.id
       WHERE ws.user_id = ? AND wsl.is_pr = 1`,
      [req.session.user.id]
    );
    const recentPRs = await dbAll(
      `
      SELECT wsl.exercise_id, e.name, wsl.weight, wsl.reps, ws.date
      FROM workout_session_logs wsl
      JOIN exercises e ON wsl.exercise_id = e.id
      JOIN workout_sessions ws ON wsl.session_id = ws.id
      WHERE ws.user_id = ? AND wsl.is_pr = 1
      ORDER BY ws.date DESC LIMIT 5
    `,
      [req.session.user.id]
    );
    const muscleVolume = await dbAll(
      `
      SELECT e.primary_muscles as muscle, SUM(COALESCE(wsl.weight,0) * COALESCE(wsl.reps,0)) as volume
      FROM workout_session_logs wsl
      JOIN exercises e ON wsl.exercise_id = e.id
      JOIN workout_sessions ws ON wsl.session_id = ws.id
      WHERE ws.user_id = ?
      GROUP BY e.primary_muscles
      ORDER BY volume DESC LIMIT 10
    `,
      [req.session.user.id]
    );
    res.json({ totalSessions, totalSets, totalPRs, recentPRs, muscleVolume });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};
