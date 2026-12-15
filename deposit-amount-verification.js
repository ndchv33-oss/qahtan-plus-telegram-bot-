const ARABIC_DIGITS = new Map([..."٠١٢٣٤٥٦٧٨٩"].map((digit, index) => [digit, String(index)]));
const PERSIAN_DIGITS = new Map([..."۰۱۲۳۴۵۶۷۸۹"].map((digit, index) => [digit, String(index)]));

function normalizeDigits(value) {
    return [...String(value ?? "")].map(character => ARABIC_DIGITS.get(character) ?? PERSIAN_DIGITS.get(character) ?? character).join("");
}

/** Parse a positive receipt amount with up to four decimals; null means invalid/ambiguous. */
export function parseReceiptAmount(value) {
    let normalized = normalizeDigits(value).trim().replace(/[٫]/g, ".").replace(/[٬\s]/g, "");
    if (!normalized || normalized.startsWith("-") || normalized.startsWith("+")) return null;
    if (normalized.includes(",") && normalized.includes(".")) normalized = normalized.replace(/,/g, "");
    else if (normalized.includes(",")) {
        const groups = normalized.split(",");
        const isThousandsGrouping = groups.length > 1 && groups[0].length >= 1 && groups.slice(1).every(group => /^\d{3}$/.test(group));
        if (isThousandsGrouping) normalized = groups.join("");
        else if (groups.length === 2 && /^\d{1,4}$/.test(groups[1])) normalized = `${groups[0]}.${groups[1]}`;
        else return null;
    }
    if (!/^\d+(?:\.\d{1,4})?$/.test(normalized)) return null;
    const amount = Number(normalized);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) return null;
    return amount;
}

function toTenThousandths(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) return null;
    return Math.round(amount * 10_000);
}

export function compareReceiptAmount(expectedAmount, receiptInput) {
    const receiptAmount = typeof receiptInput === "number" ? receiptInput : parseReceiptAmount(receiptInput);
    const expectedUnits = toTenThousandths(expectedAmount);
    const receiptUnits = toTenThousandths(receiptAmount);
    if (expectedUnits === null || receiptUnits === null) {
        return { valid: false, matches: false, expectedAmount: Number(expectedAmount), receiptAmount: Number.isFinite(receiptAmount) ? receiptAmount : null };
    }
    return {
        valid: true,
        matches: expectedUnits === receiptUnits,
        expectedAmount: expectedUnits / 10_000,
        receiptAmount: receiptUnits / 10_000,
    };
}
