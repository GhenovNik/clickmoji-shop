# batch-159 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-159.png`.

| Ячейка | Товар             | English      | Категория | Действие                   |
| ------ | ----------------- | ------------ | --------- | -------------------------- |
| 1      | Зубная нить       | Dental floss | Аптека    | картинка для существующего |
| 2      | Зубная паста      | Toothpaste   | Аптека    | картинка для существующего |
| 3      | Зубная щетка      | Toothbrush   | Аптека    | картинка для существующего |
| 4      | Крем              | Cream        | Аптека    | картинка для существующего |
| 5      | Крем для лица     | Face cream   | Аптека    | картинка для существующего |
| 6      | Медицинские маски | Face masks   | Аптека    | картинка для существующего |
| 7      | Пластырь          | Bandage      | Аптека    | картинка для существующего |
| 8      | Таблетки          | Pills        | Аптека    | картинка для существующего |
| 9      | Термометр         | Thermometer  | Аптека    | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Зубная нить» — dental floss; 2) «Зубная паста» — toothpaste; 3) «Зубная щетка» — toothbrush
Row 2: 4) «Крем» — cream; 5) «Крем для лица» — face cream; 6) «Медицинские маски» — face masks
Row 3: 7) «Пластырь» — bandage; 8) «Таблетки» — pills; 9) «Термометр» — thermometer
```
