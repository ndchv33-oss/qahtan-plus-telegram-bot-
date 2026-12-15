export function ordersAfterStatisticsReset(orders = [], resetAt = "") {
    const source = Array.isArray(orders) ? orders : [];
    const cutoff = Date.parse(String(resetAt ?? ""));
    if (!Number.isFinite(cutoff)) return source;
    return source.filter(order => {
        const createdAt = Date.parse(String(order?.createdAt ?? ""));
        return Number.isFinite(createdAt) && createdAt >= cutoff;
    });
}

export function usersSinceStatisticsReset(currentUserCount, baselineUserCount = 0) {
    const current = Number(currentUserCount);
    const baseline = Number(baselineUserCount);
    const safeCurrent = Number.isFinite(current) ? Math.max(0, Math.floor(current)) : 0;
    const safeBaseline = Number.isFinite(baseline) ? Math.max(0, Math.floor(baseline)) : 0;
    return Math.max(0, safeCurrent - safeBaseline);
}

export function resetOrderStatistics(store, resetAt = new Date().toISOString()) {
    if (!store || typeof store !== "object" || Array.isArray(store)) throw new TypeError("store must be an object");
    const removedOrderCount = Array.isArray(store.orders) ? store.orders.length : 0;
    store.orders = [];
    store.adminStatsResetAt = String(resetAt);
    store.adminStatsResetUserCount = Object.keys(store.users && typeof store.users === "object" ? store.users : {}).length;
    return removedOrderCount;
}
