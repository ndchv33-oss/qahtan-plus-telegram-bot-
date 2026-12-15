export function isMainMenuSectionEnabled(id, sections = {}) {
    if (id === "main_tools" || id === "main_subscriptions") return true;
    return sections?.[id] !== false;
}
