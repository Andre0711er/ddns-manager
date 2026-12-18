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

- Versions are pinned exactly; Dependabot opens weekly update PRs for npm packages, the base image and the GitHub Actions.
- `npm ci --ignore-scripts` is used in CI and Docker. A dependency that needs an install script has to be approved explicitly.

## Releases

Versions follow [Semantic Versioning](https://semver.org/). A release is a `vX.Y.Z` tag on `main`:

1. In a pull request, set `version` in `package.json` (`npm version X.Y.Z --no-git-tag-version`) and add a section `## X.Y.Z (YYYY-MM-DD)` at the top of [CHANGELOG.md](CHANGELOG.md).
2. After the merge, tag the merge commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

3. CI checks that the tag matches `package.json` and has a changelog section, runs all tests, then pushes `ghcr.io/andre0711er/ddns-manager` with the tags `X.Y.Z`, `X.Y` and `latest`, and creates a GitHub release with the changelog section as notes.
4. After the first release only: GitHub may create the container package as private. Check it under the repository's *Packages* and set its visibility to public in the package settings, so `docker pull` works without signing in (as in the README's quick start).

Never move or reuse a released tag; fix mistakes with a new patch release.
