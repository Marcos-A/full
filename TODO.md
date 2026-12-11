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

## Improvements to consider

- [ ] Proposed next: in a CSV table, Cmd/Ctrl+Enter puts what's typed into every selected cell, as Excel's Ctrl+Enter does, instead of only the active one. It pairs with picking separate cells from v0.4.0: type a value, press Cmd/Ctrl+Enter, and every picked block gets it, as one undo step. Editing a cell starts in `beginEdit` and ends in `commitEdit` in [CsvGrid.tsx](src/ui/CsvGrid.tsx), and the selected blocks are `allRects`, or the main selection alone. Check that Cmd+Enter is free on the Mac and in browsers, and add the shortcut to [shortcuts.ts](src/ui/shortcuts.ts) and both READMEs.
- [ ] Open `.tsv` and `.tab` (tab-separated) and `.psv` (pipe-separated) files as tables. The parser already detects tab and pipe ([csv.ts](src/core/csv.ts)), but only `.csv` maps to a table in [fileTypes.ts](src/core/fileTypes.ts). Saving keeps the file's delimiter, and a new file of each type starts with its own.
- [ ] Consider: offer "Show as table" for a `.txt` file that looks tab-delimited, as Excel's "Text (Tab delimited)" saves as `.txt`. Needs a rule for when to offer it and a way to switch back.
- [ ] Sort a CSV table by a column, with a choice to leave the header row in place or sort it along with the rest.
- [ ] Colour `.jsonc`, `.geojson` and `.webmanifest` files as JSON: add them to the `json` line in [syntax.ts](src/doc/syntax.ts). Leave `.json5` out, as its comments and unquoted keys would colour oddly. The README lists languages rather than extensions, so it needs no change.
- [ ] Consider: title each Mac window after its file in front, as every window is called "full" in the Window menu now.
- [ ] Consider: a more vibrant syntax highlighting theme, in the vein of Sublime Text's. The app is mostly for reading and analysing the contents of code files, not for coding for long hours, so stronger colours suit it better than a muted theme. The highlighting is set up in [SourcePane.ts](src/doc/SourcePane.ts).

## Not desktop

- [ ] Consider: add more tests to the `@cross` set. The whole suite passes on WebKit in 2.6 minutes, while the regular run covers only about 42 of its 151 tests. Running it all would catch WebKit regressions before they reach the Mac app.
