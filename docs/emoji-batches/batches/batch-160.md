# batch-160 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-160.png`.

| Ячейка | Товар           | English      | Категория | Действие                   |
| ------ | --------------- | ------------ | --------- | -------------------------- |
| 1      | Шприц           | Syringe      | Аптека    | картинка для существующего |
| 2      | Ватные диски    | Cotton pads  | Косметика | картинка для существующего |
| 3      | Ватные палочки  | Cotton swabs | Косметика | картинка для существующего |
| 4      | Лак для ногтей  | Nail polish  | Косметика | картинка для существующего |
| 5      | Помада          | Lipstick     | Косметика | картинка для существующего |
| 6      | Тушь для ресниц | Mascara      | Косметика | картинка для существующего |
| 7      | Зефир           | Zefir        | Сладости  | картинка для существующего |
| 8      | Конфеты         | Candies      | Сладости  | картинка для существующего |
| 9      | Леденец         | Lollipop     | Сладости  | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Шприц» — syringe; 2) «Ватные диски» — cotton pads; 3) «Ватные палочки» — cotton swabs
Row 2: 4) «Лак для ногтей» — nail polish; 5) «Помада» — lipstick; 6) «Тушь для ресниц» — mascara
Row 3: 7) «Зефир» — two pastel zefir marshmallows; 8) «Конфеты» — wrapped bonbons; 9) «Леденец» — lollipop
```
