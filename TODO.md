# TODO

Concrete next steps. The [roadmap](ROADMAP.md) has the goals, order and reasons. This file only details the current milestone, so tasks for each milestone get added when the one before is nearly done. Delete tasks once they're done and their result is recorded.

## Where things stand

Last updated 26 November 2026.

- **Done:** M1 is live on the website. The M0 spike is finished, and the [audit](docs/desktop/repository-audit.md#m0-spike-results) has its results. M2, the committed shell, is on `main`, with its [results](docs/desktop/repository-audit.md#m2-shell-results) in the audit too. M3, open, is finished, with its [results](docs/desktop/repository-audit.md#m3-open-results) there as well. M4, save, is finished, with its [results](docs/desktop/repository-audit.md#m4-save-results) there too. M5, close, quit and recovery, is finished, with its [results](docs/desktop/repository-audit.md#m5-close-results) there as well. M6, Finder and packaging, is finished, with its [results](docs/desktop/repository-audit.md#m6-finder-and-packaging-results) there too.
- **Released:** [v0.4.0](https://github.com/Marcos-A/full/releases/tag/v0.4.0) on 26 November 2026, where Cmd/Ctrl+click and drag pick separate cells in a CSV table, as in Excel. Its notes are in [docs/releases](docs/releases/v0.4.0.md), and its Mac check passed on the M4 (`95d1ed3`). [v0.3.1](https://github.com/Marcos-A/full/releases/tag/v0.3.1) came out the same day, where a value pasted into a selection fills every selected cell. [v0.3.0](https://github.com/Marcos-A/full/releases/tag/v0.3.0) came out on 25 November 2026, with find and replace everywhere, multiple windows that come back where they were, smaller windows, Files Left Open, Open Recent, the split editor and the line numbers key. Its notes are in [docs/releases](docs/releases/v0.3.0.md). Its Mac checks passed on the M4 and a MacBook Air: [multiple windows](docs/desktop/repository-audit.md#multiple-windows-results), window positions (`b9bccb9`), and find and replace (`03a2edd`). [v0.2.0](https://github.com/Marcos-A/full/releases/tag/v0.2.0) came out on 14 November 2026 and [v0.1.0](https://github.com/Marcos-A/full/releases/tag/v0.1.0), the first public download, on 11 November 2026. All are ad hoc signed and published as immutable releases with a build attestation. The website shows the version too.
- **Next:** nothing planned for the Mac app. Signing and notarization, the rest of M7, stay postponed.
- **Open With for `.py`:** since the `macos-15` runner image of 18 November, where Python's IDLE claims `.py` by extension, full claims it by extension too (`425daf5`), or macOS stops offering it there.
- **Mac test builds** are published as pre-releases named `mac-<commit>`. The specs of the v0.2.0 features and the decisions taken while building them are in git history (TODO.md at `0643699`).

If you're picking this up in a new chat:

1. Read this file, then the [roadmap](ROADMAP.md). The [audit](docs/desktop/repository-audit.md) overrides the [report](docs/desktop/implementation-report.md) where they disagree.
2. Other sessions may be editing `/srv/apps/full` at the same time. Run `git status` first and leave changes you didn't make alone. For anything larger than a small edit, work in a sibling `git worktree` and rebase onto `origin/main` before merging.

## Decisions

None is waiting. Joining the Apple Developer Program is still postponed: see the [roadmap](ROADMAP.md#decisions).

## M7 Signing (postponed)

For when Gatekeeper warnings are no longer acceptable.

- [ ] Decide on the Apple Developer Program, then add a Developer ID certificate and the notarization credentials to GitHub's secrets.
- [ ] Sign with Developer ID and the hardened runtime, notarize, and staple the DMG in CI.
- [ ] Install the downloaded DMG on a separate Mac and check that Gatekeeper opens it with no warning.
- [ ] Remove the README's quarantine step once that holds.

## Still to check from v0.2.0

The Mac checks passed on the M4 with build `aec2d8d`.

- [ ] Open XLSX exports, including comma decimals in a quoted comma-separated file and grouped thousands, in Numbers and LibreOffice, with no repair prompt. Excel for Mac, Google Sheets and printing to PDF in Chrome, Firefox and Safari passed.
- [ ] Consider: reopened files on the Mac ask for the restored-file confirmation on their first save, as restored files always have. With quitting no longer asking, that may be met more often.

## PDF in the Mac app, later

- In WKWebView, `window.print()` does nothing. Tauri 2 has `WebviewWindow::print()` (wry 0.57 runs an `NSPrintOperation` on macOS). Add a `print_page` command in [main.rs](src-tauri/src/main.rs) that calls it on the window that asked, and a "Print…" item with Cmd+P in the File section of [menu_table.rs](src-tauri/src/menu_table.rs).
- Check on the M4: that it uses the `@media print` styles; whether `beforeprint` and `afterprint` fire (if not, build `#print-root` before calling `print_page` and remove it when the call resolves, after finding out whether it resolves when the dialog opens or when it closes); that the PDF button's "Save as PDF" suggests the right name; and light and dark.
- Once that passes, set `canPrint` to true in `desktopHost`, add `export-pdf` to both menu lists, and record the results in the [audit](docs/desktop/repository-audit.md).

## Still to check on the Mac, from branch `table-improvements`

Cmd/Ctrl+Enter filling the selection, `.tsv`, `.tab` and `.psv` tables, "Show as table" for tab-delimited `.txt` files, sorting by a column, `.jsonc`, `.geojson` and `.webmanifest` in colour, window titles, and (from branch `table-convert`) exporting and saving tables as CSV, TSV or PSV, and `.psv` and `.tab` declared as text. The web side passes the unit and end-to-end tests; these need the M4 with a `mac-<commit>` build.

- [ ] Cmd+Enter in a cell being edited fills every selected cell on the US and Spanish keyboards, and no menu item takes it.
- [ ] Finder offers full under Open With for `.tsv`, `.tab` and `.psv` files without making it their default (CI's `mac-check-file-types.swift` covers the offer), and they open as tables with tabs or pipes.
- [ ] A new CSV file saved through the save panel as `x.tsv` is written with tabs. An existing `.csv` saved through the save panel as `.tsv` or `.psv` is rewritten with tabs or pipes, and a `.tsv` saved as `.csv` gets commas; the notice says so.
- [ ] File › Export is a submenu holding HTML, Excel, CSV, TSV and PSV, with only the formats that apply to the file in front enabled. CSV (Commas), TSV (Tabs) and PSV (Pipes) write a copy through the save panel with the right name and delimiter, leave the open file as it was, and the item for the table's own delimiter is disabled. In Catalan too.
- [ ] Table › Sort by Column, A to Z and Z to A are enabled in a table, disabled elsewhere, and in Catalan too.
- [ ] With full in Applications, pressing the space bar on a `.psv` and a `.tab` file in Finder previews their text, as with a `.tsv`. macOS caches file types, so if nothing shows, log out and back in first.
- [ ] Each window's title bar and the Window menu show the name of the file in front, follow tab switches, renames by Save As, and show "full" with no file open.

## Improvements to consider

- [ ] Consider: a more vibrant syntax highlighting theme, in the vein of Sublime Text's. The app is mostly for reading and analysing the contents of code files, not for coding for long hours, so stronger colours suit it better than a muted theme. The highlighting is set up in [SourcePane.ts](src/doc/SourcePane.ts).

## Not desktop

- [ ] Consider: add more tests to the `@cross` set. The whole suite passes on WebKit in 2.6 minutes, while the regular run covers only about 42 of its 151 tests. Running it all would catch WebKit regressions before they reach the Mac app.
