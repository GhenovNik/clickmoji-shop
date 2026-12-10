export const imageLocaleCopy = {
  ru: {
    title: 'Языки картинок каталога',
    back: 'К администрированию',
    download: 'Скачать отчёт (JSON)',
    language: 'Язык',
    product: 'Товар',
    reason: 'Причина',
    totals: 'Итоги',
    queue: 'Очередь по языкам',
    labelling: 'Разметка основных картинок',
    emptyQueue: 'Языковых пробелов нет.',
    emptyLabelling: 'Все основные картинки размечены.',
    previewUnavailable: 'Предпросмотр этого адреса недоступен.',
    none: 'Без текста',
    'foreign-text': 'Чужой текст',
    'missing-image': 'Нет картинки',
    unlabelled: 'Не размечено',
    errors: {
      stale: 'Картинка или её метка изменилась. Обновите страницу.',
      unavailable: 'Сохранение недоступно. Повторите попытку позже.',
      forbidden: 'Требуются права администратора.',
      invalid: 'Неверная метка картинки.',
    },
  },
  en: {
    title: 'Catalogue image languages',
    back: 'Back to administration',
    download: 'Download report (JSON)',
    language: 'Language',
    product: 'Product',
    reason: 'Reason',
    totals: 'Totals',
    queue: 'Language gaps',
    labelling: 'Label primary images',
    emptyQueue: 'There are no image language gaps.',
    emptyLabelling: 'All primary images are labelled.',
    previewUnavailable: 'A preview is unavailable for this address.',
    none: 'No text',
    'foreign-text': 'Text in another language',
    'missing-image': 'No image',
    unlabelled: 'Unlabelled',
    errors: {
      stale: 'The image or its label has changed. Refresh the page.',
      unavailable: 'Saving is unavailable. Try again later.',
      forbidden: 'Administrator access is required.',
      invalid: 'The image label is invalid.',
    },
  },
};

export function getImageLocaleCopy(locale: string) {
  return locale === 'en' ? imageLocaleCopy.en : imageLocaleCopy.ru;
}
