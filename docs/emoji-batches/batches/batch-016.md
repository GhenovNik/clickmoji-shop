# batch-016 — без надписей (одна версия на оба языка)

Новый чат в Gemini → вставить промпт → сохранить картинку как `batch-016.png`.

| Ячейка | Товар                   | English                 | Категория             | Действие |
| ------ | ----------------------- | ----------------------- | --------------------- | -------- |
| 1      | Соевое молоко           | Soy milk                | Напитки               | новый    |
| 2      | Кокосовое молоко        | Coconut milk            | Напитки               | новый    |
| 3      | Соус Цезарь             | Caesar dressing         | Масла и соусы         | новый    |
| 4      | Брауни                  | Brownies                | Сладости              | новый    |
| 5      | Чизкейк                 | Cheesecake              | Сладости              | новый    |
| 6      | Батончик                | Granola bar             | Сладости              | новый    |
| 7      | Контейнеры для хранения | Food storage containers | Товары для дома       | новый    |
| 8      | Ибупрофен               | Ibuprofen               | Аптека                | новый    |
| 9      | Сырные палочки          | Mozzarella sticks       | Замороженные продукты | новый    |

## Промпт

```text
Create ONE square image: a 3×3 grid of separate product emoji on a pure white background (#FFFFFF).

Style: One object viewed from the front at a slight angle, filling 70–80% of the cell; simplified smooth forms, 3–5 saturated colors, soft upper-left light and one soft highlight. No texture, pores, fibres, grains or photographic reflections; no outlines or background shadows. Labels are flat, single-color, with up to two large words. Recognizable at 32px.
Category cells: Compose two or three items of the same group with the same lighting and simplification.
NOT photorealistic, NOT a cartoon sticker: no thick dark outlines. NO shadows or drop shadows. NO grid lines, cell borders, frames or dividers. NO captions under the icons.
Every icon is centered in its own cell with generous white space around it; no icon touches or crosses its cell edge.
NO text at all: no letters, words, numbers or logos anywhere, not even on packaging.

Cells, left to right, top to bottom:
Row 1: 1) «Соевое молоко» — a carton of soy milk; 2) «Кокосовое молоко» — a can of coconut milk with a coconut beside it; 3) «Соус Цезарь» — a small bottle of creamy caesar dressing
Row 2: 4) «Брауни» — two square chocolate brownies on a small plate; 5) «Чизкейк» — a slice of cheesecake on a biscuit base; 6) «Батончик» — a single wrapped granola bar, half unwrapped
Row 3: 7) «Контейнеры для хранения» — a stack of two clear plastic food containers with lids; 8) «Ибупрофен» — a small blister pack of pain relief tablets; 9) «Сырные палочки» — a few golden breaded mozzarella sticks on a plate
```
