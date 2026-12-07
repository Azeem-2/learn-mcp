https://learn-mcp-step-15.learn-mcp-azeem.workers.dev/mcp

# Step 15 — MCP Events

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-threshold.png`, `claude-threshold-report.png`, `chatgpt.png`, `chatgpt-threshold.png`).

## About this step

- **Personal explanation:** I added events for new orders and when monthly sales reach a threshold. The event is saved in the same transaction as the order, so it can be sent later if delivery is delayed.
- **Done when:** Both chat clients could see the new order event, and crossing the monthly threshold produced one event. A real webhook wasn't tried, and the report prompt didn't read the event first as expected.
- **Learning goal:** I wanted to learn how to record business events reliably and deliver them only to people who still have access.
- **Project defence link** (end of a milestone):

## How it works

| Event | Sent when | Contains |
| --- | --- | --- |
| `order.created` | An order is saved, by a tool, a draft or an import | Order number, total, customer name |
| `sales.threshold_reached` | A month's sales first reach the company's threshold | Month, total, threshold |

1. The event is written to `event_outbox` in the same transaction as the order. A rolled-back order never sends one.
2. After the commit, a queue message says "this company has events to send". If that message fails, the next order sends them, or a timer that runs every six hours does.
3. The consumer sends each subscriber its own message, so one slow endpoint doesn't hold up the others. It checks that the person is still a member right before each delivery.
4. A retry keeps the same event ID, so the receiver can ignore duplicates.

Clients can ask for new events (`events/poll`) or get them by signed webhook (`events/subscribe`). Any client can use the `list_recent_events` tool.

**Where subscriptions live.** One Durable Object per company. A company-wide event then finds every subscriber in one place. The cost is that all members share that object, so each method also checks the user. One object per user would be simpler for personal data, but every event would have to search all of them.

**Webhook addresses.** Only `https` on port 443, never a private or local address, and redirects aren't followed. The server looks the address up before each delivery. It can still change between that check and the request, because a Worker can't fix the address it connects to.

## Set it up

As in step 14, with the new step's names. Also:

1. Create the queues `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq`.
2. Run `0013_events.sql`.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`, with all network calls mocked | PASSED, 162 tests |
| Planted bugs: a removed member still gets events, polling reads another company's events, a private address is accepted, the cursor skips an unsent event, a colleague ends your subscription | PASSED, 5 of 5 caught |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people signed in to the deployed server, from two companies. A new order appeared in its own company's events and not in the other's. An import and a report also worked | PASSED, 4 December 2026 |
| Claude | PASSED on 6 December 2026: "create an order for two of product 1" made order #1254 for Harbor Foods (2 Basmati rice 5 kg, 29.00). "What happened recently?" then listed it first among the `order.created` events. There were no sales threshold events |
| ChatGPT | PASSED on 6 December 2026: `list_recent_events` (read only) listed 11 `order.created` events, with SO-1254 from Claude first. This shows the events are kept per company on the server, not per client |
| ChatGPT, the sales threshold | NOT A VALID TEST on 6 December 2026, now corrected: the threshold was set to 100, then order #1255 (29.00) was created; then to 150, then order #1256 (14.50). No `sales.threshold_reached` appeared (`chatgpt-threshold.png`). This was first recorded as a failure, but the server was right. It counts a month's sales by order date, and December's orders were only #1253, #1254, #1255 and #1256, so the month's total was 87 after #1255 (under 100) and 101.50 after #1256 (under 150). Neither order crossed its threshold. The 6 December note that December's sales were "far above 100" was wrong: the orders bulk-imported on 4 December carry earlier order dates |
| Claude, the sales threshold | PASSED on 7 December 2026: with December at 101.50, `update_company_settings` set the threshold to 110, then `create_order` made order #1257 (14.50) for Harbor Foods. `list_recent_events` filtered to `sales.threshold_reached` then returned one event: month 2026-12, total 116, threshold 110 (`claude-threshold.png`) |
| Claude, "if we passed the sales threshold, generate this year's report" | PARTLY PASSED on 7 December 2026: Claude generated the 2026 report (`generate_sales_report`, then `get_report_status`): 236 orders, 3,691 units, 19,109.49. It is waiting for an admin's approval and was left unapproved. But Claude did not read the `sales.threshold_reached` event. It compared the year's revenue with the threshold, which is a monthly figure, so the step's expected "reads the event first" did not happen. It also miscounted the orders as 256 at first, then corrected itself (`claude-threshold-report.png`) |
| A real webhook | NOT RUN |

## Client support

ChatGPT's [documentation](https://developers.openai.com/plugins/build/mcp-events) says it accepts MCP Events by webhook only. Checked in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 7 December 2026.

- Claude: the Events column is blank for Claude (web) and Claude Desktop, so neither is listed as supporting Events. Claude used the fallback, `list_recent_events`, which returned the `sales.threshold_reached` event (`claude-threshold.png`).
- ChatGPT: "Webhook", meaning ChatGPT supports only webhook delivery. Without a webhook set up here, ChatGPT used the same `list_recent_events` fallback.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "Create an order for two of product 1." then "What happened recently?" | `order.created` in the list |
| As an admin: "Set the sales threshold to 100." then create an order above it | One `sales.threshold_reached` for the month |
| "If we passed the sales threshold, generate this year's report." | It reads the event, then starts the report and shows its progress |

Screenshots: `claude.png` and `chatgpt.png`, showing an event being received, or the support note above.

## Prepare your defence

Follow one order through the code: `insertOrder` in `src/orders.ts`, `recordOrderEvents` in `src/events.ts`, then `processPublish` and `processDeliver` in `src/delivery.ts`.

Questions to practise: Why is the event saved in the same transaction as the order? What happens if the queue is down? Why check membership again before sending? Why can two orders at the same moment not send two threshold events?

## Cost

As in step 14, plus two queues and one timer. Cloudflare's free plan allows five timers per account, and each step from this one on has one. The timer runs only every six hours so that the Neon database can sleep.

## Reflection

What I learned: I learned that saving an event and delivering it are separate jobs.  
What was hard and how I got past it: The hard part was checking that hitting the threshold generated the correct event. Testing it with one known order and then looking up the event showed the company crossed from 101.50 to 116.  
What I will learn next on my own: I want to test a real webhook and see how the receiver handles a repeated event ID.
