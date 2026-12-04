# WhatsApp: the foundation (slice 1)

The WhatsApp tab in the dashboard's side menu, on Meta's WhatsApp Business Platform (Cloud API). Everything is per client: each client has
its own number, and a picker at the top of the section chooses the client (`#/whatsapp/<section>/<client>`). The server's own number
(`WHATSAPP_PHONE_NUMBER_ID`) is the free test number and can be given to any client.

## Clients and their numbers

| Piece | Where |
|---|---|
| One number per client, one client per number; the token is encrypted with `CHANNEL_KEY`, like the other channels (`whatsapp-numbers.json`) | `publisher/lib/whatsapp-numbers.ts`, `store.ts` |
| Messages already carry the number they arrived on, so a client's conversations, 24-hour window and campaign codes are worked out from the number at read time: moving a number moves its whole history, nothing is rewritten | `scopeMessages` |
| Assignments, resolved state and saved replies are separate per client (`whatsapp-team-<client>.json`) | `store.ts` |
| Conversations on a number no client owns are under "Other numbers" (`unassigned`, the original `whatsapp-team.json`) | |
| A reply goes from the client's number with the client's own token; a number with no saved token sends with the server's token only when it is the server's own number | `configFor` |
| Settings has the form: phone number id, business account id (optional), access token (write only: leave empty to keep it) | `dashboard/web/whatsapp-page.ts` |

Saving a token needs `CHANNEL_KEY` on the server; a number without a token does not. The webhook is shared by every client (one callback address).

## What is built

| Piece | Where |
|---|---|
| Meta's webhook: verifies the callback, checks `X-Hub-Signature-256`, keeps incoming messages and delivery updates | `publisher/api/webhooks/whatsapp.ts` |
| The model, parsing of Meta's posts, merging, the 24-hour window, campaign-code counts, the Graph calls (send a text, read the number) | `publisher/lib/whatsapp.ts` |
| The screen's data and replies (`GET`/`POST /api/whatsapp`, dashboard server only) | `publisher/api/whatsapp.ts` |
| Storage: `whatsapp.json` next to the other documents | `publisher/lib/store.ts` |
| A queue so overlapping saves of one file take turns | `publisher/lib/in-turn.ts` |
| The team's bookkeeping: who has each conversation, resolved or open, saved replies (own file, `whatsapp-team.json`) | `publisher/lib/whatsapp-team.ts` |
| The dashboard's proxy, which reads the answer strictly and holds the secret | `dashboard/api/whatsapp.ts`, `dashboard/shared/whatsapp.ts` |
| The tab: number card, conversations, thread and reply, campaign codes | `dashboard/web/whatsapp-page.ts`, `dashboard/web/whatsapp.ts` |

## The WhatsApp section and its second menu

Clicking WhatsApp in the main menu opens a second menu beside it, modelled on the structure of Waplify's: Dashboard, Campaigns, Sequences,
Contacts, Templates, Flows, Chat, Settings, Developers (`#/whatsapp/<section>`; on a narrow screen it becomes a strip across the top).

| Entry | State |
|---|---|
| Dashboard | Works: setup guide, numbers at a glance, our number, campaign codes |
| Chat | Works: the four tabs, thread, assign, resolve, saved replies |
| Settings | Works: our number, what is set on the server, saved replies |
| Developers | Works: callback address and how Meta's posts are checked |
| Contacts | Works: add, import (paste lines), groups, each person's agreement to receive messages |
| Templates | Works: write, send to Meta for review, read Meta's answers (needs the client's business account id) |
| Campaigns | Works: an approved template to a group of people who agreed, in batches of 100, with sent, failed and skipped counts |
| Sequences | Works: follow-up steps after a delay for people joining a group; sent by the `social-whatsapp` timer every 15 minutes |
| Flows | Works: keyword auto-replies (and add the sender to a group). Not the button-and-question builder of Meta's WhatsApp Flows |

## How it behaves

- **Retries are safe.** Meta repeats a post that was not answered with 200. A message is kept once, by its id. If keeping fails the answer is
  500, so Meta sends it again.
- **Statuses only move forward** (sent, delivered, read), because updates can arrive out of order.
- **A reply is free-form text, so it is allowed only inside the customer's 24-hour window.** Outside it the server answers 409 and sends nothing.
  Approved templates (the way to write first) are not built yet.
- **A reply goes out only while `SOCIAL_PUBLISHING_ENABLED=true`**, like everything else that leaves the dashboard.
- **Tabs: Open, Mine, Unassigned, Resolved.** A conversation can be assigned to a named person and marked resolved. Resolved lasts only until the
  customer writes again, which reopens it with nothing written when the message arrives. The team's name is asked once and kept in the browser (the
  same one the Inbox uses). Resolve, reopen, assign and saved replies send nothing to a customer, so they do not wait for the publishing switch.
- **Saved replies** (up to 30, titled, up to 1024 characters) are shared by the whole team and fill the reply box when picked.
- **Secrets stay on the server.** The token travels in a header, never in an address, and is removed from any error text. The screen is told only
  whether each setting is present.
- **Campaign codes:** a message carrying `ref:SPRING1` (or `ref#SPRING1`) is counted under that code, by messages and by different people.
  Counts come from the newest 1000 messages kept.

## Settings (publisher.env; the dashboard needs nothing new)

`WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` (or the existing `FACEBOOK_APP_SECRET`),
optionally `WHATSAPP_WABA_ID`. See `deploy/env/publisher.env.example`.

## A first real test (needs the owner; nothing here has met real Meta yet)

1. In the Meta app's WhatsApp API setup: note the test number's **phone number id**, add your own phone as a recipient, and send the test template.
   Do not paste the temporary access token anywhere but the server's env file.
2. Put the four settings above in `/etc/social-auto/publisher.env` and restart `social-publisher`.
3. In Meta's WhatsApp configuration, set the callback to `https://<this site>/publisher/api/webhooks/whatsapp` (the publisher sits under `/publisher/` in nginx) with the same verify token, and subscribe to the
   **messages** field. Check the web server forwards `/api/webhooks/` to the publisher the way it does for `/api/webhooks/instagram`.
4. Message the test number from your phone. The conversation should appear in the tab within seconds; reply from the tab.

## What Meta's documentation left unconfirmed (check with a phone before relying on it)

- Whether a message from an ordinary customer reaches the webhook while the Meta app is unpublished. Messages from people with a role on the app should.
- The `wa.me/<number>?text=` link format for a prefilled message (the QR page documents only Meta's own short links, up to 140 characters of text).
- Whether a customer who writes first counts as opted in for later marketing messages.

## The customer book and automation (per client, `whatsapp-crm-<client>.json`)

- **Agreement comes first.** A campaign or sequence reaches only contacts marked "agreed"; the others are counted as skipped. People who write in are added as contacts with agreement "not recorded": writing first does not by itself count as agreement to marketing.
- **Only approved templates are sent**, with the variables filled in ({name} becomes the first name). The sent text is kept in the conversation.
- **Everything that messages customers follows the publishing switch.** The dashboard refuses to send a campaign or turn on a sequence or flow while `SOCIAL_PUBLISHING_ENABLED` is not `true`; the publisher's own automatic sends (flow replies, sequence steps) need `SOCIAL_PUBLISHING_ENABLED=true` in `publisher.env` as well. `WHATSAPP_AUTOMATION=false` turns these automatic sends off alone.
- **Sequences run by a timer**: install `deploy/systemd/social-whatsapp.service` and `.timer`, then `systemctl enable --now social-whatsapp.timer`. It calls `/api/whatsapp-collect` with `CRON_SECRET`.
- A step that fails is not retried (so one bad number never blocks the rest); a person who finished a sequence is not put through it again.

## Added after the first five sections

- **Scheduled campaigns:** a campaign can have a send time; the `social-whatsapp` timer sends it at or soon after that time (a big group over several runs). Each campaign shows sent, delivered, read, failed and skipped; delivered and read come from Meta's delivery updates.
- **Template extras:** a footer and up to three quick-reply buttons. Meta's review result also arrives by itself (the `message_template_status_update` field of the same webhook; subscribe to it in the Meta app); "Check Meta's answers" still works.
- **Flows with buttons:** a flow's reply can carry up to three buttons. A tapped button arrives as a message with its words, so another flow with that keyword answers it: that is how a conversation is chained. There is no visual builder.
- **Links & QR:** a permanent address `https://<site>/publisher/api/whatsapp-link?b=<client>&l=<id>` counts a view and opens WhatsApp with a pre-written message ending in `ref:CODE`; messages that arrive with the code are counted as leads. The page shows a QR picture of the address (SVG and PNG, from `/publisher/api/whatsapp-qr`), made from the address only, so a printed code keeps working (the address never changes). Views include people whose phone previews the link.
- **Events to another system (Developers):** each new message is posted as JSON to a public https address, signed with an HMAC (`X-Social-Signature: sha256=...`) using a secret shown once. Private, local and IP addresses are refused.
- **CSV upload** in Contacts fills the import box.

## Not built (next slices)

A visual flow builder and Meta's own WhatsApp Flows forms; contact tags and custom fields beyond groups; template headers, images and call-to-action buttons; AI replies; Click-to-WhatsApp ad tracking; API keys for other products to send messages; customers connecting their own numbers (Tech Provider review).
