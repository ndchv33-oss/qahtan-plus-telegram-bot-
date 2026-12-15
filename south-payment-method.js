function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>\"]/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]);
}

export function normalizeSouthPaymentMethod(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) || value.enabled !== true) return null;
    const name = String(value.name ?? "").trim();
    const recipientName = String(value.recipientName ?? "").trim();
    const notice = String(value.notice ?? "").trim();
    const receiptInstruction = String(value.receiptInstruction ?? "").trim();
    const accounts = (Array.isArray(value.accounts) ? value.accounts : [])
        .map(item => ({ name: String(item?.name ?? "").trim(), account: String(item?.account ?? "").trim() }))
        .filter(item => item.name && /^\d{3,32}$/.test(item.account));
    if (!name || !recipientName || !notice || !receiptInstruction || accounts.length === 0) return null;
    return { enabled: true, name, currency: "SAR", recipientName, notice, receiptInstruction, accounts };
}

export function buildSouthPaymentMessage(value, amount, formatAmount = number => Number(number).toFixed(2), accountIndex = null) {
    const method = normalizeSouthPaymentMethod(value);
    const numericAmount = amount === null || amount === undefined || amount === "" ? null : Number(amount);
    if (!method) throw new TypeError("South payment method is not configured");
    if (numericAmount !== null && (!Number.isFinite(numericAmount) || numericAmount <= 0)) throw new RangeError("Payment amount must be positive");
    let visibleAccounts = method.accounts;
    if (accountIndex !== null && accountIndex !== undefined) {
        const index = Number(accountIndex);
        if (!Number.isInteger(index) || index < 0 || index >= method.accounts.length) throw new RangeError("South payment account selection is invalid");
        visibleAccounts = [method.accounts[index]];
    }
    const accounts = visibleAccounts.map(item => `🏦 ${escapeHtml(item.name)}: <code>${escapeHtml(item.account)}</code>`).join("\n");
    const amountLine = numericAmount === null ? "✏️ أدخل المبلغ المطلوب بالريال السعودي فقط بعد مراجعة بيانات المستفيد." : `💰 المبلغ المطلوب تحويله: ${escapeHtml(formatAmount(numericAmount))} ر.س`;
    return `💳 دفع الجنوب 🇾🇪\n\n💱 العملة: الريال السعودي فقط 🇸🇦\n${amountLine}\n\n⚠️ تنبيه مهم:\n${escapeHtml(method.notice)}\n\n👤 الاسم:\n${escapeHtml(method.recipientName)}\n\n${accounts}\n\n📌 ${escapeHtml(method.receiptInstruction)}\n\n⚠️ لا يُضاف الرصيد إلا بعد مراجعة الإدارة ومطابقة مبلغ السند.`;
}
