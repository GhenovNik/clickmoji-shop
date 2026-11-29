# batch-123 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-123.png`.

| Ячейка | Товар               | English       | Категория       | Действие                   |
| ------ | ------------------- | ------------- | --------------- | -------------------------- |
| 1      | Пищевая плёнка      | Plastic wrap  | Товары для дома | картинка для существующего |
| 2      | Подарочная упаковка | Gift Wrap     | Товары для дома | картинка для существующего |
| 3      | Растение            | Plant         | Товары для дома | картинка для существующего |
| 4      | Салфетки            | Napkins       | Товары для дома | картинка для существующего |
| 5      | Свечи               | Candles       | Товары для дома | картинка для существующего |
| 6      | Спички              | Matches       | Товары для дома | картинка для существующего |
| 7      | Фольга              | Aluminum foil | Товары для дома | картинка для существующего |
| 8      | Бинт                | Gauze roll    | Аптека          | картинка для существующего |
| 9      | Витамины            | Vitamins      | Аптека          | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Пищевая плёнка» — plastic wrap; 2) «Подарочная упаковка» — gift wrap; 3) «Растение» — plant
Row 2: 4) «Салфетки» — napkins; 5) «Свечи» — candles; 6) «Спички» — matches
Row 3: 7) «Фольга» — aluminum foil; 8) «Бинт» — gauze roll; 9) «Витамины» — vitamins
```
