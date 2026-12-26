.PHONY: help install install-deps install-py dev dev-web build db-up db-down db-migrate db-reset db-shell \
       scrapers-once scrapers-start scrapers-test credentials-status credentials-rotate credentials-reset-key fintual-login bci-lider-login mercadopago-login up down logs clean typecheck typecheck-web typecheck-py lint lint-web lint-py format-py require-uv \
       test test-ts test-py test-db test-db-up test-db-down product-model-generate

# ─── Help ────────────────────────────────────────────────────────────────────

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

# ─── Setup ───────────────────────────────────────────────────────────────────

# The Python side runs on uv (deps, venv, tools); fail early with a hint when
# it is missing instead of a bare "command not found".
require-uv:
	@command -v uv >/dev/null 2>&1 || { echo "uv is not installed; see https://docs.astral.sh/uv/getting-started/installation/" >&2; exit 1; }

install: install-deps ## Install all dependencies (Node + Python + Playwright browser)
	.venv/bin/playwright install chromium

install-deps: install-py ## Install Node + Python dependencies, without the Playwright browser
	pnpm install

install-py: require-uv ## Sync .venv from uv.lock: scraper runtime, product-model and dev tools (pytest, ruff, ty)
	uv sync --locked

env: ## Create .env from .env.example
	@test -f .env || (cp .env.example .env && echo "Created .env — edit it with your credentials")
	@test -f .env && echo ".env already exists"

# ─── Secrets ─────────────────────────────────────────────────────────────────
# Secrets live in the secret store as items named "chanchito.<VAR>": the macOS
# Keychain, the Linux Secret Service (through the keyring package), or the
# owner-only local/secrets.env file on headless hosts (scripts/secret_store.py
# picks one; CHANCHITO_SECRETS_BACKEND forces it). The key list lives there too.
# Non-secret config (RUT, emails, hosts) stays in .env.

# Same interpreter choice as scripts/load-secrets.sh: .venv/bin/python, else python3.
SECRET_STORE = $(if $(wildcard .venv/bin/python),.venv/bin/python,python3) scripts/secret_store.py

secrets-init: ## Store scraper secrets in the secret store (interactive, skips existing)
	@$(SECRET_STORE) init

secret-set: ## Store or overwrite one secret (usage: make secret-set KEY=FINTUAL_PASSWORD)
	@test -n "$(KEY)" || { echo "Usage: make secret-set KEY=<VAR_NAME>"; exit 1; }
	@$(SECRET_STORE) set "$(KEY)"

secrets-status: ## Show which secrets are present in the secret store
	@$(SECRET_STORE) status

secret-export: ## Print one secret as an export line to eval (usage: eval "`make -s secret-export KEY=DASHBOARD_PASSWORD`")
	@test -n "$(KEY)" || { echo "Usage: make -s secret-export KEY=<VAR_NAME>" >&2; exit 1; }
	@$(SECRET_STORE) export "$(KEY)"

# ─── Database ────────────────────────────────────────────────────────────────

db-up: ## Start PostgreSQL container
	docker compose up -d postgres
	@echo "PostgreSQL running on port $${POSTGRES_PORT:-5435}"

db-down: ## Stop PostgreSQL container
	docker compose stop postgres

db-migrate: ## Run database migrations
	DATABASE_URL=$${DATABASE_URL:-postgres://finance:finance@localhost:5435/finance} \
		pnpm --filter @chanchito/db-schema migrate

db-reset: ## Drop and recreate database (DESTRUCTIVE)
	@echo "This will delete all data. Press Ctrl+C to cancel, Enter to continue..."
	@read _confirm
	docker compose exec postgres dropdb -U $${POSTGRES_USER:-finance} $${POSTGRES_DB:-finance} --if-exists
	docker compose exec postgres createdb -U $${POSTGRES_USER:-finance} $${POSTGRES_DB:-finance}
	$(MAKE) db-migrate

db-shell: ## Open psql shell
	docker compose exec postgres psql -U $${POSTGRES_USER:-finance} $${POSTGRES_DB:-finance}

db-dump: ## Dump database to file
	docker compose exec postgres pg_dump -U $${POSTGRES_USER:-finance} $${POSTGRES_DB:-finance} > dump_$$(date +%Y%m%d_%H%M%S).sql
	@echo "Dump saved"

# ─── Dashboard ───────────────────────────────────────────────────────────────

dev: ## Start the full local stack: postgres + scrapers (with on-demand refresh) + dashboard
	./scripts/dev.sh

dev-web: ## Start only the Next.js dev server (assumes postgres is already up)
	. ./scripts/require-dashboard-password.sh && \
	DATABASE_URL=$${DATABASE_URL:-postgres://finance:finance@localhost:5435/finance} \
		pnpm --filter @chanchito/web dev --hostname $${DASHBOARD_HOST:-127.0.0.1}

build: ## Build the dashboard for production
	pnpm --filter @chanchito/web build

typecheck: typecheck-web typecheck-py ## Run every type checker (tsc + ty)

typecheck-web: ## Run TypeScript type checking on the dashboard
	pnpm --filter @chanchito/web exec tsc --noEmit

typecheck-py: require-uv ## Run ty on all Python code
	uv run --locked ty check

lint: lint-web lint-py ## Run every linter (ESLint + Ruff)

lint-web: ## Run ESLint on the dashboard
	pnpm --filter @chanchito/web lint

lint-py: require-uv ## Run Ruff (lint + format check) on all Python code
	uv run --locked ruff check .
	uv run --locked ruff format --check .

format-py: require-uv ## Apply Ruff fixes and format all Python code
	uv run --locked ruff check --fix .
	uv run --locked ruff format .

test: test-ts test-py ## Run all tests (TypeScript + Python)

test-ts: ## Run TypeScript tests only (DB tests skip unless TEST_DATABASE_URL is set)
	pnpm --filter @chanchito/web test

test-py: ## Run Python tests only (DB tests skip unless TEST_DATABASE_URL is set)
	cd apps/scrapers && ../../.venv/bin/python -m pytest tests/ -v
	cd packages/product-model && ../../.venv/bin/python -m pytest tests/ -v
	.venv/bin/python -m pytest scripts/tests/ -v

# The DB tests create and drop their own chanchito_test_* databases on the
# server TEST_DATABASE_URL names, so it must be a disposable one: this target
# points it at the tmpfs `postgres-test` service, never at the dev database.
test-db: test-db-up ## Run all tests (TypeScript + Python), DB tests included, against the throwaway test PostgreSQL
	TEST_DATABASE_URL=postgres://finance:finance@127.0.0.1:$${POSTGRES_TEST_PORT:-5436}/postgres \
		$(MAKE) test

test-db-up: ## Start the throwaway test PostgreSQL (tmpfs, port 5436)
	docker compose --profile test up -d --wait postgres-test

test-db-down: ## Stop and remove the test PostgreSQL container (its data goes with it)
	docker compose --profile test rm -sf postgres-test

# ─── Product model ───────────────────────────────────────────────────────────

product-model-generate: ## Regenerate product-model artifacts (TS + JSON Schema + PRODUCTS.md)
	.venv/bin/python packages/product-model/scripts/generate.py

# ─── Scrapers ────────────────────────────────────────────────────────────────

scrapers-once: ## Run all scrapers once and exit
	@. ./scripts/load-secrets.sh && cd apps/scrapers && \
		DATABASE_URL=$${DATABASE_URL:-postgres://finance:finance@localhost:5435/finance} \
		SCRAPER_MODE=once \
		../../.venv/bin/python main.py

scrapers-start: ## Start scrapers on schedule (long-running, control endpoint on 127.0.0.1:8080)
	@. ./scripts/load-secrets.sh && cd apps/scrapers && \
		DATABASE_URL=$${DATABASE_URL:-postgres://finance:finance@localhost:5435/finance} \
		SCRAPER_MODE=scheduled \
		SCRAPER_CONTROL_PORT=$${SCRAPER_CONTROL_PORT:-8080} \
		../../.venv/bin/python main.py

fintual-login: ## Sign in to Fintual (prompts for the e-mailed 2FA code) and cache the session
	@. ./scripts/load-secrets.sh && cd apps/scrapers && \
		../../.venv/bin/python -m scrapers.institutions.fintual

bci-lider-login: ## Tarjeta Lider Bci reuse mode (optional; managed is default): launch a real Chrome, autofill the login, leave it running; then set LIDER_BCI_CDP_URL
	@. ./scripts/load-secrets.sh && cd apps/scrapers && \
		../../.venv/bin/python -m scrapers.institutions.bci_lider

mercadopago-login: ## Sign in to Mercado Pago by hand in a real Chrome on its dedicated profile (once, and again whenever the session is lost); the scraper reuses that profile
	@cd apps/scrapers && \
		../../.venv/bin/python -m scrapers.institutions.mercadopago

# The key that seals the credentials saved in Credenciales lives with the
# scraper service: on the host for `make dev` (the default), inside the
# scrapers container for `make up` (STACK=up). See USAGE.md > Rotating the
# credentials key.
STACK ?= dev
CREDENTIALS_ADMIN = $(if $(filter up,$(STACK)),docker compose exec scrapers python credentials_admin.py,cd apps/scrapers && DATABASE_URL=$${DATABASE_URL:-postgres://finance:finance@localhost:5435/finance} ../../.venv/bin/python credentials_admin.py)

credentials-status: ## Compare the credentials key file with the database's active key (STACK=up for make up)
	@$(CREDENTIALS_ADMIN) status

credentials-rotate: ## Rotate the credentials key now: re-seal every stored credential, delete the old key (STACK=up for make up)
	@$(CREDENTIALS_ADMIN) rotate

credentials-reset-key: ## Lost key file only: make the local key the active one; stored credentials must be re-entered (asks first; STACK=up for make up)
	@$(CREDENTIALS_ADMIN) reset-key

scrapers-test: ## Test scraper imports and basic functionality
	cd apps/scrapers && ../../.venv/bin/python -c "from scrapers.institutions import FintualScraper, BudaScraper, BanChileScraper, BancoFalabellaScraper, BciLiderScraper, MachScraper, MercadoPagoScraper, SantanderScraper, SkipoScraper, TenpoScraper; from scrapers.backends.email import get_session, fetch_transactions_for_pattern; from scrapers.backends.mercadopago_web import scrape_account; from scrapers.backends.banchile_movements import fetch_session; from scrapers.backends.santander_web import fetch_session as santander_fetch_session; from scrapers.backends.banco_falabella_web import fetch_session as banco_falabella_fetch_session; from db.writer import start_scraper_run, finish_scraper_run; print('All scraper imports OK')"

# ─── Docker (full stack) ────────────────────────────────────────────────────

up: ## Start all services (postgres + web + scrapers)
	@# Created here so Docker does not create the bind-mount source as root.
	@mkdir -p local/scraper-failures
	@. ./scripts/load-secrets.sh && docker compose up -d

down: ## Stop all services
	docker compose down

logs: ## Tail logs from all services
	docker compose logs -f

logs-web: ## Tail dashboard logs
	docker compose logs -f web

logs-scrapers: ## Tail scraper logs
	docker compose logs -f scrapers

# ─── Utilities ───────────────────────────────────────────────────────────────

seed-legacy-history: ## Seed synthetic pre-migration wealth snapshots for demos
	@echo "Seeding synthetic legacy wealth snapshots..."
	@created=0; \
	for row in \
		'{"snapshotDate":"2023-02-01","patrimonio":1000000,"deuda":0}' \
		'{"snapshotDate":"2023-04-01","patrimonio":1500000,"deuda":200000}' \
		'{"snapshotDate":"2023-05-01","patrimonio":2000000,"deuda":200000}' \
		'{"snapshotDate":"2023-06-01","patrimonio":2500000,"deuda":300000}' \
		'{"snapshotDate":"2023-09-01","patrimonio":3500000,"deuda":300000}' \
		'{"snapshotDate":"2023-10-01","patrimonio":4000000,"deuda":250000}' \
		'{"snapshotDate":"2023-11-01","patrimonio":4500000,"deuda":250000}' \
		'{"snapshotDate":"2024-01-01","patrimonio":5500000,"deuda":400000}' \
		'{"snapshotDate":"2024-06-01","patrimonio":8000000,"deuda":500000}' \
		'{"snapshotDate":"2024-07-01","patrimonio":8500000,"deuda":500000}' \
		'{"snapshotDate":"2024-10-01","patrimonio":11000000,"deuda":600000}' \
		'{"snapshotDate":"2024-11-01","patrimonio":12000000,"deuda":600000}' \
		'{"snapshotDate":"2025-12-01","patrimonio":18000000,"deuda":700000,"fintualBalance":10000000,"mercadopagoBalance":2000000,"banchileSavings":3000000}' \
		'{"snapshotDate":"2026-01-01","patrimonio":19000000,"deuda":700000,"fintualBalance":10500000,"mercadopagoBalance":2200000,"banchileSavings":3100000}' \
		'{"snapshotDate":"2026-03-01","patrimonio":20000000,"deuda":800000,"fintualBalance":11000000,"mercadopagoBalance":2400000,"banchileSavings":3200000}'; do \
		status=$$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost:3000/api/wealth \
			-H "Content-Type: application/json" -d "$$row"); \
		if [ "$$status" = 201 ]; then created=$$((created + 1)); \
		else echo "  HTTP $$status for $$row"; fi; \
	done; \
	echo "Done: $$created of 15 snapshots created"

seed-category-rules: ## Seed default category automations
	@echo "Adding category automations..."
	@CATS=$$(curl -s http://localhost:3000/api/categories) && \
	TRANSPORT=$$(echo $$CATS | python3 -c "import json,sys;print(next(c['id'] for c in json.load(sys.stdin) if c['name']=='Transporte'))") && \
	FOOD=$$(echo $$CATS | python3 -c "import json,sys;print(next(c['id'] for c in json.load(sys.stdin) if c['name']=='Restaurantes'))") && \
	SUPER=$$(echo $$CATS | python3 -c "import json,sys;print(next(c['id'] for c in json.load(sys.stdin) if c['name']=='Supermercado'))") && \
	curl -s -X POST http://localhost:3000/api/automations -H "Content-Type: application/json" -d "{\"name\":\"uber\",\"conditions\":[{\"field\":\"description\",\"op\":\"contains\",\"value\":\"uber\"}],\"actions\":{\"set_category\":\"$$TRANSPORT\"},\"preset\":\"category\",\"priority\":10}" > /dev/null && \
	curl -s -X POST http://localhost:3000/api/automations -H "Content-Type: application/json" -d "{\"name\":\"rappi\",\"conditions\":[{\"field\":\"description\",\"op\":\"contains\",\"value\":\"rappi\"}],\"actions\":{\"set_category\":\"$$FOOD\"},\"preset\":\"category\",\"priority\":10}" > /dev/null && \
	curl -s -X POST http://localhost:3000/api/automations -H "Content-Type: application/json" -d "{\"name\":\"supermercado\",\"conditions\":[{\"field\":\"description\",\"op\":\"contains\",\"value\":\"supermercado\"}],\"actions\":{\"set_category\":\"$$SUPER\"},\"preset\":\"category\",\"priority\":10}" > /dev/null && \
	curl -s -X POST http://localhost:3000/api/automations -H "Content-Type: application/json" -d "{\"name\":\"lider\",\"conditions\":[{\"field\":\"description\",\"op\":\"contains\",\"value\":\"lider\"}],\"actions\":{\"set_category\":\"$$SUPER\"},\"preset\":\"category\",\"priority\":10}" > /dev/null && \
	echo "Done: 4 automations seeded"

seed-all: seed-legacy-history seed-category-rules ## Seed all default data

categorize: ## Reapply every automation to the existing transactions
	@curl -s -X POST http://localhost:3000/api/automations/reapply -H "Content-Type: application/json" -d "{}" | python3 -m json.tool

clean: ## Remove build artifacts and volumes
	rm -rf apps/web/.next apps/web/node_modules/.cache
	find . -name "__pycache__" -type d -exec rm -rf {} + 2>/dev/null || true
