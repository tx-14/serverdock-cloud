# ServerDock Cloud

Cloud session registry + remote Minecraft protocol worker for the ServerDock
Fabric mod (Minecraft 1.21.11). See [DESIGN.md](DESIGN.md) for the full
architecture, feasibility analysis, and honest limitations.

## Components

- `backend/` — zero-dependency Node REST registry (`GET /health`,
  `/api/v1/sessions/*`). Token-protected via `BACKEND_API_TOKEN`.
- `worker/` — independent Minecraft protocol client (`minecraft-protocol`)
  that can hold a real TCP session to a Minecraft server from the cloud.
- `mod/` — Fabric client mod reconstructed from the ServerDock 1.0.0-beta.7
  jar (intermediary → Yarn rename) with optional cloud metadata sync.

## Honest summary

A Minecraft TCP connection cannot be moved between machines. Sessions only
survive the local PC while the remote worker process itself holds its own
connection. The backend alone is a session-metadata registry.

## Local tests

```bash
cd backend && npm test
cd ../worker && npm install && npm test
cd ../mod && ./gradlew build
```
