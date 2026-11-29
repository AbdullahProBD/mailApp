import { PreferencesSkeleton } from "@/components/skeletons";

export default function NotificationSettingsLoading() {
  return (
    <main className="min-h-full px-6 py-12">
      <div className="mx-auto max-w-3xl">
        <PreferencesSkeleton label="Loading notification settings" />
      </div>
    </main>
  );
}
