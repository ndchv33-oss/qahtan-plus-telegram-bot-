export const TRON_DEFAULT_RPC_URL = "https://api.trongrid.io";
export const TRON_DEFAULT_RECEIVING_ADDRESS = String(process.env.TRON_USDT_WALLET_ADDRESS ?? "").trim();
export const TRON_USDT_CONTRACT_ADDRESS = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
export const TRON_USDT_DECIMALS = 6;

export function extractTronTransactionHash(value) {
    const match = String(value ?? "").match(/(?:0x)?([a-fA-F0-9]{64})/);
    return match ? match[1].toLowerCase() : "";
}

export function tronUsdtToUnits(value, decimals = TRON_USDT_DECIMALS) {
    const text = String(value ?? "").trim();
    const match = text.match(/^(0|[1-9]\d*)(?:\.(\d+))?$/);
    if (!match || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
    const fraction = match[2] ?? "";
    if (fraction.length > decimals) return null;
    return BigInt(match[1]) * (10n ** BigInt(decimals)) + BigInt((fraction.padEnd(decimals, "0") || "0"));
}

export function tronConfirmationCount(transactionBlock, solidBlock) {
    const tx = BigInt(transactionBlock);
    const head = BigInt(solidBlock);
    return head < tx ? 0n : head - tx + 1n;
}

async function requestJson(url, options, fetchImpl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
        const response = await fetchImpl(url, { ...options, signal: controller.signal });
        if (!response.ok) throw new Error(`TRON provider returned HTTP ${response.status}`);
        const payload = await response.json();
        if (payload?.Error || payload?.error) throw new Error("TRON provider returned an error");
        return payload;
    }
    finally {
        clearTimeout(timer);
    }
}

async function postTron(rpcUrl, path, body, headers, fetchImpl) {
    return requestJson(new URL(path, rpcUrl), {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
    }, fetchImpl);
}

/** Read-only endpoint check; never returns the supplied API key or RPC URL. */
export async function testTronRpcConnection({ rpcUrl = TRON_DEFAULT_RPC_URL, apiKey = process.env.TRONGRID_API_KEY, fetchImpl = fetch } = {}) {
    try {
        const base = new URL(rpcUrl);
        if (base.protocol !== "https:") return { status: "invalid_configuration" };
        const headers = apiKey ? { "TRON-PRO-API-KEY": apiKey } : {};
        const payload = await postTron(base, "/walletsolidity/getnowblock", {}, headers, fetchImpl);
        const height = Number(payload?.block_header?.raw_data?.number);
        return Number.isSafeInteger(height) && height >= 0 ? { status: "connected" } : { status: "invalid_response" };
    }
    catch (error) {
        const message = String(error?.message ?? "");
        const httpStatus = Number(message.match(/HTTP (\d{3})/)?.[1] ?? 0);
        if (httpStatus === 401) return { status: "unauthorized" };
        if (httpStatus === 403) return { status: "forbidden" };
        if (httpStatus === 429) return { status: "rate_limited" };
        if (httpStatus >= 500) return { status: "service_unavailable" };
        if (httpStatus) return { status: "request_rejected", httpStatus };
        if (error?.name === "AbortError") return { status: "timeout" };
        if (error instanceof TypeError) return { status: "invalid_configuration" };
        return { status: "network_error" };
    }
}

export async function verifyTronUsdtTransfer({
    txHash,
    expectedAmount,
    receivingAddress = TRON_DEFAULT_RECEIVING_ADDRESS,
    tokenAddress = TRON_USDT_CONTRACT_ADDRESS,
    rpcUrl = TRON_DEFAULT_RPC_URL,
    apiKey = process.env.TRONGRID_API_KEY,
    requiredConfirmations = 3,
    notBeforeMs,
    notAfterMs,
    fetchImpl = fetch,
}) {
    const hash = extractTronTransactionHash(txHash);
    const expectedUnits = tronUsdtToUnits(expectedAmount);
    if (!hash || expectedUnits === null || expectedUnits <= 0n || !Number.isFinite(notBeforeMs) || !Number.isFinite(notAfterMs) || notBeforeMs > notAfterMs)
        return { status: "invalid_request" };
    if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(receivingAddress) || String(tokenAddress) !== TRON_USDT_CONTRACT_ADDRESS)
        return { status: "invalid_configuration" };
    if (!Number.isInteger(requiredConfirmations) || requiredConfirmations < 3 || requiredConfirmations > 10_000)
        return { status: "invalid_configuration" };
    const base = new URL(rpcUrl);
    if (base.protocol !== "https:") return { status: "invalid_configuration" };
    const headers = apiKey ? { "TRON-PRO-API-KEY": apiKey } : {};
    const [receipt, eventPayload, solidBlock] = await Promise.all([
        postTron(base, "/wallet/gettransactioninfobyid", { value: hash }, headers, fetchImpl),
        requestJson(new URL(`/v1/transactions/${hash}/events`, base), { method: "GET", headers }, fetchImpl),
        postTron(base, "/walletsolidity/getnowblock", {}, headers, fetchImpl),
    ]);
    if (!receipt?.id) return { status: "not_found" };
    const receiptStatus = String(receipt.receipt?.result ?? "").toUpperCase();
    if (receiptStatus !== "SUCCESS") return { status: receiptStatus ? "failed" : "not_found" };
    if (!Array.isArray(eventPayload?.data)) throw new Error("TRON transaction event response is invalid");
    const events = eventPayload.data.filter(event =>
        String(event?.transaction_id ?? "").toLowerCase() === hash &&
        String(event?.contract_address ?? "") === tokenAddress &&
        String(event?.event_name ?? "") === "Transfer" &&
        String(event?.result?.to ?? "") === receivingAddress
    );
    if (!events.length) return { status: "no_matching_transfer" };
    let actualUnits = 0n;
    for (const event of events) {
        const value = String(event.result?.value ?? "");
        if (!/^\d+$/.test(value)) continue;
        actualUnits += BigInt(value);
    }
    if (actualUnits !== expectedUnits) return { status: "amount_mismatch", actualUnits, expectedUnits };
    const event = events[0];
    const blockTimestampMs = Number(receipt.blockTimeStamp ?? event.block_timestamp);
    const blockNumber = Number(receipt.blockNumber ?? event.block_number);
    if (!Number.isFinite(blockTimestampMs) || !Number.isFinite(blockNumber)) return { status: "not_found" };
    if (blockTimestampMs < notBeforeMs || blockTimestampMs > notAfterMs) return { status: "outside_time_window", blockTimestampMs };
    const solidHeight = Number(solidBlock?.block_header?.raw_data?.number);
    if (!Number.isSafeInteger(solidHeight)) throw new Error("TRON solid block height is unavailable");
    const confirmations = tronConfirmationCount(blockNumber, solidHeight);
    if (confirmations < BigInt(requiredConfirmations)) return { status: "confirming", confirmations, requiredConfirmations, blockTimestampMs, blockNumber };
    return { status: "confirmed", confirmations, amountUnits: actualUnits, blockTimestampMs, blockNumber };
}
