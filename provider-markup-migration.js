const MARKUP_FIELDS = ["markupPercent", "gameMarkupPercent", "digitalMarkupPercent", "aiMarkupPercent"];

/**
 * Existing databases may contain legacy automatic markup percentages. Reset
 * those exactly once so the first startup after the upgrade prices imported
 * services at provider cost. Later explicit admin changes are preserved.
 */
export function resetLegacyProviderMarkups(store) {
    if (!store || typeof store !== "object" || Array.isArray(store)) {
        throw new TypeError("store must be an object");
    }
    if (store.providerPriceOnlyInitialized === true) return false;
    for (const field of MARKUP_FIELDS) store[field] = 0;
    store.providerPriceOnlyInitialized = true;
    return true;
}

/** Unlock legacy AI provider prices once so they can be recalculated from raw provider rates. */
export function unlockLegacyAiProviderPrices(services, isAiActivationService) {
    if (!Array.isArray(services) || typeof isAiActivationService !== "function") return 0;
    let unlocked = 0;
    for (const service of services) {
        if (!service?.providerId || !isAiActivationService(service)) continue;
        if (service.priceLocked === true || service.markupLocked === true) unlocked++;
        service.priceLocked = false;
        service.markupLocked = false;
    }
    return unlocked;
}
