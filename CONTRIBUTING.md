# Contributing

## Commit Messages

Use [Conventional Commits](https://www.conventionalcommits.org/):

- `feat: ...` — a new feature
- `fix: ...` — a bug fix
- `docs:`, `test:`, `refactor:`, `chore:`, `ci:`, `perf:`, `style:` — other changes
- Optional scope: `fix(bot): ...`
- Breaking changes: add `!` after the type (`feat!: ...`) and/or a `BREAKING CHANGE:` footer

## Versioning

This project follows [Semantic Versioning](https://semver.org/). The version lives only in
`package.json` and is bumped with `npm version`, never edited by hand.

| Changes since last release | Bump | Example |
|---|---|---|
| `fix:` only | patch | 0.7.1 → 0.7.2 |
| Any `feat:` | minor | 0.7.1 → 0.8.0 |
| Any breaking change (`!` / `BREAKING CHANGE`) | major (minor while 0.x) | 0.7.1 → 1.0.0 |

Other commit types (`docs:`, `chore:`, ...) alone do not require a release; when a release
is cut, pick the bump from the table above based on everything included.

## Release Process

### Automatic (default): push to `main`

Every push to `main` triggers the [auto-version workflow](.github/workflows/auto-version.yml):

1. It inspects commits since the last `v*` tag and picks the bump from the table above.
2. If the push contains at least one `feat:`, `fix:`, or breaking change, it bumps
   `package.json`, generates the `CHANGELOG.md` section for the new version from the
   commit subjects (grouped into Features / Bug Fixes / Other Changes), pushes the
   `chore(release): v...` commit and tag back to `main`, and runs the
   [release workflow](.github/workflows/release.yml): test, build, publish to npm,
   and create a GitHub Release with both the packed `.tgz` and a source archive attached.
3. After publishing, the release workflow uploads the build package and the source
   archive to Feishu as file messages (see the secrets below). The step is skipped
   when the Feishu secrets are not configured.
4. Pushes with only `docs:`/`chore:`/`test:` etc. are skipped — no version bump, no release.

**After CI bumps the version, run `git pull` before your next commit** so your local
`package.json` and tags stay in sync.

### Manual: cut a release yourself

1. Make sure `main` is green: `pnpm ci:local`.
2. Update `CHANGELOG.md`: move items from `Unreleased` into a new version section dated today.
3. Bump the version (this also commits and creates a git tag):
   ```bash
   pnpm release:patch   # or release:minor / release:major
   ```
4. Push the commit and the tag:
   ```bash
   git push --follow-tags
   ```
   The tag push triggers the release workflow directly.

### One-time setup for automated publishing

- `NPM_TOKEN` (required): an npm access token (Automation type) as a GitHub repository
  secret. Without it, the npm publish step fails; you can still run `npm publish` locally.
- Feishu delivery (optional; skipped when unset): add these repository secrets —
  - `LARK_APP_ID` / `LARK_APP_SECRET`: a Feishu custom app with the `im:resource` and
    `im:message:send_as_bot` scopes, and a direct-message relationship with the recipient
  - `LARK_USER_ID`: the recipient's `open_id` (`ou_...`) who receives the packages

When cutting a release manually, review the auto-generated CHANGELOG style and keep the
same format (Features / Bug Fixes / Other Changes).

### Manual / offline distribution

To share a build without publishing to npm:

```bash
pnpm build
npm pack    # produces lark-channel-bridge-<version>.tgz
```

Recipients install it with `npm i -g ./lark-channel-bridge-<version>.tgz`
(requires Node.js >= 20.12.0).
