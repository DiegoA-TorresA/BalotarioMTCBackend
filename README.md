# BalotarioMTCBackend

API REST en Node.js + Express + PostgreSQL para el **Balotario MTC Clase A - Categoría I** (perfil personalizado para **Renata Sánchez**).

## Despliegue rápido en Render (Blueprint)

1. Entra a [Render Dashboard](https://dashboard.render.com/) -> **New +** -> **Blueprint**.
2. Conecta el repositorio `DiegoA-TorresA/BalotarioMTCBackend`.
3. Render detectará automáticamente `render.yaml` y creará:
   - La base de datos PostgreSQL (`balotario-mtc-db`).
   - El servicio web (`balotario-mtc-api`) con `DATABASE_URL` vinculada automáticamente.
4. Al iniciar, el backend crea las tablas (`questions`, `attempts`, `study_progress`) y carga automáticamente las **200 preguntas oficiales + explicaciones tipo NotebookLM**.
5. Copia la URL pública generada (ej. `https://balotario-mtc-api.onrender.com`) y pégala en el frontend (`config.js` o en el botón de sincronización dentro de la app).

## Endpoints

- `GET /api/health`
- `GET /api/questions` (opcional `?topic=preventivas`)
- `GET /api/progress`
- `PUT /api/progress/:questionId`
- `GET /api/attempts`
- `POST /api/attempts`
- `DELETE /api/attempts/:id`
