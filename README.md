# El Chanchito 🐷

Personal finance tracker for Chilean banks and fintechs: automated scrapers, formula-based monitors, and net-worth history.

![The Instituciones page: scraped products grouped by institution and product family](docs/screenshots/instituciones.png)

<sub>Screenshot with synthetic demo data.</sub>

## Overview

El Chanchito (“the piggy bank”) is a self-hosted personal finance tracker. Python scrapers pull balances and transactions from Chilean financial institutions (Banco de Chile, Banco Santander, Banco Falabella, Tarjeta Lider Bci, Fintual, Buda, Skipo, MACH, MercadoPago and Tenpo) into PostgreSQL, and a Next.js dashboard turns them into monitors (budget drift and other alerts over your balances), a spending history, and a net-worth timeline. Everything runs locally via the Makefile or Docker Compose, and credentials stay on your machine: entered in the dashboard's Credenciales page they are stored encrypted (HPKE) so only the local scraper service can open them, and the older secret store (the macOS Keychain, a Linux keyring, or an owner-only file on a headless host such as a Raspberry Pi) still works as a fallback. It runs on macOS, Linux and Windows (via WSL2), and the Docker Compose stack runs on a Raspberry Pi 4/5 (see [Supported platforms](USAGE.md#supported-platforms)).

## Highlights

- **Monitors**: an equation over product values (say, the checking balance minus what the cards owe) checked against alert and warning thresholds that can ramp through the month, plus variaciones (transactions to ignore, like a reimbursed expense) that shift them until month end or a date you pick; evaluated live and replayed day by day from balance history.
- **Ten institution scrapers** on independent schedules, mixing REST APIs (Fintual, Buda, Skipo), browser automation (Playwright for Banco de Chile, Banco Santander and Banco Falabella, a real Chrome over CDP for Tarjeta Lider Bci and Mercado Pago), and Gmail inbox parsing (MACH, Tenpo).
- **Typed product registry**: every product kind (checking, credit card, crypto, ...) is declared once in pydantic, grouped into display families with the column specs of their dashboard tables, and code-generated into TypeScript types, a JSON Schema, and per-kind docs.
- **Net worth from snapshots**: derived from per-product snapshot history, with per-kind asset/liability conventions and multi-currency conversion to CLP.
- **On-demand refresh**: an internal control endpoint lets the dashboard trigger a scrape immediately instead of waiting for the next scheduled run.
- **Password-protected dashboard**: one shared password and a signed session cookie; a production build without it fails closed and serves nothing.

## Quickstart

Requires Node.js 24+ with pnpm 11 (`corepack enable`), [uv](https://docs.astral.sh/uv/getting-started/installation/) (it provides Python 3.12) and Docker; see [USAGE.md](USAGE.md#prerequisites).

```bash
git clone https://github.com/fguinez/el-chanchito.git
cd el-chanchito
make install           # Node deps + Python deps (uv sync) + Playwright Chromium
cp .env.example .env
make dev               # PostgreSQL (port 5435) + migrations + scrapers + dashboard at http://localhost:3000
```

Then enter each institution's credentials in **Credenciales**. They are sealed
to a key only the scraper service holds (`apps/scrapers/.credentials_key`; back
it up privately), and the page never shows them again. See
[USAGE.md](USAGE.md#credentials-from-the-dashboard).

## Usage

The dashboard runs at `http://localhost:3000`: **Inicio** lists the monitors that need attention and the latest scraper runs, **Monitores** every monitor with its history chart and variaciones, **Historial** the net-worth timeline, **Instituciones** every scraped product with an on-demand refresh button and edit dialogs for institutions, accounts and products, **Presupuesto** how the monthly income splits into fixed expenses, estimated spending and savings (and what is left over), and **Gastos** and **Transferencias** the transactions and internal transfers (linked to the scraped debit and credit they account for, so they stay out of Gastos and Ingresos, with suggested pairs to confirm or dismiss in one click).

Every published port listens on loopback only (`127.0.0.1`), so nothing is reachable from your network; to open the dashboard from your phone, set `DASHBOARD_HOST` (see [USAGE.md](USAGE.md#reaching-the-dashboard-from-another-device)).

`make dev` already runs the scraper service. To run the scrapers without the dashboard (not alongside `make dev`: both bind the control port `:8080`):

```bash
make scrapers-once    # run every configured scraper once
make scrapers-start   # long-running, each scraper on its own schedule
make fintual-login    # one-time Fintual sign-in (e-mail 2FA, session cached)
make mercadopago-login  # Mercado Pago sign-in by hand in a real Chrome (session kept in its profile)
```

A scraper is enabled only when its credentials are present (Mercado Pago, which has none to store, by `MERCADOPAGO_ENABLED`). See [USAGE.md](USAGE.md) for the full guide: scraper setup, dashboard pages, daily and monthly workflows, CSV import, categories and automatic categorization, deployment, and the API reference.

## Configuration

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string; the `.env.example` default works with `make db-up` |
| `BANCHILE_RUT` | no | Banco de Chile RUT; enables the BanChile scraper (Playwright) |
| `SANTANDER_RUT` | no | Banco Santander RUT; with `SANTANDER_PASSWORD`, enables the Santander scraper (headless Playwright, CLP cuenta vista) |
| `BANCO_FALABELLA_RUT` | no | Banco Falabella RUT; with `BANCO_FALABELLA_PASSWORD`, enables the Banco Falabella scraper (headless Playwright: CMR Mastercard credit card, cuenta corriente and línea de crédito) |
| `LIDER_BCI_RUT` | no | Tarjeta Lider Bci RUT; enables its scraper (drives a real Chrome, so it needs a machine with a display) |
| `FINTUAL_EMAIL` | no | Fintual account e-mail; enables the Fintual scraper (run `make fintual-login` once) |
| `MERCADOPAGO_ENABLED` | no | Set to `1` to enable the Mercado Pago scraper: wallet balance, savings pots and wallet movements, read by driving a real Chrome on a profile you sign in to with `make mercadopago-login` (needs a machine with a display; no crypto) |
| `EMAIL_IMAP_HOST` / `EMAIL_IMAP_USER` | no | Gmail IMAP identifiers; enable the e-mail parsers (MACH, Tenpo) |
| `chanchito.*` | scrapers only | Secrets (bank passwords, Buda and Skipo API keys, Gmail App Password) can also live in the secret store (macOS Keychain, system keyring, or owner-only `local/secrets.env`): `make secrets-init` / `make secrets-status`. Values exported in your shell win over the store; a value saved in Credenciales wins over both |
| `CREDENTIALS_KEY_FILE` | no | Where the scraper service keeps the private key for the credentials saved in Credenciales (default `apps/scrapers/.credentials_key`, Compose `/data/credentials_key`) |

`.env.example` documents every other setting the code reads, with its default (e-mail lookback window, Fintual session cache, the real-Chrome settings of Tarjeta Lider Bci and Mercado Pago, scraper mode, dashboard login, on-demand refresh wiring).

## Development

```bash
make test        # all tests: vitest (web) + pytest (scrapers, product-model)
make test-db     # the same tests plus the DB tests, on a throwaway Postgres
make typecheck   # tsc --noEmit (web) + ty check (Python)
make lint        # eslint (web) + ruff check and format check (Python)
make format-py   # apply ruff fixes and formatting to all Python code
make product-model-generate  # regen TS/JSON artifacts after editing the registry
make up          # full stack in Docker (postgres + web + scrapers)
```

The Python side is a [uv](https://docs.astral.sh/uv/) workspace (root `pyproject.toml` over `apps/scrapers` and `packages/product-model`, locked in `uv.lock`). `make install` runs `uv sync`, which puts the runtime deps and the dev tooling (pytest, [Ruff](https://docs.astral.sh/ruff/), the [ty](https://docs.astral.sh/ty/) type checker) in `.venv` at the repo root; `make install-deps` installs the same Node and Python dependencies without downloading the Playwright browser. Add a Python dependency with `uv add --package chanchito-scrapers <pkg>` (or `uv add --dev <pkg>` for tooling) so `uv.lock` stays in sync; `make typecheck-py` runs ty alone.

## Project structure

```
el-chanchito/
├── apps/
│   ├── web/            # Next.js 16 dashboard (App Router, Drizzle ORM)
│   └── scrapers/       # Python 3.12 scraper service (APScheduler)
├── packages/
│   ├── db-schema/      # Versioned SQL migrations + runner
│   └── product-model/  # Product-kind registry (pydantic → TS/JSON codegen)
├── .github/workflows/  # CI: tests, typecheck, lint
├── scripts/            # dev.sh (make dev), secret_store.py + load-secrets.sh (secrets → env)
├── docs/screenshots/   # README screenshot (synthetic data)
├── docker-compose.yml  # postgres + web + scrapers (+ postgres-test for DB tests)
├── pyproject.toml      # uv workspace root (Python dev tools, ty config) + uv.lock
├── Makefile            # every common task (`make help`)
├── USAGE.md
└── ARCHITECTURE.md
```

## Architecture

A Next.js dashboard and a Python scraper service share one PostgreSQL database: scrapers upsert typed products, snapshots, and transactions, and the dashboard derives monitors and net worth from them. Product kinds are defined once in `packages/product-model` and code-generated into the TypeScript the web app consumes.

For full detail, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Testing

`make test` runs both suites: vitest for the dashboard (`make test-ts`) and pytest (`make test-py`) for the scrapers and `packages/product-model`, including a codegen drift test that fails if the generated TypeScript/JSON artifacts fall behind the registry.

The DB tests run real SQL on a schema built from every migration: the scrapers' (pytest marker `db`) and the dashboard's `apps/web/src/lib/__tests__/*.db.test.ts`. They are skipped unless `TEST_DATABASE_URL` is set. `make test-db` starts a throwaway `postgres-test` container (data in tmpfs, port 5436, or the `POSTGRES_TEST_PORT` shell variable; the Makefile does not read it from `.env`), runs `make test` against it, and leaves it up for the next run; `make test-db-down` removes it. While it is up, `TEST_DATABASE_URL=postgres://finance:finance@127.0.0.1:5436/postgres make test-ts` runs only the dashboard side, and the same with `make test-py` only the Python side. Only ever point `TEST_DATABASE_URL` at a disposable server: the tests create and drop their own `chanchito_test_*` databases on it. When it is set but the server is unreachable, or unset in CI, the DB tests fail instead of skipping; a new dashboard suite gets this by using `describeDb` from `apps/web/src/lib/__tests__/db-suite.ts`.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs on every pull request and push to `main`: typecheck, lint and vitest for the dashboard, Ruff lint and format checks for all Python code, and the full Python suite. Both suites include their DB tests, each against its own Postgres service.

## Further reading

- [USAGE.md: full user guide (workflows, scraper setup, API reference)](USAGE.md)
- [ARCHITECTURE.md: system design, schema, scrapers, auth](ARCHITECTURE.md)
- [packages/product-model/PRODUCTS.md: generated per-kind product field matrix](packages/product-model/PRODUCTS.md)

## License

Released under the [PolyForm Noncommercial License 1.0.0](LICENSE.md): you may fork, modify, self-host, and use El Chanchito freely for any noncommercial purpose (personal use, hobby projects, research, nonprofits). Commercial use is not granted by this license; contact the author for commercial terms.
