import { classifyProviderService } from "./platform-classifier.js";

export function isSubscriptionCatalogService(service) {
    if (!service || typeof service !== "object") return false;
    const input = {
        platform: service.platform,
        category: service.category,
        type: service.serviceType,
        name: service.name,
        service: service.description,
    };
    const classified = classifyProviderService(input);
    if (classified === "subscriptions") return true;
    if (["games", "cards", "instagram", "facebook", "tiktok", "youtube", "twitter", "telegram", "threads", "whatsapp", "snapchat", "kick"].includes(classified)) return false;
    const text = [service.name, service.description, service.category, service.serviceType]
        .map(value => String(value ?? "").toLowerCase())
        .join(" ");
    return /\b(?:software|apps?|applications?|license|licence|office\s*365|microsoft\s*365|adobe|photoshop|premiere|windows|antivirus|vpn|spotify|youtube\s*premium|capcut|zoom|grammarly|duolingo|discord\s*nitro)\b|برامج|اشتراك(?:ات)?\s*(?:البرامج|التطبيقات)|تطبيقات|رخصة|ترخيص|ويندوز|مايكروسوفت|أدوبي|فوتوشوب|كاسبر|مكافح\s*الفيروسات/i.test(text);
}
