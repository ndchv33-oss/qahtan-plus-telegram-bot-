import { isCompletedOrder, summarizeOrders } from "./admin-statistics.js";

function dateParts(value, timeZone) {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
    return Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
}

function dayKeyFor(value, timeZone) {
    const { year, month, day } = dateParts(value, timeZone);
    return `${year}-${month}-${day}`;
}

function monthKeyFor(value, timeZone) {
    const { year, month } = dateParts(value, timeZone);
    return `${year}-${month}`;
}

function previousDayKey(key) {
    const [year, month, day] = key.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

function previousMonthKey(key) {
    const [year, month] = key.split("-").map(Number);
    return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
}

function orderPeriodKey(order, mode, timeZone) {
    const raw = order?.createdAt ?? order?.created_at ?? order?.date;
    if (!raw) return "";
    const date = new Date(raw);
    if (!Number.isFinite(date.getTime())) return "";
    return mode === "day" ? dayKeyFor(date, timeZone) : monthKeyFor(date, timeZone);
}

function statsFor(orders, services, getProviderCost) {
    return summarizeOrders(orders, services, getProviderCost).total;
}

function completedServiceProfit(orders, services, getProviderCost, timeZone, currentMonthKey) {
    const servicesById = new Map(services.map(service => [String(service.id), service]));
    const grouped = new Map();
    for (const order of orders) {
        if (!isCompletedOrder(order) || order.refundedAt || orderPeriodKey(order, "month", timeZone) !== currentMonthKey) continue;
        const key = String(order.serviceId ?? "unknown");
        const service = servicesById.get(key);
        const providerId = order.providerId ?? service?.providerId ?? null;
        const sales = Number(order.cost) || 0;
        const supplierCost = Math.max(0, Number(getProviderCost(order, providerId)) || 0);
        const row = grouped.get(key) ?? { serviceId: order.serviceId, serviceName: service?.name ?? `خدمة #${order.serviceId ?? "؟"}`, orders: 0, sales: 0, providerCost: 0, profit: 0 };
        row.orders += 1;
        row.sales += sales;
        row.providerCost += supplierCost;
        row.profit += sales - supplierCost;
        grouped.set(key, row);
    }
    return [...grouped.values()].sort((a, b) => b.profit - a.profit || b.sales - a.sales).slice(0, 5);
}

/** Financial snapshots for current and previous Riyadh day/month, plus profitable services. */
export function buildFinanceDashboard({ orders = [], services = [], getProviderCost = order => Number(order?.providerCost) || 0, now = new Date(), timeZone = "Asia/Riyadh" } = {}) {
    const todayKey = dayKeyFor(now, timeZone);
    const yesterdayKey = previousDayKey(todayKey);
    const monthKey = monthKeyFor(now, timeZone);
    const previousMonth = previousMonthKey(monthKey);
    const periods = (mode, key) => {
        const currentOrders = orders.filter(order => orderPeriodKey(order, mode, timeZone) === key);
        const currentStats = statsFor(currentOrders, services, getProviderCost);
        const previousKey = mode === "day" ? previousDayKey(key) : previousMonthKey(key);
        const previousOrders = orders.filter(order => orderPeriodKey(order, mode, timeZone) === previousKey);
        return { key, stats: currentStats, previous: { key: previousKey, stats: statsFor(previousOrders, services, getProviderCost) } };
    };
    return {
        timeZone,
        today: periods("day", todayKey),
        yesterday: periods("day", yesterdayKey),
        month: periods("month", monthKey),
        previousMonth: periods("month", previousMonth),
        topServices: completedServiceProfit(orders, services, getProviderCost, timeZone, monthKey),
    };
}
