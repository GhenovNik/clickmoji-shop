'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Eye, EyeOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { sheetInputClassName } from './AccountSheet';

interface PasswordFieldProps {
  id: string;
  label: string;
  placeholder: string;
  autoComplete: 'current-password' | 'new-password';
  value: string;
  onChange: (value: string) => void;
}

export default function PasswordField({
  id,
  label,
  placeholder,
  autoComplete,
  value,
  onChange,
}: PasswordFieldProps) {
  const tAuth = useTranslations('auth');
  const [shown, setShown] = useState(false);
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block font-bold text-foreground">
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          name={id}
          type={shown ? 'text' : 'password'}
          autoComplete={autoComplete}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          required
          placeholder={placeholder}
          className={cn(sheetInputClassName, 'pr-12')}
        />
        <button
          type="button"
          onClick={() => setShown((previous) => !previous)}
          className="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-r-[14px] text-slate-500 hover:text-slate-700"
          aria-label={shown ? tAuth('common.hidePassword') : tAuth('common.showPassword')}
        >
          {shown ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
        </button>
      </div>
    </div>
  );
}
