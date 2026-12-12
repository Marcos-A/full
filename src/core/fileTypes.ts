export type DocKind = 'csv' | 'markdown' | 'text';

export const SUPPORTED_EXTENSIONS = ['.csv', '.tsv', '.tab', '.psv', '.md', '.markdown', '.txt'];

/** Tab- and pipe-separated files are tables too, and their extension says which delimiter they use. */
const TABLE_DELIMITERS = new Map<string, string | null>([
  ['csv', null],
  ['tsv', '\t'],
  ['tab', '\t'],
  ['psv', '|'],
]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

export function kindFromName(name: string): DocKind | null {
  const extension = extensionOf(name);
  if (TABLE_DELIMITERS.has(extension)) return 'csv';
  if (extension === 'md' || extension === 'markdown') return 'markdown';
  if (extension === 'txt') return 'text';
  return null;
}

/** The delimiter a table's name promises, or null where it's for the content to say, as in a .csv. */
export function delimiterForName(name: string): string | null {
  return TABLE_DELIMITERS.get(extensionOf(name)) ?? null;
}

/** "notes." and ".env" have none: nothing follows the dot, or nothing comes before it. */
export function hasExtension(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1;
}

/** HTML opens as code, with a read-only preview beside it on request. */
export function isHtmlName(name: string): boolean {
  return /\.html?$/i.test(name);
}
