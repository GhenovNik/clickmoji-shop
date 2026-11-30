# batch-120 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-120.png`.

| Ячейка | Товар        | English      | Категория     | Действие                   |
| ------ | ------------ | ------------ | ------------- | -------------------------- |
| 1      | Пиво         | Beer         | Напитки       | картинка для существующего |
| 2      | Сок          | Juice        | Напитки       | картинка для существующего |
| 3      | Томатный сок | Tomato juice | Напитки       | картинка для существующего |
| 4      | Чай          | Tea          | Напитки       | картинка для существующего |
| 5      | Шампанское   | Champagne    | Напитки       | картинка для существующего |
| 6      | Яблочный сок | Apple juice  | Напитки       | картинка для существующего |
| 7      | Ведро        | Bucket       | Бытовая химия | картинка для существующего |
| 8      | Веник        | Broom        | Бытовая химия | картинка для существующего |
| 9      | Губка        | Sponge       | Бытовая химия | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Пиво» — beer; 2) «Сок» — juice; 3) «Томатный сок» — tomato juice
Row 2: 4) «Чай» — tea; 5) «Шампанское» — champagne; 6) «Яблочный сок» — apple juice
Row 3: 7) «Ведро» — bucket; 8) «Веник» — broom; 9) «Губка» — sponge
```
