const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const QUESTIONS_PATH = path.join(__dirname, "..", "data", "questions.json");
const LOCAL_STORE_PATH = path.join(__dirname, "..", "data", "local_store.json");

const seedQuestions = JSON.parse(fs.readFileSync(QUESTIONS_PATH, "utf-8"));

const usePostgres = Boolean(process.env.DATABASE_URL);
let pool = null;

if (usePostgres) {
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl:
      process.env.PGSSL === "false"
        ? false
        : { rejectUnauthorized: false },
  });
}

// Local JSON fallback for development without PostgreSQL
function readLocalStore() {
  if (!fs.existsSync(LOCAL_STORE_PATH)) {
    return { attempts: [], progress: {}, visits: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(LOCAL_STORE_PATH, "utf-8"));
    return { attempts: [], progress: {}, visits: [], ...parsed };
  } catch {
    return { attempts: [], progress: {}, visits: [] };
  }
}

function writeLocalStore(store) {
  fs.writeFileSync(LOCAL_STORE_PATH, JSON.stringify(store, null, 2), "utf-8");
}

async function initDatabase() {
  if (!usePostgres) {
    console.log("[DB] DATABASE_URL no configurado -> usando almacenamiento local JSON para desarrollo.");
    return;
  }

  console.log("[DB] Conectando a PostgreSQL en Render (esquema aislado: balotario_mtc)...");
  await pool.query(`CREATE SCHEMA IF NOT EXISTS balotario_mtc;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS balotario_mtc.questions (
      id INTEGER PRIMARY KEY,
      topic TEXT NOT NULL,
      signal_code TEXT,
      image TEXT,
      question TEXT NOT NULL,
      option_a TEXT NOT NULL,
      option_b TEXT NOT NULL,
      option_c TEXT NOT NULL,
      option_d TEXT NOT NULL,
      answer CHAR(1) NOT NULL,
      explanation TEXT NOT NULL
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS balotario_mtc.attempts (
      id SERIAL PRIMARY KEY,
      client_id TEXT UNIQUE,
      user_name TEXT NOT NULL DEFAULT 'Renata Sánchez',
      mode TEXT NOT NULL,
      mode_label TEXT NOT NULL,
      topic TEXT,
      total_questions INTEGER NOT NULL,
      correct_count INTEGER NOT NULL,
      wrong_count INTEGER NOT NULL,
      score_pct NUMERIC(5,2) NOT NULL,
      passed BOOLEAN NOT NULL,
      duration_sec INTEGER NOT NULL,
      details JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS balotario_mtc.study_progress (
      question_id INTEGER PRIMARY KEY REFERENCES balotario_mtc.questions(id) ON DELETE CASCADE,
      bookmarked BOOLEAN NOT NULL DEFAULT FALSE,
      note TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS balotario_mtc.visits (
      id SERIAL PRIMARY KEY,
      ip TEXT,
      device_type TEXT NOT NULL DEFAULT 'Desconocido',
      os TEXT NOT NULL DEFAULT 'Desconocido',
      browser TEXT NOT NULL DEFAULT 'Desconocido',
      user_agent TEXT,
      screen TEXT,
      language TEXT,
      referrer TEXT,
      city TEXT,
      region TEXT,
      country TEXT,
      isp TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Upsert all 200 official questions + NotebookLM explanations on startup
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const upsertSql = `
      INSERT INTO balotario_mtc.questions (
        id, topic, signal_code, image, question,
        option_a, option_b, option_c, option_d, answer, explanation
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (id) DO UPDATE SET
        topic = EXCLUDED.topic,
        signal_code = EXCLUDED.signal_code,
        image = EXCLUDED.image,
        question = EXCLUDED.question,
        option_a = EXCLUDED.option_a,
        option_b = EXCLUDED.option_b,
        option_c = EXCLUDED.option_c,
        option_d = EXCLUDED.option_d,
        answer = EXCLUDED.answer,
        explanation = EXCLUDED.explanation
    `;
    for (const q of seedQuestions) {
      await client.query(upsertSql, [
        q.id,
        q.topic,
        q.signalCode || null,
        q.image || null,
        q.question,
        q.options.a,
        q.options.b,
        q.options.c,
        q.options.d,
        q.answer,
        q.explanation,
      ]);
    }
    await client.query("COMMIT");
    console.log(`[DB] PostgreSQL listo y sincronizado con ${seedQuestions.length} preguntas oficiales.`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getQuestions(topic = null) {
  if (!usePostgres) {
    return topic ? seedQuestions.filter((q) => q.topic === topic) : seedQuestions;
  }
  const sql = topic
    ? "SELECT * FROM balotario_mtc.questions WHERE topic = $1 ORDER BY id ASC"
    : "SELECT * FROM balotario_mtc.questions ORDER BY id ASC";
  const res = await pool.query(sql, topic ? [topic] : []);
  return res.rows.map((r) => ({
    id: r.id,
    topic: r.topic,
    signalCode: r.signal_code,
    image: r.image,
    question: r.question,
    options: {
      a: r.option_a,
      b: r.option_b,
      c: r.option_c,
      d: r.option_d,
    },
    answer: r.answer.trim(),
    explanation: r.explanation,
  }));
}

async function getProgress() {
  if (!usePostgres) {
    const store = readLocalStore();
    const bookmarks = [];
    const notes = {};
    for (const [qId, item] of Object.entries(store.progress || {})) {
      if (item.bookmarked) bookmarks.push(Number(qId));
      if (item.note && item.note.trim()) notes[qId] = item.note;
    }
    return { bookmarks, notes };
  }
  const res = await pool.query(
    "SELECT question_id, bookmarked, note FROM balotario_mtc.study_progress ORDER BY question_id ASC"
  );
  const bookmarks = [];
  const notes = {};
  for (const row of res.rows) {
    if (row.bookmarked) bookmarks.push(row.question_id);
    if (row.note && row.note.trim()) notes[String(row.question_id)] = row.note;
  }
  return { bookmarks, notes };
}

async function updateProgress(questionId, { bookmarked, note }) {
  const qId = Number(questionId);
  if (!Number.isInteger(qId) || qId < 1 || qId > 200) {
    throw new Error("ID de pregunta inválido (debe estar entre 1 y 200).");
  }

  if (!usePostgres) {
    const store = readLocalStore();
    const prev = store.progress[qId] || { bookmarked: false, note: "" };
    store.progress[qId] = {
      bookmarked: typeof bookmarked === "boolean" ? bookmarked : prev.bookmarked,
      note: typeof note === "string" ? note.slice(0, 1000) : prev.note,
      updatedAt: new Date().toISOString(),
    };
    writeLocalStore(store);
    return { questionId: qId, ...store.progress[qId] };
  }

  const existing = await pool.query(
    "SELECT bookmarked, note FROM balotario_mtc.study_progress WHERE question_id = $1",
    [qId]
  );
  const prev = existing.rows[0] || { bookmarked: false, note: "" };
  const nextBookmarked = typeof bookmarked === "boolean" ? bookmarked : prev.bookmarked;
  const nextNote = typeof note === "string" ? note.slice(0, 1000) : prev.note;

  await pool.query(
    `INSERT INTO balotario_mtc.study_progress (question_id, bookmarked, note, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (question_id) DO UPDATE SET
       bookmarked = EXCLUDED.bookmarked,
       note = EXCLUDED.note,
       updated_at = NOW()`,
    [qId, nextBookmarked, nextNote]
  );
  return { questionId: qId, bookmarked: nextBookmarked, note: nextNote };
}

function mapAttemptRow(r) {
  return {
    id: r.id,
    clientId: r.client_id,
    userName: r.user_name,
    mode: r.mode,
    modeLabel: r.mode_label,
    topic: r.topic,
    total: r.total_questions,
    correct: r.correct_count,
    wrong: r.wrong_count,
    scorePct: Number(r.score_pct),
    passed: r.passed,
    durationSec: r.duration_sec,
    details: r.details || [],
    createdAt: r.created_at,
  };
}

async function getAttempts() {
  if (!usePostgres) {
    const store = readLocalStore();
    return [...(store.attempts || [])].sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
    );
  }
  const res = await pool.query(
    "SELECT * FROM balotario_mtc.attempts ORDER BY created_at DESC LIMIT 200"
  );
  return res.rows.map(mapAttemptRow);
}

async function createAttempt(payload) {
  const total = Number(payload.total) || 0;
  const correct = Number(payload.correct) || 0;
  const wrong = Number(payload.wrong ?? Math.max(0, total - correct));
  const scorePct = total > 0 ? Number(((correct / total) * 100).toFixed(2)) : 0;
  const passed = typeof payload.passed === "boolean" ? payload.passed : scorePct >= 87.5;
  const durationSec = Math.max(1, Number(payload.durationSec) || 1);
  const clientId = payload.clientId ? String(payload.clientId) : `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const userName = payload.userName || "Renata Sánchez";
  const mode = payload.mode || "simulacro";
  const modeLabel = payload.modeLabel || "Simulacro MTC";
  const topic = payload.topic || null;
  const details = Array.isArray(payload.details) ? payload.details : [];
  const createdAt = payload.createdAt || new Date().toISOString();

  if (!usePostgres) {
    const store = readLocalStore();
    const existing = store.attempts.find((a) => a.clientId === clientId);
    if (existing) return existing;
    const item = {
      id: Date.now(),
      clientId,
      userName,
      mode,
      modeLabel,
      topic,
      total,
      correct,
      wrong,
      scorePct,
      passed,
      durationSec,
      details,
      createdAt,
    };
    store.attempts.unshift(item);
    writeLocalStore(store);
    return item;
  }

  const res = await pool.query(
    `INSERT INTO balotario_mtc.attempts (
      client_id, user_name, mode, mode_label, topic,
      total_questions, correct_count, wrong_count, score_pct,
      passed, duration_sec, details, created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)
    ON CONFLICT (client_id) DO UPDATE SET
      mode_label = EXCLUDED.mode_label
    RETURNING *`,
    [
      clientId,
      userName,
      mode,
      modeLabel,
      topic,
      total,
      correct,
      wrong,
      scorePct,
      passed,
      durationSec,
      JSON.stringify(details),
      createdAt,
    ]
  );
  return mapAttemptRow(res.rows[0]);
}

async function deleteAttempt(idOrClientId) {
  if (!usePostgres) {
    const store = readLocalStore();
    const before = store.attempts.length;
    store.attempts = store.attempts.filter(
      (a) => String(a.id) !== String(idOrClientId) && String(a.clientId) !== String(idOrClientId)
    );
    writeLocalStore(store);
    return store.attempts.length < before;
  }
  const isNum = /^\d+$/.test(String(idOrClientId));
  const res = isNum
    ? await pool.query("DELETE FROM balotario_mtc.attempts WHERE id = $1 OR client_id = $2", [Number(idOrClientId), String(idOrClientId)])
    : await pool.query("DELETE FROM balotario_mtc.attempts WHERE client_id = $1", [String(idOrClientId)]);
  return res.rowCount > 0;
}

async function recordVisit(v) {
  const item = {
    ip: v.ip || null,
    deviceType: v.deviceType || "Desconocido",
    os: v.os || "Desconocido",
    browser: v.browser || "Desconocido",
    userAgent: v.userAgent ? String(v.userAgent).slice(0, 500) : null,
    screen: v.screen ? String(v.screen).slice(0, 40) : null,
    language: v.language ? String(v.language).slice(0, 40) : null,
    referrer: v.referrer ? String(v.referrer).slice(0, 300) : null,
    city: v.city || null,
    region: v.region || null,
    country: v.country || null,
    isp: v.isp || null,
  };

  if (!usePostgres) {
    const store = readLocalStore();
    const saved = { id: Date.now(), ...item, createdAt: new Date().toISOString() };
    store.visits.unshift(saved);
    store.visits = store.visits.slice(0, 500);
    writeLocalStore(store);
    return saved;
  }

  const res = await pool.query(
    `INSERT INTO balotario_mtc.visits (
      ip, device_type, os, browser, user_agent, screen, language, referrer,
      city, region, country, isp
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    RETURNING *`,
    [
      item.ip,
      item.deviceType,
      item.os,
      item.browser,
      item.userAgent,
      item.screen,
      item.language,
      item.referrer,
      item.city,
      item.region,
      item.country,
      item.isp,
    ]
  );
  const r = res.rows[0];
  return {
    id: r.id,
    ip: r.ip,
    deviceType: r.device_type,
    os: r.os,
    browser: r.browser,
    userAgent: r.user_agent,
    screen: r.screen,
    language: r.language,
    referrer: r.referrer,
    city: r.city,
    region: r.region,
    country: r.country,
    isp: r.isp,
    createdAt: r.created_at,
  };
}

async function getVisits(limit = 200) {
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 200));
  if (!usePostgres) {
    const store = readLocalStore();
    return (store.visits || []).slice(0, safeLimit);
  }
  const res = await pool.query(
    "SELECT * FROM balotario_mtc.visits ORDER BY created_at DESC LIMIT $1",
    [safeLimit]
  );
  return res.rows.map((r) => ({
    id: r.id,
    ip: r.ip,
    deviceType: r.device_type,
    os: r.os,
    browser: r.browser,
    userAgent: r.user_agent,
    screen: r.screen,
    language: r.language,
    referrer: r.referrer,
    city: r.city,
    region: r.region,
    country: r.country,
    isp: r.isp,
    createdAt: r.created_at,
  }));
}

async function clearVisits() {
  if (!usePostgres) {
    const store = readLocalStore();
    store.visits = [];
    writeLocalStore(store);
    return true;
  }
  await pool.query("DELETE FROM balotario_mtc.visits");
  return true;
}

module.exports = {
  usePostgres,
  initDatabase,
  getQuestions,
  getProgress,
  updateProgress,
  getAttempts,
  createAttempt,
  deleteAttempt,
  recordVisit,
  getVisits,
  clearVisits,
};
