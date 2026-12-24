'use client';

import Image from 'next/image';
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { localizedName } from '@/lib/catalog-name';
import {
  groupLibraryItems,
  type LibraryItem,
  type LibraryPicture,
} from '@/lib/emoji-library-picture';

interface EmojiPickerProps {
  // Only a category still chooses an emoji; without `onChange` the picker offers pictures only.
  value?: string;
  onChange?: (emoji: string) => void;
  productName: string;
  productNameEn?: string;
  productDescription?: string;
  isRequired?: boolean;
  // Called once a generation request is sent, before its answer can arrive. It may return a
  // check that tells whether this request is still the latest picture selection (AGE-1620).
  onGenerateStart?: () => (() => boolean) | void;
  onGenerateImage?: (imageUrl: string) => void;
  onSelectLibraryImage?: (
    picture: Pick<LibraryPicture, 'imageUrl' | 'imageTextLocale' | 'localizedImages'>
  ) => void;
}

interface EmojiResult {
  emoji: string;
  label: string;
  shortcodes?: string[];
}

async function preparePhoto(file: File) {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 384 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.88).split(',')[1];
  } finally {
    bitmap.close();
  }
}

export default function EmojiPicker({
  value = '',
  onChange,
  productName,
  productNameEn,
  productDescription,
  isRequired = false,
  onGenerateStart,
  onGenerateImage,
  onSelectLibraryImage,
}: EmojiPickerProps) {
  const [photo, setPhoto] = useState<File>();
  const [branded, setBranded] = useState(false);
  const t = useTranslations('admin');
  const locale = useLocale();
  // Each button's explanation is linked to it with aria-describedby (AGE-1620).
  const suggestHintId = useId();
  const generateHintId = useId();
  const libraryHintId = useId();
  const [results, setResults] = useState<EmojiResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState('');
  const [libraryItems, setLibraryItems] = useState<LibraryPicture[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState('');

  const searchLibrary = async (query: string) => {
    setLibraryLoading(true);
    setLibraryError('');
    try {
      const res = await fetch(`/api/emoji/library?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setLibraryItems(groupLibraryItems((data.items || []) as LibraryItem[]));
    } catch (error) {
      console.error('Error searching emoji library:', error);
      setLibraryItems([]);
      setLibraryError(t('emojiPicker.libraryLoadFailed'));
    } finally {
      setLibraryLoading(false);
    }
  };

  const toggleLibrary = () => {
    if (libraryOpen) {
      setLibraryOpen(false);
      return;
    }
    setLibraryOpen(true);
    setLibraryQuery(productName);
    void searchLibrary(productName);
  };

  const searchEmoji = async () => {
    if (!productName) {
      alert(t('emojiPicker.enterNameToSearch'));
      return;
    }

    setSearching(true);
    try {
      const res = await fetch(`/api/emoji/search?q=${encodeURIComponent(productName)}`);
      const data = await res.json();
      setResults(data.results || []);
    } catch (error) {
      console.error('Error searching emoji:', error);
      alert(t('emojiPicker.searchFailed'));
    } finally {
      setSearching(false);
    }
  };

  const generateAI = async () => {
    const nameToUse = productNameEn || productName;
    if (!nameToUse) {
      alert(t('emojiPicker.enterNameToGenerate'));
      return;
    }

    const stillCurrent = onGenerateStart?.();
    const isCurrent = () => (stillCurrent ? stillCurrent() : true);
    setGenerating(true);
    try {
      // The server stores the generated picture in the emoji library at once and returns its URL.
      const referenceJpeg = !onChange && branded && photo ? await preparePhoto(photo) : undefined;
      if (!isCurrent()) return;
      const generateRes = await fetch('/api/emoji/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(referenceJpeg && { 'x-product-photo': '1' }),
        },
        body: JSON.stringify({
          referenceJpeg,
          productName: nameToUse,
          ...(!onChange && branded && { branded }),
          name: productName || undefined,
          nameEn: productNameEn || undefined,
          description: productDescription?.trim() || undefined,
        }),
      });

      const generateData = await generateRes.json();

      if (!generateRes.ok || !generateData.imageUrl) {
        if (isCurrent()) alert(generateData.error || t('emojiPicker.generateFailed'));
        return;
      }

      onGenerateImage?.(generateData.imageUrl);
      if (isCurrent()) {
        alert(
          generateData.libraryRecorded === false
            ? t('emojiPicker.generatedNotInLibrary')
            : t('emojiPicker.generated')
        );
      }
    } catch (error) {
      console.error('Error generating AI emoji:', error);
      if (isCurrent()) alert(t('emojiPicker.generateFailed'));
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div className="md:col-span-2">
      <label className="block text-sm font-medium text-gray-700 mb-1">
        {t(onChange ? 'emojiPicker.label' : 'emojiPicker.pictureLabel')} {isRequired && '*'}
      </label>
      <div className="flex flex-col gap-2">
        {onChange && (
          <input
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-2xl text-gray-900"
            placeholder={isRequired ? '🍎' : t('emojiPicker.optionalPlaceholder')}
            required={isRequired}
          />
        )}
        <div
          className={`grid grid-cols-1 gap-2 ${onChange && onSelectLibraryImage ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}
        >
          {onChange && (
            <div className="flex flex-col gap-1">
              <button
                type="button"
                onClick={searchEmoji}
                disabled={searching || !productName}
                aria-describedby={suggestHintId}
                className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm"
              >
                {searching ? t('emojiPicker.searching') : t('emojiPicker.suggest')}
              </button>
              <p id={suggestHintId} className="text-xs text-gray-500">
                {t('emojiPicker.suggestHint')}
              </p>
            </div>
          )}
          {onGenerateImage && (
            <div className="flex flex-col gap-1">
              {!onChange && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={branded}
                    disabled={generating}
                    onChange={(event) => {
                      setBranded(event.target.checked);
                      setPhoto(undefined);
                    }}
                  />
                  {t('emojiPicker.branded')}
                </label>
              )}
              {!onChange && branded && (
                <label className="text-sm">
                  {t('emojiPicker.photo')}
                  <input
                    className="block w-full text-sm"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    disabled={generating}
                    onChange={(event) => setPhoto(event.target.files?.[0])}
                  />
                </label>
              )}
              <button
                type="button"
                onClick={generateAI}
                disabled={generating || (!productNameEn && !productName)}
                aria-describedby={generateHintId}
                className="px-4 py-2 bg-gradient-to-r from-pink-600 to-purple-600 hover:from-pink-700 hover:to-purple-700 text-white rounded-lg font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm"
                title={t('emojiPicker.generateTitle')}
              >
                {generating ? t('emojiPicker.generating') : '🎨 AI'}
              </button>
              <p id={generateHintId} className="text-xs text-gray-500">
                {t('emojiPicker.generateHint')}
              </p>
            </div>
          )}
          {onSelectLibraryImage && (
            <div className="flex flex-col gap-1">
              <button
                type="button"
                onClick={toggleLibrary}
                aria-expanded={libraryOpen}
                aria-describedby={libraryHintId}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-semibold transition-colors text-sm"
                title={t('emojiPicker.libraryTitle')}
              >
                {t('emojiPicker.library')}
              </button>
              <p id={libraryHintId} className="text-xs text-gray-500">
                {t('emojiPicker.libraryHint')}
              </p>
            </div>
          )}
        </div>
      </div>
      {libraryOpen && onSelectLibraryImage && (
        <div className="mt-2 p-2 bg-gray-50 rounded-lg border border-gray-200">
          <div className="flex gap-2">
            <input
              type="search"
              value={libraryQuery}
              onChange={(event) => setLibraryQuery(event.target.value)}
              onKeyDown={(event) => {
                // The picker sits inside the product form: Enter searches instead of saving it.
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void searchLibrary(libraryQuery);
                }
              }}
              placeholder={t('emojiPicker.libraryPlaceholder')}
              className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900"
            />
            <button
              type="button"
              onClick={() => void searchLibrary(libraryQuery)}
              className="px-3 py-2 bg-white border border-gray-300 rounded-lg text-sm text-gray-700 hover:border-emerald-500"
            >
              {t('emojiPicker.find')}
            </button>
          </div>
          {libraryLoading && (
            <p className="mt-2 text-sm text-gray-500">{t('emojiPicker.librarySearching')}</p>
          )}
          {libraryError && <p className="mt-2 text-sm text-red-600">{libraryError}</p>}
          {!libraryLoading && !libraryError && libraryItems.length === 0 && (
            <p className="mt-2 text-sm text-gray-500">{t('emojiPicker.libraryEmpty')}</p>
          )}
          {libraryItems.length > 0 && (
            <div className="mt-2 grid grid-cols-4 sm:grid-cols-6 gap-2 max-h-64 overflow-y-auto">
              {libraryItems.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => {
                    onSelectLibraryImage({
                      imageUrl: item.imageUrl,
                      imageTextLocale: item.imageTextLocale,
                      localizedImages: item.localizedImages,
                    });
                    setLibraryOpen(false);
                  }}
                  className="flex flex-col items-center gap-1 p-1 bg-white rounded-lg border border-gray-200 hover:border-emerald-500"
                  title={[item.name, item.nameEn, ...item.tags].filter(Boolean).join(' · ')}
                >
                  <span className="h-12 w-12 flex items-center justify-center overflow-hidden">
                    <Image
                      src={(item.imageUrl ?? Object.values(item.localizedImages)[0])!}
                      alt={localizedName(item, locale)}
                      width={48}
                      height={48}
                      className="h-12 w-12 object-contain"
                    />
                  </span>
                  <span className="w-full truncate text-[11px] text-gray-700">
                    {localizedName(item, locale)}
                    {Object.keys(item.localizedImages).map((language) => (
                      <span
                        key={language}
                        className="ml-1 rounded bg-emerald-100 px-1 text-[9px] font-bold text-emerald-700"
                      >
                        {language.toUpperCase()}
                      </span>
                    ))}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {onChange && results.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2 p-2 bg-gray-50 rounded-lg border border-gray-200">
          {results.map((result, index) => (
            <button
              key={index}
              type="button"
              onClick={() => {
                onChange(result.emoji);
                setResults([]);
              }}
              className="px-3 py-2 bg-white hover:bg-blue-50 border border-gray-200 rounded-lg text-left hover:border-blue-500 transition-colors flex items-center gap-3"
              title={result.label}
            >
              <span className="text-2xl leading-none">{result.emoji}</span>
              <span className="text-sm text-gray-700">
                {result.label}
                {result.shortcodes?.length ? (
                  <span className="ml-1 text-gray-400">/{result.shortcodes[0]}</span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
