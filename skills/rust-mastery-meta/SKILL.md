---
name: rust-mastery-meta
description: >-
  Elite Rust engineering meta-cognition, borrow-checker & async/Send root-cause decision trees,
  clean IR/proxy architecture, and dual-mode verification (auto-adapts to local no-cargo static
  gates vs. cloud cargo/clippy). Use alongside `rust-skills` on every Rust project.
---

# Rust Mastery Meta-Cognition & Dual-Mode Engineering

Pair this skill with the installed `rust-skills` (268 granular rules across 26 categories; Rust 1.100 / 2024 edition). Consult specific `rules/<id>.md` files inside `~/.omp/agent/skills/rust-skills/rules/` when tackling tricky ownership, async, serde, or unsafe questions.

## 1. Three-Layer Meta-Cognition (Never Band-Aid Compiler Errors)
When hitting a Rust compiler/borrow-checker error, trace **top-down** before touching code:
1. **Layer 1 — Domain & Data-Flow Invariant**: Who genuinely owns this data? What is its lifecycle? Does this boundary cross threads/tasks/FFI?
2. **Layer 2 — Architecture & Type Choice**: Should this be an owned value, borrowed slice (`&str`/`&[T]`), `Cow<'_, str>`, `Arc<T>`, typestate enum, or pure-core/thin-IO split?
3. **Layer 3 — Language Mechanics**: Exact trait bounds (`Send + Sync + 'static`), lifetime elision, `Pin`, or drop order.

**Banned Anti-Patterns**:
- NEVER silence E0382/E0502/E0597 with blind `.clone()`, `Arc<Mutex<_>>` everywhere, or `unsafe`.
- NEVER use `.unwrap()` / `.expect()` on runtime/network/user-input paths (allowed only in tests or provably infallible compile-time invariants with a brief comment).
- NEVER hold `std::sync::MutexGuard` or `RefCell` borrows across `.await` points (extract/clone the tiny value in a `{ ... }` block before awaiting, or use `tokio::sync::RwLock`/`Mutex` only when truly needed across awaits).

## 2. Borrow-Checker & Async Root-Cause Decision Tree
| Error / Symptom | Root Fix (Do This) | Reject (Do Not Do This) |
| :--- | :--- | :--- |
| `E0382` use of moved value | Borrow (`&T` / `&str` / `&[u8]`) in read-only params; split struct fields for disjoint borrows; use `Cow<'_, str>` when mostly borrowed | Blind `.clone()` inside hot loops |
| `E0502` / `E0499` simultaneous mut & immut borrow | Narrow borrow scope with explicit block `{ ... }`, split struct into sub-structs, or pass field refs to helper fn instead of `&mut self` | Wrap whole struct in `RefCell` |
| `E0597` / `E0515` borrowed value does not live long enough | Return owned type (`String`/`Vec<T>`) or accept caller-owned buffer `&mut Vec<u8>` instead of returning ref to local | Sprinkle `'static` or `Box::leak` |
| Future is not `Send` in `tokio::spawn` | Drop non-`Send` guards (`MutexGuard`, `Rc`, `RefCell`) before `.await`; inspect `async fn` locals captured across yield points | Remove multithreading or add `unsafe impl Send` |
| `E0277` trait bound / orphan rule | Wrap foreign type in a newtype `struct MyType(Foreign)` or move trait to shared domain/ports crate | Copy-paste duplicate structs everywhere |

## 3. Clean Architecture & Streaming / Proxy Discipline
- **Pure IR Core + Thin Async IO Shell**: Keep protocol parsing (`parse.rs`), IR (`ir.rs`), request rewriting (`rewrite.rs`), state machines, and serializers pure and IO-free so 90% of logic is covered by fast deterministic unit tests with zero network calls.
- **Error Boundaries**: `thiserror` for typed library/domain errors; `anyhow` ONLY at binary `main`/CLI edge. Always preserve error context (`source`) and classify retryable (429/5xx/transport) vs fatal (400/401/403).
- **UTF-8 & Streaming Chunk Safety (CRITICAL)**:
  - NEVER decode arbitrary TCP/HTTP byte chunks directly with `String::from_utf8_lossy` mid-stream (splits multi-byte CJK/emoji into `U+FFFD`).
  - Buffer raw bytes (`Vec<u8>` / `BytesMut`) until a complete frame delimiter (`\n` for SSE/NDJSON) or maintain an explicit UTF-8 incomplete-tail buffer.
  - Every new streaming framer MUST include a brute-force chunk-split unit test cutting multibyte Chinese + emoji payloads at **every single byte offset** (`1..len`).
- **Explicit TLS & Single-Binary Hygiene**: On cross-compiled/Termux targets, configure `rustls` explicitly (never rely on system OpenSSL), respect client disconnect by aborting upstream futures, and bound in-memory buffers (explicit max frame/body caps).

## 4. Clippy `-D warnings` First-Pass Hygiene
Always write code that passes `cargo clippy --workspace --all-targets -- -D warnings` on the first compile:
- Zero unused imports, unused variables, dead private functions, or redundant `return`.
- Place `#[cfg(test)] mod tests` at the **very end** of each file (`items_after_test_module`).
- Never combine `#[test]` and `#[tokio::test]` on the same function.
- Prefer `&str` over `&String`, `&[T]` over `&Vec<T>`, `if let` / `let ... else`, and `is_empty()` over `len() == 0`.
- When deriving `Default`, do not conflict with custom `impl Default`.

## 5. Dual-Mode Verification (Auto-Detect Local vs. Cloud)
Check environment variable `SWARM_NO_CARGO` (or workspace tooling):
- **Mode A — Local PC (`SWARM_NO_CARGO=1`, NO local `cargo`)**:
  - **NEVER** invoke `cargo`, `rustc`, `rustup`, or `rust-analyzer` (blocked by `worker-guard`).
  - Run available fast static gates after every edit (e.g. `node scripts/local-rust-check.mjs --quiet-heuristics`, boundary/contract tests).
  - For subtle pure-logic edge cases, verify the algorithm with a tiny temporary Node/Python check before finalizing (and delete the temp script).
- **Mode B — Cloud / Linux (`SWARM_NO_CARGO=0`, real `cargo` present)**:
  - Share `CARGO_TARGET_DIR` with the main repo's `target/` across parallel worktrees so incremental checks finish in seconds; NEVER alter `[profile.*]` or linker configs.
  - Iterate with `cargo clippy -p <crate> --all-targets -- -D warnings` and `cargo test -p <crate>`; verify clean zero-warning builds before reporting done.
