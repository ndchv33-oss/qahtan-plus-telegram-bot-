const COMPLETED_STATUSES = new Set(["completed", "complete", "delivered", "مكتمل", "success", "successful", "done", "تم_التنفيذ", "ناجح"]);
const CANCELLED_STATUSES = new Set(["canceled", "cancelled", "canceled_by_user", "cancelled_by_user", "canceled_by_admin", "cancelled_by_admin", "user_canceled", "user_cancelled", "ملغى", "ملغي"]);
const FAILED_STATUSES = new Set(["failed", "failure", "error", "فشل", "فاشل", "فاشلة"]);

function normalizedStatus(order) {
    return String(order?.status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}
export function isCompletedOrder(order) {
    return COMPLETED_STATUSES.has(normalizedStatus(order));
}
export function isCancelledOrder(order) {
    return CANCELLED_STATUSES.has(normalizedStatus(order));
}
export function isFailedOrder(order) {
    return FAILED_STATUSES.has(normalizedStatus(order));
}

function amount(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}
function providerIdFor(order, services) {
    if (order?.providerId !== undefined && order?.providerId !== null && order.providerId !== "") return String(order.providerId);
    const service = services.get(String(order?.serviceId));
    const id = service?.providerId;
    return id !== undefined && id !== null && id !== "" ? String(id) : null;
}
function sectionFor(order, services) {
    const service = services.get(String(order?.serviceId));
    return String(order?.platform ?? service?.platform ?? "other").trim() || "other";
}
function blankStats() {
    return { total: 0, completed: 0, cancelled: 0, failed: 0, pending: 0, providerOrders: 0, providerIds: new Set(), completedSales: 0, completedProviderCost: 0, estimatedProfit: 0, refunded: 0 };
}
function addOrder(stats, order, providerId, getProviderCost) {
    stats.total += 1;
    const complete = isCompletedOrder(order);
    if (complete) stats.completed += 1;
    else if (isCancelledOrder(order)) stats.cancelled += 1;
    else if (isFailedOrder(order)) stats.failed += 1;
    else stats.pending += 1;

    if (providerId) {
        stats.providerOrders += 1;
        stats.providerIds.add(providerId);
    }
    if (order?.refundedAt) stats.refunded += amount(order.cost);
    if (complete && !order?.refundedAt) {
        const sales = amount(order.cost);
        const cost = Math.max(0, amount(getProviderCost(order, providerId)));
        stats.completedSales += sales;
        stats.completedProviderCost += cost;
        stats.estimatedProfit += sales - cost;
    }
}
function finalize(stats) {
    const { providerIds, ...result } = stats;
    result.providerCount = providerIds.size;
    return result;
}

/** Aggregate raw stored amounts (the bot's base currency); convert only for display. */
export function summarizeOrders(orders = [], serviceList = [], getProviderCost = order => amount(order?.providerCost)) {
    const services = new Map(serviceList.map(service => [String(service.id), service]));
    const total = blankStats();
    const sections = new Map();
    const providers = new Map();
    for (const order of orders) {
        const providerId = providerIdFor(order, services);
        const section = sectionFor(order, services);
        addOrder(total, order, providerId, getProviderCost);
        if (!sections.has(section)) sections.set(section, blankStats());
        addOrder(sections.get(section), order, providerId, getProviderCost);
        if (providerId) {
            if (!providers.has(providerId)) providers.set(providerId, blankStats());
            addOrder(providers.get(providerId), order, providerId, getProviderCost);
        }
    }
    return {
        total: finalize(total),
        sections: new Map([...sections].map(([key, stats]) => [key, finalize(stats)])),
        providers: new Map([...providers].map(([key, stats]) => [key, finalize(stats)])),
    };
}
