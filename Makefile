.DEFAULT_GOAL := help

COMPOSE ?= docker compose
IMAGE_NAME ?= worklog-gantt
IMAGE_TAG ?= latest
PORT ?= 8000
GIT_REMOTE ?= origin
GIT_BRANCH ?= $(shell git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)
UV ?= uv
NODE ?= node

ifeq ($(wildcard /.dockerenv),)
ifneq ($(wildcard .agent/run.sh),)
USE_AGENT_RUNNER := 1
UV_RUN := bash .agent/run.sh $(UV)
NODE_RUN := bash .agent/run.sh $(NODE)
else
USE_AGENT_RUNNER := 0
UV_RUN := $(UV)
NODE_RUN := $(NODE)
endif
else
USE_AGENT_RUNNER := 0
UV_RUN := $(UV)
NODE_RUN := $(NODE)
endif

COMPOSE_ENV = IMAGE_NAME=$(IMAGE_NAME) IMAGE_TAG=$(IMAGE_TAG) PORT=$(PORT)
COMPOSE_BUILD_ENV = $(COMPOSE_ENV) APP_BUILD_TIME="v$$(TZ=$${TZ:-Asia/Tokyo} date '+%Y-%m-%d %H:%M')"

.PHONY: help sync lint fmt fmt-check ty test test-js test-ext check dev \
	pull build build-nocache run up stop restart logs ps status \
	deploy redeploy pull-redeploy remove down purge cleanup

##@ Quality & Dev

help: ## Show available Make targets
	@awk 'BEGIN {FS = ":.*##"; printf "Usage: make <target>\n"} \
		/^##@/ { printf "\n\033[1m%s\033[0m\n", substr($$0, 5) } \
		/^[a-zA-Z0-9_.-]+:.*##/ { printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

sync: ## Install/sync Python 3.13 dependencies via uv
	$(UV_RUN) sync

lint: ## Run Ruff linter on backend and tests
	$(UV_RUN) run ruff check backend tests

fmt: ## Auto-format and auto-fix with Ruff
	$(UV_RUN) run ruff format backend tests
	$(UV_RUN) run ruff check --fix backend tests

fmt-check: ## Check Ruff formatting without modifying files
	$(UV_RUN) run ruff format --check backend tests

ty: ## Run ty static type checker on backend and tests
	$(UV_RUN) run ty check backend tests

test: ## Run pytest test suite
	$(UV_RUN) run pytest -v

test-js: ## Run frontend Node unit tests
	$(NODE_RUN) --test tests/*.mjs

test-ext: ## Run browser extension Node unit tests
	$(NODE_RUN) --test extension/tests/*.test.mjs

check: lint fmt-check ty test test-js test-ext ## Run full quality gate (lint, fmt-check, ty, test, test-js, test-ext)

dev: ## Start local uvicorn dev server with reload on PORT
ifeq ($(USE_AGENT_RUNNER),1)
	AGENT_PORT=$(PORT) $(UV_RUN) run uvicorn backend.main:app --host 0.0.0.0 --port $(PORT) --reload
else
	$(UV_RUN) run uvicorn backend.main:app --host 0.0.0.0 --port $(PORT) --reload
endif

##@ Git & Docker Lifecycle

pull: ## Fast-forward pull latest changes from git
	git pull --ff-only $(GIT_REMOTE) $(GIT_BRANCH)

build: ## Build Docker image from local source
	$(COMPOSE_BUILD_ENV) $(COMPOSE) build

build-nocache: ## Rebuild Docker image from scratch without cache
	$(COMPOSE_BUILD_ENV) $(COMPOSE) build --no-cache

run: ## Start service container in background
	$(COMPOSE_ENV) $(COMPOSE) up -d

up: run ## Alias for run

stop: ## Stop running service container
	$(COMPOSE_ENV) $(COMPOSE) stop

restart: ## Restart service container
	$(COMPOSE_ENV) $(COMPOSE) restart

logs: ## Follow container logs (last 100 lines)
	$(COMPOSE_ENV) $(COMPOSE) logs -f --tail=100

ps: ## Show container status
	$(COMPOSE_ENV) $(COMPOSE) ps

status: ps ## Alias for ps

deploy: pull ## Git pull, rebuild image from source, and start/recreate container
	$(COMPOSE_BUILD_ENV) $(COMPOSE) up -d --build --remove-orphans

redeploy: ## Rebuild image from local source and force-recreate container
	$(COMPOSE_BUILD_ENV) $(COMPOSE) up -d --build --force-recreate --remove-orphans

pull-redeploy: pull build-nocache ## Git pull, no-cache rebuild, and force-recreate container
	$(COMPOSE_ENV) $(COMPOSE) up -d --force-recreate --remove-orphans

remove: ## Stop and remove container and network (preserves ./data)
	$(COMPOSE_ENV) $(COMPOSE) down --remove-orphans

down: remove ## Alias for remove

purge: ## Stop and remove container, network, and locally built image (preserves ./data)
	$(COMPOSE_ENV) $(COMPOSE) down --rmi local --remove-orphans

cleanup: ## Clean temporary agent/test containers, verify images, and .cache/e2e*
	[ ! -f .agent/run.sh ] || bash .agent/run.sh cleanup
