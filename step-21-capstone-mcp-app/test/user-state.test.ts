import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { draftTtlMs, rateWindowMs, userStateFor, writeRateLimit } from "../src/user-state";
import { callConfirmedTool, callTool } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { sql, urls } from "./sql";

let ada: Person;
let ben: Person;

async function resetUserState(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), async (instance, state) => {
      instance.now = () => Date.now();
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
}

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  await copyDemo(urls.owner, ada.orgId, "stockroom-northwind");
  await copyDemo(urls.owner, ben.orgId, "stockroom-harbor");
});

beforeEach(async () => { await resetUserState(ada, ben); });

describe("purchase-order draft built over several messages", () => {
  it("accumulates items across calls, enriches with live supplier prices, and clears with confirmation", async () => {
    expect((await callTool(ada, "view_po_draft")).structuredContent.empty).toBe(true);

    await callTool(ada, "add_to_po_draft", { supplierId: 1, locationId: 1, notes: "Weekly top-up" });
    await callTool(ada, "add_to_po_draft", { items: [{ productId: 1, quantity: 20 }] });
    await callTool(ada, "add_to_po_draft", { items: [{ productId: 1, quantity: 10 }, { productId: 4, quantity: 15 }] });

    const viewed = (await callTool(ada, "view_po_draft")).structuredContent;
    expect(viewed.empty).toBe(false);
    expect(viewed.supplier.name).toBe("Highland Leaf Co.");
    expect(viewed.location.code).toBe("MAIN");
    expect(viewed.notes).toBe("Weekly top-up");
    expect(viewed.items).toHaveLength(2);
    expect(viewed.items.find((i: { productId: number }) => i.productId === 1).quantity).toBe(30);
    expect(viewed.totalCost).toBeCloseTo(30 * 14.5 + 15 * 22.75, 2);

    // Quantity 0 removes a product line.
    await callTool(ada, "add_to_po_draft", { items: [{ productId: 4, quantity: 0 }] });
    expect((await callTool(ada, "view_po_draft")).structuredContent.items).toHaveLength(1);

    // Clearing requires confirmation.
    const cleared = await callConfirmedTool(ada, "clear_po_draft");
    expect(cleared.structuredContent).toEqual({ cleared: true });
    expect((await callTool(ada, "view_po_draft")).structuredContent.empty).toBe(true);
  });

  it("keeps a draft private from a colleague in the same company", async () => {
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), ada.orgId, ben.userId, new Date().toISOString()).run();
    const colleague = await connect("Ben", { browser: ben.browser, orgId: ada.orgId });
    await callTool(ada, "add_to_po_draft", { supplierId: 1, notes: "Only mine" });
    expect((await callTool(colleague, "view_po_draft")).structuredContent.empty).toBe(true);
    expect((await callTool(ada, "view_po_draft")).structuredContent.notes).toBe("Only mine");
  });

  it("submitting the same draft twice (after simulated timeout or concurrently) creates only one purchase order", async () => {
    await callTool(ada, "add_to_po_draft", { supplierId: 1, locationId: 1, items: [{ productId: 1, quantity: 25 }] });

    // Capture the draftId before submitting, then simulate a retry where finishSubmit never ran.
    const started = await userStateFor(env, ada).beginSubmit();
    expect(started.status).toBe("ready");
    if (started.status !== "ready") throw new Error("expected ready");

    // While submitting=1, edits are refused cleanly.
    const blockedEdit = await callTool(ada, "add_to_po_draft", { items: [{ productId: 2, quantity: 10 }] });
    expect(blockedEdit.isError).toBe(true);
    expect(blockedEdit.content[0].text).toMatch(/currently being submitted/i);

    // First submit succeeds and clears the draft.
    const first = await callTool(ada, "submit_po_draft");
    expect(first.isError).not.toBe(true);
    const poId = first.structuredContent.order.poId as number;

    // Re-insert the same draftId in the DO as if finishSubmit had timed out after Postgres committed, then submit again.
    await runInDurableObject(userStateFor(env, ada), (_, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO po_draft (id, draft_id, supplier_id, location_id, notes, submitting, updated_at) VALUES (1, ?, 1, 1, NULL, 1, ?)",
        started.draftId,
        Date.now(),
      );
      state.storage.sql.exec("INSERT INTO po_draft_items (product_id, quantity) VALUES (1, 25)");
    });
    const second = await callTool(ada, "submit_po_draft");
    expect(second.isError).not.toBe(true);
    expect(second.structuredContent.order.poId).toBe(poId);

    // Exactly one purchase order exists for this draftId.
    const rows = await sql("SELECT po_id FROM purchase_orders WHERE org_id = $1 AND draft_id = $2", [ada.orgId, started.draftId]);
    expect(rows).toEqual([{ po_id: poId }]);

    // Concurrent submit_po_draft calls on a fresh draft also produce at most one PO.
    await callTool(ada, "add_to_po_draft", { supplierId: 2, locationId: 1, items: [{ productId: 3, quantity: 12 }] });
    const [c1, c2] = await Promise.all([callTool(ada, "submit_po_draft"), callTool(ada, "submit_po_draft")]);
    const createdIds = [c1, c2].filter((r) => !r.isError).map((r) => r.structuredContent.order.poId);
    expect(new Set(createdIds).size).toBe(1);
  });

  it("unlocks the draft on a clean validation refusal and expires stale drafts via alarm", async () => {
    // Supplier 1 does not supply product 3 (Olive Oil), so submit fails cleanly and unlocks the draft.
    await callTool(ada, "add_to_po_draft", { supplierId: 1, items: [{ productId: 3, quantity: 10 }] });
    const refused = await callTool(ada, "submit_po_draft");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/supplier price for product 3/i);

    // Draft is unlocked and editable again.
    const fixed = await callTool(ada, "add_to_po_draft", { supplierId: 2 });
    expect(fixed.isError).not.toBe(true);

    // Advance clock past 24 hours and trigger the DO alarm.
    let now = Date.now() + draftTtlMs + 5_000;
    const stub = userStateFor(env, ada);
    await runInDurableObject(stub, (instance) => { instance.now = () => now; });
    await runDurableObjectAlarm(stub);
    expect((await callTool(ada, "view_po_draft")).structuredContent.empty).toBe(true);
  });

  it("refuses submit_po_draft below supplier MOQ, names product and minimum, unlocks draft and creates nothing", async () => {
    const beforePos = await sql("SELECT count(*)::integer AS n FROM purchase_orders WHERE org_id = $1", [ada.orgId]);

    // Supplier 1 requires min_order_qty = 20 for product 1 (Assam Loose Leaf Tea 1kg).
    await callTool(ada, "add_to_po_draft", { supplierId: 1, locationId: 1, items: [{ productId: 1, quantity: 5 }] });
    const refused = await callTool(ada, "submit_po_draft");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Assam Loose Leaf Tea 1kg");
    expect(refused.content[0].text).toContain("20");

    // No PO was created and the draft is unlocked for editing.
    expect(await sql("SELECT count(*)::integer AS n FROM purchase_orders WHERE org_id = $1", [ada.orgId])).toEqual(beforePos);
    const afterRefusal = (await callTool(ada, "view_po_draft")).structuredContent;
    expect(afterRefusal.empty).toBe(false);
    expect(afterRefusal.submitting).toBe(false);

    // Replacing with the minimum quantity succeeds without doubling.
    const replaced = await callTool(ada, "add_to_po_draft", {
      supplierId: 1,
      locationId: 1,
      items: [{ productId: 1, quantity: 20 }],
      replace: true,
    });
    expect(replaced.isError).not.toBe(true);
    expect(replaced.structuredContent.items).toEqual([{ productId: 1, quantity: 20 }]);

    const submitted = await callTool(ada, "submit_po_draft");
    expect(submitted.isError).not.toBe(true);
    expect(submitted.structuredContent.order.lines).toEqual([
      expect.objectContaining({ productId: 1, quantity: 20 }),
    ]);
  });

  it("supports replace: true on add_to_po_draft without doubling quantities while keeping additive default", async () => {
    // Default (replace omitted / false) adds quantities.
    await callTool(ada, "add_to_po_draft", { supplierId: 1, locationId: 1, notes: "Old note", items: [{ productId: 1, quantity: 20 }] });
    await callTool(ada, "add_to_po_draft", { items: [{ productId: 1, quantity: 10 }, { productId: 4, quantity: 15 }] });
    expect((await callTool(ada, "view_po_draft")).structuredContent.items.map((i: { productId: number; quantity: number }) => [i.productId, i.quantity]))
      .toEqual([[1, 30], [4, 15]]);

    // replace: true replaces existing lines (simulating Save to draft followed by Submit PO from the reorder form).
    const saved = await callTool(ada, "add_to_po_draft", {
      supplierId: 1,
      locationId: 1,
      items: [{ productId: 1, quantity: 25 }],
      replace: true,
    });
    expect(saved.isError).not.toBe(true);
    expect(saved.structuredContent.items).toEqual([{ productId: 1, quantity: 25 }]);
    expect(saved.structuredContent.notes).toBeNull();

    // Calling replace: true again with the same line keeps 25 instead of doubling to 50.
    await callTool(ada, "add_to_po_draft", {
      supplierId: 1,
      locationId: 1,
      items: [{ productId: 1, quantity: 25 }],
      replace: true,
    });
    const order = (await callTool(ada, "submit_po_draft")).structuredContent.order;
    expect(order.lines).toEqual([expect.objectContaining({ productId: 1, quantity: 25 })]);
  });
});

describe("per-user write rate limit", () => {
  it("enforces 20 write calls per minute per user, isolates users, and recovers after 60 seconds", async () => {
    let now = Date.now() + rateWindowMs * 2;
    await runInDurableObject(userStateFor(env, ada), (instance) => { instance.now = () => now; });

    for (let i = 0; i < writeRateLimit; i++) {
      const ok = await callTool(ada, "add_to_po_draft", { notes: `note-${i}` });
      expect(ok.isError, `call ${i}`).not.toBe(true);
    }
    const blocked = await callTool(ada, "add_to_po_draft", { notes: "too-many" });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toContain(`at most ${writeRateLimit} write calls per minute`);

    // Ben is unaffected.
    expect((await callTool(ben, "add_to_po_draft", { notes: "ben-ok" })).isError).not.toBe(true);

    // After 60 seconds Ada can write again.
    now += rateWindowMs;
    expect((await callTool(ada, "add_to_po_draft", { notes: "recovered" })).isError).not.toBe(true);
  });
});
