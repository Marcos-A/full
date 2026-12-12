import { looksTabDelimited, parseCsv } from '../core/csv';
import { CsvModel } from '../core/csvModel';
import { ParsedCsv, parseCsvFile } from '../core/csvParse';
import { decodeAs, detectAndDecode, EncodingName } from '../core/encoding';
import { delimiterForName, isHtmlName, kindFromName, type DocKind } from '../core/fileTypes';
import { detectLineEndings, eolString, fromEditorText, LineEnding, PureEnding, toEditorText } from '../core/lineEndings';
import { joinRenderedMarkdown, splitFrontMatter } from '../core/markdownParts';
import { SYNTAX_WAIT_MS } from '../config';
import { FileBinding, Revision, storedBinding } from '../platform/host';
import type { DocumentRecord } from '../recovery/store';
import { EditorSelection } from '@codemirror/state';
import type { LineRange } from '../core/gridLines';
import type { TabView } from '../recovery/lastSession';
import { FormatAction, formatSource } from './markdownFormat';
import { RenderedPane } from './RenderedPane';
import { SourcePane } from './SourcePane';
import { loadedGrammar, loadGrammar, waitForGrammar } from './syntax';

export type MarkdownView = 'split' | 'source' | 'rendered';

export interface OpenDocInit {
  id: string;
  name: string;
  kind: DocKind;
  binding?: FileBinding;
  originalBytes: ArrayBuffer;
  encoding: EncodingName;
  hasBom: boolean;
  lossy: boolean;
  fileSize: number;
  fileLastModified: number;
  lastSavedText: string;
  currentText: string;
  delimiter?: string;
}

const LARGE_TABLE_ROWS = 20_000;

/** One open file: what it holds, how it maps to bytes on disk, and its editor panes. */
export class OpenDoc {
  readonly id: string;
  kind: DocKind;
  name: string;
  binding?: FileBinding;
  originalBytes: ArrayBuffer;
  encoding: EncodingName;
  hasBom: boolean;
  lossy: boolean;
  lineEnding: LineEnding = 'lf';
  dominant: PureEnding = 'lf';
  fileSize: number;
  fileLastModified: number;
  lastSavedText: string;
  private savedEditorText: string;
  dirty = false;
  /** The file has gone from disk, so this is the only copy. Separate from `dirty`, which is about the text. */
  fileMissing = false;

  source: SourcePane | null = null;
  rendered: RenderedPane | null = null;
  frontMatter = '';
  viewMode: MarkdownView = 'split';
  remoteImages = false;
  renderedAccepted = false;
  splitRatio = 0.5;
  wrap = true;
  /** Two editors of the same text side by side, where the file is shown as text. */
  splitEditor = false;
  /** How the grid was left in the last session, for the grid to take up once when it appears. */
  restoredGrid: Pick<TabView, 'cell' | 'gridScroll'> | null = null;
  /** The rendered side's scroll in the last session, put back once it has loaded. */
  restoredRenderedScroll: number | null = null;
  /** The view as last seen on screen, for a tab that's in the background now. */
  private lastView: TabView = {};
  /** In side by side view, formatting applies to the side that last had the focus. */
  private lastSide: 'source' | 'rendered' = 'source';
  /** An HTML file's preview, while it's on screen: told about edits, and reads the text itself when it updates. */
  previewListener: (() => void) | null = null;
  /** The rendered side needs loading once it's visible again. */
  private renderStale = false;
  private syntaxRequest = 0;

  csv: CsvModel | null = null;
  /** A .txt that opened looking tab-delimited, as Excel's "Text (Tab delimited)" saves, so it can be shown as a table. */
  tableCandidate = false;
  csvMode: 'grid' | 'raw' = 'grid';
  csvErrorLine: number | null = null;
  headerRow = true;
  /** The file-form text when raw view was entered, to tell whether raw view changed anything. */
  private rawEntryText = '';
  private rawEntryEditorText = '';
  private rawParseTimer: number | undefined;
  private dirtyTimer: number | undefined;
  gridApi: GridApi | null = null;
  /** The table's find bar, while it's open: whether the last request was to replace, and a count that tells requests apart. */
  gridFind: { replace: boolean; request: number } | null = null;
  /** What the find bar has found, for the grid to highlight. */
  gridMatches: GridMatches | null = null;

  closed = false;
  persistChain: Promise<void> = Promise.resolve();
  /** Anything that needs saving to the recovery store changed. */
  onContentChange: () => void = () => undefined;
  /** Anything shown in the interface changed. */
  onUiChange: () => void = () => undefined;
  canEditRendered: (doc: OpenDoc) => boolean = () => false;
  requestRenderedEdit: (doc: OpenDoc) => void = () => undefined;

  private constructor(init: OpenDocInit) {
    this.id = init.id;
    this.kind = init.kind;
    this.name = init.name;
    this.binding = init.binding;
    this.originalBytes = init.originalBytes;
    this.encoding = init.encoding;
    this.hasBom = init.hasBom;
    this.lossy = init.lossy;
    this.fileSize = init.fileSize;
    this.fileLastModified = init.fileLastModified;
    this.lastSavedText = init.lastSavedText;
    this.savedEditorText = toEditorText(init.lastSavedText);
    this.refreshLineEndings();
    // HTML is code, and mostly opened to edit, so its preview waits until it's asked for.
    if (this.isHtml) this.viewMode = 'source';
  }

  static async create(init: OpenDocInit): Promise<OpenDoc> {
    const doc = new OpenDoc(init);
    if (init.kind === 'csv') await doc.loadCsv(init.currentText, init.delimiter ?? delimiterForName(init.name) ?? undefined);
    else {
      if (init.kind === 'text') await waitForGrammar(init.name, SYNTAX_WAIT_MS);
      doc.createSourcePane(init.currentText);
      doc.tableCandidate = kindFromName(init.name) === 'text' && looksTabDelimited(init.currentText);
    }
    doc.dirty = doc.currentText() !== doc.lastSavedText;
    return doc;
  }

  /** Markdown, and HTML files, which have a read-only preview: both have the split, source and rendered views. */
  get previewable(): boolean {
    return this.kind === 'markdown' || this.isHtml;
  }

  get isHtml(): boolean {
    return this.kind === 'text' && isHtmlName(this.name);
  }

  /** Created in the app and never saved anywhere yet. */
  get isNew(): boolean {
    return !this.binding && this.fileLastModified === 0;
  }

  private refreshLineEndings(): void {
    const info = detectLineEndings(this.lastSavedText);
    this.lineEnding = info.ending;
    this.dominant = info.dominant;
  }

  private createSourcePane(text: string): void {
    const editorText = toEditorText(text);
    this.source?.destroy();
    this.source = new SourcePane({
      text: editorText,
      markdown: this.kind === 'markdown',
      syntax: this.kind === 'text' ? loadedGrammar(this.name) : null,
      wrap: this.kind !== 'csv' && this.wrap,
      onChange: (fromRendered) => this.sourceChanged(fromRendered),
      onFocus: () => {
        this.lastSide = 'source';
        this.rendered?.flushEdit();
      },
    });
    if (this.kind === 'markdown') this.frontMatter = splitFrontMatter(editorText).frontMatter;
    this.refreshSyntax();
  }

  /** Colours follow the file's name. A grammar that arrives after the name has changed is ignored. */
  private refreshSyntax(): void {
    const request = ++this.syntaxRequest;
    if (!this.source) return;
    const loaded = this.kind === 'text' ? loadedGrammar(this.name) : null;
    this.source.setSyntax(loaded);
    if (loaded || this.kind !== 'text') return;
    void loadGrammar(this.name).then((language) => {
      if (request === this.syntaxRequest && this.kind === 'text' && !this.closed) this.source?.setSyntax(language);
    });
  }

  private async loadCsv(text: string, delimiter?: string): Promise<void> {
    this.applyCsv(await parseCsvFile(text, delimiter), text);
  }

  private applyCsv(parsed: ParsedCsv, text: string): void {
    const widths = this.csv?.columnWidths;
    this.csv = new CsvModel(parsed.rows, parsed.delimiter, eolString(this.dominant));
    if (widths) this.csv.setColumnWidths(widths);
    if (parsed.error) {
      this.csvErrorLine = parsed.error.line;
      this.enterRaw(text);
    } else {
      this.csvErrorLine = null;
      this.csvMode = 'grid';
    }
  }

  private enterRaw(text: string): void {
    this.rawEntryText = text;
    this.rawEntryEditorText = toEditorText(text);
    this.csvMode = 'raw';
    this.createSourcePane(text);
  }

  /** The file form of the current content: what an edited save encodes. */
  currentText(): string {
    if (this.kind === 'csv' && this.csvMode === 'grid') return this.csv!.text();
    const text = this.source!.text();
    if (this.kind === 'csv') {
      return text === this.rawEntryEditorText ? this.rawEntryText : fromEditorText(text, this.dominant);
    }
    return text === this.savedEditorText ? this.lastSavedText : fromEditorText(text, this.dominant);
  }

  private sourceChanged(fromRendered: boolean): void {
    if (this.kind === 'markdown') {
      const text = this.source!.text();
      const frontMatter = splitFrontMatter(text).frontMatter;
      const frontChanged = frontMatter !== this.frontMatter;
      this.frontMatter = frontMatter;
      if (frontChanged) this.onUiChange();
      if (!fromRendered) this.scheduleRender();
    }
    if (this.kind === 'csv') this.scheduleRawParse();
    this.previewListener?.();
    this.contentChanged();
  }

  /** Comparing a large table's text on every edit would be wasteful, so that check is deferred. */
  private contentChanged(): void {
    const large = this.kind === 'csv' && this.csvMode === 'grid' && this.csv!.rows.length > LARGE_TABLE_ROWS;
    if (large) {
      this.setDirty(true);
      window.clearTimeout(this.dirtyTimer);
      this.dirtyTimer = window.setTimeout(() => this.setDirty(this.currentText() !== this.lastSavedText), 150);
    } else {
      this.setDirty(this.currentText() !== this.lastSavedText);
    }
    this.onContentChange();
  }

  private setDirty(dirty: boolean): void {
    if (dirty === this.dirty) return;
    this.dirty = dirty;
    this.onUiChange();
  }

  isDirty(): boolean {
    return this.currentText() !== this.lastSavedText;
  }

  /** Whether closing this would lose something. */
  needsSaving(): boolean {
    return this.fileMissing || this.isDirty();
  }

  setFileMissing(missing: boolean): void {
    if (missing === this.fileMissing) return;
    this.fileMissing = missing;
    this.onUiChange();
    this.onContentChange();
  }

  // ---- Markdown: the source is the single source of truth ----

  markdownBody(): string {
    return splitFrontMatter(this.source!.text()).body;
  }

  /** The side the user is working in has focus now, so formatting knows where to apply. */
  renderedFocused(): void {
    this.lastSide = 'rendered';
  }

  /** Bold, lists and the rest, on whichever side the user is working in. */
  format(action: FormatAction, askLink: () => Promise<string | null>): void {
    if (this.kind !== 'markdown') return;
    const side = this.viewMode === 'split' ? this.lastSide : this.viewMode;
    if (side === 'rendered' && this.rendered) this.rendered.format(action, askLink);
    else if (this.source) formatSource(this.source.activeView, action);
  }

  attachRendered(pane: RenderedPane): void {
    this.rendered = pane;
    void pane.ready.then(() => {
      if (this.rendered !== pane) return;
      pane.load(this.markdownBody());
      const fraction = this.restoredRenderedScroll;
      if (fraction === null) return;
      this.restoredRenderedScroll = null;
      // Best effort: a big file is still loading section by section, so this waits a moment.
      window.setTimeout(() => {
        const scroller = pane.dom?.closest<HTMLElement>('.rendered-scroll');
        if (scroller) scroller.scrollTop = fraction * (scroller.scrollHeight - scroller.clientHeight);
      }, 100);
    });
  }

  detachRendered(pane: RenderedPane): void {
    pane.destroy();
    if (this.rendered === pane) this.rendered = null;
  }

  private scheduleRender(): void {
    if (this.viewMode === 'source') {
      this.renderStale = true;
      return;
    }
    this.rendered?.scheduleLoad(this.markdownBody());
  }

  applyRenderedMarkdown(markdown: string): void {
    const source = this.source!;
    source.applyText(joinRenderedMarkdown(source.text(), markdown), { fromRendered: true });
  }

  /** Bring both sides up to date, so that what's saved includes everything typed so far. */
  flushEditors(): void {
    this.rendered?.flushEdit();
    if (this.dirtyTimer !== undefined) {
      window.clearTimeout(this.dirtyTimer);
      this.dirtyTimer = undefined;
    }
    window.clearTimeout(this.rawParseTimer);
  }

  setViewMode(mode: MarkdownView): void {
    this.flushEditors();
    this.viewMode = mode;
    // Any view, even source only, is one editor again.
    this.splitEditor = false;
    if (mode !== 'source' && this.renderStale) {
      this.renderStale = false;
      this.rendered?.load(this.markdownBody());
    }
    this.onUiChange();
    requestAnimationFrame(() => this.source?.requestMeasure());
  }

  setRemoteImages(allow: boolean): void {
    this.flushEditors();
    this.remoteImages = allow;
    this.onUiChange();
  }

  /** In Markdown and HTML, the second editor takes the rendered side's place, so the file shows as source only. */
  toggleSplitEditor(): void {
    const on = !this.splitEditor;
    if (on && this.previewable && this.viewMode !== 'source') this.setViewMode('source');
    this.splitEditor = on;
    this.onUiChange();
    // The editor that had the focus may have just closed.
    requestAnimationFrame(() => {
      this.source?.requestMeasure();
      this.focus();
    });
  }

  setWrap(wrap: boolean): void {
    this.wrap = wrap;
    this.source?.setWrap(wrap);
    this.onUiChange();
  }

  // ---- CSV ----

  gridEdited(): void {
    this.onUiChange();
    this.contentChanged();
  }

  /** Undoing a resize touches nothing that can be saved, so it can't mark the file as edited. */
  private afterGridHistory(contentVersion: number): void {
    if (this.csv!.contentVersion !== contentVersion) this.gridEdited();
    else this.onUiChange();
  }

  private scheduleRawParse(): void {
    window.clearTimeout(this.rawParseTimer);
    this.rawParseTimer = window.setTimeout(() => this.parseRaw(), 300);
  }

  private parseRaw(): void {
    if (this.kind !== 'csv' || this.csvMode !== 'raw') return;
    const parsed = parseCsv(this.currentText(), this.csv!.delimiter);
    this.csvErrorLine = parsed.error ? parsed.error.line : null;
    this.rawRowCount = parsed.error ? null : parsed.rows.length;
    this.rawColumnCount = parsed.error ? null : parsed.rows.reduce((m, r) => Math.max(m, r.fields.length), 0);
    this.onUiChange();
  }
  rawRowCount: number | null = null;
  rawColumnCount: number | null = null;

  /** Returns the problem line if the raw text can't be shown as a table. */
  setCsvMode(mode: 'grid' | 'raw'): number | null {
    if (mode === this.csvMode) return null;
    window.clearTimeout(this.rawParseTimer);
    if (mode === 'raw') {
      // Raw text has the editor's own find panel.
      this.gridFind = null;
      this.gridMatches = null;
      this.enterRaw(this.csv!.text());
      this.rawRowCount = this.csv!.rows.length;
      this.rawColumnCount = this.csv!.columnCount;
      this.onUiChange();
      return null;
    }
    const text = this.currentText();
    if (text !== this.rawEntryText || this.csvErrorLine !== null || text !== this.csv!.text()) {
      const parsed = parseCsv(text, this.csv!.delimiter);
      if (parsed.error) {
        this.csvErrorLine = parsed.error.line;
        this.onUiChange();
        return parsed.error.line;
      }
      // The raw edits arrive in the table as one undoable change.
      if (text !== this.csv!.text()) this.csv!.replaceAll(parsed.rows);
      this.csvErrorLine = null;
    }
    this.csvMode = 'grid';
    this.source?.destroy();
    this.source = null;
    this.contentChanged();
    this.onUiChange();
    return null;
  }

  /** Returns false if the file can't be tokenized with this delimiter. */
  setDelimiter(delimiter: string): boolean {
    const csv = this.csv!;
    if (this.csvMode === 'raw') {
      const parsed = parseCsv(this.currentText(), delimiter);
      csv.delimiter = delimiter;
      this.csvErrorLine = parsed.error ? parsed.error.line : null;
      this.onUiChange();
      this.onContentChange();
      return parsed.error === null;
    }
    if (!csv.reparseWith(delimiter)) return false;
    this.onUiChange();
    this.onContentChange();
    return true;
  }

  /**
   * Sorts the rows by the given columns, the first deciding and each next one breaking ties, in one
   * undo step. A header row on screen stays where it is; with it off, the first row sorts with the
   * rest. Returns whether the order changed.
   */
  async sortByColumns(columns: readonly number[], descending: boolean, language?: string): Promise<boolean> {
    if (this.kind !== 'csv' || this.csvMode !== 'grid') return false;
    const csv = this.csv!;
    const version = csv.contentVersion;
    const { sortOrder } = await import('../core/csvSort');
    // The table may have changed, or gone to raw view, while the sorting code loaded.
    if (this.closed || this.csvMode !== 'grid' || this.csv !== csv || csv.contentVersion !== version) return false;
    const start = this.headerRow ? 1 : 0;
    const count = csv.rows.length - start;
    const values = columns.map((column) => Array.from({ length: count }, (_, i) => csv.value(start + i, column) ?? ''));
    if (!csv.reorderRows(start, sortOrder(values, descending, csv.delimiter, language))) return false;
    this.gridEdited();
    return true;
  }

  /**
   * Writes the same table with another delimiter, as a new table saved as .tsv or .psv does. The
   * text changes, so the undo history goes, as it does with setDelimiter.
   */
  convertDelimiter(delimiter: string): void {
    if (this.kind !== 'csv' || this.csvMode !== 'grid' || this.csv!.delimiter === delimiter) return;
    this.csv!.convertTo(delimiter);
    this.contentChanged();
    this.onUiChange();
  }

  // ---- Undo, revert, reopen ----

  undo(): void {
    this.flushEditors();
    if (this.kind === 'csv' && this.csvMode === 'grid') {
      const version = this.csv!.contentVersion;
      if (this.csv!.undo()) this.afterGridHistory(version);
    } else if (this.source?.undo()) {
      this.rendered?.flushLoad();
    }
  }

  redo(): void {
    this.flushEditors();
    if (this.kind === 'csv' && this.csvMode === 'grid') {
      const version = this.csv!.contentVersion;
      if (this.csv!.redo()) this.afterGridHistory(version);
    } else if (this.source?.redo()) {
      this.rendered?.flushLoad();
    }
  }

  /** Restores the saved text exactly. Goes through the undo history, so it can be undone. */
  revert(): void {
    this.flushEditors();
    if (this.kind === 'csv' && this.csvMode === 'grid') {
      const parsed = parseCsv(this.lastSavedText, this.csv!.delimiter);
      if (parsed.error) {
        this.csvErrorLine = parsed.error.line;
        this.enterRaw(this.lastSavedText);
      } else {
        this.csv!.replaceAll(parsed.rows);
      }
      this.gridEdited();
      return;
    }
    if (this.kind === 'csv') this.rawEntryText = this.lastSavedText;
    if (this.kind === 'csv') this.rawEntryEditorText = this.savedEditorText;
    this.source!.applyText(this.savedEditorText);
    this.rendered?.flushLoad();
  }

  async reopenAs(encoding: EncodingName): Promise<void> {
    const decoded = decodeAs(new Uint8Array(this.originalBytes), encoding);
    this.encoding = encoding;
    this.hasBom = decoded.hasBom;
    this.lossy = decoded.lossy;
    this.lastSavedText = decoded.text;
    this.savedEditorText = toEditorText(decoded.text);
    this.refreshLineEndings();
    if (this.kind === 'csv') {
      this.source?.destroy();
      this.source = null;
      await this.loadCsv(decoded.text, this.csv?.delimiter);
    } else {
      this.createSourcePane(decoded.text);
      if (this.rendered) this.rendered.load(this.markdownBody());
    }
    this.dirty = false;
    this.onUiChange();
    this.onContentChange();
  }

  /** Starts over from what's now on disk, as if the file had just been opened. */
  async reload(bytes: ArrayBuffer, revision: Revision): Promise<void> {
    this.originalBytes = bytes;
    this.fileSize = revision.size;
    this.fileLastModified = revision.modifiedMs;
    await this.reopenAs(detectAndDecode(new Uint8Array(bytes)).encoding);
  }

  /**
   * Shows the same text as another type. The kind only changes once its editor is ready. With
   * `strict`, text that can't be read as a table stays as it is, and the result says so.
   */
  async adoptKind(kind: DocKind, options: { delimiter?: string; strict?: boolean } = {}): Promise<boolean> {
    const text = this.currentText();
    const delimiter = options.delimiter ?? delimiterForName(this.name) ?? undefined;
    const parsed = kind === 'csv' ? await parseCsvFile(text, delimiter) : null;
    if (this.closed || this.currentText() !== text) return false;
    if (options.strict && parsed?.error) return false;
    this.kind = kind;
    if (kind === 'markdown') this.viewMode = 'split';
    this.source?.destroy();
    this.source = null;
    if (parsed) this.applyCsv(parsed, text);
    else this.createSourcePane(text);
    this.onUiChange();
    this.onContentChange();
    return true;
  }

  /** A text file shown as a table, which "Show as text" turns back. */
  get shownAsTable(): boolean {
    return this.kind === 'csv' && kindFromName(this.name) === 'text';
  }

  /** Returns false if the text can't be read as a tab-delimited table, and then nothing changes. */
  showAsTable(): Promise<boolean> {
    return this.adoptKind('csv', { delimiter: '\t', strict: true });
  }

  async showAsText(): Promise<void> {
    if (!this.shownAsTable) return;
    this.gridFind = null;
    this.gridMatches = null;
    if (await this.adoptKind('text')) this.tableCandidate = true;
  }

  /** The file on disk now matches these bytes and this text. */
  markSaved(info: {
    bytes: Uint8Array;
    text: string;
    encoding: EncodingName;
    hasBom: boolean;
    name?: string;
    binding?: FileBinding;
    fileLastModified?: number;
  }): void {
    this.originalBytes = info.bytes.slice().buffer as ArrayBuffer;
    this.lastSavedText = info.text;
    this.savedEditorText = toEditorText(info.text);
    this.encoding = info.encoding;
    this.hasBom = info.hasBom;
    this.fileSize = info.bytes.length;
    if (info.fileLastModified !== undefined) this.fileLastModified = info.fileLastModified;
    else if (this.isNew) this.fileLastModified = Date.now();
    if (info.name && info.name !== this.name) {
      const wasHtml = this.isHtml;
      this.name = info.name;
      if (this.isHtml && !wasHtml) this.viewMode = 'source';
      this.refreshSyntax();
    }
    if (info.binding) this.binding = info.binding;
    this.lossy = false;
    this.refreshLineEndings();
    if (this.csv) this.csv.eol = eolString(this.dominant);
    this.dirty = false;
    this.fileMissing = false;
    this.onUiChange();
    this.onContentChange();
  }

  toRecord(sessionId: string): DocumentRecord {
    const currentText = this.currentText();
    return {
      id: this.id,
      sessionId,
      name: this.name,
      kind: this.kind,
      ...storedBinding(this.binding),
      originalBytes: this.originalBytes,
      currentText,
      lastSavedText: this.lastSavedText,
      hasUnsavedChanges: this.fileMissing || currentText !== this.lastSavedText,
      encoding: this.encoding,
      hasBom: this.hasBom,
      lineEnding: this.lineEnding,
      delimiter: this.csv?.delimiter,
      fileSize: this.fileSize,
      fileLastModified: this.fileLastModified,
      updatedAt: Date.now(),
    };
  }

  // ---- Reopening the last session ----

  /** How this tab is being viewed. Positions only, never the text. Cheap: it measures nothing. */
  tabView(): TabView {
    const view: TabView = { ...this.lastView, wrap: this.wrap, splitRatio: this.splitRatio };
    if (this.previewable) view.view = this.viewMode;
    if (this.splitEditor) view.splitEditor = true;
    if (this.kind === 'csv') {
      view.csvMode = this.csvMode;
      view.headerRow = this.headerRow;
      const grid = this.gridApi?.viewState();
      if (grid) Object.assign(view, grid);
    }
    const editor = this.source?.view;
    if (editor) {
      const { anchor, head } = editor.state.selection.main;
      view.selection = { anchor, head };
      // A tab in the background has no layout, so it keeps the position it had on screen.
      if (editor.scrollDOM.clientHeight > 0) view.topPos = editor.lineBlockAtHeight(editor.scrollDOM.scrollTop).from;
    }
    const rendered = this.rendered?.dom?.closest<HTMLElement>('.rendered-scroll');
    if (rendered && rendered.clientHeight > 0 && this.viewMode === 'rendered') {
      const range = rendered.scrollHeight - rendered.clientHeight;
      view.renderedScroll = range > 0 ? rendered.scrollTop / range : 0;
    }
    this.lastView = view;
    return view;
  }

  /** Before the tab is first shown, so it appears as it was left, with no jump. */
  applyTabView(view: TabView): void {
    this.lastView = view;
    if (view.wrap !== undefined && view.wrap !== this.wrap) this.setWrap(view.wrap);
    if (view.splitRatio !== undefined) this.splitRatio = Math.min(0.85, Math.max(0.15, view.splitRatio));
    if (this.previewable && view.view) this.viewMode = view.view;
    if (view.splitEditor) this.splitEditor = true;
    if (this.kind === 'csv') {
      if (view.headerRow !== undefined) this.headerRow = view.headerRow;
      if (view.csvMode === 'raw' && this.csvMode === 'grid') this.setCsvMode('raw');
      if (view.cell || view.gridScroll) this.restoredGrid = { cell: view.cell, gridScroll: view.gridScroll };
    }
    if (view.view === 'rendered' && view.renderedScroll) this.restoredRenderedScroll = view.renderedScroll;
    const source = this.source;
    if (!source) return;
    const length = source.length;
    const clamp = (n: number) => Math.min(length, Math.max(0, n));
    if (view.selection) {
      source.view.dispatch({ selection: EditorSelection.single(clamp(view.selection.anchor), clamp(view.selection.head)) });
    }
    // Scrolling waits for the editor to be laid out on screen: see SourcePane.revealPending.
    if (view.topPos !== undefined) source.pendingTop = clamp(view.topPos);
  }

  /**
   * Find, or Find and Replace. The table has a bar of its own. Elsewhere it's the editor's panel,
   * and rendered only switches to the source first: the source is the true copy, and the easier
   * one to search. In side by side, the panel opens in the source next to the rendered side.
   */
  openFind(replace: boolean): void {
    if (this.kind === 'csv' && this.csvMode === 'grid') {
      // Until the bar has the focus, keys typed into the grid would edit a cell.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.closest('.grid-scroll')) focused.blur();
      this.gridFind = { replace, request: (this.gridFind?.request ?? 0) + 1 };
      this.onUiChange();
      return;
    }
    if (this.previewable && this.viewMode === 'rendered') this.setViewMode('source');
    else this.rendered?.flushEdit();
    // Once the source is on screen, and after the palette has put the focus back where it was.
    requestAnimationFrame(() => {
      if (!this.closed) this.source?.openSearch(replace);
    });
  }

  closeGridFind(): void {
    if (!this.gridFind) return;
    this.gridFind = null;
    this.gridMatches = null;
    this.onUiChange();
  }

  focus(): void {
    if (this.kind === 'csv' && this.csvMode === 'grid') this.gridApi?.focus();
    else if (this.viewMode === 'rendered' && this.kind === 'markdown') this.rendered?.focus();
    else this.source?.focus();
  }

  destroy(): void {
    this.closed = true;
    window.clearTimeout(this.dirtyTimer);
    window.clearTimeout(this.rawParseTimer);
    this.rendered?.destroy();
    this.source?.destroy();
  }
}

/** What the commands need from the mounted grid. */
export interface GridApi {
  focus(): void;
  /** Null when separate blocks of cells can't be copied as one table. */
  selectionValues(): string[][] | null;
  allValues(): string[][];
  cutSelection(): void;
  pasteText(text: string): void;
  insertRow(where: 'above' | 'below'): void;
  deleteRows(): void;
  insertColumn(where: 'left' | 'right'): void;
  deleteColumns(): void;
  moveRows(direction: -1 | 1): void;
  moveColumns(direction: -1 | 1): void;
  fitRows(): void;
  fitColumns(): void;
  selectAll(): void;
  /** The active cell and the scroll position, for reopening the tab as it was. */
  viewState(): Pick<TabView, 'cell' | 'gridScroll'>;
  /** The active cell. */
  activeCell(): { row: number; col: number };
  /** Selects one cell and scrolls to it, leaving the focus where it is. */
  goTo(row: number, col: number): void;
  /** The columns selected, or that the selection touches. */
  selectedColumns(): LineRange[];
}

/** The find bar's matches, as the grid asks about the cells it draws. */
export interface GridMatches {
  has(row: number, col: number): boolean;
  current: { row: number; col: number } | null;
}
