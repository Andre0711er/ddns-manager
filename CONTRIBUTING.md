# Contributing

## Workflow

- One branch and one pull request per milestone or self-contained change; merge only with green CI (squash merge into `main`).
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `test:`, `docs:`, `chore:` …).
- Everything in the repository is written in English: code, comments, commit messages, documentation and UI texts.

## Before you push

```bash
npm run check
```

This runs exactly what CI runs: Biome, the TypeScript compiler and Vitest with coverage.

## Tests

- Unit tests live next to the module as `*.test.ts`; shared helpers go to `test/helpers/`.
- Coverage gates: at least 90 % for lines, branches, functions and statements overall, and 100 % for `src/domain/**`. CI fails below that.
- Tests are deterministic: inject the clock, randomness and `fetch` instead of using globals, and never hit the real network.
- Reproduce every bug with a failing test before fixing it.
- Only the entry points `src/main.ts` and `src/healthcheck-main.ts` are excluded from coverage. They just pass the real process to `bootstrap()` and `runHealthcheck()`, which are tested.

## Code

- TypeScript in strict mode, ESM with explicit `.js` import extensions.
- The domain core (`src/domain`) has no I/O. Services depend on interfaces (ports), and the infrastructure implements them (see the [concept](docs/CONCEPT.md#33-layers-and-directory-layout)).
- Formatting and linting are handled by Biome: `npm run format`.
- Database changes go into a new migration in `src/infrastructure/db/migrations/` (next consecutive id, registered in `index.ts`). Never edit a migration that has been released: the checksum check refuses to start.

## Dependencies

- Versions are pinned exactly; Renovate opens update PRs.
- `npm ci --ignore-scripts` is used in CI and Docker. A dependency that needs an install script has to be approved explicitly.
