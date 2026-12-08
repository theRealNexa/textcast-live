#!/usr/bin/env bash
# Blocks commits containing private keys or key files. Install: ./scripts/install-hooks.sh
bad=0
for f in $(git diff --cached --name-only --diff-filter=ACM); do
  [ "$f" = "scripts/check-secrets.sh" ] && continue
  case "$f" in
    .env|*/.env|firebase-key.json|*service-account*.json|*-adminsdk-*.json) echo "✖ blocked file: $f"; bad=1;;
  esac
  if git show ":$f" 2>/dev/null | grep -qE -- '-----BEGIN (RSA |EC )?PRIVATE KEY-----|"private_key_id"|sb_secret_[A-Za-z0-9_-]{10,}'; then
    echo "✖ private key material in: $f"; bad=1
  fi
done
[ $bad -eq 1 ] && { echo "Commit aborted. Move secrets to environment variables."; exit 1; }
exit 0