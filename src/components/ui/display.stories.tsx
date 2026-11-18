import { useState, type ReactNode } from "react";

import type { Meta, StoryObj } from "@storybook/react-vite";

import {
  CalendarSkeleton,
  CenteredCardSkeleton,
  ComposerSkeleton,
  ContactsSkeleton,
  MessageListSkeleton,
  MessageReaderSkeleton,
  MessageRowSkeleton,
  NotesSkeleton,
  SettingsSkeleton,
  SidebarSkeleton,
  ThreadSkeleton,
} from "@/components/skeletons";
import { Icon } from "@/components/icons/icon";
import { Alert } from "@/components/ui/alert";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Skeleton, SkeletonGroup } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { EmptyState, ErrorState } from "@/components/ui/states";

const meta = {
  title: "Primitives/Display",
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Badges: Story = {
  render: () => (
    <div className="story-stack">
      <div className="story-row">
        <Badge>Neutral</Badge>
        <Badge tone="accent">Accent</Badge>
        <Badge tone="success">Success</Badge>
        <Badge tone="warning">Warning</Badge>
        <Badge tone="danger">Danger</Badge>
      </div>
      <div className="story-row">
        <Badge size="sm" tone="accent" dot>
          Inbox
        </Badge>
        <Badge size="sm" tone="success" dot>
          Active
        </Badge>
        <Badge size="sm" tone="warning" dot>
          Needs attention
        </Badge>
        <Badge size="sm" tone="danger" dot>
          Disconnected
        </Badge>
      </div>
    </div>
  ),
};

export const Avatars: Story = {
  render: () => (
    <div className="story-row">
      <Avatar name="Ada Lovelace" size="xs" />
      <Avatar name="Grace Hopper" size="sm" />
      <Avatar name="Alan Turing" size="md" />
      <Avatar name="Edsger Dijkstra" size="lg" />
      <Avatar name="mail@example.com" size="lg" />
    </div>
  ),
};

export const ProgressAndSpinner: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "24rem" }}>
      <Progress value={35} label="Storage used" />
      <Progress value={68} tone="success" label="Import progress" />
      <Progress value={82} tone="warning" label="Quota warning" />
      <Progress value={96} tone="danger" label="Quota critical" />
      <div className="story-row">
        <Spinner className="size-4" label="Loading" />
        <Spinner className="size-6" label="Loading" />
        <Spinner className="size-8" label="Loading" />
      </div>
    </div>
  ),
};

export const LoadingSkeletons: Story = {
  render: () => (
    <div style={{ maxWidth: "26rem" }}>
      <SkeletonGroup className="story-stack" label="Loading messages">
        <div className="story-row">
          <Skeleton className="size-10 rounded-full" />
          <div style={{ display: "grid", flex: 1, gap: "0.5rem" }}>
            <Skeleton className="h-3 w-1/2" />
            <Skeleton className="h-3 w-3/4" />
          </div>
        </div>
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-3 w-2/3" />
      </SkeletonGroup>
    </div>
  ),
};

export const Alerts: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "32rem" }}>
      <Alert tone="info" title="Sync paused" icon={<Icon name="info" size={16} />}>
        Mail will resume syncing when the connection is restored.
      </Alert>
      <Alert tone="success" title="Account connected" icon={<Icon name="check-circle" size={16} />}>
        Your IMAP and SMTP settings were verified.
      </Alert>
      <Alert
        tone="warning"
        title="Storage almost full"
        icon={<Icon name="alert-triangle" size={16} />}
      >
        Free up space or messages may stop arriving.
      </Alert>
      <Alert tone="danger" title="Sign-in failed" icon={<Icon name="alert-circle" size={16} />}>
        Re-authentication is required before mail can be sent.
      </Alert>
    </div>
  ),
};

export const Separators: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "24rem" }}>
      <p style={{ fontSize: "0.875rem" }}>Above</p>
      <Separator />
      <Separator label="Today" />
      <div className="story-row" style={{ height: "2rem" }}>
        <span style={{ fontSize: "0.875rem" }}>Left</span>
        <Separator orientation="vertical" />
        <span style={{ fontSize: "0.875rem" }}>Right</span>
      </div>
    </div>
  ),
};

export const EmptyAndError: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "30rem" }}>
      <EmptyState
        icon={<Icon name="inbox" size={28} />}
        title="Inbox zero"
        description="Nothing needs your attention. New mail will appear here."
        action={<Button variant="secondary">Refresh</Button>}
      />
      <ErrorState
        title="Could not load messages"
        description="The mail server did not respond. Try again in a moment."
        action={<Button variant="secondary">Try again</Button>}
      />
    </div>
  ),
};

export const Cards: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "26rem" }}>
      <Card>
        <CardHeader>
          <CardTitle>Personal account</CardTitle>
          <CardDescription>ada@example.com</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="story-row" style={{ justifyContent: "space-between" }}>
            <Badge tone="success" dot size="sm">
              Active
            </Badge>
            <span style={{ fontSize: "0.75rem", color: "var(--muted-foreground)" }}>
              Synced 2 minutes ago
            </span>
          </div>
          <div style={{ marginTop: "1rem" }}>
            <Progress value={42} label="Storage used" />
          </div>
        </CardContent>
        <CardFooter>
          <Button variant="secondary" size="sm">
            Manage
          </Button>
          <Button variant="ghost" size="sm">
            Details
          </Button>
        </CardFooter>
      </Card>
    </div>
  ),
};

function LoadedMessageRow() {
  return (
    <div
      className="flex items-start gap-3 border-b border-border px-4 py-3"
      data-testid="loaded-message-row"
    >
      <Avatar name="Ada Lovelace" size="sm" />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex h-3.5 items-center justify-between gap-3">
          <span className="truncate text-xs font-medium leading-none">Ada Lovelace</span>
          <span className="text-2xs leading-none text-muted-foreground">09:42</span>
        </div>
        <p className="h-3.5 truncate text-xs font-medium leading-none">The future of computing</p>
        <p className="h-3 truncate text-2xs leading-none text-muted-foreground">
          I have just received your latest notes on the analytical engine…
        </p>
      </div>
    </div>
  );
}

function SkeletonLayoutShiftDemo() {
  const [loaded, setLoaded] = useState(false);
  return (
    <div style={{ maxWidth: "26rem" }}>
      <div
        data-testid="message-row-frame"
        style={{ border: "1px solid var(--border)", borderRadius: "var(--r-lg)" }}
      >
        {loaded ? <LoadedMessageRow /> : <MessageRowSkeleton />}
      </div>
      <Button
        className="mt-3"
        size="sm"
        variant="secondary"
        onClick={() => {
          setLoaded((value) => !value);
        }}
      >
        {loaded ? "Show skeleton" : "Load message"}
      </Button>
      <output className="sr-only" data-testid="skeleton-content-state">
        {loaded ? "content" : "skeleton"}
      </output>
    </div>
  );
}

function SkeletonFrame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: "var(--r-lg)",
        background: "var(--surface)",
        overflow: "hidden",
      }}
    >
      <p className="story-label" style={{ margin: 0, padding: "0.5rem 0.75rem 0" }}>
        {title}
      </p>
      <div style={{ height: "12rem", overflow: "hidden" }}>{children}</div>
    </div>
  );
}

/** Every layout skeleton, so loading states are documented next to the real components. */
export const SkeletonLayoutShift: Story = {
  render: () => <SkeletonLayoutShiftDemo />,
};

export const SkeletonLayouts: Story = {
  render: () => (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(18rem, 1fr))",
        gap: "1rem",
        maxWidth: "46rem",
      }}
    >
      <SkeletonFrame title="Sidebar">
        <SidebarSkeleton />
      </SkeletonFrame>
      <SkeletonFrame title="Message list">
        <MessageListSkeleton rows={4} />
      </SkeletonFrame>
      <SkeletonFrame title="Message reader">
        <MessageReaderSkeleton />
      </SkeletonFrame>
      <SkeletonFrame title="Thread">
        <ThreadSkeleton />
      </SkeletonFrame>
      <SkeletonFrame title="Composer">
        <ComposerSkeleton />
      </SkeletonFrame>
      <SkeletonFrame title="Settings">
        <SettingsSkeleton />
      </SkeletonFrame>
      <SkeletonFrame title="Calendar">
        <CalendarSkeleton />
      </SkeletonFrame>
      <SkeletonFrame title="Contacts">
        <ContactsSkeleton />
      </SkeletonFrame>
      <SkeletonFrame title="Notes">
        <NotesSkeleton />
      </SkeletonFrame>
      <SkeletonFrame title="Centered card">
        <CenteredCardSkeleton />
      </SkeletonFrame>
    </div>
  ),
};
