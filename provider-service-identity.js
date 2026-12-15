export function providerServiceIdentityKey(providerServiceId, providerVariantId = "") {
    const serviceKey = String(providerServiceId ?? "");
    const variantKey = String(providerVariantId ?? "");
    return serviceKey ? JSON.stringify([serviceKey, variantKey]) : "";
}

export function findProviderService(services, providerId, providerServiceId, providerVariantId = "") {
    const providerKey = String(providerId ?? "");
    const serviceKey = String(providerServiceId ?? "");
    const variantKey = String(providerVariantId ?? "");
    if (!providerKey || !serviceKey) return undefined;
    return services.find(service =>
        String(service?.providerId ?? "") === providerKey &&
        String(service?.providerServiceId ?? "") === serviceKey &&
        String(service?.providerVariantId ?? "") === variantKey
    );
}
