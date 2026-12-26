'use client';

import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import Image from 'next/image';
import { CirclePlay, RotateCcw } from 'lucide-react';
import { useTranslations } from 'next-intl';
import apple from '@/assets/landing/apple.webp';
import bread from '@/assets/landing/bread.webp';
import milk from '@/assets/landing/milk.webp';
import styles from './welcome.module.css';

const Guide = dynamic(() => import('./Guide'), { ssr: false });
const groceries = { apple, bread, milk };
type Snack = keyof typeof groceries;
const names = Object.keys(groceries) as Snack[];

export default function Welcome({ start }: { start: ReactNode }) {
  const t = useTranslations('home');
  const [packed, setPacked] = useState<Snack[]>([]);
  const [open, setOpen] = useState(false);
  const first = useRef<HTMLButtonElement>(null);
  const full = packed.length === names.length;
  // The button goes away with its own press, and the focus would fall to the page with it. Only a
  // press of the keyboard (`detail` 0) may scroll to the product.
  const again = (event: MouseEvent) => {
    setPacked([]);
    first.current?.focus({ preventScroll: event.detail > 0 });
  };
  return (
    <section className={styles.welcome}>
      <h1>{t.rich('hero.title', { brand: (part) => <span>{part}</span> })}</h1>
      <p className={styles.subtitle}>{t('hero.subtitle')}</p>
      <div className={styles.play} role="group" aria-label={t('cart.addToCart')}>
        <svg aria-hidden="true" viewBox="0 0 200 145" className={styles.basket}>
          <path d="M43 83C43 -14 157 -14 157 83" stroke="#4736aa" strokeWidth="12" fill="none" />
          <path d="M10 72H190L170 130H30Z" fill="#c75a1c" />
        </svg>
        {names.map((name) => (
          <button
            key={name}
            ref={name === names[0] ? first : undefined}
            type="button"
            className={styles.food}
            aria-label={t(`basket.${name}`)}
            aria-pressed={packed.includes(name)}
            onClick={() =>
              setPacked((old) =>
                old.includes(name) ? old.filter((n) => n !== name) : [...old, name]
              )
            }
          >
            <Image
              src={groceries[name]}
              alt=""
              width={90}
              height={90}
              unoptimized
              loading="eager"
              draggable={false}
            />
          </button>
        ))}
        <svg aria-hidden="true" viewBox="0 0 200 145" className={styles.basket}>
          <defs>
            <linearGradient id="basket-orange" x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="#ffa739" />
              <stop offset="1" stopColor="#ff762b" />
            </linearGradient>
          </defs>
          <path
            d="M10 73H190L175 122Q171 140 152 140H48Q29 140 25 122Z"
            fill="url(#basket-orange)"
          />
          <path
            d="M39 94l5 26M60 94l3 26M80 94l2 26M100 94v26M120 94l-2 26M140 94l-3 26M161 94l-5 26"
            stroke="#c4501d"
            strokeLinecap="round"
            strokeWidth="9"
          />
          <rect x="3" width="194" height="18" y="65" rx="9" fill="#ffb441" />
        </svg>
      </div>
      <div className={styles.hint} aria-live="polite">
        {full ? (
          <button type="button" onClick={again}>
            <RotateCcw size={17} />
            {t('basket.again')}
          </button>
        ) : packed.length ? (
          t('basket.progress', { count: packed.length })
        ) : (
          t('basket.try')
        )}
      </div>
      <div className={styles.actions}>
        {start}
        <button
          type="button"
          className={styles.guide}
          onClick={(e) => {
            e.currentTarget.focus({ preventScroll: true });
            setOpen(true);
          }}
        >
          <CirclePlay size={21} />
          {t('guide.title')}
        </button>
      </div>
      {open && <Guide onClose={() => setOpen(false)} />}
    </section>
  );
}
