# AGE-2039 — четыре раздела каталога

Одна [сетка 3 × 3](batch-age-2039-sections-001.jpg), первые четыре ячейки слева направо по строкам. Nano Banana 3 (`gemini-nano-banana-3`, 1K), четыре [образца стиля](../style-refs) из волны AGE-1465. [Манифест](manifest.json) нужен для офлайн-приёмки. `category-pictures.ts` выбирает встроенные прозрачные WebP 256 × 256 по `nameEn`. Импорт в базу не нужен.

1. Автотовары — колесо, канистра масла, губка.
2. Сад и двор — лейка, совок, горшок с ростком.
3. Праздники — шары, подарок, колпак.
4. Спорт и фитнес — мяч, гантель, бутылка.

[Сравнение на 32, 56 и 128 px](review/sizes.png): в каждой паре слева AGE-1919, справа AGE-2039. Локальная `/categories` на данных двух манифестов без удалённых картинок: 375 px [до](review/before-375.png) и [после](review/after-375.png), 1440 px [до](review/before-1440.png) и [после](review/after-1440.png).

## Повторить приёмку

Из корня проекта на macOS с установленными зависимостями, Prisma Client и Swift для Apple Vision:

```bash
kit=docs/emoji-batches/age-2039-sections
out=$(mktemp -d "$TMPDIR/age-2039-review.XXXXXXXX") &&
  npx --no-install tsx scripts/emoji-acceptance.ts --dir "$kit" \
    --manifest "$kit/manifest.json" --review-dir "$out/review" --report "$out/report.json" &&
  for file in "$kit"/normalized/*.webp; do
    cmp "$file" "$out/review/${file##*/}" || exit 1
  done
```

Ожидается `accepted`, четыре совпадения, без текста и непрозрачных краёв.
