# batch-128 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-128.png`.

| Ячейка | Товар             | English        | Категория          | Действие                   |
| ------ | ----------------- | -------------- | ------------------ | -------------------------- |
| 1      | Кедровые орехи    | Pine nuts      | Орехи и Сухофрукты | картинка для существующего |
| 2      | Кешью             | Cashews        | Орехи и Сухофрукты | картинка для существующего |
| 3      | Кокосовая стружка | Coconut flakes | Орехи и Сухофрукты | картинка для существующего |
| 4      | Кунжут            | Sesame seeds   | Орехи и Сухофрукты | картинка для существующего |
| 5      | Курага            | Dried Apricots | Орехи и Сухофрукты | картинка для существующего |
| 6      | Льняное семя      | Flaxseed       | Орехи и Сухофрукты | картинка для существующего |
| 7      | Миндаль           | Almonds        | Орехи и Сухофрукты | картинка для существующего |
| 8      | Орехи             | Nuts           | Орехи и Сухофрукты | картинка для существующего |
| 9      | Пекан             | Pecans         | Орехи и Сухофрукты | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Кедровые орехи» — pine nuts; 2) «Кешью» — cashews; 3) «Кокосовая стружка» — coconut flakes
Row 2: 4) «Кунжут» — sesame seeds; 5) «Курага» — dried apricots; 6) «Льняное семя» — a small pile of shiny brown flax seeds
Row 3: 7) «Миндаль» — almonds; 8) «Орехи» — nuts; 9) «Пекан» — pecans
```
