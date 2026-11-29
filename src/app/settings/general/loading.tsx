import { PreferencesSkeleton } from "@/components/skeletons";

export default function GeneralSettingsLoading() {
  return (
    <main className="min-h-full px-6 py-12">
      <div className="mx-auto max-w-3xl">
        <PreferencesSkeleton label="Loading general settings" />
      </div>
    </main>
  );
}
