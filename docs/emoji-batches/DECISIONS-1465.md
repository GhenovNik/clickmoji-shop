# AGE-1465: первая сверка полок США

Ниже сохранён исторический ход сверки; итоговое утверждение девяти позиций приведено в последнем разделе.

Проверка 2026-11-30; частичная подборка, не готовая к генерации. Сравнение по именам и смыслу с `catalog-snapshot-2026-11-25.json`, `candidates.json`, `candidates-us.json`, `queue-candidates.json`; свежая опись недоступна. Наличие зависит от магазина и времени. Девять новых независимых позиций пока не подтверждены; новые ID не назначены. Существующие 27 US-кандидатов целиком не проверены.

## DECISIONS

| RU / EN | Категория | Решение и свидетельство |
|---|---|---|
| Тостерные пирожные / Toaster pastries | Хлеб и выпечка | Предварительно годится: [Walmart](https://www.walmart.com/c/best-sellers/toaster-pastries) показывает Pop-Tarts Frosted Strawberry, 16 шт., $4.97, 10K+ покупок со вчера. Hint: `two rectangular frosted filled toaster pastries, one broken to show fruit filling`; text: false. |
| Булочки с корицей / Cinnamon rolls | Хлеб и выпечка | Предварительно годится: [Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-frozen-pastries) показывает Rhodes Frozen Cinnamon Rolls, 12 шт., $4.84, Best seller. Hint: `two spiral cinnamon rolls with white icing on a plate`; text: false. |
| Слойка для тостера / Toaster strudel | Хлеб и выпечка | Отдельно не включена: [Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-frozen-pastries) показывает Pillsbury Strawberry, 12 шт., $4.97; пересекается с тостерными пирожными, нужна смысловая проверка. |
| Капсулы для посудомойки / Dishwasher pods | Бытовая химия | Исключить: [Walmart](https://www.walmart.com/cp/food/976759?povid=EDN_EDNCP_Mar_hubspoke_shopgroceries_ShopAllFood) показывает Cascade Platinum Plus, 62 шт., $24.94, Best seller; в `candidates.json` есть «Таблетки для посудомойки / Dishwasher tablets», средство того же назначения. |
| Карамельно-сырный попкорн / Caramel and cheese popcorn | Снеки | Исключить вкусовой вариант: в снимке и `candidates.json` уже есть «Попкорн / Popcorn». [Указанная полка Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-snack-foods) при повторном извлечении вернула timeout; конкретный товар на ней не подтверждён. |
| Стеллине / Stelline | Крупы и макароны | Исключить форму общей пасты: [Target](https://www.target.com/p/-/A-94303892) показывает Good & Gather, $2.39, In Stock, imported from Italy; снимок и очередь содержат «Паста / Pasta». |
| Фузилли букати / Fusilli bucati | Крупы и макароны | Исключить форму общей пасты: [Target](https://www.target.com/p/-/A-94303840) показывает Good & Gather, $2.39, In Stock, imported from Italy. |
| Газированная минеральная вода / Sparkling mineral water | Напитки | Исключить разновидность общей воды: [Costco](https://sameday.costco.com/store/costco/products/3211833-s-pellegrino-no-flavor-water-25-3-oz) показывает San Pellegrino, product of Italy, 15 × 750 ml, Out of stock; снимок содержит «Вода / Water». Наличие на момент проверки не подтверждено. |
| Цельное молоко / Whole milk | Молочные продукты | Исключить разновидность общего молока: [Target](https://www.target.com/p/-/A-13276134) показывает Vitamin D Whole Milk, 1 gal, $2.99, In Stock; снимок и очередь содержат «Молоко / Milk». |

## План

Сохранены только две предварительно пригодные новые позиции: смешивать их с существующими пакетами нельзя без изменения состава листов. После независимой проверки ещё семи недублирующихся позиций и свежей описи сформировать пачку из девяти с отдельным свободным ID; перед записью в `candidates-us.json` проверить баланс типов и dry-run. Если типов окажется недостаточно для полных листов, сохранять таблицу до накопления полного набора. Существующие кандидаты и ID не менялись. Прод, генерация и импорт не запускались.

## Дополнительное исследование (не включено в план)

Сравнение точных написаний RU/EN для relish, corn dog, Manchego, Comté,
салфеток для сушки, таблеток для протезов, очистителя духовки, дезинфектора
и бальзамической глазури со снимком 2026-11-25 и тремя файлами кандидатов
не нашло совпадений. Это не заменяет смысловую проверку и свежую опись;
состояние live остаётся **UNKNOWN**. Ранг источника и наличие — разные вещи:
ниже указано свидетельство страницы, а актуальное наличие в конкретном магазине
для всех позиций **UNKNOWN**.

| Предварительный кандидат RU / EN | Источник и свидетельство | Что ещё проверить |
|---|---|---|
| Сладкий релиш / Sweet relish | [Walmart: Vlasic Sweet Relish](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-relishes), Best seller | Смысловое отличие от маринованных огурцов и соусов в каталоге |
| Корн-дог / Corn dog | [Walmart: State Fair Classic Corn Dogs](https://www.walmart.com/browse/food/corn-dogs/976759_976791_1272219_2942888), Best seller | Отличие от хот-дога в булке; категория и изображение |
| Салфетки для сушильной машины / Dryer sheets | [Walmart: Bounce Outdoor Fresh](https://www.walmart.com/c/best-sellers/dryer-sheets), Best seller | Отличие от кондиционера для стирки |
| Таблетки для чистки протезов / Denture cleanser tablets | [Walmart: Efferdent Minty Fresh & Clean](https://www.walmart.com/c/best-sellers/denture-cleansers), Best seller | Отличие от зубной пасты и категория |
| Манчего / Manchego | [Costco: Kirkland Signature Spanish Manchego](https://sameday.costco.com/store/costco/products/381957-kirkland-signature-spanish-manchego-aged-6-months-per-lb), карточка продажи | Подтвердить происхождение и отдельность от сыров в каталоге |
| Конте / Comté | [Costco: Rivoire-Jacquemin Comte](https://sameday.costco.com/store/costco/products/20513976-comte-rivoire-french-style-cheese-1-4-lb), карточка продажи | Подтвердить происхождение и отдельность от сыров в каталоге |
| Бальзамическая глазурь / Balsamic glaze | [Target: Good & Gather](https://www.target.com/p/-/A-83863107), карточка товара, импорт из Италии | Отличие готовой густой глазури от уксуса в каталоге |

Это промежуточные свидетельства, а не утверждённые create-позиции: планировщик,
пакеты и исходные 27 кандидатов ещё не обновлены.

## Утверждённая сборка для офлайн-планирования

Координатор утвердил следующие девять позиций после просмотра. Свежая опись
нужна перед дальнейшим использованием; актуальное наличие UNKNOWN. Указанные
страницы — полочные свидетельства или карточки и метки продавца, не национальные рейтинги.

| RU / EN | Категория | Свидетельство и отличие |
|---|---|---|
| Тостерные пирожные / Toaster pastries | Хлеб и выпечка | [Walmart](https://www.walmart.com/c/best-sellers/toaster-pastries), полка: пирожные с начинкой и глазурью. |
| Булочки с корицей / Cinnamon rolls | Хлеб и выпечка | [Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-frozen-pastries), полка: спиральные булочки. |
| Сладкий релиш / Sweet relish | Масла и соусы | [Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-relishes), полка: отдельная приправа из рубленых овощей, не просто маринованные огурцы. |
| Корн-дог / Corn dog | Замороженные продукты | [Walmart](https://www.walmart.com/browse/food/corn-dogs/976759_976791_1272219_2942888), полка: сосиска в кукурузном кляре, а не в булке. |
| Салфетки для сушильной машины / Dryer sheets | Бытовая химия | [Walmart](https://www.walmart.com/c/best-sellers/dryer-sheets), полка: применяются при сушке, в отличие от кондиционера для стирки. |
| Таблетки для чистки протезов / Denture cleanser tablets | Аптека | [Walmart](https://www.walmart.com/c/best-sellers/denture-cleansers), полка: средство для протезов, не зубная паста. |
| Манчего / Manchego | Молочные продукты | [Costco](https://sameday.costco.com/store/costco/products/381957-kirkland-signature-spanish-manchego-aged-6-months-per-lb), карточка продавца: Product of Spain, овечье молоко; отдельный сорт. |
| Конте / Comté | Молочные продукты | [Costco](https://sameday.costco.com/store/costco/products/20513976-comte-rivoire-french-style-cheese-1-4-lb), карточка продавца: Product of France; отдельный от манчего сорт. |
| Бальзамическая глазурь / Balsamic glaze | Масла и соусы | [Target](https://www.target.com/p/-/A-83863107), карточка продавца: импорт Италия; густой готовый соус, не уксус. |
