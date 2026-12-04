# The fake redaction study

How often do public US federal court filings still hold text under their black boxes?

```sh
node study/run.mjs            # draw the sample, download what is not cached, check every filing → study/results.json
node study/charts.mjs         # results.json → study/charts/*.svg
node study/inspect.mjs        # crops around every finding, for checking by eye (study/private/crops/)
node study/inspect.mjs --boxes  # contact sheets of every box candidate, for the review in study/review.json
```

`inspect.mjs` renders pages, so it needs a canvas the tool itself does not: `npm i --no-save @napi-rs/canvas`.

A rerun on the same machine makes no network requests and writes a byte-identical `results.json`: every
listing and PDF is cached by URL in `study/cache/`, and the sample is drawn from a fixed seed.

## Result (seed 20261204, 1,000 filings)

- 996 filings checked (3 were not PDFs, 1 unreadable), 9,512 pages.
- **No filing had text left under a black box** or any other cover: 0 of 996 (95% CI 0–0.38%).
- **1 filing had a black-box redaction**, and it was done right. The box rule flagged 14 filings; looking at
  each page, 12 were a printed bankruptcy form's heading tabs and 1 a logo.
- Read this as: in ordinary federal filings, black-box redactions are rare, so a random sample says little
  about how often they fail. That needs a sample of filings that were redacted (see Limits).

## Method

- **Source**: the RECAP archive, Free Law Project's public copy of PACER filings
  (bucket `com-courtlistener-storage`). The filings are public court records.
- **Frame**: the federal district, bankruptcy and appellate courts present in the archive.
- **Sample**: for each draw, a court chosen uniformly, a random position among that court's case numbers, the
  first case after it, and one random PDF among that case's first 100 listed files. One filing per case;
  duplicate copies and files over 40 MB are skipped. Seed `20261204`, 1,000 filings.
- **Check**: `pdf-redact-check` on the first 150 pages of each filing. A filing "leaks" when at least one
  finding of a redaction kind hides 4 or more characters. `results.json` spells out every definition.
- **Boxes**: a rule finds box candidates (opaque, dark, word- or line-shaped, really painted, free-standing),
  and a person looks at every candidate on the rendered page. The verdicts are in `study/review.json`, keyed
  by sample position; `results.json` reports both the rule's count and the reviewed one.
- **Checking the checker**: every finding was looked at the same way (`inspect.mjs`). An earlier version of
  the tool flagged 10 filings here; all 10 were a scan's OCR layer over bold type, handwriting, a barcode,
  punched holes, a margin rule or a dark photo, and the tool now holds pictures to a solid-dark test (the clean
  fixtures cover bold type, a barcode and a dark photo). One more, found later: a court seal drawn faintly (19%
  opacity) through a transparency group, whose inner content said "fully opaque"; groups now carry their
  opacity and soft mask to what they contain (clean fixtures for both).
- **Politeness**: one request a second, an honest user agent, robots.txt honoured, every response cached so
  nothing is fetched twice. The full run made 2,106 requests.

## What is kept and what is not

- `study/results.json`, `study/review.json` and `study/charts/` hold counts, rates and sample positions only.
  They are safe to publish.
- The hidden text is never written, printed or kept. The script reduces each finding's text to how many of its
  characters are digits and letters, in memory, and drops it.
- `study/private/` (gitignored) holds the sample manifest and per-filing results. A list of filings that
  still leak is itself a disclosure: it goes to the people who can fix them (Free Law Project, the courts),
  not into a repository.
- `study/inspect.mjs` renders what a reader sees around each finding or box. It renders pixels and never
  extracts text; its output stays in `study/private/`.

## Limits

- Uniform over courts, not over filings: small courts weigh as much as big ones.
- The archive holds what RECAP users bought or uploaded, which leans toward cases someone found interesting.
- Positions are drawn over case numbers as text, so the sample leans toward older cases (see
  `byCreationYear`).
- The tool checks what is drawn on the page; it does not read text inside images or earlier revisions of a file.
- With 1 redacted filing in 1,000, the leak rate *among redacted filings* is unmeasured. Measuring it needs a
  sample drawn from filings described as redacted, which needs CourtListener's search API (a free account
  and token); the archive's bucket holds no descriptions.
