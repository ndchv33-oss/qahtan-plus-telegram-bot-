const RASHQ_PLATFORMS = new Set(["telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "whatsapp", "snapchat", "kick", "najm", "other"]);
const USER_PLATFORM_BROWSERS = new Set(["telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "whatsapp", "snapchat", "kick"]);
const RASHQ_PLATFORM_MENU_ORDER = ["telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "whatsapp", "other"];

/** Lists only user-facing rashq sections that have at least one active service. */
export function availableRashqPlatforms(services, belongsToPlatform) {
    return RASHQ_PLATFORM_MENU_ORDER.filter(platform =>
        services.some(service => service?.active === true && belongsToPlatform(service, platform))
    );
}

/** Gives social/rashq services priority over provider metadata such as programmingCategory. */
export function rashqServiceBackCallback(service) {
    const platform = String(service?.platform ?? "").toLowerCase();
    if (!RASHQ_PLATFORMS.has(platform)) return null;
    return USER_PLATFORM_BROWSERS.has(platform) ? `platform_${platform}` : "new_order";
}

/** Uses the digital-product order flow for activations and fixed/package products. */
export function serviceOrderCallbackData(service, { aiActivation = false, game = false, card = false, subscription = false, telegramPackage = false, fixedProduct = false } = {}) {
    const usesDigitalFlow = aiActivation || service?.inventoryFulfillment === true || game || card || subscription || telegramPackage || fixedProduct;
    return `${usesDigitalFlow ? "user_service" : "start_order"}_${service?.id}`;
}
