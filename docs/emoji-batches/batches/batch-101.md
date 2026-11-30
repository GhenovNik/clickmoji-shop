# batch-101 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-101.png`.

| Ячейка | Товар                | English          | Категория | Действие                   |
| ------ | -------------------- | ---------------- | --------- | -------------------------- |
| 1      | Авокадо              | Avocado          | Овощи     | картинка для существующего |
| 2      | Артишок              | Artichoke        | Овощи     | картинка для существующего |
| 3      | Базилик              | Basil            | Овощи     | картинка для существующего |
| 4      | Баклажан             | Eggplant         | Овощи     | картинка для существующего |
| 5      | Бобы                 | Beans            | Овощи     | картинка для существующего |
| 6      | Болгарский перец     | Bell Pepper      | Овощи     | картинка для существующего |
| 7      | Брокколи             | Broccoli         | Овощи     | картинка для существующего |
| 8      | Брюква               | Rutabaga         | Овощи     | картинка для существующего |
| 9      | Брюссельская капуста | Brussels sprouts | Овощи     | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Авокадо» — avocado; 2) «Артишок» — artichoke; 3) «Базилик» — basil
Row 2: 4) «Баклажан» — eggplant; 5) «Бобы» — beans; 6) «Болгарский перец» — bell pepper
Row 3: 7) «Брокколи» — broccoli; 8) «Брюква» — rutabaga; 9) «Брюссельская капуста» — brussels sprouts
```
