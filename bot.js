import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { decryptSecretObject, encryptSecretObject } from "./secret-storage.js";
import { dhruApiCandidates } from "./dhru-api.js";
import { hydrateProviderCredentials, serializeStoreWithEncryptedProviderCredentials } from "./provider-secrets.js";
import { isMainMenuSectionEnabled } from "./main-menu-sections.js";
import { isSubscriptionCatalogService } from "./subscription-catalog.js";
import { buildNewUserNotificationMessage, mergeNewUserNotificationChannelConfig, resolveNewUserNotificationChatId } from "./new-user-notification.js";
import { classifyProviderService, platformFromCategory } from "./platform-classifier.js";
import { conciseActivationDescription } from "./activation-description.js";
import { classifyProgrammingCategory, programmingCategoryLabel } from "./programming-categories.js";
import { cleanButtonFallbackMetadata, isAdminManagementKeyboard, withButtonEmojiFallback, withButtonStyle, withSubButtonStyles, withScreenButtonStyles } from "./button-styles.js";
import { buildPurchaseNotificationMessage, purchaseChannelButtons } from "./purchase-notification.js";
import { isCancelledOrder, isCompletedOrder, isFailedOrder, summarizeOrders } from "./admin-statistics.js";
import { buildMonthlyReportData, monthKeyForDate } from "./monthly-report-data.js";
import { generateMonthlyReportPdf } from "./monthly-report-pdf.js";
import { buildRechargeReportData } from "./recharge-report-data.js";
import { normalizeSouthPaymentMethod, buildSouthPaymentMessage } from "./south-payment-method.js";
import { normalizeTelegramChatTarget } from "./telegram-chat-target.js";
import { ordersAfterStatisticsReset, resetOrderStatistics, usersSinceStatisticsReset } from "./statistics-window.js";
import { buildFinanceDashboard } from "./finance-dashboard.js";
import { findProviderFallbacks } from "./provider-failover.js";
import { calculateProviderCost, resolveProviderPricingMode, saleCoversProviderCost } from "./provider-cost.js";
import { availableRashqPlatforms, rashqServiceBackCallback, serviceOrderCallbackData } from "./service-navigation.js";
import { extractProviderDeliveryItems, providerDeliveryContent } from "./provider-delivery.js";
import { findProviderService, providerServiceIdentityKey } from "./provider-service-identity.js";
import { providerStockInfo, providerServiceAvailability } from "./provider-stock.js";
import { normalizePandoraProduct, pandoraOrderPayload, pandoraQuotePayload, pandoraQuoteTotalInBase } from "./pandora-api.js";
import { BSC_DEFAULT_RECEIVING_ADDRESS, extractBscTransactionHash, testBscRpcConnection, verifyBscUsdtTransfer } from "./bep20-payments.js";
import { DEFAULT_BINANCE_PAY_RECIPIENT_ID, getBinanceFundingBalances, testBinancePayCredentials, testBinanceServiceStatus, verifyBinancePayTransaction } from "./binance-payments.js";
import { TRON_DEFAULT_RECEIVING_ADDRESS, extractTronTransactionHash, testTronRpcConnection, verifyTronUsdtTransfer } from "./tron-payments.js";
import { classifyProviderError, isSafeProviderFailoverError } from "./provider-errors.js";
import { buildOwnerOnlyCommandRequests } from "./telegram-command-scopes.js";
import { resetLegacyProviderMarkups, unlockLegacyAiProviderPrices } from "./provider-markup-migration.js";
import { compareReceiptAmount, parseReceiptAmount } from "./deposit-amount-verification.js";
import { detectBinanceTransactionMethod } from "./binance-transaction-routing.js";
import { createResellerApiCredential, findResellerApiClient, FixedWindowRateLimiter, parseResellerApiBody, resellerApiError } from "./reseller-api.js";
import { castContestVote, contestLeaderboard, contestParticipantPermalink, contestVoteButtonText, isContestChannelMember, normalizeContestName, parseContestChannelTarget } from "./contest-system.js";
import { buildIraqPaymentMessage, iraqPaymentCurrency, iraqPaymentMinimumAmount, iraqPaymentUsdEquivalent } from "./iraq-payment.js";
import { isProviderFailureStatus, isRefundableOrder } from "./order-refund-policy.js";
import { handleAssistantHttpRequest } from "./assistant-server.js";
if (existsSync(new URL("./.env", import.meta.url))) {
    for (const line of readFileSync(new URL("./.env", import.meta.url), "utf8").split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (match && !process.env[match[1]])
            process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
    }
}
const token = process.env.TELEGRAM_BOT_TOKEN ?? process.env.BOT_TOKEN;
if (!token)
    throw new Error("TELEGRAM_BOT_TOKEN is not configured");
const credentialEncryptionKey = String(process.env.SECRET_ENCRYPTION_KEY ?? "").trim() || token;
function decryptStoredCredential(record, purpose, migrate) {
    const current = decryptSecretObject(record, credentialEncryptionKey, purpose);
    if (current) return current;
    if (credentialEncryptionKey !== token) {
        const legacy = decryptSecretObject(record, token, purpose);
        if (legacy) {
            migrate?.(encryptSecretObject(legacy, credentialEncryptionKey, purpose));
            if (migrate) save();
            return legacy;
        }
    }
    return null;
}
const requestedPort = Number(process.env.PORT ?? 10000);
const healthPort = Number.isInteger(requestedPort) && requestedPort >= 1024 && requestedPort <= 65535 ? requestedPort : 10000;
const publicBaseUrl = String(process.env.PUBLIC_BASE_URL ?? process.env.RENDER_EXTERNAL_URL ?? "").trim().replace(/\/$/, "");
createServer((request, response) => {
    if (request.url?.split("?", 1)[0].startsWith("/assistant")) {
        void handleAssistantHttpRequest(request, response, { botToken: token, geminiApiKey: activeGeminiApiKey(), openSection: openAssistantSectionForUser }).then(handled => {
            if (!handled && !response.headersSent) { response.writeHead(404); response.end("Not found"); }
        }).catch(error => {
            console.error("Assistant HTTP handler failed:", error instanceof Error ? error.message : "unknown error");
            if (!response.headersSent) response.writeHead(500, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "assistant_internal_error" }));
            else response.destroy();
        });
        return;
    }
    if (request.url === "/health" || request.url === "/") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ ok: true, service: "telegram-bot" }));
        return;
    }
    if (request.url?.split("?", 1)[0].replace(/\/$/, "") === "/api/v2") {
        void handleResellerApiRequest(request, response).catch(error => {
            console.error("Reseller API handler failed:", error instanceof Error ? error.message : "unknown error");
            if (!response.headersSent) sendResellerApiJson(response, 500, resellerApiError("Internal server error", "internal_error"));
            else response.destroy();
        });
        return;
    }
    response.writeHead(404);
    response.end("Not found");
}).listen(healthPort, "0.0.0.0", () => console.log(`Health server listening on ${healthPort}`));
// يجب ضبط حساب المالك في متغيرات الاستضافة؛ لا نضمّن معرّفات حسابات في ملفات الرفع.
const ownerValue = process.env.OWNER_ID ?? process.env.ADMIN_ID ?? process.env.ADMIN_IDS?.split(",")[0] ?? "";
const OWNER_ID = Number(ownerValue);
if (!Number.isSafeInteger(OWNER_ID) || OWNER_ID <= 0)
    throw new Error("OWNER_ID must be configured with a valid Telegram user ID");
const api = `https://api.telegram.org/bot${token}`;
const NETWORK_TIMEOUT_MS = 30_000;
const DEFAULT_BSC_RPC_URL = "https://bsc-dataseed.binance.org/";
const BSC_ENV_RECEIVING_ADDRESS = String(process.env.BINANCE_BEP20_WALLET_ADDRESS ?? "").trim() || BSC_DEFAULT_RECEIVING_ADDRESS;
const BSC_REQUIRED_CONFIRMATIONS = Number(process.env.BSC_REQUIRED_CONFIRMATIONS ?? 3);
const BINANCE_PAY_ENV_RECIPIENT_ID = [process.env.BINANCE_PAY_RECIPIENT_ID, process.env.BINANCE_ID, DEFAULT_BINANCE_PAY_RECIPIENT_ID].map(value => String(value ?? "").trim()).find(Boolean) || "";
const DEFAULT_TRON_RPC_URL = "https://api.trongrid.io";
const TRON_ENV_RECEIVING_ADDRESS = String(process.env.TRON_USDT_WALLET_ADDRESS ?? "").trim() || TRON_DEFAULT_RECEIVING_ADDRESS;
const TRON_REQUIRED_CONFIRMATIONS = Number(process.env.TRON_REQUIRED_CONFIRMATIONS ?? 3);
const CRYPTO_PAYMENT_TTL_MS = 15 * 60 * 1000;
function paymentDestinations() {
    const configured = store?.binancePaymentDestinations ?? {};
    return {
        binancePayId: String(configured.binancePayId ?? BINANCE_PAY_ENV_RECIPIENT_ID).trim(),
        trc20Address: String(configured.trc20Address ?? TRON_ENV_RECEIVING_ADDRESS).trim(),
        bep20Address: String(configured.bep20Address ?? BSC_ENV_RECEIVING_ADDRESS).trim(),
    };
}
function binancePayRecipientId() { return paymentDestinations().binancePayId; }
function tronReceivingAddress() { return paymentDestinations().trc20Address; }
function bscReceivingAddress() { return paymentDestinations().bep20Address; }
const BCASH_SYRIA_QR_PATH = new URL("./bcash-syria-qr.jpg", import.meta.url).pathname;
const userBotCommands = [
    { command: "start", description: "القائمة الرئيسية" },
    { command: "rashq", description: "قسم الرشق" },
    { command: "cards", description: "قسم البطاقات" },
    { command: "subscriptions", description: "اشتراكات البرامج" },
    { command: "ai", description: "تفعيلات الذكاء الاصطناعي" },
];
const ownerOnlyBotCommands = [
    { command: "emojiid", description: "استخراج ID الإيموجي المخصص" },
    { command: "setnewuserschannel", description: "ربط مجموعة إشعارات التسجيل" },
    { command: "testnewuserschannel", description: "اختبار إشعارات المستخدمين الجدد" },
];
async function requestFetch(url, options = {}, timeoutMs = NETWORK_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    }
    finally {
        clearTimeout(timer);
    }
}
let offset = 0;
let botUsername = "";
const lastAdminMenuMessage = new Map();
const lastUserMenuMessage = new Map();
const recentStartResponses = new Map();
const ordersChannelInputSessions = new Set();
const ordersChannelMessageSessions = new Set();
const accessConfigPath = new URL("./access-config.json", import.meta.url).pathname;
const newUsersChannelOverridePath = new URL("./new-users-channel.json", import.meta.url).pathname;
function readJsonObject(path, fallback = {}) {
    try {
        const value = JSON.parse(readFileSync(path, "utf8"));
        return value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
    }
    catch (error) {
        console.error(`تعذر قراءة JSON: ${path}`, error instanceof Error ? error.message : error);
        return fallback;
    }
}
const accessConfig = existsSync(accessConfigPath) ? readJsonObject(accessConfigPath) : {};
const newUsersChannelOverride = existsSync(newUsersChannelOverridePath) ? readJsonObject(newUsersChannelOverridePath) : {};
const newUsersChannelConfig = mergeNewUserNotificationChannelConfig(accessConfig.newUsersChannel, newUsersChannelOverride);
const DEFAULT_ORDERS_CHANNEL_TARGET = "@QPlusActivations";
let ordersChannelTarget = String(accessConfig.ordersChannel?.channel || process.env.ORDERS_CHANNEL_ID?.trim() || DEFAULT_ORDERS_CHANNEL_TARGET).trim();
let ordersChannelEnabled = accessConfig.ordersChannel?.enabled !== false;
let ordersChannelId = ordersChannelEnabled ? normalizeTelegramChatTarget(ordersChannelTarget) : "";
let activationChannelTarget = String(accessConfig.activationChannel?.channel ?? "").trim();
let activationChannelId = accessConfig.activationChannel?.enabled === false ? "" : normalizeTelegramChatTarget(activationChannelTarget);
const activationChannelInputSessions = new Set();
if (ordersChannelEnabled && ordersChannelTarget && !ordersChannelId) console.warn("Orders channel target is invalid; use a Telegram chat ID, @username, or t.me/c private channel link.");
// Notification messages use only their own channel configuration; never reuse the purchase destination.
let newUsersChatId = resolveNewUserNotificationChatId(newUsersChannelConfig, process.env.NEW_USERS_CHAT_ID);
const newUsersInviteUrl = newUsersChannelConfig.inviteUrl ?? process.env.NEW_USERS_INVITE_URL ?? "";
let supportUsername = accessConfig.supportUsername === "" ? "" : String(accessConfig.supportUsername ?? process.env.SUPPORT_USERNAME ?? "QahTanPlusSupport").replace(/^@/, "").replace(/[^A-Za-z0-9_]/g, "").trim() || "QahTanPlusSupport";
let supportUrl = supportUsername ? `https://t.me/${supportUsername}` : "";
const blockedTelegramPlatforms = new Set(["telegram_stars", "telegram_premium_3m", "telegram_premium_6m"]);
let forceSubscription = accessConfig.mandatorySubscription?.enabled ?? accessConfig.forceSubscription ?? false;
const requirePhoneOnLogin = accessConfig.phoneSharing?.enabled ?? accessConfig.requirePhoneOnLogin ?? false;
const configuredChannels = accessConfig.mandatorySubscription?.channels ?? accessConfig.requiredChannels ?? [];
let requiredChannels = configuredChannels.map(channel => channel.startsWith("@") ? channel : `@${channel}`);
const pendingStartPayloads = new Map();
const pendingPhoneVerification = new Map();
const resellerApiIpLimiter = new FixedWindowRateLimiter({ limit: 1200, windowMs: 60_000 });
const resellerApiClientLimiter = new FixedWindowRateLimiter({ limit: 60, windowMs: 60_000 });
const resellerApiOrderLocks = new Map();
const activeProviderOrderUsers = new Set();
const resellerApiAdminSessions = new Map();
let waitingForReward = new Set();
let waitingForMarkup = new Set();
let waitingForGameMarkup = new Set();
let waitingForDigitalMarkup = new Set();
let waitingForAiMarkup = new Set();
let waitingForReferralPercent = new Set();
let waitingForBroadcast = new Set();
const transferSessions = new Map();
const assistantTextSessions = new Set();
const assistantTextHistory = new Map();
const buttonEditSessions = new Map();
const paymentAccountEditSessions = new Map();
const paymentMethodAdminSessions = new Map();
const southPaymentAdminSessions = new Map();
const binancePayCredentialSessions = new Map();
const networkCredentialSessions = new Map();
const geminiCredentialSessions = new Set();
const emojiIdSessions = new Set();
const refundSessions = new Map();
const orderLookupSessions = new Set();
const cardSessions = new Map();
const serviceSessions = new Map();
const manualStockDeleteSessions = new Map();
const manualAiServiceDeleteSessions = new Map();
const providerSessions = new Map();
const orderSessions = new Map();
const accountAdminSessions = new Map();
const adminLookupSessions = new Map();
const adminManagementSessions = new Map();
const toolAdminSessions = new Map();
const freeToolAdminSessions = new Map();
const toolPurchaseSessions = new Map();
const mandatorySubscriptionSessions = new Map();
const rechargeSessions = new Map();
const depositAmountReviewSessions = new Map();
const contestEntrySessions = new Map();
const contestAdminSessions = new Map();
const currencyAdminSessions = new Map();
const supportAdminSessions = new Set();
const interactiveSessionStores = [
    transferSessions, buttonEditSessions, paymentAccountEditSessions, paymentMethodAdminSessions, binancePayCredentialSessions, networkCredentialSessions, emojiIdSessions,
    refundSessions, orderLookupSessions, cardSessions, serviceSessions,
    manualStockDeleteSessions, manualAiServiceDeleteSessions, providerSessions,
    orderSessions, accountAdminSessions, adminLookupSessions, adminManagementSessions, resellerApiAdminSessions,
    toolAdminSessions, freeToolAdminSessions, toolPurchaseSessions, mandatorySubscriptionSessions, rechargeSessions, depositAmountReviewSessions, contestEntrySessions, contestAdminSessions,
    waitingForReward, waitingForMarkup, waitingForGameMarkup, waitingForDigitalMarkup, waitingForReferralPercent,
    waitingForAiMarkup, waitingForBroadcast, geminiCredentialSessions, assistantTextSessions,
    ordersChannelInputSessions, ordersChannelMessageSessions, currencyAdminSessions, supportAdminSessions, activationChannelInputSessions,
];
// يمكن وضع قاعدة البيانات خارج مجلد الكود حتى لا تستبدلها تحديثات البوت.
const storePath = process.env.DATA_FILE_PATH?.trim() ? resolve(process.env.DATA_FILE_PATH.trim()) : new URL("./standalone-data.json", import.meta.url).pathname;
mkdirSync(dirname(storePath), { recursive: true });
const storeBackupPath = `${storePath}.bak`;
const configuredStoreBackupIntervalMs = Number(process.env.STORE_BACKUP_INTERVAL_MS ?? 600_000);
const STORE_BACKUP_INTERVAL_MS = Number.isFinite(configuredStoreBackupIntervalMs) ? Math.max(60_000, configuredStoreBackupIntervalMs) : 600_000;
let lastStoreBackupAt = 0;
const initialStore = { schemaVersion: 2, adminIds: [], users: {}, reward: 0, rewardUsd: 0.10, referralPercent: 0, markupPercent: 0, gameMarkupPercent: 0, digitalMarkupPercent: 0, aiMarkupPercent: 0, providerPriceOnlyInitialized: true, giftCards: {}, services: [], providers: [], tools: [], freeTools: [], toolOrders: [], paymentMethods: [], requiredChannels: [], mandatorySubscriptionEnabled: false, mandatorySubscriptionTitle: "🔒︙اشتراك إجباري", mandatorySubscriptionText: "⚠️︙عذراً، لا يمكنك استخدام البوت إلا بعد الاشتراك في القنوات التالية:", mandatoryJoinButtonText: "📢 انضم إلى", mandatoryVerifyButtonText: "✅ تحقق من الاشتراك", mainMenuSections: {}, orders: [], balanceLogs: [], depositRequests: [], adminStatsResetAt: "", adminStatsResetUserCount: 0, southPaymentMethod: null, binancePaymentDestinations: {}, contest: { active: false, title: "قحطان بلاس", prizeText: "", channelId: "", channelUrl: "", participants: [], voters: {} } };
// أسعار الصرف مطلوبة أثناء إعادة حساب أسعار الخدمات عند تحميل قاعدة البيانات.
const SOUTH_YER_PER_USD = 1600;
const NORTH_YER_PER_USD = 538;
const SAR_PER_USD = 3.8;
const SOUTH_YER_PER_SAR = SOUTH_YER_PER_USD / SAR_PER_USD;
const LOW_STOCK_ALERT_THRESHOLD = 5;
function loadStore() {
    for (const candidate of [storePath, storeBackupPath]) {
        if (!existsSync(candidate)) continue;
        try {
            const value = JSON.parse(readFileSync(candidate, "utf8"));
            if (value && typeof value === "object" && !Array.isArray(value)) {
                if (candidate === storeBackupPath && storePath !== storeBackupPath) {
                    const recoveredPath = `${storePath}.recovered`;
                    writeFileSync(recoveredPath, JSON.stringify(value, null, 2));
                    chmodSync(recoveredPath, 0o600);
                    renameSync(recoveredPath, storePath);
                }
                return value;
            }
        }
        catch (error) {
            console.error(`قاعدة البيانات تالفة أو غير قابلة للقراءة: ${candidate}`, error instanceof Error ? error.message : error);
        }
    }
    return structuredClone(initialStore);
}
let store = loadStore();
hydrateProviderCredentials(store.providers, token);
store.referralPercent = Number.isFinite(Number(store.referralPercent)) ? Math.min(100, Math.max(0, Number(store.referralPercent))) : 0;
store.adminIds = Array.isArray(store.adminIds) ? store.adminIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0 && id !== OWNER_ID) : [];
store.buttonLabels ??= {};
store.buttonIcons ??= {};
store.buttonStyles ??= {};
if (!store.buttonStyles || typeof store.buttonStyles !== "object" || Array.isArray(store.buttonStyles)) store.buttonStyles = {};
store.buttonStyle ??= "";
store.subButtonStyles ??= {};
if (!store.subButtonStyles || typeof store.subButtonStyles !== "object" || Array.isArray(store.subButtonStyles)) store.subButtonStyles = {};
store.buttonScreenColors ??= {};
if (!store.buttonScreenColors || typeof store.buttonScreenColors !== "object" || Array.isArray(store.buttonScreenColors)) store.buttonScreenColors = {};
store.mainMenuSections ??= {};
store.paymentMethods = Array.isArray(store.paymentMethods) ? store.paymentMethods.filter(method => method && Number.isSafeInteger(Number(method.id)) && Number(method.id) > 0 && String(method.name ?? "").trim() && String(method.details ?? "").trim()).map(method => ({ id: Number(method.id), name: String(method.name).trim().slice(0, 48), details: String(method.details).trim().slice(0, 3000), emoji: String(method.emoji ?? "💳").slice(0, 8), active: method.active !== false })) : [];
const buttonScreenCatalog = new Map();
const buttonScreenPickerIndices = new Map();
function isAdmin(userId) {
    const id = Number(userId);
    return id === OWNER_ID || store.adminIds.includes(id);
}
function isOwner(userId) { return Number(userId) === OWNER_ID; }
function storedBinancePayCredentials() {
    const credentials = decryptStoredCredential(store.binancePayCredentialsEncrypted, "binance-pay-api-credentials", value => { store.binancePayCredentialsEncrypted = value; });
    if (typeof credentials?.apiKey !== "string" || typeof credentials?.apiSecret !== "string") return null;
    const apiKey = credentials.apiKey.trim();
    const apiSecret = credentials.apiSecret.trim();
    return apiKey && apiSecret ? { apiKey, apiSecret } : null;
}
function activeBinancePayCredentials() {
    const stored = storedBinancePayCredentials();
    if (stored) return stored;
    const apiKey = String(process.env.BINANCE_API_KEY ?? "").trim();
    const apiSecret = String(process.env.BINANCE_API_SECRET ?? "").trim();
    return apiKey && apiSecret ? { apiKey, apiSecret } : null;
}
function binancePayCredentialsSource() {
    if (storedBinancePayCredentials()) return "مضافة ومشفّرة من لوحة المالك";
    if (String(process.env.BINANCE_API_KEY ?? "").trim() && String(process.env.BINANCE_API_SECRET ?? "").trim()) return "مضافة من إعدادات الاستضافة";
    if (store.binancePayCredentialsEncrypted) return "محفوظة لكن تعذرت قراءتها؛ أعد إدخالها من لوحة المالك";
    return "غير مضافة";
}
function storedTronNetworkSettings() {
    const settings = decryptStoredCredential(store.tronNetworkSettingsEncrypted, "tron-network-settings-v1", value => { store.tronNetworkSettingsEncrypted = value; });
    return settings && typeof settings === "object" ? settings : null;
}
function storedBscNetworkSettings() {
    const settings = decryptStoredCredential(store.bscNetworkSettingsEncrypted, "bsc-network-settings-v1", value => { store.bscNetworkSettingsEncrypted = value; });
    return settings && typeof settings === "object" ? settings : null;
}
function activeTronRpcUrl() {
    return String(storedTronNetworkSettings()?.rpcUrl ?? process.env.TRON_RPC_URL ?? DEFAULT_TRON_RPC_URL).trim();
}
function activeTronApiKey() {
    return String(storedTronNetworkSettings()?.apiKey ?? process.env.TRONGRID_API_KEY ?? "").trim();
}
function activeBscRpcUrl() {
    return String(storedBscNetworkSettings()?.rpcUrl ?? process.env.BSC_RPC_URL ?? DEFAULT_BSC_RPC_URL).trim();
}
function tronNetworkSettingsSource() {
    if (storedTronNetworkSettings()) return "إعدادات TRON محفوظة ومشفّرة من لوحة المالك";
    if (String(process.env.TRONGRID_API_KEY ?? "").trim() || String(process.env.TRON_RPC_URL ?? "").trim()) return "مضافة من إعدادات الاستضافة";
    if (store.tronNetworkSettingsEncrypted) return "إعداد محفوظ لكن تعذرت قراءته؛ أعد إدخاله من لوحة المالك";
    return "النقطة العامة مفعّلة؛ المفتاح اختياري";
}
function bscNetworkSettingsSource() {
    if (storedBscNetworkSettings()?.rpcUrl) return "رابط RPC مخصص محفوظ ومشفّر من لوحة المالك";
    if (String(process.env.BSC_RPC_URL ?? "").trim()) return "رابط RPC مضاف من إعدادات الاستضافة";
    if (store.bscNetworkSettingsEncrypted) return "إعداد محفوظ لكن تعذرت قراءته؛ أعد إدخال رابط RPC من لوحة المالك";
    return "نقطة BNB Smart Chain العامة الافتراضية";
}
function storeTronNetworkSettings(settings) {
    const apiKey = String(settings.apiKey ?? "").trim();
    const rpcUrl = String(settings.rpcUrl ?? "").trim();
    if (!apiKey && !rpcUrl) delete store.tronNetworkSettingsEncrypted;
    else store.tronNetworkSettingsEncrypted = encryptSecretObject({ ...(apiKey ? { apiKey } : {}), ...(rpcUrl ? { rpcUrl } : {}) }, credentialEncryptionKey, "tron-network-settings-v1");
    save();
}
function storeBscNetworkSettings(settings) {
    const rpcUrl = String(settings.rpcUrl ?? "").trim();
    if (!rpcUrl) delete store.bscNetworkSettingsEncrypted;
    else store.bscNetworkSettingsEncrypted = encryptSecretObject({ rpcUrl }, credentialEncryptionKey, "bsc-network-settings-v1");
    save();
}
function storedGeminiApiKey() {
    const credentials = decryptStoredCredential(store.geminiApiCredentialsEncrypted, "gemini-live-api-key-v1", value => { store.geminiApiCredentialsEncrypted = value; });
    return typeof credentials?.apiKey === "string" && credentials.apiKey.trim() ? credentials.apiKey.trim() : "";
}
function activeGeminiApiKey() { return storedGeminiApiKey() || String(process.env.GEMINI_API_KEY ?? "").trim(); }
function geminiApiKeySource() {
    if (storedGeminiApiKey()) return "مضافة ومشفّرة من لوحة المالك";
    if (String(process.env.GEMINI_API_KEY ?? "").trim()) return "مضافة من إعدادات الاستضافة";
    if (store.geminiApiCredentialsEncrypted) return "محفوظة لكن تعذرت قراءتها؛ أعد إدخالها من لوحة المالك";
    return "غير مضافة";
}
function storeGeminiApiKey(apiKey) {
    const value = String(apiKey ?? "").trim();
    if (!value) delete store.geminiApiCredentialsEncrypted;
    else store.geminiApiCredentialsEncrypted = encryptSecretObject({ apiKey: value }, credentialEncryptionKey, "gemini-live-api-key-v1");
    save();
}
store.schemaVersion ??= 2;
store.reward ??= 0;
// Referral rewards are configured in USD and stored separately from the
// internal South-YER base balance. Older versions displayed this setting as a
// plain reward amount, so treat it as USD during the one-time migration.
if (store.rewardUsd === undefined) {
    const legacyReward = Number(store.reward ?? 0);
    const configuredReward = Number(process.env.REFERRAL_REWARD_USD ?? process.env.REFERRAL_REWARD ?? legacyReward);
    store.rewardUsd = Number.isFinite(configuredReward) ? Math.min(0.99, Math.max(0, configuredReward)) : 0;
}
store.rewardUsd = Number.isFinite(Number(store.rewardUsd)) ? Math.min(0.99, Math.max(0, Number(store.rewardUsd))) : 0;
store.reward = store.rewardUsd * 1600;
store.maintenanceMode ??= false;
store.markupPercent ??= 0;
store.gameMarkupPercent ??= 0;
// أسعار الألعاب والبطاقات والاشتراكات الرقمية تُعرض كما يرسلها المزود، بلا زيادة.
// مسار MegaTec يعتمد على Basic Auth وبيانات الخدمة فقط بعد إلغاء حماية IP.
store.digitalMarkupPercent ??= 0;
store.aiMarkupPercent ??= 0;
// تصفير هوامش المزامنة القديمة مرة واحدة؛ الأسعار تبدأ بتكلفة المزود.
const legacyProviderPriceMigrationApplied = resetLegacyProviderMarkups(store);
store.users ??= {};
store.contest ??= { active: false, title: "قحطان بلاس", channelId: "", channelUrl: "", participants: [], voters: {} };
store.contest.active = Boolean(store.contest.active);
store.contest.title = String(store.contest.title ?? "قحطان بلاس");
store.contest.prizeText = String(store.contest.prizeText ?? "");
store.contest.channelId = String(store.contest.channelId ?? "");
store.contest.channelUrl = String(store.contest.channelUrl ?? "");
store.contest.participants = Array.isArray(store.contest.participants) ? store.contest.participants : [];
store.contest.voters = store.contest.voters && typeof store.contest.voters === "object" && !Array.isArray(store.contest.voters) ? store.contest.voters : {};
store.contest.voteDetails = store.contest.voteDetails && typeof store.contest.voteDetails === "object" && !Array.isArray(store.contest.voteDetails) ? store.contest.voteDetails : {};
store.contest.rejectedVoters = store.contest.rejectedVoters && typeof store.contest.rejectedVoters === "object" && !Array.isArray(store.contest.rejectedVoters) ? store.contest.rejectedVoters : {};
store.contest.removedParticipants = Array.isArray(store.contest.removedParticipants) ? store.contest.removedParticipants : [];
store.contest.nextParticipantId = Math.max(Number(store.contest.nextParticipantId) || 1, ...store.contest.participants.map(item => Number(item.id) + 1).filter(Number.isFinite));
store.resellerApiClients = Array.isArray(store.resellerApiClients) ? store.resellerApiClients : [];
store.resellerApiRequestRefs = Array.isArray(store.resellerApiRequestRefs) ? store.resellerApiRequestRefs : [];
store.giftCards ??= {};
store.services ??= [];
if (legacyProviderPriceMigrationApplied) unlockLegacyAiProviderPrices(store.services, isAiActivationService);
store.providers ??= [];
store.freeTools ??= [];
if (!Array.isArray(store.freeTools)) store.freeTools = [];
store.orders = Array.isArray(store.orders) ? store.orders : [];
for (const order of store.orders) {
    if (order.apiClientId && order.status === "submitting") {
        order.status = "submission_unknown";
        const refRecord = store.resellerApiRequestRefs.find(entry => Number(entry.orderId) === Number(order.id));
        if (refRecord?.status === "processing") refRecord.status = "unknown";
    }
}
store.southPaymentMethod ??= null;
store.adminStatsResetAt ??= "";
store.adminStatsResetUserCount = Number.isFinite(Number(store.adminStatsResetUserCount)) ? Math.max(0, Math.floor(Number(store.adminStatsResetUserCount))) : 0;
store.balanceLogs ??= [];
store.depositRequests ??= [];
store.binancePayCredentialsEncrypted ??= null;
store.customCurrencies = Array.isArray(store.customCurrencies) ? store.customCurrencies : [];
store.tools ??= [];
store.toolOrders ??= [];
store.services = store.services.filter(service => !blockedTelegramPlatforms.has(classifyProviderService({ platform: service.platform, category: service.category, type: service.serviceType, name: service.name, service: service.description })));
// الحسابات الجديدة والقديمة التي لم تحدد عملة تستخدم الدولار افتراضيًا.
// الأرصدة الداخلية محفوظة بقاعدة الريال الجنوبي، لذلك لا نغيّر قيمة الرصيد.
function normalizeCurrency(currency) {
    const value = currency ?? {};
    const currencies = { USD: { label: "الدولار الأمريكي 🇺🇸", symbol: "$" }, YER_NORTH: { label: "ريال يمني / شمال 🇾🇪", symbol: "﷼ش" }, YER_SOUTH: { label: "ريال يمني / جنوب 🇾🇪", symbol: "﷼ج" }, SAR: { label: "ريال سعودي 🇸🇦", symbol: "ر.س" } };
    for (const custom of store.customCurrencies) if (custom?.code && custom?.symbol) currencies[String(custom.code).toUpperCase()] = { label: String(custom.label ?? custom.name ?? custom.code), symbol: String(custom.symbol) };
    const code = String(value.code ?? "").toUpperCase();
    const known = currencies[code] ?? Object.values(currencies).find(item => item.symbol === String(value.symbol ?? "")) ?? currencies.USD;
    const normalizedCode = currencies[code] ? code : Object.entries(currencies).find(([, item]) => item.symbol === String(value.symbol ?? ""))?.[0] ?? "USD";
    return { code: normalizedCode, label: value.label || known.label, symbol: known.symbol };
}
function minimumRechargeAmount(currency) {
    const code = normalizeCurrency(currency).code;
    return ({ USD: 1, SAR: 5, YER_NORTH: 500, YER_SOUTH: 1000 })[code] ?? 1;
}
function minimumRechargeLabel(currency) {
    const normalized = normalizeCurrency(currency);
    const amount = minimumRechargeAmount(normalized);
    return `${formatNumber(amount, 0)} ${normalized.code === "USD" ? "USD" : normalized.symbol}`;
}
for (const user of Object.values(store.users)) {
    user.currency = normalizeCurrency(user.currency);
}
store.requiredChannels ??= requiredChannels;
store.mandatorySubscriptionEnabled ??= forceSubscription;
store.mandatorySubscriptionTitle ??= "🔒︙اشتراك إجباري";
store.mandatorySubscriptionText ??= "⚠️︙عذراً، لا يمكنك استخدام البوت إلا بعد الاشتراك في القنوات التالية:";
store.mandatoryJoinButtonText ??= "📢 انضم إلى";
store.mandatoryVerifyButtonText ??= "✅ تحقق من الاشتراك";
requiredChannels = Array.from(new Set(store.requiredChannels.map(channel => String(channel).trim()).filter(Boolean).map(channel => channel.startsWith("@") ? channel : `@${channel}`)));
store.requiredChannels = requiredChannels;
forceSubscription = Boolean(store.mandatorySubscriptionEnabled);
const providerIds = new Set(store.providers.map(provider => provider.id));
store.services = store.services.filter(service => !service.providerId || providerIds.has(service.providerId));
for (const service of store.services) {
    service.platform = classifyProviderService({ platform: service.platform, category: service.category, type: service.serviceType, name: service.name });
    if (service.providerId && service.rate !== undefined && !service.priceLocked) {
        const isGame = service.platform === "games";
        const isAi = isAiActivationService(service);
        const isDigital = ["cards", "subscriptions"].includes(service.platform);
        const isRashq = !isGame && !isAi && !isDigital;
        const markupPercent = isGame ? store.gameMarkupPercent : isAi ? store.aiMarkupPercent : isDigital ? store.digitalMarkupPercent : isRashq ? store.markupPercent : 0;
        const provider = service.providerId ? store.providers.find(item => item.id === service.providerId) : undefined;
        const rateBase = Number.isFinite(Number(service.rateBase)) && service.providerCurrency ? Number(service.rateBase) : providerRateToBase(Number(service.rate), { currency: service.providerCurrency ?? provider?.currency });
        service.rateBase = rateBase;
        service.priceBase = roundServicePrice(rateBase * (1 + markupPercent / 100));
        service.price = service.priceBase;
    }
}
save();
function save() {
    const saveStartedAt = Date.now();
    const snapshot = JSON.stringify(serializeStoreWithEncryptedProviderCredentials(store, token), null, 2);
    const tempPath = `${storePath}.tmp`;
    let backupCreated = false;
    const now = Date.now();
    if (existsSync(storePath) && now - lastStoreBackupAt >= STORE_BACKUP_INTERVAL_MS) {
        copyFileSync(storePath, storeBackupPath);
        lastStoreBackupAt = now;
        backupCreated = true;
    }
    writeFileSync(tempPath, snapshot);
    try {
        chmodSync(tempPath, 0o600);
        if (existsSync(storePath)) chmodSync(storePath, 0o600);
        if (existsSync(storeBackupPath)) chmodSync(storeBackupPath, 0o600);
        chmodSync(dirname(storePath), 0o700);
    }
    catch (error) {
        console.warn("تعذر ضبط أذونات ملفات قاعدة البيانات:", error instanceof Error ? error.message : error);
    }
    renameSync(tempPath, storePath);
    const saveDurationMs = Date.now() - saveStartedAt;
    if (saveDurationMs >= 100)
        console.warn(`[Store save] slow save: ${saveDurationMs}ms, ${Buffer.byteLength(snapshot)} bytes, backup=${backupCreated}`);
}
// لا تتم إضافة أي مزود تلقائيًا من متغيرات البيئة؛ الإضافة تتم يدويًا من لوحة الإدارة فقط.
function roundServicePrice(value) { return Math.round((value + Number.EPSILON) * 10000) / 10000; }
function roundMoney(value) { return Math.round((value + Number.EPSILON) * 100) / 100; }
function logBalance(userId, amount, direction, reason, adminId, notifyUser = true) { store.balanceLogs.push({ id: (store.balanceLogs.at(-1)?.id ?? 0) + 1, userId, amount: roundMoney(amount), direction, reason, adminId, createdAt: new Date().toISOString(), notifyUser }); }
function adminUserText(userId) { const user = getUser(userId); const orders = store.orders.filter(order => order.userId === userId); const currency = user.currency?.symbol ?? "﷼ج"; return `👤 المستخدم ${accountCode(userId)}\n🆔 ID: ${userId}\n💰 الرصيد: ${formatCurrency(displayAmount(user.balance, user), 4)}${currency}\n💸 إجمالي الإنفاق: ${formatCurrency(displayAmount(user.spending, user), 4)}${currency}\n↩️ المسترجع: ${formatCurrency(displayAmount(user.refunded, user), 4)}${currency}\n📦 عدد الطلبات: ${orders.length}\n🚫 الحالة: ${user.banned ? "محظور" : "نشط"}`; }
function adminStatsProviderCost(order, providerId) {
    if (order?.providerCost !== undefined && order?.providerCost !== null && Number.isFinite(Number(order.providerCost))) return Number(order.providerCost);
    if (!providerId) return 0;
    const service = store.services.find(item => String(item.id) === String(order.serviceId));
    if (!service) return 0;
    const provider = store.providers.find(item => String(item.id) === String(providerId));
    const savedRate = service.rateBase;
    const fallbackRate = service.rate ?? service.providerPrice ?? service.price ?? 0;
    const unit = savedRate !== undefined && savedRate !== null && savedRate !== "" && Number.isFinite(Number(savedRate)) ? Number(savedRate) : providerRateToBase(Number(fallbackRate), provider);
    const mode = serviceBillingMode(service);
    return calculateProviderCost(unit, Number(order.quantity ?? 0), { perUnit: mode === "per_unit", fixedPrice: mode === "fixed" });
}
function adminStatsOrders() { return ordersAfterStatisticsReset(store.orders, store.adminStatsResetAt); }
function adminStatsData() { return summarizeOrders(adminStatsOrders(), store.services, adminStatsProviderCost); }
function adminStatsMoney(value) {
    const currency = normalizeCurrency({ code: store.adminStatsCurrency ?? "YER_SOUTH" });
    return `${formatCurrency(displayAmount(Number(value) || 0, { currency }), 4)}${currency.symbol}`;
}
function adminStatsText() {
    const stats = adminStatsData().total;
    const currency = normalizeCurrency({ code: store.adminStatsCurrency ?? "YER_SOUTH" });
    const resetTime = Date.parse(String(store.adminStatsResetAt ?? ""));
    const hasReset = Number.isFinite(resetTime);
    const period = hasReset
        ? new Intl.DateTimeFormat("ar-SA", { timeZone: "Asia/Riyadh", dateStyle: "medium", timeStyle: "short" }).format(new Date(resetTime))
        : "بداية السجلات";
    const usersCount = hasReset
        ? usersSinceStatisticsReset(Object.keys(store.users).length, store.adminStatsResetUserCount)
        : Object.keys(store.users).length;
    const usersLabel = hasReset ? "المستخدمون الجدد منذ التصفير" : "المستخدمون";
    return `📊 إحصائيات البوت\n\n🕒 الإحصائيات ${hasReset ? "منذ" : "من"}: ${period}\n💱 عملة العرض: ${currency.label}\n👥 ${usersLabel}: ${usersCount}\n📦 إجمالي الطلبات: ${stats.total}\n✅ مكتملة: ${stats.completed}\n❌ ملغاة: ${stats.cancelled}\n⚠️ فاشلة: ${stats.failed}\n⏳ قيد التنفيذ: ${stats.pending}\n🧩 طلبات مرتبطة بمزوّد: ${stats.providerOrders} عبر ${stats.providerCount} مزوّد\n\n💸 مبيعات الطلبات المكتملة غير المسترجعة: ${adminStatsMoney(stats.completedSales)}\n↩️ إجمالي المبالغ المسترجعة: ${adminStatsMoney(stats.refunded)}\n🏦 تكلفة المزوّد للطلبات المكتملة: ${adminStatsMoney(stats.completedProviderCost)}\n📈 الربح التقديري للطلبات المكتملة: ${adminStatsMoney(stats.estimatedProfit)}\n\nالربح تقديري ويُحسب من الطلبات المكتملة فقط بعد خصم تكلفة المزوّد المسجلة. يُحذف سجل الطلبات النشط عند التأكيد، وتبقى أرصدة المستخدمين وسجل حركات الرصيد محفوظة.`;
}
function adminFinanceDashboardText() {
    const dashboard = buildFinanceDashboard({ orders: adminStatsOrders(), services: store.services, getProviderCost: adminStatsProviderCost, now: new Date(), timeZone: "Asia/Riyadh" });
    const s = stats => `✅ ${stats.completed} مكتمل | 💸 مبيعات ${adminStatsMoney(stats.completedSales)} | 🏦 تكلفة ${adminStatsMoney(stats.completedProviderCost)} | 📈 ربح ${adminStatsMoney(stats.estimatedProfit)}`;
    const delta = (current, previous) => {
        const difference = Number(current.estimatedProfit) - Number(previous.estimatedProfit);
        return `${difference >= 0 ? "↑ +" : "↓ −"}${adminStatsMoney(Math.abs(difference))}`;
    };
    const providers = store.providers;
    const healthy = providers.filter(provider => provider.healthStatus === "healthy").length;
    const unavailable = providers.filter(provider => provider.healthStatus === "unavailable").length;
    const untested = Math.max(0, providers.length - healthy - unavailable);
    const lowBalance = providers.filter(provider => provider.lowBalanceAlertActive === true).length;
    const blockedServices = store.services.filter(service => service.lossProtectionBlocked === true).length;
    const top = dashboard.topServices.length ? dashboard.topServices.slice(0, 3).map((item, index) => `${index + 1}. ${escapeHtml(item.serviceName.slice(0, 70))} — ربح ${adminStatsMoney(item.profit)} (${item.orders} طلب)`).join("\n") : "لا توجد طلبات مكتملة غير مسترجعة هذا الشهر.";
    return `📈 لوحة الأرباح المباشرة\n🕒 تعتمد اليوم والشهر على توقيت الرياض\n💱 عملة العرض: ${normalizeCurrency({ code: store.adminStatsCurrency ?? "YER_SOUTH" }).label}\n\n📅 اليوم ${dashboard.today.key}\n${s(dashboard.today.stats)}\nمقارنة بأمس ${dashboard.today.previous.key}: ${delta(dashboard.today.stats, dashboard.today.previous.stats)}\n\n🗓 الشهر ${dashboard.month.key}\n${s(dashboard.month.stats)}\nمقارنة بالشهر السابق ${dashboard.month.previous.key}: ${delta(dashboard.month.stats, dashboard.month.previous.stats)}\n\n🏆 أعلى الخدمات ربحًا هذا الشهر\n${top}\n\n🔌 صحة المزوّدين: ✅ ${healthy} متصل | 🚨 ${unavailable} غير متاح | ⏳ ${untested} لم يُفحص | ⚠️ ${lowBalance} رصيد منخفض\n🛑 خدمات محجوبة لحماية الربح: ${blockedServices}\n\nالربح للطلبات المكتملة غير المسترجعة فقط، باستخدام تكلفة المزوّد المسجلة.`;
}
function adminFinanceDashboardKeyboard() {
    return { inline_keyboard: [[{ text: "🔄 فحص صحة المزوّدين الآن", callback_data: "provider_health_check" }], [{ text: "📄 تقرير الشهر PDF", callback_data: "admin_stats_monthly_report" }], [{ text: "🔗 إدارة المزوّدين", callback_data: "provider_list" }], [{ text: "🔙 الإحصائيات", callback_data: "admin_stats" }]] };
}
function adminStatsKeyboard(userId) {
    const current = normalizeCurrency({ code: store.adminStatsCurrency ?? "YER_SOUTH" });
    const rows = [[{ text: "📈 لوحة أرباح اليوم والشهر", callback_data: "admin_stats_live" }], [{ text: "📄 تقرير شهري PDF", callback_data: "admin_stats_monthly_report" }], [{ text: "💳 تقرير عمليات الشحن", callback_data: "admin_stats_recharge_report" }], [{ text: "📂 إحصائيات الأقسام", callback_data: "admin_stats_sections" }], [{ text: "🧩 تفاصيل كل مزوّد", callback_data: "admin_stats_providers" }], [{ text: `💱 تغيير العملة (الحالية: ${current.symbol})`, callback_data: "admin_stats_currency" }], [{ text: "🔄 تحديث الإحصائيات", callback_data: "admin_stats" }]];
    if (isOwner(userId)) rows.push([{ text: "🧹 إعادة تعيين الإحصائيات", callback_data: "admin_stats_reset" }]);
    rows.push([{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]);
    return { inline_keyboard: rows };
}
function adminRechargeReport(monthKey = null) {
    return buildRechargeReportData({
        requests: store.depositRequests ?? [], monthKey, timeZone: "Asia/Riyadh",
        getMethodLabel: paymentMethodLabel,
        getUserLabel: userId => accountCode(userId),
    });
}
function adminRechargeReportText(report, page = 0) {
    const pageSize = 6;
    const pageCount = Math.max(1, Math.ceil(report.requests.length / pageSize));
    const safePage = Math.max(0, Math.min(pageCount - 1, Number(page) || 0));
    const scope = report.monthKey ? `شهر ${report.monthLabel} (توقيت الرياض)` : "كامل السجل المحفوظ";
    const currencyRows = report.currencies.map(item =>
        `• ${escapeHtml(item.label)}: ✅ ${item.counts.approved} (${formatNumber(item.amounts.approved, 2)}) | ⏳ ${item.counts.pending} (${formatNumber(item.amounts.pending, 2)}) | ❌ ${item.counts.rejected} (${formatNumber(item.amounts.rejected, 2)})`
    ).join("\n") || "لا توجد مبالغ مسجلة.";
    const methodRows = report.methods.slice(0, 10).map(item =>
        `• ${escapeHtml(String(item.label).slice(0, 36))} — مقبول ${item.counts.approved} | معلّق ${item.counts.pending} | مرفوض ${item.counts.rejected}`
    ).join("\n") || "لا توجد طرق دفع مسجلة.";
    const pageRows = report.requests.slice(safePage * pageSize, (safePage + 1) * pageSize).map(item => {
        let date = "غير متوفر";
        const parsed = new Date(item.createdAt);
        if (Number.isFinite(parsed.getTime())) date = new Intl.DateTimeFormat("ar-SA", { timeZone: "Asia/Riyadh", dateStyle: "short", timeStyle: "short" }).format(parsed);
        const amountText = item.receiptAmount !== null && Math.round(item.receiptAmount * 10_000) !== Math.round(item.amount * 10_000)
            ? `المطلوب ${formatNumber(item.amount, 4)}، السند ${formatNumber(item.receiptAmount, 4)} ${escapeHtml(item.currencyCode)}`
            : `${formatNumber(item.amount, 4)} ${escapeHtml(item.currencyCode)}`;
        return `#${escapeHtml(String(item.id))} · ${escapeHtml(item.userLabel)} · ${escapeHtml(String(item.methodLabel).slice(0, 30))}\n   ${date} · ${amountText} · ${item.statusLabel}`;
    }).join("\n") || "لا توجد عمليات شحن في هذه الفترة.";
    return `💳 تقرير عمليات شحن الرصيد\n📅 النطاق: ${scope}\n📄 صفحة ${safePage + 1} من ${pageCount}\n\n📦 إجمالي العمليات: ${report.counts.total}\n✅ تم شحنها: ${report.counts.approved}\n⏳ قيد المراجعة/التأكيد: ${report.counts.pending}\n❌ مرفوضة/فشل تحقق: ${report.counts.rejected}\n➖ حالات أخرى: ${report.counts.other}\n💰 الرصيد المقبول المكافئ بعملة العرض: ${adminStatsMoney(report.approvedBaseAmount)}\n\n💱 المبالغ حسب عملتها الأصلية (لا تُجمع العملات المختلفة):\n${currencyRows}\n\n🏦 حسب طريقة الدفع:\n${methodRows}\n\n🧾 تفاصيل العمليات في هذه الصفحة:\n${pageRows}\n\nتنبيه: الشحن رصيد يودعه المستخدم، وليس مبيعات أو أرباحًا للبوت. التقرير لا يغيّر الأرصدة أو سجلاتها.`;
}
function adminRechargeReportKeyboard(report, scope, page = 0) {
    const pageSize = 6;
    const pageCount = Math.max(1, Math.ceil(report.requests.length / pageSize));
    const safePage = Math.max(0, Math.min(pageCount - 1, Number(page) || 0));
    const prefix = scope === "all" ? "all" : "month";
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `admin_stats_recharge_page_${prefix}_${safePage - 1}` });
    if (safePage + 1 < pageCount) navigation.push({ text: "التالي ➡️", callback_data: `admin_stats_recharge_page_${prefix}_${safePage + 1}` });
    return { inline_keyboard: [[{ text: "📅 هذا الشهر", callback_data: "admin_stats_recharge_report" }, { text: "📚 كامل السجل", callback_data: "admin_stats_recharge_all" }], ...(navigation.length ? [navigation] : []), [{ text: "🔄 تحديث", callback_data: prefix === "all" ? "admin_stats_recharge_all" : "admin_stats_recharge_report" }], [{ text: "🔙 الإحصائيات", callback_data: "admin_stats" }]] };
}
function adminStatsSectionsKeyboard() {
    const platforms = [...new Set([...store.services.map(service => String(service.platform ?? "other")), ...store.orders.map(order => String(order.platform ?? store.services.find(service => String(service.id) === String(order.serviceId))?.platform ?? "other"))])].sort();
    const rows = platforms.map(platform => [{ text: `📁 ${servicePlatformLabel(platform).replace(/^-\s*/, "").slice(0, 50)}`, callback_data: `admin_stats_section_${encodeURIComponent(platform)}` }]);
    return { inline_keyboard: [...rows, [{ text: "🔙 الإحصائيات", callback_data: "admin_stats" }]] };
}
function adminStatsProvidersKeyboard(page = 0) {
    const providers = [...store.providers].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const pageSize = 20;
    const totalPages = Math.max(1, Math.ceil(providers.length / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, Number(page) || 0));
    const visible = providers.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(provider => [{ text: `🧩 ${String(provider.name ?? `المزوّد #${provider.id}`).slice(0, 48)}`, callback_data: `admin_stats_provider_${provider.id}` }]);
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `admin_stats_providers_page_${safePage - 1}` });
    if (safePage + 1 < totalPages) navigation.push({ text: "التالي ➡️", callback_data: `admin_stats_providers_page_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "🔙 الإحصائيات", callback_data: "admin_stats" }]] };
}
function adminStatsDetailText(title, stats) {
    return `📊 ${escapeHtml(title)}\n\n📦 إجمالي الطلبات: ${stats.total}\n✅ مكتملة: ${stats.completed}\n❌ ملغاة: ${stats.cancelled}\n⚠️ فاشلة: ${stats.failed}\n⏳ قيد التنفيذ: ${stats.pending}\n🧩 الطلبات المرتبطة بمزوّد: ${stats.providerOrders} | عدد المزوّدين: ${stats.providerCount}\n\n💸 مبيعات المكتملة غير المسترجعة: ${adminStatsMoney(stats.completedSales)}\n🏦 تكلفة المزوّد للمكتملة: ${adminStatsMoney(stats.completedProviderCost)}\n📈 الربح التقديري: ${adminStatsMoney(stats.estimatedProfit)}\n\nالربح تقديري للطلبات المكتملة بعد خصم تكلفة المزوّد المسجلة.`;
}
function adminStatsCurrencyKeyboard() {
    const currencies = [["YER_SOUTH", "﷼ج يمني / جنوب"], ["YER_NORTH", "﷼ش يمني / شمال"], ["SAR", "ر.س ريال سعودي"], ["USD", "$ الدولار الأمريكي"]];
    return { inline_keyboard: [...currencies.map(([code, label]) => [{ text: label, callback_data: `admin_stats_currency_${code}` }]), [{ text: "🔙 الإحصائيات", callback_data: "admin_stats" }]] };
}
function adminOrderText(order) { const service = store.services.find(item => item.id === order.serviceId); const calculatedCost = service ? providerCostForService(service, Number(order.quantity ?? 0)) : 0; const providerCost = order.providerCost ?? (Number.isFinite(calculatedCost) ? calculatedCost : 0); const profit = order.cost - providerCost; return `📋 الطلب #${order.id}\n👤 الحساب: ${accountCode(order.userId)} (${order.userId})\n🛍 الخدمة: ${service?.name ?? "غير موجودة"}\n⏳ الحالة: ${order.status}\n🔢 الكمية: ${order.quantity}\n💵 سعر البيع: ${formatNumber(order.cost, 4)}\n📉 تكلفة المزوّد: ${formatNumber(providerCost, 4)}\n📈 الربح: ${formatNumber(profit, 4)}\n🧾 رقم المزوّد: ${order.providerOrderId ?? "غير متوفر"}\n🔗 الرابط: ${order.link}\n📅 التاريخ: ${order.createdAt}${order.apiClientId ? `\n🌐 مصدر الطلب: API الموزّع #${order.apiClientId}${order.apiRef ? ` · ref ${escapeHtml(order.apiRef)}` : ""}` : ""}${order.providerError ? `\n⚠️ رد المزوّد: ${escapeHtml(order.providerError)}` : ""}${order.refundedAt ? `\n↩️ أُعيد الرصيد: ${order.refundedAt}` : ""}`; }
async function notifyNewUserRegistration(userId) {
    if (!newUsersChatId) {
        console.warn("New-user notification chat is not configured; run /setnewuserschannel in the target group");
        return;
    }
    const user = store.users[String(userId)] ?? {};
    const text = buildNewUserNotificationMessage({
        botName: "༺ 𝗤𝗔𝗛𝗧𝗔𝗡 𝗣𝗟𝗨𝗦 ༻",
        userId,
        accountCode: accountCode(userId),
        displayName: user.displayName,
        username: user.username,
        registeredAt: new Date().toLocaleString("ar-SA", { timeZone: "Asia/Riyadh" }),
    });
    const buttons = [];
    if (newUsersInviteUrl) buttons.push({ text: "🔗 رابط المجموعة", url: newUsersInviteUrl });
    buttons.push({ text: "👤 فتح حساب المستخدم", url: `tg://user?id=${userId}` });
    try {
        const result = await call("sendMessage", {
            chat_id: newUsersChatId,
            text,
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
            reply_markup: { inline_keyboard: [buttons] },
        });
        if (!result.ok) console.error("New-user notification failed:", result.description ?? "unknown error");
    }
    catch (error) {
        console.error("New-user notification request failed:", error instanceof Error ? error.message : "unknown error");
    }
}
function freeQuotaState(user) { user.freeServiceQuota ??= { used: 0, windowStartedAt: 0 }; const now=Date.now(); if (!Number.isFinite(Number(user.freeServiceQuota.windowStartedAt)) || now-Number(user.freeServiceQuota.windowStartedAt)>=86400000) user.freeServiceQuota={used:0,windowStartedAt:now}; return user.freeServiceQuota; }
function freeQuotaRemaining(user) { return Math.max(0,100-Number(freeQuotaState(user).used||0)); }
function isFreeFollowerService(service) { return service?.freeService===true && isSocialRashqService(service) && Boolean(service.providerId&&service.providerServiceId); }
function freeServicesKeyboard(){return {inline_keyboard:[[{text:'👥 تزويد متابعين',callback_data:'free_followers'}],[{text:'🛠️ أدوات البرمجة المجانية',callback_data:'free_programming_tools'}],[{text:'🔙 القائمة الرئيسية',callback_data:'user_main_menu'}]]};}
function freeFollowerPlatformsKeyboard(){const ps=[...new Set(store.services.filter(x=>x.active===true&&isFreeFollowerService(x)).map(x=>String(x.platform||'other')))];return {inline_keyboard:[...ps.map(x=>[{text:`📁 ${servicePlatformLabel(x)}`,callback_data:`free_followers_platform_${encodeURIComponent(x)}`}]),...(ps.length?[]:[[ {text:'⚠️ لا توجد خدمات مجانية مفعّلة حاليًا',callback_data:'service_header'} ]]),[{text:'🔙 الخدمات المجانية',callback_data:'free_services'}]]};}
function freeFollowerServicesKeyboard(platform){const xs=store.services.filter(x=>x.active===true&&isFreeFollowerService(x)&&String(x.platform)===String(platform));return {inline_keyboard:[...xs.map(x=>[{text:`🆓 ${compactServiceName(x.name).slice(0,42)} | مجاني`,callback_data:`start_order_${x.id}`}]),...(xs.length?[]:[[ {text:'⚠️ لا توجد خدمات مجانية في هذا القسم',callback_data:'service_header'} ]]),[{text:'🔙 منصات تزويد المتابعين',callback_data:'free_followers'}]]};}
function freeFollowerOrderMessage(service,user){return `🎁︙خدمة مجانية

🛍 الخدمة: ${escapeHtml(service.name)}
📦 المتاح لك خلال 24 ساعة: ${freeQuotaRemaining(user)} وحدة
💰 السعر: مجاني

أرسل الرابط أو المعرّف المطلوب الآن ⬇️`}
function freeToolsKeyboard(){const xs=store.freeTools.filter(x=>x.active!==false);return {inline_keyboard:[...xs.map(x=>[{text:`🆓 ${String(x.name).slice(0,42)}`,callback_data:`free_tool_info_${x.id}`}]),...(xs.length?[]:[[ {text:'⚠️ لا توجد أدوات مجانية حاليًا',callback_data:'service_header'} ]]),[{text:'🔙 الخدمات المجانية',callback_data:'free_services'}]]};}
function freeToolDetailsText(tool){return `🆓︙أداة برمجية مجانية
━━━━━━━━━━━━━━━━━━
📌 الاسم: ${escapeHtml(tool.name)}

📝 الوصف:
${escapeHtml(tool.description||'أداة برمجية مفيدة')}

${tool.fileId?'📦 سيتم إرسال الملف مباشرة.':tool.url?`🔗 الرابط: ${escapeHtml(tool.url)}`:'⚠️ لا يوجد ملف أو رابط'}

هل تريد الحصول عليها؟`}
function freeToolKeyboard(id){return {inline_keyboard:[[{text:'✅ تأكيد الحصول على الأداة',callback_data:`free_tool_confirm_${id}`}],[{text:'🔙 رجوع للأدوات المجانية',callback_data:'free_programming_tools'}]]};}
function getUser(id, telegramProfile) {
    const key = String(id);
    const isNew = !store.users[key];
    const profileName = [telegramProfile?.first_name, telegramProfile?.last_name].filter(Boolean).join(" ").trim();
    const username = String(telegramProfile?.username ?? "").trim();
    store.users[key] ??= {
        balance: 0, spending: 0, refunded: 0, referrals: 0, earnings: 0, jewels: 0, favorites: [], freeServiceQuota: { used: 0, windowStartedAt: 0 },
        currency: { code: "USD", label: "الدولار الأمريكي 🇺🇸", symbol: "$" },
        createdAt: new Date().toISOString(),
        ...(profileName ? { displayName: profileName } : {}),
        ...(username ? { username } : {}),
    };
    const user = store.users[key];
    let profileChanged = false;
    if (profileName && user.displayName !== profileName) { user.displayName = profileName; profileChanged = true; }
    if (username && user.username !== username) { user.username = username; profileChanged = true; }
    user.currency = normalizeCurrency(user.currency);
    user.refunded ??= 0;
    user.jewels ??= 0;
    user.favorites = Array.isArray(user.favorites) ? user.favorites : [];
    freeQuotaState(user);
    if (isNew || profileChanged) save();
    if (isNew) void notifyNewUserRegistration(id).catch(error => console.error("Unexpected new-user notification error:", error instanceof Error ? error.message : "unknown error"));
    return user;
}
function bindNewUsersNotificationGroup(chatId) {
    const destination = String(chatId);
    accessConfig.newUsersChannel = {
        ...(accessConfig.newUsersChannel ?? {}),
        enabled: true,
        chatId: destination,
        inviteUrl: newUsersInviteUrl,
    };
    writeFileSync(accessConfigPath, `${JSON.stringify(accessConfig, null, 2)}\n`, "utf8");
    newUsersChannelOverride.enabled = true;
    newUsersChannelOverride.chatId = destination;
    newUsersChannelOverride.inviteUrl = newUsersInviteUrl;
    writeFileSync(newUsersChannelOverridePath, `${JSON.stringify(newUsersChannelOverride, null, 2)}\n`, "utf8");
    newUsersChatId = destination;
}
function saveOrdersChannelSettings(channel, enabled) {
    const previous = accessConfig.ordersChannel;
    accessConfig.ordersChannel = { ...(previous ?? {}), channel, enabled: Boolean(enabled) };
    const tempPath = `${accessConfigPath}.tmp-${process.pid}`;
    try {
        writeFileSync(tempPath, `${JSON.stringify(accessConfig, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        chmodSync(tempPath, 0o600);
        renameSync(tempPath, accessConfigPath);
    }
    catch (error) {
        if (previous === undefined) delete accessConfig.ordersChannel;
        else accessConfig.ordersChannel = previous;
        throw error;
    }
    ordersChannelTarget = channel;
    ordersChannelEnabled = Boolean(enabled);
    ordersChannelId = ordersChannelEnabled ? normalizeTelegramChatTarget(channel) : "";
}
function ordersChannelSettingsText() {
    const status = ordersChannelEnabled ? "✅ مفعّلة" : "⏸️ موقوفة";
    const target = ordersChannelTarget ? escapeHtml(ordersChannelTarget) : "غير محددة";
    return `🛒 إعداد قناة الطلبات\n\nالحالة: ${status}\nمعرّف القناة: <code>${target}</code>\n\nهذه القناة مخصّصة لإشعار الشراء المختصر. يجب إضافة البوت للقناة بصلاحية النشر.`;
}
function ordersChannelSettingsKeyboard() {
    return { inline_keyboard: [
        [{ text: "✏️ إضافة أو تغيير القناة", callback_data: "orders_channel_set" }],
        [{ text: ordersChannelEnabled ? "⏸️ إيقاف قناة الطلبات" : "✅ تشغيل قناة الطلبات", callback_data: "orders_channel_toggle" }],
        [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }],
    ] };
}
function accountHistoryText(userId) { const user = getUser(userId); const currency = user.currency?.symbol ?? "﷼ج"; const logs = store.balanceLogs.filter(log => Number(log.userId) === userId).slice(-15).reverse(); const orders = store.orders.filter(order => order.userId === userId).slice(-10).reverse(); const logText = logs.length ? logs.map(log => `${log.direction === "credit" ? "➕" : "➖"} ${formatCurrency(displayAmount(log.amount, user), 4)}${currency} — ${log.reason}`).join("\n") : "لا توجد عمليات رصيد مسجلة."; const orderText = orders.length ? orders.map(order => `#${order.id} | ${order.status} | ${formatCurrency(displayAmount(order.cost, user), 4)}${currency}`).join("\n") : "لا توجد طلبات مسجلة."; return `🧾 سجل الحساب\n\n💳 الرصيد الحالي: ${formatCurrency(displayAmount(user.balance, user), 4)}${currency}\n💸 إجمالي الإنفاق: ${formatCurrency(displayAmount(user.spending ?? 0, user), 4)}${currency}\n\n📊 آخر عمليات الرصيد:\n${logText}\n\n📦 آخر الطلبات:\n${orderText}`; }
function currencyFactor(user) {
    const code = String(user.currency?.code ?? "").toUpperCase();
    const custom = store.customCurrencies.find(item => String(item.code).toUpperCase() === code);
    if (custom) return Number(custom.usdRate) / SOUTH_YER_PER_USD;
    if (user.currency?.symbol === "$")
        return 1 / SOUTH_YER_PER_USD;
    if (user.currency?.symbol === "﷼ش")
        return NORTH_YER_PER_USD / SOUTH_YER_PER_USD;
    if (user.currency?.symbol === "ر.س")
        return 1 / SOUTH_YER_PER_SAR;
    return 1;
}
function currencyDivisor(user) { return 1 / currencyFactor(user); }
function displayAmount(value, user) { return value / currencyDivisor(user); }
// يعرض الرقم بدقة مناسبة مع حذف الأصفار العشرية غير الضرورية، مثل 3.80 ← 3.8 و 5.00 ← 5.
function formatNumber(value, decimals = 4) {
    const number = Number(value);
    if (!Number.isFinite(number))
        return "0";
    return number.toFixed(decimals).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
function formatCurrency(value, decimals = 4) { return formatNumber(value, decimals); }
function baseAmountFromCurrency(amount, currency) {
    const factor = currency ? currencyFactor({ currency }) : 1;
    return amount / factor;
}
function normalizeProviderCurrency(value) {
    const text = String(value ?? "").trim().toLowerCase();
    if (!text) return "";
    if (/usd|dollar|دولار|\$/.test(text)) return "USD";
    if (/sar|riyal\s*saudi|ريال\s*سعودي|ر\.س/.test(text)) return "SAR";
    if (/yer|ريال\s*يمني|يمني|﷼ج|south/.test(text)) return "YER_SOUTH";
    if (/north|﷼ش/.test(text)) return "YER_NORTH";
    return "";
}
// المزوّد ذو العملة المعلنة USD يُحوّل إلى قاعدة الريال الجنوبي.
// إذا لم يعلن المزوّد العملة، نعتبر السعر كما أرسله هو سعر الموقع المحلي
// ولا نضربه تلقائيًا في 1600 حتى لا تتضخم الأسعار.
function providerRateToBase(rate, provider) {
    const currency = String(provider?.currency ?? "").toLowerCase();
    if (currency.includes("sar") || currency.includes("ريال سعودي") || currency.includes("ر.س"))
        return rate * SOUTH_YER_PER_SAR;
    if (currency.includes("yer") || currency.includes("يمن") || currency.includes("ريال") || currency.includes("﷼"))
        return rate;
    if (currency.includes("usd") || currency.includes("dollar") || currency.includes("دولار"))
        return rate * SOUTH_YER_PER_USD;
    return rate;
}
function providerUsdToBase(usdPrice) { return providerRateToBase(usdPrice, { currency: "USD" }); }
function servicePriceInBase(service) {
    if (Number.isFinite(Number(service?.priceBase))) return Number(service.priceBase);
    const provider = service.providerId ? store.providers.find(item => item.id === service.providerId) : undefined;
    return service.providerId ? providerRateToBase(service.price, provider) : service.price;
}
function displayPrice(service, user) { return displayAmount(servicePriceInBase(service), user); }
// عرض السعر حتى 3 منازل عشرية؛ تُحفظ الدقة الداخلية كاملة وتُحذف الأصفار الزائدة.
function formatServicePrice(value) { return formatNumber(value, 3); }
function serviceUnitPriceInBase(service, quantity = 1) {
    const base = servicePriceInBase(service);
    if (!isAiActivationService(service) || !Array.isArray(service?.bulkTiers) || !service.bulkTiers.length) return base;
    const tier = service.bulkTiers.filter(item => Number(item.minQty) <= quantity).at(-1);
    return tier?.unitPriceBase > 0 ? tier.unitPriceBase : base;
}
function serviceBillingMode(service) {
    const provider = service?.providerId ? store.providers.find(item => String(item.id) === String(service.providerId)) : undefined;
    const platform = classifyProviderService({ platform: service?.platform, category: service?.category, type: service?.serviceType, name: service?.name, service: service?.description });
    return resolveProviderPricingMode({ explicitMode: service?.pricingMode, platform, aiActivation: isAiActivationService(service), telegramPackage: isTelegramPackageService(service), providerScope: provider?.scope ?? "" });
}
function serviceCostInBase(service, quantity) {
    const mode = serviceBillingMode(service);
    const unitRate = mode === "per_unit" ? serviceUnitPriceInBase(service, quantity) : servicePriceInBase(service);
    return calculateProviderCost(unitRate, quantity, { perUnit: mode === "per_unit", fixedPrice: mode === "fixed" });
}
function servicePriceForDisplayInBase(service) {
    const mode = serviceBillingMode(service);
    if (mode === "per_1000") return isGameService(service) ? serviceCostInBase(service, gamePackageQuantity(service)) : servicePriceInBase(service);
    if (mode === "per_unit") return serviceUnitPriceInBase(service, 1);
    return serviceCostInBase(service, isGameService(service) ? gamePackageQuantity(service) : 1);
}
function servicePriceUnitLabel(service) {
    const mode = serviceBillingMode(service);
    if (mode === "per_unit") return isAiActivationService(service) ? "💰 السعر لكل تفعيل" : "💰 السعر لكل وحدة";
    return mode === "fixed" ? "💰 السعر الكامل" : "💰 السعر 1K";
}
function servicePriceUnitText(service) {
    const mode = serviceBillingMode(service);
    if (mode === "per_unit") return isAiActivationService(service) ? "لكل تفعيل" : "لكل وحدة";
    return mode === "fixed" ? "للطلب / الباقة" : "لكل 1000";
}
function providerCostForService(service, quantity) {
    if (!service?.providerId) return 0;
    const provider = store.providers.find(item => String(item.id) === String(service.providerId));
    const raw = service.rateBase === undefined || service.rateBase === null || service.rateBase === "" ? Number.NaN : Number(service.rateBase);
    const fallbackRate = service.rate ?? service.providerPrice ?? service.price;
    if (!Number.isFinite(raw) && (fallbackRate === undefined || fallbackRate === null || fallbackRate === "")) return Number.NaN;
    const unitCost = Number.isFinite(raw) ? raw : providerRateToBase(Number(fallbackRate), provider);
    if (!Number.isFinite(unitCost)) return Number.NaN;
    const mode = serviceBillingMode(service);
    return calculateProviderCost(unitCost, quantity, { perUnit: mode === "per_unit", fixedPrice: mode === "fixed" });
}
function serviceBelowProviderCost(service, quantity) {
    if (!service?.providerId) return false;
    return !saleCoversProviderCost(serviceCostInBase(service, quantity), providerCostForService(service, quantity));
}
function affordableQuantity(service, user) {
    const mode = serviceBillingMode(service);
    if (mode === "per_unit") return Math.floor(user.balance / Math.max(serviceUnitPriceInBase(service, 1), Number.EPSILON));
    if (mode === "fixed") return Number(service.max) > 0 ? Math.min(1, Math.floor(Number(service.max))) : 1;
    const basePrice = servicePriceInBase(service);
    return basePrice > 0 ? Math.floor(user.balance * 1000 / basePrice) : (service.max || 0);
}
const mainMenuDefaults = {
    main_free_services: "🎁 خدمات مجانية", main_rashq: "🧾 بدء طلبية رشق جديدة", main_tools: "🛠️ أدوات البرمجة", main_games: "🎮 الألعاب والبطاقات", main_contest: "🏆 مشاركة مسابقة", main_subscriptions: "🤖 الاشتراكات الرقمية", main_favorites: "✨ خدماتي المفضلة", main_card_topup: "🎟 شحن كرت", main_topup: "💳 شحن حسابك", main_referral: "📣 مشاركة رابط الدعوة", main_refund: "🔄 طلب تعويض", main_history: "👤 الملف الشخصي", main_transfer: "↔️ تحويل رصيد", main_currency: "💱 تغيير العملة", main_support: "⚠️ طلب المساعدة"
};
const mainMenuRows = [["main_free_services", "free_services"], ["main_rashq", "new_order"], ["main_tools", "programming_tools", "main_games", "digital_services"], ["main_contest", "contest_main"], ["main_subscriptions", "digital_subscriptions", "main_favorites", "favorites"], ["main_card_topup", "card_top_up", "main_topup", "top_up"], ["main_referral", "free_balance"], ["main_refund", "refund", "main_history", "profile"], ["main_transfer", "transfer", "main_currency", "currency"], ["main_support", "support"]];
// هذه القائمة خاصة بأزرار القائمة الرئيسية فقط؛ لا تشمل خدمات المزود أو أزرار الأقسام الداخلية.
let migratedMainMenuLabels = false;
const oldEnglishMainMenuLabels = new Set(["🎁 Free Services", "🧾 New Order", "🛠️ Developer Tools", "🎮 Games & Cards", "🏆 Contest", "🤖 Digital Subscriptions", "✨ Favorites", "🎟 Recharge Card", "💳 Recharge Account", "📣 Invite Friends", "🔄 Request Refund", "👤 My Profile", "↔️ Transfer Balance", "💱 Change Currency", "⚙️ More & Settings", "⚠️ Support"]);
for (const [id, label] of Object.entries(mainMenuDefaults)) {
    if (oldEnglishMainMenuLabels.has(String(store.buttonLabels?.[id] ?? ""))) { store.buttonLabels[id] = label; migratedMainMenuLabels = true; }
}
if (migratedMainMenuLabels) save();
const mainMenuSectionIds = Object.keys(mainMenuDefaults);
function mainMenuEnabled(id) { return !mainMenuSectionIds.includes(id) || isMainMenuSectionEnabled(id, store.mainMenuSections); }
function mainMenuKeyboard() {
    const rows = [];
    for (const row of mainMenuRows) {
        const buttons = [];
        for (let i = 0; i < row.length; i += 2) {
            const id = row[i], callback_data = row[i + 1];
            const button = buttonObject(id, callback_data);
            if (!mainMenuEnabled(id)) button.text = `⏳ ${button.text}`;
            buttons.push(button);
        }
        if (buttons.length) rows.push(buttons);
    }
    return { inline_keyboard: rows };
}
function contestUserKeyboard(includeParticipation = store.contest.active) {
    return { inline_keyboard: [
        [{ text: "📊 قائمة المتصدرين", callback_data: "contest_leaderboard" }],
        ...(includeParticipation ? [[{ text: "🏆 شارك في المسابقة الآن", callback_data: "contest_participate" }]] : []),
        [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }],
    ] };
}
function contestLeaderboardView() {
    const { participants, totalParticipants } = contestLeaderboard(store.contest, 5);
    const medals = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣"];
    const heading = `📊 قائمة المتصدرين في مسابقة ${escapeHtml(store.contest.title)} (أعلى 5 فائزين):`;
    const rows = participants.length ? participants.map((participant, index) => `${medals[index]} ${escapeHtml(String(participant.name ?? "مشارك"))} — ${Math.max(0, Math.floor(Number(participant.votes) || 0))} صوت 🔥`).join("\n\n") : "لا يوجد متسابقون حتى الآن.";
    const text = `${heading}\n──────────────────\n\n${rows}\n\n──────────────────\n👥 إجمالي المتسابقين المشاركين: ${totalParticipants} متسابق`;
    const links = participants.map((participant, index) => {
        const url = contestParticipantPermalink(store.contest, participant.messageId);
        return url ? [{ text: `${medals[index]} ${String(participant.name ?? "مشارك").slice(0, 30)}`, url }] : null;
    }).filter(Boolean);
    const keyboard = { inline_keyboard: [
        ...links,
        [{ text: "🔄 تحديث القائمة", callback_data: "contest_leaderboard_refresh" }],
        ...(store.contest.active ? [[{ text: "🏆 شارك في المسابقة الآن", callback_data: "contest_participate" }]] : []),
        [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }],
    ] };
    return { text, keyboard };
}
function contestMainText() {
    const state = store.contest.active ? "✅ المسابقة مفتوحة للمشاركة والتصويت." : "⏸ لا توجد مسابقة نشطة حاليًا؛ المشاركة والتصويت متوقفان.";
    return `🏆 مشاركة مسابقة ${escapeHtml(store.contest.title)}\n\n${state}\n\n📊 اعرض قائمة المتصدرين أو شارك باسمك بعد الاشتراك في قناة المسابقة.`;
}
function contestAdminKeyboard() {
    const voteCount = store.contest.participants.reduce((sum, item) => sum + Math.max(0, Math.floor(Number(item.votes) || 0)), 0);
    return { inline_keyboard: [
        [{ text: store.contest.active ? "⏸ إيقاف المسابقة" : "▶️ تشغيل المسابقة", callback_data: "contest_admin_toggle" }],
        [{ text: "📢 إضافة/تغيير قناة المسابقة", callback_data: "contest_admin_channel" }],
        [{ text: "✏️ تغيير اسم المسابقة", callback_data: "contest_admin_title" }],
        [{ text: "🎁 تحديد الجائزة/الوصف", callback_data: "contest_admin_prize" }],
        [{ text: "🗑 حذف متسابق بالاسم", callback_data: "contest_admin_delete_start" }],
        ...(voteCount ? [[{ text: "🔍 مراجعة التصويتات ورفض الوهمي", callback_data: "contest_admin_votes" }]] : []),
        [{ text: "🆕 بدء مسابقة جديدة وتصفير النتائج", callback_data: "contest_admin_new_confirm" }],
        [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }],
    ] };
}
function contestAdminText() {
    const participantCount = store.contest.participants.length;
    const voteCount = store.contest.participants.reduce((sum, item) => sum + Math.max(0, Math.floor(Number(item.votes) || 0)), 0);
    return `🏆 إدارة مسابقة المشاركة\n\n📌 الاسم: ${escapeHtml(store.contest.title)}\n🎁 الجائزة: ${escapeHtml(store.contest.prizeText || "غير محددة")}\n📢 القناة: ${escapeHtml(store.contest.channelId || "غير محددة")}\n🔗 رابط الانضمام: ${escapeHtml(store.contest.channelUrl || "غير محدد")}\n📊 الحالة: ${store.contest.active ? "🟢 نشطة" : "⏸ متوقفة"}\n👥 المشاركون: ${participantCount}\n👍 الأصوات المسجلة: ${voteCount}\n\nأضف قناة عامة بصيغة @channel أو رابط t.me/channel. للقنوات الخاصة أرسل: -1001234567890 | https://t.me/+inviteLink\nيجب إضافة البوت مشرفًا مع صلاحية نشر الرسائل في القناة.`;
}
function contestVoteReviewIndex() {
    const participants = store.contest.participants.filter(item => Number(item.votes) > 0).sort((a, b) => Number(b.votes) - Number(a.votes));
    const buttons = participants.map(item => [{ text: `#${item.id} ${String(item.name).slice(0, 36)} — ${Number(item.votes)} صوت`, callback_data: `contest_admin_review_${item.id}_0` }]);
    return { text: participants.length ? "🔍 اختر متسابقًا لمراجعة حسابات التصويت. يمكنك حذف التصويت المشبوه، وسيُمنع الحساب من التصويت مرة أخرى في هذه المسابقة." : "لا توجد أصوات نشطة لمراجعتها.", keyboard: { inline_keyboard: [...buttons, [{ text: "🔙 إدارة المسابقة", callback_data: "contest_admin" }]] } };
}
function contestVoteReviewView(participantId, offset = 0) {
    const participant = store.contest.participants.find(item => Number(item.id) === Number(participantId));
    if (!participant) return { text: "المتسابق غير موجود أو حُذفت مشاركته.", keyboard: { inline_keyboard: [[{ text: "🔙 مراجعة الأصوات", callback_data: "contest_admin_votes" }]] } };
    const entries = Object.entries(store.contest.voters ?? {}).filter(([, targetId]) => Number(targetId) === Number(participant.id));
    const size = 15;
    const safeOffset = Math.max(0, Math.min(Math.floor(Number(offset) || 0), Math.max(0, entries.length - 1)));
    const visible = entries.slice(safeOffset, safeOffset + size);
    const lines = visible.map(([voterId]) => {
        const details = store.contest.voteDetails?.[voterId] ?? {};
        const displayName = [details.firstName, details.username ? `@${details.username}` : ""].filter(Boolean).join(" / ") || "اسم غير متاح";
        return `👤 ${escapeHtml(displayName)} — ID <code>${escapeHtml(voterId)}</code> — ${escapeHtml(details.votedAt ?? "وقت غير مسجل")}`;
    });
    const buttons = visible.map(([voterId]) => {
        const details = store.contest.voteDetails?.[voterId] ?? {};
        const shortName = (details.username ? `@${details.username}` : String(details.firstName ?? voterId)).slice(0, 25);
        return [{ text: `🚫 رفض صوت ${shortName}`, callback_data: `contest_admin_vote_remove_${voterId}` }];
    });
    const navigation = [];
    if (safeOffset > 0) navigation.push({ text: "⬅️ السابق", callback_data: `contest_admin_review_${participant.id}_${Math.max(0, safeOffset - size)}` });
    if (safeOffset + size < entries.length) navigation.push({ text: "التالي ➡️", callback_data: `contest_admin_review_${participant.id}_${safeOffset + size}` });
    const text = `🔍 مراجعة أصوات المتسابق #${participant.id}\n👤 ${escapeHtml(participant.name)}\n👍 الأصوات المحتسبة: ${Number(participant.votes) || 0}\n👥 الحسابات المسجلة: ${entries.length}\n\n${lines.length ? lines.join("\n") : "لا توجد تفاصيل محفوظة للمصوتين."}\n\nاختر «رفض صوت» فقط إذا تأكدت أنه مزيف؛ سيُحذف من العدد ويُمنع صاحبه من التصويت مرة أخرى.`;
    return { text, keyboard: { inline_keyboard: [...buttons, ...(navigation.length ? [navigation] : []), [{ text: "🔙 قائمة المتسابقين", callback_data: "contest_admin_votes" }]] } };
}
function contestJoinKeyboard() {
    return { inline_keyboard: [
        ...(store.contest.channelUrl ? [[{ text: "📢 الاشتراك في قناة المسابقة", url: store.contest.channelUrl }]] : []),
        [{ text: "✅ تحقّق من الاشتراك", callback_data: "contest_verify_join" }],
        [{ text: "🔙 رجوع", callback_data: "contest_main" }],
    ] };
}
async function contestMembershipStatus(userId) {
    if (!store.contest.channelId) return { ok: false, joined: false, description: "لم تُحدد قناة المسابقة بعد." };
    try {
        const result = await call("getChatMember", { chat_id: store.contest.channelId, user_id: Number(userId) });
        if (!result.ok) return { ok: false, joined: false, description: result.description ?? "تعذر الاستعلام من Telegram." };
        return { ok: true, joined: isContestChannelMember(result.result), description: "" };
    }
    catch { return { ok: false, joined: false, description: "تعذر الاتصال بخدمة Telegram حاليًا." }; }
}
async function contestBotChannelPermission() {
    try {
        const chat = await call("getChat", { chat_id: store.contest.channelId });
        if (!chat.ok) return { ok: false, error: `تعذر فتح القناة: ${chat.description ?? "خطأ Telegram"}` };
        const me = await call("getMe");
        if (!me.ok) return { ok: false, error: `تعذر التحقق من حساب البوت: ${me.description ?? "خطأ Telegram"}` };
        const member = await call("getChatMember", { chat_id: store.contest.channelId, user_id: me.result.id });
        const status = String(member.result?.status ?? "").toLowerCase();
        if (!member.ok || !["administrator", "creator"].includes(status)) return { ok: false, error: "يجب ترقية البوت إلى مشرف في قناة المسابقة." };
        if (chat.result?.type === "channel" && status !== "creator" && member.result?.can_post_messages === false) return { ok: false, error: "مشرف البوت لا يملك صلاحية نشر الرسائل في القناة. فعّل صلاحية نشر الرسائل." };
        if (chat.result?.type === "supergroup" && member.result?.can_send_messages === false) return { ok: false, error: "مشرف البوت لا يملك صلاحية إرسال الرسائل في المجموعة." };
        return { ok: true, channelNumericId: Number(chat.result.id) };
    }
    catch { return { ok: false, error: "تعذر الاتصال بـ Telegram للتحقق من القناة. أعد المحاولة لاحقًا." }; }
}
async function contestPromptForName(chatId, messageId, userId) {
    const existing = store.contest.participants.find(item => Number(item.userId) === Number(userId));
    if (existing) {
        const url = contestParticipantPermalink(store.contest, existing.messageId);
        const text = `✅ أنت مسجل بالفعل في مسابقة ${escapeHtml(store.contest.title)}.\n\n🏆 اسمك: ${escapeHtml(existing.name)}\n👍 أصواتك: ${Math.max(0, Number(existing.votes) || 0)}${url ? `\n🔗 رابط مشاركتك: ${url}` : ""}`;
        return deliverContestScreen(chatId, messageId, userId, text, contestUserKeyboard());
    }
    contestEntrySessions.set(Number(userId), { channelId: store.contest.channelId });
    return deliverContestScreen(chatId, messageId, userId, `✍️ اكتب الاسم الذي تريد ظهوره في مسابقة ${escapeHtml(store.contest.title)}.\n\nسيُنشر الاسم في قناة المسابقة مع زر تصويت. اختر اسمًا بين حرفين و50 حرفًا.`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "contest_cancel_entry" }]] });
}
async function deliverContestScreen(chatId, messageId, userId, text, keyboard) {
    if (Number(chatId) === Number(userId) && Number(messageId) > 0) return editMessage(chatId, messageId, text, keyboard);
    return send(userId, text, keyboard);
}
async function startContestParticipation(chatId, messageId, userId) {
    if (!store.contest.active) return deliverContestScreen(chatId, messageId, userId, contestMainText(), contestUserKeyboard(false));
    if (!store.contest.channelId) return deliverContestScreen(chatId, messageId, userId, "⚠️ لم تضبط الإدارة قناة المسابقة بعد.", contestUserKeyboard(false));
    const membership = await contestMembershipStatus(userId);
    if (!membership.ok && membership.description) {
        return deliverContestScreen(chatId, messageId, userId, `⚠️ تعذر التحقق من الاشتراك في قناة المسابقة. تأكد أن البوت مشرف في القناة.\n\n${escapeHtml(membership.description)}`, contestJoinKeyboard());
    }
    if (!membership.joined) return deliverContestScreen(chatId, messageId, userId, `📢 للاشتراك في مسابقة ${escapeHtml(store.contest.title)}، انضم أولًا إلى قناة المسابقة ثم اضغط «تحقّق من الاشتراك».`, contestJoinKeyboard());
    return contestPromptForName(chatId, messageId, userId);
}
function contestChannelMessageLink(messageId) {
    return contestParticipantPermalink(store.contest, messageId);
}
async function publishContestEntry(userId, name) {
    const contest = store.contest;
    if (!contest.active || !contest.channelId) return { ok: false, error: "المسابقة متوقفة أو قناة المسابقة غير محددة." };
    if (contest.participants.some(item => Number(item.userId) === Number(userId))) return { ok: false, existing: true, participant: contest.participants.find(item => Number(item.userId) === Number(userId)) };
    const participantId = Math.max(Number(contest.nextParticipantId) || 1, ...contest.participants.map(item => Number(item.id) + 1).filter(Number.isFinite));
    const participant = { id: participantId, userId: Number(userId), name, votes: 0, createdAt: new Date().toISOString() };
    contest.nextParticipantId = participantId + 1;
    contest.participants.push(participant);
    try { save(); }
    catch { contest.participants = contest.participants.filter(item => item !== participant); return { ok: false, error: "تعذر حفظ المشاركة. حاول مرة أخرى لاحقًا." }; }
    const prizeLine = contest.prizeText ? `🎁 الجائزة: ${escapeHtml(contest.prizeText)}\n\n` : "";
    const text = `🏆 <b>مسابقة ${escapeHtml(contest.title)} الكبرى!</b> 🏆\n━━━━━━━━━━━━━━━━━━\n\n👤 المتسابق رقم (#${participant.id}): <b>${escapeHtml(name)}</b>\n${prizeLine}👇 للتصويت لهذا المتسابق: اشترك في القناة ثم اضغط زر التصويت بالأسفل 👇`;
    let result;
    try { result = await call("sendMessage", { chat_id: contest.channelId, text, parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: contestVoteButtonText(0, name), callback_data: `contest_vote_${participant.id}` }], [{ text: "🏆 شارك في المسابقة الآن", url: `https://t.me/${botUsername}?start=CONTEST_PARTICIPATE` }]] }, link_preview_options: { is_disabled: true } }); }
    catch (error) {
        participant.postOutcomeUnknown = true;
        try { save(); } catch { /* Keep the in-memory entry; the channel result may be unknown. */ }
        return { ok: false, error: "انقطع الاتصال أثناء إرسال المشاركة؛ تم حفظ اسمك احتياطيًا. تواصل مع الإدارة قبل إعادة التسجيل." };
    }
    if (!result.ok) {
        contest.participants = contest.participants.filter(item => item !== participant);
        try { save(); } catch (error) { console.error("Could not roll back failed contest post:", error instanceof Error ? error.message : "storage error"); }
        return { ok: false, error: result.description ?? "تعذر نشر المشاركة في قناة المسابقة." };
    }
    participant.messageId = Number(result.result?.message_id) || null;
    try { save(); } catch (error) { console.error("Contest post created but its message ID could not be saved:", error instanceof Error ? error.message : "storage error"); }
    return { ok: true, participant, link: contestChannelMessageLink(participant.messageId) };
}
async function handleContestVote(query, userId, participantId) {
    const chatId = Number(query.message.chat.id);
    const messageId = Number(query.message.message_id);
    const respond = (message, showAlert = true) => answerCallback(query.id, String(message).slice(0, 180), showAlert);
    if (getUser(userId).banned && !isAdmin(userId)) return respond("حسابك محظور من استخدام البوت.");
    if (store.maintenanceMode && !isAdmin(userId)) return respond("البوت متوقف مؤقتًا للصيانة.");
    if (!store.contest.active) return respond("المسابقة متوقفة؛ لا يمكن التصويت الآن.");
    if (!(await isSubscribed(userId))) {
        await send(userId, subscriptionMessage(), mandatorySubscriptionKeyboard());
        return respond("اشترك في قنوات البوت أولًا ثم حاول التصويت.");
    }
    const membership = await contestMembershipStatus(userId);
    if (!membership.ok) return respond("تعذر التحقق من اشتراكك في قناة المسابقة. حاول لاحقًا.");
    if (!membership.joined) {
        await send(userId, "📢 يجب الاشتراك في قناة المسابقة قبل التصويت.", contestJoinKeyboard());
        return respond("اشترك في قناة المسابقة أولًا.");
    }
    const postParticipant = store.contest.participants.find(item => Number(item.id) === Number(participantId));
    if (!postParticipant || !store.contest.channelNumericId || String(chatId) !== String(store.contest.channelNumericId) || Number(postParticipant.messageId) !== messageId)
        return respond("رابط التصويت غير صالح أو يعود إلى مسابقة سابقة.");
    const result = castContestVote(store.contest, participantId, userId);
    if (!result.ok) {
        const previousName = escapeHtml(String(result.previousParticipant?.name ?? "المتسابق السابق"));
        const messages = {
            participant_not_found: "هذه المشاركة لم تعد موجودة.",
            self_vote: "عذرًا، لا يمكنك التصويت لمشاركتك.",
            already_voted_for_this_participant: `ℹ️ سبق أن صوّت لـ «${previousName}». شكرًا لدعمك!`,
            already_voted: `عذرًا، لا يمكنك التصويت لمتسابق آخر؛ لقد صوّت بالفعل لـ «${previousName}».\n\nيمكنك التصويت لمتسابق واحد فقط في المسابقة.`,
            already_voted_removed_participant: `عذرًا، سبق أن صوّت لـ «${previousName}» ثم أُزيلت مشاركته من قبل الإدارة. لا يمكن تغيير الصوت أو التصويت مرة أخرى.`,
            voter_rejected: "🚫 رُفض تصويتك من قبل الإدارة بعد المراجعة؛ لا يمكن لهذا الحساب التصويت مجددًا في هذه المسابقة.",
        };
        return respond(messages[result.reason] ?? "تعذر تسجيل التصويت.");
    }
    store.contest.voteDetails[String(userId)] = {
        participantId: Number(result.participant.id),
        firstName: String(query.from?.first_name ?? ""),
        username: String(query.from?.username ?? ""),
        votedAt: new Date().toISOString(),
    };
    try { save(); }
    catch {
        result.participant.votes = Math.max(0, Number(result.participant.votes) - 1);
        delete store.contest.voters[String(userId)];
        delete store.contest.voteDetails[String(userId)];
        return respond("تعذر حفظ التصويت. حاول مرة أخرى.");
    }
    const markup = { inline_keyboard: [[{ text: contestVoteButtonText(result.participant.votes, result.participant.name), callback_data: `contest_vote_${result.participant.id}` }], [{ text: "🏆 شارك في المسابقة الآن", url: `https://t.me/${botUsername}?start=CONTEST_PARTICIPATE` }]] };
    try {
        const updated = await call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: markup });
        if (!updated.ok && !/message is not modified/i.test(String(updated.description ?? ""))) console.warn("Contest vote button count update failed:", updated.description ?? "unknown error");
    } catch (error) { console.warn("Contest vote button count update failed:", error instanceof Error ? error.message : "Telegram error"); }
    void sendNotice(result.participant.userId, `🎉 صوت جديد! قام أحد المشتركين بالتصويت لك الآن في مسابقة ${escapeHtml(store.contest.title)}!\n\n👍 إجمالي أصواتك الحالي: ${Math.max(0, Number(result.participant.votes) || 0)} صوت 🔥`).catch(error => console.warn("Contest participant vote notification failed:", error instanceof Error ? error.message : "Telegram error"));
    return respond("✅ تم التصويت بنجاح!", false);
}
async function handleContestParticipationFromChannel(query, userId) {
    const answer = (text, showAlert = true) => answerCallback(query.id, text, showAlert);
    if (getUser(userId).banned && !isAdmin(userId)) return answer("حسابك محظور من استخدام البوت.");
    if (store.maintenanceMode && !isAdmin(userId)) return answer("البوت متوقف مؤقتًا للصيانة.");
    if (!store.contest.active) return answer("المسابقة متوقفة حاليًا.");
    if (!(await isSubscribed(userId))) {
        const sent = await send(userId, subscriptionMessage(), mandatorySubscriptionKeyboard());
        return answer(sent?.ok ? "اشترك في قنوات البوت ثم أكمل من الرسالة الخاصة." : "افتح البوت واضغط /start أولًا، ثم حاول المشاركة.");
    }
    const sent = await startContestParticipation(userId, 0, userId);
    if (!sent?.ok) return answer("افتح البوت واضغط /start، ثم اضغط زر المشاركة مرة أخرى.");
    return answer("✅ أرسلت لك خطوات المشاركة في الخاص.", false);
}
const inlineKeyboard = mainMenuKeyboard;
function stoppedSectionMessage(id) { return `🚫︙القسم متوقف حاليًا\n━━━━━━━━━━━━━━━━━━\n🔒︙${buttonLabel(id)}\n\n⛔︙تم إيقاف هذا القسم من قبل الإدارة.\n⏳︙سيفتح قريبًا بإذن الله.\n\n📢︙تابع البوت ليصلك إشعار عند إعادة تشغيل القسم.`; }
function mandatorySubscriptionKeyboard() {
    return { inline_keyboard: [
        ...requiredChannels.map(channel => [{ text: `${store.mandatoryJoinButtonText} ${channel}`, url: `https://t.me/${channel.slice(1)}` }]),
        [{ text: store.mandatoryVerifyButtonText, callback_data: "verify_subscription" }],
    ] };
}
function currencyKeyboardForUser() {
    return { inline_keyboard: [
        [{ text: "🇾🇪 ريال يمني / شمال", callback_data: "currency_yemen_north" }],
        [{ text: "🇾🇪 ريال يمني / جنوب", callback_data: "currency_yemen_south" }],
        [{ text: "🇸🇦 ريال سعودي", callback_data: "currency_sar" }],
        [{ text: "🇺🇸 الدولار الأمريكي", callback_data: "currency_usd" }],
        ...store.customCurrencies.map(currency => [{ text: `${currency.symbol} ${currency.label} · $1 = ${formatNumber(currency.usdRate, 4)} ${currency.symbol}`, callback_data: `currency_custom_${currency.code}` }]),
        [{ text: "🔙 رجوع للقائمة", callback_data: "user_main_menu" }],
    ] };
}
const currencyKeyboard = currencyKeyboardForUser();
function profileText(userId) {
    const user = getUser(userId);
    const name = escapeHtml(String(user.displayName || (user.username ? `@${user.username}` : "مستخدم تيليجرام")));
    const currency = normalizeCurrency(user.currency);
    return `👤 <b>الملف الشخصي</b>\n\n<b>الاسم:</b> ${name}\n<b>رقم الآيدي:</b> <code>${userId}</code>\n<b>الرصيد:</b> ${formatCurrency(displayAmount(user.balance, user), 4)} ${currency.symbol}\n<b>إجمالي المصروف:</b> ${formatCurrency(displayAmount(user.spending ?? 0, user), 4)} ${currency.symbol}\n<b>العملة:</b> ${escapeHtml(currency.label)}`;
}
function profileKeyboard() {
    return { inline_keyboard: [
        [{ text: "📋 طلباتي", callback_data: "my_orders" }],
        [{ text: "💳 شحن حسابك", callback_data: "top_up" }],
        [{ text: "🔙 رجوع", callback_data: "user_main_menu" }],
    ] };
}
function customCurrenciesAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "➕ إضافة عملة", callback_data: "currency_admin_add" }],
        ...store.customCurrencies.map(currency => [{ text: `✏️ ${currency.label} (${currency.code})`, callback_data: `currency_admin_edit_${currency.code}` }, { text: `🗑 حذف`, callback_data: `currency_admin_delete_${currency.code}` }]),
        [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }],
    ] };
}
function paymentMethodsAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "➕ إضافة طريقة دفع", callback_data: "payment_method_add" }],
        ...store.paymentMethods.map(method => [
            { text: `✏️ ${method.emoji} ${method.name}`.slice(0, 60), callback_data: `payment_method_edit_${method.id}` },
            { text: "🗑 حذف", callback_data: `payment_method_delete_${method.id}` },
        ]),
        [{ text: "🔙 إدارة حسابات الدفع", callback_data: "payment_accounts_admin" }],
        [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }],
    ] };
}
const adminCreditCurrencyKeyboard = { inline_keyboard: [
        [{ text: "﷼ج يمني / جنوب", callback_data: "admin_credit_currency_yemen_south" }],
        [{ text: "﷼ش يمني / شمال", callback_data: "admin_credit_currency_yemen_north" }],
        [{ text: "ر.س ريال سعودي", callback_data: "admin_credit_currency_sar" }],
        [{ text: "$ دولار أمريكي", callback_data: "admin_credit_currency_usd" }],
        [{ text: "🔙 إلغاء", callback_data: "admin_panel" }],
    ] };
const backKeyboard = { inline_keyboard: [[{ text: "🔙 رجوع", callback_data: "user_main_menu" }]] };
const transferCurrencyChoices = {
    YER_NORTH: { code: "YER_NORTH", label: "يمني / شمال 🇾🇪", symbol: "﷼ش" },
    YER_SOUTH: { code: "YER_SOUTH", label: "يمني / جنوب 🇾🇪", symbol: "﷼ج" },
    SAR: { code: "SAR", label: "ريال سعودي 🇸🇦", symbol: "ر.س" },
    USD: { code: "USD", label: "الدولار الأمريكي 🇺🇸", symbol: "$" },
};
const transferCurrencyKeyboard = { inline_keyboard: Object.values(transferCurrencyChoices).map(currency => [{ text: currency.label, callback_data: `transfer_currency_${currency.code}` }]).concat([[{ text: "🔙 إلغاء", callback_data: "user_main_menu" }]]) };
const transferKeyboard = { inline_keyboard: [[{ text: "🔙 إلغاء", callback_data: "user_main_menu" }]] };
const refundKeyboard = { inline_keyboard: [[{ text: "✅ تأكيد طلب التعويض", callback_data: "refund_confirm" }], [{ text: "🔙 إلغاء", callback_data: "user_main_menu" }]] };
const referralKeyboard = { inline_keyboard: [
        [{ text: "📢 تجهيز إعلان", callback_data: "referral_ad" }],
        [{ text: "🔙 رجوع", callback_data: "user_main_menu" }],
    ] };
function rechargeKeyboard() {
    const rows = [];
    rows.push([{ text: "🇾🇪 طريقة الدفع من اليمن", callback_data: "pay_yemen" }, { text: "🇮🇶 طريقة الدفع من العراق", callback_data: "pay_iraq" }]);
    rows.push([{ text: "🇯🇴 طريقة الدفع من الأردن", callback_data: "pay_jordan" }, { text: "🇩🇿 طريقة الدفع من الجزائر", callback_data: "pay_algeria" }]);
    rows.push([{ text: "🇱🇧 طريقة الدفع من لبنان", callback_data: "pay_lebanon" }]);
    rows.push(
        [buttonObject("payment_binance", "pay_binance")],
        [{ text: "💠 شام كاش (دولار)", callback_data: "pay_bcash_syria" }],
        [buttonObject("payment_international", "pay_international")],
        ...store.paymentMethods.filter(method => method.active !== false).map(method => [{ text: `${method.emoji || "💳"} ${method.name}`.slice(0, 64), callback_data: `pay_custom_${method.id}` }]),
        [{ text: "👨🏻‍💼🧰 مساعدة أو استفسار؟", callback_data: "recharge_help" }],
        [{ text: "🔙 رجوع", callback_data: "user_main_menu" }],
    );
    return { inline_keyboard: rows };
}
function yemenPaymentKeyboard() {
    return { inline_keyboard: [[{ text: "🇾🇪 طريقة الدفع شمال", callback_data: "pay_yemen_north" }], [{ text: "🇾🇪 طريقة الدفع جنوب", callback_data: "pay_yemen_south" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] };
}
function yemenNorthPaymentKeyboard() {
    return { inline_keyboard: [
        [buttonObject("payment_kuraimi", "pay_kuraimi")],
        [buttonObject("payment_jawali", "pay_jawali"), buttonObject("payment_cash", "pay_cash")],
        [buttonObject("payment_onecash", "pay_onecash"), buttonObject("payment_jeeb", "pay_jeeb")],
        [buttonObject("payment_north_transfer", "pay_north_transfer")],
        [{ text: "🔙 رجوع لطرق الدفع من اليمن", callback_data: "pay_yemen" }],
    ] };
}
function countryPaymentIntroKeyboard(method) {
    const methodLabel = { jordan: "💳 Orange Money", algeria: "💳 بريد الجزائر — BaridiMob", lebanon: "💳 Whish Money" }[method];
    const methodCallback = { jordan: "pay_jordan_orange", algeria: "pay_algeria_baridi", lebanon: "pay_lebanon_whish" }[method];
    return { inline_keyboard: [[{ text: methodLabel, callback_data: methodCallback }], [{ text: "🔙 رجوع للدول", callback_data: "top_up" }]] };
}
function countryPaymentCurrencyKeyboard(method) {
    const localCode = { jordan: "JOD", algeria: "DZD" }[method];
    const localLabel = { JOD: "🇯🇴 الدينار الأردني", DZD: "🇩🇿 الدينار الجزائري" }[localCode];
    const rows = [[{ text: "🇺🇸 الدولار الأمريكي (USD)", callback_data: `country_currency_${method}_USD` }]];
    if (localCode) rows.push([{ text: localLabel, callback_data: `country_currency_${method}_${localCode}` }]);
    rows.push([{ text: "🔙 رجوع لطريقة الدفع", callback_data: `pay_${method}` }], [{ text: "🔙 رجوع للدول", callback_data: "top_up" }]);
    return { inline_keyboard: rows };
}
function countryPaymentInfo(method, usdAmount = null, localAmount = null) {
    const currencyCode = method === "jordan" ? "JOD" : method === "algeria" ? "DZD" : "USD";
    const account = method === "jordan" ? String(process.env.JORDAN_PAYMENT_ACCOUNT ?? "").trim() : String(process.env.ALGERIA_PAYMENT_ACCOUNT ?? "").trim();
    const amountLine = usdAmount === null ? "اختر العملة ثم أدخل المبلغ." : `المبلغ للتحويل: ${formatNumber(localAmount, method === "algeria" ? 0 : 2)} ${currencyCode} (حوالي ${formatNumber(usdAmount, 2)} دولار أمريكي)`;
    if (!account) return `تفاصيل الدفع غير مضبوطة لعملة ${currencyCode}. تواصل مع الدعم للمساعدة.\n\n${amountLine}`;
    return `طريقة الدفع: ${currencyCode}\n\nالحساب: <code>${account}</code>\n\n${amountLine}\n\nبعد الدفع أرسل الإيصال للمراجعة.`;
}
const rechargeBackKeyboard = { inline_keyboard: [[{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] };
const cardRechargeKeyboard = { inline_keyboard: [
        [{ text: "🎟 إدخال كود بطاقة الشحن", callback_data: "redeem_card" }],
        [{ text: "🔙 رجوع", callback_data: "user_main_menu" }],
    ] };
const cardBackKeyboard = { inline_keyboard: [[{ text: "🔙 رجوع لشحن الكروت", callback_data: "card_top_up" }]] };
function supportKeyboard() { return { inline_keyboard: [
        ...(supportUsername ? [[{ text: `💬 التواصل مع الدعم @${supportUsername}`, url: supportUrl }]] : []),
        [{ text: "🔙 رجوع", callback_data: "user_main_menu" }],
    ] }; }
const settingsKeyboard = { inline_keyboard: [
        [{ text: "🎁 مكافآتي 💎", callback_data: "jewels" }],
        [{ text: "📢 قناة الطلبات", callback_data: "orders_channel" }, { text: "📣 القناة الرسمية", callback_data: "official_channel" }],
        [{ text: "🔄 طلب تعويض لجميع طلباتي", callback_data: "my_orders" }],
        [{ text: "🔍 كشف طلب", callback_data: "lookup_order" }],
        [{ text: "⚠️ الشروط والتعليمات", callback_data: "terms" }],
        [{ text: "🔙 رجوع", callback_data: "user_main_menu" }],
    ] };
const jewelsKeyboard = { inline_keyboard: [
        [{ text: "💎💲 تحويل الجواهر إلى رصيد", callback_data: "convert_jewels" }],
        [{ text: "🔙 رجوع", callback_data: "settings" }],
    ] };
const ordersKeyboard = { inline_keyboard: [
        [{ text: "🔁 طلب إعادة التعبئة", callback_data: "refund" }],
        [{ text: "❌ إلغاء الطلب", callback_data: "cancel_order" }],
        [{ text: "🔙 رجوع", callback_data: "settings" }],
    ] };
const settingsBackKeyboard = { inline_keyboard: [[{ text: "🔙 رجوع للإعدادات", callback_data: "settings" }]] };
const gameCatalog = [
    ["pubg_mobile", "🎮 ببجي موبايل PUBG MOBILE", /pubg(?:\s*(?:mobile|uc|global|krafton))?|pubg\s*uc|uc\s*pubg|ببجي(?:\s*(?:موبايل|موبايلي|يوسي|شدات))?/i],
    ["free_fire", "🔥 فري فاير FREE FIRE", /free\s*fire(?:\s*max)?|freefire|فري\s*فاير|فري\s*فاير\s*ماكس/i],
    ["clash_of_clans", "⚔️ كلاش أوف كلانس CLASH OF CLANS", /clash\s*of\s*clans|clashofclans|كلاش\s*(?:اوف|أوف)\s*كلان(?:س|ز)|كلاش\s*كلانس/i],
    ["mobile_legends", "🎯 موبايل ليجندز MOBILE LEGENDS", /mobile\s*legends?|mlbb|موبايل\s*ليجند(?:ز|س)?/i],
    ["brawl_stars", "💀 براول ستارز BRAWL STARS", /brawl\s*stars|brawlstars|براول\s*ستارز/i],
    ["pubg_newstate", "🎮 ببجي نيو ستيت PUBG NEW STATE", /pubg\s*new(?:\s*state)?|newstate|ببجي\s*نيو(?:\s*ستيت)?/i],
    ["fortnite", "🎯 فورتنايت FORTNITE", /fortnite|v[- ]?bucks|فورتنايت|في\s*باكس/i],
    ["farlight_84", "⚡ فارلايت 84 FARLIGHT 84", /farlight\s*84|فار\s*لايت/i],
    ["evony", "🏰 إيفوني EVONY", /evony|ايفوني|إيفوني/i],
    ["yalla_ludo", "🎲 يلا لودو YALLA LUDO", /yalla\s*ludo|يلا\s*لودو/i],
    ["boom_beach", "🏝️ بوم بيتش BOOM BEACH", /boom\s*beach|بوم\s*بيتش/i],
    ["hay_day", "🚜 هاي داي HAY DAY", /hay\s*day|هاي\s*داي/i],
    ["lords_mobile", "🏆 لوردز موبايل LORDS MOBILE", /lords?\s*mobile|لوردز?\s*موبايل|لوردس?\s*موبايل|جواهر\s*لوردس/i],
    ["minecraft", "⛏️ ماينكرافت MINECRAFT", /minecraft|ماينكرافت/i],
];
function gamesCatalogView() {
    // اعرض الألعاب التي لديها باقة شحن فعلية فقط؛ لا تظهر الألعاب غير المتاحة
    // في المعرض حتى لا يضغط المستخدم على لعبة بلا خدمة.
    const availableGames = gameCatalog.filter(([gameKey, , matcher]) => store.services.some(service => {
        if (!service.active || service.platform !== "games" || !providerScopeAllows(service, "digital") || !gamePackageEligible(service)) return false;
        const text = `${service.name} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`;
        return service.gameKey === gameKey || (!service.gameKey && matcher.test(text));
    }));

    return {
        text: "🎮︙اشحن ألعابك مع بوت QahTan Plus Support •\n\nجميع الخدمات في الأسفل تعمل تلقائيًا ✅.\n\nاختر اللعبة التي تريد شحنها ثم اختر الباقة وأرسل أيدي اللاعب 👇",
        keyboard: { inline_keyboard: [...availableGames.map(([key, label]) => [{ text: label, callback_data: "game_" + key }]), [{ text: "🔙 رجوع", callback_data: "user_main_menu" }]] },
    };
}
const buttonDefaults = {
    rashq_telegram: "✈️ رشق تيليجرام", rashq_instagram: "📸 رشق إنستقرام", rashq_youtube: "▶️ رشق يوتيوب", rashq_twitter: "🐦 رشق تويتر", rashq_facebook: "🔵 رشق فيسبوك", rashq_tiktok: "🎵 رشق تيك توك", rashq_threads: "🧵 رشق ثريدز", rashq_whatsapp: "🟢 واتساب", rashq_other: "➕ خدمات أخرى",
    digital_games: "🎮 شحن الألعاب", digital_cards: "🎟 البطاقات الإلكترونية", digital_back: "🔙 رجوع",
    payment_kuraimi: "🏦 بنك الكريمي", payment_iraq: "🇮🇶 الدفع من العراق", payment_binance: "🔶 Binance Pay تلقائي", payment_bep20: "USDT (BEP20)", payment_trc20: "USDT (TRC20)", payment_onecash: "💳 ون كاش", payment_jawali: "📱 جوالي", payment_jeeb: "🟠 جيب", payment_cash: "💵 كاش", payment_international: "🌍 الحوالات الدولية", payment_north_transfer: "📌 حوالات شمالية"
};
Object.assign(buttonDefaults, mainMenuDefaults);
function buttonLabel(id) { return String(store.buttonLabels?.[id] ?? buttonDefaults[id] ?? id); }
function customEmojiIdFromMessage(message) {
    const entities = [...(message?.entities ?? []), ...(message?.caption_entities ?? [])];
    return entities.find(entity => entity?.type === "custom_emoji" && entity.custom_emoji_id)?.custom_emoji_id;
}
function splitButtonLabel(value) { const text = String(value ?? "").trim(); const match = text.match(/^([^\p{L}\p{N}\s])\s*(.*)$/u); return { emoji: match?.[1] ?? "", name: (match?.[2] ?? text).trim() }; }
function buttonObject(id, callback_data) { const custom = String(store.buttonIcons?.[id] ?? "").trim(); const label = buttonLabel(id); const text = custom ? splitButtonLabel(label).name : label; const savedStyle = store.buttonStyles?.[id]; const style = ["primary", "success", "danger", "default"].includes(savedStyle) ? savedStyle : undefined; return { text, callback_data, ...(style ? { style } : {}), ...(custom ? { icon_custom_emoji_id: custom, __fallback_text: label } : {}) }; }
const buttonStyleLabels = { default: "افتراضي تيليجرام", primary: "أزرق (أساسي)", success: "أخضر (نجاح)", danger: "أحمر (تنبيه)" };
const buttonIndividualStyleLabels = { inherit: "🌐 اللون العام", default: "افتراضي تيليجرام", primary: "أزرق (أساسي)", success: "أخضر (نجاح)", danger: "أحمر (تنبيه)" };
const subButtonCategoryLabels = { back: "أزرار الرجوع", paid: "زر تم الدفع / إرسال الإثبات", pagination: "أزرار التالي والسابق", confirm: "أزرار التأكيد والشراء والموافقة", cancel: "أزرار الإلغاء والرفض والحذف" };
function buttonStyleChoiceKeyboard() {
    const selected = store.buttonStyle || "default";
    const rows = Object.entries(buttonStyleLabels).map(([style, label]) => [{ text: `${selected === style ? "✅ " : ""}${label}`, callback_data: `button_style_set_${style}` }]);
    return { inline_keyboard: [...rows, [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] };
}
function subButtonStylesAdminKeyboard() {
    const rows = Object.entries(subButtonCategoryLabels).map(([category, label]) => {
        const style = store.subButtonStyles[category] ?? "inherit";
        const styleLabel = buttonIndividualStyleLabels[style] ?? buttonIndividualStyleLabels.inherit;
        return [{ text: `${label}: ${styleLabel}`, callback_data: `sub_button_style_category_${category}` }];
    });
    return { inline_keyboard: [...rows, [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] };
}
function subButtonStyleChoiceKeyboard(category) {
    const selected = store.subButtonStyles[category] ?? "inherit";
    const rows = Object.entries(buttonIndividualStyleLabels).map(([style, label]) => [{ text: `${selected === style ? "✅ " : ""}${label}`, callback_data: `sub_button_style_set_${category}_${style}` }]);
    return { inline_keyboard: [...rows, [{ text: "🔙 أنواع الأزرار الفرعية", callback_data: "sub_button_styles_admin" }]] };
}
function buttonColorChoiceKeyboard(id) {
    const selected = Object.hasOwn(store.buttonStyles, id) ? store.buttonStyles[id] : "inherit";
    const rows = Object.entries(buttonIndividualStyleLabels).map(([style, label]) => [{ text: `${selected === style ? "✅ " : ""}${label}`, callback_data: `button_color_set_${id}_${style}` }]);
    return { inline_keyboard: [...rows, [{ text: "🔙 خيارات الزر", callback_data: `button_edit_${id}` }], [{ text: "🔙 قائمة الأزرار", callback_data: "button_labels_admin" }]] };
}
function buttonScreenDefinition(replyMarkup, messageText = "") {
    if (!Array.isArray(replyMarkup?.inline_keyboard)) return null;
    const buttons = [];
    for (const row of replyMarkup.inline_keyboard) {
        if (!Array.isArray(row)) continue;
        for (const button of row) {
            if (!button || typeof button !== "object") continue;
            buttons.push({
                index: buttons.length,
                label: String(button.text ?? button.url ?? `زر ${buttons.length + 1}`).replace(/[\r\n]+/g, " ").slice(0, 72),
                identity: String(button.callback_data ?? button.url ?? button.text ?? ""),
            });
        }
    }
    if (!buttons.length) return null;
    const normalizedHeadingFor = text => String(text ?? "").split("\n")[0]
        .replace(/<[^>]*>/g, " ")
        .replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|@[\w_]+/g, " ")
        .replace(/\d+/g, "#")
        .replace(/\s+/g, " ").trim().slice(0, 100);
    const normalizeHeading = text => normalizedHeadingFor(text).replace(/^💸︙تفاصيل الدفع عبر.*$/, "💸︙تفاصيل الدفع عبر");
    const buttonSignature = buttons.map(button => [button.identity, button.label]);
    const screenIdFor = heading => createHash("sha256").update(JSON.stringify({ heading, buttons: buttonSignature })).digest("hex").slice(0, 10);
    const mainMenuCallbacks = new Set(mainMenuRows.flatMap(row => row.filter((_, index) => index % 2 === 1)));
    const isMainMenu = buttons.every(button => mainMenuCallbacks.has(button.identity));
    const normalizedHeading = normalizeHeading(messageText);
    const id = screenIdFor(isMainMenu ? "user-main-menu" : normalizedHeading);
    if (isMainMenu && !store.buttonScreenColors[id]) {
        const adminIds = [...new Set([OWNER_ID, ...store.adminIds])];
        for (const adminId of adminIds) {
            const profile = store.users?.[String(adminId)] ?? {};
            const displayName = escapeHtml(String(profile.displayName || (profile.username ? `@${profile.username}` : "زائر")));
            const legacyHeading = normalizeHeading(`💙︙أهلاً بك ${displayName}.`);
            const legacyId = screenIdFor(legacyHeading);
            const legacyColors = store.buttonScreenColors?.[legacyId];
            if (!legacyColors || typeof legacyColors !== "object" || Array.isArray(legacyColors) || legacyId === id) continue;
            store.buttonScreenColors[id] = { ...legacyColors };
            save();
            break;
        }
    }
    const screen = { id, buttons };
    buttonScreenCatalog.set(id, screen);
    while (buttonScreenCatalog.size > 200) buttonScreenCatalog.delete(buttonScreenCatalog.keys().next().value);
    return screen;
}
function buttonScreenColorListKeyboard(screenId, page = 0) {
    const screen = buttonScreenCatalog.get(screenId);
    if (!screen) return { inline_keyboard: [[{ text: "🔙 أقسام واجهة المستخدم", callback_data: "user_button_colors_admin" }]] };
    const pageSize = 12;
    const allowedIndices = buttonScreenPickerIndices.get(screenId);
    const pickerButtons = allowedIndices ? screen.buttons.filter(button => allowedIndices.includes(button.index)) : screen.buttons;
    const totalPages = Math.max(1, Math.ceil(pickerButtons.length / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, Number(page) || 0));
    const visible = pickerButtons.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(button => {
        const style = store.buttonScreenColors?.[screenId]?.[button.index] ?? "inherit";
        const styleLabel = buttonIndividualStyleLabels[style] ?? buttonIndividualStyleLabels.inherit;
        return [{ text: `${button.label} — ${styleLabel}`, callback_data: `button_screen_item_${screenId}_${safePage}_${button.index}` }];
    });
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `button_screen_page_${screenId}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: "التالي ➡️", callback_data: `button_screen_page_${screenId}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "🔙 أقسام واجهة المستخدم", callback_data: "user_button_colors_admin" }]] };
}
function buttonScreenStyleKeyboard(screenId, page, index) {
    const selected = store.buttonScreenColors?.[screenId]?.[index] ?? "inherit";
    const rows = Object.entries(buttonIndividualStyleLabels).map(([style, label]) => [{ text: `${selected === style ? "✅ " : ""}${label}`, callback_data: `button_screen_set_${screenId}_${page}_${index}_${style}` }]);
    return { inline_keyboard: [...rows, [{ text: "🔙 أزرار هذه القائمة", callback_data: `button_screen_page_${screenId}_${page}` }]] };
}
const userButtonColorSectionLabels = {
    main: "🏠 القائمة الرئيسية للمستخدم",
    recharge: "💳 شحن الرصيد",
    payment_proof: "✅ تم الدفع / إرسال الإثبات",
    settings: "⚙️ المزيد والإعدادات",
    support: "🆘 طلب المساعدة",
    card_topup: "🎟 شحن كرت",
    currency: "💱 تغيير العملة",
    refund: "🔄 طلب تعويض",
    refund_confirmation: "✅ تأكيد طلب التعويض",
    transfer: "↔️ تحويل رصيد",
    transfer_currency: "💱 اختيار عملة التحويل",
    referral: "📣 مشاركة رابط الدعوة",
    digital: "🎮 الألعاب والبطاقات",
    subscriptions: "🤖 الاشتراكات الرقمية",
    orders: "🧾 خيارات الطلبات",
};
function userButtonColorSectionsKeyboard() {
    return { inline_keyboard: [
        ...Object.entries(userButtonColorSectionLabels).map(([section, label]) => [{ text: label, callback_data: `user_button_color_section_${section}` }]),
        [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }],
    ] };
}
function userButtonColorPreview(section, userId) {
    const screens = {
        main: () => ({ text: welcomeMessage(userId), keyboard: inlineKeyboard() }),
        recharge: () => ({ text: rechargeMessage(userId), keyboard: rechargeKeyboard() }),
        payment_proof: () => ({ text: kuraimiPaymentMessage(1, normalizeCurrency(getUser(userId).currency)), keyboard: { inline_keyboard: [[{ text: "✅ تم الدفع (إرسال إثبات)", callback_data: "kuraimi_paid" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] } }),
        settings: () => ({ text: "⚙️︙المزيد والإعدادات\n\nاختر الخدمة أو القسم المطلوب:", keyboard: settingsKeyboard }),
        support: () => ({ text: `⚠️︙طلب المساعدة\n\nإذا واجهت مشكلة أو لديك استفسار، اضغط الزر أدناه للتواصل مع الدعم مباشرة:\n\n@${supportUsername}`, keyboard: supportKeyboard() }),
        card_topup: () => ({ text: "🎟︙شحن كرت\n\nاختر الإجراء المطلوب لشحن الكرت:", keyboard: cardRechargeKeyboard }),
        currency: () => ({ text: "🔰︙اختر العملة المطلوبة:", keyboard: currencyKeyboard }),
        refund: () => ({ text: "🔄︙أرسل رقم الطلب أو رابط الطلب الذي تريد طلب تعويضه.", keyboard: backKeyboard }),
        refund_confirmation: () => ({ text: "🔄︙تأكيد طلب التعويض\n\nرقم الطلب أو الرابط:\n(بيانات الطلب)\n\nاضغط تأكيد لإرسال الطلب إلى الإدارة.", keyboard: refundKeyboard }),
        transfer: () => ({ text: "↔️ تحويل إلى مستخدم\n\nأرسل كود حساب المستخدم أو ID المستخدم الرقمي، مثل:\n\nBOT-00ABC12\nأو: 123456789", keyboard: transferKeyboard }),
        transfer_currency: () => ({ text: "💱 اختر العملة التي تريد إدخال مبلغ التحويل بها:", keyboard: transferCurrencyKeyboard }),
        referral: () => ({ text: referralMessage(userId), keyboard: referralKeyboard }),
        digital: () => ({ text: "🎮︙الألعاب والبطاقات\n\nاختر القسم المطلوب 👇", keyboard: digitalServicesKeyboard() }),
        subscriptions: () => allSubscriptionsKeyboard(userId),
        orders: () => {
            const orders = store.orders.filter(order => order.userId === userId).slice(-20).reverse();
            if (!orders.length) return { text: "🔄︙لا توجد طلبات مسجلة في حسابك حاليًا.", keyboard: ordersKeyboard };
            const user = getUser(userId);
            const text = `📋 طلباتك الأخيرة\n\n${orders.map(order => `#${order.id} | ${order.status} | ${formatCurrency(displayAmount(order.cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}${order.refundedAt ? " | ↩️ مسترجع" : ""}`).join("\n")}`;
            const buttons = orders.flatMap(order => [
                [{ text: `🔍 التحقق من حالة الطلب #${order.id}`, callback_data: `user_order_status_${order.id}` }],
                ...(["pending", "processing", "in_progress"].includes(String(order.status).toLowerCase()) && !order.refundedAt ? [[{ text: `❌ إلغاء #${order.id} واسترجاع الرصيد`, callback_data: `user_cancel_order_${order.id}` }]] : []),
            ]);
            return { text: `${text}\n\n⚠️ سيتم جلب الحالة مباشرة من المزوّد عند الضغط على زر التحقق.\n⚠️ عند الإلغاء، لن يُعاد الرصيد إلا بعد نجاح الإلغاء لدى المزوّد.`, keyboard: { inline_keyboard: [...buttons, [{ text: "🔙 رجوع للإعدادات", callback_data: "settings" }]] } };
        },
    };
    return screens[section]?.();
}
function digitalServicesKeyboard() { return { inline_keyboard: [[buttonObject("digital_games", "games")], [buttonObject("digital_cards", "cards")], [buttonObject("digital_back", "user_main_menu")]] }; }
const digitalLogoUrls = { games: "https://api.iconify.design/mdi:gamepad-variant.svg", cards: "https://api.iconify.design/mdi:card-bulleted-outline.svg" };
async function showUnavailableDigitalSection(chatId, messageId, section) {
    const logo = digitalLogoUrls[section];
    if (logo) await call("sendPhoto", { chat_id: chatId, photo: logo, caption: section === "games" ? "🎮︙شحن الألعاب" : "🎟︙البطاقات الإلكترونية" });
    return editMessage(chatId, messageId, section === "games" ? "🎮︙شحن الألعاب\n\n⚠️ لا توجد خدمات متاحة حاليًا.\nسيتم إضافة الخدمات قريبًا بإذن الله." : "🎟︙البطاقات الإلكترونية\n\n⚠️ لا توجد خدمات متاحة حاليًا.\nسيتم إضافة الخدمات قريبًا بإذن الله.", { inline_keyboard: [[{ text: "🔙 رجوع للألعاب والبطاقات", callback_data: "digital_services" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
}
function knownGameForService(item, description) {
    const text = `${item.game_key ?? item.game ?? ""} ${item.category ?? ""} ${item.type ?? ""} ${item.platform ?? ""} ${description ?? ""} ${item.service_name ?? ""}`;
    return gameCatalog.find(([key, , matcher]) => matcher.test(text) || String(item.game_key ?? item.game ?? "").trim() === key) ?? null;
}
function gameServicesTitle(gameKey) {
    const titles = { pubg_mobile: "🎮︙ببجي موبايل PUBG MOBILE 📲.", pubg_newstate: "🎮︙ببجي نيو ستيت PUBG NEW STATE 📲.", free_fire: "🔥︙فري فاير FREE FIRE 📲.", free_fire_pin: "🔥︙فري فاير PIN FREE FIRE 📲.", clash_of_clans: "⚔️︙كلاش أوف كلانس CLASH OF CLANS 📲.", mobile_legends: "🎯︙موبايل ليجندز MOBILE LEGENDS 📲.", brawl_stars: "💀︙براول ستارز BRAWL STARS 📲.", lords_mobile: "🏆︙لوردز موبايل LORDS MOBILE 📲.", honor_of_kings: "👑︙أونر أوف كينغز HONOR OF KINGS 📲.", blood_strike: "⚡︙بلود ستريك BLOOD STRIKE 📲.", age_of_legends: "🌟︙عصر الأساطير AGE OF LEGENDS 📲.", genshin: "🌌︙جينشن إمباكت GENSHIN IMPACT 📲.", fortnite: "🎯︙فورتنايت FORTNITE 📲.", roblox: "🧱︙روبلوكس ROBLOX 📲.", call_of_duty_mobile: "🔫︙كول أوف ديوتي موبايل CALL OF DUTY 📲.", efootball: "⚽︙إي فوتبول EFOOTBALL 📲.", fc_mobile: "⚽︙إف سي موبايل FC MOBILE 📲.", honkai: "🌠︙هونكاي ستار ريل HONKAI 📲.", wild_rift: "🛡️︙وايلد ريفت WILD RIFT 📲.", minecraft: "⛏️︙ماينكرافت MINECRAFT 📲.", arena_breakout: "🪖︙أرينا بريك أوت ARENA BREAKOUT 📲.", delta_force: "🛡️︙دلتا فورس DELTA FORCE 📲.", league_of_legends: "⚔️︙ليج أوف ليجندز LEAGUE OF LEGENDS 📲.", valorant: "🎯︙فالورانت VALORANT 📲.", pokemon_go: "⚡︙بوكيمون جو POKEMON GO 📲.", marvel_rivals: "🦸︙مارفل رايفلز MARVEL RIVALS 📲." };
    return titles[gameKey] ?? "🎮︙خدمات الألعاب 📲.";
}
function gameServicesKeyboard(gameKey, userId) {
    const game = gameCatalog.find(item => item[0] === gameKey);
    const user = getUser(userId);
    const services = store.services.filter(service => {
        if (!service.active || !game)
            return false;
        const text = `${service.name} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`;
        return providerScopeAllows(service, "digital") && gamePackageEligible(service) && (service.gameKey === gameKey || (!service.gameKey && game[2].test(text)));
    });
    if (!services.length)
        return { text: `${gameServicesTitle(gameKey)}\n\n⚠️ لا توجد خدمات مضافة لهذه اللعبة حاليًا.\nسيتم تفعيلها تلقائيًا عند توفرها من المزوّد.`, keyboard: { inline_keyboard: [[{ text: "🔙 رجوع للألعاب", callback_data: "games" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] } };
    // لا تعِد ترتيب الخدمات؛ حافظ على ترتيب MegaTec كما ورد في الكتالوج.
    const rows = services.map(service => {
        const quantity = gamePackageQuantity(service);
        const membership = gamePackageIsMembership(service);
        const packagePriceBase = membership ? servicePriceInBase(service) : serviceCostInBase(service, quantity);
        const price = `${formatServicePrice(displayAmount(packagePriceBase, user))}${user.currency?.symbol ?? "﷼ج"}`;
        const name = gameDisplayName(service).slice(0, 34);
        return [{ text: membership ? `💠 ${name}   💰 ${price}` : `💠 ${name} [ ${quantity} ]   💰 ${price}`, callback_data: "user_service_" + service.id }];
    });
    return { text: `${gameServicesTitle(gameKey)}\n\nاختر الخدمة المطلوبة:`, keyboard: { inline_keyboard: [[{ text: "🎮 اسم الخدمة [ العدد ]   💰 السعر", callback_data: "service_header" }], ...rows, [{ text: "🔙 رجوع للألعاب", callback_data: "games" }]] } };
}
function servicesKeyboard() {
    const platformButtons = { telegram: "rashq_telegram", instagram: "rashq_instagram", youtube: "rashq_youtube", twitter: "rashq_twitter", facebook: "rashq_facebook", tiktok: "rashq_tiktok", threads: "rashq_threads", whatsapp: "rashq_whatsapp", other: "rashq_other" };
    const platforms = availableRashqPlatforms(store.services, serviceBelongsToPlatform);
    return { inline_keyboard: [
        ...(platforms.length ? [[{ text: "الخدمات الأكثر طلبًا 🔥", callback_data: "popular_services" }]] : []),
        ...platforms.map(platform => [buttonObject(platformButtons[platform], `platform_${platform}`)]),
        [{ text: "رجوع ↩️", callback_data: "user_main_menu" }],
    ] };
}
function buttonLabelsAdminKeyboard() {
    const ids = Object.keys(buttonDefaults);
    const rows = ids.map(id => [{ text: `${buttonLabel(id)}  [${id}]`, callback_data: `button_edit_${id}` }]);
    return { inline_keyboard: [...rows, [{ text: "🔄 إعادة الأسماء الافتراضية", callback_data: "button_reset_all" }], [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] };
}
function buttonEditChoiceKeyboard(id) { return { inline_keyboard: [[{ text: "✏️ تعديل اسم الزر", callback_data: `button_name_${id}` }], [{ text: "😀 تعديل/إضافة الإيموجي", callback_data: `button_emoji_${id}` }], [{ text: "🎨 تغيير لون هذا الزر", callback_data: `button_color_${id}` }], [{ text: "🔙 رجوع", callback_data: "button_labels_admin" }]] }; }
function paymentAccountsAdminKeyboard(userId) {
    const southAccounts = store.southPaymentMethod?.accounts ?? [];
    const southRows = isOwner(userId) ? [
        [{ text: `💳 حسابات دفع الجنوب (${southAccounts.length})`, callback_data: "south_payment_admin" }],
    ] : [];
    return { inline_keyboard: [[{ text: `🇺🇸 حساب الدولار: ${kuraimiAccounts.USD}`, callback_data: "payment_account_edit_USD" }], [{ text: `🇸🇦 حساب السعودي: ${kuraimiAccounts.SAR}`, callback_data: "payment_account_edit_SAR" }], [{ text: `🇾🇪 حساب الشمال: ${kuraimiAccounts.YER_NORTH}`, callback_data: "payment_account_edit_YER_NORTH" }], [{ text: `🇾🇪 حساب الجنوب: ${kuraimiAccounts.YER_SOUTH}`, callback_data: "payment_account_edit_YER_SOUTH" }], [{ text: `🇾🇪 حوالات شمالية: ${paymentCommonAccounts.north_transfer}`, callback_data: "payment_account_edit_north_transfer" }], [{ text: `💳 رقم المحافظ: ${paymentCommonAccounts.onecash}`, callback_data: "payment_account_edit_onecash" }], [{ text: `🇮🇶 زين كاش: ${paymentCommonAccounts.iraq_zain_cash}`, callback_data: "payment_account_edit_iraq_zain_cash" }], [{ text: `🇮🇶 ماستر كارد: ${paymentCommonAccounts.iraq_mastercard}`, callback_data: "payment_account_edit_iraq_mastercard" }], ...southRows, [{ text: "🧾 إضافة/تعديل/حذف طرق دفع مخصصة", callback_data: "payment_methods_admin" }], ...(isOwner(userId) ? [[{ text: "🔶 إعداد Binance Pay للشحن التلقائي", callback_data: "payment_account_binance" }], [{ text: "✏️ تعديل Binance Pay ID وعناوين المحافظ", callback_data: "payment_destinations_admin" }]] : []), [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] };
}
function southPaymentAdminKeyboard(userId) {
    const accounts = store.southPaymentMethod?.accounts ?? [];
    const rows = accounts.map((account, index) => [{ text: `🗑 ${String(account.name).slice(0, 40)} — ${account.account}`, callback_data: `south_payment_remove_${index}` }]);
    rows.push([{ text: "➕ إضافة حساب بنكي", callback_data: "south_payment_add" }]);
    rows.push([{ text: "🔙 إدارة حسابات الدفع", callback_data: "payment_accounts_admin" }]);
    return { inline_keyboard: rows };
}
function paymentDestinationsAdminKeyboard() {
    const destinations = paymentDestinations();
    return { inline_keyboard: [
        [{ text: `🟡 تعديل Binance Pay ID (${destinations.binancePayId})`, callback_data: "payment_destination_edit_binancePayId" }],
        [{ text: `🔴 تعديل عنوان TRC20 (${destinations.trc20Address.slice(0, 8)}…${destinations.trc20Address.slice(-4)})`, callback_data: "payment_destination_edit_trc20Address" }],
        [{ text: `🟨 تعديل عنوان BEP20 (${destinations.bep20Address.slice(0, 8)}…${destinations.bep20Address.slice(-4)})`, callback_data: "payment_destination_edit_bep20Address" }],
        [{ text: "🔙 إدارة حسابات الدفع", callback_data: "payment_accounts_admin" }],
    ] };
}
function binancePayCredentialsAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "🔑 إعداد مفاتيح Binance API للتحقق التلقائي", callback_data: "payment_account_binance_set" }],
        [{ text: "🔎 اختبار اتصال Binance", callback_data: "payment_account_binance_test" }],
        [{ text: "📡 حالة خدمة Binance", callback_data: "payment_account_binance_status" }],
        [{ text: "💰 قراءة رصيد Binance Pay", callback_data: "payment_account_binance_balance" }],
        ...(store.binancePayCredentialsEncrypted ? [[{ text: "🗑 حذف مفاتيح Binance المحفوظة", callback_data: "payment_account_binance_delete" }]] : []),
        [{ text: "🔙 إدارة حسابات الدفع", callback_data: "payment_accounts_admin" }],
        [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }],
    ] };
}
function tronNetworkAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "🔑 إضافة/تحديث مفتاح TronGrid", callback_data: "payment_account_tron_set_key" }],
        [{ text: "🌐 إضافة/تحديث رابط RPC", callback_data: "payment_account_tron_set_rpc" }],
        [{ text: "🔎 اختبار اتصال TRON", callback_data: "payment_account_tron_test" }],
        ...(store.tronNetworkSettingsEncrypted ? [[{ text: "🗑 حذف إعدادات TRON المحفوظة", callback_data: "payment_account_tron_delete" }]] : []),
        [{ text: "🔙 إدارة حسابات الدفع", callback_data: "payment_accounts_admin" }],
    ] };
}
function bscNetworkAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "🌐 إضافة/تحديث رابط RPC", callback_data: "payment_account_bsc_set_rpc" }],
        [{ text: "🔎 اختبار اتصال BNB Smart Chain", callback_data: "payment_account_bsc_test" }],
        ...(store.bscNetworkSettingsEncrypted ? [[{ text: "🗑 حذف رابط RPC المحفوظ", callback_data: "payment_account_bsc_delete" }]] : []),
        [{ text: "🔙 إدارة حسابات الدفع", callback_data: "payment_accounts_admin" }],
    ] };
}
function geminiApiAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "🔑 إضافة/تحديث مفتاح Gemini", callback_data: "gemini_api_set" }],
        [{ text: "🔎 اختبار مفتاح Gemini", callback_data: "gemini_api_test" }],
        ...(store.geminiApiCredentialsEncrypted ? [[{ text: "🗑 حذف مفتاح Gemini المحفوظ", callback_data: "gemini_api_delete" }]] : []),
        [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }],
    ] };
}
const servicesBackKeyboard = { inline_keyboard: [[{ text: "↩️ رجوع للخدمات", callback_data: "new_order" }]] };
const orderBackKeyboard = { inline_keyboard: [[{ text: "🔙 إلغاء الطلب", callback_data: "new_order" }]] };
function platformMatches(servicePlatform, platformKey) {
    const value = servicePlatform.trim().toLowerCase();
    const aliases = {
        telegram: ["telegram", "تيليجرام", "تلجرام", "تلغرام"], telegram_stars: ["telegram_stars", "telegram stars", "نجوم تيليجرام", "نجوم تلجرام"], telegram_premium_3m: ["telegram_premium_3m", "premium 3", "مميز 3 شهور", "مميز 3 أشهر"], telegram_premium_6m: ["telegram_premium_6m", "premium 6", "مميز 6 شهور", "مميز 6 أشهر"], najm: ["najm", "نجم", "نجمة"], instagram: ["instagram", "انستقرام", "إنستقرام", "انستا"], youtube: ["youtube", "يوتيوب"], twitter: ["twitter", "تويتر", "x"], facebook: ["facebook", "فيسبوك", "فيس"], tiktok: ["tiktok", "تيك توك", "تيكتوك", "تيك-توك"], threads: ["threads", "ثريدز"], whatsapp: ["whatsapp", "واتساب", "واتس اب", "وتساب"], snapchat: ["snapchat", "سناب", "سناب شات"], kick: ["kick", "كيك"], subscriptions: ["subscriptions", "subscription", "chatgpt", "chat gpt", "ج ChatGPT", "gemini", "جيمناي", "canva", "كانفا"], games: ["games", "game", "gaming", "ألعاب", "العاب", "لعبة", "شحن ألعاب"], virtual_numbers: ["virtual_numbers", "virtual numbers", "أرقام وهمية", "ارقام وهمية", "رقم وهمي"], telegram_accounts: ["telegram_accounts", "telegram accounts", "حسابات تيليجرام", "حساب تيليجرام"], other: ["other", "أخرى", "اخرى", "خدمات أخرى"],
    };
    const key = Object.keys(aliases).find(name => aliases[name].includes(platformKey.toLowerCase())) ?? platformKey.toLowerCase();
    return aliases[key]?.some(alias => value === alias.toLowerCase()) ?? value === key;
}
 function serviceBelongsToPlatform(service, platformKey) {
     // اعتمد على التصنيف النهائي للخدمة بدل قبول قيمة platform القديمة مباشرة.
     // بعض الخدمات المستوردة كانت محفوظة كـ other رغم أن اسمها يوضح أنها
     // إنستجرام أو تيليجرام، فكانت تظهر في «خدمات أخرى» وتتكرر في الأقسام.
     // مفاتيح أزرار الواجهة قياسية أصلًا (مثل threads وother)، لذلك لا
     // نمررها عبر مصنف الكلمات الذي قد يعيد other لبعض المفاتيح الإنجليزية.
     const requestedPlatform = String(platformKey).trim().toLowerCase();
     const storedPlatform = String(service.platform ?? "").trim().toLowerCase();
     if (requestedPlatform === "telegram" && ["telegram", "telegram_stars", "telegram_premium_3m", "telegram_premium_6m"].includes(storedPlatform))
         return true;
     if (requestedPlatform === "other")
         return storedPlatform === "other";
     const detectedPlatform = classifyProviderService({
         platform: service.platform,
         category: service.category,
         type: service.serviceType,
         name: service.name,
         service: service.description,
     });
     return detectedPlatform === requestedPlatform;
 }
function serviceKindLabel(service) {
    const text = `${service.name} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    if (/تصويت|استطلاع|vote|poll/.test(text))
        return "تصويت";
    if (/متابع|followers?|follow/.test(text))
        return "متابعين";
    if (/إعجاب|اعجاب|لايك|likes?|like/.test(text))
        return "إعجابات";
    if (/مشاهد|views?|view/.test(text))
        return "مشاهدات";
    if (/تعليق|comments?|comment/.test(text))
        return "تعليقات";
    if (/مشاركة|shares?|share|ريبوست|retweet/.test(text))
        return "مشاركات";
    if (/ألعاب|العاب|game/.test(text))
        return "ألعاب";
    if (/رقم وهمي|أرقام وهمية|virtual.?number/.test(text))
        return "أرقام وهمية";
    return "خدمة";
}
function compactServiceName(name) {
    return name.replace(/\s+/g, " ").replace(/\|?\s*مزو.?د الخدمة\s*/gi, " ").replace(/\|?\s*مزود الخدمة\s*/gi, " ").replace(/\|?\s*خدمة\s*مميزة\s*/gi, " ").replace(/\s*[|،؛;]+\s*/g, " | ").trim().slice(0, 54).replace(/[|،,:;\-]+\s*$/, "");
}
function normalizeImportedServiceName(value, platform = "other") {
    const translations = [[/\bfollowers?\b/gi, "متابعين"], [/\bviews?\b/gi, "مشاهدات"], [/\blikes?\b/gi, "إعجابات"], [/\bcomments?\b/gi, "تعليقات"], [/\bshares?\b/gi, "مشاركات"], [/\bsaves?\b/gi, "حفظ"], [/\binstagram\b/gi, "إنستجرام"], [/\btiktok\b/gi, "تيكتوك"], [/\byoutube\b/gi, "يوتيوب"], [/\btelegram\b/gi, "تيليجرام"], [/\bfacebook\b/gi, "فيسبوك"], [/\bfast\b|\binstant\b/gi, "فوري"], [/\bhigh quality\b/gi, "جودة عالية"], [/\bno drop\b|\bstable\b/gi, "ثبات"], [/\blifetime refill\b|\blifetime guarantee\b/gi, "ضمان مدى الحياة"], [/\brefill\b|\bguarantee\b/gi, "ضمان"]];
    let text = String(value ?? "").trim();
    for (const [pattern, replacement] of translations)
        text = text.replace(pattern, replacement);
    text = text.replace(/\[?قراءة الوصف\]?|\[?read description\]?|مزو.?د\s*(?:الخدمة|خدمة)|service provider/gi, "");
    const parts = text.split(/\s*[|،؛;•]+\s*/).map(part => part.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, "").replace(/\s+/g, " ").trim()).filter(part => part.length > 1);
    const fallback = { telegram: "خدمة تيليجرام", instagram: "خدمة إنستجرام", tiktok: "خدمة تيكتوك", youtube: "خدمة يوتيوب", twitter: "خدمة تويتر", facebook: "خدمة فيسبوك", whatsapp: "خدمة واتساب", snapchat: "خدمة سناب شات", subscriptions: "اشتراك تطبيق", other: "خدمة" }[platform] ?? "خدمة";
    const first = parts[0] && !/^\d+$/.test(parts[0]) ? parts[0] : fallback;
    const find = (pattern) => parts.slice(1).find(part => pattern.test(part));
    const accountType = find(/حسابات قديمة|حسابات حقيقية|قديم|قديمه|real|old/i);
    const speed = find(/فوري|سريع|بدء|سرعة|\bfast\b|\binstant\b/i);
    const guarantee = find(/ضمان|تعويض|إعادة|refill|guarantee/i);
    const quality = find(/ثبات|جود|حقيق|quality|stable/i);
    const selected = [first, accountType, speed, guarantee, quality].filter(Boolean).filter((part, index, list) => list.indexOf(part) === index).slice(0, 5);
    return selected.join(" | ").slice(0, 86).replace(/[|،,:;\-]+\s*$/, "").trim() || fallback;
}
function translateServiceDescription(value) {
    const original = String(value ?? "").trim();
    if (/Gemini\s*AI\s*Pro|genuine.*Gmail|FULL\s*FAMILY|5TB\s*cloud/i.test(original)) return "اشتراك جيمناي برو أصلي يُفعّل مباشرة على بريدك الإلكتروني.\n\n✅ حساب عائلي كامل وليس دعوة\n✅ مساحة تخزين سحابية 5 تيرابايت\n✅ إمكانية إضافة 5 مستخدمين\n✅ حساب خاص وغير مشترك\n✅ لا يحتاج إلى بطاقة بنكية\n✅ يعمل في جميع الدول ولا يتطلب تحققًا\n\n📌 المدة: 18 شهرًا\n📌 الضمان: غير شامل\n\n⚠️ مهم جدًا: يجب استخدام رابط التفعيل خلال ساعة واحدة من استلام الطلب. في حال وجود مشكلة، يجب إبلاغنا خلال ساعة من الاستلام. بعد انتهاء المدة لا يمكن استبدال الرابط أو إعادة إصداره.";
    const translations = [[/\bthis service provides\b/gi, "هذه الخدمة توفر"], [/\bfully automatic\b|\bautomatic delivery\b/gi, "تسليم تلقائي بالكامل"], [/\binstant delivery\b|\bdelivered instantly\b/gi, "تسليم فوري"], [/\bhigh quality\b/gi, "جودة عالية"], [/\breal\s+and\s+active\b/gi, "حقيقي ونشط"], [/\b100%\s*genuine\b/gi, "أصلي 100٪"], [/\bfull family account\b/gi, "حساب عائلي كامل"], [/\bnot an invite\b|\bno invite\b/gi, "ليس دعوة"], [/\bno shared\b|\bnot shared\b/gi, "غير مشترك"], [/\bprivate account\b|\bfully private\b/gi, "حساب خاص بالكامل"], [/\bno warranty\b|\bnon warranty\b/gi, "بدون ضمان"], [/\bwarranty\b/gi, "ضمان"], [/\bno card required\b|\bno need any card\b/gi, "لا يحتاج إلى بطاقة"], [/\bworks in any country\b|\bavailable worldwide\b/gi, "يعمل في جميع الدول"], [/\bno verification required\b/gi, "لا يتطلب تحققًا"], [/\bcloud storage included\b/gi, "تشمل مساحة تخزين سحابية"], [/\busers? can be added\b|\byou can add\b/gi, "يمكنك إضافة"], [/\buse the link immediately\b/gi, "استخدم الرابط فورًا"], [/\bafter purchase\b/gi, "بعد الشراء"], [/\bwithin one hour\b|\bwithin 1 hour\b/gi, "خلال ساعة واحدة"], [/\bif you face any issue\b/gi, "إذا واجهت أي مشكلة"], [/\breport it to us\b/gi, "أبلغنا بها"], [/\bno replacement\b/gi, "لا يوجد استبدال"], [/\bno reissue\b/gi, "لا يمكن إعادة الإصدار"], [/\bimportant note\b/gi, "ملاحظة مهمة"], [/\bsubscription\b/gi, "اشتراك"], [/\bplan\b/gi, "باقة"], [/\bthis service provides\b/gi, "هذه الخدمة توفر"], [/\bservice\b/gi, "الخدمة"], [/\bproduct\b/gi, "المنتج"], [/\bcode\b/gi, "كود"], [/\baccount\b/gi, "حساب"], [/\baccounts\b/gi, "حسابات"], [/\bemail\b/gi, "بريد إلكتروني"], [/\bpassword\b/gi, "كلمة المرور"], [/\binstant\b|\bfast\b/gi, "فوري"], [/\bdelivery\b/gi, "التسليم"], [/\bavailable\b/gi, "متوفر"], [/\bin stock\b/gi, "متوفر في المخزون"], [/\bguarantee\b|\brefill\b/gi, "ضمان وتعويض"], [/\bno refill\b/gi, "بدون تعويض"], [/\bvalid\b/gi, "صالح"], [/\bdays?\b/gi, "أيام"], [/\bmonths?\b/gi, "أشهر"], [/\bGemini\b/gi, "جيمناي"], [/\bChatGPT\b/gi, "شات جي بي تي"], [/\bGoogle\b/gi, "جوجل"], [/\bYouTube\b/gi, "يوتيوب"], [/\bTelegram\b/gi, "تيليجرام"], [/\bWhatsApp\b/gi, "واتساب"]];
    let text = String(value ?? "").replace(/\r/g, "").trim();
    for (const [pattern, replacement] of translations) text = text.replace(pattern, replacement);
    const cleaned = text.split("\n").map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n").slice(0, 700);
    // لا نعرض النص الأصلي إذا بقي وصف إنجليزي بعد الترجمة؛ الأفضل وصف عربي مختصر
    // من تسريب وصف المزوّد الإنجليزي للمستخدم العربي.
    return cleaned && !/[A-Za-z]{3,}/.test(cleaned) ? cleaned : "لا توجد تفاصيل عربية متاحة لهذه الخدمة حاليًا.";
}
async function translateProviderDescription(value) {
    const source = String(value ?? "").replace(/\r/g, "").trim();
    if (!source) return "";
    const local = translateServiceDescription(source);
    // الأوصاف العربية أو الصياغات الخاصة التي نملك لها ترجمة دقيقة لا تحتاج طلبًا خارجيًا.
    if (!/[A-Za-z]{3}/.test(source) || /Gemini\s*AI\s*Pro|genuine.*Gmail|FULL\s*FAMILY|5TB\s*cloud/i.test(source)) return local;
    // الترجمة الخارجية معطلة عمدًا: لا نجلب وصفًا إنجليزيًا أو نعرضه عند فشل
    // خدمة الترجمة. translateServiceDescription يعيد بديلًا عربيًا آمنًا.
    return local;
}
function hasArabicTranslation(value) {
    const text = String(value ?? "").trim();
    if (!text) return false;
    const arabicLetters = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
    const latinWords = (text.match(/[A-Za-z]{3,}/g) ?? []).length;
    return arabicLetters >= 8 && arabicLetters >= latinWords;
}
function gamePackageIsMembership(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    return /membership|member|weekly|monthly|pass|عضوية|عضويه|أسبوع|اسبوع|شهري|شهرية|royal pass/.test(text);
}
function gamePackageIsPin(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    return /\bpin\b|كود|بطاقة/.test(text);
}
function gameDisplayName(service) {
    const text = `${service.gameKey ?? ""} ${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    const membership = gamePackageIsMembership(service);
    const pin = gamePackageIsPin(service);
    const weekly = /weekly|أسبوع|اسبوع/.test(text);
    const monthly = /monthly|شهري|شهرية/.test(text);
    const membershipLabel = (game) => `عضوية ${game}${weekly ? " الأسبوعية" : monthly ? " الشهرية" : ""}`;
    if (/pubg|ببجي/.test(text)) return membership ? membershipLabel("ببجي موبايل") : "شدات ببجي موبايل";
    if (/free\s*fire|freefire|فري\s*فاير/.test(text)) return pin ? "بطاقة فري فاير" : membership ? membershipLabel("فري فاير") : "شحن فري فاير";
    const labels = { pubg_mobile: "شدات ببجي موبايل", pubg_newstate: "شدات ببجي نيو ستيت", free_fire: "شحن فري فاير", free_fire_pin: "بطاقة فري فاير", clash_of_clans: "شحن كلاش أوف كلانس", mobile_legends: "شحن موبايل ليجندز", brawl_stars: "شحن براول ستارز", lords_mobile: "شحن لوردز موبايل", honor_of_kings: "شحن أونر أوف كينغز", blood_strike: "شحن بلود ستريك", age_of_legends: "شحن عصر الأساطير", genshin: "شحن جينشن", fortnite: "شحن فورتنايت", roblox: "شحن روبلوكس", call_of_duty_mobile: "شحن كول أوف ديوتي موبايل", efootball: "شحن إي فوتبول", fc_mobile: "شحن إف سي موبايل", honkai: "شحن هونكاي ستار ريل", wild_rift: "شحن وايلد ريفت", minecraft: "شحن ماينكرافت", arena_breakout: "شحن أرينا بريك أوت", delta_force: "شحن دلتا فورس", league_of_legends: "شحن ليج أوف ليجندز", valorant: "شحن فالورانت", pokemon_go: "شحن بوكيمون جو", marvel_rivals: "شحن مارفل رايفلز" };
    if (labels[service.gameKey]) return labels[service.gameKey];
    return compactServiceName(String(service.name ?? "خدمة ألعاب"))
        .replace(/\[[^\]]*\]/g, "")
        .replace(/[-–—]\s*\d[\d,]*\s*(?:شدة|جوهرة|جواهر|كونز|coins?|diamonds?|points?|نجمة|نجوم)/gi, "")
        .replace(/\b(?:مباشر|direct|direct top.?up)\b/gi, "")
        .replace(/\s+/g, " ").trim() || "باقة ألعاب";
}
function gamePackageMinimum(service) {
    const text = `${service.gameKey ?? ""} ${service.name ?? ""} ${service.description ?? ""}`.toLowerCase();
    return /pubg|ببجي/.test(text) ? 60 : 10;
}
function gamePackageEligible(service) {
    // العضويات تُعرض باسمها ووصفها، ولا تُعامل ككمية رقمية.
    if (gamePackageIsMembership(service)) return true;
    return gamePackageQuantity(service) >= gamePackageMinimum(service);
}
function gamePackageQuantity(service) {
    const direct = Number(service.quantity);
    if (Number.isFinite(direct) && direct > 1 && direct !== 1000) return Math.floor(direct);
    const text = String(service.name ?? "");
    const match = text.match(/\[\s*(\d[\d,]*)\s*\]|(?:-|\b)\s*(\d[\d,]*)\s*(?:شدة|جوهرة|جواهر|كونز|coins?|diamonds?|gems?|uc|points?|نجمة|نجوم)\b/i);
    if (match) return Number((match[1] ?? match[2]).replace(/,/g, ""));
    // بعض المزوّدين يكتبون الباقة كاسم لعبة + رقم فقط، مثل PUBG 60 أو MLBB 86.
    const bareAmount = text.match(/(?:pubg|ببجي|free\s*fire|freefire|mlbb|mobile\s*legends?|clash|brawl|lords|genshin|fortnite|roblox|robux|روبلوكس|فورتنايت|جينشن)[^\d]{0,18}(\d[\d,]*)/i);
    if (bareAmount) return Number(bareAmount[1].replace(/,/g, ""));
    return Math.max(1, Number.isFinite(direct) ? Math.floor(direct) : 1);
}
function cardAmount(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""}`;
    const matches = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:ريال|ر\.?س|sar|s\.?r|ريال سعودي)/gi)];
    if (matches.length) return Number(matches.at(-1)[1].replace(",", "."));
    const genericAmounts = [...text.matchAll(/(?:بـ|بقيمة|قيمة|رصيد|amount|value)?\s*(\d+(?:[.,]\d+)?)\s*(?:ريال|ر\.س|sar|sr|usd|دولار)?/gi)]
        .map(match => Number(match[1].replace(",", ".")))
        .filter(value => Number.isFinite(value) && value > 0 && value < 10000);
    if (genericAmounts.length) return genericAmounts.at(-1);
    const quantity = Number(service.quantity);
    return Number.isFinite(quantity) && quantity > 0 && quantity < 10000 ? quantity : Number.POSITIVE_INFINITY;
}
function cardRegionLabel(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    if (/(?:\bus\b|\busa\b|\busd\b|united states|أمريكا|امريكا|أمريكي|امريكي|الولايات المتحدة)/.test(text)) return "أمريكية";
    if (/(?:\bsa\b|\bksa\b|\bsar\b|السعودية|سعودي|سعودية|ريال سعودي|ر\.س)/.test(text)) return "سعودية";
    if (/(?:\buae\b|\baed\b|الإمارات|امارات|إماراتي|اماراتي)/.test(text)) return "إماراتية";
    if (/(?:\buk\b|\bgbp\b|بريطانيا|بريطاني|المملكة المتحدة)/.test(text)) return "بريطانية";
    if (/(?:\bglobal\b|\bworldwide\b|عالمي|عالمية|كل الدول)/.test(text)) return "عالمية";
    return "غير محددة";
}
function cardDisplayName(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""}`.toLowerCase();
    if (/stc|سوا/.test(text)) return "بطاقة سوا السعودية";
    if (/mobily|موبايلي/.test(text)) return "بطاقة موبايلي السعودية";
    if (/zain|زين/.test(text)) return "بطاقة زين السعودية";
    if (/yaqoot|ياقوت/.test(text)) return "بطاقة ياقوت السعودية";
    if (/jawwy|جوي|جوّي/.test(text)) return "بطاقة جوّي السعودية";
    if (/google\s*play|جوجل\s*بلاي/.test(text)) return "بطاقة جوجل بلاي";
    if (/apple|itunes|ايتونز/.test(text)) return "بطاقة آيتونز";
    if (/playstation|psn|بلايستيشن/.test(text)) return "بطاقة بلايستيشن";
    if (/razer\s*gold|ريزر/.test(text)) return "بطاقة ريزر جولد";
    if (/steam|ستيم/.test(text)) return "بطاقة ستيم";
    if (/roblox|روبلوكس/.test(text)) return "بطاقة روبلوكس";
    if (/xbox|اكس\s*بوكس|إكس\s*بوكس/.test(text)) return "بطاقة إكس بوكس";
    if (/amazon|امازون|أمازون/.test(text)) return "بطاقة أمازون";
    if (/noon|نون/.test(text)) return "بطاقة نون";
    if (/huawei|هواوي/.test(text)) return "بطاقة هواوي";
    if (/shein|شي\s*ان/.test(text)) return "بطاقة شي إن";
    if (/aywa|ايوا|أيو?ا/.test(text)) return "بطاقة أيوا";
    if (/tango\s*live|تانجو/.test(text)) return "بطاقة تانجو لايف";
    if (/top\s*top|توب\s*توب/.test(text)) return "بطاقة توب توب";
    if (/netflix|نتفلكس/.test(text)) return "بطاقة نتفلكس";
    return "بطاقة إلكترونية";
}
const cardCategoryOrder = [
    "بطاقة آيتونز", "بطاقة إكس بوكس", "بطاقة إلكترونية", "بطاقة أمازون", "بطاقة أيوا", "بطاقة بلايستيشن", "بطاقة تانجو لايف", "بطاقة توب توب", "بطاقة جوجل بلاي", "بطاقة ريزر جولد", "بطاقة زين السعودية", "بطاقة ستيم", "بطاقة سوا السعودية", "بطاقة شي إن", "بطاقة موبايلي السعودية", "بطاقة نتفلكس", "بطاقة نون", "بطاقة هواوي", "بطاقة ياقوت السعودية", "بطاقة جوّي السعودية", "بطاقة روبلوكس"
];
function cardCategoryServices(label) {
    return store.services.filter(service => service.active && isDigitalCatalogService(service) && serviceBelongsToPlatform(service, "cards") && cardDisplayName(service) === label);
}
function cardCategoriesKeyboard(userId) {
    const available = new Set(store.services.filter(service => service.active && isDigitalCatalogService(service) && serviceBelongsToPlatform(service, "cards")).map(cardDisplayName));
    const labels = cardCategoryOrder.filter(label => available.has(label));
    if (!labels.length) return { text: "🎟︙البطاقات الإلكترونية\n\n⚠️ لا توجد بطاقات متزامنة حاليًا. ستظهر تلقائيًا بعد تشغيل مزامنة Megatec.", keyboard: { inline_keyboard: [[{ text: "🔙 رجوع للألعاب والبطاقات", callback_data: "digital_services" }]] } };
    return {
        text: "✅ الخدمات المتوفرة في قسم - البطاقات الإلكترونية 💳\n💡 اضغط على نوع البطاقة لعرض الفئات والباقات وإرسال بيانات الطلب.\n⚠️ الأسعار المعروضة حسب عملة حسابك.",
        keyboard: { inline_keyboard: [...labels.map((label, index) => [{ text: `💳 بطاقات ${label.replace(/^بطاقة\s*/, "")}`, callback_data: `card_category_${cardCategoryOrder.indexOf(label)}` }]), [{ text: "🔙 رجوع للألعاب والبطاقات", callback_data: "digital_services" }]] },
    };
}
function cardPackagesKeyboard(label, userId) {
    const user = getUser(userId);
    // حافظ على ترتيب MegaTec الأصلي؛ لا تُرتب الباقات حسب القيمة.
    const services = cardCategoryServices(label);
    const rows = services.map(service => [{ text: serviceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
    return { text: `✅ ${label}\n\n💡 اختر الخدمة أو القيمة المطلوبة لإرسال بيانات الطلب.\n⚠️ السعر حسب عملة حسابك.`, keyboard: { inline_keyboard: [[{ text: `💳 اسم الخدمة [ القيمة ]   💰 السعر`, callback_data: "service_header" }], ...rows, [{ text: "🔙 رجوع للبطاقات الإلكترونية", callback_data: "cards" }]] } };
}
function cardDenominationLabel(service, amount) {
    if (!Number.isFinite(amount)) return "";
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    const region = cardRegionLabel(service);
    const unit = /(?:\busd\b|\b美元\b|دولار|\$)/.test(text) || region === "أمريكية" ? "دولار أمريكي" : /(?:\bsar\b|\bksa\b|ريال سعودي|ر\.س|السعودية|سعودي|سعودية)/.test(text) || region === "سعودية" ? "ريال سعودي" : /(?:\baed\b|\buae\b|درهم|الإمارات|امارات)/.test(text) || region === "إماراتية" ? "درهم إماراتي" : "قيمة";
    const regionText = region !== "غير محددة" ? ` (${region})` : "";
    return `[ ${amount.toLocaleString("ar-SA")} ${unit}${regionText} ]`;
}
function serviceButtonLabel(service, user) {
    const price = `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user))}${user.currency?.symbol ?? "﷼ج"}`;
    const classified = classifyProviderService({ platform: service.platform, category: service.category, type: service.serviceType, name: service.name, service: service.description });
    if (classified === "games") {
        const quantity = gamePackageQuantity(service);
        const name = gameDisplayName(service).slice(0, 52);
        return gamePackageIsMembership(service) ? `🎮 ${name}   💰 ${price}` : `🎮 ${name} [ ${quantity} ]   💰 ${price}`;
    }
    if (classified === "cards") {
        const amount = cardAmount(service);
        const amountText = cardDenominationLabel(service, amount);
        const cardPrice = price;
        return `💳 ${cardDisplayName(service)}${amountText}   💰 ${cardPrice}`;
    }
    const kind = serviceKindLabel(service);
    const prefix = `🔹 ${kind} | `;
    const stock = Number(service.stock);
    const stockText = isAiActivationService(service) && (service.inventoryFulfillment || (Number.isFinite(stock) && stock > 0)) ? ` [${Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0}]` : "";
    const mode = serviceBillingMode(service);
    const unitSuffix = mode === "fixed" ? "/باقة" : mode === "per_unit" ? "/وحدة" : "/1K";
    const suffix = ` ◁ ${price}${unitSuffix}${stockText}`;
    const available = Math.max(8, 64 - prefix.length - suffix.length);
    const displayName = service.name;
    const name = compactServiceName(displayName).slice(0, available);
    return `${prefix}${name}${suffix}`;
}
function aiActivationServiceButtonLabel(service, user) {
    const provider = service.providerId ? store.providers.find(item => String(item.id) === String(service.providerId)) : undefined;
    const sourceName = compactServiceName(String(provider?.name ?? (service.inventoryFulfillment ? "مخزون" : "يدوي"))).slice(0, 6);
    const source = `${sourceName}${provider?.id ? `#${provider.id}` : ""}`.slice(0, 10);
    const price = `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user))}${user.currency?.symbol ?? "﷼ج"}`;
    const stock = Number(service.stock);
    const stockText = service.inventoryFulfillment || (service.stockKnown !== false && Number.isFinite(stock) && stock > 0)
        ? ` [${Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0}]`
        : "";
    const prefix = "🧠 ";
    const suffix = ` · ${source} ◁ ${price}${stockText}`;
    const nameLength = Math.max(4, 64 - prefix.length - suffix.length);
    return `${prefix}${compactServiceName(service.name).slice(0, nameLength)}${suffix}`;
}
function subscriptionProgramKey(service) {
    const text = `${service.name} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    if (/gemini|جيمناي/.test(text))
        return "gemini";
    if (/chat\s*gpt|chatgpt|شات\s*جي\s*بي\s*تي/.test(text))
        return "chatgpt";
    if (/canva|كانفا/.test(text))
        return "canva";
    if (/bein\s*(?:sports|سبورت)|بين\s*سبورت|بي\s*إن/.test(text)) return "bein_sports";
    if (/netflix|نتفلكس/.test(text)) return "netflix";
    if (/شاهد|shahid/.test(text)) return "shahid";
    if (/crunchy|كرنشي/.test(text)) return "crunchyroll";
    if (/iptv|نوفا/.test(text)) return "iptv";
    if (/space\s*toon|سبيس تون/.test(text)) return "spacetoon";
    if (/watch.?it|واتش ات/.test(text)) return "watchit";
    if (/noor\s*play|نور بلاي/.test(text)) return "noorplay";
    if (/microsoft|ويندوز|مايكروسوفت/.test(text)) return "microsoft";
    if (/kaspersky|كاسبر/.test(text)) return "kaspersky";
    return "other";
}
function subscriptionProgramLabel(key) {
    return { bein_sports: "🏟 beIN Sports", gemini: "✨ Gemini", chatgpt: "🤖 ChatGPT", canva: "🎨 Canva", netflix: "🎬 Netflix", shahid: "📺 شاهد", crunchyroll: "🍥 Crunchyroll", iptv: "📡 IPTV ونوفا", spacetoon: "📺 سبيس تون", watchit: "🎞 واتش ات", noorplay: "🎭 نور بلاي", microsoft: "🪟 Microsoft Windows", kaspersky: "🛡 Kaspersky", other: "📦 برامج أخرى" }[key] ?? "📦 برامج أخرى";
}
function subscriptionServicesKeyboard(userId) {
    // اعرض أسماء برامج الاشتراكات أولًا، ثم باقات البرنامج وأسعارها.
    const services = store.services.filter(service => service.active && isDigitalCatalogService(service) && isSubscriptionService(service) && !isAiActivationService(service));
    const order = ["bein_sports", "gemini", "chatgpt", "canva", "netflix", "shahid", "crunchyroll", "iptv", "spacetoon", "watchit", "noorplay", "microsoft", "kaspersky", "other"];
    const rows = [];
    for (const key of order) {
        const grouped = services.filter(service => subscriptionProgramKey(service) === key);
        if (!grouped.length)
            continue;
        rows.push([{ text: `📦 ${subscriptionProgramLabel(key)} (${grouped.length})`, callback_data: `subscription_group_${key}` }]);
    }
    return { inline_keyboard: [...rows, [{ text: "🔙 رجوع للأقسام الرقمية", callback_data: "digital_subscriptions" }]] };
}
function aiActivationKeyboard(userId) {
    const user = getUser(userId);
    const services = store.services.filter(service => service.active && isSubscriptionService(service) && isAiActivationService(service) && (!service.inventoryFulfillment || (Array.isArray(service.stockItems) && service.stockItems.length > 0)));
    const rows = services.map(service => [{ text: aiActivationServiceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
    return { text: "🧠︙تفعيل الذكاء الاصطناعي\n\nاختر الخدمة أو الباقة المطلوبة 👇", keyboard: { inline_keyboard: [...rows, ...(rows.length ? [] : [[{ text: "⚠️ لا توجد خدمات متاحة حاليًا", callback_data: "service_header" }]]), [{ text: "🔙 رجوع لأقسام الاشتراكات", callback_data: "digital_subscriptions" }]] } };
}
function subscriptionGroupKeyboard(key, userId) {
    const user = getUser(userId);
    const services = store.services.filter(service => service.active && isDigitalCatalogService(service) && isSubscriptionService(service) && subscriptionProgramKey(service) === key);
    const rows = services.map(service => [{ text: serviceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
    return { text: `✅ ${subscriptionProgramLabel(key)}\n\nاختر الفئة أو الباقة لعرض السعر 👇`, keyboard: { inline_keyboard: [[{ text: `📦 ${subscriptionProgramLabel(key)} [ الفئة | المدة | السعر ]`, callback_data: "service_header" }], ...rows, [{ text: "🔙 رجوع للاشتراكات", callback_data: "digital_subscriptions" }]] } };
}
function allSubscriptionsKeyboard(userId) {
    const hasAi = store.services.some(service => service.active && isSubscriptionService(service) && isAiActivationService(service));
    const hasPrograms = store.services.some(service => service.active && isDigitalCatalogService(service) && isSubscriptionService(service) && !isAiActivationService(service));
    return { text: "🤖︙الاشتراكات المدفوعة\n\nاختر القسم المطلوب 👇", keyboard: { inline_keyboard: [[{ text: `🧠 تفعيل الذكاء الاصطناعي`, callback_data: "subscription_ai_activation" }], [{ text: `🤖 اشتراكات البرامج`, callback_data: "subscription_software" }], [{ text: "🔙 رجوع", callback_data: "user_main_menu" }]] } };
}
const digitalSubscriptionKeyboard = { inline_keyboard: [[{ text: "📦 جميع الاشتراكات والخدمات", callback_data: "digital_subscriptions" }], [{ text: "🔙 رجوع", callback_data: "user_main_menu" }]] };
function digitalServiceCategory(service) {
    const text = `${service.platform ?? ""} ${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    if (/chatgpt|chat\s*gpt|gemini|جيمناي|canva|كانفا|برنامج|microsoft|مايكروسوفت|windows|ويندوز|kaspersky|كاسبر|copilot|كوبايلوت/.test(text))
        return "apps";
    if (/دردشة|chat|discord|ديسكورد|imo|imo live|yoho|litmatch|ليت ماتش|tango|تانجو|bigo|بيجو|yalla|يلا|hago|هاجو|غرفة صوتية|مكالمات/.test(text))
        return "chat";
    if (/بث|stream|streaming|netflix|نتفلكس|شاهد|shahid|osn|bein|sports|space toon|spacetoon|سبيس تون|disney|hbo|starz|iptv|انمي|anime|افلام|مسلسلات/.test(text))
        return "streaming";
    return "other";
}
function isAiActivationService(service) {
    const provider = service.providerId ? store.providers.find(item => String(item.id) === String(service.providerId)) : undefined;
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    return provider?.scope === "ai_activation" || /تفعيل\s*(?:الذكاء|ai)|ai[_\s-]*activation|activation\s*(?:chatgpt|gemini|canva|copilot)|ذكاء\s*اصطناعي/.test(text);
}
function providerScopeAllows(service, scope) {
    const provider = service.providerId ? store.providers.find(item => String(item.id) === String(service.providerId)) : undefined;
    if (provider?.scope?.startsWith?.("platform_")) return provider.scope.slice("platform_".length) === String(service.platform ?? "other").toLowerCase();
    return !provider || !provider.scope || provider.scope === "all" || provider.scope === scope;
}
function isSocialRashqService(service) {
    const platform = String(service.platform ?? "").toLowerCase();
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""}`.toLowerCase();
    return ["instagram", "facebook", "tiktok", "youtube", "twitter", "telegram", "threads", "whatsapp", "snapchat", "kick", "other"].includes(platform)
        || /متابع|مشاهد|إعجاب|اعجاب|لايك|تعليق|تفاعل|مشاركة|رشق|followers?|views?|likes?|comments?|engagement/.test(text);
}
function isDigitalCatalogService(service) {
    if (isSocialRashqService(service) && !isSubscriptionService(service)) return false;
    return providerScopeAllows(service, "digital") || providerScopeAllows(service, "ai_activation") || ["games", "cards", "subscriptions"].includes(String(service.platform ?? "").toLowerCase());
}
function isGameService(service) {
    return classifyProviderService({ platform: service?.platform, category: service?.category, type: service?.serviceType, name: service?.name, service: service?.description }) === "games";
}
function isCardService(service) {
    return classifyProviderService({ platform: service?.platform, category: service?.category, type: service?.serviceType, name: service?.name, service: service?.description }) === "cards";
}
function isSubscriptionService(service) {
    return isSubscriptionCatalogService(service);
}
function isTelegramPackageService(service) {
    const platform = classifyProviderService({ platform: service?.platform, category: service?.category, type: service?.serviceType, name: service?.name, service: service?.description });
    if (["telegram_stars", "telegram_premium_3m", "telegram_premium_6m"].includes(platform)) return true;
    const text = `${service?.platform ?? ""} ${service?.category ?? ""} ${service?.serviceType ?? ""} ${service?.name ?? ""} ${service?.description ?? ""}`.toLowerCase();
    return /telegram|تيليجرام|تلجرام|تليجرام/.test(text) && /premium|مميز|بريميوم/.test(text) && /(?:\d+\s*(?:months?|month|mo|m|شهر|شهور|اشهر|أشهر)|subscription|اشتراك|تفعيل|باقة)/.test(text);
}
function subscriptionConfirmationMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const instructions = hasProviderUsageInstructions(service) ? `\n\n📖︙تعليمات الاستخدام:\n${escapeHtml(serviceUsageInstructions(service))}` : "";
    return `✅︙تم اختيار الباقة بنجاح\n\n🤖︙البرنامج: ${escapeHtml(service.name)}\n💰︙السعر: ${price}${user.currency?.symbol ?? "﷼ج"}${providerDescriptionBlock(service)}${instructions}\n\nاضغط «تأكيد وإرسال الطلب» لإرسال الطلب إلى المزود.`;
}
function aiQuantityMessage(service, user) {
    const unitPrice = formatServicePrice(displayAmount(serviceUnitPriceInBase(service, 1), user));
    const stock = Number(service.stock);
    const stockText = Number.isFinite(stock) && stock > 0 ? `\n📦︙المخزون المتوفر: ${stock} كود` : "";
    return `🧠︙${escapeHtml(service.name)}\n\n${providerDescriptionBlock(service)}\n\n💰︙سعر الكود: ${unitPrice}${user.currency?.symbol ?? "﷼ج"}${stockText}\n\n✍️ أرسل الكمية المطلوبة يدويًا، مثل: 1 أو 30`;
}
function manualActivationDetailsMessage(service, user) {
    const unitPrice = formatServicePrice(displayAmount(servicePriceInBase(service), user));
    const stock = Array.isArray(service.stockItems) ? service.stockItems.length : Math.max(0, Number(service.stock) || 0);
    const description = String(service.description ?? "").trim();
    return `🧠︙${escapeHtml(service.name)}\n\n💰︙السعر لكل تفعيل: ${unitPrice}${user.currency?.symbol ?? "﷼ج"}\n📦︙المتوفر: ${stock}\n\n📝︙الوصف:\n${escapeHtml(description || "لا يوجد وصف")}`;
}
function manualActivationDetailsKeyboard(service) {
    return { inline_keyboard: [[{ text: "🛒 تأكيد الشراء", callback_data: `manual_ai_buy_${service.id}` }], [{ text: "🔙 رجوع", callback_data: "subscription_ai_activation" }]] };
}
function isGoogleAccountService(serviceOrName) {
    const value = typeof serviceOrName === "string" ? serviceOrName : `${serviceOrName?.name ?? ""} ${serviceOrName?.description ?? ""}`;
    return /google|gmail|جوجل|جيميل|جي\s*ميل/i.test(value);
}
function manualInventoryInputPrompt(serviceOrName) {
    return isGoogleAccountService(serviceOrName)
        ? "📧 أرسل بيانات حسابات Google/Gmail بهذا التنسيق، حساب واحد في كل سطر:\n\nemail@gmail.com | كلمة المرور\n\nأرسل سطرًا واحدًا لإضافة حساب واحد، أو عدة أسطر لإضافة كمية."
        : "📦 أرسل بيانات التفعيلات (رابط أو إيميل أو كود). ضع عنصرًا واحدًا في كل سطر؛ سطر واحد يضيف تفعيلًا واحدًا وعدة أسطر تضيف الكمية نفسها.";
}
function parseManualInventoryItems(serviceOrName, value) {
    const lines = String(value ?? "").split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    if (!lines.length || lines.length > 100) return null;
    if (!isGoogleAccountService(serviceOrName))
        return lines.every(item => item.length >= 2 && item.length <= 1000) ? lines : null;
    const accounts = lines.map(line => {
        const separator = line.indexOf("|");
        if (separator < 1) return null;
        const email = line.slice(0, separator).trim();
        const password = line.slice(separator + 1).trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || password.length < 1 || password.length > 500) return null;
        return { email, password };
    });
    return accounts.every(Boolean) ? accounts : null;
}
function manualInventoryDeliveryBlock(item, index) {
    if (item && typeof item === "object" && item.email)
        return `${index + 1}. 📧 الإيميل: <code>${escapeHtml(item.email)}</code>\n🔑 كلمة المرور: <code>${escapeHtml(item.password)}</code>`;
    return `${index + 1}. <code>${escapeHtml(String(item ?? ""))}</code>`;
}
function maskedInventoryItemLabel(item, index) {
    if (item && typeof item === "object" && item.email) {
        const [local, domain] = String(item.email).split("@");
        return `حساب #${index + 1} — ${local.slice(0, 1)}•••@${domain}`;
    }
    return `تفعيل #${index + 1} — بيانات مخفية`;
}
function manualInventoryAdminKeyboard(service, page = 0) {
    const items = Array.isArray(service.stockItems) ? service.stockItems : [];
    const pageSize = 10;
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const start = safePage * pageSize;
    const visible = items.slice(start, start + pageSize);
    const rows = visible.map((item, offset) => {
        const index = start + offset;
        return [{ text: `🗑 ${maskedInventoryItemLabel(item, index)}`, callback_data: `manual_ai_stock_select_${service.id}_${index}_${safePage}` }];
    });
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `manual_ai_stock_page_${service.id}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `التالي ${safePage + 2}/${totalPages}`, callback_data: `manual_ai_stock_page_${service.id}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "📦 إضافة تفعيلات للمخزون", callback_data: `manual_ai_stock_add_${service.id}` }], [{ text: "🔙 تفاصيل الخدمة", callback_data: `service_info_${service.id}` }]] };
}
function manualAiServicesDeleteKeyboard(page = 0) {
    const services = store.services.filter(service => service.manualActivation === true && isAiActivationService(service));
    const pageSize = 10;
    const totalPages = Math.max(1, Math.ceil(services.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const start = safePage * pageSize;
    const visible = services.slice(start, start + pageSize);
    const rows = visible.map(service => {
        const stock = service.inventoryFulfillment && Array.isArray(service.stockItems) ? ` — مخزون ${service.stockItems.length}` : "";
        return [{ text: `🗑 ${String(service.name ?? `خدمة ${service.id}`).slice(0, 42)} #${service.id}${stock}`, callback_data: `manual_ai_service_delete_select_${service.id}_${safePage}` }];
    });
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `manual_ai_services_delete_page_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `التالي ${safePage + 2}/${totalPages}`, callback_data: `manual_ai_services_delete_page_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] };
}
function subscriptionOrderMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    return `🚀︙الفرع : خدمات البرامج الرقمية⬇️\n🤖︙اسم الخدمة : ${escapeHtml(service.name)}\n♻️︙الحالة : متوفر حاليًا ✅\n💰︙السعر : ${price}${user.currency?.symbol ?? "﷼ج"}\n┓━━━━━━━━━━━━━━━━━ـ\n${serviceInstructions(service)}\n\n🚹︙يرجى إرسال البيانات المطلوبة للخدمة ⬇️\n${serviceInputPrompt(service)}`;
}
function telegramPackageOrderMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const symbol = user.currency?.symbol ?? "﷼ج";
    return `🚀︙الفرع : خدمات تيليجرام⬇️\n⭐︙الباقة : ${escapeHtml(service.name)}\n♻️︙الحالة : متوفر حاليًا ✅\n${servicePriceUnitLabel(service)} : ${price}${symbol}\n┓━━━━━━━━━━━━━━━━━ـ\n${serviceInstructions(service)}\n\n🚹︙أرسل بيانات الطلب المطلوبة ⬇️\n${serviceInputPrompt(service)}`;
}
function providerOrderMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const symbol = user.currency?.symbol ?? "﷼ج";
    return `🚀︙إنشاء طلب جديد\n\n♻️︙اسم الخدمة: ${escapeHtml(service.name)}\n${servicePriceUnitLabel(service)}: ${price}${symbol}\n📊︙الحد الأدنى: ${service.min ?? 1}\n📉︙الحد الأقصى: ${service.max || "غير محدد"}\n\n📝 ${escapeHtml(service.name)}\n\n⚠️ البيانات المطلوبة لهذه الخدمة:\n${serviceInputPrompt(service)}\n\nسيحسب البوت المبلغ حسب وحدة التسعير التي جلبها من المزود.`;
}
function digitalCategoryKeyboard(category, userId) {
    const user = getUser(userId);
    const services = store.services.filter(service => service.active && isDigitalCatalogService(service) && isSubscriptionService(service) && !isAiActivationService(service) && (category === "apps" || digitalServiceCategory(service) === category));
    const labels = { apps: "🤖 اشتراكات البرامج", chat: "💬 خدمات الدردشة", streaming: "📺 خدمات البث الرقمي", other: "📦 خدمات رقمية أخرى" };
    if (!services.length)
        return { text: `${labels[category]}\n\n⚠️ لا توجد خدمات اشتراك مفعّلة حاليًا. إذا تمت مزامنة خدمات جديدة، فعّلها من لوحة الإدارة لتظهر هنا.`, keyboard: { inline_keyboard: [[{ text: "🔙 رجوع للأقسام", callback_data: "digital_subscriptions" }]] } };
    if (category === "apps")
        return { text: "✅ الخدمات المتوفرة في قسم اشتراكات البرامج 🤖\n\nاختر اسم البرنامج لعرض فئاته وباقاته:", keyboard: subscriptionServicesKeyboard(userId) };
    const rows = services.map(service => [{ text: serviceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
    return { text: `${labels[category]}\n\nاختر الخدمة المطلوبة 👇`, keyboard: { inline_keyboard: [...rows, [{ text: "🔙 رجوع للأقسام", callback_data: "digital_subscriptions" }]] } };
}
function userServicesKeyboard(platformKey, page = 0, userId) {
    const user = userId ? getUser(userId) : getUser(OWNER_ID);
    // لا نعيد ترتيب الخدمات حسب النوع أو الاسم؛ ترتيب المصفوفة هو ترتيب
    // الخدمات كما وصلت من المزوّد أثناء المزامنة.
    const services = store.services.filter(service => service.active && serviceBelongsToPlatform(service, platformKey));
    const pageSize = 20;
    const totalPages = Math.max(1, Math.ceil(services.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    if (platformKey === "cards") services.sort((a, b) => cardDisplayName(a).localeCompare(cardDisplayName(b), "ar") || cardAmount(a) - cardAmount(b));
    const visible = services.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const modes = new Set(services.map(serviceBillingMode));
    const priceHeader = modes.size === 1 && modes.has("fixed") ? "📦 اسم الباقة   💰 السعر الكامل" : modes.size === 1 && modes.has("per_unit") ? "🧠 اسم الخدمة   💰 السعر لكل وحدة" : modes.size === 1 ? "🎬 نوع الخدمة | الاسم ◁ السعر لكل 1000 💰" : "🎬 نوع الخدمة | الاسم ◁ السعر حسب وحدة المزود 💰";
    const header = platformKey === "games" ? "🎮 اسم الباقة [ العدد ]   💰 السعر" : platformKey === "cards" ? "💳 اسم البطاقة [ القيمة ]   💰 السعر" : priceHeader;
    const rows = [[{ text: header, callback_data: "service_header" }], ...visible.map(service => [{ text: serviceButtonLabel(service, user), callback_data: `user_service_${service.id}` }])];
    const navigation = [];
    if (safePage > 0)
        navigation.push({ text: "⬅️ السابق", callback_data: `platform_page_${platformKey}_${safePage - 1}` });
    if (safePage < totalPages - 1)
        navigation.push({ text: `صفحة ${safePage + 1}/${totalPages}`, callback_data: `platform_page_${platformKey}_${safePage + 1}` });
    const rashqPlatforms = new Set(["telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "whatsapp", "snapchat", "kick", "other"]);
    const backButton = rashqPlatforms.has(platformKey) ? { text: "🔙 رجوع لقسم الرشق", callback_data: "new_order" } : { text: "🔙 رجوع للألعاب والبطاقات", callback_data: "digital_services" };
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [backButton]] };
}
function adminManagementKeyboard() {
    const rows = store.adminIds.map(id => [{ text: `🛡️ مشرف: ${id}`, callback_data: `admin_remove_${id}` }]);
    return { inline_keyboard: [[{ text: "➕ إضافة مشرف", callback_data: "admin_add_start" }], ...rows, [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] };
}
function resellerApiClientById(id) { return store.resellerApiClients.find(client => Number(client.id) === Number(id)); }
function resellerApiAdminKeyboard(page = 0) {
    const clients = [...store.resellerApiClients].sort((a, b) => Number(a.id) - Number(b.id));
    const pageSize = 20;
    const totalPages = Math.max(1, Math.ceil(clients.length / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, Math.floor(Number(page) || 0)));
    const visible = clients.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(client => [{ text: `${client.active ? "🟢" : "⛔"} #${client.id} · ${client.userId} · ${client.keyPrefix}`, callback_data: `reseller_api_client_${client.id}` }]);
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `reseller_api_page_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `صفحة ${safePage + 1}/${totalPages} ➡️`, callback_data: `reseller_api_page_${safePage + 1}` });
    return { inline_keyboard: [[{ text: "➕ إصدار مفتاح لمستخدم", callback_data: "reseller_api_add" }], ...rows, ...(navigation.length ? [navigation] : []), [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] };
}
function resellerApiClientText(client) {
    const user = store.users[String(client.userId)];
    const balanceUsd = Number(user?.balance ?? 0) / SOUTH_YER_PER_USD;
    return `🌐 موزّع API #${client.id}\n\n👤 حساب تيليجرام: ${client.userId}\n🔑 بادئة المفتاح: ${escapeHtml(client.keyPrefix)}… (المفتاح الكامل لا يُخزّن ولا يُعرض مجددًا)\n📌 الحالة: ${client.active ? "مفعّل" : "موقوف"}\n💰 الرصيد الحالي للحساب: $${formatNumber(balanceUsd, 4)}\n📈 هامش هذا الموزّع: ${formatNumber(Number(client.markupPercent ?? 0), 2)}%\n📅 أُنشئ: ${client.createdAt ?? "غير معروف"}\n🕒 آخر استخدام: ${client.lastUsedAt ?? "لم يُستخدم بعد"}\n\nالرصيد هو رصيد حساب تيليجرام نفسه؛ زِده أو اسحبه من إدارة المستخدمين المعتادة.`;
}
function resellerApiClientKeyboard(client) {
    return { inline_keyboard: [
        [{ text: "📈 تعديل هامش السعر", callback_data: `reseller_api_markup_${client.id}` }],
        [{ text: "📋 طلبات هذا الموزّع", callback_data: `reseller_api_orders_${client.id}` }, { text: "💰 إدارة رصيد الحساب", callback_data: "admin_balance_search" }],
        [{ text: client.active ? "⛔ إيقاف المفتاح" : "✅ تفعيل المفتاح", callback_data: `reseller_api_toggle_${client.id}` }, { text: "🔄 تدوير المفتاح", callback_data: `reseller_api_rotate_${client.id}` }],
        [{ text: "🔙 إدارة موزعي API", callback_data: "reseller_api_admin" }],
    ] };
}
const adminKeyboard = { inline_keyboard: [
        [{ text: "📊 إحصائيات البوت", callback_data: "admin_stats" }],
        [{ text: "🏆 إدارة مسابقة المشاركة", callback_data: "contest_admin" }],
        [{ text: "💳 إدارة حسابات الدفع", callback_data: "payment_accounts_admin" }],
        [{ text: "🧾 إضافة/تعديل/حذف طرق الدفع", callback_data: "payment_methods_admin" }],
        [{ text: "💱 إدارة العملات وأسعار الصرف", callback_data: "currency_admin" }],
        [{ text: "👤 إدارة حساب الدعم", callback_data: "support_account_admin" }],
        [{ text: "👥 إدارة المستخدمين", callback_data: "admin_users" }, { text: "📋 إدارة الطلبات", callback_data: "admin_orders" }],
        [{ text: "🛒 إعداد قناة الطلبات", callback_data: "orders_channel_admin" }],
        [{ text: "🧠 قناة التفعيلات", callback_data: "activation_channel_admin" }],
        ...(isOwner(OWNER_ID) ? [[{ text: "✉️ إرسال رسالة لقناة الطلبيات", callback_data: "orders_channel_message_start" }]] : []),
        [{ text: "👑 إدارة المشرفين", callback_data: "admin_manage" }],
        [{ text: "🌐 إدارة موزعي API", callback_data: "reseller_api_admin" }],
        [{ text: "🔗 إدارة المزوّدين", callback_data: "provider_list" }],
        [{ text: "✏️ تعديل أسماء وإيموجيات الأزرار", callback_data: "button_labels_admin" }],
        [{ text: "🎨 تغيير ألوان أزرار تيليجرام", callback_data: "button_style_admin" }],
        [{ text: "🎨 ألوان أزرار واجهة المستخدم", callback_data: "user_button_colors_admin" }],
        [{ text: "🎨 ألوان الأزرار الفرعية", callback_data: "sub_button_styles_admin" }],
        [{ text: "🧩 تشغيل/إيقاف أزرار القائمة الرئيسية", callback_data: "main_menu_sections_admin" }],
        [{ text: "📢 إدارة قنوات الاشتراك الإجباري", callback_data: "mandatory_channels" }],
        [{ text: "➕ إضافة مزود شحن الألعاب والبطاقات والخدمات", callback_data: "provider_add_megatec" }],
        [{ text: "➕ إضافة مزود شامل لكل الأقسام", callback_data: "provider_add_ai" }],
        [{ text: "🎁 إضافة مزود رشق مجاني خاص", callback_data: "provider_add_free_rashq" }],
        [{ text: "➕ إضافة خدمات الرشق", callback_data: "rashq_add" }, { text: "📋 قائمة الخدمات", callback_data: "service_list" }],
        [{ text: "🧠 إضافة تفعيل ذكاء", callback_data: "ai_activation_add" }],
        [{ text: "🗑 حذف تفعيلات الذكاء اليدوية", callback_data: "manual_ai_services_delete_list" }],
        [{ text: "🛠️ إدارة أدوات البرمجة", callback_data: "tools_admin" }],
        [{ text: "🎁 إدارة الأدوات المجانية", callback_data: "free_tools_admin" }],
        [{ text: "🗑 حذف خدمة", callback_data: "service_delete" }],
        [{ text: "🎟 إنشاء بطاقة شحن", callback_data: "admin_create_card" }],
        [{ text: "➕ زيادة المكافأة", callback_data: "reward_up" }, { text: "➖ تخفيض المكافأة", callback_data: "reward_down" }],
        [{ text: "✏️ تحديد قيمة المكافأة", callback_data: "reward_set" }],
        [{ text: "📊 قيمة المكافأة الحالية", callback_data: "reward_value" }],
        [{ text: `📈 نسبة عمولة الدعوات: ${formatNumber(store.referralPercent, 2)}%`, callback_data: "referral_percent_set" }, { text: "🗑 حذف النسبة", callback_data: "referral_percent_delete" }],
        [{ text: "🔛 تشغيل البوت", callback_data: "maintenance_on" }, { text: "⏸️ إيقاف مؤقت", callback_data: "maintenance_off" }],
        [{ text: "📢 إرسال إشعار عام", callback_data: "broadcast_start" }],
        [{ text: "📈 تحديد زيادة أسعار الرشق", callback_data: "markup_set" }, { text: "📊 نسبة الرشق الحالية", callback_data: "markup_value" }],
        [{ text: "🎮 تحديد نسبة الألعاب", callback_data: "game_markup_set" }, { text: "📊 نسبة الألعاب الحالية", callback_data: "game_markup_value" }],
        [{ text: "💳 تحديد نسبة البطاقات والاشتراكات", callback_data: "digital_markup_set" }, { text: "📊 نسبة البطاقات والاشتراكات", callback_data: "digital_markup_value" }],
        [{ text: "🧠 تحديد نسبة تفعيل الذكاء", callback_data: "ai_markup_set" }, { text: "📊 نسبة تفعيل الذكاء", callback_data: "ai_markup_value" }],
        [{ text: "🗑 حذف نسبة الرشق", callback_data: "markup_delete" }, { text: "🗑 حذف نسبة الألعاب", callback_data: "game_markup_delete" }],
        [{ text: "🗑 حذف نسبة البطاقات والاشتراكات", callback_data: "digital_markup_delete" }],
        [{ text: "🗑 حذف نسبة تفعيل الذكاء", callback_data: "ai_markup_delete" }],
        [{ text: "➕ إضافة رصيد لحساب", callback_data: "account_add" }, { text: "➖ سحب رصيد من حساب", callback_data: "account_withdraw" }],
        [{ text: "🚫 حظر حساب", callback_data: "account_ban" }, { text: "✅ فك حظر حساب", callback_data: "account_unban" }],
        [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }],
    ] };
const adminUsersKeyboard = { inline_keyboard: [
        [{ text: "🔎 بحث عن مستخدم", callback_data: "admin_user_search" }],
        [{ text: "💰 إدارة الرصيد", callback_data: "admin_balance_search" }],
        [{ text: "🧾 سجل عمليات الرصيد", callback_data: "admin_balance_log" }],
        [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }],
    ] };
function mainMenuSectionsAdminKeyboard() {
    const rows = mainMenuSectionIds.map(id => [{ text: `${mainMenuEnabled(id) ? "✅" : "⏳"} ${buttonLabel(id)}  [${id}]`, callback_data: `main_menu_section_toggle_${id}` }]);
    return { inline_keyboard: [...rows, [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] };
}
const adminOrdersKeyboard = { inline_keyboard: [
        [{ text: "🔎 بحث برقم الطلب", callback_data: "admin_order_search" }],
        [{ text: "⏳ الطلبات قيد التنفيذ", callback_data: "admin_orders_pending" }],
        [{ text: "✅ الطلبات المكتملة", callback_data: "admin_orders_completed" }],
        [{ text: "❌ الطلبات الفاشلة", callback_data: "admin_orders_failed" }],
        [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }],
    ] };
const providerBackKeyboard = { inline_keyboard: [[{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] };
function providerInfoKeyboard(providerId) {
    const provider = store.providers.find(item => Number(item.id) === Number(providerId));
    return { inline_keyboard: [[{ text: "🧪 فحص الاتصال والرصيد", callback_data: `provider_test_${providerId}` }], [{ text: "🔄 مزامنة الخدمات والأسعار", callback_data: `provider_sync_${providerId}` }], [{ text: "🗑 حذف المزوّد", callback_data: `provider_delete_${providerId}` }], [{ text: "⚠️ ضبط حد تنبيه الرصيد", callback_data: `provider_alert_threshold_${providerId}` }], ...(!isDhruProvider(provider) ? [[{ text: "🧰 اختيار خدمات المزوّد", callback_data: `provider_services_${providerId}` }]] : []), [{ text: "🔙 قائمة المزوّدين", callback_data: "provider_list" }]] };
}
function mandatoryChannelsKeyboard() {
    const rows = requiredChannels.map((channel, index) => [{ text: `📢 ${channel}`, url: `https://t.me/${channel.slice(1)}` }, { text: "🗑 حذف", callback_data: `mandatory_channel_delete_${index}` }]);
    return { inline_keyboard: [
        [{ text: forceSubscription ? "⏸️ إيقاف الإلزام" : "▶️ تشغيل الإلزام", callback_data: "mandatory_toggle" }],
        [{ text: "➕ إضافة قناة", callback_data: "mandatory_channel_add" }],
        [{ text: "✏️ تعديل نص الرسالة", callback_data: "mandatory_message_set" }],
        [{ text: "✏️ تعديل نص زر الانضمام", callback_data: "mandatory_join_label_set" }],
        [{ text: "✏️ تعديل نص زر التحقق", callback_data: "mandatory_verify_label_set" }],
        ...rows,
        [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }],
    ] };
}
const rashqAdminKeyboard = { inline_keyboard: [
        [{ text: "✈️ تيليجرام", callback_data: "rashq_platform_تيليجرام" }],
        [{ text: "⭐ نجم", callback_data: "rashq_platform_نجم" }],
        [{ text: "📸 إنستقرام", callback_data: "rashq_platform_إنستقرام" }],
        [{ text: "▶️ يوتيوب", callback_data: "rashq_platform_يوتيوب" }],
        [{ text: "🐦 تويتر", callback_data: "rashq_platform_تويتر" }],
        [{ text: "🔵 فيسبوك", callback_data: "rashq_platform_فيسبوك" }],
        [{ text: "🎵 تيك توك", callback_data: "rashq_platform_تيك توك" }],
        [{ text: "🧵 ثريدز", callback_data: "rashq_platform_ثريدز" }],
        [{ text: "🟢 واتساب", callback_data: "rashq_platform_واتساب" }],
        [{ text: "👻 سناب شات", callback_data: "rashq_platform_سناب شات" }, { text: "🎥 Kick", callback_data: "rashq_platform_Kick" }],
        [{ text: "🌐 خدمات أخرى", callback_data: "rashq_platform_أخرى" }],
        [{ text: "🔙 رجوع للوحة التحكم", callback_data: "admin_panel" }],
    ] };
const serviceAdminBack = { inline_keyboard: [[{ text: "🔙 رجوع للوحة التحكم", callback_data: "admin_panel" }]] };
function providerSectionLabel(platform) {
    return { telegram: "✈️ تيليجرام", instagram: "📸 إنستقرام", youtube: "▶️ يوتيوب", twitter: "🐦 تويتر", facebook: "🔵 فيسبوك", tiktok: "🎵 تيك توك", threads: "🧵 ثريدز", whatsapp: "🟢 واتساب", snapchat: "👻 سناب شات", kick: "🎥 Kick", games: "🎮 الألعاب", cards: "💳 البطاقات", subscriptions: "📦 الاشتراكات", other: "🌐 خدمات أخرى" }[platform] ?? `📁 ${platform}`;
}
function providerAddScopeKeyboard() {
    const platforms = ["whatsapp", "telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "snapchat", "kick", "other"];
    const platformRows = [];
    for (let index = 0; index < platforms.length; index += 2) {
        platformRows.push(platforms.slice(index, index + 2).map(platform => ({ text: `${providerSectionLabel(platform)} فقط`, callback_data: `provider_add_scope_platform_${platform}` })));
    }
    return { inline_keyboard: [[{ text: "📣 الرشق فقط", callback_data: "provider_add_scope_rashq" }, { text: "🎁 الرشق المجاني", callback_data: "provider_add_scope_free_rashq" }], ...platformRows, [{ text: "🎮 الألعاب والبطاقات والاشتراكات", callback_data: "provider_add_scope_digital" }], [{ text: "🧠 تفعيل الذكاء الاصطناعي", callback_data: "provider_add_scope_ai_activation" }], [{ text: "🌐 شامل كل الأقسام", callback_data: "provider_add_scope_all" }], [{ text: "🔙 إدارة المزودين", callback_data: "provider_list" }]] };
}
function providerServiceInScope(service, provider) {
    const scope = String(provider?.scope ?? "all").toLowerCase();
    const platform = String(service?.platform ?? "other").toLowerCase();
    if (scope === "all") return true;
    if (scope.startsWith("platform_")) return scope.slice("platform_".length) === platform;
    if (scope === "rashq" || scope === "free_rashq") return !["games", "cards", "subscriptions", "telegram_stars", "telegram_premium_3m", "telegram_premium_6m"].includes(platform) && !isAiActivationService(service);
    if (scope === "digital") return ["games", "cards", "subscriptions"].includes(platform) && !isAiActivationService(service);
    if (scope === "ai_activation") return isAiActivationService(service);
    return true;
}
function providerScopedServices(providerId) {
    const provider = store.providers.find(item => item.id === providerId);
    return provider ? store.services.filter(service => service.providerId === providerId && providerServiceInScope(service, provider)) : [];
}
function providerSectionsKeyboard(providerId) {
    const scoped = providerScopedServices(providerId);
    const order = ["telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "whatsapp", "snapchat", "kick", "games", "cards", "subscriptions", "other"];
    const platforms = [...new Set(scoped.map(service => String(service.platform ?? "other")))].sort((a, b) => (order.indexOf(a) < 0 ? 999 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 999 : order.indexOf(b)) || a.localeCompare(b));
    const rows = platforms.map(platform => [{ text: `${providerSectionLabel(platform)} (${scoped.filter(service => String(service.platform ?? "other") === platform).length})`, callback_data: `provider_services_section_${providerId}_${encodeURIComponent(platform)}_0` }]);
    return { inline_keyboard: [...rows, [{ text: "🔙 إدارة المزودين", callback_data: "provider_list" }]] };
}
function providerServicesKeyboard(providerId, platform, page = 0) {
    const all = providerScopedServices(providerId).filter(service => platform === "all" || String(service.platform ?? "other") === platform);
    const pageSize = 12;
    const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const visible = all.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(service => [{ text: `${service.active ? "✅" : "❌"} ${String(service.name ?? `خدمة ${service.id}`).slice(0, 52)}`, callback_data: `provider_service_toggle_${providerId}_${service.id}_${encodeURIComponent(platform)}_${safePage}` }]);
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `provider_page_${providerId}_${encodeURIComponent(platform)}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `التالي ${safePage + 2}/${totalPages}`, callback_data: `provider_page_${providerId}_${encodeURIComponent(platform)}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "🔙 خيارات القسم", callback_data: `provider_services_section_${providerId}_${encodeURIComponent(platform)}_${safePage}` }], [{ text: "🔗 إدارة المزودين", callback_data: "provider_list" }]] };
}
function providerSectionPricesKeyboard(providerId, platform, page = 0) {
    const all = providerScopedServices(providerId).filter(service => platform === "all" || String(service.platform ?? "other") === platform);
    const pageSize = 12;
    const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const visible = all.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const admin = getUser(OWNER_ID);
    const rows = visible.map(service => {
        const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), admin));
        const callback = `provider_section_price_select_${providerId}_${service.id}_${encodeURIComponent(platform)}_${safePage}`;
        const reset = `provider_service_price_reset_${providerId}_${service.id}_${safePage}_prices_${platform === "all" ? "a" : "s"}`;
        return [{ text: `💲 ${String(service.name ?? `خدمة ${service.id}`).slice(0, 28)} — ${price}${admin.currency?.symbol ?? "﷼ج"} ${servicePriceUnitText(service)}`, callback_data: callback }, { text: "↩️ سعر المزوّد", callback_data: reset }];
    });
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `provider_services_price_section_${providerId}_${encodeURIComponent(platform)}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `التالي ${safePage + 2}/${totalPages}`, callback_data: `provider_services_price_section_${providerId}_${encodeURIComponent(platform)}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "🔙 رجوع", callback_data: `provider_services_section_${providerId}_${encodeURIComponent(platform)}_${safePage}` }], [{ text: "🔗 إدارة المزودين", callback_data: "provider_list" }]] };
}
function providerPricesKeyboard(providerId, page = 0) {
    const all = providerScopedServices(providerId);
    const pageSize = 12;
    const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const visible = all.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(service => [{ text: `💲 ${String(service.name ?? `خدمة ${service.id}`).slice(0, 36)}`, callback_data: `provider_price_select_${providerId}_${service.id}_${safePage}` }, { text: "↩️ سعر المزوّد", callback_data: `provider_service_price_reset_${providerId}_${service.id}_${safePage}_prices` }]);
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "⬅️ السابق", callback_data: `provider_prices_${providerId}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `التالي ${safePage + 2}/${totalPages}`, callback_data: `provider_prices_${providerId}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "🔙 رجوع", callback_data: `provider_services_${providerId}` }], [{ text: "🔗 إدارة المزودين", callback_data: "provider_list" }]] };
}
function providerPriceEditKeyboard(providerId, service, page = 0, fromPriceList = false, sectionPlatform = "") {
    const platform = encodeURIComponent(String(service.platform ?? "other"));
    const section = sectionPlatform ? encodeURIComponent(sectionPlatform) : platform;
    const backCallback = fromPriceList ? (sectionPlatform ? `provider_services_price_section_${providerId}_${section}_${page}` : `provider_prices_${providerId}_${page}`) : `provider_services_section_${providerId}_${platform}_${page}`;
    const routeToken = sectionPlatform ? `_${sectionPlatform === "all" ? "a" : "s"}` : "";
    return { inline_keyboard: [[{ text: "↩️ إعادة سعر المزود", callback_data: `provider_service_price_reset_${providerId}_${service.id}_${page}_${fromPriceList ? "prices" : "services"}${routeToken}` }], [{ text: "🔙 رجوع", callback_data: backCallback }]] };
}
async function call(method, body = {}) {
    const requestBody = { ...body };
    if (requestBody.reply_markup) {
        const protectedAdminScreen = isAdmin(requestBody.chat_id) && isAdminManagementKeyboard(requestBody.reply_markup);
        if (!protectedAdminScreen) {
            const screen = buttonScreenDefinition(requestBody.reply_markup, requestBody.text ?? requestBody.caption ?? "");
            const markup = screen ? withScreenButtonStyles(requestBody.reply_markup, store.buttonScreenColors?.[screen.id]) : requestBody.reply_markup;
            requestBody.reply_markup = withButtonStyle(withSubButtonStyles(markup, store.subButtonStyles), store.buttonStyle);
        }
    }
    const hasCustomEmojiIcon = JSON.stringify(requestBody.reply_markup ?? {}).includes("icon_custom_emoji_id");
    const fallbackMarkup = hasCustomEmojiIcon ? withButtonEmojiFallback(requestBody.reply_markup) : null;
    requestBody.reply_markup = cleanButtonFallbackMetadata(requestBody.reply_markup);
    const localPhotoPath = method === "sendPhoto" && typeof requestBody.photo === "string" && existsSync(requestBody.photo) ? requestBody.photo : null;
    const sendRequest = async payload => {
        if (localPhotoPath) {
            const form = new FormData();
            for (const [key, value] of Object.entries(payload)) {
                if (key === "photo") form.append(key, new Blob([readFileSync(localPhotoPath)], { type: "image/jpeg" }), "bcash-syria-qr.jpg");
                else if (value && typeof value === "object") form.append(key, JSON.stringify(value));
                else form.append(key, String(value ?? ""));
            }
            const response = await requestFetch(`${api}/${method}`, { method: "POST", body: form });
            return response.json();
        }
        const response = await requestFetch(`${api}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
        return response.json();
    };
    const result = await sendRequest(requestBody);
    if (hasCustomEmojiIcon && !result.ok && /custom.?emoji|icon_custom_emoji_id|emoji icon/i.test(String(result.description ?? ""))) {
        const fallbackResult = await sendRequest({ ...requestBody, reply_markup: fallbackMarkup });
        if (fallbackResult.ok) console.warn("Telegram rejected a custom emoji button icon; sent the ordinary emoji label as fallback.");
        return fallbackResult;
    }
    return result;
}
function orderNotificationChatId() { return newUsersChatId; }
function orderNotificationTitle(order, service) {
    const platform = classifyProviderService({ platform: service?.platform ?? order?.platform, category: service?.category, type: service?.serviceType, name: service?.name, service: service?.description });
    const titles = {
        games: "🎮 <b>طلب شحن ألعاب جديد</b>",
        cards: "💳 <b>طلب بطاقة إلكترونية جديد</b>",
        subscriptions: "🤖 <b>طلب اشتراك رقمي جديد</b>",
        telegram: "⚜ <b>طلبية رشق تيليجرام جديدة</b>",
        telegram_stars: "⭐ <b>طلب نجوم تيليجرام جديد</b>",
        telegram_premium_3m: "💎 <b>طلب تفعيل تيليجرام بريميوم جديد</b>",
        telegram_premium_6m: "💎 <b>طلب تفعيل تيليجرام بريميوم جديد</b>",
    };
    return titles[platform] ?? "🛒 <b>طلب خدمة جديد</b>";
}
function providerNameForOrder(order, service) {
    const providerId = order.providerId ?? service?.providerId;
    const provider = store.providers.find(item => String(item.id) === String(providerId));
    return provider?.name ? String(provider.name) : providerId ? `المزوّد #${providerId}` : "تنفيذ يدوي / مخزون";
}
function providerLocationForOrder(order, service) {
    const providerId = order.providerId ?? service?.providerId;
    const provider = store.providers.find(item => String(item.id) === String(providerId));
    const rawUrl = String(provider?.url ?? "").trim();
    if (rawUrl) {
        try {
            const parsed = new URL(rawUrl.includes("://") ? rawUrl : `https://${rawUrl}`);
            if (parsed.hostname) return parsed.hostname.replace(/^www\./i, "");
        }
        catch { /* Fall back to the configured provider name. */ }
    }
    return providerNameForOrder(order, service);
}
function orderChannelSummary(order, service, statusLabel) {
    const user = getUser(order.userId);
    const serviceName = String(service?.name ?? order.serviceName ?? "خدمة غير معروفة");
    const platform = String(service?.platform ?? order.platform ?? "غير محدد");
    const min = Number(service?.min);
    const max = Number(service?.max);
    const quantityRange = Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min ? ` [${formatNumber(min, 0)} - ${formatNumber(max, 0)}]` : "";
    const price = `${formatCurrency(displayAmount(Number(order.cost ?? 0), user), 5)} ${user.currency?.symbol ?? "﷼ج"}`;
    const balance = `${formatCurrency(displayAmount(Number(user.balance ?? 0), user), 4)} ${user.currency?.symbol ?? "﷼ج"}`;
    const providerFields = parseProviderFields(service, String(order.link ?? ""));
    const accountField = Object.entries(providerFields).find(([key, value]) => ["player_id", "uid", "user_id", "account_id", "account", "username", "mobile", "phone", "email"].includes(key) && String(value ?? "").trim());
    const account = accountField ? String(accountField[1]).trim() : String(order.userId ?? "غير معروف");
    const target = String(order.link ?? "").trim();
    const link = !target || target === "manual_inventory" ? "غير متوفر" : target;
    return `📲 - لتطبيق : ${escapeHtml(platform)}\n☑️ - الكمية المطلوبة : ${Number(order.quantity ?? 0)}\n💸 - رصيده : ${escapeHtml(balance)}\n🌀 - النوع : ${escapeHtml(serviceName + quantityRange)}\n♻️ - رقم الطلب : ${escapeHtml(String(order.id ?? "غير معروف"))}\n🅿️ - أيدي العملية : ${escapeHtml(String(order.providerOrderId ?? "غير متوفر"))}\n📮 - الرابط : ${escapeHtml(link)}\n🤸‍♂ - الحساب : ${escapeHtml(account)}\n💰 - السعر : ${escapeHtml(price)}\n🎗 - الموقع : ${escapeHtml(providerLocationForOrder(order, service))}\n📌 - الحالة : ${escapeHtml(statusLabel)}`;
}
async function notifyNewOrder(order, service) {
    const chatId = orderNotificationChatId();
    if (!chatId) return;
    if (order.orderChannelNewNotifiedAt) return;
    const status = String(order.status ?? "pending").toLowerCase();
    const statusLabel = isCompletedStatus(status) ? "✅ مكتمل / تم التسليم" : ["canceled", "cancelled", "canceled_by_user", "cancelled_by_user"].includes(status) ? "❌ ملغي" : status === "pending_activation" ? "⏳ بانتظار التفعيل اليدوي" : "⏳ قيد التنفيذ";
    const text = `${orderNotificationTitle(order, service)}:\n━━━━━━━━━━━━━━━━━━\n${orderChannelSummary(order, service, statusLabel)}`;
    const result = await call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "🛒 فتح البوت", url: `https://t.me/${botUsername}` }]] } });
    if (!result.ok) {
        console.error("Order notification failed:", result.description ?? "unknown error");
        return;
    }
    order.orderChannelNewNotifiedAt = new Date().toISOString();
    save();
}
async function notifyOrderChannelStatusOnce(order, service = store.services.find(item => item.id === order.serviceId)) {
    const status = String(order.status ?? "").toLowerCase();
    const completed = isCompletedStatus(status);
    const canceled = ["canceled", "cancelled", "canceled_by_user", "cancelled_by_user"].includes(status);
    if (!completed && !canceled) return false;
    const marker = completed ? "orderChannelCompletedNotifiedAt" : "orderChannelCanceledNotifiedAt";
    if (order[marker]) return false;
    const chatId = orderNotificationChatId();
    if (!chatId) return false;
    const statusLabel = completed ? "✅ مكتمل" : status.endsWith("_by_user") ? "❌ ملغي بطلب العميل" : "❌ ملغي";
    const text = `${completed ? "✅ <b>تم تنفيذ الطلب</b>" : "❌ <b>تم إلغاء الطلب</b>"}\n━━━━━━━━━━━━━━━━━━\n${orderChannelSummary(order, service, statusLabel)}`;
    const result = await call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "🛒 فتح البوت", url: `https://t.me/${botUsername}` }]] } });
    if (!result.ok) {
        console.error("Order status channel notification failed:", result.description ?? "unknown error");
        return false;
    }
    order[marker] = new Date().toISOString();
    save();
    return true;
}
async function notifyPurchaseChannelOrder(order, service) {
    const isActivation = isAiActivationService(service) || order?.manualActivation === true;
    const destination = isActivation ? (activationChannelId || ordersChannelId) : ordersChannelId;
    if (!destination || order.purchaseChannelNotifiedAt) return false;
    const amountUsd = Number(order.cost ?? 0) / SOUTH_YER_PER_USD;
    const text = buildPurchaseNotificationMessage({
        category: order.freeService ? "🎁 خدمات مجانية" : servicePlatformLabel(service?.platform ?? order?.platform ?? "other"),
        serviceName: service?.name ?? order?.serviceName,
        orderId: order?.id,
        quantity: order?.quantity,
        priceUsd: formatNumber(amountUsd, 4),
        customerId: order?.userId,
    });
    const result = await call("sendMessage", { chat_id: destination, text, link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: purchaseChannelButtons(botUsername) } });
    if (!result.ok) {
        console.error("Purchase channel notification failed:", result.description ?? "unknown error");
        return false;
    }
    order.purchaseChannelNotifiedAt = new Date().toISOString();
    save();
    return true;
}
async function notifyNewToolOrder(order, tool) {
    if (!ordersChannelId) return;
    const customer = String(order.userId);
    const maskedCustomer = customer.length > 4 ? `${customer.slice(0, 6)}••••` : customer;
    const user = getUser(order.userId);
    const text = `✅ - عملية شراء جديدة 🔥.\n┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄\n🛠 - القسم: أدوات البرمجة\n✅ - الأداة: ${tool.name}\n🆔 - رقم الطلب: ${order.id}\n💰 - سعر الطلب: ${formatCurrency(displayAmount(order.cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}   ${formatNumber(order.cost / SOUTH_YER_PER_USD, 8)} 💲\n📦 - الحالة: ${tool.fileId ? "تم إرسال الملف" : "متوفر عند الطلب"}\n┄┄┄┄┄┄┄┄┄┄\n👤 - العميل: ${maskedCustomer}\n🔗︙الرابط: مخفي 🔒`;
    const result = await call("sendMessage", { chat_id: ordersChannelId, text, link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "🛠️ متجر الأدوات", url: `https://t.me/${botUsername}` }], ...purchaseChannelButtons(botUsername)] } });
    if (!result.ok) console.error("Orders channel tool notification failed:", result.description ?? "unknown error");
}
async function notifyFreeToolChannel(order, tool) {
    if (!ordersChannelId) return;
    const result = await call("sendMessage", { chat_id: ordersChannelId, text: `🎁 <b>طلب خدمة مجانية</b>\n━━━━━━━━━━━━━━━━━━\n🛠 القسم: أدوات البرمجة المجانية\n✅ الأداة: ${escapeHtml(tool.name)}\n🧾 رقم العملية: #${order.id}\n👤 المستخدم: ${order.userId}`, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: purchaseChannelButtons(botUsername) } });
    if (!result.ok) console.error("Free tool channel notification failed:", result.description ?? "unknown error");
}
function providerOrThrow(id) {
    const provider = store.providers.find(item => item.id === id);
    if (!provider)
        throw new Error("المزوّد غير موجود");
    let parsed;
    try {
        parsed = new URL(String(provider.url ?? ""));
    }
    catch {
        throw new Error("رابط API للمزوّد غير صالح");
    }
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password)
        throw new Error("رابط API يجب أن يكون HTTP/HTTPS بدون بيانات دخول داخل الرابط");
    if (!provider.apiKey || String(provider.apiKey).length > 512)
        throw new Error("مفتاح API غير مكتمل أو أطول من الحد المسموح");
    return provider;
}
function isPlusProvider(provider) { return provider.apiStyle === "plus_bearer" || /(^|\.)hamadh\.net$/i.test(new URL(provider.url).hostname); }
function isAkundingProvider(provider) { return provider.apiStyle === "akunding_bearer" || /akunding\.shop/i.test(provider?.url ?? ""); }
function isPandoraProvider(provider) { return provider.apiStyle === "pandora_bearer" || /pandoradigital\.shop/i.test(provider?.url ?? ""); }
function isDhruProvider(provider) { return provider.apiStyle === "dhru_fusion" || /(?:\/settings\/api|\/api\/index\.php|dhru|gsm-team\.com)/i.test(`${provider?.url ?? ""} ${provider?.name ?? ""}`); }
function definitiveProviderRejection(message) {
    return Object.assign(new Error(String(message || "رفض المزوّد الطلب")), { definitiveProviderRejection: true });
}
function isDefinitiveClientRejection(status) {
    return Number(status) >= 400 && Number(status) < 500 && ![408, 409, 425, 429].includes(Number(status));
}
function normalizeKnownProviderApiUrl(value) {
    const parsed = new URL(String(value));
    if (/(^|\.)plluspro\.com$/i.test(parsed.hostname)) {
        if (/^\/(?:api)?\/?$/i.test(parsed.pathname)) {
            parsed.pathname = "/api/v2/";
            parsed.search = "";
            parsed.hash = "";
        }
        else if (/^\/api\/v2\/?$/i.test(parsed.pathname)) {
            // PLUS PRO redirects /api/v2 to /api/v2/. A POST without the final
            // slash is redirected as GET by fetch, dropping key/action/body.
            parsed.pathname = "/api/v2/";
            parsed.search = "";
            parsed.hash = "";
        }
    }
    return parsed.toString();
}
function isPllusProProvider(provider) {
    try { return /(^|\.)plluspro\.com$/i.test(new URL(String(provider?.url ?? "")).hostname); }
    catch { return false; }
}
function preparePllusProProvider(provider) {
    if (!isPllusProProvider(provider)) return false;
    provider.url = normalizeKnownProviderApiUrl(provider.url);
    provider.apiStyle = "generic"; // PLUS PRO documents the standard SMM form API (key + action).
    if (provider.apiEndpoint) {
        try {
            const endpoint = new URL(String(provider.apiEndpoint));
            if (/(^|\.)plluspro\.com$/i.test(endpoint.hostname)) {
                provider.apiEndpoint = normalizeKnownProviderApiUrl(endpoint.toString());
            }
        }
        catch { /* The normal candidate builder will report an invalid endpoint. */ }
    }
    return true;
}
function normalizePllusProOrderStatus(value) {
    const status = String(value ?? "pending").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (["in_progress", "inprogress", "processing"].includes(status)) return "processing";
    if (["pending"].includes(status)) return "pending";
    if (["completed", "complete", "delivered", "success", "successful", "done"].includes(status)) return "completed";
    if (["canceled", "cancelled", "failed", "error", "rejected"].includes(status)) return "canceled";
    if (["partial", "partially_completed"].includes(status)) return "partial";
    return status || "pending";
}
function providerApiCandidates(provider) {
    preparePllusProProvider(provider);
    const normalizedUrl = normalizeKnownProviderApiUrl(provider.url);
    const original = new URL(normalizedUrl);
    const path = original.pathname.replace(/\/$/, "");
    const root = `${original.origin}`;
    const isPllusPro = /(^|\.)plluspro\.com$/i.test(original.hostname);
    const configuredEndpoint = String(provider.apiEndpoint ?? "");
    const stalePllusProEndpoint = isPllusPro && configuredEndpoint && (() => {
        try {
            const parsed = new URL(configuredEndpoint);
            return /(^|\.)plluspro\.com$/i.test(parsed.hostname) && /^\/api\/?$/i.test(parsed.pathname);
        }
        catch { return false; }
    })();
    const candidates = provider.apiEndpoint && !stalePllusProEndpoint ? [String(provider.apiEndpoint)] : [];
    if (isPllusPro) candidates.unshift(normalizedUrl);
    const commonApiPaths = ["/api/v2", "/api/v1", "/api", "/api/v2.php", "/api/v2/index.php", "/api/index.php", "/api.php"];
    const addPath = pathname => {
        const candidate = new URL(root);
        candidate.pathname = pathname;
        candidate.search = "";
        candidate.hash = "";
        candidates.push(candidate.toString().replace(/\/$/, ""));
    };
    const isRoot = !path || path === "/";
    const isApiPath = /^\/api(?:\/v\d+)?(?:\/.*)?$/i.test(path);
    const isAccountPage = /^\/(?:account|login|dashboard|panel|user|profile|client|member)(?:\/|$)/i.test(path);
    if (isRoot) {
        // If the admin pasted the provider website rather than its API URL, try
        // common SMM API routes before the homepage (which often returns HTML).
        for (const apiPath of commonApiPaths) addPath(apiPath);
        candidates.push(original.toString().replace(/\/$/, ""));
    }
    else if (isAccountPage) {
        // Provider sites often share dashboard URLs such as /account, while
        // their public SMM API still lives at the domain root (/api/v2).
        for (const apiPath of commonApiPaths) addPath(apiPath);
        candidates.push(original.toString().replace(/\/$/, ""));
        for (const suffix of ["/api/v2", "/api/v1", "/api"]) addPath(`${path}${suffix}`);
    }
    else {
        candidates.push(original.toString().replace(/\/$/, ""));
        if (isApiPath && /^\/api$/i.test(path)) {
            for (const suffix of ["/api/v2", "/api/v1"]) addPath(suffix);
        }
        else if (/^\/api\/v\d+$/i.test(path)) {
            const versionless = path.replace(/\/v\d+$/i, "");
            for (const suffix of ["/v2", "/v1", ""]) addPath(`${versionless}${suffix}`);
        }
        else if (!isApiPath) {
            for (const apiPath of commonApiPaths) addPath(apiPath);
            for (const suffix of ["/api/v2", "/api/v1", "/api"]) addPath(`${path}${suffix}`);
        }
    }
    return [...new Set(candidates)];
}
function htmlCellText(value) {
    return String(value ?? "").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#039;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))).replace(/\s+/g, " ").trim();
}
function parseMegatecServicesHtml(raw) {
    const services = [];
    for (const row of String(raw).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(match => htmlCellText(match[1]));
        const id = cells[0] ?? "";
        const rateText = String(cells[2] ?? "").replace(/,/g, "");
        const rateMatch = rateText.match(/-?\d+(?:\.\d+)?/);
        const rate = rateMatch ? Number(rateMatch[0]) : Number.NaN;
        if (!/^\d+$/.test(id) || !Number.isFinite(rate)) continue;
        services.push({ service: id, name: cells[1] || `خدمة ${id}`, rate, currency: "USD", type: cells[3] || "", required_fields: cells[4] ? [cells[4]] : [], provider_requirement_text: cells[4] || "", provider_notes: cells[3] || "", usage_instructions: cells[5] || "" });
    }
    return services;
}
async function megatecRequest(provider, params) {
    const action = params.action;
    const requestName = action === "balance" ? "balance" : action === "services" ? "services" : action === "add" ? "neworder" : action === "status" ? "orderstatus" : action === "status_reference" ? "orderstatusReference" : action;
    const username = provider.username || process.env.MEGATEC_USERNAME || "";
    const password = provider.apiKey || process.env.MEGATEC_API_KEY || "";
    const configuredApiUrl = String(process.env.MEGATEC_API_URL || "https://megatec-center.com/api/rest.php").trim();
    const apiUrl = /AllServices\.php/i.test(configuredApiUrl) ? "https://megatec-center.com/api/rest.php" : configuredApiUrl;
    const servicesUrl = String(provider.servicesUrl || process.env.MEGATEC_SERVICES_URL || "https://megatec-center.com/AllServices.php").trim();
    // AllServices.php صفحة HTML وليست API؛ استخدم API تلقائيًا للرصيد والطلبات والحالة.
    const primaryUrl = action === "services" && /AllServices\.php/i.test(provider.url ?? "") ? apiUrl : action !== "services" && /AllServices\.php/i.test(provider.url ?? "") ? apiUrl : provider.url;
    const headers = {};
    if (username || password) headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    const postMegatec = async (url) => {
        const form = new FormData();
        form.append("request", requestName);
        for (const [key, value] of Object.entries(params)) {
            if (key === "action" || value === undefined || value === null) continue;
            form.append(key, String(value));
        }
        if (action === "status" && params.order !== undefined) form.append("id", String(params.order));
        if (action === "status_reference" && params.reference !== undefined) form.append("id", String(params.reference));
        const response = await requestFetch(url, { method: "POST", headers: { ...headers, accept: "application/json, text/plain, */*" }, body: form });
        return { response, raw: await response.text() };
    };
    let { response, raw } = await postMegatec(primaryUrl);
    if (action === "services" && (!response.ok || /access denied|ip white list|forbidden|not found/i.test(raw))) {
        if (servicesUrl !== primaryUrl) ({ response, raw } = await postMegatec(servicesUrl));
    }
    // بعض حسابات MegaTec تدعم الرصيد والطلبات عبر API فقط، ولا تدعم request=services.
    // في هذه الحالة اجلب الكتالوج العام مباشرة من AllServices.php.
    if (action === "services" && /can't\s+handle\s+request\s*[-:]\s*services|unsupported.*services/i.test(raw)) {
        const catalogResponse = await requestFetch(servicesUrl, { headers: { accept: "text/html, */*" } });
        const catalogRaw = await catalogResponse.text();
        if (catalogResponse.ok && catalogRaw.trim()) { response = catalogResponse; raw = catalogRaw; }
    }
    // AllServices.php is a public HTML catalogue and may only answer GET.
    if (action === "services" && (!raw.trim() || !/\b(?:<html|<table|<tr)\b/i.test(raw))) {
        if (servicesUrl !== primaryUrl) {
            const getResponse = await requestFetch(servicesUrl, { headers });
            const getRaw = await getResponse.text();
            if (getResponse.ok && getRaw.trim()) { response = getResponse; raw = getRaw; }
        }
    }
    // إذا أعاد الرابط الخطأ صفحة HTML، أعد المحاولة على API القياسي قبل إظهار الخطأ.
    if (action !== "services" && /<html\b|text\/html/i.test(`${response.headers.get("content-type") ?? ""} ${raw.slice(0, 500)}`) && primaryUrl !== apiUrl) {
        ({ response, raw } = await postMegatec(apiUrl));
    }
    if (!response.ok) {
        if (response.status === 401)
            throw new Error("رفض MegaTec بيانات الدخول (HTTP 401). تأكد من MEGATEC_USERNAME وMEGATEC_API_KEY وأن الحساب مفعل للـAPI.");
        if (response.status === 403)
            throw new Error("رفض MegaTec الوصول (HTTP 403). تأكد من صلاحية الحساب والوصول إلى API.");
        const shortBody = raw.replace(/\s+/g, " ").trim().slice(0, 180);
        throw new Error(`استجابة Megatec فاشلة (HTTP ${response.status})${shortBody ? `: ${shortBody}` : ""}`);
    }
    let data;
    try { data = JSON.parse(raw); } catch {
        if (action === "services") {
            const services = parseMegatecServicesHtml(raw);
            if (services.length) return { services, source: "AllServices.html" };
        }
        const contentType = response.headers.get("content-type") ?? "";
        throw new Error(`استجابة Megatec غير مفهومة (${contentType || "بدون نوع محتوى"}). تأكد من رابط API وليس رابط صفحة الخدمات.`);
    }
    if (data?.status === false || data?.success === false || data?.error)
        throw definitiveProviderRejection(String(data?.message ?? data?.error ?? data?.data?.message ?? "رفض Megatec الطلب"));
    if (action === "services") return { ...data, services: data.services ?? data.data ?? data.result ?? [] };
    if (action === "add") return { ...data, order: data.order ?? data.orderid ?? data.order_id };
    if (action === "status" || action === "status_reference") {
        const progress = Number(data.progress);
        const status = progress === 4 ? "completed" : progress === 5 ? "failed" : progress === 2 ? "processing" : "pending";
        return { ...data, status, progress, remains: progress === 4 ? 0 : undefined };
    }
    return data;
}
async function pandoraRequest(provider, params) {
    const configured = new URL(String(provider.url));
    let base = `${configured.origin}${configured.pathname}`.replace(/\/$/, "");
    if (/\/docs(?:\/.*)?$/i.test(base) || base === configured.origin) base = `${configured.origin}/api/v1`;
    else if (/\/api$/i.test(base)) base = `${base}/v1`;
    else if (!/\/api\/v1$/i.test(base)) base = `${base}/api/v1`;
    const headers = { authorization: `Bearer ${provider.apiKey}`, accept: "application/json" };
    const parseError = data => String(data?.error?.message ?? data?.error?.detail ?? data?.detail ?? data?.message ?? "رفض Pandora الطلب");
    const requestJson = async (url, options = {}) => { const response = await requestFetch(url, { ...options, headers: { ...headers, ...(options.headers ?? {}) } }); const data = await response.json(); if (!response.ok) throw new Error(`${parseError(data)} (HTTP ${response.status})`); return data; };
    const action = params.action;
    if (action === "balance") {
        const data = await requestJson(`${base}/balance`);
        return { ...data, balance: Number(data.available_balance ?? 0), currency: data.currency ?? "USD" };
    }
    if (action === "services") {
        const items = [];
        let cursor = "";
        for (let page = 0; page < 20; page++) {
            const query = cursor ? `?limit=50&cursor=${encodeURIComponent(cursor)}` : "?limit=50";
            const data = await requestJson(`${base}/products${query}`);
            items.push(...(Array.isArray(data) ? data : data.items ?? []));
            cursor = data.next_cursor ?? "";
            if (!cursor) break;
        }
        return { services: items.map(normalizePandoraProduct) };
    }
    if (action === "add") {
        const quantity = Math.max(1, Number(params.quantity ?? 1));
        const quote = await requestJson(`${base}/quotes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(pandoraQuotePayload(params.service, params.variantId, quantity)) });
        const quoteData = quote.quote ?? quote;
        const maxProviderCostBase = Number(params.maxProviderCostBase);
        if (Number.isFinite(maxProviderCostBase)) {
            const quotedCostBase = pandoraQuoteTotalInBase(quoteData, (amount, currency) => providerRateToBase(amount, { currency }));
            if (quotedCostBase > maxProviderCostBase + 1e-8)
                throw definitiveProviderRejection("ارتفع سعر الخدمة لدى Pandora عن السعر الذي دفعه العميل؛ أوقفنا الطلب ولم نرسله للمزوّد.");
        }
        const idempotencyKey = String(params.reference ?? `PANDORA-${Date.now()}-${Math.random().toString(36).slice(2)}`).slice(0, 120);
        const data = await requestJson(`${base}/orders`, { method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey }, body: JSON.stringify(pandoraOrderPayload({ productId: params.service, variantId: params.variantId, quantity, quote: quoteData, clientOrderReference: params.reference ?? idempotencyKey })) });
        return { ...data, order: data.id, providerStatus: data.status, items: data.delivery?.items ?? data.items, idempotencyKey };
    }
    if (action === "status") {
        const data = await requestJson(`${base}/orders/${encodeURIComponent(params.order)}`);
        return { ...data, order: data.id, status: data.status, remains: data.status === "delivered" ? 0 : 1, deliveryItems: data.delivery?.items ?? data.items ?? [] };
    }
    throw new Error(`إجراء Pandora غير مدعوم: ${action}`);
}
function dhruXmlParameters(values = {}) {
    const escapeXml = value => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
    const entries = Object.entries(values).filter(([, value]) => value !== undefined && value !== null && String(value) !== "");
    return entries.length ? `<PARAMETERS>${entries.map(([key, value]) => `<${String(key).toUpperCase()}>${escapeXml(value)}</${String(key).toUpperCase()}>`).join("")}</PARAMETERS>` : "";
}
function dhruList(value) {
    if (!value || typeof value !== "object") return [];
    if (Array.isArray(value)) return value.flatMap(dhruList);
    const direct = value.LIST ?? value.list ?? value.services ?? value.SERVICES;
    if (Array.isArray(direct)) return direct.flatMap(item => item && typeof item === "object" ? [item, ...dhruList(item)] : []);
    return Object.values(value).flatMap(item => item && typeof item === "object" ? dhruList(item) : []);
}
function dhruServiceItems(data) {
    const source = data?.SUCCESS ?? data?.success ?? data?.data ?? data?.result ?? data;
    const items = dhruList(source).filter(item => item.SERVICEID ?? item.serviceid ?? item.service_id ?? item.ID ?? item.id);
    return items.map(item => {
        const service = String(item.SERVICEID ?? item.serviceid ?? item.service_id ?? item.ID ?? item.id);
        const name = String(item.SERVICENAME ?? item.servicename ?? item.service_name ?? item.NAME ?? item.name ?? `DHRU service ${service}`);
        const rate = Number(item.CREDIT ?? item.credit ?? item.PRICE ?? item.price ?? item.rate ?? 0);
        const info = String(item.INFO ?? item.info ?? item.DESCRIPTION ?? item.description ?? "");
        const fields = item.PARAMETERS ?? item.parameters ?? item.REQUIREMENTS ?? item.requirements ?? item.FIELDS ?? item.fields ?? [];
        const category = item.CATEGORY ?? item.category ?? item.GROUP ?? item.group ?? item.SERVICEGROUP ?? item.servicegroup ?? "";
        const type = item.TYPE ?? item.type ?? item.SERVICETYPE ?? item.servicetype ?? "imei_service";
        return { service, id: service, name, rate: Number.isFinite(rate) ? rate : 0, currency: "USD", category, description: info, provider_features: info, required_fields: Array.isArray(fields) ? fields : (fields ? [fields] : []), type, active: item.STATUS !== "disabled" && item.status !== "disabled", stock: 1 };
    });
}
async function dhruRequest(provider, params) {
    const action = params.action === "services" ? "imeiservicelist" : params.action === "balance" ? "accountinfo" : params.action === "add" ? "placeimeiorder" : params.action === "status" ? "getimeiorder" : params.action;
    const orderValues = { ID: params.service, ...params.providerFields, IMEI: params.providerFields?.IMEI ?? params.providerFields?.imei ?? (params.link && !params.providerFields?.link ? params.link : undefined), REFERENCE: params.reference };
    if (action === "placeimeiorder" && params.link && !Object.values(orderValues).includes(params.link)) orderValues.IMEI = params.link;
    const body = new URLSearchParams({ username: String(provider.username ?? ""), apiaccesskey: String(provider.apiKey ?? ""), action, requestformat: "JSON", parameters: dhruXmlParameters(action === "placeimeiorder" ? orderValues : action === "getimeiorder" ? { ID: params.order } : {}) });
    let lastError = "تعذر الاتصال بمزوّد DHRU";
    let lastFailureWasDefinitive = false;
    for (const candidate of dhruApiCandidates(provider)) {
        let response;
        let raw;
        try { response = await requestFetch(candidate, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body }); raw = await response.text(); }
        catch (error) { lastError = error instanceof Error ? error.message : lastError; lastFailureWasDefinitive = false; continue; }
        if (!response.ok) { lastError = `DHRU HTTP ${response.status}`; lastFailureWasDefinitive = false; continue; }
        let data;
        try { data = JSON.parse(raw); } catch { lastError = "استجابة DHRU ليست JSON صالحًا"; lastFailureWasDefinitive = false; continue; }
        const failure = data?.ERROR ?? data?.error ?? data?.ERRORS ?? data?.errors;
        if (failure) { lastError = String(typeof failure === "string" ? failure : failure[0]?.MESSAGE ?? failure[0]?.message ?? data?.MESSAGE ?? "رفض DHRU الطلب"); lastFailureWasDefinitive = true; continue; }
        provider.apiEndpoint = candidate;
        if (params.action === "services") return { ...data, services: dhruServiceItems(data), currency: "USD" };
        if (params.action === "balance") return { ...data, balance: Number(data?.SUCCESS?.[0]?.AccoutBalance ?? data?.SUCCESS?.[0]?.accountbalance ?? data?.balance ?? 0), currency: "USD" };
        if (params.action === "add") return { ...data, order: data?.SUCCESS?.[0]?.REFERENCEID ?? data?.SUCCESS?.[0]?.referenceid ?? data?.referenceid ?? data?.order ?? data?.orderid };
        if (params.action === "status") return { ...data, status: String(data?.SUCCESS?.[0]?.STATUS ?? data?.SUCCESS?.[0]?.status ?? data?.status ?? "pending").toLowerCase(), deliveryItems: data?.SUCCESS?.[0]?.CODE ? [data.SUCCESS[0].CODE] : [] };
        return data;
    }
    throw lastFailureWasDefinitive ? definitiveProviderRejection(lastError) : new Error(lastError);
}
async function providerRequest(provider, params) {
    const isPllusPro = preparePllusProProvider(provider);
    if (isDhruProvider(provider)) return dhruRequest(provider, params);
    if (isPandoraProvider(provider)) return pandoraRequest(provider, params);
    if (isAkundingProvider(provider)) {
        const configured = new URL(String(provider.url));
        let apiRoot = `${configured.origin}${configured.pathname}`.replace(/\/$/, "");
        // إذا أُدخل رابط التوثيق /api/docs أو رابط الموقع، استخدم جذر API الصحيح.
        if (/\/api\/docs(?:\/.*)?$/i.test(apiRoot) || apiRoot === configured.origin)
            apiRoot = `${configured.origin}/api`;
        else
            apiRoot = apiRoot.replace(/\/v1(?:\/.*)?$/i, "");
        const base = apiRoot || `${configured.origin}/api`;
        const headers = { authorization: `Bearer ${provider.apiKey}`, accept: "application/json" };
        const action = params.action;
        if (action === "balance") {
            const response = await requestFetch(`${base}/v1/me`, { headers });
            const data = await response.json();
            if (!response.ok) throw new Error(String(data?.detail ?? `HTTP ${response.status}`));
            return { ...data, balance: data.balance, currency: "USD" };
        }
        if (action === "services") {
            const response = await requestFetch(`${base}/v1/products?include_out_of_stock=true`, { headers });
            const data = await response.json();
            if (!response.ok) throw new Error(String(data?.detail ?? `HTTP ${response.status}`));
            return { services: (Array.isArray(data) ? data : []).map(item => ({ ...item, service: item.id, name: item.name, description: item.description, provider_features: item.features, rate: item.your_price ?? item.base_price, currency: "USD", type: `${item.unit_label ?? "code"}\n${item.description ?? ""}`, quantity: 1, min: 1, max: Number(item.stock ?? 0), stock: Number(item.stock ?? 0), bulk_tiers: item.bulk_tiers ?? [], active: item.available !== false && Number(item.stock ?? 1) > 0 })) };
        }
        if (action === "add") {
            const idempotencyKey = String(params.reference ?? `YMAX-${Date.now()}-${Math.random().toString(36).slice(2)}`).slice(0, 64);
            const response = await requestFetch(`${base}/v1/orders`, { method: "POST", headers: { ...headers, "content-type": "application/json", "X-Idempotency-Key": idempotencyKey }, body: JSON.stringify({ product_id: Number(params.service), quantity: Math.max(1, Number(params.quantity ?? 1)) }) });
            const data = await response.json();
            if (!response.ok) {
                const message = `${String(data?.detail?.short ?? data?.detail ?? `HTTP ${response.status}`)} (HTTP ${response.status})`;
                throw isDefinitiveClientRejection(response.status) ? definitiveProviderRejection(message) : new Error(message);
            }
            return { ...data, order: data.id, providerStatus: data.status, items: data.items, idempotencyKey };
        }
        if (action === "status") {
            const response = await requestFetch(`${base}/v1/orders/${encodeURIComponent(params.order)}`, { headers });
            const data = await response.json();
            if (!response.ok) throw new Error(String(data?.detail ?? `HTTP ${response.status}`));
            return { ...data, order: data.id, status: data.status, remains: data.status === "delivered" ? 0 : 1, deliveryItems: Array.isArray(data.items) ? data.items : [] };
        }
        throw new Error(`إجراء Akunding غير مدعوم: ${action}`);
    }
    if (provider.apiStyle === "megatec_basic" || /megatec-center\.com/i.test(provider.url ?? "")) return megatecRequest(provider, params);
    if (isPlusProvider(provider)) {
        const action = params.action === "add" ? "order" : params.action === "status" ? "order_status" : params.action;
        const payload = { action };
        if (params.service !== undefined)
            payload.service_id = Number(params.service);
        if (params.quantity !== undefined)
            payload.quantity = Number(params.quantity);
        if (params.link !== undefined)
            payload.link = params.link;
        if (params.order !== undefined)
            payload.order_number = Number(params.order);
        if (params.player_id !== undefined)
            payload.player_id = String(params.player_id);
        if (params.uid !== undefined)
            payload.uid = String(params.uid);
        if (params.game !== undefined)
            payload.game = String(params.game);
        if (params.providerFields && typeof params.providerFields === "object") {
            for (const [field, value] of Object.entries(params.providerFields)) {
                if (/^[A-Za-z][A-Za-z0-9_]{0,49}$/.test(field) && !["action", "service", "quantity", "link", "order", "key"].includes(field) && (typeof value === "string" || typeof value === "number")) payload[field] = String(value);
            }
        }
        const response = await requestFetch(provider.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${provider.apiKey}` }, body: JSON.stringify(payload) });
        const raw = await response.text();
        let data;
        try { data = JSON.parse(raw); } catch { throw new Error("استجابة API غير صالحة"); }
        if (!response.ok || data?.success === false || data?.error) {
            const message = `${String(data?.message ?? data?.error ?? `HTTP ${response.status}`)}${response.status ? ` (HTTP ${response.status})` : ""}`;
            throw isDefinitiveClientRejection(response.status) || (response.ok && (data?.success === false || data?.error)) ? definitiveProviderRejection(message) : new Error(message);
        }
        if (action === "balance")
            return { ...data, balance: data.balance ?? data.balance_usd, currency: data.currency ?? "USD" };
        if (action === "services")
            return { ...data, services: (data.services ?? []).map(item => ({ ...item, service: item.service ?? item.service_id, name: item.name ?? item.service_name, rate: item.rate ?? item.price_per_1000_usd, currency: item.currency ?? "USD" })) };
        if (action === "order")
            return { ...data, order: data.order ?? data.order_number ?? data.smm_order_id };
        if (action === "order_status")
            return { ...data, status: data.status, remains: data.remains ?? data.remaining };
        return data;
    }
    const { providerFields: nestedProviderFields, ...flatParams } = params;
    const body = new URLSearchParams({ key: provider.apiKey, ...(provider.type ? { type: provider.type } : {}), ...(provider.ip ? { ip: provider.ip } : {}), ...flatParams, ...(nestedProviderFields && typeof nestedProviderFields === "object" ? nestedProviderFields : {}) });
    const configuredUrl = String(provider.apiEndpoint ?? "").trim();
    const candidates = [...new Set([...(configuredUrl ? [configuredUrl] : []), ...providerApiCandidates(provider)])];
    const readOnlyProbe = params.action === "services" || params.action === "balance";
    let lastError = "لم يُرجع الموقع استجابة API صالحة";
    for (const candidate of candidates) {
        let response;
        let raw;
        try {
            response = await requestFetch(candidate, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json, text/plain, */*" }, body });
            raw = await response.text();
        }
        catch (error) {
            lastError = error instanceof Error ? error.message : "تعذر الاتصال بالموقع";
            if (readOnlyProbe) continue;
            throw error;
        }
        if (!response.ok) {
            const detail = raw.replace(/\s+/g, " ").trim().slice(0, 160);
            lastError = `HTTP ${response.status} من ${candidate}${detail ? `: ${detail}` : ""}`;
            if (readOnlyProbe || response.status === 404) continue;
            throw isDefinitiveClientRejection(response.status) ? definitiveProviderRejection(lastError) : new Error(lastError);
        }
        let data;
        try { data = JSON.parse(raw); }
        catch {
            lastError = /<html\b|<!doctype html/i.test(raw.slice(0, 500)) ? `الرابط ${candidate} أعاد صفحة موقع وليس استجابة API` : `الرابط ${candidate} لم يُرجع JSON صالحًا`;
            if (readOnlyProbe) continue;
            throw new Error(lastError);
        }
        const failureEnvelope = [data, data?.data, data?.result, data?.response].find(value => value && typeof value === "object" && (value.error || value.success === false || value.status === false || /^(?:error|failed|failure)$/i.test(String(value.status ?? ""))));
        if (failureEnvelope) {
            const error = failureEnvelope.error;
            lastError = String(typeof error === "string" ? error : error?.message ?? error?.detail ?? failureEnvelope.message ?? failureEnvelope.msg ?? failureEnvelope.detail ?? "رفض المزوّد طلب API");
            if (readOnlyProbe) continue;
            throw definitiveProviderRejection(lastError);
        }
        if (params.action === "services" && asList(data).length === 0) {
            lastError = `الرابط ${candidate} لم يُرجع قائمة خدمات معروفة`;
            continue;
        }
        provider.apiEndpoint = candidate;
        if (isPllusPro && params.action === "status") {
            return { ...data, status: normalizePllusProOrderStatus(data?.status), remains: data?.remains ?? data?.remaining };
        }
        return data;
    }
    throw new Error(`تعذرت مزامنة هذا الموقع عبر مسارات API المعتادة. ${lastError}`);
}
function asList(data) {
    const queue = [data];
    const visited = new Set();
    const wrapperKeys = ["services", "items", "products", "list", "records", "catalog", "data", "result", "response", "payload"];
    while (queue.length) {
        const value = queue.shift();
        if (Array.isArray(value)) return value;
        if (!value || typeof value !== "object" || visited.has(value)) continue;
        visited.add(value);
        for (const key of wrapperKeys) {
            const child = value[key];
            if (Array.isArray(child)) return child;
        }
        for (const key of wrapperKeys) {
            const child = value[key];
            if (child && typeof child === "object" && !Array.isArray(child)) {
                const entries = Object.values(child);
                const looksLikeServiceMap = entries.length > 0 && entries.every(item => item && typeof item === "object" && !Array.isArray(item)) && entries.some(item => ["id", "service", "service_id", "serviceid"].some(idKey => item[idKey] !== undefined));
                if (looksLikeServiceMap) return entries;
                queue.push(child);
            }
        }
    }
    return [];
}
function numberValue(value, fallback = 0) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }
function normalizeProviderRequirements(value) {
    const raw = Array.isArray(value) ? value : value ? [value] : [];
    const text = raw.map(item => typeof item === "object" ? (item.name ?? item.key ?? item.field ?? item.id ?? "") : String(item)).join(" ").toLowerCase();
    const fields = [];
    if (/player.?id|player.?uid|رقم اللاعب|ايدي اللاعب|معرف اللاعب|uid/.test(text)) fields.push("player_id");
    if (/zone|زون|منطقة/.test(text)) fields.push("zone_id");
    if (/email|e-mail|بريد|ايميل|إيميل/.test(text)) fields.push("email");
    if (/phone|mobile|هاتف|جوال|رقم الهاتف/.test(text)) fields.push("mobile");
    if (/server|سيرفر/.test(text)) fields.push("server_name");
    return fields.length ? [...new Set(fields)] : raw;
}
function serviceInstructions(service) {
    const providerNote = String(service?.providerNotes ?? "").trim();
    const value = /مباشر|direct|دقائق|minutes|ساعة|hour/i.test(providerNote) ? String(service?.providerRequirementText ?? "").trim() : providerNote;
    const localized = isAiActivationService(service) ? translateServiceDescription(value) : value;
    return localized && !/مباشر|direct|دقائق|minutes|ساعة|hour/i.test(localized) ? `\n\n📝︙ملاحظات المزود: ${escapeHtml(localized)}` : "";
}
function serviceUsageInstructions(service) {
    const stored = String(service?.providerUsageInstructions ?? service?.usageInstructions ?? "").trim();
    if (stored) return isAiActivationService(service) ? translateServiceDescription(stored) : stored;
    if (isCardService(service)) return "بعد استلام كود البطاقة، افتح التطبيق أو الموقع الخاص بالبطاقة، اختر استرداد أو Redeem، ثم أدخل الكود مرة واحدة. لا تشارك الكود مع أي شخص.";
    return "تأكد من إرسال أيدي اللاعب الصحيح والحقول المطلوبة كما تظهر في الرسالة. لا ترسل كلمة المرور أو أي بيانات غير مطلوبة. تنفيذ الشحن يعتمد على متطلبات المزود.";
}
function providerDescriptionBlock(service) {
    const aiOnly = isAiActivationService(service);
    const originalDescription = String(service?.description ?? "").trim();
    const translatedDescription = String(service?.descriptionAr ?? "").trim();
    const usableTranslatedDescription = translatedDescription && translatedDescription !== "لا توجد تفاصيل عربية متاحة لهذه الخدمة حاليًا." ? translatedDescription : "";
    const descriptionSource = usableTranslatedDescription || originalDescription;
    const translatedOrOriginal = aiOnly ? translateServiceDescription(descriptionSource) : descriptionSource;
    const descriptionText = translatedOrOriginal === "لا توجد تفاصيل عربية متاحة لهذه الخدمة حاليًا." ? originalDescription : translatedOrOriginal;
    const description = aiOnly ? conciseActivationDescription(descriptionText, 230) : descriptionText;
    const notes = String(service?.providerNotes ?? "").trim();
    const translatedNotesRaw = aiOnly ? translateServiceDescription(notes) : notes;
    const translatedNotes = aiOnly
        ? (translatedNotesRaw === "لا توجد تفاصيل عربية متاحة لهذه الخدمة حاليًا." ? "" : conciseActivationDescription(translatedNotesRaw, 120))
        : translatedNotesRaw;
    const uniqueParts = [description, translatedNotes].filter((part, index, list) => part && list.findIndex(item => item === part) === index);
    const combined = aiOnly ? conciseActivationDescription(uniqueParts.join("\n"), 260) : uniqueParts.join("\n");
    const text = combined ? `\n\n📝︙وصف الخدمة:\n\u200F${escapeHtml(combined)}` : "";
    const providerId = service?.providerId;
    if (providerId === undefined || providerId === null || String(providerId).trim() === "") return text;
    const provider = store.providers.find(item => String(item.id) === String(providerId));
    const providerName = provider?.name ? ` — ${escapeHtml(String(provider.name))}` : "";
    return `${text}\n\n🏷︙المزوّد: ${escapeHtml(String(providerId))}${providerName}`;
}
function hasProviderUsageInstructions(service) {
    const value = String(service?.providerUsageInstructions ?? "").trim();
    return Boolean(value);
}
function cardConfirmationMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const instructions = hasProviderUsageInstructions(service) ? `\n\n📖︙تعليمات الاستخدام:\n${escapeHtml(serviceUsageInstructions(service))}` : "";
    return `✅︙تم اختيار البطاقة بنجاح\n\n💳︙البطاقة: ${escapeHtml(service.name)}\n💰︙السعر: ${price}${user.currency?.symbol ?? "﷼ج"}${providerDescriptionBlock(service)}${instructions}\n\nاضغط «تأكيد الشراء» لإرسال طلب البطاقة إلى المزوّد، وسيصلك الكود بعد تجهيزها.`;
}
function serviceInstructionKeyboard(service, backCallback) {
    const rows = [];
    if (!isRashqService(service)) rows.push([{ text: "📖 تعليمات الاستخدام", callback_data: `service_instructions_${service.id}` }]);
    rows.push([{ text: "❌ إلغاء", callback_data: "cancel_rashq" }, { text: "🔙 رجوع", callback_data: backCallback }]);
    return { inline_keyboard: rows };
}
function isRashqService(service) {
    return ["telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "whatsapp", "snapchat", "kick", "najm", "other"].includes(String(service?.platform ?? "").toLowerCase());
}
function serviceBackCallback(service) {
    const platform = String(service?.platform ?? "").toLowerCase();
    const rashqCallback = rashqServiceBackCallback(service);
    if (rashqCallback) return rashqCallback;
    if (service?.programmingCategory && service?.providerId) return `programming_category_${service.programmingCategory}`;
    if (["telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "whatsapp", "snapchat", "kick"].includes(platform)) return `platform_${platform}`;
    if (platform === "games") return "games";
    if (platform === "cards") return "cards";
    if (platform === "subscriptions") return "digital_subscriptions";
    if (isGameService(service)) return "games";
    if (isCardService(service)) return "cards";
    if (isSubscriptionService(service)) return "digital_subscriptions";
    return "new_order";
}
function orderConfirmKeyboard(service, backCallback) {
    const rows = [[{ text: "✅ تأكيد وإرسال الطلب", callback_data: "confirm_provider_order" }]];
    if (!isRashqService(service)) rows.push([{ text: "📖 تعليمات الاستخدام", callback_data: `service_instructions_${service.id}` }]);
    rows.push([{ text: "🔙 رجوع", callback_data: backCallback }]);
    return { inline_keyboard: rows };
}
function cardConfirmationKeyboard() {
    return { inline_keyboard: [[{ text: "✅ تأكيد الشراء", callback_data: "confirm_provider_order" }], [{ text: "🔙 رجوع لخدمات البطاقات", callback_data: "cards" }]] };
}
function cardOrderConfirmKeyboard(service) {
    if (!hasProviderUsageInstructions(service)) return cardConfirmationKeyboard();
    return { inline_keyboard: [[{ text: "✅ تأكيد الشراء", callback_data: "confirm_provider_order" }], [{ text: "📖 قراءة التعليمات", callback_data: `service_instructions_${service.id}` }], [{ text: "🔙 رجوع لخدمات البطاقات", callback_data: "cards" }]] };
}
function subscriptionConfirmationKeyboard(service) {
    if (!hasProviderUsageInstructions(service)) return { inline_keyboard: [[{ text: "✅ تأكيد وإرسال الطلب", callback_data: "confirm_provider_order" }], [{ text: "🔙 رجوع للاشتراكات", callback_data: "digital_subscriptions" }]] };
    return { inline_keyboard: [[{ text: "✅ تأكيد وإرسال الطلب", callback_data: "confirm_provider_order" }], [{ text: "📖 قراءة التعليمات", callback_data: `service_instructions_${service.id}` }], [{ text: "🔙 رجوع للاشتراكات", callback_data: "digital_subscriptions" }]] };
}
async function testProvider(id) {
    const provider = providerOrThrow(id);
    try {
        let data;
        let balanceUnavailable = false;
        try { data = await providerRequest(provider, { action: "balance" }); }
        catch (balanceError) {
            const status = classifyProviderError(balanceError).status;
            if (status !== "request_rejected" && status !== "provider_error") throw balanceError;
            await providerRequest(provider, { action: "services" });
            balanceUnavailable = true;
            provider.healthProbe = "services";
        }
        if (!balanceUnavailable) provider.healthProbe = "balance";
        const balanceValue = data?.balance ?? data?.data?.balance;
        const currency = String(data?.currency ?? data?.data?.currency ?? provider.currency ?? "");
        if (!balanceUnavailable && balanceValue !== undefined && balanceValue !== null && Number.isFinite(Number(balanceValue))) {
            provider.balance = Number(balanceValue);
            await checkProviderBalanceAlert(provider, provider.balance, currency);
        }
        provider.currency = currency;
        await recordProviderHealthSuccess(provider);
        save();
        return { ...data, balanceUnavailable };
    }
    catch (error) {
        await recordProviderHealthFailure(provider, error, { always: true });
        throw error;
    }
}
async function syncProvider(id) {
    const provider = providerOrThrow(id);
    let data;
    try { data = await providerRequest(provider, { action: "services" }); }
    catch (error) { await recordProviderHealthFailure(provider, error, { always: true }); throw error; }
    const remote = asList(data);
    if (!remote.length)
        throw new Error("لم يرجع المزوّد أي خدمات أو أن صيغة الاستجابة غير معروفة");
    let added = 0;
    let updated = 0;
    let stockUpdated = 0;
    let disabledNew = 0;
    const seen = new Set();
    const catalogCurrency = normalizeProviderCurrency(data?.currency ?? data?.rate_currency ?? data?.currency_code) || normalizeProviderCurrency(provider.currency) || "USD";
    provider.currency = catalogCurrency;
    const remoteItemsPerServiceId = new Map();
    for (const item of remote) {
        const itemId = String(item.service ?? item.id ?? item.service_id ?? item.serviceId ?? item.serviceid ?? "");
        if (itemId) remoteItemsPerServiceId.set(itemId, (remoteItemsPerServiceId.get(itemId) ?? 0) + 1);
    }
    for (const item of remote) {
        const remoteId = String(item.service ?? item.id ?? item.service_id ?? item.serviceId ?? item.serviceid ?? "");
        const remoteVariantId = String(item.variantId ?? item.variant_id ?? "").trim();
        if (!remoteId)
            continue;
        seen.add(providerServiceIdentityKey(remoteId, remoteVariantId));
        const category = String(item.category ?? item.type ?? "");
        let existing = findProviderService(store.services, id, remoteId, remoteVariantId);
        if (!existing && remoteVariantId && remoteItemsPerServiceId.get(remoteId) === 1) {
            const legacyMatches = store.services.filter(service => String(service.providerId ?? "") === String(id) && String(service.providerServiceId ?? "") === remoteId && !String(service.providerVariantId ?? ""));
            if (legacyMatches.length === 1) {
                existing = legacyMatches[0];
                existing.providerVariantId = remoteVariantId;
            }
        }
        const providerDescription = String(item.name ?? item.service_name ?? item.serviceName ?? item.title ?? item.description ?? `خدمة ${remoteId}`).trim();
        if (!/[\p{L}\p{N}]/u.test(providerDescription)) {
            if (existing)
                existing.active = false;
            continue;
        }
        const remotePrice = numberValue(item.rate ?? item.price ?? item.cost ?? item.price_usd ?? item.price_per_1000 ?? item.pricePer1000 ?? item.rate_per_1000 ?? item.service_price ?? item.servicePrice ?? item.amount, -1);
        if (remotePrice < 0) {
            if (existing)
                existing.active = false;
            continue;
        }
        // ثبّت عملة الكتالوج كاملة؛ لا تغيّر عملة المزوّد داخل الحلقة حسب كل خدمة.
        const dhruProvider = isDhruProvider(provider);
        const serviceText = `${providerDescription} ${category} ${item.type ?? ""} ${item.service_name ?? ""} ${item.description ?? ""}`;
        const aiActivationSignal = /تفعيل\s*(?:الذكاء|ai)|ai[_\s-]*activation|activation\s*(?:chatgpt|gemini|canva|copilot)|ذكاء\s*اصطناعي/i.test(serviceText);
        const detectedPlatform = provider.scope === "ai_activation" ? "subscriptions" : classifyProviderService({ platform: item.platform ?? item.network ?? item.site, category, type: item.type, name: providerDescription, service: item.service_name });
        const knownGame = ["cards", "subscriptions"].includes(detectedPlatform) ? null : knownGameForService(item, providerDescription);
        const finalPlatform = knownGame ? "games" : detectedPlatform;
        if (blockedTelegramPlatforms.has(finalPlatform)) {
            if (existing)
                existing.active = false;
            continue;
        }
        if (finalPlatform === "games" && !knownGame) {
            if (existing) existing.active = false;
            continue;
        }
        // النسبة مستقلة حسب القسم: رشق، ألعاب، أو بطاقات/اشتراكات.
        const isGame = finalPlatform === "games";
        // لا تُعامل كل خدمات DHRU كتفعيلات ذكاء اصطناعي؛ قد يحتوي المزوّد
        // على اشتراكات برامج وخدمات برمجية عادية.
        const isAi = provider.scope === "ai_activation" || aiActivationSignal;
        const isDigital = ["cards", "subscriptions"].includes(finalPlatform);
        const isRashq = provider.scope === "rashq" || provider.scope === "free_rashq" || (!isGame && !isAi && !isDigital);
        const providerPriceUnit = item.pricing_mode ?? item.pricingMode ?? item.rate_unit ?? item.rateUnit ?? item.rate_type ?? item.rateType ?? item.price_unit ?? item.priceUnit ?? item.price_type ?? item.priceType ?? item.price_basis ?? item.priceBasis ?? item.billing_type ?? item.billingType ?? item.billing_unit ?? item.billingUnit ?? item.charge_type ?? item.chargeType ?? item.charge_model ?? item.chargeModel;
        const hasPerThousandPriceField = ["price_per_1000", "pricePer1000", "rate_per_1000"].some(key => item[key] !== undefined && item[key] !== null && item[key] !== "");
        const pricingMode = resolveProviderPricingMode({ explicitMode: providerPriceUnit ?? (hasPerThousandPriceField ? "per_1000" : ""), platform: finalPlatform, aiActivation: isAi, telegramPackage: isTelegramPackageService({ platform: finalPlatform, category, serviceType: item.type, name: providerDescription, description: item.description ?? item.full_description ?? item.details }), providerScope: provider.scope ?? "" });
        const markupPercent = isGame ? store.gameMarkupPercent : isAi ? store.aiMarkupPercent : isDigital ? store.digitalMarkupPercent : isRashq ? store.markupPercent : 0;
        const itemCurrency = normalizeProviderCurrency(item.currency ?? item.rate_currency ?? item.currency_code) || catalogCurrency;
        const remotePriceBase = providerRateToBase(remotePrice, { currency: itemCurrency });
        const calculatedPriceBase = roundServicePrice(remotePriceBase * (1 + markupPercent / 100));
        const rawRequirements = item.required_fields ?? item.requiredFields ?? item.parameters ?? item.params ?? item.inputs ?? item.fields ?? [];
        const { value: stock, known: stockKnown } = providerStockInfo(item);
        if (existing && (Number(existing.stock ?? 0) !== stock || (existing.stockKnown !== false) !== stockKnown)) stockUpdated++;
        const previousStock = existing ? Number(existing.stock) : NaN;
        const stockDecreased = existing && Number.isFinite(previousStock) && stock < previousStock;
        const lowStock = isAi && stockKnown && stock <= LOW_STOCK_ALERT_THRESHOLD;
        const lowStockAlertSent = lowStock ? existing?.lowStockAlertSent === true : false;
        const outOfStock = isAi && stockKnown && stock === 0 && stockDecreased;
        const outOfStockAlertSent = outOfStock ? existing?.outOfStockAlertSent === true : false;
        if (outOfStock && !outOfStockAlertSent) {
            if (existing) {
                existing.lowStockAlertSent = true;
                existing.outOfStockAlertSent = true;
            }
            void notifyLowStock(provider, { name: providerDescription }, stock, true);
        }
        else if (lowStock && stockDecreased && !lowStockAlertSent) {
            if (existing) existing.lowStockAlertSent = true;
            void notifyLowStock(provider, { name: providerDescription }, stock);
        }
        const bulkTiers = Array.isArray(item.bulk_tiers) ? item.bulk_tiers.map(tier => { const tierPrice = numberValue(tier.your_unit_price ?? tier.unit_price ?? tier.price, -1); return { minQty: Math.max(1, Math.floor(numberValue(tier.min_qty ?? tier.min ?? tier.minimum, 1))), unitPriceBase: tierPrice >= 0 ? roundServicePrice(providerRateToBase(tierPrice, { currency: itemCurrency }) * (1 + markupPercent / 100)) : 0 }; }).filter(tier => tier.unitPriceBase > 0).sort((a, b) => a.minQty - b.minQty) : [];
        const providerDescriptionText = String(item.description ?? item.provider_description ?? item.full_description ?? item.fullDescription ?? item.details ?? item.service_description ?? item.serviceDescription ?? item.features ?? item.provider_features ?? providerDescription).trim();
        const providerFeatures = String(item.features ?? item.provider_features ?? item.notes ?? item.provider_notes ?? "").trim();
        const providerStatus = String(item.status ?? "").toLowerCase();
        const explicitlyUnavailable = item.active === false || item.available === false || ["disabled", "unavailable", "out_of_stock", "sold_out"].includes(providerStatus);
        const availability = providerServiceAvailability({ existing, stockKnown, stock, explicitlyUnavailable });
        const providerAvailable = availability.providerAvailable;
        // أي خدمة جديدة تُستورد بحالة ❌ حتى يراجعها الأدمن ويفعّلها يدويًا.
        // عند المزامنة التالية نحافظ على اختيار الأدمن للخدمات الموجودة مسبقًا.
        const manuallyDisabled = availability.manuallyDisabled;
        const descriptionAr = existing?.description === providerDescriptionText && hasArabicTranslation(existing?.descriptionAr) ? existing.descriptionAr : translateServiceDescription(providerDescriptionText);
        const priceLocked = existing?.priceLocked === true;
        const programmingCategory = dhruProvider ? classifyProgrammingCategory({ category, type: item.type, name: providerDescription, description: providerDescriptionText, service: item.service_name }) : (existing?.programmingCategory ?? "other");
        const inProviderScope = providerServiceInScope({ platform: finalPlatform, providerId: id }, provider);
        const payload = { platform: finalPlatform, freeService: provider.freeServices === true || provider.scope === "free_rashq" || existing?.freeService === true, scopeDisabled: !inProviderScope, programmingCategory, gameKey: knownGame?.[0] ?? (String(item.game_key ?? item.game ?? "") || undefined), requiredFields: normalizeProviderRequirements(rawRequirements), providerRequirementText: String(item.provider_requirement_text ?? item.requirement ?? item.required_text ?? "").trim(), providerNotes: [String(item.provider_notes ?? item.notes ?? item.note ?? "").trim(), providerFeatures].filter(Boolean).join("\n"), providerUsageInstructions: String(item.usage_instructions ?? item.usageInstructions ?? item.instructions ?? item.usage ?? item.how_to_use ?? "").trim(), name: normalizeImportedServiceName(providerDescription, finalPlatform), description: providerDescriptionText, descriptionAr, quantity: finalPlatform === "games" ? gamePackageQuantity({ name: providerDescription, quantity: item.quantity ?? item.amount }) : 1, price: priceLocked ? existing.price : calculatedPriceBase, priceBase: priceLocked ? (existing.priceBase ?? existing.price) : calculatedPriceBase, rateBase: remotePriceBase, providerPrice: remotePrice, providerPriceBase: remotePriceBase, markupPercent, providerCurrency: itemCurrency, bulkTiers, stock, stockKnown, lowStockAlertSent: lowStock, outOfStockAlertSent: outOfStock, priceLocked, markupLocked: existing?.markupLocked === true, manualDisabled: manuallyDisabled, active: inProviderScope ? availability.active : false, providerId: id, providerServiceId: remoteId, providerVariantId: remoteVariantId, category, min: Math.max(1, Math.floor(numberValue(item.min ?? item.minimum, 1))), max: isAi ? (stockKnown ? stock : Math.max(1, Math.floor(numberValue(item.max ?? item.maximum, 1)))) : (stock > 0 ? stock : Math.floor(numberValue(item.max ?? item.maximum, 0))), rate: remotePrice, serviceType: String(item.type ?? "") };
        payload.pricingMode = pricingMode;
        if (existing) {
            Object.assign(existing, payload);
            enforceServiceMarginGuard(existing);
            updated++;
        }
        else {
            const importedService = { id: (store.services.at(-1)?.id ?? 0) + 1, ...payload };
            enforceServiceMarginGuard(importedService);
            store.services.push(importedService);
            added++;
            disabledNew++;
        }
    }
    for (const service of store.services) {
        if (service.providerId !== id || !service.providerServiceId || seen.has(providerServiceIdentityKey(service.providerServiceId, service.providerVariantId))) continue;
        // لا نعطّل ألعابًا جُلبت سابقًا إذا غابت مؤقتًا من استجابة المزوّد؛
        // قد تكون الاستجابة مقسّمة أو ناقصة، ويجب ألا تختفي باقات المستخدمين.
        if (service.platform === "games" || isGameService(service)) continue;
        service.active = false;
    }
    auditServiceMargins();
    provider.lastSyncAt = new Date().toISOString();
    provider.lastError = undefined;
    await recordProviderHealthSuccess(provider);
    save();
    return { total: remote.length, added, updated, stockUpdated, disabledNew };
}
let providerSyncInProgress = false;
async function syncAllProviders() {
    if (providerSyncInProgress) return [];
    providerSyncInProgress = true;
    try {
        const results = [];
        // مزوّدو DHRU للبرمجة تُدار خدماتهم يدويًا فقط؛ لا تُعاد مزامنتهم
        // تلقائيًا حتى لا تتغير قائمة الأدوات أو ترتيبها دون مراجعة الأدمن.
        for (const provider of store.providers.filter(item => item.active && !isDhruProvider(item))) {
            try {
                const result = await syncProvider(provider.id);
                results.push({ provider: provider.name, ...result });
                console.log(`[Provider sync] ${provider.name}: ${result.added} added, ${result.updated} updated, ${result.stockUpdated ?? 0} stock values refreshed`);
            }
            catch (error) {
                provider.lastError = error instanceof Error ? error.message : "خطأ غير معروف";
                save();
                console.error(`[Provider sync] ${provider.name} failed: ${provider.lastError}`);
            }
        }
        return results;
    }
    finally {
        providerSyncInProgress = false;
    }
}
let providerHealthCheckInProgress = false;
async function checkAllProviderHealth() {
    if (providerHealthCheckInProgress) return;
    providerHealthCheckInProgress = true;
    try {
        for (const provider of store.providers.filter(item => item.active !== false)) {
            try { await testProvider(provider.id); }
            catch (error) { console.warn(`[Provider health] ${provider.name} unavailable: ${error instanceof Error ? error.message : "unknown error"}`); }
        }
    }
    finally { providerHealthCheckInProgress = false; }
}
async function createProviderOrder(service, link, quantity, providerFields = {}, maxProviderCostBase = Number.POSITIVE_INFINITY) {
    if (!service.providerId || !service.providerServiceId)
        throw new Error("هذه الخدمة غير مرتبطة بمزوّد API");
    const provider = providerOrThrow(service.providerId);
    const isDhru = isDhruProvider(provider);
    const isMegatec = provider.apiStyle === "megatec_basic" || /megatec-center\.com/i.test(provider.url ?? "");
    const isAkunding = isAkundingProvider(provider);
    const isPandora = isPandoraProvider(provider);
    const reference = `YMAX-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`.slice(0, 46);
    const inputKind = serviceInputKind(service);
    const digitalCard = isCardService(service);
    const megatecPayload = { action: "add", service: service.providerServiceId, reference, ...(digitalCard ? {} : providerFields) };
    if (!digitalCard && inputKind === "game_id") megatecPayload.player_id = providerFields.player_id ?? link;
    else if (!digitalCard && inputKind === "email") megatecPayload.email = providerFields.email ?? link;
    else if (!digitalCard && (inputKind !== "link" || requiredProviderFields(service).length > 0)) megatecPayload.link = providerFields.link ?? link;
    if (inputKind !== "game_id") megatecPayload.quantity = String(quantity);
    const data = isDhru
        ? await providerRequest(provider, { action: "add", service: service.providerServiceId, ...(digitalCard ? {} : { link }), quantity: String(quantity), providerFields: digitalCard ? {} : providerFields, reference })
        : isMegatec
        ? await providerRequest(provider, megatecPayload)
        : isPandora
            ? await providerRequest(provider, { action: "add", service: service.providerServiceId, variantId: service.providerVariantId, quantity: String(quantity), reference, maxProviderCostBase })
            : isAkunding
                ? await providerRequest(provider, { action: "add", service: service.providerServiceId, quantity: String(quantity), reference })
                : await providerRequest(provider, { action: "add", service: service.providerServiceId, ...(!digitalCard && (inputKind === "game_id" || requiredProviderFields(service).length > 1) ? { providerFields } : {}), ...(digitalCard ? {} : { link }), quantity: String(quantity) });
    const remoteOrderId = String(data?.order ?? data?.order_id ?? data?.orderid ?? data?.data?.order ?? data?.data?.order_id ?? data?.data?.orderid ?? data?.result?.order ?? data?.result?.order_id ?? data?.result?.orderid ?? "");
    if (!remoteOrderId) {
        const message = String(data?.error ?? data?.message ?? "لم يرجع المزوّد رقم الطلب");
        const explicitFailure = data?.error || data?.success === false || data?.status === false || /^(?:error|failed|failure)$/i.test(String(data?.status ?? ""));
        throw explicitFailure ? definitiveProviderRejection(message) : Object.assign(new Error(message), { providerOutcomeUnknown: true });
    }
    return { provider, remoteOrderId, response: data };
}
async function createProviderOrderWithFallback(service, link, quantity, providerFields, customerPrice) {
    const primaryProvider = store.providers.find(item => String(item.id) === String(service.providerId));
    const primaryCost = providerCostForService(service, quantity);
    const primaryCanRun = primaryProvider && primaryProvider.active !== false && primaryProvider.healthStatus !== "unavailable" && (service.freeService === true || primaryCost <= Number(customerPrice) + 1e-8);
    let firstDefinitiveError;
    if (primaryCanRun) {
        try {
            const result = await createProviderOrder(service, link, quantity, providerFields, customerPrice);
            await recordProviderHealthSuccess(primaryProvider);
            return { ...result, serviceUsed: service, fallbackUsed: false };
        }
        catch (error) {
            await recordProviderHealthFailure(primaryProvider, error);
            if (!isSafeProviderFailoverError(error)) throw error;
            firstDefinitiveError = error;
        }
    }
    const alternatives = findProviderFallbacks({ primary: service, services: store.services, providers: store.providers, quantity, customerPrice, providerCostFor: providerCostForService });
    for (const alternative of alternatives) {
        try {
            const result = await createProviderOrder(alternative.service, link, quantity, providerFields, customerPrice);
            await recordProviderHealthSuccess(alternative.provider);
            return { ...result, serviceUsed: alternative.service, fallbackUsed: true, originalProviderId: service.providerId };
        }
        catch (error) {
            await recordProviderHealthFailure(alternative.provider, error);
            if (!isSafeProviderFailoverError(error)) throw error;
            firstDefinitiveError ??= error;
        }
    }
    if (service.freeService !== true && !primaryCanRun && primaryCost > Number(customerPrice) + 1e-8) {
        enforceServiceMarginGuard(service);
        save();
        throw new Error("تم إيقاف الطلب لحماية رصيدك؛ تكلفة المزوّد أعلى من السعر ولا يوجد مزوّد بديل مطابق بسعر مربح.");
    }
    if (!primaryCanRun && !firstDefinitiveError) throw new Error("المزوّد الأساسي غير متاح حاليًا ولا يوجد مزوّد بديل مطابق صالح للطلب.");
    throw firstDefinitiveError ?? new Error("تعذر تنفيذ الطلب لدى المزوّدين المتاحين.");
}
function extractProviderDeliveryCode(value) {
    if (!value || typeof value !== "object") return "";
    const keys = ["code", "voucher", "voucher_code", "serial", "pin", "gift_code", "card_code", "coupon", "delivery_code", "digital_code"];
    for (const key of keys) {
        const candidate = value[key] ?? value.data?.[key] ?? value.result?.[key];
        if (typeof candidate === "string" && candidate.trim().length >= 4) return candidate.trim();
    }
    for (const child of [value.data, value.result, value.order]) {
        const nested = extractProviderDeliveryCode(child);
        if (nested) return nested;
    }
    return "";
}
async function providerOrderStatus(order) {
    if (!order.providerId || !order.providerOrderId) throw new Error("الطلب غير مرتبط بمزوّد");
    const provider = providerOrThrow(order.providerId);
    const result = await providerRequest(provider, { action: "status", order: order.providerOrderId });
    const deliveredCode = extractProviderDeliveryCode(result);
    if (deliveredCode) order.deliveryCode = deliveredCode;
    const deliveryItems = extractProviderDeliveryItems(result);
    if (deliveryItems.length) order.deliveryItems = deliveryItems;
    return result;
}
function sendResellerApiJson(response, statusCode, payload) {
    if (response.writableEnded) return;
    const body = JSON.stringify(payload);
    response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    response.end(body);
}
async function parseResellerApiRequest(request) {
    const chunks = [];
    let total = 0;
    for await (const chunk of request) {
        total += chunk.length;
        if (total > 32 * 1024) throw Object.assign(new Error("Request body is too large"), { statusCode: 413 });
        chunks.push(chunk);
    }
    try { return parseResellerApiBody(Buffer.concat(chunks).toString("utf8"), String(request.headers["content-type"] ?? "")); }
    catch (error) {
        const unsupported = /Unsupported Content-Type/i.test(error instanceof Error ? error.message : "");
        throw Object.assign(error instanceof Error ? error : new Error("Invalid request body"), { statusCode: unsupported ? 415 : 400 });
    }
}
function resellerApiMarkup(client) {
    const value = Number(client?.markupPercent ?? 0);
    return Number.isFinite(value) ? Math.max(0, Math.min(500, value)) : 0;
}
function resellerApiClientForUser(userId) {
    return store.resellerApiClients.find(client => Number(client.userId) === Number(userId)) ?? null;
}
function selfRegisterResellerApiClient(userId) {
    const existing = resellerApiClientForUser(userId);
    if (existing) return { client: existing, key: null, created: false };
    const credential = createResellerApiCredential();
    const client = {
        id: store.resellerApiClients.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0) + 1,
        userId: Number(userId),
        keyHash: credential.keyHash,
        keyPrefix: credential.keyPrefix,
        active: true,
        markupPercent: 0,
        selfRegistered: true,
        createdAt: new Date().toISOString(),
    };
    store.resellerApiClients.push(client);
    try { save(); }
    catch (error) {
        store.resellerApiClients = store.resellerApiClients.filter(item => item !== client);
        throw error;
    }
    return { client, key: credential.key, created: true };
}
function rotateSelfRegisteredResellerApiKey(userId) {
    const client = resellerApiClientForUser(userId);
    if (!client || client.active !== true) return null;
    const credential = createResellerApiCredential();
    const oldHash = client.keyHash;
    const oldPrefix = client.keyPrefix;
    const oldRotatedAt = client.lastKeyRotatedAt;
    client.keyHash = credential.keyHash;
    client.keyPrefix = credential.keyPrefix;
    client.lastKeyRotatedAt = new Date().toISOString();
    try { save(); }
    catch (error) {
        client.keyHash = oldHash;
        client.keyPrefix = oldPrefix;
        if (oldRotatedAt === undefined) delete client.lastKeyRotatedAt;
        else client.lastKeyRotatedAt = oldRotatedAt;
        throw error;
    }
    return { client, key: credential.key };
}
async function showSelfServiceResellerApiKey(chatId, userId, messageId = null) {
    const respond = (text, keyboard = { inline_keyboard: [] }) => messageId ? editMessage(chatId, messageId, text, keyboard) : send(chatId, text, keyboard);
    if (Number(chatId) !== Number(userId)) return respond("🔐 لحماية مفتاحك، افتح المحادثة الخاصة مع البوت ثم اضغط «🌐 ربط API» أو أرسل /api.");
    const user = store.users[String(userId)];
    if (!user || user.banned) return respond("⚠️ لا يمكن تفعيل API لهذا الحساب حاليًا.");
    const existing = resellerApiClientForUser(userId);
    if (existing) {
        if (existing.active !== true) return respond("⛔ مفتاح API لهذا الحساب موقوف من الإدارة. تواصل مع مالك البوت لإعادة تفعيله.");
        const markup = resellerApiMarkup(existing);
        const priceText = markup === 0 ? "نفس أسعار البوت دون زيادة." : `أسعار البوت مع هامش ${formatNumber(markup, 2)}% لهذا الحساب.`;
        return respond(`🌐 واجهة API جاهزة\n\n📍 المسار: <code>POST https://YOUR-DOMAIN/api/v2</code>\n🔑 بادئة مفتاحك: <code>${escapeHtml(existing.keyPrefix ?? "ymx_live_")}…</code>\n💰 التسعير: ${priceText}\n💳 الطلبات تخصم من رصيد حسابك الحالي في البوت. اشحن الحساب بالطريقة المعتادة قبل إرسال الطلبات.\n\nلأسباب أمنية لا يمكن عرض المفتاح المحفوظ مرة ثانية. إذا فقدته اضغط «تدوير المفتاح» لإصدار مفتاح جديد وإبطال القديم.`, { inline_keyboard: [[{ text: "🔄 تدوير المفتاح", callback_data: "reseller_api_self_rotate_confirm" }]] });
    }
    try {
        const issued = selfRegisterResellerApiClient(userId);
        return respond(`✅ تم تفعيل API لحسابك مباشرة.\n\n📍 المسار: <code>POST https://YOUR-DOMAIN/api/v2</code>\n🔑 مفتاح API الخاص بك (احفظه الآن، يظهر مرة واحدة فقط):\n<code>${issued.key}</code>\n\n💰 الأسعار مطابقة لأسعار البوت دون زيادة افتراضية.\n💳 الطلبات تخصم من رصيد حسابك الحالي في البوت.\n\nأرسل طلبات POST بصيغة form أو JSON، مع إحدى العمليات: <code>services</code> أو <code>balance</code> أو <code>add</code> أو <code>status</code>. لكل طلب جديد أرسل <code>ref</code> فريدًا لمنع تكرار التنفيذ.`, { inline_keyboard: [] });
    }
    catch (error) {
        console.error("Self-service reseller API key issuance failed:", error instanceof Error ? error.message : "storage error");
        return respond("⚠️ تعذر حفظ مفتاح API الآن. حاول مرة أخرى لاحقًا أو تواصل مع الدعم.");
    }
}
function touchResellerApiClient(client) {
    const now = Date.now();
    const previous = Date.parse(client.lastUsedAt ?? "");
    if (!Number.isFinite(previous) || now - previous >= 60_000) {
        client.lastUsedAt = new Date(now).toISOString();
        save();
    }
}
function resellerApiPriceBase(service, quantity, client) {
    const base = serviceCostInBase(service, quantity);
    return roundServicePrice(base * (1 + resellerApiMarkup(client) / 100));
}
function resellerApiRateBase(service, client) {
    const mode = serviceBillingMode(service);
    const base = mode === "per_1000" ? servicePriceInBase(service) : mode === "per_unit" ? serviceUnitPriceInBase(service, 1) : serviceCostInBase(service, 1);
    return roundServicePrice(base * (1 + resellerApiMarkup(client) / 100));
}
function resellerApiEligibleServices() {
    return store.services.filter(service => {
        if (service.active !== true || service.inventoryFulfillment || !service.providerId || !service.providerServiceId) return false;
        const provider = store.providers.find(item => String(item.id) === String(service.providerId));
        return Boolean(provider && provider.active !== false && Number.isFinite(resellerApiRateBase(service, { markupPercent: 0 })) && resellerApiRateBase(service, { markupPercent: 0 }) > 0);
    });
}
function resellerApiServicePayload(service, client) {
    const mode = serviceBillingMode(service);
    const min = mode === "fixed" ? 1 : Math.max(1, Math.floor(Number(service.min) || 1));
    const max = mode === "fixed" ? 1 : Math.max(min, Math.floor(Number(service.max) || 1_000_000));
    const baseRate = resellerApiRateBase(service, client);
    return {
        service: Number(service.id),
        name: String(service.name ?? `Service ${service.id}`),
        type: mode === "per_1000" ? "Default" : mode === "per_unit" ? "Per unit" : "Fixed",
        category: String(service.category ?? service.platform ?? "other"),
        rate: Number((baseRate / SOUTH_YER_PER_USD).toFixed(6)),
        min,
        max,
        description: String(service.description ?? "").slice(0, 500),
    };
}
function resellerApiClientByIdempotency(clientId, ref) {
    return store.resellerApiRequestRefs.find(entry => Number(entry.clientId) === Number(clientId) && entry.ref === ref);
}
function resellerApiFingerprint(clientId, serviceId, quantity, link) {
    return createHash("sha256").update(`${clientId}\n${serviceId}\n${quantity}\n${link}`, "utf8").digest("hex");
}
async function withResellerApiClientLock(clientId, operation) {
    const previous = resellerApiOrderLocks.get(clientId) ?? Promise.resolve();
    let release;
    const gate = new Promise(resolveGate => { release = resolveGate; });
    const tail = previous.then(() => gate);
    resellerApiOrderLocks.set(clientId, tail);
    await previous;
    try { return await operation(); }
    finally {
        release();
        if (resellerApiOrderLocks.get(clientId) === tail) resellerApiOrderLocks.delete(clientId);
    }
}
function resellerApiStatus(status) {
    const value = String(status ?? "pending").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (["completed", "complete", "delivered", "success", "successful", "done"].includes(value)) return "Completed";
    if (["failed", "error"].includes(value)) return "Failed";
    if (["cancelled", "canceled"].includes(value)) return "Canceled";
    if (["partial", "partially_completed"].includes(value)) return "Partial";
    if (["processing", "in_progress", "inprogress"].includes(value)) return "In progress";
    return "Pending";
}
async function resellerApiPlaceOrder(client, body, user) {
    const serviceId = Number(body.service);
    const service = resellerApiEligibleServices().find(item => Number(item.id) === serviceId);
    if (!Number.isSafeInteger(serviceId) || !service) return { statusCode: 400, payload: resellerApiError("Service is unavailable", "service_unavailable") };
    const mode = serviceBillingMode(service);
    const quantity = body.quantity === undefined || body.quantity === "" ? 1 : Number(body.quantity);
    if (!Number.isSafeInteger(quantity) || quantity < 1) return { statusCode: 400, payload: resellerApiError("Quantity must be a positive integer", "invalid_quantity") };
    const min = mode === "fixed" ? 1 : Math.max(1, Math.floor(Number(service.min) || 1));
    const max = mode === "fixed" ? 1 : Math.max(min, Math.floor(Number(service.max) || 1_000_000));
    if (quantity < min || quantity > max) return { statusCode: 400, payload: resellerApiError(`Quantity must be between ${min} and ${max}`, "quantity_out_of_range") };
    const requiredFields = requiredProviderFields(service);
    const inputValues = { ...body };
    let link = String(body.link ?? "").trim();
    if (!link && (body.player_id || body.uid || body.zone_id)) {
        const fields = requiredFields.length ? requiredFields : ["player_id", ...(body.zone_id ? ["zone_id"] : [])];
        if (fields.length <= 1) link = String(inputValues[fields[0] ?? "player_id"] ?? body.player_id ?? body.uid ?? "").trim();
        else link = fields.map(field => `${field}=${String(inputValues[field] ?? (field === "player_id" ? body.player_id ?? body.uid : "")).trim()}`).join("\n");
    }
    const digitalCard = isCardService(service);
    if (digitalCard) link = "digital_card";
    else if (!link || !validServiceInput(service, link)) return { statusCode: 400, payload: resellerApiError("A valid link or service data is required", "invalid_link") };
    const providerFields = digitalCard ? {} : parseProviderFields(service, link);
    const ref = String(body.ref ?? "").trim() || String(body.idempotency_key ?? "").trim();
    if (ref && !/^[A-Za-z0-9_.:-]{1,128}$/.test(ref)) return { statusCode: 400, payload: resellerApiError("ref must contain 1-128 letters, digits, dots, underscores, colons, or hyphens", "invalid_ref") };
    const fingerprint = resellerApiFingerprint(client.id, serviceId, quantity, link);
    return withResellerApiClientLock(Number(client.id), async () => {
        if (ref) {
            const previous = resellerApiClientByIdempotency(client.id, ref);
            if (previous) {
                if (previous.fingerprint !== fingerprint) return { statusCode: 409, payload: resellerApiError("This ref was already used for a different request", "idempotency_conflict") };
                if (previous.status === "completed" && previous.orderId) return { statusCode: 200, payload: { order: Number(previous.orderId) } };
                return { statusCode: 409, payload: resellerApiError("This ref was already received; do not submit it again. Contact support if it remains unresolved.", "duplicate_ref") };
            }
        }
        const recentDuplicate = !ref && store.orders.find(order => Number(order.apiClientId) === Number(client.id) && order.apiFingerprint === fingerprint && Date.now() - Date.parse(order.createdAt ?? "") < 5_000);
        if (recentDuplicate) return { statusCode: 200, payload: { order: Number(recentDuplicate.id) } };
        if (activeProviderOrderUsers.has(Number(client.userId))) return { statusCode: 409, payload: resellerApiError("Another order for this account is currently being submitted; retry with the same ref shortly.", "account_busy") };
        if (!digitalCard && serviceInputKind(service) === "game_id") {
            const gameProvider = store.providers.find(item => String(item.id) === String(service.providerId));
            const isMegatec = gameProvider?.apiStyle === "megatec_basic" || /megatec-center\.com/i.test(gameProvider?.url ?? "");
            if (!isMegatec) {
                try { await verifyGamePlayer(service, link); }
                catch { return { statusCode: 400, payload: resellerApiError("The game player ID could not be verified", "invalid_player") }; }
            }
        }
        const cost = resellerApiPriceBase(service, quantity, client);
        if (!Number.isFinite(cost) || cost <= 0) return { statusCode: 400, payload: resellerApiError("Service price is invalid", "invalid_price") };
        if (Number(user.balance) + 1e-8 < cost) return { statusCode: 402, payload: resellerApiError("Insufficient account balance", "insufficient_balance") };
        const idempotency = ref ? { clientId: Number(client.id), ref, fingerprint, status: "processing", createdAt: new Date().toISOString() } : null;
        if (idempotency) {
            const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
            store.resellerApiRequestRefs = store.resellerApiRequestRefs.filter(entry => Date.parse(entry.createdAt ?? "") >= cutoff).slice(-5000);
            store.resellerApiRequestRefs.push(idempotency);
        }
        const provider = store.providers.find(item => String(item.id) === String(service.providerId));
        const order = {
            id: (store.orders.at(-1)?.id ?? 0) + 1,
            userId: Number(client.userId),
            serviceId: service.id,
            platform: service.platform,
            providerId: service.providerId,
            providerOrderId: null,
            providerServiceId: service.providerServiceId,
            providerVariantId: service.providerVariantId ?? "",
            link,
            quantity,
            cost,
            providerCost: providerCostForService(service, quantity),
            status: "submitting",
            remains: quantity,
            apiClientId: Number(client.id),
            ...(ref ? { apiRef: ref } : {}),
            apiFingerprint: fingerprint,
            createdAt: new Date().toISOString(),
        };
        const previousBalance = Number(user.balance);
        const previousSpending = Number(user.spending ?? 0);
        const previousBalanceLogCount = store.balanceLogs.length;
        user.balance = roundMoney(previousBalance - cost);
        user.spending = roundMoney(previousSpending + cost);
        logBalance(client.userId, cost, "debit", `طلب API للموزّع #${client.id} للخدمة ${service.name}`, null);
        store.orders.push(order);
        if (idempotency) idempotency.orderId = order.id;
        try { save(); }
        catch (error) {
            user.balance = previousBalance;
            user.spending = previousSpending;
            store.orders = store.orders.filter(item => item !== order);
            store.balanceLogs.splice(previousBalanceLogCount);
            if (idempotency) store.resellerApiRequestRefs = store.resellerApiRequestRefs.filter(entry => entry !== idempotency);
            console.error("Reseller API reservation could not be persisted:", error instanceof Error ? error.message : "storage error");
            return { statusCode: 500, payload: resellerApiError("Could not safely save the order; no provider request was sent", "storage_error") };
        }
        let result;
        activeProviderOrderUsers.add(Number(client.userId));
        try {
            result = await createProviderOrderWithFallback(service, link, quantity, providerFields, cost);
        }
        catch (error) {
            const errorMessage = String(error instanceof Error ? error.message : "provider_error");
            const knownPreflightFailure = /تم إيقاف الطلب لحماية رصيدك|المزوّد الأساسي غير متاح حاليًا ولا يوجد مزوّد بديل|غير مرتبطة بمزوّد|غير مرتبطة بمزوّد API/i.test(errorMessage);
            const unknownOutcome = Boolean(error?.providerOutcomeUnknown) || (!error?.definitiveProviderRejection && !knownPreflightFailure);
            order.status = unknownOutcome ? "submission_unknown" : "failed";
            order.providerError = errorMessage.slice(0, 240);
            if (idempotency) idempotency.status = unknownOutcome ? "unknown" : "failed";
            client.lastUsedAt = new Date().toISOString();
            try { save(); }
            catch (saveError) { console.error("Reseller API failure state could not be persisted:", saveError instanceof Error ? saveError.message : "storage error"); }
            if (!unknownOutcome) {
                try { await maybeRefundFailedOrder(order); }
                catch (refundError) { console.error("Reseller API refund notification failed:", refundError instanceof Error ? refundError.message : "refund error"); }
            }
            const code = unknownOutcome ? "provider_outcome_unknown" : "provider_rejected";
            return { statusCode: unknownOutcome ? 503 : 502, payload: resellerApiError(unknownOutcome ? "Provider outcome is unknown; do not retry this request with the same order data until it is reviewed." : "The upstream provider rejected the order; the account balance was refunded.", code) };
        }
        finally { activeProviderOrderUsers.delete(Number(client.userId)); }
        order.providerId = result.provider?.id ?? service.providerId;
        order.providerServiceId = result.serviceUsed?.providerServiceId ?? service.providerServiceId;
        order.providerVariantId = result.serviceUsed?.providerVariantId ?? service.providerVariantId ?? "";
        order.providerOrderId = result.remoteOrderId;
        order.fallbackFromProviderId = result.fallbackUsed ? service.providerId : null;
        order.deliveryCode = extractProviderDeliveryCode(result.response);
        order.deliveryItems = extractProviderDeliveryItems(result.response);
        order.status = String(result.response?.status ?? result.response?.data?.status ?? "pending");
        const providerRemains = Number(result.response?.remains ?? result.response?.remaining ?? quantity);
        order.remains = Number.isFinite(providerRemains) ? Math.max(0, providerRemains) : quantity;
        order.providerCost = providerCostForService(result.serviceUsed ?? service, quantity);
        order.submittedAt = new Date().toISOString();
        if (idempotency) idempotency.status = "completed";
        client.lastUsedAt = new Date().toISOString();
        try { save(); }
        catch (error) {
            order.status = "submission_unknown";
            order.providerError = "provider accepted the order but local persistence failed";
            if (idempotency) idempotency.status = "unknown";
            console.error("Provider accepted reseller API order but persistence failed:", error instanceof Error ? error.message : "storage error");
            return { statusCode: 503, payload: resellerApiError("Provider accepted the order but status could not be saved; do not resubmit it.", "provider_outcome_unknown") };
        }
        void notifyNewOrder(order, service).catch(error => console.warn("Reseller API order notification failed:", error instanceof Error ? error.message : "notification error"));
        void notifyPurchaseChannelOrder(order, service).catch(error => console.warn("Reseller API purchase notification failed:", error instanceof Error ? error.message : "notification error"));
        try { await notifyProviderDeliveryOnce(order, service); }
        catch (error) { console.warn("Reseller API delivery notification failed:", error instanceof Error ? error.message : "notification error"); }
        return { statusCode: 200, payload: { order: Number(order.id) } };
    });
}
async function resellerApiRefreshOrder(order) {
    if (!order.providerOrderId || !["pending", "processing", "in_progress", "submission_unknown"].includes(String(order.status).toLowerCase())) return;
    try {
        const result = await providerOrderStatus(order);
        order.status = String(result?.status ?? result?.data?.status ?? order.status);
        order.remains = Number(result?.remains ?? result?.remaining ?? result?.data?.remains ?? order.remains ?? order.quantity);
        order.lastProviderCheckAt = new Date().toISOString();
        await maybeRefundFailedOrder(order);
        save();
        if (isCompletedStatus(order.status)) {
            const service = store.services.find(item => item.id === order.serviceId);
            if (service) {
                try { await notifyCompletedOrderOnce(order, service); }
                catch (error) { console.warn("Reseller API completion notification failed:", error instanceof Error ? error.message : "notification error"); }
            }
        }
    }
    catch (error) { console.warn(`[Reseller API status] order #${order.id} refresh failed:`, error instanceof Error ? error.message : "provider error"); }
}
async function handleResellerApiRequest(request, response) {
    if (request.method !== "POST") return sendResellerApiJson(response, 405, resellerApiError("Use POST", "method_not_allowed"));
    const forwardedProto = String(request.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
    if (process.env.NODE_ENV === "production" && process.env.RESELLER_API_REQUIRE_HTTPS !== "false" && !request.socket?.encrypted && forwardedProto !== "https") {
        return sendResellerApiJson(response, 400, resellerApiError("HTTPS is required for API requests", "https_required"));
    }
    const remoteIp = String(request.socket?.remoteAddress ?? "unknown").slice(0, 100);
    if (!resellerApiIpLimiter.take(`ip:${remoteIp}`).allowed) return sendResellerApiJson(response, 429, resellerApiError("Too many requests", "rate_limited"));
    let body;
    try { body = await parseResellerApiRequest(request); }
    catch (error) { return sendResellerApiJson(response, error?.statusCode ?? 400, resellerApiError(error instanceof Error ? error.message : "Invalid request body", "invalid_body")); }
    const authorization = String(request.headers.authorization ?? "").match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    const client = findResellerApiClient(store.resellerApiClients, authorization || String(body.key ?? ""));
    if (!client) return sendResellerApiJson(response, 401, resellerApiError("Invalid or disabled API key", "invalid_key"));
    if (!resellerApiClientLimiter.take(`client:${client.id}`).allowed) return sendResellerApiJson(response, 429, resellerApiError("Rate limit exceeded for this API key", "rate_limited"));
    const user = store.users[String(client.userId)];
    if (!user || user.banned) return sendResellerApiJson(response, 403, resellerApiError("The linked account is unavailable", "account_unavailable"));
    const action = String(body.action ?? "").trim().toLowerCase();
    if (action === "services") {
        const services = resellerApiEligibleServices().map(service => resellerApiServicePayload(service, client));
        touchResellerApiClient(client);
        return sendResellerApiJson(response, 200, services);
    }
    if (action === "balance") {
        touchResellerApiClient(client);
        return sendResellerApiJson(response, 200, { balance: Number((Number(user.balance) / SOUTH_YER_PER_USD).toFixed(6)), currency: "USD" });
    }
    if (action === "add") {
        const result = await resellerApiPlaceOrder(client, { ...body, idempotency_key: body.idempotency_key ?? request.headers["idempotency-key"] }, user);
        return sendResellerApiJson(response, result.statusCode, result.payload);
    }
    if (action === "status") {
        const orderId = Number(body.order);
        if (!Number.isSafeInteger(orderId) || orderId <= 0) return sendResellerApiJson(response, 400, resellerApiError("A valid order ID is required", "invalid_order"));
        const order = store.orders.find(item => Number(item.id) === orderId && Number(item.apiClientId) === Number(client.id));
        if (!order) return sendResellerApiJson(response, 404, resellerApiError("Order not found", "order_not_found"));
        await resellerApiRefreshOrder(order);
        touchResellerApiClient(client);
        return sendResellerApiJson(response, 200, {
            charge: Number((Number(order.cost) / SOUTH_YER_PER_USD).toFixed(6)),
            start_count: Number.isFinite(Number(order.startCount ?? 0)) ? Number(order.startCount ?? 0) : 0,
            status: resellerApiStatus(order.status),
            remains: Number.isFinite(Number(order.remains ?? order.quantity)) ? Math.max(0, Number(order.remains ?? order.quantity)) : Math.max(0, Number(order.quantity) || 0),
            currency: "USD",
        });
    }
    return sendResellerApiJson(response, 400, resellerApiError("Unsupported action. Use services, add, status, or balance.", "unsupported_action"));
}
async function verifyGamePlayer(service, playerId) {
    if (!service.providerId || !service.providerServiceId)
        throw new Error("الخدمة غير مرتبطة بمزوّد للتحقق من اللاعب");
    const provider = providerOrThrow(service.providerId);
    const action = provider.playerCheckAction ?? "player_check";
    const data = await providerRequest(provider, { action, service: service.providerServiceId, player_id: playerId, uid: playerId, game: service.gameKey ?? service.category ?? service.name });
    const body = data?.data ?? data?.result ?? data;
    const valid = body?.valid ?? body?.is_valid ?? body?.success ?? data?.valid ?? data?.is_valid;
    const nickname = body?.nickname ?? body?.player_nickname ?? body?.playerName ?? body?.player_name ?? data?.nickname ?? data?.player_nickname ?? data?.playerName ?? data?.player_name;
    if (valid === false || !nickname)
        throw new Error("تعذر التحقق من اللاعب أو أن المعرف غير صحيح");
    return { nickname: String(nickname), raw: data };
}
async function refundOrderLocally(order, reason, notifyText) {
    if (order.refundedAt)
        return false;
    const user = getUser(order.userId);
    user.balance = roundMoney(user.balance + order.cost);
    user.refunded = roundMoney(user.refunded + order.cost);
    order.refundedAt = new Date().toISOString();
    order.refundReason = reason;
    logBalance(order.userId, order.cost, "credit", reason, OWNER_ID);
    save();
    await sendNotice(order.userId, notifyText);
    await notifyOrderChannelStatusOnce(order);
    return true;
}
async function maybeRefundFailedOrder(order) {
    if (!isRefundableOrder(order)) {
        await notifyOrderChannelStatusOnce(order);
        return false;
    }
    const refunded = await refundOrderLocally(order, `استرجاع تلقائي بسبب عدم اكتمال الطلب: ${order.status}`, `⚠️ تعذّر إكمال طلبك\n\n📦 رقم الطلب: #${order.id}\n❌ الحالة: لم يكتمل الطلب لدى المزوّد\n\n↩️ تم استرجاع كامل قيمة الطلب تلقائيًا إلى رصيدك في البوت.\n💰 المبلغ المسترجع: ${formatNumber(order.cost, 4)}\n\n✅ يمكنك استخدام الرصيد لطلب خدمة أخرى.`);
    await notifyOrderChannelStatusOnce(order);
    return refunded;
}
async function cancelProviderOrder(order) { if (!order.providerId || !order.providerOrderId)
    throw new Error("الطلب غير مرتبط بمزوّد"); const provider = providerOrThrow(order.providerId); if (isPlusProvider(provider) || provider.apiStyle === "megatec_basic") throw new Error("هذا المزوّد لا يدعم إلغاء الطلب عبر API"); return providerRequest(provider, { action: "cancel", order: order.providerOrderId }); }
async function syncPendingOrders() {
    for (const order of store.orders.filter(item => item.providerId && !item.deliveryNotifiedAt && providerDeliveryContent(item))) {
        try {
            const service = store.services.find(item => item.id === order.serviceId);
            if (service) await notifyProviderDeliveryOnce(order, service);
        }
        catch (error) {
            console.error(`[Delivery retry] #${order.id} failed:`, error instanceof Error ? error.message : error);
        }
    }
    const pending = store.orders.filter(order => order.providerOrderId && ["pending", "processing", "in_progress"].includes(String(order.status).toLowerCase()) && !order.refundedAt);
    for (const order of pending) {
        try {
            const result = await providerOrderStatus(order);
            const deliveredCode = extractProviderDeliveryCode(result);
            if (deliveredCode) order.deliveryCode = deliveredCode;
            const service = store.services.find(item => item.id === order.serviceId);
            if (service && providerDeliveryContent(order) && !order.deliveryNotifiedAt)
                await notifyProviderDeliveryOnce(order, service);
            const nextRemains = Number(result?.remains ?? result?.remaining ?? result?.data?.remains ?? order.remains ?? order.quantity);
            const rawNextStatus = String(result?.status ?? result?.data?.status ?? order.status);
            const failedNextStatus = isProviderFailureStatus(rawNextStatus);
            const nextStatus = !failedNextStatus && Number.isFinite(nextRemains) && nextRemains <= 0 ? "completed" : rawNextStatus;
            if (nextStatus !== order.status || nextRemains !== order.remains) {
                order.status = nextStatus;
                order.remains = nextRemains;
                order.lastProviderCheckAt = new Date().toISOString();
                await maybeRefundFailedOrder(order);
                save();
                if (isCompletedStatus(order.status)) {
                    if (service) await notifyCompletedOrderOnce(order, service);
                }
            }
        }
        catch (error) {
            console.error(`[Order sync] #${order.id} failed:`, error instanceof Error ? error.message : error);
        }
    }
    // استرجاع تعويضي للطلبات التي سُجل رفضها قبل توقف البوت أو قبل إضافة الحالة الجديدة.
    // الدالة idempotent عبر refundedAt، لذلك لا يمكن إعادة المبلغ مرتين.
    for (const order of store.orders.filter(item => isRefundableOrder(item))) {
        try { await maybeRefundFailedOrder(order); }
        catch (error) { console.error(`[Refund retry] #${order.id} failed:`, error instanceof Error ? error.message : error); }
    }
}
function servicePlatformLabel(platform) { const labels = { games: "- قحطان بلاس | شحن الألعاب . 𝒈𝒂𝒎𝒊𝒏𝒈 🎮", cards: "- البطاقات الإلكترونية 💳", subscriptions: "- الاشتراكات الرقمية 🤖", telegram: "- رشق تيليجرام . 𝒕𝒆𝒍𝒆𝒈𝒓𝒂𝒎 ✈️", telegram_stars: "- نجوم تيليجرام ⭐", telegram_premium_3m: "- تفعيل المميز 3 أشهر 💎", telegram_premium_6m: "- تفعيل المميز 6 أشهر 💎", najm: "- خدمات نجم . 𝒏𝒂𝒋𝒎 ⭐", instagram: "- رشق انستا . 𝒊𝒏𝒔𝒕𝒂𝒈𝒓𝒂𝒎 📸", youtube: "- رشق يوتيوب . 𝒚𝒐𝒖𝒕𝒖𝒃𝒆 ▶️", twitter: "- رشق تويتر . 𝒕𝒘𝒊𝒕𝒕𝒆𝒓 🐦", facebook: "- رشق فيسبوك . 𝒇𝒂𝒄𝒆𝒃𝒐𝒐𝒌 🔵", tiktok: "- رشق تيكتوك . 𝒕𝒊𝒌𝒕𝒐𝒌 🎵", threads: "- رشق ثريدز . 𝒕𝒉𝒓𝒆𝒂𝒅𝒔 🧵", whatsapp: "- واتس اب . 𝒘𝒉𝒂𝒕𝒔𝒂𝒑𝒑 🟢", snapchat: "- رشق سناب شات . 𝒔𝒏𝒂𝒑𝒄𝒉𝒂𝒕 👻", kick: "- رشق Kick . 𝑲𝒊𝒄𝒌 🎥", subscriptions: "- اشتراكات Canva وChatGPT وGemini 🤖", other: "- خدمات أخرى . 𝒐𝒕𝒉𝒆𝒓 𝒔𝒆𝒓𝒗𝒊𝒄𝒆𝒔 ➕" }; return labels[platform] ?? labels.other; }
function escapeHtml(value) { return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function gameOrderMessage(service, user) {
    const membership = gamePackageIsMembership(service);
    const quantity = gamePackageQuantity(service);
    const basePrice = serviceCostInBase(service, quantity);
    const price = formatServicePrice(displayAmount(basePrice, user));
    const symbol = user.currency?.symbol ?? "﷼ج";
    return `🚀︙الفرع : قحطان بلاس | قسم شحن الألعاب⬇️\n🎮︙النوع : ${escapeHtml(serviceKindLabel(service))}\n🔘︙الخدمة : ${escapeHtml(gameDisplayName(service))}\n${membership ? "" : `📦︙العدد : ${quantity}\n`}♻️︙الحالة : متوفر حاليًا ✅\n💰︙السعر : ${price}${symbol}\n┓━━━━━━━━━━━━━━━━━ـ\n┫📋︙الوقت القياسي لتجهيز العملية [ مباشر ]\n┛━━━━━━━━━━━━━━━━━ـ\n${serviceInstructions(service)}\n\n🚹︙يرجى إرسال البيانات المطلوبة للخدمة ⬇️\n${serviceInputPrompt(service)}`;
}
function cardOrderMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const symbol = user.currency?.symbol ?? "﷼ج";
    return `🚀︙الفرع : قسم البطاقات الإلكترونية⬇️\n💳︙النوع : ${escapeHtml(cardDisplayName(service))}\n🔘︙الخدمة : ${escapeHtml(service.name)}\n♻️︙الحالة : متوفر حاليًا ✅\n💰︙السعر : ${price}${symbol}\n┓━━━━━━━━━━━━━━━━━ـ\n┫📋︙الوقت القياسي لتجهيز العملية [ مباشر ]\n┛━━━━━━━━━━━━━━━━━ـ\n${serviceInstructions(service)}\n\nاضغط «تأكيد الشراء» ليطلب البوت كود البطاقة من المزوّد ويرسله لك عند استلامه. لا حاجة لإرسال اسم مستخدم أو رابط.`;
}
function serviceDetails(service, userId) {
    const user = userId ? getUser(userId) : getUser(OWNER_ID);
    const isGame = service.platform === "games";
    if (isGame) return gameOrderMessage(service, user);
    const isAiActivation = isAiActivationService(service);
    const rawDescription = isAiActivation ? translateServiceDescription(service.description) : String(service.description ?? "");
    const description = isAiActivation ? conciseActivationDescription(rawDescription, 260) : rawDescription.slice(0, 700);
    return `<b>📋︙معلومات الخدمة</b>\n\n<b>📁︙القسم:</b> ${servicePlatformLabel(service.platform)}\n<b>🎬︙النوع:</b> ${serviceKindLabel(service)}\n<b>🛍️︙الخدمة:</b> ${escapeHtml(service.name)}${description ? `\n\n<b>📝︙الوصف:</b> \u200F${escapeHtml(description)}` : ""}\n\n<b>🏷︙اطلب الخدمة من الزر أدناه.</b>\n<b>🆔 ID:</b> ${service.id}`;
}
function platformServicesTitle(platform) {
    const isPackage = ["games", "cards", "telegram_accounts", "virtual_numbers", "telegram_stars", "telegram_premium_3m", "telegram_premium_6m"].includes(platform);
    const heading = isPackage ? "📦 اسم الباقة   💰 السعر الكامل" : platform === "subscriptions" ? "🧩 اسم الخدمة   💰 السعر حسب نوع الباقة" : "🎬 نوع الخدمة | الاسم ◁ السعر لكل 1000 💰";
    return `<b>✅ الخدمات المتوفرة في قسم ${servicePlatformLabel(platform)}</b>

<b>👇 اختر الباقة المناسبة لك:</b>
<b>${heading}</b>

<b>💡 اضغط على الباقة لعرض التفاصيل وإرسال بيانات الطلب.</b>
<b>⚠️ الأسعار المعروضة حسب عملة حسابك.</b>`;
}
const platformLogoUrls = { telegram: "https://api.iconify.design/logos:telegram.svg", instagram: "https://api.iconify.design/logos:instagram-icon.svg", youtube: "https://api.iconify.design/logos:youtube-icon.svg", twitter: "https://api.iconify.design/logos:twitter.svg", facebook: "https://api.iconify.design/logos:facebook.svg", tiktok: "https://api.iconify.design/logos:tiktok-icon.svg", threads: "https://api.iconify.design/logos:threads-icon.svg", whatsapp: "https://api.iconify.design/logos:whatsapp-icon.svg", snapchat: "https://api.iconify.design/logos:snapchat.svg", kick: "https://api.iconify.design/mdi:play-circle.svg", subscriptions: "https://api.iconify.design/mdi:robot-outline.svg", other: "https://api.iconify.design/mdi:plus-circle.svg" };
async function sendPlatformLogo(chatId, platform) { const logo = platformLogoUrls[platform]; if (!logo)
    return; await call("sendPhoto", { chat_id: chatId, photo: logo, caption: platformServicesTitle(platform), parse_mode: "HTML" }); }
function serviceDetailsKeyboard(service, userId) {
    const user = userId ? getUser(userId) : getUser(OWNER_ID);
    const aiActivation = isAiActivationService(service);
    const requestCallback = serviceOrderCallbackData(service, { aiActivation, game: isGameService(service), card: isCardService(service), subscription: isSubscriptionService(service), telegramPackage: isTelegramPackageService(service), fixedProduct: serviceBillingMode(service) === "fixed" });
    const description = `${service.name} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`;
    const parts = description.split(/\s*[|،؛;•]+\s*|\s+-\s+/).map(part => part.trim()).filter(Boolean);
    const findSpec = (patterns) => parts.find(part => patterns.some(pattern => pattern.test(part)));
    const speed = findSpec([/سريع|سرعه|سرعة|فوري|خرافية|تصل\s+إلى|حتى\s+\d|\bfast\b|\binstant\b/i]);
    const quality = findSpec([/جود|حقيق|ممتاز|مميز|بريميوم|\bpremium\b|\breal\b/i]);
    const guarantee = findSpec([/ضمان|تعويض|إعادة\s*تعبئة|اعادة\s*تعبئة|ثابت|\brefill\b|\bguarantee\b/i]);
    const specificationRows = [];
    if (speed)
        specificationRows.push([{ text: speed, callback_data: "service_header" }, { text: "🚀 السرعة", callback_data: "service_header" }]);
    if (quality)
        specificationRows.push([{ text: quality, callback_data: "service_header" }, { text: "🏆 الجودة", callback_data: "service_header" }]);
    if (guarantee && !/بدون\s*(ضمان|تعويض|إعادة\s*تعبئة)|لا\s*ضمان|no\s*(guarantee|refill)/i.test(guarantee))
        specificationRows.push([{ text: guarantee, callback_data: "service_header" }, { text: "♻️ الضمان", callback_data: "service_header" }]);
    return { inline_keyboard: [
            [{ text: "🎬 - بيانات الخدمة - ⬇️", callback_data: "service_header" }],
            [{ text: `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user))}${user.currency?.symbol ?? "﷼ج"}`, callback_data: "service_header" }, { text: servicePriceUnitLabel(service), callback_data: "service_header" }],
            ...specificationRows,
            [{ text: String(service.min ?? 1), callback_data: "service_header" }, { text: "📊 الحد الأدنى", callback_data: "service_header" }],
            [{ text: String(service.max || "غير محدد"), callback_data: "service_header" }, { text: "📉 الحد الأقصى", callback_data: "service_header" }],
            [{ text: "🟩 طلب الخدمة", callback_data: requestCallback }],
            [{ text: user.favorites.includes(service.id) ? "💔 إزالة من المفضلة" : "⭐ إضافة للمفضلة", callback_data: `favorite_toggle_${service.id}` }],
            [{ text: `📋 ID ${service.id}`, callback_data: "service_header" }],
            [{ text: "🔙 رجوع", callback_data: serviceBackCallback(service) }],
        ] };
}
function isCompletedStatus(value) {
    return ["completed", "complete", "delivered", "مكتمل", "success", "successful", "done", "تم التنفيذ", "ناجح"].includes(String(value ?? "").trim().toLowerCase());
}
function orderStatusText(order, service) {
    const remains = order.remains ?? order.quantity;
    const done = Math.max(0, order.quantity - remains);
    const status = String(order.status).toLowerCase();
    const completed = isCompletedStatus(status);
    const detectedPlatform = classifyProviderService({ platform: service?.platform ?? order?.platform, name: service?.name, category: service?.category, type: service?.serviceType, service: service?.description });
    const platform = detectedPlatform === "other" ? (service?.platform ?? order?.platform ?? "other") : detectedPlatform;
    const platformName = { telegram: "تيليجرام", telegram_stars: "نجوم تيليجرام", telegram_premium_3m: "تيليجرام بريميوم 3 أشهر", telegram_premium_6m: "تيليجرام بريميوم 6 أشهر", instagram: "إنستجرام", tiktok: "تيكتوك", facebook: "فيسبوك", youtube: "يوتيوب", twitter: "تويتر", whatsapp: "واتساب", snapchat: "سناب شات", threads: "ثريدز", kick: "Kick", games: "شحن ألعاب", cards: "البطاقات الإلكترونية", subscriptions: "اشتراكات التطبيقات", other: "خدمات أخرى" }[platform] ?? platform ?? "غير محدد";
    const serviceName = escapeHtml(String(service?.name ?? "غير محددة"));
    const safeLink = escapeHtml(String(order.link ?? "غير محدد"));
    const time = (order.completedAt ?? order.createdAt) ? new Date(order.completedAt ?? order.createdAt).toLocaleString("ar-SA", { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }) : "غير محدد";
    const user = getUser(order.userId);
    const currencySymbol = user.currency?.symbol ?? "﷼ج";
    const orderPrice = `${formatCurrency(displayAmount(order.cost, user), 4)}${currencySymbol}`;
    return completed ? `✅︙تم اكتمال طلبك بنجاح 💙\n━━━━━━━━━━━━━━━━━━━━━\n📦︙رقم الطلب : #${order.id}\n📂︙القسم : ${escapeHtml(platformName)}\n🛒︙الخدمة : ${serviceName}\n🔗︙الرابط : [ ${safeLink} ]\n🔢︙الكمية : ${order.quantity}\n💰︙السعر الكلي : ${orderPrice}\n📊︙تم التنفيذ : ${done}\n⏳︙المتبقي : ${remains}\n📌︙الحالة : ✅️ مكتمل\n⏰︙الوقت : 🗓️ ${time}\n━━━━━━━━━━━━━━━━━━━━━\n🎉︙تم تنفيذ طلبك بالكامل بنجاح\n💙︙شكرًا لاستخدامك خدماتنا` : `✅︙تم تنفيذ الطلب بنجاح!\n\n♻️︙الخدمة: ${serviceName}\n📦︙الكمية: ${order.quantity}\n💰︙السعر الكلي: ${orderPrice}\n🧾︙رقم الطلب: ${order.id}\n🔗︙الرابط: ${safeLink}\n\n🏷︙العدد المطلوب: ${order.quantity}\n📊︙العدد المكتمل: ${done}\n🅿️︙العدد المتبقي: ${remains}\n🔘︙الحالة: ${escapeHtml(String(order.status))}⏳`;
}
async function creditReferralCommissionForOrder(order) {
    if (!order || order.referralCommissionSettledAt) return 0;
    const purchaser = getUser(order.userId);
    const inviterId = Number(purchaser.invitedBy ?? 0);
    const percent = Math.min(100, Math.max(0, Number(store.referralPercent) || 0));
    const amount = inviterId > 0 && inviterId !== Number(order.userId) ? roundMoney(Math.max(0, Number(order.cost) || 0) * percent / 100) : 0;
    order.referralCommissionSettledAt = new Date().toISOString();
    order.referralCommissionPercent = percent;
    order.referralCommissionAmount = amount;
    if (amount > 0) {
        const inviter = getUser(inviterId);
        inviter.balance = roundMoney(Number(inviter.balance ?? 0) + amount);
        inviter.earnings = roundMoney(Number(inviter.earnings ?? 0) + amount);
        logBalance(inviterId, amount, "credit", `عمولة إحالة ${percent}% من الطلب #${order.id}`, OWNER_ID);
    }
    save();
    if (amount > 0) {
        const inviter = getUser(inviterId);
        await sendNotice(inviterId, `🎉 تمت إضافة عمولة إحالة من طلب مكتمل.\n\n📦 الطلب: #${order.id}\n📈 النسبة: ${formatNumber(percent, 2)}%\n💰 العمولة: ${formatCurrency(displayAmount(amount, inviter), 4)} ${normalizeCurrency(inviter.currency).symbol}`);
    }
    return amount;
}
async function notifyCompletedOrderOnce(order, service) {
    if (order.completedNotifiedAt) {
        await notifyOrderChannelStatusOnce(order, service);
        return;
    }
    order.completedAt ??= new Date().toISOString();
    await creditReferralCommissionForOrder(order);
    order.completedNotifiedAt = new Date().toISOString();
    save();
    await sendNotice(order.userId, orderStatusText(order, service));
    await notifyOrderChannelStatusOnce(order, service);
    await notifyProviderDeliveryOnce(order, service);
}
async function notifyProviderDeliveryOnce(order, service) {
    if (!order || !service || order.deliveryNotifiedAt) return false;
    const content = providerDeliveryContent(order);
    if (!content) return false;
    const result = await sendNotice(order.userId, `🎁︙بيانات المنتج من المزوّد\n\n📦︙الخدمة: ${escapeHtml(service.name)}\n🧾︙رقم الطلب: #${order.id}\n🔐︙بيانات التسليم:\n<code>${escapeHtml(content)}</code>\n\n⚠️ احتفظ بهذه البيانات ولا تشاركها مع أي شخص.`);
    if (!result?.ok) {
        console.warn(`[Delivery] Telegram could not deliver provider result for order #${order.id}:`, result?.description ?? "unknown error");
        return false;
    }
    order.deliveryNotifiedAt = new Date().toISOString();
    save();
    return true;
}
async function send(chatId, text, replyMarkup = { inline_keyboard: [] }) { return call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", reply_markup: replyMarkup }); }
async function sendPdfDocument(chatId, filename, pdfBuffer, caption) {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("caption", caption);
    form.append("document", new Blob([pdfBuffer], { type: "application/pdf" }), filename);
    const response = await requestFetch(`${api}/sendDocument`, { method: "POST", body: form });
    return response.json();
}
async function sendNotice(chatId, text) { return send(chatId, text, { inline_keyboard: [] }); }
async function notifyAdmins(text) {
    const recipients = [...new Set([OWNER_ID, ...(store.adminIds ?? [])].map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    await Promise.all(recipients.map(async id => {
        try { await sendNotice(id, escapeHtml(String(text))); }
        catch (error) { console.warn(`[Admin alert] delivery failed for ${id}:`, error instanceof Error ? error.message : "unknown error"); }
    }));
}
async function recordProviderHealthFailure(provider, error, { always = false } = {}) {
    if (!provider) return;
    const classification = classifyProviderError(error);
    const infraFailure = ["restricted_location", "access_denied", "rate_limited", "provider_unavailable", "timeout", "network_error", "provider_error", "ambiguous_response"].includes(classification.status);
    if (!always && !infraFailure) return;
    const now = new Date().toISOString();
    let message = String(error instanceof Error ? error.message : "تعذر الاتصال بالمزوّد");
    for (const secret of [provider.apiKey, provider.username]) if (secret) message = message.split(String(secret)).join("[مخفي]");
    message = message.slice(0, 260);
    const alertKey = `${classification.status}:${classification.httpStatus ?? ""}`;
    provider.healthStatus = "unavailable";
    provider.healthLastError = message;
    provider.healthCheckedAt = now;
    provider.healthAlertKey = alertKey;
    provider.lastError = message;
    provider.previousHealthAlertKey = alertKey;
    auditServiceMargins();
    save();
    // Provider connectivity notifications are intentionally disabled; keep internal health state only.
}
async function recordProviderHealthSuccess(provider) {
    if (!provider) return;
    const recovered = provider.healthStatus === "unavailable";
    provider.healthStatus = "healthy";
    provider.healthCheckedAt = new Date().toISOString();
    provider.healthLastSuccessAt = provider.healthCheckedAt;
    provider.healthLastError = "";
    provider.lastError = "";
    provider.previousHealthAlertKey = "";
    provider.healthAlertKey = "";
    provider.healthAlertSentKey = "";
    if (recovered) auditServiceMargins();
    save();
    // Provider connectivity notifications are intentionally disabled; keep internal health state only.
}
async function checkProviderBalanceAlert(provider, balance, currency) {
    const threshold = Number(provider?.lowBalanceThreshold);
    if (!provider || !Number.isFinite(threshold) || threshold <= 0 || !Number.isFinite(Number(balance))) return;
    const isLow = Number(balance) <= threshold;
    if (isLow && provider.lowBalanceAlertActive !== true) {
        provider.lowBalanceAlertActive = true;
        save();
        await notifyAdmins(`⚠️ رصيد مزوّد منخفض\n\n🔗 ${provider.name} (#${provider.id})\n💰 الرصيد الحالي: ${formatNumber(balance, 4)} ${currency || provider.currency || ""}\n🔔 حد التنبيه: ${formatNumber(threshold, 4)} ${currency || provider.currency || ""}`);
    }
    else if (!isLow && provider.lowBalanceAlertActive === true) {
        provider.lowBalanceAlertActive = false;
        save();
        await notifyAdmins(`✅ ارتفع رصيد المزوّد فوق حد التنبيه\n\n🔗 ${provider.name} (#${provider.id})\n💰 الرصيد الحالي: ${formatNumber(balance, 4)} ${currency || provider.currency || ""}`);
    }
}
function marginAuditQuantity(service) {
    if (isAiActivationService(service)) return Math.max(1, Number(service.min) || 1);
    if (["games", "cards", "subscriptions"].includes(String(service.platform ?? "").toLowerCase()) || isTelegramPackageService(service)) return 1;
    return 1000;
}
function enforceServiceMarginGuard(service, requestedQuantity = marginAuditQuantity(service)) {
    if (service?.freeService === true) {
        service.lossProtectionBlocked = false;
        service.lossProtectionAlerted = false;
        return false;
    }
    const supplierRate = service?.rateBase ?? service?.rate ?? service?.price;
    if (!service?.providerId || supplierRate === undefined || supplierRate === null || !Number.isFinite(Number(supplierRate))) return false;
    const underCost = serviceBelowProviderCost(service, requestedQuantity);
    const quantity = requestedQuantity;
    const alternatives = underCost ? findProviderFallbacks({ primary: service, services: store.services, providers: store.providers, quantity, customerPrice: serviceCostInBase(service, quantity), providerCostFor: providerCostForService }) : [];
    const blocked = underCost && alternatives.length === 0;
    if (blocked) {
        const wasActive = service.active === true;
        service.lossProtectionBlocked = true;
        if (wasActive) service.active = false;
        if (wasActive && service.lossProtectionAlerted !== true) {
            service.lossProtectionAlerted = true;
            const provider = store.providers.find(item => String(item.id) === String(service.providerId));
            void notifyAdmins(`🛑 تم إيقاف خدمة لحماية الربح\n\n🛍 ${service.name} (#${service.id})\n🔗 المزوّد: ${provider?.name ?? service.providerId}\n💸 سعر البيع أقل من تكلفة المزوّد. راجع السعر قبل إعادة تفعيل الخدمة.`);
        }
        return true;
    }
    const recovered = service.lossProtectionBlocked === true;
    if (recovered && service.manualDisabled !== true) service.active = true;
    service.lossProtectionBlocked = false;
    service.lossProtectionAlerted = false;
    if (recovered && service.active) void notifyAdmins(`✅ أُعيد تفعيل خدمة بعد معالجة الهامش\n\n🛍 ${service.name} (#${service.id})\n💰 السعر أصبح يغطي تكلفة المزوّد أو يوجد بديل مطابق مربح.`);
    return false;
}
function auditServiceMargins() {
    let changed = false;
    for (const service of store.services) {
        const before = `${service.active}:${service.lossProtectionBlocked}:${service.lossProtectionAlerted}`;
        enforceServiceMarginGuard(service);
        if (before !== `${service.active}:${service.lossProtectionBlocked}:${service.lossProtectionAlerted}`) changed = true;
    }
    if (changed) save();
}
async function notifyLowStock(provider, service, stock, outOfStock = false) {
    // Admin requested that stock alerts be disabled. Inventory still updates
    // normally and zero stock still hides/disables the service for customers.
    return;
}
function programmingToolsKeyboard(user) {
    const tools = store.tools.filter(tool => tool.active !== false);
    const localRows = tools.map(tool => {
        const name = String(tool.name).trim().slice(0, 34);
        const price = `${formatServicePrice(displayAmount(tool.price, user))}${user.currency?.symbol ?? "﷼ج"}`;
        return [{ text: `🛠️ ${name}  |  💰 ${price}`, callback_data: `tool_info_${tool.id}` }];
    });
    return { inline_keyboard: [...localRows, ...(localRows.length ? [] : [[{ text: "⚠️ لا توجد أدوات مضافة حاليًا", callback_data: "service_header" }]]), [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] };
}
function programmingCategoryKeyboard(category, user) {
    if (category === "manual") {
        const tools = store.tools.filter(tool => tool.active !== false);
        const rows = tools.map(tool => [{ text: `🛠️ ${String(tool.name).slice(0, 38)} | 💰 ${formatServicePrice(displayAmount(tool.price, user))}${user.currency?.symbol ?? "$"}`, callback_data: `tool_info_${tool.id}` }]);
        return { inline_keyboard: [...rows, ...(rows.length ? [] : [[{ text: "⚠️ لا توجد أدوات يدوية مضافة حاليًا", callback_data: "service_header" }]]), [{ text: "🔙 أدوات البرمجة", callback_data: "programming_tools" }]] };
    }
    const remoteTools = store.services.filter(service => service.active && !isAiActivationService(service) && isDhruProvider(service.providerId ? store.providers.find(item => item.id === service.providerId) : undefined) && (service.programmingCategory ?? classifyProgrammingCategory(service)) === category);
    const rows = remoteTools.map(service => [{ text: `⚙️ ${compactServiceName(service.name).slice(0, 34)} | 💰 ${formatServicePrice(displayAmount(service.price, user))}${user.currency?.symbol ?? "$"}`, callback_data: `user_service_${service.id}` }]);
    return { inline_keyboard: [...rows, ...(rows.length ? [] : [[{ text: "⚠️ لا توجد خدمات مفعّلة في هذا القسم حاليًا", callback_data: "service_header" }]]), [{ text: "🔙 أدوات البرمجة", callback_data: "programming_tools" }]] };
}
function programmingActivationsKeyboard(user) { return programmingToolsKeyboard(user); }
function programmingActivationsText() { return programmingToolsText(); }
function programmingToolsText() {
    return `🛠️ قسم أدوات البرمجة

اختر الأداة المطلوبة مباشرة من القائمة بالأسفل 👇

📌 جميع الأدوات المعروضة مضافة يدويًا من لوحة الإدارة.`;
}
function toolDetailsText(tool, user) {
    const price = `${formatServicePrice(displayAmount(tool.price, user))}${user.currency?.symbol ?? "﷼ج"}`;
    const delivery = tool.fileId
        ? "📦 سيتم إرسال ملف الأداة مباشرة بعد تأكيد الشراء."
        : `🛠️ بعد تأكيد الشراء، أرسل رقم الطلب إلى فريق الدعم لتفعيل الأداة.\n💬 الدعم: @${escapeHtml(supportUsername)}`;
    return `🛠️ تفاصيل أداة البرمجة
━━━━━━━━━━━━━━━━━━
📌 اسم الأداة: ${escapeHtml(tool.name)}
💰 السعر: ${price}

📝 وصف الأداة:
${escapeHtml(tool.description || "أداة برمجية مفيدة")}

${delivery}

⚠️ راجع الاسم والسعر والوصف قبل التأكيد.
هل تريد متابعة الشراء؟`;
}
function toolPurchaseKeyboard(toolId) {
    return { inline_keyboard: [[{ text: "✅ تأكيد شراء الأداة", callback_data: `tool_confirm_${toolId}` }], [{ text: "🔙 رجوع للأدوات", callback_data: "programming_tools" }]] };
}
function freeToolsAdminKeyboard(){const xs=store.freeTools;return {inline_keyboard:[[{text:'➕ إضافة أداة مجانية',callback_data:'free_tool_admin_add'}],...xs.map(x=>[{text:`🆓 ${String(x.name).slice(0,38)} #${x.id}`,callback_data:`free_tool_admin_info_${x.id}`},{text:'🗑 حذف',callback_data:`free_tool_admin_delete_${x.id}`}]),[{text:'🔙 لوحة التحكم',callback_data:'admin_panel'}]]};}
function toolsAdminKeyboard() {
    const rows = store.tools.map(tool => [{ text: `🛠️ ${String(tool.name).slice(0, 38)} #${tool.id}`, callback_data: `tool_admin_info_${tool.id}` }, { text: "🗑 حذف", callback_data: `tool_admin_delete_${tool.id}` }]);
    return { inline_keyboard: [[{ text: "➕ إضافة أداة جديدة", callback_data: "tool_admin_add" }], ...rows, [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] };
}
async function sendAdminMenu(chatId) {
    const previousMessageId = lastAdminMenuMessage.get(chatId);
    if (previousMessageId)
        await call("deleteMessage", { chat_id: chatId, message_id: previousMessageId });
    const result = await send(chatId, `🛠 لوحة التحكم\n\nمكافأة تسجيل الدعوة: $${formatNumber(store.rewardUsd, 2)}\nعمولة الطلبات المكتملة: ${formatNumber(store.referralPercent, 2)}%\nعدد الخدمات: ${store.services.length}`, adminKeyboard);
    if (result.ok && result.result?.message_id)
        lastAdminMenuMessage.set(chatId, Number(result.result.message_id));
    return result;
}
async function removeBottomKeyboard(chatId) {
    const result = await call("sendMessage", { chat_id: chatId, text: "✅", reply_markup: { remove_keyboard: true } });
    if (result.ok && result.result?.message_id)
        await call("deleteMessage", { chat_id: chatId, message_id: result.result.message_id });
}
async function answerCallback(id, text, showAlert = true) {
    return call("answerCallbackQuery", {
        callback_query_id: id,
        ...(text ? { text, show_alert: Boolean(showAlert) } : {}),
    });
}
async function clearInlineKeyboard(chatId, messageId) { return call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }); }
async function editMessageCaption(chatId, messageId, caption, replyMarkup) { return call("editMessageCaption", { chat_id: chatId, message_id: messageId, caption, parse_mode: "HTML", reply_markup: replyMarkup }); }
function rememberSessionMessage(session, result) { const messageId = result?.ok && result.result?.message_id ? Number(result.result.message_id) : 0; if (messageId)
    (session.messageIds ??= []).push(messageId); }
async function deleteSessionMessages(chatId, session) { for (const messageId of session.messageIds ?? [])
    await call("deleteMessage", { chat_id: chatId, message_id: messageId }); session.messageIds = []; }
async function editMessage(chatId, messageId, text, replyMarkup) { return call("editMessageText", { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", reply_markup: replyMarkup }); }
async function completeStart(chatId, userId, payload, countReferral = true) {
    const match = payload?.match(/^(?:MAX|PLUS)-(\d+)$/i);
    const inviterId = match ? Number(match[1]) : 0;
    const user = getUser(userId);
    if (countReferral && inviterId && inviterId !== userId && !user.invitedBy) {
        const inviter = getUser(inviterId);
        user.invitedBy = inviterId;
        inviter.referrals += 1;
        const rewardBase = referralRewardBase();
        inviter.earnings += rewardBase;
        inviter.balance += rewardBase;
        logBalance(inviterId, rewardBase, "credit", "مكافأة إحالة تلقائية", OWNER_ID);
        save();
        await sendNotice(inviterId, `🎉 تمت دعوة مستخدم جديد! تمت إضافة ${referralRewardText(inviter)} إلى رصيدك (القيمة الأساسية $${formatNumber(store.rewardUsd, 2)}).`);
    }
    const serviceMatch = payload?.match(/^SERVICE-(\d+)$/i);
    if (serviceMatch) {
        const service = store.services.find(item => item.id === Number(serviceMatch[1]) && item.active);
        if (service) {
            await send(chatId, serviceDetails(service, userId), serviceDetailsKeyboard(service, userId));
            return;
        }
    }
    const startRoute = String(payload ?? "").trim().toUpperCase();
    const directTopUp = startRoute.match(/^TOPUP-(kuraimi|onecash|jawali|jeeb|cash|north_transfer|iraq_zain_cash|iraq_mastercard|binance|bep20|trc20|bcash_syria|south_transfer)$/i);
    if (directTopUp) {
        const method = directTopUp[1].toLowerCase();
        if (method === "kuraimi") {
            rechargeSessions.set(userId, { step: "currency", method });
            await send(chatId, "🏦︙اختر العملة التي تريد الشحن بها أولًا:", kuraimiCurrencyKeyboard());
        }
        else if (["onecash", "jawali", "jeeb", "cash", "north_transfer"].includes(method)) {
            rechargeSessions.set(userId, { step: "currency", method });
            await send(chatId, `💳︙اختر العملة التي تريد الشحن بها عبر ${paymentMethodLabel(method)}:`, paymentCurrencyKeyboard(method));
        }
        else if (["iraq_zain_cash", "iraq_mastercard"].includes(method)) {
            rechargeSessions.set(userId, { step: "currency", method });
            await send(chatId, `🇮🇶︙اختر العملة للشحن عبر ${method === "iraq_zain_cash" ? "زين كاش" : "ماستر كارد"}:`, iraqPaymentCurrencyKeyboard(method));
        }
        else if (method === "south_transfer") {
            rechargeSessions.set(userId, { step: "amount", method, currency: normalizeCurrency({ code: "SAR" }) });
            await send(chatId, "💰 أرسل مبلغ الشحن بالريال السعودي فقط 🇸🇦.", rechargeCancelKeyboard());
        }
        else if (["binance", "bep20", "trc20", "bcash_syria"].includes(method)) {
            rechargeSessions.set(userId, { step: "amount", method, currency: normalizeCurrency({ code: "USD" }) });
            await send(chatId, `💰 أرسل مبلغ الشحن بالدولار/USDT عبر ${paymentMethodLabel(method)}.`, rechargeCancelKeyboard());
        }
        return;
    }
    if (startRoute === "ORDER") {
        await send(chatId, "قم بزيادة متابعين حساباتك من هنا 🙋🏻‍♂\n\n🤖︙إختر مايناسبك من الأسفل ، كل قسم يحتوي على عدة خدمات ( متابعين 👥 - مشاهدات 👁 - لايكات 👍 ) وخدمات أخرى 🔥.", servicesKeyboard());
        return;
    }
    if (startRoute === "BOT") {
        await sendUserMainMenu(chatId, userId);
        return;
    }
    if (/^CONTEST[_-]PARTICIPATE$/i.test(String(payload ?? ""))) {
        await startContestParticipation(chatId, 0, userId);
        return;
    }
    await sendUserMainMenu(chatId, userId);
}
async function sendUserMainMenu(chatId, userId) { const user = getUser(userId); const previousMenuId = user.menuMessageId ?? lastUserMenuMessage.get(userId); if (previousMenuId)
    await call("deleteMessage", { chat_id: chatId, message_id: previousMenuId }); const result = await send(chatId, welcomeMessage(userId), inlineKeyboard()); if (result.ok && result.result?.message_id) {
    const menuMessageId = Number(result.result.message_id);
    lastUserMenuMessage.set(userId, menuMessageId);
    user.menuMessageId = menuMessageId;
    save();
} return result; }
function phoneVerificationMessage(number) { return `🔐 تحقق سريع\n\nاكتب الرقم التالي كما هو لإكمال الدخول:\n\n👉 ${number}\n\nاكتب الرقم فقط في رسالة.`; }
async function isSubscribed(userId) {
    if (isAdmin(userId) || !forceSubscription || requiredChannels.length === 0)
        return true;
    for (const channel of requiredChannels) {
        const result = await call("getChatMember", { chat_id: channel, user_id: userId });
        const status = result.result?.status;
        if (!result.ok || !["creator", "administrator", "member"].includes(status))
            return false;
    }
    return true;
}
function subscriptionMessage() { return `${store.mandatorySubscriptionTitle}\n\n${store.mandatorySubscriptionText}\n\n${requiredChannels.map(channel => `• 📢 <a href="https://t.me/${channel.slice(1)}">${channel}</a>`).join("\n")}\n\n✅︙بعد الاشتراك، اضغط على زر التحقق.`; }
function accountCode(id) { return `BOT-${id.toString(36).toUpperCase().padStart(7, "0")}`; }
function accountIdFromCode(value) { const normalized = value.trim().toUpperCase(); if (!/^BOT-[0-9A-Z]+$/.test(normalized))
    return null; const id = Number.parseInt(normalized.slice(4), 36); return Number.isSafeInteger(id) && id > 0 ? id : null; }
function welcomeMessage(id) { const user = getUser(id); const currency = normalizeCurrency(user.currency); const displayName = escapeHtml(String(user.displayName || (user.username ? `@${user.username}` : "مستخدم تيليجرام"))); return `👤 ${displayName}\n🆔 الآيدي: <code>${id}</code>\n💰 الرصيد: ${formatCurrency(displayAmount(user.balance, user), 4)} ${currency.symbol}\n💸 المصروف: ${formatCurrency(displayAmount(user.spending, user), 4)} ${currency.symbol}\n💱 العملة: ${escapeHtml(currency.label)}`; }
function referralRewardBase() { return store.rewardUsd * SOUTH_YER_PER_USD; }
function referralRewardText(user) { const currency = user.currency ?? { label: "يمني / جنوب 🇾🇪", symbol: "﷼ج" }; return `${formatCurrency(displayAmount(referralRewardBase(), user), 4)}${currency.symbol}`; }
function referralLeaderboardText() {
    const top = Object.entries(store.users)
        .map(([userId, user]) => ({ userId, referrals: Number(user.referrals) || 0 }))
        .filter(entry => entry.referrals > 0)
        .sort((a, b) => b.referrals - a.referrals || Number(b.userId) - Number(a.userId))
        .slice(0, 5);
    if (!top.length) return "لا يوجد مشاركون حتى الآن.";
    const badges = ["🥇", "🥈", "🥉", "🏅", "🏅"];
    return top.map((entry, index) => `${badges[index]}: (${entry.referrals}) -> ${entry.userId}`).join("\n");
}
function referralMessage(id) { const user = getUser(id); const currency = normalizeCurrency(user.currency); const link = `https://t.me/${botUsername}?start=PLUS-${id}`; return `🔗 <b>رابط الدعوة الخاص بك</b>\n\n<code>${link}</code>\n\nشارك الرابط مع أصدقائك. عدد المستخدمين الذين دعوتهم: ${user.referrals}\nأرباح الدعوات: ${formatCurrency(displayAmount(user.earnings, user), 4)} ${currency.symbol}\nمكافأة التسجيل: $${formatNumber(store.rewardUsd, 2)}\nعمولة الطلبات المكتملة: ${formatNumber(store.referralPercent, 2)}%`; }
const providerFieldLabels = {
    player_id: "أيدي اللاعب في اللعبة",
    zone_id: "الزون ID",
    email: "البريد الإلكتروني",
    server_name: "اسم السيرفر",
    mobile: "رقم الهاتف",
    uid: "معرف اللاعب",
};
function requiredProviderFields(service) {
    const raw = service?.requiredFields ?? service?.parameters ?? service?.fields ?? [];
    const values = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
    return values.map(value => {
        if (typeof value === "object") return String(value.name ?? value.key ?? value.field ?? value.id ?? "").trim().toLowerCase();
        return String(value).trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
    }).filter(Boolean).map(value => value === "player" || value === "playerid" ? "player_id" : value === "zone" || value === "zoneid" ? "zone_id" : value);
}
function parseProviderFields(service, value) {
    const fields = requiredProviderFields(service);
    if (fields.length <= 1) return { [fields[0] ?? (service?.platform === "games" ? "player_id" : "link")]: value.trim() };
    const lines = value.split(/\r?\n|[,،]/).map(line => line.trim()).filter(Boolean);
    const result = {};
    for (const line of lines) {
        const match = line.match(/^([a-zA-Z_][a-zA-Z0-9_ ]*)\s*[:=]\s*(.+)$/);
        if (match) result[match[1].trim().toLowerCase().replace(/\s+/g, "_")] = match[2].trim();
    }
    if (Object.keys(result).length === 0 && lines.length === fields.length) fields.forEach((field, index) => { result[field] = lines[index]; });
    return result;
}
function providerFieldsComplete(service, value) {
    const fields = requiredProviderFields(service);
    if (fields.length <= 1) return true;
    const parsed = parseProviderFields(service, value);
    return fields.every(field => String(parsed[field] ?? "").trim().length >= 2);
}
function serviceInputKind(service) {
    const configuredFields = requiredProviderFields(service);
    if (configuredFields.includes("list")) return "list";
    if (configuredFields.includes("email")) return "email";
    if (configuredFields.includes("link")) return "link";
    const text = `${service.platform} ${service.name} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    if (/imei|ايمي|إيمي|سيرفر\s*ايمي/.test(text))
        return "imei";
    if (service.platform === "games" || /game|لعبة|العاب|ألعاب|شحن/.test(text))
        return "game_id";
    if (/email|e-mail|ايميل|إيميل|بريد إلكتروني|بريد الكتروني/.test(text))
        return "email";
    if (/subscription|اشتراك|برنامج|netflix|شاهد|chatgpt|gemini|canva/.test(text))
        return "account";
    return "link";
}
function serviceInputPrompt(service) {
    const kind = serviceInputKind(service);
    const fields = requiredProviderFields(service);
    if (kind === "game_id") {
        if (fields.length > 1) return `🚹︙يرجى إرسال بيانات اللعبة المطلوبة بالصيغة التالية:\n\n${fields.map(field => `${providerFieldLabels[field] ?? field}: ...`).join("\n")}\n\nيمكن إرسال كل حقل في سطر مستقل أو بصيغة field=value.`;
        return `🚹︙يرجى إرسال ${providerFieldLabels[fields[0] ?? "player_id"] ?? "أيدي اللاعب في اللعبة"} ⬇️`;
    }
    if (kind === "email") return "📧︙أرسل البريد الإلكتروني المطلوب للاشتراك.";
    if (kind === "imei") return "📱︙أرسل رقم IMEI المطلوب للخدمة (15 رقمًا عادةً).";
    if (kind === "list") return "📋︙أرسل البيانات دفعة واحدة، كل عنصر في سطر مستقل (رابط أو إيميل أو بيانات الخدمة). سيتم احتساب السعر لكل عنصر.";
    if (kind === "account") return "📩︙أرسل بيانات الحساب المطلوبة كما يوضح اسم الخدمة (إيميل أو اسم مستخدم).";
    return "🔗︙أرسل رابط الطلب أو اسم المستخدم الصحيح.";
}
function listServiceInputs(value) { return String(value ?? "").split(/\r?\n|[,،]/).map(item => item.trim()).filter(Boolean); }
function validServiceInput(service, value) {
    const text = value.trim();
    const kind = serviceInputKind(service);
    if (text.length < 2 || text.length > (kind === "list" ? 10000 : 500))
        return false;
    const fields = requiredProviderFields(service);
    if (fields.length > 1) return providerFieldsComplete(service, text);
    if (kind === "list") return listServiceInputs(text).length > 0 && listServiceInputs(text).every(item => item.length >= 2 && item.length <= 500);
    if (kind === "email")
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text);
    if (kind === "imei")
        return /^[0-9A-Za-z_.:-]{8,100}$/.test(text);
    if (kind === "game_id")
        return /^[A-Za-z0-9_.:@#-]{2,100}$/.test(text);
    if (kind === "account")
        return !/^https?:\/\//i.test(text) || /^https?:\/\//i.test(text);
    return /^https?:\/\//i.test(text) || /^@?[A-Za-z0-9_.-]{3,}$/.test(text);
}
const kuraimiAccounts = store.paymentAccounts ??= { YER_NORTH: "", YER_SOUTH: "", SAR: "", USD: "" };
const paymentCommonAccounts = store.paymentCommonAccounts ??= { onecash: "", jawali: "", jeeb: "", cash: "" };
paymentCommonAccounts.north_transfer ??= "";
paymentCommonAccounts.bcash_syria ??= "";
paymentCommonAccounts.iraq_zain_cash ??= "";
paymentCommonAccounts.iraq_mastercard ??= "";
const BCASH_SYRIA_RECIPIENT_NAME = String(process.env.BCASH_SYRIA_RECIPIENT_NAME ?? "").trim();
function paymentCommonAccount(method) { return paymentCommonAccounts[method] ?? paymentCommonAccounts.onecash; }
const southPaymentMethodPath = resolve(process.env.SOUTH_PAYMENT_METHOD_PATH?.trim() || "./south-payment-method.json");
function loadSouthPaymentMethodConfig() {
    let fromFile = null;
    if (existsSync(southPaymentMethodPath)) {
        try {
            fromFile = normalizeSouthPaymentMethod(JSON.parse(readFileSync(southPaymentMethodPath, "utf8")));
            if (!fromFile) console.warn("South payment method file is present but disabled or invalid; falling back to saved configuration.");
        }
        catch (error) {
            console.warn("South payment method file could not be loaded:", error instanceof Error ? error.message : "invalid JSON");
        }
    }
    if (fromFile) {
        const current = normalizeSouthPaymentMethod(store.southPaymentMethod);
        if (JSON.stringify(current) !== JSON.stringify(fromFile)) {
            store.southPaymentMethod = fromFile;
            save();
        }
        return fromFile;
    }
    const saved = normalizeSouthPaymentMethod(store.southPaymentMethod);
    if (saved) store.southPaymentMethod = saved;
    return saved;
}
let southPaymentMethod = loadSouthPaymentMethodConfig();
function kuraimiAccountFor(user) { const currency = normalizeCurrency(user?.currency); return kuraimiAccounts[currency.code] ?? kuraimiAccounts.YER_SOUTH; }
function paymentCurrencyKeyboard(method = "kuraimi") { const prefix = method; return { inline_keyboard: [[{ text: "🇺🇸 الدولار الأمريكي", callback_data: `${prefix}_currency_USD` }], [{ text: "🇸🇦 الريال السعودي", callback_data: `${prefix}_currency_SAR` }], [{ text: "🇾🇪 الريال اليمني الشمال", callback_data: `${prefix}_currency_YER_NORTH` }], [{ text: "🇾🇪 الريال اليمني الجنوب", callback_data: `${prefix}_currency_YER_SOUTH` }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] }; }
function iraqPaymentCurrencyKeyboard(method) { return { inline_keyboard: [[{ text: "🇺🇸 الدولار الأمريكي (USD)", callback_data: `${method}_currency_USD` }], [{ text: "🇮🇶 الدينار العراقي (IQD)", callback_data: `${method}_currency_IQD` }], [{ text: "🔙 اختيار طريقة الدفع", callback_data: "pay_iraq" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] }; }
function kuraimiCurrencyKeyboard() { return paymentCurrencyKeyboard("kuraimi"); }
function paymentAmountKeyboard(method = "kuraimi") { return { inline_keyboard: [[{ text: "🔙 اختيار العملة", callback_data: `pay_${method}` }], [{ text: "🔙 إلغاء", callback_data: "top_up" }]] }; }
function kuraimiAmountKeyboard() { return paymentAmountKeyboard("kuraimi"); }
function iraqPaymentOptionsKeyboard() { return { inline_keyboard: [[{ text: "📱 زين كاش", callback_data: "pay_iraq_zain_cash" }], [{ text: "💳 ماستر كارد (MASTER CARD)", callback_data: "pay_iraq_mastercard" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] }; }
function iraqPaymentConfirmKeyboard() { return { inline_keyboard: [[{ text: "✅ تم الدفع (إرسال إثبات)", callback_data: "iraq_paid" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] }; }
function kuraimiPaymentMessage(amount, selectedCurrency) {
    const currency = normalizeCurrency(selectedCurrency);
    const account = kuraimiAccounts[currency.code] ?? kuraimiAccounts.YER_SOUTH;
    return `💸︙تفاصيل الدفع عبر بنك الكريمي

💱 العملة المختارة: ${currency.label}
💰 المبلغ المطلوب تحويله: ${formatNumber(amount, 4)} ${currency.code === "USD" ? "USD" : currency.symbol}
📌 الحساب المطلوب لهذه العملة: <code>${account}</code>

📦 تفاصيل الدفع: بنك الكريمي
👤 اسم المستفيد: عمر علي عبد الله ناصر قحطان

🏦 حسابات الكريمي:
🇸🇦 ريال سعودي: <code>${kuraimiAccounts.SAR}</code>
🇺🇸 دولار أمريكي: <code>${kuraimiAccounts.USD}</code>
🇾🇪 ريال يمني شمال: <code>${kuraimiAccounts.YER_NORTH}</code>
🇾🇪 ريال يمني جنوب: <code>${kuraimiAccounts.YER_SOUTH}</code>

⚠️ تنبيه مهم:
• الحسابات البنكية والمحافظ قد تتغير في أي وقت.
• لا تعتمد على حسابات قديمة محفوظة لديك.
• احصل على بيانات الحساب من البوت في كل مرة تريد فيها الشحن.
• الإدارة غير مسؤولة عن التحويل إلى حساب غير صحيح.
━━━━━━━━━━━━━━━━━━━━

💰 العمولة: 0%
⚡ السرعة: بعد تأكيد الإدارة

بعد إتمام التحويل اضغط «✅ تم الدفع (إرسال إثبات)».`;
}
function southTransferPaymentMessage(amount, accountIndex) { return buildSouthPaymentMessage(southPaymentMethod, amount, value => formatNumber(value, 2), accountIndex); }
function southPaymentAccountsKeyboard() {
    const accounts = southPaymentMethod?.accounts ?? [];
    const rows = accounts.map((account, index) => [{ text: `🏦 ${String(account.name).slice(0, 52)}`, callback_data: `south_exchange_${index}` }]);
    rows.push([{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]);
    return { inline_keyboard: rows };
}
function southTransferAccountPromptKeyboard() {
    return { inline_keyboard: [[{ text: "🔁 اختيار صرّاف آخر", callback_data: "south_transfer_choose_exchange" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] };
}
function southTransferPaymentKeyboard() {
    return { inline_keyboard: [[{ text: "✅ تم التحويل (إرسال الإثبات)", callback_data: "south_transfer_paid" }], [{ text: "🔁 اختيار صرّاف آخر", callback_data: "south_transfer_choose_exchange" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] };
}
function walletPaymentMessage(amount, selectedCurrency, method) {
    const currency = normalizeCurrency(selectedCurrency);
    const names = { onecash: "ون كاش", jawali: "جوالي", jeeb: "جيب", cash: "كاش", north_transfer: "حوالات شمالية (أي صرافة داخل الشمال)", bcash_syria: "شام كاش" };
    const name = names[method] ?? method;
    if (method === "bcash_syria") return `💸︙تفاصيل الدفع عبر شام كاش

💱 العملة المختارة: الدولار الأمريكي USD
💰 المبلغ المطلوب تحويله: ${formatNumber(amount, 2)} USD فقط

💳 طريقة الدفع: شام كاش
📍 العنوان: <code>${paymentCommonAccounts.bcash_syria}</code>
👤 اسم المستفيد: <code>${BCASH_SYRIA_RECIPIENT_NAME}</code>

⚠️ حوّل المبلغ بالدولار الأمريكي فقط، وتأكد من مطابقة عنوان بي كاش واسم المستفيد قبل التحويل.
━━━━━━━━━━━━━━━━━━━━

💰 العمولة: 0%
⚡ السرعة: بعد تأكيد الإدارة

بعد إتمام التحويل اضغط «✅ تم الدفع (إرسال إثبات)».`;
    
    return `💸︙تفاصيل الدفع عبر ${name}

💱 العملة المختارة: ${currency.label}
💰 المبلغ المطلوب تحويله: ${formatNumber(amount, 4)} ${currency.code === "USD" ? "USD" : currency.symbol}

💳 طريقة الدفع: ${name}
🔢 الرقم: <code>${paymentCommonAccount(method)}</code>
👤 اسم المستفيد: <code>عمر علي عبد الله ناصر قحطان</code>

⚠️ تأكد من صحة الرقم واسم المستفيد قبل التحويل.
━━━━━━━━━━━━━━━━━━━━

💰 العمولة: 0%
⚡ السرعة: بعد تأكيد الإدارة

بعد إتمام التحويل اضغط «✅ تم الدفع (إرسال إثبات)».`;
}
function rechargeAdminKeyboard(id) { return { inline_keyboard: [[{ text: "🔎 مطابقة مبلغ السند", callback_data: `deposit_approve_${id}` }, { text: "❌ رفض السند", callback_data: `deposit_reject_${id}` }]] }; }
function rechargeVerifiedAdminKeyboard(id) { return { inline_keyboard: [[{ text: "✅ الموافقة وإضافة الرصيد", callback_data: `deposit_approve_${id}` }, { text: "❌ رفض السند", callback_data: `deposit_reject_${id}` }]] }; }
function rechargeCancelKeyboard() { return { inline_keyboard: [[{ text: "🔙 إلغاء", callback_data: "top_up" }]] }; }
const CRYPTO_PAYMENT_METHODS = new Set(["binance", "bep20", "trc20"]);
function isCryptoPaymentMethod(method) { return CRYPTO_PAYMENT_METHODS.has(String(method ?? "")); }
function isCryptoAmountMethod(method) { return isCryptoPaymentMethod(method) || String(method ?? "") === "binance_pay"; }
function utcExpiryLabel(timestamp) { return `${new Date(timestamp).toISOString().replace("T", " ").slice(0, 19)} UTC`; }
function cryptoPaymentKeyboard(method) {
    const isBinancePay = method === "binance_pay";
    if (isBinancePay) return binancePayAutomaticPaymentKeyboard();
    const copiedValue = isBinancePay ? binancePayRecipientId() : method === "bep20" ? bscReceivingAddress() : tronReceivingAddress();
    return { inline_keyboard: [
        [{ text: isBinancePay ? "📋 نسخ معرّف Binance Pay" : "📋 نسخ عنوان المحفظة", copy_text: { text: copiedValue } }],
        [{ text: "✅ تم الدفع (أرسل رقم العملية)", callback_data: `payment_txid_${method}` }],
        [{ text: "❌ إلغاء العملية", callback_data: "top_up" }],
    ] };
}
function cryptoPaymentMessage(method, session) {
    const amount = Number(session.amount).toFixed(2);
    const expires = utcExpiryLabel(session.expiresAtMs);
    if (method === "binance_pay") return binancePayAutomaticPaymentMessage(session);
    if (method === "bep20") return `📌 تحويل محفظة USDT\n\n📱 افتح محفظتك وأرسل USDT عبر شبكة BNB Smart Chain (BEP20).\n\n📋 عنوان المحفظة المستلمة:\n<code>${bscReceivingAddress()}</code>\n🌐 الشبكة: سلسلة BNB الذكية (BEP20)\n⌛ ينتهي في: ${expires}\n\n🚨 أرسل USDT فقط عبر شبكة BEP20. قد يؤدي استخدام شبكة أخرى إلى فقدان أموالك.\n\n━━━━━━━━━━━━━━━\n💵 المبلغ الدقيق: <b>${amount} USDT</b>\n⚠️ أرسل المبلغ بالضبط، ولا تقرّبه. المبلغ الأقل أو الأكثر قد يمنع المطابقة التلقائية.\n🔒 التأكيدات المطلوبة: ${BSC_REQUIRED_CONFIRMATIONS}.\n\n🧾 بعد الإرسال اضغط «تم الدفع» وأرسل رقم المعاملة (TxID).`;
    return `📌 تحويل محفظة USDT\n\n📱 افتح محفظتك وأرسل USDT عبر شبكة TRON (TRC20).\n\n📋 عنوان المحفظة المستلمة:\n<code>${tronReceivingAddress()}</code>\n🌐 الشبكة: TRON (TRC20)\n⌛ ينتهي في: ${expires}\n\n🚨 أرسل USDT فقط عبر شبكة TRC20. قد يؤدي استخدام شبكة أخرى إلى فقدان أموالك.\n\n━━━━━━━━━━━━━━━\n💵 المبلغ الدقيق: <b>${amount} USDT</b>\n⚠️ أرسل المبلغ بالضبط، ولا تقرّبه. المبلغ الأقل أو الأكثر قد يمنع المطابقة التلقائية.\n🔒 التأكيدات المطلوبة: ${TRON_REQUIRED_CONFIRMATIONS}.\n\n🧾 بعد الإرسال اضغط «تم الدفع» وأرسل رقم المعاملة (TxID).`;
}
function binancePayAutomaticPaymentMessage(session) {
    const amount = Number(session.amount).toFixed(2);
    const recipientId = session.destinations?.binancePayId ?? binancePayRecipientId();
    return `🔶 شحن الرصيد تلقائيًا عبر Binance Pay\n\n💵 مبلغ الإيداع: <b>$${amount} USD</b>\n\nأرسل القيمة نفسها بالضبط بعملة USDT عبر Binance Pay إلى المعرّف التالي:\n<code>${recipientId}</code>\n\nبعد التحويل اضغط «تم الدفع (أرسل رقم العملية)» والصق Transaction ID من سجل Binance Pay. سيتحقق البوت تلقائيًا من المستلم والمبلغ والعملة ووقت التحويل، ثم يضيف الرصيد عند نجاح التحقق. لا ترسل صورة سند بدل رقم العملية.`;
}
function binanceAggregatePaymentMessage(session) {
    const amount = Number(session.amount).toFixed(2);
    const destinations = session.destinations ?? paymentDestinations();
    return `🔶 شحن الرصيد عبر Binance
💵 مبلغ الإيداع: <b>$${amount} USD</b>
حوّل المبلغ نفسه عبر طريقة واحدة من الطرق التالية:
🟡 <b>Binance Pay ID</b>
<code>${destinations.binancePayId}</code>
🔴 <b>عنوان TRX (TRC20)</b>
<code>${destinations.trc20Address}</code>
🟨 <b>عنوان BNB (BEP20)</b>
<code>${destinations.bep20Address}</code>
⚠️ أرسل المبلغ نفسه بالضبط، واستخدم الشبكة المطابقة للعنوان.
بعد التحويل اضغط «✅ تم الدفع (أرسل رقم العملية)» وأرسل Transaction ID أو TxID فقط، وليس صورة. سيتحقق البوت تلقائيًا من المستلم والشبكة والمبلغ قبل إضافة الرصيد.`;
}
function binanceAggregatePaymentKeyboard() {
    return { inline_keyboard: [
        [{ text: "✅ تم الدفع (أرسل رقم العملية)", callback_data: "payment_txid_binance" }],
        [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }],
    ] };
}
function binancePayAutomaticPaymentKeyboard() {
    return { inline_keyboard: [
        [{ text: "✅ تم الدفع (أرسل رقم العملية)", callback_data: "payment_txid_binance_pay" }],
        [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }],
    ] };
}
function paymentQrImageUrl(method) {
    const address = method === "bep20" ? bscReceivingAddress() : tronReceivingAddress();
    return `https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=${encodeURIComponent(address)}`;
}
const activeChainVerifications = new Set();
let lastBinancePayQueryAt = 0;
function existingCryptoTransaction(method, transactionId) {
    const normalized = String(transactionId ?? "").trim().toLowerCase().replace(/^0x/, "");
    const cryptoMethods = new Set(["binance_pay", "bep20", "trc20", "binance"]);
    return store.depositRequests.find(item => cryptoMethods.has(item.method) && String(item.transactionHash ?? item.transactionId ?? "").trim().toLowerCase().replace(/^0x/, "") === normalized);
}
function cryptoMethodLabel(method) {
    return ({ binance_pay: "Binance Pay", bep20: "USDT (BEP20)", trc20: "USDT (TRC20)", binance: "Binance (تحقق تلقائي)" })[method] ?? paymentMethodLabel(method);
}
async function creditVerifiedCryptoDeposit(request, confirmations = null) {
    if (!request || request.status !== "pending_confirmation") return false;
    request.status = "approved";
    request.reviewedAt = new Date().toISOString();
    if (confirmations !== null && confirmations !== undefined) request.confirmations = Number(confirmations);
    const user = getUser(request.userId);
    user.balance = roundServicePrice(Number(user.balance ?? 0) + Number(request.baseAmount));
    const reference = request.transactionHash ?? request.transactionId;
    logBalance(request.userId, request.baseAmount, "credit", `شحن ${cryptoMethodLabel(request.method)} بعد التحقق من المعاملة ${reference}`, null);
    save();
    await sendNotice(request.userId, `✅ تم التحقق من الإيداع وشحن رصيدك تلقائيًا.\n\n💵 المبلغ: ${Number(request.amount).toFixed(2)} USDT\n💰 الرصيد الجديد: ${formatCurrency(displayAmount(user.balance, user), 4)}${user.currency?.symbol ?? "﷼ج"}\n🔗 رقم العملية: <code>${reference}</code>\n🧾 رقم طلب الشحن: #${request.id}`);
    return true;
}
function verifyChainDeposit(request) {
    const notBeforeMs = Date.parse(request.createdAt ?? "");
    const notAfterMs = Date.parse(request.expiresAt ?? "");
    const withWindow = Number.isFinite(notBeforeMs) && Number.isFinite(notAfterMs) ? { notBeforeMs, notAfterMs } : {};
    if (request.method === "trc20") return verifyTronUsdtTransfer({
        txHash: request.transactionHash,
        expectedAmount: Number(request.amount).toFixed(2),
        rpcUrl: activeTronRpcUrl(),
        apiKey: activeTronApiKey(),
        receivingAddress: request.receivingAddress ?? tronReceivingAddress(),
        requiredConfirmations: TRON_REQUIRED_CONFIRMATIONS,
        ...withWindow,
    });
    return verifyBscUsdtTransfer({
        txHash: request.transactionHash,
        expectedAmount: Number(request.amount).toFixed(2),
        rpcUrl: activeBscRpcUrl(),
        receivingAddress: request.receivingAddress ?? bscReceivingAddress(),
        requiredConfirmations: BSC_REQUIRED_CONFIRMATIONS,
        ...withWindow,
    });
}
function providerConnectionFailureText(error, method) {
    const failure = classifyProviderError(error);
    const provider = method === "trc20" ? "TronGrid" : method === "binance_pay" ? "Binance Pay" : "مزود BNB Smart Chain";
    let detail;
    if (failure.status === "restricted_location") detail = `${provider} أعاد HTTP 451؛ قد يكون الوصول مقيّدًا بحسب الموقع/أهلية الخدمة. راجع مزوّد الخدمة وأهلية بلد الحساب/منطقة الاتصال، ولا تحاول تجاوز القيود.`;
    else if (failure.status === "access_denied") detail = `${provider} رفض الوصول (HTTP ${failure.httpStatus}). تحقق من صلاحية مفتاح القراءة أو قيود عنوان IP وإعداد مزوّد الشبكة.`;
    else if (failure.status === "rate_limited") detail = `${provider} فرض حدًّا مؤقتًا للطلبات (HTTP 429). انتظر قليلًا قبل إعادة المحاولة.`;
    else if (failure.status === "provider_unavailable") detail = `${provider} غير متاح مؤقتًا (HTTP ${failure.httpStatus}).`;
    else if (failure.status === "timeout") detail = `انتهت مهلة الاتصال بـ${provider}.`;
    else if (failure.status === "request_rejected") detail = `رفض ${provider} الطلب (HTTP ${failure.httpStatus})؛ راجع إعدادات عنوان الخدمة والاستضافة.`;
    else if (failure.status === "provider_error") detail = `أعاد ${provider} ردًا غير صالح أو خطأً في الطلب.`;
    else detail = `تعذر الوصول إلى ${provider} من الاستضافة؛ تحقق من اتصال الشبكة وعنوان RPC.`;
    return `⚠️ ${detail}\n\nلم يُضف أي رصيد. أعد المحاولة لاحقًا أو تواصل مع الدعم.`;
}
async function verifyPendingChainDeposit(request) {
    if (!request || request.status !== "pending_confirmation" || activeChainVerifications.has(request.id)) return;
    activeChainVerifications.add(request.id);
    try {
        const result = await verifyChainDeposit(request);
        if (result.status === "confirmed") await creditVerifiedCryptoDeposit(request, result.confirmations);
        else if (["failed", "amount_mismatch", "no_matching_transfer", "wrong_chain", "outside_time_window", "invalid_configuration"].includes(result.status)) {
            request.status = "verification_failed";
            request.verificationFailedAt = new Date().toISOString();
            save();
            await sendNotice(request.userId, `⚠️ تعذّر تأكيد الإيداع ${cryptoMethodLabel(request.method)} للطلب #${request.id}. لم يُضف أي رصيد. أرسل رقم العملية إلى الدعم @${supportUsername} للمراجعة.`);
        }
    }
    catch (error) {
        const failure = classifyProviderError(error);
        console.warn(`تعذر التحقق من إيداع ${request.method} (${failure.status}${failure.httpStatus ? ` HTTP ${failure.httpStatus}` : ""}).`);
    }
    finally {
        activeChainVerifications.delete(request.id);
    }
}
async function checkPendingChainDeposits() {
    const chainMethods = new Set(["bep20", "trc20"]);
    const pending = store.depositRequests.filter(item => chainMethods.has(item.method) && item.status === "pending_confirmation").slice(0, 20);
    await Promise.allSettled(pending.map(request => verifyPendingChainDeposit(request)));
}
const chainDepositCheckTimer = setInterval(() => { void checkPendingChainDeposits(); }, 20_000);
chainDepositCheckTimer.unref?.();
function transactionPrompt(method) {
    if (method === "binance_pay") return "🧾 أرسل رقم العملية (Transaction ID) من سجل Binance Pay فقط، وليس صورة السند. سيتحقق البوت تلقائيًا من المستلم والمبلغ والعملة ووقت التحويل قبل إضافة الرصيد.";
    if (method === "binance") return "🧾 أرسل رقم العملية فقط (Transaction ID / TxID) من Binance أو من سجل الشبكة المستخدمة. لا ترسل صورة سند. سيتعرف البوت تلقائيًا على طريقة التحويل ويتحقق من المستلم والشبكة والمبلغ قبل إضافة الرصيد.";
    const chain = method === "trc20" ? "TRON (TRC20)" : "BNB Smart Chain (BEP20)";
    return `🧾 الصق رقم المعاملة الخاص بك (TxID) على شبكة ${chain}.\n\nهذا الإجراء إلزامي. انسخ رقم المعاملة من محفظتك أو من مستكشف الشبكة.\n\n⌛ سنتحقق من عنوان الاستلام، والشبكة، والمبلغ الدقيق، ووقت التحويل، والتأكيدات قبل شحن الرصيد.`;
}
async function submitChainTransaction(chatId, userId, session, txHash) {
    const method = session.method;
    const duplicate = existingCryptoTransaction(method, txHash);
    if (duplicate) {
        rechargeSessions.delete(userId);
        if (duplicate.userId === userId && duplicate.status === "approved") return send(chatId, `✅ سبق التحقق من هذه المعاملة وشحن الرصيد.\n🧾 رقم الطلب: #${duplicate.id}`, rechargeCancelKeyboard());
        if (duplicate.userId === userId && duplicate.status === "pending_confirmation") return send(chatId, `⏳ هذه المعاملة قيد انتظار التأكيدات. سيُضاف الرصيد تلقائيًا بعد اكتمالها.\n🧾 رقم الطلب: #${duplicate.id}`, rechargeCancelKeyboard());
        return send(chatId, "⚠️ استُخدم رقم هذه المعاملة من قبل؛ لا يمكن احتسابه مرتين.", rechargeCancelKeyboard());
    }
    if (Date.now() > Number(session.expiresAtMs)) { rechargeSessions.delete(userId); return send(chatId, "⌛ انتهت مهلة الإيداع. لم يُضف أي رصيد؛ ابدأ عملية إيداع جديدة.", rechargeCancelKeyboard()); }
    const request = {
        id: (store.depositRequests.at(-1)?.id ?? 0) + 1,
        userId,
        amount: Number(session.amount),
        baseAmount: Number(session.baseAmount),
        currency: normalizeCurrency({ code: "USD" }),
        method,
        status: "pending_confirmation",
        transactionHash: txHash,
        receivingAddress: method === "trc20" ? (session.destinations?.trc20Address ?? tronReceivingAddress()) : (session.destinations?.bep20Address ?? bscReceivingAddress()),
        createdAt: new Date(Number(session.createdAtMs)).toISOString(),
        expiresAt: new Date(Number(session.expiresAtMs)).toISOString(),
    };
    let result;
    try { result = await verifyChainDeposit(request); }
    catch (error) { return send(chatId, providerConnectionFailureText(error, method), rechargeCancelKeyboard()); }
    if (result.status === "not_found") return send(chatId, "⚠️ لم تظهر المعاملة بعد. تأكد من رقم TxID، ثم أعد إرساله بعد تأكيد بث التحويل.", rechargeCancelKeyboard());
    if (result.status === "failed") return send(chatId, "❌ المعاملة فاشلة على الشبكة؛ لم يُضف أي رصيد.", rechargeCancelKeyboard());
    if (result.status === "outside_time_window") return send(chatId, "⌛ المعاملة خارج مهلة الإيداع المحددة؛ لم يُضف أي رصيد. تواصل مع الدعم للمراجعة.", rechargeCancelKeyboard());
    if (result.status === "amount_mismatch") return send(chatId, `⚠️ المبلغ المحوّل لا يطابق المطلوب (${Number(session.amount).toFixed(2)} USDT). لم يُضف أي رصيد؛ تواصل مع الدعم للمراجعة.`, rechargeCancelKeyboard());
    if (result.status === "no_matching_transfer") return send(chatId, `⚠️ لم أجد تحويل USDT إلى عنوان الاستلام الصحيح على ${method === "trc20" ? "TRC20" : "BEP20"}. تحقق من العملة والشبكة والعنوان.`, rechargeCancelKeyboard());
    if (result.status === "wrong_chain") return send(chatId, "⚠️ رقم المعاملة ليس على شبكة BNB Smart Chain (BEP20). لم يُضف أي رصيد.", rechargeCancelKeyboard());
    if (result.status === "invalid_configuration") return send(chatId, method === "trc20" ? "⚠️ إعداد TRON غير صحيح. راجع عنوان الاستلام وإعدادات شبكة TRON من لوحة المالك أو الاستضافة. مفتاح TronGrid اختياري عند استخدام النقطة العامة." : "⚠️ إعدادات BNB Smart Chain غير صحيحة. راجع عنوان الاستلام ورابط RPC لشبكة BEP20 من لوحة المالك أو الاستضافة.", rechargeCancelKeyboard());
    if (result.status !== "confirmed" && result.status !== "confirming") return send(chatId, "⚠️ تعذر التحقق من المعاملة. لم يُضف أي رصيد؛ حاول مرة أخرى أو تواصل مع الدعم.", rechargeCancelKeyboard());
    if (existingCryptoTransaction(method, txHash)) return send(chatId, "⚠️ سبق تسجيل رقم هذه المعاملة ولا يمكن احتسابها مرتين.", rechargeCancelKeyboard());
    store.depositRequests.push(request);
    rechargeSessions.delete(userId);
    if (result.status === "confirmed") return creditVerifiedCryptoDeposit(request, result.confirmations);
    save();
    await send(chatId, `✅ تمت مطابقة مبلغ ${Number(request.amount).toFixed(2)} USDT مع عنوان الاستلام.\n\n⏳ بانتظار ${method === "trc20" ? TRON_REQUIRED_CONFIRMATIONS : BSC_REQUIRED_CONFIRMATIONS} تأكيدات؛ سيُضاف الرصيد تلقائيًا عند اكتمالها.\n🧾 رقم طلب الشحن: #${request.id}`, rechargeCancelKeyboard());
    void verifyPendingChainDeposit(request);
}
async function submitCryptoTransaction(chatId, userId, session, rawValue) {
    if (session.method === "binance") {
        const routedMethod = detectBinanceTransactionMethod(rawValue);
        if (!routedMethod) return send(chatId, "⚠️ أرسل رقم العملية فقط كما يظهر في Binance أو مستكشف الشبكة.", rechargeCancelKeyboard());
        if (routedMethod === "binance_pay") {
            session.method = "binance_pay";
            return submitCryptoTransaction(chatId, userId, session, rawValue);
        }
        const txHash = routedMethod === "trc20" ? extractTronTransactionHash(rawValue) : extractBscTransactionHash(rawValue);
        if (!txHash) return send(chatId, `⚠️ تعذر قراءة TxID على شبكة ${routedMethod === "trc20" ? "TRON (TRC20)" : "BNB Smart Chain (BEP20)"}. أرسل رقم المعاملة الكامل أو رابطها من المستكشف.`, rechargeCancelKeyboard());
        session.method = routedMethod;
        return submitChainTransaction(chatId, userId, session, txHash);
    }
    if (session.method === "binance_pay") {
        const transactionId = String(rawValue ?? "").trim();
        if (!/^[A-Za-z0-9_.-]{5,128}$/.test(transactionId))
            return send(chatId, "⚠️ رقم Binance Pay غير صالح. أرسل Transaction ID كما يظهر في سجل العملية.", rechargeCancelKeyboard());
        if (Date.now() > Number(session.expiresAtMs)) {
            rechargeSessions.delete(userId);
            return send(chatId, "⌛ انتهت مهلة الإيداع. لم يُضف أي رصيد؛ ابدأ عملية جديدة.", rechargeCancelKeyboard());
        }
        const duplicate = existingCryptoTransaction("binance_pay", transactionId);
        if (duplicate) {
            rechargeSessions.delete(userId);
            if (duplicate.userId === userId && duplicate.status === "approved")
                return send(chatId, `✅ سبق التحقق من هذه العملية وشحن الرصيد.\n🧾 رقم الطلب: #${duplicate.id}`, rechargeCancelKeyboard());
            if (duplicate.userId === userId && duplicate.status === "pending_confirmation")
                return send(chatId, `⏳ هذه العملية مسجلة وتنتظر التحقق.\n🧾 رقم الطلب: #${duplicate.id}`, rechargeCancelKeyboard());
            return send(chatId, "⚠️ استُخدم رقم هذه العملية من قبل؛ لا يمكن احتسابها مرتين.", rechargeCancelKeyboard());
        }
        const credentials = activeBinancePayCredentials();
        if (!credentials)
            return send(chatId, "⚠️ التحقق التلقائي من Binance Pay غير مهيأ بعد. لم يُضف أي رصيد؛ أبلغ الإدارة لتضيف مفاتيح API بصلاحية قراءة سجل Pay فقط وتختبر الاتصال قبل إعادة المحاولة.", rechargeCancelKeyboard());
        let result;
        try {
            result = await verifyBinancePayTransaction({
                transactionId,
                expectedAmount: Number(session.amount).toFixed(2),
                recipientId: session.destinations?.binancePayId ?? binancePayRecipientId(),
                notBeforeMs: Number(session.createdAtMs),
                notAfterMs: Number(session.expiresAtMs),
                ...credentials,
            });
        } catch (error) {
            return send(chatId, providerConnectionFailureText(error, "binance_pay"), rechargeCancelKeyboard());
        }
        if (result.status === "not_found")
            return send(chatId, "⚠️ لم يظهر رقم العملية في سجل Binance Pay بعد. تأكد من Transaction ID وانتظر قليلًا ثم أعد إرساله. لم يُضف أي رصيد.", rechargeCancelKeyboard());
        if (result.status === "expired") {
            rechargeSessions.delete(userId);
            return send(chatId, "⌛ انتهت مهلة التحقق من عملية Binance Pay. لم يُضف أي رصيد؛ ابدأ عملية إيداع جديدة.", rechargeCancelKeyboard());
        }
        const validationMessages = {
            invalid_configuration: "إعداد التحقق التلقائي أو معرّف المستلم غير صالح؛ لم يُضف أي رصيد. أبلغ الإدارة لمراجعة إعداد Binance Pay.",
            invalid_request: "رقم العملية أو بيانات الطلب غير صالحة؛ لم يُضف أي رصيد.",
            wrong_type: "العملية ليست تحويل Binance Pay مؤهلًا؛ لم يُضف أي رصيد.",
            outside_time_window: "وقت العملية خارج مهلة الإيداع؛ لم يُضف أي رصيد.",
            recipient_mismatch: "العملية لم تصل إلى معرّف Binance Pay الخاص بالبوت؛ لم يُضف أي رصيد.",
            not_incoming: "لم يسجل Binance العملية كدفعة واردة؛ لم يُضف أي رصيد.",
            amount_mismatch: `المبلغ أو العملة لا يطابقان المطلوب (${Number(session.amount).toFixed(2)} USDT)؛ لم يُضف أي رصيد.`,
        };
        if (result.status !== "confirmed")
            return send(chatId, `⚠️ ${validationMessages[result.status] ?? "تعذر التحقق من العملية؛ لم يُضف أي رصيد. حاول لاحقًا أو تواصل مع الدعم."}`, rechargeCancelKeyboard());
        if (existingCryptoTransaction("binance_pay", transactionId))
            return send(chatId, "⚠️ سبق تسجيل رقم هذه العملية ولا يمكن احتسابها مرتين.", rechargeCancelKeyboard());
        const request = {
            id: (store.depositRequests.at(-1)?.id ?? 0) + 1,
            userId,
            amount: Number(session.amount),
            baseAmount: Number(session.baseAmount),
            currency: normalizeCurrency({ code: "USD" }),
            method: "binance_pay",
            status: "pending_confirmation",
            transactionId,
            createdAt: new Date(Number(session.createdAtMs)).toISOString(),
            expiresAt: new Date(Number(session.expiresAtMs)).toISOString(),
        };
        store.depositRequests.push(request);
        rechargeSessions.delete(userId);
        return creditVerifiedCryptoDeposit(request);
    }
    const txHash = session.method === "trc20" ? extractTronTransactionHash(rawValue) : extractBscTransactionHash(rawValue);
    if (!txHash) return send(chatId, `⚠️ أرسل رقم TxID صحيحًا أو رابط المعاملة من مستكشف ${session.method === "trc20" ? "TRONSCAN" : "BscScan"}.`, rechargeCancelKeyboard());
    return submitChainTransaction(chatId, userId, session, txHash);
}
function paymentMethodLabel(method) { const customMatch = /^custom_(\d+)$/.exec(String(method ?? "")); if (customMatch) return store.paymentMethods.find(item => item.id === Number(customMatch[1]))?.name ?? `طريقة دفع مخصصة #${customMatch[1]}`; return ({ kuraimi: "بنك الكريمي", iraq_zain_cash: "الدفع من العراق — زين كاش", iraq_mastercard: "الدفع من العراق — ماستر كارد", jordan: "الدفع من الأردن — Orange Money", algeria: "الدفع من الجزائر — BaridiMob", lebanon: "الدفع من لبنان — Whish Money", binance: "Binance (تحقق تلقائي)", binance_pay: "Binance Pay (تحقق تلقائي)", bep20: "USDT (BEP20)", trc20: "USDT (TRC20)", onecash: "ون كاش", jawali: "جوالي", jeeb: "جيب", cash: "كاش", north_transfer: "حوالات شمالية (أي صرافة داخل الشمال)", bcash_syria: "شام كاش", south_transfer: "دفع الجنوب (ريال سعودي)" })[method] ?? "بنك الكريمي"; }
function maskSensitive(value, keepStart = 3, keepEnd = 3) {
    const text = String(value ?? "");
    if (text.length <= keepStart + keepEnd) return "••••";
    return `${text.slice(0, keepStart)}••••${text.slice(-keepEnd)}`;
}
function depositTopUpButton(method) {
    const customMethod = /^custom_\d+$/.test(String(method ?? "").trim().toLowerCase());
    const normalized = customMethod ? "bot" : method === "binance_pay" ? "binance" : String(method ?? "").trim().toLowerCase();
    if (!botUsername || !/^\w+$/.test(normalized)) return { inline_keyboard: [] };
    return { inline_keyboard: [[{ text: customMethod ? "💳 فتح البوت لطرق الشحن" : `💳 تغذية الحساب عبر ${paymentMethodLabel(method)}`, url: `https://t.me/${botUsername}?start=${customMethod ? "BOT" : `TOPUP-${normalized}`}` }]] };
}
async function notifyDepositAdmin(request, message) {
    const user = getUser(request.userId);
    const forwarded = await call("forwardMessage", { chat_id: OWNER_ID, from_chat_id: request.userId, message_id: message.message_id });
    if (!forwarded.ok) console.warn("Deposit receipt forward failed:", forwarded.description ?? "unknown error");
    await send(OWNER_ID, `💳︙طلب شحن جديد بانتظار المراجعة

🧾︙رقم الطلب: #${request.id}
👤︙الحساب: ${accountCode(request.userId)}
🆔︙ID: ${request.userId}
💰︙المبلغ: ${formatNumber(request.amount, 4)}${request.currency.symbol}
🏦︙الطريقة: ${escapeHtml(paymentMethodLabel(request.method))}
${request.paymentOption ? `🏦︙الصراف المختار: ${escapeHtml(request.paymentOption)}\n` : ""}📅︙الوقت: ${request.createdAt}

		⚠️ عند القبول سيطلب البوت إدخال المبلغ الظاهر في السند للتحقق من مطابقته.`, rechargeAdminKeyboard(request.id));
    if (ordersChannelEnabled && ordersChannelId && ordersChannelId !== String(OWNER_ID)) {
        const channelText = `💳︙طلب شحن جديد\n\n🧾︙رقم الطلب: #${request.id}\n👤︙الحساب: ${escapeHtml(maskSensitive(accountCode(request.userId), 5, 3))}\n💰︙المبلغ: ${formatNumber(request.amount, 4)}${request.currency.symbol}\n🏦︙الطريقة: ${escapeHtml(paymentMethodLabel(request.method))}\n📅︙الوقت: ${escapeHtml(request.createdAt)}`;
        const channelResult = await send(ordersChannelId, channelText, depositTopUpButton(request.method));
        if (!channelResult.ok) console.warn("Deposit channel notification failed:", channelResult.description ?? "unknown error");
    }
}
async function beginDepositAmountReview(chatId, messageId, adminId, requestId) {
    const request = store.depositRequests.find(item => Number(item.id) === Number(requestId));
    if (!request) return editMessage(chatId, messageId, "⚠️ طلب الشحن غير موجود.", { inline_keyboard: [] });
    if (request.status !== "pending") return editMessage(chatId, messageId, `ℹ️ تمت معالجة الطلب مسبقًا بحالة: ${request.status === "approved" ? "تمت الموافقة" : "مرفوض"}.`, { inline_keyboard: [] });
    depositAmountReviewSessions.set(adminId, { requestId: request.id, chatId, messageId });
    const result = await send(chatId, `🔎 مطابقة مبلغ سند الشحن #${request.id}\n\nافتح السند المحوّل أعلاه، ثم أرسل الرقم الفعلي الظاهر في السند فقط.\nالمبلغ المطلوب: ${formatNumber(request.amount, 4)}${request.currency?.symbol ?? ""}\n\nإذا تطابق المبلغان حتى أربع منازل عشرية، سيعتمد البوت الطلب ويضيف الرصيد تلقائيًا بعملة المستخدم المختارة. وإذا اختلفا، سيرفض الطلب تلقائيًا دون إضافة رصيد.`, { inline_keyboard: [[{ text: "❌ إلغاء التحقق", callback_data: `deposit_amount_review_cancel_${request.id}` }]] });
    if (!result?.ok) {
        depositAmountReviewSessions.delete(adminId);
        return editMessage(chatId, messageId, "⚠️ تعذر بدء مطابقة المبلغ. بقي الطلب بانتظار المراجعة ولم يُضف الرصيد.", rechargeAdminKeyboard(request.id));
    }
    return result;
}
async function handleDepositDecision(chatId, messageId, adminId, requestId, approve) {
    if (!isAdmin(adminId)) return;
    const request = store.depositRequests.find(item => item.id === requestId);
    if (!request) return editMessage(chatId, messageId, "⚠️ طلب الشحن غير موجود.", providerBackKeyboard);
    if (request.status !== "pending") return editMessage(chatId, messageId, `ℹ️ تمت معالجة الطلب مسبقًا بحالة: ${request.status === "approved" ? "تمت الموافقة" : "مرفوض"}.`, providerBackKeyboard);
    if (approve && (!request.receiptAmountVerified || !compareReceiptAmount(request.amount, request.receiptAmount).matches))
        return send(chatId, "⚠️ لم يُضف الرصيد. يجب مطابقة المبلغ الظاهر على السند أولًا بالضغط على زر قبول الطلب مجددًا.");
    request.status = approve ? "approved" : "rejected";
    request.reviewedAt = new Date().toISOString();
    request.reviewedBy = adminId;
    if (approve) {
        const user = getUser(request.userId);
        const previousBalance = Number(user.balance ?? 0);
        user.balance = roundServicePrice(Number(user.balance ?? 0) + request.baseAmount);
        const balanceBefore = `${formatCurrency(displayAmount(previousBalance, user), 4)}${user.currency.symbol}`;
        const balanceAfter = `${formatCurrency(displayAmount(user.balance, user), 4)}${user.currency.symbol}`;
        const creditedAmount = `${formatCurrency(displayAmount(request.baseAmount, user), 4)}${user.currency.symbol}`;
        const paymentDescription = request.paymentOption ? `${paymentMethodLabel(request.method)} — ${request.paymentOption}` : paymentMethodLabel(request.method);
        logBalance(request.userId, request.baseAmount, "credit", `شحن ${paymentDescription} بعد موافقة سند #${request.id}`, adminId);
        save();
        await sendNotice(request.userId, `✅ تم قبول سند التحويل وشحن حسابك بنجاح.

💸 مبلغ التحويل: ${formatNumber(request.amount, 4)}${request.currency.symbol}
➕ الرصيد المضاف إلى حسابك: ${creditedAmount}
💳 رصيدك قبل الشحن: ${balanceBefore}
💳 رصيدك بعد الشحن: ${balanceAfter}
🧾 رقم العملية: #${request.id}`);
        return editMessage(chatId, messageId, `✅ تمت الموافقة على سند الشحن #${request.id} وشحن الحساب ${accountCode(request.userId)}.\n\n💸 مبلغ التحويل: ${formatNumber(request.amount, 4)}${request.currency.symbol}\n➕ المبلغ المضاف إلى رصيد الحساب: ${creditedAmount}\n💳 الرصيد قبل الشحن: ${balanceBefore}\n💳 الرصيد بعد الشحن: ${balanceAfter}`, { inline_keyboard: [] });
    }
    save();
    await sendNotice(request.userId, `❌ تم رفض سند التحويل رقم #${request.id}.

إذا كان التحويل صحيحًا، أرسل سندًا واضحًا أو تواصل مع الدعم @${supportUsername}.`);
    return editMessage(chatId, messageId, `❌ تم رفض سند الشحن #${request.id}.`, { inline_keyboard: [] });
}
function paymentMethodMessage(method) {
    const common = `⚠️ تنبيه: تأكد من اسم المستفيد والرقم قبل التحويل، والأرقام داخل <code>كود</code> قابلة للنسخ.\n\nبعد التحويل أرسل صورة السند إلى الدعم للمراجعة.\n\nدعم: @${supportUsername}`;
    if (method === "binance_pay" || method === "binance") return `🔶 Binance Pay — إيداع بالدولار مع إرسال سند ومراجعة الإدارة.`;
    if (["onecash", "jawali", "jeeb", "cash"].includes(method)) return `💳︙طريقة الدفع: ${({ onecash: "ون كاش", jawali: "جوالي", jeeb: "جيب", cash: "كاش" })[method]}\n\n🔢 الرقم: <code>${paymentCommonAccount(method)}</code>\n👤 الاسم: <code>عمر علي عبد الله ناصر قحطان</code>\n\n${common}`;
    if (method === "international") return `4- الحوالات الدولية\nأرسل اسم دولتك وسيتم تزويدك بطريقة الدفع المناسبة.\n\nتواصل بدعم: @${supportUsername}`;
    return "";
}
function rechargeMessage(id) { const currency = normalizeCurrency(getUser(id).currency ?? { code: "YER_SOUTH" }); return `💳 شحن حسابك\n\nاختر طريقة الشحن من الأزرار أدناه.\n\nللمساعدة تواصل مع الدعم: @${supportUsername}\n\nعملة الحساب: ${currency.label}`; }
function jewelsMessage(id) { const user = getUser(id); const currency = user.currency ?? { label: "يمني / جنوب 🇾🇪", symbol: "﷼ج" }; const value = displayAmount(user.jewels * 0.0155, user); return `🎁 مكافآتي\n\nيمكنك ربح رصيد مجاناً من خلال كسب الجواهر 💎🔥\n\n1️⃣ عند تقديم طلبية رشق جديدة، ستكسب مقابل كل 1$ يتم إنفاقه 5 جواهر 💎، أو مقابل كل 5$ ستكسب 25 جوهرة 💎 مجاناً تضاف إلى حسابك.\n\n2️⃣ بعد كسب الجواهر تستطيع تحويلها إلى رصيد في حسابك واستخدامه في جميع خدمات البوت 📲\n\n⭐️︙رصيدك الآن: ${user.jewels.toFixed(6)} جوهرة 💎\n💵︙ما يعادلها: ${formatCurrency(value, 4)}${currency.symbol}\n🔄︙أدنى حد للتحويل: 5 جوهرة 💎\n\nتستطيع تحويل الجواهر إلى رصيد من خلال الزر الموجود بالأسفل 👇`; }
const termsMessage = `⚠️︙أشياء يجب الانتباه لها قبل استخدام البوت\n\nأولاً: تتوفر خدمات متنوعة: ثابتة، غير ثابتة، مع ضمان أو بدونه، سريعة، بطيئة، ورخيصة أو عالية الجودة، ويتم توضيح نوع كل خدمة في تفاصيلها.\n\nثانياً: الخدمات الثابتة بدون ضمان لا تعني ضمانًا رسميًا مدى الحياة.\n\nثالثاً: الضمان يكون للمدة الموضحة في تفاصيل الخدمة فقط.\n\nرابعاً: قد تتأخر الطلبات النادرة بسبب ضغط السيرفرات، وسيتم تنفيذها أو إلغاؤها إذا تجاوز التأخير 24 ساعة.\n\nخامساً: يمكن طلب إلغاء الطلب قيد التنفيذ من قسم طلباتي، وسيتم إرسال الإلغاء إلى المزوّد أولًا. لا يُعاد الرصيد إلا بعد نجاح الإلغاء لدى المزوّد.\n\nسادساً: يمنع استخدام الخدمات في النصب أو الاحتيال أو المحتوى المخالف للقوانين أو الشريعة، ويتحمل المستخدم المسؤولية.\n\nسابعاً: لا يمكن استرداد المبلغ بعد شحن الرصيد.\n\nثامناً: تأكد من صحة الرابط أو المعرف قبل إرسال الطلب.\n\n━━━━━━━━━━━━\n📱 قسم الأرقام الوهمية\n━━━━━━━━━━━━\n\nلا نضمن الرقم بعد استلام رمز التفعيل، ويمنع استخدامه في أي نشاط مخالف.\n\n🧑‍✈️ للاستفسارات تواصل مع الدعم الفني @${supportUsername}`;
const currencyChoices = { currency_yemen_north: { code: "YER_NORTH", label: "ريال يمني / شمال 🇾🇪", symbol: "﷼ش" }, currency_yemen_south: { code: "YER_SOUTH", label: "ريال يمني / جنوب 🇾🇪", symbol: "﷼ج" }, currency_sar: { code: "SAR", label: "ريال سعودي 🇸🇦", symbol: "ر.س" }, currency_usd: { code: "USD", label: "الدولار الأمريكي 🇺🇸", symbol: "$" } };
const replies = { new_order: "🧾 اختر نوع الخدمة المطلوبة.", virtual_numbers: "🔢︙لا توجد أرقام وهمية حاليًا.", games: "🎮 اكتب اسم اللعبة والخدمة المطلوبة.", favorites: "✨ لا توجد خدمات مفضلة مضافة حتى الآن.", top_up: "💳 اكتب مبلغ الشحن المطلوب.", card_top_up: "🎟 اكتب نوع الكرت والقيمة المطلوبة.", telegram_accounts: "📱︙لا توجد أرقام حسابات تيليجرام حاليًا.", store: "🛍 اكتب تفاصيل البيع أو الشراء.", api_key: "🌐 أرسل /api لإصدار مفتاح API الخاص بك.", refund: "🔄 أرسل رقم الطلب أو رابطه.", transfer: "↔️ أرسل آيدي المستخدم والمبلغ المطلوب تحويله.", settings: "⚙️ اختر الإعداد الذي تريد تغييره.", support: "🎧 أرسل مشكلتك أو استفسارك في رسالة واحدة." };
function clearInteractiveSessions(userId, preserveStore = null) {
    const preservedStores = Array.isArray(preserveStore) ? preserveStore : [preserveStore];
    for (const sessions of interactiveSessionStores) {
        if (!preservedStores.includes(sessions)) {
            if (sessions === binancePayCredentialSessions) {
                const pendingCredentials = sessions.get(userId);
                if (pendingCredentials) pendingCredentials.apiKey = "";
            }
            sessions.delete(userId);
        }
    }
    assistantTextHistory.delete(userId);
}
async function deleteSensitiveCredentialMessage(chatId, messageId) {
    try { return Boolean((await call("deleteMessage", { chat_id: chatId, message_id: messageId })).ok); }
    catch { return false; }
}
function credentialMessageDeletionNote(deleted) {
    return deleted ? "" : "\n\n⚠️ لم أتمكن من حذف رسالتك تلقائيًا؛ احذف رسالة المفتاح يدويًا من هذه المحادثة.";
}
function sessionStoreForCallback(data) {
    if (data.startsWith("contest_")) return [contestEntrySessions, contestAdminSessions];
    if (data.startsWith("deposit_amount_review_cancel_")) return depositAmountReviewSessions;
    if (data === "confirm_provider_order" || data.startsWith("service_instructions_")) return orderSessions;
    if (data.startsWith("admin_credit_currency_")) return accountAdminSessions;
    if (data.startsWith("manual_ai_service_delete_confirm_") || data.startsWith("manual_ai_service_delete_cancel_")) return manualAiServiceDeleteSessions;
    if (data.startsWith("manual_ai_stock_delete_confirm_") || data.startsWith("manual_ai_stock_delete_cancel_")) return manualStockDeleteSessions;
    if (data.startsWith("tool_confirm_")) return toolPurchaseSessions;
    if (data.startsWith("transfer_currency_")) return transferSessions;
    if (data === "refund_confirm") return refundSessions;
    if (data === "payment_account_binance_set" || data === "payment_account_binance_cancel") return binancePayCredentialSessions;
    if (["gemini_api_set", "gemini_api_cancel"].includes(data)) return geminiCredentialSessions;
    if (data === "payment_destination_cancel") return paymentAccountEditSessions;
    if (data === "payment_account_tron_set_key" || data === "payment_account_tron_set_rpc" || data === "payment_account_tron_cancel"
        || data === "payment_account_bsc_set_rpc" || data === "payment_account_bsc_cancel") return networkCredentialSessions;
    if (data === "kuraimi_enter_amount" || data === "kuraimi_paid" || data === "iraq_paid" || data === "bcash_syria_paid" || data === "south_transfer_paid" || data === "south_transfer_choose_exchange" || /^south_exchange_\d+$/.test(data) || data === "binance_paid" || data.startsWith("payment_txid_")) return rechargeSessions;
    return null;
}
async function handle(update) {
    // منشورات القناة العادية ليست مشاركات مسابقة؛ المشاركة لا تُنشأ إلا
    // من خلال publishContestEntry بعد ضغط المستخدم على زر المسابقة في البوت.
    if (update.channel_post || update.edited_channel_post) return;
    if (update.message && (update.message.text || update.message.contact || update.message.document || update.message.photo)) {
        const message = update.message;
        const chatId = Number(message.chat.id);
        const userId = Number(message.from?.id ?? chatId);
        const text = typeof message.text === "string" ? message.text.trim() : typeof message.caption === "string" ? message.caption.trim() : "";
        if (ordersChannelMessageSessions.has(userId)) {
            if (!isOwner(userId) || Number(chatId) !== Number(userId)) {
                ordersChannelMessageSessions.delete(userId);
                return send(chatId, "🔒 إرسال الرسائل لقناة الطلبيات متاح لمالك البوت من الخاص فقط.");
            }
            if (/^\/cancel(?:@[\w]+)?$/i.test(text)) {
                ordersChannelMessageSessions.delete(userId);
                return send(chatId, "✅ تم إلغاء إرسال الرسالة.", ordersChannelSettingsKeyboard());
            }
            if (text.startsWith("/")) ordersChannelMessageSessions.delete(userId);
            else {
                if (!text) return send(chatId, "⚠️ أرسل رسالة نصية. أرسل /cancel للإلغاء.");
                if (text.length > 4096) return send(chatId, "⚠️ الرسالة أطول من حد تيليجرام (4096 حرفًا). اختصرها ثم أعد الإرسال، أو /cancel للإلغاء.");
                if (!ordersChannelId) {
                    ordersChannelMessageSessions.delete(userId);
                    return send(chatId, "⚠️ قناة الطلبيات غير مفعّلة أو غير مضبوطة. اضبطها من إعداد قناة الطلبات أولًا.", ordersChannelSettingsKeyboard());
                }
                ordersChannelMessageSessions.delete(userId);
                const result = await call("sendMessage", { chat_id: ordersChannelId, text, link_preview_options: { is_disabled: true } });
                if (!result.ok) {
                    console.error("Manual orders-channel message failed:", result.description ?? "unknown error");
                    return send(chatId, `❌ لم تُرسل الرسالة إلى قناة الطلبيات. رد تيليجرام: ${escapeHtml(result.description ?? "غير معروف")}`);
                }
                return send(chatId, `✅ أُرسلت رسالتك إلى قناة الطلبيات <code>${escapeHtml(ordersChannelTarget)}</code> فقط.`);
            }
        }
        if (assistantTextSessions.has(userId) && /^\/cancel(?:@\w+)?$/i.test(text)) { assistantTextSessions.delete(userId); assistantTextHistory.delete(userId); return send(chatId, "✅ انتهت محادثة المساعد. يمكنك فتحه مجددًا من زر «مساعدك الذكي»."); }
        if (geminiCredentialSessions.has(userId) && /^\/cancel(?:@\w+)?$/i.test(text)) { geminiCredentialSessions.delete(userId); return send(chatId, "✅ تم إلغاء إدخال مفتاح Gemini.", geminiApiAdminKeyboard()); }
        if (assistantTextSessions.has(userId) && text && !text.startsWith("/")) return answerAssistantText(chatId, userId, text);
        if (currencyAdminSessions.has(userId) && /^\/cancel(?:@\w+)?$/i.test(text)) { currencyAdminSessions.delete(userId); return send(chatId, "تم إلغاء تعديل العملة.", customCurrenciesAdminKeyboard()); }
        if (paymentMethodAdminSessions.has(userId) && /^\/cancel(?:@\w+)?$/i.test(text)) { paymentMethodAdminSessions.delete(userId); return send(chatId, "تم إلغاء تعديل طريقة الدفع.", paymentMethodsAdminKeyboard()); }
        if (paymentMethodAdminSessions.has(userId)) {
            const session = paymentMethodAdminSessions.get(userId);
            if (!isAdmin(userId) || chatId !== userId) { paymentMethodAdminSessions.delete(userId); return send(chatId, "إدارة طرق الدفع متاحة للمشرفين عبر المحادثة الخاصة مع البوت فقط."); }
            const separator = text.indexOf("|");
            const name = separator >= 0 ? text.slice(0, separator).trim() : "";
            const details = separator >= 0 ? text.slice(separator + 1).trim() : "";
            if (!name || name.length > 48 || details.length < 3 || details.length > 3000)
                return send(chatId, "⚠️ البيانات غير صحيحة. أرسلها بهذا الشكل:\nاسم طريقة الدفع | تعليمات التحويل أو بيانات الحساب\n\nاسم الطريقة حتى 48 حرفًا، والتفاصيل حتى 3000 حرف. أرسل /cancel للإلغاء.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_method_cancel" }]] });
            let method = session.mode === "edit" ? store.paymentMethods.find(item => item.id === session.id) : null;
            if (session.mode === "edit" && !method) { paymentMethodAdminSessions.delete(userId); return send(chatId, "⚠️ طريقة الدفع لم تعد موجودة.", paymentMethodsAdminKeyboard()); }
            if (method) { method.name = name; method.details = details; }
            else { const id = Math.max(0, ...store.paymentMethods.map(item => Number(item.id) || 0)) + 1; method = { id, name, details, emoji: "💳", active: true }; store.paymentMethods.push(method); }
            paymentMethodAdminSessions.delete(userId); save();
            return send(chatId, `✅ تم حفظ طريقة الدفع «${escapeHtml(method.name)}». ستظهر للمستخدمين ضمن «شحن حسابك».`, paymentMethodsAdminKeyboard());
        }
        if (currencyAdminSessions.has(userId)) {
            if (!isAdmin(userId) || chatId !== userId) { currencyAdminSessions.delete(userId); return send(chatId, "إدارة العملات متاحة للمشرفين عبر المحادثة الخاصة مع البوت فقط."); }
            const [rawCode, rawLabel, rawSymbol, rawRate] = text.split("|").map(part => part.trim());
            const code = String(rawCode ?? "").toUpperCase(); const usdRate = Number(rawRate);
            const reserved = new Set(["USD", "SAR", "YER_NORTH", "YER_SOUTH"]);
            if (!/^[A-Z0-9_]{3,10}$/.test(code) || reserved.has(code) || !rawLabel || rawLabel.length > 32 || !rawSymbol || rawSymbol.length > 8 || !Number.isFinite(usdRate) || usdRate <= 0 || usdRate > 1e9)
                return send(chatId, "البيانات غير صحيحة. أرسل: رمز العملة | اسم العملة | الرمز | عدد الوحدات مقابل دولار واحد. مثال: AED | درهم إماراتي | د.إ | 3.67", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "currency_admin_cancel" }]] });
            const currencySession = currencyAdminSessions.get(userId);
            if (currencySession?.step === "edit" && code !== currencySession.code)
                return send(chatId, `⚠️ رمز العملة لا يطابق العملة التي تعدّلها. استخدم الرمز ${currencySession.code}.`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "currency_admin_cancel" }]] });
            const existing = store.customCurrencies.find(item => String(item.code).toUpperCase() === code);
            const entry = { code, label: rawLabel, symbol: rawSymbol, usdRate };
            if (existing) Object.assign(existing, entry); else store.customCurrencies.push(entry);
            currencyAdminSessions.delete(userId); save();
            return send(chatId, `تم حفظ ${entry.label}: كل 1 دولار = ${formatNumber(usdRate, 4)} ${entry.symbol}.`, customCurrenciesAdminKeyboard());
        }
        const wasContestSession = contestAdminSessions.has(userId) || contestEntrySessions.has(userId);
        if (text.startsWith("/")) clearInteractiveSessions(userId);
        const currentUser = getUser(userId, message.from);
        if (supportAdminSessions.has(userId)) {
            if (!isAdmin(userId) || chatId !== userId) { supportAdminSessions.delete(userId); return send(chatId, "تعديل حساب الدعم متاح للمشرفين عبر المحادثة الخاصة مع البوت فقط."); }
            if (/^\/cancel(?:@\w+)?$/i.test(text)) { supportAdminSessions.delete(userId); return send(chatId, "تم إلغاء تعديل حساب الدعم."); }
            const candidate = text.replace(/^@/, "").trim();
            if (!/^[A-Za-z0-9_]{5,32}$/.test(candidate)) return send(chatId, "أرسل اسم مستخدم تيليجرام صحيحًا (من 5 إلى 32 حرفًا أو رقمًا أو شرطة سفلية).", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "support_account_cancel" }]] });
            supportUsername = candidate; supportUrl = `https://t.me/${supportUsername}`; accessConfig.supportUsername = candidate; writeFileSync(accessConfigPath, `${JSON.stringify(accessConfig, null, 2)}\n`, "utf8"); supportAdminSessions.delete(userId); return send(chatId, `تم حفظ حساب الدعم: @${supportUsername}`);
        }
        if (/^\/cancel(?:@\w+)?$/i.test(text) && wasContestSession) return send(chatId, "✅ تم إلغاء جلسة المسابقة.", contestUserKeyboard());
        if (/^\/(?:api|apikey|api_key)(?:@\w+)?(?:\s|$)/i.test(text)) {
            if (accessConfig.login?.enabled === false && !isAdmin(userId)) return send(chatId, "🚫 تسجيل الدخول إلى البوت مغلق حاليًا.");
            if (!(await isSubscribed(userId))) return send(chatId, subscriptionMessage(), mandatorySubscriptionKeyboard());
            if (requirePhoneOnLogin && !currentUser.phoneVerified) {
                const expected = String(Math.floor(Math.random() * 5) + 1);
                pendingPhoneVerification.set(userId, { payload: null, expected });
                return send(chatId, phoneVerificationMessage(expected));
            }
            return showSelfServiceResellerApiKey(chatId, userId);
        }
        if (contestAdminSessions.has(userId)) {
            const session = contestAdminSessions.get(userId);
            if (!isAdmin(userId)) { contestAdminSessions.delete(userId); return; }
            if (chatId !== userId) return send(chatId, "⚠️ أكمل إعداد المسابقة في المحادثة الخاصة مع البوت.");
            if (!text) return send(chatId, "⚠️ أرسل النص المطلوب أو ألغِ العملية من الزر.");
            if (session.step === "channel") {
                const target = parseContestChannelTarget(text);
                if (!target) return send(chatId, "⚠️ صيغة القناة غير صحيحة. قناة عامة: @channel أو https://t.me/channel. قناة خاصة: -1001234567890 | https://t.me/+inviteLink", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "contest_admin_cancel" }]] });
                if (store.contest.participants.length && target.channelId !== store.contest.channelId) { contestAdminSessions.delete(userId); return send(chatId, "⚠️ توجد نتائج محفوظة في المسابقة الحالية. ابدأ مسابقة جديدة وصفّر النتائج أولًا قبل تغيير القناة.", contestAdminKeyboard()); }
                const previous = { channelId: store.contest.channelId, channelUrl: store.contest.channelUrl, channelNumericId: store.contest.channelNumericId, active: store.contest.active };
                store.contest.channelId = target.channelId;
                store.contest.channelUrl = target.channelUrl;
                store.contest.channelNumericId = null;
                store.contest.active = false;
                try { save(); }
                catch (error) {
                    Object.assign(store.contest, previous);
                    console.error("Contest channel settings could not be saved:", error instanceof Error ? error.message : "storage error");
                    return send(chatId, "❌ تعذر حفظ إعداد القناة. حاول مرة أخرى.");
                }
                contestAdminSessions.delete(userId);
                return send(chatId, `✅ تم حفظ قناة المسابقة: ${escapeHtml(target.channelId)}\n\nأضف البوت مشرفًا بصلاحية نشر الرسائل ثم اضغط «تشغيل المسابقة».`, contestAdminKeyboard());
            }
            if (session.step === "title") {
                if (text.length < 3 || text.length > 60 || /[\r\n]/.test(text)) return send(chatId, "⚠️ أرسل اسمًا من 3 إلى 60 حرفًا في سطر واحد.");
                store.contest.title = text;
                contestAdminSessions.delete(userId);
                save();
                return send(chatId, "✅ تم تحديث اسم المسابقة.", contestAdminKeyboard());
            }
            if (session.step === "prize") {
                if (text.length > 300) return send(chatId, "⚠️ يجب ألا يتجاوز وصف الجائزة 300 حرف.");
                store.contest.prizeText = /^(?:بدون|لا يوجد|none|no)$/i.test(text) ? "" : text;
                contestAdminSessions.delete(userId);
                save();
                return send(chatId, `✅ تم ${store.contest.prizeText ? "حفظ" : "إزالة"} وصف الجائزة.`, contestAdminKeyboard());
            }
            if (session.step === "delete_name") {
                const needle = normalizeContestName(text);
                if (needle.length < 2) return send(chatId, "⚠️ اكتب حرفين على الأقل من اسم المتسابق.");
                const matches = store.contest.participants.filter(item => normalizeContestName(item.name).includes(needle));
                if (!matches.length) return send(chatId, "❌ لم أجد متسابقًا بهذا الاسم. جرّب كتابة الاسم كاملًا أو جزءًا مميزًا منه.", contestAdminKeyboard());
                const exact = matches.filter(item => normalizeContestName(item.name) === needle);
                if (exact.length === 1) {
                    const participant = exact[0];
                    contestAdminSessions.set(userId, { step: "delete_confirm", participantId: participant.id, participantUserId: participant.userId, createdAt: participant.createdAt });
                    return send(chatId, `⚠️ تأكيد حذف المتسابق؟\n\n👤 الاسم: ${escapeHtml(participant.name)}\n🆔 رقم المشاركة: #${participant.id}\n👍 الأصوات: ${Number(participant.votes) || 0}\n\nسيُحذف من القائمة، وتبقى أصواته غير محتسبة. أصحاب الأصوات السابقة لن يستطيعوا إعادة التصويت.`, { inline_keyboard: [[{ text: "🗑 تأكيد الحذف", callback_data: "contest_admin_delete_do" }], [{ text: "❌ إلغاء", callback_data: "contest_admin_cancel" }]] });
                }
                session.step = "delete_pick";
                session.matchingIds = matches.slice(0, 20).map(item => Number(item.id));
                const buttons = matches.slice(0, 20).map(item => [{ text: `#${item.id} ${String(item.name).slice(0, 36)} — ${Number(item.votes) || 0} صوت`, callback_data: `contest_admin_delete_select_${item.id}` }]);
                return send(chatId, `🔎 وجدت ${matches.length} نتيجة${matches.length > 20 ? " (أول 20)" : ""}. اختر المتسابق المقصود بالاسم وعدد أصواته:`, { inline_keyboard: [...buttons, [{ text: "❌ إلغاء", callback_data: "contest_admin_cancel" }]] });
            }
            contestAdminSessions.delete(userId);
        }
        if (contestEntrySessions.has(userId)) {
            if (chatId !== userId) return send(chatId, "⚠️ أرسل اسم المشاركة في المحادثة الخاصة مع البوت.");
            if (!text) return send(chatId, "⚠️ أرسل اسمًا نصيًا للمشاركة.");
            if (!store.contest.active) { contestEntrySessions.delete(userId); return send(chatId, "⏸ المسابقة متوقفة حاليًا، لم تُرسل المشاركة.", contestUserKeyboard(false)); }
            if (text.length < 2 || text.length > 50 || /[\r\n]/.test(text)) return send(chatId, "⚠️ أرسل اسمًا من حرفين إلى 50 حرفًا في سطر واحد.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "contest_cancel_entry" }]] });
            if (!(await isSubscribed(userId))) return send(chatId, subscriptionMessage(), mandatorySubscriptionKeyboard());
            const membership = await contestMembershipStatus(userId);
            if (!membership.ok || !membership.joined) {
                contestEntrySessions.delete(userId);
                return send(chatId, `📢 يجب أن تبقى مشتركًا في قناة المسابقة حتى تُسجل المشاركة.${membership.description ? `\n\n${escapeHtml(membership.description)}` : ""}`, contestJoinKeyboard());
            }
            const result = await publishContestEntry(userId, text.trim());
            contestEntrySessions.delete(userId);
            if (!result.ok) {
                if (result.existing) {
                    const url = contestParticipantPermalink(store.contest, result.participant?.messageId);
                    return send(chatId, `✅ أنت مسجل بالفعل باسم ${escapeHtml(result.participant?.name ?? "مشارك")}.${url ? `\n🔗 رابط مشاركتك: ${url}` : ""}`, contestUserKeyboard());
                }
                return send(chatId, `❌ تعذر نشر مشاركتك.\n\n${escapeHtml(result.error ?? "خطأ غير معروف")}`, contestUserKeyboard());
            }
            return send(chatId, `🎉 تم تسجيلك في مسابقة ${escapeHtml(store.contest.title)} باسم: ${escapeHtml(result.participant.name)}.${result.link ? `\n\n🔗 رابط منشورك لمشاركته مع أصدقائك:\n${result.link}` : ""}\n\nيمكن لكل مستخدم التصويت مرة واحدة فقط.`, { inline_keyboard: [...(result.link ? [[{ text: "📣 فتح منشور المشاركة", url: result.link }]] : []), [{ text: "📊 قائمة المتصدرين", callback_data: "contest_leaderboard" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
        }
        if (depositAmountReviewSessions.has(userId)) {
            const session = depositAmountReviewSessions.get(userId);
            if (!isAdmin(userId)) { depositAmountReviewSessions.delete(userId); return; }
            if (chatId !== session.chatId) return send(chatId, "⚠️ أرسل مبلغ السند في نفس محادثة مراجعة طلب الشحن.");
            const request = store.depositRequests.find(item => Number(item.id) === Number(session.requestId));
            if (!request || request.status !== "pending") {
                depositAmountReviewSessions.delete(userId);
                return editMessage(session.chatId, session.messageId, "ℹ️ لم يعد طلب الشحن بانتظار المراجعة؛ لم يُنفذ اعتماد جديد.", { inline_keyboard: [] });
            }
            const receiptAmount = parseReceiptAmount(text);
            if (receiptAmount === null)
                return send(chatId, "⚠️ لم أفهم المبلغ. أرسل الرقم الظاهر في السند فقط، مثل 100 أو 100.50. يمكنك إدخال أرقام عربية أيضًا.", { inline_keyboard: [[{ text: "❌ إلغاء التحقق", callback_data: `deposit_amount_review_cancel_${request.id}` }]] });
            const comparison = compareReceiptAmount(request.amount, receiptAmount);
            depositAmountReviewSessions.delete(userId);
            request.receiptAmount = comparison.receiptAmount;
            request.receiptAmountVerified = comparison.matches;
            request.receiptAmountVerifiedBy = userId;
            request.receiptAmountVerifiedAt = new Date().toISOString();
            if (!comparison.matches) {
                request.status = "rejected";
                request.reviewedAt = new Date().toISOString();
                request.reviewedBy = userId;
                request.rejectionReason = "amount_mismatch";
                save();
                const currencySymbol = request.currency?.symbol ?? "";
                await sendNotice(request.userId, `❌ تم رفض طلب شحن الرصيد #${request.id} بسبب خطأ في المبلغ المرسل.\n\nالمبلغ المطلوب: ${formatNumber(comparison.expectedAmount, 4)}${currencySymbol}\nالمبلغ الظاهر في السند: ${formatNumber(comparison.receiptAmount, 4)}${currencySymbol}\n\nلم يُضف أي رصيد. إذا كان هناك خطأ في قراءة السند، أرسل طلب شحن جديدًا بسند واضح.`);
                return editMessage(session.chatId, session.messageId, `❌ رُفض طلب الشحن #${request.id} تلقائيًا لاختلاف المبلغ.\nالمطلوب: ${formatNumber(comparison.expectedAmount, 4)}${currencySymbol}\nالظاهر في السند: ${formatNumber(comparison.receiptAmount, 4)}${currencySymbol}\nلم يُضف أي رصيد.`, { inline_keyboard: [] });
            }
            return handleDepositDecision(session.chatId, session.messageId, userId, request.id, true);
        }
        if (binancePayCredentialSessions.has(userId)) {
            const session = binancePayCredentialSessions.get(userId);
            if (!isOwner(userId)) { session.apiKey = ""; binancePayCredentialSessions.delete(userId); return; }
            if (message.chat?.type !== "private") { session.apiKey = ""; binancePayCredentialSessions.delete(userId); return send(chatId, "⚠️ إعداد مفاتيح Binance متاح في المحادثة الخاصة مع البوت فقط."); }
            if (!text) return send(chatId, "⚠️ أرسل المفتاح كنص فقط. يمكنك الإلغاء من الزر أو بإرسال /cancel.");
            const deleted = await deleteSensitiveCredentialMessage(chatId, message.message_id);
            const deletionNote = credentialMessageDeletionNote(deleted);
            if (!/^[\x21-\x7E]{16,256}$/.test(text))
                return send(chatId, `⚠️ صيغة الإدخال غير مقبولة. أرسل قيمة نصية واحدة بطول 16 إلى 256 رمزًا، دون مسافات.${deletionNote}`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_account_binance_cancel" }]] });
            if (session.step === "api_key") {
                session.apiKey = text;
                session.step = "api_secret";
                return send(chatId, `✅ استلمت مفتاح API. أرسل الآن API Secret في رسالة منفصلة. لا ترسل صلاحية سحب أو تداول؛ استخدم قراءة سجل Binance Pay فقط.${deletionNote}`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_account_binance_cancel" }]] });
            }
            if (session.step !== "api_secret" || !session.apiKey) { session.apiKey = ""; binancePayCredentialSessions.delete(userId); return send(chatId, "⚠️ انتهت جلسة الإعداد. أعد فتح ربط Binance من لوحة المالك."); }
            const previousRecord = store.binancePayCredentialsEncrypted;
            try {
                store.binancePayCredentialsEncrypted = encryptSecretObject({ apiKey: session.apiKey, apiSecret: text }, credentialEncryptionKey);
                save();
            }
            catch {
                if (previousRecord === undefined) delete store.binancePayCredentialsEncrypted;
                else store.binancePayCredentialsEncrypted = previousRecord;
                session.apiKey = "";
                binancePayCredentialSessions.delete(userId);
                return send(chatId, `⚠️ تعذر حفظ إعداد Binance بأمان. لم أعرض المفتاح؛ حاول مجددًا أو استخدم إعدادات الاستضافة.${deletionNote}`);
            }
            session.apiKey = "";
            binancePayCredentialSessions.delete(userId);
            return send(chatId, `✅ تم حفظ مفتاحي Binance مشفّرين. تُستخدم مفاتيح القراءة للتحقق تلقائيًا من التحويلات إلى Binance Pay ID؛ لا تُستخدم للسحب أو التداول. لم تُعرض المفاتيح أو تُرسل إلى قناة.${deletionNote}`, paymentAccountsAdminKeyboard(userId));
        }
        if (geminiCredentialSessions.has(userId)) {
            if (!isOwner(userId)) { geminiCredentialSessions.delete(userId); return; }
            if (message.chat?.type !== "private") { geminiCredentialSessions.delete(userId); return send(chatId, "⚠️ مفتاح Gemini متاح للإدخال في المحادثة الخاصة مع البوت فقط."); }
            if (!text) return send(chatId, "⚠️ أرسل مفتاح Gemini كنص منفرد. يمكنك الإلغاء بزر الإلغاء أو بالأمر /cancel.");
            const deleted = await deleteSensitiveCredentialMessage(chatId, message.message_id);
            const deletionNote = credentialMessageDeletionNote(deleted);
            if (/^\/cancel(?:@\w+)?$/i.test(text)) { geminiCredentialSessions.delete(userId); return send(chatId, "✅ تم إلغاء إدخال مفتاح Gemini.", geminiApiAdminKeyboard()); }
            if (text.length < 20 || text.length > 256 || /\s/.test(text)) return send(chatId, `⚠️ صيغة المفتاح غير مقبولة. أرسل مفتاح Gemini كاملًا دون مسافات.${deletionNote}`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "gemini_api_cancel" }]] });
            try { storeGeminiApiKey(text); }
            catch { geminiCredentialSessions.delete(userId); return send(chatId, `⚠️ تعذر حفظ المفتاح مشفّرًا. لم يتم تسجيل قيمته؛ أعد المحاولة من لوحة المالك.${deletionNote}`, geminiApiAdminKeyboard()); }
            geminiCredentialSessions.delete(userId);
            return send(chatId, `✅ تم حفظ مفتاح Gemini مشفّرًا. لا يظهر المفتاح في اللوحة أو السجلات.${deletionNote}${deleted ? "" : "\n\nاحذف رسالة المفتاح يدويًا من المحادثة."}`, geminiApiAdminKeyboard());
        }
        if (networkCredentialSessions.has(userId)) {
            const session = networkCredentialSessions.get(userId);
            if (!isOwner(userId)) { networkCredentialSessions.delete(userId); return; }
            if (message.chat?.type !== "private") { networkCredentialSessions.delete(userId); return send(chatId, "⚠️ إعدادات الشبكات متاحة للمالك في المحادثة الخاصة مع البوت فقط."); }
            if (!text) return send(chatId, "⚠️ أرسل قيمة واحدة كنص. يمكنك الإلغاء بزر الإلغاء أو بالأمر /cancel.");
            const deleted = await deleteSensitiveCredentialMessage(chatId, message.message_id);
            const deletionNote = credentialMessageDeletionNote(deleted);
            const validKey = /^[A-Za-z0-9_-]{8,256}$/.test(text);
            let rpcUrl = null;
            try {
                const parsed = new URL(text);
                const hostIsIpLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(parsed.hostname) || parsed.hostname.includes(":");
                if (parsed.protocol === "https:" && parsed.hostname && !parsed.username && !parsed.password && !parsed.hash && !hostIsIpLiteral && text.length <= 2048) rpcUrl = parsed.toString();
            }
            catch { /* input is not a valid URL */ }
            if (session.field === "apiKey" && !validKey) return send(chatId, `⚠️ صيغة مفتاح TronGrid غير مقبولة. أرسل مفتاحًا نصيًا من 8 إلى 256 رمزًا.${deletionNote}`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_account_tron_cancel" }]] });
            if (session.field === "rpcUrl" && !rpcUrl) return send(chatId, `⚠️ أرسل رابط RPC يبدأ بـ https://، دون بيانات مستخدم في الرابط أو عنوان IP مباشر. الروابط التي تحتوي مفتاح مزود ستُحفظ مشفّرة.${deletionNote}`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: `${session.network === "tron" ? "payment_account_tron" : "payment_account_bsc"}_cancel` }]] });
            try {
                if (session.network === "tron") {
                    const existing = storedTronNetworkSettings() ?? {};
                    if (session.field === "apiKey") storeTronNetworkSettings({ ...existing, apiKey: text });
                    else storeTronNetworkSettings({ ...existing, rpcUrl });
                }
                else {
                    storeBscNetworkSettings({ rpcUrl });
                }
            }
            catch {
                networkCredentialSessions.delete(userId);
                return send(chatId, `⚠️ تعذر حفظ إعداد الشبكة بأمان. لم يتم عرض القيمة أو تسجيلها؛ أعد المحاولة من لوحة المالك.${deletionNote}`);
            }
            networkCredentialSessions.delete(userId);
            const keyboard = session.network === "tron" ? tronNetworkAdminKeyboard() : bscNetworkAdminKeyboard();
            return send(chatId, `✅ تم حفظ إعداد ${session.network === "tron" ? "TRON" : "BEP20"} مشفّرًا بشكل مستقل. لن تظهر القيمة في لوحة الإدارة أو السجلات.${deletionNote}`, keyboard);
        }
        if (isAdmin(userId) && buttonEditSessions.has(userId) && text && !text.startsWith("/")) {
            const session = buttonEditSessions.get(userId);
            if (session.id && text.length <= 80) {
                const current = splitButtonLabel(buttonLabel(session.id));
                if (session.mode === "emoji") {
                    const customEmojiId = customEmojiIdFromMessage(message);
                    const numericId = text.match(/^\d{8,30}$/)?.[0];
                    if (customEmojiId || numericId) {
                        store.buttonIcons[session.id] = customEmojiId ?? numericId;
                        const fallbackEmoji = customEmojiId ? (text.match(/^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)/u)?.[1] ?? current.emoji) : current.emoji;
                        store.buttonLabels[session.id] = `${fallbackEmoji ? `${fallbackEmoji} ` : ""}${current.name}`.trim();
                        save();
                        buttonEditSessions.delete(userId);
                        await send(chatId, `✅ تمت إضافة أيقونة Telegram المخصصة للزر [${session.id}]\n\n🆔 Custom Emoji ID: ${store.buttonIcons[session.id]}\n🔘 الزر: ${buttonLabel(session.id)}\n\n⚠️ قيود Telegram: أيقونة الإيموجي المخصص في الأزرار تعمل فقط إذا اشترى البوت اسم مستخدم إضافيًا عبر Fragment، أو كان مالك البوت مشتركًا في Telegram Premium. إذا لم يتحقق ذلك سيرفض Telegram الأيقونة ويستخدم الإيموجي العادي تلقائيًا.\n\n🎞️ إذا ظهرت الحركة على جهاز دون آخر، حدّث Telegram وتحقق من Settings > Power Saving > Animations and Effects؛ فقد تمنع إعدادات توفير الطاقة الحركة، كما قد تختلف طريقة العرض حسب إصدار التطبيق والجهاز.`, buttonLabelsAdminKeyboard());
                        return;
                    }
                    const emoji = text.match(/^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)/u)?.[1];
                    if (!emoji) {
                        await send(chatId, "⚠️ أرسل إيموجي فقط، مثل: 🎯 أو 🚀", { inline_keyboard: [[{ text: "🔙 رجوع", callback_data: "button_labels_admin" }]] });
                        return;
                    }
                    delete store.buttonIcons[session.id];
                    store.buttonLabels[session.id] = `${emoji} ${current.name}`.trim();
                }
                else if (/^افتراضي$/i.test(text)) delete store.buttonLabels[session.id];
                else store.buttonLabels[session.id] = `${current.emoji ? `${current.emoji} ` : ""}${text}`.trim();
                save();
                buttonEditSessions.delete(userId);
                await send(chatId, `✅ تم تحديث الزر [${session.id}] إلى:\n${buttonLabel(session.id)}\n\nسيظهر الاسم والإيموجي الجديدان عند فتح القائمة مرة أخرى.`, buttonLabelsAdminKeyboard());
            }
            else {
                await send(chatId, "⚠️ أرسل اسم الزر مع الإيموجي في رسالة واحدة، بحد أقصى 80 حرفًا.", buttonLabelsAdminKeyboard());
            }
            return;
        }
        if (currentUser.banned && !isAdmin(userId)) {
            await send(chatId, "🚫 تم حظر حسابك من قبل الإدارة.\n⚠️ لا يمكنك استخدام البوت حاليًا.", { inline_keyboard: [[{ text: "📩 التواصل مع الإدارة", url: supportUrl }]] });
            return;
        }
        if (store.maintenanceMode && !isAdmin(userId)) {
            await sendNotice(chatId, "🛠 البوت متوقف مؤقتًا للصيانة.\nيرجى المحاولة لاحقًا.");
            return;
        }
        if (isAdmin(userId) && paymentAccountEditSessions.has(userId) && text && !text.startsWith("/")) {
            const session = paymentAccountEditSessions.get(userId);
            if (session.type === "payment_destination") {
                const validators = {
                    binancePayId: /^\d{6,20}$/,
                    trc20Address: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
                    bep20Address: /^0x[a-fA-F0-9]{40}$/,
                };
                if (!validators[session.field]?.test(text)) {
                    const hint = session.field === "binancePayId" ? "أرسل Binance Pay ID مكوّنًا من 6 إلى 20 رقمًا." : session.field === "trc20Address" ? "أرسل عنوان TRC20 صحيحًا يبدأ بحرف T." : "أرسل عنوان BEP20 يبدأ بـ 0x ويتبعه 40 رمزًا سداسيًا.";
                    return send(chatId, `⚠️ ${hint}`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_destination_cancel" }]] });
                }
                store.binancePaymentDestinations = { ...paymentDestinations(), [session.field]: text };
                save();
                paymentAccountEditSessions.delete(userId);
                return send(chatId, "✅ تم تحديث عنوان الدفع. سيظهر العنوان الجديد في طلبات Binance القادمة.", paymentDestinationsAdminKeyboard());
            }
            if (!/^\d{6,20}$/.test(text)) return send(chatId, "⚠️ أرسل رقم الحساب فقط، من 6 إلى 20 رقمًا.", paymentAccountsAdminKeyboard(userId));
            if (Object.hasOwn(kuraimiAccounts, session.key)) kuraimiAccounts[session.key] = text;
            else paymentCommonAccounts[session.key] = text;
            save();
            paymentAccountEditSessions.delete(userId);
            return send(chatId, `✅ تم تحديث حساب الدفع إلى: <code>${text}</code>`, paymentAccountsAdminKeyboard(userId));
        }
        if (isOwner(userId) && southPaymentAdminSessions.has(userId) && text && !text.startsWith("/")) {
            const match = text.trim().match(/^(.{2,52})\s*\|\s*(\d{3,32})$/u);
            if (!match) return send(chatId, "⚠️ أرسل اسم البنك أو الصراف ورقم الحساب بهذا الشكل:\n\nاسم البنك | 123456789", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "south_payment_cancel" }]] });
            const base = store.southPaymentMethod ?? { enabled: true, name: "طرق الدفع من الجنوب", currency: "SAR", recipientName: "المستفيد", notice: "الدفع بالريال السعودي فقط 🇸🇦", receiptInstruction: "بعد التحويل أرسل إشعار التحويل للتأكيد.", accounts: [] };
            const accounts = [...(base.accounts ?? []), { name: match[1].trim(), account: match[2] }];
            store.southPaymentMethod = { ...base, enabled: true, accounts };
            southPaymentMethod = normalizeSouthPaymentMethod(store.southPaymentMethod);
            save();
            southPaymentAdminSessions.delete(userId);
            return send(chatId, "✅ تمت إضافة الحساب، وسيظهر للمستخدمين ضمن طرق الشحن.", southPaymentAdminKeyboard(userId));
        }
        const rechargeSession = rechargeSessions.get(userId);
        if (rechargeSession) {
            const hasReceipt = Boolean(message.photo?.length || message.document?.file_id);
            if (rechargeSession.step === "amount") {
            const amountText = text.replace(",", ".");
                const countryMethod = ["jordan", "algeria", "lebanon"].includes(rechargeSession.method) ? rechargeSession.method : null;
                if (countryMethod) {
                    const inputCode = String(rechargeSession.currency?.code ?? "USD").toUpperCase();
                    if (inputCode === "DZD" ? !/^\d+$/.test(amountText) : !/^\d+(?:\.\d{1,2})?$/.test(amountText))
                        return send(chatId, inputCode === "DZD" ? "⚠️ أرسل مبلغ الدينار الجزائري رقمًا صحيحًا دون كسور." : "⚠️ أرسل مبلغًا صحيحًا، مثل 1 أو 5.50.", rechargeCancelKeyboard());
                    const enteredAmount = Number(amountText);
                    const rate = countryMethod === "jordan" ? 0.8 : countryMethod === "algeria" ? 265 : 1;
                    const inputIsLocal = (countryMethod === "jordan" && inputCode === "JOD") || (countryMethod === "algeria" && inputCode === "DZD");
                    const minimum = inputIsLocal ? rate : 1;
                    if (!Number.isFinite(enteredAmount) || enteredAmount < minimum)
                        return send(chatId, `⚠️ الحد الأدنى هو ${formatNumber(minimum, inputCode === "DZD" ? 0 : 2)} ${inputCode === "JOD" ? "د.أ" : inputCode === "DZD" ? "دج" : "USD"}.`, rechargeCancelKeyboard());
                    const usdAmount = inputIsLocal ? enteredAmount / rate : enteredAmount;
                    const localAmount = countryMethod === "jordan" ? (inputIsLocal ? enteredAmount : Math.round(usdAmount * rate * 100) / 100)
                        : countryMethod === "algeria" ? (inputIsLocal ? enteredAmount : Math.round(usdAmount * rate))
                            : usdAmount;
                    const countryCurrency = countryMethod === "jordan"
                        ? { code: "JOD", label: "دينار أردني 🇯🇴", symbol: "د.أ" }
                        : countryMethod === "algeria"
                            ? { code: "DZD", label: "دينار جزائري 🇩🇿", symbol: "دج" }
                            : { code: "USD", label: "الدولار الأمريكي 🇱🇧", symbol: "$" };
                    rechargeSession.amountUsd = usdAmount;
                    rechargeSession.amount = localAmount;
                    rechargeSession.currency = countryCurrency;
                    rechargeSession.baseAmount = baseAmountFromCurrency(usdAmount, normalizeCurrency({ code: "USD" }));
                    rechargeSession.step = "payment_confirm";
                    return send(chatId, countryPaymentInfo(countryMethod, usdAmount, localAmount), { inline_keyboard: [[{ text: "✅ تم الدفع (إرسال الإيصال)", callback_data: "kuraimi_paid" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] });
                }
                const isCryptoAmount = isCryptoAmountMethod(rechargeSession.method);
                const isSouthTransfer = rechargeSession.method === "south_transfer";
                const isBcashSyria = rechargeSession.method === "bcash_syria";
                const isIraqPayment = ["iraq_zain_cash", "iraq_mastercard"].includes(rechargeSession.method);
                const isIraqiDinar = isIraqPayment && String(rechargeSession.currency?.code).toUpperCase() === "IQD";
                const selectedCurrency = isCryptoAmount || isBcashSyria ? normalizeCurrency({ code: "USD" }) : isSouthTransfer ? normalizeCurrency({ code: "SAR" }) : isIraqPayment ? iraqPaymentCurrency(rechargeSession.currency?.code ?? "USD") : normalizeCurrency(rechargeSession.currency ?? currentUser.currency);
                const minimumAmount = isIraqiDinar ? iraqPaymentMinimumAmount("IQD") : isIraqPayment ? iraqPaymentMinimumAmount("USD") : minimumRechargeAmount(selectedCurrency);
                const minimumLabel = isIraqiDinar ? `${formatNumber(minimumAmount, 0)} د.ع` : isIraqPayment ? `${formatNumber(minimumAmount, 0)} USD` : minimumRechargeLabel(selectedCurrency);
                if (isIraqiDinar && !/^\d+$/.test(amountText))
                    return send(chatId, "⚠️ أدخل مبلغ الدينار العراقي كرقم صحيح دون فواصل أو كسور، مثل: 1900 أو 3800.", rechargeCancelKeyboard());
                if ((isCryptoAmount || isSouthTransfer || isBcashSyria) && !/^\d+(?:\.\d{1,2})?$/.test(amountText))
                    return send(chatId, `⚠️ أرسل مبلغًا صحيحًا بعملة ${selectedCurrency.label}، والحد الأدنى ${minimumLabel}.`, rechargeCancelKeyboard());
                const amount = Number(amountText);
                if (!Number.isFinite(amount) || amount < minimumAmount)
                    return send(chatId, `⚠️ الحد الأدنى للشحن بعملة ${selectedCurrency.label} هو ${minimumLabel}. أرسل مبلغًا مساويًا للحد أو أكبر.`, rechargeCancelKeyboard());
                rechargeSession.amount = amount;
                rechargeSession.currency = selectedCurrency;
                rechargeSession.baseAmount = isIraqPayment
                    ? baseAmountFromCurrency(iraqPaymentUsdEquivalent(amount, selectedCurrency.code), normalizeCurrency({ code: "USD" }))
                    : baseAmountFromCurrency(amount, selectedCurrency);
                rechargeSession.step = "payment_confirm";
                if (rechargeSession.customPaymentId) {
                    const customMethod = store.paymentMethods.find(item => item.id === rechargeSession.customPaymentId && item.active !== false);
                    if (!customMethod) { rechargeSessions.delete(userId); return send(chatId, "⚠️ طريقة الدفع لم تعد متاحة. اختر طريقة أخرى من «شحن حسابك».", rechargeBackKeyboard); }
                    rechargeSession.customPaymentName = customMethod.name;
                    return send(chatId, `${customMethod.emoji || "💳"} <b>${escapeHtml(customMethod.name)}</b>\n\n💰 مبلغ الشحن: ${formatCurrency(amount, 4)} ${escapeHtml(selectedCurrency.symbol)}\n\n${escapeHtml(customMethod.details)}\n\nبعد التحويل اضغط «تم الدفع» ثم أرسل صورة أو ملف الإيصال. سيصل الطلب للإدارة للمراجعة، ولن يُضاف الرصيد قبل الموافقة.`, { inline_keyboard: [[{ text: "✅ تم الدفع (إرسال الإيصال)", callback_data: "custom_payment_paid" }], [{ text: "🔙 إلغاء الشحن", callback_data: "top_up" }]] });
                }
                if (rechargeSession.method === "binance") {
                    rechargeSession.destinations = paymentDestinations();
                    rechargeSession.createdAtMs = Date.now();
                    rechargeSession.expiresAtMs = rechargeSession.createdAtMs + CRYPTO_PAYMENT_TTL_MS;
                    return send(chatId, binanceAggregatePaymentMessage(rechargeSession), binanceAggregatePaymentKeyboard());
                }
                if (isCryptoAmount) {
                    rechargeSession.createdAtMs = Date.now();
                    rechargeSession.expiresAtMs = rechargeSession.createdAtMs + CRYPTO_PAYMENT_TTL_MS;
                    if (rechargeSession.method === "binance_pay")
                        return send(chatId, binancePayAutomaticPaymentMessage(rechargeSession), binancePayAutomaticPaymentKeyboard());
                    const method = rechargeSession.method === "binance" ? "bep20" : rechargeSession.method;
                    await send(chatId, cryptoPaymentMessage(method, rechargeSession), cryptoPaymentKeyboard(method));
                    if (method !== "binance_pay") {
                        const network = method === "trc20" ? "TRC20" : "BEP20";
                        const qr = await call("sendPhoto", { chat_id: chatId, photo: paymentQrImageUrl(method), caption: `📷 رمز QR لعنوان الاستلام على شبكة ${network}. أدخل المبلغ المطلوب يدويًا: ${Number(amount).toFixed(2)} USDT.` });
                        if (!qr.ok) console.warn("Payment address QR could not be sent; copy-address button remains available.");
                    }
                    return;
                }
                if (isSouthTransfer) {
                    const paymentMessage = southTransferPaymentMessage(amount, null);
                    return send(chatId, paymentMessage, southTransferPaymentKeyboard());
                }
                if (rechargeSession.method === "iraq_zain_cash" || rechargeSession.method === "iraq_mastercard") {
                    const paymentMessage = buildIraqPaymentMessage({ amount, currency: selectedCurrency, method: rechargeSession.method, account: paymentCommonAccounts[rechargeSession.method], formatAmount: value => formatNumber(value, 4) });
                    return send(chatId, paymentMessage, iraqPaymentConfirmKeyboard());
                }
                const paymentMessage = ["onecash", "jawali", "jeeb", "cash", "north_transfer", "bcash_syria"].includes(rechargeSession.method) ? walletPaymentMessage(amount, selectedCurrency, rechargeSession.method) : kuraimiPaymentMessage(amount, selectedCurrency);
                if (isBcashSyria && existsSync(BCASH_SYRIA_QR_PATH))
                    return call("sendPhoto", { chat_id: chatId, photo: BCASH_SYRIA_QR_PATH, caption: paymentMessage, parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "✅ تم الدفع (إرسال إثبات)", callback_data: "bcash_syria_paid" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] } });
                return send(chatId, paymentMessage, { inline_keyboard: [[{ text: "✅ تم الدفع (إرسال إثبات)", callback_data: "kuraimi_paid" }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] });
            }
            if (rechargeSession.step === "payment_confirm")
                return send(chatId, !isCryptoAmountMethod(rechargeSession.method) ? "⚠️ اضغط أولًا على زر «✅ تم الدفع (إرسال إثبات)» ثم أرسل صورة السند." : "⚠️ اضغط أولًا على زر «✅ تم الدفع (أرسل رقم العملية)» ثم أرسل رقم المعاملة.", rechargeCancelKeyboard());
            if (rechargeSession.step === "transaction_link") {
                return submitCryptoTransaction(chatId, userId, rechargeSession, text);
            }
            if (rechargeSession.step === "receipt") {
                if (!hasReceipt) return send(chatId, "⚠️ أرسل صورة أو ملف سند التحويل فقط.", rechargeCancelKeyboard());
                const duplicatePending = store.depositRequests.find(item => item.userId === userId && item.status === "pending");
                if (duplicatePending) { rechargeSessions.delete(userId); return send(chatId, `ℹ️ لديك سند بانتظار مراجعة الأدمن برقم #${duplicatePending.id}.`); }
                const requestCurrency = ["jordan", "algeria", "lebanon"].includes(rechargeSession.method)
                    ? rechargeSession.currency
                    : ["iraq_zain_cash", "iraq_mastercard"].includes(rechargeSession.method)
                        ? iraqPaymentCurrency(rechargeSession.currency?.code ?? "USD")
                        : normalizeCurrency(rechargeSession.currency ?? currentUser.currency);
                const request = { id: (store.depositRequests.at(-1)?.id ?? 0) + 1, userId, amount: rechargeSession.amount, baseAmount: rechargeSession.baseAmount, currency: requestCurrency, method: rechargeSession.method ?? "kuraimi", paymentOption: rechargeSession.customPaymentName ?? (rechargeSession.method === "south_transfer" ? (southPaymentMethod?.accounts?.[rechargeSession.southAccountIndex]?.name ?? null) : null), status: "pending", createdAt: new Date().toISOString() };
                store.depositRequests.push(request);
                rechargeSessions.delete(userId);
                save();
                await notifyDepositAdmin(request, message);
                return send(chatId, `📨 تم استلام سند التحويل وإرساله للمراجعة.\n\n🧾 رقم الطلب: #${request.id}\n💰 المبلغ: ${formatNumber(request.amount, 4)}${request.currency.symbol}\n\n${request.paymentOption ? "سيُضاف الرصيد بعد موافقة الإدارة على الإيصال." : "سيُضاف الرصيد تلقائيًا بعملة حسابك بعد مطابقة المبلغ الظاهر في السند."}`, rechargeCancelKeyboard());
            }
        }
        if (/^\/emojiid(?:@[^\s]+)?$/i.test(text)) {
            if (!isOwner(userId)) return send(chatId, "⛔ أداة استخراج معرّف الإيموجي مخصصة لمالك البوت فقط.");
            if (message.chat?.type !== "private") return send(chatId, "افتح المحادثة الخاصة مع البوت لاستخراج معرّف الإيموجي بأمان.");
            emojiIdSessions.add(userId);
            await send(chatId, "🆔 أرسل الآن الإيموجي المخصص من حزمة Telegram مباشرة، وليس رمزًا عاديًا.\n\nسأعيد لك Custom Emoji ID تلقائيًا.");
            return;
        }
        if (emojiIdSessions.has(userId) && text && !text.startsWith("/")) {
            if (!isOwner(userId)) { emojiIdSessions.delete(userId); return send(chatId, "⛔ أداة استخراج معرّف الإيموجي مخصصة لمالك البوت فقط."); }
            const customEmojiId = customEmojiIdFromMessage(message);
            const numericId = text.match(/^\d{8,30}$/)?.[0];
            emojiIdSessions.delete(userId);
            if (customEmojiId || numericId) {
                await send(chatId, `✅ تم استخراج Custom Emoji ID:\n\n<code>${customEmojiId ?? numericId}</code>\n\nانسخ الرقم واستخدمه في تعديل أيقونة الزر.`, { inline_keyboard: [[{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
            }
            else {
                await send(chatId, "❌ لم أجد Custom Emoji ID. الرمز المرسل يبدو إيموجيًا عاديًا. أرسل الإيموجي مباشرة من حزمة Telegram، أو أرسل الرقم إذا كان لديك.");
            }
            return;
        }
        if (/^\/testnewuserschannel(?:@[^\s]+)?$/i.test(text)) {
            if (!isOwner(userId)) return send(chatId, "⛔ هذا الأمر متاح لمالك البوت فقط.");
            if (!newUsersChatId) return send(chatId, "❌ لم تُضبط وجهة إشعار المستخدمين الجدد. أرسل /setnewuserschannel داخل المجموعة المطلوبة، أو اضبط NEW_USERS_CHAT_ID في إعدادات الاستضافة. رابط الدعوة وحده لا يكفي.");
            try {
                const result = await call("sendMessage", { chat_id: newUsersChatId, text: "🧪 <b>اختبار قناة الإشعارات</b>\n\n✅ ستصل إلى هذه المجموعة/القناة إشعارات تسجيل المستخدمين وطلبات الخدمات الجديدة والمكتملة والملغاة.", parse_mode: "HTML" });
                if (!result.ok) {
                    console.error("New-user notification test failed:", result.description ?? "unknown error");
                    return send(chatId, `❌ فشل إرسال الاختبار إلى <code>${escapeHtml(newUsersChatId)}</code>.\nسبب Telegram: ${escapeHtml(result.description ?? "غير معروف")}\n\nتحقق من إضافة البوت ومنحه صلاحية إرسال الرسائل.`);
                }
                return send(chatId, `✅ نجح اختبار قناة الإشعارات إلى <code>${escapeHtml(newUsersChatId)}</code>. ستصل إليها أيضًا إشعارات حالات الطلبات.`);
            }
            catch (error) {
                console.error("New-user notification test request failed:", error instanceof Error ? error.message : "unknown error");
                return send(chatId, "❌ تعذر الاتصال بواجهة Telegram أثناء اختبار الإشعار. تحقق من اتصال البوت ثم أعد المحاولة.");
            }
        }
        if (/^\/setnewuserschannel(?:@[^\s]+)?$/i.test(text)) {
            if (!isOwner(userId)) return send(chatId, "⛔ هذا الأمر متاح لمالك البوت فقط.");
            if (!['group', 'supergroup'].includes(message.chat?.type))
                return send(chatId, "📢 أضف البوت إلى المجموعة التي تريد استقبال التنبيهات فيها، ثم أرسل هذا الأمر داخلها:\n\n<code>/setnewuserschannel</code>");
            try {
                bindNewUsersNotificationGroup(chatId);
                const ownerGroupScope = buildOwnerOnlyCommandRequests(OWNER_ID, userBotCommands, ownerOnlyBotCommands, chatId).find(request => request.scope.type === "chat_member");
                if (ownerGroupScope) {
                    const commandResult = await call("setMyCommands", ownerGroupScope);
                    if (!commandResult.ok) console.warn("Owner-only group command scope setup failed:", commandResult.description ?? "unknown error");
                }
                return send(chatId, `✅ تم ربط هذه المجموعة بقناة الإشعارات.\n\n🆔 Chat ID: <code>${escapeHtml(chatId)}</code>\n\nستصل هنا إشعارات التسجيل الجديد وطلبات الخدمات الجديدة والمكتملة والملغاة. لن نرسل إشعارات تسجيل جماعية للمستخدمين السابقين.`);
            }
            catch (error) {
                console.error("Could not save the new-user notification destination:", error instanceof Error ? error.message : "unknown error");
                return send(chatId, "⚠️ تعذر حفظ إعدادات المجموعة. تأكد أن ملفات البوت قابلة للكتابة أو استخدم NEW_USERS_CHAT_ID في متغيرات الاستضافة.");
            }
        }
        const startMatch = text.match(/^\/(start|menu)(?:@[^\s]+)?(?:\s+(.+))?$/i);
        if (startMatch) {
            console.log(`[Telegram] /${startMatch[1]} received from ${userId}`);
            if (accessConfig.login?.enabled === false && !isAdmin(userId)) {
                const result = await send(chatId, "🚫 تسجيل الدخول إلى البوت مغلق حاليًا.");
                if (!result.ok) console.error("[Telegram] /start reply failed:", result.description ?? "unknown error");
                return;
            }
            const now = Date.now();
            const lastStart = recentStartResponses.get(userId) ?? 0;
            if (now - lastStart < 5000)
                return;
            recentStartResponses.set(userId, now);
            clearInteractiveSessions(userId);
            if (pendingPhoneVerification.has(userId)) {
                await send(chatId, phoneVerificationMessage(pendingPhoneVerification.get(userId).expected));
                return;
            }
            if (!(await isSubscribed(userId))) {
                pendingStartPayloads.set(userId, startMatch[2]);
                await removeBottomKeyboard(chatId);
                const result = await send(chatId, subscriptionMessage(), mandatorySubscriptionKeyboard());
                if (!result.ok) console.error("[Telegram] /start subscription reply failed:", result.description ?? "unknown error");
                return;
            }
            const payload = startMatch[2];
            if ((requirePhoneOnLogin || payload?.match(/^(?:MAX|PLUS)-(\d+)$/i)) && !currentUser.phoneVerified) {
                const expected = String(Math.floor(Math.random() * 5) + 1);
                pendingPhoneVerification.set(userId, { payload, expected });
                await send(chatId, phoneVerificationMessage(expected));
                return;
            }
            await removeBottomKeyboard(chatId);
            const result = await completeStart(chatId, userId, payload, true);
            if (result?.ok === false) console.error("[Telegram] /start menu delivery failed:", result.description ?? "unknown error");
        }
        else if (/^\/cancel(?:@[^\s]+)?$/i.test(text)) {
            ordersChannelInputSessions.delete(userId);
            activationChannelInputSessions.delete(userId);
            await send(chatId, "✅ تم إلغاء العملية الحالية.", isAdmin(userId) ? adminKeyboard : inlineKeyboard());
        }
        else if (activationChannelInputSessions.has(userId)) {
            if (!isOwner(userId) || Number(chatId) !== Number(userId)) { activationChannelInputSessions.delete(userId); return send(chatId, "إعداد قناة التفعيلات متاح لمالك البوت فقط عبر المحادثة الخاصة.", adminKeyboard); }
            const normalizedTarget = normalizeTelegramChatTarget(text.trim());
            if (!normalizedTarget) return send(chatId, "Invalid channel. Send @username, a numeric ID such as -1001234567890, or a valid t.me link.");
            accessConfig.activationChannel = { channel: normalizedTarget, enabled: true };
            try { writeFileSync(accessConfigPath, `${JSON.stringify(accessConfig, null, 2)}\n`, { encoding: "utf8", mode: 0o600 }); activationChannelTarget = normalizedTarget; activationChannelId = normalizeTelegramChatTarget(normalizedTarget); activationChannelInputSessions.delete(userId); return send(chatId, `تم حفظ قناة التفعيلات: <code>${escapeHtml(normalizedTarget)}</code>.`, { inline_keyboard: [[{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] }); }
            catch (error) { console.error("Could not save activation channel:", error instanceof Error ? error.message : "storage error"); return send(chatId, "Could not save the activation channel. Check write access and try again."); }
        }
        else if (ordersChannelInputSessions.has(userId)) {
            if (!isOwner(userId) || Number(chatId) !== Number(userId)) {
                ordersChannelInputSessions.delete(userId);
                return send(chatId, "🔒 أدخل إعداد قناة الطلبات من المحادثة الخاصة مع مالك البوت فقط.", adminKeyboard);
            }
            const normalizedTarget = normalizeTelegramChatTarget(text.trim());
            if (!normalizedTarget) return send(chatId, "⚠️ صيغة القناة غير صالحة. أرسل @username أو معرّفًا مثل <code>-1001234567890</code> أو رابط قناة صحيحًا. أرسل /cancel للإلغاء.");
            try {
                saveOrdersChannelSettings(normalizedTarget, true);
                ordersChannelInputSessions.delete(userId);
                return send(chatId, `✅ تم حفظ قناة الطلبات وتفعيلها: <code>${escapeHtml(normalizedTarget)}</code>\n\nتأكد من إضافة البوت للقناة ومنحه صلاحية النشر.`, ordersChannelSettingsKeyboard());
            }
            catch (error) {
                console.error("Could not save orders channel settings:", error instanceof Error ? error.message : "storage error");
                return send(chatId, "❌ تعذر حفظ إعداد قناة الطلبات. تحقق من صلاحية الكتابة ثم أعد المحاولة.");
            }
        }
        else if (["rashq", "cards", "subscriptions", "ai"].includes(text.match(/^\/([a-z]+)(?:@[^\s]+)?$/i)?.[1]?.toLowerCase() ?? "")) {
            const command = text.match(/^\/([a-z]+)(?:@[^\s]+)?$/i)[1].toLowerCase();
            clearInteractiveSessions(userId);
            await removeBottomKeyboard(chatId);
            if (command === "rashq") {
                await send(chatId, "📣︙قسم الرشق\n\nاختر المنصة التي تريد طلب الخدمة منها:", servicesKeyboard());
            }
            else if (command === "cards") {
                const result = cardCategoriesKeyboard(userId);
                await send(chatId, result.text, result.keyboard);
            }
            else if (command === "subscriptions") {
                const result = allSubscriptionsKeyboard(userId);
                await send(chatId, result.text, result.keyboard);
            }
            else {
                const result = aiActivationKeyboard(userId);
                await send(chatId, result.text, result.keyboard);
            }
        }
        else if (pendingPhoneVerification.has(userId)) {
            const challenge = pendingPhoneVerification.get(userId);
            if (text.trim() !== challenge.expected) {
                await send(chatId, `❌ الرقم غير مطابق. حاول مرة أخرى واكتب الرقم المعروض: ${challenge.expected}`);
                return;
            }
            pendingPhoneVerification.delete(userId);
            const verifiedUser = getUser(userId);
            verifiedUser.phoneVerified = true;
            save();
            await sendNotice(chatId, "✅ تم التحقق بنجاح.");
            await completeStart(chatId, userId, challenge.payload, Boolean(challenge.payload));
        }
        else if ((text === "/admin" || text === "/km") && isAdmin(userId)) {
            clearInteractiveSessions(userId);
            await sendAdminMenu(chatId);
        }
        else if (resellerApiAdminSessions.has(userId)) {
            const session = resellerApiAdminSessions.get(userId);
            if (!isOwner(userId) || chatId !== userId) {
                resellerApiAdminSessions.delete(userId);
                return send(chatId, "🔒 إدارة مفاتيح API متاحة للمالك في المحادثة الخاصة فقط.");
            }
            if (!text) return send(chatId, "⚠️ أرسل قيمة نصية فقط، أو /cancel للإلغاء.");
            if (session.step === "client_user_id") {
                const targetId = Number(text.trim());
                const target = store.users[String(targetId)];
                if (!Number.isSafeInteger(targetId) || targetId <= 0 || !target || target.banned) return send(chatId, "⚠️ يجب أن يكون المستخدم قد بدأ البوت، وأن يكون حسابه غير محظور. أرسل Telegram ID صحيحًا.");
                const existing = store.resellerApiClients.find(client => Number(client.userId) === targetId);
                if (existing) return send(chatId, `ℹ️ هذا الحساب مرتبط مسبقًا بمفتاح #${existing.id} (${existing.active ? "مفعّل" : "موقوف"}). افتح سجلّه لإعادة التفعيل أو تدوير المفتاح.`);
                const credential = createResellerApiCredential();
                const client = { id: (store.resellerApiClients.at(-1)?.id ?? 0) + 1, userId: targetId, keyHash: credential.keyHash, keyPrefix: credential.keyPrefix, active: true, markupPercent: 0, createdAt: new Date().toISOString() };
                store.resellerApiClients.push(client);
                resellerApiAdminSessions.delete(userId);
                save();
                await send(chatId, `✅ تم إصدار مفتاح API للمستخدم ${target.displayName ? escapeHtml(target.displayName) : targetId}.\n\n🔑 المفتاح (يظهر مرة واحدة فقط):\n<code>${credential.key}</code>\n\nأرسله للعميل عبر قناة آمنة. لا يُحفظ المفتاح الكامل في قاعدة البيانات؛ خزّن نسخة لدى العميل الآن.\n\nالرصيد يُدار من حساب المستخدم الحالي. يمكنك تعديل هامش السعر من لوحة API.`, { inline_keyboard: [[{ text: "🌐 إدارة موزعي API", callback_data: "reseller_api_admin" }]] });
                return;
            }
            if (session.step === "markup") {
                const client = resellerApiClientById(session.clientId);
                const value = Number(text.trim().replace(",", "."));
                if (!client) { resellerApiAdminSessions.delete(userId); return send(chatId, "⚠️ لم أجد سجل الموزّع.", resellerApiAdminKeyboard()); }
                if (!Number.isFinite(value) || value < 0 || value > 500) return send(chatId, "⚠️ أرسل نسبة من 0 إلى 500، مثل 15 أو 25.5.");
                client.markupPercent = Number(value.toFixed(2));
                client.updatedAt = new Date().toISOString();
                resellerApiAdminSessions.delete(userId);
                save();
                return send(chatId, `✅ تم ضبط هامش الموزّع #${client.id} على ${formatNumber(client.markupPercent, 2)}%.`, resellerApiClientKeyboard(client));
            }
            resellerApiAdminSessions.delete(userId);
            return send(chatId, "⚠️ انتهت جلسة إدارة API؛ افتح اللوحة وابدأ من جديد.", resellerApiAdminKeyboard());
        }
        else if (isOwner(userId) && adminManagementSessions.has(userId)) {
            const session = adminManagementSessions.get(userId);
            const adminId = Number(text.trim());
            if (session.step !== "add" || !Number.isSafeInteger(adminId) || adminId <= 0 || adminId === OWNER_ID)
                await send(chatId, "⚠️ أرسل Telegram ID صحيحًا لمشرف آخر، ولا يمكن إضافة المالك كمشرف إضافي.", adminManagementKeyboard());
            else if (store.adminIds.includes(adminId)) {
                adminManagementSessions.delete(userId);
                await send(chatId, "ℹ️ هذا الحساب مشرف بالفعل.", adminManagementKeyboard());
            }
            else {
                store.adminIds.push(adminId);
                adminManagementSessions.delete(userId);
                save();
                await send(chatId, `✅ تمت إضافة المشرف بنجاح.\n\n🆔 Telegram ID: ${adminId}\n\nيمكنه الآن إرسال /admin أو /km لإدارة البوت.`, adminManagementKeyboard());
            }
        }
        else if (isAdmin(userId) && adminLookupSessions.has(userId)) {
            const lookup = adminLookupSessions.get(userId);
            if (lookup.kind === "user") {
                const targetId = accountIdFromCode(text) ?? Number(text);
                if (!Number.isSafeInteger(targetId) || targetId <= 0 || !store.users[String(targetId)]) {
                    adminLookupSessions.delete(userId);
                    await send(chatId, "⚠️ لم يتم العثور على مستخدم بهذا ID أو الكود. تم إلغاء عملية البحث، اختر العملية المطلوبة من القائمة.", adminUsersKeyboard);
                }
                else {
                    adminLookupSessions.delete(userId);
                    await send(chatId, adminUserText(targetId), { inline_keyboard: [[{ text: "➕ إضافة رصيد", callback_data: "account_add" }, { text: "➖ خصم رصيد", callback_data: "account_withdraw" }], [{ text: "🚫 حظر", callback_data: "account_ban" }, { text: "✅ فك الحظر", callback_data: "account_unban" }], [{ text: "🔙 إدارة المستخدمين", callback_data: "admin_users" }]] });
                }
            }
            else {
                const orderId = Number(text);
                const order = store.orders.find(item => item.id === orderId);
                if (!order)
                    await send(chatId, "⚠️ لم يتم العثور على طلب بهذا الرقم.", adminOrdersKeyboard);
                else {
                    adminLookupSessions.delete(userId);
                    await send(chatId, adminOrderText(order), { inline_keyboard: [[{ text: "🔄 تحديث الحالة", callback_data: `admin_order_refresh_${order.id}` }, { text: "🛑 إلغاء لدى المزوّد", callback_data: `admin_order_cancel_${order.id}` }], [{ text: "🔙 إدارة الطلبات", callback_data: "admin_orders" }]] });
                }
            }
        }
        else if (isAdmin(userId) && accountAdminSessions.has(userId)) {
            const session = accountAdminSessions.get(userId);
            if (session.step === "target") {
                const targetId = accountIdFromCode(text) ?? Number(text);
                if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === OWNER_ID || (session.action === "add" && targetId !== OWNER_ID && !store.users[String(targetId)]))
                    await send(chatId, "⚠️ لم أجد حسابًا مسجلًا بهذا الرقم أو الكود. تأكد من بيانات الحساب، ويجب أن يكون المستخدم قد بدأ البوت أولًا.", adminKeyboard);
                else {
                    session.targetId = targetId;
                    if (session.action === "ban" || session.action === "unban") {
                        const target = getUser(targetId);
                        target.banned = session.action === "ban";
                        accountAdminSessions.delete(userId);
                        save();
                        if (session.action === "ban")
                            await send(targetId, "🚫 تم حظر حسابك من قبل الإدارة.\n⚠️ لا يمكنك استخدام البوت حاليًا.", { inline_keyboard: [[{ text: "📩 التواصل مع الإدارة", url: supportUrl }]] });
                        else
                            await sendNotice(targetId, "✅ تم فك حظر حسابك من قبل الإدارة.\nيمكنك الآن استخدام البوت بشكل طبيعي.");
                        await sendNotice(chatId, `${session.action === "ban" ? "🚫 تم حظر" : "✅ تم فك حظر"} الحساب ${accountCode(targetId)} بنجاح.`);
                        await sendAdminMenu(chatId);
                    }
                    else if (session.action === "add") {
                        session.step = "currency";
                        const selectedAccountMessage = await sendNotice(chatId, `✅ تم تحديد الحساب: ${accountCode(targetId)}.`);
                        rememberSessionMessage(session, selectedAccountMessage);
                        const currencyMessage = await send(chatId, "💱 اختر عملة المبلغ الذي استلمته من المستخدم:", adminCreditCurrencyKeyboard);
                        rememberSessionMessage(session, currencyMessage);
                    }
                    else {
                        session.step = "amount";
                        const target = getUser(targetId);
                        await sendNotice(chatId, `💰 أرسل مبلغ السحب للحساب ${accountCode(targetId)} بعملة حسابه (${target.currency?.label ?? "يمني / جنوب 🇾🇪"}).`);
                    }
                }
            }
            else if (session.step === "currency")
                await send(chatId, "⚠️ اختر العملة من الأزرار أولًا.", adminCreditCurrencyKeyboard);
            else {
                const amount = Number(text.replace(",", "."));
                const targetId = session.targetId;
                const target = targetId && (targetId === OWNER_ID || store.users[String(targetId)]) ? getUser(targetId) : null;
                const baseAmount = session.action === "add" ? baseAmountFromCurrency(amount, session.currency) : baseAmountFromCurrency(amount, target?.currency);
                if (!target)
                    await send(chatId, "⚠️ حساب المستخدم غير موجود في قاعدة بيانات البوت. تأكد من ID أو كود الحساب، واطلب من المستخدم بدء البوت أولًا.", adminKeyboard);
                else if (!Number.isFinite(amount) || amount <= 0)
                    await send(chatId, "⚠️ المبلغ غير صالح. أرسل رقمًا أكبر من صفر، مثل: 1 أو 10.50 (بالأرقام الإنجليزية).", adminKeyboard);
                else if (session.action === "withdraw" && target.balance < baseAmount)
                    await send(chatId, `⚠️ رصيد الحساب غير كافٍ. الرصيد الحالي: ${formatCurrency(displayAmount(target.balance, target), 4)}${target.currency?.symbol ?? "﷼ج"}`, adminKeyboard);
                else {
                    target.balance = roundServicePrice(target.balance + (session.action === "add" ? baseAmount : -baseAmount));
                    logBalance(targetId, baseAmount, session.action === "add" ? "credit" : "debit", session.action === "add" ? "إضافة رصيد يدوي من لوحة الإدارة" : "خصم رصيد يدوي من لوحة الإدارة", userId);
                    await deleteSessionMessages(chatId, session);
                    accountAdminSessions.delete(userId);
                    save();
                    await sendNotice(chatId, `${session.action === "add" ? "✅ تمت إضافة" : "✅ تم خصم"} ${formatNumber(amount, 4)}${session.currency?.symbol ?? target.currency?.symbol ?? "﷼ج"} ${session.action === "add" ? "إلى" : "من"} الحساب ${accountCode(targetId)}.\n💰 الرصيد الجديد: ${formatCurrency(displayAmount(target.balance, target), 4)}${target.currency?.symbol ?? "﷼ج"}`);
                    await sendAdminMenu(chatId);
                    const previousMenuId = getUser(targetId).menuMessageId ?? lastUserMenuMessage.get(targetId);
                    if (previousMenuId) {
                        await call("deleteMessage", { chat_id: targetId, message_id: previousMenuId });
                        lastUserMenuMessage.delete(targetId);
                        getUser(targetId).menuMessageId = undefined;
                        save();
                    }
                    await sendNotice(targetId, `${session.action === "add" ? `✅ تم شحن حسابك بنجاح.\n💰 المبلغ المضاف: ${formatCurrency(displayAmount(baseAmount, target), 4)}${target.currency?.symbol ?? "﷼ج"}` : `✅ تم خصم المبلغ من حسابك.\n💸 المبلغ المخصوم: ${formatCurrency(displayAmount(baseAmount, target), 4)}${target.currency?.symbol ?? "﷼ج"}`}\n💳 رصيدك الجديد: ${formatCurrency(displayAmount(target.balance, target), 4)}${target.currency?.symbol ?? "﷼ج"}`);
                }
            }
        }
        else if (transferSessions.has(userId)) {
            const session = transferSessions.get(userId);
            if (session.step === "target") {
                const targetId = accountIdFromCode(text) ?? Number(text.replace(/\s+/g, ""));
                if (!targetId || targetId === userId)
                    await send(chatId, "⚠️ أرسل كود الحساب BOT-00ABC12 أو ID المستخدم الرقمي، ويجب أن يكون مختلفًا عن حسابك.", transferKeyboard);
                else {
                    session.step = "currency";
                    session.targetId = targetId;
                    await send(chatId, "💱 اختر العملة التي تريد إدخال مبلغ التحويل بها:", transferCurrencyKeyboard);
                }
            }
            else if (session.step === "amount") {
                const amount = Number(text.replace(",", "."));
                const targetId = session.targetId;
                const source = getUser(userId);
                const target = targetId && (targetId === OWNER_ID || store.users[String(targetId)]) ? getUser(targetId) : null;
                const transferCurrency = session.currency ?? source.currency;
                const baseAmount = baseAmountFromCurrency(amount, transferCurrency);
                if (!targetId || !target)
                    await send(chatId, "⚠️ حساب المستلم غير موجود أو لم يبدأ البوت بعد. تأكد من كود الحساب أو اطلب منه إرسال /start.", transferKeyboard);
                else if (!Number.isFinite(amount) || amount <= 0)
                    await send(chatId, `⚠️ أرسل الرقم فقط دون كتابة اسم العملة. مثال: 10 أو 10.50 ${normalizeCurrency(transferCurrency).symbol}.`, transferKeyboard);
                else if (amount < minimumRechargeAmount(transferCurrency))
                    await send(chatId, `⚠️ المبلغ أقل من الحد الأدنى للتحويل بعملة ${normalizeCurrency(transferCurrency).label}، وهو ${minimumRechargeLabel(transferCurrency)}.`, transferKeyboard);
                else if (source.balance < baseAmount) {
                    transferSessions.delete(userId);
                    await sendNotice(chatId, `⚠️ رصيدك غير كافٍ لتنفيذ التحويل.\nرصيدك الحالي: ${formatCurrency(displayAmount(source.balance, source), 4)}${source.currency?.symbol ?? "﷼ج"}`);
                }
                else {
                    source.balance = roundMoney(source.balance - baseAmount);
                    target.balance = roundMoney(target.balance + baseAmount);
                    logBalance(userId, baseAmount, "debit", `تحويل رصيد إلى ${accountCode(targetId)}`, userId, false);
                    logBalance(targetId, baseAmount, "credit", `تحويل رصيد من ${accountCode(userId)}`, userId, false);
                    transferSessions.delete(userId);
                    save();
                    await sendNotice(chatId, `✅ تم تحويل ${formatNumber(amount, 4)}${transferCurrency.symbol} إلى حساب المستخدم ${accountCode(targetId)} بنجاح.`);
                    await sendNotice(targetId, `💰 تم استلام ما يعادل ${formatCurrency(displayAmount(baseAmount, target), 4)}${target.currency?.symbol ?? "﷼ج"} من حساب ${accountCode(userId)}.`);
                }
            }
        }
        else if (refundSessions.has(userId)) {
            if (text.length < 2 || text.length > 200)
                await send(chatId, "⚠️ أرسل رقم الطلب أو رابطه بشكل صحيح.", backKeyboard);
            else {
                refundSessions.set(userId, { order: text });
                await send(chatId, `🔄︙تأكيد طلب التعويض\n\nرقم الطلب أو الرابط:\n${text}\n\nاضغط تأكيد لإرسال الطلب إلى الإدارة.`, refundKeyboard);
            }
        }
        else if (orderLookupSessions.has(userId)) {
            orderLookupSessions.delete(userId);
            const order = store.orders.find(item => item.userId === userId && item.id === Number(text));
            if (!order)
                await send(chatId, `🔍︙نتيجة كشف الطلب\n\nرقم الطلب: ${text}\n\nلا توجد بيانات طلب بهذا الرقم.`);
            else {
                try {
                    const result = await providerOrderStatus(order);
                    order.status = String(result?.status ?? result?.data?.status ?? order.status);
                    order.remains = Number(result?.remains ?? result?.remaining ?? result?.data?.remains ?? order.remains ?? order.quantity);
                    await maybeRefundFailedOrder(order);
                    save();
                    const orderService = store.services.find(item => item.id === order.serviceId);
                    if (orderService && isCompletedStatus(order.status)) await notifyCompletedOrderOnce(order, orderService);
                    await send(chatId, `🔍︙كشف الطلب\n\nرقم الطلب: ${order.id}\nرقم المزوّد: ${order.providerOrderId}\nالحالة: ${order.status}\nالكمية: ${order.quantity}\nالتكلفة: ${formatNumber(order.cost, 4)}`);
                }
                catch (error) {
                    await send(chatId, `⚠️ تعذر جلب حالة الطلب:\n${error instanceof Error ? error.message : "خطأ غير معروف"}`);
                }
            }
        }
        else if(isAdmin(userId)&&freeToolAdminSessions.has(userId)){const session=freeToolAdminSessions.get(userId);if(session.step==='name'){session.name=text.trim();session.step='description';await send(chatId,'📝 أرسل وصف الأداة.',backKeyboard);}else if(session.step==='description'){session.description=text.trim();session.step='resource';await send(chatId,'📎 أرسل ملفًا أو رابطًا يبدأ بـ https://',backKeyboard);}else if(session.step==='resource'){const doc=message.document;const url=/^https?:\/\//i.test(text.trim())?text.trim():'';if(!doc?.file_id&&!url)await send(chatId,'⚠️ أرسل ملفًا أو رابطًا صحيحًا.',backKeyboard);else{const tool={id:(store.freeTools.at(-1)?.id??0)+1,name:session.name,description:session.description,...(doc?.file_id?{fileId:doc.file_id}:{url}),active:true,createdAt:new Date().toISOString()};store.freeTools.push(tool);freeToolAdminSessions.delete(userId);save();await send(chatId,'✅ تمت إضافة الأداة المجانية.',freeToolsAdminKeyboard());}}}
        else if (isAdmin(userId) && toolAdminSessions.has(userId)) {
            const session = toolAdminSessions.get(userId);
            if (session.step === "name") {
                if (text.length < 2 || text.length > 80)
                    await send(chatId, "⚠️ أرسل اسم الأداة بين حرفين و80 حرفًا.", backKeyboard);
                else {
                    session.name = text.trim();
                    session.step = "price";
                    await send(chatId, "💰 أرسل سعر الأداة بالدولار الأمريكي، مثل: 10.50", backKeyboard);
                }
            }
            else if (session.step === "price") {
                const price = Number(text.replace(",", "."));
                if (!Number.isFinite(price) || price < 0)
                    await send(chatId, "⚠️ أرسل سعرًا صحيحًا أكبر من أو يساوي صفر.", backKeyboard);
                else {
                    // نحفظ الرصيد داخليًا بقاعدة الريال الجنوبي، لكن الإدخال الإداري بالدولار.
                    session.price = roundMoney(price * SOUTH_YER_PER_USD);
                    session.step = "description";
                    await send(chatId, "📝 أرسل وصف الأداة الذي سيظهر للمستخدم.", backKeyboard);
                }
            }
            else if (session.step === "description") {
                if (text.length < 2 || text.length > 600)
                    await send(chatId, "⚠️ أرسل وصفًا بين حرفين و600 حرف.", backKeyboard);
                else {
                    session.description = text.trim();
                    session.step = "file";
                    await send(chatId, "📎 أرسل ملف الأداة الآن ليتم إرساله للمشتري بعد الدفع.\n\nإذا كانت الأداة متوفرة عند الطلب فقط، أرسل: لا يوجد", backKeyboard);
                }
            }
            else if (session.step === "file") {
                const document = message.document;
                if (document?.file_id) {
                    const tool = { id: (store.tools.at(-1)?.id ?? 0) + 1, name: session.name, price: session.price, description: session.description, fileId: document.file_id, fileName: document.file_name ?? "tool_file", mimeType: document.mime_type ?? "application/octet-stream", active: true, createdAt: new Date().toISOString() };
                    store.tools.push(tool);
                    toolAdminSessions.delete(userId);
                    save();
                    await send(chatId, `✅ تمت إضافة الأداة مع الملف بنجاح.\n\n🛠️ الاسم: ${escapeHtml(tool.name)}\n💰 السعر: $${formatServicePrice(tool.price / SOUTH_YER_PER_USD)}\n📦 سيتم إرسال الملف تلقائيًا بعد تأكيد الشراء.`, toolsAdminKeyboard());
                }
                else if (/^(?:لا|لا يوجد|بدون|none|no)$/i.test(text)) {
                    const tool = { id: (store.tools.at(-1)?.id ?? 0) + 1, name: session.name, price: session.price, description: session.description, active: true, createdAt: new Date().toISOString() };
                    store.tools.push(tool);
                    toolAdminSessions.delete(userId);
                    save();
                    await send(chatId, `✅ تمت إضافة الأداة بدون ملف.\n\n🛠️ الاسم: ${escapeHtml(tool.name)}\n💰 السعر: $${formatServicePrice(tool.price / SOUTH_YER_PER_USD)}\n📌 الحالة: متوفر عند الطلب`, toolsAdminKeyboard());
                }
                else
                    await send(chatId, "⚠️ أرسل ملفًا كمستند، أو أرسل: لا يوجد", backKeyboard);
            }
        }
        else if (isAdmin(userId) && mandatorySubscriptionSessions.has(userId)) {
            const session = mandatorySubscriptionSessions.get(userId);
            if (session.step === "channel") {
                const value = text.trim();
                const match = value.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/([A-Za-z0-9_]{4,})\/?$/i) || value.match(/^@?([A-Za-z0-9_]{4,})$/);
                if (!match)
                    await send(chatId, "⚠️ أرسل رابط قناة عامة صحيحًا، مثل:\nhttps://t.me/my_channel\n\nروابط الدعوة الخاصة التي تحتوي على + لا يمكن التحقق منها تلقائيًا عبر Telegram.", mandatoryChannelsKeyboard());
                else {
                    const channel = `@${match[1]}`;
                    if (!requiredChannels.includes(channel)) requiredChannels.push(channel);
                    store.requiredChannels = requiredChannels;
                    store.mandatorySubscriptionEnabled = true;
                    forceSubscription = true;
                    mandatorySubscriptionSessions.delete(userId);
                    save();
                    await send(chatId, `✅ تمت إضافة القناة وتفعيل الاشتراك الإجباري:\n\n${channel}`, mandatoryChannelsKeyboard());
                }
            }
            else if (session.step === "message") {
                if (text.trim().length < 2 || text.trim().length > 500)
                    await send(chatId, "⚠️ أرسل نصًا بين حرفين و500 حرف.", mandatoryChannelsKeyboard());
                else {
                    store.mandatorySubscriptionText = text.trim();
                    mandatorySubscriptionSessions.delete(userId);
                    save();
                    await send(chatId, "✅ تم تحديث نص رسالة الاشتراك الإجباري.", mandatoryChannelsKeyboard());
                }
            }
            else if (session.step === "join_label") {
                if (text.trim().length < 2 || text.trim().length > 30)
                    await send(chatId, "⚠️ أرسل نص الزر بين حرفين و30 حرفًا.", mandatoryChannelsKeyboard());
                else {
                    store.mandatoryJoinButtonText = text.trim();
                    mandatorySubscriptionSessions.delete(userId);
                    save();
                    await send(chatId, "✅ تم تحديث نص زر الانضمام.", mandatoryChannelsKeyboard());
                }
            }
            else if (session.step === "verify_label") {
                if (text.trim().length < 2 || text.trim().length > 40)
                    await send(chatId, "⚠️ أرسل نص الزر بين حرفين و40 حرفًا.", mandatoryChannelsKeyboard());
                else {
                    store.mandatoryVerifyButtonText = text.trim();
                    mandatorySubscriptionSessions.delete(userId);
                    save();
                    await send(chatId, "✅ تم تحديث نص زر التحقق.", mandatoryChannelsKeyboard());
                }
            }
        }
        else if (isAdmin(userId) && waitingForBroadcast.has(userId)) {
            waitingForBroadcast.delete(userId);
            if (!text || text.length < 2)
                await sendNotice(chatId, "⚠️ اكتب نص الإشعار أولًا.");
            else {
                let sent = 0;
                let failed = 0;
                for (const id of Object.keys(store.users)) {
                    const result = await sendNotice(Number(id), text);
                    if (result.ok)
                        sent++;
                    else
                        failed++;
                }
                await sendNotice(chatId, `📢 تم إرسال الإشعار العام.\n✅ نجح الإرسال: ${sent}\n❌ فشل الإرسال: ${failed}`);
                await sendAdminMenu(chatId);
            }
        }
        else if (isAdmin(userId) && waitingForGameMarkup.has(userId)) {
            const markup = Number(text.replace(",", "."));
            if (!Number.isFinite(markup) || markup < 0 || markup > 10000)
                await send(chatId, "⚠️ أرسل نسبة صحيحة بين 0 و10000، مثل: 3.5", adminKeyboard);
            else {
                store.gameMarkupPercent = Number(markup.toFixed(2));
                let updated = 0;
                for (const service of store.services) {
                    if (!service.providerId || service.priceLocked || service.rate === undefined || service.platform !== "games") continue;
                    service.priceBase = roundServicePrice(Number(service.rateBase ?? service.rate) * (1 + store.gameMarkupPercent / 100));
                    service.price = service.priceBase;
                    service.markupLocked = false;
                    updated++;
                }
                waitingForGameMarkup.delete(userId);
                auditServiceMargins();
                save();
                await send(chatId, `✅ تم ضبط نسبة الألعاب على ${formatNumber(store.gameMarkupPercent, 2)}%.

📌 تم تحديث أسعار ${updated} لعبة فقط.
🚫 لم تتغير أسعار الرشق أو البطاقات أو الاشتراكات.`, adminKeyboard);
            }
        }
        else if (isAdmin(userId) && waitingForDigitalMarkup.has(userId)) {
            const markup = Number(text.replace(",", "."));
            if (!Number.isFinite(markup) || markup < 0 || markup > 10000)
                await send(chatId, "⚠️ أرسل نسبة صحيحة بين 0 و10000، مثل: 25", adminKeyboard);
            else {
                store.digitalMarkupPercent = Number(markup.toFixed(2));
                let updated = 0;
                for (const service of store.services) {
                    if (!service.providerId || service.priceLocked || service.rate === undefined || !["cards", "subscriptions"].includes(service.platform) || isAiActivationService(service)) continue;
                    service.priceBase = roundServicePrice(Number(service.rateBase ?? service.rate) * (1 + store.digitalMarkupPercent / 100));
                    service.price = service.priceBase;
                    service.markupLocked = false;
                    updated++;
                }
                waitingForDigitalMarkup.delete(userId);
                auditServiceMargins();
                save();
                await send(chatId, `✅ تم تثبيت نسبة البطاقات والاشتراكات فوق سعر المزوّد.\n\n📌 تم تحديث أسعار ${updated} خدمة.\n\n🔒 الأسعار المعدلة يدويًا لا تتغير.`, adminKeyboard);
            }
        }
        else if (isAdmin(userId) && waitingForAiMarkup.has(userId)) {
            const markup = Number(text.replace(",", "."));
            if (!Number.isFinite(markup) || markup < 0 || markup > 10000)
                await send(chatId, "⚠️ أرسل نسبة صحيحة بين 0 و10000، مثل: 3.5", adminKeyboard);
            else {
                store.aiMarkupPercent = Number(markup.toFixed(2));
                let updated = 0;
                for (const service of store.services) {
                    if (!service.providerId || service.priceLocked || service.rate === undefined || !isAiActivationService(service)) continue;
                    service.priceBase = roundServicePrice(Number(service.rateBase ?? service.rate) * (1 + store.aiMarkupPercent / 100));
                    service.price = service.priceBase;
                    service.markupLocked = false;
                    updated++;
                }
                waitingForAiMarkup.delete(userId);
                auditServiceMargins();
                save();
                await send(chatId, `✅ تم ضبط نسبة تفعيل الذكاء الاصطناعي على ${formatNumber(store.aiMarkupPercent, 2)}%.\n\n📌 تم تحديث أسعار ${updated} خدمة ذكاء فقط.\n🚫 لم تتغير أسعار الرشق أو الألعاب أو البطاقات أو اشتراكات البرامج.`, adminKeyboard);
            }
        }
        else if (isAdmin(userId) && waitingForMarkup.has(userId)) {
            const markup = Number(text.replace(",", "."));
            if (!Number.isFinite(markup) || markup < 0 || markup > 10000)
                await send(chatId, "⚠️ أرسل نسبة صحيحة بين 0 و10000، مثل: 25", adminKeyboard);
            else {
                store.markupPercent = Number(markup.toFixed(2));
                let updated = 0;
                for (const service of store.services) {
                    if (!service.providerId || service.priceLocked || service.rate === undefined || !isSocialRashqService(service))
                        continue;
                    service.priceBase = roundServicePrice(Number(service.rateBase ?? service.rate) * (1 + store.markupPercent / 100));
                    service.price = service.priceBase;
                    service.markupLocked = false;
                    updated++;
                }
                waitingForMarkup.delete(userId);
                auditServiceMargins();
                save();
                await send(chatId, `✅ تم ضبط نسبة ربحك على ${formatNumber(store.markupPercent, 2)}% لكل 1000 وحدة.\n\n📌 تم تحديث أسعار ${updated} خدمة مجلوبة فورًا.\n💰 سعر البيع = سعر المزوّد + النسبة.\n\n🔒 الأسعار المعدلة يدويًا لا تتغير.`, adminKeyboard);
            }
        }
        else if (isAdmin(userId) && waitingForReferralPercent.has(userId)) {
            const percent = Number(text.replace(",", "."));
            if (!Number.isFinite(percent) || percent < 0 || percent > 100)
                await send(chatId, "⚠️ أرسل نسبة صحيحة بين 0 و100، مثل: 2.5", adminKeyboard);
            else {
                store.referralPercent = Number(percent.toFixed(2));
                waitingForReferralPercent.delete(userId);
                save();
                await send(chatId, `✅ تم ضبط عمولة رابط الدعوة على ${formatNumber(store.referralPercent, 2)}% من قيمة كل طلب مكتمل للمستخدم المدعو.`, adminKeyboard);
            }
        }
        else if (isAdmin(userId) && waitingForReward.has(userId)) {
            const reward = Number(text.replace(",", "."));
            const normalizedReward = Number.isFinite(reward) ? Number(reward.toFixed(2)) : Number.NaN;
            if (!Number.isFinite(reward) || reward < 0 || reward >= 1 || normalizedReward >= 1)
                await send(chatId, "⚠️ أرسل قيمة بالدولار من 0 إلى أقل من 1، مثل: 0.25 أو 0", adminKeyboard);
            else {
                store.rewardUsd = normalizedReward;
                store.reward = store.rewardUsd * SOUTH_YER_PER_USD;
                waitingForReward.delete(userId);
                save();
                await send(chatId, `✅ تم ضبط مكافأة الدعوة إلى $${formatNumber(store.rewardUsd, 2)}.
💱 ستُعرض وتُضاف تلقائيًا بعملة حساب الداعي.`);
            }
        }
        else if (cardSessions.has(userId)) {
            const session = cardSessions.get(userId);
            if (session.role === "admin" && session.step === "amount") {
                const amount = Number(text.replace(",", "."));
                if (!Number.isFinite(amount) || amount <= 0)
                    await send(chatId, "⚠️ أرسل قيمة صحيحة أكبر من صفر، مثل: 50", backKeyboard);
                else {
                    const code = `PLUS-${Date.now().toString(36).toUpperCase()}`;
                    store.giftCards[code] = { balance: Number(amount.toFixed(2)), createdBy: userId };
                    cardSessions.delete(userId);
                    save();
                    await send(chatId, `✅︙تم إنشاء كرت شحن بنجاح\n\n💰︙القيمة: ${formatNumber(amount, 4)}\n🎟︙رمز الكرت:\n<code>${code}</code>\n\n📤 أرسل هذا الرمز للمستخدم، ويمكنه الضغط على «🎟 شحن كرت» وإدخاله مرة واحدة.`);
                }
            }
            else if (session.step === "code") {
                const code = text.trim().toUpperCase();
                if (!/^[A-Z0-9_-]{4,64}$/.test(code))
                    await send(chatId, "⚠️ أرسل كودًا صحيحًا من 4 إلى 64 رمزًا.", backKeyboard);
                else if (session.role === "user") {
                    const card = store.giftCards[code];
                    if (!card) {
                        cardSessions.delete(userId);
                        await sendNotice(chatId, "❌ كود البطاقة غير صحيح.");
                    }
                    else if (card.usedBy) {
                        cardSessions.delete(userId);
                        await sendNotice(chatId, "❌ هذه البطاقة مستخدمة من قبل.");
                    }
                    else {
                        const user = getUser(userId);
                        user.balance += card.balance;
                        card.usedBy = userId;
                        card.usedAt = new Date().toISOString();
                        cardSessions.delete(userId);
                        save();
                        await sendNotice(chatId, `✅ تم شحن ${formatNumber(card.balance, 4)} إلى رصيدك بنجاح.`);
                    }
                }
                else {
                    session.code = code;
                    session.step = "amount";
                    await send(chatId, "💰 أرسل قيمة الرصيد للبطاقة، مثل: 50", backKeyboard);
                }
            }
            else {
                const amount = Number(text.replace(",", "."));
                if (!Number.isFinite(amount) || amount <= 0)
                    await send(chatId, "⚠️ أرسل قيمة صحيحة أكبر من صفر.", backKeyboard);
                else {
                    const code = session.code;
                    store.giftCards[code] = { balance: Number(amount.toFixed(2)), createdBy: userId };
                    cardSessions.delete(userId);
                    save();
                    await send(chatId, `✅ تم إنشاء بطاقة شحن بنجاح.\n\nالكود: <code>${code}</code>\nالقيمة: ${formatNumber(amount, 4)}`);
                }
            }
        }
        else if (orderSessions.has(userId)) {
            const session = orderSessions.get(userId);
            const service = store.services.find(item => item.id === session.serviceId && item.active);
            if (!service) {
                orderSessions.delete(userId);
                await send(chatId, "⚠️ الخدمة غير متاحة حاليًا.", inlineKeyboard());
            }
            else if (session.step === "link") {
                const kind = serviceInputKind(service);
                if (!validServiceInput(service, text))
                    await send(chatId, `⚠️ البيانات غير صحيحة.\n\n${serviceInputPrompt(service)}`, orderBackKeyboard);
                else {
                    session.link = text;
                    session.providerFields = parseProviderFields(service, text);
                    if (isAiActivationService(service) && serviceInputKind(service) === "list") {
                        const items = listServiceInputs(text);
                        const quantity = items.length;
                        const listUser = getUser(userId);
                        const cost = serviceCostInBase(service, quantity);
                        if (cost > listUser.balance) {
                            await send(chatId, `⚠️ رصيدك غير كافٍ لهذه القائمة.\n\n📋 عدد العناصر: ${quantity}\n💰 السعر لكل عنصر: ${formatCurrency(displayAmount(serviceUnitPriceInBase(service, 1), listUser), 4)}${listUser.currency?.symbol ?? "﷼ج"}\n💵 الإجمالي: ${formatCurrency(displayAmount(cost, listUser), 4)}${listUser.currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
                        }
                        else {
                            session.quantity = quantity;
                            session.cost = cost;
                            session.step = "confirm";
                            await send(chatId, `🧾︙تأكيد طلب التفعيل\n\n🧠 الخدمة: ${escapeHtml(service.name)}\n📋 عدد العناصر: ${quantity}\n💰 السعر لكل عنصر: ${formatCurrency(displayAmount(serviceUnitPriceInBase(service, 1), listUser), 4)}${listUser.currency?.symbol ?? "﷼ج"}\n💵 الإجمالي: ${formatCurrency(displayAmount(cost, listUser), 4)}${listUser.currency?.symbol ?? "﷼ج"}\n\nسيتم إرسال القائمة كاملة للإدارة لتنفيذها.\n\nهل تريد تأكيد الطلب؟`, { inline_keyboard: [[{ text: "✅ تأكيد وإرسال الطلب", callback_data: "confirm_provider_order" }], [{ text: "🔙 رجوع", callback_data: serviceBackCallback(service) }]] });
                        }
                        return;
                    }
                    const user = getUser(userId);
                    const provider = service.providerId ? store.providers.find(item => item.id === service.providerId) : undefined;
                    const isMegatecGame = kind === "game_id" && (provider?.apiStyle === "megatec_basic" || /megatec-center\.com/i.test(provider?.url ?? ""));
                    if (kind === "game_id" && !isMegatecGame) {
                        await send(chatId, "🔍︙جارٍ التحقق من اسم اللاعب عبر المزوّد...", { inline_keyboard: [] });
                        try {
                            const verified = await verifyGamePlayer(service, session.link);
                            session.playerNickname = verified.nickname;
                            const quantity = gamePackageQuantity(service);
                            const cost = serviceCostInBase(service, quantity);
                            if (cost > user.balance)
                                await send(chatId, `⚠️ رصيدك غير كافٍ لهذه الباقة.\n\n👤 اسم اللاعب: ${verified.nickname}\n📦 الكمية: ${quantity}\n💰 السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
                            else {
                                session.quantity = quantity;
                                session.cost = cost;
                                session.step = "confirm";
                                await send(chatId, `✅︙تم التحقق من اللاعب\n\n👤 اسم اللاعب: ${verified.nickname}\n🆔 معرف اللاعب: ${session.link}\n\n🧾︙تأكيد شحن الخدمة\nالخدمة: ${service.name}\n📦 الكمية: ${quantity}\n💰 السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}${providerDescriptionBlock(service)}\n\nهل تريد إرسال الطلب؟`, orderConfirmKeyboard(service, serviceBackCallback(service)));
                            }
                        }
                        catch (error) {
                            session.step = "link";
                            await send(chatId, `❌︙تعذر التحقق من اسم اللاعب.\n\nالسبب: ${error instanceof Error ? error.message : "المعرف غير صحيح أو المزوّد لا يدعم التحقق"}\n\nتأكد من معرف اللاعب وحاول مرة أخرى.`, orderBackKeyboard);
                        }
                    }
                    else if (isMegatecGame) {
                        const quantity = gamePackageQuantity(service);
                        const cost = serviceCostInBase(service, quantity);
                        if (cost > user.balance) {
                            await send(chatId, `⚠️ رصيدك غير كافٍ لهذه الباقة.\n\n🆔 معرف اللاعب: ${session.link}\n📦 الكمية: ${quantity}\n💰 السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
                        } else {
                            session.quantity = quantity; session.cost = cost; session.step = "confirm";
                            await send(chatId, `🧾︙تأكيد شحن الخدمة\n\n🆔 معرف اللاعب: ${session.link}\nالخدمة: ${service.name}\n📦 الكمية: ${quantity}\n💰 السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}${providerDescriptionBlock(service)}\n\nسيتم التحقق من صحة المعرف لدى المزوّد أثناء تنفيذ الطلب.`, orderConfirmKeyboard(service, serviceBackCallback(service)));
                        }
                    }
                    else if (isTelegramPackageService(service)) {
                        const quantity = 1;
                        const cost = serviceCostInBase(service, quantity);
                        if (cost > user.balance)
                            await send(chatId, `⚠️ رصيدك غير كافٍ لهذه الباقة.\n\n⭐︙الخدمة: ${service.name}\n💰︙السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
                        else {
                            session.quantity = quantity; session.cost = cost; session.step = "confirm";
                            await send(chatId, `🧾︙تأكيد طلب خدمة تيليجرام\n\n⭐︙الخدمة: ${service.name}\n📋︙البيانات: ${session.link}\n💰︙السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}${providerDescriptionBlock(service)}\n\nسيتم إرسال الطلب إلى المزود حسب الخدمة التي جلبها.`, orderConfirmKeyboard(service, serviceBackCallback(service)));
                        }
                    }
                    else if (isCardService(service)) {
                        const quantity = 1;
                        const cost = serviceCostInBase(service, quantity);
                        if (cost > user.balance) {
                            await send(chatId, `⚠️ رصيدك غير كافٍ لهذه البطاقة.\n\n💳 البطاقة: ${service.name}\n💰 السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
                        }
                        else {
                            session.link = "digital_card";
                            session.providerFields = {};
                            session.quantity = quantity; session.cost = cost; session.step = "confirm";
                            await send(chatId, cardConfirmationMessage(service, user), cardOrderConfirmKeyboard(service));
                        }
                    }
                    else if (isSubscriptionService(service) && !isAiActivationService(service)) {
                        const quantity = 1;
                        const cost = serviceCostInBase(service, quantity);
                        if (cost > user.balance)
                            await send(chatId, `⚠️ رصيدك غير كافٍ لهذه الباقة.\n\n🤖 البرنامج: ${service.name}\n💰 السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
                        else {
                            session.quantity = quantity; session.cost = cost; session.step = "confirm";
                            await send(chatId, `🧾︙تأكيد طلب الخدمة\n\n🤖 البرنامج: ${service.name}\n📋︙بيانات الطلب: ${session.link}\n💰 السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}${providerDescriptionBlock(service)}\n\nسيتم إرسال الطلب إلى المزود حسب متطلبات هذه الخدمة.`, subscriptionConfirmationKeyboard(service));
                        }
                    }
                    else if (serviceBillingMode(service) === "fixed") {
                        const quantity = 1;
                        const cost = serviceCostInBase(service, quantity);
                        if (cost > user.balance)
                            await send(chatId, `⚠️ رصيدك غير كافٍ لهذه الخدمة.\n\n🛍 الخدمة: ${service.name}\n💰 السعر الكامل: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
                        else {
                            session.quantity = quantity; session.cost = cost; session.step = "confirm";
                            await send(chatId, `🧾︙تأكيد طلب الخدمة\n\n🛍 الخدمة: ${service.name}\n📋︙بيانات الطلب: ${session.link}\n💰 السعر الكامل: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}${providerDescriptionBlock(service)}\n\nسيتم إرسال طلب واحد للمزوّد حسب سعر الخدمة المزامن.`, orderConfirmKeyboard(service, serviceBackCallback(service)));
                        }
                    }
                    else if (isAiActivationService(service)) {
                        session.step = "quantity";
                        await send(chatId, aiQuantityMessage(service, user), orderBackKeyboard);
                    }
                    else {
                        session.step = "quantity";
                        const affordable = affordableQuantity(service, user);
                        const mode = serviceBillingMode(service);
                        const unitPrice = mode === "per_1000" ? displayPrice(service, user) / 1000 : displayAmount(serviceUnitPriceInBase(service, 1), user);
                        const unitLabel = mode === "per_1000" ? "سعر الوحدة (محسوب من سعر كل 1000)" : "سعر الوحدة";
                        await send(chatId, `☑️︙أرسل العدد\n\n📊︙الحد الأدنى: ${service.min ?? 1}\n📉︙الحد الأقصى: ${service.max || "غير محدد"}\n💰︙${unitLabel}: ${formatNumber(unitPrice, 5)}${user.currency?.symbol ?? "﷼ج"}\n🏷︙نوع البيانات المقبول: ${kind === "email" ? "بريد إلكتروني" : kind === "account" ? "بيانات حساب" : "رابط أو معرف"}\n🏆︙يمكنك طلب ${Math.min(service.max || affordable, affordable).toLocaleString("en-US")} وحدة حسب رصيدك 🫂`, orderBackKeyboard);
                    }
                }
            }
            else if (session.step === "quantity") {
                const quantity = Number(text);
                const aiService = isAiActivationService(service);
                const min = aiService ? 1 : (service.min ?? 1);
                const stockLimit = Number(service.stock);
                const max = aiService && service.stockKnown !== false && Number.isFinite(stockLimit) ? stockLimit : (service.max || Number.MAX_SAFE_INTEGER);
                const quotaRemaining=isFreeFollowerService(service)?freeQuotaRemaining(getUser(userId)):Number.MAX_SAFE_INTEGER;
                const effectiveMax=isFreeFollowerService(service)?Math.min(max,quotaRemaining):max;
                const cost = isFreeFollowerService(service) ? 0 : serviceCostInBase(service, quantity);
                const displayCost = displayAmount(cost, getUser(userId));
                if (!Number.isInteger(quantity) || quantity < min || quantity > effectiveMax)
                    await send(chatId, `⚠️ الكمية يجب أن تكون رقمًا صحيحًا بين ${min} و${max === Number.MAX_SAFE_INTEGER ? "الحد الأقصى" : max}.\n📦 المخزون المتاح حاليًا: ${max === Number.MAX_SAFE_INTEGER ? "غير محدد" : max}`, orderBackKeyboard);
                else if (!isFreeFollowerService(service) && cost > getUser(userId).balance)
                    await send(chatId, `⚠️ رصيدك غير كافٍ. أقصى كمية حسب رصيدك: ${affordableQuantity(service, getUser(userId)).toLocaleString("en-US")}`, orderBackKeyboard);
                else {
                    session.quantity = quantity;
                    session.cost = cost;
                    session.step = "confirm";
                    if (service.inventoryFulfillment) {
                        const user = getUser(userId);
                        const unitPrice = formatServicePrice(displayAmount(serviceUnitPriceInBase(service, quantity), user));
                        await send(chatId, `🧾︙تأكيد الشراء\n\n🧠 الخدمة: ${escapeHtml(service.name)}\n📝 الوصف: ${escapeHtml(service.description ?? "لا يوجد وصف")}\n📦 الكمية: ${quantity}\n💰 السعر لكل تفعيل: ${unitPrice}${user.currency?.symbol ?? "﷼ج"}\n💵 الإجمالي: ${formatCurrency(displayCost, 4)}${user.currency?.symbol ?? "﷼ج"}\n\nهل تريد تأكيد الشراء؟`, { inline_keyboard: [[{ text: "✅ تأكيد الشراء", callback_data: "confirm_provider_order" }], [{ text: "🔙 رجوع", callback_data: `manual_ai_buy_${service.id}` }], [{ text: "❌ إلغاء", callback_data: "subscription_ai_activation" }]] });
                    }
                    else {
                        await send(chatId, `🧾︙تأكيد الطلب\n\nالخدمة: ${service.name}\n${serviceInputKind(service) === "account" ? "بيانات الطلب" : "الرابط"}: ${session.link}\nالكمية: ${quantity}\nالتكلفة: ${isFreeFollowerService(service) ? "مجاني 🎁" : `${formatCurrency(displayCost, 4)}${getUser(userId).currency?.symbol ?? "﷼ج"}`}${isAiActivationService(service) ? "" : providerDescriptionBlock(service)}\n\nهل تريد إرسال الطلب؟`, { inline_keyboard: [[{ text: isFreeFollowerService(service) ? "🎁 تأكيد الطلب المجاني" : "✅ تأكيد وإرسال الطلب", callback_data: "confirm_provider_order" }], [{ text: "🔙 رجوع", callback_data: serviceBackCallback(service) }]] });
                    }
                }
            }
        }
        else if (isAdmin(userId) && providerSessions.has(userId)) {
            const session = providerSessions.get(userId);
            const isSadad = session.kind === "sadad";
            if (session.step === "low_balance_threshold") {
                const digits = text.replace(/[٠-٩]/g, digit => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit))).replace(/[۰-۹]/g, digit => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)));
                const threshold = Number(digits.replace(",", ".").trim());
                const provider = store.providers.find(item => Number(item.id) === Number(session.providerId));
                if (!provider) {
                    providerSessions.delete(userId);
                    await send(chatId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
                }
                else if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1e12)
                    await send(chatId, "⚠️ أرسل مبلغًا صحيحًا بعملة المزوّد، أو أرسل 0 لإيقاف التنبيه.", providerInfoKeyboard(provider.id));
                else {
                    provider.lowBalanceThreshold = threshold;
                    provider.lowBalanceAlertActive = false;
                    providerSessions.delete(userId);
                    save();
                    await send(chatId, threshold === 0 ? `✅ تم إيقاف تنبيه انخفاض الرصيد للمزوّد ${provider.name}.` : `✅ تم ضبط حد التنبيه للمزوّد ${provider.name} عند ${formatNumber(threshold, 4)} ${provider.currency ?? ""}.`, providerInfoKeyboard(provider.id));
                }
            }
            else if (session.step === "name") {
                if (text.length < 2 || text.length > 100)
                    await send(chatId, "⚠️ أرسل اسم المزوّد بشكل صحيح.", providerBackKeyboard);
                else {
                    session.name = text;
                    if (session.kind === "dhru") {
                        session.url = "https://gsm-team.com/api/index.php";
                        session.isDhru = true;
                        session.step = "username";
                        await send(chatId, "2️⃣ أرسل اسم المستخدم الخاص بحساب GSM-Team / DHRU API.\n\nتم ضبط مسار API الصحيح تلقائيًا: https://gsm-team.com/api/index.php", providerBackKeyboard);
                    }
                    else {
                        session.step = "url";
                        await send(chatId, "2️⃣ أرسل رابط API للمزوّد، مثل:\nhttps://megatec-center.com/api/rest.php", providerBackKeyboard);
                    }
                }
            }
            else if (session.step === "url") {
                try {
                    if (text.length > 2048)
                        throw new Error("url too long");
                    const parsed = new URL(text);
                    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password)
                        throw new Error("invalid protocol");
                    session.url = normalizeKnownProviderApiUrl(parsed.toString());
                    const isDhruUrl = /(?:\/settings\/api|\/api\/index\.php|dhru|gsm-team\.com)/i.test(session.url);
                    session.isDhru = isDhruUrl;
                    session.step = session.kind === "megatec" || isDhruUrl ? "username" : isSadad ? "ip" : "key";
                    await send(chatId, session.kind === "megatec" || isDhruUrl ? "3️⃣ أرسل اسم المستخدم الخاص بـ DHRU API." : isSadad ? "🌐 أرسل IP الخدمة، مثل: 185.11.8.122" : "3️⃣ أرسل مفتاح API أو Token للمزوّد. سيتم جلب أسماء الخدمات وأسعارها مباشرة من الـAPI.", providerBackKeyboard);
                }
                catch {
                    await send(chatId, "⚠️ أرسل رابطًا صحيحًا يبدأ بـ https:// أو http://، مثل: https://example.com/api/v2", providerBackKeyboard);
                }
            }
            else if (session.step === "username") {
                if (text.length < 2)
                    await send(chatId, "⚠️ أرسل اسم مستخدم API بشكل صحيح.", providerBackKeyboard);
                else {
                    session.username = text.trim();
                    session.step = "key";
                    await send(chatId, "4️⃣ أرسل مفتاح API / Token الخاص بالمزوّد.", providerBackKeyboard);
                }
            }
            else if (session.step === "ip") {
                if (!/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.|$)){4}$/.test(text))
                    await send(chatId, "⚠️ أرسل عنوان IP صحيحًا، مثل: 185.11.8.122", providerBackKeyboard);
                else {
                    session.ip = text;
                    session.step = "type";
                    await send(chatId, "🏷 أرسل نوع الخدمة، مثل: zawadrasidak", providerBackKeyboard);
                }
            }
            else if (session.step === "type") {
                if (text.length < 2)
                    await send(chatId, "⚠️ أرسل نوع الخدمة بشكل صحيح.", providerBackKeyboard);
                else {
                    session.type = text;
                    session.step = "key";
                    await send(chatId, "🔑 أرسل مفتاح API أو Token للمزوّد. إذا كان النظام لا يحتاج مفتاحًا أرسل: none", providerBackKeyboard);
                }
            }
            else {
                const apiKey = text.trim();
                if (!apiKey || apiKey.length > 512) {
                    await send(chatId, "⚠️ مفتاح API لا يمكن أن يكون فارغًا. إذا لم يكن مطلوبًا أرسل: none", providerBackKeyboard);
                }
                else {
                    const existing = isSadad ? store.providers.find(item => item.type === "zawadrasidak" || item.name === "كابينة سداد") : undefined;
                    const id = existing?.id ?? ((store.providers.at(-1)?.id ?? 0) + 1);
                    const provider = existing ?? { id, name: session.name, url: session.url, apiKey: apiKey === "none" ? "none" : apiKey, active: true, scope: session.scope ?? "all" };
                    Object.assign(provider, { name: session.name, url: session.url, servicesUrl: session.kind === "megatec" ? (session.servicesUrl ?? "https://megatec-center.com/AllServices.php") : provider.servicesUrl, ip: session.ip, type: session.type, apiKey: apiKey === "none" ? "none" : apiKey, active: true, scope: session.scope ?? provider.scope ?? "all", freeServices: session.freeServices === true || provider.freeServices === true, currency: provider.currency, apiStyle: session.kind === "megatec" || /megatec-center\.com/i.test(session.url) ? "megatec_basic" : session.isDhru || /(?:\/settings\/api|\/api\/index\.php|dhru|gsm-team\.com)/i.test(session.url) ? "dhru_fusion" : /akunding\.shop/i.test(session.url) ? "akunding_bearer" : /pandoradigital\.shop/i.test(session.url) ? "pandora_bearer" : (provider.apiStyle ?? "generic"), username: session.kind === "megatec" || session.isDhru ? (session.username ?? "") : provider.username });
                    if (!existing)
                        store.providers.push(provider);
                    providerSessions.delete(userId);
                    save();
                    try {
                        const result = await syncProvider(id);
                        await send(chatId, `✅ تم حفظ المزوّد ومزامنة الخدمات تلقائيًا.\n\nالاسم: ${session.name}\nالرابط: ${session.url}\nالخدمات المضافة: ${result.added}`, adminKeyboard);
                    }
                    catch (error) {
                        provider.lastError = error instanceof Error ? error.message : "خطأ غير معروف";
                        save();
                        await send(chatId, `✅ تم حفظ بيانات المزوّد، لكن تعذرت المزامنة التلقائية.\n\nالسبب: ${provider.lastError}`, isSadad ? providerBackKeyboard : adminKeyboard);
                    }
                }
            }
        }
        else if (isAdmin(userId) && serviceSessions.has(userId)) {
            const session = serviceSessions.get(userId);
            if (session.mode === "ai_activation") {
                if (session.step === "name") {
                    if (text.length < 2 || text.length > 80)
                        await send(chatId, "⚠️ أرسل اسم الخدمة بين حرفين و80 حرفًا.", serviceAdminBack);
                    else {
                        session.name = text.trim();
                        session.step = "description";
                        await send(chatId, "📝 أرسل وصف الخدمة الذي سيظهر للمستخدم.", serviceAdminBack);
                    }
                }
                else if (session.step === "description") {
                    if (text.length < 2 || text.length > 700)
                        await send(chatId, "⚠️ أرسل وصفًا بين حرفين و700 حرف.", serviceAdminBack);
                    else {
                        session.description = text.trim();
                        session.step = "price";
                        await send(chatId, "💰 أرسل سعر كل تفعيل بالدولار، مثل: 10.50", serviceAdminBack);
                    }
                }
                else if (session.step === "price") {
                    const price = Number(text.replace(",", "."));
                    if (!Number.isFinite(price) || price < 0)
                        await send(chatId, "⚠️ أرسل سعرًا صحيحًا أكبر من أو يساوي صفر.", serviceAdminBack);
                    else {
                        session.price = price;
                        session.step = "inventory";
                        await send(chatId, `${manualInventoryInputPrompt(session.name)}\n\nالحد الأقصى 100 عنصر في الرسالة.`, serviceAdminBack);
                    }
                }
                else if (session.step === "inventory") {
                    const stockItems = parseManualInventoryItems(session.name, text);
                    if (!stockItems)
                        await send(chatId, isGoogleAccountService(session.name) ? "⚠️ لم أتعرف على بيانات الحسابات. أرسل كل حساب في سطر بهذا الشكل:\nemail@gmail.com | كلمة المرور\n\nتأكد من صحة الإيميل وإضافة كلمة المرور بعد علامة |." : "⚠️ أرسل من 1 إلى 100 عنصر، كل عنصر في سطر مستقل، ويكون طول كل عنصر بين حرفين و1000 حرف.", serviceAdminBack);
                    else {
                        const id = (store.services.at(-1)?.id ?? 0) + 1;
                        const service = { id, platform: "subscriptions", serviceType: "ai_activation", name: session.name, description: session.description, quantity: 1, min: 1, max: stockItems.length, price: providerUsdToBase(session.price), priceBase: providerUsdToBase(session.price), currency: "USD", requiredFields: [], inputMode: "inventory", inventoryFulfillment: true, stockItems, stock: stockItems.length, active: true, manualActivation: true, createdAt: new Date().toISOString() };
                        store.services.push(service);
                        serviceSessions.delete(userId);
                        save();
                        await send(chatId, `✅ تمت إضافة تفعيل الذكاء بنجاح.\n\n🧠 الاسم: ${escapeHtml(service.name)}\n💰 السعر لكل تفعيل: $${formatNumber(session.price, 4)}\n📝 الوصف: ${escapeHtml(service.description)}\n📦 المخزون: ${stockItems.length} تفعيل\n\nسيظهر داخل قسم «تفعيل الذكاء الاصطناعي». يختار المستخدم الكمية، ثم تُرسل له بيانات التفعيلات بعد تأكيد الشراء.`, { inline_keyboard: [[{ text: "🗑 حذف الخدمة التي أضفتها", callback_data: `manual_ai_service_delete_select_${service.id}_0` }], [{ text: "📋 إدارة/حذف التفعيلات اليدوية", callback_data: "manual_ai_services_delete_list" }], [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] });
                    }
                }
            }
            else if (session.step === "manual_ai_stock_add") {
                const service = store.services.find(item => item.id === session.id && item.inventoryFulfillment);
                const addedItems = service ? parseManualInventoryItems(service, text) : null;
                if (!service) {
                    serviceSessions.delete(userId);
                    await send(chatId, "⚠️ خدمة التفعيل غير موجودة.", adminKeyboard);
                }
                else if (!addedItems)
                    await send(chatId, isGoogleAccountService(service) ? "⚠️ أرسل كل حساب في سطر بهذا الشكل:\nemail@gmail.com | كلمة المرور\n\nتأكد من صحة الإيميل وإضافة كلمة المرور بعد علامة | (حتى 100 حساب في الرسالة)." : "⚠️ أرسل من 1 إلى 100 عنصر، كل عنصر في سطر مستقل، ويكون طول كل عنصر بين حرفين و1000 حرف.", serviceAdminBack);
                else {
                    service.stockItems = [...(Array.isArray(service.stockItems) ? service.stockItems : []), ...addedItems];
                    service.stock = service.stockItems.length;
                    service.max = service.stock;
                    serviceSessions.delete(userId);
                    save();
                    await send(chatId, `✅ تمت إضافة ${addedItems.length} تفعيل إلى المخزون.\n\n🧠 الخدمة: ${escapeHtml(service.name)}\n📦 المخزون الحالي: ${service.stock}`, adminKeyboard);
                }
            }
            else if (session.step === "provider_edit_price") {
                const price = Number(text.replace(",", "."));
                const service = store.services.find(item => item.id === session.id && item.providerId === session.providerId);
                const provider = service?.providerId ? store.providers.find(item => item.id === service.providerId) : undefined;
                const currency = service?.providerCurrency ?? provider?.currency ?? "USD";
                const minimumPrice = Number(service?.rate ?? 0);
                if (!service) {
                    serviceSessions.delete(userId);
                    await send(chatId, "⚠️ الخدمة غير موجودة.", adminKeyboard);
                }
                else if (!Number.isFinite(price) || price < minimumPrice)
                    await send(chatId, `⚠️ السعر يجب ألا يقل عن تكلفة المزود: ${formatServicePrice(minimumPrice)} ${currency}.`, serviceAdminBack);
                else {
                    const priceBase = providerRateToBase(price, { currency });
                    service.price = roundServicePrice(priceBase);
                    service.priceBase = service.price;
                    service.priceLocked = true;
                    service.markupLocked = true;
                    enforceServiceMarginGuard(service);
                    serviceSessions.delete(userId);
                    save();
                    await send(chatId, `✅ تم تعديل سعر الخدمة يدويًا\n\n🛍 الخدمة: ${service.name}\n💵 السعر الجديد: ${formatServicePrice(price)} ${currency}\n\n🔒 سيبقى السعر محفوظًا ولن تستبدله المزامنة التلقائية.`, adminKeyboard);
                }
            }
            else if (session.step === "edit_price") {
                const price = Number(text.replace(",", "."));
                const service = session.id ? store.services.find(item => item.id === session.id) : undefined;
                const provider = service?.providerId ? store.providers.find(item => item.id === service.providerId) : undefined;
                const minimumPrice = service?.providerId ? service.rate ?? service.price : 0;
                if (!service) {
                    serviceSessions.delete(userId);
                    await send(chatId, "⚠️ الخدمة غير موجودة.", adminKeyboard);
                }
                else if (!Number.isFinite(price) || price < (service?.providerId ? minimumPrice : 0))
                    await send(chatId, `⚠️ السعر يجب ألا يقل عن تكلفة المزوّد: ${formatNumber(minimumPrice, 4)} ${provider?.currency ?? "USD"}.`, serviceAdminBack);
                else {
                    service.price = service.providerId ? roundServicePrice(providerRateToBase(price, provider)) : providerUsdToBase(price);
                    service.priceBase = service.price;
                    if (!service.providerId) service.currency = "USD";
                    service.priceLocked = true;
                    enforceServiceMarginGuard(service);
                    serviceSessions.delete(userId);
                    save();
                    const admin = getUser(userId);
                    const shownPrice = `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), admin))}${admin.currency?.symbol ?? "﷼ج"}`;
                    await send(chatId, `✅ تم تعديل سعر الخدمة #${service.id}\n\nالخدمة: ${service.name}\nالسعر الجديد: ${shownPrice} ${servicePriceUnitText(service)}\n\n🔒 سيبقى السعر محفوظًا ولن تستبدله المزامنة التلقائية.`);
                }
            }
            else if (session.step === "delete") {
                const id = Number(text);
                const index = store.services.findIndex(service => service.id === id);
                if (index < 0)
                    await send(chatId, "⚠️ رقم الخدمة غير موجود.", serviceAdminBack);
                else {
                    const [removed] = store.services.splice(index, 1);
                    serviceSessions.delete(userId);
                    save();
                    await send(chatId, `✅ تم حذف الخدمة #${removed.id}: ${removed.name}`);
                }
            }
            else if (session.step === "platform") {
                session.platform = classifyProviderService({ platform: text });
                session.step = "name";
                await send(chatId, "📝 أرسل اسم الخدمة، مثل: متابعين عرب", serviceAdminBack);
            }
            else if (session.step === "name") {
                session.name = text;
                session.step = "quantity";
                await send(chatId, "📦 أرسل الكمية، مثل: 1000", serviceAdminBack);
            }
            else if (session.step === "quantity") {
                const quantity = Number(text);
                if (!Number.isInteger(quantity) || quantity < 1)
                    await send(chatId, "⚠️ أرسل كمية صحيحة.", serviceAdminBack);
                else {
                    session.quantity = quantity;
                    session.step = "price";
                    await send(chatId, "💰 أرسل السعر بالدولار لكل 1000، مثل: 5.50", serviceAdminBack);
                }
            }
            else {
                const price = Number(text.replace(",", "."));
                if (!Number.isFinite(price) || price < 0)
                    await send(chatId, "⚠️ أرسل سعرًا صحيحًا.", serviceAdminBack);
                else {
                    const id = (store.services.at(-1)?.id ?? 0) + 1;
                    store.services.push({ id, platform: session.platform, name: session.name, quantity: session.quantity, price: providerUsdToBase(price), currency: "USD", active: true });
                    serviceSessions.delete(userId);
                    save();
                    await send(chatId, `✅ تمت إضافة الخدمة #${id}\n\nالمنصة: ${session.platform}\nالخدمة: ${session.name}\nالكمية: ${session.quantity}\nالسعر: $${formatNumber(price, 4)} لكل 1000`);
                }
            }
        }
        else
            return;
    }
    const query = update.callback_query;
    if (!query?.id || !query.message?.chat?.id)
        return;
    const unavailableSectionCallbacks = new Set(["new_order", "programming_tools", "digital_services", "telegram_accounts", "contest_main", "digital_subscriptions", "favorites", "card_top_up", "top_up", "free_balance", "refund", "account_history", "transfer", "currency", "settings", "support"]);
    const callbackData = String(query.data);
    const callbackSectionIds = { new_order: "main_rashq", programming_tools: "main_tools", digital_services: "main_games", telegram_accounts: "main_telegram", contest_main: "main_contest", digital_subscriptions: "main_subscriptions", favorites: "main_favorites", card_top_up: "main_card_topup", top_up: "main_topup", free_balance: "main_referral", refund: "main_refund", account_history: "main_history", profile: "main_history", transfer: "main_transfer", currency: "main_currency", settings: "main_settings", support: "main_support" };
    const callbackSectionId = callbackSectionIds[callbackData];
    const callbackUserId = Number(query.from?.id ?? query.message.chat.id);
    const isStoppedMainSection = unavailableSectionCallbacks.has(callbackData) && callbackSectionId && !mainMenuEnabled(callbackSectionId) && !isAdmin(callbackUserId);
    if (callbackData.startsWith("contest_vote_")) {
        const participantId = Number(callbackData.slice("contest_vote_".length));
        return handleContestVote(query, callbackUserId, participantId);
    }
    if (callbackData === "contest_participate" && query.message.chat.type !== "private")
        return handleContestParticipationFromChannel(query, callbackUserId);
    await answerCallback(query.id, isStoppedMainSection ? "🚫 تم إيقاف هذا القسم من قبل الإدارة\n⏳ سيفتح قريبًا بإذن الله" : undefined);
    const chatId = Number(query.message.chat.id);
    const messageId = Number(query.message.message_id);
    const data = String(query.data);
    const userId = Number(query.from?.id ?? chatId);
    clearInteractiveSessions(userId, sessionStoreForCallback(data));
    if (data.startsWith("deposit_amount_review_cancel_") && isAdmin(userId)) {
        depositAmountReviewSessions.delete(userId);
        return editMessage(chatId, messageId, "تم إلغاء مطابقة المبلغ. بقي طلب الشحن بانتظار المراجعة ولم يُضف أي رصيد.", { inline_keyboard: [] });
    }
    if (data.startsWith("deposit_approve_") || data.startsWith("deposit_reject_")) {
        if (!isAdmin(userId)) return;
        const approve = data.startsWith("deposit_approve_");
        const requestId = Number(data.replace(approve ? "deposit_approve_" : "deposit_reject_", ""));
        if (approve) {
            const request = store.depositRequests.find(item => item.id === requestId);
            if (request?.receiptAmountVerified === true) return handleDepositDecision(chatId, messageId, userId, requestId, true);
            return beginDepositAmountReview(chatId, messageId, userId, requestId);
        }
        return handleDepositDecision(chatId, messageId, userId, requestId, approve);
    }
    if (!isAdmin(userId) && query.message.chat.type === "private") {
        lastUserMenuMessage.set(userId, messageId);
        const user = getUser(userId, query.from);
        if (Number(user.menuMessageId) !== messageId) {
            user.menuMessageId = messageId;
            save();
        }
    }
    if (getUser(userId).banned && !isAdmin(userId))
        return editMessage(chatId, messageId, "🚫 تم حظر حسابك من قبل الإدارة.\n⚠️ لا يمكنك استخدام البوت حاليًا.", { inline_keyboard: [[{ text: "📩 التواصل مع الإدارة", url: supportUrl }]] });
    if (store.maintenanceMode && !isAdmin(userId))
        return editMessage(chatId, messageId, "🛠 البوت متوقف مؤقتًا للصيانة.\nيرجى المحاولة لاحقًا.", { inline_keyboard: [] });
    if (data === "verify_subscription") {
        if (!(await isSubscribed(userId)))
            return editMessage(chatId, messageId, subscriptionMessage() + "\n\n❌︙لم يكتمل الاشتراك في جميع القنوات بعد.", mandatorySubscriptionKeyboard());
        const payload = pendingStartPayloads.get(userId);
        pendingStartPayloads.delete(userId);
        if ((requirePhoneOnLogin || payload?.match(/^(?:MAX|PLUS)-(\d+)$/i)) && !getUser(userId).phoneVerified) {
            const expected = String(Math.floor(Math.random() * 5) + 1);
            pendingPhoneVerification.set(userId, { payload, expected });
            await send(chatId, phoneVerificationMessage(expected));
            return;
        }
        await clearInlineKeyboard(chatId, messageId);
        return completeStart(chatId, userId, payload, true);
    }
    if (!(await isSubscribed(userId)))
        return editMessage(chatId, messageId, subscriptionMessage(), mandatorySubscriptionKeyboard());
    const mainSectionForCallback = { new_order: "main_rashq", programming_tools: "main_tools", digital_services: "main_games", telegram_accounts: "main_telegram", contest_main: "main_contest", digital_subscriptions: "main_subscriptions", favorites: "main_favorites", card_top_up: "main_card_topup", top_up: "main_topup", free_balance: "main_referral", refund: "main_refund", account_history: "main_history", profile: "main_history", transfer: "main_transfer", currency: "main_currency", settings: "main_settings", support: "main_support" };
    const requestedMainSection = mainSectionForCallback[data];
    if (requestedMainSection && !mainMenuEnabled(requestedMainSection) && !isAdmin(userId))
        return;
    if (data === "contest_main") return editMessage(chatId, messageId, contestMainText(), contestUserKeyboard());
    if (data === "contest_leaderboard" || data === "contest_leaderboard_refresh") {
        const leaderboard = contestLeaderboardView();
        return editMessage(chatId, messageId, leaderboard.text, leaderboard.keyboard);
    }
    if (data === "contest_participate") return startContestParticipation(chatId, messageId, userId);
    if (data === "contest_verify_join") {
        if (!store.contest.active) return editMessage(chatId, messageId, contestMainText(), contestUserKeyboard(false));
        const membership = await contestMembershipStatus(userId);
        if (!membership.ok) return editMessage(chatId, messageId, `⚠️ لم أستطع التحقق من اشتراكك. تأكد من أن البوت مشرف في قناة المسابقة.\n\n${escapeHtml(membership.description)}`, contestJoinKeyboard());
        if (!membership.joined) return editMessage(chatId, messageId, "❌ لم يظهر اشتراكك بعد. انضم للقناة ثم اضغط «تحقّق من الاشتراك». إذا انضممت للتو، انتظر قليلًا وأعد المحاولة.", contestJoinKeyboard());
        return contestPromptForName(chatId, messageId, userId);
    }
    if (data === "contest_cancel_entry") {
        contestEntrySessions.delete(userId);
        return editMessage(chatId, messageId, "✅ تم إلغاء تسجيل المشاركة.", contestUserKeyboard());
    }
    if (data === "api_key") return showSelfServiceResellerApiKey(chatId, userId, messageId);
    if (data === "reseller_api_self_rotate_confirm") {
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "🔐 افتح المحادثة الخاصة مع البوت لتدوير مفتاح API بأمان.", { inline_keyboard: [] });
        const client = resellerApiClientForUser(userId);
        if (!client || client.active !== true) return showSelfServiceResellerApiKey(chatId, userId, messageId);
        return editMessage(chatId, messageId, "⚠️ سيُبطل المفتاح الحالي فور إصدار البديل. حدّث إعدادات بوتك أو تطبيقك بالمفتاح الجديد مباشرة. هل تريد المتابعة؟", { inline_keyboard: [[{ text: "✅ إصدار مفتاح جديد", callback_data: "reseller_api_self_rotate_do" }], [{ text: "إلغاء", callback_data: "reseller_api_self_rotate_cancel" }]] });
    }
    if (data === "reseller_api_self_rotate_cancel") return showSelfServiceResellerApiKey(chatId, userId, messageId);
    if (data === "reseller_api_self_rotate_do") {
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "🔐 افتح المحادثة الخاصة مع البوت لتدوير مفتاح API بأمان.", { inline_keyboard: [] });
        try {
            const rotated = rotateSelfRegisteredResellerApiKey(userId);
            if (!rotated) return editMessage(chatId, messageId, "⛔ مفتاح API غير مفعّل. تواصل مع مالك البوت.", { inline_keyboard: [] });
            return editMessage(chatId, messageId, `✅ تم إصدار مفتاح جديد وإبطال القديم.\n\n📍 المسار: <code>POST https://YOUR-DOMAIN/api/v2</code>\n🔑 المفتاح الجديد (يظهر مرة واحدة فقط):\n<code>${rotated.key}</code>\n\n💰 الأسعار هي أسعار البوت حسب إعداد حسابك. الطلبات تخصم من رصيدك الحالي.`, { inline_keyboard: [] });
        }
        catch (error) {
            console.error("Self-service API key rotation failed:", error instanceof Error ? error.message : "storage error");
            return editMessage(chatId, messageId, "⚠️ تعذر تدوير المفتاح الآن. لم يتم إبطال المفتاح القديم؛ حاول لاحقًا.", { inline_keyboard: [] });
        }
    }
    if (data === "reseller_api_admin") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إدارة مفاتيح API متاحة لمالك البوت فقط.", adminKeyboard);
        const endpoint = "POST /api/v2";
        return editMessage(chatId, messageId, `🌐 إدارة API الموزّعين\n\nالنقطة: ${endpoint}\nالعملاء: ${store.resellerApiClients.length}\nالطلبات عبر API: ${store.orders.filter(order => order.apiClientId).length}\n\nيرتبط كل مفتاح بحساب تيليجرام موجود ويستخدم رصيده وسجل طلباته الحالي. زِد الرصيد من إدارة المستخدمين؛ والهامش يضبط لكل مفتاح. المفتاح الكامل يظهر مرة واحدة عند إصداره أو تدويره.`, resellerApiAdminKeyboard());
    }
    if (data === "reseller_api_add") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 هذا الإجراء متاح لمالك البوت فقط.", adminKeyboard);
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ افتح لوحة المالك في المحادثة الخاصة مع البوت قبل إصدار مفتاح سري.", resellerApiAdminKeyboard());
        resellerApiAdminSessions.set(userId, { step: "client_user_id" });
        return editMessage(chatId, messageId, "➕ إصدار مفتاح API لموزّع\n\nأرسل Telegram ID لمستخدم بدأ البوت بالفعل. سيستخدم المفتاح رصيد حسابه الحالي. بعد الإنشاء يظهر المفتاح مرة واحدة فقط.", { inline_keyboard: [[{ text: "🔙 إلغاء", callback_data: "reseller_api_admin" }]] });
    }
    const resellerPageMatch = data.match(/^reseller_api_page_(\d+)$/);
    if (resellerPageMatch) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إدارة مفاتيح API متاحة لمالك البوت فقط.", adminKeyboard);
        return editMessage(chatId, messageId, `🌐 إدارة API الموزّعين\n\nالنقطة: POST /api/v2\nالعملاء: ${store.resellerApiClients.length}\nالطلبات عبر API: ${store.orders.filter(order => order.apiClientId).length}\n\nلكل مفتاح رصيد حساب تيليجرام المرتبط وهامش سعر منفصل.`, resellerApiAdminKeyboard(Number(resellerPageMatch[1])));
    }
    const resellerClientMatch = data.match(/^reseller_api_client_(\d+)$/);
    if (resellerClientMatch) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 بيانات الموزعين متاحة لمالك البوت فقط.", adminKeyboard);
        const client = resellerApiClientById(resellerClientMatch[1]);
        if (!client) return editMessage(chatId, messageId, "⚠️ لم أجد سجل الموزّع.", resellerApiAdminKeyboard());
        return editMessage(chatId, messageId, resellerApiClientText(client), resellerApiClientKeyboard(client));
    }
    const resellerOrdersMatch = data.match(/^reseller_api_orders_(\d+)$/);
    if (resellerOrdersMatch) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 سجل طلبات الموزعين متاح لمالك البوت فقط.", adminKeyboard);
        const client = resellerApiClientById(resellerOrdersMatch[1]);
        if (!client) return editMessage(chatId, messageId, "⚠️ لم أجد سجل الموزّع.", resellerApiAdminKeyboard());
        const orders = store.orders.filter(order => Number(order.apiClientId) === Number(client.id)).slice(-20).reverse();
        const rows = orders.map(order => [{ text: `#${order.id} · ${String(order.status).slice(0, 24)} · ${String(store.services.find(item => item.id === order.serviceId)?.name ?? "خدمة").slice(0, 24)}`, callback_data: `admin_order_${order.id}` }]);
        return editMessage(chatId, messageId, `📋 طلبات موزّع API #${client.id}\n\nعدد الطلبات: ${store.orders.filter(order => Number(order.apiClientId) === Number(client.id)).length}\nتظهر أحدث 20 عملية. اضغط على طلب لعرض تفاصيله.`, { inline_keyboard: [...rows, [{ text: "🔙 تفاصيل الموزّع", callback_data: `reseller_api_client_${client.id}` }]] });
    }
    const resellerMarkupMatch = data.match(/^reseller_api_markup_(\d+)$/);
    if (resellerMarkupMatch) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 تعديل أسعار الموزعين متاح لمالك البوت فقط.", adminKeyboard);
        const client = resellerApiClientById(resellerMarkupMatch[1]);
        if (!client) return editMessage(chatId, messageId, "⚠️ لم أجد سجل الموزّع.", resellerApiAdminKeyboard());
        resellerApiAdminSessions.set(userId, { step: "markup", clientId: Number(client.id) });
        return editMessage(chatId, messageId, `📈 أرسل نسبة الهامش للموزّع #${client.id} من 0 إلى 500.\n\n0% = أسعار البوت الحالية. تُضاف النسبة إلى سعر الخدمة، ويُمنع تنفيذ الطلب إن لم تغطِ تكلفة المزوّد.`, { inline_keyboard: [[{ text: "🔙 إلغاء", callback_data: `reseller_api_client_${client.id}` }]] });
    }
    const resellerToggleMatch = data.match(/^reseller_api_toggle_(\d+)$/);
    if (resellerToggleMatch) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إدارة مفاتيح API متاحة لمالك البوت فقط.", adminKeyboard);
        const client = resellerApiClientById(resellerToggleMatch[1]);
        if (!client) return editMessage(chatId, messageId, "⚠️ لم أجد سجل الموزّع.", resellerApiAdminKeyboard());
        client.active = !client.active;
        client.updatedAt = new Date().toISOString();
        save();
        return editMessage(chatId, messageId, `✅ ${client.active ? "تم تفعيل" : "تم إيقاف"} مفتاح الموزّع #${client.id}.`, resellerApiClientKeyboard(client));
    }
    const resellerRotateMatch = data.match(/^reseller_api_rotate_(\d+)$/);
    if (resellerRotateMatch) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 تدوير مفاتيح API متاح لمالك البوت فقط.", adminKeyboard);
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ لا يمكن عرض مفتاح جديد في مجموعة. افتح لوحة المالك في المحادثة الخاصة.", adminKeyboard);
        const client = resellerApiClientById(resellerRotateMatch[1]);
        if (!client) return editMessage(chatId, messageId, "⚠️ لم أجد سجل الموزّع.", resellerApiAdminKeyboard());
        const credential = createResellerApiCredential();
        client.keyHash = credential.keyHash;
        client.keyPrefix = credential.keyPrefix;
        client.updatedAt = new Date().toISOString();
        save();
        await editMessage(chatId, messageId, `✅ تم تدوير مفتاح الموزّع #${client.id}. أصبح المفتاح القديم غير صالح.`, resellerApiClientKeyboard(client));
        return send(chatId, `🔑 المفتاح الجديد للموزّع #${client.id} (يظهر مرة واحدة):\n<code>${credential.key}</code>\n\nأرسله للعميل عبر قناة آمنة. لا تضعه في رابط URL أو سجل عام.`);
    }
    if (data === "admin_manage" && isOwner(userId)) {
        const admins = store.adminIds.length ? store.adminIds.map(id => `🛡️ ${id}`).join("\n") : "لا يوجد مشرفون إضافيون حاليًا.";
        return editMessage(chatId, messageId, `👑 إدارة المشرفين\n\nالمالك الأساسي: ${OWNER_ID}\n\nالمشرفون الإضافيون:\n${admins}\n\nاضغط على اسم المشرف لحذفه، أو اختر إضافة مشرف جديد.`, adminManagementKeyboard());
    }
    if (data === "admin_add_start" && isOwner(userId)) {
        adminManagementSessions.set(userId, { step: "add" });
        return editMessage(chatId, messageId, "➕ إضافة مشرف جديد\n\nأرسل Telegram ID للحساب الثاني فقط.\n\nيمكن معرفة الـ ID من البوت @userinfobot.", { inline_keyboard: [[{ text: "🔙 إدارة المشرفين", callback_data: "admin_manage" }]] });
    }
    if (data.startsWith("admin_remove_") && isOwner(userId)) {
        const adminId = Number(data.replace("admin_remove_", ""));
        const before = store.adminIds.length;
        store.adminIds = store.adminIds.filter(id => id !== adminId);
        save();
        return editMessage(chatId, messageId, before === store.adminIds.length ? "⚠️ المشرف غير موجود." : `✅ تم حذف صلاحيات المشرف ${adminId}.`, adminManagementKeyboard());
    }
    if (data === "admin_stats" && isAdmin(userId))
        return editMessage(chatId, messageId, adminStatsText(), adminStatsKeyboard(userId));
    if (data === "admin_stats_reset" && isOwner(userId))
        return editMessage(chatId, messageId, "⚠️ <b>تأكيد إعادة تعيين الإحصائيات؟</b>\n\nسيُحذف سجل الطلبات من قاعدة التشغيل وتُصفّر أرقام الإحصائيات والتقارير.\n\n✅ أرصدة المستخدمين وسجل حركات الرصيد لن تتغير.\n⚠️ لا يمكن استعادة الطلبات من داخل البوت بعد التأكيد؛ وقد تبقى نسخة الاسترداد الآلية وفق دورة النسخ الاحتياطي.", { inline_keyboard: [[{ text: "✅ تأكيد حذف الطلبات والتصفير", callback_data: "admin_stats_reset_confirm" }], [{ text: "❌ إلغاء", callback_data: "admin_stats_reset_cancel" }]] });
    if (data === "admin_stats_reset_cancel" && isOwner(userId))
        return editMessage(chatId, messageId, adminStatsText(), adminStatsKeyboard(userId));
    if (data === "admin_stats_reset_confirm" && isOwner(userId)) {
        resetOrderStatistics(store, new Date().toISOString());
        save();
        return editMessage(chatId, messageId, `✅ تم حذف سجل الطلبات النشط وإعادة تعيين الإحصائيات.\n\nأرصدة المستخدمين وسجل حركات الرصيد محفوظان كما هما.\n\n${adminStatsText()}`, adminStatsKeyboard(userId));
    }
    if (data === "admin_stats_live" && isAdmin(userId))
        return editMessage(chatId, messageId, adminFinanceDashboardText(), adminFinanceDashboardKeyboard());
    if (data === "provider_health_check" && isAdmin(userId)) {
        await editMessage(chatId, messageId, "⏳ جارٍ فحص اتصال المزوّدين وقراءة الأرصدة...", { inline_keyboard: [] });
        await checkAllProviderHealth();
        return editMessage(chatId, messageId, adminFinanceDashboardText(), adminFinanceDashboardKeyboard());
    }
    if (data === "admin_stats_monthly_report" && isAdmin(userId)) {
        const reportDate = new Date();
        const monthKey = monthKeyForDate(reportDate);
        const monthLabel = new Intl.DateTimeFormat("ar-SA", { timeZone: "Asia/Riyadh", year: "numeric", month: "long" }).format(reportDate);
        await editMessage(chatId, messageId, `⏳ جارٍ تجهيز التقرير الشهري PDF لشهر ${monthLabel}...`, { inline_keyboard: [] });
        try {
            const report = buildMonthlyReportData({ orders: adminStatsOrders(), services: store.services, providers: store.providers, monthKey, getProviderCost: adminStatsProviderCost, timeZone: "Asia/Riyadh" });
            const currency = normalizeCurrency({ code: store.adminStatsCurrency ?? "YER_SOUTH" });
            const pdf = await generateMonthlyReportPdf(report, { currency: currency.symbol, convertAmount: value => displayAmount(value, { currency }) });
            const result = await sendPdfDocument(chatId, `monthly-report-${monthKey}.pdf`, pdf, `التقرير الشهري للبوت — ${monthLabel}`);
            if (!result.ok) throw new Error(result.description ?? "تعذّر إرسال ملف PDF");
            return editMessage(chatId, messageId, `✅ تم إنشاء وإرسال التقرير الشهري PDF لشهر ${monthLabel}.\n\nيشمل ملخصًا عامًا وصفحة تفصيلية لكل مزوّد، مع الطلبات والمبيعات وتكلفة المزوّد والربح التقديري.`, adminStatsKeyboard(userId));
        }
        catch (error) {
            console.error("Monthly PDF report generation or delivery failed:", error);
            return editMessage(chatId, messageId, `❌ تعذّر إنشاء التقرير الشهري أو إرساله.\n\n${escapeHtml(error instanceof Error ? error.message : "خطأ غير معروف")}`, adminStatsKeyboard(userId));
        }
    }
    if (data === "admin_stats_recharge_report" && isAdmin(userId)) {
        const report = adminRechargeReport(monthKeyForDate(new Date(), "Asia/Riyadh"));
        return editMessage(chatId, messageId, adminRechargeReportText(report, 0), adminRechargeReportKeyboard(report, "month", 0));
    }
    if (data === "admin_stats_recharge_all" && isAdmin(userId)) {
        const report = adminRechargeReport();
        return editMessage(chatId, messageId, adminRechargeReportText(report, 0), adminRechargeReportKeyboard(report, "all", 0));
    }
    const rechargePageMatch = typeof data === "string" ? /^admin_stats_recharge_page_(month|all)_(\d+)$/.exec(data) : null;
    if (rechargePageMatch && isAdmin(userId)) {
        const scope = rechargePageMatch[1];
        const page = Number(rechargePageMatch[2]);
        const monthKey = scope === "month" ? monthKeyForDate(new Date(), "Asia/Riyadh") : null;
        const report = adminRechargeReport(monthKey);
        return editMessage(chatId, messageId, adminRechargeReportText(report, page), adminRechargeReportKeyboard(report, scope, page));
    }
    if (data === "admin_stats_sections" && isAdmin(userId))
        return editMessage(chatId, messageId, "📂 إحصائيات الأقسام\n\nاختر القسم لعرض المكتملة والملغاة والتكلفة والربح التقديري:", adminStatsSectionsKeyboard());
    if (data.startsWith("admin_stats_section_") && isAdmin(userId)) {
        let platform;
        try { platform = decodeURIComponent(data.slice("admin_stats_section_".length)); } catch { return; }
        const validPlatforms = new Set([...store.services.map(service => String(service.platform ?? "other")), ...store.orders.map(order => String(order.platform ?? store.services.find(service => String(service.id) === String(order.serviceId))?.platform ?? "other"))]);
        if (!validPlatforms.has(platform)) return editMessage(chatId, messageId, "⚠️ القسم غير موجود.", adminStatsSectionsKeyboard());
        const stats = adminStatsData().sections.get(platform) ?? summarizeOrders([], [], adminStatsProviderCost).total;
        const providers = stats.providerCount;
        return editMessage(chatId, messageId, `${adminStatsDetailText(`إحصائيات القسم: ${servicePlatformLabel(platform)}`, stats)}\n🧩 عدد المزوّدين لهذا القسم: ${providers}`, { inline_keyboard: [[{ text: "🔙 الأقسام", callback_data: "admin_stats_sections" }], [{ text: "🔙 الإحصائيات الرئيسية", callback_data: "admin_stats" }]] });
    }
    if (data === "admin_stats_providers" && isAdmin(userId))
        return editMessage(chatId, messageId, `🧩 تفاصيل المزوّدين\n\nعدد المزوّدين: ${store.providers.length}\nاختر مزوّدًا لعرض طلباته المكتملة والملغاة وتكلفته وربحه التقديري:`, adminStatsProvidersKeyboard());
    if (data.startsWith("admin_stats_providers_page_") && isAdmin(userId)) {
        const page = Number(data.slice("admin_stats_providers_page_".length));
        return editMessage(chatId, messageId, `🧩 تفاصيل المزوّدين\n\nعدد المزوّدين: ${store.providers.length}\nالصفحة: ${page + 1}\nاختر مزوّدًا:`, adminStatsProvidersKeyboard(page));
    }
    if (data.startsWith("admin_stats_provider_") && isAdmin(userId)) {
        const providerId = data.slice("admin_stats_provider_".length);
        const provider = store.providers.find(item => String(item.id) === providerId);
        if (!provider) return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", adminStatsProvidersKeyboard());
        const stats = adminStatsData().providers.get(providerId) ?? summarizeOrders([], [], adminStatsProviderCost).total;
        const services = store.services.filter(service => String(service.providerId) === providerId);
        const activeServices = services.filter(service => service.active !== false).length;
        const title = `تفاصيل المزوّد: ${provider.name ?? `#${providerId}`}`;
        const body = `${adminStatsDetailText(title, stats)}\n\n🛠️ الخدمات المسجلة: ${services.length}\n✅ الخدمات المفعّلة: ${activeServices}\n💱 عملة المزوّد: ${escapeHtml(String(provider.currency ?? "غير محددة"))}`;
        return editMessage(chatId, messageId, body, { inline_keyboard: [[{ text: "🔙 قائمة المزوّدين", callback_data: "admin_stats_providers" }], [{ text: "🔙 الإحصائيات الرئيسية", callback_data: "admin_stats" }]] });
    }
    if (data === "admin_stats_currency" && isAdmin(userId))
        return editMessage(chatId, messageId, "💱 اختر العملة التي تريد عرض إحصائيات لوحة التحكم بها:", adminStatsCurrencyKeyboard());
    if (data.startsWith("admin_stats_currency_") && isAdmin(userId)) {
        const code = data.replace("admin_stats_currency_", "");
        if (!["YER_SOUTH", "YER_NORTH", "SAR", "USD"].includes(code)) return;
        store.adminStatsCurrency = code;
        save();
        return editMessage(chatId, messageId, adminStatsText(), adminStatsKeyboard(userId));
    }
    if (data === "admin_users" && isAdmin(userId))
        return editMessage(chatId, messageId, "👥 إدارة المستخدمين\n\nاختر العملية المطلوبة:", adminUsersKeyboard);
    if (data === "admin_orders" && isAdmin(userId))
        return editMessage(chatId, messageId, `📋 إدارة الطلبات\n\nإجمالي الطلبات: ${store.orders.length}`, adminOrdersKeyboard);
    if (["admin_user_search", "admin_balance_search"].includes(data) && isAdmin(userId)) {
        providerSessions.delete(userId);
        accountAdminSessions.delete(userId);
        adminLookupSessions.set(userId, { kind: "user", step: "query" });
        return editMessage(chatId, messageId, "🔎 أرسل ID المستخدم أو كود الحساب مثل BOT-00ABC12.", adminUsersKeyboard);
    }
    if (data === "admin_balance_log" && isAdmin(userId)) {
        const logs = store.balanceLogs.slice(-30).reverse();
        const text = logs.length ? `🧾 سجل عمليات الرصيد\n\n${logs.map(log => `${log.direction === "credit" ? "➕" : "➖"} #${log.id} ${accountCode(log.userId)} | ${formatNumber(log.amount, 4)} | ${log.reason}\n👮 ${log.adminId} | ${log.createdAt}`).join("\n\n")}` : "🧾 لا توجد عمليات رصيد مسجلة.";
        return editMessage(chatId, messageId, text, adminUsersKeyboard);
    }
    if (data === "admin_order_search" && isAdmin(userId)) {
        providerSessions.delete(userId);
        accountAdminSessions.delete(userId);
        adminLookupSessions.set(userId, { kind: "order", step: "query" });
        return editMessage(chatId, messageId, "🔎 أرسل رقم الطلب.", adminOrdersKeyboard);
    }
    if (["admin_orders_pending", "admin_orders_completed", "admin_orders_failed"].includes(data) && isAdmin(userId)) {
        const rows = store.orders.filter(order => data.endsWith("pending") ? ["pending", "processing", "in_progress"].includes(String(order.status).toLowerCase()) : data.endsWith("completed") ? isCompletedOrder(order) : isFailedOrder(order) || isCancelledOrder(order)).slice(-30).reverse();
        const text = rows.length ? `📋 الطلبات\n\n${rows.map(order => `#${order.id} | ${accountCode(order.userId)} | ${order.status} | ${formatNumber(order.cost, 4)}`).join("\n")}` : "لا توجد طلبات في هذه الحالة.";
        const buttons = rows.map(order => [{ text: `📋 الطلب #${order.id}`, callback_data: `admin_order_${order.id}` }]);
        return editMessage(chatId, messageId, text, { inline_keyboard: [...buttons, [{ text: "🔙 إدارة الطلبات", callback_data: "admin_orders" }]] });
    }
    if (data.startsWith("admin_order_") && !data.startsWith("admin_order_refresh_") && !data.startsWith("admin_order_cancel_") && isAdmin(userId)) {
        const order = store.orders.find(item => item.id === Number(data.replace("admin_order_", "")));
        if (!order)
            return editMessage(chatId, messageId, "⚠️ الطلب غير موجود.", adminOrdersKeyboard);
        return editMessage(chatId, messageId, adminOrderText(order), { inline_keyboard: [[{ text: "🔄 تحديث الحالة", callback_data: `admin_order_refresh_${order.id}` }, { text: "🛑 إلغاء لدى المزوّد", callback_data: `admin_order_cancel_${order.id}` }], [{ text: "🔙 إدارة الطلبات", callback_data: "admin_orders" }]] });
    }
    if (data.startsWith("admin_order_refresh_") && isAdmin(userId)) {
        const order = store.orders.find(item => item.id === Number(data.replace("admin_order_refresh_", "")));
        if (!order)
            return editMessage(chatId, messageId, "⚠️ الطلب غير موجود.", adminOrdersKeyboard);
        const adminOrderKeyboard = { inline_keyboard: [[{ text: "🔄 تحديث الحالة", callback_data: `admin_order_refresh_${order.id}` }, { text: "🛑 إلغاء لدى المزوّد", callback_data: `admin_order_cancel_${order.id}` }], [{ text: "🔙 إدارة الطلبات", callback_data: "admin_orders" }]] };
        await editMessage(chatId, messageId, `${adminOrderText(order)}\n\n🔄︙جارٍ جلب آخر حالة من المزوّد في الخلفية...`, adminOrderKeyboard);
        void (async () => {
            try {
            const result = await providerOrderStatus(order);
            order.status = String(result?.status ?? result?.data?.status ?? order.status);
            order.remains = Number(result?.remains ?? result?.remaining ?? order.remains ?? order.quantity);
            await maybeRefundFailedOrder(order);
            save();
            const completed = isCompletedStatus(order.status);
            if (completed) await notifyCompletedOrderOnce(order, store.services.find(item => item.id === order.serviceId));
            const resultKeyboard = completed ? { inline_keyboard: [[{ text: "✅ الطلب مكتمل", callback_data: "order_completed" }], [{ text: "🔙 إدارة الطلبات", callback_data: "admin_orders" }]] } : adminOrderKeyboard;
            await editMessage(chatId, messageId, adminOrderText(order), resultKeyboard);
            }
            catch (error) {
                console.error("Background admin order refresh failed:", error instanceof Error ? error.message : error);
            }
        })();
        return;
    }
    if (data.startsWith("admin_order_cancel_") && isAdmin(userId)) {
        const order = store.orders.find(item => item.id === Number(data.replace("admin_order_cancel_", "")));
        if (!order)
            return editMessage(chatId, messageId, "⚠️ الطلب غير موجود.", { inline_keyboard: [] });
        try {
            await cancelProviderOrder(order);
            order.status = "canceled";
            await maybeRefundFailedOrder(order);
            save();
            return editMessage(chatId, messageId, `✅ تم طلب إلغاء الطلب #${order.id} من المزوّد.\n\n${adminOrderText(order)}`, { inline_keyboard: [] });
        }
        catch (error) {
            return editMessage(chatId, messageId, `❌ تعذر إلغاء الطلب لدى المزوّد:\n${error instanceof Error ? error.message : "خطأ غير معروف"}`, { inline_keyboard: [] });
        }
    }
    if (data === "broadcast_start" && isAdmin(userId)) {
        waitingForBroadcast.add(userId);
        return editMessage(chatId, messageId, "📢 أرسل نص الإشعار العام الذي تريد إرساله لجميع المستخدمين.", { inline_keyboard: [[{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] });
    }
    if (data === "maintenance_on" && isAdmin(userId)) {
        store.maintenanceMode = false;
        save();
        await sendNotice(chatId, "🔛 تم تشغيل البوت وأصبح متاحًا للمستخدمين.");
        return sendAdminMenu(chatId);
    }
    if (data === "maintenance_off" && isAdmin(userId)) {
        store.maintenanceMode = true;
        save();
        await sendNotice(chatId, "🛠 تم إيقاف البوت مؤقتًا ووضعه تحت الصيانة للمستخدمين.");
        return sendAdminMenu(chatId);
    }
    if (data === "maintenance_toggle" && isAdmin(userId)) {
        store.maintenanceMode = !store.maintenanceMode;
        save();
        await sendNotice(chatId, store.maintenanceMode ? "🛠 تم إيقاف البوت مؤقتًا ووضعه تحت الصيانة للمستخدمين." : "🔛 تم تشغيل البوت مجددًا وأصبح متاحًا للمستخدمين.");
        return sendAdminMenu(chatId);
    }
    if (data === "orders_channel_message_start") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 الإرسال إلى قناة الطلبيات متاح لمالك البوت فقط.", adminKeyboard);
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "⚠️ أرسل الرسالة من المحادثة الخاصة مع البوت.", adminKeyboard);
        if (!ordersChannelId) return editMessage(chatId, messageId, "⚠️ قناة الطلبيات غير مفعّلة أو غير مضبوطة. اضبطها أولًا.", ordersChannelSettingsKeyboard());
        ordersChannelInputSessions.delete(userId);
        ordersChannelMessageSessions.add(userId);
        return editMessage(chatId, messageId, `✉️ أرسل النص الذي تريد نشره في قناة الطلبيات <code>${escapeHtml(ordersChannelTarget)}</code>.\n\nسيُرسل إلى هذه القناة فقط، ولن يُرسل لقناة الإشعارات أو للمستخدمين. أرسل /cancel للإلغاء.`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "orders_channel_message_cancel" }]] });
    }
    if (data === "orders_channel_message_cancel") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 هذا الخيار متاح لمالك البوت فقط.", adminKeyboard);
        ordersChannelMessageSessions.delete(userId);
        return editMessage(chatId, messageId, "✅ تم إلغاء إرسال الرسالة.", ordersChannelSettingsKeyboard());
    }
    if (data === "activation_channel_admin" && isOwner(userId)) return editMessage(chatId, messageId, `🧠 قناة التفعيلات\n\nالقناة الحالية: ${escapeHtml(activationChannelTarget || "غير محددة")}\nالحالة: ${activationChannelId ? "مفعّلة" : "متوقفة / تُستخدم قناة الطلبات"}`, { inline_keyboard: [[{ text: "➕ إضافة أو تغيير قناة التفعيلات", callback_data: "activation_channel_set" }], [{ text: "🗑 حذف قناة التفعيلات", callback_data: "activation_channel_delete" }], [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] });
    if (data === "activation_channel_set" && isOwner(userId)) { if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "افتح المحادثة الخاصة مع البوت لضبط القناة.", adminKeyboard); activationChannelInputSessions.add(userId); return editMessage(chatId, messageId, "أرسل اسم قناة التفعيلات @username أو آيدي المحادثة الرقمي أو رابط t.me. أضف البوت مشرفًا مع صلاحية النشر. أرسل /cancel للإلغاء.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "activation_channel_cancel" }]] }); }
    if (data === "activation_channel_cancel" && isOwner(userId)) { activationChannelInputSessions.delete(userId); return editMessage(chatId, messageId, "تم إلغاء تعديل قناة التفعيلات.", adminKeyboard); }
    if (data === "activation_channel_delete" && isOwner(userId)) { delete accessConfig.activationChannel; writeFileSync(accessConfigPath, `${JSON.stringify(accessConfig, null, 2)}\n`, "utf8"); activationChannelTarget = ""; activationChannelId = ""; return editMessage(chatId, messageId, "تم حذف قناة التفعيلات. ستُرسل إشعارات التفعيل إلى قناة الطلبات.", { inline_keyboard: [[{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] }); }
    if (data === "orders_channel_admin") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد قناة الطلبات متاح لمالك البوت فقط.", adminKeyboard);
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "⚠️ أدر قناة الطلبات من المحادثة الخاصة مع البوت.", adminKeyboard);
        ordersChannelInputSessions.delete(userId);
        return editMessage(chatId, messageId, ordersChannelSettingsText(), ordersChannelSettingsKeyboard());
    }
    if (data === "orders_channel_set") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد قناة الطلبات متاح لمالك البوت فقط.", ordersChannelSettingsKeyboard());
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "⚠️ أرسل معرّف القناة في المحادثة الخاصة مع البوت.", ordersChannelSettingsKeyboard());
        ordersChannelInputSessions.add(userId);
        return editMessage(chatId, messageId, "📨 أرسل @username أو معرّف القناة مثل <code>-1001234567890</code> أو رابطها.\n\nتأكد أن البوت مضاف للقناة ومسموح له بالنشر. أرسل /cancel للإلغاء.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "orders_channel_cancel" }]] });
    }
    if (data === "orders_channel_cancel") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 هذا الإعداد متاح لمالك البوت فقط.", adminKeyboard);
        ordersChannelInputSessions.delete(userId);
        return editMessage(chatId, messageId, "✅ تم إلغاء تعديل قناة الطلبات.", ordersChannelSettingsKeyboard());
    }
    if (data === "orders_channel_toggle") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد قناة الطلبات متاح لمالك البوت فقط.", adminKeyboard);
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "⚠️ أدر قناة الطلبات من المحادثة الخاصة مع البوت.", adminKeyboard);
        const normalizedTarget = normalizeTelegramChatTarget(ordersChannelTarget);
        if (ordersChannelEnabled) {
            try { saveOrdersChannelSettings(normalizedTarget || ordersChannelTarget, false); }
            catch { return editMessage(chatId, messageId, "❌ تعذر حفظ إعداد إيقاف قناة الطلبات. تحقق من صلاحية الكتابة.", ordersChannelSettingsKeyboard()); }
            return editMessage(chatId, messageId, "⏸️ تم إيقاف إشعارات الشراء المختصر إلى قناة الطلبات.", ordersChannelSettingsKeyboard());
        }
        if (!normalizedTarget) return editMessage(chatId, messageId, "⚠️ معرّف القناة غير صالح. أضف القناة من الخيار المخصص أولاً.", ordersChannelSettingsKeyboard());
        try { saveOrdersChannelSettings(normalizedTarget, true); }
        catch { return editMessage(chatId, messageId, "❌ تعذر حفظ إعداد تشغيل قناة الطلبات. تحقق من صلاحية الكتابة.", ordersChannelSettingsKeyboard()); }
        return editMessage(chatId, messageId, "✅ تم تشغيل إشعارات الشراء المختصر إلى قناة الطلبات.", ordersChannelSettingsKeyboard());
    }
    if (data === "admin_panel" && isAdmin(userId)) {
        mandatorySubscriptionSessions.delete(userId);
        return editMessage(chatId, messageId, `🛠 لوحة التحكم المخفية\n\nمكافأة الدعوة الحالية: $${formatNumber(store.rewardUsd, 2)}\nعدد الخدمات: ${store.services.length}`, adminKeyboard);
    }
    if (data === "contest_admin" && isAdmin(userId))
        return editMessage(chatId, messageId, contestAdminText(), contestAdminKeyboard());
    if (data === "contest_admin_channel" && isAdmin(userId)) {
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "⚠️ أرسل إعداد قناة المسابقة في المحادثة الخاصة مع البوت.", contestAdminKeyboard());
        contestAdminSessions.set(userId, { step: "channel" });
        return editMessage(chatId, messageId, "📢 أرسل قناة المسابقة العامة بصيغة @channel أو https://t.me/channel.\n\nللقناة الخاصة أرسل: <code>-1001234567890 | https://t.me/+inviteLink</code>\n\nيجب أن يكون البوت مشرفًا في القناة مع صلاحية نشر الرسائل. أرسل /cancel للإلغاء.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "contest_admin_cancel" }]] });
    }
    if (data === "contest_admin_title" && isAdmin(userId)) {
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "⚠️ غيّر اسم المسابقة في المحادثة الخاصة مع البوت.", contestAdminKeyboard());
        contestAdminSessions.set(userId, { step: "title" });
        return editMessage(chatId, messageId, "✏️ أرسل اسم المسابقة الجديد (3 إلى 60 حرفًا). أرسل /cancel للإلغاء.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "contest_admin_cancel" }]] });
    }
    if (data === "contest_admin_prize" && isAdmin(userId)) {
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "⚠️ حدّد الجائزة في المحادثة الخاصة مع البوت.", contestAdminKeyboard());
        contestAdminSessions.set(userId, { step: "prize" });
        return editMessage(chatId, messageId, "🎁 أرسل وصف الجائزة الذي سيظهر في منشور كل مشارك (حتى 300 حرف). لإزالة الجائزة أرسل: بدون. أرسل /cancel للإلغاء.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "contest_admin_cancel" }]] });
    }
    if (data === "contest_admin_cancel" && isAdmin(userId)) {
        contestAdminSessions.delete(userId);
        return editMessage(chatId, messageId, "✅ تم إلغاء تعديل المسابقة.", contestAdminKeyboard());
    }
    if (data === "contest_admin_toggle" && isAdmin(userId)) {
        if (store.contest.active) {
            store.contest.active = false;
            store.contest.stoppedAt = new Date().toISOString();
            save();
            return editMessage(chatId, messageId, "⏸ تم إيقاف المسابقة. توقفت المشاركات والتصويت، وبقيت النتائج محفوظة للعرض.", contestAdminKeyboard());
        }
        if (!store.contest.channelId) return editMessage(chatId, messageId, "⚠️ أضف قناة المسابقة أولًا.", contestAdminKeyboard());
        const permission = await contestBotChannelPermission();
        if (!permission.ok) return editMessage(chatId, messageId, `❌ ${escapeHtml(permission.error)}`, contestAdminKeyboard());
        store.contest.channelNumericId = permission.channelNumericId;
        store.contest.active = true;
        store.contest.startedAt = new Date().toISOString();
        save();
        return editMessage(chatId, messageId, "✅ تم تشغيل المسابقة. يستطيع المستخدمون الاشتراك وإرسال أسمائهم، وأصبح التصويت مفتوحًا.", contestAdminKeyboard());
    }
    if (data === "contest_admin_new_confirm" && isAdmin(userId))
        return editMessage(chatId, messageId, "⚠️ بدء مسابقة جديدة سيوقف الحالية ويحذف المشاركين والأصوات من قائمة النتائج. لا يمكن استعادة النتائج من داخل البوت. هل تريد المتابعة؟", { inline_keyboard: [[{ text: "🆕 تأكيد بدء مسابقة جديدة", callback_data: "contest_admin_new_do" }], [{ text: "❌ إلغاء", callback_data: "contest_admin" }]] });
    if (data === "contest_admin_new_do" && isAdmin(userId)) {
        store.contest.active = false;
        store.contest.participants = [];
        store.contest.voters = {};
        store.contest.voteDetails = {};
        store.contest.rejectedVoters = {};
        store.contest.removedParticipants = [];
        store.contest.nextParticipantId = 1;
        store.contest.channelNumericId = null;
        store.contest.startedAt = "";
        store.contest.stoppedAt = "";
        save();
        return editMessage(chatId, messageId, "✅ تم إنشاء مسابقة جديدة وتصفير المشاركين والأصوات. اضبط القناة إن لزم، ثم شغّل المسابقة.", contestAdminKeyboard());
    }
    if (data === "contest_admin_delete_start" && isAdmin(userId)) {
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "⚠️ ابحث عن المتسابق في المحادثة الخاصة مع البوت.", contestAdminKeyboard());
        contestAdminSessions.set(userId, { step: "delete_name" });
        return editMessage(chatId, messageId, "🗑 أرسل اسم المتسابق كاملًا أو جزءًا مميزًا منه. سأعرض النتائج لتختار الاسم الصحيح، ثم أطلب تأكيد الحذف.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "contest_admin_cancel" }]] });
    }
    if (data.startsWith("contest_admin_delete_select_") && isAdmin(userId)) {
        const participantId = Number(data.slice("contest_admin_delete_select_".length));
        const session = contestAdminSessions.get(userId);
        const participant = store.contest.participants.find(item => Number(item.id) === participantId);
        if (session?.step !== "delete_pick" || !session.matchingIds?.includes(participantId) || !participant)
            return editMessage(chatId, messageId, "⚠️ انتهت نتائج البحث. ابدأ البحث عن الاسم مرة أخرى.", contestAdminKeyboard());
        contestAdminSessions.set(userId, { step: "delete_confirm", participantId: participant.id, participantUserId: participant.userId, createdAt: participant.createdAt });
        return editMessage(chatId, messageId, `⚠️ تأكيد حذف المتسابق؟\n\n👤 الاسم: ${escapeHtml(participant.name)}\n🆔 رقم المشاركة: #${participant.id}\n👍 الأصوات: ${Number(participant.votes) || 0}\n\nسيُحذف من القائمة والمنشور، وتبقى أصواته غير محتسبة. أصحاب الأصوات السابقة لن يستطيعوا إعادة التصويت.`, { inline_keyboard: [[{ text: "🗑 تأكيد الحذف", callback_data: "contest_admin_delete_do" }], [{ text: "❌ إلغاء", callback_data: "contest_admin_cancel" }]] });
    }
    if (data === "contest_admin_delete_do" && isAdmin(userId)) {
        const session = contestAdminSessions.get(userId);
        const index = store.contest.participants.findIndex(item => Number(item.id) === Number(session?.participantId) && Number(item.userId) === Number(session?.participantUserId) && item.createdAt === session?.createdAt);
        if (session?.step !== "delete_confirm" || index < 0) {
            contestAdminSessions.delete(userId);
            return editMessage(chatId, messageId, "⚠️ انتهت صلاحية تأكيد الحذف؛ لم يُحذف أي متسابق. ابحث عن الاسم مجددًا.", contestAdminKeyboard());
        }
        const [participant] = store.contest.participants.splice(index, 1);
        const removedRecord = { id: participant.id, userId: participant.userId, name: participant.name, votes: Number(participant.votes) || 0, deletedAt: new Date().toISOString() };
        store.contest.removedParticipants.push(removedRecord);
        try { save(); }
        catch (error) {
            store.contest.participants.splice(index, 0, participant);
            store.contest.removedParticipants.pop();
            console.error("Contest participant deletion could not be saved:", error instanceof Error ? error.message : "storage error");
            return editMessage(chatId, messageId, "❌ تعذر حفظ الحذف؛ بقي المتسابق في القائمة.", contestAdminKeyboard());
        }
        contestAdminSessions.delete(userId);
        let postDeleted = !participant.messageId;
        if (participant.messageId && store.contest.channelId) {
            try {
                const result = await call("deleteMessage", { chat_id: store.contest.channelId, message_id: Number(participant.messageId) });
                postDeleted = Boolean(result.ok);
                if (!postDeleted) await call("editMessageReplyMarkup", { chat_id: store.contest.channelId, message_id: Number(participant.messageId), reply_markup: { inline_keyboard: [] } });
            } catch { postDeleted = false; }
        }
        return editMessage(chatId, messageId, `✅ تم حذف المتسابق «${escapeHtml(participant.name)}» وإزالة ${removedRecord.votes} صوتًا من الترتيب.${postDeleted ? " حُذف منشوره من القناة." : " تعذر حذف منشوره من القناة؛ رفض البوت أصواته الجديدة رغم بقاء المنشور."}`, contestAdminKeyboard());
    }
    if (data === "contest_admin_votes" && isAdmin(userId)) {
        const view = contestVoteReviewIndex();
        return editMessage(chatId, messageId, view.text, view.keyboard);
    }
    const contestReviewMatch = data.match(/^contest_admin_review_(\d+)_(\d+)$/);
    if (contestReviewMatch && isAdmin(userId)) {
        const view = contestVoteReviewView(Number(contestReviewMatch[1]), Number(contestReviewMatch[2]));
        return editMessage(chatId, messageId, view.text, view.keyboard);
    }
    const removeVoteMatch = data.match(/^contest_admin_vote_remove_(\d+)$/);
    if (removeVoteMatch && isAdmin(userId)) {
        const voterId = removeVoteMatch[1];
        const participantId = store.contest.voters?.[voterId];
        const participant = store.contest.participants.find(item => Number(item.id) === Number(participantId));
        if (!Object.hasOwn(store.contest.voters ?? {}, voterId) || !participant) return editMessage(chatId, messageId, "⚠️ لم يعد هذا التصويت موجودًا في المسابقة.", contestAdminKeyboard());
        const details = store.contest.voteDetails?.[voterId] ?? {};
        const label = [details.firstName, details.username ? `@${details.username}` : `ID ${voterId}`].filter(Boolean).join(" / ");
        contestAdminSessions.set(userId, { step: "vote_confirm", voterId, participantId: participant.id });
        return editMessage(chatId, messageId, `⚠️ هل تريد رفض هذا التصويت؟\n\n👤 المصوّت: ${escapeHtml(label)}\n🏆 المتسابق: ${escapeHtml(participant.name)}\n\nسيُخصم الصوت ويُمنع حساب المصوّت من التصويت مرة أخرى في هذه المسابقة.`, { inline_keyboard: [[{ text: "🚫 تأكيد رفض الصوت", callback_data: "contest_admin_vote_do" }], [{ text: "❌ إلغاء", callback_data: `contest_admin_review_${participant.id}_0` }]] });
    }
    if (data === "contest_admin_vote_do" && isAdmin(userId)) {
        const session = contestAdminSessions.get(userId);
        const voterId = String(session?.voterId ?? "");
        const participantId = store.contest.voters?.[voterId];
        const participant = store.contest.participants.find(item => Number(item.id) === Number(participantId));
        if (session?.step !== "vote_confirm" || !participant || Number(participant.id) !== Number(session.participantId)) {
            contestAdminSessions.delete(userId);
            return editMessage(chatId, messageId, "⚠️ انتهت صلاحية مراجعة هذا الصوت؛ لم يُحذف أي تصويت.", contestAdminKeyboard());
        }
        participant.votes = Math.max(0, Math.floor(Number(participant.votes) || 0) - 1);
        delete store.contest.voters[voterId];
        delete store.contest.voteDetails[voterId];
        store.contest.rejectedVoters[voterId] = { reason: "admin_rejected", participantId: Number(participant.id), rejectedAt: new Date().toISOString() };
        save();
        contestAdminSessions.delete(userId);
        return editMessage(chatId, messageId, `✅ رُفض صوت الحساب ${escapeHtml(voterId)} وحُذف من نتيجة «${escapeHtml(participant.name)}». لن يستطيع هذا الحساب التصويت مجددًا.`, contestVoteReviewView(participant.id, 0).keyboard);
    }
    if (data === "south_payment_admin" && isOwner(userId)) {
        return editMessage(chatId, messageId, "💳 إدارة حسابات دفع الجنوب\n\nأضف حسابًا جديدًا أو احذف حسابًا من القائمة. إذا لم توجد حسابات، لن تظهر طريقة الدفع للمستخدمين.", southPaymentAdminKeyboard(userId));
    }
    if (data === "south_payment_add" && isOwner(userId)) {
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ افتح المحادثة الخاصة مع البوت لإضافة الحساب.", southPaymentAdminKeyboard(userId));
        southPaymentAdminSessions.set(userId, true);
        return editMessage(chatId, messageId, "➕ أرسل اسم البنك أو الصراف ورقم الحساب بهذا الشكل:\n\nاسم البنك | 123456789", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "south_payment_cancel" }]] });
    }
    const southRemoveMatch = data.match(/^south_payment_remove_(\d+)$/);
    if (southRemoveMatch && isOwner(userId)) {
        const index = Number(southRemoveMatch[1]);
        const accounts = [...(store.southPaymentMethod?.accounts ?? [])];
        if (!accounts[index]) return editMessage(chatId, messageId, "⚠️ الحساب لم يعد موجودًا. حدّث القائمة وحاول مرة أخرى.", southPaymentAdminKeyboard(userId));
        accounts.splice(index, 1);
        store.southPaymentMethod = accounts.length ? { ...store.southPaymentMethod, accounts } : null;
        southPaymentMethod = normalizeSouthPaymentMethod(store.southPaymentMethod);
        save();
        return editMessage(chatId, messageId, accounts.length ? "✅ تم حذف الحساب." : "✅ تم حذف آخر حساب وإخفاء طريقة دفع الجنوب عن المستخدمين.", southPaymentAdminKeyboard(userId));
    }
    if (data === "south_payment_cancel" && isOwner(userId)) {
        southPaymentAdminSessions.delete(userId);
        return editMessage(chatId, messageId, "✅ تم إلغاء إضافة الحساب.", southPaymentAdminKeyboard(userId));
    }
    if (data === "payment_accounts_admin" && isAdmin(userId)) {
        const note = isOwner(userId) ? "\n\n🔐 غيّر Binance Pay ID أو عناوين المحافظ من الزر المخصص. مفاتيح Binance API تُستخدم للتحقق التلقائي فقط." : "\n\n⚠️ لا ترسل مفاتيح سرية في هذه القائمة.";
        return editMessage(chatId, messageId, `💳 إدارة حسابات الدفع\n\nاختر الحساب الذي تريد تغييره.${note}`, paymentAccountsAdminKeyboard(userId));
    }
    if (data === "payment_destinations_admin" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 تعديل عناوين Binance متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        return editMessage(chatId, messageId, "✏️ تعديل Binance Pay ID وعناوين المحافظ\n\nاختر العنصر الذي تريد تغييره. هذه العناوين ستُعرض معًا تحت زر Binance للمستخدمين.", paymentDestinationsAdminKeyboard());
    }
    const destinationEdit = data.match(/^payment_destination_edit_(binancePayId|trc20Address|bep20Address)$/);
    if (destinationEdit) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 تعديل عناوين Binance متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ افتح المحادثة الخاصة مع البوت لتغيير العنوان.", paymentDestinationsAdminKeyboard());
        const field = destinationEdit[1];
        paymentAccountEditSessions.set(userId, { type: "payment_destination", field });
        const prompt = field === "binancePayId" ? "أرسل Binance Pay ID الجديد (من 6 إلى 20 رقمًا)." : field === "trc20Address" ? "أرسل عنوان الاستقبال الجديد لشبكة TRC20 (يبدأ بحرف T)." : "أرسل عنوان الاستقبال الجديد لشبكة BEP20 (0x ثم 40 رمزًا سداسيًا).";
        return editMessage(chatId, messageId, `✏️ ${prompt}\n\nسيُطبّق التغيير على طلبات الشحن الجديدة فقط.`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_destination_cancel" }]] });
    }
    if (data === "payment_destination_cancel") {
        paymentAccountEditSessions.delete(userId);
        return editMessage(chatId, messageId, "✅ تم إلغاء تعديل العنوان.", paymentDestinationsAdminKeyboard());
    }
    if (data === "payment_account_tron" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد TRON متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        return editMessage(chatId, messageId, `🔷 إعداد شبكة TRON (TRC20)\n\nالحالة: ${tronNetworkSettingsSource()}\n\nمفتاح TronGrid اختياري؛ يمكن التحقق عبر النقطة العامة دونه. ويمكن ضبط رابط RPC متوافق مع واجهات TRON. كل إعداد لهذه الشبكة منفصل ومشفّر، ولا يظهر المفتاح أو الرابط في الشاشة أو السجلات.`, tronNetworkAdminKeyboard());
    }
    if (data === "payment_account_bsc" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد BEP20 متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        return editMessage(chatId, messageId, `🟨 إعداد شبكة BNB Smart Chain (BEP20)\n\nالحالة: ${bscNetworkSettingsSource()}\n\nلا يحتاج BEP20 عادةً مفتاح API مستقلًا؛ أضف رابط RPC مخصصًا فقط إذا أردت مزوّدًا آخر. قد يحتوي الرابط على مفتاح وصول، لذلك يُحفظ مشفّرًا ولا يظهر في الشاشة أو السجلات. يجب أن يكون الرابط HTTPS وعلى شبكة BNB Smart Chain.`, bscNetworkAdminKeyboard());
    }
    if (data === "payment_account_tron_set_key" || data === "payment_account_tron_set_rpc" || data === "payment_account_bsc_set_rpc") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد مفاتيح الشبكات متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ افتح المحادثة الخاصة مع البوت لإضافة الإعداد؛ لا ترسل مفتاحًا أو رابطًا سريًا في مجموعة.", paymentAccountsAdminKeyboard(userId));
        const network = data.includes("_tron_") ? "tron" : "bsc";
        const field = data.endsWith("set_key") ? "apiKey" : "rpcUrl";
        networkCredentialSessions.set(userId, { network, field });
        const prompt = field === "apiKey"
            ? "🔑 أرسل مفتاح TronGrid الآن برسالة نصية منفردة. سيحاول البوت حذف الرسالة تلقائيًا، ثم يخزن المفتاح مشفّرًا. المفتاح اختياري؛ الاتصال العام يبقى متاحًا دون مفتاح."
            : `🌐 أرسل رابط RPC عبر HTTPS لشبكة ${network === "tron" ? "TRON" : "BNB Smart Chain"}. سيحاول البوت حذف الرسالة تلقائيًا ويخزن الرابط مشفّرًا؛ إذا كان الرابط يتضمن مفتاح مزود فسيظل مخفيًا.`;
        const cancelData = network === "tron" ? "payment_account_tron_cancel" : "payment_account_bsc_cancel";
        return editMessage(chatId, messageId, `${prompt}\n\nيمكنك الإلغاء بزر الإلغاء أو بالأمر /cancel.`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: cancelData }]] });
    }
    if (data === "payment_account_tron_test" || data === "payment_account_bsc_test") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 اختبار الشبكات متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ نفّذ الاختبار من المحادثة الخاصة مع البوت فقط.", paymentAccountsAdminKeyboard(userId));
        const isTron = data === "payment_account_tron_test";
        const keyboard = isTron ? tronNetworkAdminKeyboard() : bscNetworkAdminKeyboard();
        await editMessage(chatId, messageId, `⏳ جارٍ اختبار اتصال ${isTron ? "TRON" : "BNB Smart Chain"} للقراءة فقط…`, { inline_keyboard: [] });
        const result = isTron
            ? await testTronRpcConnection({ rpcUrl: activeTronRpcUrl(), apiKey: activeTronApiKey() })
            : await testBscRpcConnection({ rpcUrl: activeBscRpcUrl() });
        const labels = {
            connected: `✅ اتصال ${isTron ? "TRON" : "BNB Smart Chain"} ناجح؛ ${isTron ? "تمت قراءة كتلة مؤكدة" : "تأكد البوت من Chain ID لشبكة BNB Smart Chain"}. لم يُرسل أي تحويل ولم يُضف رصيد.`,
            wrong_chain: "❌ رابط RPC متصل لكنه لا يشير إلى شبكة BNB Smart Chain (Chain ID 56). لم يُرسل أي تحويل.",
            invalid_configuration: "⚠️ إعداد عنوان RPC غير صالح؛ استخدم رابط HTTPS صالحًا.",
            unauthorized: "❌ رفض مزود RPC مفتاح الوصول (401). راجع مفتاح المزود.",
            forbidden: "❌ رفض مزود RPC الوصول (403). راجع الصلاحيات أو قيود عنوان IP.",
            rate_limited: "⏳ تجاوز مزود RPC حد الطلبات (429). انتظر قليلًا أو استخدم مفتاح المزود.",
            service_unavailable: "⚠️ مزود RPC غير متاح حاليًا؛ أعد الاختبار لاحقًا.",
            timeout: "⌛ انتهت مهلة اتصال RPC؛ تحقق من الاستضافة أو جرّب مزودًا آخر.",
            network_error: "⚠️ تعذر الوصول إلى نقطة RPC من الاستضافة.",
            invalid_response: "⚠️ رد مزود TRON غير مكتمل أو غير متوقع.",
        };
        const resultText = result.status === "request_rejected" ? `❌ رفض مزود RPC الطلب (HTTP ${result.httpStatus}). راجع الرابط والصلاحية.` : (labels[result.status] ?? "⚠️ تعذر اختبار نقطة RPC.");
        return editMessage(chatId, messageId, `🔎 نتيجة اختبار ${isTron ? "TRON (TRC20)" : "BEP20"}\n\n${resultText}`, keyboard);
    }
    if (data === "payment_account_tron_cancel" || data === "payment_account_bsc_cancel") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 هذا الإعداد متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        networkCredentialSessions.delete(userId);
        const isTron = data === "payment_account_tron_cancel";
        return editMessage(chatId, messageId, "✅ تم إلغاء إدخال إعداد الشبكة وحذف الجلسة المؤقتة.", isTron ? tronNetworkAdminKeyboard() : bscNetworkAdminKeyboard());
    }
    if (data === "payment_account_tron_delete" || data === "payment_account_bsc_delete") {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 حذف إعداد الشبكة متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        const isTron = data === "payment_account_tron_delete";
        if (isTron) delete store.tronNetworkSettingsEncrypted;
        else delete store.bscNetworkSettingsEncrypted;
        save();
        const environmentConfigured = isTron
            ? Boolean(String(process.env.TRONGRID_API_KEY ?? "").trim() || String(process.env.TRON_RPC_URL ?? "").trim())
            : Boolean(String(process.env.BSC_RPC_URL ?? "").trim());
        const fallback = isTron ? "النقطة العامة الافتراضية" : "نقطة BNB Smart Chain العامة الافتراضية";
        return editMessage(chatId, messageId, `🗑 تم حذف إعداد ${isTron ? "TRON" : "BEP20"} المحفوظ من لوحة المالك.${environmentConfigured ? "\n\nتبقى إعدادات الاستضافة مفعّلة إن وُجدت." : `\n\nسيعود البوت إلى ${fallback}.`}`, isTron ? tronNetworkAdminKeyboard() : bscNetworkAdminKeyboard());
    }
    if (data === "gemini_api_admin" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد مفتاح Gemini متاح لمالك البوت فقط.", adminKeyboard);
        return editMessage(chatId, messageId, `🤖 إعداد مساعد Gemini\n\nحالة المفتاح: ${geminiApiKeySource()}\n\nأضف المفتاح هنا برسالة خاصة؛ سيحاول البوت حذف رسالة المفتاح ثم يخزّنه مشفّرًا باستخدام توكن البوت. لن يعرضه مرة أخرى. احتفظ بقاعدة البيانات كما هي، وأعد إدخال المفتاح إذا غيّرت توكن البوت.\n\nرابط HTTPS العام للواجهة الصوتية يُضبط مرة واحدة في الاستضافة عبر PUBLIC_BASE_URL.`, geminiApiAdminKeyboard());
    }
    if (data === "gemini_api_set" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إضافة مفتاح Gemini متاحة لمالك البوت فقط.", adminKeyboard);
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ افتح المحادثة الخاصة مع البوت لإضافة المفتاح؛ لا ترسله في مجموعة.", geminiApiAdminKeyboard());
        geminiCredentialSessions.add(userId);
        return editMessage(chatId, messageId, "🔑 أرسل مفتاح Gemini الآن برسالة نصية منفردة. سيحاول البوت حذف الرسالة فور استلامها ثم يحفظ المفتاح مشفّرًا؛ لا ترسله لأي شخص آخر. أرسل /cancel أو اضغط إلغاء للتراجع.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "gemini_api_cancel" }]] });
    }
    if (data === "gemini_api_cancel" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 هذا الخيار متاح لمالك البوت فقط.", adminKeyboard);
        geminiCredentialSessions.delete(userId);
        return editMessage(chatId, messageId, "✅ تم إلغاء إدخال مفتاح Gemini.", geminiApiAdminKeyboard());
    }
    if (data === "gemini_api_delete" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 حذف مفتاح Gemini متاح لمالك البوت فقط.", adminKeyboard);
        delete store.geminiApiCredentialsEncrypted;
        save();
        const envFallback = Boolean(String(process.env.GEMINI_API_KEY ?? "").trim());
        return editMessage(chatId, messageId, `🗑 تم حذف مفتاح Gemini المحفوظ من لوحة المالك.${envFallback ? "\n\nما زال المفتاح المضبوط من الاستضافة مستخدمًا." : "\n\nأصبح المساعد غير متاح حتى إضافة مفتاح جديد."}`, geminiApiAdminKeyboard());
    }
    if (data === "gemini_api_test" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 اختبار مفتاح Gemini متاح لمالك البوت فقط.", adminKeyboard);
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ اختبر المفتاح في المحادثة الخاصة مع البوت فقط.", geminiApiAdminKeyboard());
        const apiKey = activeGeminiApiKey();
        if (!apiKey) return editMessage(chatId, messageId, "⚠️ لم تتم إضافة مفتاح Gemini بعد.", geminiApiAdminKeyboard());
        await editMessage(chatId, messageId, "⏳ جارٍ اختبار مفتاح Gemini…", { inline_keyboard: [] });
        try {
            const response = await requestFetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent", { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": apiKey }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply only with OK." }] }], generationConfig: { maxOutputTokens: 8 } }) });
            const result = await response.json().catch(() => ({}));
            if (!response.ok || !result.candidates?.length) throw new Error(String(result.error?.message ?? `HTTP ${response.status}`).slice(0, 120));
            return editMessage(chatId, messageId, "✅ مفتاح Gemini يعمل مع واجهة النص. يتطلب الاتصال الصوتي أيضًا تفعيل صلاحية Live API على حساب Google.", geminiApiAdminKeyboard());
        } catch (error) {
            console.warn("Gemini API key test failed:", error instanceof Error ? error.message : "unknown error");
            return editMessage(chatId, messageId, "❌ تعذر اختبار مفتاح Gemini. تأكد من صحة المفتاح وتفعيل Gemini API في مشروع Google.", geminiApiAdminKeyboard());
        }
    }
    if (data === "payment_account_binance" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد مفاتيح Binance متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        const status = binancePayCredentialsSource();
        const encryptedStored = Boolean(store.binancePayCredentialsEncrypted);
        const credentialsReady = Boolean(activeBinancePayCredentials());
        const recipientId = binancePayRecipientId();
        const keyNote = encryptedStored ? "يمكنك استبدال المفاتيح دون عرض الحالية أو حذفها." : "هذه المفاتيح مطلوبة لتفعيل التحقق التلقائي من Binance Pay. استخدم صلاحية قراءة سجل Pay فقط؛ لا تفعّل السحب أو التداول.";
        const readiness = credentialsReady ? "🟡 المفاتيح موجودة؛ اضغط «اختبار اتصال Binance Pay» للتأكد من أن هذا السيرفر يستطيع قراءة سجل Pay." : "🔴 التحقق التلقائي غير جاهز حتى إضافة API Key وAPI Secret واختبارهما.";
        return editMessage(chatId, messageId, `🔐 إعداد Binance Pay API للتحقق التلقائي\n\nحالة حفظ المفاتيح: ${status}\nحالة التشغيل: ${readiness}\nمعرّف Binance Pay الذي يستقبله البوت: <code>${escapeHtml(recipientId || "غير مضبوط")}</code>\n\n${keyNote}\n\nاختبار الاتصال يختبر قراءة Binance فقط، ولا يضيف رصيدًا. تُشفّر المفاتيح قبل حفظها باستخدام توكن البوت، ولا تظهر في الشاشة أو السجلات. إذا تغيّر توكن البوت، أعد إدخال مفاتيح Binance.`, binancePayCredentialsAdminKeyboard());
    }
    if (data === "payment_account_binance_test" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 اختبار Binance متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ نفّذ الاختبار من المحادثة الخاصة مع البوت فقط.", paymentAccountsAdminKeyboard(userId));
        const credentials = activeBinancePayCredentials();
        if (!credentials) return editMessage(chatId, messageId, "⚠️ لم تُضف API Key وAPI Secret بعد؛ لن يعمل التحقق التلقائي من Binance Pay حتى إضافتهما واختبار الاتصال. استخدم صلاحية قراءة سجل Pay فقط.", binancePayCredentialsAdminKeyboard());
        const now = Date.now();
        if (now - lastBinancePayQueryAt < 31_000) return editMessage(chatId, messageId, "⏳ تم استخدام استعلام سجل Binance مؤخرًا. انتظر 31 ثانية ثم أعد الاختبار لتجنب حدّ الطلبات.", binancePayCredentialsAdminKeyboard());
        lastBinancePayQueryAt = now;
        await editMessage(chatId, messageId, "⏳ جارٍ اختبار صلاحية قراءة سجل Binance Pay فقط… لا تُنفّذ هذه العملية أي إيداع أو إضافة رصيد.", { inline_keyboard: [] });
        const result = await testBinancePayCredentials(credentials);
        const messages = {
            connected: "✅ الاتصال ناجح ومفتاح API يستطيع قراءة سجل Binance Pay. لم يُنفّذ أي تحويل ولم يُضف رصيد.",
            invalid_configuration: "⚠️ بيانات الربط غير مكتملة؛ أدخل API Key وAPI Secret من جديد.",
            invalid_signature: "❌ رمز التوقيع -1022: الـ API Secret لا يطابق هذا الـ API Key غالبًا. احذف الربط وأعد إدخال المفتاح والسر المرتبطين ببعضهما.",
            invalid_timestamp: "⌚ رمز الوقت -1021/-1131: ساعة السيرفر غير متزامنة أو نافذة الطلب غير صحيحة. حدّث وقت الاستضافة ثم أعد الاختبار.",
            invalid_api_key: "🔑 رمز المفتاح -2014/-2015: تحقق من صحة الـ API Key، وصلاحية القراءة، وعنوان IP المسموح في إعدادات Binance.",
            restricted_location: "⛔ Binance أعاد HTTP 451، ما يعني أن الوصول إلى هذه الخدمة مقيّد بحسب الموقع/الأهلية. غالبًا يتعلق بعنوان خروج الاستضافة أو أهلية المنطقة، وليس برقم العملية. لا تغيّر المفتاح قبل التحقق؛ راجع Binance بشأن أهلية بلد الحساب ومنطقة الاتصال. إذا كانت الخدمة غير متاحة نظاميًا، استخدم طريقة دفع أخرى متاحة ولا تحاول تجاوز القيود.",
            unauthorized: "❌ Binance رفض مفتاح API (401). تأكد أن المفتاح صحيح وغير ملغى.",
            forbidden: "❌ Binance رفض الصلاحية أو عنوان IP (403). فعّل قراءة سجل Pay فقط، وراجع تقييد IP في Binance.",
            rate_limited: "⏳ Binance رفض الطلب بسبب حدّ الاستخدام (429). انتظر قليلًا ثم أعد الاختبار.",
            service_unavailable: "⚠️ خدمة Binance غير متاحة مؤقتًا. أعد الاختبار لاحقًا.",
            timeout: "⌛ انتهت مهلة الاتصال بـ Binance. تحقق من اتصال الاستضافة ثم أعد الاختبار.",
            network_error: "⚠️ تعذر الوصول إلى Binance من الاستضافة. تحقق من اتصال الإنترنت/الجدار الناري ثم أعد الاختبار.",
            invalid_response: "⚠️ وصل رد غير متوقع من Binance. راجع صلاحيات Pay وإعداد المفتاح، ثم أعد الاختبار.",
        };
        const resultText = result.status === "request_rejected" ? `❌ Binance رفض الطلب (HTTP ${result.httpStatus}${result.binanceCode ? `، رمز ${escapeHtml(result.binanceCode)}` : ""}). ${result.binanceMessage ? `${escapeHtml(result.binanceMessage)}. ` : ""}راجع صلاحية قراءة سجل Pay وتقييد IP ووقت النظام.` : (messages[result.status] ?? "⚠️ تعذر اختبار بيانات Binance. لم يُنفذ أي إيداع.");
        return editMessage(chatId, messageId, `🔎 نتيجة اختبار Binance Pay\n\n${resultText}`, binancePayCredentialsAdminKeyboard());
    }
    if (data === "payment_account_binance_balance" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 قراءة رصيد Binance متاحة لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ اقرأ الرصيد من المحادثة الخاصة مع البوت فقط.", binancePayCredentialsAdminKeyboard());
        const credentials = activeBinancePayCredentials();
        if (!credentials) return editMessage(chatId, messageId, "⚠️ مفاتيح Binance غير مهيأة. أضف API Key وAPI Secret بصلاحية قراءة فقط ثم أعد المحاولة.", binancePayCredentialsAdminKeyboard());
        const now = Date.now();
        if (now - lastBinancePayQueryAt < 31_000) return editMessage(chatId, messageId, "⏳ تم استخدام اتصال Binance مؤخرًا. انتظر 31 ثانية ثم أعد المحاولة.", binancePayCredentialsAdminKeyboard());
        lastBinancePayQueryAt = now;
        await editMessage(chatId, messageId, "⏳ جارٍ قراءة رصيد Funding Wallet من Binance…", { inline_keyboard: [] });
        try {
            const balances = await getBinanceFundingBalances(credentials);
            const visible = balances.filter(item => Number(item.free) !== 0 || Number(item.locked) !== 0);
            const lines = visible.length
                ? visible.map(item => `• <b>${escapeHtml(item.asset)}</b>: متاح ${escapeHtml(item.free)} | مقفل ${escapeHtml(item.locked)}`).join("\n")
                : "لا يوجد رصيد ظاهر في Funding Wallet.";
            return editMessage(chatId, messageId, `💰 رصيد Binance Pay / Funding Wallet\n\n${lines}\n\nℹ️ هذا رصيد Binance الخارجي، وليس رصيد المستخدمين داخل البوت.`, binancePayCredentialsAdminKeyboard());
        }
        catch (error) {
            const failure = classifyProviderError(error);
            const detail = failure.status === "access_denied" ? "تحقق من صلاحية قراءة الرصيد أو قيود IP." : failure.status === "restricted_location" ? "الوصول مقيّد حسب منطقة الاستضافة." : failure.status === "rate_limited" ? "انتظر قليلًا بسبب حد الطلبات." : "تعذر قراءة رصيد Binance حاليًا.";
            return editMessage(chatId, messageId, `❌ ${detail}\n\nلم يتم عرض أي مفتاح أو سر.`, binancePayCredentialsAdminKeyboard());
        }
    }
    if (data === "payment_account_binance_status" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 فحص خدمة Binance متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ افحص الخدمة من المحادثة الخاصة مع البوت فقط.", binancePayCredentialsAdminKeyboard());
        await editMessage(chatId, messageId, "⏳ جارٍ فحص حالة خدمة Binance…", { inline_keyboard: [] });
        try {
            const result = await testBinanceServiceStatus();
            const message = result.status === 0
                ? "✅ خدمة Binance تعمل حاليًا ويمكن الوصول إليها من الاستضافة."
                : `⚠️ خدمة Binance ردّت بحالة غير طبيعية (${result.status}).${result.msg ? `\n${escapeHtml(result.msg)}` : ""}`;
            return editMessage(chatId, messageId, `📡 حالة خدمة Binance\n\n${message}\n\nℹ️ هذا الفحص يختبر الخدمة فقط، ولا يفحص API Key ولا يقرأ الرصيد.`, binancePayCredentialsAdminKeyboard());
        }
        catch (error) {
            const failure = classifyProviderError(error);
            const detail = failure.status === "restricted_location" ? "⛔ الوصول مقيّد من منطقة الاستضافة." : failure.status === "timeout" ? "⌛ انتهت مهلة الاتصال." : "❌ لا يمكن الوصول إلى خدمة Binance حاليًا.";
            return editMessage(chatId, messageId, `📡 حالة خدمة Binance\n\n${detail}\n\nلم يتم تغيير أي إعداد أو تنفيذ أي عملية.`, binancePayCredentialsAdminKeyboard());
        }
    }
    if (data === "payment_account_binance_set" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 إعداد مفاتيح Binance متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        if (chatId !== userId) return editMessage(chatId, messageId, "⚠️ افتح المحادثة الخاصة مع البوت ثم أعد محاولة ربط Binance؛ لا تُدخل المفاتيح في مجموعة.", paymentAccountsAdminKeyboard(userId));
        binancePayCredentialSessions.set(userId, { step: "api_key", apiKey: "" });
        return editMessage(chatId, messageId, "🔐 إضافة مفاتيح Binance Pay للتحقق التلقائي\n\nأرسل Binance API Key الآن كنص في هذه المحادثة الخاصة. يحتاج البوت صلاحية قراءة سجل Pay فقط للتحقق من رقم العملية؛ لا تستخدم مفتاحًا يتيح السحب أو التداول. سيحذف البوت رسالة الإدخال تلقائيًا قدر الإمكان، ولن يعرض المفتاح أو يرسله إلى قناة.\n\nيمكنك الإلغاء بزر الإلغاء أو بالأمر /cancel.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_account_binance_cancel" }]] });
    }
    if (data === "payment_account_binance_cancel" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 هذا الإعداد متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        const session = binancePayCredentialSessions.get(userId);
        if (session) session.apiKey = "";
        binancePayCredentialSessions.delete(userId);
        return editMessage(chatId, messageId, "✅ تم إلغاء إدخال مفاتيح Binance وحذف البيانات المؤقتة من الجلسة.", paymentAccountsAdminKeyboard(userId));
    }
    if (data === "payment_account_binance_delete" && isAdmin(userId)) {
        if (!isOwner(userId)) return editMessage(chatId, messageId, "🔒 حذف مفاتيح Binance متاح لمالك البوت فقط.", paymentAccountsAdminKeyboard(userId));
        delete store.binancePayCredentialsEncrypted;
        save();
        return editMessage(chatId, messageId, `🗑 تم حذف المفاتيح المحفوظة من لوحة الإدارة.${String(process.env.BINANCE_API_KEY ?? "").trim() && String(process.env.BINANCE_API_SECRET ?? "").trim() ? "\n\nما زالت مفاتيح الاستضافة مفعّلة إن كانت مضبوطة." : "\n\nأصبح التحقق الآلي غير مفعّل حتى إضافة مفاتيح جديدة."}`, binancePayCredentialsAdminKeyboard());
    }
    if (data.startsWith("payment_account_edit_") && isAdmin(userId)) {
        const key = data.replace("payment_account_edit_", "");
        const valid = Object.hasOwn(kuraimiAccounts, key) || Object.hasOwn(paymentCommonAccounts, key);
        if (!valid) return editMessage(chatId, messageId, "⚠️ الحساب غير معروف.", paymentAccountsAdminKeyboard(userId));
        paymentAccountEditSessions.set(userId, { key });
        return editMessage(chatId, messageId, `✏️ أرسل الرقم الجديد للحساب [${key}] فقط.\n\nالقيمة الحالية: <code>${Object.hasOwn(kuraimiAccounts, key) ? kuraimiAccounts[key] : paymentCommonAccounts[key]}</code>`, { inline_keyboard: [[{ text: "🔙 رجوع", callback_data: "payment_accounts_admin" }]] });
    }
    if (data === "main_menu_sections_admin" && isAdmin(userId))
        return editMessage(chatId, messageId, "🧩 إدارة أزرار القائمة الرئيسية فقط\n\nهذا التحكم يوقف أو يشغّل أزرار القائمة الرئيسية فقط.\nلا يؤثر على الخدمات الفردية أو خدمات المزوّدين أو الأقسام الداخلية.\n\nقسم أدوات البرمجة يبقى مفتوحًا دائمًا، ويعرض «لا توجد خدمات» إلى أن تُضاف الأدوات أو تُزامَن خدمات المزوّد.\n✅ الزر ظاهر ويعمل\n⏳ الزر المتوقف يظهر له إشعار «سيفتح قريبًا».\n\nيتم حفظ التغييرات تلقائيًا في قاعدة البيانات.", mainMenuSectionsAdminKeyboard());
    if (data.startsWith("main_menu_section_toggle_") && isAdmin(userId)) {
        const id = data.replace("main_menu_section_toggle_", "");
        if (!Object.hasOwn(mainMenuDefaults, id)) return editMessage(chatId, messageId, "⚠️ القسم غير معروف.", mainMenuSectionsAdminKeyboard());
        if (id === "main_tools") {
            store.mainMenuSections[id] = true;
            save();
            return editMessage(chatId, messageId, "✅ قسم أدوات البرمجة متاح دائمًا. إذا لم تُضف خدمات بعد، سيفتح القسم ويعرض رسالة تفيد بعدم وجود خدمات.", mainMenuSectionsAdminKeyboard());
        }
        store.mainMenuSections[id] = !mainMenuEnabled(id);
        save();
        return editMessage(chatId, messageId, `✅ تم ${mainMenuEnabled(id) ? "تشغيل" : "إيقاف"} قسم «${buttonLabel(id)}».\n${mainMenuEnabled(id) ? "سيظهر الآن في القائمة الرئيسية." : "سيظهر للمستخدم إشعار مرتب بأنه سيفتح قريبًا."}`, mainMenuSectionsAdminKeyboard());
    }
    if (data === "button_style_admin" && isAdmin(userId)) {
        return editMessage(chatId, messageId, `🎨 ألوان أزرار تيليجرام\n\nاللون العام الحالي: ${buttonStyleLabels[store.buttonStyle || "default"]}\n\nاختر لونًا افتراضيًا لبقية الأزرار. ويمكنك تعيين لون مستقل لأي زر عبر «تعديل أسماء وإيموجيات الأزرار» ثم اختيار الزر و«تغيير لون هذا الزر». الألوان المتاحة يحددها تيليجرام؛ لا يدعم لون HEX مخصص.`, buttonStyleChoiceKeyboard());
    }
    if (data.startsWith("button_style_set_") && isAdmin(userId)) {
        const selectedStyle = data.slice("button_style_set_".length);
        if (!Object.hasOwn(buttonStyleLabels, selectedStyle))
            return editMessage(chatId, messageId, "⚠️ اللون غير معروف.", buttonStyleChoiceKeyboard());
        store.buttonStyle = selectedStyle === "default" ? "" : selectedStyle;
        save();
        return editMessage(chatId, messageId, `✅ تم حفظ لون الأزرار: ${buttonStyleLabels[selectedStyle]}.\n\nسيظهر اللون على الأزرار التي يرسلها البوت أو يحدّثها من الآن فصاعدًا.`, buttonStyleChoiceKeyboard());
    }
    if (data === "sub_button_styles_admin" && isAdmin(userId)) {
        return editMessage(chatId, messageId, "🎨 ألوان الأزرار الفرعية\n\nاختر نوع الزر الذي تريد تغيير لونه. كل نوع يمكن تخصيصه بشكل مستقل؛ واختيار «استخدم اللون العام» يلغي تخصيصه.", subButtonStylesAdminKeyboard());
    }
    if (data.startsWith("sub_button_style_set_") && isAdmin(userId)) {
        const parts = data.slice("sub_button_style_set_".length).split("_");
        const selectedStyle = parts.pop();
        const category = parts.join("_");
        if (!Object.hasOwn(subButtonCategoryLabels, category) || !Object.hasOwn(buttonIndividualStyleLabels, selectedStyle))
            return editMessage(chatId, messageId, "⚠️ نوع الزر أو اللون غير معروف.", subButtonStylesAdminKeyboard());
        if (selectedStyle === "inherit") delete store.subButtonStyles[category];
        else store.subButtonStyles[category] = selectedStyle;
        save();
        const selectedLabel = buttonIndividualStyleLabels[selectedStyle];
        return editMessage(chatId, messageId, `✅ تم حفظ لون «${subButtonCategoryLabels[category]}»: ${selectedLabel}.`, subButtonStyleChoiceKeyboard(category));
    }
    if (data.startsWith("sub_button_style_category_") && isAdmin(userId)) {
        const category = data.slice("sub_button_style_category_".length);
        if (!Object.hasOwn(subButtonCategoryLabels, category))
            return editMessage(chatId, messageId, "⚠️ نوع الزر غير معروف.", subButtonStylesAdminKeyboard());
        const style = store.subButtonStyles[category] ?? "inherit";
        return editMessage(chatId, messageId, `🎨 ${subButtonCategoryLabels[category]}\n\nاللون الحالي: ${buttonIndividualStyleLabels[style] ?? buttonIndividualStyleLabels.inherit}\n\nاختر اللون.`, subButtonStyleChoiceKeyboard(category));
    }
    if (data === "user_button_colors_admin" && isAdmin(userId))
        return editMessage(chatId, messageId, "🎨 ألوان أزرار واجهة المستخدم\n\nاختر القسم، ثم اختر الزر واللون مباشرة من قوائم لوحة الإدارة. لن يظهر زر أو خيار ألوان في واجهة المستخدم.", userButtonColorSectionsKeyboard());
    if (data.startsWith("user_button_color_section_") && isAdmin(userId)) {
        const section = data.slice("user_button_color_section_".length);
        const preview = userButtonColorPreview(section, userId);
        if (!preview)
            return editMessage(chatId, messageId, "⚠️ قسم الألوان غير معروف.", userButtonColorSectionsKeyboard());
        const screen = buttonScreenDefinition(preview.keyboard, preview.text);
        if (!screen)
            return editMessage(chatId, messageId, "⚠️ لا توجد أزرار قابلة للتلوين في هذا القسم.", userButtonColorSectionsKeyboard());
        if (section === "recharge") {
            buttonScreenPickerIndices.set(screen.id, screen.buttons.filter(button => button.identity === "recharge_help" || button.identity === "user_main_menu").map(button => button.index));
        } else {
            buttonScreenPickerIndices.delete(screen.id);
        }
        return editMessage(chatId, messageId, `🎨 ${userButtonColorSectionLabels[section]}\n\nاختر الزر الذي تريد تغيير لونه. تظهر الأزرار بنفس ترتيبها في واجهة المستخدم، ويمكن تغيير لون كل زر منفردًا. هذه القائمة خاصة بلوحة الإدارة.`, buttonScreenColorListKeyboard(screen.id));
    }
    if (data.startsWith("button_screen_open_") && isAdmin(userId)) {
        const screenId = data.slice("button_screen_open_".length);
        if (!/^[a-f0-9]{10}$/.test(screenId) || !buttonScreenCatalog.has(screenId))
            return editMessage(chatId, messageId, "⚠️ انتهت صلاحية قائمة الأزرار. افتح «ألوان أزرار واجهة المستخدم» من لوحة الإدارة مجددًا.", { inline_keyboard: [[{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] });
        return editMessage(chatId, messageId, "🎨 اختر الزر الذي تريد تغيير لونه في هذه القائمة. لون كل زر مستقل عن بقية القوائم.", buttonScreenColorListKeyboard(screenId));
    }
    if (data.startsWith("button_screen_page_") && isAdmin(userId)) {
        const parts = data.slice("button_screen_page_".length).split("_");
        const page = Number(parts.pop());
        const screenId = parts.join("_");
        if (!/^[a-f0-9]{10}$/.test(screenId) || !buttonScreenCatalog.has(screenId))
            return editMessage(chatId, messageId, "⚠️ انتهت صلاحية قائمة الأزرار. افتحها من القسم مرة أخرى.", { inline_keyboard: [[{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] });
        return editMessage(chatId, messageId, "🎨 اختر الزر الذي تريد تغيير لونه في هذه القائمة.", buttonScreenColorListKeyboard(screenId, page));
    }
    if (data.startsWith("button_screen_item_") && isAdmin(userId)) {
        const parts = data.slice("button_screen_item_".length).split("_");
        const index = Number(parts.pop());
        const page = Number(parts.pop());
        const screenId = parts.join("_");
        const button = buttonScreenCatalog.get(screenId)?.buttons[index];
        if (!button || !Number.isInteger(page))
            return editMessage(chatId, messageId, "⚠️ لم أعد أجد هذا الزر. افتح القسم مرة أخرى.", { inline_keyboard: [[{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] });
        const selected = store.buttonScreenColors?.[screenId]?.[index] ?? "inherit";
        return editMessage(chatId, messageId, `🎨 لون هذا الزر فقط\n\n${button.label}\n\nاللون الحالي: ${buttonIndividualStyleLabels[selected] ?? buttonIndividualStyleLabels.inherit}`, buttonScreenStyleKeyboard(screenId, page, index));
    }
    if (data.startsWith("button_screen_set_") && isAdmin(userId)) {
        const parts = data.slice("button_screen_set_".length).split("_");
        const style = parts.pop();
        const index = Number(parts.pop());
        const page = Number(parts.pop());
        const screenId = parts.join("_");
        const button = buttonScreenCatalog.get(screenId)?.buttons[index];
        if (!button || !Number.isInteger(page) || !Object.hasOwn(buttonIndividualStyleLabels, style))
            return editMessage(chatId, messageId, "⚠️ الزر أو اللون غير معروف.", { inline_keyboard: [[{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] });
        if (style === "inherit") {
            if (store.buttonScreenColors[screenId]) {
                delete store.buttonScreenColors[screenId][index];
                if (!Object.keys(store.buttonScreenColors[screenId]).length) delete store.buttonScreenColors[screenId];
            }
        } else {
            store.buttonScreenColors[screenId] ??= {};
            store.buttonScreenColors[screenId][index] = style;
        }
        save();
        return editMessage(chatId, messageId, `✅ تم حفظ لون هذا الزر فقط:\n${button.label}\n\n${buttonIndividualStyleLabels[style]}`, buttonScreenStyleKeyboard(screenId, page, index));
    }
    if (data.startsWith("button_color_set_") && isAdmin(userId)) {
        const parts = data.slice("button_color_set_".length).split("_");
        const selectedStyle = parts.pop();
        const id = parts.join("_");
        if (!Object.hasOwn(buttonDefaults, id) || !Object.hasOwn(buttonIndividualStyleLabels, selectedStyle))
            return editMessage(chatId, messageId, "⚠️ الزر أو اللون غير معروف.", buttonLabelsAdminKeyboard());
        if (selectedStyle === "inherit") delete store.buttonStyles[id];
        else store.buttonStyles[id] = selectedStyle;
        save();
        const effectiveStyle = store.buttonStyles[id] === "default" ? "افتراضي تيليجرام" : buttonStyleLabels[store.buttonStyles[id]] ?? buttonStyleLabels[store.buttonStyle || "default"];
        return editMessage(chatId, messageId, `✅ تم حفظ لون «${buttonLabel(id)}»: ${effectiveStyle}.`, buttonColorChoiceKeyboard(id));
    }
    if (data.startsWith("button_color_") && isAdmin(userId)) {
        const id = data.slice("button_color_".length);
        if (!Object.hasOwn(buttonDefaults, id)) return editMessage(chatId, messageId, "⚠️ الزر غير معروف.", buttonLabelsAdminKeyboard());
        const override = store.buttonStyles[id];
        const effectiveStyle = override === "default" ? "افتراضي تيليجرام" : buttonStyleLabels[override] ?? buttonStyleLabels[store.buttonStyle || "default"];
        return editMessage(chatId, messageId, `🎨 لون الزر «${buttonLabel(id)}»\n\nاللون الحالي: ${effectiveStyle}\n\nاختر لونًا مستقلًا لهذا الزر أو اجعله يتبع اللون العام.`, buttonColorChoiceKeyboard(id));
    }
    if (data === "button_labels_admin" && isAdmin(userId)) {
        buttonEditSessions.delete(userId);
        return editMessage(chatId, messageId, "✏️ تعديل أسماء وإيموجيات أزرار الأقسام\n\nاختر الزر بالمعرّف الثابت الخاص به، وبعدها اختر بنفسك:\n\n✏️ تعديل اسم الزر فقط\n😀 تعديل الإيموجي فقط\n\nيمكنك إرسال إيموجي من حزمة Telegram مباشرة أو إرسال Custom Emoji ID.", buttonLabelsAdminKeyboard());
    }
    if (data.startsWith("button_edit_") && isAdmin(userId)) {
        const id = data.replace("button_edit_", "");
        if (!Object.hasOwn(buttonDefaults, id)) return editMessage(chatId, messageId, "⚠️ معرّف الزر غير موجود.", buttonLabelsAdminKeyboard());
        return editMessage(chatId, messageId, `✏️ اختر نوع التعديل للزر [${id}]\n\nالقيمة الحالية:\n${buttonLabel(id)}`, buttonEditChoiceKeyboard(id));
    }
    if ((data.startsWith("button_name_") || data.startsWith("button_emoji_")) && isAdmin(userId)) {
        const mode = data.startsWith("button_name_") ? "name" : "emoji";
        const id = data.replace(mode === "name" ? "button_name_" : "button_emoji_", "");
        if (!Object.hasOwn(buttonDefaults, id)) return editMessage(chatId, messageId, "⚠️ معرّف الزر غير موجود.", buttonLabelsAdminKeyboard());
        buttonEditSessions.set(userId, { id, mode });
        const prompt = mode === "name" ? "✏️ أرسل اسم الزر الجديد فقط.\n\nسيبقى الإيموجي الحالي كما هو." : "😀 أرسل الإيموجي الجديد فقط، مثل: 🎯\n\nلإظهار الإيموجي المتحرك المخصص، يجب أن يكون مالك البوت مشتركًا في Telegram Premium أو أن يكون البوت مؤهلًا عبر Fragment، وأن يكون تطبيق المستخدم حديثًا. إذا رفض Telegram الأيقونة المخصصة سيرجع البوت تلقائيًا للإيموجي العادي بدل اختفاء الرمز.";
        return editMessage(chatId, messageId, `الزر [${id}]\n\n${prompt}`, { inline_keyboard: [[{ text: "🔙 إلغاء", callback_data: "button_labels_admin" }]] });
    }
    if (data === "button_reset_all" && isAdmin(userId)) {
        store.buttonLabels = {};
        store.buttonIcons = {};
        save();
        return editMessage(chatId, messageId, "✅ تم إرجاع أسماء وإيموجيات أزرار الأقسام إلى الإعدادات الافتراضية.", buttonLabelsAdminKeyboard());
    }
    if (data === "mandatory_channels" && isAdmin(userId))
        return editMessage(chatId, messageId, `📢 إدارة قنوات الاشتراك الإجباري\n\nالحالة: ${forceSubscription ? "مفعّل ✅" : "متوقف ⏸️"}\nعدد القنوات: ${requiredChannels.length}\n\n📝 نص الرسالة:\n${escapeHtml(store.mandatorySubscriptionText)}\n\n🔘 نص زر الانضمام: ${escapeHtml(store.mandatoryJoinButtonText)}`, mandatoryChannelsKeyboard());
    if (data === "mandatory_toggle" && isAdmin(userId)) {
        forceSubscription = !forceSubscription;
        store.mandatorySubscriptionEnabled = forceSubscription;
        save();
        return editMessage(chatId, messageId, `✅ تم ${forceSubscription ? "تفعيل" : "إيقاف"} الاشتراك الإجباري.`, mandatoryChannelsKeyboard());
    }
    if (data === "mandatory_channel_add" && isAdmin(userId)) {
        mandatorySubscriptionSessions.set(userId, { step: "channel" });
        return editMessage(chatId, messageId, "➕ إضافة قناة اشتراك إجباري\n\nأرسل رابط القناة العامة، مثل:\nhttps://t.me/my_channel", providerBackKeyboard);
    }
    if (data === "mandatory_message_set" && isAdmin(userId)) {
        mandatorySubscriptionSessions.set(userId, { step: "message" });
        return editMessage(chatId, messageId, `✏️ أرسل نص الرسالة الجديد.\n\nالنص الحالي:\n${escapeHtml(store.mandatorySubscriptionText)}`, providerBackKeyboard);
    }
    if (data === "mandatory_join_label_set" && isAdmin(userId)) {
        mandatorySubscriptionSessions.set(userId, { step: "join_label" });
        return editMessage(chatId, messageId, `✏️ أرسل نص زر الانضمام الجديد.\n\nالنص الحالي: ${escapeHtml(store.mandatoryJoinButtonText)}`, providerBackKeyboard);
    }
    if (data === "mandatory_verify_label_set" && isAdmin(userId)) {
        mandatorySubscriptionSessions.set(userId, { step: "verify_label" });
        return editMessage(chatId, messageId, `✏️ أرسل نص زر التحقق الجديد.\n\nالنص الحالي: ${escapeHtml(store.mandatoryVerifyButtonText)}`, providerBackKeyboard);
    }
    if (data.startsWith("mandatory_channel_delete_") && isAdmin(userId)) {
        const index = Number(data.replace("mandatory_channel_delete_", ""));
        if (!Number.isInteger(index) || index < 0 || index >= requiredChannels.length)
            return editMessage(chatId, messageId, "⚠️ القناة غير موجودة.", mandatoryChannelsKeyboard());
        const [removed] = requiredChannels.splice(index, 1);
        store.requiredChannels = requiredChannels;
        save();
        return editMessage(chatId, messageId, `✅ تم حذف القناة ${removed} من الاشتراك الإجباري.`, mandatoryChannelsKeyboard());
    }
    if(data==='free_tools_admin'&&isAdmin(userId))return editMessage(chatId,messageId,`🎁 إدارة الأدوات المجانية\n\nعدد الأدوات: ${store.freeTools.length}`,freeToolsAdminKeyboard());
    if(data==='free_tool_admin_add'&&isAdmin(userId)){freeToolAdminSessions.set(userId,{step:'name'});return editMessage(chatId,messageId,'➕ أرسل اسم الأداة المجانية.',backKeyboard);}
    if(data.startsWith('free_tool_admin_info_')&&isAdmin(userId)){const tool=store.freeTools.find(x=>x.id===Number(data.replace('free_tool_admin_info_','')));return tool?editMessage(chatId,messageId,freeToolDetailsText(tool),freeToolsAdminKeyboard()):editMessage(chatId,messageId,'⚠️ الأداة غير موجودة.',freeToolsAdminKeyboard());}
    if(data.startsWith('free_tool_admin_delete_')&&isAdmin(userId)){const id=Number(data.replace('free_tool_admin_delete_',''));store.freeTools=store.freeTools.filter(x=>x.id!==id);save();return editMessage(chatId,messageId,'✅ تم حذف الأداة.',freeToolsAdminKeyboard());}
    if (data === "tools_admin" && isAdmin(userId))
        return editMessage(chatId, messageId, `🛠️ إدارة أدوات البرمجة\n\nعدد الأدوات: ${store.tools.length}\n\nتُضاف الأدوات يدويًا بالاسم والسعر والوصف، ولا ترتبط بأي مزوّد.`, toolsAdminKeyboard());
    if (data === "tool_admin_add" && isAdmin(userId)) {
        toolAdminSessions.set(userId, { step: "name" });
        return editMessage(chatId, messageId, "➕ إضافة أداة برمجية\n\nأرسل اسم الأداة فقط، مثل:\n\nFixWhatsApp", backKeyboard);
    }
    if (data.startsWith("tool_admin_info_") && isAdmin(userId)) {
        const tool = store.tools.find(item => item.id === Number(data.replace("tool_admin_info_", "")));
        if (!tool) return editMessage(chatId, messageId, "⚠️ الأداة غير موجودة.", toolsAdminKeyboard());
        return editMessage(chatId, messageId, `🛠️ ${escapeHtml(tool.name)}\n\n📝 الوصف: ${escapeHtml(tool.description)}\n💰 السعر: $${formatServicePrice(tool.price / SOUTH_YER_PER_USD)}\n📌 الحالة: ${tool.active === false ? "متوقفة" : tool.fileId ? "ملف يُرسل بعد الشراء" : "متوفر عند الطلب"}`, toolsAdminKeyboard());
    }
    if (data.startsWith("tool_admin_delete_") && isAdmin(userId)) {
        const id = Number(data.replace("tool_admin_delete_", ""));
        const before = store.tools.length;
        store.tools = store.tools.filter(item => item.id !== id);
        save();
        return editMessage(chatId, messageId, before === store.tools.length ? "⚠️ الأداة غير موجودة." : "✅ تم حذف الأداة.", toolsAdminKeyboard());
    }
    if (data === "sadad_setup" && isAdmin(userId)) {
        const provider = store.providers.find(item => item.type === "zawadrasidak" || item.name === "كابينة سداد");
        return editMessage(chatId, messageId, `🏦︙واجهة API كابينة سداد\n\nالحالة: ${provider?.active ? "مفعّلة" : "غير مضافة"}\nالرابط: ${provider?.url ?? "غير مضاف"}\nIP: ${provider?.ip ?? "غير مضاف"}\nالنوع: ${provider?.type ?? "غير مضاف"}\nآخر خطأ: ${provider?.lastError ?? "لا يوجد"}`, { inline_keyboard: [[{ text: "✏️ إدخال أو تعديل البيانات", callback_data: "sadad_edit" }], ...(provider ? [[{ text: "🧪 اختبار الاتصال", callback_data: `provider_test_${provider.id}` }, { text: "🔄 مزامنة الخدمات", callback_data: `provider_sync_${provider.id}` }]] : []), [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] });
    }
    if (data === "sadad_edit" && isAdmin(userId)) {
        mandatorySubscriptionSessions.delete(userId);
        adminLookupSessions.delete(userId);
        accountAdminSessions.delete(userId);
        serviceSessions.delete(userId);
        providerSessions.set(userId, { kind: "sadad", step: "name" });
        return editMessage(chatId, messageId, "🏦︙إعداد واجهة API كابينة سداد\n\nأرسل اسم الخدمة.", providerBackKeyboard);
    }
    if (["account_add", "admin_add_balance", "account_withdraw", "admin_withdraw_balance", "account_ban", "admin_ban", "account_unban", "admin_unban"].includes(data) && isAdmin(userId)) {
        providerSessions.delete(userId);
        adminLookupSessions.delete(userId);
        serviceSessions.delete(userId);
        const action = data.includes("add") ? "add" : data.includes("withdraw") ? "withdraw" : data.includes("ban") && !data.includes("unban") ? "ban" : "unban";
        const session = { action, step: "target", messageIds: [] };
        accountAdminSessions.set(userId, session);
        await call("deleteMessage", { chat_id: chatId, message_id: messageId });
        const prompt = await sendNotice(chatId, `${action === "add" ? "➕ إضافة رصيد" : action === "withdraw" ? "➖ سحب رصيد" : action === "ban" ? "🚫 حظر حساب" : "✅ فك حظر حساب"}\n\nأرسل رقم الحساب أو كود الحساب، مثل:\n\nBOT-00ABC12\nأو أرسل ID المستخدم الرقمي.`);
        rememberSessionMessage(session, prompt);
        return;
    }
    if (data.startsWith("admin_credit_currency_") && isAdmin(userId)) {
        const session = accountAdminSessions.get(userId);
        const key = data.replace("admin_credit_currency_", "");
        const currencyByKey = { yemen_south: { label: "يمني / جنوب 🇾🇪", symbol: "﷼ج" }, yemen_north: { label: "يمني / شمال 🇾🇪", symbol: "﷼ش" }, sar: { label: "ريال سعودي 🇸🇦", symbol: "ر.س" }, usd: { label: "الدولار الأمريكي 🇺🇸", symbol: "$" } };
        if (!session || session.action !== "add" || !currencyByKey[key]) {
            await clearInlineKeyboard(chatId, messageId);
            await send(chatId, "⚠️ انتهت جلسة إضافة الرصيد.");
            return;
        }
        session.currency = currencyByKey[key];
        session.step = "amount";
        await clearInlineKeyboard(chatId, messageId);
        const amountMessage = await sendNotice(chatId, `💰 أرسل مبلغ الإضافة بعملة ${session.currency.label}.\n\nمثال: 100`);
        rememberSessionMessage(session, amountMessage);
        return;
    }
    if (data === "provider_list" && isAdmin(userId)) {
        const scopeLabel = scope => scope?.startsWith?.("platform_") ? `📁 خاص بـ${providerSectionLabel(scope.slice("platform_".length))}` : ({ rashq: "📣 خاص بالرشق", free_rashq: "🎁 خاص بالرشق المجاني", digital: "🎮 خاص بالألعاب والبطاقات والاشتراكات", ai_activation: "🧠 خاص بتفعيل الذكاء الاصطناعي", all: "🌐 شامل كل الأقسام" }[scope] ?? "🌐 شامل كل الأقسام");
        const rows = store.providers.flatMap(provider => {
            if (isDhruProvider(provider)) {
                return [[{ text: `🔗 ${provider.name} #${provider.id} (DHRU)`, callback_data: `provider_info_${provider.id}` }], [{ text: scopeLabel(provider.scope), callback_data: `provider_scope_${provider.id}` }], [{ text: "🧪 فحص الاتصال", callback_data: `provider_test_${provider.id}` }, { text: "💰 تحديث الرصيد", callback_data: `provider_balance_${provider.id}` }], [{ text: "🔄 مزامنة الخدمات", callback_data: `provider_sync_${provider.id}` }, { text: "⚠️ حد تنبيه الرصيد", callback_data: `provider_alert_threshold_${provider.id}` }], [{ text: "🗑 حذف", callback_data: `provider_delete_${provider.id}` }]];
            }
            const serviceOnly = provider.apiStyle === "megatec_basic" || /megatec-center\.com/i.test(provider.url ?? "");
            return serviceOnly
                ? [[{ text: `🔗 ${provider.name} #${provider.id}`, callback_data: `provider_info_${provider.id}` }], [{ text: "🧰 اختيار خدمات المزود", callback_data: `provider_services_${provider.id}` }], [{ text: scopeLabel(provider.scope), callback_data: `provider_scope_${provider.id}` }], [{ text: "🧪 فحص الاتصال وقراءة الرصيد", callback_data: `provider_test_${provider.id}` }, { text: "💰 قراءة الرصيد", callback_data: `provider_balance_${provider.id}` }], [{ text: "⚠️ حد تنبيه الرصيد", callback_data: `provider_alert_threshold_${provider.id}` }], [{ text: "🔄 جلب الخدمات والأسعار", callback_data: `provider_sync_${provider.id}` }], [{ text: "🗑 حذف", callback_data: `provider_delete_${provider.id}` }]]
                : [[{ text: `🔗 ${provider.name} #${provider.id}`, callback_data: `provider_info_${provider.id}` }], [{ text: "🧰 اختيار خدمات المزود", callback_data: `provider_services_${provider.id}` }], [{ text: scopeLabel(provider.scope), callback_data: `provider_scope_${provider.id}` }], [{ text: "🧪 اختبار اتصال", callback_data: `provider_test_${provider.id}` }, { text: "🔄 مزامنة الخدمات", callback_data: `provider_sync_${provider.id}` }], [{ text: "💰 تحديث الرصيد", callback_data: `provider_balance_${provider.id}` }, { text: "⚠️ حد تنبيه الرصيد", callback_data: `provider_alert_threshold_${provider.id}` }, { text: "🗑 حذف", callback_data: `provider_delete_${provider.id}` }]];
        });
        return editMessage(chatId, messageId, `🔗 إدارة المزوّدين\n\nعدد المزوّدين: ${store.providers.length}\n\nأضف أكثر من موقع، وكل مفتاح محفوظ على الخادم ولا يظهر للمستخدم.`, { inline_keyboard: [[{ text: "➕ إضافة مزوّد جديد", callback_data: "provider_add" }], ...rows, [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] });
    }
    if (data.startsWith("provider_services_") && !data.startsWith("provider_services_section_") && !data.startsWith("provider_services_toggle_section_") && !data.startsWith("provider_services_price_section_") && isAdmin(userId)) {
        const providerId = Number(data.replace("provider_services_", ""));
        const provider = store.providers.find(item => item.id === providerId);
        if (!provider) return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        return editMessage(chatId, messageId, `🧰 اختيار خدمات مزود: ${provider.name}\n\nاختر القسم الذي تريد مراجعة خدماته، ثم فعّل أو عطّل كل خدمة بزر ✅/❌:`, providerSectionsKeyboard(providerId));
    }
    if (data.startsWith("provider_page_") && isAdmin(userId)) {
        const match = data.match(/^provider_page_(\d+)_(.+)_(\d+)$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const platform = decodeURIComponent(match[2]);
        const page = Number(match[3]);
        const provider = store.providers.find(item => item.id === providerId);
        if (!provider) return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        const count = providerScopedServices(providerId).filter(service => platform === "all" || String(service.platform ?? "other") === platform).length;
        return editMessage(chatId, messageId, `🧰 ${provider.name}\n📁 القسم: ${platform === "all" ? "كل الأقسام" : providerSectionLabel(platform)}\n📊 عدد الخدمات: ${count}\n\nاختر خدمة لتفعيلها أو تعطيلها:`, providerServicesKeyboard(providerId, platform, Number.isFinite(page) ? page : 0));
    }
    if (data.startsWith("provider_prices") && isAdmin(userId)) {
        const match = data.match(/^provider_prices_(\d+)(?:_(\d+))?$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const page = Number(match[2] ?? 0);
        const provider = store.providers.find(item => item.id === providerId);
        if (!provider) return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        const count = providerScopedServices(providerId).length;
        return editMessage(chatId, messageId, `💰 تعديل أسعار خدمات المزود: ${provider.name}\n\n📊 عدد الخدمات: ${count}\n\nاختر الخدمة بالضغط على زر 💲 بجانب اسمها:`, providerPricesKeyboard(providerId, Number.isFinite(page) ? page : 0));
    }
    if (data.startsWith("provider_services_toggle_section_") && isAdmin(userId)) {
        const match = data.match(/^provider_services_toggle_section_(\d+)_(.+)_(\d+)$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const platform = decodeURIComponent(match[2]);
        const page = Number(match[3]);
        const provider = store.providers.find(item => item.id === providerId);
        if (!provider) return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        return editMessage(chatId, messageId, `🔛 تشغيل / إلغاء خدمات ${providerSectionLabel(platform)}\n\nاضغط على الخدمة لتفعيلها أو تعطيلها:`, providerServicesKeyboard(providerId, platform, Number.isFinite(page) ? page : 0));
    }
    if (data.startsWith("provider_services_price_section_") && isAdmin(userId)) {
        const match = data.match(/^provider_services_price_section_(\d+)_(.+)_(\d+)$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const platform = decodeURIComponent(match[2]);
        const page = Number(match[3]);
        const provider = store.providers.find(item => item.id === providerId);
        if (!provider) return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        return editMessage(chatId, messageId, `💰 تعديل أسعار ${providerSectionLabel(platform)}\n\nاختر الخدمة، وسيظهر اسمها وسعرها الحالي بجانب زر 💲:`, providerSectionPricesKeyboard(providerId, platform, Number.isFinite(page) ? page : 0));
    }
    if (data.startsWith("provider_services_section_") && isAdmin(userId)) {
        const match = data.match(/^provider_services_section_(\d+)_(.+)_(\d+)$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const platform = decodeURIComponent(match[2]);
        const page = Number(match[3]);
        const provider = store.providers.find(item => item.id === providerId);
        if (!provider) return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        const count = providerScopedServices(providerId).filter(service => platform === "all" || String(service.platform ?? "other") === platform).length;
        return editMessage(chatId, messageId, `🧰 ${provider.name}\n📁 القسم: ${platform === "all" ? "كل الأقسام" : providerSectionLabel(platform)}\n📊 عدد الخدمات: ${count}\n\nاختر العملية المطلوبة:`, { inline_keyboard: [[{ text: "🔛 تفعيل أو تعطيل الخدمات", callback_data: `provider_services_toggle_section_${providerId}_${encodeURIComponent(platform)}_${page}` }], [{ text: "💰 تعديل الأسعار", callback_data: `provider_services_price_section_${providerId}_${encodeURIComponent(platform)}_${page}` }], [{ text: "🔙 رجوع للأقسام", callback_data: `provider_services_${providerId}` }]] });
    }
    if (data.startsWith("provider_section_price_select_") && isAdmin(userId)) {
        const match = data.match(/^provider_section_price_select_(\d+)_(\d+)_(.+)_(\d+)$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const serviceId = Number(match[2]);
        const platform = decodeURIComponent(match[3]);
        const page = Number(match[4]);
        const provider = store.providers.find(item => item.id === providerId);
        const service = store.services.find(item => item.id === serviceId && item.providerId === providerId);
        if (!provider || !service) return editMessage(chatId, messageId, "⚠️ المزود أو الخدمة غير موجودة.", providerBackKeyboard);
        serviceSessions.set(userId, { step: "provider_edit_price", id: serviceId, providerId, page, sectionPlatform: platform, fromSectionPriceList: true });
        const currency = service.providerCurrency ?? provider.currency ?? "USD";
        const currentPrice = Number.isFinite(Number(service.price)) ? displayAmount(service.price, getUser(OWNER_ID)) : 0;
        return editMessage(chatId, messageId, `💰 تعديل سعر خدمة المزود\n\n🛍 اسم الخدمة: ${service.name}\n💵 السعر الحالي: ${formatServicePrice(currentPrice)}${getUser(OWNER_ID).currency?.symbol ?? "﷼ج"}\n\nأرسل السعر الجديد بنفس عملة المزود (${currency}).`, providerPriceEditKeyboard(providerId, service, page, true, platform));
    }
    if ((data.startsWith("provider_service_price_") || data.startsWith("provider_price_select_")) && !data.startsWith("provider_service_price_reset_") && isAdmin(userId)) {
        const fromPriceList = data.startsWith("provider_price_select_");
        const match = data.match(/^(?:provider_service_price|provider_price_select)_(\d+)_(\d+)_(\d+)$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const serviceId = Number(match[2]);
        const page = Number(match[3]);
        const provider = store.providers.find(item => item.id === providerId);
        const service = store.services.find(item => item.id === serviceId && item.providerId === providerId);
        if (!provider || !service) return editMessage(chatId, messageId, "⚠️ المزود أو الخدمة غير موجودة.", providerBackKeyboard);
        serviceSessions.set(userId, { step: "provider_edit_price", id: serviceId, providerId, page });
        const currency = service.providerCurrency ?? provider.currency ?? "USD";
        const currentPrice = Number.isFinite(Number(service.rate)) ? service.rate : service.price;
        return editMessage(chatId, messageId, `💰 تعديل سعر خدمة المزود\n\n🛍 الخدمة: ${service.name}\n💵 السعر الحالي: ${formatServicePrice(currentPrice)} ${currency}\n\nأرسل السعر الجديد بنفس عملة المزود (${currency}).\nمثال: 2.50`, providerPriceEditKeyboard(providerId, service, page, fromPriceList));
    }
    if (data.startsWith("provider_service_price_reset_") && isAdmin(userId)) {
        const match = data.match(/^provider_service_price_reset_(\d+)_(\d+)_(\d+)_(prices|services)(?:_(.+))?$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const serviceId = Number(match[2]);
        const page = Number(match[3]);
        const fromPriceList = match[4] === "prices";
        const sectionToken = match[5] ? decodeURIComponent(match[5]) : "";
        const sectionPlatform = sectionToken === "a" ? "all" : sectionToken === "s" ? String(store.services.find(item => item.id === Number(match[2]) && item.providerId === Number(match[1]))?.platform ?? "other") : sectionToken;
        const provider = store.providers.find(item => item.id === providerId);
        const service = store.services.find(item => item.id === serviceId && item.providerId === providerId);
        if (!provider || !service) return editMessage(chatId, messageId, "⚠️ المزود أو الخدمة غير موجودة.", providerBackKeyboard);
        const rateBase = Number.isFinite(Number(service.rateBase)) ? Number(service.rateBase) : providerRateToBase(Number(service.rate ?? service.price ?? 0), { currency: service.providerCurrency ?? provider.currency });
        service.rateBase = rateBase;
        service.priceBase = roundServicePrice(rateBase);
        service.markupPercent = 0;
        service.price = service.priceBase;
        service.priceLocked = false;
        service.markupLocked = false;
        enforceServiceMarginGuard(service);
        serviceSessions.delete(userId);
        save();
        const currency = service.providerCurrency ?? provider.currency ?? "USD";
        const restoredPrice = Number.isFinite(Number(service.rate)) ? service.rate : 0;
        return editMessage(chatId, messageId, `✅ تمت إعادة السعر إلى سعر المزود\n\n🛍 الخدمة: ${service.name}\n💵 السعر الحالي: ${formatServicePrice(restoredPrice)} ${currency}\n\nأرسل سعرًا جديدًا إذا أردت تعديله يدويًا.`, providerPriceEditKeyboard(providerId, service, page, fromPriceList, sectionPlatform));
    }
    if (data.startsWith("provider_service_toggle_") && isAdmin(userId)) {
        const match = data.match(/^provider_service_toggle_(\d+)_(\d+)_(.+)_(\d+)$/);
        if (!match) return;
        const providerId = Number(match[1]);
        const serviceId = Number(match[2]);
        const platform = decodeURIComponent(match[3]);
        const page = Number(match[4]);
        const provider = store.providers.find(item => item.id === providerId);
        const service = store.services.find(item => item.id === serviceId && item.providerId === providerId);
        if (!provider || !service) return editMessage(chatId, messageId, "⚠️ المزود أو الخدمة غير موجودة.", providerBackKeyboard);
        const requestedActive = !service.active;
        service.active = requestedActive;
        service.manualDisabled = !service.active;
        const blockedByMargin = requestedActive && enforceServiceMarginGuard(service);
        save();
        if (blockedByMargin) return editMessage(chatId, messageId, `🛑 لم تُفعّل الخدمة «${service.name}» لأن سعرها أقل من تكلفة المزوّد ولا يوجد مزوّد بديل مطابق مربح. عدّل السعر ثم حاول مرة أخرى.`, providerServicesKeyboard(providerId, platform, Number.isFinite(page) ? page : 0));
        const count = providerScopedServices(providerId).filter(item => platform === "all" || String(item.platform ?? "other") === platform).length;
        return editMessage(chatId, messageId, `🧰 ${provider.name}\n📁 القسم: ${platform === "all" ? "كل الأقسام" : providerSectionLabel(platform)}\n📊 عدد الخدمات: ${count}\n\nتم ${service.active ? "تفعيل" : "تعطيل"} الخدمة: ${service.name}\n✅/❌ للتفعيل والإلغاء — 💰 لتعديل السعر:`, providerServicesKeyboard(providerId, platform, Number.isFinite(page) ? page : 0));
    }
    if (data.startsWith("provider_scope_") && !data.startsWith("provider_scope_set_") && isAdmin(userId)) {
        const id = Number(data.replace("provider_scope_", ""));
        const provider = store.providers.find(item => item.id === id);
        if (!provider)
            return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        const platforms = ["whatsapp", "telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "snapchat", "other"];
        const platformRows = [];
        for (let index = 0; index < platforms.length; index += 2) platformRows.push(platforms.slice(index, index + 2).map(platform => ({ text: `📁 ${providerSectionLabel(platform)} فقط`, callback_data: `provider_scope_set_${id}_platform_${platform}` })));
        return editMessage(chatId, messageId, `🔗 ${provider.name}\n\nاختر القسم الذي يخدمه هذا المزوّد فقط:`, { inline_keyboard: [[{ text: "📣 كل خدمات الرشق", callback_data: `provider_scope_set_${id}_rashq` }], [{ text: "🎁 كل الرشق المجاني", callback_data: `provider_scope_set_${id}_free_rashq` }], ...platformRows, [{ text: "🎮 ألعاب وبطاقات واشتراكات", callback_data: `provider_scope_set_${id}_digital` }], [{ text: "🧠 تفعيل الذكاء الاصطناعي", callback_data: `provider_scope_set_${id}_ai_activation` }], [{ text: "🌐 شامل كل الأقسام", callback_data: `provider_scope_set_${id}_all` }], [{ text: "🔙 رجوع للمزوّدين", callback_data: "provider_list" }]] });
    }
    if (data.startsWith("provider_scope_set_") && isAdmin(userId)) {
        const match = data.match(/^provider_scope_set_(\d+)_(rashq|free_rashq|digital|ai_activation|all|platform_[a-z0-9_]+)$/);
        if (!match)
            return;
        const provider = store.providers.find(item => item.id === Number(match[1]));
        if (!provider)
            return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        if (provider.scope === "free_rashq") provider.freeServices = true;
        provider.scope = match[2];
        for (const service of store.services.filter(item => item.providerId === provider.id)) {
            service.scopeDisabled = !providerServiceInScope(service, provider);
            if (service.scopeDisabled) service.active = false;
            else if (service.manualDisabled !== true && service.lossProtectionBlocked !== true) service.active = true;
        }
        save();
        const selectedScope = match[2];
        const selectedLabel = selectedScope.startsWith("platform_") ? `${providerSectionLabel(selectedScope.slice("platform_".length))} فقط` : selectedScope === "digital" ? "الألعاب والبطاقات والاشتراكات" : selectedScope === "ai_activation" ? "تفعيل الذكاء الاصطناعي" : selectedScope === "free_rashq" ? "الرشق المجاني" : selectedScope === "rashq" ? "الرشق" : "كل الأقسام";
        return editMessage(chatId, messageId, `✅ تم تخصيص المزوّد «${provider.name}» إلى قسم ${selectedLabel}.\n\nلن تظهر للمزوّد خدمات الأقسام الأخرى.`, { inline_keyboard: [[{ text: "🔗 إدارة المزوّدين", callback_data: "provider_list" }], [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] });
    }
    if (data === "provider_add_megatec" && isAdmin(userId)) {
        mandatorySubscriptionSessions.delete(userId);
        adminLookupSessions.delete(userId); accountAdminSessions.delete(userId); serviceSessions.delete(userId);
        waitingForReward.delete(userId); waitingForMarkup.delete(userId); waitingForGameMarkup.delete(userId); waitingForDigitalMarkup.delete(userId); waitingForAiMarkup.delete(userId); waitingForBroadcast.delete(userId);
        providerSessions.set(userId, { kind: "megatec", step: "name", servicesUrl: "https://megatec-center.com/AllServices.php" });
        return editMessage(chatId, messageId, "➕ إضافة مزود جديد\n\n1️⃣ أرسل اسم المزود، مثل: MegaCenter", providerBackKeyboard);
    }
    if (data === "provider_add_ai" && isAdmin(userId)) {
        mandatorySubscriptionSessions.delete(userId);
        adminLookupSessions.delete(userId); accountAdminSessions.delete(userId); serviceSessions.delete(userId);
        waitingForReward.delete(userId); waitingForMarkup.delete(userId); waitingForGameMarkup.delete(userId); waitingForDigitalMarkup.delete(userId); waitingForAiMarkup.delete(userId); waitingForBroadcast.delete(userId);
        providerSessions.set(userId, { kind: "ai", scope: "all", step: "name" });
        return editMessage(chatId, messageId, "➕ إضافة مزود شامل لكل الأقسام\n\n1️⃣ أرسل اسم المزود.", providerBackKeyboard);
    }
    if (data === "provider_add_free_rashq" && isAdmin(userId)) {
        mandatorySubscriptionSessions.delete(userId);
        adminLookupSessions.delete(userId); accountAdminSessions.delete(userId); serviceSessions.delete(userId);
        waitingForReward.delete(userId); waitingForMarkup.delete(userId); waitingForGameMarkup.delete(userId); waitingForDigitalMarkup.delete(userId); waitingForAiMarkup.delete(userId); waitingForBroadcast.delete(userId);
        providerSessions.set(userId, { kind: "free_rashq", scope: "free_rashq", freeServices: true, step: "name" });
        return editMessage(chatId, messageId, "🎁 إضافة مزود رشق مجاني خاص\n\nتُصنّف كل خدمة في قسم منصتها تلقائيًا، ولا تظهر المنصة للمستخدمين إلا عند وجود خدمات مفعّلة فيها.\n\n1️⃣ أرسل اسم المزود.", providerBackKeyboard);
    }
    if (data.startsWith("provider_add_scope_") && isAdmin(userId)) {
        const scope = data.slice("provider_add_scope_".length);
        if (!["rashq", "free_rashq", "digital", "ai_activation", "all"].includes(scope) && !/^platform_[a-z0-9_]+$/.test(scope)) return;
        mandatorySubscriptionSessions.delete(userId);
        adminLookupSessions.delete(userId); accountAdminSessions.delete(userId); serviceSessions.delete(userId);
        waitingForReward.delete(userId); waitingForMarkup.delete(userId); waitingForGameMarkup.delete(userId); waitingForDigitalMarkup.delete(userId); waitingForAiMarkup.delete(userId); waitingForBroadcast.delete(userId);
        providerSessions.set(userId, { kind: "provider", scope, freeServices: scope === "free_rashq", step: "name" });
        const scopeLabel = scope.startsWith("platform_") ? `${providerSectionLabel(scope.slice("platform_".length))} فقط` : scope === "digital" ? "الألعاب والبطاقات والاشتراكات" : scope === "ai_activation" ? "تفعيل الذكاء الاصطناعي" : scope === "free_rashq" ? "الرشق المجاني" : scope === "rashq" ? "الرشق" : "كل الأقسام";
        return editMessage(chatId, messageId, `➕ إضافة مزود — ${scopeLabel}\n\n1️⃣ أرسل اسم المزود.`, providerBackKeyboard);
    }
    if (data === "provider_add" && isAdmin(userId)) {
        return editMessage(chatId, messageId, "➕ اختر القسم الذي سيخدمه المزوّد. سيظهر فقط في القسم المحدد، ويمكنك اختيار المزود الشامل إذا كان يخدم كل الأقسام.", providerAddScopeKeyboard(false));
    }
    if (data.startsWith("provider_delete_") && isAdmin(userId)) {
        const id = Number(data.replace("provider_delete_", ""));
        const before = store.services.length;
        store.providers = store.providers.filter(provider => provider.id !== id);
        store.services = store.services.filter(service => service.providerId !== id);
        save();
        return editMessage(chatId, messageId, `✅ تم حذف المزوّد وحذف ${before - store.services.length} خدمة مرتبطة به.`, providerBackKeyboard);
    }
    if (data.startsWith("provider_test_") && isAdmin(userId)) {
        const providerId = Number(data.replace("provider_test_", ""));
        const provider = store.providers.find(item => Number(item.id) === providerId);
        try {
            const result = await testProvider(providerId);
            return editMessage(chatId, messageId, result.balanceUnavailable ? "✅ الاتصال بالمزوّد ناجح عبر اختبار الخدمات، لكن واجهته لا تدعم قراءة الرصيد." : "✅ اتصال API ناجح وتمت قراءة الرصيد.", providerInfoKeyboard(providerId));
        }
        catch (error) {
            const message = String(error instanceof Error ? error.message : "خطأ غير معروف");
            const safeMessage = [provider?.apiKey, provider?.username].filter(Boolean).reduce((text, secret) => text.split(String(secret)).join("[مخفي]"), message);
            return editMessage(chatId, messageId, `❌ فشل اختبار الاتصال:\n${escapeHtml(safeMessage)}`, providerInfoKeyboard(providerId));
        }
    }
    if (data.startsWith("provider_sync_") && isAdmin(userId)) {
        const providerId = Number(data.replace("provider_sync_", ""));
        const provider = store.providers.find(item => Number(item.id) === providerId);
        try {
            const result = await syncProvider(providerId);
            return editMessage(chatId, messageId, `✅ تمت مزامنة الخدمات والأسعار والمخزون بنجاح.\n\nالإجمالي: ${result.total}\nالمضافة: ${result.added}\nالمحدثة: ${result.updated}\n📦 مخزونات تم تحديثها: ${result.stockUpdated ?? 0}\nالمعطلة الجديدة: ${result.disabledNew ?? 0}\n\n💰 سعر كل خدمة يُجلب من المزوّد المرتبطة به مع هامش القسم الحالي؛ والسعر المعدّل يدويًا يبقى مقفولًا حتى استعادته من سعر المزوّد.\n⚠️ الخدمات الجديدة أضيفت بحالة ❌ للمراجعة. افتح «اختيار خدمات المزوّد» لهذا المزوّد ثم فعّل الخدمة المطلوبة.\n📌 الخدمة التي تحمل الاسم نفسه من مزوّد آخر تبقى نسخة مستقلة، ويظهر اسم مزوّدها في قائمة التفعيلات.`, providerBackKeyboard);
        }
        catch (error) {
            const message = String(error instanceof Error ? error.message : "خطأ غير معروف");
            const safeMessage = [provider?.apiKey, provider?.username].filter(Boolean).reduce((text, secret) => text.split(String(secret)).join("[مخفي]"), message);
            return editMessage(chatId, messageId, `❌ فشلت المزامنة:\n${escapeHtml(safeMessage)}`, providerInfoKeyboard(providerId));
        }
    }
    if (data.startsWith("provider_balance_") && isAdmin(userId)) {
        try {
            const provider = providerOrThrow(Number(data.replace("provider_balance_", "")));
            const result = await testProvider(provider.id);
            if (result.balanceUnavailable) return editMessage(chatId, messageId, `✅ الاتصال بـ${escapeHtml(provider.name)} ناجح، لكن API لا يدعم قراءة الرصيد.`, providerInfoKeyboard(provider.id));
            return editMessage(chatId, messageId, `💰 رصيد ${provider.name}: ${formatNumber(numberValue(result?.balance ?? result?.data?.balance, provider.balance), 4)} ${result?.currency ?? result?.data?.currency ?? provider.currency ?? ""}`, providerInfoKeyboard(provider.id));
        }
        catch (error) {
            const providerId = Number(data.replace("provider_balance_", ""));
            const provider = store.providers.find(item => Number(item.id) === providerId);
            const message = String(error instanceof Error ? error.message : "خطأ غير معروف");
            const safeMessage = [provider?.apiKey, provider?.username].filter(Boolean).reduce((text, secret) => text.split(String(secret)).join("[مخفي]"), message);
            return editMessage(chatId, messageId, `❌ تعذر تحديث الرصيد:\n${escapeHtml(safeMessage)}`, providerInfoKeyboard(providerId));
        }
    }
    if (data.startsWith("provider_alert_threshold_") && isAdmin(userId)) {
        const providerId = Number(data.replace("provider_alert_threshold_", ""));
        const provider = store.providers.find(item => Number(item.id) === providerId);
        if (!provider) return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        providerSessions.set(userId, { kind: "provider_alert_threshold", step: "low_balance_threshold", providerId });
        return editMessage(chatId, messageId, `⚠️ تنبيه انخفاض رصيد المزوّد «${escapeHtml(provider.name)}»\n\nالرصيد الحالي: ${provider.balance ?? "غير معروف"} ${escapeHtml(provider.currency ?? "")}\nحد التنبيه الحالي: ${Number(provider.lowBalanceThreshold) > 0 ? `${provider.lowBalanceThreshold} ${escapeHtml(provider.currency ?? "")}` : "غير مفعّل"}\n\nأرسل حد التنبيه بعملة المزوّد (مثال: 5). أرسل 0 لإيقاف التنبيه.`, providerInfoKeyboard(providerId));
    }
    if (data.startsWith("provider_info_") && isAdmin(userId)) {
        const provider = store.providers.find(item => item.id === Number(data.replace("provider_info_", "")));
        if (!provider)
            return editMessage(chatId, messageId, "⚠️ المزوّد غير موجود.", providerBackKeyboard);
        const health = provider.healthStatus === "healthy" ? "متصل" : provider.healthStatus === "unavailable" ? "غير متاح" : "لم يُفحص بعد";
        const escapedError = provider.healthLastError ? escapeHtml(provider.healthLastError) : "";
        return editMessage(chatId, messageId, `🔗 ${escapeHtml(provider.name)}\n\nالرابط: ${escapeHtml(provider.url)}\nالنوع: ${escapeHtml(provider.apiStyle ?? "عام")}\nالمفتاح: محفوظ\nالحالة: ${provider.active !== false ? "مفعّل" : "متوقف"}\nصحة الاتصال: ${health}${provider.healthProbe ? ` (بواسطة ${provider.healthProbe === "balance" ? "قراءة الرصيد" : "قائمة الخدمات"})` : ""}\nالرصيد: ${provider.balance ?? "غير معروف"} ${escapeHtml(provider.currency ?? "")}\nحد التنبيه: ${Number(provider.lowBalanceThreshold) > 0 ? `${provider.lowBalanceThreshold} ${escapeHtml(provider.currency ?? "")}` : "غير مفعّل"}\nآخر فحص صحة: ${provider.healthCheckedAt ?? "لم يتم"}\nآخر مزامنة: ${provider.lastSyncAt ?? "لم تتم"}${escapedError ? `\nآخر خطأ: ${escapedError}` : ""}`, providerInfoKeyboard(provider.id));
    }
    if (data === "rashq_add" && isAdmin(userId))
        return editMessage(chatId, messageId, "➕︙اختر المنصة التي تريد إضافة خدمات لها:", rashqAdminKeyboard);
    if (data === "ai_activation_add" && isAdmin(userId)) {
        serviceSessions.set(userId, { mode: "ai_activation", step: "name" });
        return editMessage(chatId, messageId, "🧠︙إضافة تفعيل ذكاء اصطناعي\n\n📝 أرسل اسم الخدمة، مثل:\n\nتفعيل Gemini Pro", serviceAdminBack);
    }
    if (data.startsWith("rashq_platform_") && isAdmin(userId)) {
        const platform = classifyProviderService({ platform: data.replace("rashq_platform_", "") });
        serviceSessions.set(userId, { step: "name", platform });
        return editMessage(chatId, messageId, `➕︙إضافة خدمة لمنصة ${platform}\n\n📝 أرسل اسم الخدمة، مثل: متابعين عرب`, serviceAdminBack);
    }
    if (data === "service_add" && isAdmin(userId)) {
        serviceSessions.set(userId, { step: "platform" });
        return editMessage(chatId, messageId, "➕ أرسل اسم المنصة، مثل: تيليجرام أو واتساب أو انستقرام.", serviceAdminBack);
    }
    if (data === "service_list" && isAdmin(userId)) {
        const text = store.services.length ? store.services.map(service => {
            const provider = service.providerId ? store.providers.find(item => String(item.id) === String(service.providerId)) : undefined;
            const admin = getUser(OWNER_ID);
            const salePrice = `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), admin))}${admin.currency?.symbol ?? "﷼ج"}`;
            const providerRate = Number(service.providerPrice ?? service.rate);
            const providerPriceText = service.providerId && Number.isFinite(providerRate) ? ` | تكلفة المزود: ${formatServicePrice(providerRate)} ${service.providerCurrency ?? provider?.currency ?? "USD"} ${servicePriceUnitText(service)}` : "";
            const amountText = service.inventoryFulfillment ? `المخزون: ${Array.isArray(service.stockItems) ? service.stockItems.length : 0}` : `الكمية: ${service.quantity ?? 1}`;
            return `#${service.id} — ${service.platform} — ${service.name}\n${amountText} | سعر البيع: ${salePrice} ${servicePriceUnitText(service)}${providerPriceText}`;
        }).join("\n\n") : "لا توجد خدمات مضافة حاليًا.";
        const serviceButtons = store.services.flatMap(service => [[{ text: `⚙️ ${service.platform} | ${service.name} #${service.id}`, callback_data: `service_info_${service.id}` }], [{ text: "➕ إضافة خدمة أخرى", callback_data: "rashq_add" }, { text: "🗑 حذف هذه الخدمة", callback_data: `service_delete_${service.id}` }]]);
        return editMessage(chatId, messageId, `📋 قائمة الخدمات\n\n${text}`, { inline_keyboard: [...serviceButtons, [{ text: "🔙 رجوع للوحة التحكم", callback_data: "admin_panel" }]] });
    }
    if (data === "manual_ai_services_delete_list" && isAdmin(userId)) {
        manualAiServiceDeleteSessions.delete(userId);
        const services = store.services.filter(service => service.manualActivation === true && isAiActivationService(service));
        if (!services.length)
            return editMessage(chatId, messageId, "لا توجد خدمات تفعيل ذكاء يدوية لحذفها.", { inline_keyboard: [[{ text: "🧠 إضافة تفعيل ذكاء", callback_data: "ai_activation_add" }], [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] });
        return editMessage(chatId, messageId, `🗑 حذف خدمة تفعيل ذكاء يدوية\n\nاختر الخدمة التي تريد حذفها. هذه القائمة تعرض الخدمات اليدوية فقط.`, manualAiServicesDeleteKeyboard());
    }
    if (data.startsWith("manual_ai_services_delete_page_") && isAdmin(userId)) {
        const page = Number(data.replace("manual_ai_services_delete_page_", ""));
        if (!Number.isInteger(page) || page < 0) return;
        return editMessage(chatId, messageId, "🗑 اختر خدمة تفعيل الذكاء اليدوية التي تريد حذفها:", manualAiServicesDeleteKeyboard(page));
    }
    if (data.startsWith("manual_ai_service_delete_select_") && isAdmin(userId)) {
        const match = data.match(/^manual_ai_service_delete_select_(\d+)_(\d+)$/);
        if (!match) return;
        const serviceId = Number(match[1]);
        const page = Number(match[2]);
        const service = store.services.find(item => item.id === serviceId && item.manualActivation === true && isAiActivationService(item));
        if (!service)
            return editMessage(chatId, messageId, "⚠️ الخدمة اليدوية غير موجودة أو حُذفت مسبقًا.", { inline_keyboard: [[{ text: "🔙 خدمات التفعيل اليدوية", callback_data: "manual_ai_services_delete_list" }]] });
        manualAiServiceDeleteSessions.set(userId, { serviceId, page });
        const stock = service.inventoryFulfillment && Array.isArray(service.stockItems) ? `\n📦 مخزون الحسابات: ${service.stockItems.length}` : "";
        return editMessage(chatId, messageId, `⚠️ تأكيد حذف خدمة يدوية\n\nالخدمة: ${escapeHtml(service.name)}${stock}\n\nسيؤدي التأكيد إلى حذف الخدمة كاملةً من المتجر والمخزون، ولن تتأثر الخدمات الأخرى. هل تريد المتابعة؟`, { inline_keyboard: [[{ text: "✅ نعم، احذف الخدمة", callback_data: `manual_ai_service_delete_confirm_${serviceId}` }], [{ text: "🔙 إلغاء", callback_data: `manual_ai_service_delete_cancel_${serviceId}` }]] });
    }
    if (data.startsWith("manual_ai_service_delete_cancel_") && isAdmin(userId)) {
        const serviceId = Number(data.replace("manual_ai_service_delete_cancel_", ""));
        const pending = manualAiServiceDeleteSessions.get(userId);
        if (pending?.serviceId === serviceId) manualAiServiceDeleteSessions.delete(userId);
        return editMessage(chatId, messageId, "تم إلغاء الحذف. اختر خدمة يدوية أخرى أو ارجع للوحة الإدارة.", manualAiServicesDeleteKeyboard(pending?.page ?? 0));
    }
    if (data.startsWith("manual_ai_service_delete_confirm_") && isAdmin(userId)) {
        const serviceId = Number(data.replace("manual_ai_service_delete_confirm_", ""));
        const pending = manualAiServiceDeleteSessions.get(userId);
        if (!pending || pending.serviceId !== serviceId)
            return editMessage(chatId, messageId, "⚠️ انتهت جلسة الحذف. افتح قائمة الخدمات اليدوية وحاول مرة أخرى.", { inline_keyboard: [[{ text: "🔙 خدمات التفعيل اليدوية", callback_data: "manual_ai_services_delete_list" }]] });
        const index = store.services.findIndex(service => service.id === serviceId && service.manualActivation === true && isAiActivationService(service));
        if (index < 0) {
            manualAiServiceDeleteSessions.delete(userId);
            return editMessage(chatId, messageId, "⚠️ الخدمة اليدوية غير موجودة أو حُذفت مسبقًا.", manualAiServicesDeleteKeyboard(pending.page));
        }
        const [removed] = store.services.splice(index, 1);
        save();
        try {
            copyFileSync(storePath, storeBackupPath);
            chmodSync(storeBackupPath, 0o600);
        }
        catch (error) {
            console.warn("تعذر تحديث النسخة الاحتياطية بعد حذف خدمة التفعيل اليدوية:", error instanceof Error ? error.message : error);
        }
        manualAiServiceDeleteSessions.delete(userId);
        const remaining = store.services.filter(service => service.manualActivation === true && isAiActivationService(service));
        const page = Math.min(pending.page, Math.max(0, Math.ceil(remaining.length / 10) - 1));
        return editMessage(chatId, messageId, `✅ تم حذف خدمة التفعيل اليدوية «${escapeHtml(removed.name)}» كاملةً.`, manualAiServicesDeleteKeyboard(page));
    }
    if (data.startsWith("service_free_toggle_") && isAdmin(userId)) { const id=Number(data.replace("service_free_toggle_","")); const service=store.services.find(x=>x.id===id); if(!service||!isSocialRashqService(service)) return editMessage(chatId,messageId,"⚠️ هذه ليست خدمة رشق.",serviceAdminBack); service.freeService=service.freeService!==true; save(); return editMessage(chatId,messageId,`✅ تم ${service.freeService?'تفعيل':'إيقاف'} مجانية الخدمة.`,{inline_keyboard:[[{text:'⚙️ تفاصيل الخدمة',callback_data:`service_info_${id}`}],[{text:'📋 قائمة الخدمات',callback_data:'service_list'}]]}); }
    if (data.startsWith("service_delete_") && isAdmin(userId)) {
        const id = Number(data.replace("service_delete_", ""));
        const index = store.services.findIndex(service => service.id === id);
        if (index < 0)
            return editMessage(chatId, messageId, "⚠️ الخدمة غير موجودة.", serviceAdminBack);
        const [removed] = store.services.splice(index, 1);
        save();
        return editMessage(chatId, messageId, `✅ تم حذف الخدمة #${removed.id}: ${removed.name}`, { inline_keyboard: [[{ text: "📋 العودة لقائمة الخدمات", callback_data: "service_list" }], [{ text: "🔙 لوحة التحكم", callback_data: "admin_panel" }]] });
    }
    if (data.startsWith("service_info_") && isAdmin(userId)) {
        const service = store.services.find(item => item.id === Number(data.replace("service_info_", "")));
        if (!service)
            return editMessage(chatId, messageId, "⚠️ الخدمة غير موجودة.", serviceAdminBack);
        const provider = service.providerId ? store.providers.find(item => String(item.id) === String(service.providerId)) : undefined;
        const admin = getUser(OWNER_ID);
        const salePrice = `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), admin))}${admin.currency?.symbol ?? "﷼ج"}`;
        const providerRate = Number(service.providerPrice ?? service.rate);
        const providerPriceText = service.providerId && Number.isFinite(providerRate) ? ` | تكلفة المزود: ${formatServicePrice(providerRate)} ${service.providerCurrency ?? provider?.currency ?? "USD"}` : "";
        const shownPrice = `سعر البيع: ${salePrice}${providerPriceText} ${servicePriceUnitText(service)}`;
        if (service.inventoryFulfillment)
            return editMessage(chatId, messageId, `⚙️ ${escapeHtml(service.name)}\n\nالمنصة: ${service.platform}\nالمخزون الحالي: ${Array.isArray(service.stockItems) ? service.stockItems.length : 0} تفعيل\n${shownPrice}\nالوصف: ${escapeHtml(service.description ?? "لا يوجد وصف")}`, { inline_keyboard: [[{ text: "📦 إضافة تفعيلات للمخزون", callback_data: `manual_ai_stock_add_${service.id}` }], [{ text: "🗑 حذف حساب واحد من المخزون", callback_data: `manual_ai_stock_manage_${service.id}` }], [{ text: "💰 تعديل السعر", callback_data: `service_price_${service.id}` }, { text: service.freeService ? "🚫 إلغاء المجانية" : "🎁 جعلها مجانية", callback_data: `service_free_toggle_${service.id}` }, { text: "🗑 حذف الخدمة", callback_data: `service_delete_${service.id}` }], [{ text: "📋 قائمة الخدمات", callback_data: "service_list" }]] });
        return editMessage(chatId, messageId, `⚙️ ${service.name}\n\nالمنصة: ${service.platform}\nالكمية: ${service.quantity}\n${service.freeService ? "🎁 مفعّلة ضمن الخدمات المجانية" : shownPrice}${service.priceLocked ? "\n🔒 السعر معدل يدويًا" : "\n🔄 السعر من المزوّد"}`, { inline_keyboard: [[{ text: "💰 تعديل السعر", callback_data: `service_price_${service.id}` }, { text: service.freeService ? "🚫 إلغاء المجانية" : "🎁 جعلها مجانية", callback_data: `service_free_toggle_${service.id}` }, { text: "🗑 حذف الخدمة", callback_data: `service_delete_${service.id}` }], [{ text: "📋 قائمة الخدمات", callback_data: "service_list" }]] });
    }
    if (data.startsWith("manual_ai_stock_add_") && isAdmin(userId)) {
        const id = Number(data.replace("manual_ai_stock_add_", ""));
        const service = store.services.find(item => item.id === id && item.inventoryFulfillment);
        if (!service) return editMessage(chatId, messageId, "⚠️ خدمة التفعيل غير موجودة.", serviceAdminBack);
        serviceSessions.set(userId, { step: "manual_ai_stock_add", id });
        return editMessage(chatId, messageId, `📦 إضافة تفعيلات للمخزون\n\nالخدمة: ${escapeHtml(service.name)}\nالمخزون الحالي: ${Array.isArray(service.stockItems) ? service.stockItems.length : 0}\n\n${manualInventoryInputPrompt(service)}`, serviceAdminBack);
    }
    if (data.startsWith("manual_ai_stock_manage_") && isAdmin(userId)) {
        const id = Number(data.replace("manual_ai_stock_manage_", ""));
        const service = store.services.find(item => item.id === id && item.inventoryFulfillment);
        if (!service) return editMessage(chatId, messageId, "⚠️ خدمة التفعيل غير موجودة.", serviceAdminBack);
        const count = Array.isArray(service.stockItems) ? service.stockItems.length : 0;
        return editMessage(chatId, messageId, `🗑 حذف حساب واحد من المخزون\n\nالخدمة: ${escapeHtml(service.name)}\nالمخزون الحالي: ${count}\n\nاختر العنصر المراد حذفه. تظهر عناوين الإيميل مخفية، ولا تظهر كلمات المرور.`, manualInventoryAdminKeyboard(service));
    }
    if (data.startsWith("manual_ai_stock_page_") && isAdmin(userId)) {
        const match = data.match(/^manual_ai_stock_page_(\d+)_(\d+)$/);
        if (!match) return;
        const id = Number(match[1]);
        const page = Number(match[2]);
        const service = store.services.find(item => item.id === id && item.inventoryFulfillment);
        if (!service) return editMessage(chatId, messageId, "⚠️ خدمة التفعيل غير موجودة.", serviceAdminBack);
        return editMessage(chatId, messageId, `🗑 حذف حساب واحد من المخزون\n\nالخدمة: ${escapeHtml(service.name)}\nالمخزون الحالي: ${service.stockItems?.length ?? 0}\n\nاختر العنصر المراد حذفه.`, manualInventoryAdminKeyboard(service, page));
    }
    if (data.startsWith("manual_ai_stock_select_") && isAdmin(userId)) {
        const match = data.match(/^manual_ai_stock_select_(\d+)_(\d+)_(\d+)$/);
        if (!match) return;
        const serviceId = Number(match[1]);
        const itemIndex = Number(match[2]);
        const page = Number(match[3]);
        const service = store.services.find(item => item.id === serviceId && item.inventoryFulfillment);
        const item = service?.stockItems?.[itemIndex];
        if (!service || item === undefined) return editMessage(chatId, messageId, "⚠️ تغيّر المخزون. حدّث القائمة واختر العنصر مرة أخرى.", service ? manualInventoryAdminKeyboard(service, page) : serviceAdminBack);
        manualStockDeleteSessions.set(userId, { serviceId, itemIndex, item, page });
        const label = maskedInventoryItemLabel(item, itemIndex);
        return editMessage(chatId, messageId, `⚠️ تأكيد حذف من المخزون\n\nالخدمة: ${escapeHtml(service.name)}\nالعنصر: ${escapeHtml(label)}\n\nسيُحذف هذا الحساب نهائيًا من المخزون. كلمة المرور مخفية. هل تريد المتابعة؟`, { inline_keyboard: [[{ text: "✅ نعم، احذف هذا الحساب", callback_data: `manual_ai_stock_delete_confirm_${serviceId}` }], [{ text: "🔙 إلغاء والعودة للمخزون", callback_data: `manual_ai_stock_delete_cancel_${serviceId}` }]] });
    }
    if (data.startsWith("manual_ai_stock_delete_cancel_") && isAdmin(userId)) {
        const serviceId = Number(data.replace("manual_ai_stock_delete_cancel_", ""));
        const pending = manualStockDeleteSessions.get(userId);
        if (pending?.serviceId === serviceId) manualStockDeleteSessions.delete(userId);
        const service = store.services.find(item => item.id === serviceId && item.inventoryFulfillment);
        return service ? editMessage(chatId, messageId, `🗑 حذف حساب واحد من المخزون\n\nالخدمة: ${escapeHtml(service.name)}\nالمخزون الحالي: ${service.stockItems?.length ?? 0}\n\nاختر العنصر المراد حذفه.`, manualInventoryAdminKeyboard(service, pending?.page ?? 0)) : editMessage(chatId, messageId, "⚠️ خدمة التفعيل غير موجودة.", serviceAdminBack);
    }
    if (data.startsWith("manual_ai_stock_delete_confirm_") && isAdmin(userId)) {
        const serviceId = Number(data.replace("manual_ai_stock_delete_confirm_", ""));
        const pending = manualStockDeleteSessions.get(userId);
        if (!pending || pending.serviceId !== serviceId)
            return editMessage(chatId, messageId, "⚠️ انتهت جلسة الحذف. افتح إدارة المخزون من جديد.", { inline_keyboard: [[{ text: "🔙 تفاصيل الخدمة", callback_data: `service_info_${serviceId}` }]] });
        const service = store.services.find(item => item.id === serviceId && item.inventoryFulfillment);
        if (!service) {
            manualStockDeleteSessions.delete(userId);
            return editMessage(chatId, messageId, "⚠️ خدمة التفعيل غير موجودة.", serviceAdminBack);
        }
        const items = Array.isArray(service.stockItems) ? service.stockItems : [];
        const currentIndex = pending.item && typeof pending.item === "object" ? items.indexOf(pending.item) : (items[pending.itemIndex] === pending.item ? pending.itemIndex : -1);
        if (currentIndex < 0) {
            manualStockDeleteSessions.delete(userId);
            return editMessage(chatId, messageId, "⚠️ تغيّر المخزون منذ اختيار الحساب. لم يُحذف شيء؛ حدّث القائمة وحاول مجددًا.", manualInventoryAdminKeyboard(service, pending.page));
        }
        items.splice(currentIndex, 1);
        service.stock = items.length;
        service.max = items.length;
        save();
        try {
            copyFileSync(storePath, storeBackupPath);
            chmodSync(storeBackupPath, 0o600);
        }
        catch (error) {
            console.warn("تعذر تحديث النسخة الاحتياطية بعد حذف عنصر المخزون:", error instanceof Error ? error.message : error);
        }
        manualStockDeleteSessions.delete(userId);
        const page = Math.min(pending.page, Math.max(0, Math.ceil(items.length / 10) - 1));
        return editMessage(chatId, messageId, `✅ تم حذف عنصر واحد من مخزون «${escapeHtml(service.name)}».\n\n📦 المخزون المتبقي: ${items.length}`, manualInventoryAdminKeyboard(service, page));
    }
    if (data.startsWith("service_price_") && isAdmin(userId)) {
        const id = Number(data.replace("service_price_", ""));
        const service = store.services.find(item => item.id === id);
        if (!service)
            return editMessage(chatId, messageId, "⚠️ الخدمة غير موجودة.", serviceAdminBack);
        serviceSessions.set(userId, { step: "edit_price", id });
        const admin = getUser(OWNER_ID);
        const shownPrice = `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), admin))}${admin.currency?.symbol ?? "﷼ج"}`;
        return editMessage(chatId, messageId, `💰 تعديل سعر الخدمة\n\nالخدمة: ${service.name}\nالسعر الحالي: ${shownPrice} ${servicePriceUnitText(service)}\n\nأرسل السعر الجديد بالدولار ${servicePriceUnitText(service)}:`, serviceAdminBack);
    }
    if (data === "service_delete" && isAdmin(userId)) {
        serviceSessions.set(userId, { step: "delete" });
        return editMessage(chatId, messageId, "🗑 أرسل رقم الخدمة المراد حذفها.", serviceAdminBack);
    }
    if (data === "currency")
        return editMessage(chatId, messageId, "💱 اختر العملة المطلوبة لحسابك:", currencyKeyboardForUser());
    if (data === "support_account_admin" && isAdmin(userId)) return editMessage(chatId, messageId, `👤 حساب الدعم\n\nالحساب الحالي: ${supportUsername ? `@${supportUsername}` : "غير محدد"}`, { inline_keyboard: [[{ text: "➕ إضافة أو تغيير حساب الدعم", callback_data: "support_account_set" }], [{ text: "🗑 حذف حساب الدعم", callback_data: "support_account_delete" }], [{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] });
    if (data === "support_account_set" && isAdmin(userId)) { supportAdminSessions.add(userId); return editMessage(chatId, messageId, "أرسل اسم مستخدم تيليجرام، مع @ أو بدونه. أرسل /cancel للإلغاء.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "support_account_cancel" }]] }); }
    if (data === "support_account_delete" && isAdmin(userId)) { accessConfig.supportUsername = ""; supportUsername = ""; supportUrl = ""; writeFileSync(accessConfigPath, `${JSON.stringify(accessConfig, null, 2)}\n`, "utf8"); return editMessage(chatId, messageId, "تم حذف حساب الدعم.", { inline_keyboard: [[{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] }); }
    if (data === "support_account_cancel" && isAdmin(userId)) { supportAdminSessions.delete(userId); return editMessage(chatId, messageId, "تم إلغاء تعديل حساب الدعم.", { inline_keyboard: [[{ text: "🔙 لوحة الإدارة", callback_data: "admin_panel" }]] }); }
    if (data === "currency_admin" && isAdmin(userId)) return editMessage(chatId, messageId, `💱 إدارة العملات وأسعار الصرف\n\nسعر الصرف: عدد وحدات العملة مقابل دولار أمريكي واحد.\nمثال: AED | درهم إماراتي | د.إ | 3.67\n\nعدد العملات المضافة: ${store.customCurrencies.length}`, customCurrenciesAdminKeyboard());
    if (data === "currency_admin_add" && isAdmin(userId)) {
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "افتح المحادثة الخاصة مع البوت لإضافة العملة.", customCurrenciesAdminKeyboard());
        currencyAdminSessions.set(userId, { step: "add" });
        return editMessage(chatId, messageId, "أرسل سطرًا بهذا التنسيق:\n<code>CODE | اسم العملة | الرمز | الوحدات مقابل دولار</code>\nمثال: <code>AED | درهم إماراتي | د.إ | 3.67</code>", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "currency_admin_cancel" }]] });
    }
    if (data.startsWith("currency_admin_edit_") && isAdmin(userId)) {
        const code = data.slice("currency_admin_edit_".length).toUpperCase();
        const currency = store.customCurrencies.find(item => String(item.code).toUpperCase() === code);
        if (!currency) return editMessage(chatId, messageId, "العملة غير موجودة.", customCurrenciesAdminKeyboard());
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "افتح المحادثة الخاصة مع البوت لتعديل العملة.", customCurrenciesAdminKeyboard());
        currencyAdminSessions.set(userId, { step: "edit", code });
        return editMessage(chatId, messageId, `أرسل بيانات العملة الجديدة بهذا التنسيق:\n<code>${code} | اسم العملة | الرمز | الوحدات مقابل دولار</code>\n\nالسعر هو عدد وحدات العملة مقابل 1 دولار.`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "currency_admin_cancel" }]] });
    }
    if (data === "currency_admin_cancel" && isAdmin(userId)) { currencyAdminSessions.delete(userId); return editMessage(chatId, messageId, "تم إلغاء تعديل العملة.", customCurrenciesAdminKeyboard()); }
    if (data === "payment_methods_admin" && isAdmin(userId)) return editMessage(chatId, messageId, `🧾 إدارة طرق الدفع\n\nطرق الدفع المضافة: ${store.paymentMethods.length}\nأضف طريقة يدوية ليظهر اسمها للمستخدم داخل «شحن حسابك»، ثم أرسل تعليمات التحويل التي سيشاهدها.`, paymentMethodsAdminKeyboard());
    if (data === "payment_method_add" && isAdmin(userId)) {
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "افتح المحادثة الخاصة مع البوت لإضافة طريقة دفع.", paymentMethodsAdminKeyboard());
        paymentMethodAdminSessions.set(userId, { mode: "add" });
        return editMessage(chatId, messageId, "أرسل بيانات طريقة الدفع بهذا الشكل:\nاسم طريقة الدفع | تعليمات التحويل أو بيانات الحساب\n\nمثال: حوالة بنكية | حوّل المبلغ إلى الحساب 123456 ثم أرسل الإيصال للدعم.\nأرسل /cancel للإلغاء.", { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_method_cancel" }]] });
    }
    if (data === "payment_method_cancel" && isAdmin(userId)) { paymentMethodAdminSessions.delete(userId); return editMessage(chatId, messageId, "تم إلغاء تعديل طريقة الدفع.", paymentMethodsAdminKeyboard()); }
    if (data.startsWith("payment_method_edit_") && isAdmin(userId)) {
        const id = Number(data.slice("payment_method_edit_".length));
        const method = store.paymentMethods.find(item => item.id === id);
        if (!method) return editMessage(chatId, messageId, "طريقة الدفع غير موجودة.", paymentMethodsAdminKeyboard());
        if (Number(chatId) !== Number(userId)) return editMessage(chatId, messageId, "افتح المحادثة الخاصة مع البوت لتعديل طريقة الدفع.", paymentMethodsAdminKeyboard());
        paymentMethodAdminSessions.set(userId, { mode: "edit", id });
        return editMessage(chatId, messageId, `أرسل البيانات الجديدة بهذا الشكل:\nاسم طريقة الدفع | تعليمات التحويل أو بيانات الحساب\n\nالطريقة الحالية: ${escapeHtml(method.name)}\nأرسل /cancel للإلغاء.`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "payment_method_cancel" }]] });
    }
    if (data.startsWith("payment_method_delete_") && isAdmin(userId)) {
        const id = Number(data.slice("payment_method_delete_".length));
        const method = store.paymentMethods.find(item => item.id === id);
        if (!method) return editMessage(chatId, messageId, "طريقة الدفع غير موجودة.", paymentMethodsAdminKeyboard());
        store.paymentMethods = store.paymentMethods.filter(item => item.id !== id); save();
        return editMessage(chatId, messageId, `🗑 تم حذف طريقة الدفع «${escapeHtml(method.name)}».`, paymentMethodsAdminKeyboard());
    }
    if (data.startsWith("currency_admin_delete_") && isAdmin(userId)) {
        const code = data.slice("currency_admin_delete_".length).toUpperCase();
        const removed = store.customCurrencies.find(item => String(item.code).toUpperCase() === code);
        store.customCurrencies = store.customCurrencies.filter(item => String(item.code).toUpperCase() !== code);
        if (removed) { for (const user of Object.values(store.users)) if (String(user.currency?.code).toUpperCase() === code) user.currency = normalizeCurrency({ code: "USD" }); save(); }
        return editMessage(chatId, messageId, removed ? `تم حذف ${escapeHtml(removed.label)} (${code}).` : "العملة غير موجودة.", customCurrenciesAdminKeyboard());
    }
    if (data.startsWith("currency_custom_")) {
        const code = data.slice("currency_custom_".length).toUpperCase();
        const custom = store.customCurrencies.find(item => String(item.code).toUpperCase() === code);
        if (!custom) return editMessage(chatId, messageId, "هذه العملة لم تعد متاحة.", currencyKeyboardForUser());
        getUser(userId).currency = normalizeCurrency({ code }); save();
        return editMessage(chatId, messageId, `✅ تم تغيير العملة إلى ${escapeHtml(custom.label)}. سعر الصرف: كل 1 دولار = ${formatNumber(custom.usdRate, 4)} ${escapeHtml(custom.symbol)}.`, { inline_keyboard: [[{ text: "🔙 رجوع للقائمة", callback_data: "user_main_menu" }]] });
    }
    if (data === "admin_create_card" && isAdmin(userId)) {
        cardSessions.set(userId, { role: "admin", step: "amount" });
        return editMessage(chatId, messageId, "🎟︙إنشاء كرت شحن جديد\n\n💰 أرسل قيمة الكرت فقط، مثل:\n\n50", backKeyboard);
    }
    if (data === "redeem_card") {
        cardSessions.set(userId, { role: "user", step: "code" });
        return editMessage(chatId, messageId, "🎟 أرسل كود بطاقة الشحن لاستردادها.", backKeyboard);
    }
    if (data === "ai_assistant") {
        const rows = [[{ text: "✍️ محادثة كتابية", callback_data: "assistant_text_start" }]];
        if (query.message.chat.type === "private" && publicBaseUrl.startsWith("https://") && activeGeminiApiKey()) rows.push([{ text: "🎙️ محادثة صوتية مباشرة", web_app: { url: `${publicBaseUrl}/assistant` } }]);
        else rows.push([{ text: "🎙️ الصوت يحتاج إعداد رابط HTTPS ومفتاح Gemini في الاستضافة", callback_data: "assistant_setup_info" }]);
        rows.push([{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]);
        return editMessage(chatId, messageId, "🧠 مساعدك الذكي\n\nتحدث معه كتابةً، أو افتح المحادثة الصوتية المباشرة من الزر أدناه. يمكنك أن تطلب فتح قسم أو تسأل عن طريقة استخدام البوت. لا ينفّذ المساعد عمليات شراء أو خصم رصيد دون تأكيدك من أزرار البوت.", { inline_keyboard: rows });
    }
    if (data === "assistant_setup_info") return send(chatId, "🎙️ المحادثة الصوتية المباشرة غير مهيأة بعد. يلزم إضافة مفتاح Gemini ورابط HTTPS العام في إعدادات الاستضافة.");
    if (data === "assistant_text_start") { assistantTextSessions.add(userId); assistantTextHistory.set(userId, []); return editMessage(chatId, messageId, "✍️ بدأت المحادثة الكتابية مع المساعد. أرسل سؤالك هنا.\nلإنهائها أرسل /cancel.", { inline_keyboard: [[{ text: "🔚 إنهاء المحادثة", callback_data: "assistant_text_stop" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] }); }
    if (data === "assistant_text_stop") { assistantTextSessions.delete(userId); assistantTextHistory.delete(userId); return editMessage(chatId, messageId, "✅ انتهت محادثة المساعد.", { inline_keyboard: [[{ text: "🧠 فتح المساعد", callback_data: "ai_assistant" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] }); }
    if (data === "new_order")
        return editMessage(chatId, messageId, "قم بزيادة متابعين حساباتك من هنا 🙋🏻‍♂\n\n🤖︙إختر مايناسبك من الأسفل ، كل قسم يحتوي على عدة خدمات ( متابعين 👥 - مشاهدات 👁 - لايكات 👍 ) وخدمات أخرى 🔥.", servicesKeyboard());
    if (data === "favorites") {
        const user = getUser(userId);
        const favorites = user.favorites.map(id => store.services.find(service => service.id === id && service.active)).filter(Boolean);
        user.favorites = favorites.map(service => service.id);
        save();
        if (!favorites.length)
            return editMessage(chatId, messageId, "⭐︙لا توجد خدمات مفضلة حتى الآن.\n\nافتح أي خدمة واضغط «إضافة للمفضلة» لحفظها هنا.", { inline_keyboard: [[{ text: "🧾 تصفح الخدمات", callback_data: "new_order" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
        const rows = favorites.map(service => [{ text: serviceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
        const removeRows = favorites.map(service => [{ text: "❌ إزالة " + compactServiceName(service.name).slice(0, 28), callback_data: "favorite_remove_" + service.id }]);
        return editMessage(chatId, messageId, "⭐︙خدماتي المفضلة\n\nاختر خدمة لعرض تفاصيلها أو ابدأ الطلب مباشرة:", { inline_keyboard: [...rows, ...removeRows, [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
    }
    if (data === "popular_services")
        return editMessage(chatId, messageId, "🔥︙الخدمات الأكثر طلبًا\n\nاختر المنصة التي تريد طلب خدمتها من القائمة بالأسفل 👇", servicesKeyboard());
    if (data === "digital_services")
        return editMessage(chatId, messageId, "🎮︙الألعاب والبطاقات\n\nاختر القسم المطلوب 👇", digitalServicesKeyboard());
    if(data==='free_services') return editMessage(chatId,messageId,'🎁︙الخدمات المجانية\n\nاختر القسم المطلوب 👇',freeServicesKeyboard());
    if(data==='free_followers') return editMessage(chatId,messageId,'👥︙تزويد متابعين مجاني\n\nالحد الإجمالي: 100 وحدة كل 24 ساعة.\nاختر المنصة 👇',freeFollowerPlatformsKeyboard());
    if(data.startsWith('free_followers_platform_')){const platform=decodeURIComponent(data.slice(24));return editMessage(chatId,messageId,`👥︙الخدمات المجانية — ${escapeHtml(servicePlatformLabel(platform))}`,freeFollowerServicesKeyboard(platform));}
    if(data==='free_programming_tools') return editMessage(chatId,messageId,'🛠️︙أدوات البرمجة المجانية\n\nاختر الأداة المطلوبة 👇',freeToolsKeyboard());
    if(data.startsWith('free_tool_info_')){const tool=store.freeTools.find(x=>x.id===Number(data.replace('free_tool_info_',''))&&x.active!==false);return tool?editMessage(chatId,messageId,freeToolDetailsText(tool),freeToolKeyboard(tool.id)):editMessage(chatId,messageId,'⚠️ الأداة غير متوفرة.',freeToolsKeyboard());}
    if(data.startsWith('free_tool_confirm_')){const tool=store.freeTools.find(x=>x.id===Number(data.replace('free_tool_confirm_',''))&&x.active!==false);if(!tool)return editMessage(chatId,messageId,'⚠️ الأداة غير متوفرة.',freeToolsKeyboard());const order={id:(store.toolOrders.at(-1)?.id??0)+1,userId,toolId:tool.id,toolName:tool.name,cost:0,freeService:true,status:'completed',createdAt:new Date().toISOString()};store.toolOrders.push(order);save();void notifyFreeToolChannel(order,tool);if(tool.fileId)await call('sendDocument',{chat_id:chatId,document:tool.fileId,caption:`🆓 ملف الأداة: ${tool.name}\n🧾 رقم العملية: #${order.id}`});return editMessage(chatId,messageId,`✅ تم تأكيد الطلب وتوفير الأداة مجانًا.\n\n🛠️ ${escapeHtml(tool.name)}${tool.url?`\n🔗 ${escapeHtml(tool.url)}`:''}`,{inline_keyboard:[[{text:'🔙 الأدوات المجانية',callback_data:'free_programming_tools'}]]});}
    if (data === "programming_tools") {
        const hasLocalTools = store.tools.some(tool => tool.active !== false);
        return editMessage(chatId, messageId, programmingToolsText() + (hasLocalTools ? "" : "\n\n⚠️ لا توجد أدوات مضافة حاليًا. ستظهر الأدوات بعد إضافتها يدويًا من لوحة الإدارة."), programmingToolsKeyboard(getUser(userId)));
    }
    if (data.startsWith("programming_category_")) {
        const category = data.slice("programming_category_".length);
        const allowed = new Set(["imei_server", "server_tools", "share_tools", "other", "manual"]);
        if (!allowed.has(category)) return editMessage(chatId, messageId, programmingToolsText(), programmingToolsKeyboard(getUser(userId)));
        const title = category === "manual" ? "🧰 أدوات مضافة يدويًا" : programmingCategoryLabel(category);
        return editMessage(chatId, messageId, `${title}\n\n✅ يتم جلب الخدمات والأسعار تلقائيًا من مزود DHRU.\n📝 اختر الخدمة، وسيطلب منك البوت البيانات المطلوبة حسب تعريف المزود.`, programmingCategoryKeyboard(category, getUser(userId)));
    }
    if (data === "programming_activations")
        return editMessage(chatId, messageId, programmingActivationsText(), programmingActivationsKeyboard(getUser(userId)));
    if (data.startsWith("tool_info_")) {
        const tool = store.tools.find(item => item.id === Number(data.replace("tool_info_", "")) && item.active !== false);
        if (!tool)
            return editMessage(chatId, messageId, "⚠️ الأداة غير متوفرة حاليًا.", programmingToolsKeyboard(getUser(userId)));
        toolPurchaseSessions.set(userId, { toolId: tool.id });
        return editMessage(chatId, messageId, toolDetailsText(tool, getUser(userId)), toolPurchaseKeyboard(tool.id));
    }
    if (data === "tool_cancel") {
        toolPurchaseSessions.delete(userId);
        return editMessage(chatId, messageId, programmingToolsText(), programmingToolsKeyboard(getUser(userId)));
    }
    if (data.startsWith("tool_confirm_")) {
        const id = Number(data.replace("tool_confirm_", ""));
        const tool = store.tools.find(item => item.id === id && item.active !== false);
        const user = getUser(userId);
        if (!tool)
            return editMessage(chatId, messageId, "⚠️ الأداة غير متوفرة حاليًا.", programmingToolsKeyboard(user));
        const session = toolPurchaseSessions.get(userId);
        if (!session || session.toolId !== id)
            return editMessage(chatId, messageId, "⚠️ انتهت جلسة الشراء. اختر الأداة من جديد.", programmingToolsKeyboard(user));
        if (user.balance < tool.price) {
            toolPurchaseSessions.delete(userId);
            return editMessage(chatId, messageId, `⚠️ رصيدك غير كافٍ لشراء الأداة.\n\nالسعر: ${formatServicePrice(displayAmount(tool.price, user))}${user.currency?.symbol ?? "﷼ج"}`, programmingToolsKeyboard(user));
        }
        user.balance -= tool.price;
        user.spending += tool.price;
        const order = { id: (store.toolOrders.at(-1)?.id ?? 0) + 1, userId, toolId: tool.id, toolName: tool.name, cost: tool.price, status: "pending_activation", createdAt: new Date().toISOString() };
        store.toolOrders.push(order);
        logBalance(userId, tool.price, "debit", `شراء أداة برمجية: ${tool.name}`, userId);
        toolPurchaseSessions.delete(userId);
        save();
        void notifyNewToolOrder(order, tool);
        const result = await editMessage(chatId, messageId, `✅ تم استلام طلب شراء أداة البرمجة بنجاح.\n━━━━━━━━━━━━━━━━━━\n🛠️ الأداة: ${escapeHtml(tool.name)}\n💰 المبلغ المدفوع: ${formatServicePrice(displayAmount(tool.price, user))}${user.currency?.symbol ?? "﷼ج"}\n🧾 رقم الطلب: #${order.id}\n📌 الحالة: ${tool.fileId ? "سيتم إرسال الملف الآن" : "بانتظار التفعيل اليدوي"}\n\n📩 لإكمال التفعيل، تواصل مع فريق الدعم وأرسل رقم الطلب:\n💬 @${escapeHtml(supportUsername)}`, { inline_keyboard: [[{ text: "💬 التواصل مع فريق الدعم", url: supportUrl }], [{ text: "🔙 أدوات البرمجة", callback_data: "programming_tools" }]] });
        if (tool.fileId)
            await call("sendDocument", { chat_id: chatId, document: tool.fileId, caption: `📦 ملف الأداة: ${tool.name}\n🧾 رقم الطلب: #${order.id}\n\n🔧 للتفعيل أو المساعدة تواصل مع فريق الدعم @${supportUsername}` });
        return result;
    }
    if (data === "games") {
        const gamesView = gamesCatalogView();
        if (!gamesView.keyboard.inline_keyboard.some(row => row.some(button => button.callback_data?.startsWith("game_"))))
            return showUnavailableDigitalSection(chatId, messageId, "games");
        return editMessage(chatId, messageId, gamesView.text, gamesView.keyboard);
    }
    if (data === "cards") {
        const result = cardCategoriesKeyboard(userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data.startsWith("card_category_")) {
        const index = Number(data.slice("card_category_".length));
        const label = cardCategoryOrder[index];
        if (!label)
            return editMessage(chatId, messageId, "⚠️ فئة البطاقة غير موجودة.", { inline_keyboard: [[{ text: "🔙 رجوع للبطاقات", callback_data: "cards" }]] });
        const result = cardPackagesKeyboard(label, userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data.startsWith("game_") && !data.startsWith("game_markup_")) {
        const result = gameServicesKeyboard(data.slice(5), userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data === "virtual_numbers" || data === "telegram_accounts") {
        const services = store.services.filter(service => service.active && serviceBelongsToPlatform(service, data));
        const text = services.length ? platformServicesTitle(data) : `✅︙تم اختيار القسم.

لا توجد خدمات مضافة لهذا القسم حاليًا.`;
        return editMessage(chatId, messageId, text, services.length ? userServicesKeyboard(data, 0, userId) : servicesBackKeyboard);
    }
    if (data === "digital_subscriptions") {
        const result = allSubscriptionsKeyboard(userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data === "subscription_ai_activation") {
        const result = aiActivationKeyboard(userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data === "subscription_software") {
        const result = digitalCategoryKeyboard("apps", userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data === "digital_apps" || data === "ai_subscriptions") {
        const result = digitalCategoryKeyboard("apps", userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data === "digital_chat" || data === "digital_streaming" || data === "digital_other") {
        const category = { digital_chat: "chat", digital_streaming: "streaming", digital_other: "other" }[data];
        const result = digitalCategoryKeyboard(category, userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data === "sadad_cabin")
        return editMessage(chatId, messageId, "🏦︙كابينة سداد\n\nخدمة زود رصيدك لخدمات الدفع الإلكتروني على مستوى اليمن.\n\n📌 سيتم تشغيل الخدمة بعد إضافة بياناتها يدويًا من لوحة الإدارة.\n📞 خدمة العملاء: 778597410\n\nيمكن تحميل التطبيق من الزر بالأسفل.", { inline_keyboard: [[{ text: "📱 تحميل تطبيق كابينة سداد", url: "https://play.google.com/store/apps/details?id=zawadrasidak.sadad" }], [{ text: "🔙 رجوع", callback_data: "user_main_menu" }]] });
    if (data === "service_header")
        return;
    if (data.startsWith("favorite_remove_")) {
        const id = Number(data.replace("favorite_remove_", ""));
        const user = getUser(userId);
        user.favorites = user.favorites.filter(item => item !== id);
        save();
        return editMessage(chatId, messageId, "✅ تم حذف الخدمة من المفضلة.", { inline_keyboard: [[{ text: "⭐ عرض خدماتي المفضلة", callback_data: "favorites" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
    }
    if (data.startsWith("favorite_toggle_")) {
        const id = Number(data.replace("favorite_toggle_", ""));
        const service = store.services.find(item => item.id === id && item.active);
        if (!service)
            return editMessage(chatId, messageId, "⚠️ الخدمة غير موجودة حاليًا.", servicesBackKeyboard);
        const user = getUser(userId);
        const index = user.favorites.indexOf(id);
        if (index >= 0) {
            user.favorites.splice(index, 1);
            save();
            return editMessage(chatId, messageId, "💔 تم حذف الخدمة من المفضلة.", serviceDetailsKeyboard(service, userId));
        }
        user.favorites.push(id);
        save();
        return editMessage(chatId, messageId, "⭐ تم إضافة الخدمة إلى المفضلة.", serviceDetailsKeyboard(service, userId));
    }
    if (data.startsWith("platform_page_")) {
        const parts = data.split("_");
        const page = Number(parts.pop());
        const platform = parts.slice(2).join("_");
        return editMessage(chatId, messageId, platformServicesTitle(platform), userServicesKeyboard(platform, Number.isFinite(page) ? page : 0, userId));
    }
    if (data.startsWith("platform_")) {
        const platform = data.replace("platform_", "");
        if (platform === "other")
            return editMessage(chatId, messageId, "❌ لا توجد خدمات متاحة حالياً.", { inline_keyboard: [[{ text: "🔙 رجوع", callback_data: "new_order" }]] });
        const services = store.services.filter(service => service.active && serviceBelongsToPlatform(service, platform));
        const text = services.length ? platformServicesTitle(platform) : `✅︙تم اختيار منصة ${platform}.\n\nلا توجد خدمات مضافة لهذه المنصة حاليًا.`;
        if (services.length)
            await sendPlatformLogo(chatId, platform);
        return editMessage(chatId, messageId, text, services.length ? userServicesKeyboard(platform, 0, userId) : servicesBackKeyboard);
    }
    if (data.startsWith("subscription_group_")) {
        const key = data.slice("subscription_group_".length);
        const result = subscriptionGroupKeyboard(key, userId);
        return editMessage(chatId, messageId, result.text, result.keyboard);
    }
    if (data.startsWith("manual_ai_buy_")) {
        const id = Number(data.replace("manual_ai_buy_", ""));
        const service = store.services.find(item => item.id === id && item.active && item.inventoryFulfillment);
        const stock = Array.isArray(service?.stockItems) ? service.stockItems.length : 0;
        if (!service || stock < 1)
            return editMessage(chatId, messageId, "⚠️ نفد مخزون هذا التفعيل حاليًا.", { inline_keyboard: [[{ text: "🔙 رجوع لتفعيلات الذكاء", callback_data: "subscription_ai_activation" }]] });
        orderSessions.set(userId, { serviceId: id, step: "quantity", link: "manual_inventory" });
        return editMessage(chatId, messageId, `🛒︙شراء ${escapeHtml(service.name)}\n\n💰 السعر لكل تفعيل: ${formatServicePrice(displayAmount(servicePriceInBase(service), getUser(userId)))}${getUser(userId).currency?.symbol ?? "﷼ج"}\n📦 المخزون المتاح: ${stock}\n\nأرسل الكمية المطلوبة (من 1 إلى ${stock}).`, { inline_keyboard: [[{ text: "🔙 رجوع لتفاصيل الخدمة", callback_data: `user_service_${id}` }], [{ text: "❌ إلغاء", callback_data: "subscription_ai_activation" }]] });
    }
    if (data.startsWith("service_instructions_")) {
        const id = Number(data.replace("service_instructions_", ""));
        const service = store.services.find(item => item.id === id && item.active);
        if (!service)
            return editMessage(chatId, messageId, "⚠️ الخدمة غير موجودة حاليًا.", servicesBackKeyboard);
        const card = isCardService(service);
        const session = orderSessions.get(userId);
        const hasConfirmation = session?.serviceId === id && session.step === "confirm";
        const subscription = isSubscriptionService(service);
        const keyboard = card && hasConfirmation ? cardConfirmationKeyboard() : subscription && hasConfirmation ? subscriptionConfirmationKeyboard(service) : hasConfirmation ? orderConfirmKeyboard(service, serviceBackCallback(service)) : serviceInstructionKeyboard(service, serviceBackCallback(service));
        return editMessage(chatId, messageId, `📖︙تعليمات استخدام الخدمة\n\n💳︙الخدمة: ${escapeHtml(service.name)}\n\n${escapeHtml(serviceUsageInstructions(service))}\n\n⚠️ اقرأ التعليمات ثم اضغط زر التأكيد لإرسال الطلب.`, keyboard);
    }
    if (data.startsWith("user_service_")) {
        const id = Number(data.replace("user_service_", ""));
        const service = store.services.find(item => item.id === id && item.active);
        if (!service)
            return editMessage(chatId, messageId, "⚠️ الخدمة غير موجودة حاليًا.", servicesBackKeyboard);
        if (service.inventoryFulfillment) {
            const stock = Array.isArray(service.stockItems) ? service.stockItems.length : 0;
            if (stock < 1) return editMessage(chatId, messageId, "⚠️ نفد مخزون هذا التفعيل حاليًا.", { inline_keyboard: [[{ text: "🔙 رجوع لتفعيلات الذكاء", callback_data: "subscription_ai_activation" }]] });
            orderSessions.delete(userId);
            return editMessage(chatId, messageId, manualActivationDetailsMessage(service, getUser(userId)), manualActivationDetailsKeyboard(service));
        }
        if (isTelegramPackageService(service)) {
            orderSessions.set(userId, { serviceId: id, step: "link" });
            return editMessage(chatId, messageId, telegramPackageOrderMessage(service, getUser(userId)), serviceInstructionKeyboard(service, serviceBackCallback(service)));
        }
        if (isCardService(service)) {
            const cost = serviceCostInBase(service, 1);
            if (cost > getUser(userId).balance)
                return editMessage(chatId, messageId, `⚠️ رصيدك غير كافٍ لهذه البطاقة.\n\n💳 البطاقة: ${escapeHtml(service.name)}\n💰 السعر: ${formatCurrency(displayAmount(cost, getUser(userId)), 4)}${getUser(userId).currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
            orderSessions.set(userId, { serviceId: id, step: "confirm", link: "digital_card", providerFields: {}, quantity: 1, cost });
            return editMessage(chatId, messageId, cardConfirmationMessage(service, getUser(userId)), cardConfirmationKeyboard());
        }
        if (isAiActivationService(service)) {
            if (requiredProviderFields(service).length === 0) {
                orderSessions.set(userId, { serviceId: id, step: "quantity", link: "ai_activation" });
                return editMessage(chatId, messageId, aiQuantityMessage(service, getUser(userId)), { inline_keyboard: [[{ text: "🔙 رجوع لتفعيلات الذكاء", callback_data: "subscription_ai_activation" }]] });
            }
            orderSessions.set(userId, { serviceId: id, step: "link" });
            return editMessage(chatId, messageId, `🧠︙طلب تفعيل ${escapeHtml(service.name)}\n\n📝 أرسل بيانات التفعيل المطلوبة أولًا:\n${serviceInputPrompt(service)}\n\nبعد إدخال البيانات سيطلب منك البوت الكمية تلقائيًا.`, serviceInstructionKeyboard(service, serviceBackCallback(service)));
        }
        if (isSubscriptionService(service) && requiredProviderFields(service).length === 0) {
            const cost = serviceCostInBase(service, 1);
            orderSessions.set(userId, { serviceId: id, step: "confirm", link: "subscription", quantity: 1, cost });
            return editMessage(chatId, messageId, subscriptionConfirmationMessage(service, getUser(userId)), subscriptionConfirmationKeyboard(service));
        }
        if (isGameService(service) || isCardService(service) || isSubscriptionService(service)) {
            orderSessions.set(userId, { serviceId: id, step: "link" });
            return editMessage(chatId, messageId, isGameService(service) ? gameOrderMessage(service, getUser(userId)) : isCardService(service) ? cardOrderMessage(service, getUser(userId)) : subscriptionOrderMessage(service, getUser(userId)), serviceInstructionKeyboard(service, serviceBackCallback(service)));
        }
        if (serviceBillingMode(service) === "fixed") {
            orderSessions.set(userId, { serviceId: id, step: "link" });
            return editMessage(chatId, messageId, providerOrderMessage(service, getUser(userId)), serviceInstructionKeyboard(service, serviceBackCallback(service)));
        }
        return editMessage(chatId, messageId, serviceDetails(service, userId), serviceDetailsKeyboard(service, userId));
    }
    if (data.startsWith("start_order_")) {
        const id = Number(data.replace("start_order_", ""));
        const service = store.services.find(item => item.id === id && item.active);
        if (!service)
            return editMessage(chatId, messageId, "⚠️ الخدمة غير موجودة حاليًا.", servicesBackKeyboard);
        if (isCardService(service)) {
            const user = getUser(userId);
            const cost = serviceCostInBase(service, 1);
            if (cost > user.balance)
                return editMessage(chatId, messageId, `⚠️ رصيدك غير كافٍ لهذه البطاقة.\n\n💳 البطاقة: ${escapeHtml(service.name)}\n💰 السعر: ${formatCurrency(displayAmount(cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}`, orderBackKeyboard);
            orderSessions.set(userId, { serviceId: id, step: "confirm", link: "digital_card", providerFields: {}, quantity: 1, cost });
            return editMessage(chatId, messageId, cardConfirmationMessage(service, user), cardConfirmationKeyboard());
        }
        orderSessions.set(userId, { serviceId: id, step: "link" });
        const user = getUser(userId);
        const orderMessage = isFreeFollowerService(service) ? freeFollowerOrderMessage(service, user) : isGameService(service) ? gameOrderMessage(service, user) : isCardService(service) ? cardOrderMessage(service, user) : isSubscriptionService(service) ? subscriptionOrderMessage(service, user) : isTelegramPackageService(service) ? telegramPackageOrderMessage(service, user) : providerOrderMessage(service, user);
        return editMessage(chatId, messageId, orderMessage, serviceInstructionKeyboard(service, serviceBackCallback(service)));
    }
    if (data === "cancel_rashq") {
        orderSessions.delete(userId);
        return editMessage(chatId, messageId, "❌︙تم إلغاء الطلب.", { inline_keyboard: [] });
    }
    if (data === "confirm_provider_order") {
        if (activeProviderOrderUsers.has(Number(userId))) return editMessage(chatId, messageId, "⏳ يوجد طلب آخر قيد الإرسال لهذا الحساب. انتظر لحظات ثم حاول مجددًا.", servicesBackKeyboard);
        const session = orderSessions.get(userId);
        const service = session && store.services.find(item => item.id === session.serviceId);
        if (!session || session.step !== "confirm" || !service || !session.link || !session.quantity || session.cost === undefined)
            return editMessage(chatId, messageId, "⚠️ انتهت بيانات الطلب. ابدأ من جديد.", servicesBackKeyboard);
        if (service.active !== true)
            return editMessage(chatId, messageId, service.lossProtectionBlocked ? "🛑 تم إيقاف هذه الخدمة تلقائيًا لأن سعرها أقل من تكلفة المزوّد ولا يوجد بديل مطابق مربح. لم يُخصم أي رصيد." : "⚠️ الخدمة غير متاحة حاليًا. لم يُخصم أي رصيد.", servicesBackKeyboard);
        const user = getUser(userId);
        if (!service.freeService && user.balance < session.cost) {
            orderSessions.delete(userId);
            return editMessage(chatId, messageId, "⚠️ رصيدك غير كافٍ لتنفيذ الطلب.", servicesBackKeyboard);
        }
        if (service.inventoryFulfillment) {
            const stockItems = Array.isArray(service.stockItems) ? service.stockItems : [];
            if (!Number.isInteger(session.quantity) || session.quantity < 1 || stockItems.length < session.quantity) {
                orderSessions.delete(userId);
                service.stock = stockItems.length;
                return editMessage(chatId, messageId, `⚠️ الكمية المطلوبة غير متوفرة. المخزون الحالي: ${stockItems.length} تفعيل.`, { inline_keyboard: [[{ text: "🔙 رجوع لتفعيلات الذكاء", callback_data: "subscription_ai_activation" }]] });
            }
            const deliveredItems = stockItems.splice(0, session.quantity);
            service.stock = stockItems.length;
            service.max = stockItems.length;
            user.balance -= session.cost;
            user.spending += session.cost;
            const order = { id: (store.orders.at(-1)?.id ?? 0) + 1, userId, serviceId: service.id, platform: service.platform, providerId: null, providerOrderId: null, link: "manual_inventory", quantity: session.quantity, cost: session.cost, providerCost: 0, status: "completed", remains: 0, manualActivation: true, inventoryFulfillment: true, createdAt: new Date().toISOString(), completedAt: new Date().toISOString() };
            store.orders.push(order);
            logBalance(userId, session.cost, "debit", `شراء تفعيل ذكاء يدوي: ${service.name}`, userId);
            orderSessions.delete(userId);
            save();
            void notifyNewOrder(order, service).catch(error => console.warn("Manual inventory order notification failed:", error instanceof Error ? error.message : "notification error"));
            void notifyPurchaseChannelOrder(order, service).catch(error => console.warn("Manual inventory purchase notification failed:", error instanceof Error ? error.message : "notification error"));
            await editMessage(chatId, messageId, `✅ تم تأكيد الشراء وتسليم التفعيل بنجاح.\n\n🧠 الخدمة: ${escapeHtml(service.name)}\n🧾 رقم الطلب: #${order.id}\n📦 الكمية: ${order.quantity}\n💰 المبلغ: ${formatCurrency(displayAmount(order.cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}\n\nأرسلنا بيانات التفعيل في الرسالة التالية.`, { inline_keyboard: [[{ text: "🔙 تفعيلات الذكاء", callback_data: "subscription_ai_activation" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
            let deliveryChunk = "";
            for (let index = 0; index < deliveredItems.length; index++) {
                const block = manualInventoryDeliveryBlock(deliveredItems[index], index);
                if (deliveryChunk && deliveryChunk.length + block.length + 2 > 3500) {
                    await sendNotice(chatId, `📦 بيانات التفعيل للطلب #${order.id}\n\n${deliveryChunk}`);
                    deliveryChunk = "";
                }
                deliveryChunk += `${deliveryChunk ? "\n\n" : ""}${block}`;
            }
            if (deliveryChunk) await sendNotice(chatId, `📦 بيانات التفعيل للطلب #${order.id}\n\n${deliveryChunk}`);
            return;
        }
        if (isAiActivationService(service) && !service.providerId) {
            activeProviderOrderUsers.add(Number(userId));
            let order;
            try {
                await editMessage(chatId, messageId, "⏳︙جارٍ تسجيل طلب التفعيل وإرساله إلى الإدارة...", { inline_keyboard: [] });
                user.balance -= session.cost;
                user.spending += session.cost;
                order = { id: (store.orders.at(-1)?.id ?? 0) + 1, userId, serviceId: service.id, platform: service.platform, providerId: null, providerOrderId: null, link: session.link, quantity: session.quantity, cost: session.cost, providerCost: 0, status: "pending_activation", remains: session.quantity, createdAt: new Date().toISOString(), manualActivation: true };
                store.orders.push(order);
                logBalance(userId, session.cost, "debit", `شراء تفعيل ذكاء يدوي: ${service.name}`, userId);
                orderSessions.delete(userId);
                save();
                void notifyNewOrder(order, service).catch(error => console.warn("Manual activation order notification failed:", error instanceof Error ? error.message : "notification error"));
                void notifyPurchaseChannelOrder(order, service).catch(error => console.warn("Manual activation purchase notification failed:", error instanceof Error ? error.message : "notification error"));
            }
            finally { activeProviderOrderUsers.delete(Number(userId)); }
            await sendNotice(OWNER_ID, `🧠︙طلب تفعيل ذكاء جديد\n\n🧾 رقم الطلب: #${order.id}\n👤 الحساب: ${accountCode(userId)}\n🆔 ID: ${userId}\n🛍 الخدمة: ${escapeHtml(service.name)}\n📥 البيانات: <code>${escapeHtml(session.link)}</code>\n📦 الكمية: ${session.quantity}\n💰 السعر: ${formatNumber(session.cost, 4)}﷼ج\n\n⚠️ يرجى تنفيذ التفعيل يدويًا ثم تحديث حالة الطلب.`);
            return editMessage(chatId, messageId, `✅ تم تسجيل طلب التفعيل بنجاح.\n\n🧠 الخدمة: ${escapeHtml(service.name)}\n🧾 رقم الطلب: #${order.id}\n💰 المبلغ: ${formatCurrency(displayAmount(order.cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}\n\nسيتم تنفيذ التفعيل يدويًا بعد مراجعة الإدارة.`, { inline_keyboard: [[{ text: "🔙 تفعيلات الذكاء", callback_data: "subscription_ai_activation" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
        }
        if (isAiActivationService(service) && service.stockKnown !== false) {
            const stock = Number(service.stock);
            if (!Number.isFinite(stock) || stock < session.quantity) {
                orderSessions.delete(userId);
                return editMessage(chatId, messageId, `⚠️ الكمية المطلوبة أكبر من المخزون المتوفر حاليًا (${Number.isFinite(stock) && stock > 0 ? Math.floor(stock) : 0} كود).\n\n🔄 حدّث قائمة الخدمات ثم حاول مرة أخرى.`, servicesBackKeyboard);
            }
        }
        activeProviderOrderUsers.add(Number(userId));
        try {
            await editMessage(chatId, messageId, "⏳︙جارٍ إرسال طلبك إلى المزوّد...\n\nيرجى الانتظار قليلًا حتى يتم استلام رقم الطلب.", { inline_keyboard: [] });
            const result = await createProviderOrderWithFallback(service, session.link, session.quantity, session.providerFields ?? {}, session.cost);
            if (isFreeFollowerService(service)) { const quota=freeQuotaState(user); quota.used=Number(quota.used||0)+session.quantity; } else { user.balance-=session.cost; user.spending+=session.cost; logBalance(userId,session.cost,"debit",`خصم تكلفة الطلب #${(store.orders.at(-1)?.id??0)+1}`,userId); }
            const orderService = result.serviceUsed ?? service;
            const providerCost = providerCostForService(orderService, session.quantity);
            const order = { id: (store.orders.at(-1)?.id ?? 0) + 1, userId, serviceId: service.id, serviceName: service.name, freeService: isFreeFollowerService(service), platform: service.platform, providerId: result.provider?.id ?? service.providerId, providerServiceId: orderService.providerServiceId, providerVariantId: orderService.providerVariantId ?? "", providerOrderId: result.remoteOrderId, fallbackFromProviderId: result.fallbackUsed ? service.providerId : null, deliveryCode: extractProviderDeliveryCode(result.response), deliveryItems: extractProviderDeliveryItems(result.response), link: session.link, quantity: session.quantity, cost: session.cost, providerCost, status: "pending", remains: session.quantity, createdAt: new Date().toISOString() };
            store.orders.push(order);
            if (isAiActivationService(service) && service.stockKnown !== false) {
                service.stock = Math.max(0, Math.floor(Number(service.stock) - session.quantity));
                if (service.stock === 0) {
                    service.active = false;
                    service.max = 0;
                    service.lowStockAlertSent = true;
                    service.outOfStockAlertSent = true;
                    const activationProvider = service.providerId ? store.providers.find(item => item.id === service.providerId) : undefined;
                    if (activationProvider) void notifyLowStock(activationProvider, service, 0, true);
                }
            }
            orderSessions.delete(userId);
            save();
            void notifyNewOrder(order, service).catch(error => console.warn("New order notification failed:", error instanceof Error ? error.message : "notification error"));
            void notifyPurchaseChannelOrder(order, service).catch(error => console.warn("Purchase channel notification failed:", error instanceof Error ? error.message : "notification error"));
            await notifyProviderDeliveryOnce(order, service);
            return editMessage(chatId, messageId, orderStatusText(order, service), { inline_keyboard: [[{ text: "♻️ تحديث الحالة", callback_data: `order_refresh_${order.id}` }], [{ text: "🔙 الخدمات", callback_data: "new_order" }]] });
        }
        catch (error) {
            return editMessage(chatId, messageId, `❌ فشل إرسال الطلب:\n${error instanceof Error ? error.message : "خطأ غير معروف"}`, servicesBackKeyboard);
        }
        finally { activeProviderOrderUsers.delete(Number(userId)); }
    }
    if (data.startsWith("order_refresh_")) {
        const orderId = Number(data.replace("order_refresh_", ""));
        const order = store.orders.find(item => item.id === orderId && (isAdmin(userId) || item.userId === userId));
        const service = order && store.services.find(item => item.id === order.serviceId);
        if (!order || !service)
            return editMessage(chatId, messageId, "⚠️ الطلب غير موجود.", servicesBackKeyboard);
        const orderKeyboard = { inline_keyboard: [[{ text: "♻️ تحديث الحالة", callback_data: `order_refresh_${order.id}` }], [{ text: "🔙 الخدمات", callback_data: "new_order" }]] };
        await editMessage(chatId, messageId, `${orderStatusText(order, service)}\n\n🔄︙جارٍ جلب آخر حالة من المزوّد في الخلفية...`, orderKeyboard);
        void (async () => {
            try {
            const result = await providerOrderStatus(order);
            order.status = String(result?.status ?? result?.data?.status ?? order.status);
            order.remains = Number(result?.remains ?? result?.remaining ?? result?.data?.remains ?? order.remains ?? order.quantity);
            order.startCount = Number(result?.start_count ?? result?.start ?? result?.data?.start_count ?? order.startCount ?? 0);
            await maybeRefundFailedOrder(order);
            save();
            if (isCompletedStatus(order.status))
                await notifyCompletedOrderOnce(order, service);
            const completed = isCompletedStatus(order.status);
            const resultKeyboard = completed ? { inline_keyboard: [[{ text: "✅ الطلب مكتمل", callback_data: "order_completed" }], [{ text: "🔙 الخدمات", callback_data: "new_order" }]] } : orderKeyboard;
            await editMessage(chatId, messageId, orderStatusText(order, service), resultKeyboard);
            }
            catch (error) {
                console.error("Background order refresh failed:", error instanceof Error ? error.message : error);
            }
        })();
        return;
    }
    if (data === "order_completed")
        return;
    if (data === "settings")
        return editMessage(chatId, messageId, "⚙️︙المزيد والإعدادات\n\nاختر الخدمة أو القسم المطلوب:", settingsKeyboard);
    if (data === "jewels")
        return editMessage(chatId, messageId, jewelsMessage(userId), jewelsKeyboard);
    if (data === "convert_jewels")
        return editMessage(chatId, messageId, "💎︙لا يمكن التحويل حاليًا، يجب أن تملك 5 جواهر على الأقل.", settingsBackKeyboard);
    if (data === "orders_channel" || data === "official_channel")
        return editMessage(chatId, messageId, "📢︙لم يتم تعيين قناة البوت بعد.", settingsBackKeyboard);
    if (data === "account_history")
        return editMessage(chatId, messageId, accountHistoryText(userId), { inline_keyboard: [[{ text: "🔄 تحديث السجل", callback_data: "account_history" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
    if (data === "profile") return editMessage(chatId, messageId, profileText(userId), profileKeyboard());
    if (data === "my_orders") {
        const orders = store.orders.filter(order => order.userId === userId).slice(-20).reverse();
        if (!orders.length)
            return editMessage(chatId, messageId, "🔄︙لا توجد طلبات مسجلة في حسابك حاليًا.", ordersKeyboard);
        const text = `📋 طلباتك الأخيرة\n\n${orders.map(order => `#${order.id} | ${order.status} | ${formatCurrency(displayAmount(order.cost, getUser(userId)), 4)}${getUser(userId).currency?.symbol ?? "﷼ج"}${order.refundedAt ? " | ↩️ مسترجع" : ""}`).join("\n")}`;
        const buttons = orders.flatMap(order => [
            [{ text: `🔍 التحقق من حالة الطلب #${order.id}`, callback_data: `user_order_status_${order.id}` }],
            ...(["pending", "processing", "in_progress"].includes(String(order.status).toLowerCase()) && !order.refundedAt ? [[{ text: `❌ إلغاء #${order.id} واسترجاع الرصيد`, callback_data: `user_cancel_order_${order.id}` }]] : []),
        ]);
        return editMessage(chatId, messageId, `${text}\n\n⚠️ سيتم جلب الحالة مباشرة من المزوّد عند الضغط على زر التحقق.\n⚠️ عند الإلغاء، لن يُعاد الرصيد إلا بعد نجاح الإلغاء لدى المزوّد.`, { inline_keyboard: [...buttons, [{ text: "🔙 رجوع للإعدادات", callback_data: "settings" }]] });
    }
    if (data.startsWith("user_order_status_")) {
        const order = store.orders.find(item => item.id === Number(data.replace("user_order_status_", "")) && item.userId === userId);
        const service = order && store.services.find(item => item.id === order.serviceId);
        if (!order)
            return editMessage(chatId, messageId, "⚠️ الطلب غير موجود في حسابك.", settingsBackKeyboard);
        try {
            const result = await providerOrderStatus(order);
            order.status = String(result?.status ?? result?.data?.status ?? order.status);
            order.remains = Number(result?.remains ?? result?.remaining ?? result?.data?.remains ?? order.remains ?? order.quantity);
            order.startCount = Number(result?.start_count ?? result?.start ?? result?.data?.start_count ?? order.startCount ?? 0);
            order.lastProviderCheckAt = new Date().toISOString();
            const refunded = await maybeRefundFailedOrder(order);
            save();
            if (service && isCompletedStatus(order.status)) await notifyCompletedOrderOnce(order, service);
            const user = getUser(userId);
            const statusText = `🔍 حالة الطلب #${order.id}\n\n📌 الخدمة: ${service?.name ?? "غير معروفة"}\n📦 الكمية: ${order.quantity}\n📉 المتبقي: ${Number.isFinite(order.remains) ? order.remains : "غير متوفر"}\n📍 الحالة: ${order.status}\n💰 التكلفة: ${formatCurrency(displayAmount(order.cost, user), 4)}${user.currency?.symbol ?? "﷼ج"}${order.refundedAt ? "\n↩️ تم استرجاع المبلغ" : ""}${refunded ? "\n\n✅ تم التعويض تلقائيًا لأن الطلب لم يكتمل." : ""}`;
            return editMessage(chatId, messageId, statusText, { inline_keyboard: [[{ text: "🔄 تحديث الحالة مرة أخرى", callback_data: `user_order_status_${order.id}` }], [{ text: "🔙 طلباتي", callback_data: "my_orders" }]] });
        }
        catch (error) {
            return editMessage(chatId, messageId, `❌ تعذر التحقق من حالة الطلب #${order.id} حاليًا.\n\nالسبب: ${error instanceof Error ? error.message : "خطأ غير معروف"}`, { inline_keyboard: [[{ text: "🔄 المحاولة مرة أخرى", callback_data: `user_order_status_${order.id}` }], [{ text: "🔙 طلباتي", callback_data: "my_orders" }]] });
        }
    }
    if (data.startsWith("user_cancel_order_")) {
        const order = store.orders.find(item => item.id === Number(data.replace("user_cancel_order_", "")) && item.userId === userId);
        if (!order)
            return editMessage(chatId, messageId, "⚠️ الطلب غير موجود.", settingsBackKeyboard);
        if (!(["pending", "processing", "in_progress"].includes(String(order.status).toLowerCase())) || order.refundedAt)
            return editMessage(chatId, messageId, "⚠️ لا يمكن إلغاء هذا الطلب أو تم استرجاعه مسبقًا.", settingsBackKeyboard);
        try {
            await cancelProviderOrder(order);
            order.status = "canceled_by_user";
            await refundOrderLocally(order, "استرجاع بعد إلغاء الطلب لدى المزوّد بطلب المستخدم", `↩️ تم إلغاء الطلب #${order.id} لدى المزوّد وإرجاع تكلفته إلى رصيدك.\n💰 المبلغ المسترجع: ${formatNumber(order.cost, 4)}`);
            return editMessage(chatId, messageId, `✅ تم إلغاء الطلب #${order.id} لدى المزوّد بنجاح.\n↩️ أُعيد المبلغ إلى رصيدك داخل الموقع.`, settingsBackKeyboard);
        }
        catch (error) {
            return editMessage(chatId, messageId, `❌ لم يتم إلغاء الطلب لدى المزوّد، لذلك لم يتم إرجاع الرصيد.\n\nالسبب: ${error instanceof Error ? error.message : "خطأ غير معروف"}`, settingsBackKeyboard);
        }
    }
    if (data === "cancel_order")
        return editMessage(chatId, messageId, "ℹ️ افتح «طلب تعويض لجميع طلباتي» لعرض الطلبات القابلة للإلغاء واسترجاع الرصيد محليًا.", settingsBackKeyboard);
    if (data === "lookup_order") {
        orderLookupSessions.add(userId);
        return editMessage(chatId, messageId, "🔍︙كشف الطلب\n\n📝︙أرسل رقم الطلب (رقم التسلسل) الذي تريد البحث عنه:\n\nمثال: 1", settingsBackKeyboard);
    }
    if (data === "terms")
        return editMessage(chatId, messageId, termsMessage, settingsBackKeyboard);
    if (currencyChoices[data]) {
        getUser(userId).currency = currencyChoices[data];
        save();
        return editMessage(chatId, messageId, `✅ تم تغيير العملة إلى ${currencyChoices[data].label}.`, { inline_keyboard: [[{ text: "🔙 رجوع للقائمة", callback_data: "user_main_menu" }]] });
    }
    if (data === "transfer") {
        transferSessions.set(userId, { step: "target" });
        return editMessage(chatId, messageId, "↔️ تحويل إلى مستخدم\n\nأرسل كود حساب المستخدم أو ID المستخدم الرقمي، مثل:\n\nBOT-00ABC12\nأو: 123456789", transferKeyboard);
    }
    if (data.startsWith("transfer_currency_")) {
        const session = transferSessions.get(userId);
        const code = data.replace("transfer_currency_", "");
        const currency = transferCurrencyChoices[code];
        if (!session || session.step !== "currency" || !currency)
            return editMessage(chatId, messageId, "⚠️ انتهت جلسة التحويل. ابدأ التحويل من جديد.", backKeyboard);
        session.currency = currency;
        session.step = "amount";
        return editMessage(chatId, messageId, `💰 أرسل مبلغ التحويل رقمًا فقط بعملة ${currency.label}، دون كتابة اسم العملة.\nالحد الأدنى: ${minimumRechargeLabel(currency)}. مثال: 10`, transferKeyboard);
    }
    if (data === "refund") {
        refundSessions.set(userId, { order: "" });
        return editMessage(chatId, messageId, "🔄︙أرسل رقم الطلب أو رابط الطلب الذي تريد طلب تعويضه.", backKeyboard);
    }
    if (data === "refund_confirm") {
        const refund = refundSessions.get(userId);
        if (!refund?.order)
            return editMessage(chatId, messageId, "⚠️ انتهت بيانات الطلب. اضغط رجوع ثم ابدأ من جديد.", backKeyboard);
        refundSessions.delete(userId);
        await sendNotice(OWNER_ID, `📥︙طلب تعويض جديد\n\nالمستخدم: ${accountCode(userId)}\nرقم المستخدم: ${userId}\nالطلب: ${refund.order}`);
        return editMessage(chatId, messageId, "✅︙تم إرسال طلب التعويض إلى الإدارة وسيتم مراجعته قريبًا.", { inline_keyboard: [] });
    }
    if (data === "free_balance")
        return editMessage(chatId, messageId, referralMessage(userId), referralKeyboard);
    if (data === "top_up") {
        rechargeSessions.delete(userId);
        return query.message.photo?.length
            ? editMessageCaption(chatId, messageId, rechargeMessage(userId), rechargeKeyboard())
            : editMessage(chatId, messageId, rechargeMessage(userId), rechargeKeyboard());
    }
    if (data === "card_top_up")
        return editMessage(chatId, messageId, "🎟︙شحن كرت\n\nاختر طريقة شحن الكرت من الزر بالأسفل.", cardRechargeKeyboard);
    if (data.startsWith("card_") && data !== "card_top_up" && data !== "card_help")
        return editMessage(chatId, messageId, `🎟︙تم اختيار ${data.replace("card_", "")}\\n\\nأرسل قيمة الكرت المطلوبة إلى الدعم @${supportUsername} لإكمال الشحن.`, cardBackKeyboard);
    if (data === "card_help")
        return editMessage(chatId, messageId, `💬︙للمساعدة في شحن الكروت تواصل مع الدعم:\n\n@${supportUsername}`, cardBackKeyboard);
    if (data === "support")
        return editMessage(chatId, messageId, `⚠️︙طلب المساعدة\n\nإذا واجهت مشكلة أو لديك استفسار، اضغط الزر أدناه للتواصل مع الدعم مباشرة:\n\n@${supportUsername}`, supportKeyboard());
    if (data === "recharge_help")
        return editMessage(chatId, messageId, `🧰︙للمساعدة أو الاستفسار عن الشحن تواصل مع الدعم:\n\n@${supportUsername}`, rechargeBackKeyboard);
    if (data === "pay_south_transfer") {
        if (!southPaymentMethod) return editMessage(chatId, messageId, "⚠️ طريقة دفع الجنوب غير مهيأة في إعدادات البوت.", rechargeKeyboard());
        rechargeSessions.set(userId, { step: "amount", method: "south_transfer", currency: normalizeCurrency({ code: "SAR" }) });
        return editMessage(chatId, messageId, `💰 أرسل مبلغ الشحن بالريال السعودي فقط 🇸🇦. الحد الأدنى ${minimumRechargeLabel({ code: "SAR" })}، مثل: 5 أو 10.50.`, rechargeCancelKeyboard());
    }
    const southExchangeSelection = data.match(/^south_exchange_(\d+)$/);
    if (southExchangeSelection) {
        const session = rechargeSessions.get(userId);
        const index = Number(southExchangeSelection[1]);
        const account = southPaymentMethod?.accounts?.[index];
        if (!session || session.method !== "south_transfer" || session.step !== "south_exchange" || !account)
            return editMessage(chatId, messageId, "⚠️ انتهت جلسة دفع الجنوب أو لم يعد الصراف متاحًا. ابدأ من جديد من طرق الشحن.", rechargeBackKeyboard);
        session.southAccountIndex = index;
        session.currency = normalizeCurrency({ code: "SAR" });
        if (Number.isFinite(Number(session.amount)) && Number(session.amount) > 0) {
            session.step = "payment_confirm";
            return editMessage(chatId, messageId, southTransferPaymentMessage(session.amount, index), southTransferPaymentKeyboard());
        }
        session.step = "amount";
        return editMessage(chatId, messageId, southTransferPaymentMessage(null, index), southTransferAccountPromptKeyboard());
    }
    if (data === "south_transfer_choose_exchange") {
        const session = rechargeSessions.get(userId);
        if (!session || session.method !== "south_transfer" || session.step !== "payment_confirm")
            return editMessage(chatId, messageId, "⚠️ لا توجد عملية دفع جنوب جاهزة لتغيير الصراف.", rechargeBackKeyboard);
        session.step = "south_exchange";
        delete session.southAccountIndex;
        return editMessage(chatId, messageId, "💳 دفع الجنوب 🇾🇪\n\nاختر البنك أو شركة الصرافة التي ستحوّل إليها. الدفع بالريال السعودي فقط 🇸🇦", southPaymentAccountsKeyboard());
    }
    if (data === "pay_yemen")
        return editMessage(chatId, messageId, "🇾🇪 طريقة الدفع من اليمن\n\nاختر جهة التحويل:", yemenPaymentKeyboard());
    if (data === "pay_yemen_north")
        return editMessage(chatId, messageId, "🇾🇪 طريقة الدفع شمال\n\nاختر البنك أو المحفظة المناسبة:", yemenNorthPaymentKeyboard());
    if (data === "pay_yemen_south") {
        const southRows = [[{ text: "💳 طريقة دفع الجنوب", callback_data: "pay_south_transfer" }], [{ text: "🔙 رجوع لطرق الدفع من اليمن", callback_data: "pay_yemen" }]];
        return editMessage(chatId, messageId, "🇾🇪 طريقة الدفع جنوب\n\nاختر طريقة الدفع المناسبة:", { inline_keyboard: southRows });
    }
    if (data === "pay_iraq")
        return editMessage(chatId, messageId, "🇮🇶 طريقة الدفع من العراق\n\nاختر طريقة الدفع المناسبة:", iraqPaymentOptionsKeyboard());
    const countryPaymentMatch = data.match(/^pay_(jordan|algeria|lebanon)$/);
    if (countryPaymentMatch) {
        const method = countryPaymentMatch[1];
        return editMessage(chatId, messageId, countryPaymentInfo(method), countryPaymentIntroKeyboard(method));
    }
    const countryMethodSelection = data.match(/^pay_(jordan_orange|algeria_baridi|lebanon_whish)$/);
    if (countryMethodSelection) {
        const method = countryMethodSelection[1].split("_")[0];
        return editMessage(chatId, messageId, `💱 اختر العملة التي تريد الدفع بها عبر ${method === "jordan" ? "Orange Money" : method === "algeria" ? "BaridiMob" : "Whish Money"}:`, countryPaymentCurrencyKeyboard(method));
    }
    const countryCurrencySelection = data.match(/^country_currency_(jordan|algeria|lebanon)_(USD|JOD|DZD)$/);
    if (countryCurrencySelection) {
        const [, method, code] = countryCurrencySelection;
        const currency = code === "JOD" ? { code, label: "الدينار الأردني 🇯🇴", symbol: "د.أ" }
            : code === "DZD" ? { code, label: "الدينار الجزائري 🇩🇿", symbol: "دج" }
                : normalizeCurrency({ code: "USD" });
        rechargeSessions.set(userId, { step: "amount", method, currency });
        const promptCurrency = code === "USD" ? "الدولار الأمريكي (USD)" : code === "JOD" ? "الدينار الأردني" : "الدينار الجزائري";
        const minimum = code === "JOD" ? "0.80 د.أ" : code === "DZD" ? "265 دج" : "$1 USD";
        const integerNote = code === "DZD" ? " أرسل المبلغ رقمًا صحيحًا دون كسور." : "";
        return editMessage(chatId, messageId, `💰 أرسل مبلغ الشحن بعملة ${promptCurrency}.\n\nالحد الأدنى: ${minimum}.${integerNote}`, paymentAmountKeyboard(method));
    }
    const iraqPaymentSelection = data.match(/^pay_(iraq_zain_cash|iraq_mastercard)$/);
    if (iraqPaymentSelection) {
        const method = iraqPaymentSelection[1];
        rechargeSessions.set(userId, { step: "currency", method });
        return editMessage(chatId, messageId, `🇮🇶︙الدفع من العراق عبر ${method === "iraq_zain_cash" ? "زين كاش" : "ماستر كارد"}\n\n📊 سعر الصرف المعتمد: 1 USD = 1,900 دينار عراقي.\nاختر العملة التي ستدفع بها:`, iraqPaymentCurrencyKeyboard(method));
    }
    if (data === "pay_kuraimi") {
        rechargeSessions.set(userId, { step: "currency", method: "kuraimi" });
        return editMessage(chatId, messageId, "🏦︙اختر العملة التي تريد الشحن بها أولًا:", kuraimiCurrencyKeyboard());
    }
    if (data === "pay_binance" || data === "pay_binance_pay") {
        rechargeSessions.set(userId, { step: "amount", method: "binance", currency: normalizeCurrency({ code: "USD" }) });
        return editMessage(chatId, messageId, `💰 أرسل مبلغ الشحن بالدولار الأمريكي (USD). الحد الأدنى ${minimumRechargeLabel({ code: "USD" })}. بعد التحويل إلى أحد العناوين المعروضة أرسل رقم العملية للتحقق التلقائي.`, rechargeCancelKeyboard());
    }
    if (data === "pay_bcash_syria") {
        rechargeSessions.set(userId, { step: "amount", method: "bcash_syria", currency: normalizeCurrency({ code: "USD" }) });
        return editMessage(chatId, messageId, `💰 أرسل مبلغ الشحن بالدولار الأمريكي (USD). الحد الأدنى ${minimumRechargeLabel({ code: "USD" })}، مثل: 1 أو 10.50.`, rechargeCancelKeyboard());
    }
    const cryptoPaymentSelection = data.match(/^pay_(bep20|trc20)$/);
    if (cryptoPaymentSelection) {
        const method = cryptoPaymentSelection[1];
        rechargeSessions.set(userId, { step: "amount", method, currency: normalizeCurrency({ code: "USD" }) });
        const prompt = `💰 أرسل مبلغ الإيداع بعملة USDT عبر ${method === "bep20" ? "شبكة BEP20" : "شبكة TRC20"}.\n\nالحد الأدنى ${minimumRechargeLabel({ code: "USD" })}، ولا يتجاوز منزلتين عشريتين، مثل: 1 أو 5.87.`;
        return editMessage(chatId, messageId, prompt, rechargeCancelKeyboard());
    }
    const orderedPaymentMethods = ["onecash", "jawali", "jeeb", "cash", "north_transfer"];
    if (orderedPaymentMethods.some(method => data === `pay_${method}`)) {
        const method = data.replace("pay_", "");
        const title = method === "binance" ? " عبر Binance" : "";
        rechargeSessions.set(userId, { step: "currency", method });
        return editMessage(chatId, messageId, `💱︙اختر العملة التي تريد الشحن بها أولًا${title}:`, paymentCurrencyKeyboard(method));
    }
    const regularCurrencySelection = data.match(/^(kuraimi|binance|onecash|jawali|jeeb|cash|north_transfer)_currency_(USD|SAR|YER_NORTH|YER_SOUTH)$/);
    const iraqCurrencySelection = data.match(/^(iraq_zain_cash|iraq_mastercard)_currency_(USD|IQD)$/);
    const currencySelection = regularCurrencySelection ?? iraqCurrencySelection;
    if (currencySelection) {
        const [, method, code] = currencySelection;
        const currency = method.startsWith("iraq_") ? iraqPaymentCurrency(code) : normalizeCurrency({ code });
        rechargeSessions.set(userId, { step: "amount", method, currency });
        await clearInlineKeyboard(chatId, messageId);
        const minimum = method.startsWith("iraq_") ? iraqPaymentMinimumAmount(code) : minimumRechargeAmount(currency);
        const minimumLabel = code === "IQD" ? `${formatNumber(minimum, 0)} د.ع` : method.startsWith("iraq_") ? `${formatNumber(minimum, 0)} USD` : minimumRechargeLabel(currency);
        const integerNote = code === "IQD" ? "\nأرسل الدينار كرقم صحيح دون كسور." : "";
        return send(chatId, `💰 أرسل المبلغ الذي تريد شحنه في البوت بعملة ${currency.label}.\n\nالحد الأدنى: ${minimumLabel}.${integerNote}`, paymentAmountKeyboard(method));
    }
    if (data === "kuraimi_enter_amount") {
        const session = rechargeSessions.get(userId);
        if (!session?.currency) return editMessage(chatId, messageId, "⚠️ اختر العملة أولًا.", kuraimiCurrencyKeyboard());
        return editMessage(chatId, messageId, `💰 أرسل مبلغ التحويل بعملة ${session.currency.label}. الحد الأدنى ${minimumRechargeLabel(session.currency)}، مثل: ${minimumRechargeLabel(session.currency)} أو أكثر.`, rechargeCancelKeyboard());
    }
    const paidCrypto = data.match(/^payment_txid_(binance|binance_pay|bep20|trc20)$/);
    if (paidCrypto) {
        const session = rechargeSessions.get(userId);
        if (!session || session.step !== "payment_confirm" || session.method !== paidCrypto[1])
            return editMessage(chatId, messageId, "⚠️ انتهت جلسة الإيداع. ابدأ من جديد من قسم شحن الرصيد.", rechargeBackKeyboard);
        session.step = "transaction_link";
        return editMessage(chatId, messageId, transactionPrompt(session.method), rechargeCancelKeyboard());
    }
    if (data === "south_transfer_paid") {
        const session = rechargeSessions.get(userId);
        if (!session || session.method !== "south_transfer" || session.step !== "payment_confirm")
            return editMessage(chatId, messageId, "⚠️ ابدأ طلب شحن جديد واختر طريقة دفع الجنوب.", rechargeBackKeyboard);
        session.step = "receipt";
        return editMessage(chatId, messageId, "🖼️ أرسل صورة أو ملف إشعار التحويل بالريال السعودي، مع وضوح المبلغ واسم المستفيد.", rechargeCancelKeyboard());
    }
    if (data === "iraq_paid") {
        const session = rechargeSessions.get(userId);
        if (!session || !["iraq_zain_cash", "iraq_mastercard"].includes(session.method) || session.step !== "payment_confirm")
            return editMessage(chatId, messageId, "⚠️ ابدأ طلب شحن جديدًا واختر الدفع من العراق وأدخل المبلغ أولًا.", rechargeBackKeyboard);
        session.step = "receipt";
        const methodName = session.method === "iraq_zain_cash" ? "زين كاش" : "ماستر كارد";
        return editMessage(chatId, messageId, `🖼️ أرسل صورة أو ملف إشعار التحويل عبر ${methodName}.\n\n💰 يجب أن يظهر في السند المبلغ المحوّل بوضوح. سيطابق الأدمن المبلغ قبل إضافة الرصيد.`, rechargeCancelKeyboard());
    }
    if (data === "binance_paid") {
        const session = rechargeSessions.get(userId);
        if (!session || session.method !== "binance" || session.step !== "payment_confirm")
            return editMessage(chatId, messageId, "⚠️ ابدأ طلب شحن Binance جديدًا وأدخل المبلغ بالدولار أولًا.", rechargeBackKeyboard);
        session.step = "transaction_link";
        return editMessage(chatId, messageId, transactionPrompt("binance"), rechargeCancelKeyboard());
    }
    if (data === "bcash_syria_paid") {
        const session = rechargeSessions.get(userId);
        if (!session || session.method !== "bcash_syria" || session.step !== "payment_confirm")
            return query.message.photo?.length
                ? editMessageCaption(chatId, messageId, "⚠️ ابدأ طلب شحن بي كاش جديدًا وأدخل المبلغ بالدولار أولًا.", rechargeBackKeyboard)
                : editMessage(chatId, messageId, "⚠️ ابدأ طلب شحن بي كاش جديدًا وأدخل المبلغ بالدولار أولًا.", rechargeBackKeyboard);
        session.step = "receipt";
        return query.message.photo?.length
            ? editMessageCaption(chatId, messageId, `🖼️ أرسل صورة أو ملف إشعار التحويل إلى بي كاش.\n\n💵 يجب أن يظهر في السند مبلغ ${formatNumber(session.amount, 2)} USD بوضوح. بعد المطابقة سيُضاف الرصيد تلقائيًا بعملة حسابك.`, rechargeCancelKeyboard())
            : editMessage(chatId, messageId, `🖼️ أرسل صورة أو ملف إشعار التحويل إلى بي كاش.\n\n💵 يجب أن يظهر في السند مبلغ ${formatNumber(session.amount, 2)} USD بوضوح. بعد المطابقة سيُضاف الرصيد تلقائيًا بعملة حسابك.`, rechargeCancelKeyboard());
    }
    if (data === "kuraimi_paid") {
        const session = rechargeSessions.get(userId);
        if (!session || session.step !== "payment_confirm" || ["binance", "binance_pay", "bep20", "trc20"].includes(session.method))
            return editMessage(chatId, messageId, "⚠️ ابدأ طلب شحن جديد ثم اختر طريقة الدفع وأدخل المبلغ.", rechargeBackKeyboard);
        session.step = "receipt";
        return editMessage(chatId, messageId, "🖼️ أرسل صورة أو ملف سند التحويل.\n\n⚠️ يجب أن يظهر في السند المبلغ المحوّل بوضوح. سيطابق الأدمن المبلغ الظاهر في السند مع مبلغ الطلب قبل قبول الشحن.", rechargeCancelKeyboard());
    }
    if (data === "pay_international") {
        const method = data.replace("pay_", "");
        const keyboard = method === "international" ? { inline_keyboard: [[{ text: `💬 تواصل مع الدعم @${supportUsername}`, url: supportUrl }], [{ text: "🔙 رجوع لطرق الشحن", callback_data: "top_up" }]] } : rechargeBackKeyboard;
        return editMessage(chatId, messageId, paymentMethodMessage(method), keyboard);
    }
    const customPaymentMatch = /^pay_custom_(\d+)$/.exec(data);
    if (customPaymentMatch) {
        const method = store.paymentMethods.find(item => item.id === Number(customPaymentMatch[1]) && item.active !== false);
        if (!method) return editMessage(chatId, messageId, "طريقة الدفع غير متاحة حاليًا.", rechargeKeyboard());
        const currency = normalizeCurrency(getUser(userId).currency);
        rechargeSessions.set(userId, { step: "amount", method: `custom_${method.id}`, customPaymentId: method.id, currency });
        return editMessage(chatId, messageId, `${method.emoji || "💳"} <b>${escapeHtml(method.name)}</b>\n\nأرسل مبلغ الشحن بعملة ${escapeHtml(currency.label)}.\nالحد الأدنى: ${minimumRechargeLabel(currency)}.`, rechargeCancelKeyboard());
    }
    if (data === "custom_payment_paid") {
        const session = rechargeSessions.get(userId);
        if (!session?.customPaymentId || session.step !== "payment_confirm") return editMessage(chatId, messageId, "⚠️ انتهت جلسة الشحن. ابدأ من جديد من قسم «شحن حسابك».", rechargeBackKeyboard);
        session.step = "receipt";
        return editMessage(chatId, messageId, "🖼️ أرسل صورة أو ملف إيصال التحويل. سيراجعه المشرف قبل إضافة الرصيد.", rechargeCancelKeyboard());
    }
    if (data.startsWith("pay_"))
        return editMessage(chatId, messageId, `💳︙تم اختيار طريقة الدفع: ${data.replace("pay_", "").toUpperCase()}\n\nأرسل المبلغ المطلوب شحنه إلى الدعم @${supportUsername}، وسيتم تزويدك بتفاصيل الدفع المناسبة.`, rechargeBackKeyboard);
    if (data === "referral_ad")
        return editMessage(chatId, messageId, `🤖 أول وأفضل بوت في التليجرام لخدمات تعزيز و زيادة المتابعين والمشاهدات لجميع مواقع التواصل الإجتماعي 🌟🚀.\n\n⚡️ سريع 💰 مجاني 🚀 ضمان 🏆 جودة\n👁 جرب مجاناً الآن 👇.\n\n🔗︙رابط الدعوة: https://t.me/${botUsername}?start=PLUS-${userId}\n🎁︙مكافأة تسجيل كل شخص: ${referralRewardText(getUser(userId))}\n📈︙عمولة الطلبات المكتملة للمستخدمين المدعوين: ${formatNumber(store.referralPercent, 2)}%`, backKeyboard);
    if (data === "reward_value" && isAdmin(userId))
        return editMessage(chatId, messageId, `📊 مكافأة الدعوة الحالية: $${formatNumber(store.rewardUsd, 2)}\n💱 تُحوّل حسب عملة حساب الداعي\n📌 الحد المسموح: من $0 إلى أقل من $1`, adminKeyboard);
    if (data === "referral_percent_set" && isAdmin(userId)) {
        waitingForReferralPercent.add(userId);
        return editMessage(chatId, messageId, `📈 نسبة عمولة رابط الدعوة الحالية: ${formatNumber(store.referralPercent, 2)}%\n\nأرسل نسبة من 0 إلى 100. تُضاف العمولة إلى صاحب الرابط بعد اكتمال طلب المستخدم المدعو.`, { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "referral_percent_cancel" }]] });
    }
    if (data === "referral_percent_cancel" && isAdmin(userId)) { waitingForReferralPercent.delete(userId); return editMessage(chatId, messageId, "تم إلغاء تعديل نسبة عمولة الدعوات.", adminKeyboard); }
    if (data === "referral_percent_delete" && isAdmin(userId)) {
        store.referralPercent = 0;
        save();
        return editMessage(chatId, messageId, "✅ تم حذف نسبة عمولة الدعوات وإيقاف العمولة على الطلبات الجديدة.", adminKeyboard);
    }
    if (data === "reward_set" && isAdmin(userId)) {
        waitingForReward.add(userId);
        return editMessage(chatId, messageId, "✏️ أرسل قيمة مكافأة الدعوة بالدولار فقط، من 0 إلى أقل من 1:\n\nمثال: 0.25\nولإيقاف قيمة المكافأة ارسل: 0", backKeyboard);
    }
    if (data === "game_markup_value" && isAdmin(userId))
        return editMessage(chatId, messageId, `📊 نسبة الألعاب الحالية: ${formatNumber(store.gameMarkupPercent, 2)}%`, adminKeyboard);
    if (data === "game_markup_set" && isAdmin(userId)) {
        waitingForGameMarkup.add(userId);
        return editMessage(chatId, messageId, "🎮 أرسل نسبة الألعاب فقط، مثل:\n\n3.5\n\nسيتم تحديث أسعار الألعاب دون تغيير أسعار الرشق أو البطاقات أو الاشتراكات.", backKeyboard);
    }
    if (data === "game_markup_delete" && isAdmin(userId)) {
        store.gameMarkupPercent = 0;
        let updated = 0;
        for (const service of store.services) {
            if (!service.providerId || service.priceLocked || service.rate === undefined || service.platform !== "games") continue;
            service.priceBase = roundServicePrice(Number(service.rateBase ?? service.rate));
            service.price = service.priceBase;
            service.markupLocked = false;
            updated++;
        }
        save();
        return editMessage(chatId, messageId, `✅ تم حذف نسبة الألعاب.\n\n📊 النسبة الحالية: 0%\n💰 تم تحديث أسعار ${updated} لعبة إلى سعر المزود.`, adminKeyboard);
    }
    if (data === "digital_markup_value" && isAdmin(userId))
        return editMessage(chatId, messageId, `📊 نسبة البطاقات والاشتراكات الحالية: ${formatNumber(store.digitalMarkupPercent, 2)}%`, adminKeyboard);
    if (data === "digital_markup_set" && isAdmin(userId)) {
        waitingForDigitalMarkup.add(userId);
        return editMessage(chatId, messageId, "💳 أرسل نسبة البطاقات والاشتراكات فقط، مثل:\n\n3.5\n\nمثال: سعر المزوّد 10 مع ربح 3.5% يصبح سعر المستخدم 10.35.", backKeyboard);
    }
    if (data === "digital_markup_delete" && isAdmin(userId)) {
        store.digitalMarkupPercent = 0;
        let updated = 0;
        for (const service of store.services) {
            if (!service.providerId || service.priceLocked || service.rate === undefined || !["cards", "subscriptions"].includes(service.platform) || isAiActivationService(service)) continue;
            service.priceBase = roundServicePrice(Number(service.rateBase ?? service.rate));
            service.price = service.priceBase;
            service.markupLocked = false;
            updated++;
        }
        save();
        return editMessage(chatId, messageId, `✅ تم حذف نسبة أرباح الألعاب والخدمات الرقمية.\n\n📊 النسبة الحالية: 0%\n💰 تم تحديث أسعار ${updated} خدمة إلى سعر المزوّد الأصلي.`, adminKeyboard);
    }
    if (data === "ai_markup_value" && isAdmin(userId))
        return editMessage(chatId, messageId, `📊 نسبة تفعيل الذكاء الاصطناعي الحالية: ${formatNumber(store.aiMarkupPercent, 2)}%`, adminKeyboard);
    if (data === "ai_markup_set" && isAdmin(userId)) {
        waitingForAiMarkup.add(userId);
        return editMessage(chatId, messageId, "🧠 أرسل نسبة أرباح تفعيل الذكاء الاصطناعي فقط، مثل:\n\n3.5\n\nسيتم تطبيقها على خدمات مزود الذكاء فقط.", backKeyboard);
    }
    if (data === "ai_markup_delete" && isAdmin(userId)) {
        store.aiMarkupPercent = 0;
        let updated = 0;
        for (const service of store.services) {
            if (!service.providerId || service.priceLocked || service.rate === undefined || !isAiActivationService(service)) continue;
            service.priceBase = roundServicePrice(Number(service.rateBase ?? service.rate));
            service.price = service.priceBase;
            service.markupLocked = false;
            updated++;
        }
        save();
        return editMessage(chatId, messageId, `✅ تم حذف نسبة تفعيل الذكاء.\n\n📊 النسبة الحالية: 0%\n💰 تم تحديث أسعار ${updated} خدمة إلى سعر المزود.`, adminKeyboard);
    }
    if (data === "markup_value" && isAdmin(userId))
        return editMessage(chatId, messageId, `📊 زيادة أسعار الخدمات الحالية: ${formatNumber(store.markupPercent, 2)}%`, adminKeyboard);
    if (data === "markup_set" && isAdmin(userId)) {
        waitingForMarkup.add(userId);
        return editMessage(chatId, messageId, "📈 أرسل نسبة الزيادة على سعر المزوّد فقط، مثل:\n\n25\n\nمثال: سعر المزوّد 10 مع زيادة 25% يصبح سعر المستخدم 12.50.", backKeyboard);
    }
    if (data === "markup_delete" && isAdmin(userId)) {
        store.markupPercent = 0;
        let updated = 0;
        for (const service of store.services) {
            if (!service.providerId || service.priceLocked || service.rate === undefined || !isSocialRashqService(service))
                continue;
            service.priceBase = roundServicePrice(Number(service.rateBase ?? service.rate));
            service.price = service.priceBase;
            service.markupLocked = false;
            updated++;
        }
        save();
        return editMessage(chatId, messageId, `✅ تم حذف نسبة الزيادة وتحديث الأسعار تلقائيًا.\n\n📊 النسبة الحالية: 0%\n💰 تم تحديث أسعار ${updated} خدمة إلى سعر المزوّد الأصلي.\n📌 لا تغيّر هذه العملية أرصدة المستخدمين، ولا تؤثر على الأسعار المعدلة يدويًا.`, adminKeyboard);
    }
    if ((data === "reward_up" || data === "reward_down") && isAdmin(userId)) {
        store.rewardUsd = Math.min(0.99, Math.max(0, Number((store.rewardUsd + (data === "reward_up" ? 0.01 : -0.01)).toFixed(2))));
        store.reward = store.rewardUsd * SOUTH_YER_PER_USD;
        save();
        return editMessage(chatId, messageId, `✅ تم تحديث مكافأة الدعوة إلى $${formatNumber(store.rewardUsd, 2)}\n💱 تُحوّل تلقائيًا حسب عملة الحساب.`, { inline_keyboard: [] });
    }
    if (data === "user_main_menu" || data === "main_menu")
        return editMessage(chatId, messageId, welcomeMessage(userId), inlineKeyboard());
    return editMessage(chatId, messageId, replies[data] ?? "تم اختيار الزر.", backKeyboard);
}
function assistantRequestedSection(text) {
    const value = String(text ?? "").normalize("NFKC").toLowerCase();
    if (/انست|إنست|instagram/.test(value)) return "instagram";
    if (/تيك\s*توك|تيكتوك|tiktok/.test(value)) return "tiktok";
    if (/يوتيوب|youtube/.test(value)) return "youtube";
    if (/فيس|facebook/.test(value)) return "facebook";
    if (/سناب|snapchat/.test(value)) return "snapchat";
    if (/واتساب|whatsapp/.test(value)) return "whatsapp";
    if (/تويتر|twitter|اكس|إكس/.test(value)) return "twitter";
    if (/ثريدز|threads/.test(value)) return "threads";
    if (/تيليجرام|تليجرام|telegram/.test(value) && /(افتح|روح|انتقل|قسم)/.test(value)) return "telegram";
    if (/العاب|ألعاب|بطاقات|games/.test(value)) return "games";
    if (/اشتراك|اشتراكات|subscriptions/.test(value)) return "subscriptions";
    if (/ادوات|أدوات|tools/.test(value)) return "tools";
    if (/مفضل|favorites/.test(value)) return "favorites";
    if (/رصيد|اشحن|شحن|balance/.test(value)) return "balance";
    if (/طلباتي|السجل|orders|history/.test(value)) return "orders";
    if (/دعم|مساعدة|support/.test(value)) return "support";
    if (/رشق|خدمات التواصل/.test(value)) return "rashq";
    return null;
}
async function openAssistantSectionForUser(userId, section) {
    const chatId = Number(userId);
    if (!Number.isSafeInteger(chatId) || chatId <= 0) throw new Error("invalid_user");
    const platformMap = { telegram: "telegram", instagram: "instagram", youtube: "youtube", tiktok: "tiktok", facebook: "facebook", snapchat: "snapchat", whatsapp: "whatsapp", twitter: "twitter", threads: "threads" };
    if (section === "rashq") return send(chatId, "📂 اختر منصة خدمات الرشق:", servicesKeyboard());
    if (platformMap[section]) {
        const platform = platformMap[section];
        const available = store.services.some(service => service.active && service.platform === platform);
        return available ? send(chatId, platformServicesTitle(platform), userServicesKeyboard(platform, 0, chatId)) : send(chatId, `⚠️ لا توجد خدمات متاحة حاليًا في قسم ${servicePlatformLabel(platform)}.`, { inline_keyboard: [[{ text: "🧾 عرض أقسام الرشق", callback_data: "new_order" }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
    }
    if (section === "subscriptions") {
        const available = store.services.some(service => service.active && service.platform === "subscriptions");
        return available ? send(chatId, platformServicesTitle("subscriptions"), userServicesKeyboard("subscriptions", 0, chatId)) : send(chatId, "⚠️ لا توجد اشتراكات متاحة حاليًا.", { inline_keyboard: [[{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
    }
    if (section === "tools") return send(chatId, programmingToolsText(), programmingToolsKeyboard(getUser(chatId)));
    if (section === "games") return send(chatId, "🎮 الألعاب والبطاقات — اختر القسم:", digitalServicesKeyboard());
    const route = { favorites: ["⭐ خدماتي المفضلة", "favorites"], balance: ["💳 اشحن حسابك", "top_up"], orders: ["🧾 سجل الحساب", "account_history"], support: ["⚠️ طلب المساعدة", "support"], main: ["🏠 القائمة الرئيسية", "user_main_menu"] }[section];
    if (!route) throw new Error("section_not_allowed");
    return send(chatId, route[0], { inline_keyboard: [[{ text: route[0], callback_data: route[1] }], [{ text: "🔙 القائمة الرئيسية", callback_data: "user_main_menu" }]] });
}
async function answerAssistantText(chatId, userId, text) {
    const apiKey = activeGeminiApiKey();
    if (!apiKey) { assistantTextSessions.delete(userId); return send(chatId, "⚠️ لم يكتمل إعداد Gemini. أضف المفتاح من لوحة الإدارة."); }
    const requested = assistantRequestedSection(text);
    if (requested) {
        await openAssistantSectionForUser(userId, requested);
        const history = assistantTextHistory.get(userId) ?? [];
        history.push({ role: "user", parts: [{ text }] }, { role: "model", parts: [{ text: "تم عرض القسم المطلوب في محادثتك مع البوت." }] });
        assistantTextHistory.set(userId, history.slice(-10));
        return;
    }
    const history = assistantTextHistory.get(userId) ?? [];
    const contents = [...history, { role: "user", parts: [{ text: text.slice(0, 4000) }] }];
    try {
        const response = await requestFetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": apiKey }, body: JSON.stringify({ systemInstruction: { parts: [{ text: "أنت مساعد عربي موجز لبوت قحطان بلس لخدمات الرشق والاشتراكات. اشرح استعمال القوائم فقط ولا تخترع أسعارًا أو خدمات. لا تدّعِ فتح قسم بنفسك؛ إذا طلب المستخدم فتح قسم فاشرح له أن يقول ذلك بوضوح أو يضغط زر القسم. لا تنفذ شراءً أو خصمًا أو تحويلًا أو إلغاءً. لا تطلب كلمات مرور أو مفاتيح API أو بيانات دفع. أجب كنص عادي من دون HTML." }] }, contents, generationConfig: { temperature: 0.5, maxOutputTokens: 450 } }) });
        const data = await response.json();
        if (!response.ok) throw new Error(String(data.error?.message ?? "Gemini request failed").slice(0, 160));
        const answer = (data.candidates?.[0]?.content?.parts ?? []).map(part => part.text ?? "").join(" ").trim() || "عذرًا، لم أتمكن من تكوين رد مناسب.";
        history.push({ role: "user", parts: [{ text: text.slice(0, 4000) }] }, { role: "model", parts: [{ text: answer }] });
        assistantTextHistory.set(userId, history.slice(-10));
        return send(chatId, escapeHtml(answer));
    } catch (error) {
        console.error("Gemini text assistant failed:", error instanceof Error ? error.message : "unknown error");
        return send(chatId, "⚠️ تعذر الاتصال بمساعد Gemini الآن. حاول مرة أخرى بعد قليل.");
    }
}
async function main() {
    let me;
    let lastConnectionError;
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            me = await call("getMe");
            if (me.ok) break;
            lastConnectionError = new Error(me.description ?? "Telegram authentication failed");
        } catch (error) { lastConnectionError = error; }
        if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    if (!me?.ok) throw new Error(lastConnectionError instanceof Error ? lastConnectionError.message : "Telegram authentication failed");
    botUsername = me.result?.username ?? "";
    for (const commandRequest of buildOwnerOnlyCommandRequests(OWNER_ID, userBotCommands, ownerOnlyBotCommands, newUsersChatId)) {
        try {
            const commandResult = await call("setMyCommands", commandRequest);
            if (!commandResult.ok) console.warn(`Telegram commands setup failed (${commandRequest.scope.type}):`, commandResult.description ?? "unknown error");
        } catch (error) { console.warn(`Telegram command setup temporarily failed (${commandRequest.scope.type}):`, error instanceof Error ? error.message : "network error"); }
    }
    try {
        const webhookResult = await call("deleteWebhook", { drop_pending_updates: false });
        if (!webhookResult.ok) console.warn("Could not clear Telegram webhook before polling:", webhookResult.description ?? "unknown error");
    } catch (error) { console.warn("Could not clear Telegram webhook before polling:", error instanceof Error ? error.message : "network error"); }
    console.log("Telegram bot connected with referrals, commands, and Inline Keyboard.");
    if (!newUsersChatId) console.warn("New-user notifications have no Telegram chat ID; the invite URL cannot receive messages. Owner must run /setnewuserschannel inside the target group, then /testnewuserschannel.");
    auditServiceMargins();
    // Start Telegram polling immediately. Provider APIs may respond slowly, and
    // their initial sync must not prevent users from opening the bot with /start.
    void syncAllProviders().catch(error => console.warn("Initial provider sync failed; the bot will retry in the background:", error instanceof Error ? error.message : "network error"));
    void checkAllProviderHealth().catch(error => console.warn("Initial provider health check failed:", error instanceof Error ? error.message : "network error"));
    void syncPendingOrders().catch(error => console.warn("Initial order refresh failed; the bot will retry:", error instanceof Error ? error.message : "network error"));
    const syncIntervalMs = Math.max(60_000, Number(process.env.PROVIDER_SYNC_INTERVAL_MS ?? 600_000));
    const healthIntervalMs = Math.max(300_000, Number(process.env.PROVIDER_HEALTH_CHECK_INTERVAL_MS ?? 600_000));
    const orderCheckIntervalMs = Math.max(30_000, Number(process.env.ORDER_STATUS_CHECK_INTERVAL_MS ?? 120_000));
    setInterval(() => { void syncAllProviders().catch(error => console.warn("Background provider sync failed:", error instanceof Error ? error.message : "network error")); }, syncIntervalMs);
    setInterval(() => { void checkAllProviderHealth().catch(error => console.warn("Background provider health check failed:", error instanceof Error ? error.message : "network error")); }, healthIntervalMs);
    setInterval(() => { void syncPendingOrders().catch(error => console.warn("Background order refresh failed:", error instanceof Error ? error.message : "network error")); }, orderCheckIntervalMs);
    while (true) {
    try {
        const result = await call("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] });
        if (!result.ok)
            throw new Error(result.description ?? "getUpdates failed");
        for (const update of result.result ?? []) {
            offset = Number(update.update_id) + 1;
            await handle(update);
        }
    }
    catch (error) {
        console.error("Polling error:", error instanceof Error ? error.message : error);
        await new Promise(resolve => setTimeout(resolve, 3000));
    }
} }
void main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
