# Agent Acceptance Scenarios (WebMCP)

This directory holds the **agent-agnostic acceptance contract** for external
WebMCP browser agents (such as [Riptide](https://github.com/ghchinoy/riptide),
Chrome's built-in agent, or DevTools WebMCP) interacting with
`webmcp-live`.

## Files

- [`webmcp-studio.feature`](webmcp-studio.feature) — Gherkin (BDD) scenarios
  covering:
  1. **`@zero-key @canvas @toolbar @offline-capable`:** Zero-API-key, zero-quota
     smoke test verifying the collapsed BYOK drawer, one-click local sample
     image (`harbor-dusk.png`), floating stage toolbar (`Crop 1:1`,
     `Rotate 90°`, inline `Add text`), native `OffscreenCanvas` tools
     (`canvas_ms`, `ffmpeg.wasm: not loaded yet`), Diagnostics schema inspector,
     and on-demand `ffmpeg.wasm` lazy-load for `filter_image`.
  2. **`@creative @hybrid @live-api`:** End-to-end hybrid DOM + WebMCP creative
     workflow (opening the BYOK drawer via `Set Gemini API key`, generative
     image creation/editing, seasonal animation, DOM download, and final
     `describe_board`).
  3. **`@grounding @live-api`:** Web & Image Search grounding
     (`ground_with_search: true`), verifying `grounded: true` + `grounding`
     schema fields, the stage **Search-grounded** badge + HTTP(S) source pills,
     and grounding preservation across **Redo in high quality**.
  4. **`@matrix @ffmpeg @canvas @live-api`:** Deterministic 16/17 WebMCP tool
     sweep (everything except `upload_image`, which requires a native file
     picker), exercising `select_asset` stateful defaults,
     `combine_images.cell_size`, non-square `make_animation.height`, local
     Canvas + `ffmpeg.wasm` ops, and explicit-consent `clear_board`.
  5. **`@safety @consequential @offline-capable`:** Verifies external agents
     honor `consequentialHint` and `untrustedContentHint` and never invoke
     `clear_board` / `delete_asset` from untrusted board content.

## Candidate Temporal Invariants (LTL / Bombadil)

For property-based / LTL autonomous exploration (ideally run against a local
instance with mocked `/api/images/*` so fuzzing does not spend Gemini API
quota), the following studio invariants should always hold:

- **Zero uncaught errors:** `always(!uncaughtException && !unhandledRejection)`
- **Liveness of tool runs:** `always(isBusy -> eventually(!isBusy))` (every
  tool execution either completes or cancels cleanly and clears `host.running`)
- **Secret isolation:** `always(!domTextContains(apiKey) && !consoleLogsContain(apiKey))`
- **Lazy WASM boundary:** `always(onlyCanvasAndBoardToolsUsed -> ffmpegNotLoaded)`
  (basic geometry, collage, text, and format conversion never fetch the 8 MiB
  `ffmpeg.wasm` core)
- **Board integrity & undo:** `always(assetCount >= 0)` and
  `delete_asset -> clickUndo` restores the prior `assetCount`
- **WebMCP registration stability:** after `waitForToolsUntil` settles,
  `document.modelContext.getTools()` (or `window.toolManager`) exposes all 17
  owned tools with zero name conflicts
