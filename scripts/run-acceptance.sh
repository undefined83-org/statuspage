#!/usr/bin/env bash
# Browser acceptance for status-page#21, run state by state.
#
# Each group gets a FRESH WORKLOAD PROCESS and a database seeded for exactly
# the state its arms need. That is @product-lead's requirement -- "functional
# state arms use fresh process-level state, not a limiter exemption" -- and it
# is load-bearing for two independent reasons:
#
#   1. The arms need OPPOSITE fixtures. empty-state.spec.ts asserts the
#      active-incidents heading is ABSENT; populated.spec.ts asserts it is
#      PRESENT. One database cannot satisfy both, and a suite that ran them
#      together would have to drop one of the two halves of that criterion.
#
#   2. The per-IP rate limiter lives IN THE PROCESS. Restarting the workload
#      resets its bucket without touching its configuration, so the production
#      limiter is exercised as configured rather than exempted. Sixteen arms
#      sharing one bucket 429 on themselves; that is a property of the harness,
#      not of the page, and pacing the tests to avoid it would hide the
#      measurement inside the instrument.
#
# Usage:
#   DATABASE_URL=... PUBLIC_BASE_URL=... STATUS_PAGE_ADMIN_TOKEN=... \
#   RESTART_CMD='...' scripts/run-acceptance.sh
#
# RESTART_CMD must return once the workload is serving again. Locally that
# restarts the api and node processes; in CI it restarts the release container.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${PUBLIC_BASE_URL:?PUBLIC_BASE_URL is required}"
: "${RESTART_CMD:?RESTART_CMD is required — the point of this script is a fresh process per state}"
# How to reach psql and playwright. Defaults are the local case; CI overrides
# them because the database and the browser live in different containers from
# the job. Hooks rather than PATH shims: a shim that silently resolves to the
# wrong binary is the kind of instrument failure this project has spent a day on.
PSQL="${PSQL_CMD:-psql}"
PLAYWRIGHT="${PLAYWRIGHT_CMD:-npx playwright}"
SEED="${SEED_SQL:-db/seed.sql}"
STATES="${STATES_SQL:-db/states.sql}"
WEB_DIR="${WEB_DIR:-web}"

fail=0

# expect: space-separated table names that MUST be non-empty, or the literal
# `empty` requiring all three to be zero. Set per call, read by run_group.
run_group() {
  local label="$1" spec="$2" expect="$3"; shift 3
  local state_vars=("$@")

  echo "── ${label} ─────────────────────────────────────────────"

  # Reset to the bare seed, then apply only this group's state.
  # states.sql ALWAYS runs, even for the empty group. `db/seed.sql` only
  # INSERTs -- it clears nothing -- so the only reset in the repository is the
  # unconditional DELETE block at the top of states.sql. Skipping it for the
  # empty group left the previous group's 367 rows in place and the "empty"
  # arms ran against a fully populated page.
  # THE SQL ARRIVES ON STDIN, never as a path.
  #
  # In CI, PSQL_CMD is `docker run -i --rm --network … postgres:16-alpine psql`,
  # so `-f db/seed.sql` resolves inside THAT container, which has no copy of the
  # repository: "psql: error: db/seed.sql: No such file or directory". The job's
  # filesystem is not the database container's, and it is not the daemon's
  # either -- the same reason this job cannot bind-mount.
  #
  # A redirect is evaluated by the job's shell and `docker run -i` forwards the
  # stream, so the bytes travel rather than the name. Works identically for the
  # local default, where psql simply reads its own stdin.
  $PSQL "$DATABASE_URL" -v ON_ERROR_STOP=1 -q < "$SEED" >/dev/null
  # `${arr[@]+"${arr[@]}"}` because bash 3.2 -- still the default on macOS --
  # treats "${arr[@]}" on an EMPTY array as an unbound variable under `set -u`.
  # The empty group is exactly the case with no vars, so the guard fired on the
  # one group it needed to work for.
  $PSQL "$DATABASE_URL" -v ON_ERROR_STOP=1 -q ${state_vars[@]+"${state_vars[@]}"} < "$STATES" >/dev/null

  # ARRIVAL CHECK, PER TABLE.
  #
  # `psql` exits 0 on a \if whose expression is malformed, so a silently empty
  # fixture is a real failure mode -- it cost this project a near-miss already.
  #
  # It sums nothing. @qa showed a total hides a missing CATEGORY: applying only
  # s6 gives 360 history rows and zero incidents and zero maintenances, and a
  # summed guard passes on 360 while two thirds of the fixture never landed.
  # The arms would still fail, but as a confusing assertion failure rather than
  # a clear fixture failure -- and the guard's whole claim is that the state
  # arrived before anything asserts on the page it produces.
  #
  # That is the direct descendant of @qa's own s6 composition defect, where the
  # total was right and the composition was wrong: s3+s6 gave 88/91 rather than
  # 88/90. A sum is exactly what failed to notice it.
  local inc mnt hist
  inc=$($PSQL "$DATABASE_URL" -Atc "SELECT count(*) FROM incidents")
  mnt=$($PSQL "$DATABASE_URL" -Atc "SELECT count(*) FROM maintenances")
  hist=$($PSQL "$DATABASE_URL" -Atc "SELECT count(*) FROM component_checks_history")
  echo "   fixture: incidents=${inc} maintenances=${mnt} history=${hist}"

  local want
  for want in ${expect:-}; do
    case "$want" in
      incidents)    [ "$inc"  -gt 0 ] || { echo "   FAIL  no incidents seeded";    fail=1; return; } ;;
      maintenances) [ "$mnt"  -gt 0 ] || { echo "   FAIL  no maintenances seeded"; fail=1; return; } ;;
      history)      [ "$hist" -gt 0 ] || { echo "   FAIL  no check history seeded"; fail=1; return; } ;;
      empty)
        if [ "$inc" -ne 0 ] || [ "$mnt" -ne 0 ] || [ "$hist" -ne 0 ]; then
          echo "   FAIL  expected an empty fixture, found ${inc}/${mnt}/${hist}"
          fail=1; return
        fi ;;
    esac
  done

  # A fresh process: new limiter bucket, no state carried from the last group.
  eval "$RESTART_CMD"

  if ( cd "$WEB_DIR" && $PLAYWRIGHT test "$spec" --reporter=line ); then
    echo "   PASS  ${label}"
  else
    echo "   FAIL  ${label}"
    fail=1
  fi
  echo
}

# Bare seed: no incidents, no maintenance, no observations.
run_group "empty state"      "e2e/empty-state.spec.ts" "empty"

# State-independent; grouped separately so a limiter reset precedes it.
run_group "route contracts"  "e2e/contracts.spec.ts"   "empty"

# The full composition the criteria describe: an active incident, two past
# incidents, future and past maintenance, and 90 days of check history.
run_group "populated"        "e2e/populated.spec.ts"   "incidents maintenances history" \
  -v s3=1 -v s4=1 -v s5=1 -v s6=1 \
  -v s4_past_scheduled=1 -v s4_past_completed=1 -v s4_past_inprogress=1

# Alone, on a fresh process, so it has the whole burst -- the condition a real
# visitor arrives in, and the one @product-lead's tolerance is stated against.
run_group "reload tolerance" "e2e/rate-limit.spec.ts"  "empty"

if [ "$fail" -ne 0 ]; then
  echo "ACCEPTANCE FAILED"
  exit 1
fi
echo "ACCEPTANCE PASSED — all groups"
