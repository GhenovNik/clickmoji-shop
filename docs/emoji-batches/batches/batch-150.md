# batch-150 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-150.png`.

| Ячейка | Товар           | English        | Категория              | Действие                   |
| ------ | --------------- | -------------- | ---------------------- | -------------------------- |
| 1      | Торт            | Cake           | Хлеб и выпечка         | картинка для существующего |
| 2      | Хлеб            | Bread          | Хлеб и выпечка         | картинка для существующего |
| 3      | Баранина        | Lamb           | Мясо и мясные продукты | картинка для существующего |
| 4      | Бекон           | Bacon          | Мясо и мясные продукты | картинка для существующего |
| 5      | Варёная колбаса | Bologna        | Мясо и мясные продукты | картинка для существующего |
| 6      | Ветчина         | Ham            | Мясо и мясные продукты | картинка для существующего |
| 7      | Говядина        | Beef           | Мясо и мясные продукты | картинка для существующего |
| 8      | Индейка         | Turkey         | Мясо и мясные продукты | картинка для существующего |
| 9      | Куриное филе    | Chicken breast | Мясо и мясные продукты | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Торт» — cake; 2) «Хлеб» — bread; 3) «Баранина» — lamb
Row 2: 4) «Бекон» — bacon; 5) «Варёная колбаса» — a pink boiled sausage with a slice cut; 6) «Ветчина» — ham
Row 3: 7) «Говядина» — beef; 8) «Индейка» — turkey; 9) «Куриное филе» — chicken breast
```
