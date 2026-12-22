'use client';

import Image from 'next/image';
import { useState, useRef, useEffect, useImperativeHandle, type Ref } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { localizedName } from '@/lib/catalog-name';
import { IMAGE_LANGUAGES } from '@/lib/image-languages';
import { imageLanguageLabel } from '@/lib/image-language-label';
import { localizedImagesOf, type LocalizedImages } from '@/lib/product-image';
import type { MainImageVersion } from '@/lib/product-main-image-version';
import type { PictureEdit as LocalizedImageEdit } from '@/lib/picture-storage';
import EmojiPicker from '../shared/EmojiPicker';
import ImagePreviewButton from '../shared/ImagePreviewButton';

// The server checks the same limit (AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH).
const MAX_NAME_LENGTH = 120;

interface Product {
  id: string;
  name: string;
  nameEn: string;
  nameEs?: string | null;
  isCustom: boolean;
  imageUrl: string | null;
  imageTextLocale?: string | null;
  updatedAt?: string;
  localizedImages?: unknown;
  categoryId: string;
  variants?: ProductVariant[];
}

interface ProductVariant {
  id?: string;
  name: string;
  nameEn: string;
  nameEs?: string | null;
}

interface Category {
  id: string;
  name: string;
  nameEn?: string | null;
  nameEs?: string | null;
  emoji: string;
  isCustom: boolean;
  imageUrl: string | null;
}

interface ProductFormProps {
  ref?: Ref<ProductFormHandle>;
  product: Product | null;
  categories: Category[];
  onSubmit: (data: FormData, imageUrl?: string) => Promise<void>;
  onCancel: () => void;
}

export interface ProductFormHandle {
  canClose: () => boolean;
}

// What the form works on: the pictures of the listed languages as the admin sees them.
type FormState = {
  name: string;
  nameEn: string;
  nameEs: string;
  categoryId: string;
  isCustom: boolean;
  imageUrl: string;
  // Language of the text on imageUrl: null = not labelled, 'none' = no text, otherwise a language.
  imageTextLocale: string | null;
  // Pictures in the picture languages, by language; a language without an entry has none.
  localizedImages: LocalizedImages;
  variants?: ProductVariant[];
};

// What the form submits: the same fields, but the pictures are an EDIT, not the whole dictionary.
// A language the admin changed carries its new URL, or `null` for a picture the admin removed; a
// language the admin did not touch is absent. The form shows only what the dictionary holds, so a
// picture that only the legacy English column still holds (written by the previous release) is
// invisible to it: submitting "everything I can see" would erase that address.
export type FormData = Omit<FormState, 'localizedImages'> & {
  localizedImages: LocalizedImageEdit;
  mainImageBaseline?: MainImageVersion | null;
};

// The wording of one picture-language field.
type PictureText = {
  savedLabel: string;
  newLabel: string;
  currentLabel: string;
  currentAlt: string;
  removeLabel: string;
};

const MAX_UPLOAD_MB = 3;
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

function readAsDataUrl(file: File, failureMessage: string) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error(failureMessage));
    reader.readAsDataURL(file);
  });
}

export default function ProductForm({
  ref,
  product,
  categories,
  onSubmit,
  onCancel,
}: ProductFormProps) {
  const t = useTranslations('admin');
  const locale = useLocale();
  const [initialData] = useState<FormState>(() => ({
    name: product?.name || '',
    nameEn: product?.nameEn || '',
    nameEs: product?.nameEs || '',
    categoryId: product?.categoryId || '',
    isCustom: product?.isCustom || false,
    imageUrl: product?.imageUrl || '',
    imageTextLocale: product?.imageTextLocale ?? null,
    localizedImages: localizedImagesOf(product?.localizedImages, IMAGE_LANGUAGES),
    variants: product?.variants || [],
  }));
  const [formData, setFormData] = useState(initialData);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [filePreviewUrl, setFilePreviewUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [generationDescription, setGenerationDescription] = useState('');
  const dropdownRef = useRef<HTMLDivElement>(null);
  // The saved picture is the baseline for FR-3: the revert action and an ignored late
  // AI answer both fall back to it.
  const [savedImage] = useState(() => ({
    imageUrl: initialData.imageUrl,
    imageTextLocale: initialData.imageTextLocale,
    isCustom: initialData.isCustom,
    updatedAt: product?.updatedAt ?? '',
    localizedImages: initialData.localizedImages,
  }));
  // INV-1: every selection action bumps the sequence; an AI answer applies only while the
  // sequence still equals the value recorded at the request.
  const selectionSeq = useRef(0);
  const aiRequestSeq = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mainPictureChanged = !!selectedFile || formData.imageUrl !== savedImage.imageUrl;
  const languageChanged = (language: string) =>
    formData.localizedImages[language] !== savedImage.localizedImages[language];
  const hasNewPicture = mainPictureChanged || IMAGE_LANGUAGES.some(languageChanged);
  const newMainPreview = selectedFile ? filePreviewUrl : formData.imageUrl || null;

  useImperativeHandle(ref, () => ({
    canClose() {
      if (saving) return false;
      const dirty =
        hasNewPicture ||
        formData.name !== initialData.name ||
        formData.nameEn !== initialData.nameEn ||
        formData.nameEs !== initialData.nameEs ||
        formData.categoryId !== initialData.categoryId ||
        formData.isCustom !== initialData.isCustom ||
        formData.imageTextLocale !== initialData.imageTextLocale ||
        (formData.variants !== initialData.variants &&
          JSON.stringify(formData.variants) !== JSON.stringify(initialData.variants)) ||
        generationDescription !== '';
      return !dirty || confirm(t('productForm.confirmDiscard'));
    },
  }));

  // Every language of the picture list gets a field. English keeps its own wording; any other
  // language (listed later, or only in a test) uses the generic wording with its name or code.
  const pictureText = (language: string): PictureText => {
    if (language === 'en') {
      return {
        savedLabel: t('shared.nowEnglishImage'),
        newLabel: t('shared.newEnglishImage'),
        currentLabel: t('productForm.englishVersion'),
        currentAlt: t('productForm.englishVersionAlt'),
        removeLabel: t('productForm.removeEnglishVersion'),
      };
    }
    const code = language.toUpperCase();
    const name = imageLanguageLabel(language, locale);
    return {
      savedLabel: t('shared.nowLanguageImage', { code }),
      newLabel: t('shared.newLanguageImage', { code }),
      currentLabel: t('productForm.languageVersion', { language: name }),
      currentAlt: t('productForm.languageVersionAlt', { language: name }),
      removeLabel: t('productForm.removeLanguageVersion', { language: name }),
    };
  };

  const clearFileInput = () => {
    setSelectedFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // Deleting a language's picture is a selection action: a pending AI answer must not replace
  // the main picture or report its result (AGE-1626).
  const removeLanguagePicture = (language: string) => {
    selectionSeq.current += 1;
    setFormData((prev) => {
      const localizedImages = { ...prev.localizedImages };
      delete localizedImages[language];
      return { ...prev, localizedImages };
    });
  };

  // Revert: any new pick (file, AI or library) is dropped; nothing is saved here.
  const restoreSavedPicture = () => {
    selectionSeq.current += 1;
    clearFileInput();
    setFormData((prev) => ({
      ...prev,
      imageUrl: savedImage.imageUrl,
      imageTextLocale: savedImage.imageTextLocale,
      localizedImages: savedImage.localizedImages,
    }));
  };

  useEffect(() => {
    if (!selectedFile) {
      setFilePreviewUrl(null);
      return;
    }
    const previewUrl = URL.createObjectURL(selectedFile);
    setFilePreviewUrl(previewUrl);
    return () => URL.revokeObjectURL(previewUrl);
  }, [selectedFile]);

  // Close dropdown when clicking outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      alert(t('productForm.fileTooLarge', { maxMb: MAX_UPLOAD_MB }));
      e.target.value = '';
      return;
    }
    selectionSeq.current += 1;
    // An uploaded picture is not labelled until someone says what its text is.
    setFormData((prev) => ({ ...prev, imageTextLocale: null }));
    setSelectedFile(file);
  };

  // Every picture goes through /api/emoji/upload: the server normalizes it to the shared emoji
  // look and keeps it in the emoji library.
  const uploadToLibrary = async (base64: string, source: 'upload' | 'generated') => {
    const uploadRes = await fetch('/api/emoji/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        base64,
        productName: formData.nameEn || formData.name,
        name: formData.name,
        nameEn: formData.nameEn,
        source,
      }),
    });
    const uploadData = await uploadRes.json();
    if (!uploadRes.ok || !uploadData.imageUrl) {
      throw new Error(uploadData.error || t('productForm.imageSaveFailed'));
    }
    return uploadData.imageUrl as string;
  };

  // The pictures to submit: only the languages whose picture the admin changed since the form
  // opened (a new URL, or `null` for a removal). Untouched languages are absent, so the server
  // keeps them as stored, a picture the form never showed included.
  const pictureEdit = (): LocalizedImageEdit => {
    const edit: LocalizedImageEdit = {};
    for (const language of IMAGE_LANGUAGES) {
      if (languageChanged(language)) edit[language] = formData.localizedImages[language] ?? null;
    }
    return edit;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      await saveProduct();
    } finally {
      setSaving(false);
    }
  };

  const saveProduct = async () => {
    const mainImageChanged =
      mainPictureChanged ||
      formData.isCustom !== savedImage.isCustom ||
      (formData.imageTextLocale || null) !== (savedImage.imageTextLocale || null);
    const mainImageBaseline =
      product && mainImageChanged
        ? {
            updatedAt: savedImage.updatedAt,
            isCustom: savedImage.isCustom,
            imageUrl: savedImage.imageUrl || null,
            imageTextLocale: savedImage.imageTextLocale || null,
          }
        : null;

    // FR-2: an unchecked custom-image box saves no picture; the stored file is not deleted. The
    // pictures the form showed are removed explicitly; nothing else is touched.
    if (!formData.isCustom) {
      const removed: LocalizedImageEdit = {};
      if (mainImageChanged) {
        for (const language of Object.keys(savedImage.localizedImages)) removed[language] = null;
      }
      await onSubmit(
        {
          ...formData,
          imageUrl: '',
          imageTextLocale: null,
          localizedImages: removed,
          mainImageBaseline,
        },
        ''
      );
      return;
    }

    let imageUrl = formData.imageUrl;

    if (selectedFile) {
      setUploading(true);
      try {
        imageUrl = await uploadToLibrary(
          await readAsDataUrl(selectedFile, t('productForm.readFileFailed')),
          'upload'
        );
      } catch (error) {
        console.error('Error uploading image:', error);
        alert(error instanceof Error ? error.message : t('productForm.imageUploadFailed'));
        setUploading(false);
        return;
      }
      setUploading(false);
    }

    if (!selectedFile && formData.isCustom && imageUrl && imageUrl.startsWith('data:image/')) {
      setUploading(true);
      try {
        imageUrl = await uploadToLibrary(imageUrl, 'generated');
      } catch (error) {
        console.error('Error uploading generated image:', error);
        alert(t('productForm.generatedSaveFailed'));
        setUploading(false);
        return;
      }
      setUploading(false);
    }

    await onSubmit(
      { ...formData, imageUrl, localizedImages: pictureEdit(), mainImageBaseline },
      imageUrl
    );
  };

  const updateVariant = (index: number, key: keyof ProductVariant, value: string) => {
    const updated = [...(formData.variants || [])];
    const variant = updated[index];
    if (!variant) return;
    updated[index] = { ...variant, [key]: value };
    setFormData({ ...formData, variants: updated });
  };

  const addVariant = () => {
    const updated = [...(formData.variants || [])];
    updated.push({ name: '', nameEn: '' });
    setFormData({ ...formData, variants: updated });
  };

  const removeVariant = (index: number) => {
    const updated = [...(formData.variants || [])];
    updated.splice(index, 1);
    setFormData({ ...formData, variants: updated });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4 overflow-x-hidden">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            {t('shared.nameRu')} *
          </label>
          <input
            type="text"
            value={formData.name}
            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
            className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
            required
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            {t('shared.nameEn')} *
          </label>
          <input
            type="text"
            value={formData.nameEn}
            onChange={(e) => setFormData({ ...formData, nameEn: e.target.value })}
            className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
            required
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            {t('shared.nameEs')}
            <input
              type="text"
              lang="es"
              value={formData.nameEs}
              onChange={(e) => setFormData({ ...formData, nameEs: e.target.value })}
              maxLength={MAX_NAME_LENGTH}
              className="mt-1 w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900 font-normal"
            />
          </label>
          <p className="text-xs text-gray-500">{t('shared.spanishHint')}</p>
        </div>

        <div ref={dropdownRef} className="relative">
          <label className="block text-sm font-medium text-gray-700 mb-1">
            {t('productForm.category')} *
          </label>
          <button
            type="button"
            onClick={() => setIsDropdownOpen(!isDropdownOpen)}
            className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900 text-left flex items-center justify-between bg-white"
          >
            <span className="flex items-center gap-2">
              {formData.categoryId ? (
                <>
                  {(() => {
                    const selectedCat = categories.find((c) => c.id === formData.categoryId);
                    return selectedCat ? (
                      <>
                        {selectedCat.isCustom && selectedCat.imageUrl ? (
                          <Image
                            src={selectedCat.imageUrl}
                            alt=""
                            width={24}
                            height={24}
                            className="w-6 h-6 object-contain"
                            unoptimized
                          />
                        ) : (
                          <span className="text-xl">{selectedCat.emoji}</span>
                        )}
                        <span>{localizedName(selectedCat, locale)}</span>
                      </>
                    ) : (
                      t('productForm.selectCategory')
                    );
                  })()}
                </>
              ) : (
                t('productForm.selectCategory')
              )}
            </span>
            <span className="text-gray-400">{isDropdownOpen ? '▲' : '▼'}</span>
          </button>

          {isDropdownOpen && (
            <div className="absolute z-10 w-full mt-1 bg-white border border-gray-300 rounded-lg shadow-lg max-h-60 overflow-y-auto">
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => {
                    setFormData({ ...formData, categoryId: cat.id });
                    setIsDropdownOpen(false);
                  }}
                  className="w-full px-4 py-2 hover:bg-gray-100 flex items-center gap-2 text-left transition-colors"
                >
                  {cat.isCustom && cat.imageUrl ? (
                    <Image
                      src={cat.imageUrl}
                      alt={localizedName(cat, locale)}
                      width={24}
                      height={24}
                      className="w-6 h-6 object-contain"
                      unoptimized
                    />
                  ) : (
                    <span className="text-xl">{cat.emoji}</span>
                  )}
                  <span className="text-gray-900">{localizedName(cat, locale)}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* INV-1: starting AI is a selection action; its answer applies only if no other action
            happened after it was requested. */}
        <EmojiPicker
          productName={formData.name}
          productNameEn={formData.nameEn}
          productDescription={generationDescription}
          onGenerateStart={() => {
            selectionSeq.current += 1;
            aiRequestSeq.current = selectionSeq.current;
            return () => aiRequestSeq.current === selectionSeq.current;
          }}
          onGenerateImage={(url) => {
            if (aiRequestSeq.current !== selectionSeq.current) return;
            clearFileInput();
            setFormData((prev) => ({
              ...prev,
              imageUrl: url,
              imageTextLocale: null,
              isCustom: true,
            }));
          }}
          onSelectLibraryImage={({ imageUrl, imageTextLocale, localizedImages }) => {
            selectionSeq.current += 1;
            // Without a main picture only the language versions are filled; the main one stays.
            if (!imageUrl) {
              setFormData((prev) => ({
                ...prev,
                localizedImages: { ...prev.localizedImages, ...localizedImages },
              }));
              return;
            }
            clearFileInput();
            setFormData((prev) => ({
              ...prev,
              imageUrl,
              imageTextLocale,
              localizedImages,
              isCustom: true,
            }));
          }}
        />
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">
          {t('productForm.aiDescription')}
        </label>
        <textarea
          value={generationDescription}
          onChange={(e) => setGenerationDescription(e.target.value)}
          rows={3}
          placeholder={t('productForm.aiDescriptionPlaceholder')}
          className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
        />
        <p className="mt-1 text-xs text-gray-500">{t('productForm.aiDescriptionHint')}</p>
      </div>

      <div className="border-t pt-4">
        <label className="flex items-center gap-2 mb-2">
          <input
            type="checkbox"
            checked={formData.isCustom}
            onChange={(e) => {
              const checked = e.target.checked;
              // A checkbox change is a picture selection action too: a pending AI answer must not
              // turn the custom image back on (INV-1/FR-2).
              selectionSeq.current += 1;
              setFormData((prev) => ({ ...prev, isCustom: checked }));
            }}
            className="w-4 h-4"
          />
          <span className="text-sm font-medium text-gray-700">{t('productForm.customImage')}</span>
        </label>

        {formData.isCustom && (
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {t('productForm.uploadImage')}
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={handleFileChange}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
            {selectedFile && (
              <p className="text-sm text-gray-600 mt-1">
                {t('productForm.selectedFile', { name: selectedFile.name })}
              </p>
            )}
            {hasNewPicture && (
              <button
                type="button"
                onClick={restoreSavedPicture}
                className="mt-2 text-sm text-blue-600 hover:text-blue-800 font-medium"
              >
                {t('productForm.restorePrevious')}
              </button>
            )}
            {mainPictureChanged ? (
              <div className="mt-2 flex flex-wrap gap-4">
                {savedImage.imageUrl && (
                  <div className="flex flex-col gap-1">
                    <span className="text-sm text-gray-600">{t('shared.nowImage')}</span>
                    <ImagePreviewButton
                      src={savedImage.imageUrl}
                      alt={t('productForm.currentImageAlt')}
                      imgClassName="w-16 h-16"
                    />
                  </div>
                )}
                {newMainPreview && (
                  <div className="flex flex-col gap-1">
                    <span className="text-sm text-gray-600">{t('shared.newImage')}</span>
                    <ImagePreviewButton
                      src={newMainPreview}
                      alt={t('productForm.newImageAlt')}
                      imgClassName="w-16 h-16"
                    />
                  </div>
                )}
              </div>
            ) : (
              formData.imageUrl && (
                <div className="mt-2">
                  <p className="text-sm text-gray-600">{t('productForm.currentImage')}</p>
                  <ImagePreviewButton
                    src={formData.imageUrl}
                    alt={t('productForm.currentImageAlt')}
                    className="mt-1"
                    imgClassName="w-16 h-16"
                  />
                </div>
              )
            )}
            {IMAGE_LANGUAGES.map((language) => {
              const text = pictureText(language);
              const current = formData.localizedImages[language];
              const saved = savedImage.localizedImages[language];
              if (languageChanged(language)) {
                return (
                  <div key={language} className="mt-2 flex flex-wrap gap-4">
                    {saved && (
                      <div className="flex flex-col gap-1">
                        <span className="text-sm text-gray-600">{text.savedLabel}</span>
                        <ImagePreviewButton
                          src={saved}
                          alt={text.currentAlt}
                          imgClassName="w-16 h-16"
                        />
                      </div>
                    )}
                    {current && (
                      <div className="flex flex-col gap-1">
                        <span className="text-sm text-gray-600">{text.newLabel}</span>
                        <div className="flex items-center gap-3">
                          <ImagePreviewButton
                            src={current}
                            alt={t('productForm.newImageAlt')}
                            imgClassName="w-16 h-16"
                          />
                          <button
                            type="button"
                            onClick={() => removeLanguagePicture(language)}
                            className="text-sm text-red-600 hover:text-red-800"
                          >
                            {text.removeLabel}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              }
              return (
                current && (
                  <div key={language} className="mt-2">
                    <p className="text-sm text-gray-600">{text.currentLabel}</p>
                    <div className="flex items-center gap-3">
                      <ImagePreviewButton
                        src={current}
                        alt={text.currentAlt}
                        className="mt-1"
                        imgClassName="w-16 h-16"
                      />
                      <button
                        type="button"
                        onClick={() => removeLanguagePicture(language)}
                        className="text-sm text-red-600 hover:text-red-800"
                      >
                        {text.removeLabel}
                      </button>
                    </div>
                  </div>
                )
              );
            })}
          </div>
        )}
      </div>

      <div className="border-t pt-4">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-medium text-gray-700">{t('productForm.variants')}</h3>
          <button
            type="button"
            onClick={addVariant}
            className="text-sm text-blue-600 hover:text-blue-800 font-medium"
          >
            {t('productForm.addVariant')}
          </button>
        </div>

        {(formData.variants || []).length === 0 ? (
          <p className="text-sm text-gray-500">{t('productForm.noVariants')}</p>
        ) : (
          <div className="space-y-3">
            {(formData.variants || []).map((variant, index) => (
              <div key={variant.id || index} className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <input
                  type="text"
                  placeholder={t('shared.nameRu')}
                  value={variant.name}
                  onChange={(e) => updateVariant(index, 'name', e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-gray-900"
                />
                <input
                  type="text"
                  placeholder={t('shared.nameEn')}
                  value={variant.nameEn}
                  onChange={(e) => updateVariant(index, 'nameEn', e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-gray-900"
                />
                <input
                  type="text"
                  lang="es"
                  placeholder={t('shared.nameEs')}
                  aria-label={t('shared.nameEs')}
                  value={variant.nameEs ?? ''}
                  onChange={(e) => updateVariant(index, 'nameEs', e.target.value)}
                  maxLength={MAX_NAME_LENGTH}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-gray-900"
                />
                <button
                  type="button"
                  onClick={() => removeVariant(index)}
                  className="text-red-600 hover:text-red-800 text-sm font-medium"
                >
                  {t('shared.delete')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-col sm:flex-row gap-4">
        <button
          type="submit"
          disabled={saving}
          className="bg-green-600 hover:bg-green-700 text-white px-6 py-2 rounded-lg font-semibold transition-colors disabled:opacity-50"
        >
          {uploading
            ? t('productForm.uploading')
            : product
              ? t('shared.saveChanges')
              : t('productForm.create')}
        </button>
        {product && (
          <button
            type="button"
            onClick={onCancel}
            disabled={saving}
            className="bg-gray-500 hover:bg-gray-600 text-white px-6 py-2 rounded-lg font-semibold transition-colors"
          >
            {t('shared.cancel')}
          </button>
        )}
      </div>
    </form>
  );
}
