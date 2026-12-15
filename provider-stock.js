function numericStockValue(value) {
    if (value === undefined || value === null || value === "") return undefined;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : undefined;
}

export function providerStockInfo(item) {
    const sources = [item, item?.data, item?.result];
    // حقول المتاح الفعلي لها أولوية على inventory/stock اللذين قد يمثلان الحجم الكلي.
    const preferred = [
        "available_stock", "availableStock", "remaining_stock", "remainingStock",
        "available_quantity", "availableQuantity", "quantity_available", "quantityAvailable",
        "remaining", "stock_count", "stockCount", "inventory_count", "inventoryCount",
        "stock_available", "stockAvailable", "inventory_available", "inventoryAvailable",
    ];
    for (const source of sources) {
        if (!source || typeof source !== "object") continue;
        for (const key of preferred) {
            const value = numericStockValue(source[key]);
            if (value !== undefined) return { known: true, value };
        }
    }
    for (const source of sources) {
        if (!source || typeof source !== "object") continue;
        for (const key of ["inventory", "stock"]) {
            const value = numericStockValue(source[key]);
            if (value !== undefined) return { known: true, value };
        }
    }
    return { known: false, value: 0 };
}

export function providerServiceAvailability({ existing, stockKnown, stock, explicitlyUnavailable = false }) {
    const manuallyDisabled = existing ? existing.manualDisabled === true : true;
    const providerAvailable = !explicitlyUnavailable && (!stockKnown || Number(stock) > 0);
    const previouslyEnabled = Boolean(existing) && (existing.active === true || existing.manualDisabled === false);
    return {
        providerAvailable,
        manuallyDisabled,
        active: providerAvailable && previouslyEnabled && !manuallyDisabled,
    };
}
