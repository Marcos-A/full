import { describe, expect, it } from 'vitest';
import { convertText, detectDelimiter, encodeField, fieldValue, looksTabDelimited, parseCsv, serializeCsv } from '../../src/core/csv';
import { sortOrder } from '../../src/core/csvSort';
import { CsvModel } from '../../src/core/csvModel';
import { fillSelection, parseTsv, toHtmlTable, toTsv } from '../../src/core/clipboardTable';
import { joinRects, withoutCell, withoutWholeLine } from '../../src/core/cellRanges';
import { containsLine, countLines, expandRanges, mergeRanges, RowLayout, withoutLine } from '../../src/core/gridLines';

const model = (text: string, delimiter = ';', eol = '\r\n') => {
  const { rows, error } = parseCsv(text, delimiter);
  expect(error).toBeNull();
  return new CsvModel(rows, delimiter, eol);
};

describe('tokenizer', () => {
  it.each([
    ['plain', 'a,b\n1,2\n'],
    ['no final newline', 'a,b\n1,2'],
    ['CRLF', 'a,b\r\n1,2\r\n'],
    ['mixed endings', 'a,b\r\n1,2\n3,4\r5,6'],
    ['quoted delimiter and newline', '"a,b","c\r\nd"\n"e""f",g\n'],
    ['blank lines', 'a\n\n\nb\n'],
    ['trailing delimiter', 'a,b,\n'],
    ['delimiter at very end', 'a,'],
    ['short and long rows', 'a,b,c\n1\n1,2,3,4\n'],
    ['stray quote inside a field', 'ab"c,d\n'],
    ['empty', ''],
    ['only a newline', '\n'],
  ])('is lossless: %s', (_name, text) => {
    const { rows, error } = parseCsv(text, ',');
    expect(error).toBeNull();
    expect(serializeCsv(rows, ',')).toBe(text);
  });

  it('reads values without converting them', () => {
    const { rows } = parseCsv('007;1,50;=SUM(A1);"say ""hi"""\n', ';');
    expect(rows[0].fields.map(fieldValue)).toEqual(['007', '1,50', '=SUM(A1)', 'say "hi"']);
  });

  it('reports unterminated quotes with a line number', () => {
    expect(parseCsv('a,b\n"open,c\nd\n', ',').error).toEqual({ kind: 'unterminated-quote', line: 2 });
  });

  it('reports text after a closing quote', () => {
    expect(parseCsv('"a"b,c\n', ',').error?.kind).toBe('text-after-quote');
  });
});

describe('delimiter detection', () => {
  it.each([
    ['comma', 'a,b,c\n1,2,3\n', ','],
    ['tab', 'a\tb\n1\t2\n', '\t'],
    ['pipe', 'a|b\n1|2\n', '|'],
    ['Spanish Excel with comma decimals', 'Nom;Preu\nJoan;1,50\nMaria;2,75\nPere;3,00\n', ';'],
    ['semicolons when every value has a decimal comma', '1,50;2,50\n3,50;4,50\n', ';'],
    ['ignores delimiters inside quotes', '"a;b;c",d\n"e;f;g",h\n', ','],
    ['single column', 'one\ntwo\n', ','],
  ])('%s', (_name, text, expected) => {
    expect(detectDelimiter(text)).toBe(expected);
  });
});

describe('editing preserves everything else', () => {
  const fixture = 'nom;"preu";data\r\n"Joan";1,50;007\r\nMaria;"2,75";=SUM(A1)\r\n';

  it('changes only the edited field', () => {
    const m = model(fixture);
    m.setCell(1, 2, '008');
    expect(m.text()).toBe('nom;"preu";data\r\n"Joan";1,50;008\r\nMaria;"2,75";=SUM(A1)\r\n');
  });

  it('keeps a quoted field quoted, and only quotes a plain one if it must', () => {
    expect(encodeField('x', '"old"', ';')).toBe('"x"');
    expect(encodeField('x', 'old', ';')).toBe('x');
    expect(encodeField('a;b', 'old', ';')).toBe('"a;b"');
    expect(encodeField('a"b', 'old', ';')).toBe('"a""b"');
    expect(encodeField('a\nb', 'old', ';')).toBe('"a\nb"');
  });

  it('a no-op edit leaves the raw field alone', () => {
    const m = model('"a";"b"\n');
    m.setCell(0, 0, 'a');
    expect(m.canUndo).toBe(false);
    expect(m.text()).toBe('"a";"b"\n');
  });

  it('does not write missing cells unless they are filled, then pads only as needed', () => {
    const m = model('a;b;c;d\n1\n', ';', '\n');
    m.setCell(1, 3, '');
    expect(m.text()).toBe('a;b;c;d\n1\n');
    m.setCell(1, 2, 'x');
    expect(m.text()).toBe('a;b;c;d\n1;;x\n');
  });

  it('adding a column leaves existing fields byte-identical', () => {
    const m = model('"a";b\n1;"2"\n');
    m.insertColumns(1, 1);
    expect(m.text()).toBe('"a";;b\n1;;"2"\n');
    m.undo();
    expect(m.text()).toBe('"a";b\n1;"2"\n');
  });

  it('deleting a column removes only that column', () => {
    const m = model('a;"b";c\n1;2;3\n');
    m.deleteColumns(1, 1);
    expect(m.text()).toBe('a;c\n1;3\n');
  });

  it('inserting and deleting rows keeps the no-final-newline state', () => {
    const m = model('a;b\n1;2', ';', '\n');
    m.insertRows(2, 1);
    expect(m.text()).toBe('a;b\n1;2\n;');
    m.deleteRows(2, 2);
    expect(m.text()).toBe('a;b\n1;2');
    m.undo();
    m.undo();
    expect(m.text()).toBe('a;b\n1;2');
  });

  it('inserting rows at the end keeps a final newline', () => {
    const m = model('a;b\n', ';', '\n');
    m.insertRows(1, 2);
    expect(m.text()).toBe('a;b\n;\n;\n');
  });

  it('pasting fills from a cell and grows the table as one undo step', () => {
    const before = 'a;b\n1;2';
    const m = model(before, ';', '\n');
    m.setRange(1, 1, [['x', 'y'], ['p', 'q']]);
    expect(m.text()).toBe('a;b\n1;x;y\n;p;q');
    expect(m.rows.length).toBe(3);
    m.undo();
    expect(m.text()).toBe(before);
    m.redo();
    expect(m.text()).toBe('a;b\n1;x;y\n;p;q');
  });

  it('a paste into separated changes keeps unchanged rows untouched', () => {
    const m = model('a;b\n"x";2\nc;d\n', ';', '\n');
    m.setRange(0, 0, [['A'], ['x'], ['C']]);
    expect(m.text()).toBe('A;b\n"x";2\nC;d\n');
    m.undo();
    expect(m.text()).toBe('a;b\n"x";2\nc;d\n');
  });

  it('typed line breaks follow the file style', () => {
    const m = model('a;b\r\n');
    m.setCell(0, 0, 'x\ny');
    expect(m.text()).toBe('"x\r\ny";b\r\n');
  });

  it('survives undo and redo across a 100,000-row table', () => {
    const text = 'a;b\n'.repeat(100_000);
    const m = model(text, ';', '\n');
    m.insertColumns(0, 1);
    expect(m.rows[99_999].fields.length).toBe(3);
    m.undo();
    expect(m.text()).toBe(text);
  });

  describe('moving rows', () => {
    it('moves up and down, keeping raw fields', () => {
      const m = model('"a";b\n"c";d\ne;"f"\n', ';', '\n');
      expect(m.moveRows(2, 2, 0)).toBe(0);
      expect(m.text()).toBe('e;"f"\n"a";b\n"c";d\n');
      m.undo();
      expect(m.moveRows(0, 0, 3)).toBe(2);
      expect(m.text()).toBe('"c";d\ne;"f"\n"a";b\n');
    });
    it('moves a range', () => {
      const m = model('1\n2\n3\n4\n', ';', '\n');
      expect(m.moveRows(1, 2, 4)).toBe(2);
      expect(m.text()).toBe('1\n4\n2\n3\n');
    });
    it('keeps the no-final-newline state whichever row ends up last', () => {
      const before = 'a\r\nb\r\nc';
      const m = model(before);
      m.moveRows(2, 2, 0);
      expect(m.text()).toBe('c\r\na\r\nb');
      m.undo();
      expect(m.text()).toBe(before);
      m.moveRows(0, 0, 3);
      expect(m.text()).toBe('b\r\nc\r\na');
    });
    it('is a no-op when dropped where it already is, or out of range', () => {
      const m = model('1\n2\n3\n', ';', '\n');
      for (const target of [1, 2, -1, 4]) expect(m.moveRows(1, 1, target)).toBeNull();
      expect(m.canUndo).toBe(false);
    });
  });

  describe('moving columns', () => {
    it('moves left and right, keeping raw fields', () => {
      const m = model('"a";b;c\n1;"2";3\n', ';', '\n');
      expect(m.moveColumns(2, 2, 0)).toBe(0);
      expect(m.text()).toBe('c;"a";b\n3;1;"2"\n');
      m.undo();
      expect(m.moveColumns(0, 0, 3)).toBe(2);
      expect(m.text()).toBe('b;c;"a"\n"2";3;1\n');
      m.undo();
      expect(m.text()).toBe('"a";b;c\n1;"2";3\n');
    });
    it('moves a range', () => {
      const m = model('a;b;c;d\n', ';', '\n');
      expect(m.moveColumns(0, 1, 3)).toBe(1);
      expect(m.text()).toBe('c;a;b;d\n');
    });
    it('leaves rows too short to be affected, and pads others only as far as needed', () => {
      const m = model('a;b;c;d\n1\n1;2;3\n\n', ';', '\n');
      m.moveColumns(2, 2, 4);
      expect(m.text()).toBe('a;b;d;c\n1\n1;2;;3\n\n');
    });
    it('is a no-op when dropped where it already is', () => {
      const m = model('a;b;c\n', ';', '\n');
      for (const target of [1, 2, -1, 4]) expect(m.moveColumns(1, 1, target)).toBeNull();
    });
  });

  it('reparsing with another delimiter is lossless', () => {
    const m = model('a,b;c\n');
    expect(m.reparseWith(',')).toBe(true);
    expect(m.columnCount).toBe(2);
    expect(m.text()).toBe('a,b;c\n');
  });
});

describe('clipboard tables', () => {
  it('writes tab-separated text with quoting', () => {
    expect(toTsv([['a', 'b\tc'], ['d"e', 'f\ng']])).toBe('a\t"b\tc"\r\n"d""e"\t"f\ng"');
  });
  it('escapes HTML: cell values are never markup', () => {
    expect(toHtmlTable([['<img onerror=x>', 'a&b']])).toBe('<table><tr><td>&lt;img onerror=x&gt;</td><td>a&amp;b</td></tr></table>');
  });
  it.each([
    ['a\tb\r\nc\td\r\n', [['a', 'b'], ['c', 'd']]],
    ['a\tb\nc\td', [['a', 'b'], ['c', 'd']]],
    ['"x\ny"\t"q""r"\n', [['x\ny', 'q"r']]],
    ['a\t\tb', [['a', '', 'b']]],
    ['a\t', [['a', '']]],
    ['one', [['one']]],
    ['5" disk\tb', [['5" disk', 'b']]],
    ['"open\tb', [['"open', 'b']]],
  ])('parses %j', (input, expected) => {
    expect(parseTsv(input)).toEqual(expected);
  });
  it('round trips', () => {
    const values = [['a', 'b\tc'], ['d"e', 'f\ng']];
    expect(parseTsv(toTsv(values))).toEqual(values);
  });
});

describe('pasting into a selection', () => {
  it('one value fills every selected cell', () => {
    expect(fillSelection([['x']], 2, 3)).toEqual([['x', 'x', 'x'], ['x', 'x', 'x']]);
  });
  it('a block repeats when whole copies fit both ways', () => {
    expect(fillSelection([['a', 'b']], 2, 4)).toEqual([['a', 'b', 'a', 'b'], ['a', 'b', 'a', 'b']]);
    expect(fillSelection([['a'], ['b']], 4, 1)).toEqual([['a'], ['b'], ['a'], ['b']]);
  });
  it('a block goes in once when it does not fit a whole number of times', () => {
    const block = [['a', 'b'], ['c', 'd']];
    expect(fillSelection(block, 3, 2)).toBe(block);
    expect(fillSelection(block, 1, 1)).toBe(block);
    expect(fillSelection(block, 2, 2)).toBe(block);
  });
  it('ragged rows fill out to the widest', () => {
    expect(fillSelection([['a', 'b'], ['c']], 2, 4)).toEqual([['a', 'b', 'a', 'b'], ['c', '', 'c', '']]);
  });
});

describe('selected lines', () => {
  it('joins overlapping and touching ranges, in order', () => {
    expect(mergeRanges([{ from: 5, to: 6 }, { from: 0, to: 1 }, { from: 2, to: 2 }, { from: 6, to: 8 }])).toEqual([
      { from: 0, to: 2 },
      { from: 5, to: 8 },
    ]);
  });

  it('takes one line out of a range', () => {
    expect(withoutLine([{ from: 1, to: 3 }], 2)).toEqual([{ from: 1, to: 1 }, { from: 3, to: 3 }]);
    expect(withoutLine([{ from: 1, to: 1 }], 1)).toEqual([]);
    expect(withoutLine([{ from: 1, to: 3 }], 7)).toEqual([{ from: 1, to: 3 }]);
  });

  it('counts and lists lines', () => {
    const ranges = [{ from: 0, to: 1 }, { from: 4, to: 4 }];
    expect(countLines(ranges)).toBe(3);
    expect(expandRanges(ranges)).toEqual([0, 1, 4]);
    expect(containsLine(ranges, 4)).toBe(true);
    expect(containsLine(ranges, 2)).toBe(false);
  });
});

describe('row layout', () => {
  const layout = new RowLayout(new Map([[2, 50], [5, 10]]), 0, 26);

  it('places rows after taller and shorter ones', () => {
    expect(layout.top(0)).toBe(0);
    expect(layout.top(2)).toBe(52);
    expect(layout.top(3)).toBe(102);
    expect(layout.top(6)).toBe(164);
  });

  it('finds the row under an offset', () => {
    expect(layout.rowAt(-5)).toBe(0);
    expect(layout.rowAt(51)).toBe(1);
    expect(layout.rowAt(52)).toBe(2);
    expect(layout.rowAt(101)).toBe(2);
    expect(layout.rowAt(102)).toBe(3);
    expect(layout.rowAt(154)).toBe(5);
    expect(layout.rowAt(164)).toBe(6);
  });

  it('measures from the first body row and ignores a pinned header', () => {
    const pinned = new RowLayout(new Map([[0, 80], [2, 52]]), 1, 26);
    expect(pinned.top(1)).toBe(0);
    expect(pinned.top(3)).toBe(78);
    expect(pinned.rowAt(30)).toBe(2);
  });
});

describe('transactions and row heights', () => {
  it('undoes everything in a transaction as one step', () => {
    const m = model('a;b\n1;2\n3;4\n');
    m.transaction(() => {
      m.deleteRows(2, 2);
      m.deleteRows(0, 0);
    });
    expect(m.text()).toBe('1;2\n');
    expect(m.undo()).toBe(true);
    expect(m.text()).toBe('a;b\n1;2\n3;4\n');
    expect(m.canUndo).toBe(false);
    expect(m.redo()).toBe(true);
    expect(m.text()).toBe('1;2\n');
  });

  it('leaves no undo step when a transaction changes nothing', () => {
    const m = model('a\n');
    m.transaction(() => undefined);
    expect(m.canUndo).toBe(false);
  });

  it('moves heights with their rows and shifts the rows after', () => {
    const m = model('a\nb\nc\nd\n');
    m.setRowHeights([[1, 60], [3, 40]]);
    m.insertRows(0, 2);
    expect([...m.rowHeights].sort()).toEqual([[3, 60], [5, 40]]);
    m.undo();
    expect(m.rowHeights.get(1)).toBe(60);
    m.moveRows(1, 1, 3);
    expect(m.rowHeights.get(2)).toBe(60);
    expect(m.rowHeights.has(1)).toBe(false);
    m.undo();
    expect(m.rowHeights.get(1)).toBe(60);
  });

  it('keeps a height through an edit, and brings it back when a deletion is undone', () => {
    const m = model('a\nb\nc\n');
    m.setRowHeights([[1, 60]]);
    m.setCell(1, 0, 'z');
    expect(m.rowHeights.get(1)).toBe(60);
    m.deleteRows(1, 1);
    expect(m.rowHeights.size).toBe(0);
    m.undo();
    expect(m.rowHeights.get(1)).toBe(60);
  });

  it('never writes heights to the file, and forgets them with a new delimiter', () => {
    const m = model('a;b\n1;2\n');
    m.setRowHeights([[1, 60]]);
    expect(m.text()).toBe('a;b\n1;2\n');
    m.reparseWith(',');
    expect(m.rowHeights.size).toBe(0);
  });
});

describe('undoing sizes', () => {
  const sized = (text = 'a;b;c\n1;2;3\n') => {
    const m = model(text);
    m.setColumnWidths([100, 110, 120]);
    return m;
  };

  it('takes a whole resize back in one step, however many sizes it went through', () => {
    const m = sized();
    const before = m.captureSizes([1]);
    m.setColumnWidths([150, 110, 120]);
    m.setColumnWidths([300, 110, 120]);
    m.setRowHeights([[1, 40]]);
    m.setRowHeights([[1, 90]]);
    m.commitSizes(before);
    expect(m.undo()).toBe(true);
    expect(m.columnWidths).toEqual([100, 110, 120]);
    expect(m.rowHeights.has(1)).toBe(false);
    expect(m.canUndo).toBe(false);
    expect(m.redo()).toBe(true);
    expect(m.columnWidths).toEqual([300, 110, 120]);
    expect(m.rowHeights.get(1)).toBe(90);
  });

  it('adds no step when nothing ended up different', () => {
    const m = sized();
    const before = m.captureSizes([0]);
    m.setColumnWidths([100, 110, 120]);
    m.commitSizes(before);
    expect(m.canUndo).toBe(false);
  });

  it('leaves the content and its text alone', () => {
    const m = sized();
    const version = m.contentVersion;
    const before = m.captureSizes();
    m.setColumnWidths([1, 2, 3]);
    m.commitSizes(before);
    m.undo();
    m.redo();
    expect(m.contentVersion).toBe(version);
  });

  it('joins repeated nudges with the same key, but not across anything else', () => {
    const m = sized();
    const nudge = (width: number) => {
      const before = m.captureSizes();
      m.setColumnWidths([width, 110, 120]);
      m.commitSizes(before, 'column:0:1');
    };
    nudge(116);
    nudge(132);
    m.setCell(1, 0, 'x');
    nudge(148);
    nudge(164);
    m.undo();
    expect(m.columnWidths[0]).toBe(132);
    m.undo();
    expect(m.value(1, 0)).toBe('1');
    m.undo();
    expect(m.columnWidths[0]).toBe(100);
    expect(m.canUndo).toBe(false);
  });

  it('removes a step when nudges cancel out', () => {
    const m = sized();
    for (const width of [116, 100]) {
      const before = m.captureSizes();
      m.setColumnWidths([width, 110, 120]);
      m.commitSizes(before, 'k');
    }
    expect(m.canUndo).toBe(false);
  });

  it('restores widths when a column insert, delete or move is undone', () => {
    const m = sized();
    m.insertColumns(1, 1);
    expect(m.columnWidths).toEqual([100, 120, 110, 120]);
    m.undo();
    expect(m.columnWidths).toEqual([100, 110, 120]);
    m.deleteColumns(0, 0);
    expect(m.columnWidths).toEqual([110, 120]);
    m.undo();
    expect(m.columnWidths).toEqual([100, 110, 120]);
    m.moveColumns(0, 0, 3);
    expect(m.columnWidths).toEqual([110, 120, 100]);
    m.undo();
    expect(m.columnWidths).toEqual([100, 110, 120]);
    m.redo();
    expect(m.columnWidths).toEqual([110, 120, 100]);
  });

  it('undoes separate column deletions together, widths included', () => {
    const m = sized();
    m.transaction(() => {
      m.deleteColumns(2, 2);
      m.deleteColumns(0, 0);
    });
    expect(m.columnWidths).toEqual([110]);
    m.undo();
    expect(m.columnWidths).toEqual([100, 110, 120]);
  });
});

describe('separate blocks of cells', () => {
  const value = (row: number, col: number) => `${row}${col}`;
  const rect = (top: number, left: number, bottom: number, right: number) => ({ top, left, bottom, right });

  it('puts blocks on the same rows side by side, left to right', () => {
    expect(joinRects([rect(1, 3, 2, 3), rect(1, 0, 2, 1)], value)).toEqual([
      ['10', '11', '13'],
      ['20', '21', '23'],
    ]);
  });

  it('stacks blocks in the same columns, top to bottom, and copies a repeated block once', () => {
    expect(joinRects([rect(4, 1, 4, 2), rect(0, 1, 0, 2), rect(4, 1, 4, 2)], value)).toEqual([
      ['01', '02'],
      ['41', '42'],
    ]);
  });

  it('refuses blocks that share neither their rows nor their columns', () => {
    expect(joinRects([rect(0, 0, 0, 0), rect(2, 2, 2, 2)], value)).toBeNull();
    expect(joinRects([rect(0, 0, 1, 0), rect(0, 2, 0, 2)], value)).toBeNull();
  });

  it('takes a cell out of every block that holds it, splitting them around it', () => {
    expect(withoutCell([rect(0, 0, 2, 2), rect(1, 1, 1, 1), rect(5, 5, 5, 5)], 1, 1)).toEqual([
      rect(0, 0, 0, 2),
      rect(1, 0, 1, 0),
      rect(1, 2, 1, 2),
      rect(2, 0, 2, 2),
      rect(5, 5, 5, 5),
    ]);
  });

  it('takes a line out of the whole-line blocks only', () => {
    const whole = (r: { left: number; right: number }) => r.left === 0 && r.right === 3;
    expect(withoutWholeLine([rect(0, 0, 4, 3), rect(2, 1, 2, 1)], 'row', 2, whole)).toEqual([
      rect(0, 0, 1, 3),
      rect(3, 0, 4, 3),
      rect(2, 1, 2, 1),
    ]);
  });
});

describe('tab-delimited text', () => {
  it.each([
    ['an Excel export', 'Name\tCity\tAge\nAnna\tVic\t34\nPere\t\t\n'],
    ['quoted line breaks', 'a\tb\n"one\ntwo"\tc\n'],
    ['one odd row in many', 'a\tb\n'.repeat(20) + 'trailing note\n'],
  ])('is %s', (_, text) => {
    expect(looksTabDelimited(text)).toBe(true);
  });

  it.each([
    ['prose', 'Dear Anna,\nThanks for the table.\n'],
    ['a single row', 'a\tb\tc\n'],
    ['indented code', '\tif (x) {\n\t\treturn;\n\t}\nx\n'],
    ['empty', ''],
  ])('is not %s', (_, text) => {
    expect(looksTabDelimited(text)).toBe(false);
  });
});

describe('converting the delimiter', () => {
  it('keeps every value, quoting only what needs it now', () => {
    const csv = model('a;b,c;"x;y"\r\n1\t2;"q""r";\r\n', ';');
    csv.convertTo('\t');
    expect(csv.text()).toBe('a\tb,c\t"x;y"\r\n"1\t2"\t"q""r"\t\r\n');
    expect(csv.delimiter).toBe('\t');
    expect(csv.canUndo).toBe(false);
    expect(parseCsv(csv.text(), '\t').rows.map((row) => row.fields.map(fieldValue))).toEqual([
      ['a', 'b,c', 'x;y'],
      ['1\t2', 'q"r', ''],
    ]);
  });

  it('converts text without a model, both ways, and refuses text it cannot read', () => {
    const tsv = convertText('name,note\n"Smith, J",a|b\n', ',', '\t');
    expect(tsv).toBe('name\tnote\n"Smith, J"\ta|b\n');
    expect(convertText(tsv!, '\t', '|')).toBe('name|note\n"Smith, J"|"a|b"\n');
    expect(convertText(convertText(tsv!, '\t', '|')!, '|', ',')).toBe('name,note\n"Smith, J","a|b"\n');
    expect(convertText('a,"b\n', ',', '\t')).toBeNull();
  });
});

describe('sorting by a column', () => {
  const sorted = (values: string[], descending = false, delimiter = ',') =>
    sortOrder([values], descending, delimiter, 'en').map((i) => values[i]);

  it('puts numbers in numeric order, before text, with empty cells last', () => {
    expect(sorted(['10', 'b', '', '9', 'A', '-1.5'])).toEqual(['-1.5', '9', '10', 'A', 'b', '']);
  });

  it('reverses numbers and text, and still leaves empty cells last', () => {
    expect(sorted(['10', 'b', '', '9', 'A'], true)).toEqual(['b', 'A', '10', '9', '']);
  });

  it('reads comma decimals in a semicolon file', () => {
    expect(sorted(['1,5', '10', '1.234,5', '2'], false, ';')).toEqual(['1,5', '2', '10', '1.234,5']);
  });

  it('orders text ignoring case and accents, with the numbers in it in order', () => {
    expect(sorted(['item 10', 'Item 2', 'éclair', 'eclair', 'zebra'])).toEqual(['éclair', 'eclair', 'Item 2', 'item 10', 'zebra']);
  });

  it('keeps tied rows in their order', () => {
    expect(sortOrder([['b', 'a', 'B', 'a']], false, ',', 'en')).toEqual([1, 3, 0, 2]);
  });

  it('moves whole rows, keeps line endings in place, and undoes in one step', () => {
    const csv = model('name;n\r\nb;2\r\na;10\r\nc;1', ';');
    const values = csv.rows.slice(1).map((_, i) => csv.value(i + 1, 1)!);
    expect(csv.reorderRows(1, sortOrder([values], false, ';', 'en'))).toBe(true);
    expect(csv.text()).toBe('name;n\r\nc;1\r\nb;2\r\na;10');
    csv.undo();
    expect(csv.text()).toBe('name;n\r\nb;2\r\na;10\r\nc;1');
    expect(csv.reorderRows(0, [0, 1, 2, 3])).toBe(false);
  });

  it('breaks ties with the next column, each read with its own type', () => {
    const country = ['Spain', 'France', 'spain', 'France', 'Spain'];
    const people = ['10', '9', '2', '', '1,5'];
    const rows = (order: number[]) => order.map((i) => `${country[i]} ${people[i]}`);
    expect(rows(sortOrder([country, people], false, ';', 'en'))).toEqual(['France 9', 'France ', 'Spain 1,5', 'spain 2', 'Spain 10']);
    expect(rows(sortOrder([country, people], true, ';', 'en'))).toEqual(['Spain 10', 'spain 2', 'Spain 1,5', 'France 9', 'France ']);
  });

  it('sorts empty cells in the first column by the next one, still last', () => {
    expect(sortOrder([['', 'b', '', 'a'], ['2', 'x', '1', 'y']], false, ',', 'en')).toEqual([3, 1, 2, 0]);
  });

  it('keeps rows that tie on every column in their order', () => {
    expect(sortOrder([['a', 'a', 'a'], ['1', '1', '0']], false, ',', 'en')).toEqual([2, 0, 1]);
    expect(sortOrder([], false, ',', 'en')).toEqual([]);
  });
});
