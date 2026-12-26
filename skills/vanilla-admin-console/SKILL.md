---
name: vanilla-admin-console
description: >-
  Zero-framework single-page HTML/CSS/ES-Module Admin Console standards for 2api gateways and local
  tools (config editing, live log viewer, model/key/proxy pool status, usage stats). Use when building
  lightweight embedded web consoles without React or bundlers.
---

# Zero-Framework Admin Console Engineering (2api Style)

Build crisp, fast, zero-dependency consoles designed to be served directly or embedded (`include_str!` / `//go:embed`) into single-binary Rust/Go services with **zero build step**.

## 1. Structure & Zero-Bloat Hygiene
- Use clean semantic HTML5 + modern native CSS (CSS custom properties, Grid/Flexbox, `color-scheme: dark light`) + native ES Modules (`<script type="module">`) — **zero npm/webpack/CDN dependencies** so it works 100% offline on localhost or Android/Termux LAN.
- Separate concerns cleanly: single self-contained `index.html` for tiny tools (≤ 400 lines), or `console/{index.html, style.css, app.js}` when multi-tab (Config / Logs / Stats / Keys / Nodes).
- **Security**: Escape all dynamic text via `textContent` (never interpolate untrusted logs/JSON into `innerHTML`); store admin token in `sessionStorage` or user-entered header input; mask API keys/cookies in UI inputs (`type="password"` with reveal toggle).

## 2. Core 2api Console UX Patterns
- **Config Editor**: Structured form controls for common fields (port, thinking level, retry count, proxy URL, region rotation) PLUS a validated raw YAML/JSON drawer with diff/save toast and clear backend validation error banners.
- **Live Logs**: Ring-buffered DOM list (cap rendered rows to e.g. 500 entries so memory never leaks!), level filter (`INFO`/`WARN`/`ERROR`), search filter, pause/auto-scroll toggle, and one-click clear/copy. Support SSE (`EventSource`) or clean polling with backoff.
- **Metrics & Pool Health**: Crisp KPI strip (requests, error rate, active streams, token throughput, healthy/benched nodes/keys), compact tabular breakdown with monotonic tabular numerals (`font-variant-numeric: tabular-nums`), and instant manual probe / reset actions.

## 3. Visual Polish Without Frameworks
- High-contrast dark-first operational aesthetic (slate/zinc surfaces, subtle 1px borders, crisp semantic status dots: emerald ok / amber warn / rose error, monospace for keys/logs/latency).
- Responsive layout that works cleanly on both desktop browser and mobile screen (since 2api binaries often run on Termux Android!).

## 4. Verification
- Check JS syntax with `node --check <file.js>` (or extract inline `<script>` to syntax-check) and verify all API endpoints/JSON fields match the backend's frozen contract exactly.
