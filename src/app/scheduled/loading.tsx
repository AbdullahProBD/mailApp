import { ScheduledListSkeleton } from "@/components/skeletons";
import { Skeleton } from "@/components/ui/skeleton";

export default function ScheduledLoading() {
  return (
    <main className="min-h-full bg-surface-2 px-4 py-8 text-foreground sm:px-6 sm:py-12">
      <div className="mx-auto max-w-4xl" aria-busy="true">
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-8 w-40" />
        </div>
        <div className="mt-5 border-b border-border pb-6">
          <Skeleton className="h-8 w-36" />
          <Skeleton className="mt-3 h-3.5 w-full max-w-xl" />
          <Skeleton className="mt-2 h-3.5 w-2/3 max-w-md" />
        </div>
        <div className="mt-6">
          <ScheduledListSkeleton />
        </div>
      </div>
    </main>
  );
}
