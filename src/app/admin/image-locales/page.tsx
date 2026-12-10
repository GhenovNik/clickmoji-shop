import Image from 'next/image';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getLocale } from 'next-intl/server';
import { requireAdmin } from '@/lib/auth-guards';
import { prisma } from '@/lib/prisma';
import { parseSafeHttpUrl } from '@/lib/http-url';
import { readImageLocaleReport } from '@/lib/services/image-locale-report';
import { DownloadImageLocaleReport, MarkMainImageForm } from './controls';
import { getImageLocaleCopy } from './copy';

export const dynamic = 'force-dynamic';

export default async function AdminImageLocalesPage() {
  const guard = await requireAdmin();
  if (guard instanceof Response) redirect('/');

  const [{ rows, totals, unlabelled }, locale] = await Promise.all([
    readImageLocaleReport(prisma),
    getLocale(),
  ]);
  const copy = getImageLocaleCopy(locale);

  return (
    <main className="mx-auto max-w-5xl space-y-8 p-4 md:p-8">
      <header className="space-y-3">
        <Link className="text-blue-700 underline" href="/admin">
          {copy.back}
        </Link>
        <h1 className="text-3xl font-bold">{copy.title}</h1>
        <DownloadImageLocaleReport report={{ rows, totals }} label={copy.download} />
      </header>

      <section aria-labelledby="image-locale-totals" className="space-y-3">
        <h2 className="text-xl font-semibold" id="image-locale-totals">
          {copy.totals}
        </h2>
        <table className="w-full text-left">
          <thead>
            <tr className="border-b">
              <th scope="col" className="py-2">
                {copy.language}
              </th>
              <th scope="col">{copy['foreign-text']}</th>
              <th scope="col">{copy['missing-image']}</th>
              <th scope="col">{copy.unlabelled}</th>
            </tr>
          </thead>
          <tbody>
            {totals.map((total) => (
              <tr className="border-b" key={total.language}>
                <th scope="row" className="py-2">
                  {total.language}
                </th>
                <td>{total['foreign-text']}</td>
                <td>{total['missing-image']}</td>
                <td>{total.unlabelled}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section aria-labelledby="image-locale-labelling" className="space-y-3">
        <h2 className="text-xl font-semibold" id="image-locale-labelling">
          {copy.labelling}
        </h2>
        {!unlabelled.length && <p>{copy.emptyLabelling}</p>}
        {unlabelled.map(({ id, name, nameEn, imageUrl }) => (
          <details className="rounded border p-3" key={id}>
            <summary className="cursor-pointer font-medium">
              {locale === 'en' ? nameEn || name : name}
            </summary>
            {/^\/(?![/\\])/.test(imageUrl) || parseSafeHttpUrl(imageUrl) ? (
              <Image
                unoptimized
                src={imageUrl}
                alt={locale === 'en' ? nameEn || name : name}
                width={256}
                height={256}
                className="my-3 h-64 w-64 max-w-full object-contain"
              />
            ) : (
              <p>{copy.previewUnavailable}</p>
            )}
            <MarkMainImageForm key={imageUrl} id={id} imageUrl={imageUrl} locale={locale} />
          </details>
        ))}
      </section>

      <section aria-labelledby="image-locale-queue" className="space-y-3">
        <h2 className="text-xl font-semibold" id="image-locale-queue">
          {copy.queue}
        </h2>
        {rows.length ? (
          <table className="w-full text-left">
            <thead>
              <tr className="border-b">
                <th scope="col" className="py-2">
                  {copy.language}
                </th>
                <th scope="col">ID</th>
                <th scope="col">{copy.product}</th>
                <th scope="col">{copy.reason}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ language, id, name, reason }) => (
                <tr className="border-b" key={`${language}:${id}`}>
                  <td className="py-2">{language}</td>
                  <td className="break-all px-2 font-mono text-xs">{id}</td>
                  <td>{name}</td>
                  <td>{copy[reason]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p>{copy.emptyQueue}</p>
        )}
      </section>
    </main>
  );
}
