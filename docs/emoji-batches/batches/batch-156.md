# batch-156 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-156.png`.

| Ячейка | Товар              | English        | Категория       | Действие                   |
| ------ | ------------------ | -------------- | --------------- | -------------------------- |
| 1      | Корзина для белья  | Laundry Basket | Бытовая химия   | картинка для существующего |
| 2      | Мешки для мусора   | Trash bags     | Бытовая химия   | картинка для существующего |
| 3      | Моющее средство    | Detergent      | Бытовая химия   | картинка для существующего |
| 4      | Мыло               | Soap           | Бытовая химия   | картинка для существующего |
| 5      | Пена для ванны     | Bubble Bath    | Бытовая химия   | картинка для существующего |
| 6      | Резиновые перчатки | Rubber gloves  | Бытовая химия   | картинка для существующего |
| 7      | Туалетная бумага   | Toilet Paper   | Бытовая химия   | картинка для существующего |
| 8      | Чистящее средство  | Cleaning Agent | Бытовая химия   | картинка для существующего |
| 9      | Батарейки          | Batteries      | Товары для дома | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Корзина для белья» — laundry basket; 2) «Мешки для мусора» — trash bags; 3) «Моющее средство» — detergent
Row 2: 4) «Мыло» — soap; 5) «Пена для ванны» — bubble bath; 6) «Резиновые перчатки» — rubber gloves
Row 3: 7) «Туалетная бумага» — toilet paper; 8) «Чистящее средство» — cleaning agent; 9) «Батарейки» — batteries
```
