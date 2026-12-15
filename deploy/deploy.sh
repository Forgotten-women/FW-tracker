#!/usr/bin/env bash
# Deploys one commit of main to this server. Installed as /opt/fwtracker/bin/deploy.sh.
#
# GitHub Actions runs it over SSH with a key that can do nothing else: the
# deploy user's authorized_keys entry is
#   command="/opt/fwtracker/bin/deploy.sh",restrict ssh-ed25519 AAAA... github-actions-deploy
# so the commit arrives as SSH_ORIGINAL_COMMAND ("deploy <sha>"), and no shell,
# port forwarding or other command is possible with that key.
#
# Steps: fetch -> check the commit is on origin/main -> TEST GATE -> apply new
# migrations -> build -> switch -> health check -> roll back to the previous
# images if the new ones aren't healthy. A failed test gate, build or migration
# leaves the running version untouched.
#
# Test gate: the backend suite (backend/scripts/ci-test.js, the same gate CI
# runs, honouring test/known-failures.txt) runs on the exact commit being
# deployed, against a throwaway Postgres 16 container that is removed
# afterwards. If it fails, or cannot run, the deploy aborts before anything on
# the server is touched. This applies to every path (GitHub Actions over SSH
# and a hand-run `deploy.sh deploy <sha>`).
#   FW_DEPLOY_SKIP_TESTS=1  loud, logged override for a hand-run deploy only
#                           (a restricted SSH key cannot set environment).
#   FW_DEPLOY_DRY_RUN=1     run every check and the test gate, then stop before
#                           building or switching anything. Safe to run any time.
#   FW_DEPLOY_ROOT          install root, default /opt/fwtracker (for testing).
#
# Everything is inside main() so bash has read the whole script before any step
# runs (the script replaces its own installed copy at the end).

set -Eeuo pipefail

# Runs backend/scripts/ci-test.js for commit $2 of repo $1 in a clean export of
# that commit, against a throwaway Postgres 16 on a random localhost port.
# Returns non-zero on test failure or if the gate cannot run (fail closed).
run_test_gate() {
  local app=$1 sha=$2 name="fwci-pg-$$-$RANDOM" work port rc=0 i
  work=$(mktemp -d /tmp/fw-deploy-tests.XXXXXX) || return 1
  cleanup_gate() { docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$work"; }
  trap cleanup_gate EXIT
  # Every step ends in `|| exit 1`: bash ignores `set -e` inside a subshell that
  # is itself the left side of `||`, so errexit alone would not stop it.
  (
    command -v node >/dev/null && command -v npm >/dev/null || { echo "node/npm not installed: cannot run tests"; exit 1; }
    set -o pipefail
    git -C "$app" archive "$sha" backend | tar -x -C "$work" || exit 1
    docker run -d --name "$name" -e POSTGRES_PASSWORD=testpw -e POSTGRES_DB=office_tracker_test \
      -p 127.0.0.1::5432 postgres:16 >/dev/null || exit 1
    port=$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://') || exit 1
    [[ -n "$port" ]] || { echo "could not find the test Postgres port"; exit 1; }
    for i in $(seq 1 40); do
      docker exec "$name" pg_isready -U postgres -d office_tracker_test >/dev/null 2>&1 && break
      [[ $i == 40 ]] && { echo "test Postgres did not become ready"; exit 1; }
      sleep 1
    done
    sleep 2
    cd "$work/backend" || exit 1
    npm ci --ignore-scripts --no-audit --no-fund --loglevel=error || exit 1
    TEST_DATABASE_URL="postgresql://postgres:testpw@127.0.0.1:$port/office_tracker_test" node scripts/ci-test.js
  ) || rc=$?
  cleanup_gate; trap - EXIT
  return $rc
}

main() {
  local ROOT="${FW_DEPLOY_ROOT:-/opt/fwtracker}"
  local APP=$ROOT/app
  local COMPOSE="docker compose -f $APP/deploy/docker-compose.yml"
  if [[ -f $ROOT/docker-compose.oci.yml ]]; then
    COMPOSE="$COMPOSE -f $ROOT/docker-compose.oci.yml"
  fi
  local REQ="${SSH_ORIGINAL_COMMAND:-${*:-}}"
  cd "$ROOT"

  exec 9>"$ROOT/deploy.lock"
  if ! flock -n 9; then echo "Another deploy is in progress."; exit 75; fi

  if [[ "$REQ" == "status" ]]; then
    git -C "$APP" log -1 --format='deployed: %h %s (%cd)'
    $COMPOSE ps --format '{{.Name}}: {{.Status}}'
    exit 0
  fi

  local SHA
  SHA=$(sed -n 's/^deploy \([0-9a-f]\{7,40\}\)$/\1/p' <<<"$REQ")
  if [[ -z "$SHA" ]]; then echo "Usage: deploy <commit-sha> | status"; exit 64; fi

  log() { echo "[$(date -u +%H:%M:%S)] $*"; }

  log "deploy $SHA requested"
  git -C "$APP" fetch --quiet origin main
  if ! git -C "$APP" merge-base --is-ancestor "$SHA" origin/main; then
    log "refused: $SHA is not on origin/main"; exit 1
  fi
  local PREV
  PREV=$(git -C "$APP" rev-parse HEAD)
  git -C "$APP" checkout --quiet --detach "$SHA"

  restore_checkout() { git -C "$APP" checkout --quiet --detach "$PREV"; }
  # Any unexpected failure from here on leaves the checkout on what's running.
  trap 'log "failed: still running $(git -C "$APP" rev-parse --short "$PREV")"; restore_checkout' ERR

  # ---- Test gate: abort before touching production if the commit's tests fail.
  if [[ "${FW_DEPLOY_SKIP_TESTS:-}" == 1 ]]; then
    log "WARNING: FW_DEPLOY_SKIP_TESTS=1 - TESTS SKIPPED for $SHA by operator override; deploying untested code"
  else
    log "test gate: running backend tests on $SHA (throwaway Postgres)"
    if ! run_test_gate "$APP" "$SHA"; then
      log "TESTS FAILED (or could not run) for $SHA: deploy aborted, nothing on the server was changed; still running $(git -C "$APP" rev-parse --short "$PREV")"
      restore_checkout; trap - ERR; exit 1
    fi
    log "test gate passed for $SHA"
  fi
  if [[ "${FW_DEPLOY_DRY_RUN:-}" == 1 ]]; then
    log "DRY RUN: checks and tests passed; stopping before build/switch. Nothing was deployed."
    restore_checkout; trap - ERR; exit 0
  fi

  # Keep the images that are running now as :previous, so a bad release rolls
  # back in seconds. Must happen before the build: with Docker's containerd
  # image store an image that has lost its tag can't be tagged again.
  local svc running latest
  for svc in backend dashboard; do
    running=$(docker inspect -f '{{.Image}}' "fwtracker-$svc-1" 2>/dev/null || true)
    latest=$(docker image inspect -f '{{.Id}}' "fwtracker-$svc:latest" 2>/dev/null || true)
    if [[ -n "$running" && "$running" == "$latest" ]]; then
      docker image tag "fwtracker-$svc:latest" "fwtracker-$svc:previous"
    fi
  done

  log "building images"
  if ! $COMPOSE build; then
    log "build failed: still running $(git -C "$APP" rev-parse --short "$PREV")"
    restore_checkout; exit 1
  fi

  # New migration files since the running version, applied with the new image
  # before anything switches over. apply-migrations.js refuses destructive SQL.
  local NEW_MIGRATIONS
  NEW_MIGRATIONS=$(git -C "$APP" diff --name-only --diff-filter=A "$PREV" "$SHA" -- 'backend/src/db/migrations/*.sql' | xargs -r -n1 basename | sort | tr '\n' ' ')
  if [[ -n "${NEW_MIGRATIONS// /}" ]]; then
    log "applying migrations: $NEW_MIGRATIONS"
    if ! $COMPOSE run --rm --no-deps -T backend sh -c \
        "CONFIRM_TARGET=\$(node -e 'console.log(new URL(process.env.DATABASE_URL).host)') node scripts/apply-migrations.js $NEW_MIGRATIONS"; then
      log "migration failed: still running $(git -C "$APP" rev-parse --short "$PREV")"
      restore_checkout; exit 1
    fi
  fi

  log "switching containers"
  $COMPOSE up -d --no-build
  docker exec npm nginx -s reload >/dev/null 2>&1 || true

  log "health check"
  local ok=0
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 5 http://127.0.0.1:4100/api/health >/dev/null \
       && curl -fsS --max-time 5 -o /dev/null http://127.0.0.1:3100/; then ok=1; break; fi
    sleep 3
  done

  if [[ "$ok" != 1 ]]; then
    log "UNHEALTHY: rolling back to $(git -C "$APP" rev-parse --short "$PREV")"
    $COMPOSE logs --tail 40 backend || true
    for svc in backend dashboard; do
      if docker image inspect "fwtracker-$svc:previous" >/dev/null 2>&1; then
        docker image tag "fwtracker-$svc:previous" "fwtracker-$svc:latest"
      fi
    done
    $COMPOSE up -d --no-build
    restore_checkout
    trap - ERR
    exit 1
  fi

  trap - ERR
  docker image prune -f >/dev/null 2>&1 || true
  # Self-update for next time: atomic replace, this run keeps the old inode.
  install -m 0755 "$APP/deploy/deploy.sh" "$ROOT/bin/deploy.sh.new" && mv -f "$ROOT/bin/deploy.sh.new" "$ROOT/bin/deploy.sh"
  log "deployed $(git -C "$APP" log -1 --format='%h %s')"
}

main "$@" 2>&1 | tee -a "${FW_DEPLOY_ROOT:-/opt/fwtracker}/deploy.log"
exit "${PIPESTATUS[0]}"

# ci-cd oci trigger check
