# AGE-1465: первая сверка полок США

Ниже сохранён исторический ход сверки; итоговое утверждение девяти позиций приведено в последнем разделе.

Проверка 2026-11-30; частичная подборка, не готовая к генерации. Сравнение по именам и смыслу с `catalog-snapshot-2026-11-25.json`, `candidates.json`, `candidates-us.json`, `queue-candidates.json`; свежая опись недоступна. Наличие зависит от магазина и времени. Девять новых независимых позиций пока не подтверждены; новые ID не назначены. Существующие 27 US-кандидатов целиком не проверены.

## DECISIONS

| RU / EN                                                 | Категория         | Решение и свидетельство                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Тостерные пирожные / Toaster pastries                   | Хлеб и выпечка    | Предварительно годится: [Walmart](https://www.walmart.com/c/best-sellers/toaster-pastries) показывает Pop-Tarts Frosted Strawberry, 16 шт., $4.97, 10K+ покупок со вчера. Hint: `two rectangular frosted filled toaster pastries, one broken to show fruit filling`; text: false.               |
| Булочки с корицей / Cinnamon rolls                      | Хлеб и выпечка    | Предварительно годится: [Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-frozen-pastries) показывает Rhodes Frozen Cinnamon Rolls, 12 шт., $4.84, Best seller. Hint: `two spiral cinnamon rolls with white icing on a plate`; text: false.                                 |
| Слойка для тостера / Toaster strudel                    | Хлеб и выпечка    | Отдельно не включена: [Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-frozen-pastries) показывает Pillsbury Strawberry, 12 шт., $4.97; пересекается с тостерными пирожными, нужна смысловая проверка.                                                                     |
| Капсулы для посудомойки / Dishwasher pods               | Бытовая химия     | Исключить: [Walmart](https://www.walmart.com/cp/food/976759?povid=EDN_EDNCP_Mar_hubspoke_shopgroceries_ShopAllFood) показывает Cascade Platinum Plus, 62 шт., $24.94, Best seller; в `candidates.json` есть «Таблетки для посудомойки / Dishwasher tablets», средство того же назначения.       |
| Карамельно-сырный попкорн / Caramel and cheese popcorn  | Снеки             | Исключить вкусовой вариант: в снимке и `candidates.json` уже есть «Попкорн / Popcorn». [Указанная полка Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-snack-foods) при повторном извлечении вернула timeout; конкретный товар на ней не подтверждён.                     |
| Стеллине / Stelline                                     | Крупы и макароны  | Исключить форму общей пасты: [Target](https://www.target.com/p/-/A-94303892) показывает Good & Gather, $2.39, In Stock, imported from Italy; снимок и очередь содержат «Паста / Pasta».                                                                                                         |
| Фузилли букати / Fusilli bucati                         | Крупы и макароны  | Исключить форму общей пасты: [Target](https://www.target.com/p/-/A-94303840) показывает Good & Gather, $2.39, In Stock, imported from Italy.                                                                                                                                                    |
| Газированная минеральная вода / Sparkling mineral water | Напитки           | Исключить разновидность общей воды: [Costco](https://sameday.costco.com/store/costco/products/3211833-s-pellegrino-no-flavor-water-25-3-oz) показывает San Pellegrino, product of Italy, 15 × 750 ml, Out of stock; снимок содержит «Вода / Water». Наличие на момент проверки не подтверждено. |
| Цельное молоко / Whole milk                             | Молочные продукты | Исключить разновидность общего молока: [Target](https://www.target.com/p/-/A-13276134) показывает Vitamin D Whole Milk, 1 gal, $2.99, In Stock; снимок и очередь содержат «Молоко / Milk».                                                                                                      |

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

| Предварительный кандидат RU / EN                        | Источник и свидетельство                                                                                                                                                          | Что ещё проверить                                             |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Сладкий релиш / Sweet relish                            | [Walmart: Vlasic Sweet Relish](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-relishes), Best seller                                                                 | Смысловое отличие от маринованных огурцов и соусов в каталоге |
| Корн-дог / Corn dog                                     | [Walmart: State Fair Classic Corn Dogs](https://www.walmart.com/browse/food/corn-dogs/976759_976791_1272219_2942888), Best seller                                                 | Отличие от хот-дога в булке; категория и изображение          |
| Салфетки для сушильной машины / Dryer sheets            | [Walmart: Bounce Outdoor Fresh](https://www.walmart.com/c/best-sellers/dryer-sheets), Best seller                                                                                 | Отличие от кондиционера для стирки                            |
| Таблетки для чистки протезов / Denture cleanser tablets | [Walmart: Efferdent Minty Fresh & Clean](https://www.walmart.com/c/best-sellers/denture-cleansers), Best seller                                                                   | Отличие от зубной пасты и категория                           |
| Манчего / Manchego                                      | [Costco: Kirkland Signature Spanish Manchego](https://sameday.costco.com/store/costco/products/381957-kirkland-signature-spanish-manchego-aged-6-months-per-lb), карточка продажи | Подтвердить происхождение и отдельность от сыров в каталоге   |
| Конте / Comté                                           | [Costco: Rivoire-Jacquemin Comte](https://sameday.costco.com/store/costco/products/20513976-comte-rivoire-french-style-cheese-1-4-lb), карточка продажи                           | Подтвердить происхождение и отдельность от сыров в каталоге   |
| Бальзамическая глазурь / Balsamic glaze                 | [Target: Good & Gather](https://www.target.com/p/-/A-83863107), карточка товара, импорт из Италии                                                                                 | Отличие готовой густой глазури от уксуса в каталоге           |

Это промежуточные свидетельства, а не утверждённые create-позиции: планировщик,
пакеты и исходные 27 кандидатов ещё не обновлены.

## Утверждённая сборка для офлайн-планирования

Координатор утвердил следующие девять позиций после просмотра. Свежая опись
нужна перед дальнейшим использованием; актуальное наличие UNKNOWN. Указанные
страницы — полочные свидетельства или карточки и метки продавца, не национальные рейтинги.

| RU / EN                                                 | Категория             | Свидетельство и отличие                                                                                                                                                                         |
| ------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Тостерные пирожные / Toaster pastries                   | Хлеб и выпечка        | [Walmart](https://www.walmart.com/c/best-sellers/toaster-pastries), полка: пирожные с начинкой и глазурью.                                                                                      |
| Булочки с корицей / Cinnamon rolls                      | Хлеб и выпечка        | [Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-frozen-pastries), полка: спиральные булочки.                                                                              |
| Сладкий релиш / Sweet relish                            | Масла и соусы         | [Walmart](https://www.walmart.com/c/best-sellers/grocery-gourmet-food-relishes), полка: отдельная приправа из рубленых овощей, не просто маринованные огурцы.                                   |
| Корн-дог / Corn dog                                     | Замороженные продукты | [Walmart](https://www.walmart.com/browse/food/corn-dogs/976759_976791_1272219_2942888), полка: сосиска в кукурузном кляре, а не в булке.                                                        |
| Салфетки для сушильной машины / Dryer sheets            | Бытовая химия         | [Walmart](https://www.walmart.com/c/best-sellers/dryer-sheets), полка: применяются при сушке, в отличие от кондиционера для стирки.                                                             |
| Таблетки для чистки протезов / Denture cleanser tablets | Аптека                | [Walmart](https://www.walmart.com/c/best-sellers/denture-cleansers), полка: средство для протезов, не зубная паста.                                                                             |
| Манчего / Manchego                                      | Молочные продукты     | [Costco](https://sameday.costco.com/store/costco/products/381957-kirkland-signature-spanish-manchego-aged-6-months-per-lb), карточка продавца: Product of Spain, овечье молоко; отдельный сорт. |
| Конте / Comté                                           | Молочные продукты     | [Costco](https://sameday.costco.com/store/costco/products/20513976-comte-rivoire-french-style-cheese-1-4-lb), карточка продавца: Product of France; отдельный от манчего сорт.                  |
| Бальзамическая глазурь / Balsamic glaze                 | Масла и соусы         | [Target](https://www.target.com/p/-/A-83863107), карточка продавца: импорт Италия; густой готовый соус, не уксус.                                                                               |

## Исходные 27 кандидатов: свидетельства

Сверка с `771b9902:docs/emoji-batches/candidates-us.json`, 2026-11-30. Подтверждение означает только наличие карточки или категории с названным товаром, а не национальные продажи или наличие в конкретном магазине. Категории ниже — исходные категории проекта; классификация продавца отмечена при расхождении. UNKNOWN означает, что достаточное первичное свидетельство не получено, а не отсутствие товара.

| Категория              | RU / EN и уточнение                               | Статус и факт                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Молочные продукты      | Чеддер / Cheddar                                  | Подтверждено: [Target](https://www.target.com/p/-/A-54340519), выдержанный чеддер бруском.                                                                                                                                                   |
| Молочные продукты      | Пудинг / Pudding                                  | Подтверждено: [Walmart: Chocolate Pudding Cups](https://www.walmart.com/ip/20554600), карточка шоколадного пудинга в стаканчиках.                                                                                                            |
| Молочные продукты      | Бри / Brie                                        | Подтверждено: [Target: Brie Cheese](https://www.target.com/c/specialty-cheese/brie-cheese/-/N-jfn2pZvavvi): категория specialty cheese, President Brie Wheel.                                                                                |
| Мясо и мясные продукты | Рёбрышки / Pork ribs                              | Подтверждено: [Target: Fresh Pork Ribs](https://www.target.com/c/fresh-pork-meat-seafood-grocery/rib/-/N-4tgi2Zfi4pqhe00vr): категория, St. Louis-Style Pork Spareribs; сырые, не готовое барбекю.                                           |
| Консервы и готовая еда | Хот-дог / Hot dog                                 | Подтверждено: [Costco](https://www.costco.com/f/-/my-life-membership-hacks), готовый хот-дог в меню фуд-корта американской сети. Позиция описывает блюдо, а не упаковку сосисок.                                                             |
| Консервы и готовая еда | Макароны с сыром / Mac and cheese                 | Подтверждено: [Target](https://www.target.com/p/-/A-12954218), набор для приготовления макарон с сыром.                                                                                                                                      |
| Консервы и готовая еда | Гуакамоле / Guacamole                             | Подтверждено: [Target](https://www.target.com/p/-/A-95139146), готовый дип из авокадо.                                                                                                                                                       |
| Консервы и готовая еда | Начос / Nachos                                    | Подтверждено: [Target](https://www.target.com/p/-/A-12945439), набор из чипсов, сырного дипа и сальсы. Не равнозначен просто чипсам.                                                                                                         |
| Хлеб и выпечка         | Булочки для хот-догов / Hot dog buns              | Подтверждено: [Walmart: Hamburger and Hot Dog Buns](https://www.walmart.com/browse/976759_976779_5829009): категория, Ball Park Hot Dog Buns.                                                                                                |
| Напитки                | Соевое молоко / Soy milk                          | Подтверждено: [Target](https://www.target.com/p/-/A-94772457), товарная карточка соевого напитка.                                                                                                                                            |
| Напитки                | Кокосовое молоко / Coconut milk                   | Подтверждено: [Target: Caribbean Rhythms Coconut Milk](https://www.target.com/p/-/A-50521837): карточка, молоко в банке; In Stock при извлечении, локальная доступность может отличаться. Категория Target — baking ingredients, не напитки. |
| Масла и соусы          | Соус Цезарь / Caesar dressing                     | Подтверждено: [Target](https://www.target.com/p/-/A-12946485), заправка для салата.                                                                                                                                                          |
| Масла и соусы          | Кленовый сироп / Maple syrup                      | Подтверждено: [Target](https://www.target.com/p/-/A-78792428), чистый кленовый сироп.                                                                                                                                                        |
| Масла и соусы          | Соус тартар / Tartar sauce                        | Подтверждено: [Target: Condiments](https://www.target.com/c/condiments-salad-dressings-pantry-grocery/target-brands/-/N-5xszwZxmf9o): категория Target Brands, Market Pantry Tartar Sauce.                                                   |
| Сладости               | Брауни / Brownies                                 | Подтверждено: [Walmart: Marketside Bakery Sweets](https://www.walmart.com/browse/food/desserts/marketside/976759_976779_4525853/YnJhbmQ6TWFya2V0c2lkZQieie): категория, Marketside Brownie Square.                                           |
| Сладости               | Чизкейк / Cheesecake                              | Подтверждено: [Target](https://www.target.com/c/frozen-cheesecake-desserts-doughs-foods-grocery/target-brands/-/N-im035Zxmf9o), полка замороженных чизкейков.                                                                                |
| Сладости               | Батончик / Granola bar                            | Подтверждено: [Target](https://www.target.com/c/granola-bars-snacks-grocery/quaker/-/N-uvxv7Z56e7x), полка батончиков из гранолы. Свидетельство относится к английскому названию и этому виду, русское название шире.                        |
| Сладости               | Сэндвич-печенье / Sandwich cookies                | Подтверждено: [Target](https://www.target.com/c/sandwich-cookie-cookies-snacks-grocery/oreo/-/N-b5ok2Z56eqd), отдельная полка печенья с начинкой.                                                                                            |
| Сладости               | Желе / Jelly dessert                              | Подтверждено: [Target](https://www.target.com/p/-/A-82822767), готовый желатиновый десерт порциями.                                                                                                                                          |
| Товары для дома        | Контейнеры для хранения / Food storage containers | Подтверждено: [Target: Room Essentials](https://www.target.com/p/-/A-94806671): карточка прозрачных пластиковых контейнеров с крышками; In Stock при извлечении.                                                                             |
| Товары для дома        | Скотч / Tape                                      | Подтверждено: [Target: up&up shipping tape](https://www.target.com/p/-/A-18776821): карточка прозрачной ленты с диспенсером; упаковочная разновидность.                                                                                      |
| Косметика              | Лосьон для тела / Body lotion                     | Подтверждено: [Target: Body Lotion](https://www.target.com/c/body-lotion-lotions-creams-bath-beauty/-/N-pe4t7): категория, eos Shea Better Body Lotion.                                                                                      |
| Аптека                 | Ибупрофен / Ibuprofen                             | Подтверждено: [Walmart](https://www.walmart.com/ip/182820098), упаковка таблеток.                                                                                                                                                            |
| Аптека                 | Прокладки / Sanitary pads                         | Подтверждено: [Target](https://www.target.com/p/-/A-16748334), карточка гигиенических прокладок с крылышками.                                                                                                                                |
| Аптека                 | Репеллент / Insect repellent                      | Подтверждено: [Target](https://www.target.com/p/-/A-13518879), аэрозоль от комаров и насекомых.                                                                                                                                              |
| Замороженные продукты  | Сырные палочки / Mozzarella sticks                | Подтверждено: [Target](https://www.target.com/p/-/A-14794285), замороженные палочки из моцареллы в панировке.                                                                                                                                |
| Бытовая химия          | Очиститель труб / Drain cleaner                   | Подтверждено: [Target](https://www.target.com/p/-/A-12972706), гель против засоров.                                                                                                                                                          |

Кандидаты на исключение или уточнение после смысловой проверки: кокосовое молоко (баночное кулинарное; исходная категория «Напитки»), скотч (слишком общее название; показана упаковочная лента), батончик (русское название шире granola bar). UNKNOWN не является решением об исключении.

## Продовая опись и план запуска

Куратор снял SELECT/HEAD-опись на `bff6296eb`. Повтор завершился с кодом 0. Предыдущий запуск завершился `PRISMA_P1000 SQLSTATE_28P01` из-за устаревшего пароля локального подключения. Ни выгрузка целиком, ни учётные данные в репозиторий не добавляются.

- 19 категорий, 350 товаров и 3 варианта. Без картинки 226 записей, в том числе 204 товара.
- 269 слотов с URL: 182 доступны, 87 удалены, ошибок 0. Среди доступных 1 превышает 100 КБ, для 90 размер неизвестен.
- Пересборка по свежей выгрузке дала 350 `update-image` по уникальным ID и 36 `create` без конфликтов планировщика. Выбрано 44 пачки (50 листов RU/EN). Категории, варианты и исторические пачки не входят в генерацию.

## Результат генерации и предпроверки импорта

- Nano Banana 2.1 через AI Studio. Из 44 пачек 43 прошли с первой попытки.
  OCR нашёл текст в ячейке 7 листа `batch-169`. Лист перегенерирован и прошёл
  со второй попытки. На ручной просмотр осталось 0 изображений.
- Предпросмотр содержит 350 обновлений и 36 созданий в 12 категориях.
  Все 435 WebP имеют размер 256×256 и весят 2 752–24 704 байта.
- 51 лист по $0.0336, оценка стоимости выдачи — $1.7136. Точное списание,
  включая входные данные и thinking, не сверено.
- Предпросмотр собран по свежей описи. Следующий шаг — сверка через
  `--check-catalog` с текущим продом, затем копия БД и импорт после разрешения куратора.
