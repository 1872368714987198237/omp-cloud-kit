---
name: react-ts-webui
description: >-
  Universal React 19 + TypeScript strict WebUI engineering standards with clean layered architecture,
  fine-grained state, virtualized rendering, and lightweight one-shot verification.
---

# React + TypeScript WebUI Engineering

Combine this skill with the installed Vercel React skills (`react-best-practices`, `composition-patterns`, `web-design-guidelines`).

## 1. Layered Modular Architecture
- Respect the repository's existing layering (FSD `app -> pages -> features -> entities -> shared` when present, or feature-sliced `src/features/*` + `src/shared/*`).
- Dependencies flow strictly downward; sibling features MUST NOT cross-import internal files.
- Route all HTTP/SSE/WebSocket calls through dedicated `api.ts` / client modules — never scatter raw `fetch` calls inside presentational components.

## 2. File Size & TypeScript Strictness
- Target **≤ 250 lines per file**; split pure helpers, custom hooks, sub-components, and styles cleanly before files bloat.
- **Zero `any`** in production code: use `unknown` + type guards, discriminated unions, and backend-generated DTO types (`ts-rs` / OpenAPI) instead of hand-duplicating API contracts.
- Keep pure data transforms and state reducers decoupled from React DOM so they can be unit-tested deterministically.

## 3. State & Render Performance
- Prefer local state (`useState`/`useReducer`) and fine-grained store selectors (e.g., Zustand `useStore((s) => s.field)` with shallow equality) — NEVER subscribe an entire page tree to a fast-changing streaming store.
- Virtualize long lists/chat timelines (`@tanstack/react-virtual`); isolate streaming text updates to the active row.
- Clean up all `EventSource`, `WebSocket`, `AbortController`, timers, and event listeners in `useEffect` teardown.

## 4. One-Shot Verification Discipline
- Run lightweight, one-shot checks (`npx tsc --noEmit`, `npx vitest run <target>`, project lint/build scripts).
- NEVER leave background watch servers (`vite`, `vitest --watch`, `tsc --watch`) or headless browsers running when finishing a turn.
