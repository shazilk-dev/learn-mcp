#!/usr/bin/env bash
# Step 16: cheap static checks that back up the tests in test/security.test.ts.
# Tests prove behaviour; these catch the mistakes tests cannot see because nobody
# wrote a test for them yet. CI runs this before the tests. Exit 1 on any finding.
set -u
cd "$(dirname "$0")/.."
FILES=(--include=*.ts --include=*.tsx --exclude=widgets-generated.ts)
bad=0
fail() { echo "FAIL: $1"; bad=1; }

# 1. No token passthrough: the incoming Authorization header is read in ONE place
#    (src/index.ts, to verify the token). Nothing else in src/ may touch it, so a
#    user's token can never be forwarded to another service.
hits=$(grep -rniE "[\"'\`]authorization[\"'\`]|headers\.authorization" "${FILES[@]}" src | grep -v "^src/index.ts" || true)
[ -n "$hits" ] && fail "something outside src/index.ts uses an Authorization header (token passthrough?):
$hits"

# 2. Text written by other people is never inserted as HTML.
hits=$(grep -rnE "innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function" "${FILES[@]}" src widgets 2>/dev/null | grep -vE "^\S+:[0-9]+:\s*//" | grep -v node_modules || true)
[ -n "$hits" ] && fail "HTML injection / eval found:
$hits"

# 3. No connection string or key written into the code.
hits=$(grep -rnE "postgres(ql)?://[^\"'\` ]*:[^\"'\` ]+@|-----BEGIN [A-Z ]*PRIVATE KEY|(sk|rk)_(live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{20,}" "${FILES[@]}" src scripts test tests 2>/dev/null | grep -v "localhost\|postgres:postgres@\|example\|test/security.test.ts\|MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" || true)
[ -n "$hits" ] && fail "a connection string or key looks hard-coded:
$hits"

# 4. Secrets and local files are not tracked.
if command -v git >/dev/null 2>&1 && git rev-parse --git-dir >/dev/null 2>&1; then
  tracked=$(git ls-files | grep -E "(^|/)\.dev\.vars$|(^|/)\.env(\.production)?$" || true)
  [ -n "$tracked" ] && fail "secret files are tracked by git: $tracked"
fi

# 5. Tools are registered only through the guarded server (scope, audit, notice).
#    A tool registered some other way would skip all three.
hits=$(grep -rnE "\.setRequestHandler\(\s*[\"']tools/call" "${FILES[@]}" src || true)
[ -n "$hits" ] && fail "a tools/call handler is set outside registerTool (it would skip the scope check and the audit log):
$hits"

# 6. Removed or deprecated things stay out (AGENTS.md).
hits=$(grep -rnE "McpAgent|@modelcontextprotocol/sdk\b" "${FILES[@]}" src || true)
[ -n "$hits" ] && fail "McpAgent or the v1 SDK is used:
$hits"

# 7. Every secret the Worker needs is documented with a placeholder only.
for name in BETTER_AUTH_SECRET CONFIRM_STATE_SECRET STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET; do
  grep -q "^$name=" .dev.vars.example || fail "$name is missing from .dev.vars.example"
  grep -qE "^$name=(replace-me|your-|changeme|<)" .dev.vars.example || fail "$name in .dev.vars.example is not a placeholder (replace-me-...)"
done

[ "$bad" = 0 ] && echo "check-security: all checks passed"
exit "$bad"
