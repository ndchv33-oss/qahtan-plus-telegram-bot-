const CATEGORY_RULES = [
    ["imei_server", /imei|imeiservice|imei\s*server|ايمي|إيمي|سيرفر\s*ايمي|فك\s*الشبكة|unlock\s*imei|repair\s*imei/i],
    ["share_tools", /share\s*tool|share\s*server|shared\s*tool|شير\s*تول|شير\s*سيرفر|ش[يي]ر\s*تولز|credit\s*share/i],
    ["server_tools", /server\s*tool|tools?\s*server|server|سيرفر|tool|tools|تول|أدوات|ادوات|frp|mdm|dongle|eft|octoplus|chimera|z3x|hydra|unlocktool/i],
];

export const PROGRAMMING_CATEGORY_LABELS = {
    imei_server: "📱 خدمات IMEI Server",
    server_tools: "🛠️ خدمات Server Tools",
    share_tools: "🔗 خدمات Share Tools",
    other: "📦 خدمات برمجية أخرى",
    manual: "🧰 أدوات مضافة يدويًا",
};

export function classifyProgrammingCategory(input = {}) {
    const text = [input.programmingCategory, input.category, input.type, input.name, input.description, input.service]
        .map(value => String(value ?? "").trim().toLowerCase())
        .filter(Boolean)
        .join(" ");
    for (const [category, pattern] of CATEGORY_RULES) {
        if (pattern.test(text)) return category;
    }
    return "other";
}

export function programmingCategoryLabel(category) {
    return PROGRAMMING_CATEGORY_LABELS[category] ?? PROGRAMMING_CATEGORY_LABELS.other;
}
