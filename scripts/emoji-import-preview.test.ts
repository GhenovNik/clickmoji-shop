// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { previewHtml, type PreviewRow } from './emoji-import';

// AGE-1465 #1: the preview says that a library record exists for a cell. Whether the apply uploads
// again depends on the cell's target (a refresh whose record belongs to another target uploads a new
// image), so the preview must not promise that nothing is uploaded.
const row = (over: Partial<PreviewRow> = {}): PreviewRow => ({
  ref: 'batch-101#1',
  name: 'Морковь',
  nameEn: 'Carrot',
  category: 'Овощи',
  ru: 'batch-101-1.webp',
  ruDetail: 4000,
  action: 'привязать к товару «Морковь»',
  stored: false,
  ...over,
});

describe('preview of a cell that has a library record (AGE-1465 #1)', () => {
  const options = { styleRefs: [], threshold: 10_000 };

  it('reports the record without promising that nothing is uploaded', () => {
    const html = previewHtml([row({ stored: true })], [], [], options);
    expect(html).toContain('в библиотеке есть запись этой ячейки');
    expect(html).not.toContain('повторной загрузки не будет');
    expect(html).not.toContain('no repeat upload');
  });

  it('says nothing about the library for a cell without a record', () => {
    const html = previewHtml([row()], [], [], options);
    expect(html).not.toContain('в библиотеке');
  });
});
