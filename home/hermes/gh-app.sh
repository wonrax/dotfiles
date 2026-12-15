#!/usr/bin/env bash
# gh-app — run a command as the wonrax-s-bot GitHub App, refreshing the
# installation token transparently before each invocation.
#
# Usage:
#   gh-app <gh-args...>        # run `gh` with GH_TOKEN set
#   gh-app git <git-args...>   # run `git` with GH_TOKEN set
#   gh-app --token             # print current token (must be piped)
#   gh-app --revoke            # clear cached token

set -euo pipefail

APP_ID="3012274"
INSTALLATION_ID="114481632"
SECRETS_DIR="${MOLTIS_SECRETS_DIR:-${HOME}/secrets}/github-app"
if [[ -n "${GH_APP_KEY_PATH:-}" && -s "${GH_APP_KEY_PATH}" ]]; then
    KEY_PATH="${GH_APP_KEY_PATH}"
else
    KEY_PATH="${SECRETS_DIR}/wonrax-s-bot.2026-07-10.private-key.pem"
fi
CACHE_PATH="${SECRETS_DIR}/install-token.json"
REFRESH_MARGIN=300

PY="${GH_APP_PYTHON:-$(command -v python3 || true)}"
if [[ -z "$PY" ]]; then
    PY="nix shell nixpkgs#python3 --command python3"
fi

mint_and_export() {
    local now expires_at token
    now=$(date +%s)

    if [[ -f "$CACHE_PATH" ]]; then
        expires_at=$($PY - "$CACHE_PATH" <<'PY' 2>/dev/null || true
import json, sys
print(json.load(open(sys.argv[1]))["expires_at"])
PY
)
        if [[ -n "$expires_at" ]] && (( expires_at - REFRESH_MARGIN > now )); then
            token=$($PY - "$CACHE_PATH" <<'PY'
import json, sys
print(json.load(open(sys.argv[1]))["token"], end="")
PY
)
            export GH_TOKEN="$token"
            return 0
        fi
    fi

    token=$($PY - "$KEY_PATH" "$APP_ID" "$INSTALLATION_ID" "$CACHE_PATH" <<'PY'
import base64
from datetime import datetime
import hashlib
import json
import pathlib
import sys
import time
import urllib.error
import urllib.request

key_path, app_id, installation_id, cache_path = sys.argv[1:5]
key_pem = pathlib.Path(key_path).read_bytes()

def b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

lines = [l.strip() for l in key_pem.decode().splitlines() if l and not l.startswith("-----")]
der = base64.b64decode("".join(lines))

def _read_len(buf, i):
    b = buf[i]; i += 1
    if b & 0x80 == 0:
        return b, i
    n = b & 0x7f
    return int.from_bytes(buf[i:i+n], "big"), i + n

def _read_int(buf, i):
    tag = buf[i]; i += 1
    assert tag == 0x02, f"expected INTEGER tag, got {tag:#x}"
    n, i = _read_len(buf, i)
    val = int.from_bytes(buf[i:i+n], "big")
    if n > 1 and buf[i] == 0:
        val = int.from_bytes(buf[i+1:i+n], "big")
    return val, i + n

i = 0
if der[i] == 0x30:
    i += 1
    _, i = _read_len(der, i)
elif der[i] != 0x02:
    raise ValueError(f"unexpected top-level tag 0x{der[i]:02x}")
v, i = _read_int(der, i)
assert v == 0, f"expected version=0, got {v}"
n, i = _read_int(der, i)
e, i = _read_int(der, i)
d, i = _read_int(der, i)

def rs256_sign(message: bytes, n: int, d: int) -> bytes:
    k = (n.bit_length() + 7) // 8
    digest_prefix = bytes.fromhex("3031300d060960864801650304020105000420")
    T = digest_prefix + hashlib.sha256(message).digest()
    pad_len = k - 3 - len(T)
    if pad_len < 8:
        raise ValueError("key too short for message")
    em = b"\x00\x01" + (b"\xff" * pad_len) + b"\x00" + T
    return pow(int.from_bytes(em, "big"), d, n).to_bytes(k, "big")

now = int(time.time())
header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
payload = b64url(json.dumps({"iat": now - 30, "exp": now + 600, "iss": app_id}, separators=(",", ":")).encode())
signing_input = f"{header}.{payload}".encode()
jwt = f"{header}.{payload}.{b64url(rs256_sign(signing_input, n, d))}"

req = urllib.request.Request(
    f"https://api.github.com/app/installations/{installation_id}/access_tokens",
    method="POST",
    headers={
        "Authorization": f"Bearer {jwt}",
        "Accept": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "moltis-gh-app",
    },
    data=b"",
)
try:
    with urllib.request.urlopen(req, timeout=15) as resp:
        body = json.loads(resp.read())
except urllib.error.HTTPError as exc:
    sys.stderr.write(f"gh-app: installation token mint failed: HTTP {exc.code} {exc.read().decode(errors='replace')}\n")
    sys.exit(2)

expires_at_epoch = int(datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00")).timestamp())
cache = pathlib.Path(cache_path)
cache.parent.mkdir(parents=True, exist_ok=True)
cache.write_text(json.dumps({
    "token": body["token"],
    "expires_at": expires_at_epoch,
    "permissions": body.get("permissions", {}),
    "repository_selection": body.get("repository_selection", ""),
}, indent=2))
cache.chmod(0o600)
print(body["token"], end="")
PY
)
    export GH_TOKEN="$token"
}

case "${1:-}" in
    --token)
        if [[ -t 1 ]]; then
            echo "gh-app: refusing to print token to a tty (pipe me)" >&2
            exit 2
        fi
        mint_and_export
        printf '%s' "$GH_TOKEN"
        ;;
    --revoke)
        if [[ -f "$CACHE_PATH" ]]; then
            rm -f "$CACHE_PATH"
            echo "gh-app: cached token cleared"
        else
            echo "gh-app: no cached token"
        fi
        ;;
    -h|--help)
        cat >&2 <<EOF
usage: gh-app <gh-args...>      # run 'gh' as the app (GH_TOKEN auto-set)
       gh-app git <git-args...> # run 'git' as the app
       gh-app --token           # print current token (must be piped)
       gh-app --revoke          # drop cached token
EOF
        exit 64
        ;;
    "")
        echo "gh-app: missing command (try --help)" >&2
        exit 64
        ;;
    *)
        mint_and_export
        if [[ "${1:-}" == "gh" || "${1:-}" == "git" ]]; then
            exec "$@"
        else
            exec gh "$@"
        fi
        ;;
esac
