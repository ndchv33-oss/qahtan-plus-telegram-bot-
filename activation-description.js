const PRICE_FIELD_PATTERN = /(?:^|[\s([{])(?:السعر|سعر(?:\s+(?:المزوّد|المزود|الخدمة|التفعيل))?|التكلفة|تكلفة|price|provider\s+(?:cost|price)|cost|rate|amount)\s*(?::|=|：|–|-)?/i;
const MONEY_PATTERN = /(?:[$€£]\s*\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s*[$€£]|\b\d+(?:[.,]\d+)?\s*(?:USD|USDT|EUR|GBP|SAR|YER|AED|SYP|ريال(?:\s*(?:يمني|سعودي))?|دولار(?:\s*(?:أمريكي|امريكي))?|ر\.س|﷼ج)(?=$|[\s.,،؛)\]]))/gi;
const PRIORITY_PATTERN = /مهم|تنبيه|تحذير|المدة|ضمان|استخدم|خلال|يجب|لا يمكن|important|warning|within|warranty|use the link/i;

function clipAtWord(value, limit) {
    if (value.length <= limit) return value;
    if (limit <= 1) return "…";
    const candidate = value.slice(0, limit - 1);
    const boundary = candidate.lastIndexOf(" ");
    const clipped = boundary >= Math.floor(limit * 0.55) ? candidate.slice(0, boundary) : candidate;
    return `${clipped.trimEnd()}…`;
}

export function conciseActivationDescription(value, maxLength = 260) {
    const limit = Math.max(0, Math.floor(Number(maxLength) || 0));
    if (!limit) return "";
    const source = String(value ?? "").replace(/<[^>]*>/g, " ").replace(/\r/g, "");
    const parts = source
        .split(/[\n|•;,،؛]+/)
        .map(part => part.replace(/\s+/g, " ").trim().replace(/^[\s:—–-]+|[\s:—–-]+$/g, ""))
        .filter(Boolean)
        .filter(part => !PRICE_FIELD_PATTERN.test(part))
        .map(part => part.replace(MONEY_PATTERN, "").replace(/\s+/g, " ").replace(/[\s:;،-]+$/g, "").trim())
        .filter(part => part.length > 1);
    const unique = parts.filter((part, index) => parts.findIndex(item => item.toLocaleLowerCase() === part.toLocaleLowerCase()) === index);
    if (!unique.length) return "";

    const critical = unique.filter((part, index) => index > 0 && PRIORITY_PATTERN.test(part));
    const remainder = unique.filter((part, index) => index === 0 || !PRIORITY_PATTERN.test(part));
    const ordered = critical.length ? [remainder[0], ...critical, ...remainder.slice(1)].filter(Boolean) : unique;
    let result = "";
    for (const part of ordered) {
        const separator = result ? " • " : "";
        const available = limit - result.length - separator.length;
        if (available <= 0) break;
        const isImportant = PRIORITY_PATTERN.test(part);
        const segmentLimit = critical.length && !result ? Math.min(110, available) : isImportant ? Math.min(145, available) : available;
        const clipped = clipAtWord(part, segmentLimit);
        if (!clipped) continue;
        result += separator + clipped;
        if (clipped.length < part.length) break;
    }
    return result.trim();
}
