# AGENTS.md

## Project Goal

This Orca plugin exists to give Android developers transitioning from **Android Studio** to **Orca** a **seamless, intuitive, and familiar** development experience.

Every feature, shortcut, UI flow, and default should feel immediately natural to someone with Android Studio / IntelliJ IDEA muscle memory.

## Product & UX Principles

- **Familiarity first**: Follow Android Studio / IntelliJ conventions for keybindings (e.g. `Cmd+B` / `Cmd+Click` Go to Definition, `Alt+F7` Find Usages, `Cmd+Alt+B` Implementations, `Ctrl+Alt+H` Call Hierarchy), terminology, and navigation behavior.
- **Seamless & zero-friction**: Prefer automatic detection and sensible defaults (such as auto-detecting a full JDK with `jlink` for Android Gradle Plugin's `JdkImageTransform`, or sharing a single warm `kotlin-lsp --multi-client` daemon across the editor and agents) over manual configuration.
- **Intuitive workflows**: Keep editor interactions, popups, panels, and diagnostics predictable, responsive, and easy to discover without fighting the tool.

## Repository Structure

- `orca-plugin.json` — Orca plugin manifest (custom editor, panel, status bar, commands, settings, bundled MCP server).
- `src/worker.ts` — Trusted worker entrypoint managing the `kotlin-lsp` lifecycle and editor/panel RPC.
- `src/panel.tsx` — Sidebar panel UI (usages, callers, workspace symbols, diagnostics, daemon controls).
- `src/lsp/` — LSP client and daemon management.
- `src/protocol.ts` & `src/navigation.ts` — Shared protocol types and navigation helpers.
- `editor/` — Custom `.kt` / `.kts` CodeMirror 6 editor (`index.html`, `main.ts`, `vendor/`).
- `mcp/server.mjs` — Bundled MCP server exposing semantic Kotlin tools backed by the shared daemon.

## Verification

Run these checks after making changes:

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
