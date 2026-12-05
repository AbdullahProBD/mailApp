import { BatchListSkeleton } from "@/components/skeletons";
import { Skeleton } from "@/components/ui/skeleton";

/** Route-level loading skeleton while the server renders the batch list. */
export default function Loading() {
  return (
    <main className="min-h-full bg-surface-2 px-4 py-8 text-foreground sm:px-6 sm:py-12">
      <div className="mx-auto max-w-4xl">
        <div className="flex items-center justify-between gap-3" aria-hidden="true">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-7 w-48" />
        </div>
        <div className="mt-5 border-b border-border pb-6" aria-hidden="true">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="mt-2 h-3.5 w-full max-w-xl" />
        </div>
        <div className="mt-6">
          <BatchListSkeleton />
        </div>
      </div>
    </main>
  );
}
