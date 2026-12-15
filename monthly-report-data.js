import { isCancelledOrder, isCompletedOrder, isFailedOrder, summarizeOrders } from "./admin-statistics.js";

const REPORT_TIME_ZONE = "Asia/Riyadh";

export function monthKeyForDate(date = new Date(), timeZone = REPORT_TIME_ZONE) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}`;
}

export function monthLabelForKey(monthKey, locale = "ar-SA", timeZone = REPORT_TIME_ZONE) {
    const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey));
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) throw new Error("صيغة الشهر غير صحيحة");
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 15, 12));
    return new Intl.DateTimeFormat(locale, { timeZone, year: "numeric", month: "long" }).format(date);
}

function orderMonthKey(order, timeZone) {
    const date = new Date(order?.createdAt ?? "");
    if (!Number.isFinite(date.getTime())) return null;
    return monthKeyForDate(date, timeZone);
}

function providerIdForOrder(order, servicesById) {
    const direct = order?.providerId;
    if (direct !== undefined && direct !== null && direct !== "") return String(direct);
    const service = servicesById.get(String(order?.serviceId));
    const fallback = service?.providerId;
    return fallback !== undefined && fallback !== null && fallback !== "" ? String(fallback) : null;
}

function quantityOf(order) {
    const value = Number(order?.quantity);
    return Number.isFinite(value) && value > 0 ? value : 0;
}

function statusCounts(orders) {
    return orders.reduce((counts, order) => {
        if (isCompletedOrder(order)) counts.completed += 1;
        else if (isCancelledOrder(order)) counts.cancelled += 1;
        else if (isFailedOrder(order)) counts.failed += 1;
        else counts.pending += 1;
        return counts;
    }, { completed: 0, cancelled: 0, failed: 0, pending: 0 });
}

/** Builds monthly financial and workload totals in the bot's stored base currency. */
export function buildMonthlyReportData({
    orders = [], services = [], providers = [], monthKey = monthKeyForDate(),
    getProviderCost = order => Number(order?.providerCost ?? 0), timeZone = REPORT_TIME_ZONE,
} = {}) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthKey))) throw new Error("صيغة الشهر غير صحيحة");
    const servicesById = new Map(services.map(service => [String(service.id), service]));
    const monthlyOrders = orders.filter(order => orderMonthKey(order, timeZone) === monthKey);
    const summary = summarizeOrders(monthlyOrders, services, getProviderCost);
    const byProvider = new Map();
    for (const provider of providers) byProvider.set(String(provider.id), provider);
    for (const order of monthlyOrders) {
        const providerId = providerIdForOrder(order, servicesById);
        if (providerId && !byProvider.has(providerId)) byProvider.set(providerId, { id: providerId, name: `المزوّد #${providerId}`, missing: true });
    }

    const providerDetails = [...byProvider.entries()]
        .sort((a, b) => String(a[1]?.name ?? a[0]).localeCompare(String(b[1]?.name ?? b[0]), "ar"))
        .map(([providerId, provider]) => {
            const providerOrders = monthlyOrders.filter(order => providerIdForOrder(order, servicesById) === providerId);
            const providerStats = summary.providers.get(providerId) ?? summarizeOrders([], [], getProviderCost).total;
            const serviceGroups = new Map();
            for (const order of providerOrders) {
                const serviceKey = String(order.serviceId ?? "غير معروف");
                if (!serviceGroups.has(serviceKey)) serviceGroups.set(serviceKey, []);
                serviceGroups.get(serviceKey).push(order);
            }
            const serviceDetails = [...serviceGroups.entries()].map(([serviceId, serviceOrders]) => {
                const service = servicesById.get(serviceId);
                const counts = statusCounts(serviceOrders);
                const financials = summarizeOrders(serviceOrders, service ? [service] : [], getProviderCost).total;
                const completedQuantity = serviceOrders.reduce((total, order) => total + (isCompletedOrder(order) && !order?.refundedAt ? quantityOf(order) : 0), 0);
                return {
                    serviceId,
                    serviceName: service?.name ?? serviceOrders[0]?.serviceName ?? `خدمة #${serviceId}`,
                    platform: service?.platform ?? serviceOrders[0]?.platform ?? "غير محدد",
                    counts,
                    completedQuantity,
                    ...financials,
                };
            }).sort((a, b) => String(a.serviceName).localeCompare(String(b.serviceName), "ar"));
            const completedQuantity = providerOrders.reduce((total, order) => total + (isCompletedOrder(order) && !order?.refundedAt ? quantityOf(order) : 0), 0);
            return {
                providerId,
                provider,
                orders: providerOrders,
                counts: statusCounts(providerOrders),
                completedQuantity,
                stats: providerStats,
                services: serviceDetails,
            };
        });

    const providerlessOrders = monthlyOrders.filter(order => !providerIdForOrder(order, servicesById));
    return {
        monthKey,
        monthLabel: monthLabelForKey(monthKey, "ar-SA", timeZone),
        timeZone,
        orders: monthlyOrders,
        counts: statusCounts(monthlyOrders),
        completedQuantity: monthlyOrders.reduce((total, order) => total + (isCompletedOrder(order) && !order?.refundedAt ? quantityOf(order) : 0), 0),
        stats: summary.total,
        services,
        providers: providerDetails,
        providerlessOrders,
        providerlessStats: summarizeOrders(providerlessOrders, services, getProviderCost).total,
        getProviderCost,
    };
}
