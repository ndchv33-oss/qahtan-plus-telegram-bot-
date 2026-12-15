function oneLine(value, fallback) {
    const text = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
    return text || fallback;
}

export function maskPurchaseCustomerId(value) {
    const id = String(value ?? "").trim();
    if (!id) return "غير معروف";
    return id.length > 4 ? `${id.slice(0, 6)}••••` : "••••";
}

export function buildPurchaseNotificationMessage({ category, serviceName, orderId, quantity, priceUsd, customerId } = {}) {
    const amount = Number(priceUsd);
    const shownPrice = Number.isFinite(amount) ? String(amount) : "0";
    return [
        "✅ - عملية شراء جديدة 🔥.",
        "┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
        `🎬 - القسم: ${oneLine(category, "خدمات أخرى")}`,
        `✅ - الخدمة: ${oneLine(serviceName, "خدمة غير معروفة")}`,
        `🆔 - رقم الطلب: ${oneLine(orderId, "غير معروف")}`,
        `⚜ - العدد المطلوب: ${oneLine(quantity, "1")}`,
        `💰 - سعر الطلب: ${shownPrice}$   ${shownPrice} 💲`,
        "┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
        `👤 - العميل: ${maskPurchaseCustomerId(customerId)}`,
        "🔗︙الرابط: مخفي 🔒",
    ].join("\n");
}

export function purchaseChannelButtons(botUsername) {
    const username = String(botUsername ?? "").replace(/^@/, "").trim();
    if (!/^[A-Za-z0-9_]{5,32}$/.test(username)) throw new Error("invalid_bot_username");
    const base = `https://t.me/${username}`;
    return [
        [{ text: "🛒 طلب خدمة", url: `${base}?start=ORDER` }],
        [{ text: "🌐 خدمات البوت", url: `${base}?start=BOT` }],
    ];
}
