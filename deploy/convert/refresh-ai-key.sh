#!/usr/bin/env bash
# Install or rotate one named AI provider key on the VM.
# Run on the deployment operator's machine with authenticated gcloud and SSH:
#   deploy/convert/refresh-ai-key.sh NAME [--secret SECRET_ID] [ssh options] user@host
# NAME is what admins pick under Settings > AI provider: lowercase letters,
# digits and dashes, at most 32 characters. The key is read from Secret
# Manager (default secret ID snapotter-ai-key-NAME in project convertxx),
# written to /opt/snapotter/secrets/ai_keys/NAME and the app is recreated.
# Pass --remove instead of --secret to delete the key from the VM.
set -euo pipefail
umask 077

valid_name() { [[ $1 =~ ^[a-z0-9][a-z0-9-]{0,31}$ ]]; }

if [[ ${1:-} == --apply || ${1:-} == --apply-remove ]]; then
  mode=$1
  name=${2:-}
  valid_name "$name" || { echo "Invalid key name." >&2; exit 2; }
  cd /opt/snapotter
  install -d -m 0700 -o root -g root secrets/ai_keys
  if [[ $mode == --apply-remove ]]; then
    rm -f -- "secrets/ai_keys/$name"
  else
    incoming=$(mktemp secrets/ai_keys/.incoming.XXXXXXXX)
    trap '[[ ! -e "$incoming" ]] || unlink "$incoming"' EXIT
    cat > "$incoming"
    [[ -s "$incoming" ]] || { echo "Received an empty secret." >&2; exit 1; }
    mv -- "$incoming" "secrets/ai_keys/$name"
  fi
  docker compose up -d --no-deps --pull never --force-recreate --wait snapotter
  exit
fi

name=${1:-}
valid_name "$name" || {
  echo "Usage: $0 NAME [--secret SECRET_ID | --remove] [ssh options] user@SnapOtter-host" >&2
  exit 2
}
shift
secret="snapotter-ai-key-$name"
remove=false
if [[ ${1:-} == --secret ]]; then
  secret=${2:?--secret needs a secret ID}
  shift 2
elif [[ ${1:-} == --remove ]]; then
  remove=true
  shift
fi
[[ $# -ge 1 ]] || { echo "Missing the SSH destination." >&2; exit 2; }

if $remove; then
  ssh -o BatchMode=yes "$@" sudo -n /opt/snapotter/refresh-ai-key.sh --apply-remove "$name" < /dev/null
  exit
fi

# Finish the Secret Manager read before touching the mounted keys.
keyfile=$(mktemp)
trap 'unlink "$keyfile"' EXIT
gcloud secrets versions access latest --secret="$secret" \
  --project=convertxx --out-file="$keyfile" --quiet
[[ -s "$keyfile" ]] || { echo "The secret version is empty." >&2; exit 1; }

ssh -o BatchMode=yes "$@" sudo -n /opt/snapotter/refresh-ai-key.sh --apply "$name" < "$keyfile"
