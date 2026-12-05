# batch-170 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-170.png`.

| Ячейка | Товар                   | English        | Категория         | Действие                   |
| ------ | ----------------------- | -------------- | ----------------- | -------------------------- |
| 1      | Детский сок             | Juice for kids | Детское питание   | картинка для существующего |
| 2      | Детское печенье         | Baby Cookies   | Детское питание   | картинка для существующего |
| 3      | Детское пюре            | Baby Puree     | Детское питание   | картинка для существующего |
| 4      | Корм для кошек          | Cat Food       | Корм для животных | картинка для существующего |
| 5      | Корм для собак          | Dog Food       | Корм для животных | картинка для существующего |
| 6      | Лакомства для кошек     | Cat Treats     | Корм для животных | картинка для существующего |
| 7      | Лакомства для собак     | Dog Treats     | Корм для животных | картинка для существующего |
| 8      | Наполнитель для туалета | Cat Litter     | Корм для животных | картинка для существующего |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
Only cells 1–8 hold an icon. Every other cell stays completely empty white: do not repeat, copy or add any icon there.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Детский сок» — juice for kids; 2) «Детское печенье» — baby cookies; 3) «Детское пюре» — baby puree
Row 2: 4) «Корм для кошек» — cat food; 5) «Корм для собак» — dog food; 6) «Лакомства для кошек» — cat treats
Row 3: 7) «Лакомства для собак» — dog treats; 8) «Наполнитель для туалета» — cat litter
```
