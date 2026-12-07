import type { ReactNode } from "react";
import { safeText } from "../host";
import { Section } from "./section";

export type KpiItem = {
  id: string;
  label: string;
  value: string;
  hint?: string;
};

export type KpiCardsProps = {
  title?: string;
  subtitle?: string;
  headingLevel?: "h1" | "h2";
  framed?: boolean;
  headerRight?: ReactNode;
  items: KpiItem[];
  emptyMessage?: string;
  error?: string;
};

export function KpiCards({
  title,
  subtitle,
  headingLevel,
  framed,
  headerRight,
  items,
  emptyMessage = "No metrics available.",
  error,
}: KpiCardsProps) {
  return (
    <Section title={title} subtitle={subtitle} headingLevel={headingLevel} framed={framed} headerRight={headerRight} error={error}>
      {!items.length
        ? <p className="quiet">{emptyMessage}</p>
        : (
          <div className="kpi-grid">
            {items.map((item) => (
              <div className="kpi-card" key={item.id}>
                <div className="kpi-label">{safeText(item.label)}</div>
                <div className="kpi-value">{safeText(item.value)}</div>
                {item.hint && <div className="kpi-hint">{safeText(item.hint)}</div>}
              </div>
            ))}
          </div>
        )}
    </Section>
  );
}
