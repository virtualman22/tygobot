# Website <-> Discord bot link

What it does
- **Guess The Balance (website)** -> bot posts in your GTB channel: new hunt, guessing opened, **every guess** as it comes in, guessing closed, and the **final result** (top 3 + full ranking, winner pinged).
- **Website tickets <-> Discord**: every website ticket gets a **thread in a private staff channel** with the whole chat mirrored (member messages, staff replies, internal notes, rewards/paid, status). Staff can press **Reply to member / Internal note / Claim / Close / Reopen** on the card in Discord and it happens on the website. Closing or deleting a ticket on the site updates/removes the thread.
- The bot's own Discord tickets (claim forms, `/ticket panel`) are unchanged and stay separate.

## 1. Website (upload files)
`bridge_lib.php` and `api_bridge.php` (new), `tickets_lib.php`, `api_gtb.php`, `config.example.php` (changed).
In `config.local.php` add a long random secret (e.g. 40+ characters):

    'bridge_secret' => 'paste-a-long-random-string-here',

Without it the website behaves exactly as before. Check that `https://yoursite/data/bridge_events.json` returns 403 (your `data/` rule already covers it).
Apache with PHP-CGI sometimes drops the Authorization header; if the bot says "Unauthorized" add this line to `.htaccess`:
`SetEnvIf Authorization "(.*)" HTTP_AUTHORIZATION=$1`

## 2. Bot (Railway variables, then push the changed files to GitHub)
    SITE_URL=https://tygogambles.com
    BRIDGE_SECRET=<the same string>
Optional: `GTB_GUESS_MODE=close` (hold guesses back and post them all when guessing closes; default `live` = post each guess immediately), `BRIDGE_POLL_MS=4000`.
Changed bot files: `src/bridge.js` (new), `src/commands/sitelink.js` (new), `src/db.js`, `src/commands/setup.js`, `src/events/ready.js`. Commands re-register themselves on start.

## 3. In Discord (once)
    /setup set gtb_channel:#guess-the-balance site_tickets_channel:#website-tickets
`site_tickets_channel` must be **private to staff** (threads inherit who can see the channel). The bot needs View Channel, Send Messages, Create Public Threads, Send Messages in Threads, Manage Threads, Embed Links, Mention Roles there.
Check it with `/sitelink status` (green = connected) and `/sitelink test`.
Staff who press the buttons must be on the website's staff list (`mod_discord_ids` / `admin_discord_ids`) and must have logged in to the website once. The same rules as the web desk apply (e.g. nobody handles their own ticket).

## Good to know
- Guesses are posted **live by default**, which means later guessers can see earlier guesses. If that matters for a hunt, use `GTB_GUESS_MODE=close`.
- If the bot is offline or redeploys, nothing is lost or posted twice: the website remembers how far the bot got. If a channel is not set, those events are skipped (and `/sitelink status` shows the count).
- Tickets that were already open before you switch this on are not mirrored (only new ones).
- Don't run the bot's own `/gtb` in the same channel as the website GTB.

# Payout tracking on the website (claim forms, lossbacks, ledger)

Needs the same link as above (SITE_URL + BRIDGE_SECRET). Nothing else to configure.

What the bot now copies to the website (about a minute after it starts, then every minute), **old records included**:
- claim forms from Discord tickets (giveaway / bonus / milestone), with the screenshot link and disqualified ones
- the manual `/rewards` tracker (only entries that are not already a claim form, so nothing is counted twice)
- weekly lossback lists (`/lossback`), every entry from every list

On the website (Tickets page in the admin):
- **To pay** tab: new box "Discord claim forms & rewards waiting" under the website rewards.
- **Lossbacks** tab (next to To pay): Waiting / Paid / All, grouped by list, with address copy buttons and totals.
- **Payout ledger**: cards for Giveaways, Bonuses, Lossbacks (plus Milestones / Other when there are some) and **All categories**. Each shows the total per currency, the combined "USD & stablecoins" figure (USD + USDT + USDC) and the number of payouts. Category chips filter the table; the CSV export has a category and source column and includes the Discord rows.
- Paying still happens where it did (Mark paid in Discord, or on the website for website rewards). Paid rows appear in the ledger by themselves.

Things to know
- The amount is read from the text people/staff typed (`$25`, `25 USDT`, `0.001 BTC`, `1,250`, `25k`; a bare number counts as USD). Anything it can't read (e.g. "VIP role") is shown as **NOT COUNTED** and left out of the totals until an admin presses **Fix** and gives it an amount, currency and category. Fixes survive every bot update.
- For lossbacks the amount is the **Loss** column that staff fill in on the list. If you pay a percentage of it, the lossback total shows losses, not the payout.
- Old lossbacks that were already paid have no payment date in the bot, so they get the date of their list and are marked "(approx.)". From now on the real date is recorded.
- Old manual `/rewards` entries have no category, so it is guessed from the label ("…bonus…" = Bonuses, "…lossback…", "…giveaway…"); otherwise Other. Use Fix to change one.
- Website rewards have a Category dropdown when you add them; older website payouts are guessed from the reward name (default Giveaways).
- The site never deletes these records, so history stays even if something is removed in Discord.


## Managing payouts from the website (both ways)

On the website's admin Tickets page (To pay, Lossbacks, Payout ledger) staff can **Mark paid**, **Disqualify** and **＋ Register payout**; admins can also **Fix** (amount, category, source, note) and **Delete**.
Each action is sent to the bot over the same bridge and applied exactly as if it was done in Discord:

| On the site | What the bot does |
|---|---|
| Mark paid | claim: card updated, member told in their chat, ticket renamed `paid-…`; reward: set to Paid; lossback: marked paid |
| Disqualify | claim: card + member told with the reason; reward: Cancelled; lossback: 🚫 and the member can submit again |
| Delete | claim row + rewards entry + the card message are removed; or the lossback list entry |
| Fix | claim / reward / lossback amount text and claim category updated; source (Discord, Kick, X, Other) and note stored |
| Register payout | giveaway/bonus/milestone: claim + card in the claims channel; lossback: entry in the active list (`/lossback`); other: rewards tracker entry |

The site row shows **⏳ SYNCING** until the bot has applied it (seconds). If the bot cannot apply something (for example no lossback list exists yet) the row shows **⚠ BOT: …**.
A record deleted on the site never comes back from a bot update. If the bot is offline, actions wait (up to 7 days) and are applied when it is back.


## Discord tickets on the website (both ways) + forms pre-filled from the site

**Needs the Message Content intent**, otherwise the bot cannot read what people type in the ticket channels:
Developer Portal → your bot → *Message Content Intent* ON, and on Railway set `ENABLE_PRIVILEGED_INTENTS=true`. `/sitelink status` tells you if it is on.

- A ticket opened with the panel buttons in Discord appears on the website's **Tickets** page (marked **DISCORD**), with the member's Stake / Kick / wallet if they are registered.
- What the member and staff write in the channel shows in the site ticket. What staff write on the site is posted in the channel as `**name**: …` (internal notes stay on the site). Nothing is echoed back.
- Claim / close on the site is announced in the channel (the channel itself is kept; use **Close ticket** in Discord to delete it). Closing in Discord closes the site ticket; a new message re-opens it.
- Old ticket channels that existed before this update are picked up on their first new message.
- **＋ Open a Discord ticket for a member** (Tickets page): choose the category and the member (search registered members, or paste a Discord ID). The bot creates the private channel exactly like the panel button, posts your optional first message, and the ticket opens on the site.
- **Forms**: when a member (or staff inside their ticket) opens the claim form or the lossback form, the Stake username and the wallet linked on the website are filled in. The site is asked with a 1.5 s limit, so a slow site only means an empty form. (The forms have no Kick field.)


## Poker tournaments on the website (poker.php)

No-Limit Hold'em tournaments played on the site. The game runs inside the bot (`src/poker/`); the site only shows the table.
Needs the same link as above (SITE_URL + BRIDGE_SECRET).

1. **Railway**: bot service → *Settings → Networking → Generate Domain* (the port is the `PORT` Railway gives the service; the poker server listens on it). Check `https://<that domain>/health` says `ok`.
2. **Website** `config.local.php`:

       'poker_ws_url' => 'wss://<that domain>/poker',

3. **Events admin**: make an event of type *Poker tournament*. The **Poker room** box sets the stack, players per table, blind schedule (antes, minutes per level), late registration level, re-entries, decision time, time bank, offline auto-remove and showdown speed. Approve the players as usual.
4. **Running it**: open the table (*Open the table* in the admin, or the button on the Events page). Approved players press *Take my seat*; staff press *Start* in the staff box. Staff can pause / resume, move the level up or down, remove a player, reload the settings (before the start) and reset.

- Only pages on SITE_URL can connect, with a seat ticket signed by the site (6 hours; reloading the page gets a new one). Guests and members who are not approved can watch, never see hole cards, and guests cannot chat.
- A redeploy pauses the tournament: the hand being played is cancelled (stacks go back to how they were before it) and staff press *Resume*.
- When it ends, the final standings are sent to the site: the event is marked finished and the Events page shows them.
- Optional variable: `POKER_ORIGINS` (comma-separated extra hostnames allowed to connect, e.g. a staging site).
