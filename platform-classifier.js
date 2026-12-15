const aliases = [
    ["instagram", ["instagram", "إنستجرام", "انستجرام", "إنستغرام", "انستغرام", "انستا", "إنستا", "انست"]],
    ["facebook", ["facebook", "فيسبوك", "فيس بوك"]],
    ["tiktok", ["tiktok", "تيك توك", "تيكتوك"]],
    ["youtube", ["youtube", "يوتيوب"]],
    ["twitter", ["twitter", "x.com", "تويتر"]],
    ["threads", ["threads", "ثريدز"]],
    ["telegram_stars", ["telegram_stars", "telegram stars", "telegram star", "نجوم تيليجرام", "نجوم تلجرام", "تيليجرام نجوم", "stars"]],
    ["telegram_premium_3m", ["telegram_premium_3m", "telegram premium 3", "premium 3 months", "premium 3 month", "مميز 3 شهور", "مميز 3 أشهر", "مميز ثلاثة أشهر", "بريميوم 3"]],
    ["telegram_premium_6m", ["telegram_premium_6m", "telegram premium 6", "premium 6 months", "premium 6 month", "مميز 6 شهور", "مميز 6 أشهر", "مميز ستة أشهر", "بريميوم 6"]],
    ["telegram_accounts", ["telegram_accounts", "telegram accounts", "حسابات تيليجرام", "حساب تيليجرام"]],
    ["telegram", ["telegram", "تيليجرام", "تلجرام", "تليجرام", "تيلجرام", "تليجرام"]],
    ["najm", ["najm", "نجم", "نجمة"]],
    ["whatsapp", ["whatsapp", "واتساب", "واتس اب"]],
    ["snapchat", ["snapchat", "سناب شات", "سناب"]],
		["games", ["games", "game", "gaming", "العاب", "ألعاب", "لعبة", "شحن ألعاب", "شحن العاب", "pubg", "pubg mobile", "pubg new state", "newstate", "ببجي", "نيوستيت", "free fire", "freefire", "فري فاير", "clash of clans", "كلاش اوف كلانس", "mobile legends", "موبايل ليجند", "brawl stars", "براول ستارز", "lords mobile", "لوردز موبايل", "lords", "لوردس", "جواهر لوردس", "genshin", "جينشن", "fortnite", "فورتنايت", "roblox", "روبلوكس", "call of duty", "cod mobile", "كول اوف ديوتي", "efootball", "e-football", "اي فوتبول", "fc mobile", "fifa mobile", "اف سي موبايل", "honor of kings", "اوف كينغز", "اونر اوف كينغز", "أونر أوف كينغز", "blood strike", "بلود ستريك", "عصر الاساطير", "عصر الأساطير", "honkai", "هونكاي", "wild rift", "وايلد ريفت", "league of legends", "minecraft", "ماينكرافت", "farlight", "فارلايت", "evony", "ايفوني", "إيفوني", "yalla ludo", "يلا لودو", "boom beach", "بوم بيتش", "hay day", "هاي داي", "شدات", "جواهر الألعاب", "كوينز"]],
    ["virtual_numbers", ["virtual_numbers", "virtual numbers", "virtual number", "رقم وهمي", "أرقام وهمية", "ارقام وهمية"]],
	["cards", ["cards", "gift cards", "بطاقات", "بطاقات الكترونية", "بطاقات إلكترونية", "بطاقة", "كرت", "كروت", "apple gift", "apple card", "itunes", "google play", "stc", "stc mobile", "سوا", "سوا السعودية", "mobily", "موبايلي", "zain", "زين", "yaqoot", "ياقوت", "jawwy", "jawwy saudi", "جوي", "جوّي", "xbox card", "playstation", "playstation network", "psn", "بلايستيشن", "razer gold", "shein card", "steam card", "ستيم كارد", "netflix card", "بطاقة نتفلكس", "amazon card", "بطاقة امازون", "بطاقة أمازون", "noon card", "بطاقة نون", "huawei card", "بطاقة هواوي", "tango live card", "بطاقة تانجو", "top top card", "بطاقة توب توب", "aywa card", "بطاقة ايوا", "roblox card", "بطاقة روبلوكس", "بطاقة اكس بوكس", "بطاقة إكس بوكس"]],
    ["kick", ["kick"]],
	["subscriptions", ["chatgpt", "chat gpt", "ج ChatGPT", "gemini", "جيمناي", "canva", "كانفا", "اشتراك", "اشتراكات", "subscription", "netflix", "نتفلكس", "شاهد", "crunchy", "كرنشي", "iptv", "osn", "bein", "spacetoon", "سبيس تون", "microsoft", "مايكروسوفت", "kaspersky", "كاسبر"]],
];
function normalize(value) {
    return String(value ?? "")
        .trim()
        .toLowerCase()
        .replace(/[إأآ]/g, "ا")
        .replace(/ى/g, "ي")
        .replace(/[ًٌٍَُِّْـ]/g, "");
}
export function platformFromCategory(value) {
    const text = normalize(value);
    if (!text)
        return "other";
    for (const [platform, words] of aliases) {
        if (words.some((word) => text.includes(normalize(word))))
            return platform;
    }
    return "other";
}
export function classifyProviderService(input) {
    const combined = [input.category, input.type, input.name, input.service]
        .map(normalize)
        .filter(Boolean)
        .join(" ");
    // باقات الألعاب التي تحتوي كلمة «بطاقة» تبقى ضمن الألعاب، مثل بطاقة
    // لوردز موبايل وأونر أوف كينغز؛ أما بطاقات الهدايا والعلامات التجارية
    // مثل روبلوكس وستيم وPlayStation فتبقى ضمن قسم البطاقات.
    const gamePackageSignal = /pubg|ببجي|free\s*fire|freefire|فري\s*فاير|clash\s*of\s*clans|كلاش.*كلان|mobile\s*legends?|mlbb|موبايل\s*ليجند|brawl\s*stars|براول\s*ستارز|lords?\s*mobile|لوردز?\s*موبايل|لوردس?\s*موبايل|honor\s*of\s*kings|اوف\s*كينغز|اونر\s*اوف\s*كينغز|genshin|جينشن|fortnite|فورتنايت|farlight|فارلايت|evony|ايفوني|يلا\s*لودو|yalla\s*ludo|boom\s*beach|بوم\s*بيتش|hay\s*day|هاي\s*داي/i;
    const brandedCardSignal = /gift\s*card|بطاق(?:ة|ه|ات)\s*(?:هدايا|روبلوكس|ستيم|اكس\s*بوكس|إكس\s*بوكس)|playstation(?: network)?|psn|razer gold|google play|جوجل بلاي|itunes|apple gift|stc|سوا|mobily|موبايلي|zain|زين|yaqoot|ياقوت|jawwy|جوي|shein card|شي ان|بطاقات نون|نون|amazon|امازون|أمازون|netflix card|بطاق(?:ة|ه) نتفلكس/i;
    if (gamePackageSignal.test(combined) && !brandedCardSignal.test(combined))
        return "games";
    const cardSignal = /gift card|بطاق(?:ة|ه|ات) هدايا|بطاق(?:ة|ه|ات) (?:روبلوكس|ستيم|اكس بوكس|إكس بوكس)|playstation(?: network)?|psn|razer gold|ريزر|google play|جوجل بلاي|itunes|ايتونز|apple gift|stc|سوا|mobily|موبايلي|zain|زين|yaqoot|ياقوت|jawwy|جوي|shein card|شي ان|بطاقات نون|نون|بطاق(?:ة|ه) هدايا نون|بطاق(?:ة|ه) هدايا امازون|بطاقات امازون|امازون|أمازون|بطاقات ايوا|ايوا|تانجو لايف|بطاق(?:ة|ه) نتفلكس|huawei|هواوي/i;
    if (cardSignal.test(combined))
        return "cards";
    const explicit = normalize(input.platform);
    if (explicit) {
        const detected = platformFromCategory(explicit);
        if (detected !== "other")
            return detected;
    }
    return platformFromCategory(combined);
}
export default classifyProviderService;
