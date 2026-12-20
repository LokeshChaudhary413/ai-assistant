#!/usr/bin/env bash
set -euo pipefail
npm ci
npm run check
npm test
if [ -x .venv/bin/python ]; then PY=.venv/bin/python; else PY=python3; fi
"$PY" -m unittest discover -s python -p 'test_*.py'
npx --yes @vscode/vsce package
