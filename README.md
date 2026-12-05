# pdf-redact-check

Find text that is still in a PDF under black boxes.

Drawing a black rectangle over a name in a PDF hides it from the eye, not from the file. The words are
still there: select them, copy, paste, and they come back. Court filings, government releases and
corporate reports have leaked this way for twenty years. `pdf-redact-check` finds those spots before a
file goes out.

```console
$ npx github:eddocu/pdf-redact-check filing.pdf
filing.pdf: HIDDEN TEXT: 2 findings, 41 characters
  p.3    box-over-text                    29 chars  text drawn under a dark box; black box at x 140-257, y 498-510
  p.7    unapplied-redaction              12 chars  text under a redaction mark that was never applied; redaction mark at x 72-151, y 300-312
$ echo $?
1
```

It runs on your machine, reads the file and nothing else, and never prints the hidden text unless you ask
(`--show-text`), so it is safe to run in CI with public logs.

## What it finds

| Kind | What happened |
|---|---|
| `box-over-text` | A dark rectangle or shape was drawn over the text |
| `image-over-text` | A dark picture or stencil mask was pasted over the text |
| `annotation-over-text` | A dark annotation (rectangle tool, pen stroke, stamp) sits over the text |
| `unapplied-redaction` | A redaction mark was placed but never applied, so the text under it was never removed |
| `text-matches-dark-background` | Black text on a black box: a black highlight in a word processor |
| `invisible-text-on-dark` | A scan was blacked out in the picture, but the invisible OCR text layer still holds the words |
| `light-box-over-text` | Text under a white or light box (only with `--any-color`; white boxes are common in normal layouts) |

It replays each page's drawing in order, the way a viewer paints it, and checks whether every character
ends up covered by something opaque and dark drawn after it. It follows transforms, clipping, form
objects, annotations' appearances, transparency, blend modes and layers that are switched off, so a 30%
grey highlight, a black frame around a word, a box on a hidden layer or a box clipped elsewhere do not
count. Pictures are held to a stricter test: a picture hides a character only where it is solid, even
dark over the character's whole cell, so OCR text over bold scanned type, a barcode or a dark photo does not
count. Each finding gives the page, the kind, how many characters are hidden and where.

## Install

With Homebrew (macOS and Linux; it brings Node along):

```sh
brew install yeargun/tap/pdf-redact-check
pdf-redact-check --help
```

Or without installing, with Node 22.13 or later: `npx github:eddocu/pdf-redact-check --help` (it is not on the npm
registry yet, so `npx` runs it straight from this repository).

## Use

The examples use `npx`; with Homebrew, type `pdf-redact-check` in place of `npx github:eddocu/pdf-redact-check`.

```sh
npx github:eddocu/pdf-redact-check file.pdf other.pdf          # files
npx github:eddocu/pdf-redact-check exports/                    # every .pdf under a folder
cat file.pdf | npx github:eddocu/pdf-redact-check -            # stdin
npx github:eddocu/pdf-redact-check --json exports/ > report.json
```

Options:

```
--json             Print one JSON report on stdout
--show-text        Include the hidden text in the output (off by default)
--min-chars <n>    Ignore findings that hide fewer than n characters (default 4; 1 shows every stray character)
--any-color        Also report text under light (e.g. white) boxes
--password <pw>    Password for encrypted PDFs
--max-pages <n>    Check at most n pages per file
-q, --quiet        Print only files with findings or errors
```

Exit codes:

| Code | Meaning |
|---|---|
| 0 | No hidden text found |
| 1 | Hidden text found in at least one file |
| 2 | No hidden text found, but a file could not be checked (or bad usage) |

### In CI

Fail a build or a release job when a PDF about to be published still has text under a box:

```yaml
# .github/workflows/redactions.yml
on: [pull_request]
jobs:
  redactions:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npx -y github:eddocu/pdf-redact-check --quiet public/
```

### As a library

`npm install github:eddocu/pdf-redact-check`, then:

```js
import { checkPdf } from "pdf-redact-check";

const { findings, stats } = await checkPdf("filing.pdf"); // a path, Buffer or Uint8Array
for (const f of findings) console.log(f.page, f.kind, f.chars, f.bbox);
```

`pdf-redact-check/detect` is the detector alone, with no Node imports. It works on any pdf.js page proxy
(pdf.js 4 to 6), so it also runs in a browser.

### JSON

```json
{
  "tool": "pdf-redact-check",
  "version": "0.1.0",
  "files": [
    {
      "file": "filing.pdf", "ok": true, "pages": 12, "pagesChecked": 12, "error": null,
      "findings": [
        {
          "page": 3, "kind": "box-over-text", "chars": 29,
          "bbox": [140, 497.6, 256.8, 509.6],
          "cover": { "type": "fill", "color": "#000000", "annotation": null }
        }
      ]
    }
  ],
  "summary": { "files": 1, "filesWithFindings": 1, "findings": 1, "hiddenChars": 29, "errors": 0 }
}
```

`bbox` is in PDF points from the page's bottom left. `text` appears on each finding only with
`--show-text`.

## What it does not catch

- Words inside pictures. A scan with a black bar painted into the image is fine; a scan whose bar is a
  separate box over readable pixels is not checked, because the tool does not read pixels as text.
- Earlier versions of the file. A PDF saved with incremental updates can still carry the page as it was
  before the box was added. Check with your editor's "sanitize" or "remove hidden information" step.
- Metadata, bookmarks, form fields, attachments and comments' text.
- Text that only looks redacted: characters replaced with `X` or `█` are real redactions, and the
  original is gone.

- Hidden text shorter than 4 characters, by default. On ordinary scans a lone dot or letter at a dark edge
  is common, while redacted names, words and numbers are longer; `--min-chars 1` reports everything.

A box that is drawn over text on purpose (a dark design element over a background word) will be reported.

## Fixing a leak

Use a real redaction tool: one that removes the text, images and vector content under the mark and then
flattens it. Then run `pdf-redact-check` again on the saved file. If you only have a drawing tool,
printing to an image-only PDF also removes the text, at the cost of losing selectable text everywhere.

[Eddocu](https://eddocu.com) also has a free in-browser checker at
[eddocu.com/tools/check-pdf-redaction](https://eddocu.com/tools/check-pdf-redaction) built on the same
detector, for people who would rather not open a terminal.

## Develop

```sh
npm install
npm test             # the detector and the CLI against hand-made and real-software fixtures
npm run fixtures     # write the hand-made fixtures to test/fixtures/ to open them in a viewer
```

The hand-made fixtures are written by `test/pdf-writer.js` as plain PDF, so you can read exactly what each
one contains in a text editor. `test/real/` holds PDFs made the way people make them: pages printed to PDF by
Chrome (`test/real/print.sh`, from the HTML next to them) and one encrypted by macOS.

## Credits

- PDF parsing by [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0).
- The Free Law Project's [x-ray](https://github.com/freelawproject/x-ray) pioneered finding bad redactions
  in court filings at scale and inspired this tool.

Made by [Eddocu](https://eddocu.com), a document editor for PDFs and office files. MIT licensed.
