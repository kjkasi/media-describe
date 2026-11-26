# Issue tracker: Local Markdown

Issues and specs live in `.scratch/`.

## Conventions

- One feature per directory: `.scratch/<feature-slug>/`.
- The spec is `.scratch/<feature-slug>/spec.md`.
- Implementation issues are individual files at
  `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`.
- Record triage state in a `Status:` line near the top of each issue.
  See `triage-labels.md` for the role strings.
- Append comments under a `## Comments` heading.

## Publishing and fetching

When publishing, create a file under `.scratch/<feature-slug>/`, creating
the directory if needed. To fetch a ticket, read the referenced file.

## Wayfinding operations

- Map: `.scratch/<effort>/map.md`, containing notes, decisions and fog.
- Child tickets: `.scratch/<effort>/issues/NN-<slug>.md`, numbered from
  `01`, with the question in the body. Record a `Type:` of `research`,
  `prototype`, `grilling` or `task`, and a `Status:` of `claimed` or
  `resolved`.
- Blocking: list dependencies in a `Blocked by: NN, NN` line near the top.
  A ticket is unblocked when every listed ticket is resolved.
- Frontier: scan for open, unblocked, unclaimed tickets; first by number wins.
- Claim: set `Status: claimed` and save before working.
- Resolve: append the answer under `## Answer`, set `Status: resolved`,
  and append a context pointer to the map's Decisions-so-far.
