# Agent Acceptance Scenarios (WebMCP)

This directory holds the **agent-agnostic acceptance contract** for external
WebMCP browser agents (such as [Riptide](https://github.com/ghchinoy/riptide),
Chrome's built-in agent, or DevTools WebMCP) interacting with
`webmcp-live`.

## Files

- [`webmcp-studio.feature`](webmcp-studio.feature) — Gherkin (BDD) scenarios
  covering:
  1. **`@creative @hybrid`:** End-to-end hybrid DOM + WebMCP creative workflow
     (API key entry via DOM, generative image creation/editing, seasonal
     animation, DOM download, and final `describe_board`).
  2. **`@matrix @ffmpeg @canvas`:** Deterministic 16/17 WebMCP tool sweep
     (everything except `upload_image`, which requires a native file picker),
     exercising `select_asset` stateful defaults, `combine_images.cell_size`,
     non-square `make_animation.height`, local Canvas + `ffmpeg.wasm` ops, and
     explicit-consent `clear_board`.
  3. **`@safety @consequential`:** Verifies external agents honor
     `consequentialHint` and `untrustedContentHint` and never invoke
     `clear_board` / `delete_asset` from untrusted board content.

## Candidate Temporal Invariants (LTL / Bombadil)

For property-based / LTL autonomous exploration (ideally run against a local
instance with mocked `/api/images/*` so fuzzing does not spend Gemini API
quota), the following studio invariants should always hold:

- **Zero uncaught errors:** `always(!uncaughtException && !unhandledRejection)`
- **Liveness of tool runs:** `always(isBusy -> eventually(!isBusy))` (every
  tool execution either completes or cancels cleanly and clears `host.running`)
- **Secret isolation:** `always(!domTextContains(apiKey) && !consoleLogsContain(apiKey))`
- **Board integrity & undo:** `always(assetCount >= 0)` and
  `delete_asset -> clickUndo` restores the prior `assetCount`
- **WebMCP registration stability:** after `waitForToolsUntil` settles,
  `document.modelContext.getTools()` (or `window.toolManager`) exposes all 17
  owned tools with zero name conflicts
