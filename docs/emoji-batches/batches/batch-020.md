# batch-020 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-020.png`.

| Ячейка | Товар                           | English                     | Категория              | Действие |
| ------ | ------------------------------- | --------------------------- | ---------------------- | -------- |
| 1      | Закуска со шпинатом и артишоком | Spinach and artichoke bites | Замороженные продукты  | новый    |
| 2      | Плантан                         | Plantain                    | Фрукты                 | новый    |
| 3      | Яичные роллы                    | Egg rolls                   | Замороженные продукты  | новый    |
| 4      | Хашбраун                        | Hash brown patty            | Замороженные продукты  | новый    |
| 5      | Стропвафли                      | Stroopwafels                | Хлеб и выпечка         | новый    |
| 6      | Шпецле                          | Spätzle                     | Крупы и макароны       | новый    |
| 7      | Мембрильо                       | Quince paste                | Сладости               | новый    |
| 8      | Листовая капуста коллард        | Collard greens              | Овощи                  | новый    |
| 9      | Сердцевины пальмы               | Hearts of palm              | Консервы и готовая еда | новый    |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Закуска со шпинатом и артишоком» — two golden breaded spinach and artichoke bites, one cut open to show pale creamy filling with green spinach and a piece of artichoke; 2) «Плантан» — one large sturdy green cooking plantain with a thick angular peel, beside a thick cross-section showing ivory starchy flesh; 3) «Яичные роллы» — two plump golden fried egg rolls with a bubbly wrapper, one sliced diagonally to show cabbage, carrot and pork filling
Row 2: 4) «Хашбраун» — one flat oval golden potato patty with clearly visible short shreds of crisp potato; 5) «Стропвафли» — two very thin round Dutch grid-patterned wafer sandwiches, one broken to show its thin dark caramel layer; 6) «Шпецле» — a small pile of pale golden short irregular knobbly egg noodles, without sauce or garnish
Row 3: 7) «Мембрильо» — a firm brick-red block of quince paste with two thick clean-cut slices, beside a small yellow quince wedge; 8) «Листовая капуста коллард» — a small bunch of broad smooth dark-green collard leaves with long pale stems and gently wavy edges; 9) «Сердцевины пальмы» — two ivory hearts of palm cylinders and two round slices showing concentric layers
```
