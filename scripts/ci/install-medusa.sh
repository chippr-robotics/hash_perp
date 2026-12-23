#!/usr/bin/env bash
# Installs the pinned Medusa release and checks its digest. Expects MEDUSA_VERSION and MEDUSA_SHA256.
set -euo pipefail

: "${MEDUSA_VERSION:?set MEDUSA_VERSION}"
: "${MEDUSA_SHA256:?set MEDUSA_SHA256}"

curl -sSfL -o medusa.tgz "https://github.com/crytic/medusa/releases/download/v${MEDUSA_VERSION}/medusa-linux-x64.tar.gz"
echo "${MEDUSA_SHA256}  medusa.tgz" | sha256sum -c -
tar -xzf medusa.tgz medusa
sudo mv medusa /usr/local/bin/medusa
rm medusa.tgz
medusa --version
