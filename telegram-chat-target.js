const USERNAME = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

export function normalizeTelegramChatTarget(value) {
    const raw = String(value ?? "").trim();
    if (!raw) return "";
    if (/^-\d{5,}$/.test(raw)) return raw;
    if (/^\d{10,}$/.test(raw)) return `-100${raw}`;
    if (raw.startsWith("@") && USERNAME.test(raw.slice(1))) return raw;
    if (USERNAME.test(raw)) return `@${raw}`;

    const normalizedUrl = raw.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
    const privateChannel = normalizedUrl.match(/^(?:t\.me|telegram\.me)\/c\/(\d{10,})(?:\/\d+)?\/?(?:\?.*)?$/i);
    if (privateChannel) return `-100${privateChannel[1]}`;
    const publicChannel = normalizedUrl.match(/^(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{4,31})(?:\/\d+)?\/?(?:\?.*)?$/i);
    if (publicChannel) return `@${publicChannel[1]}`;
    return "";
}
