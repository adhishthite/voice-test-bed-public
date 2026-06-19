.PHONY: install start start-backend start-ui clean format lint check

install:
	cd backend && uv sync
	cd ui && bun install

start:
	bunx concurrently -k -n "backend,ui" -c "blue,magenta" \
		"make start-backend" \
		"make start-ui"

start-backend:
	PYTHONPATH=. backend/.venv/bin/uvicorn backend.main:app --reload

start-ui:
	cd ui && bun dev

clean:
	rm -rf backend/.venv backend/.ruff_cache backend/__pycache__ ui/node_modules ui/bun.lockb
	find . -name "*.pyc" -delete
	find . -name "__pycache__" -delete

format:
	cd backend && .venv/bin/ruff format .
	cd ui && bun x biome format src public --write

lint:
	cd backend && .venv/bin/ruff check . --fix
	cd ui && bun x biome check src public --write

check: format lint
