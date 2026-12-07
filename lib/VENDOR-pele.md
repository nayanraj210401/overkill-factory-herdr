# lib/pele.js

Vendored, unmodified: `dist/pele.js` of the npm package `pele` 1.13.0 (MIT, github.com/obsidianmd/pele),
fetched with `npm pack pele@1.13.0`. Its licence is `lib/PELE-LICENSE`.

Used by `lib/mermaidview.js` to draw ```mermaid blocks in the chat and the file viewer. Only `render()`
is called: it is synchronous, returns `{ svg, width, height }`, and needs no DOM.

Read before vendoring: no runtime dependencies, no install scripts, and in the bundle no `eval`,
`new Function`, `fetch`, `XMLHttpRequest`, `require`, dynamic `import()` or process/fs use. `document` and
`window` appear only in `mount()` and its text measurer, behind a fallback that `render()` does not need.

To update: `npm pack pele@<version>`, replace `lib/pele.js` and `lib/PELE-LICENSE`, change this note, run the tests.
`scripts/sync.sh` copies `pele.js` only to factory-chat, factory-ticket and factory-viewers.
