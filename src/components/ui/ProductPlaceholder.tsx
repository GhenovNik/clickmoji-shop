import { cn } from '@/lib/utils';

/**
 * The one stand-in for a product or variant without a picture (AGE-1979): our own drawing, so it is
 * the same on every device, unlike a font emoji. Decorative next to a visible name; give `label`
 * where nothing else names the product.
 */
export function ProductPlaceholder({ className, label }: { className?: string; label?: string }) {
  return (
    <svg
      viewBox="0 0 48 48"
      fill="none"
      data-testid="product-placeholder"
      className={cn('shrink-0', className)}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    >
      <path d="M11 17h26l-2.6 22.2A3 3 0 0 1 31.4 42H16.6a3 3 0 0 1-3-2.8L11 17Z" fill="#E5E7EB" />
      <path d="M11 17h26l-.7 6H11.7L11 17Z" fill="#D1D5DB" />
      <path
        d="M17.5 21v-6.5a6.5 6.5 0 0 1 13 0V21"
        stroke="#9CA3AF"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
