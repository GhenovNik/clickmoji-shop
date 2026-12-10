'use client';

import Image from 'next/image';
import { useActionState, useState } from 'react';
import type { readImageLocaleReport } from '@/lib/services/image-locale-report';
import { markMainImage } from './actions';
import { getImageLocaleCopy } from './copy';

type DownloadableReport = Pick<
  Awaited<ReturnType<typeof readImageLocaleReport>>,
  'totals' | 'rows'
>;

export function DownloadImageLocaleReport({
  report,
  label,
}: {
  report: DownloadableReport;
  label: string;
}) {
  function download() {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = 'image-locale-report.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }

  return (
    <button type="button" className="rounded border px-3 py-2" onClick={download}>
      {label}
    </button>
  );
}

export function MarkMainImagePreview({
  id,
  imageUrl,
  version,
  name,
  locale,
}: {
  id: string;
  imageUrl: string;
  version: string;
  name: string;
  locale: string;
}) {
  const [preview, setPreview] = useState<'loading' | 'ready' | 'failed'>('loading');
  if (preview === 'failed') return <p>{getImageLocaleCopy(locale).previewUnavailable}</p>;

  return (
    <>
      <Image
        unoptimized
        src={imageUrl}
        alt={name}
        width={256}
        height={256}
        className="my-3 h-64 w-64 max-w-full object-contain"
        onLoad={({ currentTarget }) =>
          setPreview(currentTarget.naturalWidth > 0 ? 'ready' : 'failed')
        }
        onError={() => setPreview('failed')}
      />
      {preview === 'ready' && (
        <MarkMainImageForm id={id} imageUrl={imageUrl} version={version} locale={locale} />
      )}
    </>
  );
}

function MarkMainImageForm({
  id,
  imageUrl,
  version,
  locale,
}: {
  id: string;
  imageUrl: string;
  version: string;
  locale: string;
}) {
  const [error, action, pending] = useActionState(
    markMainImage.bind(null, id, imageUrl, version),
    null
  );
  const copy = getImageLocaleCopy(locale);
  const errorMessage = error && copy.errors[error];

  return (
    <form action={action} className="space-y-2">
      <fieldset disabled={pending} className="flex gap-2">
        <button className="rounded border px-3 py-2" name="label" value="none">
          {copy.none}
        </button>
        <button className="rounded border px-3 py-2" name="label" value="ru">
          ru
        </button>
        <button className="rounded border px-3 py-2" name="label" value="en">
          en
        </button>
      </fieldset>
      {errorMessage && (
        <p role="alert" className="text-red-700">
          {errorMessage}
        </p>
      )}
    </form>
  );
}
