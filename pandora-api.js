export function normalizePandoraProduct(item = {}) {
    const productId = String(item.id ?? item.product_id ?? "").trim();
    const variantId = String(item.variant_id ?? item.variantId ?? "").trim();
    const productName = String(item.name ?? item.title ?? "").trim();
    const variantName = String(item.variant_name ?? item.variantName ?? "").trim();
    const name = variantName
        ? `${productName} — ${variantName}`
        : variantId ? `${productName} — ${variantId}` : productName;
    const availableStock = item.available_stock;
    const normalized = {
        ...item,
        id: productId,
        service: productId,
        variantId,
        name,
        description: item.description ?? "",
        provider_features: item.description ?? "",
        rate: item.unit_price,
        currency: item.currency ?? "USD",
        type: item.delivery_type ?? "instant",
        quantity: 1,
        min: Number(item.minimum_quantity ?? 1),
        max: Number(item.maximum_quantity ?? availableStock ?? 0),
    };
    if (availableStock !== undefined && availableStock !== null && availableStock !== "") {
        const stock = Math.max(0, Math.floor(Number(availableStock) || 0));
        normalized.stock = stock;
        normalized.available = stock > 0;
        normalized.active = stock > 0;
    }
    return normalized;
}

export function pandoraQuoteTotalInBase(quote, convertAmountToBase) {
    const quoteData = quote?.quote ?? quote ?? {};
    const totalAmount = Number(quoteData.total_amount);
    if (!Number.isFinite(totalAmount) || totalAmount < 0) {
        throw new TypeError("Pandora quote must include a valid total_amount");
    }
    if (typeof convertAmountToBase !== "function") {
        throw new TypeError("convertAmountToBase must be a function");
    }
    const converted = Number(convertAmountToBase(totalAmount, quoteData.currency ?? "USD"));
    if (!Number.isFinite(converted) || converted < 0) {
        throw new TypeError("Pandora quote currency conversion returned an invalid amount");
    }
    return converted;
}

export function pandoraQuotePayload(productId, variantId, quantity) {
    const payload = { product_id: String(productId), quantity: Math.max(1, Number(quantity) || 1) };
    const variant = String(variantId ?? "").trim();
    if (variant) payload.variant_id = variant;
    return payload;
}

export function pandoraOrderPayload({ productId, variantId, quantity, quote, clientOrderReference } = {}) {
    const quoteData = quote?.quote ?? quote ?? {};
    const unitPrice = String(quoteData.unit_price ?? "").trim();
    const priceVersion = String(quoteData.price_version ?? "").trim();
    if (!unitPrice || !priceVersion) throw new TypeError("Pandora quote must include unit_price and price_version");
    const payload = {
        product_id: String(productId),
        quantity: Math.max(1, Number(quantity) || 1),
        expected_unit_price: unitPrice,
        price_version: priceVersion,
        client_order_reference: String(clientOrderReference ?? ""),
    };
    const variant = String(quoteData.variant_id || variantId || "").trim();
    if (variant) payload.variant_id = variant;
    return payload;
}
