'use client';

import { useEffect } from 'react';

let registeredFor: ServiceWorkerContainer | undefined;

export default function PwaRegister() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return;
    if (!('serviceWorker' in navigator)) return;

    const onLoad = () => {
      const worker = navigator.serviceWorker;
      if (registeredFor === worker) return;
      registeredFor = worker;
      worker.register('/sw.js').catch((error) => {
        // The next mount may try again.
        registeredFor = undefined;
        console.error('Service worker registration failed:', error);
      });
    };

    if (document.readyState === 'complete') return onLoad();
    window.addEventListener('load', onLoad, { once: true });
    return () => window.removeEventListener('load', onLoad);
  }, []);

  return null;
}
