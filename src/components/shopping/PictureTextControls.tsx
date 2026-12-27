import { ImagePlus, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useRef } from 'react';
import { locales, type Locale } from '@/i18n/config';
import { PICTURE_TYPES } from '@/lib/picture-text';
import { cn } from '@/lib/utils';

interface PictureTextControlsProps {
  state: 'idle' | 'reading' | 'done';
  language: Locale;
  disabled: boolean;
  onLanguage: (language: Locale) => void;
  onFile: (file: File) => void;
  onCancel: () => void;
  /** The language goes below the button when large text leaves no room beside it. */
  wraps?: boolean;
}

const notes = {
  idle: 'importModal.pictureStays',
  reading: 'importModal.pictureReading',
  done: 'importModal.pictureDone',
} as const;

/** Chooses a photo or a screenshot of a list and its language; shows and stops the reading. */
export function PictureTextControls({
  state,
  language,
  disabled,
  onLanguage,
  onFile,
  onCancel,
  wraps = false,
}: PictureTextControlsProps) {
  const t = useTranslations('lists');
  const input = useRef<HTMLInputElement>(null);
  const reading = state === 'reading';

  return (
    <div className="mt-2">
      <div className={cn('flex items-center gap-2', wraps && 'flex-wrap')}>
        {/* One button for both, so that keyboard focus stays when the reading starts and ends. */}
        <button
          type="button"
          disabled={disabled}
          onClick={() => (reading ? onCancel() : input.current?.click())}
          className={cn(
            'flex min-h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-lg border-2 border-indigo-200 bg-indigo-50 px-3 text-sm font-semibold text-indigo-800 transition-colors hover:bg-indigo-100 disabled:opacity-50',
            wraps && 'basis-40 @max-[18rem]:flex-wrap @max-[18rem]:p-1'
          )}
        >
          {reading ? (
            <Loader2 className="size-5 shrink-0 animate-spin" aria-hidden="true" />
          ) : (
            <ImagePlus className="size-5 shrink-0" aria-hidden="true" />
          )}
          <span>{t(reading ? 'importModal.pictureStop' : 'importModal.picture')}</span>
        </button>
        <input
          ref={input}
          type="file"
          hidden
          accept={PICTURE_TYPES.join(',')}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            // The same file can be chosen again after a failure.
            event.currentTarget.value = '';
            if (file) onFile(file);
          }}
        />
        <select
          aria-label={t('importModal.pictureLanguage')}
          value={language}
          disabled={disabled || reading}
          onChange={(event) => onLanguage(event.target.value as Locale)}
          className="h-11 shrink-0 rounded-lg border-2 border-gray-300 bg-white px-2 text-base text-gray-900 disabled:opacity-50"
        >
          {locales.map((code) => (
            <option key={code} value={code}>
              {code.toUpperCase()}
            </option>
          ))}
        </select>
      </div>
      <p role="status" className="mt-2 text-sm text-gray-600">
        {t(notes[state])}
      </p>
    </div>
  );
}
