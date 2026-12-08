#!/usr/bin/env bash
set -e
cd "$(git rev-parse --show-toplevel)"
printf '#!/usr/bin/env bash\nexec ./scripts/check-secrets.sh\n' > .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit scripts/check-secrets.sh
echo "pre-commit secret check installed"