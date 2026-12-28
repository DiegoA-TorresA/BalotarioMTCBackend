require("dotenv").config();
const express = require("express");
const cors = require("cors");
const db = require("./db");

const app = express();
app.set("trust proxy", true);

const PORT = process.env.PORT || 3001;
const ADMIN_KEY = process.env.ADMIN_KEY || "mtc-diego-9482";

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

// ===========================================================================
// DEVICE & IP GEOLOCATION HELPERS
// ===========================================================================
const geoCache = new Map();

function extractClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (xff) {
    const first = String(xff).split(",")[0].trim();
    if (first) return first.replace(/^::ffff:/, "");
  }
  const raw = req.ip || req.socket?.remoteAddress || "";
  return String(raw).replace(/^::ffff:/, "");
}

function parseUserAgent(uaRaw) {
  const ua = String(uaRaw || "");
  let deviceType = "PC / Escritorio";
  let os = "Desconocido";
  let browser = "Desconocido";

  if (/iPhone/i.test(ua)) {
    deviceType = "Celular (iPhone)";
    const m = ua.match(/OS (\d+[_\d]*)/i);
    os = m ? `iOS ${m[1].replace(/_/g, ".")}` : "iOS";
  } else if (/iPad/i.test(ua)) {
    deviceType = "Tablet (iPad)";
    const m = ua.match(/OS (\d+[_\d]*)/i);
    os = m ? `iPadOS ${m[1].replace(/_/g, ".")}` : "iPadOS";
  } else if (/Android/i.test(ua)) {
    deviceType = /Mobile/i.test(ua) ? "Celular (Android)" : "Tablet (Android)";
    const m = ua.match(/Android ([\d.]+)/i);
    const modelM = ua.match(/Android [^;]+;\s*([^)]+)\)/i);
    const model = modelM ? modelM[1].split("Build")[0].trim() : "";
    os = m ? `Android ${m[1]}` : "Android";
    if (model && model !== "K" && model.length < 30) {
      deviceType = `${/Mobile/i.test(ua) ? "Celular" : "Tablet"} (${model})`;
    }
  } else if (/Windows/i.test(ua)) {
    deviceType = "PC (Windows)";
    os = /Windows NT 10/i.test(ua) ? "Windows 10/11" : "Windows";
  } else if (/Macintosh|Mac OS X/i.test(ua)) {
    deviceType = "Mac";
    os = "macOS";
  } else if (/Linux/i.test(ua)) {
    deviceType = "PC (Linux)";
    os = "Linux";
  }

  if (/WhatsApp/i.test(ua)) browser = "WhatsApp (in-app)";
  else if (/Instagram/i.test(ua)) browser = "Instagram (in-app)";
  else if (/FBAN|FBAV/i.test(ua)) browser = "Facebook (in-app)";
  else if (/EdgA?|Edge/i.test(ua)) browser = "Edge";
  else if (/SamsungBrowser/i.test(ua)) browser = "Samsung Internet";
  else if (/OPR|Opera/i.test(ua)) browser = "Opera";
  else if (/Firefox|FxiOS/i.test(ua)) browser = "Firefox";
  else if (/CriOS|Chrome/i.test(ua)) browser = "Chrome";
  else if (/Safari/i.test(ua)) browser = "Safari";

  return { deviceType, os, browser };
}

function isPrivateIp(ip) {
  if (!ip) return true;
  return (
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  );
}

async function lookupGeo(ip) {
  if (isPrivateIp(ip)) {
    return { city: "Local", region: "Red local", country: "Localhost", isp: "Local" };
  }
  if (geoCache.has(ip)) return geoCache.get(ip);

  const fetchJson = async (url) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3200);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) return null;
      return await r.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  let result = null;

  // Primary: ip-api.com (Spanish labels, accurate ISP in Peru)
  const d1 = await fetchJson(
    `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,isp&lang=es`
  );
  if (d1 && d1.status === "success") {
    result = {
      city: d1.city || null,
      region: d1.regionName || null,
      country: d1.country || null,
      isp: d1.isp || null,
    };
  }

  // Fallback: ipwho.is (HTTPS, no key)
  if (!result) {
    const d2 = await fetchJson(`https://ipwho.is/${encodeURIComponent(ip)}`);
    if (d2 && d2.success) {
      result = {
        city: d2.city || null,
        region: d2.region || null,
        country: d2.country || null,
        isp: d2.connection?.isp || d2.connection?.org || null,
      };
    }
  }

  if (result) {
    if (geoCache.size > 500) geoCache.clear();
    geoCache.set(ip, result);
    return result;
  }
  return { city: null, region: null, country: null, isp: null };
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtPeruTime(iso) {
  try {
    return new Date(iso).toLocaleString("es-PE", {
      timeZone: "America/Lima",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return String(iso || "");
  }
}

function checkAdminKey(req, res) {
  const key = String(req.query.key || req.headers["x-admin-key"] || "");
  if (key !== ADMIN_KEY) {
    res.status(401).send("Acceso no autorizado. Falta la clave privada (?key=...).");
    return false;
  }
  return true;
}

// ===========================================================================
// ROUTES
// ===========================================================================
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
      "POST /api/visits",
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

// Silent visit tracking endpoint
app.post("/api/visits", async (req, res) => {
  try {
    const ip = extractClientIp(req);
    const ua = req.headers["user-agent"] || "";
    const parsed = parseUserAgent(ua);
    const geo = await lookupGeo(ip);
    const body = req.body || {};

    const saved = await db.recordVisit({
      ip,
      deviceType: parsed.deviceType,
      os: parsed.os,
      browser: parsed.browser,
      userAgent: ua,
      screen: body.screen || null,
      language: body.language || req.headers["accept-language"]?.split(",")[0] || null,
      referrer: body.referrer || null,
      city: geo.city,
      region: geo.region,
      country: geo.country,
      isp: geo.isp,
    });
    res.status(201).json({ ok: true, id: saved.id });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Private JSON visits endpoint
app.get("/api/visits", async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const visits = await db.getVisits(req.query.limit || 200);
    res.json({ count: visits.length, visits });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/visits", async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    await db.clearVisits();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Private HTML dashboard to view visits cleanly from phone or PC
app.get("/admin/visits", async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const visits = await db.getVisits(200);
    const uniqueDevices = new Set(visits.map((v) => `${v.ip || "?"}|${v.deviceType}|${v.browser}`)).size;
    const lastVisit = visits[0] ? fmtPeruTime(visits[0].createdAt) : "Sin visitas aún";
    const keyEnc = encodeURIComponent(String(req.query.key || ""));

    const rowsHtml = visits.length
      ? visits
          .map((v) => {
            const locParts = [v.city, v.region, v.country].filter(Boolean);
            const loc = locParts.length ? [...new Set(locParts)].join(", ") : "No disponible";
            return `
              <div class="visit-card">
                <div class="row-top">
                  <span class="device">${escHtml(v.deviceType)}</span>
                  <span class="time">${escHtml(fmtPeruTime(v.createdAt))}</span>
                </div>
                <div class="meta">
                  <span><strong>Navegador / SO:</strong> ${escHtml(v.browser)} · ${escHtml(v.os)}</span>
                  <span><strong>Ubicación aprox.:</strong> ${escHtml(loc)}</span>
                  <span><strong>IP / Operador:</strong> ${escHtml(v.ip || "—")}${v.isp ? ` (${escHtml(v.isp)})` : ""}</span>
                  ${v.screen ? `<span><strong>Pantalla:</strong> ${escHtml(v.screen)}</span>` : ""}
                </div>
              </div>
            `;
          })
          .join("")
      : `<div class="empty">Aún no se registran visitas. Abre la app de GitHub Pages para ver el primer registro aquí.</div>`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Panel Privado de Visitas · Balotario MTC</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f6f8fb; color: #0f172a; font-size: 16px; line-height: 1.5; }
    .wrap { max-width: 760px; margin: 0 auto; padding: 20px 16px 48px; }
    h1 { margin: 0 0 4px; font-size: 22px; }
    .sub { color: #475569; font-size: 14px; margin: 0 0 18px; }
    .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 18px; }
    .kpi { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 14px; }
    .kpi-label { font-size: 13px; color: #475569; }
    .kpi-val { font-size: 22px; font-weight: 700; margin-top: 2px; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 18px; }
    .btn { border: 1px solid #cbd5e1; background: #fff; color: #0f172a; padding: 10px 16px; border-radius: 12px; font-size: 14px; font-weight: 600; cursor: pointer; text-decoration: none; }
    .btn-primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    .btn-danger { color: #b91c1c; border-color: #fecaca; background: #fef2f2; }
    .list { display: flex; flex-direction: column; gap: 12px; }
    .visit-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 16px; box-shadow: 0 2px 8px rgba(15,23,42,0.03); }
    .row-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
    .device { font-weight: 700; font-size: 17px; color: #1d4ed8; }
    .time { font-size: 13px; color: #475569; background: #f1f5f9; padding: 4px 10px; border-radius: 999px; }
    .meta { display: flex; flex-direction: column; gap: 4px; font-size: 14px; color: #334155; }
    .empty { background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 30px; text-align: center; color: #475569; }
    @media (max-width: 520px) { .kpis { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Accesos al Balotario MTC</h1>
    <p class="sub">Panel privado · Hora de Perú (UTC-5) · Ubicación aproximada por IP</p>

    <div class="kpis">
      <div class="kpi"><div class="kpi-label">Visitas totales</div><div class="kpi-val">${visits.length}</div></div>
      <div class="kpi"><div class="kpi-label">Dispositivos únicos</div><div class="kpi-val">${uniqueDevices}</div></div>
      <div class="kpi"><div class="kpi-label">Último acceso</div><div class="kpi-val" style="font-size:15px;margin-top:6px">${escHtml(lastVisit)}</div></div>
    </div>

    <div class="actions">
      <a class="btn btn-primary" href="/admin/visits?key=${keyEnc}">Actualizar</a>
      <button class="btn btn-danger" onclick="clearAll()">Limpiar registro</button>
    </div>

    <div class="list">${rowsHtml}</div>
  </div>
  <script>
    async function clearAll() {
      if (!confirm("¿Seguro que deseas borrar todo el registro de visitas?")) return;
      await fetch("/api/visits?key=${keyEnc}", { method: "DELETE" });
      location.reload();
    }
  </script>
</body>
</html>`);
  } catch (err) {
    res.status(500).send("Error cargando visitas: " + err.message);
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
