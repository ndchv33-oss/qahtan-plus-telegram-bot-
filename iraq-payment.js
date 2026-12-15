function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>\"]/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]);
}

const PAYMENT_OPTIONS = {
    iraq_zain_cash: { label: "زين كاش", accountLabel: "رقم زين كاش" },
    iraq_mastercard: { label: "ماستر كارد (MASTER CARD)", accountLabel: "رقم الحساب / البطاقة" },
};

export const IRAQ_IQD_PER_USD = 1900;
export const IRAQ_PAYMENT_CURRENCIES = {
    USD: { code: "USD", label: "الدولار الأمريكي 🇺🇸", symbol: "$" },
    IQD: { code: "IQD", label: "الدينار العراقي 🇮🇶", symbol: "د.ع" },
};

export function iraqPaymentCurrency(code) {
    const currency = IRAQ_PAYMENT_CURRENCIES[String(code ?? "").toUpperCase()];
    if (!currency) throw new TypeError("Iraq payment currency is not supported");
    return { ...currency };
}

export function iraqPaymentUsdEquivalent(amount, currencyCode) {
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) throw new RangeError("Payment amount must be positive");
    const code = String(currencyCode ?? "").toUpperCase();
    if (code === "USD") return numericAmount;
    if (code === "IQD") return numericAmount / IRAQ_IQD_PER_USD;
    throw new TypeError("Iraq payment currency is not supported");
}

export function iraqPaymentMinimumAmount(currencyCode, minimumUsd = 1) {
    const code = String(currencyCode ?? "").toUpperCase();
    if (code === "USD") return Number(minimumUsd);
    if (code === "IQD") return Number(minimumUsd) * IRAQ_IQD_PER_USD;
    throw new TypeError("Iraq payment currency is not supported");
}

export function buildIraqPaymentMessage({ amount, currency, method, account, formatAmount = value => Number(value).toFixed(2) }) {
    const option = PAYMENT_OPTIONS[String(method ?? "")];
    const numericAmount = Number(amount);
    if (!option) throw new TypeError("Iraq payment option is not supported");
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) throw new RangeError("Payment amount must be positive");
    const currencyCode = String(currency?.code ?? "USD").toUpperCase();
    const currencyLabel = String(currency?.label ?? currencyCode);
    const amountUnit = currencyCode === "USD" ? "USD" : String(currency?.symbol ?? currencyLabel);
    const accountNumber = String(account ?? "").trim();
    if (!accountNumber) throw new TypeError("Iraq payment account is missing");
    const usdEquivalent = iraqPaymentUsdEquivalent(numericAmount, currencyCode);
    const equivalentLine = currencyCode === "IQD"
        ? `💵 ما يعادل: ${escapeHtml(formatAmount(usdEquivalent))} USD`
        : `🇮🇶 ما يعادل: ${escapeHtml(formatAmount(numericAmount * IRAQ_IQD_PER_USD, 0))} د.ع`;
    return `🇮🇶︙الدفع من العراق\n\n💳 طريقة الدفع: ${option.label}\n💱 العملة المختارة: ${escapeHtml(currencyLabel)}\n💰 المبلغ المطلوب تحويله: ${escapeHtml(formatAmount(numericAmount))} ${escapeHtml(amountUnit)}\n${equivalentLine}\n📊 سعر الصرف: 1 USD = ${IRAQ_IQD_PER_USD.toLocaleString("en-US")} د.ع\n📌 ${option.accountLabel}: <code>${escapeHtml(accountNumber)}</code>\n\n⚠️ تأكد من إرسال المبلغ المحدد إلى بيانات الدفع أعلاه، ثم أرسل صورة أو ملف إشعار التحويل للمراجعة. لا يُضاف الرصيد قبل مطابقة المبلغ والسند من الإدارة.`;
}
