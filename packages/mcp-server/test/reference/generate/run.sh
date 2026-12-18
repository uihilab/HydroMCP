#!/bin/sh
# Regenerate the B-type expected answers. From packages/mcp-server:
#   sh test/reference/generate/run.sh
# Builds the reference image and runs every generate/*.R against data/, writing expected/.
# Review the diff of expected/ before committing: a changed number is either a reference
# program's new version or a changed input, never a reason to edit the tests.
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
docker build -q -t hydromcp-reference "$here/generate" >/dev/null
# On Windows (Git Bash) Docker needs the host path in Windows form, and MSYS_NO_PATHCONV
# keeps Git Bash from rewriting the container path.
mount=$here
if command -v cygpath >/dev/null 2>&1; then mount=$(cygpath -w "$here"); fi
MSYS_NO_PATHCONV=1 docker run --rm -v "$mount:/ref" hydromcp-reference
