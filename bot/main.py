"""Telegram digital store bot with manual catalog items and provider-backed orders."""

import asyncio
import hashlib
import html
import hmac
import json
import logging
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from aiogram import Bot, Dispatcher, F
from aiogram.client.default import DefaultBotProperties
from aiogram.enums import ParseMode
from aiogram.filters import Command, CommandStart
from aiogram.dispatcher.middlewares.base import BaseMiddleware
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message, Update
from dotenv import load_dotenv
from provider_api import AmbiguousOrderError, decrypt_secret, encrypt_secret, fetch_balance, fetch_services, get_order, is_pandora_api, quote_product, submit_order, validate_api_url


BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")
DB_PATH = Path(os.getenv("STORE_DB", BASE_DIR / "store.sqlite3"))
BOT_TOKEN = os.getenv("BOT_TOKEN", "")
ADMIN_IDS = {int(x) for x in os.getenv("ADMIN_IDS", "").split(",") if x.strip().isdigit()}
SUPPORT_USERNAME = os.getenv("SUPPORT_USERNAME", "")
CHANNEL_URL = os.getenv("CHANNEL_URL", "")
GROUP_URL = os.getenv("GROUP_URL", "")
STORE_TITLE = os.getenv("STORE_TITLE", "Qahtan Plus Store")

logging.basicConfig(level=logging.INFO)
dp = Dispatcher()


class StoreAccessMiddleware(BaseMiddleware):
    async def __call__(self, handler, event, data):
        user = data.get("event_from_user")
        if not user or user.id in ADMIN_IDS:
            return await handler(event, data)
        with db() as con:
            row = con.execute("SELECT banned FROM users WHERE id=?", (user.id,)).fetchone()
            state = con.execute("SELECT value FROM settings WHERE key='bot_active'").fetchone()
        if row and row["banned"]:
            text = "تم تقييد حسابك من استخدام المتجر."
        elif state and state["value"] == "0":
            text = "المتجر متوقف مؤقتًا. حاول لاحقًا."
        else:
            return await handler(event, data)
        if isinstance(event, Update) and event.callback_query:
            await event.callback_query.answer(text, show_alert=True)
        elif isinstance(event, Update) and event.message:
            await event.message.answer(text)
        return None


dp.update.outer_middleware(StoreAccessMiddleware())

TEXT = {
    "ar": {
        "welcome": "👋 أهلًا بك في <b>{store}</b>\n\nاختر من القائمة للمتابعة.",
        "shop": "🛍 المتجر", "wallet": "💰 المحفظة", "orders": "📦 الطلبات", "profile": "👤 الملف الشخصي",
        "refer": "🌟 الإحالات", "api": "🔗 API", "support": "💬 الدعم", "language": "🌐 اللغة",
        "supplier": "🤝 كن مورّدًا", "back": "↩️ رجوع", "home": "🏠 القائمة الرئيسية", "categories": "🛍 اختر القسم:",
        "empty": "لا توجد منتجات في هذا القسم حاليًا.", "product": "<b>{name}</b>\n\n{description}\n\n💵 السعر: <b>${price:.2f}</b>\n📦 المتوفر: <b>{stock}</b>",
        "buy": "🛒 اطلب الآن", "share": "📤 مشاركة", "balance": "رصيدك الحالي: <b>${balance:.2f}</b>",
        "topup": "➕ طلب شحن", "topup_ask": "أرسل مبلغ الشحن بالدولار (مثل 10). سيصل طلبك للمشرف للمراجعة.",
        "topup_sent": "تم تسجيل طلب الشحن وإرساله للمراجعة.", "bad_amount": "أرسل مبلغًا صحيحًا أكبر من صفر.",
        "orders_empty": "ليس لديك طلبات بعد.", "order_line": "#{id} · {name} · ${price:.2f} · {status}",
        "pending": "قيد المراجعة", "processing": "قيد التنفيذ", "approved": "مكتمل", "cancelled": "ملغي", "buy_pending": "سُجّل طلبك #{id} للمراجعة. ستصلك رسالة عند تحديث حالته.",
        "no_stock": "المنتج غير متوفر حاليًا.", "no_balance": "رصيدك غير كافٍ. اشحن المحفظة أولًا.",
        "profile_text": "👤 <b>ملفك الشخصي</b>\nالاسم: {name}\nالمعرّف: <code>{uid}</code>\n💰 الرصيد: <b>${balance:.2f}</b>",
        "ref_text": "شارك رابطك مع أصدقائك:\n<code>{link}</code>\n\nتحصل على رصيد إحالة بنسبة {percent:.1f}% من الطلبات المؤهلة.",
        "api_text": "🔗 واجهة API\nتُفعّل مفاتيح API من لوحة الإدارة بعد ربط المزود. لا ترسل مفاتيحك السرية في المحادثة.",
        "support_text": "💬 للدعم، اكتب رسالتك هنا وسنحوّلها للمشرف.", "support_sent": "وصلت رسالتك للدعم.",
        "supplier_text": "🤝 أرسل تفاصيل خدماتك أو منتجاتك، وسنحوّل طلبك لفريق المتجر.", "supplier_sent": "تم إرسال طلبك للمراجعة.",
        "choose_lang": "اختر اللغة:", "lang_done": "تم تغيير اللغة.", "unknown": "ما فهمت طلبك. استخدم الأزرار في القائمة.",
        "admin_only": "هذا الأمر للمشرفين فقط.", "admin_help": "أوامر الإدارة:\n/add_product قسم|الاسم|السعر|الكمية|الوصف\n/set_stock رقم_المنتج الكمية\n/set_price رقم_المنتج السعر\n/topup user_id المبلغ\n/set_markup نسبة_الربح\n/orders\n/order_status رقم_الطلب approved|cancelled",
        "product_added": "أُضيف المنتج برقم {id}.", "stock_set": "تم تحديث الكمية.", "price_set": "تم تحديث السعر.", "topup_done": "تم شحن الرصيد.", "invalid": "تعذر تنفيذ الأمر. راجع الصيغة في /admin.",
        "order_notice": "طلب جديد #{id} من المستخدم {uid}: {name} (${price:.2f})",
        "topup_notice": "طلب شحن من المستخدم {uid}: ${amount:.2f}", "support_notice": "رسالة دعم من المستخدم {uid}:\n{text}",
        "supplier_notice": "طلب مورّد من المستخدم {uid}:\n{text}", "user_notice": "تم تحديث طلبك #{id}: {status}",
        "admin_panel": "⚙️ <b>لوحة الإدارة</b>\nنسبة الربح الحالية: <b>{markup:.1f}%</b>\nالمزوّدون: <b>{providers}</b>",
        "admin_users": "👤 إدارة مستخدم / رصيد", "admin_broadcast": "📣 رسالة للمستخدمين", "admin_bot_toggle": "⏸ إيقاف البوت", "admin_bot_start": "▶️ تشغيل البوت",
        "admin_payments": "💳 طرق الدفع", "admin_referral": "🔗 نسبة الإحالة", "admin_ui": "🎛️ تخصيص أسماء الأزرار",
        "user_id_ask": "أرسل ID المستخدم لإدارة الرصيد أو الحظر.", "user_not_found": "لم أجد مستخدمًا بهذا المعرّف.",
        "user_action": "اختر الإجراء للمستخدم <code>{uid}</code> · رصيده ${balance:.2f} · حالة الحظر: {banned}.",
        "user_banned": "محظور", "user_active": "نشط", "user_add": "➕ إضافة رصيد", "user_deduct": "➖ خصم رصيد",
        "user_withdraw": "📤 سحب كامل الرصيد", "user_ban": "🚫 حظر", "user_unban": "✅ فك الحظر", "amount_ask": "أرسل المبلغ بالدولار.",
        "user_balance_done": "تم تحديث الرصيد إلى ${balance:.2f}.", "user_ban_done": "تم تحديث حالة الحظر.",
        "broadcast_ask": "أرسل نص الرسالة التي تريد إرسالها لجميع مستخدمي البوت. لن تُرسل قبل تأكيدك.",
        "broadcast_confirm": "هل تريد إرسال هذه الرسالة إلى {count} مستخدم؟", "broadcast_sent": "أُرسلت الرسالة إلى {sent} مستخدم، وتعذر إرسالها إلى {failed}.",
        "bot_state": "حالة البوت: {state}", "bot_on": "يعمل", "bot_off": "متوقف مؤقتًا", "referral_ask": "أرسل نسبة الإحالة من 0 إلى 100.",
        "referral_done": "تم ضبط نسبة الإحالة على {percent:.1f}%.", "payment_empty": "لا توجد طرق دفع مضافة.",
        "payment_add": "➕ إضافة طريقة دفع", "payment_edit": "✏️ تعديل", "payment_delete": "🗑 حذف", "payment_name_ask": "أرسل اسم طريقة الدفع.",
        "payment_details_ask": "أرسل تعليمات الدفع أو رابط الدفع. ستظهر للمستخدم قبل مراجعة الإدارة.", "payment_saved": "تم حفظ طريقة الدفع.",
        "payment_deleted": "تم حذف طريقة الدفع.", "payment_confirm": "هذه تعليمات الدفع فقط. أرسل إثبات الدفع للدعم لإكمال الطلب.",
        "ui_labels_text": "تيليجرام لا يتيح تغيير ألوان أزرار البوت. لتغيير النص أرسل المفتاح|الاسم الجديد. أمثلة المفاتيح: shop، wallet، buy، back، provider:sync، provider:check، provider:balance، provider:delete، admin:users.",
        "ui_label_saved": "تم تحديث نص الزر.",
        "providers": "🔌 المزوّدون", "add_provider": "➕ إضافة مزوّد", "markup": "💹 تعديل الربح", "sync": "🔄 جلب الخدمات",
        "provider_empty": "ما أضفت مزوّدًا بعد.", "provider_name_ask": "أرسل اسم المزوّد.", "provider_url_ask": "أرسل رابط API العام بـ HTTPS. يقبل المسارات ومعاملات الرابط.",
        "provider_token_ask": "أرسل توكن API. سأحذفه من المحادثة بعد استلامه وأحفظه مشفّرًا محليًا.", "provider_added": "تمت إضافة المزوّد. استخدم زر جلب الخدمات لمزامنة الكتالوج.",
        "provider_url_error": "الرابط غير مقبول. استخدم رابط HTTPS عامًا، بدون بيانات دخول داخله.", "provider_syncing": "جارٍ جلب الخدمات من المزوّد…",
        "provider_sync_done": "اكتملت المزامنة: {count} خدمة، منها {new} جديدة أو محدّثة. نسبة الربح {markup:.1f}%.",
        "provider_error": "تعذر الاتصال بالمزوّد: {error}", "markup_ask": "أرسل نسبة الربح المئوية (مثال 20).",
        "markup_done": "تم ضبط نسبة الربح على {markup:.1f}%.", "service_link_ask": "أرسل رابط الهدف كما هو. لا أقيّد نوع الرابط؛ يرسله البوت للمزوّد.",
        "service_quantity_ask": "أرسل الكمية كرقم صحيح بين {min} و{max}.", "service_quantity_bad": "الكمية خارج الحد المسموح ({min}–{max}). أرسل كمية صحيحة.",
        "service_field_ask": "أرسل قيمة الحقل من المزوّد: <b>{label}</b>",
        "provider_checkout": "🛒 <b>تأكيد الطلب</b>\n\n{product}\nالكمية: <b>{quantity}</b>\nسعر الوحدة: <b>${unit_price:.4f}</b>\nالإجمالي: <b>${total:.2f}</b>\nرصيد المحفظة: <b>${balance:.2f}</b>\n\nاختر طريقة المتابعة.",
        "provider_wallet_pay": "💰 الدفع من المحفظة",
        "provider_topup": "➕ شحن المحفظة",
        "provider_cancel": "✖️ إلغاء الطلب",
        "provider_checkout_stale": "انتهت جلسة الطلب. اختر المنتج من جديد.",
        "provider_checkout_cancelled": "أُلغي الطلب ولم يُخصم رصيدك.",
        "provider_checkout_wait": "استخدم أزرار تأكيد الطلب أو إلغائه.",
        "service_order_ok": "تم قبول طلبك لدى المزوّد. رقم طلبك #{id}، رقم المزوّد: <code>{remote_id}</code>.",
        "service_order_fail": "لم يقبل المزوّد الطلب، ولم يُخصم رصيدك. السبب: {error}",
    },
    "en": {
        "welcome": "👋 Welcome to <b>{store}</b>\n\nChoose an option to continue.",
        "shop": "🛍 Shop", "wallet": "💰 Wallet", "orders": "📦 Orders", "profile": "👤 Profile",
        "refer": "🌟 Refer & earn", "api": "🔗 API", "support": "💬 Support", "language": "🌐 Language",
        "supplier": "🤝 Become a supplier", "back": "↩️ Back", "home": "🏠 Main menu", "categories": "🛍 Choose a category:",
        "empty": "There are no products in this category yet.", "product": "<b>{name}</b>\n\n{description}\n\n💵 Price: <b>${price:.2f}</b>\n📦 In stock: <b>{stock}</b>",
        "buy": "🛒 Order now", "share": "📤 Share", "balance": "Current balance: <b>${balance:.2f}</b>",
        "topup": "➕ Request top up", "topup_ask": "Send the top-up amount in USD (e.g. 10). An admin will review it.",
        "topup_sent": "Your top-up request was sent for review.", "bad_amount": "Enter a valid amount greater than zero.",
        "orders_empty": "You have no orders yet.", "order_line": "#{id} · {name} · ${price:.2f} · {status}",
        "pending": "Pending review", "processing": "Processing", "approved": "Complete", "cancelled": "Cancelled", "buy_pending": "Order #{id} was submitted for review. We will message you when it is updated.",
        "no_stock": "This product is currently out of stock.", "no_balance": "Insufficient balance. Top up your wallet first.",
        "profile_text": "👤 <b>Your profile</b>\nName: {name}\nID: <code>{uid}</code>\n💰 Balance: <b>${balance:.2f}</b>",
        "ref_text": "Share your link with friends:\n<code>{link}</code>\n\nEarn {percent:.1f}% referral credit on eligible orders.",
        "api_text": "🔗 API access\nAPI keys can be enabled by the admin after a provider is connected. Never send secret keys in chat.",
        "support_text": "💬 Send your support message here and we will forward it to the admin.", "support_sent": "Your message was sent to support.",
        "supplier_text": "🤝 Send details about your products or services and we will forward your supplier request.", "supplier_sent": "Your request was sent for review.",
        "choose_lang": "Choose a language:", "lang_done": "Language updated.", "unknown": "I didn't understand. Please use the menu buttons.",
        "admin_only": "This command is for admins only.", "admin_help": "Admin commands:\n/add_product category|name|price|stock|description\n/set_stock product_id quantity\n/set_price product_id price\n/topup user_id amount\n/set_markup markup_percent\n/orders\n/order_status order_id approved|cancelled",
        "product_added": "Product added with ID {id}.", "stock_set": "Stock updated.", "price_set": "Price updated.", "topup_done": "Balance topped up.", "invalid": "Command failed. Check the format with /admin.",
        "order_notice": "New order #{id} from user {uid}: {name} (${price:.2f})",
        "topup_notice": "Top-up request from user {uid}: ${amount:.2f}", "support_notice": "Support message from user {uid}:\n{text}",
        "supplier_notice": "Supplier request from user {uid}:\n{text}", "user_notice": "Your order #{id} was updated: {status}",
        "admin_panel": "⚙️ <b>Admin panel</b>\nCurrent markup: <b>{markup:.1f}%</b>\nProviders: <b>{providers}</b>",
        "admin_users": "👤 Manage user / balance", "admin_broadcast": "📣 Broadcast", "admin_bot_toggle": "⏸ Stop bot", "admin_bot_start": "▶️ Start bot",
        "admin_payments": "💳 Payment methods", "admin_referral": "🔗 Referral rate", "admin_ui": "🎛️ Customize button labels",
        "user_id_ask": "Send the Telegram user ID to manage.", "user_not_found": "No user was found with that ID.",
        "user_action": "Choose an action for <code>{uid}</code> · balance ${balance:.2f} · ban status: {banned}.",
        "user_banned": "banned", "user_active": "active", "user_add": "➕ Add balance", "user_deduct": "➖ Deduct balance",
        "user_withdraw": "📤 Withdraw full balance", "user_ban": "🚫 Ban", "user_unban": "✅ Unban", "amount_ask": "Send the amount in USD.",
        "user_balance_done": "Balance updated to ${balance:.2f}.", "user_ban_done": "Ban status updated.",
        "broadcast_ask": "Send the message to broadcast to all bot users. It will not be sent until you confirm.",
        "broadcast_confirm": "Send this message to {count} users?", "broadcast_sent": "Sent to {sent} users; failed for {failed}.",
        "bot_state": "Bot status: {state}", "bot_on": "running", "bot_off": "paused", "referral_ask": "Send the referral rate from 0 to 100.",
        "referral_done": "Referral rate set to {percent:.1f}%.", "payment_empty": "No payment methods have been added.",
        "payment_add": "➕ Add payment method", "payment_edit": "✏️ Edit", "payment_delete": "🗑 Delete", "payment_name_ask": "Send the payment method name.",
        "payment_details_ask": "Send payment instructions or a payment URL. Payments will be manually reviewed.", "payment_saved": "Payment method saved.",
        "payment_deleted": "Payment method deleted.", "payment_confirm": "These are payment instructions only. Send proof of payment to support to complete the order.",
        "ui_labels_text": "Telegram does not let bots change button colors. Send button-key|new label. Examples: shop, wallet, buy, back, provider:sync, provider:check, provider:balance, provider:delete, admin:users.",
        "ui_label_saved": "Button label updated.",
        "providers": "🔌 Providers", "add_provider": "➕ Add provider", "markup": "💹 Set markup", "sync": "🔄 Sync services",
        "provider_empty": "No providers added yet.", "provider_name_ask": "Send the provider name.", "provider_url_ask": "Send a public HTTPS API URL. Paths and query parameters are supported.",
        "provider_token_ask": "Send the provider API token. I will delete this message after receiving it and store it encrypted locally.", "provider_added": "Provider added. Use the sync button to import its catalog.",
        "provider_url_error": "URL rejected. Use a public HTTPS URL without embedded credentials.", "provider_syncing": "Fetching services from the provider…",
        "provider_sync_done": "Sync complete: {count} services, {new} new or updated. Markup {markup:.1f}%.",
        "provider_error": "Could not contact provider: {error}", "markup_ask": "Send markup percentage (for example, 20).",
        "markup_done": "Markup set to {markup:.1f}%.", "service_link_ask": "Send the target link as provided. I do not restrict its format; it is sent to the provider.",
        "service_quantity_ask": "Send an integer quantity between {min} and {max}.", "service_quantity_bad": "Quantity is outside the allowed range ({min}–{max}). Send a valid quantity.",
        "service_field_ask": "Enter the provider field: <b>{label}</b>",
        "provider_checkout": "🛒 <b>Confirm order</b>\n\n{product}\nQuantity: <b>{quantity}</b>\nUnit price: <b>${unit_price:.4f}</b>\nTotal: <b>${total:.2f}</b>\nWallet balance: <b>${balance:.2f}</b>\n\nChoose how to continue.",
        "provider_wallet_pay": "💰 Pay from wallet",
        "provider_topup": "➕ Top up wallet",
        "provider_cancel": "✖️ Cancel order",
        "provider_checkout_stale": "This order session expired. Select the product again.",
        "provider_checkout_cancelled": "Order cancelled. No balance was charged.",
        "provider_checkout_wait": "Use the confirm or cancel buttons to continue.",
        "service_order_ok": "The provider accepted your order. Order #{id}; provider order ID: <code>{remote_id}</code>.",
        "service_order_fail": "The provider did not accept the order. Your balance was not charged. Reason: {error}",
    },
}


def db():
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    return con


def init_db():
    with db() as con:
        con.executescript("""
            CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, lang TEXT NOT NULL DEFAULT 'ar', balance REAL NOT NULL DEFAULT 0, referrer INTEGER, awaiting TEXT, awaiting_product_id INTEGER, awaiting_link TEXT, awaiting_data TEXT, created_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, emoji TEXT NOT NULL DEFAULT '✨');
            CREATE TABLE IF NOT EXISTS providers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, api_url TEXT NOT NULL, encrypted_token TEXT NOT NULL, created_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY AUTOINCREMENT, category_id INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', price REAL NOT NULL, stock INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, provider_id INTEGER, remote_service_id TEXT, provider_rate REAL, min_quantity INTEGER, max_quantity INTEGER, provider_sort INTEGER, provider_service_json TEXT, FOREIGN KEY(category_id) REFERENCES categories(id), FOREIGN KEY(provider_id) REFERENCES providers(id));
            CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, product_id INTEGER NOT NULL, price REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending', quantity INTEGER NOT NULL DEFAULT 1, target_link TEXT, provider_order_id TEXT, created_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, amount REAL, body TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL);
        """)
        user_cols = {r["name"] for r in con.execute("PRAGMA table_info(users)")}
        if "awaiting" not in user_cols:
            con.execute("ALTER TABLE users ADD COLUMN awaiting TEXT")
        for col, typ in (("awaiting_product_id", "INTEGER"), ("awaiting_link", "TEXT"), ("awaiting_data", "TEXT")):
            if col not in user_cols: con.execute(f"ALTER TABLE users ADD COLUMN {col} {typ}")
        if "banned" not in user_cols: con.execute("ALTER TABLE users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0")
        product_cols = {r["name"] for r in con.execute("PRAGMA table_info(products)")}
        for col, typ in (("provider_id", "INTEGER"), ("remote_service_id", "TEXT"), ("provider_rate", "REAL"), ("min_quantity", "INTEGER"), ("max_quantity", "INTEGER"), ("provider_sort", "INTEGER"), ("provider_service_json", "TEXT")):
            if col not in product_cols: con.execute(f"ALTER TABLE products ADD COLUMN {col} {typ}")
        con.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_products_provider_service ON products(provider_id,remote_service_id)")
        order_cols = {r["name"] for r in con.execute("PRAGMA table_info(orders)")}
        for col, typ in (("quantity", "INTEGER NOT NULL DEFAULT 1"), ("target_link", "TEXT"), ("provider_order_id", "TEXT"), ("referral_paid", "INTEGER NOT NULL DEFAULT 0")):
            if col not in order_cols: con.execute(f"ALTER TABLE orders ADD COLUMN {col} {typ}")
        con.execute("INSERT OR IGNORE INTO settings(key,value) VALUES('markup_percent','20')")
        con.execute("INSERT OR IGNORE INTO settings(key,value) VALUES('referral_percent','2')")
        con.execute("INSERT OR IGNORE INTO settings(key,value) VALUES('bot_active','1')")
        con.execute("CREATE TABLE IF NOT EXISTS payment_methods (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, details TEXT NOT NULL)")
        if not con.execute("SELECT 1 FROM categories LIMIT 1").fetchone():
            categories = [("ChatGPT", "🤖"), ("Design & video", "🎨"), ("Productivity", "⚡"), ("Education", "🎓"), ("Email & tools", "✉️")]
            con.executemany("INSERT INTO categories(name,emoji) VALUES(?,?)", categories)
            cats = {r["name"]: r["id"] for r in con.execute("SELECT id,name FROM categories")}
            sample = [
                (cats["ChatGPT"], "ChatGPT Plus · 1 month", "Digital subscription. Delivery is confirmed by the store admin.", 17.99, 8),
                (cats["ChatGPT"], "ChatGPT Go · 1 month", "Digital subscription. Delivery is confirmed by the store admin.", 5.00, 12),
                (cats["ChatGPT"], "Codex verification service", "Digital service. Availability is confirmed before fulfillment.", 0.60, 15),
                (cats["Design & video"], "Canva Pro · 1 month", "Digital subscription. Delivery is confirmed by the store admin.", 4.50, 6),
                (cats["Design & video"], "CapCut Pro · 1 month", "Digital subscription. Delivery is confirmed by the store admin.", 3.50, 5),
                (cats["Productivity"], "Office 365 Family · 1 year", "Digital subscription. Delivery is confirmed by the store admin.", 12.00, 4),
                (cats["Education"], "Learning tools bundle", "Digital service. Availability is confirmed before fulfillment.", 7.00, 3),
                (cats["Email & tools"], "Email setup service", "Digital service. Details are confirmed before fulfillment.", 2.00, 10),
            ]
            con.executemany("INSERT INTO products(category_id,name,description,price,stock) VALUES(?,?,?,?,?)", sample)


def get_user(uid: int):
    with db() as con:
        return con.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()


def ensure_user(user, referrer=None):
    with db() as con:
        row = con.execute("SELECT * FROM users WHERE id=?", (user.id,)).fetchone()
        if row:
            con.execute("UPDATE users SET name=? WHERE id=?", (user.full_name, user.id))
        else:
            ref = referrer if referrer and referrer != user.id and con.execute("SELECT 1 FROM users WHERE id=?", (referrer,)).fetchone() else None
            con.execute("INSERT INTO users(id,name,referrer,created_at) VALUES(?,?,?,?)", (user.id, user.full_name, ref, datetime.now(timezone.utc).isoformat()))
        return con.execute("SELECT * FROM users WHERE id=?", (user.id,)).fetchone()


def pay_referral_commission(con, order_id):
    order = con.execute("SELECT o.*,u.referrer FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?", (order_id,)).fetchone()
    if not order or order["referral_paid"]:
        return
    percent = con.execute("SELECT value FROM settings WHERE key='referral_percent'").fetchone()
    amount = round(order["price"] * (float(percent["value"]) if percent else 0) / 100, 2)
    if order["referrer"] and amount > 0:
        con.execute("UPDATE users SET balance=balance+? WHERE id=?", (amount, order["referrer"]))
    con.execute("UPDATE orders SET referral_paid=1 WHERE id=?", (order_id,))


def tr(uid, key, **values):
    user = get_user(uid)
    lang = user["lang"] if user else "ar"
    text = TEXT.get(lang, TEXT["ar"])[key]
    if key in {"shop", "wallet", "orders", "profile", "refer", "api", "support", "language", "supplier"}:
        with db() as con:
            custom = con.execute("SELECT value FROM settings WHERE key=?", (f"button_label:{key}",)).fetchone()
        if custom and custom["value"]: text = custom["value"]
    return text.format(**values)


def btn(text, data=None, url=None):
    if data:
        parts = data.split(":")
        if parts[:2] in (["admin", "user"], ["admin", "payment"], ["admin", "broadcast"]): key = ":".join(parts[:3])
        elif parts[0] == "provider": key = ":".join(parts[:2])
        elif parts[0] == "admin": key = data
        else: key = parts[0]
        with db() as con: override = con.execute("SELECT value FROM settings WHERE key=?", (f"button_label:{key}",)).fetchone()
        if override and override["value"]: text = override["value"]
    return InlineKeyboardButton(text=text, callback_data=data, url=url)


def menu_keyboard(uid):
    rows = [
        [btn(tr(uid, "shop"), "shop"), btn(tr(uid, "wallet"), "wallet")],
        [btn(tr(uid, "orders"), "orders"), btn(tr(uid, "profile"), "profile")],
        [btn(tr(uid, "refer"), "refer"), btn(tr(uid, "api"), "api")],
        [btn(tr(uid, "support"), "support"), btn(tr(uid, "language"), "language")],
        [btn(tr(uid, "supplier"), "supplier")],
    ]
    if uid in ADMIN_IDS: rows.append([btn("⚙️ لوحة الإدارة", "admin:home")])
    links = []
    if CHANNEL_URL: links.append(btn("📣 Channel", url=CHANNEL_URL))
    if GROUP_URL: links.append(btn("👥 Group", url=GROUP_URL))
    if links: rows.append(links)
    return InlineKeyboardMarkup(inline_keyboard=rows)


def home_markup(uid):
    rows = [[btn(tr(uid, "home"), "home")]]
    return InlineKeyboardMarkup(inline_keyboard=rows)


def category_icon(name, fallback="✨"):
    """Pick a familiar icon for provider categories while preserving provider names."""
    label = name.casefold()
    icons = (
        (("adobe",), "🅰️"), (("airtable",), "🗃️"), (("arize",), "🔺"),
        (("autodesk",), "📐"), (("bolt",), "⚡"), (("canva",), "🎨"),
        (("capcut",), "🎬"), (("chatgpt", "openai"), "🤖"), (("codex",), "💻"),
        (("edu", "education"), "🎓"), (("elevenlabs",), "🔊"), (("email",), "✉️"),
        (("figma",), "🎨"), (("gemini",), "♊"), (("grok",), "🧠"),
        (("heygen",), "🎥"), (("jetbrains",), "🧰"), (("kimi", "deepseek"), "🌐"),
        (("kling",), "🎞️"), (("linear",), "📈"), (("lovable",), "💜"),
        (("office", "microsoft"), "🟦"), (("muse",), "🪄"), (("notion",), "📓"),
        (("design", "video", "image"), "🎨"), (("productivity", "tools"), "⚡"),
    )
    for keywords, icon in icons:
        if any(word in label for word in keywords):
            return icon
    return fallback if fallback and fallback != "🔹" else "✨"


def category_markup(uid):
    query = """SELECT c.*,
        (SELECT MIN(p.provider_id) FROM products p WHERE p.category_id=c.id AND p.active=1 AND p.provider_id IS NOT NULL) AS first_provider,
        (SELECT MIN(p.provider_sort) FROM products p WHERE p.category_id=c.id AND p.active=1 AND p.provider_id=(
            SELECT MIN(p2.provider_id) FROM products p2 WHERE p2.category_id=c.id AND p2.active=1 AND p2.provider_id IS NOT NULL
        )) AS provider_order
        FROM categories c
        WHERE EXISTS (SELECT 1 FROM products p WHERE p.category_id=c.id AND p.active=1)
        ORDER BY first_provider IS NULL, first_provider, provider_order, c.id"""
    with db() as con: categories = con.execute(query).fetchall()
    rows = []
    for index in range(0, len(categories), 2):
        pair = categories[index:index + 2]
        row = []
        for c in pair:
            name = c["name"].strip()
            if len(name) > 56:
                name = name[:55].rstrip() + "…"
            label = f"{category_icon(c['name'], c['emoji'])} {name}"
            row.append(btn(label, f"cat:{c['id']}"))
        rows.append(row)
    rows.append([btn(tr(uid, "back"), "home")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def markup_percent():
    with db() as con:
        row = con.execute("SELECT value FROM settings WHERE key='markup_percent'").fetchone()
        return float(row["value"]) if row else 20.0


def admin_markup():
    with db() as con:
        count = con.execute("SELECT COUNT(*) AS n FROM providers").fetchone()["n"]
        active = con.execute("SELECT value FROM settings WHERE key='bot_active'").fetchone()
    bot_active = not active or active["value"] != "0"
    return InlineKeyboardMarkup(inline_keyboard=[
        [btn("🔌 المزوّدون", "admin:providers")],
        [btn("💹 ضبط نسبة الربح", "admin:markup")],
        [btn(tr(ADMIN_IDS and next(iter(ADMIN_IDS)) or 0, "admin_users"), "admin:users")],
        [btn(tr(ADMIN_IDS and next(iter(ADMIN_IDS)) or 0, "admin_broadcast"), "admin:broadcast")],
        [btn(tr(ADMIN_IDS and next(iter(ADMIN_IDS)) or 0, "admin_payments"), "admin:payments")],
        [btn(tr(ADMIN_IDS and next(iter(ADMIN_IDS)) or 0, "admin_referral"), "admin:referral")],
        [btn(tr(ADMIN_IDS and next(iter(ADMIN_IDS)) or 0, "admin_ui"), "admin:ui")],
        [btn(tr(ADMIN_IDS and next(iter(ADMIN_IDS)) or 0, "admin_bot_toggle" if bot_active else "admin_bot_start"), "admin:toggle_bot")],
        [btn("↩️ القائمة الرئيسية", "home")],
    ])


def provider_list_markup(uid):
    with db() as con: providers = con.execute("SELECT * FROM providers ORDER BY id").fetchall()
    rows = [[btn(f"{p['name']} · #{p['id']}", f"provider:{p['id']}")] for p in providers]
    rows.append([btn(tr(uid, "add_provider"), "provider:add")])
    rows.append([btn(tr(uid, "back"), "admin:home")])
    return InlineKeyboardMarkup(inline_keyboard=rows), providers


def provider_detail_markup(uid, pid):
    return InlineKeyboardMarkup(inline_keyboard=[
        [btn(tr(uid, "sync"), f"provider:sync:{pid}")],
        [btn("🔎 فحص الاتصال", f"provider:check:{pid}"), btn("💰 رصيد المزوّد", f"provider:balance:{pid}")],
        [btn("🗑 حذف المزوّد", f"provider:delete:{pid}")],
        [btn(tr(uid, "back"), "admin:providers")],
    ])


def products_markup(uid, cid):
    with db() as con: products = con.execute("SELECT * FROM products WHERE category_id=? AND active=1 ORDER BY COALESCE(provider_sort,id),id", (cid,)).fetchall()
    rows = []
    for p in products:
        if p["provider_id"]:
            try: service = json.loads(p["provider_service_json"] or "{}")
            except (TypeError, json.JSONDecodeError): service = {}
            unit = provider_rate_unit(service)
            price_label = f"${p['price']:.2f}" if unit == 1 else f"${p['price']:.4f}/1k"
            stock = service.get("stock", service.get("available"))
            stock_label = str(stock) if stock is not None else "∞"
            icon = category_icon(p["name"])
        else:
            price_label = f"${p['price']:.2f}"
            stock_label = str(p["stock"])
            icon = "🛒"
        rows.append([btn(f"{icon} {p['name']} · {price_label} · 📦 {stock_label}", f"product:{p['id']}")])
    rows.append([btn(tr(uid, "back"), "shop")])
    return InlineKeyboardMarkup(inline_keyboard=rows), products


async def send_home(message: Message, user, referrer=None):
    row = ensure_user(user, referrer)
    if not row["lang"]:
        with db() as con: con.execute("UPDATE users SET lang='ar' WHERE id=?", (user.id,))
    links = []
    if SUPPORT_USERNAME: links.append(f"💬 Support: @{html.escape(SUPPORT_USERNAME.lstrip('@'))}")
    intro = tr(user.id, "welcome", store=html.escape(STORE_TITLE))
    if links: intro += "\n\n" + "\n".join(links)
    await message.answer(intro, reply_markup=menu_keyboard(user.id))


@dp.message(CommandStart())
async def start(message: Message):
    referrer = None
    parts = (message.text or "").split(maxsplit=1)
    if len(parts) > 1 and parts[1].startswith("ref_"):
        try: referrer = int(parts[1][4:])
        except ValueError: pass
    await send_home(message, message.from_user, referrer)


@dp.message(Command("admin"))
async def admin_help(message: Message):
    if message.from_user.id not in ADMIN_IDS:
        await message.answer(tr(message.from_user.id, "admin_only")); return
    await message.answer(tr(message.from_user.id, "admin_panel", markup=markup_percent(), providers=provider_count()), reply_markup=admin_markup())


def provider_count():
    with db() as con: return con.execute("SELECT COUNT(*) AS n FROM providers").fetchone()["n"]


def provider_custom_fields(product):
    try: service = json.loads(product["provider_service_json"] or "{}")
    except (TypeError, json.JSONDecodeError): return []
    raw = next((service[key] for key in ("order_fields", "input_fields", "custom_fields", "fields", "parameters") if key in service), None)
    if raw is None: return []
    if isinstance(raw, dict):
        raw = [{"name": key, **(value if isinstance(value, dict) else {"label": value})} for key, value in raw.items()]
    if isinstance(raw, str): raw = [part.strip() for part in raw.split(",") if part.strip()]
    if not isinstance(raw, list): return []
    fields = []
    for item in raw[:32]:
        if isinstance(item, str):
            key, label, kind, options = item.strip(), item.strip(), "text", []
        elif isinstance(item, dict):
            key = str(item.get("key") or item.get("name") or item.get("id") or "").strip()
            label = str(item.get("label") or item.get("title") or key).strip()
            kind = str(item.get("type") or item.get("input_type") or "text").strip().lower()
            options = item.get("options") or item.get("choices") or []
        else: continue
        if key and key.lower() not in {"key", "action", "service"}:
            if not isinstance(options, list): options = []
            fields.append({"key": key, "label": label[:80], "type": kind[:32], "options": [str(x)[:80] for x in options[:20]]})
    return fields


def provider_rate_unit(service):
    value = service.get("rate_per") or service.get("billing_unit")
    if value not in (None, ""):
        try: return max(1, int(value))
        except (TypeError, ValueError): pass
    # Stock based digital goods are priced per item; standard panel services are per 1,000.
    return 1 if "stock" in service or "available" in service else 1000


def provider_order_fields(product):
    """Use the provider's declared form order; fall back to the common panel contract."""
    try: service = json.loads(product["provider_service_json"] or "{}")
    except (TypeError, json.JSONDecodeError): service = {}
    if service.get("api_provider") == "pandora":
        quantity = {"key": "quantity", "label": f"Quantity ({product['min_quantity'] or 1}–{product['max_quantity'] or 10000})", "type": "number", "options": []}
        fields = [quantity]
        if service.get("delivery_type") == "activation":
            instructions = service.get("activation_instructions") or "أدخل هدفًا واحدًا لكل وحدة، كل هدف في سطر مستقل."
            fields.append({"key": "activation_targets", "label": "Activation targets · " + str(instructions)[:180], "type": "targets", "options": []})
        return fields
    schema_present = any(key in service for key in ("order_fields", "input_fields", "custom_fields", "fields", "parameters"))
    fields = provider_custom_fields(product)
    if schema_present:
        return fields
    min_q, max_q = product["min_quantity"], product["max_quantity"]
    quantity_label = "Quantity"
    if min_q is not None and max_q is not None:
        quantity_label = f"Quantity ({min_q}–{max_q})"
    elif min_q is not None:
        quantity_label = f"Quantity (min {min_q})"
    elif max_q is not None:
        quantity_label = f"Quantity (max {max_q})"
    quantity_field = {"key": "quantity", "label": quantity_label, "type": "number", "options": []}
    if "stock" in service or "available" in service:
        return [quantity_field]
    return [{"key": "link", "label": "Target link", "type": "url", "options": []}, quantity_field]


def provider_field_prompt(uid, field):
    label = field["label"]
    if field.get("options"):
        label += " · " + " / ".join(field["options"])
    return tr(uid, "service_field_ask", label=html.escape(label))


def provider_quantity_and_cost(product, order_fields):
    try: service = json.loads(product["provider_service_json"] or "{}")
    except (TypeError, json.JSONDecodeError): service = {}
    quantity_key = next((key for key in order_fields if str(key).casefold() in {"quantity", "amount", "count", "units"}), None)
    try: quantity = max(1, int(order_fields[quantity_key])) if quantity_key else 1
    except (TypeError, ValueError): quantity = 1
    unit = provider_rate_unit(service)
    cost = round(product["price"] * quantity / unit, 2) if quantity_key else round(product["price"], 2)
    return quantity, max(cost, 0.01)


async def show_provider_checkout(message: Message, user, product, order_fields):
    quantity, cost = provider_quantity_and_cost(product, order_fields)
    quote = None
    try: service = json.loads(product["provider_service_json"] or "{}")
    except (TypeError, json.JSONDecodeError): service = {}
    if service.get("api_provider") == "pandora":
        with db() as con: provider = con.execute("SELECT * FROM providers WHERE id=?", (product["provider_id"],)).fetchone()
        remote_id = product["remote_service_id"].split("::", 1)
        try:
            quote = await asyncio.to_thread(quote_product, provider["api_url"], decrypt_secret(provider["encrypted_token"],), remote_id[0], quantity, remote_id[1] if len(remote_id) > 1 else None)
        except Exception as exc:
            with db() as con: con.execute("UPDATE users SET awaiting=NULL,awaiting_product_id=NULL,awaiting_data=NULL WHERE id=?", (user["id"],))
            await message.answer(f"تعذر تحديث سعر/مخزون المنتج من المزود: {html.escape(str(exc)[:220])}")
            return
        if not quote.get("can_purchase"):
            with db() as con: con.execute("UPDATE users SET awaiting=NULL,awaiting_product_id=NULL,awaiting_data=NULL WHERE id=?", (user["id"],))
            await message.answer("المزود لا يتيح الكمية المطلوبة حاليًا. حدّث قائمة الخدمات وحاول مجددًا.")
            return
        quote_total = float(quote["total_amount"])
        cost = round(quote_total * (1 + markup_percent() / 100), 2)
        rate_unit = 1
        unit_price = float(quote["unit_price"]) * (1 + markup_percent() / 100)
    else:
        rate_unit = provider_rate_unit(service)
        has_quantity = any(str(key).casefold() in {"quantity", "amount", "count", "units"} for key in order_fields)
        unit_price = product["price"] / rate_unit if has_quantity else product["price"]
    with db() as con:
        con.execute("UPDATE users SET awaiting='provider_checkout',awaiting_product_id=?,awaiting_link=NULL,awaiting_data=? WHERE id=?",
                    (product["id"], json.dumps({"values": order_fields, "quote": quote}, ensure_ascii=False), user["id"]))
    user = get_user(user["id"])
    kb = InlineKeyboardMarkup(inline_keyboard=[
        [btn(tr(user["id"], "provider_wallet_pay"), "providerpay:wallet")],
        [btn(tr(user["id"], "provider_topup"), "topup")],
        [btn(tr(user["id"], "provider_cancel"), "providerpay:cancel")],
    ])
    await message.answer(tr(user["id"], "provider_checkout", product=html.escape(product["name"]), quantity=quantity,
                           unit_price=unit_price, total=cost, balance=user["balance"]), reply_markup=kb)


@dp.callback_query(F.data.startswith("providerpay:"))
async def provider_payment(callback: CallbackQuery, bot: Bot):
    uid = callback.from_user.id
    choice = callback.data.split(":", 1)[1]
    user = get_user(uid)
    if not user or user["awaiting"] != "provider_checkout" or not user["awaiting_product_id"]:
        await callback.answer(tr(uid, "provider_checkout_stale"), show_alert=True); return
    if choice == "cancel":
        with db() as con:
            con.execute("UPDATE users SET awaiting=NULL,awaiting_product_id=NULL,awaiting_data=NULL WHERE id=?", (uid,))
        await callback.message.edit_text(tr(uid, "provider_checkout_cancelled"), reply_markup=home_markup(uid))
        await callback.answer(); return
    if choice != "wallet":
        await callback.answer(tr(uid, "invalid"), show_alert=True); return
    with db() as con:
        product = con.execute("SELECT * FROM products WHERE id=? AND active=1", (user["awaiting_product_id"],)).fetchone()
    quote = None
    state = {}
    try:
        state = json.loads(user["awaiting_data"] or "{}")
        values = state.get("values", {})
        quote = state.get("quote")
    except (json.JSONDecodeError, AttributeError): values = {}
    if not product:
        await callback.answer(tr(uid, "provider_checkout_stale"), show_alert=True); return
    _, cost = provider_quantity_and_cost(product, values)
    try: service = json.loads(product["provider_service_json"] or "{}")
    except (TypeError, json.JSONDecodeError): service = {}
    if service.get("api_provider") == "pandora":
        if not quote:
            await callback.answer(tr(uid, "provider_checkout_stale"), show_alert=True); return
        cost = round(float(quote["total_amount"]) * (1 + markup_percent() / 100), 2)
    if user["balance"] < cost:
        await callback.answer(tr(uid, "no_balance"), show_alert=True); return
    await callback.answer()
    await callback.message.edit_text("⏳ " + tr(uid, "provider_syncing"))
    await submit_provider_order(callback.message, bot, user, product, values, quote=quote)


def admin_callback(callback):
    return callback.from_user.id in ADMIN_IDS


@dp.callback_query(F.data == "admin:home")
async def admin_home(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    await callback.message.edit_text(tr(callback.from_user.id, "admin_panel", markup=markup_percent(), providers=provider_count()), reply_markup=admin_markup())
    await callback.answer()


@dp.callback_query(F.data == "admin:users")
async def admin_users(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    with db() as con: con.execute("UPDATE users SET awaiting='admin_user_id',awaiting_data=NULL WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "user_id_ask")); await callback.answer()


@dp.callback_query(F.data.startswith("admin:user:"))
async def admin_user_action(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    parts = callback.data.split(":")
    if len(parts) != 4:
        await callback.answer(tr(callback.from_user.id, "invalid"), show_alert=True); return
    action, target = parts[2], int(parts[3])
    with db() as con: user = con.execute("SELECT * FROM users WHERE id=?", (target,)).fetchone()
    if not user:
        await callback.answer(tr(callback.from_user.id, "user_not_found"), show_alert=True); return
    if action in ("add", "deduct"):
        with db() as con:
            con.execute("UPDATE users SET awaiting='admin_user_amount',awaiting_data=? WHERE id=?", (json.dumps({"target": target, "action": action}), callback.from_user.id))
        await callback.message.answer(tr(callback.from_user.id, "amount_ask")); await callback.answer(); return
    if action in ("ban", "unban"):
        with db() as con: con.execute("UPDATE users SET banned=? WHERE id=?", (1 if action == "ban" else 0, target))
        await callback.answer(tr(callback.from_user.id, "user_ban_done"), show_alert=True)
    elif action == "withdraw":
        with db() as con: con.execute("UPDATE users SET balance=0 WHERE id=?", (target,))
        await callback.answer(tr(callback.from_user.id, "user_balance_done", balance=0), show_alert=True)
    else:
        await callback.answer(tr(callback.from_user.id, "invalid"), show_alert=True); return
    with db() as con: user = con.execute("SELECT * FROM users WHERE id=?", (target,)).fetchone()
    await callback.message.edit_text(tr(callback.from_user.id, "user_action", uid=target, balance=user["balance"],
        banned=tr(callback.from_user.id, "user_banned" if user["banned"] else "user_active")), reply_markup=user_actions_markup(callback.from_user.id, user))


def user_actions_markup(admin_id, user):
    uid = user["id"]
    ban_button = ("user_unban", "unban") if user["banned"] else ("user_ban", "ban")
    return InlineKeyboardMarkup(inline_keyboard=[
        [btn(tr(admin_id, "user_add"), f"admin:user:add:{uid}"), btn(tr(admin_id, "user_deduct"), f"admin:user:deduct:{uid}")],
        [btn(tr(admin_id, "user_withdraw"), f"admin:user:withdraw:{uid}")],
        [btn(tr(admin_id, ban_button[0]), f"admin:user:{ban_button[1]}:{uid}")],
        [btn(tr(admin_id, "back"), "admin:home")],
    ])


@dp.callback_query(F.data == "admin:toggle_bot")
async def admin_toggle_bot(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    with db() as con:
        row = con.execute("SELECT value FROM settings WHERE key='bot_active'").fetchone()
        active = "0" if not row or row["value"] != "0" else "1"
        con.execute("INSERT INTO settings(key,value) VALUES('bot_active',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (active,))
    await callback.message.edit_text(tr(callback.from_user.id, "admin_panel", markup=markup_percent(), providers=provider_count()), reply_markup=admin_markup())
    await callback.answer()


@dp.callback_query(F.data == "admin:referral")
async def admin_referral(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    with db() as con: con.execute("UPDATE users SET awaiting='admin_referral' WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "referral_ask")); await callback.answer()


@dp.callback_query(F.data == "admin:broadcast")
async def admin_broadcast_start(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    with db() as con: con.execute("UPDATE users SET awaiting='admin_broadcast' WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "broadcast_ask")); await callback.answer()


@dp.callback_query(F.data.startswith("admin:broadcast:"))
async def admin_broadcast_action(callback: CallbackQuery, bot: Bot):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    mode = callback.data.rsplit(":", 1)[1]
    if mode == "cancel":
        with db() as con: con.execute("UPDATE users SET awaiting=NULL,awaiting_data=NULL WHERE id=?", (callback.from_user.id,))
        await callback.message.edit_text("تم إلغاء الرسالة.", reply_markup=admin_markup()); await callback.answer(); return
    admin = get_user(callback.from_user.id)
    if mode != "send" or admin["awaiting"] != "admin_broadcast_confirm":
        await callback.answer(tr(callback.from_user.id, "invalid"), show_alert=True); return
    text = json.loads(admin["awaiting_data"] or "{}").get("text", "")
    with db() as con:
        users = [row["id"] for row in con.execute("SELECT id FROM users WHERE banned=0 AND id<>?", (callback.from_user.id,)).fetchall()]
        con.execute("UPDATE users SET awaiting=NULL,awaiting_data=NULL WHERE id=?", (callback.from_user.id,))
    sent = failed = 0
    await callback.answer("جارٍ إرسال الرسالة…")
    for target in users:
        try:
            await bot.send_message(target, text)
            sent += 1
            await asyncio.sleep(0.04)
        except Exception:
            failed += 1
    await callback.message.edit_text(tr(callback.from_user.id, "broadcast_sent", sent=sent, failed=failed), reply_markup=admin_markup())


@dp.callback_query(F.data == "admin:payments")
async def admin_payments(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    with db() as con: methods = con.execute("SELECT * FROM payment_methods ORDER BY id").fetchall()
    rows = [[btn(f"💳 {m['name']}", f"admin:payment:view:{m['id']}"), btn(tr(callback.from_user.id, "payment_edit"), f"admin:payment:edit:{m['id']}"), btn(tr(callback.from_user.id, "payment_delete"), f"admin:payment:delete:{m['id']}")] for m in methods]
    rows.append([btn(tr(callback.from_user.id, "payment_add"), "admin:payment:add")])
    rows.append([btn(tr(callback.from_user.id, "back"), "admin:home")])
    await callback.message.edit_text(tr(callback.from_user.id, "payment_empty") if not methods else tr(callback.from_user.id, "admin_payments"), reply_markup=InlineKeyboardMarkup(inline_keyboard=rows))
    await callback.answer()


@dp.callback_query(F.data.startswith("admin:payment:"))
async def admin_payment_action(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    parts = callback.data.split(":")
    action = parts[2]
    mid = int(parts[3]) if len(parts) > 3 and parts[3].isdigit() else None
    if action == "add":
        with db() as con: con.execute("UPDATE users SET awaiting='admin_payment_name',awaiting_data='{}' WHERE id=?", (callback.from_user.id,))
        await callback.message.answer(tr(callback.from_user.id, "payment_name_ask")); await callback.answer(); return
    if action == "edit" and mid:
        with db() as con: method = con.execute("SELECT * FROM payment_methods WHERE id=?", (mid,)).fetchone()
        if method:
            with db() as con: con.execute("UPDATE users SET awaiting='admin_payment_name',awaiting_data=? WHERE id=?", (json.dumps({"id": mid, "name": method["name"]}, ensure_ascii=False), callback.from_user.id))
            await callback.message.answer(tr(callback.from_user.id, "payment_name_ask")); await callback.answer(); return
    if action == "view" and mid:
        with db() as con: method = con.execute("SELECT * FROM payment_methods WHERE id=?", (mid,)).fetchone()
        if method: await callback.message.answer(f"<b>{html.escape(method['name'])}</b>\n\n{html.escape(method['details'])}")
        await callback.answer(); return
    if action == "delete" and mid:
        kb = InlineKeyboardMarkup(inline_keyboard=[[btn("تأكيد الحذف", f"admin:payment:delete_confirm:{mid}")], [btn(tr(callback.from_user.id, "back"), "admin:payments")]])
        await callback.message.edit_text("تأكيد حذف طريقة الدفع؟", reply_markup=kb); await callback.answer(); return
    if action == "delete_confirm" and mid:
        with db() as con: con.execute("DELETE FROM payment_methods WHERE id=?", (mid,))
        await callback.message.edit_text(tr(callback.from_user.id, "payment_deleted"), reply_markup=InlineKeyboardMarkup(inline_keyboard=[[btn(tr(callback.from_user.id, "back"), "admin:payments")]]))
        await callback.answer(); return
    await callback.answer(tr(callback.from_user.id, "invalid"), show_alert=True)


@dp.callback_query(F.data == "admin:ui")
async def admin_ui(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    with db() as con: con.execute("UPDATE users SET awaiting='admin_ui_label' WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "ui_labels_text")); await callback.answer()


@dp.callback_query(F.data == "admin:providers")
async def admin_providers(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    markup, providers = provider_list_markup(callback.from_user.id)
    await callback.message.edit_text(tr(callback.from_user.id, "providers") if providers else tr(callback.from_user.id, "provider_empty"), reply_markup=markup)
    await callback.answer()


@dp.callback_query(F.data == "provider:add")
async def provider_add_start(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    with db() as con:
        con.execute("UPDATE users SET awaiting='provider_name',awaiting_product_id=NULL,awaiting_link=NULL WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "provider_name_ask")); await callback.answer()


@dp.callback_query(F.data.startswith("provider:"))
async def provider_actions(callback: CallbackQuery, bot: Bot):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    parts = callback.data.split(":")
    if len(parts) == 2:
        pid = int(parts[1])
        with db() as con: p = con.execute("SELECT * FROM providers WHERE id=?", (pid,)).fetchone()
        if not p:
            await callback.answer("Provider not found", show_alert=True); return
        with db() as con: service_count = con.execute("SELECT COUNT(*) AS n FROM products WHERE provider_id=?", (pid,)).fetchone()["n"]
        await callback.message.edit_text(f"🔌 <b>{html.escape(p['name'])}</b>\nServices: {service_count}\nAPI key: saved encrypted", reply_markup=provider_detail_markup(callback.from_user.id, pid))
        await callback.answer(); return
    if len(parts) == 3 and parts[1] in ("check", "balance", "delete"):
        pid = int(parts[2])
        with db() as con: p = con.execute("SELECT * FROM providers WHERE id=?", (pid,)).fetchone()
        if not p:
            await callback.answer("المزوّد غير موجود.", show_alert=True); return
        if parts[1] == "delete":
            kb = InlineKeyboardMarkup(inline_keyboard=[
                [btn("تأكيد الحذف", f"provider:delete_confirm:{pid}")],
                [btn(tr(callback.from_user.id, "back"), f"provider:{pid}")],
            ])
            await callback.message.edit_text(f"هل تريد حذف المزوّد <b>{html.escape(p['name'])}</b> وإخفاء خدماته؟", reply_markup=kb)
            await callback.answer(); return
        try:
            token = decrypt_secret(p["encrypted_token"])
            if parts[1] == "check":
                services = await asyncio.to_thread(fetch_services, p["api_url"], token)
                await callback.message.answer(f"✅ الاتصال يعمل. عدد الخدمات المسترجعة: <b>{len(services)}</b>.")
            else:
                balance = await asyncio.to_thread(fetch_balance, p["api_url"], token)
                reserved = f" · محجوز: {html.escape(str(balance.get('reserved_balance')))}" if balance.get("reserved_balance") is not None else ""
                await callback.message.answer(f"💰 رصيد {html.escape(p['name'])}: <b>{html.escape(str(balance['balance']))} {html.escape(str(balance['currency']))}{reserved}</b>")
        except Exception as exc:
            logging.exception("Provider connection action failed")
            await callback.message.answer(f"تعذر الاتصال: {html.escape(str(exc)[:200])}")
        await callback.answer(); return
    if len(parts) == 3 and parts[1] == "delete_confirm":
        pid = int(parts[2])
        with db() as con:
            p = con.execute("SELECT name FROM providers WHERE id=?", (pid,)).fetchone()
            if p:
                con.execute("UPDATE products SET active=0,provider_id=NULL,remote_service_id=NULL WHERE provider_id=?", (pid,))
                con.execute("DELETE FROM providers WHERE id=?", (pid,))
        await callback.message.edit_text("تم حذف المزوّد وإخفاء خدماته." if p else "المزوّد غير موجود.", reply_markup=admin_markup())
        await callback.answer(); return
    if len(parts) == 3 and parts[1] == "sync":
        pid = int(parts[2])
        with db() as con: p = con.execute("SELECT * FROM providers WHERE id=?", (pid,)).fetchone()
        if not p:
            await callback.answer("Provider not found", show_alert=True); return
        await callback.message.edit_text(tr(callback.from_user.id, "provider_syncing"), reply_markup=provider_detail_markup(callback.from_user.id, pid))
        try:
            key = decrypt_secret(p["encrypted_token"])
            services = await asyncio.to_thread(fetch_services, p["api_url"], key)
            if not services:
                raise ValueError("The provider returned an empty catalog. Existing services were kept; verify that products are published and the API key has catalog:read access.")
            markup = markup_percent()
            normalized_services = []
            for sort_order, item in enumerate(services):
                remote_id = item.get("service", item.get("id"))
                name = item.get("name")
                try: rate = float(item.get("rate", item.get("price")))
                except (TypeError, ValueError): continue
                if remote_id is None or not name or rate < 0: continue
                try: min_q = int(item["min"]) if item.get("min") not in (None, "") else None
                except (TypeError, ValueError): min_q = None
                try: max_q = int(item["max"]) if item.get("max") not in (None, "") else None
                except (TypeError, ValueError): max_q = None
                if min_q is not None and min_q < 0: min_q = None
                if max_q is not None and max_q < 0: max_q = None
                description = item.get("description", item.get("desc", ""))
                if isinstance(description, dict): description = description.get("text", description.get("description", json.dumps(description, ensure_ascii=False)))
                stock = item.get("stock", item.get("available"))
                try: stock = max(0, int(stock)) if stock not in (None, "") else 999999
                except (TypeError, ValueError): stock = 999999
                normalized_services.append((sort_order, str(remote_id), str(name), rate, min_q, max_q, str(description or ""), stock, item))
            if not normalized_services:
                raise ValueError("The provider returned products, but none had a valid ID, name, and price. Existing services were kept.")
            imported = 0
            with db() as con:
                con.execute("UPDATE products SET active=0 WHERE provider_id=?", (pid,))
                for sort_order, remote_id, name, rate, min_q, max_q, description, stock, item in normalized_services:
                    cat_name = str(item.get("category") or p["name"])[:80]
                    con.execute("INSERT OR IGNORE INTO categories(name,emoji) VALUES(?, '🔹')", (cat_name,))
                    cat_id = con.execute("SELECT id FROM categories WHERE name=?", (cat_name,)).fetchone()["id"]
                    sell_rate = rate * (1 + markup / 100)
                    details = json.dumps(item, ensure_ascii=False, separators=(",", ":"))
                    con.execute("""INSERT INTO products(category_id,name,description,price,stock,provider_id,remote_service_id,provider_rate,min_quantity,max_quantity,provider_sort,provider_service_json)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
                        ON CONFLICT(provider_id,remote_service_id) DO UPDATE SET category_id=excluded.category_id,name=excluded.name,description=excluded.description,price=excluded.price,stock=excluded.stock,provider_rate=excluded.provider_rate,min_quantity=excluded.min_quantity,max_quantity=excluded.max_quantity,provider_sort=excluded.provider_sort,provider_service_json=excluded.provider_service_json,active=1""",
                        (cat_id, name[:160], description, sell_rate, stock, pid, remote_id, rate, min_q, max_q, sort_order, details))
                    imported += 1
            await callback.message.edit_text(tr(callback.from_user.id, "provider_sync_done", count=imported, new=imported, markup=markup), reply_markup=provider_detail_markup(callback.from_user.id, pid))
        except Exception as exc:
            logging.exception("Provider sync failed")
            await callback.message.edit_text(tr(callback.from_user.id, "provider_error", error=html.escape(str(exc)[:240])), reply_markup=provider_detail_markup(callback.from_user.id, pid))
        await callback.answer(); return
    await callback.answer()


@dp.callback_query(F.data == "admin:markup")
async def admin_markup_start(callback: CallbackQuery):
    if not admin_callback(callback):
        await callback.answer(tr(callback.from_user.id, "admin_only"), show_alert=True); return
    with db() as con: con.execute("UPDATE users SET awaiting='markup' WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "markup_ask")); await callback.answer()


@dp.callback_query(F.data == "home")
async def home(callback: CallbackQuery):
    ensure_user(callback.from_user)
    await callback.message.edit_text(tr(callback.from_user.id, "welcome", store=html.escape(STORE_TITLE)), reply_markup=menu_keyboard(callback.from_user.id))
    await callback.answer()


@dp.callback_query(F.data == "shop")
async def shop(callback: CallbackQuery):
    await callback.message.edit_text(tr(callback.from_user.id, "categories"), reply_markup=category_markup(callback.from_user.id)); await callback.answer()


@dp.callback_query(F.data.startswith("cat:"))
async def category(callback: CallbackQuery):
    cid = int(callback.data.split(":", 1)[1])
    markup, products = products_markup(callback.from_user.id, cid)
    text = tr(callback.from_user.id, "categories") if products else tr(callback.from_user.id, "empty")
    await callback.message.edit_text(text, reply_markup=markup); await callback.answer()


def provider_product_details(product):
    try: service = json.loads(product["provider_service_json"] or "{}")
    except (TypeError, json.JSONDecodeError): service = {}
    price = f"${product['price']:.2f}"
    if provider_rate_unit(service) != 1: price += " / 1,000"
    lines = [f"<b>{html.escape(product['name'])}</b>", f"💵 Price: <b>{price}</b>"]
    stock = service.get("stock", service.get("available"))
    if stock is not None:
        lines.append(f"📦 Stock: {html.escape(str(stock))}")
    for key, label in (("warranty", "Warranty"), ("validity", "Validity"), ("average_time", "Average time"), ("avg_time", "Average time")):
        value = service.get(key)
        if value not in (None, "", False): lines.append(f"🛡 {label}: {html.escape(str(value))}")
    if product["min_quantity"] is not None or product["max_quantity"] is not None:
        limits = "–".join(str(value) if value is not None else "…" for value in (product["min_quantity"], product["max_quantity"]))
        lines.append(f"🔢 Quantity: {limits}")
    if service.get("delivery_type"):
        lines.append(f"📬 Delivery: {html.escape(str(service['delivery_type']))}")
    if service.get("activation_input_type"):
        lines.append(f"🧾 Required target: {html.escape(str(service['activation_input_type']))}")
    if service.get("activation_instructions"):
        lines.append(f"📋 Instructions: {html.escape(str(service['activation_instructions'])[:1500])}")
    description = product["description"] or service.get("description") or service.get("desc")
    if isinstance(description, dict): description = description.get("text", description.get("description", ""))
    if description:
        lines.extend(("", "💧 <b>Description:</b>", html.escape(str(description)[:2800])))
    known = {"name", "service", "id", "product_id", "variant_id", "variant_name", "api_provider", "category", "rate", "unit_price", "currency", "price", "description", "desc", "min", "minimum_quantity", "max", "maximum_quantity", "stock", "available", "available_stock", "type", "delivery_type", "activation_input_type", "activation_instructions", "updated_at", "rate_per", "billing_unit", "fields", "parameters", "input_fields", "custom_fields", "order_fields"}
    extra = [(key, value) for key, value in service.items() if key not in known and value not in (None, "", False)]
    for key, value in extra:
        if isinstance(value, (dict, list)): value = json.dumps(value, ensure_ascii=False)
        lines.append(f"{html.escape(str(key).replace('_', ' ').title())}: {html.escape(str(value)[:160])}")
    order_fields = provider_custom_fields(product)
    if order_fields:
        labels = "، ".join(field["label"] for field in order_fields)
    elif not any(key in service for key in ("order_fields", "input_fields", "custom_fields", "fields", "parameters")):
        labels = "Quantity" if "stock" in service or "available" in service else "Target link، Quantity"
    else:
        labels = ""
    if labels:
        lines.extend(("", f"🧾 Order details: {html.escape(labels)}"))
    return "\n".join(lines)


@dp.callback_query(F.data.startswith("product:"))
async def product(callback: CallbackQuery):
    pid = int(callback.data.split(":", 1)[1])
    with db() as con: p = con.execute("SELECT * FROM products WHERE id=? AND active=1", (pid,)).fetchone()
    if not p:
        await callback.answer("Unavailable", show_alert=True); return
    markup = InlineKeyboardMarkup(inline_keyboard=[[btn(tr(callback.from_user.id, "buy"), f"buy:{pid}")], [btn(tr(callback.from_user.id, "back"), f"cat:{p['category_id']}")]])
    if p["provider_id"]:
        body = provider_product_details(p)
    else:
        body = tr(callback.from_user.id, "product", name=html.escape(p["name"]), description=html.escape(p["description"]), price=p["price"], stock=p["stock"])
    await callback.message.edit_text(body, reply_markup=markup)
    await callback.answer()


@dp.callback_query(F.data.startswith("buy:"))
async def buy(callback: CallbackQuery, bot: Bot):
    pid = int(callback.data.split(":", 1)[1]); uid = callback.from_user.id
    with db() as con:
        p = con.execute("SELECT * FROM products WHERE id=? AND active=1", (pid,)).fetchone()
        u = con.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
        if not p:
            await callback.answer(tr(uid, "no_stock"), show_alert=True); return
        if p["provider_id"]:
            fields = provider_order_fields(p)
            if not fields:
                await show_provider_checkout(callback.message, u, p, {})
                await callback.answer(); return
            state = {"fields": fields, "index": 0, "values": {}}
            con.execute("UPDATE users SET awaiting='service_field',awaiting_product_id=?,awaiting_link=NULL,awaiting_data=? WHERE id=?", (pid, json.dumps(state, ensure_ascii=False), uid))
            await callback.message.answer(provider_field_prompt(uid, fields[0]))
            await callback.answer(); return
        if not u or u["balance"] < p["price"]:
            await callback.answer(tr(uid, "no_balance"), show_alert=True); return
        reserved = con.execute("UPDATE products SET stock=stock-1 WHERE id=? AND stock>0", (pid,))
        if reserved.rowcount == 0:
            await callback.answer(tr(uid, "no_stock"), show_alert=True); return
        con.execute("UPDATE users SET balance=balance-? WHERE id=?", (p["price"], uid))
        cur = con.execute("INSERT INTO orders(user_id,product_id,price,status,created_at) VALUES(?,?,?,'pending',?)", (uid, pid, p["price"], datetime.now(timezone.utc).isoformat()))
        order_id = cur.lastrowid
    await callback.message.edit_text(tr(uid, "buy_pending", id=order_id), reply_markup=home_markup(uid))
    for admin in ADMIN_IDS:
        try: await bot.send_message(admin, tr(uid, "order_notice", id=order_id, uid=uid, name=html.escape(p["name"]), price=p["price"]))
        except Exception: logging.exception("Could not notify admin %s", admin)
    await callback.answer()


@dp.callback_query(F.data == "wallet")
async def wallet(callback: CallbackQuery):
    user = get_user(callback.from_user.id)
    with db() as con: methods = con.execute("SELECT id,name FROM payment_methods ORDER BY id").fetchall()
    rows = [[btn(tr(user["id"], "topup"), "topup")]]
    rows.extend([[btn(f"💳 {method['name']}", f"payment:view:{method['id']}")] for method in methods])
    rows.append([btn(tr(user["id"], "back"), "home")])
    kb = InlineKeyboardMarkup(inline_keyboard=rows)
    await callback.message.edit_text(tr(user["id"], "balance", balance=user["balance"]), reply_markup=kb); await callback.answer()


@dp.callback_query(F.data.startswith("payment:view:"))
async def payment_view(callback: CallbackQuery):
    mid = int(callback.data.rsplit(":", 1)[1])
    with db() as con: method = con.execute("SELECT * FROM payment_methods WHERE id=?", (mid,)).fetchone()
    if not method:
        await callback.answer(tr(callback.from_user.id, "payment_empty"), show_alert=True); return
    body = f"💳 <b>{html.escape(method['name'])}</b>\n\n{html.escape(method['details'])}\n\n{html.escape(tr(callback.from_user.id, 'payment_confirm'))}"
    await callback.message.edit_text(body, reply_markup=InlineKeyboardMarkup(inline_keyboard=[[btn(tr(callback.from_user.id, "back"), "wallet")]]))
    await callback.answer()


@dp.callback_query(F.data == "topup")
async def topup(callback: CallbackQuery):
    with db() as con: con.execute("UPDATE users SET awaiting='topup' WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "topup_ask")); await callback.answer()


@dp.callback_query(F.data == "orders")
async def orders(callback: CallbackQuery):
    uid = callback.from_user.id
    with db() as con:
        rows = con.execute("SELECT o.id,o.price,o.status,o.provider_order_id,p.name FROM orders o JOIN products p ON p.id=o.product_id WHERE o.user_id=? ORDER BY o.id DESC LIMIT 10", (uid,)).fetchall()
    if not rows: body = tr(uid, "orders_empty")
    else:
        body = "\n".join(tr(uid, "order_line", id=r["id"], name=html.escape(r["name"]), price=r["price"], status=tr(uid, r["status"] if r["status"] in ("pending", "processing", "approved", "cancelled") else "pending")) for r in rows)
    buttons = [[btn(f"🔄 تحديث الطلب #{r['id']}", f"ordercheck:{r['id']}")] for r in rows if r["status"] == "processing" and r["provider_order_id"]]
    buttons.append([btn(tr(uid, "back"), "home")])
    await callback.message.edit_text(body, reply_markup=InlineKeyboardMarkup(inline_keyboard=buttons)); await callback.answer()


@dp.callback_query(F.data.startswith("ordercheck:"))
async def provider_order_check(callback: CallbackQuery):
    uid = callback.from_user.id
    try: local_id = int(callback.data.split(":", 1)[1])
    except ValueError:
        await callback.answer(tr(uid, "invalid"), show_alert=True); return
    with db() as con:
        order = con.execute("SELECT o.*,p.provider_id,p.provider_service_json FROM orders o JOIN products p ON p.id=o.product_id WHERE o.id=? AND o.user_id=?", (local_id, uid)).fetchone()
        provider = con.execute("SELECT * FROM providers WHERE id=?", (order["provider_id"],)).fetchone() if order and order["provider_id"] else None
    if not order or not provider:
        await callback.answer("الطلب غير موجود أو لا يحتاج تحديثًا.", show_alert=True); return
    if not order["provider_order_id"]:
        await callback.answer("الطلب أُرسل للمزوّد لكن لم يصل تأكيده. لا تكرر الشراء؛ تواصل مع الدعم للتحقق برقم الطلب الداخلي.", show_alert=True); return
    if order["status"] in ("approved", "cancelled"):
        await callback.answer("حالة الطلب: " + ("مكتمل" if order["status"] == "approved" else "ملغي"), show_alert=True); return
    try:
        remote = await asyncio.to_thread(get_order, provider["api_url"], decrypt_secret(provider["encrypted_token"]), order["provider_order_id"])
    except Exception as exc:
        await callback.answer("تعذر جلب الحالة: " + str(exc)[:120], show_alert=True); return
    status = str(remote.get("status", "processing"))
    items = (remote.get("delivery") or {}).get("items", []) if isinstance(remote.get("delivery"), dict) else []
    if status == "delivered":
        with db() as con:
            changed = con.execute("UPDATE orders SET status='approved' WHERE id=? AND status='processing'", (local_id,))
            if changed.rowcount: pay_referral_commission(con, local_id)
        await callback.message.answer(f"✅ تم تسليم الطلب #{local_id}.")
        for item in items[:20]:
            await callback.message.answer(f"<pre>{html.escape(str(item)[:3500])}</pre>")
    elif status in ("failed", "refunded"):
        with db() as con:
            changed = con.execute("UPDATE orders SET status='cancelled' WHERE id=? AND status='processing'", (local_id,))
            if changed.rowcount: con.execute("UPDATE users SET balance=balance+? WHERE id=?", (order["price"], uid))
        await callback.message.answer("❌ تعذر تنفيذ الطلب؛ أُعيد المبلغ إلى محفظتك.")
    else:
        await callback.message.answer(f"⏳ الطلب ما زال {html.escape(status)} لدى المزود.")
    await callback.answer()


@dp.callback_query(F.data == "profile")
async def profile(callback: CallbackQuery):
    user = get_user(callback.from_user.id)
    await callback.message.edit_text(tr(user["id"], "profile_text", name=html.escape(user["name"]), uid=user["id"], balance=user["balance"]), reply_markup=home_markup(user["id"])); await callback.answer()


@dp.callback_query(F.data == "refer")
async def refer(callback: CallbackQuery, bot: Bot):
    me = await bot.get_me(); link = f"https://t.me/{me.username}?start=ref_{callback.from_user.id}"
    with db() as con: row = con.execute("SELECT value FROM settings WHERE key='referral_percent'").fetchone()
    percent = float(row["value"]) if row else 0
    await callback.message.edit_text(tr(callback.from_user.id, "ref_text", link=html.escape(link), percent=percent), reply_markup=home_markup(callback.from_user.id)); await callback.answer()


@dp.callback_query(F.data == "api")
async def api(callback: CallbackQuery):
    await callback.message.edit_text(tr(callback.from_user.id, "api_text"), reply_markup=home_markup(callback.from_user.id)); await callback.answer()


@dp.callback_query(F.data == "language")
async def language(callback: CallbackQuery):
    kb = InlineKeyboardMarkup(inline_keyboard=[[btn("العربية 🇾🇪", "lang:ar"), btn("English 🇬🇧", "lang:en")], [btn(tr(callback.from_user.id, "back"), "home")]])
    await callback.message.edit_text(tr(callback.from_user.id, "choose_lang"), reply_markup=kb); await callback.answer()


@dp.callback_query(F.data.startswith("lang:"))
async def set_language(callback: CallbackQuery):
    lang = callback.data.split(":")[1]
    if lang in TEXT:
        with db() as con: con.execute("UPDATE users SET lang=? WHERE id=?", (lang, callback.from_user.id))
    await callback.message.edit_text(tr(callback.from_user.id, "lang_done"), reply_markup=home_markup(callback.from_user.id)); await callback.answer()


@dp.callback_query(F.data == "support")
async def support(callback: CallbackQuery):
    with db() as con: con.execute("UPDATE users SET awaiting='support' WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "support_text")); await callback.answer()


@dp.callback_query(F.data == "supplier")
async def supplier(callback: CallbackQuery):
    with db() as con: con.execute("UPDATE users SET awaiting='supplier' WHERE id=?", (callback.from_user.id,))
    await callback.message.answer(tr(callback.from_user.id, "supplier_text")); await callback.answer()


async def handle_admin_command(message: Message):
    if message.from_user.id not in ADMIN_IDS:
        await message.answer(tr(message.from_user.id, "admin_only")); return
    args = (message.text or "").split(maxsplit=1)
    command = args[0].split("@")[0]
    try:
        if command == "/add_product":
            parts = args[1].split("|", 4)
            if len(parts) != 5: raise ValueError
            catname, name, price, stock, desc = (x.strip() for x in parts)
            with db() as con:
                cat = con.execute("SELECT id FROM categories WHERE name=? COLLATE NOCASE", (catname,)).fetchone()
                if not cat:
                    cur = con.execute("INSERT INTO categories(name,emoji) VALUES(?, '✨')", (catname,)); cid = cur.lastrowid
                else: cid = cat["id"]
                cur = con.execute("INSERT INTO products(category_id,name,description,price,stock) VALUES(?,?,?,?,?)", (cid, name, desc, float(price), int(stock))); pid = cur.lastrowid
            await message.answer(tr(message.from_user.id, "product_added", id=pid))
        elif command in ("/set_stock", "/set_price"):
            pid, value = args[1].split()
            col, val = ("stock", int(value)) if command == "/set_stock" else ("price", float(value))
            with db() as con: con.execute(f"UPDATE products SET {col}=? WHERE id=?", (val, int(pid)))
            await message.answer(tr(message.from_user.id, "stock_set" if col == "stock" else "price_set"))
        elif command == "/topup":
            uid, amount = args[1].split(); amount = float(amount)
            if amount <= 0: raise ValueError
            with db() as con: con.execute("UPDATE users SET balance=balance+? WHERE id=?", (amount, int(uid)))
            await message.answer(tr(message.from_user.id, "topup_done"))
            await message.bot.send_message(int(uid), tr(int(uid), "balance", balance=get_user(int(uid))["balance"]))
        elif command == "/set_markup":
            value = float(args[1])
            if not 0 <= value <= 500: raise ValueError
            with db() as con:
                con.execute("INSERT INTO settings(key,value) VALUES('markup_percent',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(value),))
                con.execute("UPDATE products SET price=provider_rate*(1+?/100.0) WHERE provider_id IS NOT NULL", (value,))
            await message.answer(tr(message.from_user.id, "markup_done", markup=value))
        elif command == "/orders":
            with db() as con: rows = con.execute("SELECT id,user_id,price,status FROM orders WHERE status='pending' ORDER BY id LIMIT 20").fetchall()
            await message.answer("\n".join(f"#{r['id']} · user {r['user_id']} · ${r['price']:.2f} · {r['status']}" for r in rows) or "No pending orders.")
        elif command == "/order_status":
            order_id, status = args[1].split()
            if status not in ("approved", "cancelled"): raise ValueError
            with db() as con:
                order = con.execute("SELECT * FROM orders WHERE id=?", (int(order_id),)).fetchone()
                if not order or order["status"] != "pending": raise ValueError
                con.execute("UPDATE orders SET status=? WHERE id=?", (status, int(order_id)))
                if status == "cancelled":
                    con.execute("UPDATE users SET balance=balance+? WHERE id=?", (order["price"], order["user_id"]))
                    con.execute("UPDATE products SET stock=stock+1 WHERE id=?", (order["product_id"],))
                elif status == "approved":
                    pay_referral_commission(con, int(order_id))
            await message.answer("Order updated.")
            await message.bot.send_message(order["user_id"], tr(order["user_id"], "user_notice", id=order_id, status=tr(order["user_id"], status)))
        else: raise ValueError
    except (ValueError, IndexError, TypeError):
        await message.answer(tr(message.from_user.id, "invalid"))


@dp.message(F.text.startswith(("/add_product", "/set_stock", "/set_price", "/topup", "/set_markup", "/orders", "/order_status")))
async def admin_commands(message: Message):
    await handle_admin_command(message)


async def submit_provider_order(message: Message, bot: Bot, user, product, order_fields=None, quote=None):
    uid = user["id"]
    order_fields = order_fields or {}
    quantity, cost = provider_quantity_and_cost(product, order_fields)
    try: service = json.loads(product["provider_service_json"] or "{}")
    except (TypeError, json.JSONDecodeError): service = {}
    pandora = service.get("api_provider") == "pandora"
    if pandora:
        if not quote:
            await message.answer("تعذر تأكيد سعر المزود. افتح المنتج مجددًا وحاول مرة أخرى."); return
        cost = round(float(quote["total_amount"]) * (1 + markup_percent() / 100), 2)
    link = next((str(order_fields[key]) for key in ("link", "url", "target") if order_fields.get(key) is not None), "")
    now = datetime.now(timezone.utc).isoformat()
    with db() as con:
        charged = con.execute("UPDATE users SET balance=balance-? WHERE id=? AND balance>=?", (cost, uid, cost))
        if charged.rowcount == 0:
            con.execute("UPDATE users SET awaiting=NULL,awaiting_product_id=NULL,awaiting_link=NULL,awaiting_data=NULL WHERE id=?", (uid,))
            await message.answer(tr(uid, "no_balance")); return
        cur = con.execute("INSERT INTO orders(user_id,product_id,price,status,quantity,target_link,created_at) VALUES(?,?,?,'pending',?,?,?)", (uid, product["id"], cost, quantity, link, now))
        order_id = cur.lastrowid
        con.execute("UPDATE users SET awaiting=NULL,awaiting_product_id=NULL,awaiting_link=NULL,awaiting_data=NULL WHERE id=?", (uid,))
        provider = con.execute("SELECT * FROM providers WHERE id=?", (product["provider_id"],)).fetchone()
    try:
        token = decrypt_secret(provider["encrypted_token"])
        result = await asyncio.to_thread(submit_order, provider["api_url"], token, product["remote_service_id"], order_fields, quote, order_id)
        if isinstance(result, dict):
            remote_id = str(result.get("id") or "")
            provider_status = str(result.get("status") or "processing")
            delivery = result.get("delivery") or {}
            items = delivery.get("items", []) if isinstance(delivery, dict) else []
            if provider_status == "delivered": local_status = "approved"
            elif provider_status in ("failed", "refunded"): local_status = "cancelled"
            else: local_status = "processing"
            with db() as con:
                con.execute("UPDATE orders SET status=?,provider_order_id=? WHERE id=?", (local_status, remote_id, order_id))
                if provider_status == "delivered": pay_referral_commission(con, order_id)
                elif provider_status in ("failed", "refunded"):
                    con.execute("UPDATE users SET balance=balance+? WHERE id=?", (cost, uid))
            if provider_status == "delivered":
                await message.answer(f"✅ تم تسليم الطلب #{order_id}.", reply_markup=home_markup(uid))
                for item in items[:20]:
                    await message.answer(f"<pre>{html.escape(str(item)[:3500])}</pre>")
            elif provider_status in ("failed", "refunded"):
                await message.answer(f"تعذر تنفيذ طلب المزود #{order_id} وأُعيد المبلغ إلى محفظتك.", reply_markup=home_markup(uid))
            else:
                kb = InlineKeyboardMarkup(inline_keyboard=[[btn("🔄 تحديث حالة الطلب", f"ordercheck:{order_id}")], [btn(tr(uid, "home"), "home")]])
                await message.answer(f"⏳ طلبك #{order_id} قيد التنفيذ لدى المزود. رقم الطلب لديه: <code>{html.escape(remote_id)}</code>.", reply_markup=kb)
        else:
            remote_id = str(result)
            with db() as con:
                con.execute("UPDATE orders SET status='processing',provider_order_id=? WHERE id=?", (remote_id, order_id))
                pay_referral_commission(con, order_id)
            await message.answer(tr(uid, "service_order_ok", id=order_id, remote_id=html.escape(remote_id)), reply_markup=home_markup(uid))
        for admin in ADMIN_IDS:
            try: await bot.send_message(admin, f"Provider order #{order_id} accepted · user {uid} · remote ID {html.escape(remote_id)} · ${cost:.2f}")
            except Exception: logging.exception("Could not notify admin %s", admin)
    except AmbiguousOrderError as exc:
        logging.warning("Provider order result is ambiguous for local order %s: %s", order_id, exc)
        with db() as con:
            con.execute("UPDATE orders SET status='processing' WHERE id=?", (order_id,))
        for admin in ADMIN_IDS:
            try: await bot.send_message(admin, f"⚠️ Provider response is pending for local order #{order_id} · user {uid}. Check provider using client reference qahtan-{order_id} before any refund or retry.")
            except Exception: logging.exception("Could not notify admin %s", admin)
        await message.answer(f"⏳ تعذّر تأكيد ردّ المزود لطلبك #{order_id}. سجّلنا الطلب للمراجعة؛ لا تكرر الشراء حتى نتأكد من حالته.", reply_markup=home_markup(uid))
    except Exception as exc:
        logging.exception("Provider order failed")
        with db() as con:
            con.execute("UPDATE orders SET status='cancelled' WHERE id=?", (order_id,))
            con.execute("UPDATE users SET balance=balance+? WHERE id=?", (cost, uid))
        await message.answer(tr(uid, "service_order_fail", error=html.escape(str(exc)[:220])), reply_markup=home_markup(uid))


@dp.message(F.text)
async def incoming_text(message: Message, bot: Bot):
    uid = message.from_user.id
    ensure_user(message.from_user)
    text = message.text.strip()
    user = get_user(uid)
    mode = user["awaiting"]
    if mode in ("provider_name", "provider_url", "provider_token", "markup") and uid not in ADMIN_IDS:
        with db() as con: con.execute("UPDATE users SET awaiting=NULL,awaiting_data=NULL WHERE id=?", (uid,))
        await message.answer(tr(uid, "unknown")); return
    if mode == "provider_name":
        if not text or len(text) > 100:
            await message.answer(tr(uid, "provider_name_ask")); return
        with db() as con: con.execute("UPDATE users SET awaiting='provider_url',awaiting_data=? WHERE id=?", (json.dumps({"name": text}, ensure_ascii=False), uid))
        await message.answer(tr(uid, "provider_url_ask")); return
    if mode == "provider_url":
        try: api_url = await asyncio.to_thread(validate_api_url, text)
        except Exception:
            await message.answer(tr(uid, "provider_url_error")); return
        details = json.loads(user["awaiting_data"] or "{}")
        details["api_url"] = api_url
        with db() as con: con.execute("UPDATE users SET awaiting='provider_token',awaiting_data=? WHERE id=?", (json.dumps(details, ensure_ascii=False), uid))
        await message.answer(tr(uid, "provider_token_ask")); return
    if mode == "provider_token":
        try:
            details = json.loads(user["awaiting_data"] or "{}")
            encrypted = encrypt_secret(text)
            if not details.get("name") or not details.get("api_url"): raise ValueError("incomplete provider setup")
            with db() as con:
                con.execute("INSERT INTO providers(name,api_url,encrypted_token,created_at) VALUES(?,?,?,?)", (details["name"], details["api_url"], encrypted, datetime.now(timezone.utc).isoformat()))
                con.execute("UPDATE users SET awaiting=NULL,awaiting_data=NULL WHERE id=?", (uid,))
            try: await message.delete()
            except Exception: pass
            await message.answer(tr(uid, "provider_added"), reply_markup=admin_markup()); return
        except Exception:
            logging.exception("Could not store provider")
            await message.answer(tr(uid, "provider_error", error="configuration error")); return
    if mode == "markup":
        try: value = float(text.replace(",", "."))
        except ValueError:
            await message.answer(tr(uid, "markup_ask")); return
        if not 0 <= value <= 500:
            await message.answer(tr(uid, "markup_ask")); return
        with db() as con:
            con.execute("INSERT INTO settings(key,value) VALUES('markup_percent',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(value),))
            con.execute("UPDATE products SET price=provider_rate*(1+?/100.0) WHERE provider_id IS NOT NULL", (value,))
            con.execute("UPDATE users SET awaiting=NULL WHERE id=?", (uid,))
        await message.answer(tr(uid, "markup_done", markup=value), reply_markup=admin_markup()); return
    if mode and mode.startswith("admin_") and uid not in ADMIN_IDS:
        with db() as con: con.execute("UPDATE users SET awaiting=NULL,awaiting_data=NULL WHERE id=?", (uid,))
        await message.answer(tr(uid, "unknown")); return
    if mode == "admin_user_id":
        if not text.isdigit():
            await message.answer(tr(uid, "user_id_ask")); return
        target = int(text)
        with db() as con: target_user = con.execute("SELECT * FROM users WHERE id=?", (target,)).fetchone()
        if not target_user:
            await message.answer(tr(uid, "user_not_found")); return
        with db() as con: con.execute("UPDATE users SET awaiting=NULL,awaiting_data=NULL WHERE id=?", (uid,))
        await message.answer(tr(uid, "user_action", uid=target, balance=target_user["balance"], banned=tr(uid, "user_banned" if target_user["banned"] else "user_active")), reply_markup=user_actions_markup(uid, target_user)); return
    if mode == "admin_user_amount":
        try: amount = float(text.replace(",", "."))
        except ValueError:
            await message.answer(tr(uid, "amount_ask")); return
        if amount <= 0:
            await message.answer(tr(uid, "amount_ask")); return
        try: details = json.loads(user["awaiting_data"] or "{}")
        except json.JSONDecodeError: details = {}
        target, action = details.get("target"), details.get("action")
        if not target or action not in ("add", "deduct"):
            await message.answer(tr(uid, "invalid")); return
        with db() as con:
            if action == "add": con.execute("UPDATE users SET balance=balance+? WHERE id=?", (amount, target))
            else:
                updated = con.execute("UPDATE users SET balance=balance-? WHERE id=? AND balance>=?", (amount, target, amount))
                if not updated.rowcount:
                    await message.answer(tr(uid, "no_balance")); return
            con.execute("UPDATE users SET awaiting=NULL,awaiting_data=NULL WHERE id=?", (uid,))
            target_user = con.execute("SELECT * FROM users WHERE id=?", (target,)).fetchone()
        await message.answer(tr(uid, "user_balance_done", balance=target_user["balance"]), reply_markup=user_actions_markup(uid, target_user))
        try: await bot.send_message(target, tr(target, "balance", balance=target_user["balance"]))
        except Exception: pass
        return
    if mode == "admin_referral":
        try: percent = float(text.replace(",", "."))
        except ValueError:
            await message.answer(tr(uid, "referral_ask")); return
        if not 0 <= percent <= 100:
            await message.answer(tr(uid, "referral_ask")); return
        with db() as con:
            con.execute("INSERT INTO settings(key,value) VALUES('referral_percent',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(percent),))
            con.execute("UPDATE users SET awaiting=NULL WHERE id=?", (uid,))
        await message.answer(tr(uid, "referral_done", percent=percent), reply_markup=admin_markup()); return
    if mode == "admin_broadcast":
        if not text:
            await message.answer(tr(uid, "broadcast_ask")); return
        with db() as con:
            count = con.execute("SELECT COUNT(*) AS n FROM users WHERE banned=0 AND id<>?", (uid,)).fetchone()["n"]
            con.execute("UPDATE users SET awaiting='admin_broadcast_confirm',awaiting_data=? WHERE id=?", (json.dumps({"text": text}, ensure_ascii=False), uid))
        kb = InlineKeyboardMarkup(inline_keyboard=[[btn("✅ إرسال", "admin:broadcast:send"), btn("✖️ إلغاء", "admin:broadcast:cancel")]])
        await message.answer(tr(uid, "broadcast_confirm", count=count) + "\n\n" + html.escape(text), reply_markup=kb); return
    if mode == "admin_broadcast_confirm":
        await message.answer("استخدم زري الإرسال أو الإلغاء."); return
    if mode == "admin_payment_name":
        if not text or len(text) > 80:
            await message.answer(tr(uid, "payment_name_ask")); return
        try: details = json.loads(user["awaiting_data"] or "{}")
        except json.JSONDecodeError: details = {}
        details["name"] = text
        with db() as con: con.execute("UPDATE users SET awaiting='admin_payment_details',awaiting_data=? WHERE id=?", (json.dumps(details, ensure_ascii=False), uid))
        await message.answer(tr(uid, "payment_details_ask")); return
    if mode == "admin_payment_details":
        try: details = json.loads(user["awaiting_data"] or "{}")
        except json.JSONDecodeError: details = {}
        if not details.get("name") or not text:
            await message.answer(tr(uid, "payment_details_ask")); return
        with db() as con:
            if details.get("id"): con.execute("UPDATE payment_methods SET name=?,details=? WHERE id=?", (details["name"], text, details["id"]))
            else: con.execute("INSERT INTO payment_methods(name,details) VALUES(?,?)", (details["name"], text))
            con.execute("UPDATE users SET awaiting=NULL,awaiting_data=NULL WHERE id=?", (uid,))
        await message.answer(tr(uid, "payment_saved"), reply_markup=admin_markup()); return
    if mode == "admin_ui_label":
        key, sep, label = text.partition("|")
        allowed = {"shop", "wallet", "orders", "profile", "refer", "api", "support", "language", "supplier", "buy", "back", "topup", "provider:sync", "provider:check", "provider:balance", "provider:delete", "admin:users", "admin:broadcast", "admin:payments", "admin:referral", "admin:ui", "admin:toggle_bot", "admin:user:add", "admin:user:deduct", "admin:user:withdraw", "admin:user:ban", "admin:user:unban", "admin:payment:add", "admin:payment:edit", "admin:payment:delete", "admin:broadcast:send", "admin:broadcast:cancel"}
        if not sep or key.strip() not in allowed or not label.strip() or len(label.strip()) > 40:
            await message.answer(tr(uid, "ui_labels_text")); return
        with db() as con:
            con.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (f"button_label:{key.strip()}", label.strip()))
            con.execute("UPDATE users SET awaiting=NULL WHERE id=?", (uid,))
        await message.answer(tr(uid, "ui_label_saved"), reply_markup=admin_markup()); return
    if mode == "order_link":  # Finish an order started before the provider-driven form update.
        with db() as con: p = con.execute("SELECT * FROM products WHERE id=? AND active=1", (user["awaiting_product_id"],)).fetchone()
        if not p:
            with db() as con: con.execute("UPDATE users SET awaiting=NULL,awaiting_product_id=NULL WHERE id=?", (uid,))
            await message.answer(tr(uid, "empty")); return
        fields = provider_order_fields(p)
        state = {"fields": fields, "index": 0, "values": {"link": text}}
        if fields and fields[0]["key"].lower() == "link": state["index"] = 1
        if not fields:
            await show_provider_checkout(message, user, p, state["values"]); return
        if state["index"] >= len(fields):
            await show_provider_checkout(message, user, p, state["values"]); return
        with db() as con: con.execute("UPDATE users SET awaiting='service_field',awaiting_link=NULL,awaiting_data=? WHERE id=?", (json.dumps(state, ensure_ascii=False), uid))
        await message.answer(provider_field_prompt(uid, fields[state["index"]])); return
    if mode == "service_field":
        try: state = json.loads(user["awaiting_data"] or "{}")
        except json.JSONDecodeError: state = {}
        fields = state.get("fields", []); index = int(state.get("index", 0)); values = state.get("values", {})
        with db() as con: p = con.execute("SELECT * FROM products WHERE id=? AND active=1", (user["awaiting_product_id"],)).fetchone()
        if not p or index >= len(fields):
            with db() as con: con.execute("UPDATE users SET awaiting=NULL,awaiting_product_id=NULL,awaiting_data=NULL WHERE id=?", (uid,))
            await message.answer(tr(uid, "empty")); return
        field = fields[index]
        key = field["key"]
        is_quantity = key.casefold() in {"quantity", "amount", "count", "units"}
        if is_quantity:
            try: quantity = int(text)
            except ValueError:
                await message.answer(tr(uid, "service_quantity_ask", min=p["min_quantity"] or "…", max=p["max_quantity"] or "…")); return
            try: service_data = json.loads(p["provider_service_json"] or "{}")
            except (TypeError, json.JSONDecodeError): service_data = {}
            stock_value = service_data.get("stock", service_data.get("available"))
            try:
                available = int(stock_value) if stock_value not in (None, "", True, False) else None
            except (TypeError, ValueError): available = None
            if available is not None and quantity > available:
                await message.answer(tr(uid, "service_quantity_bad", min=p["min_quantity"] or 1, max=available)); return
            if p["min_quantity"] is not None and quantity < p["min_quantity"]:
                await message.answer(tr(uid, "service_quantity_bad", min=p["min_quantity"], max=p["max_quantity"] or "∞")); return
            if p["max_quantity"] is not None and quantity > p["max_quantity"]:
                await message.answer(tr(uid, "service_quantity_bad", min=p["min_quantity"] or "…", max=p["max_quantity"])); return
        options = field.get("options") or []
        if field.get("type") == "targets":
            targets = [part.strip() for part in text.replace(",", "\n").splitlines() if part.strip()]
            try: expected = int(values.get("quantity", 1))
            except (TypeError, ValueError): expected = 1
            if len(targets) != expected:
                await message.answer(f"أرسل {expected} هدفًا بالضبط، هدفًا واحدًا في كل سطر."); return
            values[key] = targets
            index += 1
            state["values"] = values; state["index"] = index
            await show_provider_checkout(message, user, p, values); return
        if options and text not in options:
            await message.answer(tr(uid, "service_field_ask", label=html.escape(field["label"] + " · " + " / ".join(options)))); return
        values[key] = text
        index += 1
        state["values"] = values; state["index"] = index
        if index < len(fields):
            with db() as con: con.execute("UPDATE users SET awaiting_data=? WHERE id=?", (json.dumps(state, ensure_ascii=False), uid))
            next_field = fields[index]
            await message.answer(provider_field_prompt(uid, next_field)); return
        await show_provider_checkout(message, user, p, values); return
    if mode == "provider_checkout":
        await message.answer(tr(uid, "provider_checkout_wait")); return
    if mode == "order_quantity":
        try: quantity = int(text)
        except ValueError:
            p = None
            with db() as con: p = con.execute("SELECT min_quantity,max_quantity FROM products WHERE id=?", (user["awaiting_product_id"],)).fetchone()
            if p: await message.answer(tr(uid, "service_quantity_ask", min=p["min_quantity"] or "…", max=p["max_quantity"] or "…"))
            return
        with db() as con: p = con.execute("SELECT * FROM products WHERE id=? AND active=1", (user["awaiting_product_id"],)).fetchone()
        if not p:
            await message.answer(tr(uid, "empty")); return
        try: extra_fields = json.loads(user["awaiting_data"] or "{}").get("values", {})
        except (json.JSONDecodeError, AttributeError): extra_fields = {}
        extra_fields.update({"link": user["awaiting_link"] or "", "quantity": quantity})
        await show_provider_checkout(message, user, p, extra_fields); return
    if mode not in (None, "topup", "support", "supplier"):
        with db() as con: con.execute("UPDATE users SET awaiting=NULL WHERE id=?", (uid,))
    # A number is accepted as a top-up amount when the wallet flow is active.
    try:
        amount = float(text.replace(",", "."))
        if amount <= 0: raise ValueError
    except ValueError:
        amount = None
    if mode == "topup" and amount is None:
        await message.answer(tr(uid, "bad_amount")); return
    if amount is not None and mode in (None, "topup"):
        with db() as con:
            con.execute("INSERT INTO requests(user_id,kind,amount,created_at) VALUES(?,'topup',?,?)", (uid, amount, datetime.now(timezone.utc).isoformat()))
            con.execute("UPDATE users SET awaiting=CASE WHEN awaiting_product_id IS NOT NULL AND awaiting_data IS NOT NULL THEN 'provider_checkout' ELSE NULL END WHERE id=?", (uid,))
        await message.answer(tr(uid, "topup_sent"))
        for admin in ADMIN_IDS:
            try: await bot.send_message(admin, tr(uid, "topup_notice", uid=uid, amount=amount))
            except Exception: logging.exception("Could not notify admin %s", admin)
        return
    kind = mode if mode in ("support", "supplier") else "support"
    with db() as con:
        con.execute("INSERT INTO requests(user_id,kind,body,created_at) VALUES(?,?,?,?)", (uid, kind, text, datetime.now(timezone.utc).isoformat()))
        con.execute("UPDATE users SET awaiting=NULL WHERE id=?", (uid,))
    template = "supplier_notice" if kind == "supplier" else "support_notice"
    for admin in ADMIN_IDS:
        try: await bot.send_message(admin, tr(uid, template, uid=uid, text=html.escape(text)))
        except Exception: logging.exception("Could not notify admin %s", admin)
    await message.answer(tr(uid, "supplier_sent" if kind == "supplier" else "support_sent"))


async def main():
    if not BOT_TOKEN:
        raise SystemExit("Set BOT_TOKEN in your environment before starting the bot.")
    init_db()
    bot = Bot(BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
    if os.getenv("WEBHOOK_MODE", "").lower() in ("1", "true", "yes"):
        from aiohttp import web
        external_url = os.getenv("RENDER_EXTERNAL_URL", "").rstrip("/")
        if not external_url:
            raise SystemExit("WEBHOOK_MODE needs RENDER_EXTERNAL_URL.")
        secret = hashlib.sha256(("telegram-webhook:" + BOT_TOKEN).encode()).hexdigest()

        async def health(_request):
            return web.json_response({"status": "ok"})

        async def telegram_update(request):
            supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token", "")
            if not hmac.compare_digest(supplied, secret):
                raise web.HTTPForbidden()
            try: update = Update.model_validate(await request.json())
            except Exception: raise web.HTTPBadRequest(text="Invalid update")
            await dp.feed_update(bot, update)
            return web.Response(text="ok")

        app = web.Application()
        app.router.add_get("/", health)
        app.router.add_post("/telegram", telegram_update)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "0.0.0.0", int(os.getenv("PORT", "10000")))
        await site.start()
        await bot.set_webhook(f"{external_url}/telegram", secret_token=secret, allowed_updates=dp.resolve_used_update_types())
        logging.info("Telegram webhook server started")
        try: await asyncio.Event().wait()
        finally:
            await runner.cleanup()
            await bot.session.close()
    else:
        await dp.start_polling(bot)


if __name__ == "__main__":
    asyncio.run(main())
