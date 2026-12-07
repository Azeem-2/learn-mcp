import { safeText } from "./host";
import { KpiCards, Section } from "./lib";

export type PlanOption = {
  id: "free" | "team" | "business";
  name: string;
  monthlyPriceCents: number;
  monthlyLimit: number;
};

export type PlanStatusData = {
  plan: {
    id: "free" | "team" | "business";
    name: string;
    status: "active" | "trialing" | "past_due" | "canceled";
    monthlyLimit: number;
    monthlyPriceCents?: number;
    currentPeriodEnd: string | null;
  };
  usage: {
    month: string;
    used: number;
    remaining: number;
    percentUsed: number;
  };
  billingConfigured: boolean;
  canUpgrade: boolean;
  availablePlans?: PlanOption[];
  upgradeHint?: string;
};

const formatUsd = (cents: number) => (cents === 0 ? "$0/mo" : `$${(cents / 100).toFixed(0)}/mo`);

// Compact read-only plan & usage view. Never embeds a checkout form or payment fields.
export function PlanStatus({ data }: { data: PlanStatusData }) {
  const pct = Math.min(100, Math.max(0, data.usage.percentUsed));
  const subtitle = `${safeText(data.plan.name)} plan (${safeText(data.plan.status)}) · ${safeText(data.usage.month)}`;

  return (
    <div className="dashboard">
      <KpiCards
        title="Plan and Monthly Usage"
        subtitle={subtitle}
        items={[
          { id: "plan", label: "Plan", value: safeText(data.plan.name), hint: safeText(data.plan.status) },
          { id: "used", label: "Used", value: data.usage.used.toLocaleString(), hint: `${pct}% of limit` },
          { id: "remaining", label: "Remaining", value: data.usage.remaining.toLocaleString(), hint: `of ${data.plan.monthlyLimit.toLocaleString()}` },
        ]}
      />
      <Section title="Monthly quota">
        <div className="meter" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <div className="meter-fill" style={{ width: `${pct}%` }} />
        </div>
        <p className="quiet subtitle">
          {data.usage.used.toLocaleString()} of {data.plan.monthlyLimit.toLocaleString()} tool calls used in {safeText(data.usage.month)}.
        </p>
      </Section>
      {data.availablePlans && data.availablePlans.length > 0 && (
        <Section title="Plans">
          <table>
            <thead>
              <tr>
                <th>Plan</th>
                <th className="number">Monthly calls</th>
                <th className="number">Price</th>
              </tr>
            </thead>
            <tbody>
              {data.availablePlans.map((option) => (
                <tr key={option.id}>
                  <td>{safeText(option.name)}{option.id === data.plan.id ? " (current)" : ""}</td>
                  <td className="number">{option.monthlyLimit.toLocaleString()}</td>
                  <td className="number">{formatUsd(option.monthlyPriceCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.canUpgrade && data.upgradeHint && (
            <p className="quiet subtitle">{safeText(data.upgradeHint)}</p>
          )}
        </Section>
      )}
    </div>
  );
}
