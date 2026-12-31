# El Chanchito - Usage Guide

## Prerequisites

- **Node.js** >= 24.7 (the credentials page seals with Node's native
  ML-KEM, `crypto.encapsulate`, which 24.7 added) + **pnpm** 11 (`corepack enable` provides the version pinned
  in `package.json`). When adding a dependency: pnpm 11 skips its install
  scripts unless the package is listed under `allowBuilds` in
  `pnpm-workspace.yaml`, and refuses versions published less than a day ago
  (`minimumReleaseAge`).
- **[uv](https://docs.astral.sh/uv/getting-started/installation/)**: it manages
  the Python side (a workspace locked in `uv.lock`). `make install` runs
  `uv sync`, which builds `.venv` at the repo root on Python 3.12 (pinned in
  `.python-version`; uv downloads it if your system lacks it)
- **Docker** + **Docker Compose**
- **make** and a POSIX shell for the make targets and `scripts/*.sh` (on Windows,
  use WSL2; see "Supported platforms")

`make install` installs everything, including the Playwright Chromium browser
the BanChile scraper needs (in Docker this happens in the scrapers image).

## Supported platforms

| Host | Status |
|---|---|
| macOS | Everything. Secrets live in the login Keychain |
| Linux (x86_64 or arm64) | Everything. Secrets live in the Secret Service (GNOME Keyring, KWallet) on a desktop, or in an owner-only file on a headless host |
| Windows | Through **WSL2**, which is a Linux host for everything in this table: `make`, `scripts/*.sh` and the secret store (the Linux keyring or the file) run there. The Python scraper code itself has no POSIX-only calls and CI runs its tests natively on Windows, but native Windows is not a documented way to run the stack |
| Raspberry Pi 4/5 | The whole stack through Docker Compose on 64-bit Raspberry Pi OS (Debian, `aarch64`); see [Raspberry Pi](#raspberry-pi) below. CI builds both images on `linux/arm64` |

The Docker images (`postgres:16-alpine`, `python:3.12-slim`, `node:24-alpine`) are
multi-arch, and Playwright ships its Chromium for Linux ARM64, so the headless
scrapers (Banco de Chile, Santander, Banco Falabella) run in the container on any
of these hosts.

**Real-Chrome scrapers need a display.** Tarjeta Lider Bci and Mercado Pago
drive a genuine, headed Chrome (see [Tarjeta Lider Bci](#tarjeta-lider-bci) and
[Mercado Pago](#mercado-pago)), so they run on the host with a desktop session,
never in the headless container. On a headless Pi they need a desktop session
or a virtual display (for example Xvfb), and unattended runs there are not
promised. Google Chrome has no Linux ARM64 build, so a Pi uses Debian's
`chromium`; whether Cloudflare Turnstile passes for Debian Chromium as it does
for Google Chrome, and whether Mercado Pago keeps its session in it, is
**unverified**.

### Raspberry Pi

Target: a Raspberry Pi 4 or 5 on 64-bit Raspberry Pi OS (Bookworm or
later). A 32-bit OS will not work: the images are `arm64`.

```bash
# 1. Docker (its convenience script, or Docker's Debian guide), make and git;
#    log out and back in so the docker group applies
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
sudo apt install -y make git

# 2. Clone and configure
git clone https://github.com/fguinez/el-chanchito.git
cd el-chanchito
cp .env.example .env      # fill in the identifiers (see "Configuration")

# 3. Secrets: no system keyring on a headless Pi, so the store is the
#    owner-only file local/secrets.env (see "Secret store backends")
make secrets-init

# 4. Build and start postgres + web + scrapers
make up
```

`make up` works with the system `python3` (no `.venv` or uv needed for the secret
store); `make install` is only needed to run the scrapers or tests outside Docker.
The first `make up` builds both images on the Pi, which takes a while. The
Next.js build is the memory-hungry step: on a 4 GB Pi, stop other services or add
swap if the build is killed. Then reach the dashboard from
another device as described in
[Reaching the dashboard from another device](#reaching-the-dashboard-from-another-device):
`DASHBOARD_HOST=0.0.0.0` (or the Pi's LAN or Tailscale address) in `.env`, and
`DASHBOARD_PASSWORD` exported for `make up` (see [Authentication](#authentication-read-this-first)).
Postgres and the scraper control endpoint stay on loopback.

## Quick Start

```bash
# 1. Clone and install (Node deps, Python deps via uv, Playwright Chromium)
git clone https://github.com/fguinez/el-chanchito.git
cd el-chanchito
make install

# 2. Set up environment
cp .env.example .env

# 3. Start everything: postgres + migrations + scrapers (with on-demand refresh) + dashboard
make dev

# Open http://localhost:3000 and enter each institution's credentials in
# Credenciales (see "Configuration" below)
```

`make dev` syncs Node dependencies with the lockfile (so a pulled dependency
bump needs no `make install`; Python deps still do), brings up PostgreSQL
(Docker), runs migrations, starts the scraper
service on the host (control endpoint on `127.0.0.1:8080`, logs in
`local/scrapers-dev.log`), and runs the Next.js dev server wired to it. Ctrl+C
stops the dashboard and the scraper service together. To run only the web dev
server (e.g. pure UI work), use `make dev-web`.

Everything listens on loopback only (PostgreSQL on `127.0.0.1:5435`, the
dashboard on `127.0.0.1:3000`), so other machines on your network cannot reach
it. To open the dashboard from your phone, see
[Reaching the dashboard from another device](#reaching-the-dashboard-from-another-device).

With no scraper configured the scraper service keeps running with nothing
scheduled, waiting for credentials from the Credenciales page; each one you
save there enables its scraper without a restart.

## Configuration

Scraper credentials (RUTs, e-mails, passwords, API keys) are best entered in
the dashboard's **Credenciales** page; see
[Credentials from the dashboard](#credentials-from-the-dashboard). The older
path still works and is the fallback for any field not stored there:

- **`.env`**: non-secret config: Postgres settings and scraper identifiers.
- **The secret store**: secrets (passwords, tokens, API keys): the macOS
  Keychain, the system keyring or an owner-only file (see "Secret store
  backends" below). Loaded automatically by `make dev`, `make scrapers-once`,
  `make scrapers-start`, `make up`, `make fintual-login` and
  `make bci-lider-login` via `scripts/load-secrets.sh`.

Copy `.env.example` to `.env` and, if you are not using Credenciales, fill in
the identifiers:

```bash
# Required - PostgreSQL (defaults work out of the box)
POSTGRES_USER=finance
POSTGRES_PASSWORD=finance
POSTGRES_DB=finance
DATABASE_URL=postgres://finance:finance@localhost:5435/finance

# Scraper identifiers (enable only the ones you need)
BANCHILE_RUT=12345678-9          # Banco de Chile (via Playwright)
LIDER_BCI_RUT=12345678-9         # Tarjeta Lider Bci (real Chrome over CDP)
# LIDER_BCI_CDP_URL=http://localhost:9222  # optional: reuse the make bci-lider-login Chrome
MERCADOPAGO_ENABLED=1            # Mercado Pago (real Chrome; run `make mercadopago-login` once)
SANTANDER_RUT=00.000.000-0       # Banco Santander (headless Playwright login)
BANCO_FALABELLA_RUT=00.000.000-0 # Banco Falabella (headless Playwright login)
FINTUAL_EMAIL=your@email.com     # Fintual (web session; run `make fintual-login` once)
EMAIL_IMAP_HOST=imap.gmail.com   # Email parser (MACH, Tenpo)
EMAIL_IMAP_USER=your@gmail.com
```

`.env.example` also lists every optional setting with its default: the Postgres
host port (`POSTGRES_PORT`), the containers' timezone (`TZ`), the e-mail tuning (`EMAIL_LOOKBACK_DAYS`,
`EMAIL_MAX_MESSAGES`, `EMAIL_IMAP_MAILBOX`), the Fintual session cache
(`FINTUAL_SESSION_FILE`), the Tarjeta Lider Bci Chrome
(`LIDER_BCI_CDP_PORT`, `LIDER_BCI_CHROME_PATH`), the Mercado Pago Chrome and
ledger depth (`MERCADOPAGO_CDP_URL`, `MERCADOPAGO_CDP_PORT`,
`MERCADOPAGO_CHROME_PATH`, `MERCADOPAGO_CHROME_PROFILE`,
`MERCADOPAGO_MOVEMENT_PAGES`), the visible-browser debug switches
for Santander (`SANTANDER_HEADLESS=0`) and Banco Falabella
(`BANCO_FALABELLA_HEADLESS=0`), the scraper service mode
(`SCRAPER_MODE`), the on-demand refresh wiring and the dashboard login.

Optional email parser tuning (defaults in parentheses):

| Variable | Meaning |
|---|---|
| `EMAIL_LOOKBACK_DAYS` (7) | Days of mail searched on each run |
| `EMAIL_MAX_MESSAGES` (100) | Emails parsed per institution and run, newest first; a truncated window logs a warning |
| `EMAIL_IMAP_MAILBOX` (`INBOX`) | Mailbox searched for notifications. Set it to Gmail's All Mail (`[Gmail]/All Mail`, or `[Gmail]/Todos` with a Spanish Gmail UI) when filters archive them. Fintual 2FA codes are always read from `INBOX` |

Then store the secrets in the secret store (prompts interactively with hidden
input, values never touch shell history):

```bash
make secrets-init      # prompts for each missing secret
make secrets-status    # shows which secrets are stored
make secret-set KEY=FINTUAL_PASSWORD   # overwrite a single secret
```

Secrets and their meaning:

| Item | Value |
|---|---|
| `chanchito.BANCHILE_PASSWORD` | Banco de Chile web password |
| `chanchito.LIDER_BCI_PASSWORD` | Tarjeta Lider Bci clave (autofills the login; without it someone has to type it into the Chrome window) |
| `chanchito.SANTANDER_PASSWORD` | Banco Santander web clave |
| `chanchito.BANCO_FALABELLA_PASSWORD` | Banco Falabella internet clave (six digits) |
| `chanchito.FINTUAL_PASSWORD` | Fintual account password (used by `make fintual-login` to open a web session) |
| `chanchito.BUDA_API_KEY` | Buda.com API key |
| `chanchito.BUDA_API_SECRET` | Buda.com API secret |
| `chanchito.SKIPO_API_KEY` | Skipo read-only API key (see "Skipo API key") |
| `chanchito.EMAIL_IMAP_PASSWORD` | Gmail App Password (see below) |
| `chanchito.DASHBOARD_PASSWORD` | Dashboard login password (see "Deployment"; required in production, not exported to `make dev`) |

A scraper is enabled only when its credentials are present (Mercado Pago has
none to store, so it is switched on by a flag):

| Scraper | Enabled when set |
|---|---|
| Fintual | `FINTUAL_EMAIL` + `FINTUAL_PASSWORD` |
| Buda | `BUDA_API_KEY` + `BUDA_API_SECRET` |
| Skipo | `SKIPO_API_KEY` |
| Banco de Chile | `BANCHILE_RUT` + `BANCHILE_PASSWORD` |
| Tarjeta Lider Bci | `LIDER_BCI_RUT` |
| Banco Santander | `SANTANDER_RUT` + `SANTANDER_PASSWORD` |
| Banco Falabella | `BANCO_FALABELLA_RUT` + `BANCO_FALABELLA_PASSWORD` |
| Mercado Pago | `MERCADOPAGO_ENABLED=1` (and a sign-in with `make mercadopago-login`) |
| MACH, Tenpo | `EMAIL_IMAP_HOST` + `EMAIL_IMAP_USER` + `EMAIL_IMAP_PASSWORD` |

A value already exported in your shell wins over the store, so you can also
export the secret env vars directly (e.g. in a CI or Docker-only deploy). A
credential saved in Credenciales wins over all of these.

### Credentials from the dashboard

The **Credenciales** page has one card per institution with the fields its
scraper needs: RUT and clave for the banks, e-mail and password for Fintual,
API key and secret for Buda, the read-only API key for Skipo, and the IMAP
server, user and app password for the e-mail parser (Tenpo). Mercado Pago has
nothing to store: its card explains the manual sign-in
(`make mercadopago-login`) and `MERCADOPAGO_ENABLED`.

The page is write-only. Each field shows only its state: **Guardado aquí**
(stored from the dashboard), **Desde almacén local** (the secret store, `.env`
or the environment provides it), **Falta**, or **Requiere reingreso** (stored,
but the scraper service can no longer open it), plus when it was last saved.
No API ever returns a stored value, not even masked: to fix one, type it
again. You can save a single field (e.g. only the clave) and delete one field
or all of a card's; a deleted field falls back to the secret store. Saving or
deleting applies at once (the scraper service rebuilds its scrapers without a
restart; a scrape already running finishes with the old values). A save that
enables a scraper which was off also starts its first scrape right away,
through the same refresh endpoint as the **Actualizar** buttons (so its
cooldown and in-flight guards apply). Changing an institution's credentials
clears its "sign-in failed" marker, and changing the account itself (the RUT
or e-mail) also discards its cached session; Fintual then mails a sign-in code,
read automatically when the e-mail card uses the same mailbox, or else enter it
with `make fintual-login`. Fields marked optional (the Tarjeta Lider Bci clave)
never decide whether a scraper runs.

The e-mail card's three fields (IMAP server, user, app password) are always
saved together: the password is sealed to that server and user, and the
scraper service never sends a password to a server or user it was not saved
with, not even the secret store's password. A stored IMAP server must also be
a known provider (Gmail, Outlook, Yahoo, iCloud, Fastmail, Zoho, Proton) unless
`EMAIL_IMAP_ALLOW_CUSTOM_HOST=1` is set for both the dashboard and the scraper
service (export it in your shell for `make dev`; `.env` alone reaches only the
scraper service). Deleting any of the three deletes all three.

How it is protected:

- The scraper service owns a key pair. The private key lives in an
  owner-only (`0600`) file, `apps/scrapers/.credentials_key` (gitignored; in
  Compose `/data/credentials_key` on the `scraper_state` volume; move it with
  `CREDENTIALS_KEY_FILE`). It is created on first start, and the service
  refuses a key file that other users can read. Only the public key goes to
  the database.
- The dashboard's server seals each field to that public key with HPKE
  (RFC 9180 base mode, HKDF-SHA256, AES-256-GCM) and stores only the
  ciphertext. New keys use X-Wing (ML-KEM-768 + X25519, scheme
  `hpke-mlkem768x25519-sha256-aes256gcm-v2`), a hybrid post-quantum KEM: a
  database copy that leaks without the key file stays closed even to a
  future quantum computer ("harvest now, decrypt later"). Keys created before
  it (X25519 only, `hpke-x25519-sha256-aes256gcm-v1`) still open the
  credentials stored under them, but the dashboard no longer seals to them,
  so Guardar stays disabled until the key is rotated. The scraper service
  rotates such a key on its first check (within a minute of starting,
  whatever its age, even with `CREDENTIALS_KEY_MAX_AGE_DAYS=0`), or run
  `make credentials-rotate`: the new X-Wing key re-seals every stored
  credential, with nothing to type again. Each ciphertext is bound to its institution, field and
  key, so it cannot be moved to another field. The dashboard can write a
  credential but never read one back.
- **Threat model.** The database alone (a dump, a backup, a leaked
  `DATABASE_URL`) opens nothing. The database together with the key file opens
  everything, as does the running scraper service's memory. Keep the key file
  out of shared backups, but do back it up somewhere private: without it every
  stored credential has to be entered again. Rotation (below) limits how long
  an old database backup and a stolen key file stay useful together.
- **One key per database.** The database keeps a key ring with one active
  key, the one the dashboard seals to. A starting scraper service never
  replaces an active key it does not hold: if the database seals to another
  key file's key (for example `make dev` and `make up` against the same
  database, each with its own key file; Compose always uses
  `/data/credentials_key` on its volume, never your host's
  `CREDENTIALS_KEY_FILE`), it opens nothing, the Credenciales page shows the
  key mismatch and disables Guardar, and the service log names the fix: run
  one scraper service per database, the one whose key file sealed them, and
  stop the other. Do not copy the key file from one stack to the other: after
  a rotation the copy still holds the old key, which keeps old backups
  readable and leaves the other service in mismatch. The only exception is an
  active key no stored credential is sealed to (nothing is lost): a service
  that has not published yet takes it over.
- **Lost key file.** If the key file that sealed your credentials is gone for
  good, `make credentials-reset-key` (`STACK=up` for the Compose stack) makes
  the local key file the active key and retires the old one. It asks you to
  type `RESET` first. Every stored credential then shows **Requiere
  reingreso** and must be typed again.
- The HPKE base mode used here does not authenticate who sealed a row, so
  someone able to write the database could plant a value; they still cannot
  read one. The e-mail binding above is what keeps a planted IMAP server from
  receiving your password.

Saving needs the long-running scraper service (`make dev`, `make
scrapers-start`, `make up`) to be up and to hold the database's active key:
the dashboard seals to that key only once the running service confirms it
holds it (the database row alone could be stale, another service's, or
planted). Otherwise the page says why (service unreachable, key file
unusable, key mismatch, no key published yet, key not confirmed yet right
after a rotation, an older v1 key waiting for its rotation) and disables Guardar, and the API answers `503` with the
same `reason`. Deleting works without the service. The service comes up
without waiting for the database; until it can reach it (or the V048/V049
tables), it retries every minute and whenever the page asks, and its first
scrape waits so no scraper logs in with credentials the dashboard replaced.
One-off runs (`make scrapers-once`) and the login CLIs (`make fintual-login`,
`make bci-lider-login`) use the stored credentials too, but only with the key
the database currently seals to; they never create, publish or rotate a key.

### Rotating the credentials key

Rotating makes a new key pair (always X-Wing, so it also upgrades an older
X25519 key), re-seals every stored credential to it in one
database transaction, and then deletes the old private key file. Old
database backups (which hold the old ciphertext) then no longer open with
anything the app keeps: that is the point. Nothing has to be typed again.

Deleting the file unlinks it; it does not erase the disk. A filesystem
snapshot (APFS local snapshots, Time Machine), a backup of the Docker volume
or of the key file, or a copy of the key file in another stack still holds
the old key, and together with an old database backup still opens it. Keep
the key file out of backups you cannot delete, or treat those backups as
being as sensitive as the credentials.

- **Automatic.** The scraper service rotates the key once it is older than
  `CREDENTIALS_KEY_MAX_AGE_DAYS` (default 90; `0` turns it off), checked every
  minute, and an older X25519 (v1) key at once, even with `0`. A failed attempt is logged, shown on the Credenciales page, and
  retried an hour later; the current key keeps working meanwhile.
- **By hand.** `make credentials-rotate` rotates `make dev`'s key file now;
  `make credentials-rotate STACK=up` does it inside the running `scrapers`
  container for `make up`. `make credentials-status` (same `STACK`) compares
  the key file with the database's active key and names each one's scheme
  (v1 X25519 or v2 X-Wing). The command takes the key
  file's lock, so it never races the service's own rotation, and asks the
  running service to load the new key at once (it would within a minute
  anyway). The dashboard has no rotate button on purpose.
- **Crash safety.** The new key is written next to the key file
  (`<key file>.next`) before the database switches; the old one is deleted
  only after the switch commits. If anything stops halfway, the service's
  next start (or sync) keeps whichever key the database ended up with, so no
  credential is ever left unopenable. A save in the dashboard that races a
  rotation is either re-sealed by it or sealed again to the new key. A
  leftover new key is deleted only when the database shows the old key still
  active without it; if the database cannot tell (`DATABASE_URL` points
  elsewhere, or the database was recreated), both files are kept, the page
  shows the interrupted rotation and disables Guardar, and the log says what
  to do once: fix `DATABASE_URL`, or run `make credentials-reset-key`, which
  moves the leftover to `<key file>.next.aside-<time>` instead of deleting
  it. That file still holds a private key: delete it yourself once you are
  sure nothing was sealed to it.
- Rotating and resetting need file locking, so they are refused on native
  Windows (WSL2 works).

### Secret store backends

`scripts/secret_store.py` (behind `make secrets-init`, `make secret-set`,
`make secrets-status` and `scripts/load-secrets.sh`) keeps every secret as an
item named `chanchito.<VAR>` with your user (`$USER`) as the account, and picks
the first backend that works on the host:

| Backend | Where | Notes |
|---|---|---|
| `keychain` | macOS | The login Keychain through the `security` CLI. The same items the earlier Keychain-only helpers created, so nothing to migrate |
| `keyring` | Linux desktop (also under WSL2 when a Secret Service runs there) | The [`keyring`](https://pypi.org/project/keyring/) package (`make install-py` installs it) with the Secret Service (GNOME Keyring, KWallet). Used only when its collection is unlocked: checking never pops an unlock prompt |
| `file` | Headless Linux (Raspberry Pi, server) | `local/secrets.env` (gitignored and Docker-ignored), a `KEY=value` dotenv file written owner-only (`0600`). The helper warns when it is readable by others. `CHANCHITO_SECRETS_FILE` moves it |

`make secrets-status` and `make secrets-init` print which backend is in use, and
no command but `export` (used by `load-secrets.sh`) ever prints a value. When the
helper falls back to the file on its own (no keyring installed, no Secret
Service, or a locked collection), `load-secrets.sh` says so on stderr with the
reason, and it warns when the store holds none of the secrets. Set
`CHANCHITO_SECRETS_BACKEND=keychain`, `keyring` or `file` to force one, for
example `file` on a Linux desktop whose keyring is locked when the scrapers run.
The file backend keeps secrets in plain text on disk: rely on the file mode, a
disk you control, and keep `local/` out of backups you share.

Under WSL2, keep the clone on the Linux filesystem (e.g. `~/el-chanchito`), not
under `/mnt/c`: chmod is a no-op on the Windows drives, so `local/secrets.env`
there can't be made owner-only. If the repo must live on `/mnt/c`, point
`CHANCHITO_SECRETS_FILE` at a path under `~/` instead.

### Gmail App Password

For the email parser, you need a Gmail App Password (not your regular password):

1. Go to https://myaccount.google.com/apppasswords
2. Generate a new app password for "Mail"
3. Use that 16-character password as `EMAIL_IMAP_PASSWORD`

## Dashboard Pages

When something cannot be loaded, the page says so and offers **Reintentar**,
and keeps showing the parts that did load. An amount that is not known reads
"Sin cargar", never $0. After a failed update the last loaded data stays, with
a note that it may be out of date.

| Page | URL | Description |
|---|---|---|
| **Inicio** | `/` | Monitors in warning or alert, upcoming credit card payments, scraper status, quick actions |
| **Monitores** | `/monitors` | Formula alerts over product values; each monitor's page (`/monitors/[id]`) charts its history and manages its monthly variaciones |
| **Historial** | `/history` | Net-worth timeline (patrimonio, deuda, ahorro) computed from product balances, plus legacy snapshots; "¿Qué movió mi patrimonio?" breaks a period down by product |
| **Instituciones** | `/institutions` | Every scraped product grouped by institution, with on-demand refresh; drill into `/institutions/[institution]` and `/institutions/[institution]/[product]` for balance history and movements |
| **Gastos** | `/expenses` | Transaction list (searchable by original or displayed description; the search stays in the URL as `?q=`; filterable by [rubro](#transaction-rubros); "Cargar más" adds 50 rows at a time until the last one), manual entry form, CSV import |
| **Recurrentes** | `/expenses/recurring` | Subscriptions and bills detected in your transactions, with their usual day, monthly and yearly cost, price changes and the ones that did not arrive (see [Recurring charges](#recurring-charges)) |
| **Categorías** | `/categories` | Categories (with subcategories), spend per category and category suggestions |
| **Automatizaciones** | `/automations` | Rules that fill empty transaction fields (category, description, note, internal-transfer flag, location, rubro) from conditions on the transaction; `/aliases` redirects here |
| **Presupuesto** | `/budget` | Monthly income split into budget items (Gasto fijo, Consumo estimado, Ahorro, with an optional shared ratio) and what is left over, as a live donut; `/fixed` redirects here |
| **Transferencias** | `/transfers` | Internal money movements between two of your CLP products (pending/resolved); "Vincular" links each one to the scraped debit and credit that moved the money (each side's candidates have their own search), and "Sugeridas" proposes rows that look like transfers for one-click confirm or dismiss; the search box filters the suggestions and the pending and resolved transfers by description (a transfer's own, or the original or displayed one of a row it links or suggests) |
| **Instituciones** | `/institutions` | Every institution and its products with balances; edit institutions, accounts and products from their detail pages |
| **Configuracion** | `/settings` | Budget parameters, income split calculator, monthly reset |

On screens narrower than 768 px the page list moves behind the menu button in the
top bar.

**Theme.** The control at the bottom of the page list picks **Claro**, **Oscuro**
or **Sistema**, which follows the device and changes with it. It starts in Claro.
Each browser remembers its own choice.

## Daily Workflow

1. Open the dashboard at `http://localhost:3000`
2. The **Inicio** page lists the monitors in warning or alert (or says all is in
   order) and the latest run of each scraper
3. Add manual expenses in **Gastos** or let scrapers import them automatically.
   Peso amounts can be typed as `45.000`, `45000` or `$ 45.000`, there and in
   **Presupuesto** and **Transferencias**; one that could be a decimal, like
   `45.00`, is refused. An amount in another currency keeps its decimals, after a
   point (`1234.56`)
4. When a one-off transaction should not count against a monitor this month (a reimbursed expense, a one-off purchase), add it as a variación on the monitor's page (see [Monitors and variaciones](#monitors-and-variaciones))
5. Check **Monitores** for every monitor and its day-by-day history

### Upcoming card payments

The **Próximos pagos** card on **Inicio** lists what your credit cards billed,
earliest due date first, with the same figures as the "Facturación" card on each
card's page (each row opens it). It only informs: you still pay at your bank. A
row is `Pendiente`, `Mínimo pagado` (what you paid since the closing covers the
minimum), `Vencido` or `Pagada` (until the due date passes). Dates and amounts
the dashboard worked out itself are marked as estimates.

It says **Monto sin dato**, with the reason, when the card was last read more
than two days ago, when a statement closed and has not been read yet, or when
the last reading brought no billed amount. A card whose bank never reports a
billed amount is listed only while its estimated due date is ahead. The whole
card is hidden when there is nothing to show; inactive cards and loans are never
listed.

## Monthly Workflow

At the start of each month:

1. Nothing to reset: thresholds built on `DAY_OF_MONTH()` (the "Rampa mensual"
   preset) start over on their own, and every monitor starts the month with no variaciones
2. Edit any monitor whose thresholds depend on a figure that changed (salary,
   credit card limit, etc.)
3. Review **Presupuesto** for any changes to your income or recurring items
4. Check **Historial**: net worth is computed from product balances, so there
   is nothing to enter; if an institution looks stale, refresh it from
   **Instituciones** (see [Net-worth history](#net-worth-history))

## Monitors and variaciones

A monitor is one equation over product values (for example, the checking
balance minus what the cards owe) compared against an alert threshold and an
optional warning one. Thresholds can ramp through the month; the "Rampa
mensual" preset builds `base - descuento * (DAY_OF_MONTH() - 1)`. Create them
from **Monitores > Nuevo monitor**. In a CLP monitor the "Monto fijo" and "Rampa
mensual" amounts are typed like any other peso amount (`45.000` is 45000);
inside an expression "." is the decimal point, so write `45000` there.

**Variaciones** are transactions a monitor ignores for a while, like the
"Variaciones" column of the old planning sheet: a reimbursed expense, a
one-off purchase paid from savings. On the monitor's page, the
**Variaciones** card's "Agregar variación" button searches the transactions
of the products the monitor uses, in its equation or a threshold (by
description or amount, month by month), and links the one you pick:

- From the transaction's date to the end of its month (or the date you pick
  in "Ignorar hasta"), every threshold
  shifts so the comparison reads as if the transaction never happened: an
  ignored expense on the checking account lowers a balance floor by its
  amount, an ignored card purchase does the same through `- owed`, a
  coefficient like `- owed * 0.7` scales it, and a threshold that reads the
  same product moves with it. The monitor's value stays the real one; the
  status, the margin, the history chart and the Inicio card all use the
  shifted thresholds.
- "Ignorar hasta" can be any day from the transaction's on, that day
  included, with shortcuts for the end of its month and of the next one (a
  purchase from the last days of December that you pay in January). Pick the
  day before a reimbursement arrives to stop ignoring the purchase then. The
  pencil next to a variación changes it later.
- A transaction in a foreign currency (a USD card purchase) converts at the
  same rate the monitor uses for that product, on every evaluation: its
  effect follows the live rate, it is never frozen.
- The card shows each transaction with its product and amount, its current
  effect on the alert threshold in the monitor's currency, each day's total
  and the running sum. A transaction whose product the monitor no
  longer reads says "no afecta a la expresión actual"; a deleted transaction
  stops applying and is flagged so you can remove it. Clicking a description
  opens the transaction's detail panel.
- The card's arrows browse other months. A variación that covers several
  months shows in each, from day 1 after the first; one that ends mid-month
  gets a "Deja de aplicar" row the day after.
- The card's search box finds variaciones of every month by their original or
  displayed description, grouped by month (the totals show without a
  search).

For example (synthetic figures), with a balance floor that ramps down through
the month, ignoring a $ 1.000.000 purchase on the 15th lowers the floor by
$ 1.000.000 from the 15th on, so that purchase does not trip the alert.

## Scrapers

Scrapers run independently from the dashboard. They share a PostgreSQL database.

### Fintual sign-in

Fintual retired its token-only API: reading your goals and stock positions
now requires a real web session with e-mail 2FA. Sign in once and the session
is cached to disk (`apps/scrapers/.fintual_session.json`, gitignored):

```bash
make fintual-login   # signs in, prompts for the 6-digit code Fintual e-mails you
```

The dashboard's **Iniciar sesión** button on a Fintual `inicia sesión` banner
does the same without a terminal and asks for the code in the page (see
[Signing in from the dashboard](#signing-in-from-the-dashboard)).

Scheduled scrapes refresh the cached session the way the website does, with no
2FA. Fintual drops an idle session after several hours, well before its cookie
says it expires, so while the service runs it also refreshes the session every
2 hours (`FINTUAL_KEEPALIVE_HOURS`, at least 0.25; `0` turns it off). That keepalive never
signs in or e-mails a code. You only need `make fintual-login` again when:

- the refresh token itself expires and `FINTUAL_EMAIL` is not the IMAP mailbox
  (`EMAIL_IMAP_USER`); the scraper reports ``Fintual session expired. Run
  `make fintual-login`…``. When the account *is* the IMAP mailbox, the scraper
  reads the e-mailed code and signs in by itself.
- an automatic sign-in failed. It is not retried with the same credentials
  (each attempt e-mails you a new code) until a manual login succeeds; the
  scraper reports `Fintual automatic sign-in failed earlier…`. Correcting the
  Fintual e-mail or password, or the IMAP server, user or password (in
  Credenciales or your secrets), allows one new attempt: the
  `.login-failed` marker keeps a salted fingerprint of those values (never
  the values). A marker written before fingerprints existed keeps blocking
  and takes the credentials in effect as the failed ones, so the next change
  unblocks it.

Don't let two scraper processes share one session cache at the same time (for
example `make scrapers-once` while `make dev` or `make scrapers-start` runs):
the refresh token is single-use, so one process would spend the token the
other still holds. (Override the cache location with `FINTUAL_SESSION_FILE` if
needed.)

Running scrapers in Docker? The session is cached in the `scraper_state` volume
(`FINTUAL_SESSION_FILE=/data/fintual_session.json`). Sign in *inside* the
container so it writes to that volume:

```bash
docker compose run --rm scrapers python -m scrapers.institutions.fintual
```

### Fintual stocks

If you use Fintual's stock brokerage ("Acciones"), each run also imports it,
in USD: one product per position, one for the cash not yet invested
("Acciones: saldo disponible"), and every movement of that cash as
transactions:

- A **deposit** from your bank lands on the cash wallet; a **buy** shows twice,
  as money out of the wallet and into the stock, and a **sell** the other way
  round. All of these are flagged "Transferencia interna", so they stay out of
  Gastos and Ingresos.
- A **dividend** is income on the stock (its wallet side is flagged
  internal); the **interest** Fintual pays on the uninvested cash is income
  on the cash wallet. Withdrawals, cash mergers, compensations, returns of
  capital, ACAT transfers and warrant exercises are imported too. Not every
  movement shape is verified against live data yet; each run checks that the
  movements add up to the wallet's balance and warns when they don't.
- Movements still pending show up once Fintual executes them; one still not
  executed a week after it was requested is taken as cancelled. Divestments
  are not imported (the run says how many it skipped).
- A stock bought for the first time gets its movements one run after its
  product appears. A stock you sold entirely stays as a product valued at 0;
  one that left without a sale (a share-only merger, a spinoff, shares moved
  out by ACAT) keeps its last values.
- Your [automations](#automations) apply to these rows like to any other, so
  one matching "Compra ACME" or "Intereses saldo USD" files them
  under its category; USD rows and internal transfers still stay out of the
  CLP totals.
- Each stock you hold gets its daily closing prices for the last year, kept
  from then on: its product page charts them in "Historial de precio", with
  your average cost as a dashed line.

The positions get their own **Acciones** table on Fintual's institution card,
apart from the goals' **Inversiones** one: value, shares, price, average cost,
and the gain and return on the shares still held, plus the realized result of
sales and the dividends once a position has any.

The "Transferencia interna" flag is set once, when a movement is first
imported: untick it in the transaction panel and later scrapes leave it
unticked.

On a fresh database, deploy the stock products first and let one Fintual run
finish before deploying the movements. Otherwise the movements, written
first, create the USD wallet under the generic slug `fintual-wallet-usd`: its
name corrects itself, but a product's slug never changes.

Tip: the bank debit that funded a USD deposit is spending in CLP as far as
the dashboard knows, and transfers on `/transfers` only link CLP rows. Open
that debit in the transaction panel and tick **Transferencia interna** so it
drops out of Gastos too.

### Tarjeta Lider Bci

The Tarjeta Lider Bci portal guards its login with a Cloudflare "Verifique que es
un ser humano" check that passes only for a genuine browser (a headless/automated
one gets an unsolvable interactive check). So the scraper drives a **real Chrome**
over the DevTools protocol, and by default runs it **managed**: each scrape
launches Chrome, autofills the login, reads the card, and closes Chrome. Nothing to
keep running: just set `LIDER_BCI_RUT` (+ `chanchito.LIDER_BCI_PASSWORD` in the
secret store) and it runs unattended.

Requirements: a genuine Google Chrome installed on the machine (not the Playwright
Chromium `make install` fetches) and a display (Chrome must be headed: Cloudflare
blocks headless), so this runs on a desktop session (macOS, Windows, a Linux
desktop), not inside the headless Docker container. The scraper looks in
`/Applications` on macOS; for `google-chrome`, `google-chrome-stable`,
`chromium`, `chromium-browser` and `chrome` on the `PATH`; and under
`%ProgramFiles%`, `%ProgramFiles(x86)%` and `%LocalAppData%` on Windows. Set
`LIDER_BCI_CHROME_PATH` if it's elsewhere. On a Raspberry Pi (no Google Chrome
for ARM64 Linux) it finds Debian's `chromium`, but whether Cloudflare's check
passes for it is unverified (see "Supported platforms"). The window is launched off-screen so
it doesn't flash on your desktop; if that ever misbehaves the run retries once with
a normal visible window. If Cloudflare ever shows the human-verification check (rare
for a genuine Chrome), the run falls back to a visible window so you can tick it.

To instead reuse one long-running Chrome (e.g. to avoid the window flashing, or to
sign in by hand once), start it and point the scraper at it:

```bash
make bci-lider-login                      # launches a real Chrome, signs in, leaves it running
LIDER_BCI_CDP_URL=http://localhost:9222   # add to .env; scrapes then drive this Chrome
```

In reuse mode scrapes drive that Chrome (reusing the signed-in tab or re-logging-in
via autofill) and report `Could not reach the Chrome debug port…` (an `error` run)
when it isn't up. When Chrome is up but the sign-in can't complete (a Cloudflare
check nobody ticked, or a wrong clave), the run shows `inicia sesión` and asks for
`make bci-lider-login` and `LIDER_BCI_CDP_URL`, in managed mode too: a managed
run can't share the debug port with that Chrome.
(Override the debug port with `LIDER_BCI_CDP_PORT`.)

A run never reads a portal tab signed in to another account than
`LIDER_BCI_RUT` (say, after you change the RUT in Credenciales). The managed
profile (`apps/scrapers/.bci_lider_chrome_profile`) is tied to the RUT that
last signed in with it, by a gitignored `.bci_lider_chrome_profile.account`
marker holding a salted hash, never the RUT; a profile of another RUT, or one
from before the marker existed, is deleted before Chrome starts and the run
signs in afresh. While any Chrome still holds that profile (on any port) it is
never deleted: the run fails asking you to close that Chrome. A tab the run did not sign in itself must also show that
RUT as the portal's signed-in customer (checked inside the page). In reuse
mode the Chrome is yours and is never wiped: a tab of another account, or
one that does not show its account, ends the run as `inicia sesión` asking
you to sign out of the portal in that Chrome and run `make bci-lider-login`.

Each card movement is marked billed or not by the period view it was read in
("Por facturar" or "Último periodo facturado"), and the statements the portal
lists (about 8 months, read from their PDFs) mark the movements they billed
with the statement's closing date, older stored ones included. The card's
"Facturación" figures (closing, next closing and due dates, total to pay,
minimum payment) come from the last billed period, and the USD card is valued
at the dollar the card applies ("Valor del dólar hoy").

### Mercado Pago

Mercado Pago's login cannot be automated (it asks for a reCAPTCHA and an extra
verification step), so the scraper never logs in. You sign in once, by hand, in
a **real Chrome** on a dedicated profile, and every run reuses that profile:

```bash
make mercadopago-login     # opens Chrome on Mercado Pago; sign in, it closes by itself
MERCADOPAGO_ENABLED=1      # add to .env to enable the scraper
```

`make mercadopago-login` opens a visible Chrome window on the balance page.
Sign in there (nothing is typed for you). The command then waits for three
things, in order: the balance page loads; Chrome holds a lasting session (its
`ssid` cookie with an expiry); and Chrome has written a fresh copy of that
cookie to the profile on disk (one left from an earlier sign-in does not
count), which Chrome does in batches, so this can take a while. Only then does it close Chrome (asking it to quit, as closing the
window would), check the profile on disk once more, and report success. While
it says it is waiting, leave the window open. If it fails, run it again and
stay on the balance page until the command closes Chrome itself (if the
sign-in page offers a "keep me signed in" option, tick it). The session stays
in the profile directory (`apps/scrapers/.mercadopago_chrome_profile`,
gitignored; move it with `MERCADOPAGO_CHROME_PROFILE`). Treat that directory like a password: it
holds your signed-in session.

Each run then launches that Chrome off-screen, reads and closes it (*managed*
mode). Like Tarjeta Lider Bci it needs a genuine Chrome and a display, so it
runs on a desktop session and not inside the headless Docker container. Set
`MERCADOPAGO_CHROME_PATH` if Chrome is not in a standard location and
`MERCADOPAGO_CDP_PORT` (default 9223) if that port is taken. To attach to a
Chrome you keep running yourself instead (started with
`--remote-debugging-port`, with a signed-in Mercado Pago tab open), set
`MERCADOPAGO_CDP_URL`; that Chrome is never closed.

If the scraper service is killed mid-run, its managed Chrome can outlive it on
the port. Each managed launch is recorded in a small pidfile inside the profile
directory, and the next run stops that leftover Chrome before launching
(this can take up to about 20 seconds), but only after confirming (on macOS
and Linux) that the process still carries the managed debug port and profile
in its command line and that the run which launched it is gone. A Chrome
still owned by a live run (for example an open `make mercadopago-login`
window) and anything else on the port are left alone, and the run fails with
"Port ... is already in use".

What it reads, every 6 hours:

- the wallet **balance**, on the wallet product;
- each **savings pot**, as its own savings product named after the pot;
- the wallet **movements** (the newest 100 per run, daily yield and cashback
  rows included), as transactions on the wallet. To backfill older history,
  set `MERCADOPAGO_MOVEMENT_PAGES` for one run (a number of pages of 100, or 0
  for all of them) and unset it afterwards.

What it does not read: crypto (Meli Dólar, Bitcoin: on the web it only shows
on the home page, which the scraper never opens) and movements of the savings
pots (the web shows none). A pot you close is retired once two runs in a row
read the pots list in full without it (the first only flags it, in case the
page glitched): it turns inactive at a zero balance, so it stops counting
toward net worth while its history stays, and the run's status line under
Estado de scrapers notes how many pots it retired. A run that could not read
every pot neither flags nor retires anything, and a retired pot that shows
up again comes back. Activating or deactivating a pot yourself under
Instituciones clears those flags, so the scraper never reactivates a pot you
turned off.
A monitor that references a retired pot shows as broken until the pot
reappears.

It only reads. The tab stays on the balance page and the data is fetched from
inside it, three pages and nothing else, without following redirects. When the
session is lost (Mercado Pago signed the profile out), the run ends as
`needs_sign_in` with a message asking for `make mercadopago-login`. The
scraper never retries and never tries to sign in by itself: run the command
and sign in again. In managed mode a session lost on the balance page also leaves a marker next to the
profile (`apps/scrapers/.mercadopago_chrome_profile.needs-sign-in`,
gitignored), so later runs end the same way at once without opening
Chrome. The way out is a successful `make mercadopago-login`, which removes it
(deleting the file also works).

**What has been checked against a live account.** In managed mode: a whole
run, the wallet and pot balances against what the account shows, the
movements read as a single page and as the whole history (no duplicates,
nothing skipped), movement ids staying the same from one run to the next, the
session surviving repeated runs, and a fresh sign-in whose login cookie was
already lasting surviving a SIGTERM close and relaunch. An earlier version of
the command, which waited only for the lasting cookie in Chrome, failed live:
it closed Chrome seconds later with a signal and the cookie never reached the
profile on disk. The current command (waiting for the disk and closing Chrome
by asking it to quit) passed live on a new profile: after the sign-in, two
later runs read the account. Not checked yet: signing in again on a profile
that already held a session, movement ids across separate sign-ins, what a
lost session looks like in practice, how long a sign-in lasts, and attaching
with `MERCADOPAGO_CDP_URL`. Movements between your own products
are not recognised as such: tick **Transferencia interna** on them in the
transaction panel.

### Skipo API key

Skipo is read through its official API with a personal key. Create one in
your Skipo account with read-only scopes only: `accounts:read`
(balances and ledger) and `market_data:read` (asset catalog and coin
prices). The scraper never writes. Leave the IP allowlist empty if your
scrapers run from a dynamic residential IP, since the key would stop working
when it changes.
Store it with:

```bash
make secret-set KEY=SKIPO_API_KEY
```

A rejected key (expired, revoked, missing a scope or blocked by IP) fails the
run with the HTTP status and Skipo's error code. Tokenized stocks and fiat
other than CLP are not imported yet; holding them marks the run `partial`.

### Banco Santander

The Santander scraper logs in with a headless Chromium once per run (RUT +
clave, no session kept between runs) and reads only the CLP cuenta vista: its
balance and its movements, from the JSON the bank's own site loads. Other
Santander products are ignored. It runs on the host and in the Docker
container alike.

Santander's login is protected by an edge firewall and behavioural telemetry.
The scraper never retries a failed login: if the bank shows its "Revisa tu
conexión a internet" block page, asks for a second factor (Santander Pass, a
clave dinámica) or rejects the credentials, the run fails with a message
saying which, and the next scheduled run tries again. To watch the browser
while debugging, set `SANTANDER_HEADLESS=0` (needs a display, so not in the
container).

### Banco Falabella

The Banco Falabella scraper logs in with a headless Chromium once per run (RUT +
six-digit internet clave, no session kept between runs and no second factor). It
reads three CLP products:

- **CMR Mastercard** credit card: its cupo figures from the dashboard product
  card and its movements from the card-detail table (the unbilled tab and the
  current billed statement; older statements are not read yet). Each movement
  is marked billed or not by the tab it was read from, and the billed ones
  (except a later installment, billed first on an earlier statement) carry the
  statement's closing date ("Fecha de facturación"). The card also
  gets the statement's billed amount, minimum payment and due date, the next
  closing date ("Próxima facturación"), and its billing and due days.
- **Cuenta corriente**: its available and accounting balances from the
  dashboard and its latest movements from the account detail (older months are
  not read yet).
- **Línea de crédito**: its authorized, used and available amounts from the
  dashboard, plus the daily interest rate ("Tasa diaria") from its detail. Its
  movements are not read; draws show up on the cuenta corriente.

It runs on the host and in the Docker container alike.

The movements page is intermittently slow and can return an error with a
"Reintentar" button; the scraper retries each surface a few times and records
partial coverage (a warning) instead of failing the run when one never loads. An
idle session shows a "Tu sesion expirara" modal and logs out if it is not
answered; the scraper clicks "Continuar" to stay signed in. To watch the browser
while debugging, set `BANCO_FALABELLA_HEADLESS=0` (needs a display, so not in the
container).

### Running scrapers once

```bash
make scrapers-once
```

### Running scrapers on schedule

```bash
make scrapers-start
```

Schedule per scraper:
- **Fintual**: every 6 hours
- **Buda**: every 1 hour
- **Skipo**: every 1 hour
- **BanChile**: every 24 hours
- **BCI Lider**: every 24 hours
- **Santander**: every 24 hours
- **Banco Falabella**: every 24 hours
- **Mercado Pago**: every 6 hours
- **MACH, Tenpo** (e-mail): every 30 minutes

`make scrapers-start` (like `make dev` and the Compose service) also runs every
enabled scraper once at startup, then follows the schedule. Banco de Chile is the
exception: its startup run is skipped (`omitido`) when its last successful run is
less than `BANCHILE_STARTUP_MIN_AGE_HOURS` old (default 12, `0` always runs it)
and no later run failed, was partial or was cut short, so restarts don't log in to the bank each time. **Actualizar** still refreshes it.

### Checking scraper status

The **Estado de scrapers** card on **Inicio** shows the latest run of each
scraper (one row per method and institution):
- How long ago it ran
- A status badge: `success`, `partial` (it finished with warnings), `error`,
  `inicia sesión` (`needs_sign_in`: the session is gone and the message names
  the `make <institution>-login` command to run), `omitido` (`skipped`: the
  scraper chose not to read this time, e.g. BanChile's login cooldown refused a
  full login, or its data was still fresh when the service started; nothing is broken and the previous data stands), or `running`.
  Runs that need a sign-in also get a violet banner of their own, apart from
  the red error one; skipped runs get no banner.
- An **Iniciar sesión** button in that violet banner, for institutions whose
  sign-in the dashboard can start (see below), so you don't need a terminal
- Error messages (click any finished row that has one to expand it)

### Signing in from the dashboard

The violet `needs_sign_in` banner offers **Iniciar sesión** where the scraper
service can run the sign-in itself (the service must be the one `make dev`
starts, on the machine you are sitting at, since it may open a Chrome window
there):

| Institution | What the button does |
|---|---|
| Fintual | Signs in with the configured e-mail and password, then shows a field for the 6-digit code Fintual e-mails you; needs `FINTUAL_PASSWORD` |
| Mercado Pago | Opens a visible Chrome window on its dedicated profile; sign in there (nothing is typed for you); it closes by itself, like `make mercadopago-login` |
| Tarjeta Lider Bci | Managed mode only: starts a run now, which opens a visible Chrome when the sign-in needs a human; tick the Cloudflare check if it shows one. A rejected clave still needs fixing in your secrets first |

The banner follows the sign-in and shows its result. When it succeeds the
service clears the failure marker (`.login-failed` for Fintual, the sign-in
marker for Mercado Pago) and refreshes that institution; the banner clears once
that run lands. Institutions without a button (Lider or Mercado Pago in reuse mode) still use
their `make <institution>-login`.

### On-demand refresh (from the dashboard)

The **Instituciones** page has an **"Actualizar todo"** button plus a per-institution
refresh icon. Clicking one triggers an immediate scrape instead of waiting for the
next scheduled run; the button spins ("Sincronizando…") and the page reloads the
balances once the run finishes. The dashboard asks the scraper service which
scrapers are enabled (`GET /api/scrapers/available`, proxying the control
endpoint's `GET /scrapers`) and disables the button for institutions not in
that list; the same rule keeps buttons disabled while the list is loading and
when the service isn't configured.

This works only while the scraper service is running with its **internal control
endpoint** enabled. The endpoint is an unauthenticated trigger, so it must stay on
the private network — never publish its port (see the auth issue, #23). If the
service isn't reachable the dashboard shows *"Servicio de scrapers no disponible"*
instead of spinning forever.

- **Scraper service** — set `SCRAPER_CONTROL_PORT` (a small HTTP server binds to it):
  - `POST /refresh`: trigger every configured scraper (`202` with the slugs it
    `triggered` and those it `skipped` for a cooldown, see below)
  - `POST /refresh/{slug}`: trigger one (`404` if the slug isn't configured,
    `429` with `Retry-After` when it can't run yet, see below)
  - `GET /scrapers`: the enabled scraper slugs (drives which refresh buttons
    are enabled)
  - `GET /health`: liveness check; `503` once the scheduler's heartbeat has
    stalled for 10 minutes (the Compose healthcheck reads it)
  - `GET /credentials/status`: per credential env var, booleans only
    (`fallback`, `stored`, `needs_reentry`), plus the key state (`state`:
    `ok`, `starting`, `key_mismatch`, `pending_unresolved` or
    `key_unavailable`), the public key
    ids, the active key's creation date, `max_age_days` and the last
    rotation failure; never a value
  - `POST /credentials/reload`: re-read the credentials stored from the
    dashboard and add, drop or rebuild scrapers to match (`added`, `removed`,
    `updated`, `scrapers`); both refuse browser requests the way the
    `/login` routes below do
  - `GET /login`, `POST /login/{slug}`, `GET /login/{slug}`,
    `POST /login/{slug}/code`: the dashboard's sign-ins (see
    [Signing in from the dashboard](#signing-in-from-the-dashboard)); they
    refuse requests carrying a browser `Origin` or `Sec-Fetch-Site`, and POSTs
    not labelled `application/json`
- **Dashboard** — set `SCRAPER_CONTROL_URL` to reach that server; the web route
  `POST /api/institutions/refresh` (optional body `{"institution":"<slug>"}`) proxies
  to it and returns `503` when it's unavailable.

Banco de Chile allows at most one full RUT + password login per
`BANCHILE_LOGIN_COOLDOWN_MINUTES` (default 10, `0` disables), since the bank
throttles logins. A refresh its cached session can serve goes through; one that
would need a second login inside that window is refused, and the dashboard
shows the minutes left instead. The window survives a restart of the service and
also applies to `make scrapers-once`: the last login's time is kept next to the
session file. Failed logins count too. After correcting a wrong password, wait
the minutes the `omitido` run shows and then press **Actualizar**: restarting
sooner is refused, and nothing retries before the next daily run.

Each Banco de Chile run reads the newest two card statements per currency. To
backfill older billed history (and its billing status) once, run a single
scrape with `BANCHILE_BILLED_STATEMENTS=12` (the portal lists twelve periods),
then unset it: the default keeps every regular run short.

The server binds `SCRAPER_CONTROL_HOST`, which defaults to `127.0.0.1`, so on
the host only local processes can trigger a scrape. Under Docker Compose this is
wired automatically (`scrapers` sets `SCRAPER_CONTROL_HOST=0.0.0.0` inside its
container and exposes `8080` on the compose network only, `web` points at
`http://scrapers:8080`). For **host-dev**, `make dev` wires it automatically too
(scrapers on `127.0.0.1:8080`, dashboard pointed at it). To run the pieces by
hand instead:

```bash
# terminal 1: scrapers on a schedule, control endpoint on 127.0.0.1:8080 (the default)
make scrapers-start

# terminal 2: dashboard only, reaching the scraper control endpoint
SCRAPER_CONTROL_URL=http://127.0.0.1:8080 make dev-web
```

## Managing institutions and products

Scrapers create institutions, accounts and products with generated names
("Banco de Chile - checking"). The **Editar** buttons on the Instituciones detail
pages rename them and fill in what no scraper writes:

- **Institution** (`/institutions/{slug}`): name, kind, country and site, plus a
  rename field per account. The slug is read-only: scrapers resolve the
  institution by it. This is also how the `csv_import` institution that CSV
  imports create gets a proper name.
- **Product** (`/institutions/{slug}/{product}`): name, the product it hangs from
  (a debit card under its checking account), display order and the active flag.
  A credit card also takes its **Día de facturación** and **Día de
  vencimiento** (days of the month, empty when unknown) for cards whose bank
  reports none; a scraper that does report them replaces them on its next
  refresh. Renaming never changes the slug. The slug has its own **Cambiar
  slug** action, since it moves the product page's URL; monitors are unaffected
  because they store product ids.

Kind and currency are read-only: together with the external reference they are
how scrapers recognize a product, so changing them would split it in two on the
next scrape. Scrapers stop updating a deactivated product's balance, though its
movements keep importing; its last balance keeps showing and counting toward net
worth, and monitors that reference it report no data. A product with no balance
cannot be deactivated, because it would disappear from the dashboard.

## CSV Import

1. Go to **Gastos**
2. Scroll to **Importar CSV**
3. Select a CSV file from any bank
4. The importer auto-detects separators (`,` or `;`) and column names (with or
   without accents); a separator inside a quoted cell is part of the text
5. Map columns: Descripcion, Monto, Fecha
6. Preview the first 5 rows
7. Click **Importar**

Supported date formats: `DD/MM/YYYY`, `DD-MM-YYYY`, `YYYY-MM-DD`, `YYYY/MM/DD`
(a trailing time is ignored). Rows with any other date are skipped and counted
under **Omitidos**.

Amounts: handles `1.234` (Chilean thousands separator) and `-1.234,56`

The result line counts the rows added (**Importados**), the ones already stored
(**Duplicados**) and the invalid ones (**Omitidos**). A row is a duplicate when an
earlier import into the same institution had the same date, description and
amount, even if you edited or deleted it since, so importing a file twice adds
nothing (unless you moved a row to another product: its original comes back).
Identical rows within one file are all kept.

Imports made before migration V061 could store only one of several same-day rows
whose descriptions start alike. Import those files again to add the missing
rows.

Some rows the old importer had misread come back as a second copy, next to the
old one. After importing an old file again, look for these and delete the row
in the last column (a deleted CSV row stays deleted on later imports):

| Case | How to recognize the pair | Delete |
|------|---------------------------|--------|
| The header was `Descripción` (with accent) and you did not map the columns by hand | The old row has a date as its description: `05/03/2026` instead of `COMERCIO SINTETICO` | The one described by a date |
| A comma-separated file with quoted decimals (`"-1.234,56"`) | Same date and description, amounts one peso apart: -1234 and -1235 | The -1234 one (decimals used to be cut, now they round) |
| The same kind of file, with the description after the amount | The old row has the decimals as its description: `56` or `00` | The one described by two digits |
| A quoted description containing the separator (`"COMERCIO, SINTETICO"`) | The old description stops at the separator: `COMERCIO` | The cut one |
| Dates with a time (`2026-03-05 10:30`) or without padding (`2026-3-5`), imported before 2026-09-26 | Same date, description and amount | The one without your category or notes, else either |
| You had changed the amount of an imported row | Same date and description; the new row has the amount in the file | The new one |

## Categories

Categories live on the **Categorías** page (`/categories`); what assigns them
automatically are [automations](#automations).

- **Categories**: eight come pre-seeded (Supermercado, Transporte, Restaurantes,
  etc.). Add new ones with a name, color, and icon, and edit them inline.
  Deleting a category that is in use is allowed; the page first tells you how
  many transactions and automations it has. Its transactions become
  uncategorized, automations that only set it are deleted and the others lose
  that action, and its rows are recomputed so another matching automation can
  categorize them.
- **Categorizar ahora** reapplies every enabled automation to the existing
  transactions (the same as "Reaplicar todas" on `/automations`) and reports how
  many changed.

**From a transaction**: when you change a transaction's category in its detail
panel, you can tick "Aplicar a todas las transacciones con esta descripción".
That creates a **Regla de categoría** automation with one exact condition on the
transaction's original (scraped) description, ranked above every other
automation that sets a category (an existing one for that description is reused,
pointed at the new category and enabled). The other transactions with exactly
that description (ignoring case and surrounding spaces) take the category right
away, except the ones you categorized by hand. The automation shows up on
`/automations` like any other. Without the tick, a recategorization only
changes that transaction.

**Suggestions**: for transactions without a category, the dashboard suggests one
learned from the transactions you already categorized (by hand or by an
automation).
Descriptions are compared without digits, accents, punctuation or filler words
(company suffixes such as "SpA" or "Ltda", "compra", "pago"); the same
description counts most, then descriptions sharing most of their words. A
suggestion only shows when one category clearly wins, with a short reason such
as "3 transacciones similares están en Supermercado". Nothing is applied on its
own:

- In the transaction detail panel, "Aplicar" categorizes that transaction (as a
  manual recategorization), "Aplicar siempre" creates the exact category
  automation described above, and "Ignorar" hides the suggestion until the page
  reloads.
- The **Sugerencias** card on `/categories` lists the uncategorized
  transactions grouped by description. "Aplicar a estas N" categorizes those
  rows once (marked manual, no automation), "Aplicar siempre" creates the exact
  category automation,
  and "Ignorar" stops suggesting that category for that description for good
  (a different suggested category still shows).

Transactions whose category you cleared by hand get no suggestions.

## Recurring charges

**Gastos > Recurrentes** (`/expenses/recurring`) lists the subscriptions and
bills found in the transactions of your accounts and cards. Nothing is stored
until you add one to Presupuesto.

- **What counts**: at least three charges with the same name on the same
  product, once a month near the same day, for a steady amount. A bill whose
  amount moves needs four (up to 10% around its usual value) or six (up to
  about a third, only when its rubro or name shows a bill: electricity, gas,
  water, phone, insurance, rent, school or tolls), and a steadier day. Regular shopping does not count when its
  rubro or name shows a supermarket, restaurant, pharmacy or fuel station. It
  prefers missing one over inventing one, so a bill that doubles in winter or
  whose text changes every month may not appear. An instalment purchase that
  the bank does not mark as such can.
- **Ver los N cobros** shows the charges it was detected from; each opens its
  transaction.
- **Subió 12%** compares the last two prices. A service priced in another
  currency is compared in that currency when the bank reports it.
- **No llegó este mes** waits seven days after the usual day, and shows only if
  complete scrapes at most a week apart (or, for an imported account, imported
  transactions as close together) cover those days. Otherwise the row says what is not
  known, and once the data is two months behind, the page only counts the
  charge. A pending charge,
  the same name on another card, or a longer or shorter version of the name for
  about the same amount on the same product, counts as arrived. After a second month
  without it, the charge leaves the list.
- **Agregar a Presupuesto** opens a budget item with the name, the monthly
  amount in pesos and the type filled in; it is saved when you press "Agregar".
  A charge whose name matches a current item links to it instead. If only the
  amount is the same, the row asks.

## Automations

The **Automatizaciones** page (`/automations`) holds rules that fill in
transaction fields on their own. Each automation has conditions on the
transaction and one or more actions:

- **Conditions**: Descripción (contiene, es exactamente, empieza con, no
  contiene; always on the original scraped text, ignoring case), Monto (minimum,
  maximum or both, in one currency; expenses are negative unless you tick
  "Valor absoluto"; use the same value in both for an exact amount), Tipo de
  movimiento (gasto or ingreso), Moneda, Producto, Institución, Tipo de
  producto, Rango de fechas, Día del mes, Día de la semana, Ubicación (país,
  ciudad or lugar as text, which "Buscar lugar" can fill from a place picked on
  the map; or "Cerca de (mapa)": a pin and a radius from 50 m to 50 km, which
  only transactions with coordinates can match), Rubro del comercio (MCC: one of
  a list of codes or whole rubro groups; it matches the rubro the card network
  reported or, when it reported none, one assigned by hand; a rubro another
  automation assigns never feeds it) and Categoría actual (empty, or one of a list). "Todas las
  condiciones" needs every one to hold; "Cualquier condición" needs one.
- **Actions**: Asignar categoría, Cambiar descripción (what the dashboard shows
  instead of the scraped text), Agregar nota, Marcar como transferencia interna,
  Asignar ubicación (a place, a city, a country, a pin on the map or any of
  them; picking a place on the map fills the fields and the pin, which stay
  editable; only for transactions with no location at all, and the scrapers
  never overwrite it), Asignar rubro (one rubro from the fixed list, grouped
  by rubro group; only for transactions whose card network reported none, and
  a rubro it reports later is the one that counts).

Automations only fill empty fields: they never replace a category, description,
note, transfer flag, location or rubro you set by hand. When two automations want the same
field, the one with the higher priority wins (on equal priority, the older
one). They run on every new transaction as it is inserted, whatever its source
(scrapers, CSV import, manual entry); this happens in the database (see
[ARCHITECTURE.md](ARCHITECTURE.md#database-schema-er-diagram)), so there is
nothing to run.

**Nueva automatización** starts from a preset that prefills the editor:
**Alias de descripción** (an exact description renamed, optionally only within
an amount range), **Regla de categoría** (a description keyword categorized),
**Transferencia interna** (a description keyword flagged as an internal
transfer) or **Personalizada** (anything). The badge in the list keeps the
preset only while the automation still has that shape (an automation saved
without a preset shows no badge). Leave the name empty to
get one generated ("description → result" for a preset, the automation's
summary otherwise). A new automation's priority starts one above every
existing automation, so it wins the fields it sets; lower it if an older one
should keep winning.

The editor previews the automation as you build it: how many transactions its
conditions match and how many an action would change. One line per action
says, over every match, how many it would change and why the others would not
(edited by hand, already holding a value, already that value, a custom
description shown instead, or kept by a higher-ranked automation, named with
its priority). When another automation outranks it, **Subir prioridad a N**
sets the priority one above the highest of them. The most recent matches list
each action as a chip: the ones that would apply, and the others struck
through with a short reason (hover for the automation that keeps the field). A
search box narrows the matches. Saving a new
automation applies it to the existing transactions unless you untick "Aplicar a
transacciones existentes"; editing or deleting one recalculates the
transactions it filled or now matches unless you untick "Recalcular
transacciones afectadas". Switching one on or off in the list always
recalculates them. **Reaplicar todas** recalculates every transaction with the
enabled automations and reports how many changed.

Amounts and priorities are typed as text: write `1.000.000` or `1000000`, and
decimals with a comma (`1.234,56`) or a dot (`1234.56`); a value the editor
cannot read is flagged instead of dropped.

From a transaction's detail panel, "Crear alias para esta descripción" opens
the editor with an alias already keyed on its exact original description
(`/automations?new=alias&description=...`; `?new=category&description=...&categoryId=...`
opens a category rule the same way).

## Transaction rubros

A transaction's detail panel shows its **Rubro del comercio**: the merchant
category code (MCC) the card network reported, or, when it reported none, the
rubro assigned to it, with who assigned it (by hand or which automation). Only
a transaction without a reported rubro can have one assigned, changed or
removed by hand, from the fixed list grouped by rubro group; automations then
leave it alone. If the card network reports a rubro later, that one counts and
the assigned one shows as inactive next to it. Spend by rubro and the category
suggestions read the same rubro, so an assigned one counts there too.

On **Gastos**, the **Rubro** picker above the list keeps the transactions of
one or more rubro groups, single codes or "Sin rubro". It combines with every
other filter and stays in the URL (`?rubro=supermercados,5812,none`).

**Ver por: Categoría | Rubro** switches the spending chart on Gastos, Inicio,
and each product and institution page. It appears once some of the spend shown
has a rubro; when only part of it does, a note gives the share. Clicking a rubro
filters the Gastos list by it (on Inicio, it opens the rubro's panel). On
Gastos, a rubro filter also narrows the category chart, and a category filter
the rubro chart.

**Gastos > Rubros** (`/expenses/rubros`) shows monthly spending by rubro group
as stacked bars and a table, like the Categorías tab next to it. Expand a group
to see its codes; a "Devoluciones e ingresos" line under them covers codes that
got more back than they spent in a month. Spending without a rubro has its own
"Sin rubro" row, last, and the header gives the share of spending that has one.
Choosing a rubro opens its panel, the same one categories have: period, monthly
bars, splits by code, product and institution, "Categorías en este rubro" and
its transactions. A category's panel shows "Rubros en esta categoría" when any
of its spending has one. Each line of those two sections opens Gastos with both
filters and the panel's period. Rubros are a fixed list: nothing here edits them.

## Why two spending totals can differ

Charts and tables by category or rubro show **net** spending: a refund lowers
its own category, down to zero at most. The Gastos and Ingresos cards are
**gross**. When that makes a difference, a line under the charts on Inicio, Gastos
and each product or institution says so ("Gasto neto total $130.000: $160.000 brutos menos $30.000 en devoluciones...") and
**Ver desglose** lists gross, refunds and net per category. Also:

- The cards add up the peso transactions loaded so far; the chart covers the
  whole period and converts other currencies at the current exchange rate, not
  the one of the purchase day.
- Month by month, a refund only lowers the month it arrives in, down to zero. What
  is left over is not subtracted from the total; the category's panel does
  subtract it.
- Income without a category (or rubro) is never subtracted, except in the panel
  of "Sin categoría" ("Sin rubro").
- The month picked on Gastos is the transaction's **Mes asignado**; the other
  pages use its date.

## Transaction locations

A transaction's detail panel has an **Ubicación** row. Editing it shows a place
search, a map and the Lugar / Ciudad / País fields:

- Typing 3 or more characters lists matching places, biased towards the pin or
  the map's centre; picking one fills Lugar, Ciudad, País and the coordinates.
- Clicking the map or dragging the pin sets the coordinates and looks up Ciudad
  and País for that point (Lugar is left as you wrote it). **Usar mi
  ubicación** asks the browser for your position.
- The text fields stay editable by hand, so saving never depends on the map
  provider; **Quitar pin** keeps the text and drops the coordinates.

The map provider is chosen at runtime by `GET /api/maps/config`:

- **OpenStreetMap (default, no key):** tiles from `tile.openstreetmap.org`,
  search and reverse lookups from [Photon](https://photon.komoot.io) (komoot's
  public OpenStreetMap geocoder).
- **Google Maps:** set `GOOGLE_MAPS_API_KEY` (and optionally
  `GOOGLE_MAPS_MAP_ID`) in `.env`; `make up` passes both to the web container,
  `make dev` reads them from `.env`, and `make dev-web` needs them exported.
  Restart the dashboard after changing them; no rebuild is needed. In the
  Google Cloud console:
  1. Enable the **Maps JavaScript API**, **Places API (New)** and **Geocoding
     API**.
  2. Restrict the key to **HTTP referrers** (for example
     `http://localhost:3000/*` and your dashboard's own URL) and, under API
     restrictions, to those three APIs. The key is sent to the browser by
     design, so these restrictions are what keep it from being reused
     elsewhere.
  3. Optionally create a **Map ID** (JavaScript, vector) for
     `GOOGLE_MAPS_MAP_ID`; without one the picker uses Google's `DEMO_MAP_ID`.

Either way, the picker's requests go straight from your browser to that
provider: map tiles for the area you look at, the search text you type, and
the coordinates of the pin you drop. The dashboard server sends nothing to
them, and nothing is requested until you open the location editor.

## Internal transfers

A transfer on `/transfers` records money moving between two of your own CLP
products, for example paying a credit card from checking. When the scrapers
import both legs, link them with **Vincular**: pick the outgoing transaction on
the source product and the incoming one on the target. Only rows with exactly
the transfer amount (no fee tolerance), the right sign, and a date within 5
days of the transfer are offered, and a row can serve one transfer at most.

Linked rows are flagged as internal transfers: they stay in every list with a
"Transferencia interna" badge but drop out of the Gastos / Ingresos / Neto
totals on `/expenses` and every spending chart. A product page's "Flujo mensual"
and balance chart still count them, since the balance really moved.
Unlinking (or deleting the transfer) clears the flag.

A pending transfer turns resolved by itself once every side whose product has
transactions is linked. A side whose product has none (a fund, a term
deposit) stays unlinked; resolve that transfer by hand with the check button.
Unlinking never moves a transfer back to pending.

### Suggested transfers

The **Sugeridas** section, above Pendientes, proposes scraped rows that look
like internal transfers, so most linking is a click on **Confirmar**. It is
hidden when there is nothing to suggest. Suggestions are computed on each load
from the last 90 days of CLP rows that no transfer links and that are not
already flagged. The clearest pairs are linked on their own (see
"Automatic links" below); everything else waits for you.

Two kinds:

- **Pair**: a debit on one product and a credit of exactly the same amount on
  another, dated at most 3 days apart. Paying a credit card from checking is
  the usual case. A row with several possible partners shows once per partner
  ("una de N opciones"); confirming one drops the rest.
- **One side only**: a debit whose description names a CLP product with no
  transactions (a fund, a term deposit), by its product name, or by its
  institution's name when the debit is at another institution. Names shorter
  than 5 characters and generic kind labels never match.

Each suggestion shows a score and its evidence, from simple additive signals:

| Signal | Points | Evidence |
|---|---|---|
| Same amount (pairs, always) | 40 | "Mismo monto" |
| Date gap (pairs; a one-sided balance rise) | 30, minus 10 per day | "Mismo día", "1 día de diferencia" |
| Description names the target product | 25 (10 for an institution name shared by several such products) | "La glosa menciona ..." |
| Target's balance rose by the same amount (within 2%) within 3 days | 30 | "Depósito similar en ..." |
| A keyword (Traspaso, Transferencia, Pago tarjeta, Abono, Pago TC) in either description | 15 | "Glosa '...'" |
| A confirmed pattern: same products and description prefix | 50 | "Patrón confirmado antes" |
| Same products as a confirmed suggestion, other description | 20 | "Mismos productos que una transferencia confirmada" |

**Confirmar** creates a resolved transfer (the source row's date and
description, its amount) and links its rows exactly as Vincular does, so they
drop out of Gastos and Ingresos. A one-sided suggestion links only the source.
It also saves a pattern: the two products and the start of the source
description, lowercased without accents or digits, so account numbers and
dates do not matter. Later rows matching it rank first. Patterns live in
`confirmed_transfer_patterns`; deleting a row there removes its boost.

**Automatic links**: loading the suggestions (the Transferencias page, or the
detail panel's hint) confirms every pair scoring at least 85 whose rows no
other suggestion uses, for example a same-day card payment with a transfer
keyword. A row with two possible partners, or a debit that also has a
one-sided suggestion, stays a manual choice, and one-sided suggestions are
never linked on their own. The transfer is flagged `auto_linked` and shows an
**Automática** badge in the transfer lists and the transaction detail panel.
An automatic link saves no pattern, so it never pushes the next one past the
bar. **Deshacer vínculo** (the undo arrow in the lists) deletes the transfer.
Deleting any transfer that linked both rows, automatic or not, dismisses that
pair so it is not linked again; editing a transfer's links by hand dismisses
the pair it had too, and makes an automatic transfer an ordinary one.

**Descartar** remembers the dismissal in `dismissed_transfer_suggestions`, so
the suggestion does not come back. A dismissed pair is that exact pair of
rows. Dismissing a one-sided suggestion hides every one-sided suggestion for
that debit (all target products), but not its pairs.

Known limits: one balance rise can back several debits of about the same
size; an institution-name match lists every product without transactions at
that institution (scored lower when there are several); transfers with a fee
on top have no exact pair. The transaction detail panel shows "Parece una
transferencia interna" for a row in a current suggestion.

## Net-worth history

**Historial** charts patrimonio, deuda and ahorro (patrimonio minus deuda).
Two kinds of points feed it:

- **Calculado**: one point per day with product observations, carrying each
  product's latest snapshot forward. Patrimonio is the sum of asset products
  and deuda the amount owed on liability products (`credit_card`,
  `line_of_credit`, `loan`, `mortgage`), all converted to CLP, so debt needs
  no manual entry: scraping the card or línea is enough.
- **Histórico**: legacy `wealth_snapshots` totals entered by hand before the
  migration to product balances. They are authoritative up to the last legacy
  date, which keeps the chart continuous across the boundary, and can be
  deleted from the table. There is no form to add them.

Legacy snapshots can still be posted through the API, but only to backdate
history, and a backdated snapshot must never hide a computed point. The date
must be before today and before the first real product observation after the
latest legacy date; that date or later answers `409`. Dates inside legacy
history are always accepted (a date that already has a snapshot answers
`409`). The migration's backfill rows, which decomposed the three legacy
component columns into per-product rows on legacy dates, don't count as
observations.

```bash
# Synthetic values
curl -X POST http://localhost:3000/api/wealth \
  -H "Content-Type: application/json" \
  -d '{"snapshotDate":"2023-03-01","patrimonio":2500000,"deuda":999999}'
```

`deuda` defaults to 0; `fintualBalance`, `mercadopagoBalance`,
`banchileSavings` (informational component columns) and `notes` are optional.
Amounts are rounded to whole pesos. `make seed-legacy-history` posts a set of
synthetic legacy snapshots for demos.

### What moved net worth

The **¿Qué movió mi patrimonio?** card lists the products behind the change in
ahorro between two days, largest first, and adds up exactly to the chart's
difference. Pick a quick period, or type two dates and press **Comparar**.

- Paying a debt raises ahorro; the money leaving the account lowers it.
- **Cambios de registro** groups products that "empezó a registrarse" inside the
  period, and cards whose debt started or stopped being reported. The first
  balance changes the total without being a gain or a loss; what the product
  moved after that is shown beside it.
- For Fintual goals and stocks, "Aportes netos" and "rentabilidad" appear only
  when the reported figures can tell them apart. Other investments say that they
  cannot be split.
- A closed product, or one whose balance stopped being read, says so with its
  last date.
- Both dates use today's exchange rates and crypto prices, so the effect of
  those moving is not shown.
- Dates before the first day with product balances are refused: legacy snapshots
  only have totals.

## API Reference

All API routes are under `/api/`:

| Method | Endpoint | Description |
|---|---|---|
| GET/POST | `/api/monitors` | Monitors with their current evaluation (line-chart monitors add a 30-day sparkline); create |
| GET/PUT/DELETE | `/api/monitors/[id]` | One monitor with its history (`?days=N` or `?from=&to=`), referencias and variaciones; update; delete |
| POST | `/api/monitors/preview` | Validate and evaluate an unsaved monitor (`monitorId` applies that monitor's variaciones) |
| GET/POST | `/api/monitors/[id]/adjustments` | Variaciones with their transaction and current effect, and `totals` per day they change (`?month=YYYY-MM`); link one from `{ transactionId, endDate? }` (`endDate`: last `YYYY-MM-DD` day to ignore it, by default its month's last; 400 if it is before the transaction or the monitor does not reference its product, 409 if already linked) |
| GET | `/api/monitors/[id]/adjustments/candidates` | Transactions of the monitor's products (equation or thresholds) that can become variaciones (`?q=`, `?month=YYYY-MM`, `?limit=`) |
| PATCH/DELETE | `/api/monitors/[id]/adjustments/[adjustmentId]` | Change its last day from `{ endDate }` (null = its month's last); unlink one variación (the transaction stays) |
| GET | `/api/institutions` | Institutions + nested products (balances included) + CLP subtotals |
| GET/PATCH | `/api/institutions/[slug]` | One institution, same shape as a list item; edit `name`, `kind`, `country`, `url` |
| GET/PATCH | `/api/institutions/[slug]/products/[product]` | One product (with its `defaultName`) plus its balance history, recent transactions (shown `description` and original `rawDescription`) and, for a stock, its daily closes (`prices`: `{date, price}` oldest first, empty without a ticker); edit `name` (`null` resets it to `defaultName`), `slug`, `parentProductId`, `isActive`, `displayOrder`, and for a credit card `statementDay` / `dueDay` (1 to 31, `null` clears; merged into `attributes`) |
| PATCH | `/api/accounts/[id]` | Rename an account (`name`) |
| POST | `/api/institutions/refresh` | Trigger a scrape (all, or `{institution}`) |
| GET | `/api/credentials` | Per institution and field: `stored`, `needsReentry`, `fallback` (`null` when the scraper service is down) and `updatedAt`; whether saving works (`canSave`, `saveBlocked`, `keyMismatch`) and the active key's dates (`key`); never a value |
| PUT/DELETE | `/api/credentials/[slug]` | PUT `{ fields: { key: value } }` seals and stores some or all fields (`503` with a `reason` while the scraper service cannot confirm the active key; a retryable `409` if the key rotated twice under the request); DELETE forgets every field, or one with `?field=`. Both answer `applied` (whether the scraper service picked the change up; `null` when unreachable) |
| GET | `/api/scrapers` | Latest run per scraper |
| GET | `/api/scrapers/available` | Enabled scraper slugs, from the scraper service |
| GET/POST | `/api/transactions` | Transactions (list, create; create takes an optional `location`); the list filters by `month`, `from`/`to`, `productId`, `institution`, `categoryId`, `rubro` (comma-separated group slugs, 4-digit codes or `none`; any of them matches) and `q` (every word in the original or the displayed description, ignoring case and accents), and pages with `limit` (default 50, at most 500) and `after` (`<transactionDate>_<createdAt>_<id>` of the last row received) |
| GET/PATCH/DELETE | `/api/transactions/[id]` | One transaction with product, institution, category, location and notes; PATCH edits `description`/`customDescription`, `amount`, `transactionDate`, `scheduledMonth`, `categoryId`, `isInternalTransfer`, `productId`, `location`, `notes` (trimmed, max 2000 chars, blank or `null` clears) and `assignedMerchantCategoryCode` (a known 4-digit code, or `null` to clear; 400 when the row has a reported code or the code is unknown); DELETE soft-deletes imported (scraped or CSV) rows and hard-deletes manual ones |
| POST | `/api/transactions/[id]/category-rule` | `{ categoryId, onlyIfUncategorized? }`: categorizes the row (manual), creates or reuses a category automation with an exact condition on its original description (ranked above the other category automations), and gives the category to every other row with that description not categorized by hand (with `onlyIfUncategorized`, only to rows without one); returns `{ automation, created, updatedCount, transactionUpdated }` |
| POST | `/api/import` | CSV import; answers `{ imported, duplicates, skipped, total }` (rows added, already stored, invalid, received) |
| GET | `/api/maps/config` | Map provider for the location picker: `{ provider: "google", apiKey, mapId }` when `GOOGLE_MAPS_API_KEY` is set, else `{ provider: "osm" }` (never cached) |
| GET | `/api/transactions/[id]/category-suggestion` | `{ suggestion }`: the suggested category (`categoryId`, `categoryName`, `confidence`, `matchCount`, `exact`, `reason`) of an uncategorized row, or `null` |
| GET/POST/PUT | `/api/categories` | Categories with their transaction counts and `automationCount` (automations that set them); create a category; reapply every automation (PUT, returns `{ assigned }`) |
| PATCH/DELETE | `/api/categories/[id]` | Update or delete a category (its transactions become uncategorized; automations stop referring to it: `set_category` on it is removed, it leaves `category in` conditions, and an automation left with no action or no condition is deleted; its rows are then recomputed) |
| GET/POST | `/api/automations` | Automations in rank order (priority desc, oldest first); create `{ name, conditions, actions, matchMode?, priority?, enabled?, preset?, applyToExisting? }` (actions: `set_category`, `set_description`, `set_note`, `mark_internal_transfer: true`, `set_location: { name?, city?, country?, latitude?, longitude? }`, coordinates both or neither, `set_merchant_category: "5812"`; a location condition is `{ field: "location", subfield: "country" | "city" | "name", op: "exact" | "contains", value }` or `{ field: "location", op: "near", latitude, longitude, radius_m, label? }` with `radius_m` an integer from 50 to 50000) (default applies it to the existing rows; returns `{ automation, changed }`; 400 when it names a category, product or rubro group that does not exist, or a rubro that is not known) |
| PATCH/DELETE | `/api/automations/[id]` | Partial update with `recompute` (default true: rows it owned or matches before and after are recomputed); delete with `?recompute=true\|false` (default true). Both return the `changed` row count |
| POST | `/api/automations/preview` | `{ definition, selfId?, search?, limit? }`: `{ matchCount, wouldChangeCount, actionSummary, sample }` over the non-deleted rows; `actionSummary` has, per action of the definition and over every match, `{ pending, blocked: { <reason>: n }, outranking: [{ id, name, priority, count }] (top 3), outrankingMaxPriority }`; each sample row has `pendingActions` and `outcomes: [{ action, pending, reason?, automationId?, automationName?, automationPriority? }]`, reasons `same_value`, `overridden_by_custom_description`, `outranked`, `manual`, `not_empty`, `missing_category`, `source_code`, `unknown_merchant_category` (`no_match` never shows, every row matches); nothing is written; 503 when it runs past its 5 s statement timeout |
| POST | `/api/automations/reapply` | `{ automationId? }`: recompute that automation's rows, or every row; returns `{ changed }` |
| GET | `/api/automations/options` | What the condition builder offers: products (with institution, kind and currency), institutions, currencies and location countries and cities |
| GET | `/api/categories/suggestions` | `{ suggestions }`: uncategorized rows grouped by description with their suggested category, count, latest date and a sample transaction id; dismissed ones left out |
| POST | `/api/categories/suggestions/apply` | `{ description, categoryId }`: categorizes (manual) the uncategorized rows with that description once; returns `{ updatedCount }` |
| POST | `/api/categories/suggestions/dismiss` | `{ description, categoryId }`: stops suggesting that category for that normalised description |
| GET/POST/PUT/DELETE | `/api/fixed-expenses` | Budget items CRUD (Presupuesto); `kind` is `fixed` (default), `estimated` or `savings` |
| GET | `/api/recurring-charges` | `{ today, charges, stale }`: detected subscriptions and bills, dearest first, each with `day`, `monthly`, `yearly`, `monthlyClp`, `priceChange`, `status` (`ok`, `missing`, `unknown`), `expectedDate`, `coveredThrough`, the `occurrences` it is based on and its `budget` item; `stale` counts the ones left out because their data is months behind |
| GET/PUT | `/api/budget-settings` | `{ monthlyIncome }`: the monthly income the budget splits (0 until saved); PUT takes a whole, non-negative CLP amount |
| GET/POST/PUT/DELETE | `/api/transfers` | Internal transfers (POST needs distinct CLP `fromProductId` + `toProductId`); GET includes the linked `fromTransaction` / `toTransaction` (original `description` and shown `displayDescription`) |
| PUT | `/api/transfers/[id]/links` | Set or clear the linked transactions: `{ fromTransactionId?, toTransactionId? }` (null clears, omitted keeps) |
| GET | `/api/transfers/[id]/candidates` | Per side, the unlinked transactions a transfer may link (same amount, right sign, within 5 days), with their original `description` and shown `displayDescription` |
| GET | `/api/transfers/suggestions` | `{ suggestions }`: likely internal transfers (pairs and one-sided), highest score first, with legs (original `description`, which the score reads, and shown `displayDescription`), `score` and Spanish `evidence`; `?transactionId=` keeps those using that row |
| POST | `/api/transfers/suggestions/confirm` | `{ sourceTransactionId, targetTransactionId }` (pair) or `{ sourceTransactionId, targetProductId }` (one-sided): creates and links a resolved transfer and saves the pattern; 201 with the transfer, 409 when a row is already linked or flagged |
| POST | `/api/transfers/suggestions/dismiss` | `{ sourceTransactionId, targetTransactionId? }`: hides that suggestion (no target = the debit's one-sided suggestions); idempotent |
| GET/POST/DELETE | `/api/wealth` | Net-worth series (GET); backdate a legacy snapshot before the derived series starts (POST); delete a legacy snapshot (DELETE) |
| GET | `/api/wealth/changes` | What moved net worth between two dates (`?from=&to=`, both required): the two points compared, `change` and one row per product adding up to it (`change`, `status`, `from`, `to`, `split`, `lastCheckedOn`...), largest first; 400 with `reason` and `supportedFrom` when `from` is before the first computed point |
| POST | `/api/auth/login` | Exchange `DASHBOARD_PASSWORD` for a session cookie |
| POST | `/api/auth/logout` | Clear the session cookie (public) |
| GET | `/api/auth/session` | `{ enabled, authenticated }` (public) |

When `DASHBOARD_PASSWORD` is set, every route above except the three marked
public (`/api/auth/login`, `/api/auth/logout`, `/api/auth/session`) answers `401`
without a valid session. Mutating requests are rejected with `403` when they look
cross-origin, logout included, and that check runs with or without a password
(so under `make dev` too). Clients that send neither `Origin` nor
`Sec-Fetch-Site`, such as curl, are not affected. Without a password the
dashboard also answers `403` to every request whose `Host` is not
`localhost`, `127.0.0.1` or `[::1]` (any port), which blocks DNS rebinding.
Reaching `make dev` from another device (a phone on the LAN, a tunnel)
therefore needs `DASHBOARD_PASSWORD` set, and `DASHBOARD_HOST` once the dev
server binds to loopback by default.

Request bodies and query strings are validated before anything touches the
database. A JSON body must be sent as `Content-Type: application/json`
(parameters such as `; charset=utf-8` are fine), or the route answers
`415 {"error": "Content-Type must be application/json"}`; the refresh route's
body is optional, but one that is present follows the same rule.
An empty or malformed JSON body answers `400 {"error": "Invalid JSON body"}`;
a body or query string that fails its schema answers `400` with `error` (the
first problem, prefixed by its field), `field`, and `issues` (every problem as
`{ path, message }`). Dates are `YYYY-MM-DD`, ids are uuids, amounts are numbers
rounded to whole pesos (`0` included), and `kind` and transfer `status` must be
one of the values the schema defines.

## Deployment

### Authentication (read this first)

> **Never expose the dashboard publicly without `DASHBOARD_PASSWORD`.** Every
> page and every `/api/*` route serves your real financial data. In production
> (`next build` + `next start`, or the Docker image) the app **fails closed** if
> the variable is unset: pages render a "not configured" notice and the API
> answers `503`. Nothing is served, but nothing is protected either until you
> configure it.

The dashboard uses a single shared password (single-user by design; there is no
user management). Setup:

```bash
# store it in the secret store alongside the scraper secrets
make secret-set KEY=DASHBOARD_PASSWORD
# ...and export it for one deploy only (load-secrets.sh skips it, see below).
# The subshell scopes the password to `make up`; a missing secret stops it.
( dashboard_password=$(make -s secret-export KEY=DASHBOARD_PASSWORD) &&
  eval "$dashboard_password" && make up )

# or export it yourself (Compose passes it through to the web service)
export DASHBOARD_PASSWORD='choose-a-long-random-one'
```

Surrounding whitespace is trimmed (a trailing newline from a Keychain or
Docker-secret round trip is the usual culprit) and a warning is logged when that
happens; a whitespace-only value counts as unset.

Logging in sets an httpOnly, `SameSite=Lax` cookie holding a signed token
(HMAC-SHA256, key derived from the password with PBKDF2), so **changing
`DASHBOARD_PASSWORD` immediately logs every session out**. The cookie is marked
`Secure` whenever the request arrives over HTTPS; in that case it is also named
`__Host-chanchito_session`, which pins it to the exact host, and the unprefixed
name is no longer accepted. To have `X-Forwarded-Proto` count as HTTPS (a
TLS-terminating reverse proxy), set `DASHBOARD_TRUST_PROXY` (below).

Login attempts are serialized process-wide, so at most one password check runs at
a time and each failure holds the line for 500 ms: that is a hard global ceiling
of roughly two guesses per second no matter how many clients pile on, and a flood
is turned away with `429` instead of queueing ahead of you. On top of that, each
client address gets its own lockout: after 5 consecutive failures **from that
client** the endpoint answers `429` with `Retry-After`, backing off exponentially
up to 5 minutes. A successful login clears that client's counter, an idle
15-minute window decays it, and a client that has been locked for more than 30
minutes straight has its password checked again (a correct one gets in, a wrong
one still gets `429`).

Someone hammering the login therefore locks out the address they are hammering
from, not you, and cannot keep you out indefinitely even if they manage to look
like you. If you do lock yourself out, wait for the window in `Retry-After`, log
in from another network, or restart the web service.

### Behind a reverse proxy: `DASHBOARD_TRUST_PROXY`

`X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-For` are just request
headers: anyone can send them, and there is no untainted signal to check them
against (the Next server even derives the request URL's own scheme from
`X-Forwarded-Proto`). They are therefore **ignored by default** and only honored
when you declare that a proxy is in front:

```bash
DASHBOARD_TRUST_PROXY=1   # 1, true, yes or on; anything else (or unset) is off
```

| Setting | Forwarded host (Origin check) | Forwarded proto (`Secure` cookie) | Forwarded client address (lockout scope) |
|---|---|---|---|
| unset (default) | ignored, `Host` is used | ignored; the cookie is `Secure` only when the connection itself is HTTPS and nothing forwarded a scheme | the caller's claim, which only ever scopes the caller's own lockout, and the connection's address when it made no claim |
| `1` | first entry honored | first entry honored | first entry honored |

**Set it whenever a reverse proxy sits in front**, and only then: the proxy must
overwrite these headers rather than pass a client's through. Without it a proxy
that rewrites `Host` makes every write look cross-origin (`403`), and a
TLS-terminating proxy leaves the session cookie without the `Secure` flag,
because `next start` stamps `X-Forwarded-Proto` on every request and an untrusted
stamp is worth nothing. Enabling it asks for the password once more, since the
session then moves to the host-pinned cookie name.

> **Symptom to recognize: a login that loops with no error.** If the app answers
> `200` to the login, the browser returns to `/login` immediately and nothing is
> shown, the session cookie is being dropped. That happens when the cookie is
> marked `Secure` (so it is also `__Host-`) while the browser is talking plain
> HTTP: browsers discard such a cookie silently. The usual cause is a proxy that
> stamps `X-Forwarded-Proto: https` unconditionally while still being reachable
> over `http://` (LAN access, a half-configured tunnel) together with
> `DASHBOARD_TRUST_PROXY` on. The login page now checks the session before
> navigating and reports it instead of looping, and the server logs one warning
> the first time it sets a `Secure` cookie on a forwarded header's word alone.
> The fix is to serve the dashboard over HTTPS, or to unset
> `DASHBOARD_TRUST_PROXY`.

`DASHBOARD_SESSION_MAX_AGE` controls how often the password is asked again:

| Value | Behavior |
|---|---|
| unset | Default: re-login 12 hours after logging in |
| `30m`, `12h`, `7d`, `30d` | Absolute expiry after that duration (not sliding) |
| `3600` | Same, in seconds |
| `browser` | Session cookie: re-login on every new browser session (the token still carries a hard 30-day cap) |
| `unlimited` | 400 days (the browser's cookie ceiling); sessions effectively last until the password changes |

An unparseable value falls back to `12h` and logs one warning at startup.

Auth is skipped only in `next dev` with `DASHBOARD_PASSWORD` unset, so `make dev`
stays frictionless. `scripts/load-secrets.sh` deliberately does **not** export
`DASHBOARD_PASSWORD`, so storing it in the secret store for deploys never turns
the login on locally; production reads it from the environment (Compose passes it
through), never from the store. To exercise the login locally, opt in per run:

```bash
DASHBOARD_PASSWORD='changeme-example' make dev-web
```

Treat the password as one layer, not the whole story: prefer keeping the
dashboard off the public internet entirely (Tailscale or another VPN), or behind
a reverse proxy that terminates TLS and adds its own access control.

### Reaching the dashboard from another device

By default every port listens on `127.0.0.1` only: the dashboard (`3000`),
PostgreSQL (`5435`) and, outside Compose, the scraper control endpoint
(`8080`). Nothing is reachable from your LAN, or from the internet on a VPS.

To open the dashboard from a phone or another computer, opt in with
`DASHBOARD_HOST`, the address the dashboard listens on:

```bash
# host-dev: both variables, scoped to this one command (a subshell); a missing
# secret stops it before `make dev` starts
( dashboard_password=$(make -s secret-export KEY=DASHBOARD_PASSWORD) &&
  eval "$dashboard_password" && DASHBOARD_HOST=0.0.0.0 make dev )

# make up: DASHBOARD_HOST=0.0.0.0 in .env (or your shell), DASHBOARD_PASSWORD
# exported as in "Authentication" above
```

`0.0.0.0` means every interface; a specific address (e.g. your Tailscale or LAN
IP) limits it to that network. Compose needs an IPv4 address or a bracketed IPv6
one (`[::]`).

A password is required beyond loopback. `next dev` skips the login when
`DASHBOARD_PASSWORD` is unset, so `make dev` and `make dev-web` refuse to start
with a non-loopback `DASHBOARD_HOST` until it is set. It has to come from your
shell: `next dev` runs in `apps/web` and never reads the root `.env`, and
`scripts/load-secrets.sh` deliberately skips it. The production build behind
`make up` already fails closed without it (see "Authentication" above).

`next dev` also blocks hot reload for origins other than `localhost` and the
address it listens on. When you open it through another address (e.g. your LAN
IP while listening on `0.0.0.0`), list those hostnames in
`DASHBOARD_DEV_ORIGINS` (comma-separated) in the same shell:
`DASHBOARD_DEV_ORIGINS=192.168.0.10`. Production builds ignore it.

PostgreSQL and the scraper control endpoint have no opt-in: they stay on
loopback (the database password defaults to a public value and the control
endpoint is unauthenticated).

### Local (Docker Compose)

```bash
make up        # Start everything (postgres + web + scrapers)
make down      # Stop everything
make logs      # View logs
```

The dashboard is at `http://localhost:3000` on the machine running Compose; see
above to reach it from elsewhere.

Both app containers run in Chile's timezone, so monitors and the net-worth
history split days at midnight in Chile. Set `TZ` (an IANA name such as
`America/Punta_Arenas`) in `.env` to change it; a `TZ` exported in your shell
wins, and a value that is not an IANA name stops the scrapers from starting.
After updating from a version without this setting, `make up` recreates the
containers with it.

`docker compose ps` shows the `scrapers` service as `unhealthy` when its
scheduler has stopped running jobs (its `/health` endpoint answers `503`).

### Production

The project is deployment-agnostic. Options:
- **Fly.io**: `fly launch` in each app directory
- **Railway**: Connect the monorepo, set build commands per service
- **VPS**: Use `docker-compose.yml` with proper secrets management
