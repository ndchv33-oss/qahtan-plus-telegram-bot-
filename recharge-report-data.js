import { monthKeyForDate, monthLabelForKey } from "./monthly-report-data.js";

function numericAmount(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function classifyRechargeStatus(status) {
    const value = String(status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (["approved", "confirmed", "complete", "completed", "success", "successful"].includes(value)) return "approved";
    if (["rejected", "failed", "failure", "verification_failed", "cancelled", "canceled", "expired"].includes(value)) return "rejected";
    if (value.startsWith("pending") || ["confirming", "processing", "under_review"].includes(value)) return "pending";
    return "other";
}

const STATUS_LABELS = { approved: "مقبول / تم الشحن", pending: "قيد المراجعة أو التأكيد", rejected: "مرفوض / فشل التحقق", other: "حالة أخرى" };
function userLabelOf(userId, getUserLabel) {
    if (typeof getUserLabel === "function") {
        try { return String(getUserLabel(userId) ?? "—"); }
        catch { return "—"; }
    }
    const value = String(userId ?? "");
    return value.length > 5 ? `${value.slice(0, 3)}•••${value.slice(-2)}` : value || "—";
}
function compareDatesDescending(left, right) {
    const a = Date.parse(left ?? "");
    const b = Date.parse(right ?? "");
    if (!Number.isFinite(a)) return Number.isFinite(b) ? 1 : 0;
    if (!Number.isFinite(b)) return -1;
    return b - a;
}

/** Summarizes manual and on-chain recharge records without mixing currencies. */
export function buildRechargeReportData({
    requests = [], monthKey = null, timeZone = "Asia/Riyadh", getMethodLabel = method => String(method ?? "غير معروف"), getUserLabel,
} = {}) {
    if (monthKey !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthKey))) throw new Error("صيغة الشهر غير صحيحة");
    const selected = requests.filter(request => {
        if (!monthKey) return true;
        const date = new Date(request?.createdAt ?? "");
        return Number.isFinite(date.getTime()) && monthKeyForDate(date, timeZone) === monthKey;
    });
    const counts = { total: 0, approved: 0, pending: 0, rejected: 0, other: 0 };
    const currencies = new Map();
    const methods = new Map();
    let approvedBaseAmount = 0;
    const entries = selected.map(request => {
        const status = classifyRechargeStatus(request?.status);
        const currencyCode = String(request?.currency?.code ?? (typeof request?.currency === "string" ? request.currency : "UNKNOWN")).trim().toUpperCase() || "UNKNOWN";
        const currencyLabel = String(request?.currency?.label ?? currencyCode).trim() || currencyCode;
        const method = String(request?.method ?? "unknown").trim() || "unknown";
        const paymentOption = String(request?.paymentOption ?? "").trim();
        let methodLabel = method;
        try { methodLabel = String(getMethodLabel(method) ?? method); } catch { methodLabel = method; }
        if (paymentOption) methodLabel = `${methodLabel} — ${paymentOption}`;
        const amount = numericAmount(request?.amount);
        const baseAmount = numericAmount(request?.baseAmount);
        const receiptAmount = request?.receiptAmount === undefined || request?.receiptAmount === null ? null : numericAmount(request.receiptAmount);
        const entry = {
            id: request?.id ?? "—", userLabel: userLabelOf(request?.userId, getUserLabel),
            amount, receiptAmount, baseAmount, currencyCode, currencyLabel, method, methodLabel, paymentOption,
            status, statusLabel: STATUS_LABELS[status], rejectionReason: String(request?.rejectionReason ?? ""), createdAt: String(request?.createdAt ?? ""),
        };
        counts.total += 1;
        counts[status] += 1;
        if (!currencies.has(currencyCode)) currencies.set(currencyCode, { code: currencyCode, label: currencyLabel, counts: { approved: 0, pending: 0, rejected: 0, other: 0 }, amounts: { approved: 0, pending: 0, rejected: 0, other: 0 } });
        const currency = currencies.get(currencyCode);
        currency.label ||= currencyLabel;
        currency.counts[status] += 1;
        currency.amounts[status] += amount;
        if (!methods.has(method)) methods.set(method, { key: method, label: methodLabel, counts: { approved: 0, pending: 0, rejected: 0, other: 0 }, amountsByCurrency: new Map() });
        const methodGroup = methods.get(method);
        methodGroup.counts[status] += 1;
        if (!methodGroup.amountsByCurrency.has(currencyCode)) methodGroup.amountsByCurrency.set(currencyCode, { code: currencyCode, label: currencyLabel, approved: 0, pending: 0, rejected: 0, other: 0 });
        methodGroup.amountsByCurrency.get(currencyCode)[status] += amount;
        if (status === "approved") approvedBaseAmount += baseAmount;
        return entry;
    }).sort((a, b) => compareDatesDescending(a.createdAt, b.createdAt));

    const methodRows = [...methods.values()].map(item => ({ ...item, amountsByCurrency: [...item.amountsByCurrency.values()] }))
        .sort((a, b) => String(a.label).localeCompare(String(b.label), "ar"));
    const currencyRows = [...currencies.values()].sort((a, b) => a.code.localeCompare(b.code));
    return {
        monthKey: monthKey ? String(monthKey) : null,
        monthLabel: monthKey ? monthLabelForKey(monthKey, "ar-SA", timeZone) : "كامل السجل",
        timeZone, counts, approvedBaseAmount, currencies: currencyRows, methods: methodRows, requests: entries,
    };
}

export function rechargeStatusLabel(status) {
    return STATUS_LABELS[classifyRechargeStatus(status)];
}
