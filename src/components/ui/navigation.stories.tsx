import type { Meta, StoryObj } from "@storybook/react-vite";

import { Accordion } from "@/components/ui/accordion";
import { Breadcrumb } from "@/components/ui/breadcrumb";
import { ContextMenu, DropdownMenu } from "@/components/ui/dropdown-menu";
import { Pagination } from "@/components/ui/pagination";
import { Tabs } from "@/components/ui/tabs";

const meta = {
  title: "Primitives/Navigation",
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const triggerClass =
  "inline-flex h-[var(--control-h-md)] items-center justify-center gap-2 rounded-md border border-border bg-surface px-[var(--control-px)] text-sm font-medium text-foreground shadow-xs transition-colors hover:bg-surface-2";

export const TabsUnderline: Story = {
  render: () => (
    <Tabs
      className="max-w-xl"
      items={[
        { value: "inbox", label: "Inbox", content: <p>Inbox panel</p> },
        { value: "starred", label: "Starred", content: <p>Starred panel</p> },
        { value: "sent", label: "Sent", content: <p>Sent panel</p> },
        { value: "snoozed", label: "Snoozed", content: <p>Snoozed panel</p>, disabled: true },
      ]}
    />
  ),
};

export const TabsPill: Story = {
  render: () => (
    <Tabs
      variant="pill"
      items={[
        { value: "all", label: "All", content: <p>All messages</p> },
        { value: "unread", label: "Unread", content: <p>Unread messages</p> },
        { value: "attachments", label: "Attachments", content: <p>Messages with files</p> },
      ]}
    />
  ),
};

export const AccordionPanels: Story = {
  render: () => (
    <Accordion
      className="max-w-xl"
      multiple
      defaultValue={["sync"]}
      items={[
        {
          value: "sync",
          title: "Sync interval",
          content: <p>How often each account checks for new mail.</p>,
        },
        {
          value: "notifications",
          title: "Notifications",
          content: <p>Desktop alerts and unread badges.</p>,
        },
        {
          value: "signature",
          title: "Signature",
          content: <p>The signature appended to new messages.</p>,
        },
      ]}
    />
  ),
};

export const BreadcrumbTrail: Story = {
  render: () => (
    <Breadcrumb
      items={[
        { label: "Settings", href: "/settings" },
        { label: "Accounts", href: "/settings/accounts" },
        { label: "Personal account" },
      ]}
    />
  ),
};

export const PaginationControls: Story = {
  render: () => (
    <div style={{ maxWidth: "32rem" }}>
      <Pagination page={6} pageCount={12} onPageChange={() => undefined} />
    </div>
  ),
};

export const ActionMenu: Story = {
  render: () => (
    <div className="story-stack" style={{ paddingBottom: "14rem" }}>
      <div className="story-row">
        <DropdownMenu
          trigger="More actions"
          triggerClassName={triggerClass}
          triggerLabel="More actions"
          items={[
            { type: "label", label: "Message" },
            { type: "item", value: "reply", label: "Reply", icon: "arrow-left", shortcut: "R" },
            {
              type: "item",
              value: "forward",
              label: "Forward",
              icon: "arrow-right",
              shortcut: "F",
            },
            { type: "separator" },
            { type: "item", value: "archive", label: "Archive", icon: "archive" },
            { type: "item", value: "delete", label: "Delete", icon: "trash", danger: true },
          ]}
        />
        <DropdownMenu
          trigger="Nested actions"
          triggerClassName={triggerClass}
          triggerLabel="Nested actions"
          items={[
            {
              type: "submenu",
              value: "move-to",
              label: "Move to",
              items: [
                { type: "item", value: "inbox", label: "Inbox" },
                { type: "item", value: "archive", label: "Archive" },
              ],
            },
            { type: "item", value: "mark-read", label: "Mark as read" },
          ]}
        />
      </div>
      <ContextMenu
        label="Message actions"
        className="rounded-md border border-border bg-surface-2 p-4 text-sm"
        items={[
          { type: "item", value: "reply", label: "Reply" },
          { type: "item", value: "archive", label: "Archive" },
        ]}
      >
        Right-click or press the context-menu key
      </ContextMenu>
    </div>
  ),
};

/**
 * Navigation components with their interaction states forced: hover and
 * focus-visible on real tabs/triggers/links, selected/current, and the
 * disabled edges of pagination.
 */
export const NavigationStates: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "40rem" }}>
      <div>
        <p className="story-label">Tabs</p>
        <div id="tabs-states">
          <Tabs
            items={[
              { value: "inbox", label: "Inbox", content: <p>Inbox panel</p> },
              { value: "hover", label: "Hover", content: <p>Hover panel</p> },
              { value: "focus", label: "Focus", content: <p>Focus panel</p> },
              {
                value: "disabled",
                label: "Disabled",
                content: <p>Disabled panel</p>,
                disabled: true,
              },
            ]}
            defaultValue="inbox"
          />
        </div>
      </div>

      <div>
        <p className="story-label">Accordion</p>
        <div id="accordion-states">
          <Accordion
            items={[
              {
                value: "sync",
                title: "Expanded (selected)",
                content: <p>How often each account checks for new mail.</p>,
              },
              { value: "hover", title: "Hover", content: <p>Hover panel</p> },
              { value: "focus", title: "Focus", content: <p>Focus panel</p> },
            ]}
            defaultValue={["sync"]}
          />
        </div>
      </div>

      <div>
        <p className="story-label">Breadcrumb</p>
        <div id="breadcrumb-states">
          <Breadcrumb
            items={[
              { label: "Settings", href: "/settings" },
              { label: "Accounts", href: "/settings/accounts" },
              { label: "Personal account" },
            ]}
          />
        </div>
      </div>

      <div>
        <p className="story-label">Pagination</p>
        <div id="pagination-states" className="story-stack">
          <Pagination
            page={1}
            pageCount={8}
            onPageChange={() => undefined}
            ariaLabel="Pagination first page"
          />
          <Pagination
            page={4}
            pageCount={8}
            onPageChange={() => undefined}
            ariaLabel="Pagination middle pages"
          />
          <Pagination
            page={8}
            pageCount={8}
            onPageChange={() => undefined}
            ariaLabel="Pagination last page"
          />
        </div>
      </div>
    </div>
  ),
  parameters: {
    pseudo: {
      hover: [
        "#tabs-states [role=tab]:nth-child(2)",
        "#accordion-states button:nth-of-type(2)",
        "#breadcrumb-states a",
        '#pagination-states nav:nth-of-type(2) button[aria-label="Page 5"]',
      ],
      focusVisible: [
        "#tabs-states [role=tab]:nth-child(3)",
        "#accordion-states button:nth-of-type(3)",
        '#pagination-states nav:nth-of-type(2) button[aria-label="Page 3"]',
      ],
    },
  },
};
