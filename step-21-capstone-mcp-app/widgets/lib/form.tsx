import type { ReactNode } from "react";
import { safeText } from "../host";
import { Section } from "./section";

export type FormProps = {
  title?: string;
  subtitle?: string;
  headingLevel?: "h1" | "h2";
  framed?: boolean;
  error?: string;
  status?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
};

// Uses plain containers and buttons rather than <form>, because some MCP Apps sandboxes block form submissions.
export function Form({ title, subtitle, headingLevel, framed, error, status, actions, children }: FormProps) {
  return (
    <Section title={title} subtitle={subtitle} headingLevel={headingLevel} framed={framed}>
      <div role="group" aria-label={title ? safeText(title) : "Form"}>
        {status}
        {children}
        {error && <p className="problem" role="alert">{safeText(error)}</p>}
        {actions && <div className="actions">{actions}</div>}
      </div>
    </Section>
  );
}
