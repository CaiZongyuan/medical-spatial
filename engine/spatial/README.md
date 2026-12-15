# Medical Spatial Engine (Python Worker)

Managed Python spatial worker for Medical Spatial Core. Communicates with Core Service over stdio JSONL (structured responses on `stdout`, diagnostics on `stderr`).

## Commands

```sh
uv sync --directory engine/spatial --locked
uv run --directory engine/spatial --locked pytest
uv run --directory engine/spatial --locked python -m medical_spatial_engine.worker
```
