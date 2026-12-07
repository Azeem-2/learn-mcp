import type { ReactNode } from "react";
import { safeText } from "../host";

export type SectionProps = {
  title?: string;
  subtitle?: string;
  headingLevel?: "h1" | "h2";
  framed?: boolean;
  headerRight?: ReactNode;
  error?: string;
  children?: ReactNode;
};

// Shared card/panel shell so standalone widgets and dashboard sections follow the same layout and host theme.
export function Section({
  title,
  subtitle,
  headingLevel = "h1",
  framed = false,
  headerRight,
  error,
  children,
}: SectionProps) {
  const Heading = headingLevel;
  const hasHeader = Boolean(title || headerRight);
  return (
    <section className={framed ? "panel" : undefined}>
      {hasHeader && (
        <div className="panel-head">
          <div>
            {title && <Heading>{safeText(title)}</Heading>}
            {subtitle && <p className="quiet subtitle">{safeText(subtitle)}</p>}
          </div>
          {headerRight && <div className="panel-controls">{headerRight}</div>}
        </div>
      )}
      {!hasHeader && subtitle && <p className="quiet">{safeText(subtitle)}</p>}
      {error ? <p className="problem" role="alert">{safeText(error)}</p> : children}
    </section>
  );
}
