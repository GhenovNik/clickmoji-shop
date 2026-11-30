# batch-111 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-111.png`.

| Ячейка | Товар               | English           | Категория         | Действие                   |
| ------ | ------------------- | ----------------- | ----------------- | -------------------------- |
| 1      | Слива               | Plum              | Фрукты            | картинка для существующего |
| 2      | Смородина           | Currants          | Фрукты            | картинка для существующего |
| 3      | Фейхоа              | Feijoa            | Фрукты            | картинка для существующего |
| 4      | Хурма               | Persimmon         | Фрукты            | картинка для существующего |
| 5      | Черника             | Blueberry         | Фрукты            | картинка для существующего |
| 6      | Яблоко              | Apple             | Фрукты            | картинка для существующего |
| 7      | Брынза              | Feta cheese       | Молочные продукты | картинка для существующего |
| 8      | Глазированный сырок | Glazed curd snack | Молочные продукты | картинка для существующего |
| 9      | Йогурт              | Yogurt            | Молочные продукты | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Слива» — plum; 2) «Смородина» — a cluster of blackcurrants; 3) «Фейхоа» — feijoa
Row 2: 4) «Хурма» — persimmon; 5) «Черника» — blueberry; 6) «Яблоко» — apple
Row 3: 7) «Брынза» — a white block of feta; 8) «Глазированный сырок» — a small chocolate-glazed curd bar; 9) «Йогурт» — yogurt
```
