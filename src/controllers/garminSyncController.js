const db = require('../config/db');
const {
  createClient,
  tokenProblem,
  getExerciseCatalogue,
} = require('../utils/garminClient');
const { open } = require('../utils/secretBox');
const { readSets } = require('../utils/garminFit');
const { saveLogs } = require('./workoutController');

const DAY_MS = 24 * 3600 * 1000;
const PAGE = 100;

// Garmin uses negative numbers for "not measured"
const num = (v) => (typeof v === 'number' && v >= 0 ? v : null);
const minutes = (seconds) =>
  num(seconds) === null ? null : Math.round(seconds / 60);
const addDays = (date, n) =>
  new Date(Date.parse(date) + n * DAY_MS).toISOString().slice(0, 10);
// "Local" times are local clock time written as if it was UTC
const clock = (ms) => (ms ? new Date(ms).toISOString().slice(11, 16) : null);

const todayIn = (timeZone) => {
  try {
    return new Date().toLocaleDateString('en-CA', { timeZone });
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
};

const upsert = (table, userId, date, values) => {
  const cols = Object.keys(values);
  return db.run(
    `INSERT INTO ${table} (user_id, date, ${cols.join(', ')})
     VALUES (?, ?, ${cols.map(() => '?').join(', ')})
     ON CONFLICT(user_id, date) DO UPDATE SET
     ${cols.map((c) => `${c} = COALESCE(excluded.${c}, ${table}.${c})`).join(', ')}`,
    [userId, date, ...Object.values(values)]
  );
};

// ─── Daily health data ───────────────────────────────────────────────────────

const syncSummaries = async (garmin, userId, from, to) => {
  const { data } = await garmin.get('/usersummary-service/v2/dailysummaries', {
    params: { startDate: from, endDate: to },
  });
  for (const d of data) {
    const steps = num(d.movement?.steps?.value);
    const goal = num(d.movement?.steps?.goal);
    const active = d.intensityMinutes;
    await upsert('activity', userId, d.calendarDate, {
      steps,
      active_minutes: active
        ? (num(active.moderate) || 0) + (num(active.vigorous) || 0)
        : null,
      // Garmin has no movement score: use the share of the daily step goal
      movement_index:
        steps !== null && goal
          ? Math.min(100, Math.round((100 * steps) / goal))
          : null,
      calories: num(d.calories?.burnedTotal),
      floors: num(d.movement?.floorsAscended?.value),
      stress: num(d.stress?.avgLevel),
      body_battery_low: num(d.bodyBattery?.minValue),
    });
  }
  return data;
};

const syncSleep = async (garmin, userId, from, to, summaries) => {
  const [nights, hrv] = await Promise.all([
    garmin.get('/sleep-service/sleep/dailySleepSummariesByDate', {
      params: { startDate: from, endDate: to },
    }),
    garmin.get(`/hrv-service/hrv/daily/${from}/${to}`),
  ]);
  const hrvByDate = new Map(
    (hrv?.hrvSummaries || []).map((h) => [h.calendarDate, h.lastNightAvg])
  );
  const summaryByDate = new Map(summaries.map((d) => [d.calendarDate, d]));

  for (const n of nights) {
    if (!n.calendarDate || !n.sleepTimeSeconds) continue;
    const day = summaryByDate.get(n.calendarDate);
    const restorative = (n.deepSleepSeconds || 0) + (n.remSleepSeconds || 0);
    await upsert('sleep', userId, n.calendarDate, {
      bedtime: clock(n.sleepStartTimestampLocal),
      wake_time: clock(n.sleepEndTimestampLocal),
      rhr: num(day?.heartRate?.restingValue),
      hrv: num(hrvByDate.get(n.calendarDate)),
      sleep_score: num(n.sleepScores?.overall?.value),
      // Highest Body Battery of the day: Garmin's 0-100 measure of recovery
      recovery_index: num(day?.bodyBattery?.maxValue),
      deep_sleep_minutes: minutes(n.deepSleepSeconds),
      rem_sleep_minutes: minutes(n.remSleepSeconds),
      light_minutes: minutes(n.lightSleepSeconds),
      awake_minutes: minutes(n.awakeSleepSeconds),
      restorative_sleep_percentage: Math.round(
        (100 * restorative) / n.sleepTimeSeconds
      ),
      spo2: num(n.averageSpO2Value),
      respiration: num(n.averageRespirationValue),
    });
  }
};

const syncBody = async (garmin, userId, from, to) => {
  const [weights, vo2] = await Promise.all([
    garmin.get(`/weight-service/weight/range/${from}/${to}`),
    garmin.get(`/metrics-service/metrics/maxmet/daily/${from}/${to}`),
  ]);
  for (const d of weights?.dailyWeightSummaries || []) {
    const w = d.latestWeight;
    if (!num(w?.weight)) continue;
    await upsert('measurements', userId, d.summaryDate, {
      // The spec says kilograms, but Garmin is known to answer in grams
      bodyweight:
        Math.round((w.weight > 500 ? w.weight / 1000 : w.weight) * 10) / 10,
      body_fat: num(w.bodyFat),
    });
  }
  for (const { generic } of vo2 || []) {
    const value = num(generic?.vo2MaxPreciseValue) ?? num(generic?.vo2MaxValue);
    if (!value || !generic.calendarDate) continue;
    await upsert('measurements', userId, generic.calendarDate, {
      vo2_max: value,
    });
  }
};

// ─── Exercises ───────────────────────────────────────────────────────────────

const FILLER = new Set(['medium', 'grip', 'with', 'the', 'a', 'on', 'of']);
/** The words of an exercise name without order, plurals and filler. */
const nameKey = (name) =>
  [
    ...new Set(
      name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w && !FILLER.has(w))
        .map((w) => w.replace(/([^s])s$/, '$1'))
    ),
  ].sort();

const MUSCLES = {
  ABS: 'abdominals',
  OBLIQUES: 'abdominals',
  QUADS: 'quadriceps',
  LOWER_BACK: 'lower back',
  HIPS: 'glutes',
};
const muscles = (list = []) =>
  [...new Set(list.map((m) => MUSCLES[m] || m.toLowerCase()))].join(', ') ||
  null;

const isImported = (e) => e.id.startsWith('garmin-');

/**
 * Finds the app's exercise for a Garmin exercise: the same name first, then the
 * only planned exercise whose name contains it. Undefined when there is none.
 */
const findExercise = (name, planned, all) => {
  const key = nameKey(name);
  const same = (e) => nameKey(e.name || '').join(' ') === key.join(' ');
  const contains = planned.filter((e) => {
    const other = nameKey(e.name);
    return key.length > 0 && key.every((w) => other.includes(w));
  });
  return (
    planned.find(same) ||
    all.find((e) => !isImported(e) && same(e)) ||
    (contains.length === 1 ? contains[0] : undefined) ||
    all.find(same)
  );
};

const createExercise = async (userId, set, getCatalogue) => {
  const constant = (s) =>
    s
      .toUpperCase()
      .replace(/ /g, '_')
      .replace(/^(?=\d)/, '_');
  const catalogue = await getCatalogue();
  const info =
    set.category &&
    catalogue[constant(set.category)]?.exercises?.[constant(set.name)];
  const slug = set.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-');
  const exercise = { id: `garmin-${slug}`, name: set.name };
  await db.run(
    `INSERT INTO exercises (id, name, category, primary_muscles, secondary_muscles, user_id)
     VALUES (?, ?, 'strength', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    [
      exercise.id,
      exercise.name,
      muscles(info?.primaryMuscles),
      muscles(info?.secondaryMuscles),
      userId,
    ]
  );
  return exercise;
};

// ─── Workouts ────────────────────────────────────────────────────────────────

const describe = (a) => {
  const effect = num(a.aerobicTrainingEffect);
  return [
    `Garmin ${(a.activityType?.typeKey || 'activity').replace(/_/g, ' ')}`,
    a.distance > 0 && `${(a.distance / 1000).toFixed(2)} km`,
    a.duration > 0 && `${Math.round(a.duration / 60)} min`,
    a.calories > 0 && `${Math.round(a.calories)} kcal`,
    a.averageHR > 0 &&
      `HR avg ${Math.round(a.averageHR)}, max ${Math.round(a.maxHR)}`,
    a.activityTrainingLoad > 0 && `load ${Math.round(a.activityTrainingLoad)}`,
    effect && `aerobic effect ${effect.toFixed(1)}`,
  ]
    .filter(Boolean)
    .join(' · ');
};

/** The plan day that has at least half of the exercises that were done. */
const findPlanDay = (logs, planRows) => {
  const done = new Set(logs.map((l) => l.exercise_id));
  const hits = {};
  for (const row of planRows) {
    if (done.has(row.id)) hits[row.day_id] = (hits[row.day_id] || 0) + 1;
  }
  const [best] = Object.entries(hits).sort((a, b) => b[1] - a[1]);
  return best && best[1] * 2 >= done.size ? Number(best[0]) : null;
};

const importActivity = async (garmin, userId, activity, getCatalogue) => {
  const id = String(activity.activityId);
  const date = activity.startTimeLocal.slice(0, 10);
  const notes = describe(activity);
  const isStrength =
    activity.activeSets > 0 ||
    activity.activityType?.typeKey === 'strength_training';

  if (isStrength) {
    // Logged in the app too: keep those sets and only add the watch data
    const logged = await db.get(
      `SELECT id, notes FROM workout_sessions ws
       WHERE user_id = ? AND date = ? AND garmin_activity_id IS NULL
         AND EXISTS (SELECT 1 FROM workout_session_logs WHERE session_id = ws.id)
       ORDER BY id LIMIT 1`,
      [userId, date]
    );
    if (logged) {
      await db.run(
        'UPDATE workout_sessions SET garmin_activity_id = ?, notes = ? WHERE id = ?',
        [id, [logged.notes, notes].filter(Boolean).join('\n'), logged.id]
      );
      return;
    }
  }

  const logs = [];
  let dayId = null;
  if (isStrength) {
    const file = await garmin.get(`/download-service/files/activity/${id}`, {
      responseType: 'arraybuffer',
    });
    const sets = await readSets(file);
    const planRows = await db.all(
      `SELECT DISTINCT e.id, e.name, wde.day_id
       FROM workout_day_exercises wde
       JOIN workout_days wd ON wde.day_id = wd.id
       JOIN workout_plans wp ON wd.plan_id = wp.id
       JOIN exercises e ON wde.exercise_id = e.id
       WHERE wp.user_id = ?`,
      [userId]
    );
    const planned = [...new Map(planRows.map((r) => [r.id, r])).values()];
    const all = await db.all('SELECT id, name FROM exercises');

    const found = {};
    const setCount = {};
    for (const set of sets) {
      found[set.name] ||=
        findExercise(set.name, planned, all) ||
        (await createExercise(userId, set, getCatalogue));
      const exercise = found[set.name];
      setCount[exercise.id] = (setCount[exercise.id] || 0) + 1;
      const sameName =
        nameKey(exercise.name).join() === nameKey(set.name).join();
      logs.push({
        exercise_id: exercise.id,
        set_number: setCount[exercise.id],
        weight: set.weight,
        reps: set.reps,
        // Only timed exercises (plank) count seconds instead of reps
        duration_seconds: set.reps ? null : set.seconds,
        // Shows which exercise the watch recorded, in case the match is wrong
        notes: sameName ? null : `Garmin: ${set.name}`,
      });
    }
    dayId = findPlanDay(logs, planRows);
  }

  await db.transaction(async (tx) => {
    const { lastID } = await tx.run(
      `INSERT INTO workout_sessions (user_id, day_id, date, name, notes, garmin_activity_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      // In a plan, the name of the plan day says more than "Strength"
      [
        userId,
        dayId,
        date,
        dayId ? null : activity.activityName || null,
        notes,
        id,
      ]
    );
    await saveLogs(tx, userId, lastID, logs);
  });
};

const syncWorkouts = async (garmin, userId, from, to) => {
  const activities = [];
  for (let start = 0; ; start += PAGE) {
    const page = await garmin.get(
      '/activitylist-service/activities/search/activities',
      { params: { startDate: from, endDate: to, start, limit: PAGE } }
    );
    activities.push(...page);
    if (page.length < PAGE) break;
  }

  const rows = await db.all(
    'SELECT garmin_activity_id FROM workout_sessions WHERE user_id = ? AND garmin_activity_id IS NOT NULL',
    [userId]
  );
  const known = new Set(rows.map((r) => r.garmin_activity_id));
  let catalogue;
  const getCatalogue = () =>
    (catalogue ||= getExerciseCatalogue().catch((err) => {
      console.error('[GarminSync] No exercise catalogue:', err.message);
      return {};
    }));

  let added = 0;
  let failed = 0;
  // Oldest first, so personal records are found in the right order
  activities.sort((a, b) => a.startTimeLocal.localeCompare(b.startTimeLocal));
  for (const activity of activities) {
    if (known.has(String(activity.activityId))) continue;
    try {
      await importActivity(garmin, userId, activity, getCatalogue);
      added++;
    } catch (err) {
      // Too many requests: the next sync continues from here
      if (err.response?.status === 429) throw err;
      failed++;
      console.error(
        `[GarminSync] Activity ${activity.activityId}:`,
        err.message
      );
    }
  }
  return { added, failed };
};

// ─── Endpoint ────────────────────────────────────────────────────────────────

const runSync = async (garmin, userId, days, today) => {
  const failed = new Set();
  const attempt = async (part, work) => {
    try {
      return await work();
    } catch (err) {
      failed.add(part);
      console.error(`[GarminSync] ${part}:`, err.message);
    }
  };

  const start = addDays(today, 1 - days);
  // Garmin gives sleep for at most 31 days at a time
  for (let from = start; from <= today; from = addDays(from, 28)) {
    const last = addDays(from, 27);
    const to = last < today ? last : today;
    const summaries =
      (await attempt('daily activity', () =>
        syncSummaries(garmin, userId, from, to)
      )) || [];
    await attempt('sleep', () =>
      syncSleep(garmin, userId, from, to, summaries)
    );
    await attempt('weight and VO2 max', () =>
      syncBody(garmin, userId, from, to)
    );
  }
  const workouts = await attempt('workouts', () =>
    syncWorkouts(garmin, userId, start, today)
  );
  if (workouts?.failed) failed.add(`${workouts.failed} workout(s)`);
  return { workouts: workouts?.added || 0, failed: [...failed] };
};

// One sync at a time per user, so two open tabs cannot import a workout twice
const running = new Map();

exports.syncGarmin = async (req, res) => {
  if (!req.session?.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const { id } = req.session.user;
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 120);

  try {
    const user = await db.get('SELECT garmin_key FROM users WHERE id = ?', [
      id,
    ]);
    if (!user?.garmin_key) {
      return res
        .status(400)
        .json({ error: 'Connect Garmin first, on the Connections page' });
    }

    let garmin;
    try {
      garmin = createClient(open(user.garmin_key, id));
    } catch {
      return res.status(400).json({
        error: 'Connect Garmin again: the saved key cannot be read anymore',
      });
    }
    try {
      await garmin.getToken();
    } catch (err) {
      console.error('[GarminSync] Token:', err.message);
      return res.status(502).json({ error: tokenProblem(err) });
    }

    const run = (running.get(id) || Promise.resolve())
      .catch(() => {})
      .then(() => runSync(garmin, id, days, todayIn(req.query.tz)));
    running.set(id, run);
    const result = await run.finally(() => {
      if (running.get(id) === run) running.delete(id);
    });
    res.json({
      ...result,
      message:
        `Synced ${days} days from Garmin, ${result.workouts} new workout(s).` +
        (result.failed.length ? ` Failed: ${result.failed.join(', ')}.` : ''),
    });
  } catch (err) {
    console.error('[GarminSync]', err.message);
    res.status(500).json({ error: 'Garmin sync failed' });
  }
};
