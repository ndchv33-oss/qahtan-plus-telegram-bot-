const PROVIDER_FAILURE_STATUSES = new Set([
    "failed",
    "failure",
    "error",
    "canceled",
    "cancelled",
    "rejected",
    "declined",
    "denied",
    "provider_error",
    "request_rejected",
    "order_rejected",
    "rejected_by_provider",
    "refused",
]);

export function normalizeOrderStatus(status) {
    return String(status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function isProviderFailureStatus(status) {
    const normalized = normalizeOrderStatus(status);
    return PROVIDER_FAILURE_STATUSES.has(normalized) || /(?:^|_)(?:failed|failure|rejected|declined|denied|cancelled|canceled|refused|error)(?:$|_)/.test(normalized);
}

export function isRefundableOrder(order) {
    return Boolean(order) && !order.refundedAt && isProviderFailureStatus(order.status);
}

export { PROVIDER_FAILURE_STATUSES };
