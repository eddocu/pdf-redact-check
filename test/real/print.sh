#!/bin/sh
# Prints every page here to PDF with headless Chrome, the way a person makes these files in a browser or word
# processor. The PDFs are committed, so the tests do not need Chrome; rerun this only to change a page.
cd "$(dirname "$0")" || exit 1
CHROME=${CHROME:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
PROFILE=$(mktemp -d)
for f in *.html; do
  "$CHROME" --headless=new --disable-gpu --no-pdf-header-footer --user-data-dir="$PROFILE" \
    --print-to-pdf="${f%.html}.pdf" "file://$PWD/$f" 2>/dev/null
done
rm -rf "$PROFILE"
