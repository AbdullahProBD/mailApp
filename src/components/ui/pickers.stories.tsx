import { useState } from "react";

import type { Meta, StoryObj } from "@storybook/react-vite";

import { Calendar } from "@/components/ui/calendar";
import { DateTimePicker } from "@/components/ui/datetime-picker";
import { formatDateTime } from "@/lib/datetime/format";
import type { DateTimeValue } from "@/lib/datetime/timezone";
import { IconPicker, type IconColorValue } from "@/components/ui/icon-picker";
import { TimePicker } from "@/components/ui/time-picker";
import { TimezoneSelect } from "@/components/ui/timezone-select";

const meta = {
  title: "Primitives/Pickers",
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const MonthCalendar: Story = {
  render: () => (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: "var(--r-xl)",
        background: "var(--surface)",
        padding: "1rem",
        width: "20rem",
      }}
    >
      <Calendar value="2026-03-18" onChange={() => undefined} />
    </div>
  ),
};

function TimePickerExample({ hour12 = false }: { hour12?: boolean }) {
  const [value, setValue] = useState("09:30");
  return (
    <div style={{ width: "14rem" }}>
      <TimePicker value={value} onChange={setValue} hour12={hour12} minuteStep={5} />
    </div>
  );
}

export const Times: Story = {
  render: () => (
    <div className="story-stack">
      <TimePickerExample />
      <TimePickerExample hour12 />
    </div>
  ),
};

function DateTimeExample() {
  const [value, setValue] = useState<DateTimeValue>({
    instant: new Date("2026-03-18T09:30:00.000Z"),
    timeZone: "Europe/London",
  });
  return (
    <div className="story-stack">
      <DateTimePicker
        value={value}
        onChange={setValue}
        minuteStep={5}
        now={new Date("2026-03-15T12:00:00.000Z")}
      />
      <output data-testid="datetime-value" className="font-mono text-xs">
        UTC {formatDateTime(value.instant, { timeZone: "UTC" })} · {value.timeZone}
      </output>
    </div>
  );
}

export const DateAndTime: Story = {
  render: () => <DateTimeExample />,
};

export const DateAndTimeBounds: Story = {
  name: "Date and Time Bounds",
  render: () => (
    <div className="story-stack">
      <DateTimePicker
        value={{ instant: new Date("2026-03-15T09:30:00.000Z"), timeZone: "UTC" }}
        onChange={() => undefined}
        now={new Date("2026-03-15T12:00:00.000Z")}
        minDate="2026-03-15"
        maxDate="2026-03-15"
      />
      <output data-testid="datetime-bounds-value">2026-03-15T09:30:00Z · UTC</output>
    </div>
  ),
};

export const TimeZones: Story = {
  render: () => (
    <div style={{ width: "22rem" }}>
      <TimezoneSelect
        value="Europe/London"
        onChange={() => undefined}
        now={new Date("2026-03-15T12:00:00Z")}
      />
    </div>
  ),
};

function IconPickerExample() {
  const [value, setValue] = useState<IconColorValue>({ icon: "mail", color: "#4f46e5" });
  return <IconPicker value={value} onChange={setValue} />;
}

export const IconsAndColours: Story = {
  render: () => (
    <div style={{ maxWidth: "30rem" }}>
      <IconPickerExample />
    </div>
  ),
};

export const CalendarStates: Story = {
  render: () => (
    <div id="calendar-states">
      <div
        style={{
          border: "1px solid var(--border)",
          borderRadius: "var(--r-xl)",
          background: "var(--surface)",
          padding: "1rem",
          width: "21rem",
        }}
      >
        <Calendar value="2026-03-01" onChange={() => undefined} min="2026-03-10" max="2026-03-28" />
      </div>
    </div>
  ),
  parameters: {
    pseudo: {
      hover: ['#calendar-states [data-day="2026-03-20"]'],
      focusVisible: ['#calendar-states [data-day="2026-03-21"]'],
    },
  },
};

export const TimeStates: Story = {
  render: () => (
    <div className="story-stack">
      <div>
        <p className="story-label">24-hour</p>
        <TimePicker value="09:30" onChange={() => undefined} />
      </div>
      <div>
        <p className="story-label">12-hour</p>
        <TimePicker value="21:05" hour12 onChange={() => undefined} />
      </div>
      <div>
        <p className="story-label">Focus</p>
        <TimePicker id="time-focus" value="12:00" onChange={() => undefined} />
      </div>
      <div>
        <p className="story-label">15-minute step</p>
        <TimePicker value="09:45" minuteStep={15} onChange={() => undefined} />
      </div>
      <div>
        <p className="story-label">Disabled</p>
        <TimePicker value="08:00" onChange={() => undefined} disabled />
      </div>
    </div>
  ),
  parameters: {
    pseudo: {
      focus: ["#time-focus"],
    },
  },
};
