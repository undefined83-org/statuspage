#!/usr/bin/env bash
# Exercise the exact registry image, its migration command and both workload commands.
set -eu
: "${IMAGE:?IMAGE is required (the image under test, already pulled)}"
NET=${NET:-spnet}
PG=postgres:16-alpine
CURL=curlimages/curl:8.10.1
POSTGRES_USER=status
POSTGRES_PASSWORD=status
POSTGRES_DB=status_browser
DB="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@pg:5432/${POSTGRES_DB}"
cleanup() {
  docker logs workload 2>&1 | tail -50 || true
  docker logs background 2>&1 | tail -30 || true
  docker cp pw:/w/web/test-results ./test-results 2>/dev/null || true
  docker rm -f workload background pg pw 2>/dev/null || true
  docker network rm "$NET" 2>/dev/null || true
}
trap cleanup EXIT

docker run --rm --entrypoint node "$IMAGE" --version
docker run --rm --entrypoint node "$IMAGE" -e '
  const f=require("fs");
  for (const p of ["/app/public/static/status.css","/app/web/build/index-http.js","/app/core/src/migrate.ts","/app/service/src/main.ts","/app/admin/index.html","/app/db/migrations/0009_recurring_maintenance.up.sql"])
    if (!f.existsSync(p)) throw Error("missing "+p);
  for (const p of ["htmx.min.js","sse.js","live-state.js"])
    if (f.existsSync("/app/public/static/"+p)) throw Error("retired asset shipped: "+p);'
echo "IMAGE SIZE  $(( $(docker image inspect "$IMAGE" --format='{{.Size}}') / 1048576 )) MiB"
docker network create "$NET"
docker run -d --name pg --network "$NET" -e POSTGRES_USER=status -e POSTGRES_PASSWORD=status -e POSTGRES_DB=status_browser "$PG"
for _ in $(seq 1 60); do
  docker run --rm --network "$NET" "$PG" pg_isready -h pg -U status >/dev/null 2>&1 && break
  sleep 1
done
docker run --rm --network "$NET" -e DATABASE_URL="$DB" "$IMAGE" migrate
# Re-running must adopt/validate existing SQLx migrations without reapplying SQL.
docker run --rm --network "$NET" -e DATABASE_URL="$DB" "$IMAGE" migrate

docker run -d --name background --network "$NET" -e DATABASE_URL="$DB" \
  -e STATUS_PAGE_PUBLIC_URL=https://status.example.test -e 'STATUS_PAGE_MAIL_FROM=Status <status@example.test>' \
  -e STATUS_PAGE_SMTP_HOST=127.0.0.1 -e STATUS_PAGE_SMTP_PORT=1 -e STATUS_PAGE_SMTP_TLS=none \
  -e STATUS_PAGE_MAIL_TEST_MODE=1 -e STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_ENV=CI_SUBSCRIBER_KEY \
  -e CI_SUBSCRIBER_KEY=status-page-image-test-key-0123456789abcdef "$IMAGE" service
for _ in $(seq 1 30); do
  docker exec background node --experimental-strip-types service/src/healthcheck.ts >/dev/null 2>&1 && break
  sleep 1
done
docker exec background node --experimental-strip-types service/src/healthcheck.ts
docker stop --time 45 background >/dev/null
test "$(docker inspect background --format '{{.State.ExitCode}}')" = 0
echo 'PASS  background command starts, answers health and shuts down gracefully'

docker run -i --rm --network "$NET" "$PG" psql "$DB" -v ON_ERROR_STOP=1 < db/seed.sql >/dev/null
docker run -d --name workload --network "$NET" -e DATABASE_URL="$DB" -e STATUS_PAGE_ADMIN_TOKEN=browser-ci-token "$IMAGE"
for _ in $(seq 1 90); do
  docker run --rm --network "$NET" "$CURL" -fsS http://workload:8080/healthz >/dev/null 2>&1 && break
  sleep 1
done
test "$(docker run --rm --network "$NET" "$CURL" -fsS http://workload:8080/healthz)" = ok
test "$(docker run --rm --network "$NET" "$CURL" -fsS http://workload:8080/readyz)" = ready
# Exercise the launcher's HTTP target, including routes and security on adapter
# assets. The renderer alone and the bare adapter both fail these contracts.
test "$(docker run --rm --network "$NET" "$CURL" -sS -o /dev/null -w '%{http_code}' http://workload:8080/api/v1/pages)" = 401
docker run --rm --network "$NET" "$CURL" -fsSI http://workload:8080/_pub/version.json | grep -qi '^x-frame-options: DENY'
docker top workload | grep -q tini
echo 'PASS  default command migrates and serves web through the image init'

# This container installs the root workspaces, not web's legacy standalone lock.
PW=$(jq -r '.packages["web/node_modules/@playwright/test"].version // .packages["node_modules/@playwright/test"].version // empty' package-lock.json)
case "$PW" in ''|null) echo 'FAIL no Playwright version in workspace lockfile'; exit 1;; esac
docker create --name pw --network "$NET" -w /w -e PUBLIC_BASE_URL=http://workload:8080 \
  -e STATUS_PAGE_ADMIN_TOKEN=browser-ci-token -e CI=1 "mcr.microsoft.com/playwright:v${PW}-noble" sleep 1800
# Root workspace install also resolves @status-page/core when web imports it.
# web/ includes the vendored auth SDK required by the workspace lockfile.
for path in package.json package-lock.json core service web admin; do docker cp "$path" "pw:/w/$path"; done
docker start pw
docker exec pw sh -lc 'cd /w && npm ci --ignore-scripts --no-audit --no-fund >/dev/null'
docker exec -w /w/web -e EXPECTED_PLAYWRIGHT_VERSION="$PW" pw node -e '
  const installed=require("@playwright/test/package.json").version;
  if (installed!==process.env.EXPECTED_PLAYWRIGHT_VERSION)
    throw Error(`installed Playwright ${installed} does not match browser image ${process.env.EXPECTED_PLAYWRIGHT_VERSION}`);'
cat > /tmp/restart.sh <<EOS
set -e
docker restart workload >/dev/null
for i in \$(seq 1 90); do
  docker run --rm --network $NET $CURL -fsS http://workload:8080/healthz >/dev/null 2>&1 && exit 0
  sleep 1
done
exit 1
EOS
DATABASE_URL="$DB" PUBLIC_BASE_URL=http://workload:8080 STATUS_PAGE_ADMIN_TOKEN=browser-ci-token \
RESTART_CMD='sh /tmp/restart.sh' PSQL_CMD="docker run -i --rm --network $NET $PG psql" \
PLAYWRIGHT_CMD='docker exec -w /w/web pw npx playwright' WEB_DIR=. ./scripts/run-acceptance.sh
