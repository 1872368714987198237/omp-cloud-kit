---
name: rust-backend-cloud
description: >-
  Rust backend development discipline for cloud Linux environments with a real cargo/rustc/clippy toolchain.
  Use when editing Rust crates, Axum endpoints, DTOs, services, or tests in workspaces with real cargo available.
---

# Rust Backend (Cloud Cargo Toolchain)

This cloud Linux environment has a real `rustc`/`cargo`/`clippy` toolchain and abundant RAM.

## Non-Negotiable Rules
1. **Share Cargo Target Cache Across Worktrees**:
   - Always export `CARGO_TARGET_DIR=/home/antigravity/RustTavern/target` (or the main repo's `target/`) so parallel worktrees reuse compiled dependencies and run incremental checks in seconds.
   - Never modify Cargo profiles or linker configs (would invalidate all crate caches).
2. **Always Verify With Real Cargo Before Finishing**:
   - Run targeted `cargo clippy -p <crate> --all-targets -- -D warnings` and `cargo test -p <crate>` while iterating.
   - Before final handoff on your slice, ensure `cargo clippy --workspace --all-targets --keep-going -- -D warnings` (or your affected crates) has **0 warnings and 0 errors**.
3. **Respect Crate Dependency Direction**:
   - `tt-domain` (pure logic, NO IO, NO `tokio`) ← `tt-ports` (traits) ← `tt-application` (services & DTOs) ← `tt-adapter-*` (concrete IO) ← host (`rusttavern`: axum routes, composition, glue).
   - Never add circular crate dependencies or leak IO/HTTP types into domain/application layers.
4. **Clippy `-D warnings` & Idiomatic Rust Hygiene**:
   - Zero unused imports/variables, zero `unwrap()`/`expect()` on production request paths, keep `#[cfg(test)] mod tests` at the end of files, never stack `#[test]` with `#[tokio::test]`.
   - Separate pure state machines / formatters / parsers from thin async IO shells so logic has fast deterministic unit tests.
5. **DTO & `ts-rs` Discipline**:
   - Keep `/api/v1` request/response DTOs clean, explicit, and serde-consistent so `ts-rs` exports clean TypeScript types to `web/src/generated/`.
