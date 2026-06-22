.PHONY: install start start-backend start-ui clean format lint check build

install:
	cd backend && uv sync
	cd ui && npm install

start:
	npx --prefix ui concurrently -k -n "backend,ui" -c "blue,magenta" \
		"make start-backend" \
		"make start-ui"

start-backend:
	PYTHONPATH=. backend/.venv/bin/uvicorn backend.main:app --reload

start-ui:
	cd ui && npm run dev

clean:
	rm -rf backend/.venv backend/.ruff_cache backend/__pycache__ ui/node_modules ui/package-lock.json
	find . -name "*.pyc" -delete
	find . -name "__pycache__" -delete

format:
	cd backend && .venv/bin/ruff format .
	cd ui && npx biome format src public --write

lint:
	cd backend && .venv/bin/ruff check . --fix
	cd ui && npx biome check src public --write

build:
	cd ui && npm run build

check: format lint build
