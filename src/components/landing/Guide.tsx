'use client';

import Image from 'next/image';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowDown, Check, Circle, Grid, ShoppingCart, X } from 'lucide-react';
import Modal, { ModalBody } from '@/components/ui/Modal';
import apple from '@/assets/landing/apple.webp';
import fruit from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-2.webp';
import vegetable from '../../../docs/emoji-batches/age-1919/normalized/batch-age-1919-categories-001-1.webp';
import styles from './guide.module.css';

const steps = ['catalog', 'fruit', 'pick', 'add', 'check', 'done'] as const;

function AppleGuide() {
  return (
    <svg className={styles.friend} viewBox="0 0 128 126" aria-hidden="true">
      <defs>
        <radialGradient id="moji-red" cx=".35" cy=".28" r=".8">
          <stop stopColor="#ff8067" />
          <stop offset=".64" stopColor="#f3463b" />
          <stop offset="1" stopColor="#c8223f" />
        </radialGradient>
      </defs>
      <path
        d="M64 39q2-16-6-27"
        stroke="#66361b"
        strokeWidth="7"
        fill="none"
        strokeLinecap="round"
      />
      <path d="M66 26Q71 3 101 6Q99 29 66 26" fill="#5eae39" />
      <path
        d="M64 37C17 13 9 73 36 105Q44 115 58 111Q64 109 70 111Q84 115 92 105C119 73 111 13 64 37"
        fill="url(#moji-red)"
      />
      <path
        d="M36 57Q39 46 49 46"
        stroke="#ff9d8e"
        strokeWidth="7"
        strokeLinecap="round"
        fill="none"
      />
      <g stroke="#391e35" strokeWidth="4" fill="none" strokeLinecap="round">
        <path d="M49 67v6m30-6v6" strokeWidth="7" />
        <path d="M55 83q9 11 18 0" />
        <path d="M28 77Q9 77 9 57M98 77q23 16 21-10" />
        <path
          d="M4 51q-1-4 4-2l1-7q3-5 5 2l1 6q7-3 5 2l-6 8q-8 3-10-9ZM111 62q-2-4 3-3l1-7q3-5 5 1v6q6-3 6 2l-4 9q-8 2-11-8Z"
          fill="white"
          strokeWidth="2.8"
        />
      </g>
    </svg>
  );
}

export default function Guide({ onClose }: { onClose: () => void }) {
  const [index, setIndex] = useState(0);
  const step = steps[index];
  const t = useTranslations('home.guide');
  const nav = useTranslations('nav');
  const item = useTranslations('home.basket')('apple');
  const action = {
    catalog: (
      <>
        <Grid />
        {nav('catalog')}
      </>
    ),
    fruit: (
      <>
        <Image unoptimized src={fruit} width={78} height={78} alt="" />
        {t('fruits')}
      </>
    ),
    pick: (
      <>
        <Image unoptimized src={apple} width={72} height={72} alt="" />
        {item}
      </>
    ),
    add: (
      <>
        <ShoppingCart />
        {t('addButton')}
      </>
    ),
    check: (
      <>
        <Image unoptimized src={apple} width={44} height={44} alt="" />
        {item}
        <Circle className="ml-auto" />
      </>
    ),
    done: (
      <>
        <Check />
        {t('finish')}
      </>
    ),
  }[step];
  return (
    <Modal label={t('title')} onClose={onClose} className="max-w-md">
      <div className={styles.header}>
        <strong>{t('title')}</strong>
        <button type="button" aria-label={t('close')} onClick={onClose}>
          <X />
        </button>
      </div>
      <ModalBody className="px-4 pt-1">
        <div className={styles.dots} aria-hidden="true">
          {steps.map((name, n) => (
            <span key={name} data-active={n <= index} />
          ))}
        </div>
        <div className={styles.coach} aria-live="polite" aria-atomic="true">
          <AppleGuide />
          <p>{t(step)}</p>
        </div>
        <div className={styles.scene} data-step={step}>
          {step === 'fruit' && (
            <div aria-hidden="true" className={styles.example}>
              <Image unoptimized src={vegetable} width={78} height={78} alt="" />
              {t('vegetables')}
            </div>
          )}
          <div className={styles.target}>
            {step === 'add' && (
              <div className={styles.selected}>
                <Check size={19} />
                <Image unoptimized src={apple} alt="" width={40} height={40} />
                {item}
              </div>
            )}
            {step !== 'done' && <ArrowDown className={styles.arrow} aria-hidden="true" />}
            <button
              type="button"
              onClick={() => (step === 'done' ? onClose() : setIndex(index + 1))}
            >
              {action}
            </button>
          </div>
        </div>
        <p className="text-center text-sm text-muted-foreground my-3">{t('practice')}</p>
      </ModalBody>
    </Modal>
  );
}
