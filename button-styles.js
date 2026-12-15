const TELEGRAM_BUTTON_STYLES = new Set(["primary", "success", "danger"]);

export function isAdminHomeKeyboard(replyMarkup) {
    if (!Array.isArray(replyMarkup?.inline_keyboard)) return false;
    const callbacks = new Set(replyMarkup.inline_keyboard.flatMap(row =>
        Array.isArray(row) ? row.map(button => String(button?.callback_data ?? "")) : []));
    return ["admin_stats", "payment_accounts_admin", "main_menu_sections_admin"].every(callback => callbacks.has(callback));
}

export function isAdminManagementKeyboard(replyMarkup) {
    if (!Array.isArray(replyMarkup?.inline_keyboard)) return false;
    const callbacks = replyMarkup.inline_keyboard.flatMap(row =>
        Array.isArray(row) ? row.map(button => String(button?.callback_data ?? "")) : []);
    if (isAdminHomeKeyboard(replyMarkup)) return true;
    const exactAdminActions = new Set([
        "admin_panel", "payment_accounts_admin", "main_menu_sections_admin", "sub_button_styles_admin",
        "mandatory_channels", "user_button_colors_admin", "rashq_add", "ai_activation_add", "service_list", "service_delete",
        "tools_admin", "admin_create_card",
    ]);
    const adminPrefixes = [
        "admin_", "provider_", "button_", "button_screen_", "sub_button_", "payment_account_",
        "user_button_color_", "manual_ai_stock_", "manual_ai_service_delete_", "tool_admin_", "markup_", "game_markup_",
        "digital_markup_", "ai_markup_", "reward_", "maintenance_",
    ];
    const adminAccountActions = new Set(["account_add", "account_withdraw", "account_ban", "account_unban", "account_admin"]);
    const adminServiceAction = /^service_(?:list|delete|edit|info|status|price|admin|activate|deactivate|category|provider)(?:_|$)/;
    return callbacks.some(callback => exactAdminActions.has(callback)
        || adminPrefixes.some(prefix => callback.startsWith(prefix))
        || adminAccountActions.has(callback)
        || adminServiceAction.test(callback));
}

/** Apply one of Telegram Bot API 9.4's predefined styles to all keyboard buttons. */
export function withButtonStyle(replyMarkup, style) {
    if (!replyMarkup || typeof replyMarkup !== "object")
        return replyMarkup;

    const useGlobalStyle = TELEGRAM_BUTTON_STYLES.has(style);
    const hasDefaultOverride = ["inline_keyboard", "keyboard"].some(key =>
        Array.isArray(replyMarkup[key]) && replyMarkup[key].some(row =>
            Array.isArray(row) && row.some(button => button && typeof button === "object" && button.style === "default")));
    if (!useGlobalStyle && !hasDefaultOverride) return replyMarkup;

    const styled = structuredClone(replyMarkup);
    for (const keyboardType of ["inline_keyboard", "keyboard"]) {
        const rows = styled[keyboardType];
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
            if (!Array.isArray(row)) continue;
            for (const button of row) {
                if (!button || typeof button !== "object") continue;
                if (Object.hasOwn(button, "style")) {
                    if (button.style === "default") delete button.style;
                    continue;
                }
                if (useGlobalStyle) button.style = style;
            }
        }
    }
    return styled;
}

const SUBBUTTON_RULES = [
    { category: "paid", text: /تم\s*الدفع|إرسال\s*إثبات|إثبات\s*الدفع|اثبات\s*الدفع/u, callback: /paid|proof/i },
    { category: "back", text: /رجوع|عودة|العودة|للخلف|القائمة الرئيسية/u, callback: /^(?:user_main_menu|admin_panel)$/i },
    { category: "pagination", text: /السابق|التالي/u, callback: /_page_|pagination/i },
    { category: "cancel", text: /إلغاء|الغاء|رفض|حذف/u, callback: /cancel|reject|delete/i },
    { category: "confirm", text: /تأكيد|شراء|موافقة|اعتماد/u, callback: /confirm|purchase|approve/i },
];

function subButtonCategory(button) {
    const text = String(button.text ?? "");
    const callback = String(button.callback_data ?? "");
    return SUBBUTTON_RULES.find(rule => rule.text.test(text) || rule.callback.test(callback))?.category;
}

/** Apply saved semantic colors to common subbuttons; explicit per-button styles win. */
export function withSubButtonStyles(replyMarkup, styles = {}) {
    if (!replyMarkup || typeof replyMarkup !== "object" || !styles || typeof styles !== "object")
        return replyMarkup;
    const hasActiveStyle = SUBBUTTON_RULES.some(({ category }) =>
        TELEGRAM_BUTTON_STYLES.has(styles[category]) || styles[category] === "default");
    if (!hasActiveStyle) return replyMarkup;

    const styled = structuredClone(replyMarkup);
    for (const keyboardType of ["inline_keyboard", "keyboard"]) {
        const rows = styled[keyboardType];
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
            if (!Array.isArray(row)) continue;
            for (const button of row) {
                if (!button || typeof button !== "object" || Object.hasOwn(button, "style")) continue;
                const category = subButtonCategory(button);
                const style = category ? styles[category] : undefined;
                if (TELEGRAM_BUTTON_STYLES.has(style) || style === "default") button.style = style;
            }
        }
    }
    return styled;
}

/** Apply per-screen, per-button styles using each button's flattened keyboard position. */
export function withScreenButtonStyles(replyMarkup, styleOverrides = {}) {
    if (!replyMarkup || typeof replyMarkup !== "object" || !styleOverrides || typeof styleOverrides !== "object")
        return replyMarkup;
    const hasActiveStyle = Object.values(styleOverrides).some(style =>
        TELEGRAM_BUTTON_STYLES.has(style) || style === "default");
    if (!hasActiveStyle) return replyMarkup;

    const styled = structuredClone(replyMarkup);
    let index = 0;
    for (const keyboardType of ["inline_keyboard", "keyboard"]) {
        const rows = styled[keyboardType];
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
            if (!Array.isArray(row)) continue;
            for (const button of row) {
                if (!button || typeof button !== "object") continue;
                const style = styleOverrides[index];
                if (TELEGRAM_BUTTON_STYLES.has(style) || style === "default") button.style = style;
                index += 1;
            }
        }
    }
    return styled;
}

/** Remove private fallback metadata before sending a keyboard to Telegram. */
export function cleanButtonFallbackMetadata(replyMarkup) {
    if (!replyMarkup || typeof replyMarkup !== "object") return replyMarkup;
    const cleaned = structuredClone(replyMarkup);
    for (const keyboardType of ["inline_keyboard", "keyboard"]) {
        const rows = cleaned[keyboardType];
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
            if (!Array.isArray(row)) continue;
            for (const button of row) {
                if (button && typeof button === "object") delete button.__fallback_text;
            }
        }
    }
    return cleaned;
}

/** Restore the standard emoji label when Telegram rejects a custom button icon. */
export function withButtonEmojiFallback(replyMarkup) {
    if (!replyMarkup || typeof replyMarkup !== "object") return replyMarkup;
    const fallback = structuredClone(replyMarkup);
    for (const keyboardType of ["inline_keyboard", "keyboard"]) {
        const rows = fallback[keyboardType];
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
            if (!Array.isArray(row)) continue;
            for (const button of row) {
                if (!button || typeof button !== "object") continue;
                if (button.icon_custom_emoji_id && typeof button.__fallback_text === "string") button.text = button.__fallback_text;
                delete button.icon_custom_emoji_id;
                delete button.__fallback_text;
            }
        }
    }
    return fallback;
}
