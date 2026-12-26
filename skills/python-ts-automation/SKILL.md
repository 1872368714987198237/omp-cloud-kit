---
name: python-ts-automation
description: >-
  Modern Python 3.13+ (uv, type hints, pytest, httpx/asyncio) and Node/TypeScript CLI/automation
  script engineering standards. Use when writing Python tools, scrapers, proxies, or TS/JS utilities.
---

# Python & TypeScript Automation Engineering

## 1. Python 3.13+ Standards
- Prefer `uv` (`uv run`, `uv sync`, `pyproject.toml`) over ad-hoc global `pip install`.
- Write strict modern type hints (`list[str]`, `dict[str, Any]`, `X | None`, `@dataclass(slots=True)` / Pydantic v2 models).
- Always set explicit timeouts on every network call (`httpx.AsyncClient(timeout=...)`, `requests.get(..., timeout=15)`), close resources with `with`/`async with`, and handle encoding explicitly (`encoding="utf-8"` — critical on Windows where default locale may be GBK/CP936!).
- Structure CLI tools cleanly with `argparse`/`typer`, exit codes, and pure testable functions separated from CLI entrypoints.
- Verify with `python -m py_compile <files>` and `pytest` (one-shot).

## 2. TypeScript / Node.js Utility Standards
- Prefer zero-dependency Node built-ins (`node:fs`, `node:path`, `node:http`, `node:test`, `node:crypto`) for lightweight scripts & CLIs.
- Always normalize Windows/POSIX paths via `node:path` and avoid shell-quoting bugs by using `execFile` / `spawn` with argument arrays rather than string concatenation.
- Guard against `$` replacement pitfalls: when using `str.replace(target, replacement)` on arbitrary text/code, pass a callback `() => replacement`.
- Verify with `node --check` / `npx tsc --noEmit` / `node --test` or `vitest run`.
