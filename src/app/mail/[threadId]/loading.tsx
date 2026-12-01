import { Skeleton, SkeletonGroup } from "@/components/ui/skeleton";

export default function ConversationLoading() {
  return (
    <main className="min-h-full bg-surface-2 px-4 py-8 sm:px-6 sm:py-10">
      <div className="mx-auto max-w-4xl">
        <Skeleton className="h-6 w-28" />
        <SkeletonGroup className="mt-6 space-y-3" label="Loading conversation">
          <div aria-hidden="true" className="space-y-3">
            <Skeleton className="h-8 w-2/3" />
            <Skeleton className="h-4 w-48" />
            <div className="mt-5 space-y-3">
              {Array.from({ length: 2 }, (_, index) => (
                <div key={index} className="rounded-xl border border-border bg-surface p-5">
                  <Skeleton className="h-8 w-56" />
                  <div className="mt-5 space-y-3 border-t border-border pt-4">
                    <Skeleton className="h-4 w-full" />
                    <Skeleton className="h-4 w-11/12" />
                    <Skeleton className="h-4 w-4/5" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </SkeletonGroup>
      </div>
    </main>
  );
}
