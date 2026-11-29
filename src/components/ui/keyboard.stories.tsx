"use client";

import { useState } from "react";

import type { Meta, StoryObj } from "@storybook/react-vite";

import { Icon } from "@/components/icons/icon";
import { Accordion } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Checkbox } from "@/components/ui/checkbox";
import { ChipInput } from "@/components/ui/chip-input";
import { Combobox } from "@/components/ui/combobox";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { MultiSelect } from "@/components/ui/multi-select";
import { Radio } from "@/components/ui/radio";
import { Sheet } from "@/components/ui/sheet";
import { SplitButton } from "@/components/ui/split-button";
import { Select } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Tabs } from "@/components/ui/tabs";
import { Tooltip } from "@/components/ui/tooltip";

const meta = {
  title: "Primitives/Keyboard",
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * These stories exist so keyboard behaviour is observable in the workbench and
 * in tests/visual/keyboard.spec.ts. Every demo reports its state in an
 * `<output>`, so a key press has an assertion target that is not a screenshot.
 */

function Counter() {
  const [count, setCount] = useState(0);
  return (
    <div className="story-stack">
      <div className="story-row">
        <Button
          onClick={() => {
            setCount((value) => value + 1);
          }}
        >
          Increment
        </Button>
      </div>
      <output data-testid="count">{count}</output>
    </div>
  );
}

export const Buttons: Story = {
  render: () => <Counter />,
};

function Selection() {
  const [checked, setChecked] = useState(false);
  const [notifications, setNotifications] = useState(false);
  const [plan, setPlan] = useState("starter");
  const [volume, setVolume] = useState(40);

  return (
    <div className="story-stack" style={{ maxWidth: "22rem" }}>
      <label
        htmlFor="keyboard-unread"
        className="story-row"
        style={{ gap: "0.5rem", fontSize: "0.875rem" }}
      >
        <Checkbox
          id="keyboard-unread"
          checked={checked}
          onChange={(event) => {
            setChecked(event.target.checked);
          }}
        />
        Unread only
      </label>
      <div className="story-row" style={{ justifyContent: "space-between" }}>
        <span style={{ fontSize: "0.875rem" }}>Notifications</span>
        <Switch
          checked={notifications}
          onCheckedChange={setNotifications}
          aria-label="Notifications"
        />
      </div>
      <div className="story-row" style={{ gap: "1rem", fontSize: "0.875rem" }}>
        {(["starter", "team", "scale"] as const).map((option) => (
          <label key={option} className="story-row" style={{ gap: "0.5rem" }}>
            <Radio
              name="plan"
              value={option}
              checked={plan === option}
              onChange={() => {
                setPlan(option);
              }}
            />
            {option}
          </label>
        ))}
      </div>
      <Slider
        aria-label="Volume"
        value={volume}
        onChange={(event) => {
          setVolume(Number(event.target.value));
        }}
      />
      <output data-testid="selection">
        {checked ? "checked" : "unchecked"}|{notifications ? "on" : "off"}|{plan}|{volume}
      </output>
    </div>
  );
}

export const SelectionControls: Story = {
  render: () => <Selection />,
};

function TabsDemo() {
  const [value, setValue] = useState("inbox");
  return (
    <div className="story-stack" style={{ maxWidth: "28rem" }}>
      <Tabs
        value={value}
        onValueChange={setValue}
        items={[
          { value: "inbox", label: "Inbox", content: <p>Inbox panel</p> },
          { value: "starred", label: "Starred", content: <p>Starred panel</p> },
          { value: "sent", label: "Sent", content: <p>Sent panel</p> },
        ]}
      />
      <output data-testid="tab-value">{value}</output>
    </div>
  );
}

export const TabsDemoStory: Story = {
  name: "Tabs",
  render: () => <TabsDemo />,
};

export const AccordionDemo: Story = {
  render: () => (
    <div style={{ maxWidth: "28rem" }}>
      <Accordion
        items={[
          { value: "sync", title: "Sync interval", content: <p>Every five minutes.</p> },
          { value: "alerts", title: "Notifications", content: <p>Desktop alerts.</p> },
        ]}
      />
    </div>
  ),
};

const PEOPLE = [
  { value: "ada", label: "Ada Lovelace" },
  { value: "grace", label: "Grace Hopper" },
  { value: "alan", label: "Alan Turing" },
];

function SelectDemo() {
  const [value, setValue] = useState<string | null>(null);
  return (
    <div className="story-stack" style={{ maxWidth: "20rem" }}>
      <Select
        label="Recipient"
        value={value}
        onValueChange={setValue}
        options={PEOPLE}
        placeholder="Choose a recipient…"
      />
      <output data-testid="select-value">{value ?? "none"}</output>
    </div>
  );
}

export const SelectDemoStory: Story = {
  name: "Select",
  render: () => <SelectDemo />,
};

function ComboboxDemo() {
  const [value, setValue] = useState<string | null>(null);
  return (
    <div className="story-stack" style={{ maxWidth: "20rem" }}>
      <Combobox
        label="Recipient"
        value={value}
        onValueChange={setValue}
        options={PEOPLE}
        placeholder="Search people…"
      />
      <output data-testid="combobox-value">{value ?? "none"}</output>
    </div>
  );
}

export const ComboboxDemoStory: Story = {
  name: "Combobox",
  render: () => <ComboboxDemo />,
};

function ChipInputDemo() {
  const [value, setValue] = useState(["ada@example.com"]);
  return (
    <div className="story-stack" style={{ maxWidth: "24rem" }}>
      <ChipInput value={value} onChange={setValue} label="Recipients" />
      <output data-testid="chip-input-value">{value.join(",") || "none"}</output>
    </div>
  );
}

export const ChipInputDemoStory: Story = {
  name: "Chip Input",
  render: () => <ChipInputDemo />,
};

const MULTI_SELECT_OPTIONS = [
  { value: "ada", label: "Ada Lovelace" },
  { value: "grace", label: "Grace Hopper" },
  { value: "alan", label: "Alan Turing" },
];

function MultiSelectDemo() {
  const [value, setValue] = useState<string[]>([]);
  return (
    <div className="story-stack" style={{ maxWidth: "24rem" }}>
      <MultiSelect
        value={value}
        onChange={setValue}
        options={MULTI_SELECT_OPTIONS}
        label="People"
        placeholder="Search people…"
      />
      <output data-testid="multi-select-value">{value.join(",") || "none"}</output>
    </div>
  );
}

export const MultiSelectDemoStory: Story = {
  name: "Multi Select",
  render: () => <MultiSelectDemo />,
};

function SplitButtonDemo() {
  const [action, setAction] = useState("none");
  return (
    <div className="story-stack">
      <SplitButton
        label="Send"
        menuLabel="More send options"
        onClick={() => {
          setAction("send");
        }}
        items={[
          {
            type: "item",
            value: "schedule",
            label: "Schedule send",
            onSelect: () => {
              setAction("schedule");
            },
          },
          {
            type: "item",
            value: "draft",
            label: "Save as draft",
            onSelect: () => {
              setAction("draft");
            },
          },
        ]}
      />
      <output data-testid="split-button-value">{action}</output>
    </div>
  );
}

export const SplitButtonDemoStory: Story = {
  name: "Split Button",
  render: () => <SplitButtonDemo />,
};

function MenuDemo() {
  const [action, setAction] = useState("none");
  return (
    <div className="story-stack">
      <div className="story-row">
        <DropdownMenu
          trigger="More"
          triggerLabel="More actions"
          triggerClassName="inline-flex h-[var(--control-h-md)] items-center rounded-md border border-border bg-surface px-3 text-sm"
          items={[
            {
              type: "item",
              value: "reply",
              label: "Reply",
              onSelect: () => {
                setAction("reply");
              },
            },
            {
              type: "item",
              value: "archive",
              label: "Archive",
              onSelect: () => {
                setAction("archive");
              },
            },
            {
              type: "item",
              value: "delete",
              label: "Delete",
              disabled: true,
              onSelect: () => {
                setAction("delete");
              },
            },
          ]}
        />
      </div>
      <output data-testid="menu-value">{action}</output>
    </div>
  );
}

export const MenuDemoStory: Story = {
  name: "Menu",
  render: () => <MenuDemo />,
};

function DialogDemo() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        onClick={() => {
          setOpen(true);
        }}
      >
        Open dialog
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Delete message"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setOpen(false);
              }}
            >
              Delete
            </Button>
          </>
        }
      >
        <p style={{ fontSize: "0.875rem" }}>This moves the message to Trash.</p>
      </Dialog>
    </>
  );
}

export const DialogDemoStory: Story = {
  name: "Dialog",
  render: () => <DialogDemo />,
};

function SheetDemo() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        onClick={() => {
          setOpen(true);
        }}
      >
        Open sheet
      </Button>
      <Sheet
        open={open}
        onOpenChange={setOpen}
        title="Message actions"
        description="Choose what to do with the selected message"
        footer={
          <Button
            variant="ghost"
            onClick={() => {
              setOpen(false);
            }}
          >
            Cancel
          </Button>
        }
      >
        <p style={{ fontSize: "0.875rem" }}>Sheet content is reachable by keyboard.</p>
      </Sheet>
    </>
  );
}

export const SheetDemoStory: Story = {
  name: "Sheet",
  render: () => <SheetDemo />,
};

export const TooltipDemo: Story = {
  render: () => (
    <div style={{ padding: "4rem" }}>
      <span id="archive-description" className="sr-only">
        Moves this message to the archive.
      </span>
      <Tooltip content="Archive message">
        <Button
          variant="secondary"
          aria-label="Archive message"
          aria-describedby="archive-description"
        >
          <Icon name="archive" size={18} />
        </Button>
      </Tooltip>
    </div>
  ),
};

function CalendarDemo() {
  const [value, setValue] = useState<string | null>("2026-03-18");
  return (
    <div className="story-stack">
      <div
        style={{
          border: "1px solid var(--border)",
          borderRadius: "var(--r-xl)",
          background: "var(--surface)",
          padding: "1rem",
          width: "21rem",
        }}
      >
        <Calendar value={value} onChange={setValue} />
      </div>
      <output data-testid="calendar-value">{value ?? "none"}</output>
    </div>
  );
}

export const CalendarDemoStory: Story = {
  name: "Calendar",
  render: () => <CalendarDemo />,
};
