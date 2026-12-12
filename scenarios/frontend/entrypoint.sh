#!/bin/sh

caller_epr_base_url="${EPR_BASE_URL:-}"
caller_profile="${PROFILE:-}"
caller_environment="${ENVIRONMENT:-}"
caller_user_count="${LOAD_TEST_USER_COUNT:-}"
caller_cso_percentage="${LOAD_TEST_CSO_PERCENTAGE:-75}"
caller_browser_sample_count="${LOAD_TEST_BROWSER_SAMPLE_COUNT:-}"
caller_sample_seed="${LOAD_TEST_SAMPLE_SEED:-}"
caller_obligation_year="${LOAD_TEST_OBLIGATION_YEAR:-}"
caller_run_id="${EPR_LOAD_TEST_RUN_ID:-}"
caller_stub_base_url="${EPR_AZURE_STUB_BASE_URL:-}"
caller_backend_base_url="${EPR_BACKEND_BASE_URL:-}"

if [ -n "${LOAD_TEST_MEMBER_RESULTS:-}" ]; then
  echo "Using root group configuration"
elif [ -f "./env.sh" ]; then
  echo "env.sh file found"
  saved_LOAD_TEST_PROFILES="${LOAD_TEST_PROFILES:-}"
  saved_LOAD_TEST_STAGES="${LOAD_TEST_STAGES:-}"
  saved_LOAD_TEST_PRN_STAGES="${LOAD_TEST_PRN_STAGES:-}"
  saved_LOAD_TEST_PRN_RATE_PER_MINUTE="${LOAD_TEST_PRN_RATE_PER_MINUTE:-}"
  saved_LOAD_TEST_RATE_PER_MINUTE="${LOAD_TEST_RATE_PER_MINUTE:-}"
  saved_LOAD_TEST_DURATION_MS="${LOAD_TEST_DURATION_MS:-}"
  saved_LOAD_TEST_PRN_USER_COUNT="${LOAD_TEST_PRN_USER_COUNT:-}"
  saved_LOAD_TEST_USER_COUNT="${LOAD_TEST_USER_COUNT:-}"
  saved_LOAD_TEST_CSO_PERCENTAGE="${LOAD_TEST_CSO_PERCENTAGE:-}"
  saved_LOAD_TEST_THINK_MIN_MS="${LOAD_TEST_THINK_MIN_MS:-}"
  saved_LOAD_TEST_THINK_MAX_MS="${LOAD_TEST_THINK_MAX_MS:-}"
  . ./env.sh
  if [ -n "$saved_LOAD_TEST_PROFILES" ]; then export LOAD_TEST_PROFILES="$saved_LOAD_TEST_PROFILES"; fi
  if [ -n "$saved_LOAD_TEST_STAGES" ]; then export LOAD_TEST_STAGES="$saved_LOAD_TEST_STAGES"; fi
  if [ -n "$saved_LOAD_TEST_PRN_STAGES" ]; then export LOAD_TEST_PRN_STAGES="$saved_LOAD_TEST_PRN_STAGES"; fi
  if [ -n "$saved_LOAD_TEST_PRN_RATE_PER_MINUTE" ]; then export LOAD_TEST_PRN_RATE_PER_MINUTE="$saved_LOAD_TEST_PRN_RATE_PER_MINUTE"; fi
  if [ -n "$saved_LOAD_TEST_RATE_PER_MINUTE" ]; then export LOAD_TEST_RATE_PER_MINUTE="$saved_LOAD_TEST_RATE_PER_MINUTE"; fi
  if [ -n "$saved_LOAD_TEST_DURATION_MS" ]; then export LOAD_TEST_DURATION_MS="$saved_LOAD_TEST_DURATION_MS"; fi
  if [ -n "$saved_LOAD_TEST_PRN_USER_COUNT" ]; then export LOAD_TEST_PRN_USER_COUNT="$saved_LOAD_TEST_PRN_USER_COUNT"; fi
  if [ -n "$saved_LOAD_TEST_USER_COUNT" ]; then export LOAD_TEST_USER_COUNT="$saved_LOAD_TEST_USER_COUNT"; fi
  if [ -n "$saved_LOAD_TEST_CSO_PERCENTAGE" ]; then export LOAD_TEST_CSO_PERCENTAGE="$saved_LOAD_TEST_CSO_PERCENTAGE"; fi
  if [ -n "$saved_LOAD_TEST_THINK_MIN_MS" ]; then export LOAD_TEST_THINK_MIN_MS="$saved_LOAD_TEST_THINK_MIN_MS"; fi
  if [ -n "$saved_LOAD_TEST_THINK_MAX_MS" ]; then export LOAD_TEST_THINK_MAX_MS="$saved_LOAD_TEST_THINK_MAX_MS"; fi
  if [ -n "$caller_profile" ]; then export PROFILE="$caller_profile"; fi
else
  echo "env.sh file not found"
fi

if [ "$caller_profile" = "unsubmitted-journey" ]; then
  export PROFILE="$caller_profile"
  export ENVIRONMENT="$caller_environment"
  export LOAD_TEST_USER_COUNT="$caller_user_count"
  export LOAD_TEST_CSO_PERCENTAGE="$caller_cso_percentage"
  if [ -n "$caller_browser_sample_count" ]; then export LOAD_TEST_BROWSER_SAMPLE_COUNT="$caller_browser_sample_count"; else unset LOAD_TEST_BROWSER_SAMPLE_COUNT; fi
  export LOAD_TEST_SAMPLE_SEED="$caller_sample_seed"
  export LOAD_TEST_OBLIGATION_YEAR="$caller_obligation_year"
  export EPR_LOAD_TEST_RUN_ID="$caller_run_id"
  export EPR_AZURE_STUB_BASE_URL="$caller_stub_base_url"
  if [ -n "$caller_backend_base_url" ]; then export EPR_BACKEND_BASE_URL="$caller_backend_base_url"; else unset EPR_BACKEND_BASE_URL; fi
fi

# Keep an explicit caller override after loading local defaults, so the root
# runner can target a path-prefixed reverse proxy such as
# https://localhost:8015/manage-recycling-obligations.
if [ -n "$caller_epr_base_url" ]; then
  export EPR_BASE_URL="$caller_epr_base_url"
fi

if [ -n "${PROFILE:-}" ]; then
  PROFILE_VALUE="$PROFILE"
elif [ "${LIGHTHOUSE_SKIP:-false}" = "true" ]; then
  # Keep direct local invocations using the old frontend env.sh working while
  # callers move to PROFILE=browser-load.
  echo "LIGHTHOUSE_SKIP is deprecated; use PROFILE=browser-load"
  PROFILE_VALUE="browser-load"
else
  PROFILE_VALUE="all"
fi

case "$PROFILE_VALUE" in
  all|lighthouse|browser-load|unsubmitted-journey|prn-obligations|prn-obligations-lighthouse|prn-obligations-browser-load)
    ;;
  *)
    echo "Error: unknown frontend PROFILE '$PROFILE_VALUE'. Expected one of: all, lighthouse, browser-load, unsubmitted-journey, prn-obligations, prn-obligations-lighthouse, prn-obligations-browser-load" >&2
    exit 2
    ;;
esac

export PROFILE="$PROFILE_VALUE"
echo "profile: $PROFILE"

check_variable() {
  if [ -z "$1" ]; then
    echo "Error: $2 is not set"
    exit 1
  fi
}

check_variable "$ENVIRONMENT" "ENVIRONMENT"
check_variable "$CI" "CI"
check_variable "$WASTE_OBLIGATION_USERNAME" "WASTE_OBLIGATION_USERNAME"
check_variable "$WASTE_OBLIGATION_PASSWORD" "WASTE_OBLIGATION_PASSWORD"
check_variable "$WASTE_OBLIGATION_SUBMITTER_ID" "WASTE_OBLIGATION_SUBMITTER_ID"
check_variable "$WASTE_OBLIGATION_SUBMITTER_EMAIL" "WASTE_OBLIGATION_SUBMITTER_EMAIL"

direct_producer_user_count=0
compliance_scheme_user_count=0
run_direct_producer_lighthouse=false
run_compliance_scheme_lighthouse=false

if [ "$PROFILE" = "all" ] || [ "$PROFILE" = "browser-load" ] || [ "$PROFILE" = "unsubmitted-journey" ]; then
  check_variable "$EPR_AZURE_STUB_BASE_URL" "EPR_AZURE_STUB_BASE_URL"
  load_test_user_counts=$(node --input-type=module -e '
    import { loadTestUserMix } from "./lib/load-test-session.js"
    const mix = loadTestUserMix()
    console.log(mix.directProducerUserCount + ":" + mix.complianceSchemeUserCount)
  ') || exit 1
  direct_producer_user_count=${load_test_user_counts%%:*}
  compliance_scheme_user_count=${load_test_user_counts##*:}
fi

if [ "$PROFILE" = "lighthouse" ]; then
  run_direct_producer_lighthouse=true
  run_compliance_scheme_lighthouse=true
elif [ "$PROFILE" = "all" ]; then
  [ "$direct_producer_user_count" -gt 0 ] && run_direct_producer_lighthouse=true
  [ "$compliance_scheme_user_count" -gt 0 ] && run_compliance_scheme_lighthouse=true
fi

if [ "$run_direct_producer_lighthouse" = "true" ] || [ "$direct_producer_user_count" -gt 0 ]; then
  check_variable "$EPR_USER_EMAIL" "EPR_USER_EMAIL"
  check_variable "$EPR_USER_PASSWORD" "EPR_USER_PASSWORD"
  check_variable "$EPR_ORG_ID" "EPR_ORG_ID"
fi

if [ "$run_compliance_scheme_lighthouse" = "true" ] || [ "$compliance_scheme_user_count" -gt 0 ]; then
  check_variable "$EPR_CSO_USER_EMAIL" "EPR_CSO_USER_EMAIL"
  check_variable "$EPR_CSO_USER_PASSWORD" "EPR_CSO_USER_PASSWORD"
  check_variable "$WASTE_OBLIGATION_CSO_ORG_ID" "WASTE_OBLIGATION_CSO_ORG_ID"
fi

if [ "$CI" = "true" ]; then
  echo "run_id: $RUN_ID in $ENVIRONMENT"
fi

REPO_LOCATION=$(cd "$(dirname "$0")" && pwd)
RESULTS_DIR="${LOAD_TEST_MEMBER_RESULTS:-${REPO_LOCATION}/results}"

cd "$REPO_LOCATION" || exit 1
# Preserve snapshots created by earlier runner versions.
if [ -n "$(find "$REPO_LOCATION/results" -name local-prn-snapshot.json -print -quit 2>/dev/null)" ]; then
  echo "Archive any previous LOCAL PRN snapshot before clearing frontend results" >&2
  exit 1
fi
# A standalone browser run must never append to a previous profile's index.
if [ -z "${LOAD_TEST_MEMBER_RESULTS:-}" ]; then
  mkdir -p "$REPO_LOCATION/results" || exit 1
  find "$REPO_LOCATION/results" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + || exit 1
fi
mkdir -p "$RESULTS_DIR" || exit 1

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm ci
fi

echo "Using EPR_BASE_URL: ${EPR_BASE_URL:-(derived from ENVIRONMENT=$ENVIRONMENT)}"
if [ "$PROFILE" = "all" ] || [ "$PROFILE" = "browser-load" ] || [ "$PROFILE" = "unsubmitted-journey" ]; then
  echo "Using EPR_AZURE_STUB_BASE_URL: $EPR_AZURE_STUB_BASE_URL"
  echo "Using LOAD_TEST_USER_COUNT: ${LOAD_TEST_USER_COUNT:-40}"
  echo "Using LOAD_TEST_CSO_PERCENTAGE: ${LOAD_TEST_CSO_PERCENTAGE:-75}"
  echo "Using LOAD_TEST_DP_JOURNEY_P95_MS: ${LOAD_TEST_DP_JOURNEY_P95_MS:-3000}"
  echo "Using LOAD_TEST_CSO_JOURNEY_P95_MS: ${LOAD_TEST_CSO_JOURNEY_P95_MS:-3000}"
  echo "Using load-test user mix: ${direct_producer_user_count} Direct Producer, ${compliance_scheme_user_count} Compliance Scheme Officer"
fi
if [ "$PROFILE" = "all" ] || [ "$PROFILE" = "lighthouse" ]; then
  echo "Using PERFORMANCE_FLOOR: ${PERFORMANCE_FLOOR:-0.5}"
  [ "$run_direct_producer_lighthouse" = "true" ] && echo "Using Direct Producer username: $(printf '%s' "$EPR_USER_EMAIL" | cut -c1-2)***"
  [ "$run_compliance_scheme_lighthouse" = "true" ] && echo "Using Compliance Scheme Officer username: $(printf '%s' "$EPR_CSO_USER_EMAIL" | cut -c1-2)***"
fi

# Mirrors waste-obligations-journey-tests' default profile — the browser
# reaches the CDP-internal target host directly. Leaving HTTP_PROXY set
# causes Chromium to CONNECT through the egress proxy, which refuses the
# tunnel for cdp-int.defra.cloud and throws ERR_TUNNEL_CONNECTION_FAILED.
# unset HTTP_PROXY HTTPS_PROXY

lighthouse_exit=0
load_test_exit=0
if [ "$run_direct_producer_lighthouse" = "true" ] || [ "$run_compliance_scheme_lighthouse" = "true" ]; then
  echo "--- Lighthouse audit ---"
  lighthouse_account_types=""
  [ "$run_direct_producer_lighthouse" = "true" ] && lighthouse_account_types="dp"
  [ "$run_compliance_scheme_lighthouse" = "true" ] && lighthouse_account_types="${lighthouse_account_types:+$lighthouse_account_types,}cso"
  LIGHTHOUSE_ACCOUNT_TYPES="$lighthouse_account_types" node tests/csoc-flow.js
  lighthouse_exit=$?
fi

if [ "$PROFILE" = "all" ] || [ "$PROFILE" = "browser-load" ] || [ "$PROFILE" = "unsubmitted-journey" ]; then
  echo "--- Browser load test ---"
  node tests/csoc-load-test.js
  load_test_exit=$?
fi

# Accept & Reject PRNs and Manage Obligations pages: Lighthouse, then browser
# load. Both use the seeded DP and CSO accounts; on ENVIRONMENT=local they add
# notes awaiting acceptance to the PRN database first and restore it after.
case "$PROFILE" in
  prn-obligations|prn-obligations-lighthouse|prn-obligations-browser-load)
    check_variable "$EPR_USER_EMAIL" "EPR_USER_EMAIL"
    check_variable "$EPR_USER_PASSWORD" "EPR_USER_PASSWORD"
    check_variable "$EPR_ORG_ID" "EPR_ORG_ID"
    check_variable "$EPR_CSO_USER_EMAIL" "EPR_CSO_USER_EMAIL"
    check_variable "$EPR_CSO_USER_PASSWORD" "EPR_CSO_USER_PASSWORD"
    check_variable "$WASTE_OBLIGATION_CSO_ORG_ID" "WASTE_OBLIGATION_CSO_ORG_ID"
    ;;
esac

if [ "$PROFILE" = "prn-obligations" ] || [ "$PROFILE" = "prn-obligations-lighthouse" ]; then
  echo "--- PRN and obligations Lighthouse audit ---"
  echo "Using PERFORMANCE_FLOOR: ${PERFORMANCE_FLOOR:-0.5}"
  node tests/prn-obligations-flow.js
  lighthouse_exit=$?
fi

if [ "$PROFILE" = "prn-obligations" ] || [ "$PROFILE" = "prn-obligations-browser-load" ]; then
  echo "--- PRN and obligations browser load test ---"
  echo "Using LOAD_TEST_PRN_USER_COUNT: ${LOAD_TEST_PRN_USER_COUNT:-40}"
  echo "Using LOAD_TEST_CSO_PERCENTAGE: ${LOAD_TEST_CSO_PERCENTAGE:-75}"
  echo "Using LOAD_TEST_PRN_STEP_P95_MS: ${LOAD_TEST_PRN_STEP_P95_MS:-3000}"
  echo "Using LOAD_TEST_PRN_DOWNLOAD_P95_MS: ${LOAD_TEST_PRN_DOWNLOAD_P95_MS:-10000}"
  node tests/prn-obligations-load-test.js
  load_test_exit=$?
fi

case "$PROFILE" in
  prn-obligations|prn-obligations-lighthouse|prn-obligations-browser-load)
    {
      echo '<!doctype html><html lang="en"><meta charset="utf-8"><title>PRN and obligations performance</title>'
      echo '<h1>Accept &amp; Reject PRNs and Manage Obligations performance</h1><ul>'
      [ -f "${RESULTS_DIR}/prn-obligations-lighthouse/index.html" ] && echo '<li><a href="prn-obligations-lighthouse/index.html">Lighthouse audits</a></li>'
      [ -f "${RESULTS_DIR}/prn-obligations-load/index.html" ] && echo '<li><a href="prn-obligations-load/index.html">Browser load test</a></li>'
      echo '</ul></html>'
    } > "${RESULTS_DIR}/index.html"
    ;;
esac

# Exit 1 if either phase failed
test_exit_code=0
[ $lighthouse_exit -ne 0 ] && test_exit_code=1
[ $load_test_exit -ne 0 ] && test_exit_code=1

if [ "$UNIFIED_RUN" = "true" ]; then
  echo "UNIFIED_RUN=true — root entrypoint owns S3 upload + index opening"
elif [ "$CI" = "true" ]; then
  if [ -n "$RESULTS_OUTPUT_S3_PATH" ]; then
    if command -v aws >/dev/null 2>&1; then
      ENDPOINT_ARG=""
      if [ -n "$S3_ENDPOINT" ]; then
        ENDPOINT_ARG="--endpoint-url=$S3_ENDPOINT"
      fi
      aws $ENDPOINT_ARG s3 cp "$RESULTS_DIR" "$RESULTS_OUTPUT_S3_PATH" --recursive
      echo "Results published to $RESULTS_OUTPUT_S3_PATH"
    else
      echo "aws CLI not available, skipping S3 upload"
    fi
  else
    echo "RESULTS_OUTPUT_S3_PATH not set, skipping S3 upload"
  fi
else
  if [ -f "${RESULTS_DIR}/index.html" ]; then
    if command -v open >/dev/null 2>&1; then
      open "${RESULTS_DIR}/index.html"
    else
      echo "Report: ${RESULTS_DIR}/index.html"
    fi
  else
    echo "Run aborted before any results were written (exit code $test_exit_code)"
  fi
fi

exit $test_exit_code
