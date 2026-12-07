# Repository Guidelines

## Project Structure & Module Organization

This TypeScript ESM project bridges Feishu/Lark with Claude Code, Codex, and ChatPage.

- `src/agent/`: agent adapters; `src/bot/`, `src/card/`, and `src/commands/`: messaging, rendering, and chat commands.
- `src/cli/`, `src/runtime/`, and `src/daemon/`: CLI, profile supervision, and OS services. Configuration and access controls live in `src/config/` and `src/policy/`.
- `web/src/`: React management console; `src/ui/`: console backend. `assets/` holds static images.
- `tests/`: unit, integration, process, and static contract suites; reusable fakes live in `tests/helpers/`.
- `dist/` and `src/ui/generated/` are generated outputs; edit their sources instead.

## Build, Test, and Development Commands

Use Node.js >=20.12.0 and pnpm 10.33.0 (`package.json`).

- `pnpm install`: install dependencies.
- `pnpm build`: build the Web console, CLI, and library.
- `pnpm dev`: watch TypeScript bundles; run `pnpm build:web` first and after console changes.
- `pnpm typecheck`: check backend/test types without emitting files.
- `pnpm test`: run all Vitest suites; its pretest hook builds the console.
- `node ./bin/lark-channel-bridge.mjs run --profile dev --agent codex`: run a foreground development bot.
- `pnpm ci:local`: check whitespace, tests, types, and builds.

## Coding Style & Naming Conventions

Use two-space indentation, semicolons, explicit type-only imports, and strict TypeScript. Match nearby quoting conventions. Use kebab-case module filenames, PascalCase React components and types, and camelCase functions and variables. No formatter or lint script is configured.

## Testing Guidelines

Place `*.test.ts` files in the appropriate suite. Use Vitest, existing fakes, and temporary profiles; isolate real credentials and services. Add regression coverage for behavior changes. No coverage threshold is configured.

Run `pnpm test:unit`, `pnpm test:integration`, or `pnpm test:process` after `pnpm build:web`. CI runs tests, typechecks, and builds on macOS, Linux, and Windows.

## ChatPage Integration

For ChatPage work, consult `/Users/dawinyuan/Documents/coder/ms-chatpage` and its applicable `AGENTS.md`. Verify gateway contracts and compatibility in both repositories; coordinate changes and report Bridge and ChatPage validation separately.

## Commit & Pull Request Guidelines

Follow Conventional Commits: `feat:`, `fix:`, `docs:`, or scoped forms such as `fix(bot):`. Mark breaking changes with `!` or a `BREAKING CHANGE:` footer. See `CONTRIBUTING.md` for release automation; use release scripts rather than editing versions manually.

Keep PRs focused. Describe behavior changes, link relevant issues, report validation, and include screenshots for console or card changes. Preserve unrelated working-tree edits.

## Security & Configuration Tips

Keep credentials, tokens, profile exports containing secrets, and user data out of commits and logs. Use dedicated development profiles under `~/.lark-channel/profiles/`; preserve profile isolation, access checks, and secret redaction.
