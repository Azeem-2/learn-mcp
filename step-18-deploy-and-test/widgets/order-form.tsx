import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { callTool, money, safeText } from "./host";

type Entry = { id: number; name: string };
export type Catalog = { customers: (Entry & { city: string })[]; products: (Entry & { price: number })[] };
type Created = { order: { orderId: number; customer: string; total: number } };

const withNew = <Item extends Entry>(old: Item[], found: Item[]) =>
  [...old, ...found.filter(({ id }) => !old.some((item) => item.id === id))].sort((a, b) => a.name.localeCompare(b.name));

export function OrderForm({ first, app }: { first: Catalog; app: App }) {
  const [catalog, setCatalog] = useState(first);
  const [search, setSearch] = useState("");
  const [customerId, setCustomerId] = useState(0);
  const [items, setItems] = useState([{ productId: 0, quantity: 1 }]);
  const [state, setState] = useState<{ busy?: boolean; problem?: string; created?: Created["order"]; unsure?: boolean }>({});

  const priceOf = (id: number) => catalog.products.find((product) => product.id === id)?.price ?? 0;
  const change = (index: number, item: Partial<(typeof items)[0]>) => setItems(items.map((old, at) => at === index ? { ...old, ...item } : old));

  async function find() {
    const { data, problem } = await callTool<Catalog>(app, "list_catalog", search.trim() ? { search } : {});
    if (data) setCatalog({ customers: withNew(catalog.customers, data.customers), products: withNew(catalog.products, data.products) });
    setState({ problem: problem ?? (data && !data.customers.length && !data.products.length ? "Nothing matches that name." : undefined) });
  }

  async function create() {
    setState({ busy: true });
    const { data, problem } = await callTool<Created>(app, "create_order", { customerId, items });
    if (!data) {
      // Only a clear "no order was created" makes a second try safe.
      const unsure = !problem?.startsWith("No order was created");
      setState({ unsure, problem: unsure ? "Could not confirm whether the order was created. Check your orders before trying again." : problem });
      return;
    }
    setState({ created: data.order });
    // Tell the model what happened, so it doesn't create the order again.
    await app.updateModelContext({ content: [{ type: "text", text: `The user created order ${data.order.orderId} with the order form.` }] }).catch(() => {});
  }

  if (state.created) return <p role="status">Created order <strong>{state.created.orderId}</strong> for {safeText(state.created.customer)}. Total {money(state.created.total)}.</p>;

  const complete = customerId > 0 && items.every(({ productId, quantity }) => productId > 0 && Number.isInteger(quantity) && quantity > 0)
    && new Set(items.map(({ productId }) => productId)).size === items.length;
  // Some clients block HTML forms in their sandbox, so this is a plain button, not a form.
  return <>
    <h1>New order</h1>
    <div className="actions">
      <input aria-label="Find a customer or product" placeholder="Find a customer or product" value={search} maxLength={80} style={{ flex: 1 }}
        onChange={(event) => setSearch(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void find(); } }} />
      <button type="button" onClick={find}>Find</button>
    </div>
    <label>Customer
      <select value={customerId} onChange={(event) => setCustomerId(Number(event.target.value))}>
        <option value={0}>Choose a customer</option>
        {catalog.customers.map(({ id, name, city }) => <option key={id} value={id}>{safeText(name)}, {safeText(city)}</option>)}
      </select>
    </label>
    {items.map(({ productId, quantity }, index) => <div className="row" key={index}>
      <select aria-label={`Product ${index + 1}`} value={productId} onChange={(event) => change(index, { productId: Number(event.target.value) })}>
        <option value={0}>Choose a product</option>
        {catalog.products.map(({ id, name, price }) => <option key={id} value={id}>{safeText(name)} ({money(price)})</option>)}
      </select>
      <input aria-label={`Quantity ${index + 1}`} type="number" min={1} max={10000} value={quantity || ""} onChange={(event) => change(index, { quantity: Number(event.target.value) })} />
      <button type="button" aria-label={`Remove product ${index + 1}`} disabled={items.length === 1} onClick={() => setItems(items.filter((_, at) => at !== index))}>Remove</button>
    </div>)}
    <p>Total at today's prices: <strong>{money(items.reduce((sum, { productId, quantity }) => sum + priceOf(productId) * quantity, 0))}</strong></p>
    {state.problem && <p className="problem" role="alert">{state.problem}</p>}
    <div className="actions">
      <button type="button" disabled={items.length >= 20} onClick={() => setItems([...items, { productId: 0, quantity: 1 }])}>Add a product</button>
      <button type="button" disabled={!complete || state.busy || state.unsure} onClick={create}>{state.busy ? "Creating…" : "Create order"}</button>
    </div>
  </>;
}
