#!/usr/bin/env bash
# Step 17 (rule 8 added in step 18; rules 2 and 9 to 11 rewritten for step 21 in Phase 6): the
# architecture check. It fails any change that crosses a boundary in ARCHITECTURE.md, and names the
# rule, the file and the line.
# Run it with:  npm run check:architecture   (CI runs it on every push)
#
# It FAILS, never passes quietly, when it cannot do its job: a folder is
# missing, a folder has no source files, or a search itself breaks.
#
# WHAT IT CANNOT CATCH (it reads text, line by line; it does not understand code):
#   - a name built at run time:  import("p" + "g"), env["BETTER_AUTH_" + "SECRET"]
#   - something passed on under another name: db.ts re-exporting the driver, or
#     a secret handed to a function in another file
#   - a statement split across lines (BEGIN built from two strings)
#   - a tool input schema defined elsewhere and only referred to by name
#   - a forbidden line hidden after other code inside a block comment
#   - anything about DATA: whether a query filters by company is proved by
#     test/query-check.test.ts, the SQL tests and the end-to-end tests
set -u
cd "$(dirname "$0")/.." || exit 2

bad=0
fail() { echo "FAIL $1"; bad=1; }

# All source lines of a folder as "file:line:code", with whole-line comments
# left out (comments may talk about a forbidden word).
CODE=""
load() {
  local folder="$1" files
  [ -d "$folder" ] || { echo "FAIL setup: folder '$folder' is missing, so its rules cannot be checked"; exit 1; }
  files=$(find "$folder" -type f \( -name '*.ts' -o -name '*.tsx' \) ! -name 'widgets-generated.ts' ! -name '*.d.ts' | sort) ||
    { echo "FAIL setup: could not list '$folder'"; exit 1; }
  [ -n "$files" ] || { echo "FAIL setup: no source files in '$folder'"; exit 1; }
  # shellcheck disable=SC2086  (the file names have no spaces)
  CODE=$(awk '{ sub(/\r$/, "") } !/^[[:space:]]*(\/\/|\/\*|\*)/ { print FILENAME ":" FNR ":" $0 }' $files) ||
    { echo "FAIL setup: could not read '$folder'"; exit 1; }
}

# forbid <rule> <regex> <files that MAY have it (regex on the path, or '-')>
# Searches the loaded code. grep: 0 = found, 1 = not found, more = broken.
forbid() {
  local rule="$1" pattern="$2" allowed="$3" hits status
  hits=$(printf '%s\n' "$CODE" | grep -E -- "^[^:]+:[0-9]+:.*($pattern)")
  status=$?
  [ "$status" -gt 1 ] && { echo "FAIL setup: the search for rule '$rule' broke"; exit 1; }
  if [ "$allowed" != "-" ] && [ -n "$hits" ]; then
    hits=$(printf '%s\n' "$hits" | grep -vE -- "^($allowed):")
    status=$?
    [ "$status" -gt 1 ] && { echo "FAIL setup: the search for rule '$rule' broke"; exit 1; }
  fi
  [ -n "$hits" ] && fail "$rule
$(printf '%s\n' "$hits" | sed 's/^/    /')"
}

load src

# Rule 1: one door to the database.
forbid "rule 1: only src/db.ts imports the database driver" \
  "from [\"']pg[\"']|require\([\"']pg[\"']\)|import\([\"']pg[\"']\)" "src/db\.ts"
forbid "rule 1: only src/db.ts opens or ends a transaction" \
  "[\"'\`](BEGIN|COMMIT|ROLLBACK)[\"'\`;]" "src/db\.ts"
forbid "rule 1: only src/db.ts sets the company (set_config)" \
  "set_config" "src/db\.ts"

# Rule 2: names that separate companies are built in one place, and this
# product has no KV, Durable Object or Queue (PLAN.md 2.7) where such a name
# could go wrong.
forbid "rule 2: only src/tenant.ts builds 'org:' or 'org-' names (observe.ts only labels log lines)" \
  "[\"'\`]org[:-]|\\[[\"']org[\"']" "src/tenant\\.ts|src/observe\\.ts"
forbid "rule 2: no KV, Durable Object or Queue in this product (PLAN.md 2.7: a draft is a Neon row, a price list fits one transaction)" \
  "KVNamespace|DurableObject|idFromName|getByName|MessageBatch|Queue<" "-"
cfgStores=$(grep -nE "bindings\.(kv|queue|durableObject)\(|exports\.durableObject\(|triggers\.queue\(" cloudflare.config.ts)
[ -n "$cfgStores" ] && fail "rule 2: cloudflare.config.ts binds a KV namespace, Queue or Durable Object
$(printf '%s\n' "$cfgStores" | sed 's/^/    /')"

# Rule 3: secrets are read in two places.
forbid "rule 3: only src/auth.ts and src/index.ts read secrets" \
  "BETTER_AUTH_SECRET|CONFIRM_STATE_SECRET" "src/auth\.ts|src/index\.ts"

# Rule 4: which folders may import which.
forbid "rule 4: server code never imports tests, scripts or database tools" \
  "(from|import\() ?[\"'](\.\./)+(test|tests|scripts|db|evals)/" "-"

# Rule 5: no tool takes a company or user id. Looks only inside inputSchema
# blocks (output and queue-message schemas may name ids).
files=$(grep -lE "inputSchema:" src/*.ts) || { echo "FAIL setup: found no inputSchema in src/, so rule 5 cannot be checked"; exit 1; }
# shellcheck disable=SC2086
ids=$(awk '
  { sub(/\r$/, "") }
  FNR == 1 { depth = 0; inside = 0 }
  !inside && /inputSchema:/ { inside = 1; depth = 0 }
  inside {
    if ($0 !~ /^[[:space:]]*\/\// && $0 ~ /(^|[^A-Za-z_])(org|company|user|tenant)_?[Ii][Dd][[:space:]]*:/) print FILENAME ":" FNR ":" $0
    line = $0
    opened = gsub(/\(/, "", line); closed = gsub(/\)/, "", line)
    depth += opened - closed
    if (depth <= 0) inside = 0
  }' $files) || { echo "FAIL setup: the search for rule 5 broke"; exit 1; }
[ -n "$ids" ] && fail "rule 5: a tool input must never ask for a company or user id
$(printf '%s\n' "$ids" | sed 's/^/    /')"

# Rule 6: the audit log has one writer.
forbid "rule 6: only src/audit.ts writes the audit log" \
  "(INSERT INTO|UPDATE|DELETE FROM) +audit_log" "src/audit\.ts"

# Rule 7: logs have one door, so personal data has one place to be stopped.
forbid "rule 7: only src/observe.ts writes to the console" \
  "console\.[a-z]+\(" "src/observe\.ts"

# Rule 8 (step 18): what differs between staging and production lives in one file.
# The server never names an address or a Cloudflare account; it reads
# env.BETTER_AUTH_URL and env.ENVIRONMENT, which cloudflare.config.ts sets per mode.
forbid "rule 8: server code never writes a workers.dev address or a Cloudflare account id (cloudflare.config.ts owns every environment)" \
  "workers\.dev|accountId|account_id|ACCOUNT_ID" "-"
cfg=$(grep -cE "(accountId|workers\.dev)" cloudflare.config.ts) || true
[ "${cfg:-0}" -gt 0 ] || { echo "FAIL setup: cloudflare.config.ts no longer holds the environments, so rule 8 cannot be checked"; exit 1; }

# Rule 9 (step 21): SQL lives in the store modules, which take a `query`
# function and are run as they are by the SQL tests. Tool files, the server,
# the guard, resources, prompts and the Workflow ask a store module instead.
forbid "rule 9: SQL is written only in the store modules (db, audit, auth, tenant, members, settings, stock, purchasing, catalog, insights, order-clock)" \
  "[\"'\`][[:space:]]*(SELECT|INSERT INTO|UPDATE [a-z_]+ SET|DELETE FROM|WITH [a-z_]+ AS)\\b" \
  "src/(db|audit|auth|tenant|members|settings|stock|purchasing|catalog|insights|order-clock)\\.ts"

# Rule 10 (step 21): one door to the order clocks, and the clock acts for no person.
forbid "rule 10: only src/order-runs.ts starts, wakes or stops an order's clock" \
  "runs\\.(create|get)\\(|\\.sendEvent\\(|\\.terminate\\(" "src/order-runs\\.ts"
forbid "rule 10: only src/order-workflow.ts defines a Workflow" \
  "extends WorkflowEntrypoint" "src/order-workflow\\.ts"
clockImports=$(printf '%s\n' "$CODE" | grep -E "^src/order-workflow\.ts:[0-9]+:.*from [\"']\./(stock|purchasing|catalog|insights|members|settings|confirm|guard)[\"']")
[ -n "$clockImports" ] && fail "rule 10: the order clock writes only reminders through src/order-clock.ts; it never imports the tools' store modules
$(printf '%s\n' "$clockImports" | sed 's/^/    /')"

# Rule 11 (step 21): one place builds the WhatsApp link from records people typed.
forbid "rule 11: only src/whatsapp.ts builds a wa.me link" \
  "wa\\.me/" "src/whatsapp\\.ts"

# Rule 4 again, for the screens: widgets never import server code.
load widgets/src
forbid "rule 4: widgets never import server code" \
  "(from|import\() ?[\"'](\.\./)+src/(db|server|index|tenant|auth|databases|router)[\"']" "-"
forbid "rule 1: widgets never import the database driver" \
  "from [\"']pg[\"']|require\([\"']pg[\"']\)|import\([\"']pg[\"']\)" "-"

[ "$bad" = 0 ] && echo "check-architecture: all rules hold"
exit "$bad"
