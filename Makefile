# Dr. Scent AI Customer Service Platform
SHELL := /bin/bash
COMPOSE := docker compose -f infra/docker/docker-compose.yml --env-file .env
API := http://127.0.0.1:9200

.PHONY: help up down status logs psql redis migrate generate seed build dev start stop test typecheck health verify fresh

help:
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*?## "}{printf "  %-12s %s\n", $$1, $$2}'

up: ## start postgres, redis, qdrant
	@$(COMPOSE) up -d
	@$(COMPOSE) ps

down: ## stop the infrastructure (keeps volumes)
	@$(COMPOSE) down

status: ## container health
	@$(COMPOSE) ps

logs: ## follow infrastructure logs
	@$(COMPOSE) logs -f --tail 100

psql: ## open psql on the platform database
	@$(COMPOSE) exec postgres psql -U $${PG_USER:-drscent} -d $${PG_DB:-drscent_ai}

redis: ## open redis-cli
	@$(COMPOSE) exec redis redis-cli

generate: ## prisma generate
	@cd packages/database && npx prisma generate

migrate: ## apply migrations (creates one if the schema changed)
	@cd packages/database && npx prisma migrate dev --name $${NAME:-init}

deploy: ## apply migrations in CI/production (no prompts, no shadow db)
	@cd packages/database && npx prisma migrate deploy

seed: ## load the phase-1 dev seed (idempotent)
	@set -a; . ./.env; set +a; npm run db:seed

build: ## compile packages + api
	@npm run build

dev: ## run the API with watch
	@set -a; . ./.env; set +a; npm run dev

start: ## run the compiled API
	@set -a; . ./.env; set +a; npm run start

stop: ## stop the API process listening on 9200
	@-lsof -tiTCP:9200 -sTCP:LISTEN | xargs -r kill

test: ## unit tests
	@npm test

typecheck: ## tsc --noEmit across workspaces
	@npm run typecheck

health: ## readiness + liveness codes, plus the dependency payload
	@printf 'live   '; curl -s -o /dev/null -w '%{http_code}\n' $(API)/health/live
	@printf 'health '; curl -s -o /dev/null -w '%{http_code}\n' $(API)/health
	@curl -s $(API)/health; echo

verify: ## full phase-1 acceptance run (happy path + contract)
	@bash scripts/verify_phase1.sh

verify-hardening: ## isolation, concurrency, redaction, DB constraints
	@python3 scripts/verify_phase1_hardening.py

verify-phase2: ## webhook auth, idempotency, queue/worker, identity, handoff
	@python3 scripts/verify_phase2.py

verify-phase3: ## customer 360, ownership, verification, merge, session binding
	@python3 scripts/verify_phase3.py

llm-smoke: ## one real completion against the configured LLM (proves the key/endpoint)
	@npm run smoke --workspace @drscent/ai

agent-smoke: ## five scenarios through the supervisor graph (real LLM calls)
	@npm run smoke:agent --workspace @drscent/ai

verify-phase4: ## supervisor decisions, escalation, guardrail, dry-run
	@python3 scripts/verify_phase4.py

fresh: ## drop containers AND volumes, then rebuild from scratch (destroys dev data)
	@$(COMPOSE) down -v
	@npm run prisma:generate
	@$(MAKE) up
