# Contributing

Thank you for your interest in DevLogs MCP!  This document explains how to
set up your development environment, run the tests, and submit a pull request.

---

## Prerequisites

- Node.js ≥ 18
- VS Code ≥ 1.85
- Git

---

## Setup

```bash
git clone https://github.com/your-org/devlogs-mcp
cd devlogs-mcp
npm install
```

Compile TypeScript in watch mode during development:

```bash
npm run watch
```

Press **F5** in VS Code to launch the Extension Development Host with the
extension loaded.

---

## Running the tests

### Unit + integration tests (no VS Code instance needed)

```bash
npm test
```

Runs `logStore.test.ts`, `logCollector.test.ts`, and `mcpServer.test.ts`
under plain Mocha.  Should complete in under 5 seconds.

### VS Code extension tests

```bash
npm run test:extension
```

Downloads a VS Code instance (cached after the first run), loads the
extension, and runs `extension.test.ts`.

### Watch mode (unit tests only)

```bash
npm run test:watch
```

---

## Project structure

```
src/
 ├── extension.ts       — VS Code entry point
 ├── logStore.ts        — ring-buffer store
 ├── logCollector.ts    — Output channel + console interceptors
 ├── mcpServer.ts       — MCP HTTP/SSE server
 ├── webviewBridge.ts   — webview JS injection + message handler
 └── test/
      ├── index.ts           — Mocha runner
      ├── logStore.test.ts
      ├── logCollector.test.ts
      ├── mcpServer.test.ts
      └── extension.test.ts  — vscode-test suite
docs/
 ├── ARCHITECTURE.md    — internals deep-dive
 └── CONTRIBUTING.md    — this file
```

---

## Code style

- TypeScript strict mode is enabled — no `any` without a comment explaining why.
- Every exported function and interface must have a JSDoc comment.
- Test descriptions follow the pattern `module — behaviour`:
  e.g. `logStore — query filters`.
- Keep functions small.  If a function is longer than ~40 lines it probably
  needs splitting.

---

## Adding a new MCP tool

1. Add the tool definition to the `TOOLS` array in `mcpServer.ts`.
2. Add a `case` to `executeTool()` in the same file.
3. Add at least one test in `mcpServer.test.ts`.
4. Document the tool in `README.md` under "MCP Tools".

---

## Submitting a pull request

1. Fork the repo and create a branch: `git checkout -b feat/my-feature`.
2. Make your changes.
3. Run `npm test` and ensure all tests pass.
4. Run `npm run lint` and fix any issues.
5. Open a PR with a clear description of what changed and why.

---

## Releasing

Version bumps follow [Semantic Versioning](https://semver.org/):

- **patch** — bug fixes, no API changes
- **minor** — new MCP tools or settings, backwards-compatible
- **major** — breaking changes to the MCP tool interface or configuration keys

Update `CHANGELOG.md` before tagging a release.
