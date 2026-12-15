import { randomUUID } from "node:crypto";

export const BSC_USDT_CONTRACT_ADDRESS = "0x55d398326f99059fF775485246999027B3197955";
export const BSC_DEFAULT_RECEIVING_ADDRESS = String(process.env.BINANCE_BEP20_WALLET_ADDRESS ?? "").trim();
export const BSC_USDT_DECIMALS = 18;
export const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export function extractBscTransactionHash(value) {
    const match = String(value ?? "").match(/0x[a-fA-F0-9]{64}/);
    return match ? match[0].toLowerCase() : "";
}

export function usdtAmountToUnits(value, decimals = BSC_USDT_DECIMALS) {
    const text = String(value ?? "").trim();
    const match = text.match(/^(0|[1-9]\d*)(?:\.(\d+))?$/);
    if (!match || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
    const fraction = match[2] ?? "";
    if (fraction.length > decimals) return null;
    return BigInt(match[1]) * (10n ** BigInt(decimals)) + BigInt((fraction.padEnd(decimals, "0") || "0"));
}

export function sumUsdtTransferUnits(receipt, receivingAddress = BSC_DEFAULT_RECEIVING_ADDRESS, tokenAddress = BSC_USDT_CONTRACT_ADDRESS) {
    if (!receipt || String(receipt.status).toLowerCase() !== "0x1") return 0n;
    const destination = String(receivingAddress).toLowerCase().replace(/^0x/, "").padStart(64, "0");
    const contract = String(tokenAddress).toLowerCase();
    let total = 0n;
    for (const log of Array.isArray(receipt.logs) ? receipt.logs : []) {
        const topics = Array.isArray(log.topics) ? log.topics : [];
        if (String(log.address ?? "").toLowerCase() !== contract) continue;
        if (String(topics[0] ?? "").toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
        if (String(topics[2] ?? "").toLowerCase().replace(/^0x/, "").slice(-64) !== destination) continue;
        const data = String(log.data ?? "");
        if (!/^0x[0-9a-fA-F]{1,64}$/.test(data)) continue;
        total += BigInt(data);
    }
    return total;
}

export function confirmationCount(receiptBlock, currentBlock) {
    const receipt = BigInt(receiptBlock);
    const current = BigInt(currentBlock);
    return current < receipt ? 0n : current - receipt + 1n;
}

async function rpcCall(rpcUrl, method, params, fetchImpl) {
    const url = new URL(rpcUrl);
    if (url.protocol !== "https:") throw new Error("BSC_RPC_URL must use HTTPS");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
        const response = await fetchImpl(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
            signal: controller.signal,
        });
        if (!response.ok) throw new Error(`BSC RPC returned HTTP ${response.status}`);
        const payload = await response.json();
        if (payload.error || payload.result === undefined) throw new Error("BSC RPC request failed");
        return payload.result;
    }
    finally {
        clearTimeout(timer);
    }
}

/** Read-only endpoint check; does not submit a transaction or expose RPC credentials. */
export async function testBscRpcConnection({ rpcUrl = "https://bsc-dataseed.binance.org/", fetchImpl = fetch } = {}) {
    try {
        const chainId = await rpcCall(rpcUrl, "eth_chainId", [], fetchImpl);
        return String(chainId).toLowerCase() === "0x38" ? { status: "connected" } : { status: "wrong_chain" };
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
        if (/must use HTTPS|Invalid URL/i.test(message)) return { status: "invalid_configuration" };
        return { status: "network_error" };
    }
}

/** Read-only verification of a wallet payment; callers must only credit on status === "confirmed". */
export async function verifyBscUsdtTransfer({
    txHash,
    expectedAmount,
    rpcUrl = "https://bsc-dataseed.binance.org/",
    receivingAddress = BSC_DEFAULT_RECEIVING_ADDRESS,
    tokenAddress = BSC_USDT_CONTRACT_ADDRESS,
    requiredConfirmations = 3,
    notBeforeMs,
    notAfterMs,
    fetchImpl = fetch,
}) {
    const hash = extractBscTransactionHash(txHash);
    const expectedUnits = usdtAmountToUnits(expectedAmount);
    if (!hash || expectedUnits === null || expectedUnits <= 0n) return { status: "invalid_request" };
    if (!/^0x[a-fA-F0-9]{40}$/.test(receivingAddress) || !/^0x[a-fA-F0-9]{40}$/.test(tokenAddress)) return { status: "invalid_configuration" };
    if (!Number.isInteger(requiredConfirmations) || requiredConfirmations < 3 || requiredConfirmations > 10_000) return { status: "invalid_configuration" };

    const chainId = await rpcCall(rpcUrl, "eth_chainId", [], fetchImpl);
    if (String(chainId).toLowerCase() !== "0x38") return { status: "wrong_chain" };
    const receipt = await rpcCall(rpcUrl, "eth_getTransactionReceipt", [hash], fetchImpl);
    if (!receipt) return { status: "not_found" };
    if (String(receipt.status).toLowerCase() !== "0x1") return { status: "failed" };

    let transactionTimestampMs;
    if (Number.isFinite(notBeforeMs) || Number.isFinite(notAfterMs)) {
        const block = await rpcCall(rpcUrl, "eth_getBlockByNumber", [receipt.blockNumber, false], fetchImpl);
        const timestampSeconds = Number.parseInt(String(block?.timestamp ?? ""), 16);
        if (!Number.isFinite(timestampSeconds)) return { status: "not_found" };
        transactionTimestampMs = timestampSeconds * 1000;
        if (Number.isFinite(notBeforeMs) && transactionTimestampMs < notBeforeMs) return { status: "outside_time_window", transactionTimestampMs };
        if (Number.isFinite(notAfterMs) && transactionTimestampMs > notAfterMs) return { status: "outside_time_window", transactionTimestampMs };
    }

    const actualUnits = sumUsdtTransferUnits(receipt, receivingAddress, tokenAddress);
    if (actualUnits === 0n) return { status: "no_matching_transfer" };
    if (actualUnits !== expectedUnits) return { status: "amount_mismatch", actualUnits, expectedUnits };

    const currentBlock = await rpcCall(rpcUrl, "eth_blockNumber", [], fetchImpl);
    const confirmations = confirmationCount(receipt.blockNumber, currentBlock);
    if (confirmations < BigInt(requiredConfirmations)) return { status: "confirming", confirmations, requiredConfirmations, transactionTimestampMs };
    return { status: "confirmed", confirmations, amountUnits: actualUnits, blockNumber: receipt.blockNumber, transactionTimestampMs };
}
