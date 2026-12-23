import { useEffect, useRef, useState } from 'react';
import type { Locale } from '@/i18n/config';
import { PictureTextError, readPictureText, type PictureFailure } from '@/lib/picture-text';

type PictureTextOptions = {
  listId: string;
  isOpen: boolean;
  onText: (text: string) => void;
  onFailure: (reason: PictureFailure) => void;
};

/**
 * One reading at a time for the import window. Cancel, closing the window, another list and
 * unmounting stop it, and after that neither its text nor its error reaches the window.
 */
export function usePictureText({ listId, isOpen, onText, onFailure }: PictureTextOptions) {
  const [state, setState] = useState<'idle' | 'reading' | 'done'>('idle');
  const current = useRef<AbortController | null>(null);

  const cancel = () => {
    current.current?.abort();
    current.current = null;
    setState('idle');
  };

  useEffect(() => cancel, [isOpen, listId]);

  const read = async (file: File, language: Locale) => {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setState('reading');
    let text: string | null = null;
    let failure: PictureFailure = 'reading';
    try {
      text = await readPictureText(file, language, controller.signal);
    } catch (error) {
      if (error instanceof PictureTextError) failure = error.reason;
    }
    if (current.current !== controller) return;
    current.current = null;
    setState(text === null ? 'idle' : 'done');
    if (text === null) onFailure(failure);
    else onText(text);
  };

  return { state, read, cancel };
}
