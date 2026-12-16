# Doppel

[![tests](https://github.com/erick-ti/doppel/actions/workflows/tests.yml/badge.svg)](https://github.com/erick-ti/doppel/actions/workflows/tests.yml)
[![web](https://github.com/erick-ti/doppel/actions/workflows/web.yml/badge.svg)](https://github.com/erick-ti/doppel/actions/workflows/web.yml)
[![CodeQL](https://github.com/erick-ti/doppel/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/erick-ti/doppel/actions/workflows/github-code-scanning/codeql)
[![gitleaks](https://github.com/erick-ti/doppel/actions/workflows/gitleaks.yml/badge.svg)](https://github.com/erick-ti/doppel/actions/workflows/gitleaks.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![live showcase](https://img.shields.io/badge/live-doppel.erickti.com-2ea44f)](https://doppel.erickti.com)

A song recommendation engine that matches the *vibe* of a seed track (mood,
texture, production aesthetic, scene feel) by combining cultural retrieval with
audio-embedding scoring and LLM-generated rationales. API-first.

## Live showcase

[![Doppel: the hero thesis, proof-stat ribbon, and seed gallery](docs/showcase.png)](https://doppel.erickti.com)

A fully static web showcase is live at **https://doppel.erickti.com**. It is a curated gallery of seed
tracks across eight genres, each rendering its real top-10: ranked neighbors, the four-axis score
breakdown (raw CLAP audio cosine, vibe-text cosine, within-batch fused rerank, and unbounded RRF
cultural consensus), source overlap, and the LLM rationale.

Every number is a serialization of **real** pipeline output. The committed `web/public/seeds/*.json`
hold derived CLAP scores, Deezer track-*page* links, and rationale text only. **No audio is persisted
or served**, and the live embedding pipeline is never invoked publicly. The site is a Next.js app built
with `output: "export"` (no backend, no request-time inference); the source lives in [`web/`](web/).

## Showcase development

The frontend uses the exact Node version in `web/.node-version` and npm version
in `web/package.json` (`devEngines.packageManager`, mirrored in `packageManager`
because Dependabot's updater does not read `devEngines`). With fnm:

```bash
cd web
fnm exec --using=.node-version make test-runtime install smoke
fnm exec --using=.node-version make dev
```

`make install` checks both versions, and that the two npm fields agree, then runs
the install-policy check before `npm ci`, which runs with script review forced on
and workspaces off on the command line, so a user npm config cannot loosen script
review and a `package.json` above `web/` that claims it as a workspace cannot swap
in a different lockfile or settings. Listing
`test-runtime` first runs the fixtures before anything is installed. `make smoke` runs
the fixtures, ESLint and the static export. Preview `out/` with
`python3 -I -m http.server --bind 127.0.0.1 --directory out 3000`.

Dependency installation accepts registry packages only and rejects unreviewed
install scripts. `npm ci` alone does not hold that line: it still links a directory
dependency that is already in the lockfile, despite `allow-directory=none`, and it
installs from an `npm-shrinkwrap.json` (the project's or a dependency's own) in
preference to the lockfile. So `web/scripts/check-install-policy.mjs` runs before
every `npm ci`, from `make install` and from the Vercel install command. It refuses
a shrinkwrap; lockfile entries that are links, carry their own shrinkwrap or npm's
internal `_` fields, are not hashed npm registry tarballs, or resolve to a tarball
that does not match their location and recorded version; any bundle other than a
hashed registry package listing its bundled children, with every row beneath it
marked bundled (a mixed tree waits for review); bundled packages with install scripts; `overrides`;
and any install script without an `allowScripts` decision. It reads the whole
lockfile, so CI on Linux also sees scripts from macOS-only packages. It also requires
`web/.npmrc` to match the reviewed settings byte for byte, with no comments, because
npm's own parser can read lines a line-based check would miss. One of those settings,
`dangerously-allow-all-scripts=false`, stops a user npm config from switching review
off for a bare `npm ci` or `npm install`. An environment variable or a command-line
flag still can, so install through `make install`.

The native resolver hook (`unrs-resolver`) is denied for every
version; its packaged native bindings work without it. A script from any other
package intentionally fails installation until reviewed. During a dependency
update, run `node scripts/check-install-policy.mjs` first: an undecided install
script is expected at that point, and any other problem stops the review. Then use
the pinned npm with `npm --workspaces=false ci --ignore-scripts`, inspect
`npm --workspaces=false install-scripts ls` and the package's script, then record a denial or
necessary approval in `allowScripts` (a name, an exact `name@version`, or exact
versions joined by `||`; npm ignores ranges). Rerun `make test-runtime install smoke`
without `--ignore-scripts` before accepting the update. Keep `npm: false`: the
nonempty project map prevents user/global script approvals from supplying defaults.
Do not blindly prune it. These controls limit installation behavior; builds still
execute dependency code.

Vercel controls the minor and patch version within the Node major that `engines.node`
selects. Its install and build commands
each bootstrap the exact npm into a disposable directory, then check the runtime
before running the app command; the install command runs the install-policy check
before that download. No global npm installation is needed. Bootstrap
scripts are disabled separately; application installation keeps strict review
active. The wrapper deliberately avoids `npx`, whose bootstrap flags can leak
into the application command. See `web/vercel.json` and `web/scripts/vercel-npm.sh`.

Review Node/npm pins during weekly dependency maintenance, changing both npm fields
together. Adopt a new pair only
after clean installation and the static build pass locally and in CI; the
Vercel Node minor and patch remain provider-managed. The install-policy check
restates npm 11 lockfile and `allowScripts` behavior, so recheck its rules against
a new npm.

Dependabot installs the pinned npm only when its image has that exact version
cached; otherwise it logs `Using cached "npm@11" instead of the exact pin` and
writes the lockfile with its newest cached npm 11. Before merging a Dependabot
change to `web/package-lock.json`, check the updater log for that line and, if it
appears, regenerate the lockfile with the pinned npm.

## Local development

Requires Python 3.12+, [uv](https://docs.astral.sh/uv/), and Docker (the database runs in a
container).

```bash
uv sync                # core deps (add --group clap for the heavy CLAP audio stack)
cp .env.example .env   # then fill in LASTFM_API_KEY (optional; the aggregator degrades without it)
```

### Database (Postgres 16 + pgvector)

```bash
docker compose up -d                      # Postgres on localhost:5432 (run `orb start` first if needed)
uv run python -m doppel.db.migrate up     # apply the schema  (`… status` lists applied/pending)
```

Migrations are forward-only and run as an explicit step (never on app startup). Already running
Postgres on 5432? Start the container on another port and point `DATABASE_URL` at it:

```bash
DOPPEL_DB_PORT=5433 docker compose up -d
export DATABASE_URL=postgresql://doppel:doppel@localhost:5433/doppel
```

### Tests

```bash
uv run --group dev pytest                    # offline suite (fast, hermetic)
uv run --group dev pytest --run-db           # + tests against the running Postgres
uv run --group dev pytest --run-integration  # + live Deezer / MusicBrainz / ListenBrainz / Last.fm
```

## Production deploy

Single-user VPS deploy (Docker Compose, SSH-tunnel access, no public ports). See
[DEPLOY.md](DEPLOY.md) for the full runbook.

## License

Licensed under the [MIT License](LICENSE). Copyright (c) 2026 Erick Ti.
