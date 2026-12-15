export function providerDeliveryContent(order) {
    const items = Array.isArray(order?.deliveryItems)
        ? order.deliveryItems.map(value => String(value ?? "").trim()).filter(Boolean)
        : [];
    if (items.length) return items.join("\n");
    return typeof order?.deliveryCode === "string" ? order.deliveryCode.trim() : "";
}

export function extractProviderDeliveryItems(value) {
    if (!value || typeof value !== "object") return [];
    for (const key of ["deliveryItems", "delivery_items", "deliveredItems", "delivered_items"]) {
        const candidate = value[key];
        if (Array.isArray(candidate)) {
            const items = candidate.map(item => {
                if (typeof item === "string") return item.trim();
                if (!item || typeof item !== "object") return "";
                const fields = [
                    ["البريد", item.email],
                    ["المستخدم", item.username ?? item.login],
                    ["كلمة المرور", item.password],
                    ["الكود", item.code ?? item.voucher ?? item.serial ?? item.pin ?? item.activation_code],
                ].filter(([, value]) => value !== undefined && value !== null && String(value).trim());
                return fields.map(([label, value]) => `${label}: ${String(value).trim()}`).join(" | ");
            }).filter(Boolean);
            if (items.length) return items;
        }
    }
    for (const child of [value.data, value.result, value.order, value.response]) {
        const nested = extractProviderDeliveryItems(child);
        if (nested.length) return nested;
    }
    return [];
}
