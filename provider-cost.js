export function calculateProviderCost(unitRateBase, quantity, { perUnit = false, fixedPrice = false } = {}) {
    const rate = Number(unitRateBase);
    const count = Number(quantity);
    if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(count) || count < 0) return Number.NaN;
    const raw = perUnit ? rate * count : fixedPrice ? rate : rate * count / 1000;
    return Math.round((raw + Number.EPSILON) * 10000) / 10000;
}

const FIXED_PRICE_PLATFORMS = new Set([
    "games", "cards", "subscriptions", "telegram_accounts", "telegram_stars",
    "telegram_premium_3m", "telegram_premium_6m",
]);

function explicitPricingMode(value) {
    const text = String(value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!text) return "";
    if (/1000|1k|thousand|ألف|الف/.test(text)) return "per_1000";
    if (/activation|تفعيل|per_unit|per_item|per_code|per_account|each_unit|each_item|^unit$|^item$|^code$/.test(text)) return "per_unit";
    if (/fixed|package|pack|per_order|per_service|transaction|باقة|طلب|خدمة|سعر_كامل/.test(text)) return "fixed";
    return "";
}

/** Resolve the provider's billing unit; explicit provider metadata wins over safe category defaults. */
export function resolveProviderPricingMode({ explicitMode, platform, aiActivation = false, telegramPackage = false, providerScope = "" } = {}) {
    const explicit = explicitPricingMode(explicitMode);
    if (explicit) return explicit;
    if (aiActivation) return "per_unit";
    const normalizedPlatform = String(platform ?? "").trim().toLowerCase();
    if (telegramPackage || FIXED_PRICE_PLATFORMS.has(normalizedPlatform) || String(providerScope).toLowerCase() === "digital") return "fixed";
    return "per_1000";
}

export function saleCoversProviderCost(salePrice, providerCost, epsilon = 1e-8) {
    const sale = Number(salePrice);
    const supplier = Number(providerCost);
    return Number.isFinite(sale) && Number.isFinite(supplier) && sale + epsilon >= supplier;
}
