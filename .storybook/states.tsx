import { Fragment, type ReactNode } from "react";

/**
 * A labelled grid used by the state stories.
 *
 * The forced pseudo-state addon needs a selector per element, so every cell is
 * rendered by the caller with its own id. The helper only provides the shared
 * column headers and row labels.
 */
export function StateGrid({
  columns,
  rows,
}: {
  columns: readonly string[];
  rows: ReadonlyArray<{ label: string; cells: readonly ReactNode[] }>;
}) {
  return (
    <div style={{ overflowX: "auto" }}>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: `6rem repeat(${String(columns.length)}, minmax(9rem, 1fr))`,
          gap: "0.75rem",
          alignItems: "center",
        }}
      >
        <span />
        {columns.map((column) => (
          <span key={column} className="story-label" style={{ margin: 0 }}>
            {column}
          </span>
        ))}
        {rows.map((row) => (
          <Fragment key={row.label}>
            <span className="story-label" style={{ margin: 0 }}>
              {row.label}
            </span>
            {row.cells.map((cell, index) => (
              <div key={`${row.label}-${String(index)}`}>{cell}</div>
            ))}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
