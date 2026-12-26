---
name: game-dev-h5-modding
description: >-
  General game engineering covering H5 mini-games (Canvas/WebGL/Phaser/PixiJS), game modding,
  porting, and binary archive unpacking/repacking. Use on game prototypes, ports, mods, or asset pipelines.
---

# Game Engineering: H5 Mini-Games, Modding, Porting & Unpacking

## 1. H5 Mini-Games & Remakes (Canvas 2D / WebGL / Phaser / PixiJS)
- **Decoupled Fixed-Timestep Engine**: Separate pure simulation (`step(dt)` at fixed `1/60s` with clamped `maxDt <= 0.05s` to prevent spiral-of-death on tab switch) from rendering (`render(ctx, alpha)`) and input (`InputState`).
- **Deterministic & Testable Core**: Keep game rules, collision math, RNG (seeded PRNG), scoring, and state machines (`Title -> Playing -> Paused -> GameOver`) in pure TS/JS modules testable via Vitest/Node without a DOM.
- **HiDPI, Responsive & Controls**: Handle `devicePixelRatio` crisp canvas scaling, support both keyboard/mouse AND touch/mobile controls cleanly, manage audio unlock on first user gesture, and never leak `requestAnimationFrame` loops or listeners.
- **Asset Integration**: Expect pre-generated sprites/tiles/icons/backgrounds from the Leader (e.g., via Nano Banana) at exact paths declared in the brief; preload cleanly with fallback procedural shapes so the game stays runnable even if an optional asset is missing.

## 2. Game Modding & Porting
- **Minimal-Invasive Patches**: Prefer clean hook/event/config injection or modular mod entrypoints over duplicating huge upstream source files. Isolate mod state cleanly so game updates do not silently corrupt saves.
- **Save / Protocol Compatibility**: Preserve exact version headers, field ordering, and backward-compatible defaults when porting save formats, configs, or network structs.
- **Platform Porting**: Isolate platform-specific IO (filesystem case-sensitivity, path separators, endianness, input mapping, frame pacing, audio backend) behind a thin platform adapter module.

## 3. Binary Unpacking, Parsing & Repacking
- **Never Guess Offsets Blindly**: Always inspect magic bytes, endianness (`LE`/`BE`), header sizes, string encodings (UTF-8 / Shift-JIS / GBK / UTF-16LE), alignment/padding, and compression signatures (zlib `78 9C`, zstd `28 B5 2F FD`, LZ4, gzip) first.
- **Byte-Exact Roundtrip Verification**: Every unpacker/repacker MUST include a roundtrip test (`unpack -> repack -> compare SHA-256 or semantic equivalence`) on a small fixture slice and bounds-check every offset/length before slicing to prevent OOM or crashes.
- Use `DataView` / `Buffer` (Node/TS), `struct` / `memoryview` (Python), or explicit `nom` / byte-cursor helpers (Rust) with zero unsafe pointer casts.
