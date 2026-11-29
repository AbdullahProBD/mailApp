import { useState, type ReactNode } from "react";

import type { Meta, StoryObj } from "@storybook/react-vite";

import { StateGrid } from "../../../.storybook/states";
import { Icon } from "@/components/icons/icon";
import { Checkbox } from "@/components/ui/checkbox";
import { ChipInput } from "@/components/ui/chip-input";
import { MultiSelect } from "@/components/ui/multi-select";
import { Combobox } from "@/components/ui/combobox";
import { Input } from "@/components/ui/input";
import { Radio } from "@/components/ui/radio";
import { Select } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

const meta = {
  title: "Primitives/Forms",
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div>
      <label className="story-label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
    </div>
  );
}

export const TextFields: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "24rem" }}>
      <Field label="Email address" htmlFor="field-default">
        <Input id="field-default" defaultValue="ada@example.com" />
      </Field>
      <Field label="Search" htmlFor="field-search">
        <Input
          id="field-search"
          placeholder="Search mail"
          leadingIcon={<Icon name="search" size={16} />}
        />
      </Field>
      <Field label="Password" htmlFor="field-invalid">
        <Input
          id="field-invalid"
          type="password"
          defaultValue="short"
          invalid
          trailingIcon={<Icon name="info" size={16} />}
        />
      </Field>
      <Field label="Disabled" htmlFor="field-disabled">
        <Input id="field-disabled" defaultValue="Read only" disabled />
      </Field>
    </div>
  ),
};

export const TextArea: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "24rem" }}>
      <Field label="Signature" htmlFor="textarea-default">
        <Textarea id="textarea-default" defaultValue={"Best regards,\nAda"} />
      </Field>
      <Field label="Invalid" htmlFor="textarea-invalid">
        <Textarea id="textarea-invalid" defaultValue="Too long" invalid rows={3} />
      </Field>
    </div>
  ),
};

function SwitchRow({ label, initial = true }: { label: string; initial?: boolean }) {
  const [checked, setChecked] = useState(initial);
  return (
    <div className="story-row" style={{ justifyContent: "space-between", width: "18rem" }}>
      <span style={{ fontSize: "0.875rem" }}>{label}</span>
      <Switch checked={checked} onCheckedChange={setChecked} aria-label={label} />
    </div>
  );
}

export const SelectionControls: Story = {
  render: () => (
    <div className="story-stack">
      <div className="story-row" style={{ gap: "1.5rem" }}>
        <span className="story-row" style={{ gap: "0.5rem", fontSize: "0.875rem" }}>
          <Checkbox defaultChecked aria-label="Unread only" /> Unread only
        </span>
        <span className="story-row" style={{ gap: "0.5rem", fontSize: "0.875rem" }}>
          <Checkbox aria-label="Starred" /> Starred
        </span>
        <span className="story-row" style={{ gap: "0.5rem", fontSize: "0.875rem" }}>
          <Checkbox indeterminate aria-label="Some selected" /> Some selected
        </span>
        <span className="story-row" style={{ gap: "0.5rem", fontSize: "0.875rem" }}>
          <Checkbox disabled aria-label="Disabled" /> Disabled
        </span>
      </div>

      <div className="story-row" style={{ gap: "1.5rem" }}>
        <span className="story-row" style={{ gap: "0.5rem", fontSize: "0.875rem" }}>
          <Radio name="density" defaultChecked aria-label="Comfortable" /> Comfortable
        </span>
        <span className="story-row" style={{ gap: "0.5rem", fontSize: "0.875rem" }}>
          <Radio name="density" aria-label="Compact" /> Compact
        </span>
        <span className="story-row" style={{ gap: "0.5rem", fontSize: "0.875rem" }}>
          <Radio name="density" disabled aria-label="Disabled" /> Disabled
        </span>
      </div>

      <div className="story-stack" style={{ gap: "0.75rem" }}>
        <SwitchRow label="Notifications" />
        <SwitchRow label="Desktop alerts" initial={false} />
        <div className="story-row" style={{ justifyContent: "space-between", width: "18rem" }}>
          <span style={{ fontSize: "0.875rem" }}>Disabled</span>
          <Switch
            checked={false}
            onCheckedChange={() => undefined}
            disabled
            aria-label="Disabled"
          />
        </div>
      </div>

      <div style={{ maxWidth: "18rem" }}>
        <Slider defaultValue={40} aria-label="Volume" />
      </div>
    </div>
  ),
};

const SELECT_OPTIONS = [
  { value: "inbox", label: "Inbox", icon: "inbox" as const },
  { value: "starred", label: "Starred", icon: "star" as const },
  { value: "sent", label: "Sent", icon: "send" as const },
  { value: "archive", label: "Archive", icon: "archive" as const },
];

function ChipInputDemo() {
  const [value, setValue] = useState(["ada@example.com"]);
  return (
    <div className="story-stack" style={{ maxWidth: "24rem" }}>
      <ChipInput
        value={value}
        onChange={setValue}
        label="Recipients"
        placeholder="Add an email address…"
      />
      <output data-testid="chip-input-value">{value.join(",") || "none"}</output>
    </div>
  );
}

export const ChipInputStory: Story = {
  name: "Chip Input",
  render: () => <ChipInputDemo />,
};

function MultiSelectDemo() {
  const [value, setValue] = useState(["ada"]);
  return (
    <div className="story-stack" style={{ maxWidth: "24rem" }}>
      <MultiSelect
        value={value}
        onChange={setValue}
        options={PEOPLE}
        label="People"
        placeholder="Search people…"
      />
      <output data-testid="multi-select-value">{value.join(",") || "none"}</output>
    </div>
  );
}

export const MultiSelectStory: Story = {
  name: "Multi Select",
  render: () => <MultiSelectDemo />,
};

export const SelectAndCombobox: Story = {
  render: () => (
    <div className="story-stack" style={{ maxWidth: "22rem" }}>
      <Field label="Folder" htmlFor="select-folder">
        <Select
          id="select-folder"
          label="Folder"
          value="inbox"
          onValueChange={() => undefined}
          options={SELECT_OPTIONS}
        />
      </Field>
      <Field label="Empty selection" htmlFor="select-empty">
        <Select
          id="select-empty"
          label="Empty selection"
          value={null}
          onValueChange={() => undefined}
          options={SELECT_OPTIONS}
          placeholder="Choose a folder…"
        />
      </Field>
      <Field label="Recipient" htmlFor="combobox-recipient">
        <Combobox
          id="combobox-recipient"
          label="Recipient"
          value={null}
          onValueChange={() => undefined}
          placeholder="Search people…"
          options={[
            { value: "ada", label: "Ada Lovelace" },
            { value: "grace", label: "Grace Hopper" },
            { value: "alan", label: "Alan Turing" },
          ]}
        />
      </Field>
      <Field label="Disabled" htmlFor="select-disabled">
        <Select
          id="select-disabled"
          label="Disabled"
          value="inbox"
          onValueChange={() => undefined}
          options={SELECT_OPTIONS}
          disabled
        />
      </Field>
    </div>
  ),
};

export const SelectGroups: Story = {
  name: "Select Groups",
  render: () => (
    <div className="story-stack" style={{ maxWidth: "22rem" }}>
      <Field label="Move to" htmlFor="select-grouped">
        <Select
          id="select-grouped"
          label="Move to"
          value="inbox"
          onValueChange={() => undefined}
          options={[
            { value: "inbox", label: "Inbox", icon: "inbox", group: "System folders" },
            { value: "starred", label: "Starred", icon: "star", group: "System folders" },
            { value: "archive", label: "Archive", icon: "archive", group: "System folders" },
            { value: "work", label: "Work", icon: "folder", group: "Labels" },
            { value: "receipts", label: "Receipts", icon: "folder", group: "Labels" },
          ]}
        />
      </Field>
    </div>
  ),
};

export const FieldStates: Story = {
  render: () => (
    <StateGrid
      columns={["Default", "Filled", "Hover", "Focus", "Invalid", "Disabled", "Read-only"]}
      rows={[
        {
          label: "Input",
          cells: [
            <Input
              key="default"
              id="input-default"
              aria-label="Email address"
              placeholder="you@example.com"
            />,
            <Input key="filled" defaultValue="ada@example.com" aria-label="Filled input" />,
            <Input
              key="hover"
              id="input-hover"
              aria-label="Hover email address"
              placeholder="you@example.com"
            />,
            <Input
              key="focus"
              id="input-focus"
              aria-label="Focused email address"
              defaultValue="ada@example.com"
            />,
            <Input
              key="invalid"
              invalid
              defaultValue="not-an-email"
              aria-label="Invalid email address"
            />,
            <Input key="disabled" disabled defaultValue="Locked" aria-label="Disabled email" />,
            <Input key="readonly" readOnly defaultValue="Read only" aria-label="Read-only email" />,
          ],
        },
        {
          label: "Textarea",
          cells: [
            <Textarea
              key="default"
              aria-label="Default message"
              placeholder="Write a message…"
              rows={2}
            />,
            <Textarea
              key="filled"
              defaultValue="Best regards, Ada"
              aria-label="Filled message"
              rows={2}
            />,
            <Textarea
              key="hover"
              id="textarea-hover"
              aria-label="Hover message"
              placeholder="Write a message…"
              rows={2}
            />,
            <Textarea
              key="focus"
              id="textarea-focus"
              aria-label="Focused message"
              defaultValue="Best regards, Ada"
              rows={2}
            />,
            <Textarea
              key="invalid"
              invalid
              defaultValue="Too long"
              aria-label="Invalid message"
              rows={2}
            />,
            <Textarea
              key="disabled"
              disabled
              defaultValue="Locked"
              aria-label="Disabled message"
              rows={2}
            />,
            <span key="empty" aria-hidden="true" />,
          ],
        },
      ]}
    />
  ),
  parameters: {
    pseudo: {
      hover: ["#input-hover", "#textarea-hover"],
      focus: ["#input-focus", "#textarea-focus"],
    },
  },
};

export const SelectionStates: Story = {
  render: () => (
    <StateGrid
      columns={["Off", "On", "Hover", "Focus", "Disabled", "Indeterminate"]}
      rows={[
        {
          label: "Checkbox",
          cells: [
            <Checkbox key="off" aria-label="Unchecked" />,
            <Checkbox key="on" defaultChecked aria-label="Checked" />,
            <Checkbox key="hover" id="checkbox-hover" aria-label="Hover" />,
            <Checkbox key="focus" id="checkbox-focus" aria-label="Focus" />,
            <div key="disabled" style={{ display: "flex", gap: "0.5rem" }}>
              <Checkbox disabled aria-label="Disabled unchecked" />
              <Checkbox disabled defaultChecked aria-label="Disabled checked" />
            </div>,
            <Checkbox key="mixed" indeterminate aria-label="Indeterminate" />,
          ],
        },
        {
          label: "Radio",
          cells: [
            <Radio key="off" name="off" aria-label="Unchecked" />,
            <Radio key="on" name="on" defaultChecked aria-label="Checked" />,
            <Radio key="hover" id="radio-hover" name="hover" aria-label="Hover" />,
            <Radio key="focus" id="radio-focus" name="focus" aria-label="Focus" />,
            <Radio key="disabled" name="disabled" disabled aria-label="Disabled" />,
            <span key="empty" aria-hidden="true" />,
          ],
        },
        {
          label: "Switch",
          cells: [
            <Switch key="off" checked={false} onCheckedChange={() => undefined} aria-label="Off" />,
            <Switch key="on" checked onCheckedChange={() => undefined} aria-label="On" />,
            <Switch
              key="hover"
              id="switch-hover"
              checked={false}
              onCheckedChange={() => undefined}
              aria-label="Hover"
            />,
            <Switch
              key="focus"
              id="switch-focus"
              checked
              onCheckedChange={() => undefined}
              aria-label="Focus"
            />,
            <div key="disabled" style={{ display: "flex", gap: "0.5rem" }}>
              <Switch
                checked={false}
                onCheckedChange={() => undefined}
                disabled
                aria-label="Disabled off"
              />
              <Switch checked onCheckedChange={() => undefined} disabled aria-label="Disabled on" />
            </div>,
            <span key="empty" aria-hidden="true" />,
          ],
        },
        {
          label: "Slider",
          cells: [
            <Slider key="off" defaultValue={15} aria-label="Low" />,
            <Slider key="on" defaultValue={85} aria-label="High" />,
            <Slider key="hover" id="slider-hover" defaultValue={50} aria-label="Hover" />,
            <Slider key="focus" id="slider-focus" defaultValue={50} aria-label="Focus" />,
            <Slider key="disabled" defaultValue={50} disabled aria-label="Disabled" />,
            <span key="empty" aria-hidden="true" />,
          ],
        },
      ]}
    />
  ),
  parameters: {
    pseudo: {
      hover: ["#checkbox-hover", "#radio-hover", "#switch-hover", "#slider-hover"],
      focusVisible: ["#checkbox-focus", "#radio-focus", "#switch-focus", "#slider-focus"],
    },
  },
};

const PEOPLE = [
  {
    value: "ada",
    label: "Ada Lovelace",
    keywords: ["analytical", "engine"],
    group: "Engineering",
  },
  {
    value: "grace",
    label: "Grace Hopper",
    keywords: ["compiler", "navy"],
    group: "Engineering",
  },
  { value: "alan", label: "Alan Turing", keywords: ["enigma", "computing"], group: "Research" },
  { value: "katherine", label: "Katherine Johnson", keywords: ["orbits"], group: "Research" },
];

export const ComboboxGroups: Story = {
  name: "Combobox Groups",
  render: () => (
    <div className="story-stack" style={{ maxWidth: "22rem" }}>
      <Field label="Recipient" htmlFor="combobox-grouped">
        <Combobox
          id="combobox-grouped"
          label="Recipient"
          value={null}
          onValueChange={() => undefined}
          placeholder="Search people…"
          options={PEOPLE}
        />
      </Field>
    </div>
  ),
};

export const SelectStates: Story = {
  render: () => (
    <StateGrid
      columns={["Placeholder", "Selected", "Hover", "Focus", "Disabled"]}
      rows={[
        {
          label: "Select",
          cells: [
            <Select
              key="placeholder"
              label="Folder"
              value={null}
              onValueChange={() => undefined}
              options={SELECT_OPTIONS}
              placeholder="Choose a folder…"
            />,
            <Select
              key="selected"
              label="Folder"
              value="inbox"
              onValueChange={() => undefined}
              options={SELECT_OPTIONS}
            />,
            <Select
              key="hover"
              id="select-hover"
              label="Folder"
              value="inbox"
              onValueChange={() => undefined}
              options={SELECT_OPTIONS}
            />,
            <Select
              key="focus"
              id="select-focus"
              label="Folder"
              value="inbox"
              onValueChange={() => undefined}
              options={SELECT_OPTIONS}
            />,
            <Select
              key="disabled"
              label="Folder"
              value="inbox"
              onValueChange={() => undefined}
              options={SELECT_OPTIONS}
              disabled
            />,
          ],
        },
        {
          label: "Combobox",
          cells: [
            <Combobox
              key="placeholder"
              label="Recipient"
              value={null}
              onValueChange={() => undefined}
              options={PEOPLE}
              placeholder="Search people…"
            />,
            <Combobox
              key="selected"
              label="Recipient"
              value="ada"
              onValueChange={() => undefined}
              options={PEOPLE}
            />,
            <Combobox
              key="hover"
              id="combobox-hover"
              label="Recipient"
              value="ada"
              onValueChange={() => undefined}
              options={PEOPLE}
            />,
            <Combobox
              key="focus"
              id="combobox-focus"
              label="Recipient"
              value="ada"
              onValueChange={() => undefined}
              options={PEOPLE}
            />,
            <Combobox
              key="disabled"
              label="Recipient"
              value="ada"
              onValueChange={() => undefined}
              options={PEOPLE}
              disabled
            />,
          ],
        },
      ]}
    />
  ),
  parameters: {
    pseudo: {
      hover: ["#select-hover", "#combobox-hover"],
      focusVisible: ["#select-focus"],
      focus: ["#combobox-focus"],
    },
  },
};
