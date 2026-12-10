# Night Watch — Byte City AI Hackathon (Mission 01)

Real-time fraud rule engine HTTP service for Byte City Bank (RUET CSE Fest 2K27).

## Project Structure
```text
.
├── Dockerfile           # Container image (node:20-slim) for Railway deployment
├── .dockerignore        # Excludes local artifacts and secrets from image
├── .env.example         # Environment variable template
├── package.json         # Scripts and dependencies
├── src/
│   ├── index.js         # Express 5 HTTP server (GET /health, POST /decide, JSON error middleware)
│   ├── engine.js        # Per-session sequencer, gap_timeout_ms, idempotency, ledger, holds, freeze & verdicts
│   ├── validator.js     # Strict §7/§8.4 request validation (400/409 error codes) & payload canonicalization
│   ├── compiler.js      # Hybrid English-to-AST rule compiler (Gemini 3.5 Flash + deterministic §1.7 fallback + cache)
│   ├── ruleEngine.js    # Strict Rule Language §1.2–§1.5 AST evaluator, priority/id ordering & facts filtering
│   └── features.js      # All 8 built-in facts and all Keyword Table §2 f.* features in Dhaka time (UTC+06:00)
└── tests/
    ├── run_tests.js     # Night 0 replay + validation, idempotency, gap timeout, verdicts & isolation tests
    └── stress_test.js   # 50-request concurrent stampede, 5-session chaos burst, multi-gap & edge-case matrix
```

## Tech Stack
- **Runtime:** Node.js 20 (ESM)
- **HTTP Framework:** Express 5 (`express`)
- **Configuration:** `dotenv`
- **State & Concurrency:** Isolated in-memory per-`session_id` ledger, arrival-timestamp sequence buffer (`gap_timeout_ms`), in-flight deduplication, and idempotency store
- **Rule Compilation:** Hybrid English-to-AST compiler using **Google Gemini API (`gemini-3.5-flash`)** via OpenAI-compatible `/chat/completions` (with ruleset batching, `reasoning_effort: "none"`, and rule-text caching), backed by an in-process deterministic Rule Language §1.7 parser fallback
- **Containerization / Hosting:** Docker (`node:20-slim`) deployed on Railway

## Setup & Run Locally
```bash
npm install
cp .env.example .env
# Set LLM_BASE_URL, LLM_API_KEY, LLM_MODEL in .env (optional; deterministic fallback works without it)
npm start
```

### Environment Variables
- `PORT` — Listening port (defaults to `3000`; Railway injects this automatically)
- `LLM_BASE_URL` — OpenAI-compatible API base URL (e.g. `https://generativelanguage.googleapis.com/v1beta/openai`)
- `LLM_API_KEY` — API key for rule compilation
- `LLM_MODEL` — Model ID (e.g. `gemini-3.5-flash`)

### Docker Run
```bash
docker build -t night-watch .
docker run -p 3000:3000 -e LLM_BASE_URL=... -e LLM_API_KEY=... -e LLM_MODEL=gemini-3.5-flash night-watch
```

## API Endpoints
- `GET /health` → `200 {"status":"ok"}`
- `POST /decide` → Accepts a Night Watch event JSON and returns the synchronous decision JSON (`APPROVE`, `HOLD`, `DECLINE`, `ACK`) or spec error (`400`, `409`, `422`).

## Run Tests
```bash
npm test
```
Runs both `tests/run_tests.js` (including exact replay of Night 0) and `tests/stress_test.js` (50-request concurrent stampedes and edge-case matrix).

## Credits, Open-Source Libraries & AI Tools Used
- **Open-Source Libraries & Runtime:**
  - [Node.js](https://nodejs.org/) (v20)
  - [Express](https://expressjs.com/) (`^5.1.0`)
  - [dotenv](https://github.com/motdotla/dotenv) (`^16.4.7`)
  - [Docker](https://www.docker.com/) (`node:20-slim` base image)
- **Hosted AI API & Models:**
  - **Google Gemini API (`gemini-3.5-flash`)** — used for translating spoken-English fraud rules into compiled JSON ASTs.
- **AI Coding Assistants:**
  - **Antigravity** — used for architecture design, implementation, debugging, and automated test generation during the build window.
