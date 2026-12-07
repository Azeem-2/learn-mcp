import { money, safeText } from "./host";

export type Sales = { groupBy: "month" | "product" | "customer"; totalRevenue: number; rows: { name: string; orders: number; units: number; revenue: number }[] };

export function SalesChart({ groupBy, totalRevenue, rows }: Sales) {
  if (!rows.length) return <p className="quiet">No sales in this period.</p>;
  const highest = Math.max(...rows.map(({ revenue }) => revenue), 1);
  const share = (revenue: number) => `${(revenue / highest) * 100}%`;
  return <>
    <h1>Revenue by {groupBy}</h1>
    <p className="quiet">Total {money(totalRevenue)}</p>
    {groupBy === "month"
      // Time runs left to right. Names are compared top to bottom.
      ? <figure style={{ margin: 0 }}>
        <div className="columns" aria-hidden="true">
          {rows.map(({ name, revenue }) => <div key={name} title={`${safeText(name)}: ${money(revenue)}`}><div className="bar" style={{ height: share(revenue) }} /></div>)}
        </div>
        <div className="axis" aria-hidden="true"><span>{rows[0].name}</span>{rows.length > 1 && <span>{rows.at(-1)!.name}</span>}</div>
      </figure>
      : <div className="bars" aria-hidden="true">
        {rows.map(({ name, revenue }, index) => [
          <div className="name" key={`name${index}`}>{safeText(name)}</div>,
          <div className="track" key={`bar${index}`} title={`${safeText(name)}: ${money(revenue)}`}>
            <div style={{ flex: 1 }}><div className="bar" style={{ width: share(revenue) }} /></div><span className="number">{money(revenue)}</span>
          </div>,
        ])}
      </div>}
    {/* The same numbers as text, for screen readers and exact values. */}
    <details>
      <summary>Show as a table</summary>
      <div className="scroll">
        <table>
          <thead><tr><th>{groupBy[0].toUpperCase() + groupBy.slice(1)}</th><th className="number">Orders</th><th className="number">Units</th><th className="number">Revenue</th></tr></thead>
          <tbody>
            {rows.map(({ name, orders, units, revenue }, index) => <tr key={index}><td>{safeText(name)}</td><td className="number">{orders}</td><td className="number">{units}</td><td className="number">{money(revenue)}</td></tr>)}
          </tbody>
        </table>
      </div>
    </details>
  </>;
}
