# Mapping Duck

**Mapping Duck shows college students what they misunderstand.** A student
uploads their own course materials (syllabus, lecture slides, notes) and the AI
builds a concept map from them. The student then explains a topic in their own
words, and the AI lays that explanation over the map: green for correct, red
for a wrong idea, gray for a skipped concept. Every flag cites a passage from
the student's own materials.

From there the student can fix a weak concept with a short quiz, keep a
notebook of weak topics, and take a practice exam.

**[Watch the demo video](docs/video/demo.mp4)**

## Features

- **Upload** PDF, PPTX, DOCX, TXT and MD files. The model reads scanned pages.
- **Notes check** finds contradictions between your notes and the course materials.
- **Concept map** with Graph, Spring and Outline views, with citations throughout.
- **Explain and Compare** shows what you got right, wrong or left out.
- **Fix, Notebook and Exam** turn weak concepts into cited practice.
- **Dispute a flag** when the AI is wrong. It stops counting against you, and
  the original judgment stays visible.
- **Share a map** read-only with another account.

## Run locally

Needs Docker with Compose v2.

```bash
cp .env.template .env
docker compose up --build
```

- App: <http://localhost:5173>
- API health check: <http://localhost:8000/api/health>
- Stop and delete the local database: `docker compose down -v`

The template uses `MODEL_PROVIDER=mock`, so the app runs without Google
credentials and the AI answers are canned. To use the real model, set
`MODEL_PROVIDER=gemini` and `GOOGLE_CLOUD_PROJECT`, then sign in with
`gcloud auth application-default login`.

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>React + TypeScript (Vite)"] -->|HTTPS| C["Caddy<br/>TLS certificate"]
  C --> N["nginx<br/>static frontend + /api proxy"]
  N -->|/api| A["FastAPI backend"]
  A --> D[("MySQL 8")]
  A --> U[("Upload volume<br/>original files")]
  A -->|"structured output,<br/>cited passages only"| G["Gemini on Vertex AI"]
  A -->|"embeddings for retrieval"| E["Vertex AI embeddings"]
```

- **Every model call goes through the backend.** The browser never holds a
  model credential.
- **Retrieval:** uploads are parsed into passages and embedded. Only the
  student's own relevant passages are sent to the model.
- **Checked output:** every model reply must match a schema, and a shared
  validator drops anything whose citation is not a real passage the student owns.

`docker-compose.prod.yml` is the production stack. It expects prebuilt images.

## Tests

```bash
cd frontend
npm ci
npm test
npm run build
```

Backend tests are in `backend/tests` and run with `pytest`. The AI evaluation
cases are in [`eval/`](eval/README.md), with results in
[docs/evaluation.md](docs/evaluation.md). Evaluation data is synthetic.

## Team

Built by Ray Wang, Kerimcan Turkucu, Yuthika Goel and Bill Zhang for CS 639
(Fall 2026) at UW–Madison.

## Credits

- **Model:** Google Gemini and `text-embedding-005` on Vertex AI.
- **Main libraries:** FastAPI, SQLAlchemy, Pydantic, React, Vite, React Flow, d3-force.
- **Duck illustrations:** generated with ChatGPT by Yuthika Goel.
- **AI assistants used to build it:** Claude Code, Codex and ChatGPT.
