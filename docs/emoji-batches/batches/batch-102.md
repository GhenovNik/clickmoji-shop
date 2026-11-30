# batch-102 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-102.png`.

| Ячейка | Товар        | English       | Категория | Действие                   |
| ------ | ------------ | ------------- | --------- | -------------------------- |
| 1      | Горох        | Peas          | Овощи     | картинка для существующего |
| 2      | Грибы        | Mushrooms     | Овощи     | картинка для существующего |
| 3      | Дайкон       | Daikon radish | Овощи     | картинка для существующего |
| 4      | Зеленый лук  | Green onion   | Овощи     | картинка для существующего |
| 5      | Имбирь       | Ginger        | Овощи     | картинка для существующего |
| 6      | Кабачок      | Squash        | Овощи     | картинка для существующего |
| 7      | Капуста      | Cabbage       | Овощи     | картинка для существующего |
| 8      | Капуста Кале | Kale          | Овощи     | картинка для существующего |
| 9      | Картофель    | Potato        | Овощи     | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Горох» — peas; 2) «Грибы» — mushrooms; 3) «Дайкон» — a long white daikon radish
Row 2: 4) «Зеленый лук» — green onion; 5) «Имбирь» — ginger; 6) «Кабачок» — a light-green zucchini, not a cucumber
Row 3: 7) «Капуста» — cabbage; 8) «Капуста Кале» — kale; 9) «Картофель» — potato
```
