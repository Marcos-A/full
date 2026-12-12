import { columnTypes, DecimalMark, parseNumber } from '../export/xlsx';

/** 0 for a number, 1 for text, 2 for empty: the kind decides before the value does. */
interface ColumnKeys {
  kinds: Uint8Array;
  numbers: Float64Array;
  texts: string[];
}

function columnKeys(values: readonly string[], delimiter: string, localeDecimal: DecimalMark): ColumnKeys {
  const type = columnTypes(values.map((value) => [value]), false, delimiter, localeDecimal)[0];
  const mark: DecimalMark = type?.numeric ? type.mark : delimiter === ';' ? ',' : localeDecimal;
  const kinds = new Uint8Array(values.length);
  const numbers = new Float64Array(values.length);
  const texts: string[] = new Array(values.length);
  values.forEach((value, i) => {
    texts[i] = value;
    const trimmed = value.trim();
    if (trimmed === '') return void (kinds[i] = 2);
    const number = parseNumber(trimmed, mark);
    if (number) numbers[i] = Number(number.value);
    else kinds[i] = 1;
  });
  return { kinds, numbers, texts };
}

/**
 * The order of a table's rows sorted by one or more columns, as Excel sorts: numbers before text,
 * text ignoring case and accents with the numbers inside it in order ("item 2" before "item 10"),
 * and empty cells last either way. The first column decides, and each next one only breaks the
 * ties left by those before it. Rows that tie on all of them keep their order. Loaded with
 * import() when a sort is asked for, as it brings the number reading of the Excel export with it.
 *
 * `columns` holds each sort column's values, one per row. Numbers are read as the export reads
 * them, so `1.234,5` in a Spanish file sorts as a number. Returns, for each new position, the
 * index of the row that goes there.
 */
export function sortOrder(
  columns: readonly (readonly string[])[],
  descending: boolean,
  delimiter: string,
  language?: string,
): number[] {
  const localeDecimal: DecimalMark = (1.5).toLocaleString().includes(',') ? ',' : '.';
  const keys = columns.map((values) => columnKeys(values, delimiter, localeDecimal));
  const collator = new Intl.Collator(language, { numeric: true, sensitivity: 'base' });
  const direction = descending ? -1 : 1;

  const order = Array.from({ length: columns[0]?.length ?? 0 }, (_, i) => i);
  order.sort((a, b) => {
    for (const { kinds, numbers, texts } of keys) {
      const x = kinds[a];
      const y = kinds[b];
      let compared: number;
      if (x === 2 || y === 2) {
        // Empty cells go last whichever the direction.
        if (x !== y) return x === 2 ? 1 : -1;
        continue;
      }
      if (x !== y) compared = x - y;
      else compared = x === 0 ? numbers[a] - numbers[b] : collator.compare(texts[a], texts[b]);
      if (compared !== 0) return compared * direction;
    }
    return 0;
  });
  return order;
}
