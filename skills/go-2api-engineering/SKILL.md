---
name: go-2api-engineering
description: >-
  Production Go engineering standards for high-concurrency HTTP/SSE reverse proxies, 2api gateways,
  CLI utilities, and Termux ARM64 single-binary cross-compilation. Use when editing .go files or go.mod.
---

# Go Engineering & High-Concurrency 2api Gateways

## 1. Memory & CPU Efficiency (Reverse Proxy / Streaming)
- **Never buffer large requests/responses into RAM twice**: Stream HTTP bodies with `io.Copy` / pooled `[]byte` buffers (`sync.Pool`), and use `bufio.Scanner` with an explicit bounded max buffer or `bufio.Reader.ReadBytes('\n')` for SSE lines (handles arbitrarily long lines cleanly without silent token truncation).
- **Avoid per-chunk allocations**: Reuse `bytes.Buffer` / `strings.Builder`; never decode huge base64 image payloads repeatedly or copy entire 200K-token JSON payloads per retry when pre-serialized bytes can be reused via `bytes.NewReader(payload)`.
- **Explicit HTTP Transport Hygiene**: Always configure `http.Transport` with sensible `MaxIdleConns`, `MaxIdleConnsPerHost`, `IdleConnTimeout`, `ResponseHeaderTimeout`, and ALWAYS drain & `resp.Body.Close()` so connections and goroutines never leak.
- **Client Disconnect = Immediate Upstream Abort**: Always pass `r.Context()` into `http.NewRequestWithContext` so client cancellation immediately tears down upstream streams and saves API quota.

## 2. Concurrency & Race Safety
- Protect shared state (key pools, proxy node health, token stats) with narrow `sync.RWMutex` scopes or `atomic` types; never hold locks across network I/O.
- Bound background goroutines with a root `context.Context` and `sync.WaitGroup` for clean graceful shutdown.
- Always propagate wrapped errors (`fmt.Errorf("...: %w", err)`) and classify retryable (429/5xx/network EOF) vs fatal (400/401/403) errors cleanly.

## 3. Logging, Timezone & Cross-Platform Deployment
- Keep logs structured, concise, and timezone-aware (honor `TZ=Asia/Shanghai` or explicit `time.LoadLocation` with safe fixed-zone UTC+8 fallback when tzdata is absent on Android/Termux — or import `_ "time/tzdata"`).
- **Termux / Android ARM64 Cross-Compile (`GOOS=linux GOARCH=arm64 CGO_ENABLED=0`)**:
  - Use pure-Go net resolver (`CGO_ENABLED=0`) with explicit DNS fallback / Termux CA bundle support (`/data/data/com.termux/files/usr/etc/tls/cert.pem`) when system `/etc/ssl/certs` is unavailable.
  - Embed zero-framework admin console static assets via `//go:embed` for clean single-binary deployment.

## 4. Mandatory Verification Before Done
Run targeted one-shot checks (no watch daemons):
```bash
go vet ./...
go test -race ./...
go build ./...
```
