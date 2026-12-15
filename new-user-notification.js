function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
}

export function resolveNewUserNotificationChatId(config = {}, environmentValue = "", legacyChannelValue = "") {
    if (config?.enabled === false) return "";
    return String(config?.chatId || config?.channel || environmentValue || legacyChannelValue || "").trim();
}

export function mergeNewUserNotificationChannelConfig(existing = {}, override = {}) {
    const current = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
    const bundled = override && typeof override === "object" && !Array.isArray(override) ? override : {};
    return { ...current, ...bundled };
}

export function buildNewUserNotificationMessage({ botName = "QahTan Plus", userId, accountCode, displayName, username, registeredAt } = {}) {
    const numericId = String(userId ?? "");
    const safeId = /^\d+$/.test(numericId) ? numericId : "";
    const name = String(displayName ?? "").trim() || "مستخدم جديد";
    const shownUsername = String(username ?? "").trim().replace(/^@/, "");
    const profileLink = safeId ? `tg://user?id=${safeId}` : "https://t.me/";
    const safeTime = registeredAt ? escapeHtml(registeredAt) : "غير متاح";

    return [
        "🔔✨ <b>تسجيل مستخدم جديد</b> ✨🔔",
        "━━━━━━━━━━━━━━━━━━",
        `🤖 <b>البوت:</b> ${escapeHtml(botName)}`,
        `👤 <b>الاسم:</b> <a href=\"${profileLink}\">${escapeHtml(name)}</a>`,
        `🔗 <b>اسم المستخدم:</b> ${shownUsername ? `@${escapeHtml(shownUsername)}` : "غير متوفر"}`,
        `🆔 <b>رقم الحساب:</b> <code>${escapeHtml(accountCode || "غير متوفر")}</code>`,
        `🪪 <b>Telegram ID:</b> <code>${escapeHtml(safeId || numericId || "غير متوفر")}</code>`,
        `🕒 <b>وقت التسجيل:</b> ${safeTime}`,
    ].join("\n");
}
