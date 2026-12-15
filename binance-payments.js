import { createHmac } from "node:crypto";

export const BINANCE_PAY_API_BASE = "https://api.binance.com";
export const DEFAULT_BINANCE_PAY_RECIPIENT_ID = [process.env.BINANCE_PAY_RECIPIENT_ID, process.env.BINANCE_ID].map(value => String(value ?? "").trim()).find(Boolean) ?? "";

export function decimalToUnits(value, decimals = 8) {
    const text = String(value ?? "").trim();
    const match = text.match(/^(0|[1-9]\d*)(?:\.(\d+))?$/);
    if (!match || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
    const fraction = match[2] ?? "";
    if (fraction.length > decimals) return null;
    return BigInt(match[1]) * (10n ** BigInt(decimals)) + BigInt((fraction.padEnd(decimals, "0") || "0"));
}

export function normalizeBinancePayId(value) {
    return String(value ?? "").trim().toLowerCase().replace(/^id[-: ]*/i, "").replace(/\D/g, "");
}

function transactionUsdtUnits(transaction) {
    const funds = Array.isArray(transaction?.fundsDetail) ? transaction.fundsDetail : [];
    if (funds.length && funds.some(item => String(item?.currency ?? "").toUpperCase() !== "USDT")) return null;
    const usdtFunds = funds.filter(item => String(item?.currency ?? "").toUpperCase() === "USDT");
    if (usdtFunds.length) {
        let total = 0n;
        for (const item of usdtFunds) {
            const units = decimalToUnits(item.amount, 8);
            if (units === null) return null;
            total += units;
        }
        return total;
    }
    if (String(transaction?.currency ?? "").toUpperCase() === "USDT")
        return decimalToUnits(String(transaction.amount ?? "").replace(/^\+/, ""), 8);
    return null;
}

function matchesReceiver(transaction, expectedRecipientId) {
    const expected = normalizeBinancePayId(expectedRecipientId);
    if (!expected) return false;
    const receiver = transaction?.receiverInfo ?? {};
    return [receiver.binanceId, receiver.accountId].some(value => normalizeBinancePayId(value) === expected);
}

function transactionReferences(transaction) {
    return [
        transaction?.transactionId,
        transaction?.orderNumber,
        transaction?.orderNo,
        transaction?.orderId,
        transaction?.paymentId,
        transaction?.tradeId,
    ].map(value => String(value ?? "").trim()).filter(Boolean);
}

async function getPayTradeHistory({ apiKey, apiSecret, startTime, endTime, limit = 100, fetchImpl = fetch, now = Date.now, apiBase = BINANCE_PAY_API_BASE }) {
    const params = new URLSearchParams();
    params.set("startTime", String(startTime));
    params.set("endTime", String(endTime));
    params.set("limit", String(limit));
    params.set("timestamp", String(now()));
    params.set("recvWindow", "5000");
    const unsignedQuery = params.toString();
    const signature = createHmac("sha256", apiSecret).update(unsignedQuery).digest("hex");
    const url = new URL("/sapi/v1/pay/transactions", apiBase);
    url.search = `${unsignedQuery}&signature=${signature}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    let response;
    try { response = await fetchImpl(url, { method: "GET", headers: { "X-MBX-APIKEY": apiKey, accept: "application/json" }, signal: controller.signal }); }
    finally { clearTimeout(timer); }
    let payload = null;
    try { if (typeof response.json === "function") payload = await response.json(); }
    catch { /* Preserve the HTTP status when Binance returns a non-JSON error page. */ }
    if (!response.ok) {
        const error = new Error(`Binance Pay history request failed (${response.status})`);
        error.httpStatus = response.status;
        error.binanceCode = payload?.code ?? null;
        error.binanceMessage = String(payload?.msg ?? payload?.message ?? "").slice(0, 160);
        throw error;
    }
    if (payload?.success !== true || String(payload?.code ?? "") !== "000000" || !Array.isArray(payload?.data))
        throw new Error("Binance Pay history returned an invalid response");
    return payload.data;
}

export async function verifyBinancePayTransaction({
    transactionId,
    expectedAmount,
    recipientId = DEFAULT_BINANCE_PAY_RECIPIENT_ID,
    notBeforeMs,
    notAfterMs,
    apiKey = process.env.BINANCE_API_KEY,
    apiSecret = process.env.BINANCE_API_SECRET,
    fetchImpl = fetch,
    now = Date.now,
    apiBase = BINANCE_PAY_API_BASE,
}) {
    const id = String(transactionId ?? "").trim();
    const expectedUnits = decimalToUnits(expectedAmount, 8);
    const endTime = now();
    if (!/^[A-Za-z0-9_.-]{5,128}$/.test(id) || expectedUnits === null || expectedUnits <= 0n || !Number.isFinite(notBeforeMs) || !Number.isFinite(notAfterMs) || notBeforeMs > notAfterMs)
        return { status: "invalid_request" };
    if (!apiKey || !apiSecret || !normalizeBinancePayId(recipientId)) return { status: "invalid_configuration" };
    if (endTime > notAfterMs) return { status: "expired" };
    const startTime = Math.max(0, Math.floor(notBeforeMs - 60_000));
    const transactions = await getPayTradeHistory({ apiKey, apiSecret, startTime, endTime: Math.min(endTime, notAfterMs), fetchImpl, now, apiBase });
    const transaction = transactions.find(item => transactionReferences(item).includes(id));
    if (!transaction) return { status: "not_found" };
    if (String(transaction.orderType ?? "").toUpperCase() !== "C2C") return { status: "wrong_type" };
    const transactionTime = Number(transaction.transactionTime);
    if (!Number.isFinite(transactionTime) || transactionTime < notBeforeMs || transactionTime > notAfterMs)
        return { status: "outside_time_window" };
    if (!matchesReceiver(transaction, recipientId)) return { status: "recipient_mismatch" };
    const incoming = decimalToUnits(String(transaction.amount ?? "").replace(/^\+/, ""), 8);
    if (incoming === null || incoming <= 0n) return { status: "not_incoming" };
    const actualUnits = transactionUsdtUnits(transaction);
    if (actualUnits === null || actualUnits !== expectedUnits) return { status: "amount_mismatch", actualUnits, expectedUnits };
    return { status: "confirmed", transactionId: id, amountUnits: actualUnits, transactionTime, orderType: String(transaction.orderType ?? "") };
}

export async function testBinancePayCredentials({ apiKey = process.env.BINANCE_API_KEY, apiSecret = process.env.BINANCE_API_SECRET, fetchImpl = fetch, now = Date.now, apiBase = BINANCE_PAY_API_BASE } = {}) {
    if (!apiKey || !apiSecret) return { status: "invalid_configuration" };
    const endTime = Number(now());
    try {
        await getPayTradeHistory({
            apiKey,
            apiSecret,
            startTime: Math.max(0, endTime - 24 * 60 * 60 * 1000),
            endTime,
            limit: 1,
            fetchImpl,
            now,
            apiBase,
        });
        return { status: "connected" };
    }
    catch (error) {
        const message = String(error?.message ?? "");
        const httpStatus = Number(error?.httpStatus ?? message.match(/request failed \((\d{3})\)/)?.[1] ?? 0);
        const binanceCode = Number(error?.binanceCode);
        if (binanceCode === -1022) return { status: "invalid_signature", binanceCode };
        if (binanceCode === -1021 || binanceCode === -1131) return { status: "invalid_timestamp", binanceCode };
        if (binanceCode === -2014 || binanceCode === -2015) return { status: "invalid_api_key", binanceCode };
        if (httpStatus === 451) return { status: "restricted_location" };
        if (httpStatus === 401) return { status: "unauthorized" };
        if (httpStatus === 403) return { status: "forbidden" };
        if (httpStatus === 429) return { status: "rate_limited" };
        if (httpStatus >= 500) return { status: "service_unavailable" };
        if (httpStatus) return { status: "request_rejected", httpStatus, binanceCode: error?.binanceCode ?? null, binanceMessage: String(error?.binanceMessage ?? "").slice(0, 160) };
        if (/invalid response/i.test(message)) return { status: "invalid_response" };
        if (error?.name === "AbortError") return { status: "timeout" };
        return { status: "network_error" };
    }
}

export async function getBinanceFundingBalances({ apiKey = process.env.BINANCE_API_KEY, apiSecret = process.env.BINANCE_API_SECRET, fetchImpl = fetch, now = Date.now, apiBase = BINANCE_PAY_API_BASE } = {}) {
    if (!apiKey || !apiSecret) throw new Error("Binance credentials are not configured");
    const params = new URLSearchParams();
    params.set("timestamp", String(now()));
    params.set("recvWindow", "5000");
    const unsignedQuery = params.toString();
    const signature = createHmac("sha256", apiSecret).update(unsignedQuery).digest("hex");
    const url = new URL("/sapi/v1/asset/get-funding-asset", apiBase);
    url.search = `${unsignedQuery}&signature=${signature}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    let response;
    try {
        response = await fetchImpl(url, { method: "POST", headers: { "X-MBX-APIKEY": apiKey, accept: "application/json" }, signal: controller.signal });
    }
    finally { clearTimeout(timer); }
    if (!response.ok) throw new Error(`Binance funding balance request failed (${response.status})`);
    const payload = await response.json();
    if (!Array.isArray(payload)) throw new Error("Binance funding balance returned an invalid response");
    return payload.map(item => ({
        asset: String(item?.asset ?? "").trim().toUpperCase(),
        free: String(item?.free ?? "0"),
        locked: String(item?.locked ?? "0"),
    })).filter(item => item.asset);
}

export async function testBinanceServiceStatus({ fetchImpl = fetch, apiBase = BINANCE_PAY_API_BASE } = {}) {
    const url = new URL("/sapi/v1/system/status", apiBase);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    let response;
    try { response = await fetchImpl(url, { method: "GET", headers: { accept: "application/json" }, signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!response.ok) throw new Error(`Binance service status request failed (${response.status})`);
    const payload = await response.json();
    return { status: Number(payload?.status ?? -1), msg: String(payload?.msg ?? "") };
}
