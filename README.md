# Night Watch — Byte City AI Hackathon (Mission 01)

Real-time fraud rule engine HTTP service for Byte City Bank (RUET CSE Fest 2K27).

## Tech Stack
- **Runtime:** Node.js 20 (ESM)
- **HTTP Framework:** Express 5
- **State & Concurrency:** Isolated in-memory per-`session_id` ledger, sequence buffer (`gap_timeout_ms`), and idempotency store
- **Rule Compilation:** Hybrid English-to-AST compiler (OpenAI-compatible LLM via `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` with deterministic Rule Language §1.7 parser fallback and text cache)
- **Containerization / Hosting:** Docker (`node:20-slim`) on Railway

## Setup & Run Locally
```bash
npm install
cp .env.example .env
# Optionally set LLM_BASE_URL, LLM_API_KEY, LLM_MODEL in .env
npm start
```

## Endpoints
- `GET /health` → `200 {"status":"ok"}`
- `POST /decide` → Accepts Night Watch event JSON and returns synchronous decision JSON (`APPROVE`, `HOLD`, `DECLINE`, `ACK`) or spec error (`400`, `409`, `422`).

## Run Tests
```bash
npm test
```

## AI Tools & Models Used
- Antigravity (AI coding assistant) used for architecture, implementation, and verification during the build window.
- Optional OpenAI-compatible LLM (`LLM_MODEL`) for translating natural-English rule texts into compiled rule ASTs, backed by an in-process deterministic parser fallback.
