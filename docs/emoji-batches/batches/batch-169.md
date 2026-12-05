# batch-169 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-169.png`.

| Ячейка | Товар          | English         | Категория           | Действие                   |
| ------ | -------------- | --------------- | ------------------- | -------------------------- |
| 1      | Скумбрия       | Mackerel        | Рыба и морепродукты | картинка для существующего |
| 2      | Тилапия        | Tilapia         | Рыба и морепродукты | картинка для существующего |
| 3      | Треска         | Cod             | Рыба и морепродукты | картинка для существующего |
| 4      | Тунец          | Tuna            | Рыба и морепродукты | картинка для существующего |
| 5      | Устрицы        | Oysters         | Рыба и морепродукты | картинка для существующего |
| 6      | Форель         | Trout           | Рыба и морепродукты | картинка для существующего |
| 7      | Детская каша   | Baby Cereal     | Детское питание     | картинка для существующего |
| 8      | Детская смесь  | Baby Formula    | Детское питание     | картинка для существующего |
| 9      | Детский йогурт | Yogurt for kids | Детское питание     | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Скумбрия» — mackerel; 2) «Тилапия» — tilapia; 3) «Треска» — cod
Row 2: 4) «Тунец» — tuna; 5) «Устрицы» — oysters; 6) «Форель» — trout
Row 3: 7) «Детская каша» — baby cereal; 8) «Детская смесь» — baby formula; 9) «Детский йогурт» — yogurt for kids
```
