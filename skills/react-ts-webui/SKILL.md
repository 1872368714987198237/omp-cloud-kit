---
name: react-ts-webui
description: >-
  React 19 + TypeScript strict WebUI engineering standards with FSD layering, fine-grained state,
  virtualized rendering, and low-RAM local verification discipline.
---

# React + TypeScript WebUI Engineering

Combine this skill with the installed Vercel React skills (`react-best-practices`, `composition-patterns`, `web-design-guidelines`).

## Architecture & Guardrails
1. **Strict FSD Layering**: Dependency direction MUST flow strictly downward:
   `app` → `pages` → `features` → `entities` → `shared`.
   - Features MUST NOT import from other features.
   - HTTP/SSE requests MUST go through the feature/entity `api.ts` boundary — never raw `fetch` scattered in UI components.
2. **File Size & Decomposition**:
   - Target **≤ 250 lines per file**. Split pure helpers, hooks, sub-components, and styles cleanly before a file bloats.
3. **TypeScript Strictness & Generated Types**:
   - Zero `any` in production code (use `unknown` + narrowing or discriminated unions).
   - Consume backend-generated types (`ts-rs` / `web/src/generated/`) rather than duplicating API contracts by hand.
4. **State & Render Performance**:
   - Use fine-grained local state (`useState` / `useReducer`) and small scoped stores (e.g., Zustand selectors) — NEVER one monolithic global store that re-renders the whole chat tree on every streaming delta.
   - Virtualize long message/item lists (e.g., `@tanstack/react-virtual`); keep streaming updates isolated to the active message row.
   - Respect backend ownership: never re-implement server-owned Markdown, regex pipelines, or prompt assembly in the browser.
5. **Low-RAM Verification Discipline (8 GB PC)**:
   - Run lightweight, one-shot checks (`npx tsc --noEmit`, `npx vitest run <target>`, guardrail scripts).
   - Never leave background dev servers, watch processes, or headless browsers running after completing a task.
