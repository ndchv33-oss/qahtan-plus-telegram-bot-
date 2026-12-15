function normalizedText(value) {
    return String(value ?? "").normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s_]+/gu, "").trim();
}

function normalizedFields(service) {
    const values = service?.requiredFields ?? service?.parameters ?? service?.fields ?? [];
    const list = Array.isArray(values) ? values : Object.keys(values ?? {});
    return list.map(value => typeof value === "object" ? value?.name ?? value?.key ?? value?.field ?? value?.id ?? "" : value)
        .map(value => normalizedText(value))
        .filter(Boolean)
        .sort();
}

export function servicesAreFailoverCompatible(primary, candidate) {
    if (!primary || !candidate) return false;
    if (String(primary.id) === String(candidate.id)) return false;
    if (String(primary.providerId) === String(candidate.providerId)) return false;
    if (normalizedText(primary.name) !== normalizedText(candidate.name)) return false;
    if (normalizedText(primary.platform) !== normalizedText(candidate.platform)) return false;
    if (normalizedText(primary.programmingCategory) !== normalizedText(candidate.programmingCategory)) return false;
    if (normalizedText(primary.gameKey) !== normalizedText(candidate.gameKey)) return false;
    if (JSON.stringify(normalizedFields(primary)) !== JSON.stringify(normalizedFields(candidate))) return false;
    return true;
}

/** Only compatible, active alternatives that fit the requested quantity and remain at or below the sale price. */
export function findProviderFallbacks({ primary, services = [], providers = [], quantity, customerPrice, providerCostFor }) {
    const providerById = new Map(providers.map(provider => [String(provider.id), provider]));
    const candidates = [];
    for (const service of services) {
        if (!servicesAreFailoverCompatible(primary, service)) continue;
        const provider = providerById.get(String(service.providerId));
        if (!provider || provider.active === false || provider.healthStatus === "unavailable") continue;
        if (service.active !== true || service.manualDisabled === true || service.inventoryFulfillment) continue;
        if (!service.providerServiceId) continue;
        const min = Math.max(1, Number(service.min ?? 1));
        const max = Number(service.max ?? 0);
        if (!Number.isFinite(Number(quantity)) || Number(quantity) < min || (max > 0 && Number(quantity) > max)) continue;
        const providerCost = Number(providerCostFor(service, quantity));
        if (!Number.isFinite(providerCost) || providerCost < 0 || providerCost > Number(customerPrice) + 1e-8) continue;
        candidates.push({ service, provider, providerCost });
    }
    return candidates.sort((a, b) => a.providerCost - b.providerCost || String(a.provider.name ?? "").localeCompare(String(b.provider.name ?? "")) || Number(a.provider.id) - Number(b.provider.id));
}
