#!/usr/bin/env bash
# Checks the structural rules in ARCHITECTURE.md using static searches.
# Runs in Git Bash on Windows and in Bash on Ubuntu.
#
# What this script CANNOT catch (covered instead by Vitest and npm run typecheck):
# - Missing `WHERE org_id = $1` filters or Postgres RLS policy bugs inside SQL queries
# - Dynamic/computed access such as `env["BETTER_AUTH_SECRET"]` or dynamic `import("p" + "g")`
# - Runtime auth, scope, role, confirmation, rate-limit, or cross-tenant behavior
# - Tool responses or logs accidentally including secrets or personal data at runtime
# - Order of calls inside src/server.ts (e.g., registering tools before guardTools)

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for dir in src src/tools widgets; do
  if [[ ! -d "$dir" ]]; then
    echo "ERROR: required folder '$dir' is missing." >&2
    exit 1
  fi
done

collect_files() {
  local dir="$1"
  shift
  local found=()
  while IFS= read -r file; do
    found+=("${file#./}")
  done < <(find "$dir" -type f \( "$@" \) | sort)
  if [[ ${#found[@]} -eq 0 ]]; then
    echo "ERROR: no matching source files found under '$dir'." >&2
    exit 1
  fi
  printf '%s\n' "${found[@]}"
}

mapfile -t SRC_FILES < <(collect_files src -name '*.ts')
mapfile -t TOOL_FILES < <(collect_files src/tools -name '*.ts')
mapfile -t WIDGET_FILES < <(collect_files widgets -name '*.ts' -o -name '*.tsx')
ALL_APP_FILES=("${SRC_FILES[@]}" "${WIDGET_FILES[@]}")

FAILED=0

# Usage: check_forbidden <rule> <description> <regex> <allowed_pipe_list_or_empty> -- <files...>
check_forbidden() {
  local rule="$1"
  local description="$2"
  local pattern="$3"
  local allowed="$4"
  shift 4
  if [[ "$1" != "--" ]]; then
    echo "ERROR: internal check_forbidden misuse for $rule" >&2
    exit 2
  fi
  shift

  local targets=()
  local file
  for file in "$@"; do
    if [[ -n "$allowed" ]] && [[ "|$allowed|" == *"|$file|"* ]]; then
      continue
    fi
    targets+=("$file")
  done

  if [[ ${#targets[@]} -eq 0 ]]; then
    echo "ERROR: $rule has no target files to search." >&2
    exit 1
  fi

  local output=""
  local status=0
  output="$(grep -HnE "$pattern" "${targets[@]}")" || status=$?
  if [[ $status -ge 2 ]]; then
    echo "ERROR: grep failed (exit $status) while checking $rule." >&2
    exit 2
  fi
  if [[ $status -eq 0 && -n "$output" ]]; then
    echo "FAIL [$rule]: $description"
    printf '%s\n' "$output"
    FAILED=1
  fi
}

# Rule 1: Only src/database.ts may import the Postgres driver ("pg").
check_forbidden "Rule 1" \
  "Only src/database.ts may import the 'pg' database driver." \
  "(from|import|import[(]|require[(])[[:space:]]*[\"'](pg|pg-[a-z-]+|postgres|@neondatabase/serverless)(/[^\"']*)?[\"']" \
  "src/database.ts" -- "${ALL_APP_FILES[@]}"

# Rule 2: Only src/database.ts and src/tenant.ts may open DB connections/transactions or set tenant/role.
check_forbidden "Rule 2" \
  "Only src/database.ts and src/tenant.ts may use withDatabase, forTenant, BEGIN, COMMIT, ROLLBACK, app.tenant_id, or SET LOCAL ROLE." \
  '\b(withDatabase|forTenant)\b|app\.tenant_id|SET[[:space:]]+LOCAL[[:space:]]+ROLE|query\(["'\''](BEGIN|COMMIT|ROLLBACK)["'\'']\)' \
  "src/database.ts|src/tenant.ts" -- "${ALL_APP_FILES[@]}"

# Rule 3: Only src/tenant.ts may access Hyperdrive bindings or .connectionString.
check_forbidden "Rule 3" \
  "Only src/tenant.ts may access HYPERDRIVE bindings or .connectionString." \
  '\bHYPERDRIVE(_ENTERPRISE)?\b|\.connectionString\b' \
  "src/tenant.ts" -- "${ALL_APP_FILES[@]}"

# Rule 4: KV keys and Durable Object names go only through the tenant helpers and owning modules.
check_forbidden "Rule 4a" \
  "Only src/user-state.ts, src/subscriptions.ts and src/billing/usage.ts may call idFromName()." \
  '\.idFromName\(' \
  "src/user-state.ts|src/subscriptions.ts|src/billing/usage.ts" -- "${ALL_APP_FILES[@]}"

check_forbidden "Rule 4b" \
  "Only src/settings.ts may access env.CACHE." \
  '\.CACHE\b' \
  "src/settings.ts" -- "${ALL_APP_FILES[@]}"

check_forbidden "Rule 4c" \
  "Only src/user-state.ts may access env.USER_STATE." \
  '\.USER_STATE\b' \
  "src/user-state.ts" -- "${ALL_APP_FILES[@]}"

check_forbidden "Rule 4d" \
  "Only src/subscriptions.ts may access env.EVENT_SUBSCRIPTIONS." \
  '\.EVENT_SUBSCRIPTIONS\b' \
  "src/subscriptions.ts" -- "${ALL_APP_FILES[@]}"

check_forbidden "Rule 4e" \
  "Only src/billing/usage.ts may access env.COMPANY_USAGE." \
  '\.COMPANY_USAGE\b' \
  "src/billing/usage.ts" -- "${ALL_APP_FILES[@]}"

# Rule 5: Secrets from env stay in their owning module, and process.env is never read in src/ or widgets/.
check_forbidden "Rule 5a" \
  "Only src/auth.ts may reference BETTER_AUTH_SECRET." \
  '\bBETTER_AUTH_SECRET\b' \
  "src/auth.ts" -- "${ALL_APP_FILES[@]}"

check_forbidden "Rule 5b" \
  "Only src/confirm.ts may reference REQUEST_STATE_SECRET." \
  '\bREQUEST_STATE_SECRET\b' \
  "src/confirm.ts" -- "${ALL_APP_FILES[@]}"

check_forbidden "Rule 5c" \
  "Worker and widget code must never read process.env." \
  '\bprocess\.env\b' \
  "" -- "${ALL_APP_FILES[@]}"

check_forbidden "Rule 5d" \
  "Only src/billing/stripe.ts may reference STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET." \
  '\bSTRIPE_(SECRET|WEBHOOK_SECRET)\b|\bSTRIPE_SECRET_KEY\b' \
  "src/billing/stripe.ts" -- "${ALL_APP_FILES[@]}"

# Rule 6: No tool input schema may accept a company or user ID field.
check_forbidden "Rule 6" \
  "No tool input schema in src/tools/ may declare an org/user/tenant/company ID field." \
  '(orgId|org_id|userId|user_id|tenantId|tenant_id|companyId|company_id)[[:space:]]*:[[:space:]]*z\.' \
  "" -- "${TOOL_FILES[@]}"

# Rule 7: Tools register only inside src/tools/ (wrapped by src/server.ts) and logToolCall only from src/server.ts.
check_forbidden "Rule 7a" \
  "Only src/tools/*.ts (plus guardTools in src/server.ts and helper in src/widgets.ts) may call registerTool or registerAppTool." \
  '\b(registerTool|registerAppTool)\b' \
  "src/server.ts|src/widgets.ts|$(IFS='|'; echo "${TOOL_FILES[*]}")" -- "${ALL_APP_FILES[@]}"

check_forbidden "Rule 7b" \
  "Only src/server.ts may call logToolCall (defined in src/observability.ts)." \
  '\blogToolCall\b' \
  "src/server.ts|src/observability.ts" -- "${ALL_APP_FILES[@]}"

# Rule 8: Folder import boundaries.
check_forbidden "Rule 8a" \
  "widgets/ must never import from src/, pg, cloudflare:*, better-auth, or node:*." \
  'from[[:space:]]+["'\''](\.\./src|pg|cloudflare:|better-auth|node:)' \
  "" -- "${WIDGET_FILES[@]}"

check_forbidden "Rule 8b" \
  "src/tools/ must never import ../index, ../server, or cloudflare:*." \
  'from[[:space:]]+["'\''](\.\./(index|server)|cloudflare:)' \
  "" -- "${TOOL_FILES[@]}"

check_forbidden "Rule 8c" \
  "src/tools/ must never value-import ../database (only type { Query } in src/tools/shared.ts)." \
  '^[[:space:]]*import[[:space:]]+\{[^}]*\}[[:space:]]+from[[:space:]]+["'\'']\.\./database["'\'']' \
  "" -- "${TOOL_FILES[@]}"

check_forbidden "Rule 8d" \
  "src/database.ts must never import cloudflare:* so offline Node scripts can reuse it." \
  'from[[:space:]]+["'\'']cloudflare:' \
  "" -- "src/database.ts"

# Rule 9: Widgets never inject raw HTML or execute dynamic code.
check_forbidden "Rule 9" \
  "widgets/ must never use dangerouslySetInnerHTML, innerHTML, outerHTML, eval(), or new Function()." \
  '\b(dangerouslySetInnerHTML|innerHTML|outerHTML)\b|\beval\(|new[[:space:]]+Function\(' \
  "" -- "${WIDGET_FILES[@]}"

# Rule 10: Strict Zod schemas in src/tools/ and no `any` in src/.
check_forbidden "Rule 10a" \
  "Tool schemas in src/tools/ must use z.strictObject, never bare z.object()." \
  '\bz\.object\(' \
  "" -- "${TOOL_FILES[@]}"

check_forbidden "Rule 10b" \
  "src/ must not use ': any' or 'as any'." \
  '(:[[:space:]]*any\b|\bas[[:space:]]+any\b)' \
  "" -- "${SRC_FILES[@]}"

if [[ $FAILED -ne 0 ]]; then
  echo "Architecture check FAILED."
  exit 1
fi

echo "Architecture check passed (Rules 1-10 across ${#SRC_FILES[@]} src files and ${#WIDGET_FILES[@]} widget files)."
