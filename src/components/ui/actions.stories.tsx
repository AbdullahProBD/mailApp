import { useState } from "react";

import type { Meta, StoryObj } from "@storybook/react-vite";

import { StateGrid } from "../../../.storybook/states";
import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Kbd } from "@/components/ui/kbd";
import { SplitButton } from "@/components/ui/split-button";
import { Toggle } from "@/components/ui/toggle";

const meta = {
  title: "Primitives/Buttons",
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

function SplitButtonDemo() {
  const [action, setAction] = useState("none");
  return (
    <div className="story-stack">
      <div className="story-row">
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
      </div>
      <output data-testid="split-button-value">{action}</output>
    </div>
  );
}

export const SplitButtonStory: Story = {
  name: "Split Button",
  render: () => <SplitButtonDemo />,
};

function ToggleDemo() {
  const [bold, setBold] = useState(false);
  const [italic, setItalic] = useState(false);
  const [bullet, setBullet] = useState(false);
  return (
    <div className="story-stack">
      <div className="story-row">
        <Toggle
          pressed={bold}
          onPressedChange={setBold}
          leadingIcon={<Icon name="star" size={16} />}
        >
          Bold
        </Toggle>
        <Toggle
          pressed={italic}
          onPressedChange={setItalic}
          variant="ghost"
          leadingIcon={<Icon name="mail" size={16} />}
        >
          Italic
        </Toggle>
        <Toggle
          pressed={bullet}
          onPressedChange={setBullet}
          variant="solid"
          size="sm"
          aria-label="Bulleted list"
          leadingIcon={<Icon name="more-horizontal" size={16} />}
        />
        <Toggle pressed={false} onPressedChange={() => undefined} disabled>
          Disabled
        </Toggle>
      </div>
      <output data-testid="toggle-value">{`${String(bold)}:${String(italic)}:${String(bullet)}`}</output>
    </div>
  );
}

export const Toggles: Story = {
  name: "Toggles",
  render: () => <ToggleDemo />,
};

const TOGGLE_VARIANTS = ["outline", "solid", "ghost"] as const;

/** Toggle states side by side: unpressed, pressed, hover, focus, active, disabled. */
export const ToggleStates: Story = {
  name: "Toggle States",
  render: () => (
    <StateGrid
      columns={["Unpressed", "Pressed", "Hover", "Focus", "Active", "Disabled"]}
      rows={TOGGLE_VARIANTS.map((variant) => ({
        label: variant,
        cells: [
          <Toggle
            key="unpressed"
            id={`toggle-${variant}-default`}
            variant={variant}
            pressed={false}
            onPressedChange={() => undefined}
            leadingIcon={<Icon name="star" size={16} />}
          >
            Star
          </Toggle>,
          <Toggle
            key="pressed"
            id={`toggle-${variant}-pressed`}
            variant={variant}
            pressed
            onPressedChange={() => undefined}
            leadingIcon={<Icon name="star" size={16} />}
          >
            Star
          </Toggle>,
          <Toggle
            key="hover"
            id={`toggle-${variant}-hover`}
            variant={variant}
            pressed={false}
            onPressedChange={() => undefined}
            leadingIcon={<Icon name="star" size={16} />}
          >
            Star
          </Toggle>,
          <Toggle
            key="focus"
            id={`toggle-${variant}-focus`}
            variant={variant}
            pressed={false}
            onPressedChange={() => undefined}
            leadingIcon={<Icon name="star" size={16} />}
          >
            Star
          </Toggle>,
          <Toggle
            key="active"
            id={`toggle-${variant}-active`}
            variant={variant}
            pressed={false}
            onPressedChange={() => undefined}
            leadingIcon={<Icon name="star" size={16} />}
          >
            Star
          </Toggle>,
          <Toggle
            key="disabled"
            variant={variant}
            pressed={false}
            onPressedChange={() => undefined}
            disabled
            leadingIcon={<Icon name="star" size={16} />}
          >
            Star
          </Toggle>,
        ],
      }))}
    />
  ),
  parameters: {
    pseudo: {
      hover: TOGGLE_VARIANTS.map((variant) => `#toggle-${variant}-hover`),
      focusVisible: TOGGLE_VARIANTS.map((variant) => `#toggle-${variant}-focus`),
      active: TOGGLE_VARIANTS.map((variant) => `#toggle-${variant}-active`),
    },
  },
};

export const Variants: Story = {
  render: () => (
    <div className="story-stack">
      <div className="story-row">
        <Button variant="primary">Compose</Button>
        <Button variant="secondary">Save draft</Button>
        <Button variant="ghost">Cancel</Button>
        <Button variant="danger">Delete</Button>
      </div>
      <div className="story-row">
        <Button variant="primary" leadingIcon={<Icon name="plus" size={16} />}>
          New message
        </Button>
        <Button variant="secondary" trailingIcon={<Icon name="arrow-right" size={16} />}>
          Continue
        </Button>
        <Button variant="ghost" leadingIcon={<Icon name="search" size={16} />}>
          Search
        </Button>
        <Button variant="danger" leadingIcon={<Icon name="trash" size={16} />}>
          Move to trash
        </Button>
      </div>
    </div>
  ),
};

export const Sizes: Story = {
  render: () => (
    <div className="story-stack">
      <div className="story-row">
        <Button size="sm" variant="primary">
          Small
        </Button>
        <Button size="md" variant="primary">
          Medium
        </Button>
        <Button size="lg" variant="primary">
          Large
        </Button>
      </div>
      <div style={{ maxWidth: "20rem" }}>
        <Button fullWidth variant="secondary">
          Full width
        </Button>
      </div>
    </div>
  ),
};

export const States: Story = {
  render: () => (
    <div className="story-stack">
      <div className="story-row">
        <Button variant="primary" loading>
          Sending
        </Button>
        <Button variant="secondary" disabled>
          Disabled
        </Button>
        <Button variant="danger" disabled>
          Disabled danger
        </Button>
      </div>
      <div className="story-row">
        <IconButton label="Archive" variant="secondary">
          <Icon name="archive" size={18} />
        </IconButton>
        <IconButton label="Star" variant="ghost">
          <Icon name="star" size={18} />
        </IconButton>
        <IconButton label="Compose" variant="primary">
          <Icon name="edit" size={18} />
        </IconButton>
        <IconButton label="Syncing" loading>
          <Icon name="refresh" size={18} />
        </IconButton>
        <IconButton label="Delete" disabled>
          <Icon name="trash" size={18} />
        </IconButton>
      </div>
    </div>
  ),
};

export const Keyboard: Story = {
  render: () => (
    <div className="story-row">
      <Kbd>⌘</Kbd>
      <Kbd>K</Kbd>
      <Kbd>Esc</Kbd>
      <Kbd>Shift</Kbd>
      <span style={{ color: "var(--muted-foreground)", fontSize: "0.875rem" }}>
        Press <Kbd>⌘</Kbd> <Kbd>K</Kbd> to search
      </span>
    </div>
  ),
};

const BUTTON_VARIANTS = ["primary", "secondary", "ghost", "danger"] as const;

/**
 * Every button state side by side: default, hover, focus-visible, pressed,
 * disabled and loading. Hover/focus/active are real CSS states forced by the
 * pseudo-states addon, so this matrix documents the styles that ship.
 */
export const StateMatrix: Story = {
  render: () => (
    <StateGrid
      columns={["Default", "Hover", "Focus", "Active", "Disabled", "Loading"]}
      rows={BUTTON_VARIANTS.map((variant) => ({
        label: variant,
        cells: [
          <Button key="default" id={`button-${variant}-default`} variant={variant}>
            Compose
          </Button>,
          <Button key="hover" id={`button-${variant}-hover`} variant={variant}>
            Compose
          </Button>,
          <Button key="focus" id={`button-${variant}-focus`} variant={variant}>
            Compose
          </Button>,
          <Button key="active" id={`button-${variant}-active`} variant={variant}>
            Compose
          </Button>,
          <Button key="disabled" variant={variant} disabled>
            Compose
          </Button>,
          <Button key="loading" variant={variant} loading>
            Sending
          </Button>,
        ],
      }))}
    />
  ),
  parameters: {
    pseudo: {
      hover: BUTTON_VARIANTS.map((variant) => `#button-${variant}-hover`),
      focusVisible: BUTTON_VARIANTS.map((variant) => `#button-${variant}-focus`),
      active: BUTTON_VARIANTS.map((variant) => `#button-${variant}-active`),
    },
  },
};

const ICON_VARIANTS = ["secondary", "ghost", "primary"] as const;

export const IconButtonStates: Story = {
  render: () => (
    <StateGrid
      columns={["Default", "Hover", "Focus", "Active", "Disabled", "Loading"]}
      rows={ICON_VARIANTS.map((variant) => ({
        label: variant,
        cells: [
          <IconButton
            key="default"
            id={`icon-${variant}-default`}
            label="Archive"
            variant={variant}
          >
            <Icon name="archive" size={18} />
          </IconButton>,
          <IconButton key="hover" id={`icon-${variant}-hover`} label="Archive" variant={variant}>
            <Icon name="archive" size={18} />
          </IconButton>,
          <IconButton key="focus" id={`icon-${variant}-focus`} label="Archive" variant={variant}>
            <Icon name="archive" size={18} />
          </IconButton>,
          <IconButton key="active" id={`icon-${variant}-active`} label="Archive" variant={variant}>
            <Icon name="archive" size={18} />
          </IconButton>,
          <IconButton key="disabled" label="Archive" variant={variant} disabled>
            <Icon name="archive" size={18} />
          </IconButton>,
          <IconButton key="loading" label="Archive" variant={variant} loading>
            <Icon name="archive" size={18} />
          </IconButton>,
        ],
      }))}
    />
  ),
  parameters: {
    pseudo: {
      hover: ICON_VARIANTS.map((variant) => `#icon-${variant}-hover`),
      focusVisible: ICON_VARIANTS.map((variant) => `#icon-${variant}-focus`),
      active: ICON_VARIANTS.map((variant) => `#icon-${variant}-active`),
    },
  },
};
