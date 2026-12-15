import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pdfmake = require("pdfmake-rtl");
pdfmake.addFonts(require("pdfmake-rtl/fonts/Cairo"));

function number(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format(parsed) : "0";
}
function money(value, currency, convertAmount) {
    return `${number(convertAmount(Number(value) || 0))} ${currency}`.trim();
}
function tableHeader(text, columns) {
    return [{ text, colSpan: columns, style: "tableTitle", alignment: "right" }, ...Array.from({ length: columns - 1 }, () => ({}))];
}
function tableCell(text, options = {}) {
    return { text: String(text ?? "—"), margin: [3, 4, 3, 4], ...options };
}
function amountCell(value, currency, convertAmount) {
    return tableCell(money(value, currency, convertAmount), { alignment: "center", noWrap: true });
}
function statusLabel(status) {
    const value = String(status ?? "").trim().toLowerCase();
    if (["completed", "complete", "delivered", "مكتمل", "success", "successful", "done", "تم_التنفيذ", "ناجح"].includes(value)) return "مكتمل";
    if (["canceled", "cancelled", "canceled_by_user", "cancelled_by_user", "canceled_by_admin", "cancelled_by_admin", "user_canceled", "user_cancelled", "ملغى", "ملغي"].includes(value)) return "ملغى";
    if (["failed", "failure", "error", "فشل", "فاشل", "فاشلة"].includes(value)) return "فاشل";
    return "قيد التنفيذ";
}
function dateLabel(value, timeZone) {
    const date = new Date(value ?? "");
    if (!Number.isFinite(date.getTime())) return "غير متوفر";
    return new Intl.DateTimeFormat("ar-SA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
function metricsTable(report, currency, convertAmount) {
    const stats = report.stats;
    const rows = [
        ["إجمالي الطلبات", number(stats.total), "الطلبات المكتملة", number(stats.completed)],
        ["الطلبات الملغاة", number(stats.cancelled), "الطلبات الفاشلة", number(stats.failed)],
        ["قيد التنفيذ", number(stats.pending), "الكمية المكتملة غير المسترجعة", number(report.completedQuantity)],
        ["إجمالي المبيعات المكتملة", money(stats.completedSales, currency, convertAmount), "تكلفة المزوّد", money(stats.completedProviderCost, currency, convertAmount)],
        ["صافي الربح التقديري", money(stats.estimatedProfit, currency, convertAmount), "المبالغ المسترجعة", money(stats.refunded, currency, convertAmount)],
    ];
    return {
        table: {
            widths: ["*", 92, "*", 112],
            body: rows.map(row => row.map((value, index) => tableCell(value, index % 2 === 0 ? { bold: true, fillColor: "#EFF4F8" } : { alignment: "center" }))),
        },
        layout: {
            hLineColor: () => "#D7E0E8", vLineColor: () => "#D7E0E8", paddingLeft: () => 5, paddingRight: () => 5, paddingTop: () => 2, paddingBottom: () => 2,
        },
        margin: [0, 8, 0, 12],
    };
}
function providerContent(detail, currency, convertAmount, timeZone) {
    const providerName = String(detail.provider?.name ?? `المزوّد #${detail.providerId}`);
    const providerTitle = `تفاصيل المزوّد: ${providerName}`;
    const stats = detail.stats;
    const content = [
        { text: providerTitle, style: "sectionTitle", alignment: "right", margin: [0, 0, 0, 4] },
        { text: `رقم المزوّد: ${detail.providerId}    |    حالة الربط: ${detail.provider?.missing ? "غير موجود حاليًا" : detail.provider?.active === false ? "متوقف" : "مسجل"}    |    عملة حساب المزوّد: ${detail.provider?.currency ?? "غير محددة"}`, style: "small", alignment: "right", margin: [0, 0, 0, 8] },
        metricsTable({ stats, completedQuantity: detail.completedQuantity }, currency, convertAmount),
        { text: "ملخص الخدمات التابعة للمزوّد", style: "subTitle", alignment: "right", margin: [0, 3, 0, 5] },
    ];
    if (detail.services.length) {
        const serviceRows = [
            tableHeader(providerTitle, 8),
            ["الخدمة", "القسم", "إجمالي الطلبات", "المكتملة", "الكمية المكتملة", "المبيعات", "التكلفة", "الربح"].map((text) => tableCell(text, { bold: true, color: "#FFFFFF", fillColor: "#263B50", alignment: "center" })),
            ...detail.services.map(service => [
                tableCell(`${service.serviceName} (#${service.serviceId})`),
                tableCell(service.platform, { alignment: "center" }),
                tableCell(number(service.total), { alignment: "center" }),
                tableCell(number(service.completed), { alignment: "center" }),
                tableCell(number(service.completedQuantity), { alignment: "center" }),
                amountCell(service.completedSales, currency, convertAmount),
                amountCell(service.completedProviderCost, currency, convertAmount),
                amountCell(service.estimatedProfit, currency, convertAmount),
            ]),
        ];
        content.push({ table: { headerRows: 2, keepWithHeaderRows: 2, widths: ["*", 70, 60, 52, 75, 78, 78, 78], body: serviceRows }, layout: "lightHorizontalLines", margin: [0, 0, 0, 10] });
    } else {
        content.push({ text: "لا توجد خدمات مرتبطة بطلبات في هذا الشهر.", style: "small", alignment: "right", margin: [0, 0, 0, 10] });
    }
    content.push({ text: "تفاصيل الطلبات لدى هذا المزوّد", style: "subTitle", alignment: "right", margin: [0, 3, 0, 5] });
    const orderRows = [
        tableHeader(providerTitle, 8),
        ["رقم الطلب", "الخدمة", "التاريخ", "الحالة", "الكمية", "سعر العميل", "التكلفة المسجلة/المقدرة", "الربح المكتمل"].map(text => tableCell(text, { bold: true, color: "#FFFFFF", fillColor: "#263B50", alignment: "center" })),
        ...[...detail.orders].sort((a, b) => new Date(a.createdAt ?? 0) - new Date(b.createdAt ?? 0)).map(order => {
            const service = detail.serviceMap?.get(String(order.serviceId));
            const completed = ["مكتمل"].includes(statusLabel(order.status)) && !order.refundedAt;
            const sales = Number(order.cost) || 0;
            const cost = Math.max(0, Number(detail.getProviderCost?.(order) ?? order.providerCost) || 0);
            return [
                tableCell(`#${order.id ?? "—"}${order.providerOrderId ? ` / ${order.providerOrderId}` : ""}`, { alignment: "center" }),
                tableCell(service?.name ?? order.serviceName ?? `خدمة #${order.serviceId ?? "؟"}`),
                tableCell(dateLabel(order.createdAt, timeZone), { alignment: "center" }),
                tableCell(order.refundedAt ? "مكتمل - مسترجع" : statusLabel(order.status), { alignment: "center" }),
                tableCell(number(order.quantity), { alignment: "center" }),
                amountCell(sales, currency, convertAmount),
                amountCell(cost, currency, convertAmount),
                completed ? amountCell(sales - cost, currency, convertAmount) : tableCell("—", { alignment: "center" }),
            ];
        }),
    ];
    if (detail.orders.length) content.push({ table: { headerRows: 2, keepWithHeaderRows: 2, widths: [65, "*", 64, 56, 55, 82, 82, 88], body: orderRows }, layout: "lightHorizontalLines" });
    else content.push({ text: "لا توجد طلبات مسجلة لهذا المزوّد خلال الشهر.", style: "small", alignment: "right" });
    return content;
}

/** Creates a fully buffered, Arabic/RTL monthly provider report PDF. */
export async function generateMonthlyReportPdf(report, { currency = "﷼ج", convertAmount = value => value } = {}) {
    const content = [
        { text: "التقرير الشهري للبوت", style: "title", alignment: "right", margin: [0, 4, 0, 3] },
        { text: `الشهر المشمول: ${report.monthLabel}  |  توقيت التقرير: الرياض`, style: "subtitle", alignment: "right", margin: [0, 0, 0, 13] },
        { text: "الملخص العام", style: "sectionTitle", alignment: "right", margin: [0, 0, 0, 5] },
        metricsTable(report, currency, convertAmount),
        { text: `عدد المزوّدين في التقرير: ${number(report.providers.length)}  |  الطلبات غير المرتبطة بمزوّد: ${number(report.providerlessOrders.length)}`, style: "small", alignment: "right", margin: [0, 4, 0, 11] },
        { text: "تتضمن الصفحات التالية ملخصًا مستقلاً لكل مزوّد، تفصيل خدماته وطلباته وتكلفة المزوّد والربح التقديري.", style: "small", alignment: "right", margin: [0, 0, 0, 12] },
        ...(report.providers.length ? [
            { text: "ملخص مالي لكل مزوّد", style: "subTitle", alignment: "right", margin: [0, 0, 0, 5] },
            {
                table: {
                    headerRows: 2,
                    keepWithHeaderRows: 2,
                    widths: ["*", 72, 66, 100, 100, 100],
                    body: [
                        tableHeader("نظرة عامة على المزوّدين", 6),
                        ["المزوّد", "الطلبات", "المكتملة", "المبيعات", "تكلفة المزوّد", "الربح التقديري"].map(text => tableCell(text, { bold: true, color: "#FFFFFF", fillColor: "#263B50", alignment: "center" })),
                        ...report.providers.map(detail => [
                            tableCell(detail.provider?.name ?? `المزوّد #${detail.providerId}`),
                            tableCell(number(detail.stats.total), { alignment: "center" }),
                            tableCell(number(detail.stats.completed), { alignment: "center" }),
                            amountCell(detail.stats.completedSales, currency, convertAmount),
                            amountCell(detail.stats.completedProviderCost, currency, convertAmount),
                            amountCell(detail.stats.estimatedProfit, currency, convertAmount),
                        ]),
                    ],
                },
                layout: "lightHorizontalLines",
                margin: [0, 0, 0, 12],
            },
        ] : []),
        { text: "ملاحظة محاسبية: المبيعات وتكلفة المزوّد والربح التقديري تحتسب للطلبات المكتملة غير المسترجعة فقط. الربح = المبيعات المسجلة − تكلفة المزوّد المسجلة. الطلبات الملغاة أو الفاشلة لا تُحتسب لها تكلفة فعلية ما لم تكن محفوظة ضمن بيانات الطلب.", style: "note", alignment: "right", margin: [0, 0, 0, 8] },
    ];
    if (!report.providers.length) content.push({ text: "لا يوجد مزوّدون مسجلون حاليًا.", style: "small", alignment: "right", margin: [0, 8, 0, 0] });
    for (const detail of report.providers) {
        content.push({ text: "", pageBreak: "before" });
        const details = providerContent({ ...detail, serviceMap: new Map((report.services ?? []).map(service => [String(service.id), service])), getProviderCost: report.getProviderCost }, currency, convertAmount, report.timeZone);
        content.push(...details);
    }
    if (report.providerlessOrders?.length) {
        content.push({ text: "", pageBreak: "before" });
        const providerless = {
            providerId: "—", provider: { name: "طلبات دون مزوّد مرتبط" }, orders: report.providerlessOrders,
            stats: report.providerlessStats,
            completedQuantity: report.providerlessOrders.reduce((total, order) => total + (statusLabel(order.status) === "مكتمل" && !order.refundedAt ? Number(order.quantity) || 0 : 0), 0),
            services: [],
        };
        content.push(...providerContent({ ...providerless, serviceMap: new Map((report.services ?? []).map(service => [String(service.id), service])), getProviderCost: report.getProviderCost }, currency, convertAmount, report.timeZone));
    }

    const definition = {
        rtl: true,
        pageSize: "A4",
        pageOrientation: "landscape",
        pageMargins: [32, 38, 32, 38],
        defaultStyle: { font: "Cairo", fontSize: 8.5, color: "#243342" },
        styles: {
            title: { fontSize: 22, bold: true, color: "#173B57" },
            subtitle: { fontSize: 10, color: "#607589" },
            sectionTitle: { fontSize: 15, bold: true, color: "#173B57" },
            subTitle: { fontSize: 11, bold: true, color: "#245B78" },
            small: { fontSize: 8, color: "#526577" },
            note: { fontSize: 8, color: "#785E27", fillColor: "#FFF7E2", margin: [5, 6, 5, 6] },
            tableTitle: { fontSize: 9, bold: true, color: "#FFFFFF", fillColor: "#173B57", margin: [4, 6, 4, 6] },
        },
        content,
        footer: (currentPage, pageCount) => ({ text: `التقرير الشهري — ${report.monthLabel}     |     الصفحة ${currentPage} من ${pageCount}`, alignment: "center", fontSize: 7.5, color: "#718394", margin: [0, 12, 0, 0] }),
        info: { title: `التقرير الشهري ${report.monthKey}`, subject: "تفاصيل الطلبات والمزوّدين والمبيعات والتكاليف والأرباح", creator: "QahTan Plus Bot" },
    };
    return pdfmake.createPdf(definition).getBuffer();
}
