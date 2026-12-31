const { google } = require('googleapis');
const db = require('../config/db');
const { getValidClient } = require('../utils/tokenManager');
const { recalcDiary } = require('./nutritionController');

// ─── helpers ────────────────────────────────────────────────────────────────

const msToTime = (ms, tz = 'UTC') => {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ms));
    const hour = parts.find((p) => p.type === 'hour').value;
    const minute = parts.find((p) => p.type === 'minute').value;
    return `${hour}:${minute}`;
  } catch (err) {
    console.error('[FitSync] Time formatting error for tz', tz, err.message);
    // Fallback to UTC
    const d = new Date(ms);
    return d.toISOString().slice(11, 16);
  }
};

const msToDate = (ms, tz = 'UTC') => {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms));
    const year = parts.find((p) => p.type === 'year').value;
    const month = parts.find((p) => p.type === 'month').value;
    const day = parts.find((p) => p.type === 'day').value;
    return `${year}-${month}-${day}`;
  } catch (err) {
    console.error('[FitSync] Date formatting error for tz', tz, err.message);
    return new Date(ms).toISOString().slice(0, 10);
  }
};

const RECONNECT =
  'Google Fit is not connected. Open Connections on the web and connect it again.';

const isExpired = (err) =>
  err.message.includes('invalid authentication credentials') ||
  err.message.includes('invalid_grant') ||
  err.message.includes('no refresh token') ||
  err.status === 401;

// Google Fit sleep stages
const STAGE_AWAKE = 1;
const STAGE_SLEEP_LIGHT_1 = 2;
const STAGE_OUT_OF_BED = 3;
const STAGE_SLEEP_LIGHT_2 = 4;
const STAGE_DEEP = 5;
const STAGE_REM = 6;

// ─── main sync ──────────────────────────────────────────────────────────────

exports.syncGoogleFitSleep = async (req, res) => {
  if (!req.session?.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const userId = req.session.user.id;
  const days = Math.min(parseInt(req.query.days || '30', 10), 90);
  const tz = req.query.tz || 'UTC';
  const endMs = Date.now();
  const startMs = endMs - days * 24 * 60 * 60 * 1000;

  console.log(
    `[FitSync] Starting sync for user ${userId}, days: ${days}, tz: ${tz}`
  );

  try {
    const oauth2Client = await getValidClient(userId);
    const fitness = google.fitness({ version: 'v1', auth: oauth2Client });

    // ── 1. Fetch sleep SESSIONS ─────────────────────────────────────────────
    const sessionsResp = await fitness.users.sessions.list({
      userId: 'me',
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(endMs).toISOString(),
      activityType: 72, // sleep
    });

    const sessions = (sessionsResp.data.session || []).filter(
      (s) => parseInt(s.activityType) === 72
    );

    if (sessions.length === 0) {
      return res.json({
        synced: 0,
        message: 'No sleep sessions found in Google Fit.',
      });
    }

    // ── 2. Fetch Detailed Data Streams ──────────────────────────────────────
    const datasetId = `${startMs * 1_000_000}-${endMs * 1_000_000}`;

    // Helper to fetch dataset
    const fetchDataset = async (dataSourceId) => {
      try {
        const resp = await fitness.users.dataSources.datasets.get({
          userId: 'me',
          dataSourceId,
          datasetId,
        });
        return resp.data.point || [];
      } catch (err) {
        console.warn(`[FitSync] Data stream ${dataSourceId} unavailable.`);
        return [];
      }
    };

    const [stagePoints, rhrPoints] = await Promise.all([
      fetchDataset(
        'derived:com.google.sleep.segment:com.google.android.gms:merged'
      ),
      fetchDataset(
        'derived:com.google.heart_rate.bpm:com.google.android.gms:resting_heart_rate<-merge_heart_rate_bpm'
      ),
    ]);

    // ── 3. Map Sessions to Records ──────────────────────────────────────────
    const recordsMap = {};

    for (const session of sessions) {
      const sessionStartMs = parseInt(session.startTimeMillis);
      const sessionEndMs = parseInt(session.endTimeMillis);

      // Use WAKE date of sleep session as the record date.
      // This ensures that when you wake up on Tuesday morning, the sleep is recorded as Tuesday's sleep,
      // and the "Today" dashboard is not empty.
      const sleepDate = msToDate(sessionEndMs, tz);

      if (!recordsMap[sleepDate]) {
        recordsMap[sleepDate] = {
          date: sleepDate,
          bedtimeMs: sessionStartMs,
          wakeMs: sessionEndMs,
          deepMs: 0,
          remMs: 0,
          lightMs: 0,
          awakeMs: 0,
          sessions: [],
        };
      } else {
        // Merge with existing record for this sleep day (e.g. if sleep was interrupted)
        recordsMap[sleepDate].bedtimeMs = Math.min(
          recordsMap[sleepDate].bedtimeMs,
          sessionStartMs
        );
        recordsMap[sleepDate].wakeMs = Math.max(
          recordsMap[sleepDate].wakeMs,
          sessionEndMs
        );
      }
      recordsMap[sleepDate].sessions.push({
        start: sessionStartMs,
        end: sessionEndMs,
      });
    }

    // Process stages and assign to the correct sleep day record
    for (const pt of stagePoints) {
      const ptStart = parseInt(pt.startTimeNanos) / 1_000_000;
      const ptEnd = parseInt(pt.endTimeNanos) / 1_000_000;
      const stage = pt.value?.[0]?.intVal;

      for (const sleepDate in recordsMap) {
        const record = recordsMap[sleepDate];
        // Point belongs to this sleep day if it falls within any of its sessions
        const isInSession = record.sessions.some(
          (s) => ptStart >= s.start && ptEnd <= s.end
        );

        if (isInSession) {
          if (stage === STAGE_DEEP) record.deepMs += ptEnd - ptStart;
          else if (stage === STAGE_REM) record.remMs += ptEnd - ptStart;
          else if (
            stage === STAGE_SLEEP_LIGHT_1 ||
            stage === STAGE_SLEEP_LIGHT_2
          )
            record.lightMs += ptEnd - ptStart;
          else if (stage === STAGE_AWAKE || stage === STAGE_OUT_OF_BED)
            record.awakeMs += ptEnd - ptStart;
          break; // Point assigned, move to next point
        }
      }
    }

    const records = Object.values(recordsMap).map((r) => {
      // Find nearest RHR point (closest to the LATEST wake time of this sleep day)
      let closestRhrPt = null;
      let minRhrDiff = 24 * 60 * 60 * 1000;

      for (const pt of rhrPoints) {
        const ptMs = parseInt(pt.startTimeNanos) / 1_000_000;
        const diff = Math.abs(ptMs - r.wakeMs);
        if (diff < minRhrDiff) {
          minRhrDiff = diff;
          closestRhrPt = pt;
        }
      }

      const rhr = closestRhrPt
        ? Math.round(
            closestRhrPt.value?.[0]?.fpVal ??
              closestRhrPt.value?.[0]?.intVal ??
              0
          )
        : null;

      return {
        date: r.date,
        bedtime: msToTime(r.bedtimeMs, tz),
        wake_time: msToTime(r.wakeMs, tz),
        rhr,
        deep_sleep_minutes: Math.round(r.deepMs / 60000) || null,
        rem_sleep_minutes: Math.round(r.remMs / 60000) || null,
        light_minutes: Math.round(r.lightMs / 60000) || null,
        awake_minutes: Math.round(r.awakeMs / 60000) || null,
      };
    });

    // ── 4. Upsert into DB ───────────────────────────────────────────────────
    const upsertSql = `
      INSERT INTO sleep
        (user_id, date, bedtime, wake_time, rhr, 
         deep_sleep_minutes, rem_sleep_minutes, light_minutes, awake_minutes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, date) DO UPDATE SET
        bedtime             = COALESCE(excluded.bedtime,             sleep.bedtime),
        wake_time           = COALESCE(excluded.wake_time,           sleep.wake_time),
        rhr                 = COALESCE(excluded.rhr,                 sleep.rhr),
        deep_sleep_minutes  = COALESCE(excluded.deep_sleep_minutes,  sleep.deep_sleep_minutes),
        rem_sleep_minutes   = COALESCE(excluded.rem_sleep_minutes,   sleep.rem_sleep_minutes),
        light_minutes       = COALESCE(excluded.light_minutes,       sleep.light_minutes),
        awake_minutes       = COALESCE(excluded.awake_minutes,       sleep.awake_minutes)
    `;

    let synced = 0;
    for (const r of records) {
      await db.run(upsertSql, [
        req.session.user.id,
        r.date,
        r.bedtime,
        r.wake_time,
        r.rhr,
        r.deep_sleep_minutes,
        r.rem_sleep_minutes,
        r.light_minutes,
        r.awake_minutes,
      ]);
      synced++;
    }

    return res.json({
      synced,
      message: `Successfully synced ${synced} sessions.`,
    });
  } catch (err) {
    console.error('[FitSync] Error:', err.message);
    if (isExpired(err)) {
      return res.status(401).json({ error: RECONNECT });
    }
    return res.status(500).json({ error: 'Sync failed', detail: err.message });
  }
};

// ─── food ───────────────────────────────────────────────────────────────────

const FOOD_STREAM =
  'derived:com.google.nutrition:com.google.android.gms:merged';

const FIT_MEALS = { 2: 'Breakfast', 3: 'Lunch', 4: 'Dinner', 5: 'Snacks' };
// Meals that reach Fit through Health Connect keep the numbers of Health Connect
const HEALTH_CONNECT_MEALS = {
  1: 'Breakfast',
  2: 'Lunch',
  3: 'Dinner',
  4: 'Snacks',
};

const NUTRIENTS = {
  energy_value: 'calories',
  protein: 'protein',
  carbohydrates: 'carbs.total',
  fat: 'fat.total',
  fiber: 'dietary_fiber',
  sugar: 'sugar',
  saturated_fat: 'fat.saturated',
  cholesterol: 'cholesterol',
  sodium: 'sodium',
  potassium: 'potassium',
  vitamin_a: 'vitamin_a',
  vitamin_c: 'vitamin_c',
  calcium: 'calcium',
  iron: 'iron',
};

const toMeal = (point, tz) => {
  const [nutrients, type, item] = point.value || [];
  const origin = point.originDataSourceId || '';
  const names = origin.endsWith(':health_platform')
    ? HEALTH_CONNECT_MEALS
    : FIT_MEALS;
  const app = origin.split(':')[2]?.split('.').pop() || 'Google Fit';
  const amounts = Object.fromEntries(
    (nutrients?.mapVal || []).map((n) => [n.key, n.value?.fpVal || 0])
  );
  const meal = {
    date: msToDate(parseInt(point.startTimeNanos) / 1_000_000, tz),
    fit_meal_id: `${point.startTimeNanos}:${type?.intVal ?? ''}:${item?.stringVal ?? ''}`,
    meal_name: names[type?.intVal] || 'Snacks',
    food_name: item?.stringVal || `Meal from ${app}`,
  };
  for (const [column, key] of Object.entries(NUTRIENTS)) {
    meal[column] = Math.round((amounts[key] || 0) * 100) / 100;
  }
  return meal;
};

exports.syncGoogleFitFood = async (req, res) => {
  if (!req.session?.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const userId = req.session.user.id;
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 90);
  const tz = req.query.tz || 'UTC';
  const endMs = Date.now();
  const startMs = endMs - days * 24 * 60 * 60 * 1000;

  try {
    const user = await db.get(
      'SELECT google_fit_food FROM users WHERE id = ?',
      [userId]
    );
    if (!user?.google_fit_food) {
      return res
        .status(400)
        .json({ error: 'Turn on Google Fit food on the Connections page' });
    }

    const auth = await getValidClient(userId);
    const { data } = await google
      .fitness({ version: 'v1', auth })
      .users.dataSources.datasets.get({
        userId: 'me',
        dataSourceId: FOOD_STREAM,
        datasetId: `${startMs * 1_000_000}-${endMs * 1_000_000}`,
      });

    // The first day is cut off at the current time, so it would lose meals
    const cutOff = msToDate(startMs, tz);
    const meals = (data.point || [])
      .map((point) => toMeal(point, tz))
      .filter((meal) => meal.date !== cutOff);
    const dates = [...new Set(meals.map((meal) => meal.date))];
    // Apps also send planned meals that were not eaten, with only zeros
    const eaten = meals.filter((meal) =>
      Object.keys(NUTRIENTS).some((column) => meal[column] > 0)
    );

    // Replaces the synced meals of these days, so edits and deletions follow.
    // Meals entered by hand and days that Fit no longer has are left alone.
    await db.transaction(async (tx) => {
      for (const date of dates) {
        await tx.run(
          'DELETE FROM nutrition_meals WHERE user_id = ? AND date = ? AND fit_meal_id IS NOT NULL',
          [userId, date]
        );
      }
      for (const meal of eaten) {
        const columns = Object.keys(meal);
        await tx.run(
          `INSERT INTO nutrition_meals (user_id, ${columns.join(', ')})
           VALUES (?, ${columns.map(() => '?').join(', ')})
           ON CONFLICT(user_id, fit_meal_id) DO NOTHING`,
          [userId, ...Object.values(meal)]
        );
      }
    });
    for (const date of dates) await recalcDiary(userId, date);

    const last = eaten
      .map((meal) => meal.date)
      .sort()
      .pop();
    return res.json({
      synced: eaten.length,
      message: last
        ? `Synced ${eaten.length} meals from Google Fit, the last one from ${last}`
        : `Google Fit has no meals from the last ${days} days`,
    });
  } catch (err) {
    console.error('[FitSync] Food error:', err.message);
    if (isExpired(err)) {
      return res.status(401).json({ error: RECONNECT });
    }
    if (/insufficient/i.test(err.message)) {
      return res.status(403).json({
        error:
          'Open Connections on the web, connect Google Fit again and allow access to your nutrition data.',
      });
    }
    return res.status(500).json({ error: 'Could not sync food' });
  }
};
