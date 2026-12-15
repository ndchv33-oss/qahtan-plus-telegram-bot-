export function detectBinanceTransactionMethod(value) {
    const input = String(value ?? "").trim();
    if (!input) return "";
    const lower = input.toLowerCase();
    if (/tronscan\.org|tronscan\.io/.test(lower)) return "trc20";
    if (/bscscan\.com/.test(lower) || /^0x[a-f0-9]{64}$/i.test(input)) return "bep20";
    if (/^[a-f0-9]{64}$/i.test(input)) return "trc20";
    return "binance_pay";
}
