require("dotenv").config();
const express = require("express");
const cors = require("cors");
const db = require("./db");

const app = express();
const PORT = process.env.PORT || 3001;

const allowedOrigins = (process.env.ALLOWED_ORIGIN || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
        return cb(null, true);
      }
      return cb(new Error("Origen no permitido por CORS"));
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
  })
);

app.use(express.json({ limit: "2mb" }));

app.get("/", (_req, res) => {
  res.json({
    service: "Balotario MTC A-I API",
    student: "Renata Sánchez",
    status: "online",
    endpoints: [
      "GET /api/health",
      "GET /api/questions",
      "GET /api/progress",
      "PUT /api/progress/:questionId",
      "GET /api/attempts",
      "POST /api/attempts",
      "DELETE /api/attempts/:id",
    ],
  });
});

app.get("/api/health", async (_req, res) => {
  try {
    const qs = await db.getQuestions();
    res.json({
      ok: true,
      student: "Renata Sánchez",
      database: db.usePostgres ? "postgresql" : "local-json",
      questionsCount: qs.length,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/questions", async (req, res) => {
  try {
    const topic = req.query.topic ? String(req.query.topic) : null;
    const questions = await db.getQuestions(topic);
    res.json({ count: questions.length, questions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/progress", async (_req, res) => {
  try {
    const progress = await db.getProgress();
    res.json(progress);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/progress/:questionId", async (req, res) => {
  try {
    const updated = await db.updateProgress(req.params.questionId, req.body || {});
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/attempts", async (_req, res) => {
  try {
    const attempts = await db.getAttempts();
    res.json({ count: attempts.length, attempts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/attempts", async (req, res) => {
  try {
    const created = await db.createAttempt(req.body || {});
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/attempts/:id", async (req, res) => {
  try {
    const deleted = await db.deleteAttempt(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: "Intento no encontrado" });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

db.initDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`[API] Balotario MTC Backend escuchando en puerto ${PORT}`);
    });
  })
  .catch((err) => {
    console.error("[FATAL] No se pudo inicializar la base de datos:", err);
    process.exit(1);
  });
