import { PreferencesSkeleton } from "@/components/skeletons";

export default function DataSettingsLoading() {
  return (
    <main className="min-h-full px-6 py-12">
      <div className="mx-auto max-w-3xl">
        <PreferencesSkeleton label="Loading data and privacy" />
      </div>
    </main>
  );
}
