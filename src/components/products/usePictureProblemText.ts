'use client';

import { useLocale, useTranslations } from 'next-intl';
import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';
import type { PictureInfo, Problem } from '@/lib/personal-picture-client';

const USED_UP = {
  ai_month_used_up: 'monthlyUsedUp',
  personal_share_used_up: 'shareUsedUp',
  personal_attempts_used_up: 'attemptsUsedUp',
} as const;

export const isUsedUp = (code: string): code is keyof typeof USED_UP => code in USED_UP;

/** The first moment of the next UTC month: the day every used up reason ends. */
const nextMonth = () => {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
};

/**
 * The text of a problem in the language of the screen now. It is made from the code, so it changes
 * with the language, and it says that an attempt was counted only when the server has said so.
 */
export function usePictureProblemText(usedUp: PictureInfo['usedUp']) {
  const locale = useLocale();
  const server = useTranslations('api.personalEmoji');
  const quota = useTranslations('api.aiQuota');
  const api = useTranslations('api');
  const products = useTranslations('api.products');
  const photo = useTranslations('account.avatar.photoIssue');
  const own = useTranslations('catalog.personalPicture.errors');

  function reason({ code }: Problem): string {
    if (isUsedUp(code)) {
      const until = usedUp ? Date.parse(usedUp.until) : NaN;
      const date = new Intl.DateTimeFormat(locale, {
        day: 'numeric',
        month: 'long',
        timeZone: 'UTC',
      }).format(Number.isNaN(until) ? nextMonth() : until);
      return quota(USED_UP[code], { date });
    }
    switch (code) {
      case 'failed':
        return server('failed');
      case 'personal_pictures_off':
        return server('off');
      case 'personal_request_invalid':
        return server('invalidRequest');
      case 'personal_name_invalid':
        return server('invalidName', { max: AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH });
      case 'personal_product_gone':
        return server('productGone');
      case 'personal_category_invalid':
        return products('invalidCategoryId');
      case 'PHOTO_TYPE':
      case 'PHOTO_ANIMATED':
      case 'PHOTO_FILE_TOO_LARGE':
      case 'PHOTO_TOO_LARGE':
      case 'PHOTO_DIMENSIONS':
      case 'PHOTO_UNREADABLE':
        return photo(code);
      case 'personal_exact_card':
        return server('exactCard');
      case 'PRODUCT_CHOICE_REQUIRED':
        return products('choiceRequired');
      case 'PRODUCT_SEARCH_FAILED':
        return products('searchFailed');
      case 'personal_google_unavailable':
        return server('googleUnavailable');
      case 'personal_refused_by_rules':
        return server('refusedByRules');
      case 'personal_no_picture':
        return server('noPicture');
      case 'ai_off':
        return quota('disabled');
      case 'ai_day_used_up':
        return quota('exhausted');
      case 'ai_busy':
        return quota('busy');
      case 'ai_unavailable':
        return quota('unavailable');
      case 'rate_limited':
        return api('rateLimited');
      case 'personal_press_invalid':
        return server('pressInvalid');
      case 'personal_draft_expired':
        return server('draftExpired');
      case 'personal_saved_gone':
        return server('savedGone');
      case 'already_saved':
        return server('alreadySaved');
      case 'personal_save_failed':
        return server('saveFailed');
      case 'personal_draft_replaced':
      case 'need_photo':
      case 'save_unconfirmed':
      case 'signed_out':
        return own(code);
      default:
        return server('requestFailed');
    }
  }

  return (problem: Problem) =>
    problem.counted === true ? `${reason(problem)} ${server('counted')}` : reason(problem);
}
