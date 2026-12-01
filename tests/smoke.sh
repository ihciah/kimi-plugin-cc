#!/usr/bin/env bash
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BROKER="node ${PLUGIN_DIR}/plugins/kimi/scripts/broker.mjs"
FIXTURE="${PLUGIN_DIR}/tests/fixtures/test-fixture.md"
TMP_WORKDIR="$(mktemp -d)"

# Isolated plugin state — never touch the real ~/.kimi-plugin-cc.
export KIMI_PLUGIN_DATA="${KIMI_PLUGIN_DATA:-$(mktemp -d)}"
SESSIONS_DIR="${KIMI_PLUGIN_DATA}/sessions"

# KIMI_SMOKE_FAKE=1 swaps in a scripted kimi (no account, no network) so CI
# can run the full broker pipeline end to end.
FAKE_BIN=""
if [[ "${KIMI_SMOKE_FAKE:-0}" == "1" ]]; then
  FAKE_BIN="$(mktemp -d)"
  cat > "${FAKE_BIN}/kimi" <<'SHIM'
#!/usr/bin/env bash
if [[ "${1:-}" == "--version" ]]; then echo "kimi-code 0.30.0"; exit 0; fi
prompt=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-p" ]]; then prompt="$2"; shift; fi
  shift
done
if [[ "$prompt" == *"hello-from-kimi.txt"* ]]; then
  printf 'Hello from Kimi headless mode!' > hello-from-kimi.txt
fi
echo '{"role":"assistant","content":"done"}'
echo '{"role":"meta","type":"session.resume_hint","session_id":"session_smoke"}'
SHIM
  chmod +x "${FAKE_BIN}/kimi"
  export KIMI_CLI_BIN="${FAKE_BIN}/kimi"
  export CODEX_CLI_BIN="${PLUGIN_DIR}/tests/fixtures/fake-codex.mjs"
  export ZCODE_CLI_BIN="${PLUGIN_DIR}/tests/fixtures/fake-zcode.mjs"
  export KIMI_NOTIFY_CMD=true
  echo "Using fake kimi: ${KIMI_CLI_BIN}"
  echo "Using fake codex: ${CODEX_CLI_BIN}"
  echo "Using fake zcode: ${ZCODE_CLI_BIN}"
fi

# Cleanup trap
cleanup() {
  rm -rf "$TMP_WORKDIR"
  [[ -n "$FAKE_BIN" ]] && rm -rf "$FAKE_BIN"
  return 0
}
trap cleanup EXIT

cd "$TMP_WORKDIR"
git init -q

echo "=== kimi-plugin-cc smoke test (v0.2.0) ==="
echo "Working in: $TMP_WORKDIR"

# --- Test 1: broker dispatch foreground with explore agent (read-only) ---
echo "--- Test 1: explore agent (read-only) ---"
RESULT="$($BROKER dispatch \
  --prompt "List all files in the current directory" \
  --role explore \
  --mode explore 2>&1)" || true

SESSION_ID="$(echo "$RESULT" | python3 -c 'import sys,json; print(json.loads(sys.stdin.read()).get("sessionId",""))' 2>/dev/null || true)"
EXIT_CODE="$(echo "$RESULT" | python3 -c 'import sys,json; print(json.loads(sys.stdin.read()).get("exitCode",""))' 2>/dev/null || true)"

if [[ -z "$SESSION_ID" ]]; then
  echo "FAIL: No session ID returned"
  echo "$RESULT"
  exit 1
fi

echo "Session ID: $SESSION_ID"
echo "Exit code: $EXIT_CODE"

if [[ "$EXIT_CODE" != "0" ]]; then
  echo "FAIL: Non-zero exit code from explore dispatch"
  exit 1
fi

# --- Test 2: broker dispatch foreground with coder agent (write) ---
echo "--- Test 2: coder agent (write) ---"
RESULT2="$($BROKER dispatch \
  --prompt-file "$FIXTURE" \
  --role coder \
  --mode crank 2>&1)" || true

SESSION_ID2="$(echo "$RESULT2" | python3 -c 'import sys,json; print(json.loads(sys.stdin.read()).get("sessionId",""))' 2>/dev/null || true)"
EXIT_CODE2="$(echo "$RESULT2" | python3 -c 'import sys,json; print(json.loads(sys.stdin.read()).get("exitCode",""))' 2>/dev/null || true)"

echo "Session ID: $SESSION_ID2"
echo "Exit code: $EXIT_CODE2"

if [[ "$EXIT_CODE2" != "0" ]]; then
  echo "FAIL: Non-zero exit code from coder dispatch"
  echo "$RESULT2"
  exit 1
fi

# Verify file was created
if [[ ! -f "${TMP_WORKDIR}/hello-from-kimi.txt" ]]; then
  echo "FAIL: Expected hello-from-kimi.txt was not created"
  exit 1
fi

FILE_CONTENT="$(cat "${TMP_WORKDIR}/hello-from-kimi.txt")"
if [[ "$FILE_CONTENT" != "Hello from Kimi headless mode!" ]]; then
  echo "FAIL: File content mismatch"
  echo "Got: $FILE_CONTENT"
  exit 1
fi

echo "File created and content verified."

# --- Test 3: diff capture ---
echo "--- Test 3: diff capture ---"
DC_SID="diff-test-$$"
$BROKER diff-capture --session-id "$DC_SID" --phase pre
$BROKER diff-capture --session-id "$DC_SID" --phase post
if [[ -f "${SESSIONS_DIR}/${DC_SID}/pre.diff" && -f "${SESSIONS_DIR}/${DC_SID}/post.diff" ]]; then
  echo "Diff capture OK"
else
  echo "FAIL: diff files missing"
  exit 1
fi

# Cleanup diff session
rm -rf "${SESSIONS_DIR}/${DC_SID}"

# --- Test 3b: prompt on stdin ---
echo "--- Test 3b: --prompt-file - (stdin) ---"
RESULT3="$(printf "it's a prompt with 'quotes' and --dashes" | $BROKER dispatch --prompt-file - --role explore --mode explore 2>&1)" || true
EXIT_CODE3="$(echo "$RESULT3" | python3 -c 'import sys,json; print(json.loads(sys.stdin.read()).get("exitCode",""))' 2>/dev/null || true)"
if [[ "$EXIT_CODE3" != "0" ]]; then
  echo "FAIL: stdin prompt dispatch"
  echo "$RESULT3"
  exit 1
fi
echo "stdin prompt OK"

# --- Test 4: status and result ---
echo "--- Test 4: status and result ---"
STATUS_OUT="$($BROKER status --session-id "$SESSION_ID2" 2>&1)"
echo "Status: $STATUS_OUT"

RESULT_OUT="$($BROKER result --session-id "$SESSION_ID2" 2>&1)"
echo "Result preview: $(echo "$RESULT_OUT" | head -c 100)..."

# --- Test 5: latest-session tracking ---
echo "--- Test 5: latest-session ---"
LATEST="$($BROKER latest-session 2>&1)"
echo "Latest session: $LATEST"

# --- Test 6: schema validation ---
echo "--- Test 6: schema exists ---"
if [[ -f "${PLUGIN_DIR}/plugins/kimi/schemas/review-output.schema.json" ]]; then
  echo "Schema OK"
else
  echo "FAIL: schema missing"
  exit 1
fi

# --- Test 7: hooks exist ---
echo "--- Test 7: hooks exist ---"
if [[ -f "${PLUGIN_DIR}/plugins/kimi/hooks/hooks.json" ]]; then
  echo "Hooks OK"
else
  echo "FAIL: hooks missing"
  exit 1
fi

# --- Test 8: prompts exist ---
echo "--- Test 8: prompts exist ---"
for p in review challenge explore; do
  if [[ -f "${PLUGIN_DIR}/plugins/kimi/prompts/${p}.md" ]]; then
    echo "Prompt $p OK"
  else
    echo "FAIL: prompt $p missing"
    exit 1
  fi
done

# --- Test 9: skills exist ---
echo "--- Test 9: skills exist ---"
for s in kimi-cli-runtime kimi-result-handling; do
  if [[ -f "${PLUGIN_DIR}/plugins/kimi/skills/${s}/SKILL.md" ]]; then
    echo "Skill $s OK"
  else
    echo "FAIL: skill $s missing"
    exit 1
  fi
done

# --- Tests 10-11: the other provider plugins (same pipeline, --provider <p>) ---
latest_session() {
  $BROKER "$@" latest-session | python3 -c 'import sys,json; print(json.loads(sys.stdin.read())["session_id"] or "")'
}

smoke_provider() {
  local name="$1" bin="$2" install_hint="$3"
  echo "--- Test 10/${name}: ${name} provider ---"
  if [[ -n "$FAKE_BIN" ]] || command -v "$bin" >/dev/null 2>&1; then
    local result exit_code latest
    result="$(printf 'List all files in the current directory' | $BROKER --provider "$name" dispatch --prompt-file - --role explore --mode explore 2>&1)" || true
    exit_code="$(echo "$result" | python3 -c 'import sys,json; print(json.loads(sys.stdin.read()).get("exitCode",""))' 2>/dev/null || true)"
    if [[ "$exit_code" != "0" ]]; then
      echo "FAIL: ${name} explore dispatch"
      echo "$result"
      exit 1
    fi
    latest="$(latest_session --provider "$name")"
    if [[ -z "$latest" || "$latest" == "$(latest_session)" ]]; then
      echo "FAIL: ${name} must track its own latest session"
      exit 1
    fi
    $BROKER --provider "$name" result >/dev/null
    echo "${name} provider OK"
  else
    echo "SKIP: no ${name} binary (set KIMI_SMOKE_FAKE=1 or ${install_hint})"
  fi

  echo "--- Test 11/${name}: ${name} plugin layout ---"
  for p in .claude-plugin/plugin.json hooks/hooks.json scripts/broker.mjs roles/explore.md prompts/review.md commands/review.md; do
    if [[ ! -e "${PLUGIN_DIR}/plugins/${name}/${p}" ]]; then
      echo "FAIL: plugins/${name}/${p} missing"
      exit 1
    fi
  done
  echo "${name} plugin layout OK"
}

smoke_provider codex "${CODEX_CLI_BIN:-codex}" "install @openai/codex"
smoke_provider zcode "${ZCODE_CLI_BIN:-zcode}" "install the ZCode CLI"

echo ""
echo "==================================="
echo "Plugin smoke test PASSED (v0.2.0)"
echo "==================================="
