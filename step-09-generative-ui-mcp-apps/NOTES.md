https://learn-mcp-step-09.translate-worker.workers.dev/mcp

# Step 09 — Generative UI with MCP Apps

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 December 2026 (`claude.png`, `chatgpt.png`).

## About this step

- **Personal explanation:** I added an order table, a sales chart, and an order form inside chat. The widgets get their data from the tools and send button actions back through the signed-in client.
- **Done when:** Claude opened the order table, ChatGPT showed the monthly sales chart, and the local browser test exercised the order form.
- **Learning goal:** I wanted to learn how a tool result can turn into a screen people can actually use.

## How it works

| Widget | Tool that opens it | What it can do |
| --- | --- | --- |
| `orders-table` | `list_orders` | Load more orders with the same filters |
| `sales-chart` | `get_sales_summary` | Show the numbers as a table |
| `order-form` | `open_order_form` | Find customers and products, and create the order |

- The widgets are React components in `widgets/`. `npm run build:widgets` bundles them into one page with no outside files, because the client's sandbox blocks every other address. Wrangler runs it before each `dev` and `deploy`.
- The pages hold no company data. It arrives with the tool's result, so the same checks apply as without widgets.
- A button in a widget calls a server tool through the client, with the user's own sign-in.
- Clients without MCP Apps ignore the widgets and show the tool's text.

The code uses only the standard MCP Apps library, and nothing specific to one client.

## Set it up

As in step 8, with the new step's names.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck, server and widgets | PASSED |
| `npm test` | PASSED, 89 tests |
| Widgets in headless Chrome, in a sandbox that allows only scripts: light, dark, 360 px wide, an error, "Show more", and an order created with the form | PASSED |
| Planted bugs: every widget opens the same page, a widget is missing, a tool points to a missing page, the order list shows another company | PASSED, 4 of 4 caught |
| `wrangler deploy --dry-run` | PASSED |
| `npm audit` | PASSED, 0 vulnerabilities |
| Two test people signed in to the deployed server and called its tools. One company couldn't open the other's order | PASSED, 4 December 2026 |
| Widget in Claude | PASSED on 6 December 2026: "show my latest orders in the orders widget" opened the `list_orders` widget with Test A's ten latest orders |
| Widget in ChatGPT | PASSED on 6 December 2026: "show my monthly revenue for 2026 as a chart" opened the Summarize sales widget (revenue by month, total 18,637.77). The order form widget was not tried |

## Known limits

- Orders have no currency, so widgets show plain numbers.
- The order form starts with the first 50 customers and products. Search finds the rest.
- Clients cache widget pages. After changing one, reconnect the server or restart the app.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "Show my latest orders." | The table. "Show more" adds rows |
| "How did revenue change month by month?" | The chart |
| "I want to place an order." | The form. It creates one order, and the chat knows about it |
| "Order 2 Basmati rice for Al-Noor Traders." | `create_order` runs without the form |

In each client, also check dark mode, a narrow window, and the same prompts as someone from another company. In the chat apps, Claude showed the orders table and ChatGPT the sales chart; both rendered inside the chat with the same data the tools returned. Dark mode, a narrow window and the second-company prompts were checked only in the local headless-Chrome test above, not in the chat apps.

Screenshots: `claude.png` and `chatgpt.png`, each showing a widget.

## Cost

As in step 8, and all on free plans. Widgets add no resources.

## Reflection

What I learned: I learned that the widget and the tool have different jobs. The widget shows the result, and the tool handles data and permissions.  
What was hard and how I got past it: The tricky part was getting the same page to work inside a restricted frame. Bundling its assets and checking dark mode and a narrow screen helped.  
What I will learn next on my own: I want to try using the order form with keyboard controls in both chat clients.
