---
name: rust-backend-no-cargo
description: >-
  Rust backend development discipline for low-RAM machines without a local cargo/rustc toolchain.
  Use when editing Rust crates, Axum endpoints, DTOs, services, or tests in workspaces verified via JS static gates and CI.
---

# Rust Backend (No Local Cargo)

This machine has **no local `rustc`/`cargo` toolchain** (and only 8 GB RAM — never attempt local Rust builds or spawn `rust-analyzer`). All local verification uses fast Node.js static gates; compilation & `cargo clippy -D warnings` run on GitHub Actions CI.

## Non-Negotiable Rules
1. **Never run `cargo`, `rustc`, or `rust-analyzer` locally.**
2. **Always run local static gates after every Rust edit**:
   - `node scripts/local-rust-check.mjs --quiet-heuristics` (must exit 0, `hard=0`)
   - `node scripts/check-logging-boundaries.mjs` (if present)
   - `node --test tests/api-v1-routes-contract.test.mjs` (whenever touching `/api/v1` routes)
3. **Write CI-first-pass clippy-clean Rust (`-D warnings`)**:
   - Zero unused imports, unused variables, dead private functions, or needless `return`.
   - Zero `unwrap()` / `expect()` in production request paths; propagate typed errors (`Result<T, E>`).
   - Keep `#[cfg(test)] mod tests` at the **end** of the file (items after tests trigger clippy `items_after_test_module`).
   - Do not write `&'static str` on `const` if redundant (`redundant_static_lifetimes` where applicable), follow snake_case / UpperCamelCase strictly.
   - Do not combine `#[test]` and `#[tokio::test]` on the same function.
4. **Respect Crate Dependency Direction**:
   - `tt-domain` (pure logic, NO IO, NO `tokio`) ← `tt-ports` (traits) ← `tt-application` (services & DTOs) ← `tt-adapter-*` (concrete IO) ← host (`rusttavern`: axum routes, composition, glue).
   - Never add circular crate dependencies or leak IO/HTTP types into domain/application layers.
5. **Pure Logic + Deterministic Tests**:
   - Separate pure state machines / formatters / parsers from thin async IO shells so logic can be unit-tested with deterministic fakes (in-memory repos, char-count tokenizers, fake gateways).
   - For tricky logic bugs without `cargo`, mirror the pure Rust function line-by-line in a temporary JS script and run edge cases with `node` before committing.
6. **Safe Automated Edits**:
   - Prefer the `edit` tool over ad-hoc shell scripts. If using JS `String.prototype.replace(a, b)`, ALWAYS pass a callback `s.replace(a, () => b)` so `$$`/`$&`/`$1` never corrupt Rust code.
7. **DTO & `ts-rs` Discipline**:
   - Keep request/response DTOs clean, explicit, and serde-consistent so `ts-rs` exports clean TypeScript types without hand-maintained duplicates.
