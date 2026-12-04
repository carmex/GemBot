#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV_DIR="${VENV_DIR:-$HOME/.local/share/gembot-local-image-venv}"
PYTHON_BIN="${VENV_DIR}/bin/python"

if [[ ! -x "$PYTHON_BIN" ]]; then
  echo "Error: Python virtualenv not found at $VENV_DIR" >&2
  exit 1
fi

export PYTHONUNBUFFERED=1
exec "$PYTHON_BIN" "$SCRIPT_DIR/server.py"
