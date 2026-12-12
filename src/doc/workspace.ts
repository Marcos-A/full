import { FILE_CHECK_MS, FILE_RECHECK_MS, LARGE_FILE_WARNING, MAX_RECOVERY_ENTRIES, PERSIST_DEBOUNCE_MS } from '../config';
import { toHtmlTable, toTsv } from '../core/clipboardTable';
import { detectAndDecode, encodeText, EncodingName, ENCODING_LABELS, findUnencodable, looksBinary } from '../core/encoding';
import { delimiterForSaveAs, DocKind, hasExtension, kindFromName } from '../core/fileTypes';
import {
  clearAbandonedSessions,
  type Closed,
  maySessionExist,
  ownSession,
  removeSession,
  reservedRecords,
  reserveSession,
  SessionRecord,
  SessionTab,
  takeLastSession,
  writeSession,
} from '../recovery/lastSession';
import { acquireSessionLock, adoptSession, liveSessions, sessionId, watchSession } from '../recovery/session';
import {
  allRecords,
  claimRecord,
  deleteAbandoned,
  deleteRecord,
  DocumentRecord,
  putRecord,
  selectEvictions,
} from '../recovery/store';
import { browserLanguage, Language, LANGUAGE_KEY, S, setLanguage } from '../strings';
import { writeClipboard } from '../platform/clipboard';
import { bindingFromStored, FileBinding, FileChangedError, FileMissingError, host, PickedFile, SaveCancelled, storedBinding } from '../platform/host';
import { faviconFor } from '../ui/Logo';
import type { FormatAction } from './markdownFormat';
import { OpenDoc } from './OpenDoc';
import { setLineNumbers } from './SourcePane';
import { loadGrammar } from './syntax';

/**
 * What happens to the files left open when quitting, or closing the page: they reopen where they
 * were, they wait in the recovery list, or quitting asks about the unsaved ones and nothing comes
 * back. Asking is only for the Mac app, as a browser can't ask while a tab closes.
 */
export type WhenQuitting = 'reopen' | 'list' | 'ask';
export const WHEN_QUITTING: WhenQuitting[] = ['reopen', 'list', 'ask'];

export interface Notice {
  id: number;
  kind: 'info' | 'error';
  text: string;
}

export interface DialogAction {
  id: string;
  label: string;
  primary?: boolean;
  danger?: boolean;
}

export interface DialogRequest {
  title: string;
  body: string;
  actions: DialogAction[];
  /** Returned when dismissed with Escape. */
  cancelId: string;
  checkbox?: string;
  input?: { label: string; value: string };
  resolve: (result: DialogResult) => void;
}

export interface DialogResult {
  action: string;
  checked: boolean;
  value: string;
}

export type RecoveryEntry = Omit<DocumentRecord, 'originalBytes' | 'currentText' | 'lastSavedText' | 'handle' | 'nativePath' | 'nativeTicket'>;

export type ThemeChoice = 'system' | 'dark' | 'light';

/** In colour-wheel order, which is how the palette lists them. The default comes first. */
export const ACCENTS = ['violet', 'blue', 'green', 'orange', 'coral'] as const;
export type Accent = (typeof ACCENTS)[number];
/** The brand colour: the tone drawn into the files in public/, and the CSS tokens' default. */
const DEFAULT_ACCENT: Accent = 'violet';

const NEW_FILE_ENDINGS: Record<DocKind, string> = { markdown: '.md', csv: '.csv', text: '.txt' };

const ACCENT_KEY = 'full.accent';
const ZOOM_KEY = 'full.zoom';
const FORMAT_BAR_KEY = 'full.formatBar';
const LINE_NUMBERS_KEY = 'full.lineNumbers';
const QUITTING_KEY = 'full.whenQuitting';
/** The steps browsers use, so the Mac app zooms as a browser tab does. */
export const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const THEME_KEY = 'full.theme';
const SKIP_REFORMAT_KEY = 'full.skipReformatWarning';
const SKIP_NO_EXTENSION_KEY = 'full.skipNoExtensionWarning';
const BROWSER_NOTICE_KEY = 'full.browserNoticeDismissed';

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function storageSet(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Preferences simply don't persist in this case.
  }
}

/** Null means there's no telling, as for a file whose permission has lapsed. */
/**
 * The record as the tab was left. The session is written synchronously as the page closes, and a
 * file's record up to half a second before, so in Safari, which doesn't finish a database write
 * started while the page goes, the record can still hold edits that were undone or saved since.
 * The session knows the file was clean, so its saved text is the one to show. A file that changed
 * on disk meanwhile is read again afterwards (see reloadIfChanged).
 */
function cleanAsLeft(record: DocumentRecord, tab: SessionTab): DocumentRecord {
  if (tab.dirty !== false || !record.hasUnsavedChanges) return record;
  return { ...record, currentText: record.lastSavedText, hasUnsavedChanges: false };
}

const isMissing = (binding: FileBinding): Promise<boolean | null> =>
  host()
    .stat(binding)
    .then(
      () => false,
      (error) => (error instanceof FileMissingError ? true : null),
    );

class Workspace {
  docs: OpenDoc[] = [];
  activeId: string | null = null;
  notices: Notice[] = [];
  dialog: DialogRequest | null = null;
  recovery: RecoveryEntry[] = [];
  recoveryDialogOpen = false;
  recoveryBannerDismissed = false;
  paletteQuery: string | null = null;
  storageProblem = false;
  browserNotice = false;
  theme: ThemeChoice = 'system';
  accent: Accent = DEFAULT_ACCENT;
  zoom = 1;
  /** Tabs from the last session whose files haven't been read yet. They load when first shown, or when the app is idle. */
  pending: SessionTab[] = [];
  /** While the last session is being reopened, the start screen waits, so it never flashes up first. */
  restoring = maySessionExist();
  /** The Markdown formatting bar. Hidden unless asked for, and remembered like the theme. */
  formatBar = false;
  /** Line numbers in every source pane. Shown unless turned off, and remembered like the theme. */
  lineNumbers = true;
  /** The names in the Mac app's File › Open Recent, newest first, for the palette. */
  recentFiles: string[] = [];
  /** What happens to the files left open. Reopening unless chosen otherwise, and remembered like the theme. */
  whenQuitting: WhenQuitting = 'reopen';

  private version = 0;
  private listeners = new Set<() => void>();
  private dialogQueue: DialogRequest[] = [];
  private persistTimers = new Map<OpenDoc, number>();
  private unpersistedSince = new WeakMap<OpenDoc, number>();
  private closing = new Map<OpenDoc, Promise<boolean>>();
  private watched = new Set<string>();
  private channel: BroadcastChannel | null = null;
  private nextNoticeId = 1;
  private reformatPrompt: Promise<void> | null = null;
  private checkingFiles = false;
  /** The reopened session's tab order, which tabs keep as their files load. */
  private sessionOrder: string[] = [];
  private loadingPending = new Map<string, Promise<OpenDoc | null>>();
  private sessionTimer: number | undefined;
  /** The grant of a file moved into this window, given to it once its record is read. */
  private handedGrant: string | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getVersion = (): number => this.version;
  bump(): void {
    this.version++;
    this.listeners.forEach((listener) => listener());
    this.scheduleSessionWrite();
  }

  get active(): OpenDoc | null {
    return this.docs.find((d) => d.id === this.activeId) ?? null;
  }

  // ---- Startup ----

  async start(): Promise<void> {
    const stored = storageGet(THEME_KEY);
    this.applyTheme(stored === 'dark' || stored === 'light' ? stored : 'system');
    const accent = storageGet(ACCENT_KEY) as Accent | null;
    if (accent && ACCENTS.includes(accent)) this.applyAccent(accent);
    this.browserNotice = !host().canOverwrite && storageGet(BROWSER_NOTICE_KEY) === null;
    this.formatBar = storageGet(FORMAT_BAR_KEY) === '1';
    if (storageGet(LINE_NUMBERS_KEY) === '0') this.toggleLineNumbers(false);
    const quitting = storageGet(QUITTING_KEY) as WhenQuitting | null;
    if (quitting && this.offersWhenQuitting().includes(quitting)) this.whenQuitting = quitting;
    const zoom = Number(storageGet(ZOOM_KEY));
    if (host().setZoom && ZOOM_LEVELS.includes(zoom) && zoom !== 1) this.applyZoom(zoom);
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => this.bump());

    // A window of the Mac app opened for a moved tab, or for another window of the last session,
    // takes over that session. Before the lock, as the lock is what makes the session this page's.
    const start = host().windowStart?.() ?? null;
    const adopted = start?.session !== undefined && adoptSession(start.session);
    if (adopted) {
      this.restoring = true;
      this.handedGrant = start?.grant ?? null;
    }
    await acquireSessionLock();
    void navigator.storage?.persist?.();

    if ('BroadcastChannel' in window) {
      this.channel = new BroadcastChannel('full-recovery');
      this.channel.onmessage = () => void this.refreshRecovery();
    }
    window.addEventListener('focus', () => void this.refreshRecovery());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.writeSessionNow(true);
        void this.flushPersistence();
      } else {
        // Back in view, so no longer a closed session to reopen, should something else open meanwhile.
        this.writeSessionNow();
        void this.refreshRecovery();
      }
    });
    window.addEventListener('pagehide', () => {
      this.writeSessionNow(true);
      void this.flushPersistence();
    });
    window.addEventListener('beforeunload', (event) => {
      if (this.docs.some((d) => d.dirty || d.fileMissing)) event.preventDefault();
    });
    window.addEventListener('focus', () => void this.checkFiles());
    document.addEventListener('visibilitychange', () => void this.checkFiles());
    window.setInterval(() => void this.checkFiles(), FILE_CHECK_MS);
    window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.refreshRecovery();
    }, 5000);
    if (adopted) {
      const own = await ownSession().catch(() => null);
      if (own) await this.reopenSession(own);
    } else if (!start?.empty) {
      // In the Mac app, the other windows closed by the same quit come back as windows too.
      const open = host().openWindow;
      const { last, others } = await takeLastSession(Boolean(open), this.whenQuitting === 'reopen').catch(() => ({ last: null, others: [] }));
      if (last) await this.reopenSession(last);
      for (const other of others) void open?.(other.sessionId, { background: true }).catch(() => undefined);
    }
    if (this.restoring) {
      this.restoring = false;
      this.bump();
    }
    await this.refreshRecovery();
  }

  // ---- The last session ----

  /** Every tab in order, read or not. */
  tabStrip(): Array<OpenDoc | SessionTab> {
    if (this.pending.length === 0 && this.sessionOrder.length === 0) return this.docs;
    const loaded = new Map(this.docs.map((doc) => [doc.id, doc]));
    const waiting = new Map(this.pending.map((tab) => [tab.id, tab]));
    const strip: Array<OpenDoc | SessionTab> = [];
    for (const id of this.sessionOrder) {
      const entry = loaded.get(id) ?? waiting.get(id);
      if (entry) strip.push(entry);
    }
    const inSession = new Set(this.sessionOrder);
    for (const doc of this.docs) if (!inSession.has(doc.id)) strip.push(doc);
    return strip;
  }

  /** What reopening needs: order, the active tab, and how each was viewed. A new file nobody typed in has no record. */
  private sessionTabs(): SessionTab[] {
    return this.tabStrip().flatMap((entry): SessionTab[] => {
      if (!(entry instanceof OpenDoc)) return [entry];
      if (entry.closed || (entry.isNew && !entry.dirty)) return [];
      return [{ id: entry.id, name: entry.name, kind: entry.kind, dirty: entry.dirty || entry.fileMissing, view: entry.tabView() }];
    });
  }

  /** Synchronous, for pagehide. Otherwise it only writes if something in the record changed. */
  writeSessionNow(closing: true): Closed;
  writeSessionNow(closing?: boolean): Closed | null;
  writeSessionNow(closing = false): Closed | null {
    window.clearTimeout(this.sessionTimer);
    this.sessionTimer = undefined;
    return writeSession(this.sessionTabs(), this.activeId, closing);
  }

  /** At most once a second, after something on screen changed. Never per keystroke or scroll. */
  private scheduleSessionWrite(): void {
    if (this.sessionTimer !== undefined || this.restoring) return;
    this.sessionTimer = window.setTimeout(() => this.writeSessionNow(), 1000);
  }

  /** The tab that was in front comes first, and the start screen waits for it. The rest follow. */
  private async reopenSession(last: SessionRecord): Promise<void> {
    this.sessionOrder = last.tabs.map((tab) => tab.id);
    this.pending = last.tabs.slice();
    const first = last.tabs.find((tab) => tab.id === last.active) ?? last.tabs[0];
    let shown = await this.loadPending(first.id, true);
    // Its record may have gone, as when another page took it first: the next one comes forward.
    while (!shown && this.pending.length > 0) shown = await this.loadPending(this.pending[0].id, true);
    this.restoring = false;
    this.bump();
    this.loadWhenIdle();
  }

  /** One file at a time, when nothing else is happening. A table waits until it's shown, as parsing it is the costly part. */
  private loadWhenIdle(): void {
    const next = this.pending.find((tab) => tab.kind !== 'csv' && !this.loadingPending.has(tab.id));
    if (!next) return;
    const idle: (run: () => void) => void =
      'requestIdleCallback' in window ? (run) => window.requestIdleCallback(run, { timeout: 2000 }) : (run) => window.setTimeout(run, 200);
    idle(() => void this.loadPending(next.id).then(() => this.loadWhenIdle()));
  }

  /** A tab of the last session clicked before it has loaded. */
  async showPending(id: string): Promise<void> {
    const doc = await this.loadPending(id, true);
    if (doc && this.activeId !== doc.id) this.activate(doc.id);
  }

  async closePending(id: string): Promise<void> {
    const doc = await this.loadPending(id);
    if (doc) await this.closeDoc(doc);
  }

  private loadPending(id: string, show = false): Promise<OpenDoc | null> {
    let loading = this.loadingPending.get(id);
    if (!loading) {
      loading = this.readPending(id, show).finally(() => this.loadingPending.delete(id));
      this.loadingPending.set(id, loading);
    }
    return loading;
  }

  private async readPending(id: string, show: boolean): Promise<OpenDoc | null> {
    const tab = this.pending.find((entry) => entry.id === id);
    if (!tab) return this.docs.find((doc) => doc.id === id) ?? null;
    // Claimed one by one: of two pages opening at once, only one can take each record.
    const claimed = await claimRecord(id, sessionId, await liveSessions()).catch(() => null);
    this.pending = this.pending.filter((entry) => entry.id !== id);
    const record = claimed && cleanAsLeft(claimed, tab);
    if (!record) {
      this.bump();
      return null;
    }
    let doc: OpenDoc;
    try {
      doc = await OpenDoc.create(this.initFromRecord(record));
    } catch (error) {
      console.error(error);
      this.notify('error', S.readFailed(record.name));
      this.bump();
      return null;
    }
    doc.applyTabView(tab.view);
    // A file moved from another window keeps its grant, so saving it asks nothing new.
    if (this.handedGrant && doc.binding?.kind === 'native' && !doc.binding.grant) {
      doc.binding.grant = this.handedGrant;
      this.handedGrant = null;
    }
    this.markMissingIfLeftSo(doc, record);
    this.addDoc(doc, show);
    this.reportMalformed(doc);
    this.broadcast();
    void this.reloadIfChanged(doc, record);
    return doc;
  }

  /**
   * Unsaved with nothing typed means the file had gone from disk, and this is the only copy. It
   * comes back marked so, as checking again may need a permission it doesn't have yet.
   */
  private markMissingIfLeftSo(doc: OpenDoc, record: DocumentRecord): void {
    if (record.hasUnsavedChanges && !doc.isDirty() && doc.binding) doc.setFileMissing(true);
  }

  private initFromRecord(record: DocumentRecord) {
    return {
      id: record.id,
      name: record.name,
      kind: record.kind,
      binding: bindingFromStored(record),
      originalBytes: record.originalBytes,
      encoding: record.encoding as EncodingName,
      hasBom: record.hasBom,
      lossy: false,
      fileSize: record.fileSize,
      fileLastModified: record.fileLastModified,
      lastSavedText: record.lastSavedText,
      currentText: record.currentText,
      delimiter: record.delimiter,
    };
  }

  /**
   * A reopened file that changed on disk meanwhile is read again, unless it has unsaved changes:
   * those stay, marked as unsaved, and saving them meets the usual conflict question. Where reading
   * would need asking (a browser permission, a Mac app confirmation), this waits for the save.
   */
  private async reloadIfChanged(doc: OpenDoc, record: DocumentRecord): Promise<void> {
    const binding = doc.binding;
    const read = host().readFile;
    if (!binding || !read || record.hasUnsavedChanges) return;
    try {
      const onDisk = await host().stat(binding);
      if (onDisk.size === doc.fileSize && onDisk.modifiedMs === doc.fileLastModified) return;
      const { bytes, revision } = await read(binding);
      if (doc.closed || doc.isDirty()) return;
      await doc.reload(bytes, revision);
      this.reportMalformed(doc);
    } catch {
      // Missing, or not reachable without asking: the usual checks deal with it.
    }
  }

  // ---- Notices and dialogs ----

  notify(kind: Notice['kind'], text: string): void {
    const id = this.nextNoticeId++;
    this.notices = [...this.notices, { id, kind, text }];
    this.bump();
    if (kind === 'info') window.setTimeout(() => this.dismissNotice(id), 4000);
  }

  dismissNotice(id: number): void {
    const next = this.notices.filter((n) => n.id !== id);
    if (next.length === this.notices.length) return;
    this.notices = next;
    this.bump();
  }

  ask(request: Omit<DialogRequest, 'resolve'>): Promise<DialogResult> {
    return new Promise((resolve) => {
      const full = { ...request, resolve };
      if (this.dialog) this.dialogQueue.push(full);
      else this.dialog = full;
      this.bump();
    });
  }

  finishDialog(result: DialogResult): void {
    const current = this.dialog;
    this.dialog = this.dialogQueue.shift() ?? null;
    this.bump();
    current?.resolve(result);
    if (!this.dialog) requestAnimationFrame(() => this.active?.focus());
  }

  // ---- Theme ----

  applyTheme(choice: ThemeChoice): void {
    this.theme = choice;
    if (choice === 'system') {
      delete document.documentElement.dataset.theme;
      storageSet(THEME_KEY, null);
    } else {
      document.documentElement.dataset.theme = choice;
      storageSet(THEME_KEY, choice);
    }
    this.bump();
  }

  applyAccent(accent: Accent): void {
    this.accent = accent;
    if (accent === DEFAULT_ACCENT) {
      delete document.documentElement.dataset.accent;
      storageSet(ACCENT_KEY, null);
    } else {
      document.documentElement.dataset.accent = accent;
      storageSet(ACCENT_KEY, accent);
    }
    this.updateFavicon();
    this.bump();
  }

  /** Only where the host has a zoom of its own, which is the Mac app. Remembered like the theme. */
  applyZoom(level: number): void {
    this.zoom = level;
    host().setZoom?.(level);
    storageSet(ZOOM_KEY, level === 1 ? null : String(level));
    this.bump();
  }

  /** One step in or out, as Cmd+= and Cmd+- do in a browser. */
  stepZoom(step: 1 | -1): void {
    const index = ZOOM_LEVELS.findIndex((level) => level >= this.zoom - 0.001);
    const at = index < 0 ? ZOOM_LEVELS.length - 1 : index;
    this.applyZoom(ZOOM_LEVELS[Math.min(ZOOM_LEVELS.length - 1, Math.max(0, at + step))]);
  }

  toggleFormatBar(): void {
    this.formatBar = !this.formatBar;
    storageSet(FORMAT_BAR_KEY, this.formatBar ? '1' : null);
    this.bump();
    requestAnimationFrame(() => this.active?.source?.requestMeasure());
  }

  setRecentFiles(names: string[]): void {
    this.recentFiles = names;
    this.bump();
  }

  /** The choices this app has: the Mac app can ask when quitting, and a browser can't. */
  offersWhenQuitting(): WhenQuitting[] {
    return host().openWindow ? WHEN_QUITTING : WHEN_QUITTING.filter((choice) => choice !== 'ask');
  }

  setWhenQuitting(choice: WhenQuitting): void {
    if (!this.offersWhenQuitting().includes(choice)) return;
    this.whenQuitting = choice;
    storageSet(QUITTING_KEY, choice === 'reopen' ? null : choice);
    this.notify('info', S.whenQuittingChosen[choice]);
    this.bump();
  }

  toggleLineNumbers(on = !this.lineNumbers): void {
    this.lineNumbers = on;
    setLineNumbers(on);
    storageSet(LINE_NUMBERS_KEY, on ? null : '0');
    this.bump();
  }

  /** Formats the active Markdown file. A link on the rendered side asks for its address. */
  format(action: FormatAction): void {
    const doc = this.active;
    if (doc?.kind !== 'markdown') return;
    doc.format(action, async () => {
      const result = await this.ask({
        title: S.linkTitle,
        body: '',
        input: { label: S.linkAddress, value: 'https://' },
        actions: [
          { id: 'cancel', label: S.cancel },
          { id: 'link', label: S.addLink, primary: true },
        ],
        cancelId: 'cancel',
      });
      const href = result.value.trim();
      return result.action === 'link' && href && href !== 'https://' ? href : null;
    });
  }

  /** The file in public/ is the default tone. Other tones are drawn on request. */
  private updateFavicon(): void {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
    if (!link) return;
    const tone = getComputedStyle(document.documentElement).getPropertyValue('--a-dark').trim();
    link.href = this.accent === DEFAULT_ACCENT ? '/favicon.svg' : faviconFor(tone);
  }

  /** What's on screen now, whichever way it was chosen. */
  effectiveTheme(): 'dark' | 'light' {
    return this.theme !== 'system' ? this.theme : this.systemTheme();
  }

  private systemTheme(): 'dark' | 'light' {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  /** Choosing the theme the system already has means following the system again, not pinning it. */
  toggleTheme(): void {
    const next = this.effectiveTheme() === 'dark' ? 'light' : 'dark';
    this.applyTheme(next === this.systemTheme() ? 'system' : next);
  }

  // ---- Language ----

  /** Like the theme, choosing the browser's own language means following the browser again. */
  applyLanguage(language: Language): void {
    for (const doc of this.docs) doc.flushEditors();
    setLanguage(language);
    document.documentElement.lang = language;
    storageSet(LANGUAGE_KEY, language === browserLanguage() ? null : language);
    for (const doc of this.docs) doc.source?.localize();
    this.bump();
  }

  dismissBrowserNotice(): void {
    this.browserNotice = false;
    storageSet(BROWSER_NOTICE_KEY, '1');
    this.bump();
  }

  // ---- Opening ----

  async openPicked(): Promise<void> {
    try {
      await this.openFiles(await host().pickFiles());
    } catch (error) {
      this.notify('error', String(error));
    }
  }

  dropped(data: DataTransfer): void {
    void host().filesFromDrop(data).then((files) => this.openFiles(files));
  }

  async openFiles(files: PickedFile[]): Promise<void> {
    for (const picked of files) {
      try {
        await this.openOne(picked);
      } catch (error) {
        console.error(error);
        this.notify('error', S.readFailed(picked.file.name));
      }
    }
  }

  private async findDuplicate({ file, binding }: PickedFile): Promise<OpenDoc | null> {
    for (const doc of this.docs) {
      if (binding && doc.binding) {
        if (await host().isSame(binding, doc.binding)) return doc;
      } else if (doc.name === file.name && doc.fileSize === file.size && doc.fileLastModified === file.lastModified) {
        return doc;
      }
    }
    return null;
  }

  private async openOne(picked: PickedFile): Promise<void> {
    const { file, binding } = picked;
    const knownKind = kindFromName(file.name);
    const kind = knownKind ?? (host().opensAnyType ? 'text' : null);
    if (!kind) {
      this.notify('error', S.unsupported(file.name));
      return;
    }
    const duplicate = await this.findDuplicate(picked);
    if (duplicate) {
      this.activate(duplicate.id);
      return;
    }
    if (file.size > LARGE_FILE_WARNING) this.notify('error', S.largeFile(file.name));

    void loadGrammar(file.name); // Alongside reading the file, so that the two finish together.
    const originalBytes = await file.arrayBuffer();
    // Saving an edit would write it back as text, which would ruin an image or an archive.
    if (!knownKind && looksBinary(new Uint8Array(originalBytes))) {
      this.notify('error', S.notText(file.name));
      return;
    }
    const decoded = detectAndDecode(new Uint8Array(originalBytes));
    const id = crypto.randomUUID();

    // The record exists before anything is rendered, so a crash while opening is recoverable.
    await this.writeRecord({
      id,
      sessionId,
      name: file.name,
      kind,
      ...storedBinding(binding),
      originalBytes,
      currentText: decoded.text,
      lastSavedText: decoded.text,
      hasUnsavedChanges: false,
      encoding: decoded.encoding,
      hasBom: decoded.hasBom,
      lineEnding: 'lf',
      fileSize: file.size,
      fileLastModified: file.lastModified,
      updatedAt: Date.now(),
    });

    const doc = await OpenDoc.create({
      id,
      name: file.name,
      kind,
      binding,
      originalBytes,
      encoding: decoded.encoding,
      hasBom: decoded.hasBom,
      lossy: decoded.lossy,
      fileSize: file.size,
      fileLastModified: file.lastModified,
      lastSavedText: decoded.text,
      currentText: decoded.text,
    });
    this.addDoc(doc);
    this.reportMalformed(doc);
    this.schedulePersist(doc);
    this.broadcast();
  }

  /** Opens straight away. Without a type it's a plain draft, which gets its name when it's saved. */
  async newFile(chosen?: DocKind): Promise<void> {
    const stems = new Set(this.docs.map((d) => d.name.replace(/\.[^.]*$/, '')));
    let stem = 'untitled';
    for (let i = 2; stems.has(stem); i++) stem = `untitled-${i}`;
    const kind: DocKind = chosen ?? 'text';
    const name = chosen ? stem + NEW_FILE_ENDINGS[chosen] : stem;

    // A new CSV opens as a small table to type into. It follows what Excel expects in this locale:
    // a semicolon where the decimal mark is a comma, CRLF, and a BOM so accents display correctly.
    const decimalComma = (1.5).toLocaleString().includes(',');
    const delimiter = decimalComma ? ';' : ',';
    const isCsv = kind === 'csv';
    const text = isCsv ? `${delimiter}${delimiter}\r\n`.repeat(2) : '';
    const bytes = encodeText(text, 'utf-8', isCsv);
    const doc = await OpenDoc.create({
      id: crypto.randomUUID(),
      name,
      kind,
      originalBytes: bytes.slice().buffer as ArrayBuffer,
      encoding: 'utf-8',
      hasBom: isCsv,
      lossy: false,
      fileSize: bytes.length,
      fileLastModified: 0,
      lastSavedText: text,
      currentText: text,
      delimiter: isCsv ? delimiter : undefined,
    });
    this.addDoc(doc);
  }

  private reportMalformed(doc: OpenDoc): void {
    if (doc.csvErrorLine !== null) this.notify('error', S.csvMalformed(doc.csvErrorLine));
  }

  private addDoc(doc: OpenDoc, show = true): void {
    doc.onContentChange = () => this.schedulePersist(doc);
    doc.onUiChange = () => this.bump();
    doc.canEditRendered = (d) => {
      if (d.renderedAccepted || storageGet(SKIP_REFORMAT_KEY) === '1') return true;
      // The warning protects existing formatting. A never-saved or empty file has none. Remember
      // this, so that saving a new file can't bring the warning up in the middle of typing.
      if (d.isNew || d.source!.text().trim() === '') d.renderedAccepted = true;
      return d.renderedAccepted;
    };
    doc.requestRenderedEdit = (d) => void this.askReformat(d);
    this.docs = [...this.docs, doc];
    // A file from the last session takes its place in the tab order as it loads.
    if (this.sessionOrder.length > 0) this.docs = this.tabStrip().filter((entry): entry is OpenDoc => entry instanceof OpenDoc);
    if (show) this.activate(doc.id);
    else this.bump();
  }

  activate(id: string): void {
    this.activeId = id;
    this.bump();
    requestAnimationFrame(() => {
      const doc = this.active;
      doc?.source?.revealPending();
      doc?.source?.requestMeasure();
      doc?.focus();
    });
  }

  cycleTab(step: number): void {
    const strip = this.tabStrip();
    if (strip.length < 2) return;
    const index = strip.findIndex((entry) => entry.id === this.activeId);
    const next = strip[(index + step + strip.length) % strip.length];
    if (next instanceof OpenDoc) this.activate(next.id);
    else void this.showPending(next.id);
  }

  // ---- Windows ----

  /** Whether this tab can go to a window of its own: only in the Mac app, and never the only tab. */
  canMoveToNewWindow(): boolean {
    return Boolean(host().openWindow) && this.tabStrip().length > 1;
  }

  /**
   * Moves the file to a new window, with its unsaved changes and how it was being viewed. The
   * record goes to a session reserved for the new window, which takes it over. Undo history stays
   * behind, as it does when the app reopens. If the window can't open, the file comes back here.
   */
  async moveToNewWindow(doc: OpenDoc, at?: { x: number; y: number }): Promise<void> {
    const open = host().openWindow;
    if (!open || !this.canMoveToNewWindow() || doc.closed || this.closing.has(doc)) return;
    doc.flushEditors();
    // What's typed goes into the record written below, so a pending write here isn't needed.
    const timer = this.persistTimers.get(doc);
    if (timer !== undefined) window.clearTimeout(timer);
    this.persistTimers.delete(doc);
    this.unpersistedSince.delete(doc);
    await doc.persistChain;
    if (doc.closed || !this.docs.includes(doc)) return;

    const tab: SessionTab = { id: doc.id, name: doc.name, kind: doc.kind, dirty: doc.dirty || doc.fileMissing, view: doc.tabView() };
    const grant = doc.binding?.kind === 'native' ? doc.binding.grant : undefined;
    const target = await reserveSession([tab], doc.id);
    const record = doc.toRecord(target);
    // Out of this window first, so nothing here writes the record again.
    const index = this.docs.indexOf(doc);
    this.docs = this.docs.filter((d) => d !== doc);
    this.sessionOrder = this.sessionOrder.filter((id) => id !== doc.id);
    if (this.activeId === doc.id) this.activeId = this.docs[Math.min(index, this.docs.length - 1)]?.id ?? null;
    doc.destroy();
    this.bump();
    await this.writeRecord(record);
    this.writeSessionNow();
    this.broadcast();
    requestAnimationFrame(() => this.active?.focus());
    try {
      await open(target, { grant, at });
    } catch (error) {
      console.error(error);
      this.notify('error', S.windowFailed);
      await this.takeBack(tab, target, grant);
    }
  }

  /** A moved file whose window never opened comes back to this one. */
  private async takeBack(tab: SessionTab, target: string, grant: string | undefined): Promise<void> {
    this.handedGrant = grant ?? null;
    this.pending = [...this.pending, tab];
    this.sessionOrder = [...this.tabStrip().map((entry) => entry.id).filter((id) => id !== tab.id), tab.id];
    await this.loadPending(tab.id, true);
    await removeSession(target);
  }

  /**
   * For closing this window while others stay open. Nothing in it reopens, so every file is
   * closed as Close would, asking about unsaved ones. False if any stays open.
   */
  async closeWindow(): Promise<boolean> {
    for (const tab of this.pending.slice()) await this.loadPending(tab.id);
    return this.closeAll();
  }

  // ---- Rendered-side warning ----

  private askReformat(doc: OpenDoc): Promise<void> {
    this.reformatPrompt ??= (async () => {
      const result = await this.ask({
        title: S.reformatTitle,
        body: S.reformatBody,
        actions: [
          { id: 'source', label: S.reformatSource },
          { id: 'continue', label: S.reformatContinue, primary: true },
        ],
        cancelId: 'source',
        checkbox: S.dontShowAgain,
      });
      this.reformatPrompt = null;
      if (result.action === 'continue') {
        doc.renderedAccepted = true;
        if (result.checked) storageSet(SKIP_REFORMAT_KEY, '1');
        requestAnimationFrame(() => doc.rendered?.focus());
      } else {
        if (doc.viewMode === 'rendered') doc.setViewMode('split');
        requestAnimationFrame(() => doc.source?.focus());
      }
    })();
    return this.reformatPrompt;
  }

  // ---- Saving ----

  /** Encode an edited file, asking first if its encoding can't hold the text. */
  private async prepareBytes(
    text: string,
    encoding: EncodingName,
    hasBom: boolean,
  ): Promise<{ bytes: Uint8Array; encoding: EncodingName; hasBom: boolean } | null> {
    const bad = findUnencodable(text, encoding);
    if (bad) {
      const { action } = await this.ask({
        title: S.unencodableTitle,
        body: S.unencodableBody(bad.char, ENCODING_LABELS[encoding]),
        actions: [
          { id: 'cancel', label: S.cancel },
          { id: 'utf8', label: S.saveAsUtf8, primary: true },
        ],
        cancelId: 'cancel',
      });
      if (action !== 'utf8') return null;
      if (findUnencodable(text, 'utf-8')) return null;
      return { bytes: encodeText(text, 'utf-8', false), encoding: 'utf-8', hasBom: false };
    }
    return { bytes: encodeText(text, encoding, hasBom), encoding, hasBom };
  }

  async save(doc: OpenDoc, options: { as?: boolean } = {}): Promise<boolean> {
    doc.flushEditors();
    const dirty = doc.isDirty();
    const fileApi = host().canOverwrite;
    if (!options.as && !dirty && fileApi && !doc.isNew && !doc.fileMissing) {
      this.notify('info', S.noChanges);
      return true;
    }

    const text = doc.currentText();
    let prepared: { bytes: Uint8Array; encoding: EncodingName; hasBom: boolean } | null;
    if (dirty) {
      prepared = await this.prepareBytes(text, doc.encoding, doc.hasBom);
      if (!prepared) return false;
    } else {
      // Unedited: exactly the bytes that were read.
      prepared = { bytes: new Uint8Array(doc.originalBytes), encoding: doc.encoding, hasBom: doc.hasBom };
    }

    // A new file hasn't been given a name yet, and a download has no picker to give it one.
    if (!fileApi) return this.saveByDownload(doc, text, prepared, options.as === true || doc.isNew);
    if (options.as || !doc.binding) return this.saveAsPicker(doc, text, prepared);
    return this.saveToBinding(doc, text, prepared);
  }

  private async keepWithoutExtension(name: string): Promise<boolean> {
    if (hasExtension(name) || storageGet(SKIP_NO_EXTENSION_KEY) === '1') return true;
    const result = await this.ask({
      title: S.noExtensionTitle(name),
      body: S.noExtensionBody,
      actions: [
        { id: 'cancel', label: S.cancel },
        { id: 'continue', label: S.saveWithoutExtension, primary: true },
      ],
      cancelId: 'cancel',
      checkbox: S.dontShowAgain,
    });
    if (result.action !== 'continue') return false;
    if (result.checked) storageSet(SKIP_NO_EXTENSION_KEY, '1');
    return true;
  }

  /** A .txt that looks tab-delimited, as Excel's "Text (Tab delimited)" saves it, shown as a table. */
  async showAsTable(doc: OpenDoc): Promise<void> {
    if (!(await doc.showAsTable())) {
      this.notify('error', S.notATable);
      return;
    }
    requestAnimationFrame(() => this.active?.focus());
  }

  async showAsText(doc: OpenDoc): Promise<void> {
    await doc.showAsText();
    requestAnimationFrame(() => this.active?.focus());
  }

  /** A file whose name gave it no type takes one from the name it has just been saved under. */
  private async adoptTypeFromName(doc: OpenDoc, previousName: string): Promise<void> {
    const kind = kindFromName(previousName) ? null : kindFromName(doc.name);
    if (!kind || kind === doc.kind) return;
    await doc.adoptKind(kind);
    this.reportMalformed(doc);
    requestAnimationFrame(() => this.active?.focus());
  }

  /**
   * A table saved under the name of another table type is rewritten for it: tabs in a .tsv, pipes in
   * a .psv, commas in a .csv. The tab then holds that file, so the conversion is the open table's,
   * and its undo history goes with the old delimiter. See delimiterForSaveAs for when it applies.
   * In the raw text view the text is the user's to edit, so it's saved as it stands.
   */
  private matchDelimiter(
    doc: OpenDoc,
    name: string,
    text: string,
    prepared: { bytes: Uint8Array; encoding: EncodingName; hasBom: boolean },
  ): { text: string; prepared: { bytes: Uint8Array; encoding: EncodingName; hasBom: boolean }; converted: string | null } {
    if (doc.kind !== 'csv' || doc.csvMode !== 'grid') return { text, prepared, converted: null };
    const delimiter = delimiterForSaveAs(doc.name, name, doc.csv!.delimiter, doc.isNew);
    if (delimiter === null) return { text, prepared, converted: null };
    doc.convertDelimiter(delimiter);
    const converted = doc.currentText();
    // Delimiters are ASCII, so whatever encoded the text before encodes it now.
    return {
      text: converted,
      prepared: { ...prepared, bytes: encodeText(converted, prepared.encoding, prepared.hasBom) },
      converted: delimiter,
    };
  }

  private async saveByDownload(
    doc: OpenDoc,
    text: string,
    prepared: { bytes: Uint8Array; encoding: EncodingName; hasBom: boolean },
    askName: boolean,
  ): Promise<boolean> {
    let name = doc.name;
    if (askName) {
      const result = await this.ask({
        title: S.downloadAs,
        body: '',
        input: { label: S.fileNameLabel, value: doc.name },
        actions: [
          { id: 'cancel', label: S.cancel },
          { id: 'download', label: S.download, primary: true },
        ],
        cancelId: 'cancel',
      });
      if (result.action !== 'download' || !result.value.trim()) return false;
      name = result.value.trim();
      if (!(await this.keepWithoutExtension(name))) return false;
    }
    let converted: string | null;
    ({ text, prepared, converted } = this.matchDelimiter(doc, name, text, prepared));
    await host().exportCopy(name, prepared.bytes);
    const previousName = doc.name;
    doc.markSaved({ ...prepared, text, name });
    this.notify('info', converted ? S.downloadedConverted(name, S.delimiterNames[converted]) : S.downloaded(name));
    await this.adoptTypeFromName(doc, previousName);
    return true;
  }

  private async saveAsPicker(
    doc: OpenDoc,
    text: string,
    prepared: { bytes: Uint8Array; encoding: EncodingName; hasBom: boolean },
  ): Promise<boolean> {
    try {
      const target = await host().pickSaveTarget(doc.name);
      if (!target) return false;
      if (!(await this.keepWithoutExtension(target.name))) {
        await host().forgetSaveTarget?.(target.binding);
        return false;
      }
      let converted: string | null;
      ({ text, prepared, converted } = this.matchDelimiter(doc, target.name, text, prepared));
      const { modifiedMs } = await host().write(target.binding, prepared.bytes);
      const previousName = doc.name;
      doc.markSaved({ ...prepared, text, binding: target.binding, name: target.name, fileLastModified: modifiedMs });
      this.notify('info', converted ? S.savedConverted(target.name, S.delimiterNames[converted]) : S.saved(target.name));
      await this.adoptTypeFromName(doc, previousName);
      return true;
    } catch (error) {
      return this.saveFailed(doc, text, prepared, error);
    }
  }

  private async saveToBinding(
    doc: OpenDoc,
    text: string,
    prepared: { bytes: Uint8Array; encoding: EncodingName; hasBom: boolean },
  ): Promise<boolean> {
    const binding = doc.binding!;
    try {
      let permission = await host().ensureWritable(binding);
      if (permission === 'prompt') {
        const { action } = await this.ask({
          title: S.permissionTitle(doc.name),
          body: S.permissionBody,
          actions: [
            { id: 'cancel', label: S.cancel },
            { id: 'continue', label: S.permissionContinue, primary: true },
          ],
          cancelId: 'cancel',
        });
        if (action !== 'continue') return false;
        permission = await host().ensureWritable(binding);
      }
      if (permission !== 'granted') throw new DOMException('Permission denied', 'NotAllowedError');
      for (;;) {
        const onDisk = await host()
          .stat(binding)
          .catch((error: unknown) => {
            if (error instanceof FileMissingError) return null;
            throw error;
          });
        if (onDisk && (onDisk.size !== doc.fileSize || onDisk.modifiedMs !== doc.fileLastModified)) {
          const { action } = await this.ask({
            title: S.conflictTitle,
            body: S.conflictBody(doc.name),
            actions: [
              { id: 'cancel', label: S.cancel },
              ...(host().reread ? [{ id: 'reload', label: S.reload }] : []),
              { id: 'saveas', label: S.saveAs },
              { id: 'overwrite', label: S.overwrite, danger: true },
            ],
            cancelId: 'cancel',
          });
          if (action === 'cancel') return false;
          if (action === 'saveas') return this.saveAsPicker(doc, text, prepared);
          if (action === 'reload') return this.reload(doc, binding);
        }
        try {
          const { modifiedMs } = await host().write(binding, prepared.bytes, onDisk ?? 'missing');
          doc.markSaved({ ...prepared, text, fileLastModified: modifiedMs });
          this.notify('info', S.saved(doc.name));
          return true;
        } catch (error) {
          // Deleted, and it can't go back where it was, as when its folder has gone too.
          if (error instanceof FileMissingError && !onDisk) return this.saveAsPicker(doc, text, prepared);
          // It changed again after the check, so what the user just agreed to is out of date.
          if (!(error instanceof FileChangedError || error instanceof FileMissingError)) throw error;
        }
      }
    } catch (error) {
      if (error instanceof SaveCancelled) return false;
      return this.saveFailed(doc, text, prepared, error);
    }
  }

  /** Replaces the open content with the file's, after saying what that throws away. */
  private async reload(doc: OpenDoc, binding: FileBinding): Promise<boolean> {
    const { action } = await this.ask({
      title: S.reloadTitle(doc.name),
      body: S.reloadBody,
      actions: [
        { id: 'cancel', label: S.cancel },
        { id: 'reload', label: S.reload, danger: true },
      ],
      cancelId: 'cancel',
    });
    if (action !== 'reload') return false;
    try {
      const { bytes, revision } = await host().reread!(binding);
      await doc.reload(bytes, revision);
      this.reportMalformed(doc);
    } catch (error) {
      console.error(error);
      this.notify('error', S.readFailed(doc.name));
    }
    return false;
  }

  /** The file stays unsaved and its recovery data stays, with a way to get the content out. */
  private async saveFailed(
    doc: OpenDoc,
    text: string,
    prepared: { bytes: Uint8Array; encoding: EncodingName; hasBom: boolean },
    error: unknown,
  ): Promise<boolean> {
    console.error(error);
    const reason = error instanceof Error ? error.message : String(error);
    const { action } = await this.ask({
      title: S.saveFailedTitle,
      body: S.saveFailedBody(doc.name, reason),
      actions: [
        { id: 'cancel', label: S.cancel },
        { id: 'saveas', label: S.saveAs, primary: !host().canDownload },
        ...(host().canDownload ? [{ id: 'download', label: S.download, primary: true }] : []),
      ],
      cancelId: 'cancel',
    });
    if (action === 'saveas') return this.saveAsPicker(doc, text, prepared);
    if (action === 'download') await host().exportCopy(doc.name, prepared.bytes);
    return false;
  }

  // ---- Files on disk ----

  /** One file at a time and never overlapping, so that a slow disk can't pile up requests. */
  private async checkFiles(): Promise<void> {
    if (this.checkingFiles || document.visibilityState !== 'visible') return;
    this.checkingFiles = true;
    try {
      for (const doc of this.docs.slice()) await this.checkFile(doc);
    } finally {
      this.checkingFiles = false;
    }
  }

  private async checkFile(doc: OpenDoc): Promise<void> {
    const { binding, fileLastModified } = doc;
    if (!binding) return;
    let missing = await isMissing(binding);
    if (missing && !doc.fileMissing) {
      // Some programs and sync tools remove a file for a moment while replacing it.
      await new Promise((resolve) => window.setTimeout(resolve, FILE_RECHECK_MS));
      missing = await isMissing(binding);
    }
    // A save that finished in the meantime has made this answer out of date.
    if (missing === null || doc.closed || doc.binding !== binding || doc.fileLastModified !== fileLastModified) return;
    doc.setFileMissing(missing);
  }

  // ---- Closing ----

  /**
   * Resolves to false if the file stayed open, because of Cancel or a save that didn't happen. A
   * second request while the first is still deciding gets the first's answer, not a second dialog.
   */
  closeDoc(doc: OpenDoc): Promise<boolean> {
    let closing = this.closing.get(doc);
    if (!closing) {
      closing = this.askAndClose(doc).finally(() => this.closing.delete(doc));
      this.closing.set(doc, closing);
    }
    return closing;
  }

  private async askAndClose(doc: OpenDoc): Promise<boolean> {
    doc.flushEditors();
    if (doc.needsSaving()) {
      const { action } = await this.ask({
        title: doc.fileMissing ? S.closeMissingTitle(doc.name) : S.closeTitle(doc.name),
        body: doc.fileMissing ? S.closeMissingBody : S.closeBody,
        actions: [
          { id: 'cancel', label: S.cancel },
          { id: 'discard', label: S.dontSave },
          { id: 'save', label: host().canOverwrite ? S.save : S.download, primary: true },
        ],
        cancelId: 'cancel',
      });
      if (action === 'cancel') return false;
      if (action === 'save' && !(await this.save(doc))) return false;
    }
    const timer = this.persistTimers.get(doc);
    if (timer !== undefined) window.clearTimeout(timer);
    this.persistTimers.delete(doc);

    const index = this.docs.indexOf(doc);
    this.docs = this.docs.filter((d) => d !== doc);
    if (this.activeId === doc.id) {
      this.activeId = this.docs[Math.min(index, this.docs.length - 1)]?.id ?? null;
    }
    doc.destroy();
    this.bump();
    await doc.persistChain;
    await deleteRecord(doc.id);
    this.broadcast();
    requestAnimationFrame(() => this.active?.focus());
    return true;
  }

  /**
   * For quitting: asks about each unsaved file in turn, and stops at the first that stays open.
   * Unsaved files go first, so that a Cancel leaves the files nobody was asked about still open.
   */
  async closeAll(): Promise<boolean> {
    for (const doc of this.docs) doc.flushEditors();
    const unsavedFirst = [...this.docs.filter((d) => d.needsSaving()), ...this.docs.filter((d) => !d.needsSaving())];
    for (const doc of unsavedFirst) {
      if (doc.closed) continue;
      if (doc.needsSaving()) this.activate(doc.id);
      if (!(await this.closeDoc(doc))) return false;
    }
    return true;
  }

  // ---- Persistence ----

  private async writeRecord(record: DocumentRecord): Promise<void> {
    try {
      await putRecord(record);
      if (this.storageProblem) {
        this.storageProblem = false;
        this.bump();
      }
    } catch (error) {
      console.error(error);
      this.storageProblem = true;
      this.bump();
    }
  }

  private schedulePersist(doc: OpenDoc): void {
    const existing = this.persistTimers.get(doc);
    if (existing !== undefined) window.clearTimeout(existing);
    let delay = PERSIST_DEBOUNCE_MS;
    const maxWait = host().persistMaxWaitMs;
    if (maxWait !== undefined) {
      const since = this.unpersistedSince.get(doc) ?? Date.now();
      this.unpersistedSince.set(doc, since);
      delay = Math.min(delay, Math.max(0, since + maxWait - Date.now()));
    }
    this.persistTimers.set(
      doc,
      window.setTimeout(() => this.persistNow(doc), delay),
    );
  }

  private persistNow(doc: OpenDoc): void {
    this.persistTimers.delete(doc);
    this.unpersistedSince.delete(doc);
    if (doc.closed) return;
    // A new file nobody has typed in yet has nothing worth recovering.
    if (doc.isNew && !doc.isDirty()) {
      doc.persistChain = doc.persistChain.then(() => deleteRecord(doc.id)).catch(() => undefined);
      return;
    }
    const record = doc.toRecord(sessionId);
    doc.persistChain = doc.persistChain.then(() => this.writeRecord(record));
  }

  /** Resolves once everything typed so far is in the recovery store. */
  flushPersistence(): Promise<void> {
    for (const doc of this.docs) doc.rendered?.flushEdit();
    for (const doc of Array.from(this.persistTimers.keys())) {
      window.clearTimeout(this.persistTimers.get(doc));
      this.persistNow(doc);
    }
    return Promise.all(this.docs.map((doc) => doc.persistChain)).then(() => undefined);
  }

  // ---- Recovery ----

  private broadcast(): void {
    this.channel?.postMessage('changed');
  }

  async refreshRecovery(): Promise<void> {
    const live = await liveSessions();
    const records = await allRecords();
    for (const record of records) {
      if (record.sessionId === sessionId || !live.has(record.sessionId) || this.watched.has(record.sessionId)) continue;
      this.watched.add(record.sessionId);
      watchSession(record.sessionId, () => {
        window.setTimeout(() => void this.refreshRecovery(), 50);
        window.setTimeout(() => void this.refreshRecovery(), 500);
      });
    }
    // Files a live page is reopening from its last session aren't anyone's to recover.
    const reserved = await reservedRecords(live);
    let abandoned = records.filter((r) => !live.has(r.sessionId) && !reserved.has(r.id));
    const evicted = selectEvictions(abandoned, MAX_RECOVERY_ENTRIES);
    if (evicted.length > 0) {
      await deleteAbandoned(live, new Set(evicted.map((r) => r.id)));
      const gone = new Set(evicted.map((r) => r.id));
      abandoned = abandoned.filter((r) => !gone.has(r.id));
    }
    this.recovery = abandoned
      .map(({ originalBytes: _b, currentText, lastSavedText: _l, handle: _h, nativePath: _p, nativeTicket: _t, ...entry }) => ({
        ...entry,
        fileSize: new Blob([currentText]).size,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    this.bump();
  }

  private async findRecord(id: string): Promise<DocumentRecord | undefined> {
    return (await allRecords()).find((r) => r.id === id);
  }

  async restore(id: string): Promise<void> {
    const live = await liveSessions();
    const entry = this.recovery.find((r) => r.id === id);
    const record = await claimRecord(id, sessionId, live);
    if (!record) {
      this.notify('error', S.restoreFailed(entry?.name ?? ''));
      await this.refreshRecovery();
      return;
    }
    const doc = await OpenDoc.create(this.initFromRecord(record));
    this.markMissingIfLeftSo(doc, record);
    this.addDoc(doc);
    this.reportMalformed(doc);
    await this.refreshRecovery();
    this.broadcast();
    if (this.recovery.length === 0) this.recoveryDialogOpen = false;
    this.bump();
  }

  async restoreAll(): Promise<void> {
    for (const entry of this.recovery.slice()) await this.restore(entry.id);
  }

  async downloadCopy(id: string): Promise<void> {
    const record = await this.findRecord(id);
    if (!record) return;
    let bytes: Uint8Array;
    if (record.currentText !== record.lastSavedText) {
      const prepared = await this.prepareBytes(record.currentText, record.encoding as EncodingName, record.hasBom);
      if (!prepared) return;
      bytes = prepared.bytes;
    } else {
      bytes = new Uint8Array(record.originalBytes);
    }
    try {
      await host().exportCopy(record.name, bytes);
    } catch (error) {
      console.error(error);
      this.notify('error', S.saveFailedTitle);
    }
  }

  async discard(id: string): Promise<void> {
    const entry = this.recovery.find((r) => r.id === id);
    if (entry?.hasUnsavedChanges) {
      const { action } = await this.ask({
        title: S.discardTitle(entry.name),
        body: S.discardBody,
        actions: [
          { id: 'cancel', label: S.cancel },
          { id: 'discard', label: S.discard, danger: true },
        ],
        cancelId: 'cancel',
      });
      if (action !== 'discard') return;
    }
    const live = await liveSessions();
    await deleteAbandoned(live, new Set([id]), await reservedRecords(live));
    await this.refreshRecovery();
    this.broadcast();
  }

  async clearAllRecovery(): Promise<void> {
    const { action } = await this.ask({
      title: S.clearAllTitle,
      body: S.clearAllBody,
      actions: [
        { id: 'cancel', label: S.cancel },
        { id: 'clear', label: S.clearAll, danger: true },
      ],
      cancelId: 'cancel',
    });
    if (action !== 'clear') return;
    const live = await liveSessions();
    await deleteAbandoned(live, undefined, await reservedRecords(live));
    // So that nothing reopens by itself next time either.
    await clearAbandonedSessions();
    await this.refreshRecovery();
    this.broadcast();
    this.recoveryDialogOpen = false;
    this.bump();
  }

  // ---- Reopen, revert, copy ----

  async reopenWith(doc: OpenDoc, encoding: EncodingName): Promise<void> {
    if (doc.isDirty()) {
      const { action } = await this.ask({
        title: S.reopenTitle,
        body: S.reopenBody(ENCODING_LABELS[encoding]),
        actions: [
          { id: 'cancel', label: S.cancel },
          { id: 'reopen', label: S.reopenAction, danger: true },
        ],
        cancelId: 'cancel',
      });
      if (action !== 'reopen') return;
    }
    await doc.reopenAs(encoding);
  }

  async revert(doc: OpenDoc): Promise<void> {
    const { action } = await this.ask({
      title: S.revertTitle,
      body: S.revertBody,
      actions: [
        { id: 'cancel', label: S.cancel },
        { id: 'revert', label: S.revertAction, danger: true },
      ],
      cancelId: 'cancel',
    });
    if (action === 'revert') doc.revert();
  }

  async copy(html: string | null, plain: string): Promise<void> {
    try {
      await writeClipboard(html, plain);
      this.notify('info', S.copied);
    } catch (error) {
      console.error(error);
      this.notify('error', S.copyFailed);
    }
  }

  async copySource(doc: OpenDoc): Promise<void> {
    doc.flushEditors();
    await this.copy(null, doc.currentText());
  }

  async copyRendered(doc: OpenDoc): Promise<void> {
    const dom = doc.rendered?.dom;
    if (!dom) return;
    await this.copy(dom.innerHTML, dom.innerText);
  }

  async copyValues(values: string[][]): Promise<void> {
    await this.copy(toHtmlTable(values), toTsv(values));
  }
}

export const ws = new Workspace();
