export function Skeleton({ className = '' }: { className?: string }) {
  return (
    <div
      className={`animate-pulse bg-gradient-to-r from-gray-200 via-gray-300 to-gray-200 bg-[length:200%_100%] rounded ${className}`}
      style={{
        animation: 'shimmer 1.5s ease-in-out infinite',
      }}
    />
  );
}

export function CategoryCardSkeleton() {
  return (
    <div className="bg-white rounded-2xl p-6 shadow-lg">
      <div className="text-center">
        <Skeleton className="w-16 h-16 mx-auto mb-3 rounded-full" />
        <Skeleton className="h-6 w-24 max-w-full mx-auto mb-1" />
        <Skeleton className="h-4 w-16 max-w-full mx-auto" />
      </div>
    </div>
  );
}

/** The size and the parts of a `ProductCard`, so the grid does not move when products arrive. */
export function ProductCardSkeleton() {
  return (
    <div className="h-[116px] md:h-[156px] rounded-2xl bg-white px-1.5 py-2.5 md:p-3 shadow-md">
      <Skeleton className="mx-auto mb-1 h-12 w-12 md:h-20 md:w-20 rounded-lg" />
      <div className="flex h-[44px] md:h-[48px] flex-col items-center justify-center gap-1.5">
        <Skeleton className="h-3.5 w-20 max-w-full" />
        <Skeleton className="h-3 w-12 max-w-full" />
      </div>
    </div>
  );
}

export function TableRowSkeleton({ columns = 4 }: { columns?: number }) {
  return (
    <tr>
      {Array.from({ length: columns }).map((_, i) => (
        <td key={i} className="px-6 py-4">
          <Skeleton className="h-5 w-full" />
        </td>
      ))}
    </tr>
  );
}

export function ListCardSkeleton() {
  return (
    <div className="bg-white rounded-xl p-6 shadow-md">
      <div className="flex justify-between items-start mb-4">
        <div className="flex-1">
          <Skeleton className="h-6 w-40 mb-2" />
          <Skeleton className="h-4 w-32" />
        </div>
        <Skeleton className="w-8 h-8 rounded" />
      </div>
      <div className="space-y-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
      </div>
    </div>
  );
}
