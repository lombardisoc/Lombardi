#!/usr/bin/env bash
set -euo pipefail

phase="${1:?Usage: run-project-command.sh <install|build|test>}"
root="${2:-.}"
cd "${root}"

run_node() {
  has_node_script() {
    node -e 'const p=require("./package.json"); process.exit(p.scripts?.[process.argv[1]] ? 0 : 1)' "$1"
  }

  case "${phase}" in
    install)
      if [[ -f pnpm-lock.yaml ]]; then
        corepack pnpm install --frozen-lockfile
      elif [[ -f yarn.lock ]]; then
        corepack yarn install --immutable
      elif [[ -f package-lock.json ]]; then
        npm ci --no-audit --no-fund
      else
        npm install --no-audit --no-fund
      fi
      ;;
    build)
      if ! has_node_script build; then return; fi
      if [[ -f pnpm-lock.yaml ]]; then corepack pnpm run build
      elif [[ -f yarn.lock ]]; then corepack yarn run build
      else npm run build
      fi
      ;;
    test)
      if ! has_node_script test; then return; fi
      if [[ -f pnpm-lock.yaml ]]; then corepack pnpm run test
      elif [[ -f yarn.lock ]]; then corepack yarn run test
      else npm test
      fi
      ;;
  esac
}

if [[ -f package.json ]]; then
  run_node
elif [[ -f pyproject.toml || -f requirements.txt || -f Pipfile ]]; then
  python_runner=()
  if [[ -f uv.lock ]]; then python_runner=(uv run)
  elif [[ -f poetry.lock ]]; then python_runner=(poetry run)
  elif [[ -f Pipfile ]]; then python_runner=(pipenv run)
  fi

  case "${phase}" in
    install)
      python -m pip install --upgrade pip
      if [[ -f uv.lock ]]; then
        python -m pip install uv
        uv sync --frozen
      elif [[ -f poetry.lock ]]; then
        python -m pip install poetry
        poetry install --no-interaction --no-root
      elif [[ -f Pipfile ]]; then
        python -m pip install pipenv
        pipenv sync --dev
      else
        [[ -f requirements.txt ]] && python -m pip install -r requirements.txt
        [[ -f pyproject.toml ]] && python -m pip install -e .
      fi
      ;;
    build) "${python_runner[@]}" python -m compileall -q -x '(^|/)(\.venv|venv|node_modules)/' . ;;
    test)
      if "${python_runner[@]}" python -c 'import pytest' 2>/dev/null; then
        "${python_runner[@]}" python -m pytest
      else
        "${python_runner[@]}" python -m unittest discover
      fi
      ;;
  esac
elif [[ -f pom.xml ]]; then
  maven_command="mvn"
  [[ -x ./mvnw ]] && maven_command="./mvnw"
  case "${phase}" in
    install) : ;;
    build) "${maven_command}" -B -DskipTests package ;;
    test) "${maven_command}" -B test ;;
  esac
elif [[ -f build.gradle || -f build.gradle.kts ]]; then
  gradle_command="gradle"
  [[ -x ./gradlew ]] && gradle_command="./gradlew"
  case "${phase}" in
    install) : ;;
    build) "${gradle_command}" --no-daemon assemble ;;
    test) "${gradle_command}" --no-daemon test ;;
  esac
elif compgen -G '*.csproj' >/dev/null; then
  case "${phase}" in
    install) dotnet restore ;;
    build) dotnet build --no-restore --configuration Release ;;
    test) dotnet test --no-build --configuration Release ;;
  esac
elif [[ -f go.mod ]]; then
  case "${phase}" in
    install) go mod download ;;
    build) go build ./... ;;
    test) go test ./... ;;
  esac
elif [[ -f Cargo.toml ]]; then
  case "${phase}" in
    install) cargo fetch --locked ;;
    build) cargo build --locked ;;
    test) cargo test --locked ;;
  esac
else
  echo "No supported build manifest was detected; ${phase} is a no-op." >&2
fi
