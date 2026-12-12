import { columnTypes, DecimalMark, parseNumber } from '../export/xlsx';

/**
 * The order of a table's rows sorted by one column, as Excel sorts: numbers before text, text
 * ignoring case and accents with the numbers inside it in order ("item 2" before "item 10"), and
 * empty cells last either way. Rows that tie keep their order. Loaded with import() when a sort
 * is asked for, as it brings the number reading of the Excel export with it.
 *
 * Numbers are read as the export reads them, so `1.234,5` in a Spanish file sorts as a number.
 * Returns, for each new position, the index in `values` of the row that goes there.
 */
export function sortOrder(values: readonly string[], descending: boolean, delimiter: string, language?: string): number[] {
  const localeDecimal: DecimalMark = (1.5).toLocaleString().includes(',') ? ',' : '.';
  const type = columnTypes(values.map((value) => [value]), false, delimiter, localeDecimal)[0];
  const mark: DecimalMark = type?.numeric ? type.mark : delimiter === ';' ? ',' : localeDecimal;
  const collator = new Intl.Collator(language, { numeric: true, sensitivity: 'base' });
  const direction = descending ? -1 : 1;

  // 0 for a number, 1 for text, 2 for empty: the kind decides before the value does.
  const keys = values.map((value) => {
    const trimmed = value.trim();
    if (trimmed === '') return { kind: 2, number: 0, text: '' };
    const number = parseNumber(trimmed, mark);
    return number ? { kind: 0, number: Number(number.value), text: '' } : { kind: 1, number: 0, text: value };
  });
  const order = values.map((_, i) => i);
  order.sort((a, b) => {
    const x = keys[a];
    const y = keys[b];
    if (x.kind === 2 || y.kind === 2) return x.kind === y.kind ? 0 : x.kind === 2 ? 1 : -1;
    if (x.kind !== y.kind) return (x.kind - y.kind) * direction;
    const compared = x.kind === 0 ? x.number - y.number : collator.compare(x.text, y.text);
    return compared * direction;
  });
  return order;
}
