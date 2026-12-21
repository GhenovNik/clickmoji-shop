# Инвентаризация ветки `codex/clickmoji-audit-1212` (AGE-2080)

Дата сверки: 2026-12-21.
База сравнения с `master`: `8b2aa3ad87` (`8b2aa3ad8785ae7aee56043c0d186d8ba8501f3e`).
Голова `origin/master`: `8ebdf0f` (`8ebdf0f68fe899be00eb07f1d7770711b6ec5bf4`).
Локальная ссылка на ветку: `refs/audit/age-2080` (`3fcf104eb2ebdb21df70de06aefe7e08475e6b1f`).

В диапазоне `8b2aa3ad87..refs/audit/age-2080` ровно **54 коммита** (один из них merge-коммит
`5edc0b8749`), **250 изменённых файлов** и **4 миграции**. Из этих файлов **83** также менялись в
`8b2aa3ad87..origin/master` (17 коммитов). Пробное слияние
`git merge-tree --write-tree --name-only origin/master refs/audit/age-2080` даёт конфликты в **48
файлах**, включая 4 конфликта `add/add` (`src/components/catalog/CategoryIcon.tsx`,
`src/components/landing/CategoryShowcase.tsx`, `src/i18n/messages/es/api.json`,
`src/lib/services/category-order.ts`). Вливать ветку целиком нельзя: нужен поэтапный перенос.

> Ветка `codex/clickmoji-audit-1212` существует **только локально** (на remote её нет). Резервная
> копия хранится в `/Volumes/980proData/devdisk/backups/clickmoji-audit-1212-3fcf104eb2.bundle`.

---

## 1. Короткий ответ

**Переносить сначала (не зависит от продуктовых развилок):**

1. Небольшие стабилизации тестов и разработки: `seed` в `prisma.config.ts` (`5c689dfe3a`),
   `PLAYWRIGHT_PORT` в 4 e2e-спеках (`db30a6587d`), изоляция `env` в интеграционных тестах
   (`0be89d1f81`), точечные правки ожидания WebKit/Playwright (`01c7a2c4e3`, `d3810cec36`,
   `f483491b87`, `3ff917d63a`, `ede4db979c`, `eab3fb0dc0`), документация локальных фикстур БД и
   проверки покрытия роутов (`f2526af934`, выборочно `164ef91c10`).
2. Функциональные улучшения без изменения схемы БД: локальный поиск и диалог подтверждения удаления
   истории (`05e23a8864`, без привязки к визуальной перестройке списка), защита поиска для русской и
   испанской строк при `C`-локали PostgreSQL (`d8a45cbb79`, адаптировать под новый
   `src/lib/services/product-search.ts` из `a58b234`).

**Ждёт решения оператора (каждый блок — отдельные PR и свои вопросы в разделе 8):**

- Мобильный UI, масштаб (4 шага и pinch-to-zoom), сетка 3 колонки, плотность каталога и новый
  лендинг с интерактивной корзиной (`8781b8ae40`, `2acb300ec5`, `1b6e95db5c`, `af14ecbb7d`,
  `3fca50792b`, `d11e255542`, `73146ede66`, `3fcf104eb2`).
- Язык `es` (RU/EN/ES) и принудительно русская админка с опциональным `ADMIN_OWNER_ID`
  (`f7b472968d`, `6d5075a1d3`, `6cddd66833`, `f6cb7b7569`, `b46cb98e98`, `4f30f0bf1c`, `f4a1eadfb1`,
  `3f225e4053`, `60dffaae4d`).
- Семейные и личные списки (`4abe4cda75`, `d48335f584`, `44efebcbb6`, `96dcc43867`, `d554bd6136`,
  `260b17af7a`, `ef05a4ff96`).
- Локальный OCR скриншотов через `tesseract.js` (`99448a78bd` и часть `useImportEditor.tsx` из
  `8781b8ae40`).
- Персональные эмоджи из фото и текста с квотами сохранений (`60ca592030`, `2db65cf9fc`,
  `ec9330338b`). Отдельный риск: модель `gemini-nano-banana-2.1` не имеет жёсткого `maxOutputTokens`
  на стороне Google.
- Продуктовые гипотезы в `PRODUCT.md` и обновлённые скриншоты (`94cf8255cc`).

**Не нужен (уже есть в `origin/master` или разовые эксперименты):**

- `d80b98afb9`, `43c5000a27` — логика консистентности вариантов, перестановки категорий,
  сравнения только глобальных товаров в `bulk-import`, поиска эмоджи на двух языках и смены порядка
  по языку уже есть в `origin/master` (`de3e72d` / #224 и `a58b234` / #220).
- `5edc0b8749` — merge-коммит с `8b2aa3ad87` (уже предок `origin/master`, подтверждено через
  `git merge-base --is-ancestor 8b2aa3ad87 origin/master`).
- `d23c2f5a2f`, `a541e08456`, `3e4a8d1ac9`, `90db32849e`, `ee80e0d676`, `a38b5119dd`, `08d07027ba`,
  `0020f702d8`, `6680640e0c` — разовые пробы моделей и промптов картинок; правки
  `emoji-image-normalize.ts` и `emoji-generation.ts` позже полностью откачены внутри самой ветки.
- Дублирующие файлы картинок категорий `public/category-art/*.webp` из `1b6e95db5c` — в
  `origin/master` уже работает схема #210 (`8ebdf0f`, `imageUrl` через UploadThing и
  `docs/emoji-batches/age-1919/`).

---

## 2. Блоки

### 2.1. Мобильный UI и масштаб

- **Требования:** удобное чтение списка покупок и каталога на телефоне (375 px), 4 шага масштаба с
  кнопками и щипком двумя пальцами (`useListZoom`), сетка 3 колонки с раскрытием полного названия по
  нажатию (`TileName`), переключение плотности каталога свайпом (`useCatalogDensity`), обновлённый
  лендинг с возвращённой интерактивной корзиной и опциональным сохранением первого списка в гостевой
  сессии, компактная шапка и нижняя навигация, локальный поиск и диалог удаления истории.
- **Файлы:** `src/app/globals.css`, `src/app/layout.tsx`, `src/app/page.tsx`,
  `src/app/lists/page.tsx`, `src/app/lists/[listId]/page.tsx`, `src/app/categories/page.tsx`,
  `src/app/categories/[categoryId]/products/page.tsx`, `src/app/history/page.tsx`,
  `src/app/history/DeleteHistoryDialog.tsx`, `src/app/api/lists/route.ts`,
  `src/components/UserMenu.tsx`, `src/components/layout/MobileNav.tsx`,
  `src/components/lists/ListCard.tsx`, `src/components/ProductSearch.tsx`,
  `src/components/products/ProductCard.tsx`, `src/components/products/VariantMenu.tsx`,
  `src/components/favorites/FavoriteCard.tsx`, `src/components/shopping/ShoppingListItem.tsx`,
  `src/components/shopping/ShoppingCategoryGroup.tsx`,
  `src/components/shopping/ShoppingListEmptyState.tsx`,
  `src/components/shopping/ListViewControls.tsx`, `src/components/shopping/TileName.tsx`,
  `src/components/landing/ProductShowcase.tsx`, `src/components/landing/ProductShowcase.module.css`,
  `src/components/landing/StartButton.tsx`, `src/components/ui/InteractiveCart.tsx`,
  `src/components/ui/InteractiveCart.module.css`, `src/hooks/useListZoom.ts`,
  `src/hooks/useCatalogDensity.ts`, `src/hooks/useShoppingListPresentation.ts`,
  `src/lib/try-basket.ts`, `src/lib/catalog-groups.ts`, `src/lib/category-art.ts`,
  `public/category-art/*.webp` (19 файлов), `src/assets/landing/{en,es,ru}/*.webp`,
  `src/i18n/messages/{en,ru,es}/{home,lists,history,catalog}.json`.
- **Миграции:** нет.
- **Тесты:** `src/app/page.test.tsx`, `src/app/lists/[listId]/page.test.tsx`,
  `src/app/history/page.test.tsx`, `src/components/ProductSearch.test.tsx`,
  `src/components/shopping/ShoppingListItem.test.tsx`, `src/components/product-add-feedback.test.tsx`,
  `src/lib/catalog-groups.test.ts`, `src/lib/ui-polish-contract.test.ts`,
  `src/lib/landing-assets-provenance.test.ts`, `tests/e2e/landing.spec.ts`,
  `tests/e2e/basket-save.spec.ts`, `tests/e2e/try-basket.spec.ts`,
  `tests/e2e/shopping-list-compact.spec.ts`, `tests/e2e/shopping-list-focus.spec.ts`,
  `tests/e2e/variant-navigation.spec.ts`, `tests/e2e/history.spec.ts`,
  `tests/e2e/localized-sweep.local.spec.ts`, `tests/e2e/fixtures/compact.ts`,
  `tests/e2e/fixtures/quick-groceries.ts`.
- **Что уже есть в `origin/master`:** скрытие дубля «Аккаунт» в шапке на мобильных при видимой
  нижней навигации (`8b2aa3a` / #213: `src/components/UserMenu.tsx`,
  `src/components/layout/MobileNav.tsx`); отображение картинок категорий через `imageUrl` из БД
  (`8ebdf0f` / #210: `src/components/catalog/CategoryIcon.tsx`,
  `src/components/landing/CategoryShowcase.tsx`, `src/hooks/useCatalogCategories.ts`); отказ от
  Unicode-эмоджи на карточках и единая заглушка (`a58b234` / #220: `src/lib/catalog-omit.ts`,
  `src/components/ui/ProductPlaceholder.tsx`). `DeleteHistoryDialog.tsx`, `useListZoom.ts`,
  `useCatalogDensity.ts`, `TileName.tsx`, `ListViewControls.tsx`, `try-basket.ts` в `origin/master`
  отсутствуют.
- **Пересечения и конфликты:** конфликты `git merge-tree` в `src/app/page.tsx`,
  `src/app/page.test.tsx`, `src/app/categories/page.tsx`, `src/app/history/page.tsx`,
  `src/components/ProductSearch.tsx`, `src/components/products/ProductCard.tsx`,
  `src/components/products/VariantMenu.tsx`, `src/components/favorites/FavoriteCard.tsx`,
  `src/components/shopping/ShoppingListItem.tsx`, `src/components/catalog/CategoryIcon.tsx`
  (`add/add`), `src/components/landing/CategoryShowcase.tsx` (`add/add`),
  `src/lib/ui-polish-contract.test.ts`, `tests/e2e/landing.spec.ts`,
  `tests/e2e/shopping-list-compact.spec.ts`, `src/i18n/messages/{en,ru}/{catalog,lists}.json`. Также
  `1b6e95db5c` привносит `public/category-art/*.webp` (19 файлов), что расходится с архитектурой
  #210 (`8ebdf0f`).
- **Задача Linear:** `AGE-2024` (использует `try-basket.spec.ts`, `basket-save.spec.ts`,
  `localized-sweep.local.spec.ts`), частично пересекается с `AGE-1979` (отсутствие Unicode-эмоджи)
  и `AGE-1980` (выбор вариантов и меню «⋯» в `VariantMenu.tsx`).

### 2.2. RU/EN/ES с русской админкой

- **Требования:** добавить испанскую локаль `es` для покупательского интерфейса, словаря стартовых
  товаров и поиска; хранить опциональные `nameEs` на товарах, вариантах и снимках истории;
  поддержать `es` в экспорте/удалении аккаунта (`eliminar`) и переносе каталога
  `scripts/db-transfer.ts`; зафиксировать русский язык для `/admin` без перезаписи выбранного языка
  покупателя; опционально ограничить доступ к `/admin` через `ADMIN_OWNER_ID`; показать счётчики
  рабочих задач каталога на `/admin`.
- **Файлы:** `src/i18n/config.ts`, `src/i18n/messages.ts`, `src/i18n/catalog-es.json`,
  `src/i18n/messages/es/{account,api,auth,catalog,common,email,family,history,home,legal,lists,nav}.json`,
  `src/i18n/messages/{en,ru}/{admin,api,catalog,common}.json`, `src/lib/catalog-name.ts`,
  `src/lib/catalog-sort.ts`, `src/lib/spanish-edit.ts`, `src/lib/admin-owner.ts`,
  `src/lib/auth-guards.ts`, `src/lib/account.ts`, `src/lib/validation/password.ts`,
  `src/lib/services/admin-tasks.ts`, `src/lib/services/product-search.ts`,
  `src/lib/services/product-variants.ts`, `src/proxy.ts`, `src/app/admin/layout.tsx`,
  `src/app/admin/page.tsx`, `src/app/admin/products/page.tsx`,
  `src/components/admin/products/ProductForm.tsx`, `src/components/LanguageSwitcher.tsx`,
  `src/app/api/{products,favorites,history}/**`, `src/app/api/emoji/search/route.ts`,
  `src/hooks/admin/useProducts.ts`, `scripts/db-transfer.ts`, `.env.example`,
  `docs/localization.md`.
- **Миграции:** `20261212192500_spanish_catalog_names` (добавляет nullable `nameEs` в `products` и
  `product_variants`, `productNameEs` и `variantNameEs` в `list_history_items`). Колонка `nameEs` в
  `categories` **не добавляется**.
- **Тесты:** `src/i18n/messages.test.ts`, `src/lib/catalog-name.test.ts`,
  `src/lib/catalog-sort.test.ts`, `src/lib/auth-guards.test.ts`,
  `src/lib/public-showcase-contract.test.ts`, `src/lib/email.test.ts`,
  `src/lib/services/product-search.integration.test.ts`,
  `src/app/api/products/product-main-image.integration.test.ts`,
  `src/test/db-maintenance.integration.test.ts`, `tests/e2e/language.spec.ts`.
- **Что уже есть в `origin/master`:** минимальный `src/i18n/messages/es/api.json` с двумя ключами
  `import.aiFailed` и `import.aiUnknown` (`c8940f2` / #229) и параметр `extra` в `resolveLocale()`
  (`src/i18n/config.ts`); словарь синонимов и испанских слов для поиска без paid AI
  (`src/lib/product-synonyms.ts`, добавлен в `a58b234` / #220). Полной локали `es`,
  `src/i18n/catalog-es.json`, `ADMIN_OWNER_ID` и русской фиксации `/admin` в `origin/master` нет.
- **Пересечения и конфликты:** `add/add` конфликт в `src/i18n/messages/es/api.json`; конфликты в
  `src/i18n/messages/{en,ru}/{catalog,lists}.json`, `prisma/schema.prisma`,
  `src/app/api/{products,favorites,products/[productId],products/smart-create,emoji/search}/route.ts`,
  `src/components/admin/products/ProductForm.tsx`, `src/hooks/admin/useProducts.ts`,
  `src/lib/product-visibility.ts`, `src/lib/services/product-search.ts`. Обратить внимание:
  `src/lib/account.ts` добавляет `es: 'eliminar'` в `ACCOUNT_DELETE_PHRASES` и поля `nameEs` в
  экспорт, не ослабляя защиту `last_admin` (`8b2aa3a`).
- **Задача Linear:** `AGE-2039` (4 новых раздела каталога уже в `origin/master` через `46d8587` /
  #216; в `categories` нет колонки `nameEs`, см. комментарий в
  `scripts/lib/category-sections.ts`), а также влияет на `AGE-1979` (конфликты в файлах переводов и
  `smart-create`).

### 2.3. Семейные и личные списки

- **Требования:** отдельные семейные таблицы, изолированные от личных списков и приватных товаров;
  одноразовые приглашения по токену/хэшу и QR-коду; общий каталог семьи, общие списки, заметки,
  архив, счётчик ревизий (`revision`) для синхронизации изменений; пакетный импорт строк по точному
  совпадению без paid AI; опциональное создание семейного товара из `smart-create` (оставляя личный
  и глобальный каталоги без изменений); локализация безымянного семейного списка на стороне участника;
  триггер удаления пустой семьи и сброса приглашений при выходе или удалении аккаунта.
- **Файлы:** `prisma/schema.prisma`, `src/lib/services/family.ts`,
  `src/lib/services/family-import.ts`, `src/lib/family-invitation.ts`, `src/lib/family-lines.ts`,
  `src/lib/query-keys.ts`, `src/app/api/family/route.ts`,
  `src/app/api/products/smart-create/route.ts`, `src/app/family/page.tsx`,
  `src/app/family/FamilyBoard.tsx`, `src/app/family/FamilyItems.tsx`,
  `src/app/family/FamilyImport.tsx`, `src/app/family/FamilySettings.tsx`, `src/app/lists/page.tsx`,
  `src/proxy.ts` (`/family` добавлен в `publicRoutes`, API требует авторизации), `package.json` /
  `package-lock.json` (`qrcode.react: 4.2.0`),
  `src/i18n/messages/{en,ru,es}/{family,account}.json`.
- **Миграции:** `20261212183000_family_lists` (5 таблиц: `families`, `family_members`,
  `family_lists`, `family_products`, `family_items` + триггер `family_member_left` / функция
  `cleanup_family_membership()`) и `20261212191500_family_shopping_changes` (`revision`,
  `archivedAt`, `note` + обновление `cleanup_family_membership()`).
- **Тесты:** `src/app/api/family/family.integration.test.ts`, `tests/e2e/family.spec.ts`.
- **Что уже есть в `origin/master`:** ничего (ни моделей, ни роутов, ни страниц `family` в
  `origin/master` нет).
- **Пересечения и конфликты:** конфликт в `prisma/schema.prisma`,
  `src/app/api/products/smart-create/route.ts` (где `a58b234` / #220 полностью перестроил поток с
  карточками до paid AI и без Unicode-эмоджи), `src/lib/services/product-search.ts`,
  `src/lib/query-keys.ts`, `src/app/api/family/route.ts` читает `emoji` из `searchProducts` — после
  #220 (`PRODUCT_OMIT`) это поле намеренно скрывается. `FamilyImport.tsx` использует общий OCR-редактор
  `useImportEditor.tsx` (зависимость от блока OCR).
- **Задача Linear:** `AGE-2024` (прямо опирается на `tests/e2e/family.spec.ts`); `AGE-1979`
  (разделение с новым `smart-create` и отказом от Unicode-эмоджи).

### 2.4. OCR (чтение скриншотов локальным Tesseract)

- **Требования:** разбор скриншотов списка покупок полностью на клиенте в браузере (локальный
  Tesseract worker, WASM-сборки и `traineddata` раздаются из `public/ocr-v7/` без обращений ко внешним
  CDN во время распознавания); предпросмотр и ручная правка распознанного текста пользователем до
  отправки на сервер; лимит размера файла (8 МБ) и пикселей (16 Мп); переиспользуемый редактор
  `useImportEditor.tsx` для личного и семейного импорта.
- **Файлы:** `package.json`, `package-lock.json` (`tesseract.js: 7.0.0`,
  `@tesseract.js-data/{eng,rus,spa}: 1.0.0`, скрипты `predev`/`prebuild`), `scripts/prepare-ocr.mjs`,
  `.gitignore`, `.prettierignore`, `eslint.config.mjs`, `src/proxy.ts` (исключение `ocr-v7/` из
  matcher), `src/lib/screenshot-text.ts`, `src/components/shopping/ImportListModal.tsx`,
  `src/components/shopping/useImportEditor.tsx` (выделен в `8781b8ae40`),
  `src/i18n/messages/{en,ru,es}/lists.json`.
- **Миграции:** нет.
- **Тесты:** `tests/e2e/screenshot-import.spec.ts`, `tests/e2e/fixtures/printed-line.ts`.
- **Что уже есть в `origin/master`:** ничего (ни `tesseract.js`, ни `scripts/prepare-ocr.mjs`, ни
  `src/lib/screenshot-text.ts`).
- **Пересечения и конфликты:** конфликт в `src/components/shopping/ImportListModal.tsx` (`a58b234` /
  #220 и `c8940f2` / #229 существенно переработали окно импорта для пошагового повтора с
  `import_requests` и карточек до paid AI), `src/i18n/messages/{en,ru}/lists.json`, `package.json` /
  `package-lock.json`. Важно: `prebuild`/`predev` копируют WASM и 3 файла `traineddata.gz` в
  `public/ocr-v7/` при каждой сборке — нужно оценить размер бандла и время `next build` / CI.
- **Задача Linear:** `AGE-2024` (прямо опирается на `tests/e2e/screenshot-import.spec.ts`).

### 2.5. Персональные эмоджи из фото и текста с квотами сохранений

- **Требования:** авторизованный пользователь (не гость) создаёт личное изображение товара по
  тексту или фото упаковки в `AddProductModal`; один активный черновик на аккаунт (`draftOwner`), до
  6 успешных генераций (`maxPreviews`), TTL черновика 24 часа; списание бесплатного сохранения
  (`PERSONAL_EMOJI_FREE_SAVES`, по умолчанию 10, пожизненный счётчик на `User`) происходит только при
  сохранении товара в одной транзакции; после исчерпания нужен положительный `emojiCredits` и явное
  подтверждение (оплаты/биллинга в ветке нет); бинарные картинки (`BYTEA`) хранятся в PostgreSQL и
  отдаются только владельцу с `Cache-Control: private, no-store`.
- **Файлы:** `prisma/schema.prisma`, `src/lib/prompts/personal-emoji.ts`,
  `src/lib/services/personal-emoji.ts`, `src/lib/services/emoji-image-adapters.ts`,
  `src/lib/ai-pricing.ts`, `src/lib/image-ai-call.ts`, `src/lib/product-image.ts`,
  `src/lib/account.ts` (добавляет `freeEmojiSaves` и `emojiCredits` в экспорт аккаунта),
  `src/app/api/personal-emoji/route.ts`, `src/app/api/personal-emoji/[id]/route.ts`,
  `src/components/products/PersonalEmojiCreator.tsx`, `src/components/products/AddProductModal.tsx`,
  `src/components/FavoritesSection.tsx`, `src/components/favorites/FavoriteCard.tsx`,
  `src/components/ProductSearch.tsx`, `src/components/products/ProductCard.tsx`,
  `src/components/products/VariantMenu.tsx`, `src/components/shopping/ShoppingListItem.tsx`,
  `src/app/history/page.tsx`, `src/i18n/messages/{en,ru,es}/catalog.json`, `.env.example`,
  `docs/photo-emoji.md`, `docs/ai.md`, `docs/api.md`.
- **Миграции:** `20261214230000_personal_emoji` (колонки `emojiCredits`, `freeEmojiSaves` в `users`
  с `NOT NULL DEFAULT 0` и `CHECK >= 0`; таблица `personal_emojis` с `BYTEA` и `CHECK` инвариантом
  состояния).
- **Тесты:** `src/app/api/personal-emoji/route.integration.test.ts`,
  `src/components/products/PersonalEmojiCreator.test.tsx`, `src/lib/personal-emoji-pricing.test.ts`,
  `src/lib/modal-layout-contract.test.ts`.
- **Что уже есть в `origin/master`:** в `origin/master` есть только админская генерация по явному
  нажатию через `POST /api/admin/products/pending-emoji` и `POST /api/emoji/generate` с моделью
  `gemini-3.1-flash-image` (`src/lib/ai-pricing.ts`), дневными квотами и месячным денежным потолком
  (`$10.00`). Функции личных эмоджи из фото/текста, таблицы `personal_emojis` и квот сохранений в
  `origin/master` нет.
- **Пересечения и конфликты:** конфликты в `prisma/schema.prisma`, `src/lib/ai-pricing.ts`,
  `src/components/products/AddProductModal.tsx`, `src/components/ProductSearch.tsx`,
  `src/components/products/ProductCard.tsx`, `src/components/products/VariantMenu.tsx`,
  `src/components/favorites/FavoriteCard.tsx`, `src/components/shopping/ShoppingListItem.tsx`,
  `src/app/history/page.tsx`, `src/i18n/messages/{en,ru}/catalog.json`, `docs/ai.md`, `docs/api.md`.
  Важные замечания: (1) модель `gemini-nano-banana-2.1` не допускает жёсткого `maxOutputTokens` на
  стороне Google — ветка обходит общий реестр `SUPPORTED_GOOGLE_IMAGE_MODELS` и резервирует полные
  `131_072` входных токенов для фото и `32_768` выходных локально; (2) черновики `personal_emojis`
  живут 24 часа и удаляются при визите — при добавлении таблицы нужно проверить, должна ли она
  войти в `scripts/backup/retention-tables.mjs` (добавлен в `60db0aa` / #222).
- **Задача Linear:** `AGE-1465` (п. 5 — картинка из фото упаковки как личный товар), `AGE-1979`
  (картинка для нового личного товара), `AGE-1042` (платная картинка только по явному действию и
  контроль бюджета — нужно решить, приемлема ли модель без жёсткого потолка провайдера), `AGE-1980`
  (зависит от того, как будут храниться картинки пользовательских товаров/вариантов).

### 2.6. Всё остальное (каталог, тесты, документация, пробы моделей, слияние `8b2aa3ad87`)

- **Требования:**
  - Консистентность каталога (`d80b98afb9`, `43c5000a27`) — уже закрыто в `origin/master`.
  - Устойчивость поиска при `C`-локали PostgreSQL (`d8a45cbb79`) — актуально для RU/ES.
  - Инфраструктура тестов и документации (`5c689dfe3a`, `db30a6587d`, `0be89d1f81`, `164ef91c10`,
    `01c7a2c4e3`, `d3810cec36`, `f2526af934`, `f483491b87`, `3ff917d63a`, `ede4db979c`, `eab3fb0dc0`,
    `94cf8255cc`).
  - Исследовательские пробы моделей и промптов картинок (`d23c2f5a2f`, `a541e08456`, `3e4a8d1ac9`,
    `90db32849e`, `ee80e0d676`, `a38b5119dd`, `08d07027ba`, `0020f702d8`, `6680640e0c`) — не нужны
    в `master`.
  - Merge-коммит `5edc0b8749` (подтягивает `8b2aa3ad87`) — уже в `origin/master`.
- **Файлы:** `prisma.config.ts`, `TESTING_GUIDE.md`, `PRODUCT.md`, `README.md`, `CONTRIBUTING.md`,
  `.github/pull_request_template.md`, `docs/*.md`, `docs/assets/*.png`,
  `scripts/emoji-photo-probe.ts`, `scripts/lib/emoji-photo-probe.test.ts`,
  `src/lib/docs-contract.test.ts`, `src/lib/e2e-harness-contract.test.ts`,
  `src/lib/services/product-search.ts`, `src/lib/services/category-order.ts`,
  `src/lib/services/product-variants.ts`, `src/app/api/catalog-edits.integration.test.ts`,
  `tests/e2e/*.spec.ts`, `tests/e2e/fixtures/modal-footer.ts`,
  `src/lib/ai-quota.integration.test.ts`, `src/lib/guest-upgrade.integration.test.ts`,
  `src/app/api/lists/import-text/import-text.integration.test.ts`,
  `src/lib/services/emoji-queue-replace.integration.test.ts`.
- **Миграции:** нет.
- **Тесты:** перечисленные интеграционные и e2e-файлы выше.
- **Что уже есть в `origin/master`:**
  - `de3e72d` (#224): `src/lib/services/category-order.ts`, `src/app/api/categories/route.ts`,
    `src/app/api/categories/[categoryId]/route.ts`, `src/app/api/products/[productId]/route.ts`,
    `src/app/api/products/bulk-import/route.ts`, `src/app/api/emoji/search/route.ts`,
    `src/hooks/useProductSelection.ts`, `src/components/shopping/ShoppingListItem.test.tsx`.
  - `120f094` (#214): порт в `tests/e2e/fixtures/modal-footer-db-config.ts` (но жёсткий
    `http://localhost:3000` в 4 спеках остался).
  - `tests/e2e/modal-footer.spec.ts` строка 56 уже содержит `test.use({ serviceWorkers: 'block' })`.
  - `tests/e2e/fixtures/modal-footer.ts` (`openModal`) уже ждёт видимости ссылки `Аккаунт` в нижней
    навигации (но не самого `opener`).
  - `8b2aa3a` (#213), `7ac91d9` (#205), `318818c` (#212) — целиком в `origin/master` (предки через
    `8b2aa3ad87`).
- **Пересечения и конфликты:** `add/add` в `src/lib/services/category-order.ts`; конфликты в
  `docs/{ai,api,data-model,ops,ux-flows}.md`,
  `src/app/api/{categories,categories/[categoryId],products/[productId],products/bulk-import,emoji/search}/route.ts`,
  `src/app/api/products/bulk-import/route.test.ts`,
  `src/app/api/lists/import-text/import-text.integration.test.ts`,
  `src/lib/services/product-search.ts`, `tests/e2e/{auth,emoji-api,import-overload}.spec.ts`,
  `tests/e2e/fixtures/modal-footer.ts`.
- **Задача Linear:** `AGE-2024` (использует `TESTING_GUIDE.md`, `localized-sweep.local.spec.ts`;
  `modal-footer-db-config.ts` в ветке не менялся и уже обновлён в `120f094` / #214); `AGE-1042`
  (отчёт по происхождению старых товаров в ветке отсутствует — `UNKNOWN` как закрытая задача, в
  `origin/master` для этого задействован `scripts/report-missing-pictures.ts`, а в ветке — только
  оценки стоимости проб в `docs/photo-emoji.md`).

### 2.7. Сопоставление всех шести открытых задач Linear

| Задача     | Статус      | Основной блок                                       | Что даёт ветка / что уже в `origin/master`                                                                                                                    |
| ---------- | ----------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGE-1979` | In Progress | 2.5 (личные картинки), 2.2 (переводы), 2.3 (перес.) | Частично в `origin/master` (#220 `a58b234`, #221 `7a94c33`, #222 `60db0aa`). Ветка конфликтует со `smart-create`, `product-search.ts`, `ImportListModal.tsx`. |
| `AGE-1980` | Todo        | 2.1 (`VariantMenu.tsx`), 2.5 (личные картинки)      | Своего владельца на `ProductVariant` в ветке нет; задача ждёт разбора этой ветки и `AGE-1979`.                                                                |
| `AGE-1465` | Todo        | 2.5 (персональные эмоджи из фото)                   | П. 5 (картинка из фото упаковки как личный товар) реализован прототипом в `2db65cf9fc` + `ec9330338b` (требует решения по модели).                            |
| `AGE-2024` | Backlog     | 2.6 (тесты/гайды), 2.1, 2.3, 2.4                    | Даёт `family.spec.ts`, `try-basket.spec.ts`, `basket-save.spec.ts`, `screenshot-import.spec.ts`, правки `localized-sweep.local.spec.ts`, `TESTING_GUIDE.md`.  |
| `AGE-2039` | In Progress | 2.2 (RU/EN/ES)                                      | 4 раздела уже в `origin/master` (`46d8587` / #216). Миграция `20261212192500_spanish_catalog_names` не добавляет `nameEs` в `categories` — нужна отдельная.   |
| `AGE-1042` | Backlog     | 2.5 (модель/квоты/бюджет), 2.6 (пробы)              | Отчёта о происхождении старых товаров в ветке нет; есть только риски новой модели `gemini-nano-banana-2.1` без жёсткого `maxOutputTokens`.                    |

---

## 3. Экраны

Для каждого экрана, изменённого в ветке, функция (данные, API, тесты) отделена от внешнего вида.
Внешний вид нигде не является условием для функции.

| Экран / элемент                                  | Функция (данные, API, тесты)                                                                                                                                    | Внешний вид                                                                                                                            | Как разделить, если смешано в одном файле/коммите                                                                                                               |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/` (лендинг)                                    | `POST /api/lists` (создание первого списка из 3 выбранных пар), `src/lib/try-basket.ts`, `src/lib/family-invitation.ts`, `basket-save.spec.ts`, `try-basket`    | **ждёт выбора оператора**: анимация «прыгающих продуктов», 3 интерактивных макета, `es`-скриншоты, `InteractiveCart`/`ProductShowcase` | В `2acb300ec5` выделить `src/app/api/lists/route.ts`, `try-basket.ts`, `family-invitation.ts` и их тесты в отдельный PR; CSS-модули и макеты — в UI PR.         |
| `/lists`                                         | Переход в `/family`, отображение локализованного названия и состояния активного списка                                                                          | **ждёт выбора оператора**: обновлённая вёрстка карточек `ListCard.tsx` и отступы в `src/app/lists/page.tsx`                            | Вынести ссылку на `/family` в PR семейного режима; правки стилей `ListCard.tsx` из `8781b8ae40` оставить в UI PR.                                               |
| `/lists/[listId]`                                | `useShoppingListPresentation.ts`, `useListZoom.ts` (логика 4 шагов и pinch-событий), `useImportEditor.tsx` + `screenshot-text.ts` (OCR), `ImportListModal.tsx`  | **ждёт выбора оператора**: сетка 3 колонки, размеры иконок/шрифта, `TileName.tsx`, `ListViewControls.tsx`, перенос длинных строк       | В `8781b8ae40` отделить `useImportEditor.tsx` и `printed-line.ts` (OCR) от стилей строк и `globals.css`. В `73146ede66`/`3fcf104eb2` логика зума отдельно.      |
| `/categories`                                    | Выбор категорий из API с локализованным названием (`useCatalogCategories.ts`), тесты в `public-categories.spec.ts`                                              | **ждёт выбора оператора**: крупные плитки категорий и `public/category-art/*.webp` (в `master` уже работает #210 через `imageUrl`)     | В `1b6e95db5c` не переносить `public/category-art/*.webp` и замену #210 в `CategoryIcon.tsx`; оставить решение о сетке/плотности оператору.                     |
| `/categories/[categoryId]/products`              | Выбор варианта без потери ID продукта, `useCatalogDensity.ts`, `AddProductModal.tsx` + `PersonalEmojiCreator.tsx` (API `/api/personal-emoji`), тесты            | **ждёт выбора оператора**: крупные иконки, компактный/крупный режим по свайпу, перестройка `ProductCard.tsx`, `VariantMenu.tsx`        | В `1b6e95db5c` отделить `product-search.ts` и `variant-navigation.spec.ts` от визуала и `category-art`. `PersonalEmojiCreator` — отдельный PR поверх #220.      |
| `/history`                                       | Локальный поиск по истории, `DeleteHistoryDialog.tsx` (доступное подтверждение удаления), поля `productNameEs`/`variantNameEs`, `history/page.test.tsx`         | **ждёт выбора оператора**: правки размеров/отступов и `es`-подписи                                                                     | `05e23a8864` уже почти чистый функциональный коммит (переносится отдельно); `nameEs` приходит вместе с испанским блоком `f4a1eadfb1`.                           |
| `/family`                                        | `GET/POST /api/family`, `src/lib/services/family*.ts`, приглашения, QR (`qrcode.react`), архив, заметки, `FamilyImport.tsx`, `family.spec.ts`                   | **ждёт выбора оператора**: компоновка `FamilyBoard.tsx`, `FamilyItems.tsx`, `FamilySettings.tsx`                                       | API, миграции и `services/family*.ts` — отдельные PR; визуальное оформление доски не блокирует бэкенд-контракт.                                                 |
| `/admin`, `/admin/products`                      | `requireAdmin()` + `ADMIN_OWNER_ID` (`admin-owner.ts`), `adminTaskCounts` (`admin-tasks.ts`), русский язык без перезаписи cookie, поле `nameEs` в `ProductForm` | **ждёт выбора оператора**: карточки задач на дашборде `/admin` и оформление таблицы/формы `/admin/products`                            | В `3f225e4053` отделить проверку `ADMIN_OWNER_ID` и русскую фиксацию `proxy.ts`/`admin/layout.tsx` от карточек дашборда. В `f4a1eadfb1` поле `nameEs` отдельно. |
| Общая навигация (`UserMenu`, `MobileNav`, шапка) | `aria-current="page"`, подсветка вкладки списков на `/family`, `LanguageSwitcher.tsx` (возврат языка покупателя после `/admin`)                                 | **ждёт выбора оператора**: иконки настроек/выхода вместо текста на `max-sm`, `clamp()`-шрифты, `gap`/`min-h` правки                    | `8781b8ae40` смешивает `aria-current`/ветку `/family` и визуал; сохранить защиту #213 (`isMobileNavShown(pathname)` в `UserMenu.tsx`).                          |

---

## 4. Коммиты (54 из `8b2aa3ad87..3fcf104eb2`)

Допустимые значения колонки «Решение»: `переносить`, `уже есть`, `не нужен`, `решает оператор`.

| SHA        | Тема                                                                                               | Блок         | Решение         | Причина                                                                                                                                |
| ---------- | -------------------------------------------------------------------------------------------------- | ------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 5c689dfe3a | Enable Prisma seeding and document the PostgreSQL browser fixture                                  | Остальное    | переносить      | В `origin/master:prisma.config.ts` нет строки `seed: 'tsx prisma/seed.ts'`; также полезны правки `TESTING_GUIDE.md`.                   |
| d80b98afb9 | Keep catalog retries and category moves consistent on PostgreSQL                                   | Остальное    | уже есть        | Логика перестановки категорий, повтора вариантов и `isGlobal` в `bulk-import` уже в `origin/master` (`de3e72d` / #224).                |
| 43c5000a27 | Use localized category order, variant pictures and bilingual emoji search                          | Остальное    | уже есть        | Поиск эмоджи по EN, картинки вариантов и обновление порядка по языку уже в `origin/master` (`de3e72d` / #224 и `a58b234` / #220).      |
| 05e23a8864 | Search recent history locally and confirm deletion in an accessible dialog                         | Мобильный UI | переносить      | В `origin/master` нет `DeleteHistoryDialog.tsx` и локального поиска по истории (`src/app/history/page.tsx`).                           |
| db30a6587d | Use the configured local port across parallel Playwright runs                                      | Остальное    | переносить      | #214 (`120f094`) поправил только `modal-footer-db-config.ts`; в 4 спеках `origin/master` всё ещё жёсткий `http://localhost:3000`.      |
| f7b472968d | Localize shopping and starter catalog search for Spanish and keep administration Russian           | RU/EN/ES     | решает оператор | Вводит локаль `es` и русскую фиксацию `/admin`; часть `src/i18n/messages/es/api.json` уже добавлена в `origin/master` (`c8940f2`).     |
| 99448a78bd | Read shopping screenshots locally and review text before import                                    | OCR          | решает оператор | Добавляет `tesseract.js`, 3 языковых пакета, `predev`/`prebuild` копирование WASM в `public/ocr-v7/` и конфликтует с `ImportList`.     |
| 4abe4cda75 | Add isolated family tables and same-family references before application rollout                   | Семья        | решает оператор | Миграция `20261212183000_family_lists`; нужна только если оператор включает семейный режим.                                            |
| d48335f584 | Separate personal and family shopping with single-use invitations and shared products              | Семья        | решает оператор | Основной бэкенд и UI семейного режима; конфликтует с `smart-create` и `product-search.ts` из #220 (`a58b234`).                         |
| 44efebcbb6 | Centralize per-account family and localized suggestion query keys                                  | Семья        | решает оператор | Ключи React Query для семейного режима; нужны только вместе с `d48335f584`.                                                            |
| 0be89d1f81 | Isolate simulated provider settings in PostgreSQL integration suites                               | Остальное    | переносить      | В `origin/master:src/lib/ai-quota.integration.test.ts` нет `vi.stubEnv` и `AI_MONTHLY_BUDGET_USD=1000` для 24 параллельных вызовов.    |
| 164ef91c10 | Align shopping, catalog, release and API docs with the application and check route coverage        | Остальное    | переносить      | Сверка покрытия роутов в `src/lib/docs-contract.test.ts` полезна; тексты доков требуют ручного слияния с #220/#221/#222/#228–#230.     |
| 6d5075a1d3 | Cover Spanish names in both tracked catalog snapshots                                              | RU/EN/ES     | решает оператор | Добавляет испанские пары в `src/i18n/catalog-es.json`; зависит от решения по языку `es`.                                               |
| 6cddd66833 | Keep the owner console Russian across navigation and restore shopper language                      | RU/EN/ES     | решает оператор | Меняет `LanguageSwitcher.tsx` так, чтобы визит в `/admin` не менял cookie языка покупателя.                                            |
| 01c7a2c4e3 | Wait for WebKit to lay out the modal trigger before measuring touch coordinates                    | Остальное    | переносить      | В `origin/master:tests/e2e/fixtures/modal-footer.ts` `openModal` ждёт ссылку `Аккаунт`, но не видимость самого `opener` (3 строки).    |
| d3810cec36 | Wait for the mounted catalog and keep WebKit modal responses in the fixture                        | Остальное    | переносить      | `serviceWorkers: 'block'` уже есть в `origin/master` (`modal-footer.spec.ts:56`), а ожидание `openAdminProducts` стоит перенести.      |
| f6cb7b7569 | Distinguish bakery items in Spanish search results                                                 | RU/EN/ES     | решает оператор | Правка 2 строк в `src/i18n/catalog-es.json`; зависит от решения по языку `es`.                                                         |
| b46cb98e98 | Track Spanish names across all image batches including the additions after November                | RU/EN/ES     | решает оператор | Расширение `src/i18n/catalog-es.json` (+540 строк); зависит от решения по языку `es`.                                                  |
| f2526af934 | Exercise catalog reconciliation explicitly and document disposable PostgreSQL fixtures             | Остальное    | переносить      | Явные проверки в `emoji-queue-replace.integration.test.ts` и инструкция одноразового PostgreSQL в `TESTING_GUIDE.md`.                  |
| f483491b87 | Check the selected variant alongside its English hint after session hydration                      | Остальное    | переносить      | Укрепление `tests/e2e/variant-add.local.spec.ts` (+11 строк).                                                                          |
| 96dcc43867 | Extend family storage for archive, notes and change tracking                                       | Семья        | решает оператор | Миграция `20261212191500_family_shopping_changes`; зависит от решения о семейном режиме и `4abe4cda75`.                                |
| d554bd6136 | Track family changes and support shared notes, archives, variants and batched text import          | Семья        | решает оператор | Бэкенд ревизий, архива, заметок и пакетного импорта семьи (`src/lib/services/family-import.ts`, `family-lines.ts`).                    |
| 4f30f0bf1c | Add nullable Spanish names to catalog rows and shopping snapshots                                  | RU/EN/ES     | решает оператор | Миграция `20261212192500_spanish_catalog_names`; зависит от решения по хранению `nameEs` (в `categories` колонки всё равно нет).       |
| f4a1eadfb1 | Store, edit and search Spanish product and variant names across personal shopping                  | RU/EN/ES     | решает оператор | CRUD, поиск и экспорт `nameEs`; зависит от миграции `20261212192500_spanish_catalog_names`.                                            |
| 3f225e4053 | Keep owner tools in Russian and surface catalog work on the dashboard                              | RU/EN/ES     | решает оператор | Вводит `ADMIN_OWNER_ID` (`auth-guards.ts`, `proxy.ts`) и счётчики задач на `/admin` — решение о доступе и дизайне админки.             |
| 8781b8ae40 | Make personal shopping easier to scan and share the photo review editor                            | Мобильный UI | решает оператор | Смешивает визуальную перестройку списков/навигации и выделение OCR-редактора `useImportEditor.tsx`; нужно разделять.                   |
| 2acb300ec5 | Bring back the tappable basket and save an optional first list in three languages                  | Мобильный UI | решает оператор | Смешивает дизайн лендинга/интерактивную корзину и функцию сохранения первого списка в `POST /api/lists` (`try-basket.ts`).             |
| 260b17af7a | Support family shopping by QR, shared picks, notes, reviewed photos and archive                    | Семья        | решает оператор | UI семейного режима, `qrcode.react` и подключение `FamilyImport.tsx` к OCR-редактору.                                                  |
| ef05a4ff96 | Localize the untitled family list per member and enforce phone layout checks in three languages    | Семья        | решает оператор | Локализация безымянного семейного списка и e2e-проверки раскладки телефона (зависит от семьи и `es`).                                  |
| 60dffaae4d | Carry Spanish product labels through catalog transfers                                             | RU/EN/ES     | решает оператор | Поддержка `nameEs` в `scripts/db-transfer.ts`; зависит от миграции `20261212192500_spanish_catalog_names`.                             |
| 94cf8255cc | Document the shopping journeys, product direction and staged release                               | Остальное    | решает оператор | Добавляет продуктовые гипотезы `PRODUCT.md`, обновлённые скриншоты и доки ещё не принятых функций.                                     |
| 3ff917d63a | Isolate the coffee fixtures used simultaneously by two browser journeys                            | Остальное    | переносить      | Изоляция фикстур в `tests/e2e/image-locales.spec.ts` (часть `tests/e2e/family.spec.ts` — только если переносится семейный режим).      |
| ede4db979c | Wait for the client and the localized search response in phone screenshots                         | Остальное    | переносить      | Устраняет гонку ожидания в `tests/e2e/localized-sweep.local.spec.ts` (нужно для `AGE-2024`).                                           |
| eab3fb0dc0 | Keep the second admin tab on the local image fixture and wait for preview readiness                | Остальное    | переносить      | Стабилизация `tests/e2e/product-main-image-version.spec.ts` (+7 строк).                                                                |
| d8a45cbb79 | Keep Russian and Spanish catalog search usable with a plain C database locale                      | Остальное    | переносить      | Чинит поиск при `C`-локали PostgreSQL в `src/lib/services/product-search.ts` (адаптировать под версию из `a58b234` / #220).            |
| d23c2f5a2f | Record ClickMoji audience hypotheses and prepare a private side-by-side product photo trial        | Остальное    | не нужен        | Исследовательский скрипт `scripts/emoji-photo-probe.ts`, не продукт; гипотезы в `PRODUCT.md` не относятся к переносу кода.             |
| a541e08456 | Compare Nano Banana models using a single unlabelled grocery photo and record first observations   | Остальное    | не нужен        | Разовый эксперимент сравнения моделей в `scripts/emoji-photo-probe.ts` и заметки `docs/photo-emoji.md`.                                |
| 3e4a8d1ac9 | Compare photo emoji prompts against catalog illustrations and record costs                         | Остальное    | не нужен        | Промежуточная проба промптов и оценка затрат в `docs/photo-emoji.md`.                                                                  |
| 1b6e95db5c | Enlarge shopping icons, switch catalog density and browse varieties without losing product iden... | Мобильный UI | решает оператор | Крупные иконки, `useCatalogDensity`, `catalog-groups.ts` и дублирующие #210 файлы `public/category-art/*.webp` (арт не переносить).    |
| 90db32849e | Limit catalog-style photo trials to one Banana 2.1 call with explicit style references             | Остальное    | не нужен        | Промежуточная настройка офлайн-пробы `scripts/emoji-photo-probe.ts`.                                                                   |
| ee80e0d676 | Estimate photo trial spend using the reported image token breakdown                                | Остальное    | не нужен        | Заметки о подсчёте цены пробы в `docs/photo-emoji.md`.                                                                                 |
| a38b5119dd | Match photo trials to catalog scale and preserve light packaging on transparent backgrounds        | Остальное    | не нужен        | Изменение `src/lib/services/emoji-image-normalize.ts` позже полностью откачено коммитом `08d07027ba`.                                  |
| af14ecbb7d | Make shopping rows easier to read and wrap full names on narrow screens                            | Мобильный UI | решает оператор | Визуальные правки строк списка покупок на узком экране (перенос длинных названий).                                                     |
| 08d07027ba | Judge the revised photo prompt using unmodified first responses                                    | Остальное    | не нужен        | Откатывает правку `emoji-image-normalize.ts` из `a38b5119dd` (чистый diff с `8b2aa3ad87` нулевой).                                     |
| 3fca50792b | Adjust shopping list text and images in four steps with buttons or two fingers                     | Мобильный UI | решает оператор | Новый UX масштабирования списка (`useListZoom.ts` и `ListViewControls.tsx`).                                                           |
| 0020f702d8 | Use one standalone product prompt without catalog images for named and photographed items          | Остальное    | не нужен        | Правка `src/lib/prompts/emoji-generation.ts` позже полностью откачена коммитом `6680640e0c`.                                           |
| 6680640e0c | Isolate multilingual text and single-photo prompt trials from the live emoji generator             | Остальное    | не нужен        | Откат `emoji-generation.ts`; временный файл `scripts/lib/emoji-trial-prompts.ts` удалён в `60ca592030`.                                |
| 60ca592030 | Match single-product emoji prompts to catalog style across text and photo inputs                   | Перс. эмоджи | решает оператор | Добавляет `src/lib/prompts/personal-emoji.ts`; нужен только при запуске персональных эмоджи.                                           |
| 2db65cf9fc | Preview personal emoji from text or a photo and charge only on save                                | Перс. эмоджи | решает оператор | Миграция `20261214230000_personal_emoji`, API `/api/personal-emoji`, квоты `freeEmojiSaves`/`emojiCredits`, UI `PersonalEmojiCreator`. |
| ec9330338b | Use Nano Banana 2.1 for text and photo personal emoji previews                                     | Перс. эмоджи | решает оператор | Фиксирует `gemini-nano-banana-2.1` без `maxOutputTokens` и с крупной локальной резервацией (~`131k` вход); вопрос по цене и политике.  |
| 5edc0b8749 | Integrate published account protections, guest cleanup and GenAI SDK into mobile build             | Остальное    | уже есть        | Merge-коммит, вливающий `8b2aa3ad87` (#205, #212, #213); `8b2aa3ad87` уже предок `origin/master`.                                      |
| d11e255542 | Bring back the bouncing groceries and let shoppers try three interactive list designs              | Мобильный UI | решает оператор | Визуальный дизайн лендинга `/` (анимация продуктов и 3 интерактивных макета).                                                          |
| 73146ede66 | Keep the shopping grid three across, scale tile contents and show full names on tap                | Мобильный UI | решает оператор | Сетка 3 колонки, `TileName.tsx`, обновление `ListViewControls.tsx` и лендинга.                                                         |
| 3fcf104eb2 | Use the browser text size for shopping names and zoom tile labels independently                    | Мобильный UI | решает оператор | Подстройка шрифтов под настройки браузера и независимый зум подписей плиток.                                                           |

**Сводка по решениям (всего 54):** `переносить` — 13, `уже есть` — 3, `не нужен` — 9,
`решает оператор` — 29.

---

## 5. Миграции (4 штуки)

В `origin/master` уже есть более свежая миграция **`20261220010000_add_import_requests`** (`7a94c33`
/ #221). Все четыре миграции ветки имеют более ранние временные метки (`20261212*` и `20261214*`).
При переносе **каждой** миграции в `master` её каталог **обязательно переименовывать** на новую
временную метку позже `20261220010000`, чтобы порядок в `prisma/migrations/` совпадал с порядком
наката на Production и не провоцировал путаницу в истории и проверках `prisma migrate status`.

Ни одна из четырёх миграций не затрагивает таблицу `import_requests`.

| Миграция                                 | Блок         | Решение         | Зависимости                                      | Влияние на существующие строки                                                                                                                                  | Менять timestamp?                            |
| ---------------------------------------- | ------------ | --------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `20261212183000_family_lists`            | Семья        | решает оператор | `users` (FK `ON DELETE CASCADE`)                 | Ноль влияния: создаёт 5 новых таблиц (`families`, `family_members`, `family_lists`, `family_products`, `family_items`) и триггер `family_member_left`.          | Да, строго позже `20261220010000`.           |
| `20261212191500_family_shopping_changes` | Семья        | решает оператор | `20261212183000_family_lists`                    | Меняет только таблицы семьи (`families.revision`, `family_lists.archivedAt`, `family_items.note`) и обновляет `cleanup_family_membership()`.                    | Да, строго позже новой метки `family_lists`. |
| `20261212192500_spanish_catalog_names`   | RU/EN/ES     | решает оператор | `products`, `product_variants`, `list_history_*` | Аддитивная: добавляет nullable `nameEs` / `productNameEs` / `variantNameEs` без перезаписи строк. **Не трогает** `categories` (для `AGE-2039` нужна отдельная). | Да, строго позже `20261220010000`.           |
| `20261214230000_personal_emoji`          | Перс. эмоджи | решает оператор | `users`, `products` (FK `ON DELETE CASCADE`)     | Добавляет в `users` колонки `emojiCredits` и `freeEmojiSaves` (`NOT NULL DEFAULT 0`, `CHECK >= 0`) и новую таблицу `personal_emojis` с `BYTEA` и `CHECK`.       | Да, строго позже `20261220010000`.           |

Дополнительно по правилам репозитория (`docs/ops.md`, раздел миграций): для каждой миграции сначала
идёт PR-A **только с SQL** в `prisma/migrations/`, куратор накатывает его в Production workflow
**Production migration**, проверяет `prisma migrate status`, и только потом вливается PR-B с
`prisma/schema.prisma` и кодом.

---

## 6. Порядок PR

Каждый PR с миграцией разбит на `PR-A` (только SQL) и `PR-B` (`schema.prisma` + код). Регрессия на
одноразовой БД указывается по существующим скриптам/тестам репозитория.

| №   | PR / содержимое                                                                                                                                                                                                                            | Зависимости                        | Миграция                                      | Проверки (одноразовая БД + 375 px)                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Инфраструктура тестов и `seed`: `5c689dfe3a`, `db30a6587d`, `0be89d1f81`, `01c7a2c4e3`, `d3810cec36` (часть), `f483491b87`, `3ff917d63a` (без `family`), `ede4db979c`, `eab3fb0dc0`, `f2526af934`                                          | Нет                                | Нет                                           | БД: `npm run test:catalog-postgres` / `src/lib/ai-quota.integration.test.ts`, `src/lib/services/emoji-queue-replace.integration.test.ts`. 375 px: `modal-footer.spec.ts`, `localized-sweep.local.spec.ts`.                 |
| 2   | Фикс `C`-локали поиска (`d8a45cbb79`, перенос на новый `product-search.ts` из #220) + выборочно `docs-contract.test.ts` из `164ef91c10`                                                                                                    | Нет                                | Нет                                           | БД: `src/lib/services/product-search.integration.test.ts` (проверка RU/ES при `C`-локали). 375 px: не требуется (API/поиск).                                                                                               |
| 3   | История покупок: `05e23a8864` (локальный поиск и `DeleteHistoryDialog.tsx`)                                                                                                                                                                | Нет                                | Нет                                           | БД: `src/app/history/page.test.tsx`. 375 px: `tests/e2e/history.spec.ts` и `tests/e2e/modal-footer.spec.ts`.                                                                                                               |
| 4   | **После ответа оператора по админке:** `ADMIN_OWNER_ID` и русский `/admin` без смены cookie (`6cddd66833`, `3f225e4053` без редизайна)                                                                                                     | Нет                                | Нет                                           | БД: `src/lib/auth-guards.test.ts`, `src/app/api/users/route.test.ts`. 375 px: `tests/e2e/language.spec.ts` (визит в `/admin` и возврат).                                                                                   |
| 5-A | **После ответа оператора по `es`:** SQL-only `spanish_catalog_names` (новое имя позже `20261220010000`)                                                                                                                                    | Нет                                | `*_spanish_catalog_names` (только SQL)        | Проверка куратором: бэкап, восстановление, `prisma migrate status`, nullable-проверка 4 новых колонок.                                                                                                                     |
| 5-B | Код `es`: `f7b472968d`, `6d5075a1d3`, `f6cb7b7569`, `b46cb98e98`, `f4a1eadfb1`, `60dffaae4d` (слияние `es/api.json` с `c8940f2`)                                                                                                           | PR 5-A накатан в Production        | Нет (schema из 5-A)                           | БД: `src/lib/services/product-search.integration.test.ts`, `src/test/db-maintenance.integration.test.ts`, `product-main-image.integration.test.ts`. 375 px: `tests/e2e/language.spec.ts`, `localized-sweep.local.spec.ts`. |
| 6   | **После ответа оператора по OCR:** `99448a78bd` + `useImportEditor.tsx` (выделенный из `8781b8ae40`), адаптация к `ImportListModal` из #220                                                                                                | Решение по размеру бандла          | Нет                                           | БД: `src/app/api/lists/import-text/import-text.integration.test.ts` (проверка, что OCR не тратит AI-бюджет). 375 px: `tests/e2e/screenshot-import.spec.ts`.                                                                |
| 7-A | **После ответа оператора по семье:** SQL-only `family_lists` + `family_shopping_changes` (два последовательных SQL или один объединённый; метки позже `20261220010000`)                                                                    | Нет                                | `*_family_lists`, `*_family_shopping_changes` | Проверка куратором: бэкап, восстановление, `prisma migrate status`, проверка 5 таблиц и триггера `family_member_left`.                                                                                                     |
| 7-B | Код семьи: `d48335f584`, `44efebcbb6`, `d554bd6136`, `260b17af7a`, `ef05a4ff96` (адаптация `smart-create` к #220 и без Unicode-эмоджи)                                                                                                     | PR 7-A (+ PR 6 для `FamilyImport`) | Нет (schema из 7-A)                           | БД: `src/app/api/family/family.integration.test.ts` (включая удаление аккаунта участника и сброс приглашений). 375 px: `tests/e2e/family.spec.ts`.                                                                         |
| 8-A | **После ответа оператора по личным эмоджи и модели:** SQL-only `personal_emoji` (метка позже `20261220010000`)                                                                                                                             | Нет                                | `*_personal_emoji` (только SQL)               | Проверка куратором: бэкап, восстановление, `prisma migrate status`, проверка `CHECK`-ограничений и `emojiCredits`/`freeEmojiSaves`.                                                                                        |
| 8-B | Код личных эмоджи: `60ca592030`, `2db65cf9fc`, `ec9330338b` (с выбранной моделью и решением по `retention-tables.mjs`)                                                                                                                     | PR 8-A накатан в Production        | Нет (schema из 8-A)                           | БД: `src/app/api/personal-emoji/route.integration.test.ts`, `src/lib/personal-emoji-pricing.test.ts`. 375 px: `PersonalEmojiCreator.test.tsx`, `modal-footer.spec.ts`.                                                     |
| 9   | **После ответа оператора по дизайну (ждёт выбора):** мобильный UI, масштаб, плотность, лендинг (`8781b8ae40` остаток, `2acb300ec5`, `1b6e95db5c` без `category-art`, `af14ecbb7d`, `3fca50792b`, `d11e255542`, `73146ede66`, `3fcf104eb2`) | Решения по макетам из раздела 8    | Нет                                           | БД: `src/app/api/lists/route.ts` / `basket-save.spec.ts` (для первого списка). 375 px: `shopping-list-compact.spec.ts`, `landing.spec.ts`, `try-basket.spec.ts`, `variant-navigation.spec.ts`.                             |

Примечание: для `AGE-2039` (испанские названия **категорий**) потребуется отдельный новый PR-A/PR-B
вне этой ветки, так как `20261212192500_spanish_catalog_names` не меняет таблицу `categories`.

---

## 7. Риски для `AGE-1977`, `AGE-1929` и `AGE-2074`

### 7.1. `AGE-1977` (защита последнего админа, дубль «Аккаунт», коды ошибок, форма пароля Google-only) + `AGE-1895` (#209) + `AGE-1898` (#223)

- **Что проверено:** дифф `8b2aa3ad87..refs/audit/age-2080` по `src/app/account/`,
  `src/app/api/account/`, `src/app/api/users/`, `src/lib/account.ts`, `src/lib/auth-guards.ts`,
  `src/lib/auth.ts`, `src/lib/auth-security.ts`, `src/lib/auth-tokens.ts`, `src/lib/email.ts`,
  `src/components/UserMenu.tsx`, `src/components/layout/MobileNav.tsx` и результат слияния
  `5edc0b8749`.
- **Защита последнего активного админа (`deleteAccount` с `FOR UPDATE`):** **не затронута**. В
  `refs/audit/age-2080` не менялись `src/app/account/page.tsx`, `src/app/api/account/route.ts`,
  `src/app/api/account/password/route.ts`, `src/lib/account-delete.integration.test.ts` (сравнение с
  `8b2aa3ad87`). В `src/lib/account.ts` добавлены только `es: 'eliminar'`, поля `nameEs` и
  `freeEmojiSaves`/`emojiCredits` в экспорт, а также проверка всех значений `ACCOUNT_DELETE_PHRASES`.
- **Коды ошибок аккаунта и скрытие формы пароля Google-only:** **не затронуты**.
- **Дубль «Аккаунт» в мобильной шапке:** **риск при слепом разрешении конфликта** в
  `src/components/UserMenu.tsx`. Ветка сохраняет проверку `isMobileNavShown(pathname) ? 'hidden sm:inline-flex' : 'inline-flex'` (подтверждено по `git show --cc 5edc0b8749 -- src/components/UserMenu.tsx`), но меняет стили и текст (`hidden min-[410px]:inline md:hidden`), поэтому при ручном переносе нужно не потерять условие `isMobileNavShown(pathname)`.
- **Ограничение `requireAdmin()` (`AGE-1898` / #223):** `3f225e4053` добавляет условие
  `!matchesAdminOwner(result.session.user.id)` в `src/lib/auth-guards.ts` и `src/proxy.ts`. Отказ
  гостевым админам (`result.session.user.isGuest`) сохранён, но если `ADMIN_OWNER_ID` задан неверно,
  владелец заблокирует сам себя в `/admin`.
- **Файлы из #209 и #223, конфликтующие по базе:** `src/lib/account.ts`, `src/lib/email.test.ts`,
  `src/lib/guest-upgrade.integration.test.ts`, `src/i18n/messages/{en,ru}/{account,api}.json`,
  `prisma/schema.prisma`, `docs/api.md` — при переносе из ветки брать только целевые правки, не
  перезаписывать файлы целиком (иначе откатятся правки #209/#223).

### 7.2. `AGE-1929` (импорт картинок категорий #210: единая БД бэкапа и записи, SHA до привязки, перепроверка в короткой транзакции)

- **Что проверено:** `git diff --stat 8b2aa3ad87..refs/audit/age-2080` по `scripts/backup/`,
  `scripts/emoji-import.ts`, `scripts/db-categories.ts`, `scripts/lib/age-1919*`,
  `scripts/lib/import-plan-binding*`, а также пересечение файлов с `8ebdf0f` (#210).
- **Скрипты защиты `AGE-1929`:** **не затронуты** (0 изменённых файлов в `scripts/backup/`,
  `scripts/emoji-import.ts`, `scripts/db-categories.ts`).
- **Риск на уровне витрины и категорий (обход результата #210):** коммит `1b6e95db5c` добавляет 19
  файлов `public/category-art/*.webp` и `src/lib/category-art.ts` и конфликтует (`add/add`) с
  `origin/master` в `src/components/catalog/CategoryIcon.tsx` и
  `src/components/landing/CategoryShowcase.tsx` (а также в `src/app/categories/page.tsx`,
  `src/app/page.tsx`, `src/hooks/useCatalogCategories.ts`). Если перенести `CategoryIcon.tsx` и
  `category-art.ts` из ветки, витрина начнёт показывать статические файлы `/category-art/*.webp`
  вместо проверенных через `AGE-1929` URL в БД (с явным хардкодом старых 5 ключей UploadThing в
  `src/lib/category-art.ts`), фактически обходя схему `8ebdf0f`.
- **Риск порядка категорий (`de3e72d` / #224):** `add/add` конфликт в
  `src/lib/services/category-order.ts` — нельзя заменять версию `origin/master` (`freeCategoryPosition`
  / `swapCategoryPosition`) на версию ветки (`makeCategorySpace` / `prepareCategoryMove`).
- **Косвенный риск `scripts/backup/retention-tables.mjs` (`60db0aa` / #222):** черновики
  `personal_emojis` живут 24 часа и удаляются; при включении `20261214230000_personal_emoji` нужно
  отдельно решить, добавлять ли `public.personal_emojis` (с учётом, что сохранённые товары живут
  постоянно — значит таблицу **нельзя** целиком добавлять в `RETENTION_TABLES` без риска скрыть
  реальную потерю сохранённых картинок!).

### 7.3. `AGE-2074` (текстовая модель по умолчанию Gemini Helium #230, запрет `gemini-3.8-flash`, картинка `gemini-3.1-flash-image`) + #228, #229

- **Что проверено:** `git diff --stat 8b2aa3ad87..refs/audit/age-2080` по
  `src/lib/services/google-text-model.ts`, `src/lib/services/google-text-generation.ts`,
  `src/lib/services/text-ai-errors.ts`; `git grep` по `gemini-3.8-flash`, `gemini-helium`,
  `gemini-3.1-flash-image`, `gemini-nano-banana-2.1` в `refs/audit/age-2080`.
- **Файлы текстовой модели (`google-text-model.ts`, `google-text-generation.ts`, `text-ai-errors.ts`):**
  ветка их **не редактировала** относительно `8b2aa3ad87`, **НО** из-за отставания базы на 17
  коммитов снимок ветки содержит `gemini-3.8-flash` (и 0 упоминаний `gemini-helium`) в:
  - `src/lib/services/google-text-model.ts:4` (`DEFAULT_GOOGLE_TEXT_MODEL = 'gemini-3.8-flash'`)
  - `src/lib/ai-pricing.ts:39,43` (конфликт при слиянии — тариф `gemini-3.8-flash`)
  - `.env.example:57,59`
  - `docs/ai.md:39,45` и `docs/ops.md:33,35`
  - 6 тестовых файлах: `src/lib/ai-budget.test.ts`, `src/lib/services/ai-products-retry.test.ts`,
    `src/lib/services/ai-products-text-model.test.ts`,
    `src/lib/services/google-text-capabilities.test.ts`,
    `src/lib/services/google-text-model.test.ts`, `src/lib/services/google-text-transport.test.ts`.
    Если разрешать конфликты в пользу ветки в `ai-pricing.ts`, `.env.example`, `docs/ai.md` или
    `docs/ops.md`, вернётся запрещённый `gemini-3.8-flash`.
- **Модель картинок каталога (`gemini-3.1-flash-image`):** в `refs/audit/age-2080:src/lib/ai-pricing.ts:26`
  оставлена без изменений.
- **Новый обход политики жёсткого потолка (риск для `AGE-2074` и `AGE-1042`):** коммит `ec9330338b`
  в `src/lib/ai-pricing.ts:160` (`PERSONAL_EMOJI_MODEL = 'gemini-nano-banana-2.1'`),
  `src/lib/image-ai-call.ts` и `src/lib/services/emoji-image-adapters.ts` вводит отдельную модель для
  личных эмоджи **мимо** `SUPPORTED_GOOGLE_IMAGE_MODELS`, опускает `maxOutputTokens` в запросе к SDK
  и полагается только на локальную резервацию (`131_072` входных + `32_768` выходных токенов).

---

## 8. Вопросы для оператора

1. **Испанский язык (`es`) и русская админка:** включаем ли третью локаль `es` для покупателей (и
   миграцию `spanish_catalog_names`)? Нужна ли отдельная миграция для `categories.nameEs` (`AGE-2039`)?
   - _Вариант А (переносить RU/EN/ES + русская админка):_ новый цикл переводов, 2 PR миграции,
     поддержка 3 языков в тестах и e2e.
   - _Вариант Б (отложить `es`, оставить RU/EN):_ меньше конфликтов и миграций, но `es/api.json`
     остаётся точечным из #229.
2. **Ограничение доступа к `/admin` по `ADMIN_OWNER_ID` (`3f225e4053`):** нужно ли привязать консоль
   только к одному ID аккаунта?
   - _Вариант А (да, с переменной `ADMIN_OWNER_ID`):_ дополнительная защита, но ошибка в env отрежет
     вход в `/admin`.
   - _Вариант Б (нет, оставить только `role === 'ADMIN' && !isGuest`):_ проще эксплуатация, работает
     правило #223.
3. **Семейный режим (`families`, QR-приглашения, архив, общие списки):** переносим ли в продукт?
   - _Вариант А (да):_ 2 SQL-миграции, новая зависимость `qrcode.react`, адаптация `smart-create` и
     поддержка общих списков в e2e (`AGE-2024`).
   - _Вариант Б (нет / позже):_ не усложняем схему БД и права доступа сейчас.
4. **Локальный OCR скриншотов (`tesseract.js` в браузере):** приемлемы ли новые зависимости и
   копирование WASM + 3 файлов `traineddata.gz` в `public/ocr-v7/` на `predev`/`prebuild`?
   - _Вариант А (да):_ распознавание работает на клиенте без paid AI; растёт объём деплоя и время
     сборки.
   - _Вариант Б (нет):_ отложить OCR или искать серверное решение.
5. **Персональные эмоджи из фото и текста и модель `gemini-nano-banana-2.1`:** запускаем ли функцию
   и какую модель допускаем при условии, что у `gemini-nano-banana-2.1` нет жёсткого
   `maxOutputTokens` у Google?
   - _Вариант А (`gemini-nano-banana-2.1` с локальной резервацией):_ ближе к качеству проб, но
     риск превышения цены провайдером и быстрый расход месячного потолка `$10.00` (резерв под фото
     учитывает `131_072` входных токенов).
   - _Вариант Б (только одобренная модель с потолком `gemini-3.1-flash-image`):_ соблюдает строгий
     контроль цены `AGE-1042`, но нужна перепроверка качества и поддержки фото-входа.
   - _Вариант В (отложить функцию):_ не добавлять `personal_emojis` (`BYTEA` в БД) и квоты
     `freeEmojiSaves`/`emojiCredits` до решения по монетизации и модели.
6. **Мобильный UI, масштаб, сетка 3 колонки и новый лендинг:** какой внешний вид принимается?
   - _Вариант А (переносить дизайн ветки по частям):_ 4 шага масштаба и щипок, сетка 3 колонки с
     `TileName`, плотность каталога свайпом, интерактивная корзина с 3 макетами на `/`.
   - _Вариант Б (выбрать отдельные элементы, например только `useListZoom` или только лендинг):_
     остальное оставить как в `origin/master`.
   - _Вариант В (не менять внешний вид):_ перенести только функциональную часть (поиск/диалог истории
     и при необходимости сохранение первого списка из 3 пар).
7. **Показ картинок категорий:** подтвердить, что оставляем схему #210 (`8ebdf0f`, `imageUrl` из БД)
   и **не** переносим `public/category-art/*.webp` из `1b6e95db5c`.

---

## 9. Как проверялись числа

Ветка `codex/clickmoji-audit-1212` доступна только локально в `refs/audit/age-2080`; резервная
копия хранится в bundle `/Volumes/980proData/devdisk/backups/clickmoji-audit-1212-3fcf104eb2.bundle`.

### Сверка 54 коммитов (равенство множеств, число 54, без дублей)

```sh
diff -u \
  <(git rev-list 8b2aa3ad87..3fcf104eb2 | cut -c1-10 | sort) \
  <(awk -F'|' '/^\| [0-9a-f]{10} / { gsub(/ /, "", $2); print $2 }' docs/audit-1212-inventory.md | sort) \
  && echo "COUNT=$(awk -F'|' '/^\| [0-9a-f]{10} / { gsub(/ /, "", $2); print $2 }' docs/audit-1212-inventory.md | wc -l | tr -d ' ')" \
  && echo "DUPS=$(awk -F'|' '/^\| [0-9a-f]{10} / { gsub(/ /, "", $2); print $2 }' docs/audit-1212-inventory.md | sort | uniq -d | wc -l | tr -d ' ')"
```

Ожидаемый результат: пустой diff, `COUNT=54`, `DUPS=0`.

### Список 4 миграций ветки

```sh
git diff --name-status 8b2aa3ad87..refs/audit/age-2080 -- prisma/migrations/
```

Ожидаемый результат: ровно 4 строки `A`:
`20261212183000_family_lists`, `20261212191500_family_shopping_changes`,
`20261212192500_spanish_catalog_names`, `20261214230000_personal_emoji`.

### Что помечено как `UNKNOWN`

- Актуальные задачи/комментарии в Linear (доступа к Linear нет; использован только контекст из
  задания).
- Точная стоимость и биллинг `gemini-nano-banana-2.1` на реальном ключе и наличие/формат отчёта о
  происхождении старых товаров для `AGE-1042` (в ветке нет такого скрипта/отчёта; в `origin/master`
  проверен только `scripts/report-missing-pictures.ts`).
- Прогон e2e-тестов самой ветки на одноразовой БД (ветка не чекаутилась, проверка кода шла только
  через `git show`, `git diff`, `git log` и `git merge-tree`).
