export function dhruApiCandidates(provider) {
    let original;
    try {
        original = new URL(String(provider?.apiEndpoint || provider?.url || ""));
    }
    catch {
        throw new Error("رابط API لمزوّد DHRU غير صالح");
    }
    const origin = original.origin;
    const configuredPath = original.pathname.replace(/\/+$/, "") || "/";
    const apiPath = `${origin}/api/index.php`;
    const isSettingsPage = /^\/settings\/api$/i.test(configuredPath);
    const isStandardEndpoint = /^\/api\/index\.php$/i.test(configuredPath);
    const isRoot = configuredPath === "/";

    // /settings/api is an authenticated account settings page, not a Dhru API endpoint.
    if (isSettingsPage || isRoot) return [apiPath];
    if (isStandardEndpoint) return [original.toString()];

    // Respect an explicitly configured custom endpoint, then try the standard Dhru path.
    return [...new Set([original.toString(), apiPath])];
}
