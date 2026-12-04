#!/usr/bin/env bash
# Post-deploy smoke test, run by CI against the live API from outside the server.
# Checks that the service is up over valid HTTPS and that the security fixes are live.
#
# Usage: scripts/ci/smoke-test.sh <base-url> <staging|production>
#   e.g. scripts/ci/smoke-test.sh https://dev-api.cosmicforge-healthnet.com staging
set -uo pipefail

B="${1:?base url required}"
APP_ENV="${2:?environment required (staging|production)}"
HOST="${B#https://}"
pass=0; fail=0

check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1));
  else echo "FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w "%{http_code}" --max-time 20 "$@"; }

echo "Waiting for $B/health ..."
for i in $(seq 1 12); do
  [ "$(code "$B/health")" = "200" ] && break
  echo "  not ready yet (attempt $i/12)"; sleep 10
done

# --- Availability and transport ---
check "health endpoint returns 200 over valid HTTPS" 200 "$(code "$B/health")"
check "health reports a version" 1 "$(curl -s --max-time 20 "$B/health" | grep -c '"version"')"
check "plain HTTP redirects to HTTPS" "301 https://$HOST/health" \
  "$(curl -s -o /dev/null --max-time 20 -w '%{http_code} %{redirect_url}' "http://$HOST/health")"

# --- Security headers ---
H=$(curl -s -D - -o /dev/null --max-time 20 "$B/health")
check "X-Powered-By hidden"         0 "$(echo "$H" | grep -ci '^x-powered-by')"
check "nginx version hidden"        0 "$(echo "$H" | grep -ci '^server: nginx/')"
check "HSTS header present"         1 "$(echo "$H" | grep -ci '^strict-transport-security')"
check "nosniff header present"      1 "$(echo "$H" | grep -ci '^x-content-type-options: nosniff')"

# --- Removed debug endpoints ---
check "/download-uploads removed"   404 "$(code "$B/download-uploads")"
check "/debug-files removed"        404 "$(code "$B/debug-files")"
check "/premium-only removed"       404 "$(code "$B/premium-only")"

# --- Access control ---
check "compliance area needs login" 401 "$(code "$B/api/compliance/dashboard")"
check "test-email needs login"      401 "$(code -X POST -H 'Content-Type: application/json' -d '{"to":"a@b.c"}' "$B/api/auth/test-email")"
check "forged file link rejected"   403 "$(code "$B/files/00000000-0000-0000-0000-000000000000?token=forged&expires=9999999999999")"

# --- Payment webhooks reject unsigned/forged calls ---
FAKE='{"event":"charge.success","data":{"reference":"ci-smoke","metadata":{"type":"vendor_order"}}}'
check "unsigned vendor payment rejected" 401 "$(code -X POST -H 'Content-Type: application/json' -d "$FAKE" "$B/api/webhooks/vendor/orders")"
check "forged vendor payment rejected"   401 "$(code -X POST -H 'Content-Type: application/json' -H 'x-paystack-signature: deadbeef' -d "$FAKE" "$B/api/webhooks/vendor/orders")"
check "unsigned Flutterwave promotion rejected" 401 "$(code -X POST -H 'Content-Type: application/json' \
  -d '{"event":"charge.completed","data":{"status":"successful","tx_ref":"ci-smoke"}}' "$B/api/webhooks/vendor/promotions/flutterwave")"

# --- Brute-force protection (fake account; 10 attempts allowed, then blocked) ---
last=""
for i in $(seq 1 11); do
  last=$(code -X POST -H 'Content-Type: application/json' \
    -d '{"email":"ci-smoke-bruteforce@invalid.local","password":"wrong'$i'","deviceFingerprint":"ci-smoke"}' "$B/api/auth/login")
done
check "repeated wrong logins are rate-limited" 429 "$last"

# --- Production-only rules ---
if [ "$APP_ENV" = "production" ]; then
  check "API docs hidden"               404 "$(code "$B/api-docs/")"
  check "CORS refuses localhost origins" 0 "$(curl -s -D - -o /dev/null --max-time 20 -H 'Origin: http://localhost:3000' "$B/health" | grep -ci '^access-control-allow-origin')"
fi

echo "-----"
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
