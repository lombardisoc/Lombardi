#!/usr/bin/env bash
set -euo pipefail

root="${1:-.}"
output_dir="${SECURITY_POC_DIR:-${root}/.security-poc}"
mkdir -p "${output_dir}"

language="unknown"
framework="unknown"
package_manager="none"
sdk_version=""
manifest=""

if [[ -f "${root}/package.json" ]]; then
  manifest="package.json"
  language="JavaScript"
  [[ -f "${root}/tsconfig.json" ]] && language="TypeScript"

  if [[ -f "${root}/pnpm-lock.yaml" ]]; then
    package_manager="pnpm"
  elif [[ -f "${root}/yarn.lock" ]]; then
    package_manager="yarn"
  else
    package_manager="npm"
  fi

  if grep -q '"vinext"' "${root}/package.json"; then
    framework="React / Vite (vinext)"
  elif grep -q '"next"' "${root}/package.json"; then
    framework="Next.js"
  elif grep -q '"@nestjs/' "${root}/package.json"; then
    framework="NestJS"
  elif grep -q '"react"' "${root}/package.json"; then
    framework="React"
  elif grep -q '"express"' "${root}/package.json"; then
    framework="Express"
  else
    framework="Node.js"
  fi

  if [[ -f "${root}/.nvmrc" ]]; then
    sdk_version="$(tr -cd '0-9.' < "${root}/.nvmrc" | cut -d. -f1)"
  else
    sdk_version="$(sed -nE 's/.*"node"[[:space:]]*:[[:space:]]*"[^0-9]*([0-9]+).*/\1/p' "${root}/package.json" | head -1)"
  fi
  sdk_version="${sdk_version:-22}"
elif [[ -f "${root}/pyproject.toml" || -f "${root}/requirements.txt" || -f "${root}/Pipfile" ]]; then
  language="Python"
  framework="Python"
  if [[ -f "${root}/uv.lock" ]]; then
    package_manager="uv"
  elif [[ -f "${root}/poetry.lock" ]]; then
    package_manager="poetry"
  elif [[ -f "${root}/Pipfile" ]]; then
    package_manager="pipenv"
  else
    package_manager="pip"
  fi
  sdk_version="3.12"
  [[ -f "${root}/pyproject.toml" ]] && manifest="pyproject.toml"
  [[ -z "${manifest}" && -f "${root}/requirements.txt" ]] && manifest="requirements.txt"
  [[ -z "${manifest}" ]] && manifest="Pipfile"
  grep -Rqi --include='*.py' 'from fastapi\|import fastapi' "${root}" && framework="FastAPI"
  grep -Rqi --include='*.py' 'from flask\|import flask' "${root}" && framework="Flask"
  grep -Rqi --include='*.py' 'from django\|import django' "${root}" && framework="Django"
elif [[ -f "${root}/pom.xml" ]]; then
  language="Java"
  framework="Maven"
  package_manager="maven"
  sdk_version="$(sed -nE 's/.*<maven.compiler.release>([0-9]+)<.*/\1/p' "${root}/pom.xml" | head -1)"
  sdk_version="${sdk_version:-21}"
  manifest="pom.xml"
  grep -qi 'spring-boot' "${root}/pom.xml" && framework="Spring Boot"
elif [[ -f "${root}/build.gradle" || -f "${root}/build.gradle.kts" ]]; then
  language="Java"
  framework="Gradle"
  package_manager="gradle"
  sdk_version="21"
  [[ -f "${root}/build.gradle.kts" ]] && manifest="build.gradle.kts" || manifest="build.gradle"
  grep -qi 'org.springframework.boot' "${root}/${manifest}" && framework="Spring Boot"
elif compgen -G "${root}/*.csproj" >/dev/null; then
  language="C#"
  framework=".NET"
  package_manager="dotnet"
  sdk_version="8.0.x"
  manifest="$(find "${root}" -maxdepth 1 -name '*.csproj' -print -quit | xargs basename)"
  grep -qi 'Microsoft.NET.Sdk.Web' "${root}/${manifest}" && framework="ASP.NET Core"
elif [[ -f "${root}/go.mod" ]]; then
  language="Go"
  framework="Go"
  package_manager="go"
  sdk_version="$(sed -nE 's/^go[[:space:]]+([0-9]+\.[0-9]+).*/\1/p' "${root}/go.mod" | head -1)"
  sdk_version="${sdk_version:-1.24}"
  manifest="go.mod"
elif [[ -f "${root}/Cargo.toml" ]]; then
  language="Rust"
  framework="Rust"
  package_manager="cargo"
  sdk_version="stable"
  manifest="Cargo.toml"
fi

cat > "${output_dir}/framework.json" <<EOF
{
  "language": "${language}",
  "framework": "${framework}",
  "package_manager": "${package_manager}",
  "sdk_version": "${sdk_version}",
  "manifest": "${manifest}"
}
EOF

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "language=${language}"
    echo "framework=${framework}"
    echo "package_manager=${package_manager}"
    echo "sdk_version=${sdk_version}"
    echo "manifest=${manifest}"
  } >> "${GITHUB_OUTPUT}"
fi

printf 'Detected %s / %s using %s (SDK %s)\n' "${language}" "${framework}" "${package_manager}" "${sdk_version:-n/a}"
