# Qahtan Plus Telegram Store Bot

A Telegram bot project based on the supplied reference video. It includes a two-language menu, category and product browsing, product stock and prices, wallet balance, pending top-up requests, order history, profile, referral links, API information, support, and supplier requests.

## Run it

1. Install Python 3.10 or newer.
2. Create a bot with `@BotFather` and put its token in a private `bot/.env` file.
3. Install dependencies: `python -m pip install -r requirements.txt`.
4. Copy `.env.example` to `.env`; set `BOT_TOKEN` and your Telegram numeric admin ID.
5. Run `python main.py` from the `bot` directory.

The bot uses long polling, so the process must stay running on an always-on computer or server. The token is read from the environment and must not be committed to source control.

## Temporary Render preview

The repository root contains a Render Blueprint for a free web service. It switches the bot to Telegram webhooks and marks `BOT_TOKEN` as a secret to be supplied in Render during the first Blueprint apply. The normal local mode remains long polling. Free web services can spin down after 15 minutes without inbound traffic and their local SQLite files are lost on restarts or spin-down; use this only to test. Orders, balances, and provider keys may reset. For a continuously running bot, use a paid Render background worker instead.

## Provider API panel

Open `/admin` in the bot and choose **Providers → Add provider**. Enter its name, a public HTTPS endpoint, and API token. The token is encrypted in the local database using a key stored in the private `.provider_key` file. Keep both `store.sqlite3` and `.provider_key` on the same host and out of source control. Then choose **Sync services**.

The connector uses the common SMM-panel form API: `action=services` to import services and `action=add` with `service`, `link`, and `quantity` to place an order. If a service returns a `fields` or `parameters` schema, the bot collects those fields and sends them to the provider too. The service's rate is treated as the price per 1,000 units; the configured markup (20% initially) is added to it. Customer target links are forwarded unchanged to the provider. Other supplier API formats need an adapter for that supplier's documented request and response fields.

## Admin commands

- `/admin` — show the admin command list.
- `/add_product category|name|price|stock|description` — add a product. A category is created automatically if needed.
- `/set_stock product_id quantity` and `/set_price product_id price` — update catalog data.
- `/topup user_id amount` — credit a wallet after checking the payment.
- `/orders` — show pending orders.
- `/order_status order_id approved` — mark a reviewed order complete.
- `/order_status order_id cancelled` — cancel it, refund the wallet, and return the reserved stock.

## Before accepting real payments

New catalog entries are samples. A successful purchase reserves stock and balance and creates a pending order; the admin reviews and fulfills it. Top-ups also remain pending until verified and credited by an admin. Connect a trusted payment gateway and supplier fulfillment API before presenting either flow as automatic. API credentials and live payment handling are intentionally not embedded in this starter project.
