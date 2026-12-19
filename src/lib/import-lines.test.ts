import { describe, expect, it } from 'vitest';
import { parseImportLine, parseImportText } from './import-lines';

describe('parseImportLine (AGE-1979, FR-9)', () => {
  it.each([
    ['Кефир 1,5 л', 'Кефир', '1,5 л'],
    ['- Молоко 2L', 'Молоко', '2L'],
    ['1. Помидоры 500г', 'Помидоры', '500г'],
    ['2) [ ] Сыр моцарелла', 'Сыр моцарелла', undefined],
    ['Сливки 20% (для супа)', 'Сливки', '20%, для супа'],
    ['молоко, 2 шт', 'Молоко', '2 шт'],
    ['молоко 2', 'Молоко', '2'],
    ['Milk x2', 'Milk', '2'],
    ['Молоко,', 'Молоко', undefined],
    ['творог (5%, 200 г)', 'Творог', '5%, 200 г'],
    ['2 шт', '2 шт', '2 шт'],
  ])('reads "%s" as one product', (text, name, note) => {
    const line = parseImportLine(text);
    expect(line).toMatchObject({ text, name, parts: [] });
    expect(line.note).toBe(note);
  });

  it.each([
    ['молоко, хлеб', [['Молоко'], ['Хлеб']]],
    ['молоко; хлеб 2 шт', [['Молоко'], ['Хлеб', '2 шт']]],
    ['кефир 1,5 л, хлеб', [['Кефир', '1,5 л'], ['Хлеб']]],
    [
      '- молоко, 2 шт, хлеб (белый, свежий);',
      [
        ['Молоко', '2 шт'],
        ['Хлеб', 'белый, свежий'],
      ],
    ],
    ['Сок яблочный, осветлённый', [['Сок яблочный'], ['Осветлённый']]],
  ])('keeps the whole line and its parts for "%s"', (text, parts) => {
    const line = parseImportLine(text);
    expect(line.text).toBe(text);
    expect(line.parts.map(({ name, note }) => (note ? [name, note] : [name]))).toEqual(parts);
  });

  it('reads a part the same way when it becomes a line of its own', () => {
    for (const part of parseImportLine('молоко, 2 шт; хлеб 1,5 кг; сыр').parts) {
      expect(parseImportLine(part.text)).toEqual({ ...part, parts: [] });
    }
  });

  it('drops only lines without a letter', () => {
    const lines = parseImportText('Молоко 2 шт\r\n\n---\n 12 \nХлеб');
    expect(lines.map(({ text }) => text)).toEqual(['Молоко 2 шт', 'Хлеб']);
  });
});
