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
// ÙŠØ¬Ø¨ Ø¶Ø¨Ø· Ø­Ø³Ø§Ø¨ Ø§Ù„Ù…Ø§Ù„Ùƒ ÙÙŠ Ù…ØªØºÙŠØ±Ø§Øª Ø§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©Ø› Ù„Ø§ Ù†Ø¶Ù…Ù‘Ù† Ù…Ø¹Ø±Ù‘ÙØ§Øª Ø­Ø³Ø§Ø¨Ø§Øª ÙÙŠ Ù…Ù„ÙØ§Øª Ø§Ù„Ø±ÙØ¹.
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
    { command: "start", description: "Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©" },
    { command: "rashq", description: "Ù‚Ø³Ù… Ø§Ù„Ø±Ø´Ù‚" },
    { command: "cards", description: "Ù‚Ø³Ù… Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª" },
    { command: "subscriptions", description: "Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ø¨Ø±Ø§Ù…Ø¬" },
    { command: "ai", description: "ØªÙØ¹ÙŠÙ„Ø§Øª Ø§Ù„Ø°ÙƒØ§Ø¡ Ø§Ù„Ø§ØµØ·Ù†Ø§Ø¹ÙŠ" },
];
const ownerOnlyBotCommands = [
    { command: "emojiid", description: "Ø§Ø³ØªØ®Ø±Ø§Ø¬ ID Ø§Ù„Ø¥ÙŠÙ…ÙˆØ¬ÙŠ Ø§Ù„Ù…Ø®ØµØµ" },
    { command: "setnewuserschannel", description: "Ø±Ø¨Ø· Ù…Ø¬Ù…ÙˆØ¹Ø© Ø¥Ø´Ø¹Ø§Ø±Ø§Øª Ø§Ù„ØªØ³Ø¬ÙŠÙ„" },
    { command: "testnewuserschannel", description: "Ø§Ø®ØªØ¨Ø§Ø± Ø¥Ø´Ø¹Ø§Ø±Ø§Øª Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ÙŠÙ† Ø§Ù„Ø¬Ø¯Ø¯" },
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
        console.error(`ØªØ¹Ø°Ø± Ù‚Ø±Ø§Ø¡Ø© JSON: ${path}`, error instanceof Error ? error.message : error);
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
let waitingForBroadcast = new Set();
const transferSessions = new Map();
const assistantTextSessions = new Set();
const assistantTextHistory = new Map();
const buttonEditSessions = new Map();
const paymentAccountEditSessions = new Map();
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
    transferSessions, buttonEditSessions, paymentAccountEditSessions, binancePayCredentialSessions, networkCredentialSessions, emojiIdSessions,
    refundSessions, orderLookupSessions, cardSessions, serviceSessions,
    manualStockDeleteSessions, manualAiServiceDeleteSessions, providerSessions,
    orderSessions, accountAdminSessions, adminLookupSessions, adminManagementSessions, resellerApiAdminSessions,
    toolAdminSessions, freeToolAdminSessions, toolPurchaseSessions, mandatorySubscriptionSessions, rechargeSessions, depositAmountReviewSessions, contestEntrySessions, contestAdminSessions,
    waitingForReward, waitingForMarkup, waitingForGameMarkup, waitingForDigitalMarkup,
    waitingForAiMarkup, waitingForBroadcast, geminiCredentialSessions, assistantTextSessions,
    ordersChannelInputSessions, ordersChannelMessageSessions, currencyAdminSessions, supportAdminSessions, activationChannelInputSessions,
];
// ÙŠÙ…ÙƒÙ† ÙˆØ¶Ø¹ Ù‚Ø§Ø¹Ø¯Ø© Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª Ø®Ø§Ø±Ø¬ Ù…Ø¬Ù„Ø¯ Ø§Ù„ÙƒÙˆØ¯ Ø­ØªÙ‰ Ù„Ø§ ØªØ³ØªØ¨Ø¯Ù„Ù‡Ø§ ØªØ­Ø¯ÙŠØ«Ø§Øª Ø§Ù„Ø¨ÙˆØª.
const storePath = process.env.DATA_FILE_PATH?.trim() ? resolve(process.env.DATA_FILE_PATH.trim()) : new URL("./standalone-data.json", import.meta.url).pathname;
mkdirSync(dirname(storePath), { recursive: true });
const storeBackupPath = `${storePath}.bak`;
const configuredStoreBackupIntervalMs = Number(process.env.STORE_BACKUP_INTERVAL_MS ?? 600_000);
const STORE_BACKUP_INTERVAL_MS = Number.isFinite(configuredStoreBackupIntervalMs) ? Math.max(60_000, configuredStoreBackupIntervalMs) : 600_000;
let lastStoreBackupAt = 0;
const initialStore = { schemaVersion: 2, adminIds: [], users: {}, reward: 0, rewardUsd: 0.10, markupPercent: 0, gameMarkupPercent: 0, digitalMarkupPercent: 0, aiMarkupPercent: 0, providerPriceOnlyInitialized: true, giftCards: {}, services: [], providers: [], tools: [], freeTools: [], toolOrders: [], requiredChannels: [], mandatorySubscriptionEnabled: false, mandatorySubscriptionTitle: "ğŸ”’ï¸™Ø§Ø´ØªØ±Ø§Ùƒ Ø¥Ø¬Ø¨Ø§Ø±ÙŠ", mandatorySubscriptionText: "âš ï¸ï¸™Ø¹Ø°Ø±Ø§Ù‹ØŒ Ù„Ø§ ÙŠÙ…ÙƒÙ†Ùƒ Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø§Ù„Ø¨ÙˆØª Ø¥Ù„Ø§ Ø¨Ø¹Ø¯ Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ ÙÙŠ Ø§Ù„Ù‚Ù†ÙˆØ§Øª Ø§Ù„ØªØ§Ù„ÙŠØ©:", mandatoryJoinButtonText: "ğŸ“¢ Ø§Ù†Ø¶Ù… Ø¥Ù„Ù‰", mandatoryVerifyButtonText: "âœ… ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ", mainMenuSections: {}, orders: [], balanceLogs: [], depositRequests: [], adminStatsResetAt: "", adminStatsResetUserCount: 0, southPaymentMethod: null, binancePaymentDestinations: {}, contest: { active: false, title: "Ù‚Ø­Ø·Ø§Ù† Ø¨Ù„Ø§Ø³", prizeText: "", channelId: "", channelUrl: "", participants: [], voters: {} } };
// Ø£Ø³Ø¹Ø§Ø± Ø§Ù„ØµØ±Ù Ù…Ø·Ù„ÙˆØ¨Ø© Ø£Ø«Ù†Ø§Ø¡ Ø¥Ø¹Ø§Ø¯Ø© Ø­Ø³Ø§Ø¨ Ø£Ø³Ø¹Ø§Ø± Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø¹Ù†Ø¯ ØªØ­Ù…ÙŠÙ„ Ù‚Ø§Ø¹Ø¯Ø© Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª.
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
            console.error(`Ù‚Ø§Ø¹Ø¯Ø© Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª ØªØ§Ù„ÙØ© Ø£Ùˆ ØºÙŠØ± Ù‚Ø§Ø¨Ù„Ø© Ù„Ù„Ù‚Ø±Ø§Ø¡Ø©: ${candidate}`, error instanceof Error ? error.message : error);
        }
    }
    return structuredClone(initialStore);
}
let store = loadStore();
hydrateProviderCredentials(store.providers, token);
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
    if (storedBinancePayCredentials()) return "Ù…Ø¶Ø§ÙØ© ÙˆÙ…Ø´ÙÙ‘Ø±Ø© Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ";
    if (String(process.env.BINANCE_API_KEY ?? "").trim() && String(process.env.BINANCE_API_SECRET ?? "").trim()) return "Ù…Ø¶Ø§ÙØ© Ù…Ù† Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª Ø§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©";
    if (store.binancePayCredentialsEncrypted) return "Ù…Ø­ÙÙˆØ¸Ø© Ù„ÙƒÙ† ØªØ¹Ø°Ø±Øª Ù‚Ø±Ø§Ø¡ØªÙ‡Ø§Ø› Ø£Ø¹Ø¯ Ø¥Ø¯Ø®Ø§Ù„Ù‡Ø§ Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ";
    return "ØºÙŠØ± Ù…Ø¶Ø§ÙØ©";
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
    if (storedTronNetworkSettings()) return "Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª TRON Ù…Ø­ÙÙˆØ¸Ø© ÙˆÙ…Ø´ÙÙ‘Ø±Ø© Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ";
    if (String(process.env.TRONGRID_API_KEY ?? "").trim() || String(process.env.TRON_RPC_URL ?? "").trim()) return "Ù…Ø¶Ø§ÙØ© Ù…Ù† Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª Ø§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©";
    if (store.tronNetworkSettingsEncrypted) return "Ø¥Ø¹Ø¯Ø§Ø¯ Ù…Ø­ÙÙˆØ¸ Ù„ÙƒÙ† ØªØ¹Ø°Ø±Øª Ù‚Ø±Ø§Ø¡ØªÙ‡Ø› Ø£Ø¹Ø¯ Ø¥Ø¯Ø®Ø§Ù„Ù‡ Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ";
    return "Ø§Ù„Ù†Ù‚Ø·Ø© Ø§Ù„Ø¹Ø§Ù…Ø© Ù…ÙØ¹Ù‘Ù„Ø©Ø› Ø§Ù„Ù…ÙØªØ§Ø­ Ø§Ø®ØªÙŠØ§Ø±ÙŠ";
}
function bscNetworkSettingsSource() {
    if (storedBscNetworkSettings()?.rpcUrl) return "Ø±Ø§Ø¨Ø· RPC Ù…Ø®ØµØµ Ù…Ø­ÙÙˆØ¸ ÙˆÙ…Ø´ÙÙ‘Ø± Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ";
    if (String(process.env.BSC_RPC_URL ?? "").trim()) return "Ø±Ø§Ø¨Ø· RPC Ù…Ø¶Ø§Ù Ù…Ù† Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª Ø§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©";
    if (store.bscNetworkSettingsEncrypted) return "Ø¥Ø¹Ø¯Ø§Ø¯ Ù…Ø­ÙÙˆØ¸ Ù„ÙƒÙ† ØªØ¹Ø°Ø±Øª Ù‚Ø±Ø§Ø¡ØªÙ‡Ø› Ø£Ø¹Ø¯ Ø¥Ø¯Ø®Ø§Ù„ Ø±Ø§Ø¨Ø· RPC Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ";
    return "Ù†Ù‚Ø·Ø© BNB Smart Chain Ø§Ù„Ø¹Ø§Ù…Ø© Ø§Ù„Ø§ÙØªØ±Ø§Ø¶ÙŠØ©";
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
    if (storedGeminiApiKey()) return "Ù…Ø¶Ø§ÙØ© ÙˆÙ…Ø´ÙÙ‘Ø±Ø© Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ";
    if (String(process.env.GEMINI_API_KEY ?? "").trim()) return "Ù…Ø¶Ø§ÙØ© Ù…Ù† Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª Ø§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©";
    if (store.geminiApiCredentialsEncrypted) return "Ù…Ø­ÙÙˆØ¸Ø© Ù„ÙƒÙ† ØªØ¹Ø°Ø±Øª Ù‚Ø±Ø§Ø¡ØªÙ‡Ø§Ø› Ø£Ø¹Ø¯ Ø¥Ø¯Ø®Ø§Ù„Ù‡Ø§ Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ";
    return "ØºÙŠØ± Ù…Ø¶Ø§ÙØ©";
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
// Ø£Ø³Ø¹Ø§Ø± Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª ÙˆØ§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ø±Ù‚Ù…ÙŠØ© ØªÙØ¹Ø±Ø¶ ÙƒÙ…Ø§ ÙŠØ±Ø³Ù„Ù‡Ø§ Ø§Ù„Ù…Ø²ÙˆØ¯ØŒ Ø¨Ù„Ø§ Ø²ÙŠØ§Ø¯Ø©.
// Ù…Ø³Ø§Ø± MegaTec ÙŠØ¹ØªÙ…Ø¯ Ø¹Ù„Ù‰ Basic Auth ÙˆØ¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø®Ø¯Ù…Ø© ÙÙ‚Ø· Ø¨Ø¹Ø¯ Ø¥Ù„ØºØ§Ø¡ Ø­Ù…Ø§ÙŠØ© IP.
store.digitalMarkupPercent ??= 0;
store.aiMarkupPercent ??= 0;
// ØªØµÙÙŠØ± Ù‡ÙˆØ§Ù…Ø´ Ø§Ù„Ù…Ø²Ø§Ù…Ù†Ø© Ø§Ù„Ù‚Ø¯ÙŠÙ…Ø© Ù…Ø±Ø© ÙˆØ§Ø­Ø¯Ø©Ø› Ø§Ù„Ø£Ø³Ø¹Ø§Ø± ØªØ¨Ø¯Ø£ Ø¨ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆØ¯.
const legacyProviderPriceMigrationApplied = resetLegacyProviderMarkups(store);
store.users ??= {};
store.contest ??= { active: false, title: "Ù‚Ø­Ø·Ø§Ù† Ø¨Ù„Ø§Ø³", channelId: "", channelUrl: "", participants: [], voters: {} };
store.contest.active = Boolean(store.contest.active);
store.contest.title = String(store.contest.title ?? "Ù‚Ø­Ø·Ø§Ù† Ø¨Ù„Ø§Ø³");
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
// Ø§Ù„Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ø¬Ø¯ÙŠØ¯Ø© ÙˆØ§Ù„Ù‚Ø¯ÙŠÙ…Ø© Ø§Ù„ØªÙŠ Ù„Ù… ØªØ­Ø¯Ø¯ Ø¹Ù…Ù„Ø© ØªØ³ØªØ®Ø¯Ù… Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§ÙØªØ±Ø§Ø¶ÙŠÙ‹Ø§.
// Ø§Ù„Ø£Ø±ØµØ¯Ø© Ø§Ù„Ø¯Ø§Ø®Ù„ÙŠØ© Ù…Ø­ÙÙˆØ¸Ø© Ø¨Ù‚Ø§Ø¹Ø¯Ø© Ø§Ù„Ø±ÙŠØ§Ù„ Ø§Ù„Ø¬Ù†ÙˆØ¨ÙŠØŒ Ù„Ø°Ù„Ùƒ Ù„Ø§ Ù†ØºÙŠÙ‘Ø± Ù‚ÙŠÙ…Ø© Ø§Ù„Ø±ØµÙŠØ¯.
function normalizeCurrency(currency) {
    const value = currency ?? {};
    const currencies = { USD: { label: "Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ ğŸ‡ºğŸ‡¸", symbol: "$" }, YER_NORTH: { label: "Ø±ÙŠØ§Ù„ ÙŠÙ…Ù†ÙŠ / Ø´Ù…Ø§Ù„ ğŸ‡¾ğŸ‡ª", symbol: "ï·¼Ø´" }, YER_SOUTH: { label: "Ø±ÙŠØ§Ù„ ÙŠÙ…Ù†ÙŠ / Ø¬Ù†ÙˆØ¨ ğŸ‡¾ğŸ‡ª", symbol: "ï·¼Ø¬" }, SAR: { label: "Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ ğŸ‡¸ğŸ‡¦", symbol: "Ø±.Ø³" } };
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
store.mandatorySubscriptionTitle ??= "ğŸ”’ï¸™Ø§Ø´ØªØ±Ø§Ùƒ Ø¥Ø¬Ø¨Ø§Ø±ÙŠ";
store.mandatorySubscriptionText ??= "âš ï¸ï¸™Ø¹Ø°Ø±Ø§Ù‹ØŒ Ù„Ø§ ÙŠÙ…ÙƒÙ†Ùƒ Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø§Ù„Ø¨ÙˆØª Ø¥Ù„Ø§ Ø¨Ø¹Ø¯ Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ ÙÙŠ Ø§Ù„Ù‚Ù†ÙˆØ§Øª Ø§Ù„ØªØ§Ù„ÙŠØ©:";
store.mandatoryJoinButtonText ??= "ğŸ“¢ Ø§Ù†Ø¶Ù… Ø¥Ù„Ù‰";
store.mandatoryVerifyButtonText ??= "âœ… ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ";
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
        console.warn("ØªØ¹Ø°Ø± Ø¶Ø¨Ø· Ø£Ø°ÙˆÙ†Ø§Øª Ù…Ù„ÙØ§Øª Ù‚Ø§Ø¹Ø¯Ø© Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª:", error instanceof Error ? error.message : error);
    }
    renameSync(tempPath, storePath);
    const saveDurationMs = Date.now() - saveStartedAt;
    if (saveDurationMs >= 100)
        console.warn(`[Store save] slow save: ${saveDurationMs}ms, ${Buffer.byteLength(snapshot)} bytes, backup=${backupCreated}`);
}
// Ù„Ø§ ØªØªÙ… Ø¥Ø¶Ø§ÙØ© Ø£ÙŠ Ù…Ø²ÙˆØ¯ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ù…Ù† Ù…ØªØºÙŠØ±Ø§Øª Ø§Ù„Ø¨ÙŠØ¦Ø©Ø› Ø§Ù„Ø¥Ø¶Ø§ÙØ© ØªØªÙ… ÙŠØ¯ÙˆÙŠÙ‹Ø§ Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø© ÙÙ‚Ø·.
function roundServicePrice(value) { return Math.round((value + Number.EPSILON) * 10000) / 10000; }
function roundMoney(value) { return Math.round((value + Number.EPSILON) * 100) / 100; }
function logBalance(userId, amount, direction, reason, adminId, notifyUser = true) { store.balanceLogs.push({ id: (store.balanceLogs.at(-1)?.id ?? 0) + 1, userId, amount: roundMoney(amount), direction, reason, adminId, createdAt: new Date().toISOString(), notifyUser }); }
function adminUserText(userId) { const user = getUser(userId); const orders = store.orders.filter(order => order.userId === userId); const currency = user.currency?.symbol ?? "ï·¼Ø¬"; return `ğŸ‘¤ Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù… ${accountCode(userId)}\nğŸ†” ID: ${userId}\nğŸ’° Ø§Ù„Ø±ØµÙŠØ¯: ${formatCurrency(displayAmount(user.balance, user), 4)}${currency}\nğŸ’¸ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ø¥Ù†ÙØ§Ù‚: ${formatCurrency(displayAmount(user.spending, user), 4)}${currency}\nâ†©ï¸ Ø§Ù„Ù…Ø³ØªØ±Ø¬Ø¹: ${formatCurrency(displayAmount(user.refunded, user), 4)}${currency}\nğŸ“¦ Ø¹Ø¯Ø¯ Ø§Ù„Ø·Ù„Ø¨Ø§Øª: ${orders.length}\nğŸš« Ø§Ù„Ø­Ø§Ù„Ø©: ${user.banned ? "Ù…Ø­Ø¸ÙˆØ±" : "Ù†Ø´Ø·"}`; }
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
        : "Ø¨Ø¯Ø§ÙŠØ© Ø§Ù„Ø³Ø¬Ù„Ø§Øª";
    const usersCount = hasReset
        ? usersSinceStatisticsReset(Object.keys(store.users).length, store.adminStatsResetUserCount)
        : Object.keys(store.users).length;
    const usersLabel = hasReset ? "Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ÙˆÙ† Ø§Ù„Ø¬Ø¯Ø¯ Ù…Ù†Ø° Ø§Ù„ØªØµÙÙŠØ±" : "Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ÙˆÙ†";
    return `ğŸ“Š Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª Ø§Ù„Ø¨ÙˆØª\n\nğŸ•’ Ø§Ù„Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª ${hasReset ? "Ù…Ù†Ø°" : "Ù…Ù†"}: ${period}\nğŸ’± Ø¹Ù…Ù„Ø© Ø§Ù„Ø¹Ø±Ø¶: ${currency.label}\nğŸ‘¥ ${usersLabel}: ${usersCount}\nğŸ“¦ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ø·Ù„Ø¨Ø§Øª: ${stats.total}\nâœ… Ù…ÙƒØªÙ…Ù„Ø©: ${stats.completed}\nâŒ Ù…Ù„ØºØ§Ø©: ${stats.cancelled}\nâš ï¸ ÙØ§Ø´Ù„Ø©: ${stats.failed}\nâ³ Ù‚ÙŠØ¯ Ø§Ù„ØªÙ†ÙÙŠØ°: ${stats.pending}\nğŸ§© Ø·Ù„Ø¨Ø§Øª Ù…Ø±ØªØ¨Ø·Ø© Ø¨Ù…Ø²ÙˆÙ‘Ø¯: ${stats.providerOrders} Ø¹Ø¨Ø± ${stats.providerCount} Ù…Ø²ÙˆÙ‘Ø¯\n\nğŸ’¸ Ù…Ø¨ÙŠØ¹Ø§Øª Ø§Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù…ÙƒØªÙ…Ù„Ø© ØºÙŠØ± Ø§Ù„Ù…Ø³ØªØ±Ø¬Ø¹Ø©: ${adminStatsMoney(stats.completedSales)}\nâ†©ï¸ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ù…Ø¨Ø§Ù„Øº Ø§Ù„Ù…Ø³ØªØ±Ø¬Ø¹Ø©: ${adminStatsMoney(stats.refunded)}\nğŸ¦ ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ù„Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù…ÙƒØªÙ…Ù„Ø©: ${adminStatsMoney(stats.completedProviderCost)}\nğŸ“ˆ Ø§Ù„Ø±Ø¨Ø­ Ø§Ù„ØªÙ‚Ø¯ÙŠØ±ÙŠ Ù„Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù…ÙƒØªÙ…Ù„Ø©: ${adminStatsMoney(stats.estimatedProfit)}\n\nØ§Ù„Ø±Ø¨Ø­ ØªÙ‚Ø¯ÙŠØ±ÙŠ ÙˆÙŠÙØ­Ø³Ø¨ Ù…Ù† Ø§Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù…ÙƒØªÙ…Ù„Ø© ÙÙ‚Ø· Ø¨Ø¹Ø¯ Ø®ØµÙ… ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ù…Ø³Ø¬Ù„Ø©. ÙŠÙØ­Ø°Ù Ø³Ø¬Ù„ Ø§Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù†Ø´Ø· Ø¹Ù†Ø¯ Ø§Ù„ØªØ£ÙƒÙŠØ¯ØŒ ÙˆØªØ¨Ù‚Ù‰ Ø£Ø±ØµØ¯Ø© Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ÙŠÙ† ÙˆØ³Ø¬Ù„ Ø­Ø±ÙƒØ§Øª Ø§Ù„Ø±ØµÙŠØ¯ Ù…Ø­ÙÙˆØ¸Ø©.`;
}
function adminFinanceDashboardText() {
    const dashboard = buildFinanceDashboard({ orders: adminStatsOrders(), services: store.services, getProviderCost: adminStatsProviderCost, now: new Date(), timeZone: "Asia/Riyadh" });
    const s = stats => `âœ… ${stats.completed} Ù…ÙƒØªÙ…Ù„ | ğŸ’¸ Ù…Ø¨ÙŠØ¹Ø§Øª ${adminStatsMoney(stats.completedSales)} | ğŸ¦ ØªÙƒÙ„ÙØ© ${adminStatsMoney(stats.completedProviderCost)} | ğŸ“ˆ Ø±Ø¨Ø­ ${adminStatsMoney(stats.estimatedProfit)}`;
    const delta = (current, previous) => {
        const difference = Number(current.estimatedProfit) - Number(previous.estimatedProfit);
        return `${difference >= 0 ? "â†‘ +" : "â†“ âˆ’"}${adminStatsMoney(Math.abs(difference))}`;
    };
    const providers = store.providers;
    const healthy = providers.filter(provider => provider.healthStatus === "healthy").length;
    const unavailable = providers.filter(provider => provider.healthStatus === "unavailable").length;
    const untested = Math.max(0, providers.length - healthy - unavailable);
    const lowBalance = providers.filter(provider => provider.lowBalanceAlertActive === true).length;
    const blockedServices = store.services.filter(service => service.lossProtectionBlocked === true).length;
    const top = dashboard.topServices.length ? dashboard.topServices.slice(0, 3).map((item, index) => `${index + 1}. ${escapeHtml(item.serviceName.slice(0, 70))} â€” Ø±Ø¨Ø­ ${adminStatsMoney(item.profit)} (${item.orders} Ø·Ù„Ø¨)`).join("\n") : "Ù„Ø§ ØªÙˆØ¬Ø¯ Ø·Ù„Ø¨Ø§Øª Ù…ÙƒØªÙ…Ù„Ø© ØºÙŠØ± Ù…Ø³ØªØ±Ø¬Ø¹Ø© Ù‡Ø°Ø§ Ø§Ù„Ø´Ù‡Ø±.";
    return `ğŸ“ˆ Ù„ÙˆØ­Ø© Ø§Ù„Ø£Ø±Ø¨Ø§Ø­ Ø§Ù„Ù…Ø¨Ø§Ø´Ø±Ø©\nğŸ•’ ØªØ¹ØªÙ…Ø¯ Ø§Ù„ÙŠÙˆÙ… ÙˆØ§Ù„Ø´Ù‡Ø± Ø¹Ù„Ù‰ ØªÙˆÙ‚ÙŠØª Ø§Ù„Ø±ÙŠØ§Ø¶\nğŸ’± Ø¹Ù…Ù„Ø© Ø§Ù„Ø¹Ø±Ø¶: ${normalizeCurrency({ code: store.adminStatsCurrency ?? "YER_SOUTH" }).label}\n\nğŸ“… Ø§Ù„ÙŠÙˆÙ… ${dashboard.today.key}\n${s(dashboard.today.stats)}\nÙ…Ù‚Ø§Ø±Ù†Ø© Ø¨Ø£Ù…Ø³ ${dashboard.today.previous.key}: ${delta(dashboard.today.stats, dashboard.today.previous.stats)}\n\nğŸ—“ Ø§Ù„Ø´Ù‡Ø± ${dashboard.month.key}\n${s(dashboard.month.stats)}\nÙ…Ù‚Ø§Ø±Ù†Ø© Ø¨Ø§Ù„Ø´Ù‡Ø± Ø§Ù„Ø³Ø§Ø¨Ù‚ ${dashboard.month.previous.key}: ${delta(dashboard.month.stats, dashboard.month.previous.stats)}\n\nğŸ† Ø£Ø¹Ù„Ù‰ Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø±Ø¨Ø­Ù‹Ø§ Ù‡Ø°Ø§ Ø§Ù„Ø´Ù‡Ø±\n${top}\n\nğŸ”Œ ØµØ­Ø© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ÙŠÙ†: âœ… ${healthy} Ù…ØªØµÙ„ | ğŸš¨ ${unavailable} ØºÙŠØ± Ù…ØªØ§Ø­ | â³ ${untested} Ù„Ù… ÙŠÙÙØ­Øµ | âš ï¸ ${lowBalance} Ø±ØµÙŠØ¯ Ù…Ù†Ø®ÙØ¶\nğŸ›‘ Ø®Ø¯Ù…Ø§Øª Ù…Ø­Ø¬ÙˆØ¨Ø© Ù„Ø­Ù…Ø§ÙŠØ© Ø§Ù„Ø±Ø¨Ø­: ${blockedServices}\n\nØ§Ù„Ø±Ø¨Ø­ Ù„Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù…ÙƒØªÙ…Ù„Ø© ØºÙŠØ± Ø§Ù„Ù…Ø³ØªØ±Ø¬Ø¹Ø© ÙÙ‚Ø·ØŒ Ø¨Ø§Ø³ØªØ®Ø¯Ø§Ù… ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ù…Ø³Ø¬Ù„Ø©.`;
}
function adminFinanceDashboardKeyboard() {
    return { inline_keyboard: [[{ text: "ğŸ”„ ÙØ­Øµ ØµØ­Ø© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ÙŠÙ† Ø§Ù„Ø¢Ù†", callback_data: "provider_health_check" }], [{ text: "ğŸ“„ ØªÙ‚Ø±ÙŠØ± Ø§Ù„Ø´Ù‡Ø± PDF", callback_data: "admin_stats_monthly_report" }], [{ text: "ğŸ”— Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ÙŠÙ†", callback_data: "provider_list" }], [{ text: "ğŸ”™ Ø§Ù„Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª", callback_data: "admin_stats" }]] };
}
function adminStatsKeyboard(userId) {
    const current = normalizeCurrency({ code: store.adminStatsCurrency ?? "YER_SOUTH" });
    const rows = [[{ text: "ğŸ“ˆ Ù„ÙˆØ­Ø© Ø£Ø±Ø¨Ø§Ø­ Ø§Ù„ÙŠÙˆÙ… ÙˆØ§Ù„Ø´Ù‡Ø±", callback_data: "admin_stats_live" }], [{ text: "ğŸ“„ ØªÙ‚Ø±ÙŠØ± Ø´Ù‡Ø±ÙŠ PDF", callback_data: "admin_stats_monthly_report" }], [{ text: "ğŸ’³ ØªÙ‚Ø±ÙŠØ± Ø¹Ù…Ù„ÙŠØ§Øª Ø§Ù„Ø´Ø­Ù†", callback_data: "admin_stats_recharge_report" }], [{ text: "ğŸ“‚ Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª Ø§Ù„Ø£Ù‚Ø³Ø§Ù…", callback_data: "admin_stats_sections" }], [{ text: "ğŸ§© ØªÙØ§ØµÙŠÙ„ ÙƒÙ„ Ù…Ø²ÙˆÙ‘Ø¯", callback_data: "admin_stats_providers" }], [{ text: `ğŸ’± ØªØºÙŠÙŠØ± Ø§Ù„Ø¹Ù…Ù„Ø© (Ø§Ù„Ø­Ø§Ù„ÙŠØ©: ${current.symbol})`, callback_data: "admin_stats_currency" }], [{ text: "ğŸ”„ ØªØ­Ø¯ÙŠØ« Ø§Ù„Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª", callback_data: "admin_stats" }]];
    if (isOwner(userId)) rows.push([{ text: "ğŸ§¹ Ø¥Ø¹Ø§Ø¯Ø© ØªØ¹ÙŠÙŠÙ† Ø§Ù„Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª", callback_data: "admin_stats_reset" }]);
    rows.push([{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]);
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
    const scope = report.monthKey ? `Ø´Ù‡Ø± ${report.monthLabel} (ØªÙˆÙ‚ÙŠØª Ø§Ù„Ø±ÙŠØ§Ø¶)` : "ÙƒØ§Ù…Ù„ Ø§Ù„Ø³Ø¬Ù„ Ø§Ù„Ù…Ø­ÙÙˆØ¸";
    const currencyRows = report.currencies.map(item =>
        `â€¢ ${escapeHtml(item.label)}: âœ… ${item.counts.approved} (${formatNumber(item.amounts.approved, 2)}) | â³ ${item.counts.pending} (${formatNumber(item.amounts.pending, 2)}) | âŒ ${item.counts.rejected} (${formatNumber(item.amounts.rejected, 2)})`
    ).join("\n") || "Ù„Ø§ ØªÙˆØ¬Ø¯ Ù…Ø¨Ø§Ù„Øº Ù…Ø³Ø¬Ù„Ø©.";
    const methodRows = report.methods.slice(0, 10).map(item =>
        `â€¢ ${escapeHtml(String(item.label).slice(0, 36))} â€” Ù…Ù‚Ø¨ÙˆÙ„ ${item.counts.approved} | Ù…Ø¹Ù„Ù‘Ù‚ ${item.counts.pending} | Ù…Ø±ÙÙˆØ¶ ${item.counts.rejected}`
    ).join("\n") || "Ù„Ø§ ØªÙˆØ¬Ø¯ Ø·Ø±Ù‚ Ø¯ÙØ¹ Ù…Ø³Ø¬Ù„Ø©.";
    const pageRows = report.requests.slice(safePage * pageSize, (safePage + 1) * pageSize).map(item => {
        let date = "ØºÙŠØ± Ù…ØªÙˆÙØ±";
        const parsed = new Date(item.createdAt);
        if (Number.isFinite(parsed.getTime())) date = new Intl.DateTimeFormat("ar-SA", { timeZone: "Asia/Riyadh", dateStyle: "short", timeStyle: "short" }).format(parsed);
        const amountText = item.receiptAmount !== null && Math.round(item.receiptAmount * 10_000) !== Math.round(item.amount * 10_000)
            ? `Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ ${formatNumber(item.amount, 4)}ØŒ Ø§Ù„Ø³Ù†Ø¯ ${formatNumber(item.receiptAmount, 4)} ${escapeHtml(item.currencyCode)}`
            : `${formatNumber(item.amount, 4)} ${escapeHtml(item.currencyCode)}`;
        return `#${escapeHtml(String(item.id))} Â· ${escapeHtml(item.userLabel)} Â· ${escapeHtml(String(item.methodLabel).slice(0, 30))}\n   ${date} Â· ${amountText} Â· ${item.statusLabel}`;
    }).join("\n") || "Ù„Ø§ ØªÙˆØ¬Ø¯ Ø¹Ù…Ù„ÙŠØ§Øª Ø´Ø­Ù† ÙÙŠ Ù‡Ø°Ù‡ Ø§Ù„ÙØªØ±Ø©.";
    return `ğŸ’³ ØªÙ‚Ø±ÙŠØ± Ø¹Ù…Ù„ÙŠØ§Øª Ø´Ø­Ù† Ø§Ù„Ø±ØµÙŠØ¯\nğŸ“… Ø§Ù„Ù†Ø·Ø§Ù‚: ${scope}\nğŸ“„ ØµÙØ­Ø© ${safePage + 1} Ù…Ù† ${pageCount}\n\nğŸ“¦ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ø¹Ù…Ù„ÙŠØ§Øª: ${report.counts.total}\nâœ… ØªÙ… Ø´Ø­Ù†Ù‡Ø§: ${report.counts.approved}\nâ³ Ù‚ÙŠØ¯ Ø§Ù„Ù…Ø±Ø§Ø¬Ø¹Ø©/Ø§Ù„ØªØ£ÙƒÙŠØ¯: ${report.counts.pending}\nâŒ Ù…Ø±ÙÙˆØ¶Ø©/ÙØ´Ù„ ØªØ­Ù‚Ù‚: ${report.counts.rejected}\nâ– Ø­Ø§Ù„Ø§Øª Ø£Ø®Ø±Ù‰: ${report.counts.other}\nğŸ’° Ø§Ù„Ø±ØµÙŠØ¯ Ø§Ù„Ù…Ù‚Ø¨ÙˆÙ„ Ø§Ù„Ù…ÙƒØ§ÙØ¦ Ø¨Ø¹Ù…Ù„Ø© Ø§Ù„Ø¹Ø±Ø¶: ${adminStatsMoney(report.approvedBaseAmount)}\n\nğŸ’± Ø§Ù„Ù…Ø¨Ø§Ù„Øº Ø­Ø³Ø¨ Ø¹Ù…Ù„ØªÙ‡Ø§ Ø§Ù„Ø£ØµÙ„ÙŠØ© (Ù„Ø§ ØªÙØ¬Ù…Ø¹ Ø§Ù„Ø¹Ù…Ù„Ø§Øª Ø§Ù„Ù…Ø®ØªÙ„ÙØ©):\n${currencyRows}\n\nğŸ¦ Ø­Ø³Ø¨ Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹:\n${methodRows}\n\nğŸ§¾ ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø¹Ù…Ù„ÙŠØ§Øª ÙÙŠ Ù‡Ø°Ù‡ Ø§Ù„ØµÙØ­Ø©:\n${pageRows}\n\nØªÙ†Ø¨ÙŠÙ‡: Ø§Ù„Ø´Ø­Ù† Ø±ØµÙŠØ¯ ÙŠÙˆØ¯Ø¹Ù‡ Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ØŒ ÙˆÙ„ÙŠØ³ Ù…Ø¨ÙŠØ¹Ø§Øª Ø£Ùˆ Ø£Ø±Ø¨Ø§Ø­Ù‹Ø§ Ù„Ù„Ø¨ÙˆØª. Ø§Ù„ØªÙ‚Ø±ÙŠØ± Ù„Ø§ ÙŠØºÙŠÙ‘Ø± Ø§Ù„Ø£Ø±ØµØ¯Ø© Ø£Ùˆ Ø³Ø¬Ù„Ø§ØªÙ‡Ø§.`;
}
function adminRechargeReportKeyboard(report, scope, page = 0) {
    const pageSize = 6;
    const pageCount = Math.max(1, Math.ceil(report.requests.length / pageSize));
    const safePage = Math.max(0, Math.min(pageCount - 1, Number(page) || 0));
    const prefix = scope === "all" ? "all" : "month";
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `admin_stats_recharge_page_${prefix}_${safePage - 1}` });
    if (safePage + 1 < pageCount) navigation.push({ text: "Ø§Ù„ØªØ§Ù„ÙŠ â¡ï¸", callback_data: `admin_stats_recharge_page_${prefix}_${safePage + 1}` });
    return { inline_keyboard: [[{ text: "ğŸ“… Ù‡Ø°Ø§ Ø§Ù„Ø´Ù‡Ø±", callback_data: "admin_stats_recharge_report" }, { text: "ğŸ“š ÙƒØ§Ù…Ù„ Ø§Ù„Ø³Ø¬Ù„", callback_data: "admin_stats_recharge_all" }], ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”„ ØªØ­Ø¯ÙŠØ«", callback_data: prefix === "all" ? "admin_stats_recharge_all" : "admin_stats_recharge_report" }], [{ text: "ğŸ”™ Ø§Ù„Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª", callback_data: "admin_stats" }]] };
}
function adminStatsSectionsKeyboard() {
    const platforms = [...new Set([...store.services.map(service => String(service.platform ?? "other")), ...store.orders.map(order => String(order.platform ?? store.services.find(service => String(service.id) === String(order.serviceId))?.platform ?? "other"))])].sort();
    const rows = platforms.map(platform => [{ text: `ğŸ“ ${servicePlatformLabel(platform).replace(/^-\s*/, "").slice(0, 50)}`, callback_data: `admin_stats_section_${encodeURIComponent(platform)}` }]);
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ø§Ù„Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª", callback_data: "admin_stats" }]] };
}
function adminStatsProvidersKeyboard(page = 0) {
    const providers = [...store.providers].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const pageSize = 20;
    const totalPages = Math.max(1, Math.ceil(providers.length / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, Number(page) || 0));
    const visible = providers.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(provider => [{ text: `ğŸ§© ${String(provider.name ?? `Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ #${provider.id}`).slice(0, 48)}`, callback_data: `admin_stats_provider_${provider.id}` }]);
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `admin_stats_providers_page_${safePage - 1}` });
    if (safePage + 1 < totalPages) navigation.push({ text: "Ø§Ù„ØªØ§Ù„ÙŠ â¡ï¸", callback_data: `admin_stats_providers_page_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”™ Ø§Ù„Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª", callback_data: "admin_stats" }]] };
}
function adminStatsDetailText(title, stats) {
    return `ğŸ“Š ${escapeHtml(title)}\n\nğŸ“¦ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ø·Ù„Ø¨Ø§Øª: ${stats.total}\nâœ… Ù…ÙƒØªÙ…Ù„Ø©: ${stats.completed}\nâŒ Ù…Ù„ØºØ§Ø©: ${stats.cancelled}\nâš ï¸ ÙØ§Ø´Ù„Ø©: ${stats.failed}\nâ³ Ù‚ÙŠØ¯ Ø§Ù„ØªÙ†ÙÙŠØ°: ${stats.pending}\nğŸ§© Ø§Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù…Ø±ØªØ¨Ø·Ø© Ø¨Ù…Ø²ÙˆÙ‘Ø¯: ${stats.providerOrders} | Ø¹Ø¯Ø¯ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ÙŠÙ†: ${stats.providerCount}\n\nğŸ’¸ Ù…Ø¨ÙŠØ¹Ø§Øª Ø§Ù„Ù…ÙƒØªÙ…Ù„Ø© ØºÙŠØ± Ø§Ù„Ù…Ø³ØªØ±Ø¬Ø¹Ø©: ${adminStatsMoney(stats.completedSales)}\nğŸ¦ ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ù„Ù„Ù…ÙƒØªÙ…Ù„Ø©: ${adminStatsMoney(stats.completedProviderCost)}\nğŸ“ˆ Ø§Ù„Ø±Ø¨Ø­ Ø§Ù„ØªÙ‚Ø¯ÙŠØ±ÙŠ: ${adminStatsMoney(stats.estimatedProfit)}\n\nØ§Ù„Ø±Ø¨Ø­ ØªÙ‚Ø¯ÙŠØ±ÙŠ Ù„Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù…ÙƒØªÙ…Ù„Ø© Ø¨Ø¹Ø¯ Ø®ØµÙ… ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ù…Ø³Ø¬Ù„Ø©.`;
}
function adminStatsCurrencyKeyboard() {
    const currencies = [["YER_SOUTH", "ï·¼Ø¬ ÙŠÙ…Ù†ÙŠ / Ø¬Ù†ÙˆØ¨"], ["YER_NORTH", "ï·¼Ø´ ÙŠÙ…Ù†ÙŠ / Ø´Ù…Ø§Ù„"], ["SAR", "Ø±.Ø³ Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ"], ["USD", "$ Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ"]];
    return { inline_keyboard: [...currencies.map(([code, label]) => [{ text: label, callback_data: `admin_stats_currency_${code}` }]), [{ text: "ğŸ”™ Ø§Ù„Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª", callback_data: "admin_stats" }]] };
}
function adminOrderText(order) { const service = store.services.find(item => item.id === order.serviceId); const calculatedCost = service ? providerCostForService(service, Number(order.quantity ?? 0)) : 0; const providerCost = order.providerCost ?? (Number.isFinite(calculatedCost) ? calculatedCost : 0); const profit = order.cost - providerCost; return `ğŸ“‹ Ø§Ù„Ø·Ù„Ø¨ #${order.id}\nğŸ‘¤ Ø§Ù„Ø­Ø³Ø§Ø¨: ${accountCode(order.userId)} (${order.userId})\nğŸ› Ø§Ù„Ø®Ø¯Ù…Ø©: ${service?.name ?? "ØºÙŠØ± Ù…ÙˆØ¬ÙˆØ¯Ø©"}\nâ³ Ø§Ù„Ø­Ø§Ù„Ø©: ${order.status}\nğŸ”¢ Ø§Ù„ÙƒÙ…ÙŠØ©: ${order.quantity}\nğŸ’µ Ø³Ø¹Ø± Ø§Ù„Ø¨ÙŠØ¹: ${formatNumber(order.cost, 4)}\nğŸ“‰ ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯: ${formatNumber(providerCost, 4)}\nğŸ“ˆ Ø§Ù„Ø±Ø¨Ø­: ${formatNumber(profit, 4)}\nğŸ§¾ Ø±Ù‚Ù… Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯: ${order.providerOrderId ?? "ØºÙŠØ± Ù…ØªÙˆÙØ±"}\nğŸ”— Ø§Ù„Ø±Ø§Ø¨Ø·: ${order.link}\nğŸ“… Ø§Ù„ØªØ§Ø±ÙŠØ®: ${order.createdAt}${order.apiClientId ? `\nğŸŒ Ù…ØµØ¯Ø± Ø§Ù„Ø·Ù„Ø¨: API Ø§Ù„Ù…ÙˆØ²Ù‘Ø¹ #${order.apiClientId}${order.apiRef ? ` Â· ref ${escapeHtml(order.apiRef)}` : ""}` : ""}${order.providerError ? `\nâš ï¸ Ø±Ø¯ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯: ${escapeHtml(order.providerError)}` : ""}${order.refundedAt ? `\nâ†©ï¸ Ø£ÙØ¹ÙŠØ¯ Ø§Ù„Ø±ØµÙŠØ¯: ${order.refundedAt}` : ""}`; }
async function notifyNewUserRegistration(userId) {
    if (!newUsersChatId) {
        console.warn("New-user notification chat is not configured; run /setnewuserschannel in the target group");
        return;
    }
    const user = store.users[String(userId)] ?? {};
    const text = buildNewUserNotificationMessage({
        botName: "à¼º ğ—¤ğ—”ğ—›ğ—§ğ—”ğ—¡ ğ—£ğ—Ÿğ—¨ğ—¦ à¼»",
        userId,
        accountCode: accountCode(userId),
        displayName: user.displayName,
        username: user.username,
        registeredAt: new Date().toLocaleString("ar-SA", { timeZone: "Asia/Riyadh" }),
    });
    const buttons = [];
    if (newUsersInviteUrl) buttons.push({ text: "ğŸ”— Ø±Ø§Ø¨Ø· Ø§Ù„Ù…Ø¬Ù…ÙˆØ¹Ø©", url: newUsersInviteUrl });
    buttons.push({ text: "ğŸ‘¤ ÙØªØ­ Ø­Ø³Ø§Ø¨ Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…", url: `tg://user?id=${userId}` });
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
function freeServicesKeyboard(){return {inline_keyboard:[[{text:'ğŸ‘¥ ØªØ²ÙˆÙŠØ¯ Ù…ØªØ§Ø¨Ø¹ÙŠÙ†',callback_data:'free_followers'}],[{text:'ğŸ› ï¸ Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ø¨Ø±Ù…Ø¬Ø© Ø§Ù„Ù…Ø¬Ø§Ù†ÙŠØ©',callback_data:'free_programming_tools'}],[{text:'ğŸ”™ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©',callback_data:'user_main_menu'}]]};}
function freeFollowerPlatformsKeyboard(){const ps=[...new Set(store.services.filter(x=>x.active===true&&isFreeFollowerService(x)).map(x=>String(x.platform||'other')))];return {inline_keyboard:[...ps.map(x=>[{text:`ğŸ“ ${servicePlatformLabel(x)}`,callback_data:`free_followers_platform_${encodeURIComponent(x)}`}]),...(ps.length?[]:[[ {text:'âš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø®Ø¯Ù…Ø§Øª Ù…Ø¬Ø§Ù†ÙŠØ© Ù…ÙØ¹Ù‘Ù„Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§',callback_data:'service_header'} ]]),[{text:'ğŸ”™ Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…Ø¬Ø§Ù†ÙŠØ©',callback_data:'free_services'}]]};}
function freeFollowerServicesKeyboard(platform){const xs=store.services.filter(x=>x.active===true&&isFreeFollowerService(x)&&String(x.platform)===String(platform));return {inline_keyboard:[...xs.map(x=>[{text:`ğŸ†“ ${compactServiceName(x.name).slice(0,42)} | Ù…Ø¬Ø§Ù†ÙŠ`,callback_data:`start_order_${x.id}`}]),...(xs.length?[]:[[ {text:'âš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø®Ø¯Ù…Ø§Øª Ù…Ø¬Ø§Ù†ÙŠØ© ÙÙŠ Ù‡Ø°Ø§ Ø§Ù„Ù‚Ø³Ù…',callback_data:'service_header'} ]]),[{text:'ğŸ”™ Ù…Ù†ØµØ§Øª ØªØ²ÙˆÙŠØ¯ Ø§Ù„Ù…ØªØ§Ø¨Ø¹ÙŠÙ†',callback_data:'free_followers'}]]};}
function freeFollowerOrderMessage(service,user){return `ğŸï¸™Ø®Ø¯Ù…Ø© Ù…Ø¬Ø§Ù†ÙŠØ©

ğŸ› Ø§Ù„Ø®Ø¯Ù…Ø©: ${escapeHtml(service.name)}
ğŸ“¦ Ø§Ù„Ù…ØªØ§Ø­ Ù„Ùƒ Ø®Ù„Ø§Ù„ 24 Ø³Ø§Ø¹Ø©: ${freeQuotaRemaining(user)} ÙˆØ­Ø¯Ø©
ğŸ’° Ø§Ù„Ø³Ø¹Ø±: Ù…Ø¬Ø§Ù†ÙŠ

Ø£Ø±Ø³Ù„ Ø§Ù„Ø±Ø§Ø¨Ø· Ø£Ùˆ Ø§Ù„Ù…Ø¹Ø±Ù‘Ù Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ Ø§Ù„Ø¢Ù† â¬‡ï¸`}
function freeToolsKeyboard(){const xs=store.freeTools.filter(x=>x.active!==false);return {inline_keyboard:[...xs.map(x=>[{text:`ğŸ†“ ${String(x.name).slice(0,42)}`,callback_data:`free_tool_info_${x.id}`}]),...(xs.length?[]:[[ {text:'âš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø£Ø¯ÙˆØ§Øª Ù…Ø¬Ø§Ù†ÙŠØ© Ø­Ø§Ù„ÙŠÙ‹Ø§',callback_data:'service_header'} ]]),[{text:'ğŸ”™ Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…Ø¬Ø§Ù†ÙŠØ©',callback_data:'free_services'}]]};}
function freeToolDetailsText(tool){return `ğŸ†“ï¸™Ø£Ø¯Ø§Ø© Ø¨Ø±Ù…Ø¬ÙŠØ© Ù…Ø¬Ø§Ù†ÙŠØ©
â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”
ğŸ“Œ Ø§Ù„Ø§Ø³Ù…: ${escapeHtml(tool.name)}

ğŸ“ Ø§Ù„ÙˆØµÙ:
${escapeHtml(tool.description||'Ø£Ø¯Ø§Ø© Ø¨Ø±Ù…Ø¬ÙŠØ© Ù…ÙÙŠØ¯Ø©')}

${tool.fileId?'ğŸ“¦ Ø³ÙŠØªÙ… Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ù…Ù„Ù Ù…Ø¨Ø§Ø´Ø±Ø©.':tool.url?`ğŸ”— Ø§Ù„Ø±Ø§Ø¨Ø·: ${escapeHtml(tool.url)}`:'âš ï¸ Ù„Ø§ ÙŠÙˆØ¬Ø¯ Ù…Ù„Ù Ø£Ùˆ Ø±Ø§Ø¨Ø·'}

Ù‡Ù„ ØªØ±ÙŠØ¯ Ø§Ù„Ø­ØµÙˆÙ„ Ø¹Ù„ÙŠÙ‡Ø§ØŸ`}
function freeToolKeyboard(id){return {inline_keyboard:[[{text:'âœ… ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø­ØµÙˆÙ„ Ø¹Ù„Ù‰ Ø§Ù„Ø£Ø¯Ø§Ø©',callback_data:`free_tool_confirm_${id}`}],[{text:'ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ù…Ø¬Ø§Ù†ÙŠØ©',callback_data:'free_programming_tools'}]]};}
function getUser(id, telegramProfile) {
    const key = String(id);
    const isNew = !store.users[key];
    const profileName = [telegramProfile?.first_name, telegramProfile?.last_name].filter(Boolean).join(" ").trim();
    const username = String(telegramProfile?.username ?? "").trim();
    store.users[key] ??= {
        balance: 0, spending: 0, refunded: 0, referrals: 0, earnings: 0, jewels: 0, favorites: [], freeServiceQuota: { used: 0, windowStartedAt: 0 },
        currency: { code: "USD", label: "Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ ğŸ‡ºğŸ‡¸", symbol: "$" },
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
    const status = ordersChannelEnabled ? "âœ… Ù…ÙØ¹Ù‘Ù„Ø©" : "â¸ï¸ Ù…ÙˆÙ‚ÙˆÙØ©";
    const target = ordersChannelTarget ? escapeHtml(ordersChannelTarget) : "ØºÙŠØ± Ù…Ø­Ø¯Ø¯Ø©";
    return `ğŸ›’ Ø¥Ø¹Ø¯Ø§Ø¯ Ù‚Ù†Ø§Ø© Ø§Ù„Ø·Ù„Ø¨Ø§Øª\n\nØ§Ù„Ø­Ø§Ù„Ø©: ${status}\nÙ…Ø¹Ø±Ù‘Ù Ø§Ù„Ù‚Ù†Ø§Ø©: <code>${target}</code>\n\nÙ‡Ø°Ù‡ Ø§Ù„Ù‚Ù†Ø§Ø© Ù…Ø®ØµÙ‘ØµØ© Ù„Ø¥Ø´Ø¹Ø§Ø± Ø§Ù„Ø´Ø±Ø§Ø¡ Ø§Ù„Ù…Ø®ØªØµØ±. ÙŠØ¬Ø¨ Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø¨ÙˆØª Ù„Ù„Ù‚Ù†Ø§Ø© Ø¨ØµÙ„Ø§Ø­ÙŠØ© Ø§Ù„Ù†Ø´Ø±.`;
}
function ordersChannelSettingsKeyboard() {
    return { inline_keyboard: [
        [{ text: "âœï¸ Ø¥Ø¶Ø§ÙØ© Ø£Ùˆ ØªØºÙŠÙŠØ± Ø§Ù„Ù‚Ù†Ø§Ø©", callback_data: "orders_channel_set" }],
        [{ text: ordersChannelEnabled ? "â¸ï¸ Ø¥ÙŠÙ‚Ø§Ù Ù‚Ù†Ø§Ø© Ø§Ù„Ø·Ù„Ø¨Ø§Øª" : "âœ… ØªØ´ØºÙŠÙ„ Ù‚Ù†Ø§Ø© Ø§Ù„Ø·Ù„Ø¨Ø§Øª", callback_data: "orders_channel_toggle" }],
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©", callback_data: "admin_panel" }],
    ] };
}
function accountHistoryText(userId) { const user = getUser(userId); const currency = user.currency?.symbol ?? "ï·¼Ø¬"; const logs = store.balanceLogs.filter(log => Number(log.userId) === userId).slice(-15).reverse(); const orders = store.orders.filter(order => order.userId === userId).slice(-10).reverse(); const logText = logs.length ? logs.map(log => `${log.direction === "credit" ? "â•" : "â–"} ${formatCurrency(displayAmount(log.amount, user), 4)}${currency} â€” ${log.reason}`).join("\n") : "Ù„Ø§ ØªÙˆØ¬Ø¯ Ø¹Ù…Ù„ÙŠØ§Øª Ø±ØµÙŠØ¯ Ù…Ø³Ø¬Ù„Ø©."; const orderText = orders.length ? orders.map(order => `#${order.id} | ${order.status} | ${formatCurrency(displayAmount(order.cost, user), 4)}${currency}`).join("\n") : "Ù„Ø§ ØªÙˆØ¬Ø¯ Ø·Ù„Ø¨Ø§Øª Ù…Ø³Ø¬Ù„Ø©."; return `ğŸ§¾ Ø³Ø¬Ù„ Ø§Ù„Ø­Ø³Ø§Ø¨\n\nğŸ’³ Ø§Ù„Ø±ØµÙŠØ¯ Ø§Ù„Ø­Ø§Ù„ÙŠ: ${formatCurrency(displayAmount(user.balance, user), 4)}${currency}\nğŸ’¸ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ø¥Ù†ÙØ§Ù‚: ${formatCurrency(displayAmount(user.spending ?? 0, user), 4)}${currency}\n\nğŸ“Š Ø¢Ø®Ø± Ø¹Ù…Ù„ÙŠØ§Øª Ø§Ù„Ø±ØµÙŠØ¯:\n${logText}\n\nğŸ“¦ Ø¢Ø®Ø± Ø§Ù„Ø·Ù„Ø¨Ø§Øª:\n${orderText}`; }
function currencyFactor(user) {
    const code = String(user.currency?.code ?? "").toUpperCase();
    const custom = store.customCurrencies.find(item => String(item.code).toUpperCase() === code);
    if (custom) return Number(custom.usdRate) / SOUTH_YER_PER_USD;
    if (user.currency?.symbol === "$")
        return 1 / SOUTH_YER_PER_USD;
    if (user.currency?.symbol === "ï·¼Ø´")
        return NORTH_YER_PER_USD / SOUTH_YER_PER_USD;
    if (user.currency?.symbol === "Ø±.Ø³")
        return 1 / SOUTH_YER_PER_SAR;
    return 1;
}
function currencyDivisor(user) { return 1 / currencyFactor(user); }
function displayAmount(value, user) { return value / currencyDivisor(user); }
// ÙŠØ¹Ø±Ø¶ Ø§Ù„Ø±Ù‚Ù… Ø¨Ø¯Ù‚Ø© Ù…Ù†Ø§Ø³Ø¨Ø© Ù…Ø¹ Ø­Ø°Ù Ø§Ù„Ø£ØµÙØ§Ø± Ø§Ù„Ø¹Ø´Ø±ÙŠØ© ØºÙŠØ± Ø§Ù„Ø¶Ø±ÙˆØ±ÙŠØ©ØŒ Ù…Ø«Ù„ 3.80 â† 3.8 Ùˆ 5.00 â† 5.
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
    if (/usd|dollar|Ø¯ÙˆÙ„Ø§Ø±|\$/.test(text)) return "USD";
    if (/sar|riyal\s*saudi|Ø±ÙŠØ§Ù„\s*Ø³Ø¹ÙˆØ¯ÙŠ|Ø±\.Ø³/.test(text)) return "SAR";
    if (/yer|Ø±ÙŠØ§Ù„\s*ÙŠÙ…Ù†ÙŠ|ÙŠÙ…Ù†ÙŠ|ï·¼Ø¬|south/.test(text)) return "YER_SOUTH";
    if (/north|ï·¼Ø´/.test(text)) return "YER_NORTH";
    return "";
}
// Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø°Ùˆ Ø§Ù„Ø¹Ù…Ù„Ø© Ø§Ù„Ù…Ø¹Ù„Ù†Ø© USD ÙŠÙØ­ÙˆÙ‘Ù„ Ø¥Ù„Ù‰ Ù‚Ø§Ø¹Ø¯Ø© Ø§Ù„Ø±ÙŠØ§Ù„ Ø§Ù„Ø¬Ù†ÙˆØ¨ÙŠ.
// Ø¥Ø°Ø§ Ù„Ù… ÙŠØ¹Ù„Ù† Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ø¹Ù…Ù„Ø©ØŒ Ù†Ø¹ØªØ¨Ø± Ø§Ù„Ø³Ø¹Ø± ÙƒÙ…Ø§ Ø£Ø±Ø³Ù„Ù‡ Ù‡Ùˆ Ø³Ø¹Ø± Ø§Ù„Ù…ÙˆÙ‚Ø¹ Ø§Ù„Ù…Ø­Ù„ÙŠ
// ÙˆÙ„Ø§ Ù†Ø¶Ø±Ø¨Ù‡ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ ÙÙŠ 1600 Ø­ØªÙ‰ Ù„Ø§ ØªØªØ¶Ø®Ù… Ø§Ù„Ø£Ø³Ø¹Ø§Ø±.
function providerRateToBase(rate, provider) {
    const currency = String(provider?.currency ?? "").toLowerCase();
    if (currency.includes("sar") || currency.includes("Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ") || currency.includes("Ø±.Ø³"))
        return rate * SOUTH_YER_PER_SAR;
    if (currency.includes("yer") || currency.includes("ÙŠÙ…Ù†") || currency.includes("Ø±ÙŠØ§Ù„") || currency.includes("ï·¼"))
        return rate;
    if (currency.includes("usd") || currency.includes("dollar") || currency.includes("Ø¯ÙˆÙ„Ø§Ø±"))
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
// Ø¹Ø±Ø¶ Ø§Ù„Ø³Ø¹Ø± Ø­ØªÙ‰ 3 Ù…Ù†Ø§Ø²Ù„ Ø¹Ø´Ø±ÙŠØ©Ø› ØªÙØ­ÙØ¸ Ø§Ù„Ø¯Ù‚Ø© Ø§Ù„Ø¯Ø§Ø®Ù„ÙŠØ© ÙƒØ§Ù…Ù„Ø© ÙˆØªÙØ­Ø°Ù Ø§Ù„Ø£ØµÙØ§Ø± Ø§Ù„Ø²Ø§Ø¦Ø¯Ø©.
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
    if (mode === "per_unit") return isAiActivationService(service) ? "ğŸ’° Ø§Ù„Ø³Ø¹Ø± Ù„ÙƒÙ„ ØªÙØ¹ÙŠÙ„" : "ğŸ’° Ø§Ù„Ø³Ø¹Ø± Ù„ÙƒÙ„ ÙˆØ­Ø¯Ø©";
    return mode === "fixed" ? "ğŸ’° Ø§Ù„Ø³Ø¹Ø± Ø§Ù„ÙƒØ§Ù…Ù„" : "ğŸ’° Ø§Ù„Ø³Ø¹Ø± 1K";
}
function servicePriceUnitText(service) {
    const mode = serviceBillingMode(service);
    if (mode === "per_unit") return isAiActivationService(service) ? "Ù„ÙƒÙ„ ØªÙØ¹ÙŠÙ„" : "Ù„ÙƒÙ„ ÙˆØ­Ø¯Ø©";
    return mode === "fixed" ? "Ù„Ù„Ø·Ù„Ø¨ / Ø§Ù„Ø¨Ø§Ù‚Ø©" : "Ù„ÙƒÙ„ 1000";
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
    main_free_services: "ğŸ Ø®Ø¯Ù…Ø§Øª Ù…Ø¬Ø§Ù†ÙŠØ©", main_rashq: "ğŸ§¾ Ø¨Ø¯Ø¡ Ø·Ù„Ø¨ÙŠØ© Ø±Ø´Ù‚ Ø¬Ø¯ÙŠØ¯Ø©", main_tools: "ğŸ› ï¸ Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ø¨Ø±Ù…Ø¬Ø©", main_games: "ğŸ® Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª", main_contest: "ğŸ† Ù…Ø´Ø§Ø±ÙƒØ© Ù…Ø³Ø§Ø¨Ù‚Ø©", main_subscriptions: "ğŸ¤– Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ø±Ù‚Ù…ÙŠØ©", main_favorites: "âœ¨ Ø®Ø¯Ù…Ø§ØªÙŠ Ø§Ù„Ù…ÙØ¶Ù„Ø©", main_card_topup: "ğŸŸ Ø´Ø­Ù† ÙƒØ±Øª", main_topup: "ğŸ’³ Ø´Ø­Ù† Ø­Ø³Ø§Ø¨Ùƒ", main_referral: "ğŸ“£ Ù…Ø´Ø§Ø±ÙƒØ© Ø±Ø§Ø¨Ø· Ø§Ù„Ø¯Ø¹ÙˆØ©", main_refund: "ğŸ”„ Ø·Ù„Ø¨ ØªØ¹ÙˆÙŠØ¶", main_history: "ğŸ‘¤ Ø§Ù„Ù…Ù„Ù Ø§Ù„Ø´Ø®ØµÙŠ", main_transfer: "â†”ï¸ ØªØ­ÙˆÙŠÙ„ Ø±ØµÙŠØ¯", main_currency: "ğŸ’± ØªØºÙŠÙŠØ± Ø§Ù„Ø¹Ù…Ù„Ø©", main_settings: "âš™ï¸ Ø§Ù„Ù…Ø²ÙŠØ¯ ÙˆØ§Ù„Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª", main_support: "âš ï¸ Ø·Ù„Ø¨ Ø§Ù„Ù…Ø³Ø§Ø¹Ø¯Ø©"
};
const mainMenuRows = [["main_free_services", "free_services"], ["main_rashq", "new_order"], ["main_tools", "programming_tools", "main_games", "digital_services"], ["main_contest", "contest_main"], ["main_subscriptions", "digital_subscriptions", "main_favorites", "favorites"], ["main_card_topup", "card_top_up", "main_topup", "top_up"], ["main_referral", "free_balance"], ["main_refund", "refund", "main_history", "profile"], ["main_transfer", "transfer", "main_currency", "currency"], ["main_settings", "settings"], ["main_support", "support"]];
// Ù‡Ø°Ù‡ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø®Ø§ØµØ© Ø¨Ø£Ø²Ø±Ø§Ø± Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ© ÙÙ‚Ø·Ø› Ù„Ø§ ØªØ´Ù…Ù„ Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…Ø²ÙˆØ¯ Ø£Ùˆ Ø£Ø²Ø±Ø§Ø± Ø§Ù„Ø£Ù‚Ø³Ø§Ù… Ø§Ù„Ø¯Ø§Ø®Ù„ÙŠØ©.
let migratedMainMenuLabels = false;
const oldEnglishMainMenuLabels = new Set(["ğŸ Free Services", "ğŸ§¾ New Order", "ğŸ› ï¸ Developer Tools", "ğŸ® Games & Cards", "ğŸ† Contest", "ğŸ¤– Digital Subscriptions", "âœ¨ Favorites", "ğŸŸ Recharge Card", "ğŸ’³ Recharge Account", "ğŸ“£ Invite Friends", "ğŸ”„ Request Refund", "ğŸ‘¤ My Profile", "â†”ï¸ Transfer Balance", "ğŸ’± Change Currency", "âš™ï¸ More & Settings", "âš ï¸ Support"]);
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
            if (!mainMenuEnabled(id)) button.text = `â³ ${button.text}`;
            buttons.push(button);
        }
        if (buttons.length) rows.push(buttons);
    }
    return { inline_keyboard: rows };
}
function contestUserKeyboard(includeParticipation = store.contest.active) {
    return { inline_keyboard: [
        [{ text: "ğŸ“Š Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ù…ØªØµØ¯Ø±ÙŠÙ†", callback_data: "contest_leaderboard" }],
        ...(includeParticipation ? [[{ text: "ğŸ† Ø´Ø§Ø±Ùƒ ÙÙŠ Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ø§Ù„Ø¢Ù†", callback_data: "contest_participate" }]] : []),
        [{ text: "ğŸ”™ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©", callback_data: "user_main_menu" }],
    ] };
}
function contestLeaderboardView() {
    const { participants, totalParticipants } = contestLeaderboard(store.contest, 5);
    const medals = ["ğŸ¥‡", "ğŸ¥ˆ", "ğŸ¥‰", "4ï¸âƒ£", "5ï¸âƒ£"];
    const heading = `ğŸ“Š Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ù…ØªØµØ¯Ø±ÙŠÙ† ÙÙŠ Ù…Ø³Ø§Ø¨Ù‚Ø© ${escapeHtml(store.contest.title)} (Ø£Ø¹Ù„Ù‰ 5 ÙØ§Ø¦Ø²ÙŠÙ†):`;
    const rows = participants.length ? participants.map((participant, index) => `${medals[index]} ${escapeHtml(String(participant.name ?? "Ù…Ø´Ø§Ø±Ùƒ"))} â€” ${Math.max(0, Math.floor(Number(participant.votes) || 0))} ØµÙˆØª ğŸ”¥`).join("\n\n") : "Ù„Ø§ ÙŠÙˆØ¬Ø¯ Ù…ØªØ³Ø§Ø¨Ù‚ÙˆÙ† Ø­ØªÙ‰ Ø§Ù„Ø¢Ù†.";
    const text = `${heading}\nâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€\n\n${rows}\n\nâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€\nğŸ‘¥ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ù…ØªØ³Ø§Ø¨Ù‚ÙŠÙ† Ø§Ù„Ù…Ø´Ø§Ø±ÙƒÙŠÙ†: ${totalParticipants} Ù…ØªØ³Ø§Ø¨Ù‚`;
    const links = participants.map((participant, index) => {
        const url = contestParticipantPermalink(store.contest, participant.messageId);
        return url ? [{ text: `${medals[index]} ${String(participant.name ?? "Ù…Ø´Ø§Ø±Ùƒ").slice(0, 30)}`, url }] : null;
    }).filter(Boolean);
    const keyboard = { inline_keyboard: [
        ...links,
        [{ text: "ğŸ”„ ØªØ­Ø¯ÙŠØ« Ø§Ù„Ù‚Ø§Ø¦Ù…Ø©", callback_data: "contest_leaderboard_refresh" }],
        ...(store.contest.active ? [[{ text: "ğŸ† Ø´Ø§Ø±Ùƒ ÙÙŠ Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ø§Ù„Ø¢Ù†", callback_data: "contest_participate" }]] : []),
        [{ text: "ğŸ”™ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©", callback_data: "user_main_menu" }],
    ] };
    return { text, keyboard };
}
function contestMainText() {
    const state = store.contest.active ? "âœ… Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ù…ÙØªÙˆØ­Ø© Ù„Ù„Ù…Ø´Ø§Ø±ÙƒØ© ÙˆØ§Ù„ØªØµÙˆÙŠØª." : "â¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ù…Ø³Ø§Ø¨Ù‚Ø© Ù†Ø´Ø·Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§Ø› Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ© ÙˆØ§Ù„ØªØµÙˆÙŠØª Ù…ØªÙˆÙ‚ÙØ§Ù†.";
    return `ğŸ† Ù…Ø´Ø§Ø±ÙƒØ© Ù…Ø³Ø§Ø¨Ù‚Ø© ${escapeHtml(store.contest.title)}\n\n${state}\n\nğŸ“Š Ø§Ø¹Ø±Ø¶ Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ù…ØªØµØ¯Ø±ÙŠÙ† Ø£Ùˆ Ø´Ø§Ø±Ùƒ Ø¨Ø§Ø³Ù…Ùƒ Ø¨Ø¹Ø¯ Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©.`;
}
function contestAdminKeyboard() {
    const voteCount = store.contest.participants.reduce((sum, item) => sum + Math.max(0, Math.floor(Number(item.votes) || 0)), 0);
    return { inline_keyboard: [
        [{ text: store.contest.active ? "â¸ Ø¥ÙŠÙ‚Ø§Ù Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©" : "â–¶ï¸ ØªØ´ØºÙŠÙ„ Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©", callback_data: "contest_admin_toggle" }],
        [{ text: "ğŸ“¢ Ø¥Ø¶Ø§ÙØ©/ØªØºÙŠÙŠØ± Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©", callback_data: "contest_admin_channel" }],
        [{ text: "âœï¸ ØªØºÙŠÙŠØ± Ø§Ø³Ù… Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©", callback_data: "contest_admin_title" }],
        [{ text: "ğŸ ØªØ­Ø¯ÙŠØ¯ Ø§Ù„Ø¬Ø§Ø¦Ø²Ø©/Ø§Ù„ÙˆØµÙ", callback_data: "contest_admin_prize" }],
        [{ text: "ğŸ—‘ Ø­Ø°Ù Ù…ØªØ³Ø§Ø¨Ù‚ Ø¨Ø§Ù„Ø§Ø³Ù…", callback_data: "contest_admin_delete_start" }],
        ...(voteCount ? [[{ text: "ğŸ” Ù…Ø±Ø§Ø¬Ø¹Ø© Ø§Ù„ØªØµÙˆÙŠØªØ§Øª ÙˆØ±ÙØ¶ Ø§Ù„ÙˆÙ‡Ù…ÙŠ", callback_data: "contest_admin_votes" }]] : []),
        [{ text: "ğŸ†• Ø¨Ø¯Ø¡ Ù…Ø³Ø§Ø¨Ù‚Ø© Ø¬Ø¯ÙŠØ¯Ø© ÙˆØªØµÙÙŠØ± Ø§Ù„Ù†ØªØ§Ø¦Ø¬", callback_data: "contest_admin_new_confirm" }],
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }],
    ] };
}
function contestAdminText() {
    const participantCount = store.contest.participants.length;
    const voteCount = store.contest.participants.reduce((sum, item) => sum + Math.max(0, Math.floor(Number(item.votes) || 0)), 0);
    return `ğŸ† Ø¥Ø¯Ø§Ø±Ø© Ù…Ø³Ø§Ø¨Ù‚Ø© Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ©\n\nğŸ“Œ Ø§Ù„Ø§Ø³Ù…: ${escapeHtml(store.contest.title)}\nğŸ Ø§Ù„Ø¬Ø§Ø¦Ø²Ø©: ${escapeHtml(store.contest.prizeText || "ØºÙŠØ± Ù…Ø­Ø¯Ø¯Ø©")}\nğŸ“¢ Ø§Ù„Ù‚Ù†Ø§Ø©: ${escapeHtml(store.contest.channelId || "ØºÙŠØ± Ù…Ø­Ø¯Ø¯Ø©")}\nğŸ”— Ø±Ø§Ø¨Ø· Ø§Ù„Ø§Ù†Ø¶Ù…Ø§Ù…: ${escapeHtml(store.contest.channelUrl || "ØºÙŠØ± Ù…Ø­Ø¯Ø¯")}\nğŸ“Š Ø§Ù„Ø­Ø§Ù„Ø©: ${store.contest.active ? "ğŸŸ¢ Ù†Ø´Ø·Ø©" : "â¸ Ù…ØªÙˆÙ‚ÙØ©"}\nğŸ‘¥ Ø§Ù„Ù…Ø´Ø§Ø±ÙƒÙˆÙ†: ${participantCount}\nğŸ‘ Ø§Ù„Ø£ØµÙˆØ§Øª Ø§Ù„Ù…Ø³Ø¬Ù„Ø©: ${voteCount}\n\nØ£Ø¶Ù Ù‚Ù†Ø§Ø© Ø¹Ø§Ù…Ø© Ø¨ØµÙŠØºØ© @channel Ø£Ùˆ Ø±Ø§Ø¨Ø· t.me/channel. Ù„Ù„Ù‚Ù†ÙˆØ§Øª Ø§Ù„Ø®Ø§ØµØ© Ø£Ø±Ø³Ù„: -1001234567890 | https://t.me/+inviteLink\nÙŠØ¬Ø¨ Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø¨ÙˆØª Ù…Ø´Ø±ÙÙ‹Ø§ Ù…Ø¹ ØµÙ„Ø§Ø­ÙŠØ© Ù†Ø´Ø± Ø§Ù„Ø±Ø³Ø§Ø¦Ù„ ÙÙŠ Ø§Ù„Ù‚Ù†Ø§Ø©.`;
}
function contestVoteReviewIndex() {
    const participants = store.contest.participants.filter(item => Number(item.votes) > 0).sort((a, b) => Number(b.votes) - Number(a.votes));
    const buttons = participants.map(item => [{ text: `#${item.id} ${String(item.name).slice(0, 36)} â€” ${Number(item.votes)} ØµÙˆØª`, callback_data: `contest_admin_review_${item.id}_0` }]);
    return { text: participants.length ? "ğŸ” Ø§Ø®ØªØ± Ù…ØªØ³Ø§Ø¨Ù‚Ù‹Ø§ Ù„Ù…Ø±Ø§Ø¬Ø¹Ø© Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„ØªØµÙˆÙŠØª. ÙŠÙ…ÙƒÙ†Ùƒ Ø­Ø°Ù Ø§Ù„ØªØµÙˆÙŠØª Ø§Ù„Ù…Ø´Ø¨ÙˆÙ‡ØŒ ÙˆØ³ÙŠÙÙ…Ù†Ø¹ Ø§Ù„Ø­Ø³Ø§Ø¨ Ù…Ù† Ø§Ù„ØªØµÙˆÙŠØª Ù…Ø±Ø© Ø£Ø®Ø±Ù‰ ÙÙŠ Ù‡Ø°Ù‡ Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©." : "Ù„Ø§ ØªÙˆØ¬Ø¯ Ø£ØµÙˆØ§Øª Ù†Ø´Ø·Ø© Ù„Ù…Ø±Ø§Ø¬Ø¹ØªÙ‡Ø§.", keyboard: { inline_keyboard: [...buttons, [{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©", callback_data: "contest_admin" }]] } };
}
function contestVoteReviewView(participantId, offset = 0) {
    const participant = store.contest.participants.find(item => Number(item.id) === Number(participantId));
    if (!participant) return { text: "Ø§Ù„Ù…ØªØ³Ø§Ø¨Ù‚ ØºÙŠØ± Ù…ÙˆØ¬ÙˆØ¯ Ø£Ùˆ Ø­ÙØ°ÙØª Ù…Ø´Ø§Ø±ÙƒØªÙ‡.", keyboard: { inline_keyboard: [[{ text: "ğŸ”™ Ù…Ø±Ø§Ø¬Ø¹Ø© Ø§Ù„Ø£ØµÙˆØ§Øª", callback_data: "contest_admin_votes" }]] } };
    const entries = Object.entries(store.contest.voters ?? {}).filter(([, targetId]) => Number(targetId) === Number(participant.id));
    const size = 15;
    const safeOffset = Math.max(0, Math.min(Math.floor(Number(offset) || 0), Math.max(0, entries.length - 1)));
    const visible = entries.slice(safeOffset, safeOffset + size);
    const lines = visible.map(([voterId]) => {
        const details = store.contest.voteDetails?.[voterId] ?? {};
        const displayName = [details.firstName, details.username ? `@${details.username}` : ""].filter(Boolean).join(" / ") || "Ø§Ø³Ù… ØºÙŠØ± Ù…ØªØ§Ø­";
        return `ğŸ‘¤ ${escapeHtml(displayName)} â€” ID <code>${escapeHtml(voterId)}</code> â€” ${escapeHtml(details.votedAt ?? "ÙˆÙ‚Øª ØºÙŠØ± Ù…Ø³Ø¬Ù„")}`;
    });
    const buttons = visible.map(([voterId]) => {
        const details = store.contest.voteDetails?.[voterId] ?? {};
        const shortName = (details.username ? `@${details.username}` : String(details.firstName ?? voterId)).slice(0, 25);
        return [{ text: `ğŸš« Ø±ÙØ¶ ØµÙˆØª ${shortName}`, callback_data: `contest_admin_vote_remove_${voterId}` }];
    });
    const navigation = [];
    if (safeOffset > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `contest_admin_review_${participant.id}_${Math.max(0, safeOffset - size)}` });
    if (safeOffset + size < entries.length) navigation.push({ text: "Ø§Ù„ØªØ§Ù„ÙŠ â¡ï¸", callback_data: `contest_admin_review_${participant.id}_${safeOffset + size}` });
    const text = `ğŸ” Ù…Ø±Ø§Ø¬Ø¹Ø© Ø£ØµÙˆØ§Øª Ø§Ù„Ù…ØªØ³Ø§Ø¨Ù‚ #${participant.id}\nğŸ‘¤ ${escapeHtml(participant.name)}\nğŸ‘ Ø§Ù„Ø£ØµÙˆØ§Øª Ø§Ù„Ù…Ø­ØªØ³Ø¨Ø©: ${Number(participant.votes) || 0}\nğŸ‘¥ Ø§Ù„Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ù…Ø³Ø¬Ù„Ø©: ${entries.length}\n\n${lines.length ? lines.join("\n") : "Ù„Ø§ ØªÙˆØ¬Ø¯ ØªÙØ§ØµÙŠÙ„ Ù…Ø­ÙÙˆØ¸Ø© Ù„Ù„Ù…ØµÙˆØªÙŠÙ†."}\n\nØ§Ø®ØªØ± Â«Ø±ÙØ¶ ØµÙˆØªÂ» ÙÙ‚Ø· Ø¥Ø°Ø§ ØªØ£ÙƒØ¯Øª Ø£Ù†Ù‡ Ù…Ø²ÙŠÙØ› Ø³ÙŠÙØ­Ø°Ù Ù…Ù† Ø§Ù„Ø¹Ø¯Ø¯ ÙˆÙŠÙÙ…Ù†Ø¹ ØµØ§Ø­Ø¨Ù‡ Ù…Ù† Ø§Ù„ØªØµÙˆÙŠØª Ù…Ø±Ø© Ø£Ø®Ø±Ù‰.`;
    return { text, keyboard: { inline_keyboard: [...buttons, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”™ Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ù…ØªØ³Ø§Ø¨Ù‚ÙŠÙ†", callback_data: "contest_admin_votes" }]] } };
}
function contestJoinKeyboard() {
    return { inline_keyboard: [
        ...(store.contest.channelUrl ? [[{ text: "ğŸ“¢ Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©", url: store.contest.channelUrl }]] : []),
        [{ text: "âœ… ØªØ­Ù‚Ù‘Ù‚ Ù…Ù† Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ", callback_data: "contest_verify_join" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "contest_main" }],
    ] };
}
async function contestMembershipStatus(userId) {
    if (!store.contest.channelId) return { ok: false, joined: false, description: "Ù„Ù… ØªÙØ­Ø¯Ø¯ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ø¨Ø¹Ø¯." };
    try {
        const result = await call("getChatMember", { chat_id: store.contest.channelId, user_id: Number(userId) });
        if (!result.ok) return { ok: false, joined: false, description: result.description ?? "ØªØ¹Ø°Ø± Ø§Ù„Ø§Ø³ØªØ¹Ù„Ø§Ù… Ù…Ù† Telegram." };
        return { ok: true, joined: isContestChannelMember(result.result), description: "" };
    }
    catch { return { ok: false, joined: false, description: "ØªØ¹Ø°Ø± Ø§Ù„Ø§ØªØµØ§Ù„ Ø¨Ø®Ø¯Ù…Ø© Telegram Ø­Ø§Ù„ÙŠÙ‹Ø§." }; }
}
async function contestBotChannelPermission() {
    try {
        const chat = await call("getChat", { chat_id: store.contest.channelId });
        if (!chat.ok) return { ok: false, error: `ØªØ¹Ø°Ø± ÙØªØ­ Ø§Ù„Ù‚Ù†Ø§Ø©: ${chat.description ?? "Ø®Ø·Ø£ Telegram"}` };
        const me = await call("getMe");
        if (!me.ok) return { ok: false, error: `ØªØ¹Ø°Ø± Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø­Ø³Ø§Ø¨ Ø§Ù„Ø¨ÙˆØª: ${me.description ?? "Ø®Ø·Ø£ Telegram"}` };
        const member = await call("getChatMember", { chat_id: store.contest.channelId, user_id: me.result.id });
        const status = String(member.result?.status ?? "").toLowerCase();
        if (!member.ok || !["administrator", "creator"].includes(status)) return { ok: false, error: "ÙŠØ¬Ø¨ ØªØ±Ù‚ÙŠØ© Ø§Ù„Ø¨ÙˆØª Ø¥Ù„Ù‰ Ù…Ø´Ø±Ù ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©." };
        if (chat.result?.type === "channel" && status !== "creator" && member.result?.can_post_messages === false) return { ok: false, error: "Ù…Ø´Ø±Ù Ø§Ù„Ø¨ÙˆØª Ù„Ø§ ÙŠÙ…Ù„Ùƒ ØµÙ„Ø§Ø­ÙŠØ© Ù†Ø´Ø± Ø§Ù„Ø±Ø³Ø§Ø¦Ù„ ÙÙŠ Ø§Ù„Ù‚Ù†Ø§Ø©. ÙØ¹Ù‘Ù„ ØµÙ„Ø§Ø­ÙŠØ© Ù†Ø´Ø± Ø§Ù„Ø±Ø³Ø§Ø¦Ù„." };
        if (chat.result?.type === "supergroup" && member.result?.can_send_messages === false) return { ok: false, error: "Ù…Ø´Ø±Ù Ø§Ù„Ø¨ÙˆØª Ù„Ø§ ÙŠÙ…Ù„Ùƒ ØµÙ„Ø§Ø­ÙŠØ© Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø±Ø³Ø§Ø¦Ù„ ÙÙŠ Ø§Ù„Ù…Ø¬Ù…ÙˆØ¹Ø©." };
        return { ok: true, channelNumericId: Number(chat.result.id) };
    }
    catch { return { ok: false, error: "ØªØ¹Ø°Ø± Ø§Ù„Ø§ØªØµØ§Ù„ Ø¨Ù€ Telegram Ù„Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ù‚Ù†Ø§Ø©. Ø£Ø¹Ø¯ Ø§Ù„Ù…Ø­Ø§ÙˆÙ„Ø© Ù„Ø§Ø­Ù‚Ù‹Ø§." }; }
}
async function contestPromptForName(chatId, messageId, userId) {
    const existing = store.contest.participants.find(item => Number(item.userId) === Number(userId));
    if (existing) {
        const url = contestParticipantPermalink(store.contest, existing.messageId);
        const text = `âœ… Ø£Ù†Øª Ù…Ø³Ø¬Ù„ Ø¨Ø§Ù„ÙØ¹Ù„ ÙÙŠ Ù…Ø³Ø§Ø¨Ù‚Ø© ${escapeHtml(store.contest.title)}.\n\nğŸ† Ø§Ø³Ù…Ùƒ: ${escapeHtml(existing.name)}\nğŸ‘ Ø£ØµÙˆØ§ØªÙƒ: ${Math.max(0, Number(existing.votes) || 0)}${url ? `\nğŸ”— Ø±Ø§Ø¨Ø· Ù…Ø´Ø§Ø±ÙƒØªÙƒ: ${url}` : ""}`;
        return deliverContestScreen(chatId, messageId, userId, text, contestUserKeyboard());
    }
    contestEntrySessions.set(Number(userId), { channelId: store.contest.channelId });
    return deliverContestScreen(chatId, messageId, userId, `âœï¸ Ø§ÙƒØªØ¨ Ø§Ù„Ø§Ø³Ù… Ø§Ù„Ø°ÙŠ ØªØ±ÙŠØ¯ Ø¸Ù‡ÙˆØ±Ù‡ ÙÙŠ Ù…Ø³Ø§Ø¨Ù‚Ø© ${escapeHtml(store.contest.title)}.\n\nØ³ÙŠÙÙ†Ø´Ø± Ø§Ù„Ø§Ø³Ù… ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ù…Ø¹ Ø²Ø± ØªØµÙˆÙŠØª. Ø§Ø®ØªØ± Ø§Ø³Ù…Ù‹Ø§ Ø¨ÙŠÙ† Ø­Ø±ÙÙŠÙ† Ùˆ50 Ø­Ø±ÙÙ‹Ø§.`, { inline_keyboard: [[{ text: "âŒ Ø¥Ù„ØºØ§Ø¡", callback_data: "contest_cancel_entry" }]] });
}
async function deliverContestScreen(chatId, messageId, userId, text, keyboard) {
    if (Number(chatId) === Number(userId) && Number(messageId) > 0) return editMessage(chatId, messageId, text, keyboard);
    return send(userId, text, keyboard);
}
async function startContestParticipation(chatId, messageId, userId) {
    if (!store.contest.active) return deliverContestScreen(chatId, messageId, userId, contestMainText(), contestUserKeyboard(false));
    if (!store.contest.channelId) return deliverContestScreen(chatId, messageId, userId, "âš ï¸ Ù„Ù… ØªØ¶Ø¨Ø· Ø§Ù„Ø¥Ø¯Ø§Ø±Ø© Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ø¨Ø¹Ø¯.", contestUserKeyboard(false));
    const membership = await contestMembershipStatus(userId);
    if (!membership.ok && membership.description) {
        return deliverContestScreen(chatId, messageId, userId, `âš ï¸ ØªØ¹Ø°Ø± Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©. ØªØ£ÙƒØ¯ Ø£Ù† Ø§Ù„Ø¨ÙˆØª Ù…Ø´Ø±Ù ÙÙŠ Ø§Ù„Ù‚Ù†Ø§Ø©.\n\n${escapeHtml(membership.description)}`, contestJoinKeyboard());
    }
    if (!membership.joined) return deliverContestScreen(chatId, messageId, userId, `ğŸ“¢ Ù„Ù„Ø§Ø´ØªØ±Ø§Ùƒ ÙÙŠ Ù…Ø³Ø§Ø¨Ù‚Ø© ${escapeHtml(store.contest.title)}ØŒ Ø§Ù†Ø¶Ù… Ø£ÙˆÙ„Ù‹Ø§ Ø¥Ù„Ù‰ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ø«Ù… Ø§Ø¶ØºØ· Â«ØªØ­Ù‚Ù‘Ù‚ Ù…Ù† Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒÂ».`, contestJoinKeyboard());
    return contestPromptForName(chatId, messageId, userId);
}
function contestChannelMessageLink(messageId) {
    return contestParticipantPermalink(store.contest, messageId);
}
async function publishContestEntry(userId, name) {
    const contest = store.contest;
    if (!contest.active || !contest.channelId) return { ok: false, error: "Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ù…ØªÙˆÙ‚ÙØ© Ø£Ùˆ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© ØºÙŠØ± Ù…Ø­Ø¯Ø¯Ø©." };
    if (contest.participants.some(item => Number(item.userId) === Number(userId))) return { ok: false, existing: true, participant: contest.participants.find(item => Number(item.userId) === Number(userId)) };
    const participantId = Math.max(Number(contest.nextParticipantId) || 1, ...contest.participants.map(item => Number(item.id) + 1).filter(Number.isFinite));
    const participant = { id: participantId, userId: Number(userId), name, votes: 0, createdAt: new Date().toISOString() };
    contest.nextParticipantId = participantId + 1;
    contest.participants.push(participant);
    try { save(); }
    catch { contest.participants = contest.participants.filter(item => item !== participant); return { ok: false, error: "ØªØ¹Ø°Ø± Ø­ÙØ¸ Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ©. Ø­Ø§ÙˆÙ„ Ù…Ø±Ø© Ø£Ø®Ø±Ù‰ Ù„Ø§Ø­Ù‚Ù‹Ø§." }; }
    const prizeLine = contest.prizeText ? `ğŸ Ø§Ù„Ø¬Ø§Ø¦Ø²Ø©: ${escapeHtml(contest.prizeText)}\n\n` : "";
    const text = `ğŸ† <b>Ù…Ø³Ø§Ø¨Ù‚Ø© ${escapeHtml(contest.title)} Ø§Ù„ÙƒØ¨Ø±Ù‰!</b> ğŸ†\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\n\nğŸ‘¤ Ø§Ù„Ù…ØªØ³Ø§Ø¨Ù‚ Ø±Ù‚Ù… (#${participant.id}): <b>${escapeHtml(name)}</b>\n${prizeLine}ğŸ‘‡ Ù„Ù„ØªØµÙˆÙŠØª Ù„Ù‡Ø°Ø§ Ø§Ù„Ù…ØªØ³Ø§Ø¨Ù‚: Ø§Ø´ØªØ±Ùƒ ÙÙŠ Ø§Ù„Ù‚Ù†Ø§Ø© Ø«Ù… Ø§Ø¶ØºØ· Ø²Ø± Ø§Ù„ØªØµÙˆÙŠØª Ø¨Ø§Ù„Ø£Ø³ÙÙ„ ğŸ‘‡`;
    let result;
    try { result = await call("sendMessage", { chat_id: contest.channelId, text, parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: contestVoteButtonText(0, name), callback_data: `contest_vote_${participant.id}` }], [{ text: "ğŸ† Ø´Ø§Ø±Ùƒ ÙÙŠ Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ø§Ù„Ø¢Ù†", url: `https://t.me/${botUsername}?start=CONTEST_PARTICIPATE` }]] }, link_preview_options: { is_disabled: true } }); }
    catch (error) {
        participant.postOutcomeUnknown = true;
        try { save(); } catch { /* Keep the in-memory entry; the channel result may be unknown. */ }
        return { ok: false, error: "Ø§Ù†Ù‚Ø·Ø¹ Ø§Ù„Ø§ØªØµØ§Ù„ Ø£Ø«Ù†Ø§Ø¡ Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ©Ø› ØªÙ… Ø­ÙØ¸ Ø§Ø³Ù…Ùƒ Ø§Ø­ØªÙŠØ§Ø·ÙŠÙ‹Ø§. ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø© Ù‚Ø¨Ù„ Ø¥Ø¹Ø§Ø¯Ø© Ø§Ù„ØªØ³Ø¬ÙŠÙ„." };
    }
    if (!result.ok) {
        contest.participants = contest.participants.filter(item => item !== participant);
        try { save(); } catch (error) { console.error("Could not roll back failed contest post:", error instanceof Error ? error.message : "storage error"); }
        return { ok: false, error: result.description ?? "ØªØ¹Ø°Ø± Ù†Ø´Ø± Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ© ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©." };
    }
    participant.messageId = Number(result.result?.message_id) || null;
    try { save(); } catch (error) { console.error("Contest post created but its message ID could not be saved:", error instanceof Error ? error.message : "storage error"); }
    return { ok: true, participant, link: contestChannelMessageLink(participant.messageId) };
}
async function handleContestVote(query, userId, participantId) {
    const chatId = Number(query.message.chat.id);
    const messageId = Number(query.message.message_id);
    const respond = (message, showAlert = true) => answerCallback(query.id, String(message).slice(0, 180), showAlert);
    if (getUser(userId).banned && !isAdmin(userId)) return respond("Ø­Ø³Ø§Ø¨Ùƒ Ù…Ø­Ø¸ÙˆØ± Ù…Ù† Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø§Ù„Ø¨ÙˆØª.");
    if (store.maintenanceMode && !isAdmin(userId)) return respond("Ø§Ù„Ø¨ÙˆØª Ù…ØªÙˆÙ‚Ù Ù…Ø¤Ù‚ØªÙ‹Ø§ Ù„Ù„ØµÙŠØ§Ù†Ø©.");
    if (!store.contest.active) return respond("Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ù…ØªÙˆÙ‚ÙØ©Ø› Ù„Ø§ ÙŠÙ…ÙƒÙ† Ø§Ù„ØªØµÙˆÙŠØª Ø§Ù„Ø¢Ù†.");
    if (!(await isSubscribed(userId))) {
        await send(userId, subscriptionMessage(), mandatorySubscriptionKeyboard());
        return respond("Ø§Ø´ØªØ±Ùƒ ÙÙŠ Ù‚Ù†ÙˆØ§Øª Ø§Ù„Ø¨ÙˆØª Ø£ÙˆÙ„Ù‹Ø§ Ø«Ù… Ø­Ø§ÙˆÙ„ Ø§Ù„ØªØµÙˆÙŠØª.");
    }
    const membership = await contestMembershipStatus(userId);
    if (!membership.ok) return respond("ØªØ¹Ø°Ø± Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ø´ØªØ±Ø§ÙƒÙƒ ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©. Ø­Ø§ÙˆÙ„ Ù„Ø§Ø­Ù‚Ù‹Ø§.");
    if (!membership.joined) {
        await send(userId, "ğŸ“¢ ÙŠØ¬Ø¨ Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ù‚Ø¨Ù„ Ø§Ù„ØªØµÙˆÙŠØª.", contestJoinKeyboard());
        return respond("Ø§Ø´ØªØ±Ùƒ ÙÙŠ Ù‚Ù†Ø§Ø© Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ø£ÙˆÙ„Ù‹Ø§.");
    }
    const postParticipant = store.contest.participants.find(item => Number(item.id) === Number(participantId));
    if (!postParticipant || !store.contest.channelNumericId || String(chatId) !== String(store.contest.channelNumericId) || Number(postParticipant.messageId) !== messageId)
        return respond("Ø±Ø§Ø¨Ø· Ø§Ù„ØªØµÙˆÙŠØª ØºÙŠØ± ØµØ§Ù„Ø­ Ø£Ùˆ ÙŠØ¹ÙˆØ¯ Ø¥Ù„Ù‰ Ù…Ø³Ø§Ø¨Ù‚Ø© Ø³Ø§Ø¨Ù‚Ø©.");
    const result = castContestVote(store.contest, participantId, userId);
    if (!result.ok) {
        const previousName = escapeHtml(String(result.previousParticipant?.name ?? "Ø§Ù„Ù…ØªØ³Ø§Ø¨Ù‚ Ø§Ù„Ø³Ø§Ø¨Ù‚"));
        const messages = {
            participant_not_found: "Ù‡Ø°Ù‡ Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ© Ù„Ù… ØªØ¹Ø¯ Ù…ÙˆØ¬ÙˆØ¯Ø©.",
            self_vote: "Ø¹Ø°Ø±Ù‹Ø§ØŒ Ù„Ø§ ÙŠÙ…ÙƒÙ†Ùƒ Ø§Ù„ØªØµÙˆÙŠØª Ù„Ù…Ø´Ø§Ø±ÙƒØªÙƒ.",
            already_voted_for_this_participant: `â„¹ï¸ Ø³Ø¨Ù‚ Ø£Ù† ØµÙˆÙ‘Øª Ù„Ù€ Â«${previousName}Â». Ø´ÙƒØ±Ù‹Ø§ Ù„Ø¯Ø¹Ù…Ùƒ!`,
            already_voted: `Ø¹Ø°Ø±Ù‹Ø§ØŒ Ù„Ø§ ÙŠÙ…ÙƒÙ†Ùƒ Ø§Ù„ØªØµÙˆÙŠØª Ù„Ù…ØªØ³Ø§Ø¨Ù‚ Ø¢Ø®Ø±Ø› Ù„Ù‚Ø¯ ØµÙˆÙ‘Øª Ø¨Ø§Ù„ÙØ¹Ù„ Ù„Ù€ Â«${previousName}Â».\n\nÙŠÙ…ÙƒÙ†Ùƒ Ø§Ù„ØªØµÙˆÙŠØª Ù„Ù…ØªØ³Ø§Ø¨Ù‚ ÙˆØ§Ø­Ø¯ ÙÙ‚Ø· ÙÙŠ Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©.`,
            already_voted_removed_participant: `Ø¹Ø°Ø±Ù‹Ø§ØŒ Ø³Ø¨Ù‚ Ø£Ù† ØµÙˆÙ‘Øª Ù„Ù€ Â«${previousName}Â» Ø«Ù… Ø£ÙØ²ÙŠÙ„Øª Ù…Ø´Ø§Ø±ÙƒØªÙ‡ Ù…Ù† Ù‚Ø¨Ù„ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©. Ù„Ø§ ÙŠÙ…ÙƒÙ† ØªØºÙŠÙŠØ± Ø§Ù„ØµÙˆØª Ø£Ùˆ Ø§Ù„ØªØµÙˆÙŠØª Ù…Ø±Ø© Ø£Ø®Ø±Ù‰.`,
            voter_rejected: "ğŸš« Ø±ÙÙØ¶ ØªØµÙˆÙŠØªÙƒ Ù…Ù† Ù‚Ø¨Ù„ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø© Ø¨Ø¹Ø¯ Ø§Ù„Ù…Ø±Ø§Ø¬Ø¹Ø©Ø› Ù„Ø§ ÙŠÙ…ÙƒÙ† Ù„Ù‡Ø°Ø§ Ø§Ù„Ø­Ø³Ø§Ø¨ Ø§Ù„ØªØµÙˆÙŠØª Ù…Ø¬Ø¯Ø¯Ù‹Ø§ ÙÙŠ Ù‡Ø°Ù‡ Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø©.",
        };
        return respond(messages[result.reason] ?? "ØªØ¹Ø°Ø± ØªØ³Ø¬ÙŠÙ„ Ø§Ù„ØªØµÙˆÙŠØª.");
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
        return respond("ØªØ¹Ø°Ø± Ø­ÙØ¸ Ø§Ù„ØªØµÙˆÙŠØª. Ø­Ø§ÙˆÙ„ Ù…Ø±Ø© Ø£Ø®Ø±Ù‰.");
    }
    const markup = { inline_keyboard: [[{ text: contestVoteButtonText(result.participant.votes, result.participant.name), callback_data: `contest_vote_${result.participant.id}` }], [{ text: "ğŸ† Ø´Ø§Ø±Ùƒ ÙÙŠ Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ø§Ù„Ø¢Ù†", url: `https://t.me/${botUsername}?start=CONTEST_PARTICIPATE` }]] };
    try {
        const updated = await call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: markup });
        if (!updated.ok && !/message is not modified/i.test(String(updated.description ?? ""))) console.warn("Contest vote button count update failed:", updated.description ?? "unknown error");
    } catch (error) { console.warn("Contest vote button count update failed:", error instanceof Error ? error.message : "Telegram error"); }
    void sendNotice(result.participant.userId, `ğŸ‰ ØµÙˆØª Ø¬Ø¯ÙŠØ¯! Ù‚Ø§Ù… Ø£Ø­Ø¯ Ø§Ù„Ù…Ø´ØªØ±ÙƒÙŠÙ† Ø¨Ø§Ù„ØªØµÙˆÙŠØª Ù„Ùƒ Ø§Ù„Ø¢Ù† ÙÙŠ Ù…Ø³Ø§Ø¨Ù‚Ø© ${escapeHtml(store.contest.title)}!\n\nğŸ‘ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø£ØµÙˆØ§ØªÙƒ Ø§Ù„Ø­Ø§Ù„ÙŠ: ${Math.max(0, Number(result.participant.votes) || 0)} ØµÙˆØª ğŸ”¥`).catch(error => console.warn("Contest participant vote notification failed:", error instanceof Error ? error.message : "Telegram error"));
    return respond("âœ… ØªÙ… Ø§Ù„ØªØµÙˆÙŠØª Ø¨Ù†Ø¬Ø§Ø­!", false);
}
async function handleContestParticipationFromChannel(query, userId) {
    const answer = (text, showAlert = true) => answerCallback(query.id, text, showAlert);
    if (getUser(userId).banned && !isAdmin(userId)) return answer("Ø­Ø³Ø§Ø¨Ùƒ Ù…Ø­Ø¸ÙˆØ± Ù…Ù† Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø§Ù„Ø¨ÙˆØª.");
    if (store.maintenanceMode && !isAdmin(userId)) return answer("Ø§Ù„Ø¨ÙˆØª Ù…ØªÙˆÙ‚Ù Ù…Ø¤Ù‚ØªÙ‹Ø§ Ù„Ù„ØµÙŠØ§Ù†Ø©.");
    if (!store.contest.active) return answer("Ø§Ù„Ù…Ø³Ø§Ø¨Ù‚Ø© Ù…ØªÙˆÙ‚ÙØ© Ø­Ø§Ù„ÙŠÙ‹Ø§.");
    if (!(await isSubscribed(userId))) {
        const sent = await send(userId, subscriptionMessage(), mandatorySubscriptionKeyboard());
        return answer(sent?.ok ? "Ø§Ø´ØªØ±Ùƒ ÙÙŠ Ù‚Ù†ÙˆØ§Øª Ø§Ù„Ø¨ÙˆØª Ø«Ù… Ø£ÙƒÙ…Ù„ Ù…Ù† Ø§Ù„Ø±Ø³Ø§Ù„Ø© Ø§Ù„Ø®Ø§ØµØ©." : "Ø§ÙØªØ­ Ø§Ù„Ø¨ÙˆØª ÙˆØ§Ø¶ØºØ· /start Ø£ÙˆÙ„Ù‹Ø§ØŒ Ø«Ù… Ø­Ø§ÙˆÙ„ Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ©.");
    }
    const sent = await startContestParticipation(userId, 0, userId);
    if (!sent?.ok) return answer("Ø§ÙØªØ­ Ø§Ù„Ø¨ÙˆØª ÙˆØ§Ø¶ØºØ· /startØŒ Ø«Ù… Ø§Ø¶ØºØ· Ø²Ø± Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ© Ù…Ø±Ø© Ø£Ø®Ø±Ù‰.");
    return answer("âœ… Ø£Ø±Ø³Ù„Øª Ù„Ùƒ Ø®Ø·ÙˆØ§Øª Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ© ÙÙŠ Ø§Ù„Ø®Ø§Øµ.", false);
}
const inlineKeyboard = mainMenuKeyboard;
function stoppedSectionMessage(id) { return `ğŸš«ï¸™Ø§Ù„Ù‚Ø³Ù… Ù…ØªÙˆÙ‚Ù Ø­Ø§Ù„ÙŠÙ‹Ø§\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\nğŸ”’ï¸™${buttonLabel(id)}\n\nâ›”ï¸™ØªÙ… Ø¥ÙŠÙ‚Ø§Ù Ù‡Ø°Ø§ Ø§Ù„Ù‚Ø³Ù… Ù…Ù† Ù‚Ø¨Ù„ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©.\nâ³ï¸™Ø³ÙŠÙØªØ­ Ù‚Ø±ÙŠØ¨Ù‹Ø§ Ø¨Ø¥Ø°Ù† Ø§Ù„Ù„Ù‡.\n\nğŸ“¢ï¸™ØªØ§Ø¨Ø¹ Ø§Ù„Ø¨ÙˆØª Ù„ÙŠØµÙ„Ùƒ Ø¥Ø´Ø¹Ø§Ø± Ø¹Ù†Ø¯ Ø¥Ø¹Ø§Ø¯Ø© ØªØ´ØºÙŠÙ„ Ø§Ù„Ù‚Ø³Ù….`; }
function mandatorySubscriptionKeyboard() {
    return { inline_keyboard: [
        ...requiredChannels.map(channel => [{ text: `${store.mandatoryJoinButtonText} ${channel}`, url: `https://t.me/${channel.slice(1)}` }]),
        [{ text: store.mandatoryVerifyButtonText, callback_data: "verify_subscription" }],
    ] };
}
function currencyKeyboardForUser() {
    return { inline_keyboard: [
        [{ text: "ğŸ‡¾ğŸ‡ª Ø±ÙŠØ§Ù„ ÙŠÙ…Ù†ÙŠ / Ø´Ù…Ø§Ù„", callback_data: "currency_yemen_north" }],
        [{ text: "ğŸ‡¾ğŸ‡ª Ø±ÙŠØ§Ù„ ÙŠÙ…Ù†ÙŠ / Ø¬Ù†ÙˆØ¨", callback_data: "currency_yemen_south" }],
        [{ text: "ğŸ‡¸ğŸ‡¦ Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ", callback_data: "currency_sar" }],
        [{ text: "ğŸ‡ºğŸ‡¸ Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ", callback_data: "currency_usd" }],
        ...store.customCurrencies.map(currency => [{ text: `${currency.symbol} ${currency.label} Â· $1 = ${formatNumber(currency.usdRate, 4)} ${currency.symbol}`, callback_data: `currency_custom_${currency.code}` }]),
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ù‚Ø§Ø¦Ù…Ø©", callback_data: "user_main_menu" }],
    ] };
}
const currencyKeyboard = currencyKeyboardForUser();
function profileText(userId) {
    const user = getUser(userId);
    const name = escapeHtml(String(user.displayName || (user.username ? `@${user.username}` : "Ù…Ø³ØªØ®Ø¯Ù… ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…")));
    const currency = normalizeCurrency(user.currency);
    return `ğŸ‘¤ <b>Ø§Ù„Ù…Ù„Ù Ø§Ù„Ø´Ø®ØµÙŠ</b>\n\n<b>Ø§Ù„Ø§Ø³Ù…:</b> ${name}\n<b>Ø±Ù‚Ù… Ø§Ù„Ø¢ÙŠØ¯ÙŠ:</b> <code>${userId}</code>\n<b>Ø§Ù„Ø±ØµÙŠØ¯:</b> ${formatCurrency(displayAmount(user.balance, user), 4)} ${currency.symbol}\n<b>Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ù…ØµØ±ÙˆÙ:</b> ${formatCurrency(displayAmount(user.spending ?? 0, user), 4)} ${currency.symbol}\n<b>Ø§Ù„Ø¹Ù…Ù„Ø©:</b> ${escapeHtml(currency.label)}`;
}
function profileKeyboard() {
    return { inline_keyboard: [
        [{ text: "ğŸ“‹ Ø·Ù„Ø¨Ø§ØªÙŠ", callback_data: "my_orders" }],
        [{ text: "ğŸ’³ Ø´Ø­Ù† Ø­Ø³Ø§Ø¨Ùƒ", callback_data: "top_up" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }],
    ] };
}
function customCurrenciesAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "â• Ø¥Ø¶Ø§ÙØ© Ø¹Ù…Ù„Ø©", callback_data: "currency_admin_add" }],
        ...store.customCurrencies.map(currency => [{ text: `ğŸ—‘ Ø­Ø°Ù ${currency.label} (${currency.code})`, callback_data: `currency_admin_delete_${currency.code}` }]),
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©", callback_data: "admin_panel" }],
    ] };
}
const adminCreditCurrencyKeyboard = { inline_keyboard: [
        [{ text: "ï·¼Ø¬ ÙŠÙ…Ù†ÙŠ / Ø¬Ù†ÙˆØ¨", callback_data: "admin_credit_currency_yemen_south" }],
        [{ text: "ï·¼Ø´ ÙŠÙ…Ù†ÙŠ / Ø´Ù…Ø§Ù„", callback_data: "admin_credit_currency_yemen_north" }],
        [{ text: "Ø±.Ø³ Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ", callback_data: "admin_credit_currency_sar" }],
        [{ text: "$ Ø¯ÙˆÙ„Ø§Ø± Ø£Ù…Ø±ÙŠÙƒÙŠ", callback_data: "admin_credit_currency_usd" }],
        [{ text: "ğŸ”™ Ø¥Ù„ØºØ§Ø¡", callback_data: "admin_panel" }],
    ] };
const backKeyboard = { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }]] };
const transferCurrencyChoices = {
    YER_NORTH: { code: "YER_NORTH", label: "ÙŠÙ…Ù†ÙŠ / Ø´Ù…Ø§Ù„ ğŸ‡¾ğŸ‡ª", symbol: "ï·¼Ø´" },
    YER_SOUTH: { code: "YER_SOUTH", label: "ÙŠÙ…Ù†ÙŠ / Ø¬Ù†ÙˆØ¨ ğŸ‡¾ğŸ‡ª", symbol: "ï·¼Ø¬" },
    SAR: { code: "SAR", label: "Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ ğŸ‡¸ğŸ‡¦", symbol: "Ø±.Ø³" },
    USD: { code: "USD", label: "Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ ğŸ‡ºğŸ‡¸", symbol: "$" },
};
const transferCurrencyKeyboard = { inline_keyboard: Object.values(transferCurrencyChoices).map(currency => [{ text: currency.label, callback_data: `transfer_currency_${currency.code}` }]).concat([[{ text: "ğŸ”™ Ø¥Ù„ØºØ§Ø¡", callback_data: "user_main_menu" }]]) };
const transferKeyboard = { inline_keyboard: [[{ text: "ğŸ”™ Ø¥Ù„ØºØ§Ø¡", callback_data: "user_main_menu" }]] };
const refundKeyboard = { inline_keyboard: [[{ text: "âœ… ØªØ£ÙƒÙŠØ¯ Ø·Ù„Ø¨ Ø§Ù„ØªØ¹ÙˆÙŠØ¶", callback_data: "refund_confirm" }], [{ text: "ğŸ”™ Ø¥Ù„ØºØ§Ø¡", callback_data: "user_main_menu" }]] };
const referralKeyboard = { inline_keyboard: [
        [{ text: "ğŸ“¢ ØªØ¬Ù‡ÙŠØ² Ø¥Ø¹Ù„Ø§Ù†", callback_data: "referral_ad" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }],
    ] };
function rechargeKeyboard() {
    const rows = [];
    rows.push([{ text: "ğŸ‡¾ğŸ‡ª Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹ Ù…Ù† Ø§Ù„ÙŠÙ…Ù†", callback_data: "pay_yemen" }, { text: "ğŸ‡®ğŸ‡¶ Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹ Ù…Ù† Ø§Ù„Ø¹Ø±Ø§Ù‚", callback_data: "pay_iraq" }]);
    rows.push([{ text: "ğŸ‡¯ğŸ‡´ Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹ Ù…Ù† Ø§Ù„Ø£Ø±Ø¯Ù†", callback_data: "pay_jordan" }, { text: "ğŸ‡©ğŸ‡¿ Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹ Ù…Ù† Ø§Ù„Ø¬Ø²Ø§Ø¦Ø±", callback_data: "pay_algeria" }]);
    rows.push([{ text: "ğŸ‡±ğŸ‡§ Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹ Ù…Ù† Ù„Ø¨Ù†Ø§Ù†", callback_data: "pay_lebanon" }]);
    rows.push(
        [buttonObject("payment_binance", "pay_binance")],
        [{ text: "ğŸ’  Ø´Ø§Ù… ÙƒØ§Ø´ (Ø¯ÙˆÙ„Ø§Ø±)", callback_data: "pay_bcash_syria" }],
        [buttonObject("payment_international", "pay_international")],
        [{ text: "ğŸ‘¨ğŸ»â€ğŸ’¼ğŸ§° Ù…Ø³Ø§Ø¹Ø¯Ø© Ø£Ùˆ Ø§Ø³ØªÙØ³Ø§Ø±ØŸ", callback_data: "recharge_help" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }],
    );
    return { inline_keyboard: rows };
}
function yemenPaymentKeyboard() {
    return { inline_keyboard: [[{ text: "ğŸ‡¾ğŸ‡ª Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹ Ø´Ù…Ø§Ù„", callback_data: "pay_yemen_north" }], [{ text: "ğŸ‡¾ğŸ‡ª Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹ Ø¬Ù†ÙˆØ¨", callback_data: "pay_yemen_south" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] };
}
function yemenNorthPaymentKeyboard() {
    return { inline_keyboard: [
        [buttonObject("payment_kuraimi", "pay_kuraimi")],
        [buttonObject("payment_jawali", "pay_jawali"), buttonObject("payment_cash", "pay_cash")],
        [buttonObject("payment_onecash", "pay_onecash"), buttonObject("payment_jeeb", "pay_jeeb")],
        [buttonObject("payment_north_transfer", "pay_north_transfer")],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø¯ÙØ¹ Ù…Ù† Ø§Ù„ÙŠÙ…Ù†", callback_data: "pay_yemen" }],
    ] };
}
function countryPaymentIntroKeyboard(method) {
    const methodLabel = { jordan: "ğŸ’³ Orange Money", algeria: "ğŸ’³ Ø¨Ø±ÙŠØ¯ Ø§Ù„Ø¬Ø²Ø§Ø¦Ø± â€” BaridiMob", lebanon: "ğŸ’³ Whish Money" }[method];
    const methodCallback = { jordan: "pay_jordan_orange", algeria: "pay_algeria_baridi", lebanon: "pay_lebanon_whish" }[method];
    return { inline_keyboard: [[{ text: methodLabel, callback_data: methodCallback }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø¯ÙˆÙ„", callback_data: "top_up" }]] };
}
function countryPaymentCurrencyKeyboard(method) {
    const localCode = { jordan: "JOD", algeria: "DZD" }[method];
    const localLabel = { JOD: "ğŸ‡¯ğŸ‡´ Ø§Ù„Ø¯ÙŠÙ†Ø§Ø± Ø§Ù„Ø£Ø±Ø¯Ù†ÙŠ", DZD: "ğŸ‡©ğŸ‡¿ Ø§Ù„Ø¯ÙŠÙ†Ø§Ø± Ø§Ù„Ø¬Ø²Ø§Ø¦Ø±ÙŠ" }[localCode];
    const rows = [[{ text: "ğŸ‡ºğŸ‡¸ Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ (USD)", callback_data: `country_currency_${method}_USD` }]];
    if (localCode) rows.push([{ text: localLabel, callback_data: `country_currency_${method}_${localCode}` }]);
    rows.push([{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹", callback_data: `pay_${method}` }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø¯ÙˆÙ„", callback_data: "top_up" }]);
    return { inline_keyboard: rows };
}
function countryPaymentInfo(method, usdAmount = null, localAmount = null) {
    const currencyCode = method === "jordan" ? "JOD" : method === "algeria" ? "DZD" : "USD";
    const account = method === "jordan" ? String(process.env.JORDAN_PAYMENT_ACCOUNT ?? "").trim() : String(process.env.ALGERIA_PAYMENT_ACCOUNT ?? "").trim();
    const amountLine = usdAmount === null ? "Ø§Ø®ØªØ± Ø§Ù„Ø¹Ù…Ù„Ø© Ø«Ù… Ø£Ø¯Ø®Ù„ Ø§Ù„Ù…Ø¨Ù„Øº." : `Ø§Ù„Ù…Ø¨Ù„Øº Ù„Ù„ØªØ­ÙˆÙŠÙ„: ${formatNumber(localAmount, method === "algeria" ? 0 : 2)} ${currencyCode} (Ø­ÙˆØ§Ù„ÙŠ ${formatNumber(usdAmount, 2)} Ø¯ÙˆÙ„Ø§Ø± Ø£Ù…Ø±ÙŠÙƒÙŠ)`;
    if (!account) return `ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø¯ÙØ¹ ØºÙŠØ± Ù…Ø¶Ø¨ÙˆØ·Ø© Ù„Ø¹Ù…Ù„Ø© ${currencyCode}. ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù… Ù„Ù„Ù…Ø³Ø§Ø¹Ø¯Ø©.\n\n${amountLine}`;
    return `Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹: ${currencyCode}\n\nØ§Ù„Ø­Ø³Ø§Ø¨: <code>${account}</code>\n\n${amountLine}\n\nØ¨Ø¹Ø¯ Ø§Ù„Ø¯ÙØ¹ Ø£Ø±Ø³Ù„ Ø§Ù„Ø¥ÙŠØµØ§Ù„ Ù„Ù„Ù…Ø±Ø§Ø¬Ø¹Ø©.`;
}
const rechargeBackKeyboard = { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] };
const cardRechargeKeyboard = { inline_keyboard: [
        [{ text: "ğŸŸ Ø¥Ø¯Ø®Ø§Ù„ ÙƒÙˆØ¯ Ø¨Ø·Ø§Ù‚Ø© Ø§Ù„Ø´Ø­Ù†", callback_data: "redeem_card" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }],
    ] };
const cardBackKeyboard = { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø´Ø­Ù† Ø§Ù„ÙƒØ±ÙˆØª", callback_data: "card_top_up" }]] };
function supportKeyboard() { return { inline_keyboard: [
        ...(supportUsername ? [[{ text: `ğŸ’¬ Ø§Ù„ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù… @${supportUsername}`, url: supportUrl }]] : []),
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }],
    ] }; }
const settingsKeyboard = { inline_keyboard: [
        [{ text: "ğŸ Ù…ÙƒØ§ÙØ¢ØªÙŠ ğŸ’", callback_data: "jewels" }],
        [{ text: "ğŸ“¢ Ù‚Ù†Ø§Ø© Ø§Ù„Ø·Ù„Ø¨Ø§Øª", callback_data: "orders_channel" }, { text: "ğŸ“£ Ø§Ù„Ù‚Ù†Ø§Ø© Ø§Ù„Ø±Ø³Ù…ÙŠØ©", callback_data: "official_channel" }],
        [{ text: "ğŸ”„ Ø·Ù„Ø¨ ØªØ¹ÙˆÙŠØ¶ Ù„Ø¬Ù…ÙŠØ¹ Ø·Ù„Ø¨Ø§ØªÙŠ", callback_data: "my_orders" }],
        [{ text: "ğŸ” ÙƒØ´Ù Ø·Ù„Ø¨", callback_data: "lookup_order" }],
        [{ text: "âš ï¸ Ø§Ù„Ø´Ø±ÙˆØ· ÙˆØ§Ù„ØªØ¹Ù„ÙŠÙ…Ø§Øª", callback_data: "terms" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }],
    ] };
const jewelsKeyboard = { inline_keyboard: [
        [{ text: "ğŸ’ğŸ’² ØªØ­ÙˆÙŠÙ„ Ø§Ù„Ø¬ÙˆØ§Ù‡Ø± Ø¥Ù„Ù‰ Ø±ØµÙŠØ¯", callback_data: "convert_jewels" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "settings" }],
    ] };
const ordersKeyboard = { inline_keyboard: [
        [{ text: "ğŸ” Ø·Ù„Ø¨ Ø¥Ø¹Ø§Ø¯Ø© Ø§Ù„ØªØ¹Ø¨Ø¦Ø©", callback_data: "refund" }],
        [{ text: "âŒ Ø¥Ù„ØºØ§Ø¡ Ø§Ù„Ø·Ù„Ø¨", callback_data: "cancel_order" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "settings" }],
    ] };
const settingsBackKeyboard = { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª", callback_data: "settings" }]] };
const gameCatalog = [
    ["pubg_mobile", "ğŸ® Ø¨Ø¨Ø¬ÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„ PUBG MOBILE", /pubg(?:\s*(?:mobile|uc|global|krafton))?|pubg\s*uc|uc\s*pubg|Ø¨Ø¨Ø¬ÙŠ(?:\s*(?:Ù…ÙˆØ¨Ø§ÙŠÙ„|Ù…ÙˆØ¨Ø§ÙŠÙ„ÙŠ|ÙŠÙˆØ³ÙŠ|Ø´Ø¯Ø§Øª))?/i],
    ["free_fire", "ğŸ”¥ ÙØ±ÙŠ ÙØ§ÙŠØ± FREE FIRE", /free\s*fire(?:\s*max)?|freefire|ÙØ±ÙŠ\s*ÙØ§ÙŠØ±|ÙØ±ÙŠ\s*ÙØ§ÙŠØ±\s*Ù…Ø§ÙƒØ³/i],
    ["clash_of_clans", "âš”ï¸ ÙƒÙ„Ø§Ø´ Ø£ÙˆÙ ÙƒÙ„Ø§Ù†Ø³ CLASH OF CLANS", /clash\s*of\s*clans|clashofclans|ÙƒÙ„Ø§Ø´\s*(?:Ø§ÙˆÙ|Ø£ÙˆÙ)\s*ÙƒÙ„Ø§Ù†(?:Ø³|Ø²)|ÙƒÙ„Ø§Ø´\s*ÙƒÙ„Ø§Ù†Ø³/i],
    ["mobile_legends", "ğŸ¯ Ù…ÙˆØ¨Ø§ÙŠÙ„ Ù„ÙŠØ¬Ù†Ø¯Ø² MOBILE LEGENDS", /mobile\s*legends?|mlbb|Ù…ÙˆØ¨Ø§ÙŠÙ„\s*Ù„ÙŠØ¬Ù†Ø¯(?:Ø²|Ø³)?/i],
    ["brawl_stars", "ğŸ’€ Ø¨Ø±Ø§ÙˆÙ„ Ø³ØªØ§Ø±Ø² BRAWL STARS", /brawl\s*stars|brawlstars|Ø¨Ø±Ø§ÙˆÙ„\s*Ø³ØªØ§Ø±Ø²/i],
    ["pubg_newstate", "ğŸ® Ø¨Ø¨Ø¬ÙŠ Ù†ÙŠÙˆ Ø³ØªÙŠØª PUBG NEW STATE", /pubg\s*new(?:\s*state)?|newstate|Ø¨Ø¨Ø¬ÙŠ\s*Ù†ÙŠÙˆ(?:\s*Ø³ØªÙŠØª)?/i],
    ["fortnite", "ğŸ¯ ÙÙˆØ±ØªÙ†Ø§ÙŠØª FORTNITE", /fortnite|v[- ]?bucks|ÙÙˆØ±ØªÙ†Ø§ÙŠØª|ÙÙŠ\s*Ø¨Ø§ÙƒØ³/i],
    ["farlight_84", "âš¡ ÙØ§Ø±Ù„Ø§ÙŠØª 84 FARLIGHT 84", /farlight\s*84|ÙØ§Ø±\s*Ù„Ø§ÙŠØª/i],
    ["evony", "ğŸ° Ø¥ÙŠÙÙˆÙ†ÙŠ EVONY", /evony|Ø§ÙŠÙÙˆÙ†ÙŠ|Ø¥ÙŠÙÙˆÙ†ÙŠ/i],
    ["yalla_ludo", "ğŸ² ÙŠÙ„Ø§ Ù„ÙˆØ¯Ùˆ YALLA LUDO", /yalla\s*ludo|ÙŠÙ„Ø§\s*Ù„ÙˆØ¯Ùˆ/i],
    ["boom_beach", "ğŸï¸ Ø¨ÙˆÙ… Ø¨ÙŠØªØ´ BOOM BEACH", /boom\s*beach|Ø¨ÙˆÙ…\s*Ø¨ÙŠØªØ´/i],
    ["hay_day", "ğŸšœ Ù‡Ø§ÙŠ Ø¯Ø§ÙŠ HAY DAY", /hay\s*day|Ù‡Ø§ÙŠ\s*Ø¯Ø§ÙŠ/i],
    ["lords_mobile", "ğŸ† Ù„ÙˆØ±Ø¯Ø² Ù…ÙˆØ¨Ø§ÙŠÙ„ LORDS MOBILE", /lords?\s*mobile|Ù„ÙˆØ±Ø¯Ø²?\s*Ù…ÙˆØ¨Ø§ÙŠÙ„|Ù„ÙˆØ±Ø¯Ø³?\s*Ù…ÙˆØ¨Ø§ÙŠÙ„|Ø¬ÙˆØ§Ù‡Ø±\s*Ù„ÙˆØ±Ø¯Ø³/i],
    ["minecraft", "â›ï¸ Ù…Ø§ÙŠÙ†ÙƒØ±Ø§ÙØª MINECRAFT", /minecraft|Ù…Ø§ÙŠÙ†ÙƒØ±Ø§ÙØª/i],
];
function gamesCatalogView() {
    // Ø§Ø¹Ø±Ø¶ Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ Ø§Ù„ØªÙŠ Ù„Ø¯ÙŠÙ‡Ø§ Ø¨Ø§Ù‚Ø© Ø´Ø­Ù† ÙØ¹Ù„ÙŠØ© ÙÙ‚Ø·Ø› Ù„Ø§ ØªØ¸Ù‡Ø± Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ ØºÙŠØ± Ø§Ù„Ù…ØªØ§Ø­Ø©
    // ÙÙŠ Ø§Ù„Ù…Ø¹Ø±Ø¶ Ø­ØªÙ‰ Ù„Ø§ ÙŠØ¶ØºØ· Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù… Ø¹Ù„Ù‰ Ù„Ø¹Ø¨Ø© Ø¨Ù„Ø§ Ø®Ø¯Ù…Ø©.
    const availableGames = gameCatalog.filter(([gameKey, , matcher]) => store.services.some(service => {
        if (!service.active || service.platform !== "games" || !providerScopeAllows(service, "digital") || !gamePackageEligible(service)) return false;
        const text = `${service.name} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`;
        return service.gameKey === gameKey || (!service.gameKey && matcher.test(text));
    }));

    return {
        text: "ğŸ®ï¸™Ø§Ø´Ø­Ù† Ø£Ù„Ø¹Ø§Ø¨Ùƒ Ù…Ø¹ Ø¨ÙˆØª QahTan Plus Support â€¢\n\nØ¬Ù…ÙŠØ¹ Ø§Ù„Ø®Ø¯Ù…Ø§Øª ÙÙŠ Ø§Ù„Ø£Ø³ÙÙ„ ØªØ¹Ù…Ù„ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ âœ….\n\nØ§Ø®ØªØ± Ø§Ù„Ù„Ø¹Ø¨Ø© Ø§Ù„ØªÙŠ ØªØ±ÙŠØ¯ Ø´Ø­Ù†Ù‡Ø§ Ø«Ù… Ø§Ø®ØªØ± Ø§Ù„Ø¨Ø§Ù‚Ø© ÙˆØ£Ø±Ø³Ù„ Ø£ÙŠØ¯ÙŠ Ø§Ù„Ù„Ø§Ø¹Ø¨ ğŸ‘‡",
        keyboard: { inline_keyboard: [...availableGames.map(([key, label]) => [{ text: label, callback_data: "game_" + key }]), [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }]] },
    };
}
const buttonDefaults = {
    rashq_telegram: "âœˆï¸ Ø±Ø´Ù‚ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", rashq_instagram: "ğŸ“¸ Ø±Ø´Ù‚ Ø¥Ù†Ø³ØªÙ‚Ø±Ø§Ù…", rashq_youtube: "â–¶ï¸ Ø±Ø´Ù‚ ÙŠÙˆØªÙŠÙˆØ¨", rashq_twitter: "ğŸ¦ Ø±Ø´Ù‚ ØªÙˆÙŠØªØ±", rashq_facebook: "ğŸ”µ Ø±Ø´Ù‚ ÙÙŠØ³Ø¨ÙˆÙƒ", rashq_tiktok: "ğŸµ Ø±Ø´Ù‚ ØªÙŠÙƒ ØªÙˆÙƒ", rashq_threads: "ğŸ§µ Ø±Ø´Ù‚ Ø«Ø±ÙŠØ¯Ø²", rashq_whatsapp: "ğŸŸ¢ ÙˆØ§ØªØ³Ø§Ø¨", rashq_other: "â• Ø®Ø¯Ù…Ø§Øª Ø£Ø®Ø±Ù‰",
    digital_games: "ğŸ® Ø´Ø­Ù† Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨", digital_cards: "ğŸŸ Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©", digital_back: "ğŸ”™ Ø±Ø¬ÙˆØ¹",
    payment_kuraimi: "ğŸ¦ Ø¨Ù†Ùƒ Ø§Ù„ÙƒØ±ÙŠÙ…ÙŠ", payment_iraq: "ğŸ‡®ğŸ‡¶ Ø§Ù„Ø¯ÙØ¹ Ù…Ù† Ø§Ù„Ø¹Ø±Ø§Ù‚", payment_binance: "ğŸ”¶ Binance Pay ØªÙ„Ù‚Ø§Ø¦ÙŠ", payment_bep20: "USDT (BEP20)", payment_trc20: "USDT (TRC20)", payment_onecash: "ğŸ’³ ÙˆÙ† ÙƒØ§Ø´", payment_jawali: "ğŸ“± Ø¬ÙˆØ§Ù„ÙŠ", payment_jeeb: "ğŸŸ  Ø¬ÙŠØ¨", payment_cash: "ğŸ’µ ÙƒØ§Ø´", payment_international: "ğŸŒ Ø§Ù„Ø­ÙˆØ§Ù„Ø§Øª Ø§Ù„Ø¯ÙˆÙ„ÙŠØ©", payment_north_transfer: "ğŸ“Œ Ø­ÙˆØ§Ù„Ø§Øª Ø´Ù…Ø§Ù„ÙŠØ©"
};
Object.assign(buttonDefaults, mainMenuDefaults);
function buttonLabel(id) { return String(store.buttonLabels?.[id] ?? buttonDefaults[id] ?? id); }
function customEmojiIdFromMessage(message) {
    const entities = [...(message?.entities ?? []), ...(message?.caption_entities ?? [])];
    return entities.find(entity => entity?.type === "custom_emoji" && entity.custom_emoji_id)?.custom_emoji_id;
}
function splitButtonLabel(value) { const text = String(value ?? "").trim(); const match = text.match(/^([^\p{L}\p{N}\s])\s*(.*)$/u); return { emoji: match?.[1] ?? "", name: (match?.[2] ?? text).trim() }; }
function buttonObject(id, callback_data) { const custom = String(store.buttonIcons?.[id] ?? "").trim(); const label = buttonLabel(id); const text = custom ? splitButtonLabel(label).name : label; const savedStyle = store.buttonStyles?.[id]; const style = ["primary", "success", "danger", "default"].includes(savedStyle) ? savedStyle : undefined; return { text, callback_data, ...(style ? { style } : {}), ...(custom ? { icon_custom_emoji_id: custom, __fallback_text: label } : {}) }; }
const buttonStyleLabels = { default: "Ø§ÙØªØ±Ø§Ø¶ÙŠ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", primary: "Ø£Ø²Ø±Ù‚ (Ø£Ø³Ø§Ø³ÙŠ)", success: "Ø£Ø®Ø¶Ø± (Ù†Ø¬Ø§Ø­)", danger: "Ø£Ø­Ù…Ø± (ØªÙ†Ø¨ÙŠÙ‡)" };
const buttonIndividualStyleLabels = { inherit: "ğŸŒ Ø§Ù„Ù„ÙˆÙ† Ø§Ù„Ø¹Ø§Ù…", default: "Ø§ÙØªØ±Ø§Ø¶ÙŠ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", primary: "Ø£Ø²Ø±Ù‚ (Ø£Ø³Ø§Ø³ÙŠ)", success: "Ø£Ø®Ø¶Ø± (Ù†Ø¬Ø§Ø­)", danger: "Ø£Ø­Ù…Ø± (ØªÙ†Ø¨ÙŠÙ‡)" };
const subButtonCategoryLabels = { back: "Ø£Ø²Ø±Ø§Ø± Ø§Ù„Ø±Ø¬ÙˆØ¹", paid: "Ø²Ø± ØªÙ… Ø§Ù„Ø¯ÙØ¹ / Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø¥Ø«Ø¨Ø§Øª", pagination: "Ø£Ø²Ø±Ø§Ø± Ø§Ù„ØªØ§Ù„ÙŠ ÙˆØ§Ù„Ø³Ø§Ø¨Ù‚", confirm: "Ø£Ø²Ø±Ø§Ø± Ø§Ù„ØªØ£ÙƒÙŠØ¯ ÙˆØ§Ù„Ø´Ø±Ø§Ø¡ ÙˆØ§Ù„Ù…ÙˆØ§ÙÙ‚Ø©", cancel: "Ø£Ø²Ø±Ø§Ø± Ø§Ù„Ø¥Ù„ØºØ§Ø¡ ÙˆØ§Ù„Ø±ÙØ¶ ÙˆØ§Ù„Ø­Ø°Ù" };
function buttonStyleChoiceKeyboard() {
    const selected = store.buttonStyle || "default";
    const rows = Object.entries(buttonStyleLabels).map(([style, label]) => [{ text: `${selected === style ? "âœ… " : ""}${label}`, callback_data: `button_style_set_${style}` }]);
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©", callback_data: "admin_panel" }]] };
}
function subButtonStylesAdminKeyboard() {
    const rows = Object.entries(subButtonCategoryLabels).map(([category, label]) => {
        const style = store.subButtonStyles[category] ?? "inherit";
        const styleLabel = buttonIndividualStyleLabels[style] ?? buttonIndividualStyleLabels.inherit;
        return [{ text: `${label}: ${styleLabel}`, callback_data: `sub_button_style_category_${category}` }];
    });
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©", callback_data: "admin_panel" }]] };
}
function subButtonStyleChoiceKeyboard(category) {
    const selected = store.subButtonStyles[category] ?? "inherit";
    const rows = Object.entries(buttonIndividualStyleLabels).map(([style, label]) => [{ text: `${selected === style ? "âœ… " : ""}${label}`, callback_data: `sub_button_style_set_${category}_${style}` }]);
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ø£Ù†ÙˆØ§Ø¹ Ø§Ù„Ø£Ø²Ø±Ø§Ø± Ø§Ù„ÙØ±Ø¹ÙŠØ©", callback_data: "sub_button_styles_admin" }]] };
}
function buttonColorChoiceKeyboard(id) {
    const selected = Object.hasOwn(store.buttonStyles, id) ? store.buttonStyles[id] : "inherit";
    const rows = Object.entries(buttonIndividualStyleLabels).map(([style, label]) => [{ text: `${selected === style ? "âœ… " : ""}${label}`, callback_data: `button_color_set_${id}_${style}` }]);
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ø®ÙŠØ§Ø±Ø§Øª Ø§Ù„Ø²Ø±", callback_data: `button_edit_${id}` }], [{ text: "ğŸ”™ Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø£Ø²Ø±Ø§Ø±", callback_data: "button_labels_admin" }]] };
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
                label: String(button.text ?? button.url ?? `Ø²Ø± ${buttons.length + 1}`).replace(/[\r\n]+/g, " ").slice(0, 72),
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
    const normalizeHeading = text => normalizedHeadingFor(text).replace(/^ğŸ’¸ï¸™ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø¯ÙØ¹ Ø¹Ø¨Ø±.*$/, "ğŸ’¸ï¸™ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø¯ÙØ¹ Ø¹Ø¨Ø±");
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
            const displayName = escapeHtml(String(profile.displayName || (profile.username ? `@${profile.username}` : "Ø²Ø§Ø¦Ø±")));
            const legacyHeading = normalizeHeading(`ğŸ’™ï¸™Ø£Ù‡Ù„Ø§Ù‹ Ø¨Ùƒ ${displayName}.`);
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
    if (!screen) return { inline_keyboard: [[{ text: "ğŸ”™ Ø£Ù‚Ø³Ø§Ù… ÙˆØ§Ø¬Ù‡Ø© Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…", callback_data: "user_button_colors_admin" }]] };
    const pageSize = 12;
    const allowedIndices = buttonScreenPickerIndices.get(screenId);
    const pickerButtons = allowedIndices ? screen.buttons.filter(button => allowedIndices.includes(button.index)) : screen.buttons;
    const totalPages = Math.max(1, Math.ceil(pickerButtons.length / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, Number(page) || 0));
    const visible = pickerButtons.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(button => {
        const style = store.buttonScreenColors?.[screenId]?.[button.index] ?? "inherit";
        const styleLabel = buttonIndividualStyleLabels[style] ?? buttonIndividualStyleLabels.inherit;
        return [{ text: `${button.label} â€” ${styleLabel}`, callback_data: `button_screen_item_${screenId}_${safePage}_${button.index}` }];
    });
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `button_screen_page_${screenId}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: "Ø§Ù„ØªØ§Ù„ÙŠ â¡ï¸", callback_data: `button_screen_page_${screenId}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”™ Ø£Ù‚Ø³Ø§Ù… ÙˆØ§Ø¬Ù‡Ø© Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…", callback_data: "user_button_colors_admin" }]] };
}
function buttonScreenStyleKeyboard(screenId, page, index) {
    const selected = store.buttonScreenColors?.[screenId]?.[index] ?? "inherit";
    const rows = Object.entries(buttonIndividualStyleLabels).map(([style, label]) => [{ text: `${selected === style ? "âœ… " : ""}${label}`, callback_data: `button_screen_set_${screenId}_${page}_${index}_${style}` }]);
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ø£Ø²Ø±Ø§Ø± Ù‡Ø°Ù‡ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø©", callback_data: `button_screen_page_${screenId}_${page}` }]] };
}
const userButtonColorSectionLabels = {
    main: "ğŸ  Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ© Ù„Ù„Ù…Ø³ØªØ®Ø¯Ù…",
    recharge: "ğŸ’³ Ø´Ø­Ù† Ø§Ù„Ø±ØµÙŠØ¯",
    payment_proof: "âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ / Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø¥Ø«Ø¨Ø§Øª",
    settings: "âš™ï¸ Ø§Ù„Ù…Ø²ÙŠØ¯ ÙˆØ§Ù„Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª",
    support: "ğŸ†˜ Ø·Ù„Ø¨ Ø§Ù„Ù…Ø³Ø§Ø¹Ø¯Ø©",
    card_topup: "ğŸŸ Ø´Ø­Ù† ÙƒØ±Øª",
    currency: "ğŸ’± ØªØºÙŠÙŠØ± Ø§Ù„Ø¹Ù…Ù„Ø©",
    refund: "ğŸ”„ Ø·Ù„Ø¨ ØªØ¹ÙˆÙŠØ¶",
    refund_confirmation: "âœ… ØªØ£ÙƒÙŠØ¯ Ø·Ù„Ø¨ Ø§Ù„ØªØ¹ÙˆÙŠØ¶",
    transfer: "â†”ï¸ ØªØ­ÙˆÙŠÙ„ Ø±ØµÙŠØ¯",
    transfer_currency: "ğŸ’± Ø§Ø®ØªÙŠØ§Ø± Ø¹Ù…Ù„Ø© Ø§Ù„ØªØ­ÙˆÙŠÙ„",
    referral: "ğŸ“£ Ù…Ø´Ø§Ø±ÙƒØ© Ø±Ø§Ø¨Ø· Ø§Ù„Ø¯Ø¹ÙˆØ©",
    digital: "ğŸ® Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª",
    subscriptions: "ğŸ¤– Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ø±Ù‚Ù…ÙŠØ©",
    orders: "ğŸ§¾ Ø®ÙŠØ§Ø±Ø§Øª Ø§Ù„Ø·Ù„Ø¨Ø§Øª",
};
function userButtonColorSectionsKeyboard() {
    return { inline_keyboard: [
        ...Object.entries(userButtonColorSectionLabels).map(([section, label]) => [{ text: label, callback_data: `user_button_color_section_${section}` }]),
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©", callback_data: "admin_panel" }],
    ] };
}
function userButtonColorPreview(section, userId) {
    const screens = {
        main: () => ({ text: welcomeMessage(userId), keyboard: inlineKeyboard() }),
        recharge: () => ({ text: rechargeMessage(userId), keyboard: rechargeKeyboard() }),
        payment_proof: () => ({ text: kuraimiPaymentMessage(1, normalizeCurrency(getUser(userId).currency)), keyboard: { inline_keyboard: [[{ text: "âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø¥Ø±Ø³Ø§Ù„ Ø¥Ø«Ø¨Ø§Øª)", callback_data: "kuraimi_paid" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] } }),
        settings: () => ({ text: "âš™ï¸ï¸™Ø§Ù„Ù…Ø²ÙŠØ¯ ÙˆØ§Ù„Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª\n\nØ§Ø®ØªØ± Ø§Ù„Ø®Ø¯Ù…Ø© Ø£Ùˆ Ø§Ù„Ù‚Ø³Ù… Ø§Ù„Ù…Ø·Ù„ÙˆØ¨:", keyboard: settingsKeyboard }),
        support: () => ({ text: `âš ï¸ï¸™Ø·Ù„Ø¨ Ø§Ù„Ù…Ø³Ø§Ø¹Ø¯Ø©\n\nØ¥Ø°Ø§ ÙˆØ§Ø¬Ù‡Øª Ù…Ø´ÙƒÙ„Ø© Ø£Ùˆ Ù„Ø¯ÙŠÙƒ Ø§Ø³ØªÙØ³Ø§Ø±ØŒ Ø§Ø¶ØºØ· Ø§Ù„Ø²Ø± Ø£Ø¯Ù†Ø§Ù‡ Ù„Ù„ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù… Ù…Ø¨Ø§Ø´Ø±Ø©:\n\n@${supportUsername}`, keyboard: supportKeyboard() }),
        card_topup: () => ({ text: "ğŸŸï¸™Ø´Ø­Ù† ÙƒØ±Øª\n\nØ§Ø®ØªØ± Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ Ù„Ø´Ø­Ù† Ø§Ù„ÙƒØ±Øª:", keyboard: cardRechargeKeyboard }),
        currency: () => ({ text: "ğŸ”°ï¸™Ø§Ø®ØªØ± Ø§Ù„Ø¹Ù…Ù„Ø© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø©:", keyboard: currencyKeyboard }),
        refund: () => ({ text: "ğŸ”„ï¸™Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨ Ø£Ùˆ Ø±Ø§Ø¨Ø· Ø§Ù„Ø·Ù„Ø¨ Ø§Ù„Ø°ÙŠ ØªØ±ÙŠØ¯ Ø·Ù„Ø¨ ØªØ¹ÙˆÙŠØ¶Ù‡.", keyboard: backKeyboard }),
        refund_confirmation: () => ({ text: "ğŸ”„ï¸™ØªØ£ÙƒÙŠØ¯ Ø·Ù„Ø¨ Ø§Ù„ØªØ¹ÙˆÙŠØ¶\n\nØ±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨ Ø£Ùˆ Ø§Ù„Ø±Ø§Ø¨Ø·:\n(Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø·Ù„Ø¨)\n\nØ§Ø¶ØºØ· ØªØ£ÙƒÙŠØ¯ Ù„Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø·Ù„Ø¨ Ø¥Ù„Ù‰ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©.", keyboard: refundKeyboard }),
        transfer: () => ({ text: "â†”ï¸ ØªØ­ÙˆÙŠÙ„ Ø¥Ù„Ù‰ Ù…Ø³ØªØ®Ø¯Ù…\n\nØ£Ø±Ø³Ù„ ÙƒÙˆØ¯ Ø­Ø³Ø§Ø¨ Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù… Ø£Ùˆ ID Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù… Ø§Ù„Ø±Ù‚Ù…ÙŠØŒ Ù…Ø«Ù„:\n\nBOT-00ABC12\nØ£Ùˆ: 123456789", keyboard: transferKeyboard }),
        transfer_currency: () => ({ text: "ğŸ’± Ø§Ø®ØªØ± Ø§Ù„Ø¹Ù…Ù„Ø© Ø§Ù„ØªÙŠ ØªØ±ÙŠØ¯ Ø¥Ø¯Ø®Ø§Ù„ Ù…Ø¨Ù„Øº Ø§Ù„ØªØ­ÙˆÙŠÙ„ Ø¨Ù‡Ø§:", keyboard: transferCurrencyKeyboard }),
        referral: () => ({ text: referralMessage(userId), keyboard: referralKeyboard }),
        digital: () => ({ text: "ğŸ®ï¸™Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª\n\nØ§Ø®ØªØ± Ø§Ù„Ù‚Ø³Ù… Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ ğŸ‘‡", keyboard: digitalServicesKeyboard() }),
        subscriptions: () => allSubscriptionsKeyboard(userId),
        orders: () => {
            const orders = store.orders.filter(order => order.userId === userId).slice(-20).reverse();
            if (!orders.length) return { text: "ğŸ”„ï¸™Ù„Ø§ ØªÙˆØ¬Ø¯ Ø·Ù„Ø¨Ø§Øª Ù…Ø³Ø¬Ù„Ø© ÙÙŠ Ø­Ø³Ø§Ø¨Ùƒ Ø­Ø§Ù„ÙŠÙ‹Ø§.", keyboard: ordersKeyboard };
            const user = getUser(userId);
            const text = `ğŸ“‹ Ø·Ù„Ø¨Ø§ØªÙƒ Ø§Ù„Ø£Ø®ÙŠØ±Ø©\n\n${orders.map(order => `#${order.id} | ${order.status} | ${formatCurrency(displayAmount(order.cost, user), 4)}${user.currency?.symbol ?? "ï·¼Ø¬"}${order.refundedAt ? " | â†©ï¸ Ù…Ø³ØªØ±Ø¬Ø¹" : ""}`).join("\n")}`;
            const buttons = orders.flatMap(order => [
                [{ text: `ğŸ” Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø­Ø§Ù„Ø© Ø§Ù„Ø·Ù„Ø¨ #${order.id}`, callback_data: `user_order_status_${order.id}` }],
                ...(["pending", "processing", "in_progress"].includes(String(order.status).toLowerCase()) && !order.refundedAt ? [[{ text: `âŒ Ø¥Ù„ØºØ§Ø¡ #${order.id} ÙˆØ§Ø³ØªØ±Ø¬Ø§Ø¹ Ø§Ù„Ø±ØµÙŠØ¯`, callback_data: `user_cancel_order_${order.id}` }]] : []),
            ]);
            return { text: `${text}\n\nâš ï¸ Ø³ÙŠØªÙ… Ø¬Ù„Ø¨ Ø§Ù„Ø­Ø§Ù„Ø© Ù…Ø¨Ø§Ø´Ø±Ø© Ù…Ù† Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø¹Ù†Ø¯ Ø§Ù„Ø¶ØºØ· Ø¹Ù„Ù‰ Ø²Ø± Ø§Ù„ØªØ­Ù‚Ù‚.\nâš ï¸ Ø¹Ù†Ø¯ Ø§Ù„Ø¥Ù„ØºØ§Ø¡ØŒ Ù„Ù† ÙŠÙØ¹Ø§Ø¯ Ø§Ù„Ø±ØµÙŠØ¯ Ø¥Ù„Ø§ Ø¨Ø¹Ø¯ Ù†Ø¬Ø§Ø­ Ø§Ù„Ø¥Ù„ØºØ§Ø¡ Ù„Ø¯Ù‰ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯.`, keyboard: { inline_keyboard: [...buttons, [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª", callback_data: "settings" }]] } };
        },
    };
    return screens[section]?.();
}
function digitalServicesKeyboard() { return { inline_keyboard: [[buttonObject("digital_games", "games")], [buttonObject("digital_cards", "cards")], [buttonObject("digital_back", "user_main_menu")]] }; }
const digitalLogoUrls = { games: "https://api.iconify.design/mdi:gamepad-variant.svg", cards: "https://api.iconify.design/mdi:card-bulleted-outline.svg" };
async function showUnavailableDigitalSection(chatId, messageId, section) {
    const logo = digitalLogoUrls[section];
    if (logo) await call("sendPhoto", { chat_id: chatId, photo: logo, caption: section === "games" ? "ğŸ®ï¸™Ø´Ø­Ù† Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨" : "ğŸŸï¸™Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©" });
    return editMessage(chatId, messageId, section === "games" ? "ğŸ®ï¸™Ø´Ø­Ù† Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨\n\nâš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø®Ø¯Ù…Ø§Øª Ù…ØªØ§Ø­Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§.\nØ³ÙŠØªÙ… Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ù‚Ø±ÙŠØ¨Ù‹Ø§ Ø¨Ø¥Ø°Ù† Ø§Ù„Ù„Ù‡." : "ğŸŸï¸™Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©\n\nâš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø®Ø¯Ù…Ø§Øª Ù…ØªØ§Ø­Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§.\nØ³ÙŠØªÙ… Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ù‚Ø±ÙŠØ¨Ù‹Ø§ Ø¨Ø¥Ø°Ù† Ø§Ù„Ù„Ù‡.", { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª", callback_data: "digital_services" }], [{ text: "ğŸ”™ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©", callback_data: "user_main_menu" }]] });
}
function knownGameForService(item, description) {
    const text = `${item.game_key ?? item.game ?? ""} ${item.category ?? ""} ${item.type ?? ""} ${item.platform ?? ""} ${description ?? ""} ${item.service_name ?? ""}`;
    return gameCatalog.find(([key, , matcher]) => matcher.test(text) || String(item.game_key ?? item.game ?? "").trim() === key) ?? null;
}
function gameServicesTitle(gameKey) {
    const titles = { pubg_mobile: "ğŸ®ï¸™Ø¨Ø¨Ø¬ÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„ PUBG MOBILE ğŸ“².", pubg_newstate: "ğŸ®ï¸™Ø¨Ø¨Ø¬ÙŠ Ù†ÙŠÙˆ Ø³ØªÙŠØª PUBG NEW STATE ğŸ“².", free_fire: "ğŸ”¥ï¸™ÙØ±ÙŠ ÙØ§ÙŠØ± FREE FIRE ğŸ“².", free_fire_pin: "ğŸ”¥ï¸™ÙØ±ÙŠ ÙØ§ÙŠØ± PIN FREE FIRE ğŸ“².", clash_of_clans: "âš”ï¸ï¸™ÙƒÙ„Ø§Ø´ Ø£ÙˆÙ ÙƒÙ„Ø§Ù†Ø³ CLASH OF CLANS ğŸ“².", mobile_legends: "ğŸ¯ï¸™Ù…ÙˆØ¨Ø§ÙŠÙ„ Ù„ÙŠØ¬Ù†Ø¯Ø² MOBILE LEGENDS ğŸ“².", brawl_stars: "ğŸ’€ï¸™Ø¨Ø±Ø§ÙˆÙ„ Ø³ØªØ§Ø±Ø² BRAWL STARS ğŸ“².", lords_mobile: "ğŸ†ï¸™Ù„ÙˆØ±Ø¯Ø² Ù…ÙˆØ¨Ø§ÙŠÙ„ LORDS MOBILE ğŸ“².", honor_of_kings: "ğŸ‘‘ï¸™Ø£ÙˆÙ†Ø± Ø£ÙˆÙ ÙƒÙŠÙ†ØºØ² HONOR OF KINGS ğŸ“².", blood_strike: "âš¡ï¸™Ø¨Ù„ÙˆØ¯ Ø³ØªØ±ÙŠÙƒ BLOOD STRIKE ğŸ“².", age_of_legends: "ğŸŒŸï¸™Ø¹ØµØ± Ø§Ù„Ø£Ø³Ø§Ø·ÙŠØ± AGE OF LEGENDS ğŸ“².", genshin: "ğŸŒŒï¸™Ø¬ÙŠÙ†Ø´Ù† Ø¥Ù…Ø¨Ø§ÙƒØª GENSHIN IMPACT ğŸ“².", fortnite: "ğŸ¯ï¸™ÙÙˆØ±ØªÙ†Ø§ÙŠØª FORTNITE ğŸ“².", roblox: "ğŸ§±ï¸™Ø±ÙˆØ¨Ù„ÙˆÙƒØ³ ROBLOX ğŸ“².", call_of_duty_mobile: "ğŸ”«ï¸™ÙƒÙˆÙ„ Ø£ÙˆÙ Ø¯ÙŠÙˆØªÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„ CALL OF DUTY ğŸ“².", efootball: "âš½ï¸™Ø¥ÙŠ ÙÙˆØªØ¨ÙˆÙ„ EFOOTBALL ğŸ“².", fc_mobile: "âš½ï¸™Ø¥Ù Ø³ÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„ FC MOBILE ğŸ“².", honkai: "ğŸŒ ï¸™Ù‡ÙˆÙ†ÙƒØ§ÙŠ Ø³ØªØ§Ø± Ø±ÙŠÙ„ HONKAI ğŸ“².", wild_rift: "ğŸ›¡ï¸ï¸™ÙˆØ§ÙŠÙ„Ø¯ Ø±ÙŠÙØª WILD RIFT ğŸ“².", minecraft: "â›ï¸ï¸™Ù…Ø§ÙŠÙ†ÙƒØ±Ø§ÙØª MINECRAFT ğŸ“².", arena_breakout: "ğŸª–ï¸™Ø£Ø±ÙŠÙ†Ø§ Ø¨Ø±ÙŠÙƒ Ø£ÙˆØª ARENA BREAKOUT ğŸ“².", delta_force: "ğŸ›¡ï¸ï¸™Ø¯Ù„ØªØ§ ÙÙˆØ±Ø³ DELTA FORCE ğŸ“².", league_of_legends: "âš”ï¸ï¸™Ù„ÙŠØ¬ Ø£ÙˆÙ Ù„ÙŠØ¬Ù†Ø¯Ø² LEAGUE OF LEGENDS ğŸ“².", valorant: "ğŸ¯ï¸™ÙØ§Ù„ÙˆØ±Ø§Ù†Øª VALORANT ğŸ“².", pokemon_go: "âš¡ï¸™Ø¨ÙˆÙƒÙŠÙ…ÙˆÙ† Ø¬Ùˆ POKEMON GO ğŸ“².", marvel_rivals: "ğŸ¦¸ï¸™Ù…Ø§Ø±ÙÙ„ Ø±Ø§ÙŠÙÙ„Ø² MARVEL RIVALS ğŸ“²." };
    return titles[gameKey] ?? "ğŸ®ï¸™Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ ğŸ“².";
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
        return { text: `${gameServicesTitle(gameKey)}\n\nâš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø®Ø¯Ù…Ø§Øª Ù…Ø¶Ø§ÙØ© Ù„Ù‡Ø°Ù‡ Ø§Ù„Ù„Ø¹Ø¨Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§.\nØ³ÙŠØªÙ… ØªÙØ¹ÙŠÙ„Ù‡Ø§ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ø¹Ù†Ø¯ ØªÙˆÙØ±Ù‡Ø§ Ù…Ù† Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯.`, keyboard: { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù„Ø¹Ø§Ø¨", callback_data: "games" }], [{ text: "ğŸ”™ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©", callback_data: "user_main_menu" }]] } };
    // Ù„Ø§ ØªØ¹ÙØ¯ ØªØ±ØªÙŠØ¨ Ø§Ù„Ø®Ø¯Ù…Ø§ØªØ› Ø­Ø§ÙØ¸ Ø¹Ù„Ù‰ ØªØ±ØªÙŠØ¨ MegaTec ÙƒÙ…Ø§ ÙˆØ±Ø¯ ÙÙŠ Ø§Ù„ÙƒØªØ§Ù„ÙˆØ¬.
    const rows = services.map(service => {
        const quantity = gamePackageQuantity(service);
        const membership = gamePackageIsMembership(service);
        const packagePriceBase = membership ? servicePriceInBase(service) : serviceCostInBase(service, quantity);
        const price = `${formatServicePrice(displayAmount(packagePriceBase, user))}${user.currency?.symbol ?? "ï·¼Ø¬"}`;
        const name = gameDisplayName(service).slice(0, 34);
        return [{ text: membership ? `ğŸ’  ${name}   ğŸ’° ${price}` : `ğŸ’  ${name} [ ${quantity} ]   ğŸ’° ${price}`, callback_data: "user_service_" + service.id }];
    });
    return { text: `${gameServicesTitle(gameKey)}\n\nØ§Ø®ØªØ± Ø§Ù„Ø®Ø¯Ù…Ø© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø©:`, keyboard: { inline_keyboard: [[{ text: "ğŸ® Ø§Ø³Ù… Ø§Ù„Ø®Ø¯Ù…Ø© [ Ø§Ù„Ø¹Ø¯Ø¯ ]   ğŸ’° Ø§Ù„Ø³Ø¹Ø±", callback_data: "service_header" }], ...rows, [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù„Ø¹Ø§Ø¨", callback_data: "games" }]] } };
}
function servicesKeyboard() {
    const platformButtons = { telegram: "rashq_telegram", instagram: "rashq_instagram", youtube: "rashq_youtube", twitter: "rashq_twitter", facebook: "rashq_facebook", tiktok: "rashq_tiktok", threads: "rashq_threads", whatsapp: "rashq_whatsapp", other: "rashq_other" };
    const platforms = availableRashqPlatforms(store.services, serviceBelongsToPlatform);
    return { inline_keyboard: [
        ...(platforms.length ? [[{ text: "Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ø£ÙƒØ«Ø± Ø·Ù„Ø¨Ù‹Ø§ ğŸ”¥", callback_data: "popular_services" }]] : []),
        ...platforms.map(platform => [buttonObject(platformButtons[platform], `platform_${platform}`)]),
        [{ text: "Ø±Ø¬ÙˆØ¹ â†©ï¸", callback_data: "user_main_menu" }],
    ] };
}
function buttonLabelsAdminKeyboard() {
    const ids = Object.keys(buttonDefaults);
    const rows = ids.map(id => [{ text: `${buttonLabel(id)}  [${id}]`, callback_data: `button_edit_${id}` }]);
    return { inline_keyboard: [...rows, [{ text: "ğŸ”„ Ø¥Ø¹Ø§Ø¯Ø© Ø§Ù„Ø£Ø³Ù…Ø§Ø¡ Ø§Ù„Ø§ÙØªØ±Ø§Ø¶ÙŠØ©", callback_data: "button_reset_all" }], [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]] };
}
function buttonEditChoiceKeyboard(id) { return { inline_keyboard: [[{ text: "âœï¸ ØªØ¹Ø¯ÙŠÙ„ Ø§Ø³Ù… Ø§Ù„Ø²Ø±", callback_data: `button_name_${id}` }], [{ text: "ğŸ˜€ ØªØ¹Ø¯ÙŠÙ„/Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø¥ÙŠÙ…ÙˆØ¬ÙŠ", callback_data: `button_emoji_${id}` }], [{ text: "ğŸ¨ ØªØºÙŠÙŠØ± Ù„ÙˆÙ† Ù‡Ø°Ø§ Ø§Ù„Ø²Ø±", callback_data: `button_color_${id}` }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "button_labels_admin" }]] }; }
function paymentAccountsAdminKeyboard(userId) {
    const southAccounts = store.southPaymentMethod?.accounts ?? [];
    const southRows = isOwner(userId) ? [
        [{ text: `ğŸ’³ Ø­Ø³Ø§Ø¨Ø§Øª Ø¯ÙØ¹ Ø§Ù„Ø¬Ù†ÙˆØ¨ (${southAccounts.length})`, callback_data: "south_payment_admin" }],
    ] : [];
    return { inline_keyboard: [[{ text: `ğŸ‡ºğŸ‡¸ Ø­Ø³Ø§Ø¨ Ø§Ù„Ø¯ÙˆÙ„Ø§Ø±: ${kuraimiAccounts.USD}`, callback_data: "payment_account_edit_USD" }], [{ text: `ğŸ‡¸ğŸ‡¦ Ø­Ø³Ø§Ø¨ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠ: ${kuraimiAccounts.SAR}`, callback_data: "payment_account_edit_SAR" }], [{ text: `ğŸ‡¾ğŸ‡ª Ø­Ø³Ø§Ø¨ Ø§Ù„Ø´Ù…Ø§Ù„: ${kuraimiAccounts.YER_NORTH}`, callback_data: "payment_account_edit_YER_NORTH" }], [{ text: `ğŸ‡¾ğŸ‡ª Ø­Ø³Ø§Ø¨ Ø§Ù„Ø¬Ù†ÙˆØ¨: ${kuraimiAccounts.YER_SOUTH}`, callback_data: "payment_account_edit_YER_SOUTH" }], [{ text: `ğŸ‡¾ğŸ‡ª Ø­ÙˆØ§Ù„Ø§Øª Ø´Ù…Ø§Ù„ÙŠØ©: ${paymentCommonAccounts.north_transfer}`, callback_data: "payment_account_edit_north_transfer" }], [{ text: `ğŸ’³ Ø±Ù‚Ù… Ø§Ù„Ù…Ø­Ø§ÙØ¸: ${paymentCommonAccounts.onecash}`, callback_data: "payment_account_edit_onecash" }], [{ text: `ğŸ‡®ğŸ‡¶ Ø²ÙŠÙ† ÙƒØ§Ø´: ${paymentCommonAccounts.iraq_zain_cash}`, callback_data: "payment_account_edit_iraq_zain_cash" }], [{ text: `ğŸ‡®ğŸ‡¶ Ù…Ø§Ø³ØªØ± ÙƒØ§Ø±Ø¯: ${paymentCommonAccounts.iraq_mastercard}`, callback_data: "payment_account_edit_iraq_mastercard" }], ...southRows, ...(isOwner(userId) ? [[{ text: "ğŸ”¶ Ø¥Ø¹Ø¯Ø§Ø¯ Binance Pay Ù„Ù„Ø´Ø­Ù† Ø§Ù„ØªÙ„Ù‚Ø§Ø¦ÙŠ", callback_data: "payment_account_binance" }], [{ text: "âœï¸ ØªØ¹Ø¯ÙŠÙ„ Binance Pay ID ÙˆØ¹Ù†Ø§ÙˆÙŠÙ† Ø§Ù„Ù…Ø­Ø§ÙØ¸", callback_data: "payment_destinations_admin" }]] : []), [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]] };
}
function southPaymentAdminKeyboard(userId) {
    const accounts = store.southPaymentMethod?.accounts ?? [];
    const rows = accounts.map((account, index) => [{ text: `ğŸ—‘ ${String(account.name).slice(0, 40)} â€” ${account.account}`, callback_data: `south_payment_remove_${index}` }]);
    rows.push([{ text: "â• Ø¥Ø¶Ø§ÙØ© Ø­Ø³Ø§Ø¨ Ø¨Ù†ÙƒÙŠ", callback_data: "south_payment_add" }]);
    rows.push([{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ø¯ÙØ¹", callback_data: "payment_accounts_admin" }]);
    return { inline_keyboard: rows };
}
function paymentDestinationsAdminKeyboard() {
    const destinations = paymentDestinations();
    return { inline_keyboard: [
        [{ text: `ğŸŸ¡ ØªØ¹Ø¯ÙŠÙ„ Binance Pay ID (${destinations.binancePayId})`, callback_data: "payment_destination_edit_binancePayId" }],
        [{ text: `ğŸ”´ ØªØ¹Ø¯ÙŠÙ„ Ø¹Ù†ÙˆØ§Ù† TRC20 (${destinations.trc20Address.slice(0, 8)}â€¦${destinations.trc20Address.slice(-4)})`, callback_data: "payment_destination_edit_trc20Address" }],
        [{ text: `ğŸŸ¨ ØªØ¹Ø¯ÙŠÙ„ Ø¹Ù†ÙˆØ§Ù† BEP20 (${destinations.bep20Address.slice(0, 8)}â€¦${destinations.bep20Address.slice(-4)})`, callback_data: "payment_destination_edit_bep20Address" }],
        [{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ø¯ÙØ¹", callback_data: "payment_accounts_admin" }],
    ] };
}
function binancePayCredentialsAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "ğŸ”‘ Ø¥Ø¹Ø¯Ø§Ø¯ Ù…ÙØ§ØªÙŠØ­ Binance API Ù„Ù„ØªØ­Ù‚Ù‚ Ø§Ù„ØªÙ„Ù‚Ø§Ø¦ÙŠ", callback_data: "payment_account_binance_set" }],
        [{ text: "ğŸ” Ø§Ø®ØªØ¨Ø§Ø± Ø§ØªØµØ§Ù„ Binance", callback_data: "payment_account_binance_test" }],
        [{ text: "ğŸ“¡ Ø­Ø§Ù„Ø© Ø®Ø¯Ù…Ø© Binance", callback_data: "payment_account_binance_status" }],
        [{ text: "ğŸ’° Ù‚Ø±Ø§Ø¡Ø© Ø±ØµÙŠØ¯ Binance Pay", callback_data: "payment_account_binance_balance" }],
        ...(store.binancePayCredentialsEncrypted ? [[{ text: "ğŸ—‘ Ø­Ø°Ù Ù…ÙØ§ØªÙŠØ­ Binance Ø§Ù„Ù…Ø­ÙÙˆØ¸Ø©", callback_data: "payment_account_binance_delete" }]] : []),
        [{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ø¯ÙØ¹", callback_data: "payment_accounts_admin" }],
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©", callback_data: "admin_panel" }],
    ] };
}
function tronNetworkAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "ğŸ”‘ Ø¥Ø¶Ø§ÙØ©/ØªØ­Ø¯ÙŠØ« Ù…ÙØªØ§Ø­ TronGrid", callback_data: "payment_account_tron_set_key" }],
        [{ text: "ğŸŒ Ø¥Ø¶Ø§ÙØ©/ØªØ­Ø¯ÙŠØ« Ø±Ø§Ø¨Ø· RPC", callback_data: "payment_account_tron_set_rpc" }],
        [{ text: "ğŸ” Ø§Ø®ØªØ¨Ø§Ø± Ø§ØªØµØ§Ù„ TRON", callback_data: "payment_account_tron_test" }],
        ...(store.tronNetworkSettingsEncrypted ? [[{ text: "ğŸ—‘ Ø­Ø°Ù Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª TRON Ø§Ù„Ù…Ø­ÙÙˆØ¸Ø©", callback_data: "payment_account_tron_delete" }]] : []),
        [{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ø¯ÙØ¹", callback_data: "payment_accounts_admin" }],
    ] };
}
function bscNetworkAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "ğŸŒ Ø¥Ø¶Ø§ÙØ©/ØªØ­Ø¯ÙŠØ« Ø±Ø§Ø¨Ø· RPC", callback_data: "payment_account_bsc_set_rpc" }],
        [{ text: "ğŸ” Ø§Ø®ØªØ¨Ø§Ø± Ø§ØªØµØ§Ù„ BNB Smart Chain", callback_data: "payment_account_bsc_test" }],
        ...(store.bscNetworkSettingsEncrypted ? [[{ text: "ğŸ—‘ Ø­Ø°Ù Ø±Ø§Ø¨Ø· RPC Ø§Ù„Ù…Ø­ÙÙˆØ¸", callback_data: "payment_account_bsc_delete" }]] : []),
        [{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ø¯ÙØ¹", callback_data: "payment_accounts_admin" }],
    ] };
}
function geminiApiAdminKeyboard() {
    return { inline_keyboard: [
        [{ text: "ğŸ”‘ Ø¥Ø¶Ø§ÙØ©/ØªØ­Ø¯ÙŠØ« Ù…ÙØªØ§Ø­ Gemini", callback_data: "gemini_api_set" }],
        [{ text: "ğŸ” Ø§Ø®ØªØ¨Ø§Ø± Ù…ÙØªØ§Ø­ Gemini", callback_data: "gemini_api_test" }],
        ...(store.geminiApiCredentialsEncrypted ? [[{ text: "ğŸ—‘ Ø­Ø°Ù Ù…ÙØªØ§Ø­ Gemini Ø§Ù„Ù…Ø­ÙÙˆØ¸", callback_data: "gemini_api_delete" }]] : []),
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©", callback_data: "admin_panel" }],
    ] };
}
const servicesBackKeyboard = { inline_keyboard: [[{ text: "â†©ï¸ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø®Ø¯Ù…Ø§Øª", callback_data: "new_order" }]] };
const orderBackKeyboard = { inline_keyboard: [[{ text: "ğŸ”™ Ø¥Ù„ØºØ§Ø¡ Ø§Ù„Ø·Ù„Ø¨", callback_data: "new_order" }]] };
function platformMatches(servicePlatform, platformKey) {
    const value = servicePlatform.trim().toLowerCase();
    const aliases = {
        telegram: ["telegram", "ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", "ØªÙ„Ø¬Ø±Ø§Ù…", "ØªÙ„ØºØ±Ø§Ù…"], telegram_stars: ["telegram_stars", "telegram stars", "Ù†Ø¬ÙˆÙ… ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", "Ù†Ø¬ÙˆÙ… ØªÙ„Ø¬Ø±Ø§Ù…"], telegram_premium_3m: ["telegram_premium_3m", "premium 3", "Ù…Ù…ÙŠØ² 3 Ø´Ù‡ÙˆØ±", "Ù…Ù…ÙŠØ² 3 Ø£Ø´Ù‡Ø±"], telegram_premium_6m: ["telegram_premium_6m", "premium 6", "Ù…Ù…ÙŠØ² 6 Ø´Ù‡ÙˆØ±", "Ù…Ù…ÙŠØ² 6 Ø£Ø´Ù‡Ø±"], najm: ["najm", "Ù†Ø¬Ù…", "Ù†Ø¬Ù…Ø©"], instagram: ["instagram", "Ø§Ù†Ø³ØªÙ‚Ø±Ø§Ù…", "Ø¥Ù†Ø³ØªÙ‚Ø±Ø§Ù…", "Ø§Ù†Ø³ØªØ§"], youtube: ["youtube", "ÙŠÙˆØªÙŠÙˆØ¨"], twitter: ["twitter", "ØªÙˆÙŠØªØ±", "x"], facebook: ["facebook", "ÙÙŠØ³Ø¨ÙˆÙƒ", "ÙÙŠØ³"], tiktok: ["tiktok", "ØªÙŠÙƒ ØªÙˆÙƒ", "ØªÙŠÙƒØªÙˆÙƒ", "ØªÙŠÙƒ-ØªÙˆÙƒ"], threads: ["threads", "Ø«Ø±ÙŠØ¯Ø²"], whatsapp: ["whatsapp", "ÙˆØ§ØªØ³Ø§Ø¨", "ÙˆØ§ØªØ³ Ø§Ø¨", "ÙˆØªØ³Ø§Ø¨"], snapchat: ["snapchat", "Ø³Ù†Ø§Ø¨", "Ø³Ù†Ø§Ø¨ Ø´Ø§Øª"], kick: ["kick", "ÙƒÙŠÙƒ"], subscriptions: ["subscriptions", "subscription", "chatgpt", "chat gpt", "Ø¬ ChatGPT", "gemini", "Ø¬ÙŠÙ…Ù†Ø§ÙŠ", "canva", "ÙƒØ§Ù†ÙØ§"], games: ["games", "game", "gaming", "Ø£Ù„Ø¹Ø§Ø¨", "Ø§Ù„Ø¹Ø§Ø¨", "Ù„Ø¹Ø¨Ø©", "Ø´Ø­Ù† Ø£Ù„Ø¹Ø§Ø¨"], virtual_numbers: ["virtual_numbers", "virtual numbers", "Ø£Ø±Ù‚Ø§Ù… ÙˆÙ‡Ù…ÙŠØ©", "Ø§Ø±Ù‚Ø§Ù… ÙˆÙ‡Ù…ÙŠØ©", "Ø±Ù‚Ù… ÙˆÙ‡Ù…ÙŠ"], telegram_accounts: ["telegram_accounts", "telegram accounts", "Ø­Ø³Ø§Ø¨Ø§Øª ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", "Ø­Ø³Ø§Ø¨ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…"], other: ["other", "Ø£Ø®Ø±Ù‰", "Ø§Ø®Ø±Ù‰", "Ø®Ø¯Ù…Ø§Øª Ø£Ø®Ø±Ù‰"],
    };
    const key = Object.keys(aliases).find(name => aliases[name].includes(platformKey.toLowerCase())) ?? platformKey.toLowerCase();
    return aliases[key]?.some(alias => value === alias.toLowerCase()) ?? value === key;
}
 function serviceBelongsToPlatform(service, platformKey) {
     // Ø§Ø¹ØªÙ…Ø¯ Ø¹Ù„Ù‰ Ø§Ù„ØªØµÙ†ÙŠÙ Ø§Ù„Ù†Ù‡Ø§Ø¦ÙŠ Ù„Ù„Ø®Ø¯Ù…Ø© Ø¨Ø¯Ù„ Ù‚Ø¨ÙˆÙ„ Ù‚ÙŠÙ…Ø© platform Ø§Ù„Ù‚Ø¯ÙŠÙ…Ø© Ù…Ø¨Ø§Ø´Ø±Ø©.
     // Ø¨Ø¹Ø¶ Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…Ø³ØªÙˆØ±Ø¯Ø© ÙƒØ§Ù†Øª Ù…Ø­ÙÙˆØ¸Ø© ÙƒÙ€ other Ø±ØºÙ… Ø£Ù† Ø§Ø³Ù…Ù‡Ø§ ÙŠÙˆØ¶Ø­ Ø£Ù†Ù‡Ø§
     // Ø¥Ù†Ø³ØªØ¬Ø±Ø§Ù… Ø£Ùˆ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…ØŒ ÙÙƒØ§Ù†Øª ØªØ¸Ù‡Ø± ÙÙŠ Â«Ø®Ø¯Ù…Ø§Øª Ø£Ø®Ø±Ù‰Â» ÙˆØªØªÙƒØ±Ø± ÙÙŠ Ø§Ù„Ø£Ù‚Ø³Ø§Ù….
     // Ù…ÙØ§ØªÙŠØ­ Ø£Ø²Ø±Ø§Ø± Ø§Ù„ÙˆØ§Ø¬Ù‡Ø© Ù‚ÙŠØ§Ø³ÙŠØ© Ø£ØµÙ„Ù‹Ø§ (Ù…Ø«Ù„ threads Ùˆother)ØŒ Ù„Ø°Ù„Ùƒ Ù„Ø§
     // Ù†Ù…Ø±Ø±Ù‡Ø§ Ø¹Ø¨Ø± Ù…ØµÙ†Ù Ø§Ù„ÙƒÙ„Ù…Ø§Øª Ø§Ù„Ø°ÙŠ Ù‚Ø¯ ÙŠØ¹ÙŠØ¯ other Ù„Ø¨Ø¹Ø¶ Ø§Ù„Ù…ÙØ§ØªÙŠØ­ Ø§Ù„Ø¥Ù†Ø¬Ù„ÙŠØ²ÙŠØ©.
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
    if (/ØªØµÙˆÙŠØª|Ø§Ø³ØªØ·Ù„Ø§Ø¹|vote|poll/.test(text))
        return "ØªØµÙˆÙŠØª";
    if (/Ù…ØªØ§Ø¨Ø¹|followers?|follow/.test(text))
        return "Ù…ØªØ§Ø¨Ø¹ÙŠÙ†";
    if (/Ø¥Ø¹Ø¬Ø§Ø¨|Ø§Ø¹Ø¬Ø§Ø¨|Ù„Ø§ÙŠÙƒ|likes?|like/.test(text))
        return "Ø¥Ø¹Ø¬Ø§Ø¨Ø§Øª";
    if (/Ù…Ø´Ø§Ù‡Ø¯|views?|view/.test(text))
        return "Ù…Ø´Ø§Ù‡Ø¯Ø§Øª";
    if (/ØªØ¹Ù„ÙŠÙ‚|comments?|comment/.test(text))
        return "ØªØ¹Ù„ÙŠÙ‚Ø§Øª";
    if (/Ù…Ø´Ø§Ø±ÙƒØ©|shares?|share|Ø±ÙŠØ¨ÙˆØ³Øª|retweet/.test(text))
        return "Ù…Ø´Ø§Ø±ÙƒØ§Øª";
    if (/Ø£Ù„Ø¹Ø§Ø¨|Ø§Ù„Ø¹Ø§Ø¨|game/.test(text))
        return "Ø£Ù„Ø¹Ø§Ø¨";
    if (/Ø±Ù‚Ù… ÙˆÙ‡Ù…ÙŠ|Ø£Ø±Ù‚Ø§Ù… ÙˆÙ‡Ù…ÙŠØ©|virtual.?number/.test(text))
        return "Ø£Ø±Ù‚Ø§Ù… ÙˆÙ‡Ù…ÙŠØ©";
    return "Ø®Ø¯Ù…Ø©";
}
function compactServiceName(name) {
    return name.replace(/\s+/g, " ").replace(/\|?\s*Ù…Ø²Ùˆ.?Ø¯ Ø§Ù„Ø®Ø¯Ù…Ø©\s*/gi, " ").replace(/\|?\s*Ù…Ø²ÙˆØ¯ Ø§Ù„Ø®Ø¯Ù…Ø©\s*/gi, " ").replace(/\|?\s*Ø®Ø¯Ù…Ø©\s*Ù…Ù…ÙŠØ²Ø©\s*/gi, " ").replace(/\s*[|ØŒØ›;]+\s*/g, " | ").trim().slice(0, 54).replace(/[|ØŒ,:;\-]+\s*$/, "");
}
function normalizeImportedServiceName(value, platform = "other") {
    const translations = [[/\bfollowers?\b/gi, "Ù…ØªØ§Ø¨Ø¹ÙŠÙ†"], [/\bviews?\b/gi, "Ù…Ø´Ø§Ù‡Ø¯Ø§Øª"], [/\blikes?\b/gi, "Ø¥Ø¹Ø¬Ø§Ø¨Ø§Øª"], [/\bcomments?\b/gi, "ØªØ¹Ù„ÙŠÙ‚Ø§Øª"], [/\bshares?\b/gi, "Ù…Ø´Ø§Ø±ÙƒØ§Øª"], [/\bsaves?\b/gi, "Ø­ÙØ¸"], [/\binstagram\b/gi, "Ø¥Ù†Ø³ØªØ¬Ø±Ø§Ù…"], [/\btiktok\b/gi, "ØªÙŠÙƒØªÙˆÙƒ"], [/\byoutube\b/gi, "ÙŠÙˆØªÙŠÙˆØ¨"], [/\btelegram\b/gi, "ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…"], [/\bfacebook\b/gi, "ÙÙŠØ³Ø¨ÙˆÙƒ"], [/\bfast\b|\binstant\b/gi, "ÙÙˆØ±ÙŠ"], [/\bhigh quality\b/gi, "Ø¬ÙˆØ¯Ø© Ø¹Ø§Ù„ÙŠØ©"], [/\bno drop\b|\bstable\b/gi, "Ø«Ø¨Ø§Øª"], [/\blifetime refill\b|\blifetime guarantee\b/gi, "Ø¶Ù…Ø§Ù† Ù…Ø¯Ù‰ Ø§Ù„Ø­ÙŠØ§Ø©"], [/\brefill\b|\bguarantee\b/gi, "Ø¶Ù…Ø§Ù†"]];
    let text = String(value ?? "").trim();
    for (const [pattern, replacement] of translations)
        text = text.replace(pattern, replacement);
    text = text.replace(/\[?Ù‚Ø±Ø§Ø¡Ø© Ø§Ù„ÙˆØµÙ\]?|\[?read description\]?|Ù…Ø²Ùˆ.?Ø¯\s*(?:Ø§Ù„Ø®Ø¯Ù…Ø©|Ø®Ø¯Ù…Ø©)|service provider/gi, "");
    const parts = text.split(/\s*[|ØŒØ›;â€¢]+\s*/).map(part => part.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, "").replace(/\s+/g, " ").trim()).filter(part => part.length > 1);
    const fallback = { telegram: "Ø®Ø¯Ù…Ø© ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", instagram: "Ø®Ø¯Ù…Ø© Ø¥Ù†Ø³ØªØ¬Ø±Ø§Ù…", tiktok: "Ø®Ø¯Ù…Ø© ØªÙŠÙƒØªÙˆÙƒ", youtube: "Ø®Ø¯Ù…Ø© ÙŠÙˆØªÙŠÙˆØ¨", twitter: "Ø®Ø¯Ù…Ø© ØªÙˆÙŠØªØ±", facebook: "Ø®Ø¯Ù…Ø© ÙÙŠØ³Ø¨ÙˆÙƒ", whatsapp: "Ø®Ø¯Ù…Ø© ÙˆØ§ØªØ³Ø§Ø¨", snapchat: "Ø®Ø¯Ù…Ø© Ø³Ù†Ø§Ø¨ Ø´Ø§Øª", subscriptions: "Ø§Ø´ØªØ±Ø§Ùƒ ØªØ·Ø¨ÙŠÙ‚", other: "Ø®Ø¯Ù…Ø©" }[platform] ?? "Ø®Ø¯Ù…Ø©";
    const first = parts[0] && !/^\d+$/.test(parts[0]) ? parts[0] : fallback;
    const find = (pattern) => parts.slice(1).find(part => pattern.test(part));
    const accountType = find(/Ø­Ø³Ø§Ø¨Ø§Øª Ù‚Ø¯ÙŠÙ…Ø©|Ø­Ø³Ø§Ø¨Ø§Øª Ø­Ù‚ÙŠÙ‚ÙŠØ©|Ù‚Ø¯ÙŠÙ…|Ù‚Ø¯ÙŠÙ…Ù‡|real|old/i);
    const speed = find(/ÙÙˆØ±ÙŠ|Ø³Ø±ÙŠØ¹|Ø¨Ø¯Ø¡|Ø³Ø±Ø¹Ø©|\bfast\b|\binstant\b/i);
    const guarantee = find(/Ø¶Ù…Ø§Ù†|ØªØ¹ÙˆÙŠØ¶|Ø¥Ø¹Ø§Ø¯Ø©|refill|guarantee/i);
    const quality = find(/Ø«Ø¨Ø§Øª|Ø¬ÙˆØ¯|Ø­Ù‚ÙŠÙ‚|quality|stable/i);
    const selected = [first, accountType, speed, guarantee, quality].filter(Boolean).filter((part, index, list) => list.indexOf(part) === index).slice(0, 5);
    return selected.join(" | ").slice(0, 86).replace(/[|ØŒ,:;\-]+\s*$/, "").trim() || fallback;
}
function translateServiceDescription(value) {
    const original = String(value ?? "").trim();
    if (/Gemini\s*AI\s*Pro|genuine.*Gmail|FULL\s*FAMILY|5TB\s*cloud/i.test(original)) return "Ø§Ø´ØªØ±Ø§Ùƒ Ø¬ÙŠÙ…Ù†Ø§ÙŠ Ø¨Ø±Ùˆ Ø£ØµÙ„ÙŠ ÙŠÙÙØ¹Ù‘Ù„ Ù…Ø¨Ø§Ø´Ø±Ø© Ø¹Ù„Ù‰ Ø¨Ø±ÙŠØ¯Ùƒ Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠ.\n\nâœ… Ø­Ø³Ø§Ø¨ Ø¹Ø§Ø¦Ù„ÙŠ ÙƒØ§Ù…Ù„ ÙˆÙ„ÙŠØ³ Ø¯Ø¹ÙˆØ©\nâœ… Ù…Ø³Ø§Ø­Ø© ØªØ®Ø²ÙŠÙ† Ø³Ø­Ø§Ø¨ÙŠØ© 5 ØªÙŠØ±Ø§Ø¨Ø§ÙŠØª\nâœ… Ø¥Ù…ÙƒØ§Ù†ÙŠØ© Ø¥Ø¶Ø§ÙØ© 5 Ù…Ø³ØªØ®Ø¯Ù…ÙŠÙ†\nâœ… Ø­Ø³Ø§Ø¨ Ø®Ø§Øµ ÙˆØºÙŠØ± Ù…Ø´ØªØ±Ùƒ\nâœ… Ù„Ø§ ÙŠØ­ØªØ§Ø¬ Ø¥Ù„Ù‰ Ø¨Ø·Ø§Ù‚Ø© Ø¨Ù†ÙƒÙŠØ©\nâœ… ÙŠØ¹Ù…Ù„ ÙÙŠ Ø¬Ù…ÙŠØ¹ Ø§Ù„Ø¯ÙˆÙ„ ÙˆÙ„Ø§ ÙŠØªØ·Ù„Ø¨ ØªØ­Ù‚Ù‚Ù‹Ø§\n\nğŸ“Œ Ø§Ù„Ù…Ø¯Ø©: 18 Ø´Ù‡Ø±Ù‹Ø§\nğŸ“Œ Ø§Ù„Ø¶Ù…Ø§Ù†: ØºÙŠØ± Ø´Ø§Ù…Ù„\n\nâš ï¸ Ù…Ù‡Ù… Ø¬Ø¯Ù‹Ø§: ÙŠØ¬Ø¨ Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø±Ø§Ø¨Ø· Ø§Ù„ØªÙØ¹ÙŠÙ„ Ø®Ù„Ø§Ù„ Ø³Ø§Ø¹Ø© ÙˆØ§Ø­Ø¯Ø© Ù…Ù† Ø§Ø³ØªÙ„Ø§Ù… Ø§Ù„Ø·Ù„Ø¨. ÙÙŠ Ø­Ø§Ù„ ÙˆØ¬ÙˆØ¯ Ù…Ø´ÙƒÙ„Ø©ØŒ ÙŠØ¬Ø¨ Ø¥Ø¨Ù„Ø§ØºÙ†Ø§ Ø®Ù„Ø§Ù„ Ø³Ø§Ø¹Ø© Ù…Ù† Ø§Ù„Ø§Ø³ØªÙ„Ø§Ù…. Ø¨Ø¹Ø¯ Ø§Ù†ØªÙ‡Ø§Ø¡ Ø§Ù„Ù…Ø¯Ø© Ù„Ø§ ÙŠÙ…ÙƒÙ† Ø§Ø³ØªØ¨Ø¯Ø§Ù„ Ø§Ù„Ø±Ø§Ø¨Ø· Ø£Ùˆ Ø¥Ø¹Ø§Ø¯Ø© Ø¥ØµØ¯Ø§Ø±Ù‡.";
    const translations = [[/\bthis service provides\b/gi, "Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø© ØªÙˆÙØ±"], [/\bfully automatic\b|\bautomatic delivery\b/gi, "ØªØ³Ù„ÙŠÙ… ØªÙ„Ù‚Ø§Ø¦ÙŠ Ø¨Ø§Ù„ÙƒØ§Ù…Ù„"], [/\binstant delivery\b|\bdelivered instantly\b/gi, "ØªØ³Ù„ÙŠÙ… ÙÙˆØ±ÙŠ"], [/\bhigh quality\b/gi, "Ø¬ÙˆØ¯Ø© Ø¹Ø§Ù„ÙŠØ©"], [/\breal\s+and\s+active\b/gi, "Ø­Ù‚ÙŠÙ‚ÙŠ ÙˆÙ†Ø´Ø·"], [/\b100%\s*genuine\b/gi, "Ø£ØµÙ„ÙŠ 100Ùª"], [/\bfull family account\b/gi, "Ø­Ø³Ø§Ø¨ Ø¹Ø§Ø¦Ù„ÙŠ ÙƒØ§Ù…Ù„"], [/\bnot an invite\b|\bno invite\b/gi, "Ù„ÙŠØ³ Ø¯Ø¹ÙˆØ©"], [/\bno shared\b|\bnot shared\b/gi, "ØºÙŠØ± Ù…Ø´ØªØ±Ùƒ"], [/\bprivate account\b|\bfully private\b/gi, "Ø­Ø³Ø§Ø¨ Ø®Ø§Øµ Ø¨Ø§Ù„ÙƒØ§Ù…Ù„"], [/\bno warranty\b|\bnon warranty\b/gi, "Ø¨Ø¯ÙˆÙ† Ø¶Ù…Ø§Ù†"], [/\bwarranty\b/gi, "Ø¶Ù…Ø§Ù†"], [/\bno card required\b|\bno need any card\b/gi, "Ù„Ø§ ÙŠØ­ØªØ§Ø¬ Ø¥Ù„Ù‰ Ø¨Ø·Ø§Ù‚Ø©"], [/\bworks in any country\b|\bavailable worldwide\b/gi, "ÙŠØ¹Ù…Ù„ ÙÙŠ Ø¬Ù…ÙŠØ¹ Ø§Ù„Ø¯ÙˆÙ„"], [/\bno verification required\b/gi, "Ù„Ø§ ÙŠØªØ·Ù„Ø¨ ØªØ­Ù‚Ù‚Ù‹Ø§"], [/\bcloud storage included\b/gi, "ØªØ´Ù…Ù„ Ù…Ø³Ø§Ø­Ø© ØªØ®Ø²ÙŠÙ† Ø³Ø­Ø§Ø¨ÙŠØ©"], [/\busers? can be added\b|\byou can add\b/gi, "ÙŠÙ…ÙƒÙ†Ùƒ Ø¥Ø¶Ø§ÙØ©"], [/\buse the link immediately\b/gi, "Ø§Ø³ØªØ®Ø¯Ù… Ø§Ù„Ø±Ø§Ø¨Ø· ÙÙˆØ±Ù‹Ø§"], [/\bafter purchase\b/gi, "Ø¨Ø¹Ø¯ Ø§Ù„Ø´Ø±Ø§Ø¡"], [/\bwithin one hour\b|\bwithin 1 hour\b/gi, "Ø®Ù„Ø§Ù„ Ø³Ø§Ø¹Ø© ÙˆØ§Ø­Ø¯Ø©"], [/\bif you face any issue\b/gi, "Ø¥Ø°Ø§ ÙˆØ§Ø¬Ù‡Øª Ø£ÙŠ Ù…Ø´ÙƒÙ„Ø©"], [/\breport it to us\b/gi, "Ø£Ø¨Ù„ØºÙ†Ø§ Ø¨Ù‡Ø§"], [/\bno replacement\b/gi, "Ù„Ø§ ÙŠÙˆØ¬Ø¯ Ø§Ø³ØªØ¨Ø¯Ø§Ù„"], [/\bno reissue\b/gi, "Ù„Ø§ ÙŠÙ…ÙƒÙ† Ø¥Ø¹Ø§Ø¯Ø© Ø§Ù„Ø¥ØµØ¯Ø§Ø±"], [/\bimportant note\b/gi, "Ù…Ù„Ø§Ø­Ø¸Ø© Ù…Ù‡Ù…Ø©"], [/\bsubscription\b/gi, "Ø§Ø´ØªØ±Ø§Ùƒ"], [/\bplan\b/gi, "Ø¨Ø§Ù‚Ø©"], [/\bthis service provides\b/gi, "Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø© ØªÙˆÙØ±"], [/\bservice\b/gi, "Ø§Ù„Ø®Ø¯Ù…Ø©"], [/\bproduct\b/gi, "Ø§Ù„Ù…Ù†ØªØ¬"], [/\bcode\b/gi, "ÙƒÙˆØ¯"], [/\baccount\b/gi, "Ø­Ø³Ø§Ø¨"], [/\baccounts\b/gi, "Ø­Ø³Ø§Ø¨Ø§Øª"], [/\bemail\b/gi, "Ø¨Ø±ÙŠØ¯ Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠ"], [/\bpassword\b/gi, "ÙƒÙ„Ù…Ø© Ø§Ù„Ù…Ø±ÙˆØ±"], [/\binstant\b|\bfast\b/gi, "ÙÙˆØ±ÙŠ"], [/\bdelivery\b/gi, "Ø§Ù„ØªØ³Ù„ÙŠÙ…"], [/\bavailable\b/gi, "Ù…ØªÙˆÙØ±"], [/\bin stock\b/gi, "Ù…ØªÙˆÙØ± ÙÙŠ Ø§Ù„Ù…Ø®Ø²ÙˆÙ†"], [/\bguarantee\b|\brefill\b/gi, "Ø¶Ù…Ø§Ù† ÙˆØªØ¹ÙˆÙŠØ¶"], [/\bno refill\b/gi, "Ø¨Ø¯ÙˆÙ† ØªØ¹ÙˆÙŠØ¶"], [/\bvalid\b/gi, "ØµØ§Ù„Ø­"], [/\bdays?\b/gi, "Ø£ÙŠØ§Ù…"], [/\bmonths?\b/gi, "Ø£Ø´Ù‡Ø±"], [/\bGemini\b/gi, "Ø¬ÙŠÙ…Ù†Ø§ÙŠ"], [/\bChatGPT\b/gi, "Ø´Ø§Øª Ø¬ÙŠ Ø¨ÙŠ ØªÙŠ"], [/\bGoogle\b/gi, "Ø¬ÙˆØ¬Ù„"], [/\bYouTube\b/gi, "ÙŠÙˆØªÙŠÙˆØ¨"], [/\bTelegram\b/gi, "ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…"], [/\bWhatsApp\b/gi, "ÙˆØ§ØªØ³Ø§Ø¨"]];
    let text = String(value ?? "").replace(/\r/g, "").trim();
    for (const [pattern, replacement] of translations) text = text.replace(pattern, replacement);
    const cleaned = text.split("\n").map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n").slice(0, 700);
    // Ù„Ø§ Ù†Ø¹Ø±Ø¶ Ø§Ù„Ù†Øµ Ø§Ù„Ø£ØµÙ„ÙŠ Ø¥Ø°Ø§ Ø¨Ù‚ÙŠ ÙˆØµÙ Ø¥Ù†Ø¬Ù„ÙŠØ²ÙŠ Ø¨Ø¹Ø¯ Ø§Ù„ØªØ±Ø¬Ù…Ø©Ø› Ø§Ù„Ø£ÙØ¶Ù„ ÙˆØµÙ Ø¹Ø±Ø¨ÙŠ Ù…Ø®ØªØµØ±
    // Ù…Ù† ØªØ³Ø±ÙŠØ¨ ÙˆØµÙ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ø¥Ù†Ø¬Ù„ÙŠØ²ÙŠ Ù„Ù„Ù…Ø³ØªØ®Ø¯Ù… Ø§Ù„Ø¹Ø±Ø¨ÙŠ.
    return cleaned && !/[A-Za-z]{3,}/.test(cleaned) ? cleaned : "Ù„Ø§ ØªÙˆØ¬Ø¯ ØªÙØ§ØµÙŠÙ„ Ø¹Ø±Ø¨ÙŠØ© Ù…ØªØ§Ø­Ø© Ù„Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§.";
}
async function translateProviderDescription(value) {
    const source = String(value ?? "").replace(/\r/g, "").trim();
    if (!source) return "";
    const local = translateServiceDescription(source);
    // Ø§Ù„Ø£ÙˆØµØ§Ù Ø§Ù„Ø¹Ø±Ø¨ÙŠØ© Ø£Ùˆ Ø§Ù„ØµÙŠØ§ØºØ§Øª Ø§Ù„Ø®Ø§ØµØ© Ø§Ù„ØªÙŠ Ù†Ù…Ù„Ùƒ Ù„Ù‡Ø§ ØªØ±Ø¬Ù…Ø© Ø¯Ù‚ÙŠÙ‚Ø© Ù„Ø§ ØªØ­ØªØ§Ø¬ Ø·Ù„Ø¨Ù‹Ø§ Ø®Ø§Ø±Ø¬ÙŠÙ‹Ø§.
    if (!/[A-Za-z]{3}/.test(source) || /Gemini\s*AI\s*Pro|genuine.*Gmail|FULL\s*FAMILY|5TB\s*cloud/i.test(source)) return local;
    // Ø§Ù„ØªØ±Ø¬Ù…Ø© Ø§Ù„Ø®Ø§Ø±Ø¬ÙŠØ© Ù…Ø¹Ø·Ù„Ø© Ø¹Ù…Ø¯Ù‹Ø§: Ù„Ø§ Ù†Ø¬Ù„Ø¨ ÙˆØµÙÙ‹Ø§ Ø¥Ù†Ø¬Ù„ÙŠØ²ÙŠÙ‹Ø§ Ø£Ùˆ Ù†Ø¹Ø±Ø¶Ù‡ Ø¹Ù†Ø¯ ÙØ´Ù„
    // Ø®Ø¯Ù…Ø© Ø§Ù„ØªØ±Ø¬Ù…Ø©. translateServiceDescription ÙŠØ¹ÙŠØ¯ Ø¨Ø¯ÙŠÙ„Ù‹Ø§ Ø¹Ø±Ø¨ÙŠÙ‹Ø§ Ø¢Ù…Ù†Ù‹Ø§.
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
    return /membership|member|weekly|monthly|pass|Ø¹Ø¶ÙˆÙŠØ©|Ø¹Ø¶ÙˆÙŠÙ‡|Ø£Ø³Ø¨ÙˆØ¹|Ø§Ø³Ø¨ÙˆØ¹|Ø´Ù‡Ø±ÙŠ|Ø´Ù‡Ø±ÙŠØ©|royal pass/.test(text);
}
function gamePackageIsPin(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    return /\bpin\b|ÙƒÙˆØ¯|Ø¨Ø·Ø§Ù‚Ø©/.test(text);
}
function gameDisplayName(service) {
    const text = `${service.gameKey ?? ""} ${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    const membership = gamePackageIsMembership(service);
    const pin = gamePackageIsPin(service);
    const weekly = /weekly|Ø£Ø³Ø¨ÙˆØ¹|Ø§Ø³Ø¨ÙˆØ¹/.test(text);
    const monthly = /monthly|Ø´Ù‡Ø±ÙŠ|Ø´Ù‡Ø±ÙŠØ©/.test(text);
    const membershipLabel = (game) => `Ø¹Ø¶ÙˆÙŠØ© ${game}${weekly ? " Ø§Ù„Ø£Ø³Ø¨ÙˆØ¹ÙŠØ©" : monthly ? " Ø§Ù„Ø´Ù‡Ø±ÙŠØ©" : ""}`;
    if (/pubg|Ø¨Ø¨Ø¬ÙŠ/.test(text)) return membership ? membershipLabel("Ø¨Ø¨Ø¬ÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„") : "Ø´Ø¯Ø§Øª Ø¨Ø¨Ø¬ÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„";
    if (/free\s*fire|freefire|ÙØ±ÙŠ\s*ÙØ§ÙŠØ±/.test(text)) return pin ? "Ø¨Ø·Ø§Ù‚Ø© ÙØ±ÙŠ ÙØ§ÙŠØ±" : membership ? membershipLabel("ÙØ±ÙŠ ÙØ§ÙŠØ±") : "Ø´Ø­Ù† ÙØ±ÙŠ ÙØ§ÙŠØ±";
    const labels = { pubg_mobile: "Ø´Ø¯Ø§Øª Ø¨Ø¨Ø¬ÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„", pubg_newstate: "Ø´Ø¯Ø§Øª Ø¨Ø¨Ø¬ÙŠ Ù†ÙŠÙˆ Ø³ØªÙŠØª", free_fire: "Ø´Ø­Ù† ÙØ±ÙŠ ÙØ§ÙŠØ±", free_fire_pin: "Ø¨Ø·Ø§Ù‚Ø© ÙØ±ÙŠ ÙØ§ÙŠØ±", clash_of_clans: "Ø´Ø­Ù† ÙƒÙ„Ø§Ø´ Ø£ÙˆÙ ÙƒÙ„Ø§Ù†Ø³", mobile_legends: "Ø´Ø­Ù† Ù…ÙˆØ¨Ø§ÙŠÙ„ Ù„ÙŠØ¬Ù†Ø¯Ø²", brawl_stars: "Ø´Ø­Ù† Ø¨Ø±Ø§ÙˆÙ„ Ø³ØªØ§Ø±Ø²", lords_mobile: "Ø´Ø­Ù† Ù„ÙˆØ±Ø¯Ø² Ù…ÙˆØ¨Ø§ÙŠÙ„", honor_of_kings: "Ø´Ø­Ù† Ø£ÙˆÙ†Ø± Ø£ÙˆÙ ÙƒÙŠÙ†ØºØ²", blood_strike: "Ø´Ø­Ù† Ø¨Ù„ÙˆØ¯ Ø³ØªØ±ÙŠÙƒ", age_of_legends: "Ø´Ø­Ù† Ø¹ØµØ± Ø§Ù„Ø£Ø³Ø§Ø·ÙŠØ±", genshin: "Ø´Ø­Ù† Ø¬ÙŠÙ†Ø´Ù†", fortnite: "Ø´Ø­Ù† ÙÙˆØ±ØªÙ†Ø§ÙŠØª", roblox: "Ø´Ø­Ù† Ø±ÙˆØ¨Ù„ÙˆÙƒØ³", call_of_duty_mobile: "Ø´Ø­Ù† ÙƒÙˆÙ„ Ø£ÙˆÙ Ø¯ÙŠÙˆØªÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„", efootball: "Ø´Ø­Ù† Ø¥ÙŠ ÙÙˆØªØ¨ÙˆÙ„", fc_mobile: "Ø´Ø­Ù† Ø¥Ù Ø³ÙŠ Ù…ÙˆØ¨Ø§ÙŠÙ„", honkai: "Ø´Ø­Ù† Ù‡ÙˆÙ†ÙƒØ§ÙŠ Ø³ØªØ§Ø± Ø±ÙŠÙ„", wild_rift: "Ø´Ø­Ù† ÙˆØ§ÙŠÙ„Ø¯ Ø±ÙŠÙØª", minecraft: "Ø´Ø­Ù† Ù…Ø§ÙŠÙ†ÙƒØ±Ø§ÙØª", arena_breakout: "Ø´Ø­Ù† Ø£Ø±ÙŠÙ†Ø§ Ø¨Ø±ÙŠÙƒ Ø£ÙˆØª", delta_force: "Ø´Ø­Ù† Ø¯Ù„ØªØ§ ÙÙˆØ±Ø³", league_of_legends: "Ø´Ø­Ù† Ù„ÙŠØ¬ Ø£ÙˆÙ Ù„ÙŠØ¬Ù†Ø¯Ø²", valorant: "Ø´Ø­Ù† ÙØ§Ù„ÙˆØ±Ø§Ù†Øª", pokemon_go: "Ø´Ø­Ù† Ø¨ÙˆÙƒÙŠÙ…ÙˆÙ† Ø¬Ùˆ", marvel_rivals: "Ø´Ø­Ù† Ù…Ø§Ø±ÙÙ„ Ø±Ø§ÙŠÙÙ„Ø²" };
    if (labels[service.gameKey]) return labels[service.gameKey];
    return compactServiceName(String(service.name ?? "Ø®Ø¯Ù…Ø© Ø£Ù„Ø¹Ø§Ø¨"))
        .replace(/\[[^\]]*\]/g, "")
        .replace(/[-â€“â€”]\s*\d[\d,]*\s*(?:Ø´Ø¯Ø©|Ø¬ÙˆÙ‡Ø±Ø©|Ø¬ÙˆØ§Ù‡Ø±|ÙƒÙˆÙ†Ø²|coins?|diamonds?|points?|Ù†Ø¬Ù…Ø©|Ù†Ø¬ÙˆÙ…)/gi, "")
        .replace(/\b(?:Ù…Ø¨Ø§Ø´Ø±|direct|direct top.?up)\b/gi, "")
        .replace(/\s+/g, " ").trim() || "Ø¨Ø§Ù‚Ø© Ø£Ù„Ø¹Ø§Ø¨";
}
function gamePackageMinimum(service) {
    const text = `${service.gameKey ?? ""} ${service.name ?? ""} ${service.description ?? ""}`.toLowerCase();
    return /pubg|Ø¨Ø¨Ø¬ÙŠ/.test(text) ? 60 : 10;
}
function gamePackageEligible(service) {
    // Ø§Ù„Ø¹Ø¶ÙˆÙŠØ§Øª ØªÙØ¹Ø±Ø¶ Ø¨Ø§Ø³Ù…Ù‡Ø§ ÙˆÙˆØµÙÙ‡Ø§ØŒ ÙˆÙ„Ø§ ØªÙØ¹Ø§Ù…Ù„ ÙƒÙƒÙ…ÙŠØ© Ø±Ù‚Ù…ÙŠØ©.
    if (gamePackageIsMembership(service)) return true;
    return gamePackageQuantity(service) >= gamePackageMinimum(service);
}
function gamePackageQuantity(service) {
    const direct = Number(service.quantity);
    if (Number.isFinite(direct) && direct > 1 && direct !== 1000) return Math.floor(direct);
    const text = String(service.name ?? "");
    const match = text.match(/\[\s*(\d[\d,]*)\s*\]|(?:-|\b)\s*(\d[\d,]*)\s*(?:Ø´Ø¯Ø©|Ø¬ÙˆÙ‡Ø±Ø©|Ø¬ÙˆØ§Ù‡Ø±|ÙƒÙˆÙ†Ø²|coins?|diamonds?|gems?|uc|points?|Ù†Ø¬Ù…Ø©|Ù†Ø¬ÙˆÙ…)\b/i);
    if (match) return Number((match[1] ?? match[2]).replace(/,/g, ""));
    // Ø¨Ø¹Ø¶ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ÙŠÙ† ÙŠÙƒØªØ¨ÙˆÙ† Ø§Ù„Ø¨Ø§Ù‚Ø© ÙƒØ§Ø³Ù… Ù„Ø¹Ø¨Ø© + Ø±Ù‚Ù… ÙÙ‚Ø·ØŒ Ù…Ø«Ù„ PUBG 60 Ø£Ùˆ MLBB 86.
    const bareAmount = text.match(/(?:pubg|Ø¨Ø¨Ø¬ÙŠ|free\s*fire|freefire|mlbb|mobile\s*legends?|clash|brawl|lords|genshin|fortnite|roblox|robux|Ø±ÙˆØ¨Ù„ÙˆÙƒØ³|ÙÙˆØ±ØªÙ†Ø§ÙŠØª|Ø¬ÙŠÙ†Ø´Ù†)[^\d]{0,18}(\d[\d,]*)/i);
    if (bareAmount) return Number(bareAmount[1].replace(/,/g, ""));
    return Math.max(1, Number.isFinite(direct) ? Math.floor(direct) : 1);
}
function cardAmount(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""}`;
    const matches = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:Ø±ÙŠØ§Ù„|Ø±\.?Ø³|sar|s\.?r|Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ)/gi)];
    if (matches.length) return Number(matches.at(-1)[1].replace(",", "."));
    const genericAmounts = [...text.matchAll(/(?:Ø¨Ù€|Ø¨Ù‚ÙŠÙ…Ø©|Ù‚ÙŠÙ…Ø©|Ø±ØµÙŠØ¯|amount|value)?\s*(\d+(?:[.,]\d+)?)\s*(?:Ø±ÙŠØ§Ù„|Ø±\.Ø³|sar|sr|usd|Ø¯ÙˆÙ„Ø§Ø±)?/gi)]
        .map(match => Number(match[1].replace(",", ".")))
        .filter(value => Number.isFinite(value) && value > 0 && value < 10000);
    if (genericAmounts.length) return genericAmounts.at(-1);
    const quantity = Number(service.quantity);
    return Number.isFinite(quantity) && quantity > 0 && quantity < 10000 ? quantity : Number.POSITIVE_INFINITY;
}
function cardRegionLabel(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    if (/(?:\bus\b|\busa\b|\busd\b|united states|Ø£Ù…Ø±ÙŠÙƒØ§|Ø§Ù…Ø±ÙŠÙƒØ§|Ø£Ù…Ø±ÙŠÙƒÙŠ|Ø§Ù…Ø±ÙŠÙƒÙŠ|Ø§Ù„ÙˆÙ„Ø§ÙŠØ§Øª Ø§Ù„Ù…ØªØ­Ø¯Ø©)/.test(text)) return "Ø£Ù…Ø±ÙŠÙƒÙŠØ©";
    if (/(?:\bsa\b|\bksa\b|\bsar\b|Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©|Ø³Ø¹ÙˆØ¯ÙŠ|Ø³Ø¹ÙˆØ¯ÙŠØ©|Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ|Ø±\.Ø³)/.test(text)) return "Ø³Ø¹ÙˆØ¯ÙŠØ©";
    if (/(?:\buae\b|\baed\b|Ø§Ù„Ø¥Ù…Ø§Ø±Ø§Øª|Ø§Ù…Ø§Ø±Ø§Øª|Ø¥Ù…Ø§Ø±Ø§ØªÙŠ|Ø§Ù…Ø§Ø±Ø§ØªÙŠ)/.test(text)) return "Ø¥Ù…Ø§Ø±Ø§ØªÙŠØ©";
    if (/(?:\buk\b|\bgbp\b|Ø¨Ø±ÙŠØ·Ø§Ù†ÙŠØ§|Ø¨Ø±ÙŠØ·Ø§Ù†ÙŠ|Ø§Ù„Ù…Ù…Ù„ÙƒØ© Ø§Ù„Ù…ØªØ­Ø¯Ø©)/.test(text)) return "Ø¨Ø±ÙŠØ·Ø§Ù†ÙŠØ©";
    if (/(?:\bglobal\b|\bworldwide\b|Ø¹Ø§Ù„Ù…ÙŠ|Ø¹Ø§Ù„Ù…ÙŠØ©|ÙƒÙ„ Ø§Ù„Ø¯ÙˆÙ„)/.test(text)) return "Ø¹Ø§Ù„Ù…ÙŠØ©";
    return "ØºÙŠØ± Ù…Ø­Ø¯Ø¯Ø©";
}
function cardDisplayName(service) {
    const text = `${service.name ?? ""} ${service.description ?? ""}`.toLowerCase();
    if (/stc|Ø³ÙˆØ§/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø³ÙˆØ§ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©";
    if (/mobily|Ù…ÙˆØ¨Ø§ÙŠÙ„ÙŠ/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ù…ÙˆØ¨Ø§ÙŠÙ„ÙŠ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©";
    if (/zain|Ø²ÙŠÙ†/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø²ÙŠÙ† Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©";
    if (/yaqoot|ÙŠØ§Ù‚ÙˆØª/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© ÙŠØ§Ù‚ÙˆØª Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©";
    if (/jawwy|Ø¬ÙˆÙŠ|Ø¬ÙˆÙ‘ÙŠ/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø¬ÙˆÙ‘ÙŠ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©";
    if (/google\s*play|Ø¬ÙˆØ¬Ù„\s*Ø¨Ù„Ø§ÙŠ/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø¬ÙˆØ¬Ù„ Ø¨Ù„Ø§ÙŠ";
    if (/apple|itunes|Ø§ÙŠØªÙˆÙ†Ø²/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø¢ÙŠØªÙˆÙ†Ø²";
    if (/playstation|psn|Ø¨Ù„Ø§ÙŠØ³ØªÙŠØ´Ù†/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø¨Ù„Ø§ÙŠØ³ØªÙŠØ´Ù†";
    if (/razer\s*gold|Ø±ÙŠØ²Ø±/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø±ÙŠØ²Ø± Ø¬ÙˆÙ„Ø¯";
    if (/steam|Ø³ØªÙŠÙ…/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø³ØªÙŠÙ…";
    if (/roblox|Ø±ÙˆØ¨Ù„ÙˆÙƒØ³/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø±ÙˆØ¨Ù„ÙˆÙƒØ³";
    if (/xbox|Ø§ÙƒØ³\s*Ø¨ÙˆÙƒØ³|Ø¥ÙƒØ³\s*Ø¨ÙˆÙƒØ³/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø¥ÙƒØ³ Ø¨ÙˆÙƒØ³";
    if (/amazon|Ø§Ù…Ø§Ø²ÙˆÙ†|Ø£Ù…Ø§Ø²ÙˆÙ†/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø£Ù…Ø§Ø²ÙˆÙ†";
    if (/noon|Ù†ÙˆÙ†/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ù†ÙˆÙ†";
    if (/huawei|Ù‡ÙˆØ§ÙˆÙŠ/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ù‡ÙˆØ§ÙˆÙŠ";
    if (/shein|Ø´ÙŠ\s*Ø§Ù†/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø´ÙŠ Ø¥Ù†";
    if (/aywa|Ø§ÙŠÙˆØ§|Ø£ÙŠÙˆ?Ø§/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ø£ÙŠÙˆØ§";
    if (/tango\s*live|ØªØ§Ù†Ø¬Ùˆ/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© ØªØ§Ù†Ø¬Ùˆ Ù„Ø§ÙŠÙ";
    if (/top\s*top|ØªÙˆØ¨\s*ØªÙˆØ¨/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© ØªÙˆØ¨ ØªÙˆØ¨";
    if (/netflix|Ù†ØªÙÙ„ÙƒØ³/.test(text)) return "Ø¨Ø·Ø§Ù‚Ø© Ù†ØªÙÙ„ÙƒØ³";
    return "Ø¨Ø·Ø§Ù‚Ø© Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©";
}
const cardCategoryOrder = [
    "Ø¨Ø·Ø§Ù‚Ø© Ø¢ÙŠØªÙˆÙ†Ø²", "Ø¨Ø·Ø§Ù‚Ø© Ø¥ÙƒØ³ Ø¨ÙˆÙƒØ³", "Ø¨Ø·Ø§Ù‚Ø© Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©", "Ø¨Ø·Ø§Ù‚Ø© Ø£Ù…Ø§Ø²ÙˆÙ†", "Ø¨Ø·Ø§Ù‚Ø© Ø£ÙŠÙˆØ§", "Ø¨Ø·Ø§Ù‚Ø© Ø¨Ù„Ø§ÙŠØ³ØªÙŠØ´Ù†", "Ø¨Ø·Ø§Ù‚Ø© ØªØ§Ù†Ø¬Ùˆ Ù„Ø§ÙŠÙ", "Ø¨Ø·Ø§Ù‚Ø© ØªÙˆØ¨ ØªÙˆØ¨", "Ø¨Ø·Ø§Ù‚Ø© Ø¬ÙˆØ¬Ù„ Ø¨Ù„Ø§ÙŠ", "Ø¨Ø·Ø§Ù‚Ø© Ø±ÙŠØ²Ø± Ø¬ÙˆÙ„Ø¯", "Ø¨Ø·Ø§Ù‚Ø© Ø²ÙŠÙ† Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©", "Ø¨Ø·Ø§Ù‚Ø© Ø³ØªÙŠÙ…", "Ø¨Ø·Ø§Ù‚Ø© Ø³ÙˆØ§ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©", "Ø¨Ø·Ø§Ù‚Ø© Ø´ÙŠ Ø¥Ù†", "Ø¨Ø·Ø§Ù‚Ø© Ù…ÙˆØ¨Ø§ÙŠÙ„ÙŠ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©", "Ø¨Ø·Ø§Ù‚Ø© Ù†ØªÙÙ„ÙƒØ³", "Ø¨Ø·Ø§Ù‚Ø© Ù†ÙˆÙ†", "Ø¨Ø·Ø§Ù‚Ø© Ù‡ÙˆØ§ÙˆÙŠ", "Ø¨Ø·Ø§Ù‚Ø© ÙŠØ§Ù‚ÙˆØª Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©", "Ø¨Ø·Ø§Ù‚Ø© Ø¬ÙˆÙ‘ÙŠ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©", "Ø¨Ø·Ø§Ù‚Ø© Ø±ÙˆØ¨Ù„ÙˆÙƒØ³"
];
function cardCategoryServices(label) {
    return store.services.filter(service => service.active && isDigitalCatalogService(service) && serviceBelongsToPlatform(service, "cards") && cardDisplayName(service) === label);
}
function cardCategoriesKeyboard(userId) {
    const available = new Set(store.services.filter(service => service.active && isDigitalCatalogService(service) && serviceBelongsToPlatform(service, "cards")).map(cardDisplayName));
    const labels = cardCategoryOrder.filter(label => available.has(label));
    if (!labels.length) return { text: "ğŸŸï¸™Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©\n\nâš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø¨Ø·Ø§Ù‚Ø§Øª Ù…ØªØ²Ø§Ù…Ù†Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§. Ø³ØªØ¸Ù‡Ø± ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ø¨Ø¹Ø¯ ØªØ´ØºÙŠÙ„ Ù…Ø²Ø§Ù…Ù†Ø© Megatec.", keyboard: { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª", callback_data: "digital_services" }]] } };
    return {
        text: "âœ… Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…ØªÙˆÙØ±Ø© ÙÙŠ Ù‚Ø³Ù… - Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ© ğŸ’³\nğŸ’¡ Ø§Ø¶ØºØ· Ø¹Ù„Ù‰ Ù†ÙˆØ¹ Ø§Ù„Ø¨Ø·Ø§Ù‚Ø© Ù„Ø¹Ø±Ø¶ Ø§Ù„ÙØ¦Ø§Øª ÙˆØ§Ù„Ø¨Ø§Ù‚Ø§Øª ÙˆØ¥Ø±Ø³Ø§Ù„ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø·Ù„Ø¨.\nâš ï¸ Ø§Ù„Ø£Ø³Ø¹Ø§Ø± Ø§Ù„Ù…Ø¹Ø±ÙˆØ¶Ø© Ø­Ø³Ø¨ Ø¹Ù…Ù„Ø© Ø­Ø³Ø§Ø¨Ùƒ.",
        keyboard: { inline_keyboard: [...labels.map((label, index) => [{ text: `ğŸ’³ Ø¨Ø·Ø§Ù‚Ø§Øª ${label.replace(/^Ø¨Ø·Ø§Ù‚Ø©\s*/, "")}`, callback_data: `card_category_${cardCategoryOrder.indexOf(label)}` }]), [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª", callback_data: "digital_services" }]] },
    };
}
function cardPackagesKeyboard(label, userId) {
    const user = getUser(userId);
    // Ø­Ø§ÙØ¸ Ø¹Ù„Ù‰ ØªØ±ØªÙŠØ¨ MegaTec Ø§Ù„Ø£ØµÙ„ÙŠØ› Ù„Ø§ ØªÙØ±ØªØ¨ Ø§Ù„Ø¨Ø§Ù‚Ø§Øª Ø­Ø³Ø¨ Ø§Ù„Ù‚ÙŠÙ…Ø©.
    const services = cardCategoryServices(label);
    const rows = services.map(service => [{ text: serviceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
    return { text: `âœ… ${label}\n\nğŸ’¡ Ø§Ø®ØªØ± Ø§Ù„Ø®Ø¯Ù…Ø© Ø£Ùˆ Ø§Ù„Ù‚ÙŠÙ…Ø© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© Ù„Ø¥Ø±Ø³Ø§Ù„ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø·Ù„Ø¨.\nâš ï¸ Ø§Ù„Ø³Ø¹Ø± Ø­Ø³Ø¨ Ø¹Ù…Ù„Ø© Ø­Ø³Ø§Ø¨Ùƒ.`, keyboard: { inline_keyboard: [[{ text: `ğŸ’³ Ø§Ø³Ù… Ø§Ù„Ø®Ø¯Ù…Ø© [ Ø§Ù„Ù‚ÙŠÙ…Ø© ]   ğŸ’° Ø§Ù„Ø³Ø¹Ø±`, callback_data: "service_header" }], ...rows, [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©", callback_data: "cards" }]] } };
}
function cardDenominationLabel(service, amount) {
    if (!Number.isFinite(amount)) return "";
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    const region = cardRegionLabel(service);
    const unit = /(?:\busd\b|\bç¾å…ƒ\b|Ø¯ÙˆÙ„Ø§Ø±|\$)/.test(text) || region === "Ø£Ù…Ø±ÙŠÙƒÙŠØ©" ? "Ø¯ÙˆÙ„Ø§Ø± Ø£Ù…Ø±ÙŠÙƒÙŠ" : /(?:\bsar\b|\bksa\b|Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ|Ø±\.Ø³|Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠØ©|Ø³Ø¹ÙˆØ¯ÙŠ|Ø³Ø¹ÙˆØ¯ÙŠØ©)/.test(text) || region === "Ø³Ø¹ÙˆØ¯ÙŠØ©" ? "Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ" : /(?:\baed\b|\buae\b|Ø¯Ø±Ù‡Ù…|Ø§Ù„Ø¥Ù…Ø§Ø±Ø§Øª|Ø§Ù…Ø§Ø±Ø§Øª)/.test(text) || region === "Ø¥Ù…Ø§Ø±Ø§ØªÙŠØ©" ? "Ø¯Ø±Ù‡Ù… Ø¥Ù…Ø§Ø±Ø§ØªÙŠ" : "Ù‚ÙŠÙ…Ø©";
    const regionText = region !== "ØºÙŠØ± Ù…Ø­Ø¯Ø¯Ø©" ? ` (${region})` : "";
    return `[ ${amount.toLocaleString("ar-SA")} ${unit}${regionText} ]`;
}
function serviceButtonLabel(service, user) {
    const price = `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user))}${user.currency?.symbol ?? "ï·¼Ø¬"}`;
    const classified = classifyProviderService({ platform: service.platform, category: service.category, type: service.serviceType, name: service.name, service: service.description });
    if (classified === "games") {
        const quantity = gamePackageQuantity(service);
        const name = gameDisplayName(service).slice(0, 52);
        return gamePackageIsMembership(service) ? `ğŸ® ${name}   ğŸ’° ${price}` : `ğŸ® ${name} [ ${quantity} ]   ğŸ’° ${price}`;
    }
    if (classified === "cards") {
        const amount = cardAmount(service);
        const amountText = cardDenominationLabel(service, amount);
        const cardPrice = price;
        return `ğŸ’³ ${cardDisplayName(service)}${amountText}   ğŸ’° ${cardPrice}`;
    }
    const kind = serviceKindLabel(service);
    const prefix = `ğŸ”¹ ${kind} | `;
    const stock = Number(service.stock);
    const stockText = isAiActivationService(service) && (service.inventoryFulfillment || (Number.isFinite(stock) && stock > 0)) ? ` [${Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0}]` : "";
    const mode = serviceBillingMode(service);
    const unitSuffix = mode === "fixed" ? "/Ø¨Ø§Ù‚Ø©" : mode === "per_unit" ? "/ÙˆØ­Ø¯Ø©" : "/1K";
    const suffix = ` â— ${price}${unitSuffix}${stockText}`;
    const available = Math.max(8, 64 - prefix.length - suffix.length);
    const displayName = service.name;
    const name = compactServiceName(displayName).slice(0, available);
    return `${prefix}${name}${suffix}`;
}
function aiActivationServiceButtonLabel(service, user) {
    const provider = service.providerId ? store.providers.find(item => String(item.id) === String(service.providerId)) : undefined;
    const sourceName = compactServiceName(String(provider?.name ?? (service.inventoryFulfillment ? "Ù…Ø®Ø²ÙˆÙ†" : "ÙŠØ¯ÙˆÙŠ"))).slice(0, 6);
    const source = `${sourceName}${provider?.id ? `#${provider.id}` : ""}`.slice(0, 10);
    const price = `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user))}${user.currency?.symbol ?? "ï·¼Ø¬"}`;
    const stock = Number(service.stock);
    const stockText = service.inventoryFulfillment || (service.stockKnown !== false && Number.isFinite(stock) && stock > 0)
        ? ` [${Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0}]`
        : "";
    const prefix = "ğŸ§  ";
    const suffix = ` Â· ${source} â— ${price}${stockText}`;
    const nameLength = Math.max(4, 64 - prefix.length - suffix.length);
    return `${prefix}${compactServiceName(service.name).slice(0, nameLength)}${suffix}`;
}
function subscriptionProgramKey(service) {
    const text = `${service.name} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    if (/gemini|Ø¬ÙŠÙ…Ù†Ø§ÙŠ/.test(text))
        return "gemini";
    if (/chat\s*gpt|chatgpt|Ø´Ø§Øª\s*Ø¬ÙŠ\s*Ø¨ÙŠ\s*ØªÙŠ/.test(text))
        return "chatgpt";
    if (/canva|ÙƒØ§Ù†ÙØ§/.test(text))
        return "canva";
    if (/bein\s*(?:sports|Ø³Ø¨ÙˆØ±Øª)|Ø¨ÙŠÙ†\s*Ø³Ø¨ÙˆØ±Øª|Ø¨ÙŠ\s*Ø¥Ù†/.test(text)) return "bein_sports";
    if (/netflix|Ù†ØªÙÙ„ÙƒØ³/.test(text)) return "netflix";
    if (/Ø´Ø§Ù‡Ø¯|shahid/.test(text)) return "shahid";
    if (/crunchy|ÙƒØ±Ù†Ø´ÙŠ/.test(text)) return "crunchyroll";
    if (/iptv|Ù†ÙˆÙØ§/.test(text)) return "iptv";
    if (/space\s*toon|Ø³Ø¨ÙŠØ³ ØªÙˆÙ†/.test(text)) return "spacetoon";
    if (/watch.?it|ÙˆØ§ØªØ´ Ø§Øª/.test(text)) return "watchit";
    if (/noor\s*play|Ù†ÙˆØ± Ø¨Ù„Ø§ÙŠ/.test(text)) return "noorplay";
    if (/microsoft|ÙˆÙŠÙ†Ø¯ÙˆØ²|Ù…Ø§ÙŠÙƒØ±ÙˆØ³ÙˆÙØª/.test(text)) return "microsoft";
    if (/kaspersky|ÙƒØ§Ø³Ø¨Ø±/.test(text)) return "kaspersky";
    return "other";
}
function subscriptionProgramLabel(key) {
    return { bein_sports: "ğŸŸ beIN Sports", gemini: "âœ¨ Gemini", chatgpt: "ğŸ¤– ChatGPT", canva: "ğŸ¨ Canva", netflix: "ğŸ¬ Netflix", shahid: "ğŸ“º Ø´Ø§Ù‡Ø¯", crunchyroll: "ğŸ¥ Crunchyroll", iptv: "ğŸ“¡ IPTV ÙˆÙ†ÙˆÙØ§", spacetoon: "ğŸ“º Ø³Ø¨ÙŠØ³ ØªÙˆÙ†", watchit: "ğŸ ÙˆØ§ØªØ´ Ø§Øª", noorplay: "ğŸ­ Ù†ÙˆØ± Ø¨Ù„Ø§ÙŠ", microsoft: "ğŸªŸ Microsoft Windows", kaspersky: "ğŸ›¡ Kaspersky", other: "ğŸ“¦ Ø¨Ø±Ø§Ù…Ø¬ Ø£Ø®Ø±Ù‰" }[key] ?? "ğŸ“¦ Ø¨Ø±Ø§Ù…Ø¬ Ø£Ø®Ø±Ù‰";
}
function subscriptionServicesKeyboard(userId) {
    // Ø§Ø¹Ø±Ø¶ Ø£Ø³Ù…Ø§Ø¡ Ø¨Ø±Ø§Ù…Ø¬ Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø£ÙˆÙ„Ù‹Ø§ØŒ Ø«Ù… Ø¨Ø§Ù‚Ø§Øª Ø§Ù„Ø¨Ø±Ù†Ø§Ù…Ø¬ ÙˆØ£Ø³Ø¹Ø§Ø±Ù‡Ø§.
    const services = store.services.filter(service => service.active && isDigitalCatalogService(service) && isSubscriptionService(service) && !isAiActivationService(service));
    const order = ["bein_sports", "gemini", "chatgpt", "canva", "netflix", "shahid", "crunchyroll", "iptv", "spacetoon", "watchit", "noorplay", "microsoft", "kaspersky", "other"];
    const rows = [];
    for (const key of order) {
        const grouped = services.filter(service => subscriptionProgramKey(service) === key);
        if (!grouped.length)
            continue;
        rows.push([{ text: `ğŸ“¦ ${subscriptionProgramLabel(key)} (${grouped.length})`, callback_data: `subscription_group_${key}` }]);
    }
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù‚Ø³Ø§Ù… Ø§Ù„Ø±Ù‚Ù…ÙŠØ©", callback_data: "digital_subscriptions" }]] };
}
function aiActivationKeyboard(userId) {
    const user = getUser(userId);
    const services = store.services.filter(service => service.active && isSubscriptionService(service) && isAiActivationService(service) && (!service.inventoryFulfillment || (Array.isArray(service.stockItems) && service.stockItems.length > 0)));
    const rows = services.map(service => [{ text: aiActivationServiceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
    return { text: "ğŸ§ ï¸™ØªÙØ¹ÙŠÙ„ Ø§Ù„Ø°ÙƒØ§Ø¡ Ø§Ù„Ø§ØµØ·Ù†Ø§Ø¹ÙŠ\n\nØ§Ø®ØªØ± Ø§Ù„Ø®Ø¯Ù…Ø© Ø£Ùˆ Ø§Ù„Ø¨Ø§Ù‚Ø© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© ğŸ‘‡", keyboard: { inline_keyboard: [...rows, ...(rows.length ? [] : [[{ text: "âš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø®Ø¯Ù…Ø§Øª Ù…ØªØ§Ø­Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§", callback_data: "service_header" }]]), [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø£Ù‚Ø³Ø§Ù… Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", callback_data: "digital_subscriptions" }]] } };
}
function subscriptionGroupKeyboard(key, userId) {
    const user = getUser(userId);
    const services = store.services.filter(service => service.active && isDigitalCatalogService(service) && isSubscriptionService(service) && subscriptionProgramKey(service) === key);
    const rows = services.map(service => [{ text: serviceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
    return { text: `âœ… ${subscriptionProgramLabel(key)}\n\nØ§Ø®ØªØ± Ø§Ù„ÙØ¦Ø© Ø£Ùˆ Ø§Ù„Ø¨Ø§Ù‚Ø© Ù„Ø¹Ø±Ø¶ Ø§Ù„Ø³Ø¹Ø± ğŸ‘‡`, keyboard: { inline_keyboard: [[{ text: `ğŸ“¦ ${subscriptionProgramLabel(key)} [ Ø§Ù„ÙØ¦Ø© | Ø§Ù„Ù…Ø¯Ø© | Ø§Ù„Ø³Ø¹Ø± ]`, callback_data: "service_header" }], ...rows, [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", callback_data: "digital_subscriptions" }]] } };
}
function allSubscriptionsKeyboard(userId) {
    const hasAi = store.services.some(service => service.active && isSubscriptionService(service) && isAiActivationService(service));
    const hasPrograms = store.services.some(service => service.active && isDigitalCatalogService(service) && isSubscriptionService(service) && !isAiActivationService(service));
    return { text: "ğŸ¤–ï¸™Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ù…Ø¯ÙÙˆØ¹Ø©\n\nØ§Ø®ØªØ± Ø§Ù„Ù‚Ø³Ù… Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ ğŸ‘‡", keyboard: { inline_keyboard: [[{ text: `ğŸ§  ØªÙØ¹ÙŠÙ„ Ø§Ù„Ø°ÙƒØ§Ø¡ Ø§Ù„Ø§ØµØ·Ù†Ø§Ø¹ÙŠ`, callback_data: "subscription_ai_activation" }], [{ text: `ğŸ¤– Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ø¨Ø±Ø§Ù…Ø¬`, callback_data: "subscription_software" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }]] } };
}
const digitalSubscriptionKeyboard = { inline_keyboard: [[{ text: "ğŸ“¦ Ø¬Ù…ÙŠØ¹ Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª ÙˆØ§Ù„Ø®Ø¯Ù…Ø§Øª", callback_data: "digital_subscriptions" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "user_main_menu" }]] };
function digitalServiceCategory(service) {
    const text = `${service.platform ?? ""} ${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    if (/chatgpt|chat\s*gpt|gemini|Ø¬ÙŠÙ…Ù†Ø§ÙŠ|canva|ÙƒØ§Ù†ÙØ§|Ø¨Ø±Ù†Ø§Ù…Ø¬|microsoft|Ù…Ø§ÙŠÙƒØ±ÙˆØ³ÙˆÙØª|windows|ÙˆÙŠÙ†Ø¯ÙˆØ²|kaspersky|ÙƒØ§Ø³Ø¨Ø±|copilot|ÙƒÙˆØ¨Ø§ÙŠÙ„ÙˆØª/.test(text))
        return "apps";
    if (/Ø¯Ø±Ø¯Ø´Ø©|chat|discord|Ø¯ÙŠØ³ÙƒÙˆØ±Ø¯|imo|imo live|yoho|litmatch|Ù„ÙŠØª Ù…Ø§ØªØ´|tango|ØªØ§Ù†Ø¬Ùˆ|bigo|Ø¨ÙŠØ¬Ùˆ|yalla|ÙŠÙ„Ø§|hago|Ù‡Ø§Ø¬Ùˆ|ØºØ±ÙØ© ØµÙˆØªÙŠØ©|Ù…ÙƒØ§Ù„Ù…Ø§Øª/.test(text))
        return "chat";
    if (/Ø¨Ø«|stream|streaming|netflix|Ù†ØªÙÙ„ÙƒØ³|Ø´Ø§Ù‡Ø¯|shahid|osn|bein|sports|space toon|spacetoon|Ø³Ø¨ÙŠØ³ ØªÙˆÙ†|disney|hbo|starz|iptv|Ø§Ù†Ù…ÙŠ|anime|Ø§ÙÙ„Ø§Ù…|Ù…Ø³Ù„Ø³Ù„Ø§Øª/.test(text))
        return "streaming";
    return "other";
}
function isAiActivationService(service) {
    const provider = service.providerId ? store.providers.find(item => String(item.id) === String(service.providerId)) : undefined;
    const text = `${service.name ?? ""} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`.toLowerCase();
    return provider?.scope === "ai_activation" || /ØªÙØ¹ÙŠÙ„\s*(?:Ø§Ù„Ø°ÙƒØ§Ø¡|ai)|ai[_\s-]*activation|activation\s*(?:chatgpt|gemini|canva|copilot)|Ø°ÙƒØ§Ø¡\s*Ø§ØµØ·Ù†Ø§Ø¹ÙŠ/.test(text);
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
        || /Ù…ØªØ§Ø¨Ø¹|Ù…Ø´Ø§Ù‡Ø¯|Ø¥Ø¹Ø¬Ø§Ø¨|Ø§Ø¹Ø¬Ø§Ø¨|Ù„Ø§ÙŠÙƒ|ØªØ¹Ù„ÙŠÙ‚|ØªÙØ§Ø¹Ù„|Ù…Ø´Ø§Ø±ÙƒØ©|Ø±Ø´Ù‚|followers?|views?|likes?|comments?|engagement/.test(text);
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
    return /telegram|ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…|ØªÙ„Ø¬Ø±Ø§Ù…|ØªÙ„ÙŠØ¬Ø±Ø§Ù…/.test(text) && /premium|Ù…Ù…ÙŠØ²|Ø¨Ø±ÙŠÙ…ÙŠÙˆÙ…/.test(text) && /(?:\d+\s*(?:months?|month|mo|m|Ø´Ù‡Ø±|Ø´Ù‡ÙˆØ±|Ø§Ø´Ù‡Ø±|Ø£Ø´Ù‡Ø±)|subscription|Ø§Ø´ØªØ±Ø§Ùƒ|ØªÙØ¹ÙŠÙ„|Ø¨Ø§Ù‚Ø©)/.test(text);
}
function subscriptionConfirmationMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const instructions = hasProviderUsageInstructions(service) ? `\n\nğŸ“–ï¸™ØªØ¹Ù„ÙŠÙ…Ø§Øª Ø§Ù„Ø§Ø³ØªØ®Ø¯Ø§Ù…:\n${escapeHtml(serviceUsageInstructions(service))}` : "";
    return `âœ…ï¸™ØªÙ… Ø§Ø®ØªÙŠØ§Ø± Ø§Ù„Ø¨Ø§Ù‚Ø© Ø¨Ù†Ø¬Ø§Ø­\n\nğŸ¤–ï¸™Ø§Ù„Ø¨Ø±Ù†Ø§Ù…Ø¬: ${escapeHtml(service.name)}\nğŸ’°ï¸™Ø§Ù„Ø³Ø¹Ø±: ${price}${user.currency?.symbol ?? "ï·¼Ø¬"}${providerDescriptionBlock(service)}${instructions}\n\nØ§Ø¶ØºØ· Â«ØªØ£ÙƒÙŠØ¯ ÙˆØ¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø·Ù„Ø¨Â» Ù„Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø·Ù„Ø¨ Ø¥Ù„Ù‰ Ø§Ù„Ù…Ø²ÙˆØ¯.`;
}
function aiQuantityMessage(service, user) {
    const unitPrice = formatServicePrice(displayAmount(serviceUnitPriceInBase(service, 1), user));
    const stock = Number(service.stock);
    const stockText = Number.isFinite(stock) && stock > 0 ? `\nğŸ“¦ï¸™Ø§Ù„Ù…Ø®Ø²ÙˆÙ† Ø§Ù„Ù…ØªÙˆÙØ±: ${stock} ÙƒÙˆØ¯` : "";
    return `ğŸ§ ï¸™${escapeHtml(service.name)}\n\n${providerDescriptionBlock(service)}\n\nğŸ’°ï¸™Ø³Ø¹Ø± Ø§Ù„ÙƒÙˆØ¯: ${unitPrice}${user.currency?.symbol ?? "ï·¼Ø¬"}${stockText}\n\nâœï¸ Ø£Ø±Ø³Ù„ Ø§Ù„ÙƒÙ…ÙŠØ© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© ÙŠØ¯ÙˆÙŠÙ‹Ø§ØŒ Ù…Ø«Ù„: 1 Ø£Ùˆ 30`;
}
function manualActivationDetailsMessage(service, user) {
    const unitPrice = formatServicePrice(displayAmount(servicePriceInBase(service), user));
    const stock = Array.isArray(service.stockItems) ? service.stockItems.length : Math.max(0, Number(service.stock) || 0);
    const description = String(service.description ?? "").trim();
    return `ğŸ§ ï¸™${escapeHtml(service.name)}\n\nğŸ’°ï¸™Ø§Ù„Ø³Ø¹Ø± Ù„ÙƒÙ„ ØªÙØ¹ÙŠÙ„: ${unitPrice}${user.currency?.symbol ?? "ï·¼Ø¬"}\nğŸ“¦ï¸™Ø§Ù„Ù…ØªÙˆÙØ±: ${stock}\n\nğŸ“ï¸™Ø§Ù„ÙˆØµÙ:\n${escapeHtml(description || "Ù„Ø§ ÙŠÙˆØ¬Ø¯ ÙˆØµÙ")}`;
}
function manualActivationDetailsKeyboard(service) {
    return { inline_keyboard: [[{ text: "ğŸ›’ ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø´Ø±Ø§Ø¡", callback_data: `manual_ai_buy_${service.id}` }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: "subscription_ai_activation" }]] };
}
function isGoogleAccountService(serviceOrName) {
    const value = typeof serviceOrName === "string" ? serviceOrName : `${serviceOrName?.name ?? ""} ${serviceOrName?.description ?? ""}`;
    return /google|gmail|Ø¬ÙˆØ¬Ù„|Ø¬ÙŠÙ…ÙŠÙ„|Ø¬ÙŠ\s*Ù…ÙŠÙ„/i.test(value);
}
function manualInventoryInputPrompt(serviceOrName) {
    return isGoogleAccountService(serviceOrName)
        ? "ğŸ“§ Ø£Ø±Ø³Ù„ Ø¨ÙŠØ§Ù†Ø§Øª Ø­Ø³Ø§Ø¨Ø§Øª Google/Gmail Ø¨Ù‡Ø°Ø§ Ø§Ù„ØªÙ†Ø³ÙŠÙ‚ØŒ Ø­Ø³Ø§Ø¨ ÙˆØ§Ø­Ø¯ ÙÙŠ ÙƒÙ„ Ø³Ø·Ø±:\n\nemail@gmail.com | ÙƒÙ„Ù…Ø© Ø§Ù„Ù…Ø±ÙˆØ±\n\nØ£Ø±Ø³Ù„ Ø³Ø·Ø±Ù‹Ø§ ÙˆØ§Ø­Ø¯Ù‹Ø§ Ù„Ø¥Ø¶Ø§ÙØ© Ø­Ø³Ø§Ø¨ ÙˆØ§Ø­Ø¯ØŒ Ø£Ùˆ Ø¹Ø¯Ø© Ø£Ø³Ø·Ø± Ù„Ø¥Ø¶Ø§ÙØ© ÙƒÙ…ÙŠØ©."
        : "ğŸ“¦ Ø£Ø±Ø³Ù„ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„ØªÙØ¹ÙŠÙ„Ø§Øª (Ø±Ø§Ø¨Ø· Ø£Ùˆ Ø¥ÙŠÙ…ÙŠÙ„ Ø£Ùˆ ÙƒÙˆØ¯). Ø¶Ø¹ Ø¹Ù†ØµØ±Ù‹Ø§ ÙˆØ§Ø­Ø¯Ù‹Ø§ ÙÙŠ ÙƒÙ„ Ø³Ø·Ø±Ø› Ø³Ø·Ø± ÙˆØ§Ø­Ø¯ ÙŠØ¶ÙŠÙ ØªÙØ¹ÙŠÙ„Ù‹Ø§ ÙˆØ§Ø­Ø¯Ù‹Ø§ ÙˆØ¹Ø¯Ø© Ø£Ø³Ø·Ø± ØªØ¶ÙŠÙ Ø§Ù„ÙƒÙ…ÙŠØ© Ù†ÙØ³Ù‡Ø§.";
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
        return `${index + 1}. ğŸ“§ Ø§Ù„Ø¥ÙŠÙ…ÙŠÙ„: <code>${escapeHtml(item.email)}</code>\nğŸ”‘ ÙƒÙ„Ù…Ø© Ø§Ù„Ù…Ø±ÙˆØ±: <code>${escapeHtml(item.password)}</code>`;
    return `${index + 1}. <code>${escapeHtml(String(item ?? ""))}</code>`;
}
function maskedInventoryItemLabel(item, index) {
    if (item && typeof item === "object" && item.email) {
        const [local, domain] = String(item.email).split("@");
        return `Ø­Ø³Ø§Ø¨ #${index + 1} â€” ${local.slice(0, 1)}â€¢â€¢â€¢@${domain}`;
    }
    return `ØªÙØ¹ÙŠÙ„ #${index + 1} â€” Ø¨ÙŠØ§Ù†Ø§Øª Ù…Ø®ÙÙŠØ©`;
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
        return [{ text: `ğŸ—‘ ${maskedInventoryItemLabel(item, index)}`, callback_data: `manual_ai_stock_select_${service.id}_${index}_${safePage}` }];
    });
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `manual_ai_stock_page_${service.id}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `Ø§Ù„ØªØ§Ù„ÙŠ ${safePage + 2}/${totalPages}`, callback_data: `manual_ai_stock_page_${service.id}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ“¦ Ø¥Ø¶Ø§ÙØ© ØªÙØ¹ÙŠÙ„Ø§Øª Ù„Ù„Ù…Ø®Ø²ÙˆÙ†", callback_data: `manual_ai_stock_add_${service.id}` }], [{ text: "ğŸ”™ ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø®Ø¯Ù…Ø©", callback_data: `service_info_${service.id}` }]] };
}
function manualAiServicesDeleteKeyboard(page = 0) {
    const services = store.services.filter(service => service.manualActivation === true && isAiActivationService(service));
    const pageSize = 10;
    const totalPages = Math.max(1, Math.ceil(services.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const start = safePage * pageSize;
    const visible = services.slice(start, start + pageSize);
    const rows = visible.map(service => {
        const stock = service.inventoryFulfillment && Array.isArray(service.stockItems) ? ` â€” Ù…Ø®Ø²ÙˆÙ† ${service.stockItems.length}` : "";
        return [{ text: `ğŸ—‘ ${String(service.name ?? `Ø®Ø¯Ù…Ø© ${service.id}`).slice(0, 42)} #${service.id}${stock}`, callback_data: `manual_ai_service_delete_select_${service.id}_${safePage}` }];
    });
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `manual_ai_services_delete_page_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `Ø§Ù„ØªØ§Ù„ÙŠ ${safePage + 2}/${totalPages}`, callback_data: `manual_ai_services_delete_page_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©", callback_data: "admin_panel" }]] };
}
function subscriptionOrderMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    return `ğŸš€ï¸™Ø§Ù„ÙØ±Ø¹ : Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ø¨Ø±Ø§Ù…Ø¬ Ø§Ù„Ø±Ù‚Ù…ÙŠØ©â¬‡ï¸\nğŸ¤–ï¸™Ø§Ø³Ù… Ø§Ù„Ø®Ø¯Ù…Ø© : ${escapeHtml(service.name)}\nâ™»ï¸ï¸™Ø§Ù„Ø­Ø§Ù„Ø© : Ù…ØªÙˆÙØ± Ø­Ø§Ù„ÙŠÙ‹Ø§ âœ…\nğŸ’°ï¸™Ø§Ù„Ø³Ø¹Ø± : ${price}${user.currency?.symbol ?? "ï·¼Ø¬"}\nâ”“â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”Ù€\n${serviceInstructions(service)}\n\nğŸš¹ï¸™ÙŠØ±Ø¬Ù‰ Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© Ù„Ù„Ø®Ø¯Ù…Ø© â¬‡ï¸\n${serviceInputPrompt(service)}`;
}
function telegramPackageOrderMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const symbol = user.currency?.symbol ?? "ï·¼Ø¬";
    return `ğŸš€ï¸™Ø§Ù„ÙØ±Ø¹ : Ø®Ø¯Ù…Ø§Øª ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…â¬‡ï¸\nâ­ï¸™Ø§Ù„Ø¨Ø§Ù‚Ø© : ${escapeHtml(service.name)}\nâ™»ï¸ï¸™Ø§Ù„Ø­Ø§Ù„Ø© : Ù…ØªÙˆÙØ± Ø­Ø§Ù„ÙŠÙ‹Ø§ âœ…\n${servicePriceUnitLabel(service)} : ${price}${symbol}\nâ”“â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”Ù€\n${serviceInstructions(service)}\n\nğŸš¹ï¸™Ø£Ø±Ø³Ù„ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø·Ù„Ø¨ Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© â¬‡ï¸\n${serviceInputPrompt(service)}`;
}
function providerOrderMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const symbol = user.currency?.symbol ?? "ï·¼Ø¬";
    return `ğŸš€ï¸™Ø¥Ù†Ø´Ø§Ø¡ Ø·Ù„Ø¨ Ø¬Ø¯ÙŠØ¯\n\nâ™»ï¸ï¸™Ø§Ø³Ù… Ø§Ù„Ø®Ø¯Ù…Ø©: ${escapeHtml(service.name)}\n${servicePriceUnitLabel(service)}: ${price}${symbol}\nğŸ“Šï¸™Ø§Ù„Ø­Ø¯ Ø§Ù„Ø£Ø¯Ù†Ù‰: ${service.min ?? 1}\nğŸ“‰ï¸™Ø§Ù„Ø­Ø¯ Ø§Ù„Ø£Ù‚ØµÙ‰: ${service.max || "ØºÙŠØ± Ù…Ø­Ø¯Ø¯"}\n\nğŸ“ ${escapeHtml(service.name)}\n\nâš ï¸ Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© Ù„Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø©:\n${serviceInputPrompt(service)}\n\nØ³ÙŠØ­Ø³Ø¨ Ø§Ù„Ø¨ÙˆØª Ø§Ù„Ù…Ø¨Ù„Øº Ø­Ø³Ø¨ ÙˆØ­Ø¯Ø© Ø§Ù„ØªØ³Ø¹ÙŠØ± Ø§Ù„ØªÙŠ Ø¬Ù„Ø¨Ù‡Ø§ Ù…Ù† Ø§Ù„Ù…Ø²ÙˆØ¯.`;
}
function digitalCategoryKeyboard(category, userId) {
    const user = getUser(userId);
    const services = store.services.filter(service => service.active && isDigitalCatalogService(service) && isSubscriptionService(service) && !isAiActivationService(service) && (category === "apps" || digitalServiceCategory(service) === category));
    const labels = { apps: "ğŸ¤– Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ø¨Ø±Ø§Ù…Ø¬", chat: "ğŸ’¬ Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ø¯Ø±Ø¯Ø´Ø©", streaming: "ğŸ“º Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ø¨Ø« Ø§Ù„Ø±Ù‚Ù…ÙŠ", other: "ğŸ“¦ Ø®Ø¯Ù…Ø§Øª Ø±Ù‚Ù…ÙŠØ© Ø£Ø®Ø±Ù‰" };
    if (!services.length)
        return { text: `${labels[category]}\n\nâš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø®Ø¯Ù…Ø§Øª Ø§Ø´ØªØ±Ø§Ùƒ Ù…ÙØ¹Ù‘Ù„Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§. Ø¥Ø°Ø§ ØªÙ…Øª Ù…Ø²Ø§Ù…Ù†Ø© Ø®Ø¯Ù…Ø§Øª Ø¬Ø¯ÙŠØ¯Ø©ØŒ ÙØ¹Ù‘Ù„Ù‡Ø§ Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø© Ù„ØªØ¸Ù‡Ø± Ù‡Ù†Ø§.`, keyboard: { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù‚Ø³Ø§Ù…", callback_data: "digital_subscriptions" }]] } };
    if (category === "apps")
        return { text: "âœ… Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…ØªÙˆÙØ±Ø© ÙÙŠ Ù‚Ø³Ù… Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ø¨Ø±Ø§Ù…Ø¬ ğŸ¤–\n\nØ§Ø®ØªØ± Ø§Ø³Ù… Ø§Ù„Ø¨Ø±Ù†Ø§Ù…Ø¬ Ù„Ø¹Ø±Ø¶ ÙØ¦Ø§ØªÙ‡ ÙˆØ¨Ø§Ù‚Ø§ØªÙ‡:", keyboard: subscriptionServicesKeyboard(userId) };
    const rows = services.map(service => [{ text: serviceButtonLabel(service, user), callback_data: "user_service_" + service.id }]);
    return { text: `${labels[category]}\n\nØ§Ø®ØªØ± Ø§Ù„Ø®Ø¯Ù…Ø© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© ğŸ‘‡`, keyboard: { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù‚Ø³Ø§Ù…", callback_data: "digital_subscriptions" }]] } };
}
function userServicesKeyboard(platformKey, page = 0, userId) {
    const user = userId ? getUser(userId) : getUser(OWNER_ID);
    // Ù„Ø§ Ù†Ø¹ÙŠØ¯ ØªØ±ØªÙŠØ¨ Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø­Ø³Ø¨ Ø§Ù„Ù†ÙˆØ¹ Ø£Ùˆ Ø§Ù„Ø§Ø³Ù…Ø› ØªØ±ØªÙŠØ¨ Ø§Ù„Ù…ØµÙÙˆÙØ© Ù‡Ùˆ ØªØ±ØªÙŠØ¨
    // Ø§Ù„Ø®Ø¯Ù…Ø§Øª ÙƒÙ…Ø§ ÙˆØµÙ„Øª Ù…Ù† Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø£Ø«Ù†Ø§Ø¡ Ø§Ù„Ù…Ø²Ø§Ù…Ù†Ø©.
    const services = store.services.filter(service => service.active && serviceBelongsToPlatform(service, platformKey));
    const pageSize = 20;
    const totalPages = Math.max(1, Math.ceil(services.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    if (platformKey === "cards") services.sort((a, b) => cardDisplayName(a).localeCompare(cardDisplayName(b), "ar") || cardAmount(a) - cardAmount(b));
    const visible = services.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const modes = new Set(services.map(serviceBillingMode));
    const priceHeader = modes.size === 1 && modes.has("fixed") ? "ğŸ“¦ Ø§Ø³Ù… Ø§Ù„Ø¨Ø§Ù‚Ø©   ğŸ’° Ø§Ù„Ø³Ø¹Ø± Ø§Ù„ÙƒØ§Ù…Ù„" : modes.size === 1 && modes.has("per_unit") ? "ğŸ§  Ø§Ø³Ù… Ø§Ù„Ø®Ø¯Ù…Ø©   ğŸ’° Ø§Ù„Ø³Ø¹Ø± Ù„ÙƒÙ„ ÙˆØ­Ø¯Ø©" : modes.size === 1 ? "ğŸ¬ Ù†ÙˆØ¹ Ø§Ù„Ø®Ø¯Ù…Ø© | Ø§Ù„Ø§Ø³Ù… â— Ø§Ù„Ø³Ø¹Ø± Ù„ÙƒÙ„ 1000 ğŸ’°" : "ğŸ¬ Ù†ÙˆØ¹ Ø§Ù„Ø®Ø¯Ù…Ø© | Ø§Ù„Ø§Ø³Ù… â— Ø§Ù„Ø³Ø¹Ø± Ø­Ø³Ø¨ ÙˆØ­Ø¯Ø© Ø§Ù„Ù…Ø²ÙˆØ¯ ğŸ’°";
    const header = platformKey === "games" ? "ğŸ® Ø§Ø³Ù… Ø§Ù„Ø¨Ø§Ù‚Ø© [ Ø§Ù„Ø¹Ø¯Ø¯ ]   ğŸ’° Ø§Ù„Ø³Ø¹Ø±" : platformKey === "cards" ? "ğŸ’³ Ø§Ø³Ù… Ø§Ù„Ø¨Ø·Ø§Ù‚Ø© [ Ø§Ù„Ù‚ÙŠÙ…Ø© ]   ğŸ’° Ø§Ù„Ø³Ø¹Ø±" : priceHeader;
    const rows = [[{ text: header, callback_data: "service_header" }], ...visible.map(service => [{ text: serviceButtonLabel(service, user), callback_data: `user_service_${service.id}` }])];
    const navigation = [];
    if (safePage > 0)
        navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `platform_page_${platformKey}_${safePage - 1}` });
    if (safePage < totalPages - 1)
        navigation.push({ text: `ØµÙØ­Ø© ${safePage + 1}/${totalPages}`, callback_data: `platform_page_${platformKey}_${safePage + 1}` });
    const rashqPlatforms = new Set(["telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "whatsapp", "snapchat", "kick", "other"]);
    const backButton = rashqPlatforms.has(platformKey) ? { text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù‚Ø³Ù… Ø§Ù„Ø±Ø´Ù‚", callback_data: "new_order" } : { text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª", callback_data: "digital_services" };
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [backButton]] };
}
function adminManagementKeyboard() {
    const rows = store.adminIds.map(id => [{ text: `ğŸ›¡ï¸ Ù…Ø´Ø±Ù: ${id}`, callback_data: `admin_remove_${id}` }]);
    return { inline_keyboard: [[{ text: "â• Ø¥Ø¶Ø§ÙØ© Ù…Ø´Ø±Ù", callback_data: "admin_add_start" }], ...rows, [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]] };
}
function resellerApiClientById(id) { return store.resellerApiClients.find(client => Number(client.id) === Number(id)); }
function resellerApiAdminKeyboard(page = 0) {
    const clients = [...store.resellerApiClients].sort((a, b) => Number(a.id) - Number(b.id));
    const pageSize = 20;
    const totalPages = Math.max(1, Math.ceil(clients.length / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, Math.floor(Number(page) || 0)));
    const visible = clients.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(client => [{ text: `${client.active ? "ğŸŸ¢" : "â›”"} #${client.id} Â· ${client.userId} Â· ${client.keyPrefix}`, callback_data: `reseller_api_client_${client.id}` }]);
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `reseller_api_page_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `ØµÙØ­Ø© ${safePage + 1}/${totalPages} â¡ï¸`, callback_data: `reseller_api_page_${safePage + 1}` });
    return { inline_keyboard: [[{ text: "â• Ø¥ØµØ¯Ø§Ø± Ù…ÙØªØ§Ø­ Ù„Ù…Ø³ØªØ®Ø¯Ù…", callback_data: "reseller_api_add" }], ...rows, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]] };
}
function resellerApiClientText(client) {
    const user = store.users[String(client.userId)];
    const balanceUsd = Number(user?.balance ?? 0) / SOUTH_YER_PER_USD;
    return `ğŸŒ Ù…ÙˆØ²Ù‘Ø¹ API #${client.id}\n\nğŸ‘¤ Ø­Ø³Ø§Ø¨ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…: ${client.userId}\nğŸ”‘ Ø¨Ø§Ø¯Ø¦Ø© Ø§Ù„Ù…ÙØªØ§Ø­: ${escapeHtml(client.keyPrefix)}â€¦ (Ø§Ù„Ù…ÙØªØ§Ø­ Ø§Ù„ÙƒØ§Ù…Ù„ Ù„Ø§ ÙŠÙØ®Ø²Ù‘Ù† ÙˆÙ„Ø§ ÙŠÙØ¹Ø±Ø¶ Ù…Ø¬Ø¯Ø¯Ù‹Ø§)\nğŸ“Œ Ø§Ù„Ø­Ø§Ù„Ø©: ${client.active ? "Ù…ÙØ¹Ù‘Ù„" : "Ù…ÙˆÙ‚ÙˆÙ"}\nğŸ’° Ø§Ù„Ø±ØµÙŠØ¯ Ø§Ù„Ø­Ø§Ù„ÙŠ Ù„Ù„Ø­Ø³Ø§Ø¨: $${formatNumber(balanceUsd, 4)}\nğŸ“ˆ Ù‡Ø§Ù…Ø´ Ù‡Ø°Ø§ Ø§Ù„Ù…ÙˆØ²Ù‘Ø¹: ${formatNumber(Number(client.markupPercent ?? 0), 2)}%\nğŸ“… Ø£ÙÙ†Ø´Ø¦: ${client.createdAt ?? "ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙ"}\nğŸ•’ Ø¢Ø®Ø± Ø§Ø³ØªØ®Ø¯Ø§Ù…: ${client.lastUsedAt ?? "Ù„Ù… ÙŠÙØ³ØªØ®Ø¯Ù… Ø¨Ø¹Ø¯"}\n\nØ§Ù„Ø±ØµÙŠØ¯ Ù‡Ùˆ Ø±ØµÙŠØ¯ Ø­Ø³Ø§Ø¨ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… Ù†ÙØ³Ù‡Ø› Ø²ÙØ¯Ù‡ Ø£Ùˆ Ø§Ø³Ø­Ø¨Ù‡ Ù…Ù† Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ÙŠÙ† Ø§Ù„Ù…Ø¹ØªØ§Ø¯Ø©.`;
}
function resellerApiClientKeyboard(client) {
    return { inline_keyboard: [
        [{ text: "ğŸ“ˆ ØªØ¹Ø¯ÙŠÙ„ Ù‡Ø§Ù…Ø´ Ø§Ù„Ø³Ø¹Ø±", callback_data: `reseller_api_markup_${client.id}` }],
        [{ text: "ğŸ“‹ Ø·Ù„Ø¨Ø§Øª Ù‡Ø°Ø§ Ø§Ù„Ù…ÙˆØ²Ù‘Ø¹", callback_data: `reseller_api_orders_${client.id}` }, { text: "ğŸ’° Ø¥Ø¯Ø§Ø±Ø© Ø±ØµÙŠØ¯ Ø§Ù„Ø­Ø³Ø§Ø¨", callback_data: "admin_balance_search" }],
        [{ text: client.active ? "â›” Ø¥ÙŠÙ‚Ø§Ù Ø§Ù„Ù…ÙØªØ§Ø­" : "âœ… ØªÙØ¹ÙŠÙ„ Ø§Ù„Ù…ÙØªØ§Ø­", callback_data: `reseller_api_toggle_${client.id}` }, { text: "ğŸ”„ ØªØ¯ÙˆÙŠØ± Ø§Ù„Ù…ÙØªØ§Ø­", callback_data: `reseller_api_rotate_${client.id}` }],
        [{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ù…ÙˆØ²Ø¹ÙŠ API", callback_data: "reseller_api_admin" }],
    ] };
}
const adminKeyboard = { inline_keyboard: [
        [{ text: "ğŸ“Š Ø¥Ø­ØµØ§Ø¦ÙŠØ§Øª Ø§Ù„Ø¨ÙˆØª", callback_data: "admin_stats" }],
        [{ text: "ğŸ† Ø¥Ø¯Ø§Ø±Ø© Ù…Ø³Ø§Ø¨Ù‚Ø© Ø§Ù„Ù…Ø´Ø§Ø±ÙƒØ©", callback_data: "contest_admin" }],
        [{ text: "ğŸ’³ Ø¥Ø¯Ø§Ø±Ø© Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ø¯ÙØ¹", callback_data: "payment_accounts_admin" }],
        [{ text: "ğŸ’± Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ø¹Ù…Ù„Ø§Øª ÙˆØ£Ø³Ø¹Ø§Ø± Ø§Ù„ØµØ±Ù", callback_data: "currency_admin" }],
        [{ text: "ğŸ‘¤ Ø¥Ø¯Ø§Ø±Ø© Ø­Ø³Ø§Ø¨ Ø§Ù„Ø¯Ø¹Ù…", callback_data: "support_account_admin" }],
        [{ text: "ğŸ‘¥ Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ÙŠÙ†", callback_data: "admin_users" }, { text: "ğŸ“‹ Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ø·Ù„Ø¨Ø§Øª", callback_data: "admin_orders" }],
        [{ text: "ğŸ›’ Ø¥Ø¹Ø¯Ø§Ø¯ Ù‚Ù†Ø§Ø© Ø§Ù„Ø·Ù„Ø¨Ø§Øª", callback_data: "orders_channel_admin" }],
        [{ text: "ğŸ§  Ù‚Ù†Ø§Ø© Ø§Ù„ØªÙØ¹ÙŠÙ„Ø§Øª", callback_data: "activation_channel_admin" }],
        ...(isOwner(OWNER_ID) ? [[{ text: "âœ‰ï¸ Ø¥Ø±Ø³Ø§Ù„ Ø±Ø³Ø§Ù„Ø© Ù„Ù‚Ù†Ø§Ø© Ø§Ù„Ø·Ù„Ø¨ÙŠØ§Øª", callback_data: "orders_channel_message_start" }]] : []),
        [{ text: "ğŸ‘‘ Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø´Ø±ÙÙŠÙ†", callback_data: "admin_manage" }],
        [{ text: "ğŸŒ Ø¥Ø¯Ø§Ø±Ø© Ù…ÙˆØ²Ø¹ÙŠ API", callback_data: "reseller_api_admin" }],
        [{ text: "ğŸ”— Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ÙŠÙ†", callback_data: "provider_list" }],
        [{ text: "âœï¸ ØªØ¹Ø¯ÙŠÙ„ Ø£Ø³Ù…Ø§Ø¡ ÙˆØ¥ÙŠÙ…ÙˆØ¬ÙŠØ§Øª Ø§Ù„Ø£Ø²Ø±Ø§Ø±", callback_data: "button_labels_admin" }],
        [{ text: "ğŸ¨ ØªØºÙŠÙŠØ± Ø£Ù„ÙˆØ§Ù† Ø£Ø²Ø±Ø§Ø± ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", callback_data: "button_style_admin" }],
        [{ text: "ğŸ¨ Ø£Ù„ÙˆØ§Ù† Ø£Ø²Ø±Ø§Ø± ÙˆØ§Ø¬Ù‡Ø© Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…", callback_data: "user_button_colors_admin" }],
        [{ text: "ğŸ¨ Ø£Ù„ÙˆØ§Ù† Ø§Ù„Ø£Ø²Ø±Ø§Ø± Ø§Ù„ÙØ±Ø¹ÙŠØ©", callback_data: "sub_button_styles_admin" }],
        [{ text: "ğŸ§© ØªØ´ØºÙŠÙ„/Ø¥ÙŠÙ‚Ø§Ù Ø£Ø²Ø±Ø§Ø± Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©", callback_data: "main_menu_sections_admin" }],
        [{ text: "ğŸ“¢ Ø¥Ø¯Ø§Ø±Ø© Ù‚Ù†ÙˆØ§Øª Ø§Ù„Ø§Ø´ØªØ±Ø§Ùƒ Ø§Ù„Ø¥Ø¬Ø¨Ø§Ø±ÙŠ", callback_data: "mandatory_channels" }],
        [{ text: "â• Ø¥Ø¶Ø§ÙØ© Ù…Ø²ÙˆØ¯ Ø´Ø­Ù† Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª ÙˆØ§Ù„Ø®Ø¯Ù…Ø§Øª", callback_data: "provider_add_megatec" }],
        [{ text: "â• Ø¥Ø¶Ø§ÙØ© Ù…Ø²ÙˆØ¯ Ø´Ø§Ù…Ù„ Ù„ÙƒÙ„ Ø§Ù„Ø£Ù‚Ø³Ø§Ù…", callback_data: "provider_add_ai" }],
        [{ text: "ğŸ Ø¥Ø¶Ø§ÙØ© Ù…Ø²ÙˆØ¯ Ø±Ø´Ù‚ Ù…Ø¬Ø§Ù†ÙŠ Ø®Ø§Øµ", callback_data: "provider_add_free_rashq" }],
        [{ text: "â• Ø¥Ø¶Ø§ÙØ© Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ø±Ø´Ù‚", callback_data: "rashq_add" }, { text: "ğŸ“‹ Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø®Ø¯Ù…Ø§Øª", callback_data: "service_list" }],
        [{ text: "ğŸ§  Ø¥Ø¶Ø§ÙØ© ØªÙØ¹ÙŠÙ„ Ø°ÙƒØ§Ø¡", callback_data: "ai_activation_add" }],
        [{ text: "ğŸ—‘ Ø­Ø°Ù ØªÙØ¹ÙŠÙ„Ø§Øª Ø§Ù„Ø°ÙƒØ§Ø¡ Ø§Ù„ÙŠØ¯ÙˆÙŠØ©", callback_data: "manual_ai_services_delete_list" }],
        [{ text: "ğŸ› ï¸ Ø¥Ø¯Ø§Ø±Ø© Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ø¨Ø±Ù…Ø¬Ø©", callback_data: "tools_admin" }],
        [{ text: "ğŸ Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ù…Ø¬Ø§Ù†ÙŠØ©", callback_data: "free_tools_admin" }],
        [{ text: "ğŸ—‘ Ø­Ø°Ù Ø®Ø¯Ù…Ø©", callback_data: "service_delete" }],
        [{ text: "ğŸŸ Ø¥Ù†Ø´Ø§Ø¡ Ø¨Ø·Ø§Ù‚Ø© Ø´Ø­Ù†", callback_data: "admin_create_card" }],
        [{ text: "â• Ø²ÙŠØ§Ø¯Ø© Ø§Ù„Ù…ÙƒØ§ÙØ£Ø©", callback_data: "reward_up" }, { text: "â– ØªØ®ÙÙŠØ¶ Ø§Ù„Ù…ÙƒØ§ÙØ£Ø©", callback_data: "reward_down" }],
        [{ text: "âœï¸ ØªØ­Ø¯ÙŠØ¯ Ù‚ÙŠÙ…Ø© Ø§Ù„Ù…ÙƒØ§ÙØ£Ø©", callback_data: "reward_set" }],
        [{ text: "ğŸ“Š Ù‚ÙŠÙ…Ø© Ø§Ù„Ù…ÙƒØ§ÙØ£Ø© Ø§Ù„Ø­Ø§Ù„ÙŠØ©", callback_data: "reward_value" }],
        [{ text: "ğŸ”› ØªØ´ØºÙŠÙ„ Ø§Ù„Ø¨ÙˆØª", callback_data: "maintenance_on" }, { text: "â¸ï¸ Ø¥ÙŠÙ‚Ø§Ù Ù…Ø¤Ù‚Øª", callback_data: "maintenance_off" }],
        [{ text: "ğŸ“¢ Ø¥Ø±Ø³Ø§Ù„ Ø¥Ø´Ø¹Ø§Ø± Ø¹Ø§Ù…", callback_data: "broadcast_start" }],
        [{ text: "ğŸ“ˆ ØªØ­Ø¯ÙŠØ¯ Ø²ÙŠØ§Ø¯Ø© Ø£Ø³Ø¹Ø§Ø± Ø§Ù„Ø±Ø´Ù‚", callback_data: "markup_set" }, { text: "ğŸ“Š Ù†Ø³Ø¨Ø© Ø§Ù„Ø±Ø´Ù‚ Ø§Ù„Ø­Ø§Ù„ÙŠØ©", callback_data: "markup_value" }],
        [{ text: "ğŸ® ØªØ­Ø¯ÙŠØ¯ Ù†Ø³Ø¨Ø© Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨", callback_data: "game_markup_set" }, { text: "ğŸ“Š Ù†Ø³Ø¨Ø© Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ Ø§Ù„Ø­Ø§Ù„ÙŠØ©", callback_data: "game_markup_value" }],
        [{ text: "ğŸ’³ ØªØ­Ø¯ÙŠØ¯ Ù†Ø³Ø¨Ø© Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª ÙˆØ§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", callback_data: "digital_markup_set" }, { text: "ğŸ“Š Ù†Ø³Ø¨Ø© Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª ÙˆØ§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", callback_data: "digital_markup_value" }],
        [{ text: "ğŸ§  ØªØ­Ø¯ÙŠØ¯ Ù†Ø³Ø¨Ø© ØªÙØ¹ÙŠÙ„ Ø§Ù„Ø°ÙƒØ§Ø¡", callback_data: "ai_markup_set" }, { text: "ğŸ“Š Ù†Ø³Ø¨Ø© ØªÙØ¹ÙŠÙ„ Ø§Ù„Ø°ÙƒØ§Ø¡", callback_data: "ai_markup_value" }],
        [{ text: "ğŸ—‘ Ø­Ø°Ù Ù†Ø³Ø¨Ø© Ø§Ù„Ø±Ø´Ù‚", callback_data: "markup_delete" }, { text: "ğŸ—‘ Ø­Ø°Ù Ù†Ø³Ø¨Ø© Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨", callback_data: "game_markup_delete" }],
        [{ text: "ğŸ—‘ Ø­Ø°Ù Ù†Ø³Ø¨Ø© Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª ÙˆØ§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", callback_data: "digital_markup_delete" }],
        [{ text: "ğŸ—‘ Ø­Ø°Ù Ù†Ø³Ø¨Ø© ØªÙØ¹ÙŠÙ„ Ø§Ù„Ø°ÙƒØ§Ø¡", callback_data: "ai_markup_delete" }],
        [{ text: "â• Ø¥Ø¶Ø§ÙØ© Ø±ØµÙŠØ¯ Ù„Ø­Ø³Ø§Ø¨", callback_data: "account_add" }, { text: "â– Ø³Ø­Ø¨ Ø±ØµÙŠØ¯ Ù…Ù† Ø­Ø³Ø§Ø¨", callback_data: "account_withdraw" }],
        [{ text: "ğŸš« Ø­Ø¸Ø± Ø­Ø³Ø§Ø¨", callback_data: "account_ban" }, { text: "âœ… ÙÙƒ Ø­Ø¸Ø± Ø­Ø³Ø§Ø¨", callback_data: "account_unban" }],
        [{ text: "ğŸ”™ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©", callback_data: "user_main_menu" }],
    ] };
const adminUsersKeyboard = { inline_keyboard: [
        [{ text: "ğŸ” Ø¨Ø­Ø« Ø¹Ù† Ù…Ø³ØªØ®Ø¯Ù…", callback_data: "admin_user_search" }],
        [{ text: "ğŸ’° Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ø±ØµÙŠØ¯", callback_data: "admin_balance_search" }],
        [{ text: "ğŸ§¾ Ø³Ø¬Ù„ Ø¹Ù…Ù„ÙŠØ§Øª Ø§Ù„Ø±ØµÙŠØ¯", callback_data: "admin_balance_log" }],
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }],
    ] };
function mainMenuSectionsAdminKeyboard() {
    const rows = mainMenuSectionIds.map(id => [{ text: `${mainMenuEnabled(id) ? "âœ…" : "â³"} ${buttonLabel(id)}  [${id}]`, callback_data: `main_menu_section_toggle_${id}` }]);
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]] };
}
const adminOrdersKeyboard = { inline_keyboard: [
        [{ text: "ğŸ” Ø¨Ø­Ø« Ø¨Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨", callback_data: "admin_order_search" }],
        [{ text: "â³ Ø§Ù„Ø·Ù„Ø¨Ø§Øª Ù‚ÙŠØ¯ Ø§Ù„ØªÙ†ÙÙŠØ°", callback_data: "admin_orders_pending" }],
        [{ text: "âœ… Ø§Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„Ù…ÙƒØªÙ…Ù„Ø©", callback_data: "admin_orders_completed" }],
        [{ text: "âŒ Ø§Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„ÙØ§Ø´Ù„Ø©", callback_data: "admin_orders_failed" }],
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }],
    ] };
const providerBackKeyboard = { inline_keyboard: [[{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]] };
function providerInfoKeyboard(providerId) {
    const provider = store.providers.find(item => Number(item.id) === Number(providerId));
    return { inline_keyboard: [[{ text: "ğŸ§ª ÙØ­Øµ Ø§Ù„Ø§ØªØµØ§Ù„ ÙˆØ§Ù„Ø±ØµÙŠØ¯", callback_data: `provider_test_${providerId}` }], [{ text: "âš ï¸ Ø¶Ø¨Ø· Ø­Ø¯ ØªÙ†Ø¨ÙŠÙ‡ Ø§Ù„Ø±ØµÙŠØ¯", callback_data: `provider_alert_threshold_${providerId}` }], ...(!isDhruProvider(provider) ? [[{ text: "ğŸ§° Ø§Ø®ØªÙŠØ§Ø± Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯", callback_data: `provider_services_${providerId}` }]] : []), [{ text: "ğŸ”™ Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ÙŠÙ†", callback_data: "provider_list" }]] };
}
function mandatoryChannelsKeyboard() {
    const rows = requiredChannels.map((channel, index) => [{ text: `ğŸ“¢ ${channel}`, url: `https://t.me/${channel.slice(1)}` }, { text: "ğŸ—‘ Ø­Ø°Ù", callback_data: `mandatory_channel_delete_${index}` }]);
    return { inline_keyboard: [
        [{ text: forceSubscription ? "â¸ï¸ Ø¥ÙŠÙ‚Ø§Ù Ø§Ù„Ø¥Ù„Ø²Ø§Ù…" : "â–¶ï¸ ØªØ´ØºÙŠÙ„ Ø§Ù„Ø¥Ù„Ø²Ø§Ù…", callback_data: "mandatory_toggle" }],
        [{ text: "â• Ø¥Ø¶Ø§ÙØ© Ù‚Ù†Ø§Ø©", callback_data: "mandatory_channel_add" }],
        [{ text: "âœï¸ ØªØ¹Ø¯ÙŠÙ„ Ù†Øµ Ø§Ù„Ø±Ø³Ø§Ù„Ø©", callback_data: "mandatory_message_set" }],
        [{ text: "âœï¸ ØªØ¹Ø¯ÙŠÙ„ Ù†Øµ Ø²Ø± Ø§Ù„Ø§Ù†Ø¶Ù…Ø§Ù…", callback_data: "mandatory_join_label_set" }],
        [{ text: "âœï¸ ØªØ¹Ø¯ÙŠÙ„ Ù†Øµ Ø²Ø± Ø§Ù„ØªØ­Ù‚Ù‚", callback_data: "mandatory_verify_label_set" }],
        ...rows,
        [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }],
    ] };
}
const rashqAdminKeyboard = { inline_keyboard: [
        [{ text: "âœˆï¸ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", callback_data: "rashq_platform_ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…" }],
        [{ text: "â­ Ù†Ø¬Ù…", callback_data: "rashq_platform_Ù†Ø¬Ù…" }],
        [{ text: "ğŸ“¸ Ø¥Ù†Ø³ØªÙ‚Ø±Ø§Ù…", callback_data: "rashq_platform_Ø¥Ù†Ø³ØªÙ‚Ø±Ø§Ù…" }],
        [{ text: "â–¶ï¸ ÙŠÙˆØªÙŠÙˆØ¨", callback_data: "rashq_platform_ÙŠÙˆØªÙŠÙˆØ¨" }],
        [{ text: "ğŸ¦ ØªÙˆÙŠØªØ±", callback_data: "rashq_platform_ØªÙˆÙŠØªØ±" }],
        [{ text: "ğŸ”µ ÙÙŠØ³Ø¨ÙˆÙƒ", callback_data: "rashq_platform_ÙÙŠØ³Ø¨ÙˆÙƒ" }],
        [{ text: "ğŸµ ØªÙŠÙƒ ØªÙˆÙƒ", callback_data: "rashq_platform_ØªÙŠÙƒ ØªÙˆÙƒ" }],
        [{ text: "ğŸ§µ Ø«Ø±ÙŠØ¯Ø²", callback_data: "rashq_platform_Ø«Ø±ÙŠØ¯Ø²" }],
        [{ text: "ğŸŸ¢ ÙˆØ§ØªØ³Ø§Ø¨", callback_data: "rashq_platform_ÙˆØ§ØªØ³Ø§Ø¨" }],
        [{ text: "ğŸ‘» Ø³Ù†Ø§Ø¨ Ø´Ø§Øª", callback_data: "rashq_platform_Ø³Ù†Ø§Ø¨ Ø´Ø§Øª" }, { text: "ğŸ¥ Kick", callback_data: "rashq_platform_Kick" }],
        [{ text: "ğŸŒ Ø®Ø¯Ù…Ø§Øª Ø£Ø®Ø±Ù‰", callback_data: "rashq_platform_Ø£Ø®Ø±Ù‰" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }],
    ] };
const serviceAdminBack = { inline_keyboard: [[{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]] };
function providerSectionLabel(platform) {
    return { telegram: "âœˆï¸ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", instagram: "ğŸ“¸ Ø¥Ù†Ø³ØªÙ‚Ø±Ø§Ù…", youtube: "â–¶ï¸ ÙŠÙˆØªÙŠÙˆØ¨", twitter: "ğŸ¦ ØªÙˆÙŠØªØ±", facebook: "ğŸ”µ ÙÙŠØ³Ø¨ÙˆÙƒ", tiktok: "ğŸµ ØªÙŠÙƒ ØªÙˆÙƒ", threads: "ğŸ§µ Ø«Ø±ÙŠØ¯Ø²", whatsapp: "ğŸŸ¢ ÙˆØ§ØªØ³Ø§Ø¨", snapchat: "ğŸ‘» Ø³Ù†Ø§Ø¨ Ø´Ø§Øª", kick: "ğŸ¥ Kick", games: "ğŸ® Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨", cards: "ğŸ’³ Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª", subscriptions: "ğŸ“¦ Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", other: "ğŸŒ Ø®Ø¯Ù…Ø§Øª Ø£Ø®Ø±Ù‰" }[platform] ?? `ğŸ“ ${platform}`;
}
function providerAddScopeKeyboard() {
    const platforms = ["whatsapp", "telegram", "instagram", "youtube", "twitter", "facebook", "tiktok", "threads", "snapchat", "kick", "other"];
    const platformRows = [];
    for (let index = 0; index < platforms.length; index += 2) {
        platformRows.push(platforms.slice(index, index + 2).map(platform => ({ text: `${providerSectionLabel(platform)} ÙÙ‚Ø·`, callback_data: `provider_add_scope_platform_${platform}` })));
    }
    return { inline_keyboard: [[{ text: "ğŸ“£ Ø§Ù„Ø±Ø´Ù‚ ÙÙ‚Ø·", callback_data: "provider_add_scope_rashq" }, { text: "ğŸ Ø§Ù„Ø±Ø´Ù‚ Ø§Ù„Ù…Ø¬Ø§Ù†ÙŠ", callback_data: "provider_add_scope_free_rashq" }], ...platformRows, [{ text: "ğŸ® Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ ÙˆØ§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª ÙˆØ§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", callback_data: "provider_add_scope_digital" }], [{ text: "ğŸ§  ØªÙØ¹ÙŠÙ„ Ø§Ù„Ø°ÙƒØ§Ø¡ Ø§Ù„Ø§ØµØ·Ù†Ø§Ø¹ÙŠ", callback_data: "provider_add_scope_ai_activation" }], [{ text: "ğŸŒ Ø´Ø§Ù…Ù„ ÙƒÙ„ Ø§Ù„Ø£Ù‚Ø³Ø§Ù…", callback_data: "provider_add_scope_all" }], [{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø²ÙˆØ¯ÙŠÙ†", callback_data: "provider_list" }]] };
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
    return { inline_keyboard: [...rows, [{ text: "ğŸ”™ Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø²ÙˆØ¯ÙŠÙ†", callback_data: "provider_list" }]] };
}
function providerServicesKeyboard(providerId, platform, page = 0) {
    const all = providerScopedServices(providerId).filter(service => platform === "all" || String(service.platform ?? "other") === platform);
    const pageSize = 12;
    const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const visible = all.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(service => [{ text: `${service.active ? "âœ…" : "âŒ"} ${String(service.name ?? `Ø®Ø¯Ù…Ø© ${service.id}`).slice(0, 52)}`, callback_data: `provider_service_toggle_${providerId}_${service.id}_${encodeURIComponent(platform)}_${safePage}` }]);
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `provider_page_${providerId}_${encodeURIComponent(platform)}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `Ø§Ù„ØªØ§Ù„ÙŠ ${safePage + 2}/${totalPages}`, callback_data: `provider_page_${providerId}_${encodeURIComponent(platform)}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”™ Ø®ÙŠØ§Ø±Ø§Øª Ø§Ù„Ù‚Ø³Ù…", callback_data: `provider_services_section_${providerId}_${encodeURIComponent(platform)}_${safePage}` }], [{ text: "ğŸ”— Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø²ÙˆØ¯ÙŠÙ†", callback_data: "provider_list" }]] };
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
        return [{ text: `ğŸ’² ${String(service.name ?? `Ø®Ø¯Ù…Ø© ${service.id}`).slice(0, 28)} â€” ${price}${admin.currency?.symbol ?? "ï·¼Ø¬"} ${servicePriceUnitText(service)}`, callback_data: callback }, { text: "â†©ï¸ Ø³Ø¹Ø± Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯", callback_data: reset }];
    });
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `provider_services_price_section_${providerId}_${encodeURIComponent(platform)}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `Ø§Ù„ØªØ§Ù„ÙŠ ${safePage + 2}/${totalPages}`, callback_data: `provider_services_price_section_${providerId}_${encodeURIComponent(platform)}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: `provider_services_section_${providerId}_${encodeURIComponent(platform)}_${safePage}` }], [{ text: "ğŸ”— Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø²ÙˆØ¯ÙŠÙ†", callback_data: "provider_list" }]] };
}
function providerPricesKeyboard(providerId, page = 0) {
    const all = providerScopedServices(providerId);
    const pageSize = 12;
    const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
    const safePage = Math.min(Math.max(0, page), totalPages - 1);
    const visible = all.slice(safePage * pageSize, (safePage + 1) * pageSize);
    const rows = visible.map(service => [{ text: `ğŸ’² ${String(service.name ?? `Ø®Ø¯Ù…Ø© ${service.id}`).slice(0, 36)}`, callback_data: `provider_price_select_${providerId}_${service.id}_${safePage}` }, { text: "â†©ï¸ Ø³Ø¹Ø± Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯", callback_data: `provider_service_price_reset_${providerId}_${service.id}_${safePage}_prices` }]);
    const navigation = [];
    if (safePage > 0) navigation.push({ text: "â¬…ï¸ Ø§Ù„Ø³Ø§Ø¨Ù‚", callback_data: `provider_prices_${providerId}_${safePage - 1}` });
    if (safePage < totalPages - 1) navigation.push({ text: `Ø§Ù„ØªØ§Ù„ÙŠ ${safePage + 2}/${totalPages}`, callback_data: `provider_prices_${providerId}_${safePage + 1}` });
    return { inline_keyboard: [...rows, ...(navigation.length ? [navigation] : []), [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: `provider_services_${providerId}` }], [{ text: "ğŸ”— Ø¥Ø¯Ø§Ø±Ø© Ø§Ù„Ù…Ø²ÙˆØ¯ÙŠÙ†", callback_data: "provider_list" }]] };
}
function providerPriceEditKeyboard(providerId, service, page = 0, fromPriceList = false, sectionPlatform = "") {
    const platform = encodeURIComponent(String(service.platform ?? "other"));
    const section = sectionPlatform ? encodeURIComponent(sectionPlatform) : platform;
    const backCallback = fromPriceList ? (sectionPlatform ? `provider_services_price_section_${providerId}_${section}_${page}` : `provider_prices_${providerId}_${page}`) : `provider_services_section_${providerId}_${platform}_${page}`;
    const routeToken = sectionPlatform ? `_${sectionPlatform === "all" ? "a" : "s"}` : "";
    return { inline_keyboard: [[{ text: "â†©ï¸ Ø¥Ø¹Ø§Ø¯Ø© Ø³Ø¹Ø± Ø§Ù„Ù…Ø²ÙˆØ¯", callback_data: `provider_service_price_reset_${providerId}_${service.id}_${page}_${fromPriceList ? "prices" : "services"}${routeToken}` }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: backCallback }]] };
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
        games: "ğŸ® <b>Ø·Ù„Ø¨ Ø´Ø­Ù† Ø£Ù„Ø¹Ø§Ø¨ Ø¬Ø¯ÙŠØ¯</b>",
        cards: "ğŸ’³ <b>Ø·Ù„Ø¨ Ø¨Ø·Ø§Ù‚Ø© Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ© Ø¬Ø¯ÙŠØ¯</b>",
        subscriptions: "ğŸ¤– <b>Ø·Ù„Ø¨ Ø§Ø´ØªØ±Ø§Ùƒ Ø±Ù‚Ù…ÙŠ Ø¬Ø¯ÙŠØ¯</b>",
        telegram: "âšœ <b>Ø·Ù„Ø¨ÙŠØ© Ø±Ø´Ù‚ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… Ø¬Ø¯ÙŠØ¯Ø©</b>",
        telegram_stars: "â­ <b>Ø·Ù„Ø¨ Ù†Ø¬ÙˆÙ… ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… Ø¬Ø¯ÙŠØ¯</b>",
        telegram_premium_3m: "ğŸ’ <b>Ø·Ù„Ø¨ ØªÙØ¹ÙŠÙ„ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… Ø¨Ø±ÙŠÙ…ÙŠÙˆÙ… Ø¬Ø¯ÙŠØ¯</b>",
        telegram_premium_6m: "ğŸ’ <b>Ø·Ù„Ø¨ ØªÙØ¹ÙŠÙ„ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… Ø¨Ø±ÙŠÙ…ÙŠÙˆÙ… Ø¬Ø¯ÙŠØ¯</b>",
    };
    return titles[platform] ?? "ğŸ›’ <b>Ø·Ù„Ø¨ Ø®Ø¯Ù…Ø© Ø¬Ø¯ÙŠØ¯</b>";
}
function providerNameForOrder(order, service) {
    const providerId = order.providerId ?? service?.providerId;
    const provider = store.providers.find(item => String(item.id) === String(providerId));
    return provider?.name ? String(provider.name) : providerId ? `Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ #${providerId}` : "ØªÙ†ÙÙŠØ° ÙŠØ¯ÙˆÙŠ / Ù…Ø®Ø²ÙˆÙ†";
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
    const serviceName = String(service?.name ?? order.serviceName ?? "Ø®Ø¯Ù…Ø© ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙØ©");
    const platform = String(service?.platform ?? order.platform ?? "ØºÙŠØ± Ù…Ø­Ø¯Ø¯");
    const min = Number(service?.min);
    const max = Number(service?.max);
    const quantityRange = Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min ? ` [${formatNumber(min, 0)} - ${formatNumber(max, 0)}]` : "";
    const price = `${formatCurrency(displayAmount(Number(order.cost ?? 0), user), 5)} ${user.currency?.symbol ?? "ï·¼Ø¬"}`;
    const balance = `${formatCurrency(displayAmount(Number(user.balance ?? 0), user), 4)} ${user.currency?.symbol ?? "ï·¼Ø¬"}`;
    const providerFields = parseProviderFields(service, String(order.link ?? ""));
    const accountField = Object.entries(providerFields).find(([key, value]) => ["player_id", "uid", "user_id", "account_id", "account", "username", "mobile", "phone", "email"].includes(key) && String(value ?? "").trim());
    const account = accountField ? String(accountField[1]).trim() : String(order.userId ?? "ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙ");
    const target = String(order.link ?? "").trim();
    const link = !target || target === "manual_inventory" ? "ØºÙŠØ± Ù…ØªÙˆÙØ±" : target;
    return `ğŸ“² - Ù„ØªØ·Ø¨ÙŠÙ‚ : ${escapeHtml(platform)}\nâ˜‘ï¸ - Ø§Ù„ÙƒÙ…ÙŠØ© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© : ${Number(order.quantity ?? 0)}\nğŸ’¸ - Ø±ØµÙŠØ¯Ù‡ : ${escapeHtml(balance)}\nğŸŒ€ - Ø§Ù„Ù†ÙˆØ¹ : ${escapeHtml(serviceName + quantityRange)}\nâ™»ï¸ - Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨ : ${escapeHtml(String(order.id ?? "ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙ"))}\nğŸ…¿ï¸ - Ø£ÙŠØ¯ÙŠ Ø§Ù„Ø¹Ù…Ù„ÙŠØ© : ${escapeHtml(String(order.providerOrderId ?? "ØºÙŠØ± Ù…ØªÙˆÙØ±"))}\nğŸ“® - Ø§Ù„Ø±Ø§Ø¨Ø· : ${escapeHtml(link)}\nğŸ¤¸â€â™‚ - Ø§Ù„Ø­Ø³Ø§Ø¨ : ${escapeHtml(account)}\nğŸ’° - Ø§Ù„Ø³Ø¹Ø± : ${escapeHtml(price)}\nğŸ— - Ø§Ù„Ù…ÙˆÙ‚Ø¹ : ${escapeHtml(providerLocationForOrder(order, service))}\nğŸ“Œ - Ø§Ù„Ø­Ø§Ù„Ø© : ${escapeHtml(statusLabel)}`;
}
async function notifyNewOrder(order, service) {
    const chatId = orderNotificationChatId();
    if (!chatId) return;
    if (order.orderChannelNewNotifiedAt) return;
    const status = String(order.status ?? "pending").toLowerCase();
    const statusLabel = isCompletedStatus(status) ? "âœ… Ù…ÙƒØªÙ…Ù„ / ØªÙ… Ø§Ù„ØªØ³Ù„ÙŠÙ…" : ["canceled", "cancelled", "canceled_by_user", "cancelled_by_user"].includes(status) ? "âŒ Ù…Ù„ØºÙŠ" : status === "pending_activation" ? "â³ Ø¨Ø§Ù†ØªØ¸Ø§Ø± Ø§Ù„ØªÙØ¹ÙŠÙ„ Ø§Ù„ÙŠØ¯ÙˆÙŠ" : "â³ Ù‚ÙŠØ¯ Ø§Ù„ØªÙ†ÙÙŠØ°";
    const text = `${orderNotificationTitle(order, service)}:\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\n${orderChannelSummary(order, service, statusLabel)}`;
    const result = await call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "ğŸ›’ ÙØªØ­ Ø§Ù„Ø¨ÙˆØª", url: `https://t.me/${botUsername}` }]] } });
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
    const statusLabel = completed ? "âœ… Ù…ÙƒØªÙ…Ù„" : status.endsWith("_by_user") ? "âŒ Ù…Ù„ØºÙŠ Ø¨Ø·Ù„Ø¨ Ø§Ù„Ø¹Ù…ÙŠÙ„" : "âŒ Ù…Ù„ØºÙŠ";
    const text = `${completed ? "âœ… <b>ØªÙ… ØªÙ†ÙÙŠØ° Ø§Ù„Ø·Ù„Ø¨</b>" : "âŒ <b>ØªÙ… Ø¥Ù„ØºØ§Ø¡ Ø§Ù„Ø·Ù„Ø¨</b>"}\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\n${orderChannelSummary(order, service, statusLabel)}`;
    const result = await call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "ğŸ›’ ÙØªØ­ Ø§Ù„Ø¨ÙˆØª", url: `https://t.me/${botUsername}` }]] } });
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
        category: order.freeService ? "ğŸ Ø®Ø¯Ù…Ø§Øª Ù…Ø¬Ø§Ù†ÙŠØ©" : servicePlatformLabel(service?.platform ?? order?.platform ?? "other"),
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
    const maskedCustomer = customer.length > 4 ? `${customer.slice(0, 6)}â€¢â€¢â€¢â€¢` : customer;
    const user = getUser(order.userId);
    const text = `âœ… - Ø¹Ù…Ù„ÙŠØ© Ø´Ø±Ø§Ø¡ Ø¬Ø¯ÙŠØ¯Ø© ğŸ”¥.\nâ”„â”„â”„â”„â”„â”„â”„â”„â”„â”„â”„â”„â”„â”„â”„â”„\nğŸ›  - Ø§Ù„Ù‚Ø³Ù…: Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ø¨Ø±Ù…Ø¬Ø©\nâœ… - Ø§Ù„Ø£Ø¯Ø§Ø©: ${tool.name}\nğŸ†” - Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨: ${order.id}\nğŸ’° - Ø³Ø¹Ø± Ø§Ù„Ø·Ù„Ø¨: ${formatCurrency(displayAmount(order.cost, user), 4)}${user.currency?.symbol ?? "ï·¼Ø¬"}   ${formatNumber(order.cost / SOUTH_YER_PER_USD, 8)} ğŸ’²\nğŸ“¦ - Ø§Ù„Ø­Ø§Ù„Ø©: ${tool.fileId ? "ØªÙ… Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ù…Ù„Ù" : "Ù…ØªÙˆÙØ± Ø¹Ù†Ø¯ Ø§Ù„Ø·Ù„Ø¨"}\nâ”„â”„â”„â”„â”„â”„â”„â”„â”„â”„\nğŸ‘¤ - Ø§Ù„Ø¹Ù…ÙŠÙ„: ${maskedCustomer}\nğŸ”—ï¸™Ø§Ù„Ø±Ø§Ø¨Ø·: Ù…Ø®ÙÙŠ ğŸ”’`;
    const result = await call("sendMessage", { chat_id: ordersChannelId, text, link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "ğŸ› ï¸ Ù…ØªØ¬Ø± Ø§Ù„Ø£Ø¯ÙˆØ§Øª", url: `https://t.me/${botUsername}` }], ...purchaseChannelButtons(botUsername)] } });
    if (!result.ok) console.error("Orders channel tool notification failed:", result.description ?? "unknown error");
}
async function notifyFreeToolChannel(order, tool) {
    if (!ordersChannelId) return;
    const result = await call("sendMessage", { chat_id: ordersChannelId, text: `ğŸ <b>Ø·Ù„Ø¨ Ø®Ø¯Ù…Ø© Ù…Ø¬Ø§Ù†ÙŠØ©</b>\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\nğŸ›  Ø§Ù„Ù‚Ø³Ù…: Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ø¨Ø±Ù…Ø¬Ø© Ø§Ù„Ù…Ø¬Ø§Ù†ÙŠØ©\nâœ… Ø§Ù„Ø£Ø¯Ø§Ø©: ${escapeHtml(tool.name)}\nğŸ§¾ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ©: #${order.id}\nğŸ‘¤ Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…: ${order.userId}`, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: purchaseChannelButtons(botUsername) } });
    if (!result.ok) console.error("Free tool channel notification failed:", result.description ?? "unknown error");
}
function providerOrThrow(id) {
    const provider = store.providers.find(item => item.id === id);
    if (!provider)
        throw new Error("Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ ØºÙŠØ± Ù…ÙˆØ¬ÙˆØ¯");
    let parsed;
    try {
        parsed = new URL(String(provider.url ?? ""));
    }
    catch {
        throw new Error("Ø±Ø§Ø¨Ø· API Ù„Ù„Ù…Ø²ÙˆÙ‘Ø¯ ØºÙŠØ± ØµØ§Ù„Ø­");
    }
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password)
        throw new Error("Ø±Ø§Ø¨Ø· API ÙŠØ¬Ø¨ Ø£Ù† ÙŠÙƒÙˆÙ† HTTP/HTTPS Ø¨Ø¯ÙˆÙ† Ø¨ÙŠØ§Ù†Ø§Øª Ø¯Ø®ÙˆÙ„ Ø¯Ø§Ø®Ù„ Ø§Ù„Ø±Ø§Ø¨Ø·");
    if (!provider.apiKey || String(provider.apiKey).length > 512)
        throw new Error("Ù…ÙØªØ§Ø­ API ØºÙŠØ± Ù…ÙƒØªÙ…Ù„ Ø£Ùˆ Ø£Ø·ÙˆÙ„ Ù…Ù† Ø§Ù„Ø­Ø¯ Ø§Ù„Ù…Ø³Ù…ÙˆØ­");
    return provider;
}
function isPlusProvider(provider) { return provider.apiStyle === "plus_bearer" || /(^|\.)hamadh\.net$/i.test(new URL(provider.url).hostname); }
function isAkundingProvider(provider) { return provider.apiStyle === "akunding_bearer" || /akunding\.shop/i.test(provider?.url ?? ""); }
function isPandoraProvider(provider) { return provider.apiStyle === "pandora_bearer" || /pandoradigital\.shop/i.test(provider?.url ?? ""); }
function isDhruProvider(provider) { return provider.apiStyle === "dhru_fusion" || /(?:\/settings\/api|\/api\/index\.php|dhru|gsm-team\.com)/i.test(`${provider?.url ?? ""} ${provider?.name ?? ""}`); }
function definitiveProviderRejection(message) {
    return Object.assign(new Error(String(message || "Ø±ÙØ¶ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ø·Ù„Ø¨")), { definitiveProviderRejection: true });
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
        services.push({ service: id, name: cells[1] || `Ø®Ø¯Ù…Ø© ${id}`, rate, currency: "USD", type: cells[3] || "", required_fields: cells[4] ? [cells[4]] : [], provider_requirement_text: cells[4] || "", provider_notes: cells[3] || "", usage_instructions: cells[5] || "" });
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
    // AllServices.php ØµÙØ­Ø© HTML ÙˆÙ„ÙŠØ³Øª APIØ› Ø§Ø³ØªØ®Ø¯Ù… API ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ù„Ù„Ø±ØµÙŠØ¯ ÙˆØ§Ù„Ø·Ù„Ø¨Ø§Øª ÙˆØ§Ù„Ø­Ø§Ù„Ø©.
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
    // Ø¨Ø¹Ø¶ Ø­Ø³Ø§Ø¨Ø§Øª MegaTec ØªØ¯Ø¹Ù… Ø§Ù„Ø±ØµÙŠØ¯ ÙˆØ§Ù„Ø·Ù„Ø¨Ø§Øª Ø¹Ø¨Ø± API ÙÙ‚Ø·ØŒ ÙˆÙ„Ø§ ØªØ¯Ø¹Ù… request=services.
    // ÙÙŠ Ù‡Ø°Ù‡ Ø§Ù„Ø­Ø§Ù„Ø© Ø§Ø¬Ù„Ø¨ Ø§Ù„ÙƒØªØ§Ù„ÙˆØ¬ Ø§Ù„Ø¹Ø§Ù… Ù…Ø¨Ø§Ø´Ø±Ø© Ù…Ù† AllServices.php.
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
    // Ø¥Ø°Ø§ Ø£Ø¹Ø§Ø¯ Ø§Ù„Ø±Ø§Ø¨Ø· Ø§Ù„Ø®Ø·Ø£ ØµÙØ­Ø© HTMLØŒ Ø£Ø¹Ø¯ Ø§Ù„Ù…Ø­Ø§ÙˆÙ„Ø© Ø¹Ù„Ù‰ API Ø§Ù„Ù‚ÙŠØ§Ø³ÙŠ Ù‚Ø¨Ù„ Ø¥Ø¸Ù‡Ø§Ø± Ø§Ù„Ø®Ø·Ø£.
    if (action !== "services" && /<html\b|text\/html/i.test(`${response.headers.get("content-type") ?? ""} ${raw.slice(0, 500)}`) && primaryUrl !== apiUrl) {
        ({ response, raw } = await postMegatec(apiUrl));
    }
    if (!response.ok) {
        if (response.status === 401)
            throw new Error("Ø±ÙØ¶ MegaTec Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø¯Ø®ÙˆÙ„ (HTTP 401). ØªØ£ÙƒØ¯ Ù…Ù† MEGATEC_USERNAME ÙˆMEGATEC_API_KEY ÙˆØ£Ù† Ø§Ù„Ø­Ø³Ø§Ø¨ Ù…ÙØ¹Ù„ Ù„Ù„Ù€API.");
        if (response.status === 403)
            throw new Error("Ø±ÙØ¶ MegaTec Ø§Ù„ÙˆØµÙˆÙ„ (HTTP 403). ØªØ£ÙƒØ¯ Ù…Ù† ØµÙ„Ø§Ø­ÙŠØ© Ø§Ù„Ø­Ø³Ø§Ø¨ ÙˆØ§Ù„ÙˆØµÙˆÙ„ Ø¥Ù„Ù‰ API.");
        const shortBody = raw.replace(/\s+/g, " ").trim().slice(0, 180);
        throw new Error(`Ø§Ø³ØªØ¬Ø§Ø¨Ø© Megatec ÙØ§Ø´Ù„Ø© (HTTP ${response.status})${shortBody ? `: ${shortBody}` : ""}`);
    }
    let data;
    try { data = JSON.parse(raw); } catch {
        if (action === "services") {
            const services = parseMegatecServicesHtml(raw);
            if (services.length) return { services, source: "AllServices.html" };
        }
        const contentType = response.headers.get("content-type") ?? "";
        throw new Error(`Ø§Ø³ØªØ¬Ø§Ø¨Ø© Megatec ØºÙŠØ± Ù…ÙÙ‡ÙˆÙ…Ø© (${contentType || "Ø¨Ø¯ÙˆÙ† Ù†ÙˆØ¹ Ù…Ø­ØªÙˆÙ‰"}). ØªØ£ÙƒØ¯ Ù…Ù† Ø±Ø§Ø¨Ø· API ÙˆÙ„ÙŠØ³ Ø±Ø§Ø¨Ø· ØµÙØ­Ø© Ø§Ù„Ø®Ø¯Ù…Ø§Øª.`);
    }
    if (data?.status === false || data?.success === false || data?.error)
        throw definitiveProviderRejection(String(data?.message ?? data?.error ?? data?.data?.message ?? "Ø±ÙØ¶ Megatec Ø§Ù„Ø·Ù„Ø¨"));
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
    const parseError = data => String(data?.error?.message ?? data?.error?.detail ?? data?.detail ?? data?.message ?? "Ø±ÙØ¶ Pandora Ø§Ù„Ø·Ù„Ø¨");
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
                throw definitiveProviderRejection("Ø§Ø±ØªÙØ¹ Ø³Ø¹Ø± Ø§Ù„Ø®Ø¯Ù…Ø© Ù„Ø¯Ù‰ Pandora Ø¹Ù† Ø§Ù„Ø³Ø¹Ø± Ø§Ù„Ø°ÙŠ Ø¯ÙØ¹Ù‡ Ø§Ù„Ø¹Ù…ÙŠÙ„Ø› Ø£ÙˆÙ‚ÙÙ†Ø§ Ø§Ù„Ø·Ù„Ø¨ ÙˆÙ„Ù… Ù†Ø±Ø³Ù„Ù‡ Ù„Ù„Ù…Ø²ÙˆÙ‘Ø¯.");
        }
        const idempotencyKey = String(params.reference ?? `PANDORA-${Date.now()}-${Math.random().toString(36).slice(2)}`).slice(0, 120);
        const data = await requestJson(`${base}/orders`, { method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey }, body: JSON.stringify(pandoraOrderPayload({ productId: params.service, variantId: params.variantId, quantity, quote: quoteData, clientOrderReference: params.reference ?? idempotencyKey })) });
        return { ...data, order: data.id, providerStatus: data.status, items: data.delivery?.items ?? data.items, idempotencyKey };
    }
    if (action === "status") {
        const data = await requestJson(`${base}/orders/${encodeURIComponent(params.order)}`);
        return { ...data, order: data.id, status: data.status, remains: data.status === "delivered" ? 0 : 1, deliveryItems: data.delivery?.items ?? data.items ?? [] };
    }
    throw new Error(`Ø¥Ø¬Ø±Ø§Ø¡ Pandora ØºÙŠØ± Ù…Ø¯Ø¹ÙˆÙ…: ${action}`);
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
    let lastError = "ØªØ¹Ø°Ø± Ø§Ù„Ø§ØªØµØ§Ù„ Ø¨Ù…Ø²ÙˆÙ‘Ø¯ DHRU";
    let lastFailureWasDefinitive = false;
    for (const candidate of dhruApiCandidates(provider)) {
        let response;
        let raw;
        try { response = await requestFetch(candidate, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body }); raw = await response.text(); }
        catch (error) { lastError = error instanceof Error ? error.message : lastError; lastFailureWasDefinitive = false; continue; }
        if (!response.ok) { lastError = `DHRU HTTP ${response.status}`; lastFailureWasDefinitive = false; continue; }
        let data;
        try { data = JSON.parse(raw); } catch { lastError = "Ø§Ø³ØªØ¬Ø§Ø¨Ø© DHRU Ù„ÙŠØ³Øª JSON ØµØ§Ù„Ø­Ù‹Ø§"; lastFailureWasDefinitive = false; continue; }
        const failure = data?.ERROR ?? data?.error ?? data?.ERRORS ?? data?.errors;
        if (failure) { lastError = String(typeof failure === "string" ? failure : failure[0]?.MESSAGE ?? failure[0]?.message ?? data?.MESSAGE ?? "Ø±ÙØ¶ DHRU Ø§Ù„Ø·Ù„Ø¨"); lastFailureWasDefinitive = true; continue; }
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
        // Ø¥Ø°Ø§ Ø£ÙØ¯Ø®Ù„ Ø±Ø§Ø¨Ø· Ø§Ù„ØªÙˆØ«ÙŠÙ‚ /api/docs Ø£Ùˆ Ø±Ø§Ø¨Ø· Ø§Ù„Ù…ÙˆÙ‚Ø¹ØŒ Ø§Ø³ØªØ®Ø¯Ù… Ø¬Ø°Ø± API Ø§Ù„ØµØ­ÙŠØ­.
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
        throw new Error(`Ø¥Ø¬Ø±Ø§Ø¡ Akunding ØºÙŠØ± Ù…Ø¯Ø¹ÙˆÙ…: ${action}`);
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
        try { data = JSON.parse(raw); } catch { throw new Error("Ø§Ø³ØªØ¬Ø§Ø¨Ø© API ØºÙŠØ± ØµØ§Ù„Ø­Ø©"); }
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
    let lastError = "Ù„Ù… ÙŠÙØ±Ø¬Ø¹ Ø§Ù„Ù…ÙˆÙ‚Ø¹ Ø§Ø³ØªØ¬Ø§Ø¨Ø© API ØµØ§Ù„Ø­Ø©";
    for (const candidate of candidates) {
        let response;
        let raw;
        try {
            response = await requestFetch(candidate, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json, text/plain, */*" }, body });
            raw = await response.text();
        }
        catch (error) {
            lastError = error instanceof Error ? error.message : "ØªØ¹Ø°Ø± Ø§Ù„Ø§ØªØµØ§Ù„ Ø¨Ø§Ù„Ù…ÙˆÙ‚Ø¹";
            if (readOnlyProbe) continue;
            throw error;
        }
        if (!response.ok) {
            const detail = raw.replace(/\s+/g, " ").trim().slice(0, 160);
            lastError = `HTTP ${response.status} Ù…Ù† ${candidate}${detail ? `: ${detail}` : ""}`;
            if (readOnlyProbe || response.status === 404) continue;
            throw isDefinitiveClientRejection(response.status) ? definitiveProviderRejection(lastError) : new Error(lastError);
        }
        let data;
        try { data = JSON.parse(raw); }
        catch {
            lastError = /<html\b|<!doctype html/i.test(raw.slice(0, 500)) ? `Ø§Ù„Ø±Ø§Ø¨Ø· ${candidate} Ø£Ø¹Ø§Ø¯ ØµÙØ­Ø© Ù…ÙˆÙ‚Ø¹ ÙˆÙ„ÙŠØ³ Ø§Ø³ØªØ¬Ø§Ø¨Ø© API` : `Ø§Ù„Ø±Ø§Ø¨Ø· ${candidate} Ù„Ù… ÙŠÙØ±Ø¬Ø¹ JSON ØµØ§Ù„Ø­Ù‹Ø§`;
            if (readOnlyProbe) continue;
            throw new Error(lastError);
        }
        const failureEnvelope = [data, data?.data, data?.result, data?.response].find(value => value && typeof value === "object" && (value.error || value.success === false || value.status === false || /^(?:error|failed|failure)$/i.test(String(value.status ?? ""))));
        if (failureEnvelope) {
            const error = failureEnvelope.error;
            lastError = String(typeof error === "string" ? error : error?.message ?? error?.detail ?? failureEnvelope.message ?? failureEnvelope.msg ?? failureEnvelope.detail ?? "Ø±ÙØ¶ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø·Ù„Ø¨ API");
            if (readOnlyProbe) continue;
            throw definitiveProviderRejection(lastError);
        }
        if (params.action === "services" && asList(data).length === 0) {
            lastError = `Ø§Ù„Ø±Ø§Ø¨Ø· ${candidate} Ù„Ù… ÙŠÙØ±Ø¬Ø¹ Ù‚Ø§Ø¦Ù…Ø© Ø®Ø¯Ù…Ø§Øª Ù…Ø¹Ø±ÙˆÙØ©`;
            continue;
        }
        provider.apiEndpoint = candidate;
        if (isPllusPro && params.action === "status") {
            return { ...data, status: normalizePllusProOrderStatus(data?.status), remains: data?.remains ?? data?.remaining };
        }
        return data;
    }
    throw new Error(`ØªØ¹Ø°Ø±Øª Ù…Ø²Ø§Ù…Ù†Ø© Ù‡Ø°Ø§ Ø§Ù„Ù…ÙˆÙ‚Ø¹ Ø¹Ø¨Ø± Ù…Ø³Ø§Ø±Ø§Øª API Ø§Ù„Ù…Ø¹ØªØ§Ø¯Ø©. ${lastError}`);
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
    if (/player.?id|player.?uid|Ø±Ù‚Ù… Ø§Ù„Ù„Ø§Ø¹Ø¨|Ø§ÙŠØ¯ÙŠ Ø§Ù„Ù„Ø§Ø¹Ø¨|Ù…Ø¹Ø±Ù Ø§Ù„Ù„Ø§Ø¹Ø¨|uid/.test(text)) fields.push("player_id");
    if (/zone|Ø²ÙˆÙ†|Ù…Ù†Ø·Ù‚Ø©/.test(text)) fields.push("zone_id");
    if (/email|e-mail|Ø¨Ø±ÙŠØ¯|Ø§ÙŠÙ…ÙŠÙ„|Ø¥ÙŠÙ…ÙŠÙ„/.test(text)) fields.push("email");
    if (/phone|mobile|Ù‡Ø§ØªÙ|Ø¬ÙˆØ§Ù„|Ø±Ù‚Ù… Ø§Ù„Ù‡Ø§ØªÙ/.test(text)) fields.push("mobile");
    if (/server|Ø³ÙŠØ±ÙØ±/.test(text)) fields.push("server_name");
    return fields.length ? [...new Set(fields)] : raw;
}
function serviceInstructions(service) {
    const providerNote = String(service?.providerNotes ?? "").trim();
    const value = /Ù…Ø¨Ø§Ø´Ø±|direct|Ø¯Ù‚Ø§Ø¦Ù‚|minutes|Ø³Ø§Ø¹Ø©|hour/i.test(providerNote) ? String(service?.providerRequirementText ?? "").trim() : providerNote;
    const localized = isAiActivationService(service) ? translateServiceDescription(value) : value;
    return localized && !/Ù…Ø¨Ø§Ø´Ø±|direct|Ø¯Ù‚Ø§Ø¦Ù‚|minutes|Ø³Ø§Ø¹Ø©|hour/i.test(localized) ? `\n\nğŸ“ï¸™Ù…Ù„Ø§Ø­Ø¸Ø§Øª Ø§Ù„Ù…Ø²ÙˆØ¯: ${escapeHtml(localized)}` : "";
}
function serviceUsageInstructions(service) {
    const stored = String(service?.providerUsageInstructions ?? service?.usageInstructions ?? "").trim();
    if (stored) return isAiActivationService(service) ? translateServiceDescription(stored) : stored;
    if (isCardService(service)) return "Ø¨Ø¹Ø¯ Ø§Ø³ØªÙ„Ø§Ù… ÙƒÙˆØ¯ Ø§Ù„Ø¨Ø·Ø§Ù‚Ø©ØŒ Ø§ÙØªØ­ Ø§Ù„ØªØ·Ø¨ÙŠÙ‚ Ø£Ùˆ Ø§Ù„Ù…ÙˆÙ‚Ø¹ Ø§Ù„Ø®Ø§Øµ Ø¨Ø§Ù„Ø¨Ø·Ø§Ù‚Ø©ØŒ Ø§Ø®ØªØ± Ø§Ø³ØªØ±Ø¯Ø§Ø¯ Ø£Ùˆ RedeemØŒ Ø«Ù… Ø£Ø¯Ø®Ù„ Ø§Ù„ÙƒÙˆØ¯ Ù…Ø±Ø© ÙˆØ§Ø­Ø¯Ø©. Ù„Ø§ ØªØ´Ø§Ø±Ùƒ Ø§Ù„ÙƒÙˆØ¯ Ù…Ø¹ Ø£ÙŠ Ø´Ø®Øµ.";
    return "ØªØ£ÙƒØ¯ Ù…Ù† Ø¥Ø±Ø³Ø§Ù„ Ø£ÙŠØ¯ÙŠ Ø§Ù„Ù„Ø§Ø¹Ø¨ Ø§Ù„ØµØ­ÙŠØ­ ÙˆØ§Ù„Ø­Ù‚ÙˆÙ„ Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© ÙƒÙ…Ø§ ØªØ¸Ù‡Ø± ÙÙŠ Ø§Ù„Ø±Ø³Ø§Ù„Ø©. Ù„Ø§ ØªØ±Ø³Ù„ ÙƒÙ„Ù…Ø© Ø§Ù„Ù…Ø±ÙˆØ± Ø£Ùˆ Ø£ÙŠ Ø¨ÙŠØ§Ù†Ø§Øª ØºÙŠØ± Ù…Ø·Ù„ÙˆØ¨Ø©. ØªÙ†ÙÙŠØ° Ø§Ù„Ø´Ø­Ù† ÙŠØ¹ØªÙ…Ø¯ Ø¹Ù„Ù‰ Ù…ØªØ·Ù„Ø¨Ø§Øª Ø§Ù„Ù…Ø²ÙˆØ¯.";
}
function providerDescriptionBlock(service) {
    const aiOnly = isAiActivationService(service);
    const originalDescription = String(service?.description ?? "").trim();
    const translatedDescription = String(service?.descriptionAr ?? "").trim();
    const usableTranslatedDescription = translatedDescription && translatedDescription !== "Ù„Ø§ ØªÙˆØ¬Ø¯ ØªÙØ§ØµÙŠÙ„ Ø¹Ø±Ø¨ÙŠØ© Ù…ØªØ§Ø­Ø© Ù„Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§." ? translatedDescription : "";
    const descriptionSource = usableTranslatedDescription || originalDescription;
    const translatedOrOriginal = aiOnly ? translateServiceDescription(descriptionSource) : descriptionSource;
    const descriptionText = translatedOrOriginal === "Ù„Ø§ ØªÙˆØ¬Ø¯ ØªÙØ§ØµÙŠÙ„ Ø¹Ø±Ø¨ÙŠØ© Ù…ØªØ§Ø­Ø© Ù„Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§." ? originalDescription : translatedOrOriginal;
    const description = aiOnly ? conciseActivationDescription(descriptionText, 230) : descriptionText;
    const notes = String(service?.providerNotes ?? "").trim();
    const translatedNotesRaw = aiOnly ? translateServiceDescription(notes) : notes;
    const translatedNotes = aiOnly
        ? (translatedNotesRaw === "Ù„Ø§ ØªÙˆØ¬Ø¯ ØªÙØ§ØµÙŠÙ„ Ø¹Ø±Ø¨ÙŠØ© Ù…ØªØ§Ø­Ø© Ù„Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø© Ø­Ø§Ù„ÙŠÙ‹Ø§." ? "" : conciseActivationDescription(translatedNotesRaw, 120))
        : translatedNotesRaw;
    const uniqueParts = [description, translatedNotes].filter((part, index, list) => part && list.findIndex(item => item === part) === index);
    const combined = aiOnly ? conciseActivationDescription(uniqueParts.join("\n"), 260) : uniqueParts.join("\n");
    const text = combined ? `\n\nğŸ“ï¸™ÙˆØµÙ Ø§Ù„Ø®Ø¯Ù…Ø©:\n\u200F${escapeHtml(combined)}` : "";
    const providerId = service?.providerId;
    if (providerId === undefined || providerId === null || String(providerId).trim() === "") return text;
    const provider = store.providers.find(item => String(item.id) === String(providerId));
    const providerName = provider?.name ? ` â€” ${escapeHtml(String(provider.name))}` : "";
    return `${text}\n\nğŸ·ï¸™Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯: ${escapeHtml(String(providerId))}${providerName}`;
}
function hasProviderUsageInstructions(service) {
    const value = String(service?.providerUsageInstructions ?? "").trim();
    return Boolean(value);
}
function cardConfirmationMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const instructions = hasProviderUsageInstructions(service) ? `\n\nğŸ“–ï¸™ØªØ¹Ù„ÙŠÙ…Ø§Øª Ø§Ù„Ø§Ø³ØªØ®Ø¯Ø§Ù…:\n${escapeHtml(serviceUsageInstructions(service))}` : "";
    return `âœ…ï¸™ØªÙ… Ø§Ø®ØªÙŠØ§Ø± Ø§Ù„Ø¨Ø·Ø§Ù‚Ø© Ø¨Ù†Ø¬Ø§Ø­\n\nğŸ’³ï¸™Ø§Ù„Ø¨Ø·Ø§Ù‚Ø©: ${escapeHtml(service.name)}\nğŸ’°ï¸™Ø§Ù„Ø³Ø¹Ø±: ${price}${user.currency?.symbol ?? "ï·¼Ø¬"}${providerDescriptionBlock(service)}${instructions}\n\nØ§Ø¶ØºØ· Â«ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø´Ø±Ø§Ø¡Â» Ù„Ø¥Ø±Ø³Ø§Ù„ Ø·Ù„Ø¨ Ø§Ù„Ø¨Ø·Ø§Ù‚Ø© Ø¥Ù„Ù‰ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ØŒ ÙˆØ³ÙŠØµÙ„Ùƒ Ø§Ù„ÙƒÙˆØ¯ Ø¨Ø¹Ø¯ ØªØ¬Ù‡ÙŠØ²Ù‡Ø§.`;
}
function serviceInstructionKeyboard(service, backCallback) {
    const rows = [];
    if (!isRashqService(service)) rows.push([{ text: "ğŸ“– ØªØ¹Ù„ÙŠÙ…Ø§Øª Ø§Ù„Ø§Ø³ØªØ®Ø¯Ø§Ù…", callback_data: `service_instructions_${service.id}` }]);
    rows.push([{ text: "âŒ Ø¥Ù„ØºØ§Ø¡", callback_data: "cancel_rashq" }, { text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: backCallback }]);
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
    const rows = [[{ text: "âœ… ØªØ£ÙƒÙŠØ¯ ÙˆØ¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø·Ù„Ø¨", callback_data: "confirm_provider_order" }]];
    if (!isRashqService(service)) rows.push([{ text: "ğŸ“– ØªØ¹Ù„ÙŠÙ…Ø§Øª Ø§Ù„Ø§Ø³ØªØ®Ø¯Ø§Ù…", callback_data: `service_instructions_${service.id}` }]);
    rows.push([{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: backCallback }]);
    return { inline_keyboard: rows };
}
function cardConfirmationKeyboard() {
    return { inline_keyboard: [[{ text: "âœ… ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø´Ø±Ø§Ø¡", callback_data: "confirm_provider_order" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª", callback_data: "cards" }]] };
}
function cardOrderConfirmKeyboard(service) {
    if (!hasProviderUsageInstructions(service)) return cardConfirmationKeyboard();
    return { inline_keyboard: [[{ text: "âœ… ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø´Ø±Ø§Ø¡", callback_data: "confirm_provider_order" }], [{ text: "ğŸ“– Ù‚Ø±Ø§Ø¡Ø© Ø§Ù„ØªØ¹Ù„ÙŠÙ…Ø§Øª", callback_data: `service_instructions_${service.id}` }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª", callback_data: "cards" }]] };
}
function subscriptionConfirmationKeyboard(service) {
    if (!hasProviderUsageInstructions(service)) return { inline_keyboard: [[{ text: "âœ… ØªØ£ÙƒÙŠØ¯ ÙˆØ¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø·Ù„Ø¨", callback_data: "confirm_provider_order" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", callback_data: "digital_subscriptions" }]] };
    return { inline_keyboard: [[{ text: "âœ… ØªØ£ÙƒÙŠØ¯ ÙˆØ¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø·Ù„Ø¨", callback_data: "confirm_provider_order" }], [{ text: "ğŸ“– Ù‚Ø±Ø§Ø¡Ø© Ø§Ù„ØªØ¹Ù„ÙŠÙ…Ø§Øª", callback_data: `service_instructions_${service.id}` }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª", callback_data: "digital_subscriptions" }]] };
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
        throw new Error("Ù„Ù… ÙŠØ±Ø¬Ø¹ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø£ÙŠ Ø®Ø¯Ù…Ø§Øª Ø£Ùˆ Ø£Ù† ØµÙŠØºØ© Ø§Ù„Ø§Ø³ØªØ¬Ø§Ø¨Ø© ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙØ©");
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
        const providerDescription = String(item.name ?? item.service_name ?? item.serviceName ?? item.title ?? item.description ?? `Ø®Ø¯Ù…Ø© ${remoteId}`).trim();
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
        // Ø«Ø¨Ù‘Øª Ø¹Ù…Ù„Ø© Ø§Ù„ÙƒØªØ§Ù„ÙˆØ¬ ÙƒØ§Ù…Ù„Ø©Ø› Ù„Ø§ ØªØºÙŠÙ‘Ø± Ø¹Ù…Ù„Ø© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø¯Ø§Ø®Ù„ Ø§Ù„Ø­Ù„Ù‚Ø© Ø­Ø³Ø¨ ÙƒÙ„ Ø®Ø¯Ù…Ø©.
        const dhruProvider = isDhruProvider(provider);
        const serviceText = `${providerDescription} ${category} ${item.type ?? ""} ${item.service_name ?? ""} ${item.description ?? ""}`;
        const aiActivationSignal = /ØªÙØ¹ÙŠÙ„\s*(?:Ø§Ù„Ø°ÙƒØ§Ø¡|ai)|ai[_\s-]*activation|activation\s*(?:chatgpt|gemini|canva|copilot)|Ø°ÙƒØ§Ø¡\s*Ø§ØµØ·Ù†Ø§Ø¹ÙŠ/i.test(serviceText);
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
        // Ø§Ù„Ù†Ø³Ø¨Ø© Ù…Ø³ØªÙ‚Ù„Ø© Ø­Ø³Ø¨ Ø§Ù„Ù‚Ø³Ù…: Ø±Ø´Ù‚ØŒ Ø£Ù„Ø¹Ø§Ø¨ØŒ Ø£Ùˆ Ø¨Ø·Ø§Ù‚Ø§Øª/Ø§Ø´ØªØ±Ø§ÙƒØ§Øª.
        const isGame = finalPlatform === "games";
        // Ù„Ø§ ØªÙØ¹Ø§Ù…Ù„ ÙƒÙ„ Ø®Ø¯Ù…Ø§Øª DHRU ÙƒØªÙØ¹ÙŠÙ„Ø§Øª Ø°ÙƒØ§Ø¡ Ø§ØµØ·Ù†Ø§Ø¹ÙŠØ› Ù‚Ø¯ ÙŠØ­ØªÙˆÙŠ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯
        // Ø¹Ù„Ù‰ Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø¨Ø±Ø§Ù…Ø¬ ÙˆØ®Ø¯Ù…Ø§Øª Ø¨Ø±Ù…Ø¬ÙŠØ© Ø¹Ø§Ø¯ÙŠØ©.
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
        // Ø£ÙŠ Ø®Ø¯Ù…Ø© Ø¬Ø¯ÙŠØ¯Ø© ØªÙØ³ØªÙˆØ±Ø¯ Ø¨Ø­Ø§Ù„Ø© âŒ Ø­ØªÙ‰ ÙŠØ±Ø§Ø¬Ø¹Ù‡Ø§ Ø§Ù„Ø£Ø¯Ù…Ù† ÙˆÙŠÙØ¹Ù‘Ù„Ù‡Ø§ ÙŠØ¯ÙˆÙŠÙ‹Ø§.
        // Ø¹Ù†Ø¯ Ø§Ù„Ù…Ø²Ø§Ù…Ù†Ø© Ø§Ù„ØªØ§Ù„ÙŠØ© Ù†Ø­Ø§ÙØ¸ Ø¹Ù„Ù‰ Ø§Ø®ØªÙŠØ§Ø± Ø§Ù„Ø£Ø¯Ù…Ù† Ù„Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…ÙˆØ¬ÙˆØ¯Ø© Ù…Ø³Ø¨Ù‚Ù‹Ø§.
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
        // Ù„Ø§ Ù†Ø¹Ø·Ù‘Ù„ Ø£Ù„Ø¹Ø§Ø¨Ù‹Ø§ Ø¬ÙÙ„Ø¨Øª Ø³Ø§Ø¨Ù‚Ù‹Ø§ Ø¥Ø°Ø§ ØºØ§Ø¨Øª Ù…Ø¤Ù‚ØªÙ‹Ø§ Ù…Ù† Ø§Ø³ØªØ¬Ø§Ø¨Ø© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯Ø›
        // Ù‚Ø¯ ØªÙƒÙˆÙ† Ø§Ù„Ø§Ø³ØªØ¬Ø§Ø¨Ø© Ù…Ù‚Ø³Ù‘Ù…Ø© Ø£Ùˆ Ù†Ø§Ù‚ØµØ©ØŒ ÙˆÙŠØ¬Ø¨ Ø£Ù„Ø§ ØªØ®ØªÙÙŠ Ø¨Ø§Ù‚Ø§Øª Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ÙŠÙ†.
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
        // Ù…Ø²ÙˆÙ‘Ø¯Ùˆ DHRU Ù„Ù„Ø¨Ø±Ù…Ø¬Ø© ØªÙØ¯Ø§Ø± Ø®Ø¯Ù…Ø§ØªÙ‡Ù… ÙŠØ¯ÙˆÙŠÙ‹Ø§ ÙÙ‚Ø·Ø› Ù„Ø§ ØªÙØ¹Ø§Ø¯ Ù…Ø²Ø§Ù…Ù†ØªÙ‡Ù…
        // ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ø­ØªÙ‰ Ù„Ø§ ØªØªØºÙŠØ± Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø£Ø¯ÙˆØ§Øª Ø£Ùˆ ØªØ±ØªÙŠØ¨Ù‡Ø§ Ø¯ÙˆÙ† Ù…Ø±Ø§Ø¬Ø¹Ø© Ø§Ù„Ø£Ø¯Ù…Ù†.
        for (const provider of store.providers.filter(item => item.active && !isDhruProvider(item))) {
            try {
                const result = await syncProvider(provider.id);
                results.push({ provider: provider.name, ...result });
                console.log(`[Provider sync] ${provider.name}: ${result.added} added, ${result.updated} updated, ${result.stockUpdated ?? 0} stock values refreshed`);
            }
            catch (error) {
                provider.lastError = error instanceof Error ? error.message : "Ø®Ø·Ø£ ØºÙŠØ± Ù…Ø¹Ø±ÙˆÙ";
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
        throw new Error("Ù‡Ø°Ù‡ Ø§Ù„Ø®Ø¯Ù…Ø© ØºÙŠØ± Ù…Ø±ØªØ¨Ø·Ø© Ø¨Ù…Ø²ÙˆÙ‘Ø¯ API");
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
        const message = String(data?.error ?? data?.message ?? "Ù„Ù… ÙŠØ±Ø¬Ø¹ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨");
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
        throw new Error("ØªÙ… Ø¥ÙŠÙ‚Ø§Ù Ø§Ù„Ø·Ù„Ø¨ Ù„Ø­Ù…Ø§ÙŠØ© Ø±ØµÙŠØ¯ÙƒØ› ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø£Ø¹Ù„Ù‰ Ù…Ù† Ø§Ù„Ø³Ø¹Ø± ÙˆÙ„Ø§ ÙŠÙˆØ¬Ø¯ Ù…Ø²ÙˆÙ‘Ø¯ Ø¨Ø¯ÙŠÙ„ Ù…Ø·Ø§Ø¨Ù‚ Ø¨Ø³Ø¹Ø± Ù…Ø±Ø¨Ø­.");
    }
    if (!primaryCanRun && !firstDefinitiveError) throw new Error("Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ø£Ø³Ø§Ø³ÙŠ ØºÙŠØ± Ù…ØªØ§Ø­ Ø­Ø§Ù„ÙŠÙ‹Ø§ ÙˆÙ„Ø§ ÙŠÙˆØ¬Ø¯ Ù…Ø²ÙˆÙ‘Ø¯ Ø¨Ø¯ÙŠÙ„ Ù…Ø·Ø§Ø¨Ù‚ ØµØ§Ù„Ø­ Ù„Ù„Ø·Ù„Ø¨.");
    throw firstDefinitiveError ?? new Error("ØªØ¹Ø°Ø± ØªÙ†ÙÙŠØ° Ø§Ù„Ø·Ù„Ø¨ Ù„Ø¯Ù‰ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ÙŠÙ† Ø§Ù„Ù…ØªØ§Ø­ÙŠÙ†.");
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
    if (!order.providerId || !order.providerOrderId) throw new Error("Ø§Ù„Ø·Ù„Ø¨ ØºÙŠØ± Ù…Ø±ØªØ¨Ø· Ø¨Ù…Ø²ÙˆÙ‘Ø¯");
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
    if (Number(chatId) !== Number(userId)) return respond("ğŸ” Ù„Ø­Ù…Ø§ÙŠØ© Ù…ÙØªØ§Ø­ÙƒØŒ Ø§ÙØªØ­ Ø§Ù„Ù…Ø­Ø§Ø¯Ø«Ø© Ø§Ù„Ø®Ø§ØµØ© Ù…Ø¹ Ø§Ù„Ø¨ÙˆØª Ø«Ù… Ø§Ø¶ØºØ· Â«ğŸŒ Ø±Ø¨Ø· APIÂ» Ø£Ùˆ Ø£Ø±Ø³Ù„ /api.");
    const user = store.users[String(userId)];
    if (!user || user.banned) return respond("âš ï¸ Ù„Ø§ ÙŠÙ…ÙƒÙ† ØªÙØ¹ÙŠÙ„ API Ù„Ù‡Ø°Ø§ Ø§Ù„Ø­Ø³Ø§Ø¨ Ø­Ø§Ù„ÙŠÙ‹Ø§.");
    const existing = resellerApiClientForUser(userId);
    if (existing) {
        if (existing.active !== true) return respond("â›” Ù…ÙØªØ§Ø­ API Ù„Ù‡Ø°Ø§ Ø§Ù„Ø­Ø³Ø§Ø¨ Ù…ÙˆÙ‚ÙˆÙ Ù…Ù† Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©. ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ù…Ø§Ù„Ùƒ Ø§Ù„Ø¨ÙˆØª Ù„Ø¥Ø¹Ø§Ø¯Ø© ØªÙØ¹ÙŠÙ„Ù‡.");
        const markup = resellerApiMarkup(existing);
        const priceText = markup === 0 ? "Ù†ÙØ³ Ø£Ø³Ø¹Ø§Ø± Ø§Ù„Ø¨ÙˆØª Ø¯ÙˆÙ† Ø²ÙŠØ§Ø¯Ø©." : `Ø£Ø³Ø¹Ø§Ø± Ø§Ù„Ø¨ÙˆØª Ù…Ø¹ Ù‡Ø§Ù…Ø´ ${formatNumber(markup, 2)}% Ù„Ù‡Ø°Ø§ Ø§Ù„Ø­Ø³Ø§Ø¨.`;
        return respond(`ğŸŒ ÙˆØ§Ø¬Ù‡Ø© API Ø¬Ø§Ù‡Ø²Ø©\n\nğŸ“ Ø§Ù„Ù…Ø³Ø§Ø±: <code>POST https://YOUR-DOMAIN/api/v2</code>\nğŸ”‘ Ø¨Ø§Ø¯Ø¦Ø© Ù…ÙØªØ§Ø­Ùƒ: <code>${escapeHtml(existing.keyPrefix ?? "ymx_live_")}â€¦</code>\nğŸ’° Ø§Ù„ØªØ³Ø¹ÙŠØ±: ${priceText}\nğŸ’³ Ø§Ù„Ø·Ù„Ø¨Ø§Øª ØªØ®ØµÙ… Ù…Ù† Ø±ØµÙŠØ¯ Ø­Ø³Ø§Ø¨Ùƒ Ø§Ù„Ø­Ø§Ù„ÙŠ ÙÙŠ Ø§Ù„Ø¨ÙˆØª. Ø§Ø´Ø­Ù† Ø§Ù„Ø­Ø³Ø§Ø¨ Ø¨Ø§Ù„Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ù…Ø¹ØªØ§Ø¯Ø© Ù‚Ø¨Ù„ Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø·Ù„Ø¨Ø§Øª.\n\nÙ„Ø£Ø³Ø¨Ø§Ø¨ Ø£Ù…Ù†ÙŠØ© Ù„Ø§ ÙŠÙ…ÙƒÙ† Ø¹Ø±Ø¶ Ø§Ù„Ù…ÙØªØ§Ø­ Ø§Ù„Ù…Ø­ÙÙˆØ¸ Ù…Ø±Ø© Ø«Ø§Ù†ÙŠØ©. Ø¥Ø°Ø§ ÙÙ‚Ø¯ØªÙ‡ Ø§Ø¶ØºØ· Â«ØªØ¯ÙˆÙŠØ± Ø§Ù„Ù…ÙØªØ§Ø­Â» Ù„Ø¥ØµØ¯Ø§Ø± Ù…ÙØªØ§Ø­ Ø¬Ø¯ÙŠØ¯ ÙˆØ¥Ø¨Ø·Ø§Ù„ Ø§Ù„Ù‚Ø¯ÙŠÙ….`, { inline_keyboard: [[{ text: "ğŸ”„ ØªØ¯ÙˆÙŠØ± Ø§Ù„Ù…ÙØªØ§Ø­", callback_data: "reseller_api_self_rotate_confirm" }]] });
    }
    try {
        const issued = selfRegisterResellerApiClient(userId);
        return respond(`âœ… ØªÙ… ØªÙØ¹ÙŠÙ„ API Ù„Ø­Ø³Ø§Ø¨Ùƒ Ù…Ø¨Ø§Ø´Ø±Ø©.\n\nğŸ“ Ø§Ù„Ù…Ø³Ø§Ø±: <code>POST https://YOUR-DOMAIN/api/v2</code>\nğŸ”‘ Ù…ÙØªØ§Ø­ API Ø§Ù„Ø®Ø§Øµ Ø¨Ùƒ (Ø§Ø­ÙØ¸Ù‡ Ø§Ù„Ø¢Ù†ØŒ ÙŠØ¸Ù‡Ø± Ù…Ø±Ø© ÙˆØ§Ø­Ø¯Ø© ÙÙ‚Ø·):\n<code>${issued.key}</code>\n\nğŸ’° Ø§Ù„Ø£Ø³Ø¹Ø§Ø± Ù…Ø·Ø§Ø¨Ù‚Ø© Ù„Ø£Ø³Ø¹Ø§Ø± Ø§Ù„Ø¨ÙˆØª Ø¯ÙˆÙ† Ø²ÙŠØ§Ø¯Ø© Ø§ÙØªØ±Ø§Ø¶ÙŠØ©.\nğŸ’³ Ø§Ù„Ø·Ù„Ø¨Ø§Øª ØªØ®ØµÙ… Ù…Ù† Ø±ØµÙŠØ¯ Ø­Ø³Ø§Ø¨Ùƒ Ø§Ù„Ø­Ø§Ù„ÙŠ ÙÙŠ Ø§Ù„Ø¨ÙˆØª.\n\nØ£Ø±Ø³Ù„ Ø·Ù„Ø¨Ø§Øª POST Ø¨ØµÙŠØºØ© form Ø£Ùˆ JSONØŒ Ù…Ø¹ Ø¥Ø­Ø¯Ù‰ Ø§Ù„Ø¹Ù…Ù„ÙŠØ§Øª: <code>services</code> Ø£Ùˆ <code>balance</code> Ø£Ùˆ <code>add</code> Ø£Ùˆ <code>status</code>. Ù„ÙƒÙ„ Ø·Ù„Ø¨ Ø¬Ø¯ÙŠØ¯ Ø£Ø±Ø³Ù„ <code>ref</code> ÙØ±ÙŠØ¯Ù‹Ø§ Ù„Ù…Ù†Ø¹ ØªÙƒØ±Ø§Ø± Ø§Ù„ØªÙ†ÙÙŠØ°.`, { inline_keyboard: [] });
    }
    catch (error) {
        console.error("Self-service reseller API key issuance failed:", error instanceof Error ? error.message : "storage error");
        return respond("âš ï¸ ØªØ¹Ø°Ø± Ø­ÙØ¸ Ù…ÙØªØ§Ø­ API Ø§Ù„Ø¢Ù†. Ø­Ø§ÙˆÙ„ Ù…Ø±Ø© Ø£Ø®Ø±Ù‰ Ù„Ø§Ø­Ù‚Ù‹Ø§ Ø£Ùˆ ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù….");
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
        logBalance(client.userId, cost, "debit", `Ø·Ù„Ø¨ API Ù„Ù„Ù…ÙˆØ²Ù‘Ø¹ #${client.id} Ù„Ù„Ø®Ø¯Ù…Ø© ${service.name}`, null);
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
            const knownPreflightFailure = /ØªÙ… Ø¥ÙŠÙ‚Ø§Ù Ø§Ù„Ø·Ù„Ø¨ Ù„Ø­Ù…Ø§ÙŠØ© Ø±ØµÙŠØ¯Ùƒ|Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ø£Ø³Ø§Ø³ÙŠ ØºÙŠØ± Ù…ØªØ§Ø­ Ø­Ø§Ù„ÙŠÙ‹Ø§ ÙˆÙ„Ø§ ÙŠÙˆØ¬Ø¯ Ù…Ø²ÙˆÙ‘Ø¯ Ø¨Ø¯ÙŠÙ„|ØºÙŠØ± Ù…Ø±ØªØ¨Ø·Ø© Ø¨Ù…Ø²ÙˆÙ‘Ø¯|ØºÙŠØ± Ù…Ø±ØªØ¨Ø·Ø© Ø¨Ù…Ø²ÙˆÙ‘Ø¯ API/i.test(errorMessage);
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
        throw new Error("Ø§Ù„Ø®Ø¯Ù…Ø© ØºÙŠØ± Ù…Ø±ØªØ¨Ø·Ø© Ø¨Ù…Ø²ÙˆÙ‘Ø¯ Ù„Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ù„Ø§Ø¹Ø¨");
    const provider = providerOrThrow(service.providerId);
    const action = provider.playerCheckAction ?? "player_check";
    const data = await providerRequest(provider, { action, service: service.providerServiceId, player_id: playerId, uid: playerId, game: service.gameKey ?? service.category ?? service.name });
    const body = data?.data ?? data?.result ?? data;
    const valid = body?.valid ?? body?.is_valid ?? body?.success ?? data?.valid ?? data?.is_valid;
    const nickname = body?.nickname ?? body?.player_nickname ?? body?.playerName ?? body?.player_name ?? data?.nickname ?? data?.player_nickname ?? data?.playerName ?? data?.player_name;
    if (valid === false || !nickname)
        throw new Error("ØªØ¹Ø°Ø± Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ù„Ø§Ø¹Ø¨ Ø£Ùˆ Ø£Ù† Ø§Ù„Ù…Ø¹Ø±Ù ØºÙŠØ± ØµØ­ÙŠØ­");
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
    const refunded = await refundOrderLocally(order, `Ø§Ø³ØªØ±Ø¬Ø§Ø¹ ØªÙ„Ù‚Ø§Ø¦ÙŠ Ø¨Ø³Ø¨Ø¨ Ø¹Ø¯Ù… Ø§ÙƒØªÙ…Ø§Ù„ Ø§Ù„Ø·Ù„Ø¨: ${order.status}`, `âš ï¸ ØªØ¹Ø°Ù‘Ø± Ø¥ÙƒÙ…Ø§Ù„ Ø·Ù„Ø¨Ùƒ\n\nğŸ“¦ Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨: #${order.id}\nâŒ Ø§Ù„Ø­Ø§Ù„Ø©: Ù„Ù… ÙŠÙƒØªÙ…Ù„ Ø§Ù„Ø·Ù„Ø¨ Ù„Ø¯Ù‰ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯\n\nâ†©ï¸ ØªÙ… Ø§Ø³ØªØ±Ø¬Ø§Ø¹ ÙƒØ§Ù…Ù„ Ù‚ÙŠÙ…Ø© Ø§Ù„Ø·Ù„Ø¨ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ø¥Ù„Ù‰ Ø±ØµÙŠØ¯Ùƒ ÙÙŠ Ø§Ù„Ø¨ÙˆØª.\nğŸ’° Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ù…Ø³ØªØ±Ø¬Ø¹: ${formatNumber(order.cost, 4)}\n\nâœ… ÙŠÙ…ÙƒÙ†Ùƒ Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø§Ù„Ø±ØµÙŠØ¯ Ù„Ø·Ù„Ø¨ Ø®Ø¯Ù…Ø© Ø£Ø®Ø±Ù‰.`);
    await notifyOrderChannelStatusOnce(order);
    return refunded;
}
async function cancelProviderOrder(order) { if (!order.providerId || !order.providerOrderId)
    throw new Error("Ø§Ù„Ø·Ù„Ø¨ ØºÙŠØ± Ù…Ø±ØªØ¨Ø· Ø¨Ù…Ø²ÙˆÙ‘Ø¯"); const provider = providerOrThrow(order.providerId); if (isPlusProvider(provider) || provider.apiStyle === "megatec_basic") throw new Error("Ù‡Ø°Ø§ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ù„Ø§ ÙŠØ¯Ø¹Ù… Ø¥Ù„ØºØ§Ø¡ Ø§Ù„Ø·Ù„Ø¨ Ø¹Ø¨Ø± API"); return providerRequest(provider, { action: "cancel", order: order.providerOrderId }); }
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
    // Ø§Ø³ØªØ±Ø¬Ø§Ø¹ ØªØ¹ÙˆÙŠØ¶ÙŠ Ù„Ù„Ø·Ù„Ø¨Ø§Øª Ø§Ù„ØªÙŠ Ø³ÙØ¬Ù„ Ø±ÙØ¶Ù‡Ø§ Ù‚Ø¨Ù„ ØªÙˆÙ‚Ù Ø§Ù„Ø¨ÙˆØª Ø£Ùˆ Ù‚Ø¨Ù„ Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø­Ø§Ù„Ø© Ø§Ù„Ø¬Ø¯ÙŠØ¯Ø©.
    // Ø§Ù„Ø¯Ø§Ù„Ø© idempotent Ø¹Ø¨Ø± refundedAtØŒ Ù„Ø°Ù„Ùƒ Ù„Ø§ ÙŠÙ…ÙƒÙ† Ø¥Ø¹Ø§Ø¯Ø© Ø§Ù„Ù…Ø¨Ù„Øº Ù…Ø±ØªÙŠÙ†.
    for (const order of store.orders.filter(item => isRefundableOrder(item))) {
        try { await maybeRefundFailedOrder(order); }
        catch (error) { console.error(`[Refund retry] #${order.id} failed:`, error instanceof Error ? error.message : error); }
    }
}
function servicePlatformLabel(platform) { const labels = { games: "- Ù‚Ø­Ø·Ø§Ù† Ø¨Ù„Ø§Ø³ | Ø´Ø­Ù† Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨ . ğ’ˆğ’‚ğ’ğ’Šğ’ğ’ˆ ğŸ®", cards: "- Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ© ğŸ’³", subscriptions: "- Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„Ø±Ù‚Ù…ÙŠØ© ğŸ¤–", telegram: "- Ø±Ø´Ù‚ ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… . ğ’•ğ’†ğ’ğ’†ğ’ˆğ’“ğ’‚ğ’ âœˆï¸", telegram_stars: "- Ù†Ø¬ÙˆÙ… ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… â­", telegram_premium_3m: "- ØªÙØ¹ÙŠÙ„ Ø§Ù„Ù…Ù…ÙŠØ² 3 Ø£Ø´Ù‡Ø± ğŸ’", telegram_premium_6m: "- ØªÙØ¹ÙŠÙ„ Ø§Ù„Ù…Ù…ÙŠØ² 6 Ø£Ø´Ù‡Ø± ğŸ’", najm: "- Ø®Ø¯Ù…Ø§Øª Ù†Ø¬Ù… . ğ’ğ’‚ğ’‹ğ’ â­", instagram: "- Ø±Ø´Ù‚ Ø§Ù†Ø³ØªØ§ . ğ’Šğ’ğ’”ğ’•ğ’‚ğ’ˆğ’“ğ’‚ğ’ ğŸ“¸", youtube: "- Ø±Ø´Ù‚ ÙŠÙˆØªÙŠÙˆØ¨ . ğ’šğ’ğ’–ğ’•ğ’–ğ’ƒğ’† â–¶ï¸", twitter: "- Ø±Ø´Ù‚ ØªÙˆÙŠØªØ± . ğ’•ğ’˜ğ’Šğ’•ğ’•ğ’†ğ’“ ğŸ¦", facebook: "- Ø±Ø´Ù‚ ÙÙŠØ³Ø¨ÙˆÙƒ . ğ’‡ğ’‚ğ’„ğ’†ğ’ƒğ’ğ’ğ’Œ ğŸ”µ", tiktok: "- Ø±Ø´Ù‚ ØªÙŠÙƒØªÙˆÙƒ . ğ’•ğ’Šğ’Œğ’•ğ’ğ’Œ ğŸµ", threads: "- Ø±Ø´Ù‚ Ø«Ø±ÙŠØ¯Ø² . ğ’•ğ’‰ğ’“ğ’†ğ’‚ğ’…ğ’” ğŸ§µ", whatsapp: "- ÙˆØ§ØªØ³ Ø§Ø¨ . ğ’˜ğ’‰ğ’‚ğ’•ğ’”ğ’‚ğ’‘ğ’‘ ğŸŸ¢", snapchat: "- Ø±Ø´Ù‚ Ø³Ù†Ø§Ø¨ Ø´Ø§Øª . ğ’”ğ’ğ’‚ğ’‘ğ’„ğ’‰ğ’‚ğ’• ğŸ‘»", kick: "- Ø±Ø´Ù‚ Kick . ğ‘²ğ’Šğ’„ğ’Œ ğŸ¥", subscriptions: "- Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Canva ÙˆChatGPT ÙˆGemini ğŸ¤–", other: "- Ø®Ø¯Ù…Ø§Øª Ø£Ø®Ø±Ù‰ . ğ’ğ’•ğ’‰ğ’†ğ’“ ğ’”ğ’†ğ’“ğ’—ğ’Šğ’„ğ’†ğ’” â•" }; return labels[platform] ?? labels.other; }
function escapeHtml(value) { return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function gameOrderMessage(service, user) {
    const membership = gamePackageIsMembership(service);
    const quantity = gamePackageQuantity(service);
    const basePrice = serviceCostInBase(service, quantity);
    const price = formatServicePrice(displayAmount(basePrice, user));
    const symbol = user.currency?.symbol ?? "ï·¼Ø¬";
    return `ğŸš€ï¸™Ø§Ù„ÙØ±Ø¹ : Ù‚Ø­Ø·Ø§Ù† Ø¨Ù„Ø§Ø³ | Ù‚Ø³Ù… Ø´Ø­Ù† Ø§Ù„Ø£Ù„Ø¹Ø§Ø¨â¬‡ï¸\nğŸ®ï¸™Ø§Ù„Ù†ÙˆØ¹ : ${escapeHtml(serviceKindLabel(service))}\nğŸ”˜ï¸™Ø§Ù„Ø®Ø¯Ù…Ø© : ${escapeHtml(gameDisplayName(service))}\n${membership ? "" : `ğŸ“¦ï¸™Ø§Ù„Ø¹Ø¯Ø¯ : ${quantity}\n`}â™»ï¸ï¸™Ø§Ù„Ø­Ø§Ù„Ø© : Ù…ØªÙˆÙØ± Ø­Ø§Ù„ÙŠÙ‹Ø§ âœ…\nğŸ’°ï¸™Ø§Ù„Ø³Ø¹Ø± : ${price}${symbol}\nâ”“â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”Ù€\nâ”«ğŸ“‹ï¸™Ø§Ù„ÙˆÙ‚Øª Ø§Ù„Ù‚ÙŠØ§Ø³ÙŠ Ù„ØªØ¬Ù‡ÙŠØ² Ø§Ù„Ø¹Ù…Ù„ÙŠØ© [ Ù…Ø¨Ø§Ø´Ø± ]\nâ”›â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”Ù€\n${serviceInstructions(service)}\n\nğŸš¹ï¸™ÙŠØ±Ø¬Ù‰ Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© Ù„Ù„Ø®Ø¯Ù…Ø© â¬‡ï¸\n${serviceInputPrompt(service)}`;
}
function cardOrderMessage(service, user) {
    const price = formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user));
    const symbol = user.currency?.symbol ?? "ï·¼Ø¬";
    return `ğŸš€ï¸™Ø§Ù„ÙØ±Ø¹ : Ù‚Ø³Ù… Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©â¬‡ï¸\nğŸ’³ï¸™Ø§Ù„Ù†ÙˆØ¹ : ${escapeHtml(cardDisplayName(service))}\nğŸ”˜ï¸™Ø§Ù„Ø®Ø¯Ù…Ø© : ${escapeHtml(service.name)}\nâ™»ï¸ï¸™Ø§Ù„Ø­Ø§Ù„Ø© : Ù…ØªÙˆÙØ± Ø­Ø§Ù„ÙŠÙ‹Ø§ âœ…\nğŸ’°ï¸™Ø§Ù„Ø³Ø¹Ø± : ${price}${symbol}\nâ”“â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”Ù€\nâ”«ğŸ“‹ï¸™Ø§Ù„ÙˆÙ‚Øª Ø§Ù„Ù‚ÙŠØ§Ø³ÙŠ Ù„ØªØ¬Ù‡ÙŠØ² Ø§Ù„Ø¹Ù…Ù„ÙŠØ© [ Ù…Ø¨Ø§Ø´Ø± ]\nâ”›â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”Ù€\n${serviceInstructions(service)}\n\nØ§Ø¶ØºØ· Â«ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø´Ø±Ø§Ø¡Â» Ù„ÙŠØ·Ù„Ø¨ Ø§Ù„Ø¨ÙˆØª ÙƒÙˆØ¯ Ø§Ù„Ø¨Ø·Ø§Ù‚Ø© Ù…Ù† Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ ÙˆÙŠØ±Ø³Ù„Ù‡ Ù„Ùƒ Ø¹Ù†Ø¯ Ø§Ø³ØªÙ„Ø§Ù…Ù‡. Ù„Ø§ Ø­Ø§Ø¬Ø© Ù„Ø¥Ø±Ø³Ø§Ù„ Ø§Ø³Ù… Ù…Ø³ØªØ®Ø¯Ù… Ø£Ùˆ Ø±Ø§Ø¨Ø·.`;
}
function serviceDetails(service, userId) {
    const user = userId ? getUser(userId) : getUser(OWNER_ID);
    const isGame = service.platform === "games";
    if (isGame) return gameOrderMessage(service, user);
    const isAiActivation = isAiActivationService(service);
    const rawDescription = isAiActivation ? translateServiceDescription(service.description) : String(service.description ?? "");
    const description = isAiActivation ? conciseActivationDescription(rawDescription, 260) : rawDescription.slice(0, 700);
    return `<b>ğŸ“‹ï¸™Ù…Ø¹Ù„ÙˆÙ…Ø§Øª Ø§Ù„Ø®Ø¯Ù…Ø©</b>\n\n<b>ğŸ“ï¸™Ø§Ù„Ù‚Ø³Ù…:</b> ${servicePlatformLabel(service.platform)}\n<b>ğŸ¬ï¸™Ø§Ù„Ù†ÙˆØ¹:</b> ${serviceKindLabel(service)}\n<b>ğŸ›ï¸ï¸™Ø§Ù„Ø®Ø¯Ù…Ø©:</b> ${escapeHtml(service.name)}${description ? `\n\n<b>ğŸ“ï¸™Ø§Ù„ÙˆØµÙ:</b> \u200F${escapeHtml(description)}` : ""}\n\n<b>ğŸ·ï¸™Ø§Ø·Ù„Ø¨ Ø§Ù„Ø®Ø¯Ù…Ø© Ù…Ù† Ø§Ù„Ø²Ø± Ø£Ø¯Ù†Ø§Ù‡.</b>\n<b>ğŸ†” ID:</b> ${service.id}`;
}
function platformServicesTitle(platform) {
    const isPackage = ["games", "cards", "telegram_accounts", "virtual_numbers", "telegram_stars", "telegram_premium_3m", "telegram_premium_6m"].includes(platform);
    const heading = isPackage ? "ğŸ“¦ Ø§Ø³Ù… Ø§Ù„Ø¨Ø§Ù‚Ø©   ğŸ’° Ø§Ù„Ø³Ø¹Ø± Ø§Ù„ÙƒØ§Ù…Ù„" : platform === "subscriptions" ? "ğŸ§© Ø§Ø³Ù… Ø§Ù„Ø®Ø¯Ù…Ø©   ğŸ’° Ø§Ù„Ø³Ø¹Ø± Ø­Ø³Ø¨ Ù†ÙˆØ¹ Ø§Ù„Ø¨Ø§Ù‚Ø©" : "ğŸ¬ Ù†ÙˆØ¹ Ø§Ù„Ø®Ø¯Ù…Ø© | Ø§Ù„Ø§Ø³Ù… â— Ø§Ù„Ø³Ø¹Ø± Ù„ÙƒÙ„ 1000 ğŸ’°";
    return `<b>âœ… Ø§Ù„Ø®Ø¯Ù…Ø§Øª Ø§Ù„Ù…ØªÙˆÙØ±Ø© ÙÙŠ Ù‚Ø³Ù… ${servicePlatformLabel(platform)}</b>

<b>ğŸ‘‡ Ø§Ø®ØªØ± Ø§Ù„Ø¨Ø§Ù‚Ø© Ø§Ù„Ù…Ù†Ø§Ø³Ø¨Ø© Ù„Ùƒ:</b>
<b>${heading}</b>

<b>ğŸ’¡ Ø§Ø¶ØºØ· Ø¹Ù„Ù‰ Ø§Ù„Ø¨Ø§Ù‚Ø© Ù„Ø¹Ø±Ø¶ Ø§Ù„ØªÙØ§ØµÙŠÙ„ ÙˆØ¥Ø±Ø³Ø§Ù„ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø·Ù„Ø¨.</b>
<b>âš ï¸ Ø§Ù„Ø£Ø³Ø¹Ø§Ø± Ø§Ù„Ù…Ø¹Ø±ÙˆØ¶Ø© Ø­Ø³Ø¨ Ø¹Ù…Ù„Ø© Ø­Ø³Ø§Ø¨Ùƒ.</b>`;
}
const platformLogoUrls = { telegram: "https://api.iconify.design/logos:telegram.svg", instagram: "https://api.iconify.design/logos:instagram-icon.svg", youtube: "https://api.iconify.design/logos:youtube-icon.svg", twitter: "https://api.iconify.design/logos:twitter.svg", facebook: "https://api.iconify.design/logos:facebook.svg", tiktok: "https://api.iconify.design/logos:tiktok-icon.svg", threads: "https://api.iconify.design/logos:threads-icon.svg", whatsapp: "https://api.iconify.design/logos:whatsapp-icon.svg", snapchat: "https://api.iconify.design/logos:snapchat.svg", kick: "https://api.iconify.design/mdi:play-circle.svg", subscriptions: "https://api.iconify.design/mdi:robot-outline.svg", other: "https://api.iconify.design/mdi:plus-circle.svg" };
async function sendPlatformLogo(chatId, platform) { const logo = platformLogoUrls[platform]; if (!logo)
    return; await call("sendPhoto", { chat_id: chatId, photo: logo, caption: platformServicesTitle(platform), parse_mode: "HTML" }); }
function serviceDetailsKeyboard(service, userId) {
    const user = userId ? getUser(userId) : getUser(OWNER_ID);
    const aiActivation = isAiActivationService(service);
    const requestCallback = serviceOrderCallbackData(service, { aiActivation, game: isGameService(service), card: isCardService(service), subscription: isSubscriptionService(service), telegramPackage: isTelegramPackageService(service), fixedProduct: serviceBillingMode(service) === "fixed" });
    const description = `${service.name} ${service.description ?? ""} ${service.category ?? ""} ${service.serviceType ?? ""}`;
    const parts = description.split(/\s*[|ØŒØ›;â€¢]+\s*|\s+-\s+/).map(part => part.trim()).filter(Boolean);
    const findSpec = (patterns) => parts.find(part => patterns.some(pattern => pattern.test(part)));
    const speed = findSpec([/Ø³Ø±ÙŠØ¹|Ø³Ø±Ø¹Ù‡|Ø³Ø±Ø¹Ø©|ÙÙˆØ±ÙŠ|Ø®Ø±Ø§ÙÙŠØ©|ØªØµÙ„\s+Ø¥Ù„Ù‰|Ø­ØªÙ‰\s+\d|\bfast\b|\binstant\b/i]);
    const quality = findSpec([/Ø¬ÙˆØ¯|Ø­Ù‚ÙŠÙ‚|Ù…Ù…ØªØ§Ø²|Ù…Ù…ÙŠØ²|Ø¨Ø±ÙŠÙ…ÙŠÙˆÙ…|\bpremium\b|\breal\b/i]);
    const guarantee = findSpec([/Ø¶Ù…Ø§Ù†|ØªØ¹ÙˆÙŠØ¶|Ø¥Ø¹Ø§Ø¯Ø©\s*ØªØ¹Ø¨Ø¦Ø©|Ø§Ø¹Ø§Ø¯Ø©\s*ØªØ¹Ø¨Ø¦Ø©|Ø«Ø§Ø¨Øª|\brefill\b|\bguarantee\b/i]);
    const specificationRows = [];
    if (speed)
        specificationRows.push([{ text: speed, callback_data: "service_header" }, { text: "ğŸš€ Ø§Ù„Ø³Ø±Ø¹Ø©", callback_data: "service_header" }]);
    if (quality)
        specificationRows.push([{ text: quality, callback_data: "service_header" }, { text: "ğŸ† Ø§Ù„Ø¬ÙˆØ¯Ø©", callback_data: "service_header" }]);
    if (guarantee && !/Ø¨Ø¯ÙˆÙ†\s*(Ø¶Ù…Ø§Ù†|ØªØ¹ÙˆÙŠØ¶|Ø¥Ø¹Ø§Ø¯Ø©\s*ØªØ¹Ø¨Ø¦Ø©)|Ù„Ø§\s*Ø¶Ù…Ø§Ù†|no\s*(guarantee|refill)/i.test(guarantee))
        specificationRows.push([{ text: guarantee, callback_data: "service_header" }, { text: "â™»ï¸ Ø§Ù„Ø¶Ù…Ø§Ù†", callback_data: "service_header" }]);
    return { inline_keyboard: [
            [{ text: "ğŸ¬ - Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø®Ø¯Ù…Ø© - â¬‡ï¸", callback_data: "service_header" }],
            [{ text: `${formatServicePrice(displayAmount(servicePriceForDisplayInBase(service), user))}${user.currency?.symbol ?? "ï·¼Ø¬"}`, callback_data: "service_header" }, { text: servicePriceUnitLabel(service), callback_data: "service_header" }],
            ...specificationRows,
            [{ text: String(service.min ?? 1), callback_data: "service_header" }, { text: "ğŸ“Š Ø§Ù„Ø­Ø¯ Ø§Ù„Ø£Ø¯Ù†Ù‰", callback_data: "service_header" }],
            [{ text: String(service.max || "ØºÙŠØ± Ù…Ø­Ø¯Ø¯"), callback_data: "service_header" }, { text: "ğŸ“‰ Ø§Ù„Ø­Ø¯ Ø§Ù„Ø£Ù‚ØµÙ‰", callback_data: "service_header" }],
            [{ text: "ğŸŸ© Ø·Ù„Ø¨ Ø§Ù„Ø®Ø¯Ù…Ø©", callback_data: requestCallback }],
            [{ text: user.favorites.includes(service.id) ? "ğŸ’” Ø¥Ø²Ø§Ù„Ø© Ù…Ù† Ø§Ù„Ù…ÙØ¶Ù„Ø©" : "â­ Ø¥Ø¶Ø§ÙØ© Ù„Ù„Ù…ÙØ¶Ù„Ø©", callback_data: `favorite_toggle_${service.id}` }],
            [{ text: `ğŸ“‹ ID ${service.id}`, callback_data: "service_header" }],
            [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹", callback_data: serviceBackCallback(service) }],
        ] };
}
function isCompletedStatus(value) {
    return ["completed", "complete", "delivered", "Ù…ÙƒØªÙ…Ù„", "success", "successful", "done", "ØªÙ… Ø§Ù„ØªÙ†ÙÙŠØ°", "Ù†Ø§Ø¬Ø­"].includes(String(value ?? "").trim().toLowerCase());
}
function orderStatusText(order, service) {
    const remains = order.remains ?? order.quantity;
    const done = Math.max(0, order.quantity - remains);
    const status = String(order.status).toLowerCase();
    const completed = isCompletedStatus(status);
    const detectedPlatform = classifyProviderService({ platform: service?.platform ?? order?.platform, name: service?.name, category: service?.category, type: service?.serviceType, service: service?.description });
    const platform = detectedPlatform === "other" ? (service?.platform ?? order?.platform ?? "other") : detectedPlatform;
    const platformName = { telegram: "ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", telegram_stars: "Ù†Ø¬ÙˆÙ… ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…", telegram_premium_3m: "ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… Ø¨Ø±ÙŠÙ…ÙŠÙˆÙ… 3 Ø£Ø´Ù‡Ø±", telegram_premium_6m: "ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù… Ø¨Ø±ÙŠÙ…ÙŠÙˆÙ… 6 Ø£Ø´Ù‡Ø±", instagram: "Ø¥Ù†Ø³ØªØ¬Ø±Ø§Ù…", tiktok: "ØªÙŠÙƒØªÙˆÙƒ", facebook: "ÙÙŠØ³Ø¨ÙˆÙƒ", youtube: "ÙŠÙˆØªÙŠÙˆØ¨", twitter: "ØªÙˆÙŠØªØ±", whatsapp: "ÙˆØ§ØªØ³Ø§Ø¨", snapchat: "Ø³Ù†Ø§Ø¨ Ø´Ø§Øª", threads: "Ø«Ø±ÙŠØ¯Ø²", kick: "Kick", games: "Ø´Ø­Ù† Ø£Ù„Ø¹Ø§Ø¨", cards: "Ø§Ù„Ø¨Ø·Ø§Ù‚Ø§Øª Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠØ©", subscriptions: "Ø§Ø´ØªØ±Ø§ÙƒØ§Øª Ø§Ù„ØªØ·Ø¨ÙŠÙ‚Ø§Øª", other: "Ø®Ø¯Ù…Ø§Øª Ø£Ø®Ø±Ù‰" }[platform] ?? platform ?? "ØºÙŠØ± Ù…Ø­Ø¯Ø¯";
    const serviceName = escapeHtml(String(service?.name ?? "ØºÙŠØ± Ù…Ø­Ø¯Ø¯Ø©"));
    const safeLink = escapeHtml(String(order.link ?? "ØºÙŠØ± Ù…Ø­Ø¯Ø¯"));
    const time = (order.completedAt ?? order.createdAt) ? new Date(order.completedAt ?? order.createdAt).toLocaleString("ar-SA", { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }) : "ØºÙŠØ± Ù…Ø­Ø¯Ø¯";
    const user = getUser(order.userId);
    const currencySymbol = user.currency?.symbol ?? "ï·¼Ø¬";
    const orderPrice = `${formatCurrency(displayAmount(order.cost, user), 4)}${currencySymbol}`;
    return completed ? `âœ…ï¸™ØªÙ… Ø§ÙƒØªÙ…Ø§Ù„ Ø·Ù„Ø¨Ùƒ Ø¨Ù†Ø¬Ø§Ø­ ğŸ’™\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\nğŸ“¦ï¸™Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨ : #${order.id}\nğŸ“‚ï¸™Ø§Ù„Ù‚Ø³Ù… : ${escapeHtml(platformName)}\nğŸ›’ï¸™Ø§Ù„Ø®Ø¯Ù…Ø© : ${serviceName}\nğŸ”—ï¸™Ø§Ù„Ø±Ø§Ø¨Ø· : [ ${safeLink} ]\nğŸ”¢ï¸™Ø§Ù„ÙƒÙ…ÙŠØ© : ${order.quantity}\nğŸ’°ï¸™Ø§Ù„Ø³Ø¹Ø± Ø§Ù„ÙƒÙ„ÙŠ : ${orderPrice}\nğŸ“Šï¸™ØªÙ… Ø§Ù„ØªÙ†ÙÙŠØ° : ${done}\nâ³ï¸™Ø§Ù„Ù…ØªØ¨Ù‚ÙŠ : ${remains}\nğŸ“Œï¸™Ø§Ù„Ø­Ø§Ù„Ø© : âœ…ï¸ Ù…ÙƒØªÙ…Ù„\nâ°ï¸™Ø§Ù„ÙˆÙ‚Øª : ğŸ—“ï¸ ${time}\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\nğŸ‰ï¸™ØªÙ… ØªÙ†ÙÙŠØ° Ø·Ù„Ø¨Ùƒ Ø¨Ø§Ù„ÙƒØ§Ù…Ù„ Ø¨Ù†Ø¬Ø§Ø­\nğŸ’™ï¸™Ø´ÙƒØ±Ù‹Ø§ Ù„Ø§Ø³ØªØ®Ø¯Ø§Ù…Ùƒ Ø®Ø¯Ù…Ø§ØªÙ†Ø§` : `âœ…ï¸™ØªÙ… ØªÙ†ÙÙŠØ° Ø§Ù„Ø·Ù„Ø¨ Ø¨Ù†Ø¬Ø§Ø­!\n\nâ™»ï¸ï¸™Ø§Ù„Ø®Ø¯Ù…Ø©: ${serviceName}\nğŸ“¦ï¸™Ø§Ù„ÙƒÙ…ÙŠØ©: ${order.quantity}\nğŸ’°ï¸™Ø§Ù„Ø³Ø¹Ø± Ø§Ù„ÙƒÙ„ÙŠ: ${orderPrice}\nğŸ§¾ï¸™Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨: ${order.id}\nğŸ”—ï¸™Ø§Ù„Ø±Ø§Ø¨Ø·: ${safeLink}\n\nğŸ·ï¸™Ø§Ù„Ø¹Ø¯Ø¯ Ø§Ù„Ù…Ø·Ù„ÙˆØ¨: ${order.quantity}\nğŸ“Šï¸™Ø§Ù„Ø¹Ø¯Ø¯ Ø§Ù„Ù…ÙƒØªÙ…Ù„: ${done}\nğŸ…¿ï¸ï¸™Ø§Ù„Ø¹Ø¯Ø¯ Ø§Ù„Ù…ØªØ¨Ù‚ÙŠ: ${remains}\nğŸ”˜ï¸™Ø§Ù„Ø­Ø§Ù„Ø©: ${escapeHtml(String(order.status))}â³`;
}
async function notifyCompletedOrderOnce(order, service) {
    if (order.completedNotifiedAt) {
        await notifyOrderChannelStatusOnce(order, service);
        return;
    }
    order.completedAt ??= new Date().toISOString();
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
    const result = await sendNotice(order.userId, `ğŸï¸™Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ù…Ù†ØªØ¬ Ù…Ù† Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯\n\nğŸ“¦ï¸™Ø§Ù„Ø®Ø¯Ù…Ø©: ${escapeHtml(service.name)}\nğŸ§¾ï¸™Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨: #${order.id}\nğŸ”ï¸™Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„ØªØ³Ù„ÙŠÙ…:\n<code>${escapeHtml(content)}</code>\n\nâš ï¸ Ø§Ø­ØªÙØ¸ Ø¨Ù‡Ø°Ù‡ Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª ÙˆÙ„Ø§ ØªØ´Ø§Ø±ÙƒÙ‡Ø§ Ù…Ø¹ Ø£ÙŠ Ø´Ø®Øµ.`);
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
    let message = String(error instanceof Error ? error.message : "ØªØ¹Ø°Ø± Ø§Ù„Ø§ØªØµØ§Ù„ Ø¨Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯");
    for (const secret of [provider.apiKey, provider.username]) if (secret) message = message.split(String(secret)).join("[Ù…Ø®ÙÙŠ]");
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
        await notifyAdmins(`âš ï¸ Ø±ØµÙŠØ¯ Ù…Ø²ÙˆÙ‘Ø¯ Ù…Ù†Ø®ÙØ¶\n\nğŸ”— ${provider.name} (#${provider.id})\nğŸ’° Ø§Ù„Ø±ØµÙŠØ¯ Ø§Ù„Ø­Ø§Ù„ÙŠ: ${formatNumber(balance, 4)} ${currency || provider.currency || ""}\nğŸ”” Ø­Ø¯ Ø§Ù„ØªÙ†Ø¨ÙŠÙ‡: ${formatNumber(threshold, 4)} ${currency || provider.currency || ""}`);
    }
    else if (!isLow && provider.lowBalanceAlertActive === true) {
        provider.lowBalanceAlertActive = false;
        save();
        await notifyAdmins(`âœ… Ø§Ø±ØªÙØ¹ Ø±ØµÙŠØ¯ Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ ÙÙˆÙ‚ Ø­Ø¯ Ø§Ù„ØªÙ†Ø¨ÙŠÙ‡\n\nğŸ”— ${provider.name} (#${provider.id})\nğŸ’° Ø§Ù„Ø±ØµÙŠØ¯ Ø§Ù„Ø­Ø§Ù„ÙŠ: ${formatNumber(balance, 4)} ${currency || provider.currency || ""}`);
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
            void notifyAdmins(`ğŸ›‘ ØªÙ… Ø¥ÙŠÙ‚Ø§Ù Ø®Ø¯Ù…Ø© Ù„Ø­Ù…Ø§ÙŠØ© Ø§Ù„Ø±Ø¨Ø­\n\nğŸ› ${service.name} (#${service.id})\nğŸ”— Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯: ${provider?.name ?? service.providerId}\nğŸ’¸ Ø³Ø¹Ø± Ø§Ù„Ø¨ÙŠØ¹ Ø£Ù‚Ù„ Ù…Ù† ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯. Ø±Ø§Ø¬Ø¹ Ø§Ù„Ø³Ø¹Ø± Ù‚Ø¨Ù„ Ø¥Ø¹Ø§Ø¯Ø© ØªÙØ¹ÙŠÙ„ Ø§Ù„Ø®Ø¯Ù…Ø©.`);
        }
        return true;
    }
    const recovered = service.lossProtectionBlocked === true;
    if (recovered && service.manualDisabled !== true) service.active = true;
    service.lossProtectionBlocked = false;
    service.lossProtectionAlerted = false;
    if (recovered && service.active) void notifyAdmins(`âœ… Ø£ÙØ¹ÙŠØ¯ ØªÙØ¹ÙŠÙ„ Ø®Ø¯Ù…Ø© Ø¨Ø¹Ø¯ Ù…Ø¹Ø§Ù„Ø¬Ø© Ø§Ù„Ù‡Ø§Ù…Ø´\n\nğŸ› ${service.name} (#${service.id})\nğŸ’° Ø§Ù„Ø³Ø¹Ø± Ø£ØµØ¨Ø­ ÙŠØºØ·ÙŠ ØªÙƒÙ„ÙØ© Ø§Ù„Ù…Ø²ÙˆÙ‘Ø¯ Ø£Ùˆ ÙŠÙˆØ¬Ø¯ Ø¨Ø¯ÙŠÙ„ Ù…Ø·Ø§Ø¨Ù‚ Ù…Ø±Ø¨Ø­.`);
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
        const price = `${formatServicePrice(displayAmount(tool.price, user))}${user.currency?.symbol ?? "ï·¼Ø¬"}`;
        return [{ text: `ğŸ› ï¸ ${name}  |  ğŸ’° ${price}`, callback_data: `tool_info_${tool.id}` }];
    });
    return { inline_keyboard: [...localRows, ...(localRows.length ? [] : [[{ text: "âš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø£Ø¯ÙˆØ§Øª Ù…Ø¶Ø§ÙØ© Ø­Ø§Ù„ÙŠÙ‹Ø§", callback_data: "service_header" }]]), [{ text: "ğŸ”™ Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø§Ù„Ø±Ø¦ÙŠØ³ÙŠØ©", callback_data: "user_main_menu" }]] };
}
function programmingCategoryKeyboard(category, user) {
    if (category === "manual") {
        const tools = store.tools.filter(tool => tool.active !== false);
        const rows = tools.map(tool => [{ text: `ğŸ› ï¸ ${String(tool.name).slice(0, 38)} | ğŸ’° ${formatServicePrice(displayAmount(tool.price, user))}${user.currency?.symbol ?? "$"}`, callback_data: `tool_info_${tool.id}` }]);
        return { inline_keyboard: [...rows, ...(rows.length ? [] : [[{ text: "âš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø£Ø¯ÙˆØ§Øª ÙŠØ¯ÙˆÙŠØ© Ù…Ø¶Ø§ÙØ© Ø­Ø§Ù„ÙŠÙ‹Ø§", callback_data: "service_header" }]]), [{ text: "ğŸ”™ Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ø¨Ø±Ù…Ø¬Ø©", callback_data: "programming_tools" }]] };
    }
    const remoteTools = store.services.filter(service => service.active && !isAiActivationService(service) && isDhruProvider(service.providerId ? store.providers.find(item => item.id === service.providerId) : undefined) && (service.programmingCategory ?? classifyProgrammingCategory(service)) === category);
    const rows = remoteTools.map(service => [{ text: `âš™ï¸ ${compactServiceName(service.name).slice(0, 34)} | ğŸ’° ${formatServicePrice(displayAmount(service.price, user))}${user.currency?.symbol ?? "$"}`, callback_data: `user_service_${service.id}` }]);
    return { inline_keyboard: [...rows, ...(rows.length ? [] : [[{ text: "âš ï¸ Ù„Ø§ ØªÙˆØ¬Ø¯ Ø®Ø¯Ù…Ø§Øª Ù…ÙØ¹Ù‘Ù„Ø© ÙÙŠ Ù‡Ø°Ø§ Ø§Ù„Ù‚Ø³Ù… Ø­Ø§Ù„ÙŠÙ‹Ø§", callback_data: "service_header" }]]), [{ text: "ğŸ”™ Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ø¨Ø±Ù…Ø¬Ø©", callback_data: "programming_tools" }]] };
}
function programmingActivationsKeyboard(user) { return programmingToolsKeyboard(user); }
function programmingActivationsText() { return programmingToolsText(); }
function programmingToolsText() {
    return `ğŸ› ï¸ Ù‚Ø³Ù… Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ø¨Ø±Ù…Ø¬Ø©

Ø§Ø®ØªØ± Ø§Ù„Ø£Ø¯Ø§Ø© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© Ù…Ø¨Ø§Ø´Ø±Ø© Ù…Ù† Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø¨Ø§Ù„Ø£Ø³ÙÙ„ ğŸ‘‡

ğŸ“Œ Ø¬Ù…ÙŠØ¹ Ø§Ù„Ø£Ø¯ÙˆØ§Øª Ø§Ù„Ù…Ø¹Ø±ÙˆØ¶Ø© Ù…Ø¶Ø§ÙØ© ÙŠØ¯ÙˆÙŠÙ‹Ø§ Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©.`;
}
function toolDetailsText(tool, user) {
    const price = `${formatServicePrice(displayAmount(tool.price, user))}${user.currency?.symbol ?? "ï·¼Ø¬"}`;
    const delivery = tool.fileId
        ? "ğŸ“¦ Ø³ÙŠØªÙ… Ø¥Ø±Ø³Ø§Ù„ Ù…Ù„Ù Ø§Ù„Ø£Ø¯Ø§Ø© Ù…Ø¨Ø§Ø´Ø±Ø© Ø¨Ø¹Ø¯ ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø´Ø±Ø§Ø¡."
        : `ğŸ› ï¸ Ø¨Ø¹Ø¯ ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø´Ø±Ø§Ø¡ØŒ Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨ Ø¥Ù„Ù‰ ÙØ±ÙŠÙ‚ Ø§Ù„Ø¯Ø¹Ù… Ù„ØªÙØ¹ÙŠÙ„ Ø§Ù„Ø£Ø¯Ø§Ø©.\nğŸ’¬ Ø§Ù„Ø¯Ø¹Ù…: @${escapeHtml(supportUsername)}`;
    return `ğŸ› ï¸ ØªÙØ§ØµÙŠÙ„ Ø£Ø¯Ø§Ø© Ø§Ù„Ø¨Ø±Ù…Ø¬Ø©
â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”
ğŸ“Œ Ø§Ø³Ù… Ø§Ù„Ø£Ø¯Ø§Ø©: ${escapeHtml(tool.name)}
ğŸ’° Ø§Ù„Ø³Ø¹Ø±: ${price}

ğŸ“ ÙˆØµÙ Ø§Ù„Ø£Ø¯Ø§Ø©:
${escapeHtml(tool.description || "Ø£Ø¯Ø§Ø© Ø¨Ø±Ù…Ø¬ÙŠØ© Ù…ÙÙŠØ¯Ø©")}

${delivery}

âš ï¸ Ø±Ø§Ø¬Ø¹ Ø§Ù„Ø§Ø³Ù… ÙˆØ§Ù„Ø³Ø¹Ø± ÙˆØ§Ù„ÙˆØµÙ Ù‚Ø¨Ù„ Ø§Ù„ØªØ£ÙƒÙŠØ¯.
Ù‡Ù„ ØªØ±ÙŠØ¯ Ù…ØªØ§Ø¨Ø¹Ø© Ø§Ù„Ø´Ø±Ø§Ø¡ØŸ`;
}
function toolPurchaseKeyboard(toolId) {
    return { inline_keyboard: [[{ text: "âœ… ØªØ£ÙƒÙŠØ¯ Ø´Ø±Ø§Ø¡ Ø§Ù„Ø£Ø¯Ø§Ø©", callback_data: `tool_confirm_${toolId}` }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ù„Ø£Ø¯ÙˆØ§Øª", callback_data: "programming_tools" }]] };
}
function freeToolsAdminKeyboard(){const xs=store.freeTools;return {inline_keyboard:[[{text:'â• Ø¥Ø¶Ø§ÙØ© Ø£Ø¯Ø§Ø© Ù…Ø¬Ø§Ù†ÙŠØ©',callback_data:'free_tool_admin_add'}],...xs.map(x=>[{text:`ğŸ†“ ${String(x.name).slice(0,38)} #${x.id}`,callback_data:`free_tool_admin_info_${x.id}`},{text:'ğŸ—‘ Ø­Ø°Ù',callback_data:`free_tool_admin_delete_${x.id}`}]),[{text:'ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…',callback_data:'admin_panel'}]]};}
function toolsAdminKeyboard() {
    const rows = store.tools.map(tool => [{ text: `ğŸ› ï¸ ${String(tool.name).slice(0, 38)} #${tool.id}`, callback_data: `tool_admin_info_${tool.id}` }, { text: "ğŸ—‘ Ø­Ø°Ù", callback_data: `tool_admin_delete_${tool.id}` }]);
    return { inline_keyboard: [[{ text: "â• Ø¥Ø¶Ø§ÙØ© Ø£Ø¯Ø§Ø© Ø¬Ø¯ÙŠØ¯Ø©", callback_data: "tool_admin_add" }], ...rows, [{ text: "ğŸ”™ Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ…", callback_data: "admin_panel" }]] };
}
async function sendAdminMenu(chatId) {
    const previousMessageId = lastAdminMenuMessage.get(chatId);
    if (previousMessageId)
        await call("deleteMessage", { chat_id: chatId, message_id: previousMessageId });
    const result = await send(chatId, `ğŸ›  Ù„ÙˆØ­Ø© Ø§Ù„ØªØ­ÙƒÙ… Ø§Ù„Ù…Ø®ÙÙŠØ©\n\nÙ…ÙƒØ§ÙØ£Ø© Ø§Ù„Ø¯Ø¹ÙˆØ© Ø§Ù„Ø­Ø§Ù„ÙŠØ©: $${formatNumber(store.rewardUsd, 2)}\nØ¹Ø¯Ø¯ Ø§Ù„Ø®Ø¯Ù…Ø§Øª: ${store.services.length}`, adminKeyboard);
    if (result.ok && result.result?.message_id)
        lastAdminMenuMessage.set(chatId, Number(result.result.message_id));
    return result;
}
async function removeBottomKeyboard(chatId) {
    const result = await call("sendMessage", { chat_id: chatId, text: "âœ…", reply_markup: { remove_keyboard: true } });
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
        logBalance(inviterId, rewardBase, "credit", "Ù…ÙƒØ§ÙØ£Ø© Ø¥Ø­Ø§Ù„Ø© ØªÙ„Ù‚Ø§Ø¦ÙŠØ©", OWNER_ID);
        save();
        await sendNotice(inviterId, `ğŸ‰ ØªÙ…Øª Ø¯Ø¹ÙˆØ© Ù…Ø³ØªØ®Ø¯Ù… Ø¬Ø¯ÙŠØ¯! ØªÙ…Øª Ø¥Ø¶Ø§ÙØ© ${referralRewardText(inviter)} Ø¥Ù„Ù‰ Ø±ØµÙŠØ¯Ùƒ (Ø§Ù„Ù‚ÙŠÙ…Ø© Ø§Ù„Ø£Ø³Ø§Ø³ÙŠØ© $${formatNumber(store.rewardUsd, 2)}).`);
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
            await send(chatId, "ğŸ¦ï¸™Ø§Ø®ØªØ± Ø§Ù„Ø¹Ù…Ù„Ø© Ø§Ù„ØªÙŠ ØªØ±ÙŠØ¯ Ø§Ù„Ø´Ø­Ù† Ø¨Ù‡Ø§ Ø£ÙˆÙ„Ù‹Ø§:", kuraimiCurrencyKeyboard());
        }
        else if (["onecash", "jawali", "jeeb", "cash", "north_transfer"].includes(method)) {
            rechargeSessions.set(userId, { step: "currency", method });
            await send(chatId, `ğŸ’³ï¸™Ø§Ø®ØªØ± Ø§Ù„Ø¹Ù…Ù„Ø© Ø§Ù„ØªÙŠ ØªØ±ÙŠØ¯ Ø§Ù„Ø´Ø­Ù† Ø¨Ù‡Ø§ Ø¹Ø¨Ø± ${paymentMethodLabel(method)}:`, paymentCurrencyKeyboard(method));
        }
        else if (["iraq_zain_cash", "iraq_mastercard"].includes(method)) {
            rechargeSessions.set(userId, { step: "currency", method });
            await send(chatId, `ğŸ‡®ğŸ‡¶ï¸™Ø§Ø®ØªØ± Ø§Ù„Ø¹Ù…Ù„Ø© Ù„Ù„Ø´Ø­Ù† Ø¹Ø¨Ø± ${method === "iraq_zain_cash" ? "Ø²ÙŠÙ† ÙƒØ§Ø´" : "Ù…Ø§Ø³ØªØ± ÙƒØ§Ø±Ø¯"}:`, iraqPaymentCurrencyKeyboard(method));
        }
        else if (method === "south_transfer") {
            rechargeSessions.set(userId, { step: "amount", method, currency: normalizeCurrency({ code: "SAR" }) });
            await send(chatId, "ğŸ’° Ø£Ø±Ø³Ù„ Ù…Ø¨Ù„Øº Ø§Ù„Ø´Ø­Ù† Ø¨Ø§Ù„Ø±ÙŠØ§Ù„ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠ ÙÙ‚Ø· ğŸ‡¸ğŸ‡¦.", rechargeCancelKeyboard());
        }
        else if (["binance", "bep20", "trc20", "bcash_syria"].includes(method)) {
            rechargeSessions.set(userId, { step: "amount", method, currency: normalizeCurrency({ code: "USD" }) });
            await send(chatId, `ğŸ’° Ø£Ø±Ø³Ù„ Ù…Ø¨Ù„Øº Ø§Ù„Ø´Ø­Ù† Ø¨Ø§Ù„Ø¯ÙˆÙ„Ø§Ø±/USDT Ø¹Ø¨Ø± ${paymentMethodLabel(method)}.`, rechargeCancelKeyboard());
        }
        return;
    }
    if (startRoute === "ORDER") {
        await send(chatId, "Ù‚Ù… Ø¨Ø²ÙŠØ§Ø¯Ø© Ù…ØªØ§Ø¨Ø¹ÙŠÙ† Ø­Ø³Ø§Ø¨Ø§ØªÙƒ Ù…Ù† Ù‡Ù†Ø§ ğŸ™‹ğŸ»â€â™‚\n\nğŸ¤–ï¸™Ø¥Ø®ØªØ± Ù…Ø§ÙŠÙ†Ø§Ø³Ø¨Ùƒ Ù…Ù† Ø§Ù„Ø£Ø³ÙÙ„ ØŒ ÙƒÙ„ Ù‚Ø³Ù… ÙŠØ­ØªÙˆÙŠ Ø¹Ù„Ù‰ Ø¹Ø¯Ø© Ø®Ø¯Ù…Ø§Øª ( Ù…ØªØ§Ø¨Ø¹ÙŠÙ† ğŸ‘¥ - Ù…Ø´Ø§Ù‡Ø¯Ø§Øª ğŸ‘ - Ù„Ø§ÙŠÙƒØ§Øª ğŸ‘ ) ÙˆØ®Ø¯Ù…Ø§Øª Ø£Ø®Ø±Ù‰ ğŸ”¥.", servicesKeyboard());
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
function phoneVerificationMessage(number) { return `ğŸ” ØªØ­Ù‚Ù‚ Ø³Ø±ÙŠØ¹\n\nØ§ÙƒØªØ¨ Ø§Ù„Ø±Ù‚Ù… Ø§Ù„ØªØ§Ù„ÙŠ ÙƒÙ…Ø§ Ù‡Ùˆ Ù„Ø¥ÙƒÙ…Ø§Ù„ Ø§Ù„Ø¯Ø®ÙˆÙ„:\n\nğŸ‘‰ ${number}\n\nØ§ÙƒØªØ¨ Ø§Ù„Ø±Ù‚Ù… ÙÙ‚Ø· ÙÙŠ Ø±Ø³Ø§Ù„Ø©.`; }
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
function subscriptionMessage() { return `${store.mandatorySubscriptionTitle}\n\n${store.mandatorySubscriptionText}\n\n${requiredChannels.map(channel => `â€¢ ğŸ“¢ <a href="https://t.me/${channel.slice(1)}">${channel}</a>`).join("\n")}\n\nâœ…ï¸™Ø¨Ø¹Ø¯ Ø§Ù„Ø§Ø´ØªØ±Ø§ÙƒØŒ Ø§Ø¶ØºØ· Ø¹Ù„Ù‰ Ø²Ø± Ø§Ù„ØªØ­Ù‚Ù‚.`; }
function accountCode(id) { return `BOT-${id.toString(36).toUpperCase().padStart(7, "0")}`; }
function accountIdFromCode(value) { const normalized = value.trim().toUpperCase(); if (!/^BOT-[0-9A-Z]+$/.test(normalized))
    return null; const id = Number.parseInt(normalized.slice(4), 36); return Number.isSafeInteger(id) && id > 0 ? id : null; }
function welcomeMessage(id) { const user = getUser(id); const currency = normalizeCurrency(user.currency); const displayName = escapeHtml(String(user.displayName || (user.username ? `@${user.username}` : "Ù…Ø³ØªØ®Ø¯Ù… ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…"))); return `ğŸ’™ Ø£Ù‡Ù„Ù‹Ø§ ${displayName}\n\nğŸ‘¤ Ø±Ù‚Ù… Ø§Ù„Ø­Ø³Ø§Ø¨: <code>${accountCode(id)}</code>\nğŸ†” Ø±Ù‚Ù… ØªÙŠÙ„ÙŠØ¬Ø±Ø§Ù…: <code>${id}</code>\nğŸ’° Ø§Ù„Ø±ØµÙŠØ¯: ${formatCurrency(displayAmount(user.balance, user), 4)} ${currency.symbol}\nğŸ’¸ Ø¥Ø¬Ù…Ø§Ù„ÙŠ Ø§Ù„Ù…ØµØ±ÙˆÙ: ${formatCurrency(displayAmount(user.spending, user), 4)} ${currency.symbol}\nğŸ’± Ø§Ù„Ø¹Ù…Ù„Ø©: ${currency.label}\n\nØ§Ø®ØªØ± Ù…Ù† Ø§Ù„Ù‚Ø§Ø¦Ù…Ø© Ø£Ø¯Ù†Ø§Ù‡.`; }
function referralRewardBase() { return store.rewardUsd * SOUTH_YER_PER_USD; }
function referralRewardText(user) { const currency = user.currency ?? { label: "ÙŠÙ…Ù†ÙŠ / Ø¬Ù†ÙˆØ¨ ğŸ‡¾ğŸ‡ª", symbol: "ï·¼Ø¬" }; return `${formatCurrency(displayAmount(referralRewardBase(), user), 4)}${currency.symbol}`; }
function referralLeaderboardText() {
    const top = Object.entries(store.users)
        .map(([userId, user]) => ({ userId, referrals: Number(user.referrals) || 0 }))
        .filter(entry => entry.referrals > 0)
        .sort((a, b) => b.referrals - a.referrals || Number(b.userId) - Number(a.userId))
        .slice(0, 5);
    if (!top.length) return "Ù„Ø§ ÙŠÙˆØ¬Ø¯ Ù…Ø´Ø§Ø±ÙƒÙˆÙ† Ø­ØªÙ‰ Ø§Ù„Ø¢Ù†.";
    const badges = ["ğŸ¥‡", "ğŸ¥ˆ", "ğŸ¥‰", "ğŸ…", "ğŸ…"];
    return top.map((entry, index) => `${badges[index]}: (${entry.referrals}) -> ${entry.userId}`).join("\n");
}
function referralMessage(id) { const user = getUser(id); const currency = normalizeCurrency(user.currency); const link = `https://t.me/${botUsername}?start=PLUS-${id}`; return `ğŸ”— <b>Ø±Ø§Ø¨Ø· Ø§Ù„Ø¯Ø¹ÙˆØ© Ø§Ù„Ø®Ø§Øµ Ø¨Ùƒ</b>\n\n<code>${link}</code>\n\nØ´Ø§Ø±Ùƒ Ø§Ù„Ø±Ø§Ø¨Ø· Ù…Ø¹ Ø£ØµØ¯Ù‚Ø§Ø¦Ùƒ. Ø¹Ø¯Ø¯ Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…ÙŠÙ† Ø§Ù„Ø°ÙŠÙ† Ø¯Ø¹ÙˆØªÙ‡Ù…: ${user.referrals}\nØ£Ø±Ø¨Ø§Ø­ Ø§Ù„Ø¯Ø¹ÙˆØ§Øª: ${formatCurrency(displayAmount(user.earnings, user), 4)} ${currency.symbol}\nÙ…ÙƒØ§ÙØ£Ø© ÙƒÙ„ Ø¯Ø¹ÙˆØ©: $${formatNumber(store.rewardUsd, 2)}`; }
const providerFieldLabels = {
    player_id: "Ø£ÙŠØ¯ÙŠ Ø§Ù„Ù„Ø§Ø¹Ø¨ ÙÙŠ Ø§Ù„Ù„Ø¹Ø¨Ø©",
    zone_id: "Ø§Ù„Ø²ÙˆÙ† ID",
    email: "Ø§Ù„Ø¨Ø±ÙŠØ¯ Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠ",
    server_name: "Ø§Ø³Ù… Ø§Ù„Ø³ÙŠØ±ÙØ±",
    mobile: "Ø±Ù‚Ù… Ø§Ù„Ù‡Ø§ØªÙ",
    uid: "Ù…Ø¹Ø±Ù Ø§Ù„Ù„Ø§Ø¹Ø¨",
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
    const lines = value.split(/\r?\n|[,ØŒ]/).map(line => line.trim()).filter(Boolean);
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
    if (/imei|Ø§ÙŠÙ…ÙŠ|Ø¥ÙŠÙ…ÙŠ|Ø³ÙŠØ±ÙØ±\s*Ø§ÙŠÙ…ÙŠ/.test(text))
        return "imei";
    if (service.platform === "games" || /game|Ù„Ø¹Ø¨Ø©|Ø§Ù„Ø¹Ø§Ø¨|Ø£Ù„Ø¹Ø§Ø¨|Ø´Ø­Ù†/.test(text))
        return "game_id";
    if (/email|e-mail|Ø§ÙŠÙ…ÙŠÙ„|Ø¥ÙŠÙ…ÙŠÙ„|Ø¨Ø±ÙŠØ¯ Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠ|Ø¨Ø±ÙŠØ¯ Ø§Ù„ÙƒØªØ±ÙˆÙ†ÙŠ/.test(text))
        return "email";
    if (/subscription|Ø§Ø´ØªØ±Ø§Ùƒ|Ø¨Ø±Ù†Ø§Ù…Ø¬|netflix|Ø´Ø§Ù‡Ø¯|chatgpt|gemini|canva/.test(text))
        return "account";
    return "link";
}
function serviceInputPrompt(service) {
    const kind = serviceInputKind(service);
    const fields = requiredProviderFields(service);
    if (kind === "game_id") {
        if (fields.length > 1) return `ğŸš¹ï¸™ÙŠØ±Ø¬Ù‰ Ø¥Ø±Ø³Ø§Ù„ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ù„Ø¹Ø¨Ø© Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© Ø¨Ø§Ù„ØµÙŠØºØ© Ø§Ù„ØªØ§Ù„ÙŠØ©:\n\n${fields.map(field => `${providerFieldLabels[field] ?? field}: ...`).join("\n")}\n\nÙŠÙ…ÙƒÙ† Ø¥Ø±Ø³Ø§Ù„ ÙƒÙ„ Ø­Ù‚Ù„ ÙÙŠ Ø³Ø·Ø± Ù…Ø³ØªÙ‚Ù„ Ø£Ùˆ Ø¨ØµÙŠØºØ© field=value.`;
        return `ğŸš¹ï¸™ÙŠØ±Ø¬Ù‰ Ø¥Ø±Ø³Ø§Ù„ ${providerFieldLabels[fields[0] ?? "player_id"] ?? "Ø£ÙŠØ¯ÙŠ Ø§Ù„Ù„Ø§Ø¹Ø¨ ÙÙŠ Ø§Ù„Ù„Ø¹Ø¨Ø©"} â¬‡ï¸`;
    }
    if (kind === "email") return "ğŸ“§ï¸™Ø£Ø±Ø³Ù„ Ø§Ù„Ø¨Ø±ÙŠØ¯ Ø§Ù„Ø¥Ù„ÙƒØªØ±ÙˆÙ†ÙŠ Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ Ù„Ù„Ø§Ø´ØªØ±Ø§Ùƒ.";
    if (kind === "imei") return "ğŸ“±ï¸™Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… IMEI Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ Ù„Ù„Ø®Ø¯Ù…Ø© (15 Ø±Ù‚Ù…Ù‹Ø§ Ø¹Ø§Ø¯Ø©Ù‹).";
    if (kind === "list") return "ğŸ“‹ï¸™Ø£Ø±Ø³Ù„ Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª Ø¯ÙØ¹Ø© ÙˆØ§Ø­Ø¯Ø©ØŒ ÙƒÙ„ Ø¹Ù†ØµØ± ÙÙŠ Ø³Ø·Ø± Ù…Ø³ØªÙ‚Ù„ (Ø±Ø§Ø¨Ø· Ø£Ùˆ Ø¥ÙŠÙ…ÙŠÙ„ Ø£Ùˆ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø®Ø¯Ù…Ø©). Ø³ÙŠØªÙ… Ø§Ø­ØªØ³Ø§Ø¨ Ø§Ù„Ø³Ø¹Ø± Ù„ÙƒÙ„ Ø¹Ù†ØµØ±.";
    if (kind === "account") return "ğŸ“©ï¸™Ø£Ø±Ø³Ù„ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø­Ø³Ø§Ø¨ Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø© ÙƒÙ…Ø§ ÙŠÙˆØ¶Ø­ Ø§Ø³Ù… Ø§Ù„Ø®Ø¯Ù…Ø© (Ø¥ÙŠÙ…ÙŠÙ„ Ø£Ùˆ Ø§Ø³Ù… Ù…Ø³ØªØ®Ø¯Ù…).";
    return "ğŸ”—ï¸™Ø£Ø±Ø³Ù„ Ø±Ø§Ø¨Ø· Ø§Ù„Ø·Ù„Ø¨ Ø£Ùˆ Ø§Ø³Ù… Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù… Ø§Ù„ØµØ­ÙŠØ­.";
}
function listServiceInputs(value) { return String(value ?? "").split(/\r?\n|[,ØŒ]/).map(item => item.trim()).filter(Boolean); }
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
function paymentCurrencyKeyboard(method = "kuraimi") { const prefix = method; return { inline_keyboard: [[{ text: "ğŸ‡ºğŸ‡¸ Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ", callback_data: `${prefix}_currency_USD` }], [{ text: "ğŸ‡¸ğŸ‡¦ Ø§Ù„Ø±ÙŠØ§Ù„ Ø§Ù„Ø³Ø¹ÙˆØ¯ÙŠ", callback_data: `${prefix}_currency_SAR` }], [{ text: "ğŸ‡¾ğŸ‡ª Ø§Ù„Ø±ÙŠØ§Ù„ Ø§Ù„ÙŠÙ…Ù†ÙŠ Ø§Ù„Ø´Ù…Ø§Ù„", callback_data: `${prefix}_currency_YER_NORTH` }], [{ text: "ğŸ‡¾ğŸ‡ª Ø§Ù„Ø±ÙŠØ§Ù„ Ø§Ù„ÙŠÙ…Ù†ÙŠ Ø§Ù„Ø¬Ù†ÙˆØ¨", callback_data: `${prefix}_currency_YER_SOUTH` }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] }; }
function iraqPaymentCurrencyKeyboard(method) { return { inline_keyboard: [[{ text: "ğŸ‡ºğŸ‡¸ Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ (USD)", callback_data: `${method}_currency_USD` }], [{ text: "ğŸ‡®ğŸ‡¶ Ø§Ù„Ø¯ÙŠÙ†Ø§Ø± Ø§Ù„Ø¹Ø±Ø§Ù‚ÙŠ (IQD)", callback_data: `${method}_currency_IQD` }], [{ text: "ğŸ”™ Ø§Ø®ØªÙŠØ§Ø± Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹", callback_data: "pay_iraq" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] }; }
function kuraimiCurrencyKeyboard() { return paymentCurrencyKeyboard("kuraimi"); }
function paymentAmountKeyboard(method = "kuraimi") { return { inline_keyboard: [[{ text: "ğŸ”™ Ø§Ø®ØªÙŠØ§Ø± Ø§Ù„Ø¹Ù…Ù„Ø©", callback_data: `pay_${method}` }], [{ text: "ğŸ”™ Ø¥Ù„ØºØ§Ø¡", callback_data: "top_up" }]] }; }
function kuraimiAmountKeyboard() { return paymentAmountKeyboard("kuraimi"); }
function iraqPaymentOptionsKeyboard() { return { inline_keyboard: [[{ text: "ğŸ“± Ø²ÙŠÙ† ÙƒØ§Ø´", callback_data: "pay_iraq_zain_cash" }], [{ text: "ğŸ’³ Ù…Ø§Ø³ØªØ± ÙƒØ§Ø±Ø¯ (MASTER CARD)", callback_data: "pay_iraq_mastercard" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] }; }
function iraqPaymentConfirmKeyboard() { return { inline_keyboard: [[{ text: "âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø¥Ø±Ø³Ø§Ù„ Ø¥Ø«Ø¨Ø§Øª)", callback_data: "iraq_paid" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] }; }
function kuraimiPaymentMessage(amount, selectedCurrency) {
    const currency = normalizeCurrency(selectedCurrency);
    const account = kuraimiAccounts[currency.code] ?? kuraimiAccounts.YER_SOUTH;
    return `ğŸ’¸ï¸™ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø¯ÙØ¹ Ø¹Ø¨Ø± Ø¨Ù†Ùƒ Ø§Ù„ÙƒØ±ÙŠÙ…ÙŠ

ğŸ’± Ø§Ù„Ø¹Ù…Ù„Ø© Ø§Ù„Ù…Ø®ØªØ§Ø±Ø©: ${currency.label}
ğŸ’° Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ ØªØ­ÙˆÙŠÙ„Ù‡: ${formatNumber(amount, 4)} ${currency.code === "USD" ? "USD" : currency.symbol}
ğŸ“Œ Ø§Ù„Ø­Ø³Ø§Ø¨ Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ Ù„Ù‡Ø°Ù‡ Ø§Ù„Ø¹Ù…Ù„Ø©: <code>${account}</code>

ğŸ“¦ ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø¯ÙØ¹: Ø¨Ù†Ùƒ Ø§Ù„ÙƒØ±ÙŠÙ…ÙŠ
ğŸ‘¤ Ø§Ø³Ù… Ø§Ù„Ù…Ø³ØªÙÙŠØ¯: Ø¹Ù…Ø± Ø¹Ù„ÙŠ Ø¹Ø¨Ø¯ Ø§Ù„Ù„Ù‡ Ù†Ø§ØµØ± Ù‚Ø­Ø·Ø§Ù†

ğŸ¦ Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„ÙƒØ±ÙŠÙ…ÙŠ:
ğŸ‡¸ğŸ‡¦ Ø±ÙŠØ§Ù„ Ø³Ø¹ÙˆØ¯ÙŠ: <code>${kuraimiAccounts.SAR}</code>
ğŸ‡ºğŸ‡¸ Ø¯ÙˆÙ„Ø§Ø± Ø£Ù…Ø±ÙŠÙƒÙŠ: <code>${kuraimiAccounts.USD}</code>
ğŸ‡¾ğŸ‡ª Ø±ÙŠØ§Ù„ ÙŠÙ…Ù†ÙŠ Ø´Ù…Ø§Ù„: <code>${kuraimiAccounts.YER_NORTH}</code>
ğŸ‡¾ğŸ‡ª Ø±ÙŠØ§Ù„ ÙŠÙ…Ù†ÙŠ Ø¬Ù†ÙˆØ¨: <code>${kuraimiAccounts.YER_SOUTH}</code>

âš ï¸ ØªÙ†Ø¨ÙŠÙ‡ Ù…Ù‡Ù…:
â€¢ Ø§Ù„Ø­Ø³Ø§Ø¨Ø§Øª Ø§Ù„Ø¨Ù†ÙƒÙŠØ© ÙˆØ§Ù„Ù…Ø­Ø§ÙØ¸ Ù‚Ø¯ ØªØªØºÙŠØ± ÙÙŠ Ø£ÙŠ ÙˆÙ‚Øª.
â€¢ Ù„Ø§ ØªØ¹ØªÙ…Ø¯ Ø¹Ù„Ù‰ Ø­Ø³Ø§Ø¨Ø§Øª Ù‚Ø¯ÙŠÙ…Ø© Ù…Ø­ÙÙˆØ¸Ø© Ù„Ø¯ÙŠÙƒ.
â€¢ Ø§Ø­ØµÙ„ Ø¹Ù„Ù‰ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø­Ø³Ø§Ø¨ Ù…Ù† Ø§Ù„Ø¨ÙˆØª ÙÙŠ ÙƒÙ„ Ù…Ø±Ø© ØªØ±ÙŠØ¯ ÙÙŠÙ‡Ø§ Ø§Ù„Ø´Ø­Ù†.
â€¢ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø© ØºÙŠØ± Ù…Ø³Ø¤ÙˆÙ„Ø© Ø¹Ù† Ø§Ù„ØªØ­ÙˆÙŠÙ„ Ø¥Ù„Ù‰ Ø­Ø³Ø§Ø¨ ØºÙŠØ± ØµØ­ÙŠØ­.
â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”

ğŸ’° Ø§Ù„Ø¹Ù…ÙˆÙ„Ø©: 0%
âš¡ Ø§Ù„Ø³Ø±Ø¹Ø©: Ø¨Ø¹Ø¯ ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©

Ø¨Ø¹Ø¯ Ø¥ØªÙ…Ø§Ù… Ø§Ù„ØªØ­ÙˆÙŠÙ„ Ø§Ø¶ØºØ· Â«âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø¥Ø±Ø³Ø§Ù„ Ø¥Ø«Ø¨Ø§Øª)Â».`;
}
function southTransferPaymentMessage(amount, accountIndex) { return buildSouthPaymentMessage(southPaymentMethod, amount, value => formatNumber(value, 2), accountIndex); }
function southPaymentAccountsKeyboard() {
    const accounts = southPaymentMethod?.accounts ?? [];
    const rows = accounts.map((account, index) => [{ text: `ğŸ¦ ${String(account.name).slice(0, 52)}`, callback_data: `south_exchange_${index}` }]);
    rows.push([{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]);
    return { inline_keyboard: rows };
}
function southTransferAccountPromptKeyboard() {
    return { inline_keyboard: [[{ text: "ğŸ” Ø§Ø®ØªÙŠØ§Ø± ØµØ±Ù‘Ø§Ù Ø¢Ø®Ø±", callback_data: "south_transfer_choose_exchange" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] };
}
function southTransferPaymentKeyboard() {
    return { inline_keyboard: [[{ text: "âœ… ØªÙ… Ø§Ù„ØªØ­ÙˆÙŠÙ„ (Ø¥Ø±Ø³Ø§Ù„ Ø§Ù„Ø¥Ø«Ø¨Ø§Øª)", callback_data: "south_transfer_paid" }], [{ text: "ğŸ” Ø§Ø®ØªÙŠØ§Ø± ØµØ±Ù‘Ø§Ù Ø¢Ø®Ø±", callback_data: "south_transfer_choose_exchange" }], [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }]] };
}
function walletPaymentMessage(amount, selectedCurrency, method) {
    const currency = normalizeCurrency(selectedCurrency);
    const names = { onecash: "ÙˆÙ† ÙƒØ§Ø´", jawali: "Ø¬ÙˆØ§Ù„ÙŠ", jeeb: "Ø¬ÙŠØ¨", cash: "ÙƒØ§Ø´", north_transfer: "Ø­ÙˆØ§Ù„Ø§Øª Ø´Ù…Ø§Ù„ÙŠØ© (Ø£ÙŠ ØµØ±Ø§ÙØ© Ø¯Ø§Ø®Ù„ Ø§Ù„Ø´Ù…Ø§Ù„)", bcash_syria: "Ø´Ø§Ù… ÙƒØ§Ø´" };
    const name = names[method] ?? method;
    if (method === "bcash_syria") return `ğŸ’¸ï¸™ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø¯ÙØ¹ Ø¹Ø¨Ø± Ø´Ø§Ù… ÙƒØ§Ø´

ğŸ’± Ø§Ù„Ø¹Ù…Ù„Ø© Ø§Ù„Ù…Ø®ØªØ§Ø±Ø©: Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ USD
ğŸ’° Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ ØªØ­ÙˆÙŠÙ„Ù‡: ${formatNumber(amount, 2)} USD ÙÙ‚Ø·

ğŸ’³ Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹: Ø´Ø§Ù… ÙƒØ§Ø´
ğŸ“ Ø§Ù„Ø¹Ù†ÙˆØ§Ù†: <code>${paymentCommonAccounts.bcash_syria}</code>
ğŸ‘¤ Ø§Ø³Ù… Ø§Ù„Ù…Ø³ØªÙÙŠØ¯: <code>${BCASH_SYRIA_RECIPIENT_NAME}</code>

âš ï¸ Ø­ÙˆÙ‘Ù„ Ø§Ù„Ù…Ø¨Ù„Øº Ø¨Ø§Ù„Ø¯ÙˆÙ„Ø§Ø± Ø§Ù„Ø£Ù…Ø±ÙŠÙƒÙŠ ÙÙ‚Ø·ØŒ ÙˆØªØ£ÙƒØ¯ Ù…Ù† Ù…Ø·Ø§Ø¨Ù‚Ø© Ø¹Ù†ÙˆØ§Ù† Ø¨ÙŠ ÙƒØ§Ø´ ÙˆØ§Ø³Ù… Ø§Ù„Ù…Ø³ØªÙÙŠØ¯ Ù‚Ø¨Ù„ Ø§Ù„ØªØ­ÙˆÙŠÙ„.
â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”

ğŸ’° Ø§Ù„Ø¹Ù…ÙˆÙ„Ø©: 0%
âš¡ Ø§Ù„Ø³Ø±Ø¹Ø©: Ø¨Ø¹Ø¯ ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©

Ø¨Ø¹Ø¯ Ø¥ØªÙ…Ø§Ù… Ø§Ù„ØªØ­ÙˆÙŠÙ„ Ø§Ø¶ØºØ· Â«âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø¥Ø±Ø³Ø§Ù„ Ø¥Ø«Ø¨Ø§Øª)Â».`;
    
    return `ğŸ’¸ï¸™ØªÙØ§ØµÙŠÙ„ Ø§Ù„Ø¯ÙØ¹ Ø¹Ø¨Ø± ${name}

ğŸ’± Ø§Ù„Ø¹Ù…Ù„Ø© Ø§Ù„Ù…Ø®ØªØ§Ø±Ø©: ${currency.label}
ğŸ’° Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ ØªØ­ÙˆÙŠÙ„Ù‡: ${formatNumber(amount, 4)} ${currency.code === "USD" ? "USD" : currency.symbol}

ğŸ’³ Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„Ø¯ÙØ¹: ${name}
ğŸ”¢ Ø§Ù„Ø±Ù‚Ù…: <code>${paymentCommonAccount(method)}</code>
ğŸ‘¤ Ø§Ø³Ù… Ø§Ù„Ù…Ø³ØªÙÙŠØ¯: <code>Ø¹Ù…Ø± Ø¹Ù„ÙŠ Ø¹Ø¨Ø¯ Ø§Ù„Ù„Ù‡ Ù†Ø§ØµØ± Ù‚Ø­Ø·Ø§Ù†</code>

âš ï¸ ØªØ£ÙƒØ¯ Ù…Ù† ØµØ­Ø© Ø§Ù„Ø±Ù‚Ù… ÙˆØ§Ø³Ù… Ø§Ù„Ù…Ø³ØªÙÙŠØ¯ Ù‚Ø¨Ù„ Ø§Ù„ØªØ­ÙˆÙŠÙ„.
â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”

ğŸ’° Ø§Ù„Ø¹Ù…ÙˆÙ„Ø©: 0%
âš¡ Ø§Ù„Ø³Ø±Ø¹Ø©: Ø¨Ø¹Ø¯ ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©

Ø¨Ø¹Ø¯ Ø¥ØªÙ…Ø§Ù… Ø§Ù„ØªØ­ÙˆÙŠÙ„ Ø§Ø¶ØºØ· Â«âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø¥Ø±Ø³Ø§Ù„ Ø¥Ø«Ø¨Ø§Øª)Â».`;
}
function rechargeAdminKeyboard(id) { return { inline_keyboard: [[{ text: "ğŸ” Ù…Ø·Ø§Ø¨Ù‚Ø© Ù…Ø¨Ù„Øº Ø§Ù„Ø³Ù†Ø¯", callback_data: `deposit_approve_${id}` }, { text: "âŒ Ø±ÙØ¶ Ø§Ù„Ø³Ù†Ø¯", callback_data: `deposit_reject_${id}` }]] }; }
function rechargeVerifiedAdminKeyboard(id) { return { inline_keyboard: [[{ text: "âœ… Ø§Ù„Ù…ÙˆØ§ÙÙ‚Ø© ÙˆØ¥Ø¶Ø§ÙØ© Ø§Ù„Ø±ØµÙŠØ¯", callback_data: `deposit_approve_${id}` }, { text: "âŒ Ø±ÙØ¶ Ø§Ù„Ø³Ù†Ø¯", callback_data: `deposit_reject_${id}` }]] }; }
function rechargeCancelKeyboard() { return { inline_keyboard: [[{ text: "ğŸ”™ Ø¥Ù„ØºØ§Ø¡", callback_data: "top_up" }]] }; }
const CRYPTO_PAYMENT_METHODS = new Set(["binance", "bep20", "trc20"]);
function isCryptoPaymentMethod(method) { return CRYPTO_PAYMENT_METHODS.has(String(method ?? "")); }
function isCryptoAmountMethod(method) { return isCryptoPaymentMethod(method) || String(method ?? "") === "binance_pay"; }
function utcExpiryLabel(timestamp) { return `${new Date(timestamp).toISOString().replace("T", " ").slice(0, 19)} UTC`; }
function cryptoPaymentKeyboard(method) {
    const isBinancePay = method === "binance_pay";
    if (isBinancePay) return binancePayAutomaticPaymentKeyboard();
    const copiedValue = isBinancePay ? binancePayRecipientId() : method === "bep20" ? bscReceivingAddress() : tronReceivingAddress();
    return { inline_keyboard: [
        [{ text: isBinancePay ? "ğŸ“‹ Ù†Ø³Ø® Ù…Ø¹Ø±Ù‘Ù Binance Pay" : "ğŸ“‹ Ù†Ø³Ø® Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ù…Ø­ÙØ¸Ø©", copy_text: { text: copiedValue } }],
        [{ text: "âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ©)", callback_data: `payment_txid_${method}` }],
        [{ text: "âŒ Ø¥Ù„ØºØ§Ø¡ Ø§Ù„Ø¹Ù…Ù„ÙŠØ©", callback_data: "top_up" }],
    ] };
}
function cryptoPaymentMessage(method, session) {
    const amount = Number(session.amount).toFixed(2);
    const expires = utcExpiryLabel(session.expiresAtMs);
    if (method === "binance_pay") return binancePayAutomaticPaymentMessage(session);
    if (method === "bep20") return `ğŸ“Œ ØªØ­ÙˆÙŠÙ„ Ù…Ø­ÙØ¸Ø© USDT\n\nğŸ“± Ø§ÙØªØ­ Ù…Ø­ÙØ¸ØªÙƒ ÙˆØ£Ø±Ø³Ù„ USDT Ø¹Ø¨Ø± Ø´Ø¨ÙƒØ© BNB Smart Chain (BEP20).\n\nğŸ“‹ Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ù…Ø­ÙØ¸Ø© Ø§Ù„Ù…Ø³ØªÙ„Ù…Ø©:\n<code>${bscReceivingAddress()}</code>\nğŸŒ Ø§Ù„Ø´Ø¨ÙƒØ©: Ø³Ù„Ø³Ù„Ø© BNB Ø§Ù„Ø°ÙƒÙŠØ© (BEP20)\nâŒ› ÙŠÙ†ØªÙ‡ÙŠ ÙÙŠ: ${expires}\n\nğŸš¨ Ø£Ø±Ø³Ù„ USDT ÙÙ‚Ø· Ø¹Ø¨Ø± Ø´Ø¨ÙƒØ© BEP20. Ù‚Ø¯ ÙŠØ¤Ø¯ÙŠ Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø´Ø¨ÙƒØ© Ø£Ø®Ø±Ù‰ Ø¥Ù„Ù‰ ÙÙ‚Ø¯Ø§Ù† Ø£Ù…ÙˆØ§Ù„Ùƒ.\n\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\nğŸ’µ Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ø¯Ù‚ÙŠÙ‚: <b>${amount} USDT</b>\nâš ï¸ Ø£Ø±Ø³Ù„ Ø§Ù„Ù…Ø¨Ù„Øº Ø¨Ø§Ù„Ø¶Ø¨Ø·ØŒ ÙˆÙ„Ø§ ØªÙ‚Ø±Ù‘Ø¨Ù‡. Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ø£Ù‚Ù„ Ø£Ùˆ Ø§Ù„Ø£ÙƒØ«Ø± Ù‚Ø¯ ÙŠÙ…Ù†Ø¹ Ø§Ù„Ù…Ø·Ø§Ø¨Ù‚Ø© Ø§Ù„ØªÙ„Ù‚Ø§Ø¦ÙŠØ©.\nğŸ”’ Ø§Ù„ØªØ£ÙƒÙŠØ¯Ø§Øª Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø©: ${BSC_REQUIRED_CONFIRMATIONS}.\n\nğŸ§¾ Ø¨Ø¹Ø¯ Ø§Ù„Ø¥Ø±Ø³Ø§Ù„ Ø§Ø¶ØºØ· Â«ØªÙ… Ø§Ù„Ø¯ÙØ¹Â» ÙˆØ£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© (TxID).`;
    return `ğŸ“Œ ØªØ­ÙˆÙŠÙ„ Ù…Ø­ÙØ¸Ø© USDT\n\nğŸ“± Ø§ÙØªØ­ Ù…Ø­ÙØ¸ØªÙƒ ÙˆØ£Ø±Ø³Ù„ USDT Ø¹Ø¨Ø± Ø´Ø¨ÙƒØ© TRON (TRC20).\n\nğŸ“‹ Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ù…Ø­ÙØ¸Ø© Ø§Ù„Ù…Ø³ØªÙ„Ù…Ø©:\n<code>${tronReceivingAddress()}</code>\nğŸŒ Ø§Ù„Ø´Ø¨ÙƒØ©: TRON (TRC20)\nâŒ› ÙŠÙ†ØªÙ‡ÙŠ ÙÙŠ: ${expires}\n\nğŸš¨ Ø£Ø±Ø³Ù„ USDT ÙÙ‚Ø· Ø¹Ø¨Ø± Ø´Ø¨ÙƒØ© TRC20. Ù‚Ø¯ ÙŠØ¤Ø¯ÙŠ Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø´Ø¨ÙƒØ© Ø£Ø®Ø±Ù‰ Ø¥Ù„Ù‰ ÙÙ‚Ø¯Ø§Ù† Ø£Ù…ÙˆØ§Ù„Ùƒ.\n\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”\nğŸ’µ Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ø¯Ù‚ÙŠÙ‚: <b>${amount} USDT</b>\nâš ï¸ Ø£Ø±Ø³Ù„ Ø§Ù„Ù…Ø¨Ù„Øº Ø¨Ø§Ù„Ø¶Ø¨Ø·ØŒ ÙˆÙ„Ø§ ØªÙ‚Ø±Ù‘Ø¨Ù‡. Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ø£Ù‚Ù„ Ø£Ùˆ Ø§Ù„Ø£ÙƒØ«Ø± Ù‚Ø¯ ÙŠÙ…Ù†Ø¹ Ø§Ù„Ù…Ø·Ø§Ø¨Ù‚Ø© Ø§Ù„ØªÙ„Ù‚Ø§Ø¦ÙŠØ©.\nğŸ”’ Ø§Ù„ØªØ£ÙƒÙŠØ¯Ø§Øª Ø§Ù„Ù…Ø·Ù„ÙˆØ¨Ø©: ${TRON_REQUIRED_CONFIRMATIONS}.\n\nğŸ§¾ Ø¨Ø¹Ø¯ Ø§Ù„Ø¥Ø±Ø³Ø§Ù„ Ø§Ø¶ØºØ· Â«ØªÙ… Ø§Ù„Ø¯ÙØ¹Â» ÙˆØ£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© (TxID).`;
}
function binancePayAutomaticPaymentMessage(session) {
    const amount = Number(session.amount).toFixed(2);
    const recipientId = session.destinations?.binancePayId ?? binancePayRecipientId();
    return `ğŸ”¶ Ø´Ø­Ù† Ø§Ù„Ø±ØµÙŠØ¯ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ø¹Ø¨Ø± Binance Pay\n\nğŸ’µ Ù…Ø¨Ù„Øº Ø§Ù„Ø¥ÙŠØ¯Ø§Ø¹: <b>$${amount} USD</b>\n\nØ£Ø±Ø³Ù„ Ø§Ù„Ù‚ÙŠÙ…Ø© Ù†ÙØ³Ù‡Ø§ Ø¨Ø§Ù„Ø¶Ø¨Ø· Ø¨Ø¹Ù…Ù„Ø© USDT Ø¹Ø¨Ø± Binance Pay Ø¥Ù„Ù‰ Ø§Ù„Ù…Ø¹Ø±Ù‘Ù Ø§Ù„ØªØ§Ù„ÙŠ:\n<code>${recipientId}</code>\n\nØ¨Ø¹Ø¯ Ø§Ù„ØªØ­ÙˆÙŠÙ„ Ø§Ø¶ØºØ· Â«ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ©)Â» ÙˆØ§Ù„ØµÙ‚ Transaction ID Ù…Ù† Ø³Ø¬Ù„ Binance Pay. Ø³ÙŠØªØ­Ù‚Ù‚ Ø§Ù„Ø¨ÙˆØª ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ù…Ù† Ø§Ù„Ù…Ø³ØªÙ„Ù… ÙˆØ§Ù„Ù…Ø¨Ù„Øº ÙˆØ§Ù„Ø¹Ù…Ù„Ø© ÙˆÙˆÙ‚Øª Ø§Ù„ØªØ­ÙˆÙŠÙ„ØŒ Ø«Ù… ÙŠØ¶ÙŠÙ Ø§Ù„Ø±ØµÙŠØ¯ Ø¹Ù†Ø¯ Ù†Ø¬Ø§Ø­ Ø§Ù„ØªØ­Ù‚Ù‚. Ù„Ø§ ØªØ±Ø³Ù„ ØµÙˆØ±Ø© Ø³Ù†Ø¯ Ø¨Ø¯Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ©.`;
}
function binanceAggregatePaymentMessage(session) {
    const amount = Number(session.amount).toFixed(2);
    const destinations = session.destinations ?? paymentDestinations();
    return `ğŸ”¶ Ø´Ø­Ù† Ø§Ù„Ø±ØµÙŠØ¯ Ø¹Ø¨Ø± Binance
ğŸ’µ Ù…Ø¨Ù„Øº Ø§Ù„Ø¥ÙŠØ¯Ø§Ø¹: <b>$${amount} USD</b>
Ø­ÙˆÙ‘Ù„ Ø§Ù„Ù…Ø¨Ù„Øº Ù†ÙØ³Ù‡ Ø¹Ø¨Ø± Ø·Ø±ÙŠÙ‚Ø© ÙˆØ§Ø­Ø¯Ø© Ù…Ù† Ø§Ù„Ø·Ø±Ù‚ Ø§Ù„ØªØ§Ù„ÙŠØ©:
ğŸŸ¡ <b>Binance Pay ID</b>
<code>${destinations.binancePayId}</code>
ğŸ”´ <b>Ø¹Ù†ÙˆØ§Ù† TRX (TRC20)</b>
<code>${destinations.trc20Address}</code>
ğŸŸ¨ <b>Ø¹Ù†ÙˆØ§Ù† BNB (BEP20)</b>
<code>${destinations.bep20Address}</code>
âš ï¸ Ø£Ø±Ø³Ù„ Ø§Ù„Ù…Ø¨Ù„Øº Ù†ÙØ³Ù‡ Ø¨Ø§Ù„Ø¶Ø¨Ø·ØŒ ÙˆØ§Ø³ØªØ®Ø¯Ù… Ø§Ù„Ø´Ø¨ÙƒØ© Ø§Ù„Ù…Ø·Ø§Ø¨Ù‚Ø© Ù„Ù„Ø¹Ù†ÙˆØ§Ù†.
Ø¨Ø¹Ø¯ Ø§Ù„ØªØ­ÙˆÙŠÙ„ Ø§Ø¶ØºØ· Â«âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ©)Â» ÙˆØ£Ø±Ø³Ù„ Transaction ID Ø£Ùˆ TxID ÙÙ‚Ø·ØŒ ÙˆÙ„ÙŠØ³ ØµÙˆØ±Ø©. Ø³ÙŠØªØ­Ù‚Ù‚ Ø§Ù„Ø¨ÙˆØª ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ù…Ù† Ø§Ù„Ù…Ø³ØªÙ„Ù… ÙˆØ§Ù„Ø´Ø¨ÙƒØ© ÙˆØ§Ù„Ù…Ø¨Ù„Øº Ù‚Ø¨Ù„ Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø±ØµÙŠØ¯.`;
}
function binanceAggregatePaymentKeyboard() {
    return { inline_keyboard: [
        [{ text: "âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ©)", callback_data: "payment_txid_binance" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }],
    ] };
}
function binancePayAutomaticPaymentKeyboard() {
    return { inline_keyboard: [
        [{ text: "âœ… ØªÙ… Ø§Ù„Ø¯ÙØ¹ (Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ©)", callback_data: "payment_txid_binance_pay" }],
        [{ text: "ğŸ”™ Ø±Ø¬ÙˆØ¹ Ù„Ø·Ø±Ù‚ Ø§Ù„Ø´Ø­Ù†", callback_data: "top_up" }],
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
    return ({ binance_pay: "Binance Pay", bep20: "USDT (BEP20)", trc20: "USDT (TRC20)", binance: "Binance (ØªØ­Ù‚Ù‚ ØªÙ„Ù‚Ø§Ø¦ÙŠ)" })[method] ?? paymentMethodLabel(method);
}
async function creditVerifiedCryptoDeposit(request, confirmations = null) {
    if (!request || request.status !== "pending_confirmation") return false;
    request.status = "approved";
    request.reviewedAt = new Date().toISOString();
    if (confirmations !== null && confirmations !== undefined) request.confirmations = Number(confirmations);
    const user = getUser(request.userId);
    user.balance = roundServicePrice(Number(user.balance ?? 0) + Number(request.baseAmount));
    const reference = request.transactionHash ?? request.transactionId;
    logBalance(request.userId, request.baseAmount, "credit", `Ø´Ø­Ù† ${cryptoMethodLabel(request.method)} Ø¨Ø¹Ø¯ Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© ${reference}`, null);
    save();
    await sendNotice(request.userId, `âœ… ØªÙ… Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ø¥ÙŠØ¯Ø§Ø¹ ÙˆØ´Ø­Ù† Ø±ØµÙŠØ¯Ùƒ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§.\n\nğŸ’µ Ø§Ù„Ù…Ø¨Ù„Øº: ${Number(request.amount).toFixed(2)} USDT\nğŸ’° Ø§Ù„Ø±ØµÙŠØ¯ Ø§Ù„Ø¬Ø¯ÙŠØ¯: ${formatCurrency(displayAmount(user.balance, user), 4)}${user.currency?.symbol ?? "ï·¼Ø¬"}\nğŸ”— Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ©: <code>${reference}</code>\nğŸ§¾ Ø±Ù‚Ù… Ø·Ù„Ø¨ Ø§Ù„Ø´Ø­Ù†: #${request.id}`);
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
    const provider = method === "trc20" ? "TronGrid" : method === "binance_pay" ? "Binance Pay" : "Ù…Ø²ÙˆØ¯ BNB Smart Chain";
    let detail;
    if (failure.status === "restricted_location") detail = `${provider} Ø£Ø¹Ø§Ø¯ HTTP 451Ø› Ù‚Ø¯ ÙŠÙƒÙˆÙ† Ø§Ù„ÙˆØµÙˆÙ„ Ù…Ù‚ÙŠÙ‘Ø¯Ù‹Ø§ Ø¨Ø­Ø³Ø¨ Ø§Ù„Ù…ÙˆÙ‚Ø¹/Ø£Ù‡Ù„ÙŠØ© Ø§Ù„Ø®Ø¯Ù…Ø©. Ø±Ø§Ø¬Ø¹ Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ø®Ø¯Ù…Ø© ÙˆØ£Ù‡Ù„ÙŠØ© Ø¨Ù„Ø¯ Ø§Ù„Ø­Ø³Ø§Ø¨/Ù…Ù†Ø·Ù‚Ø© Ø§Ù„Ø§ØªØµØ§Ù„ØŒ ÙˆÙ„Ø§ ØªØ­Ø§ÙˆÙ„ ØªØ¬Ø§ÙˆØ² Ø§Ù„Ù‚ÙŠÙˆØ¯.`;
    else if (failure.status === "access_denied") detail = `${provider} Ø±ÙØ¶ Ø§Ù„ÙˆØµÙˆÙ„ (HTTP ${failure.httpStatus}). ØªØ­Ù‚Ù‚ Ù…Ù† ØµÙ„Ø§Ø­ÙŠØ© Ù…ÙØªØ§Ø­ Ø§Ù„Ù‚Ø±Ø§Ø¡Ø© Ø£Ùˆ Ù‚ÙŠÙˆØ¯ Ø¹Ù†ÙˆØ§Ù† IP ÙˆØ¥Ø¹Ø¯Ø§Ø¯ Ù…Ø²ÙˆÙ‘Ø¯ Ø§Ù„Ø´Ø¨ÙƒØ©.`;
    else if (failure.status === "rate_limited") detail = `${provider} ÙØ±Ø¶ Ø­Ø¯Ù‘Ù‹Ø§ Ù…Ø¤Ù‚ØªÙ‹Ø§ Ù„Ù„Ø·Ù„Ø¨Ø§Øª (HTTP 429). Ø§Ù†ØªØ¸Ø± Ù‚Ù„ÙŠÙ„Ù‹Ø§ Ù‚Ø¨Ù„ Ø¥Ø¹Ø§Ø¯Ø© Ø§Ù„Ù…Ø­Ø§ÙˆÙ„Ø©.`;
    else if (failure.status === "provider_unavailable") detail = `${provider} ØºÙŠØ± Ù…ØªØ§Ø­ Ù…Ø¤Ù‚ØªÙ‹Ø§ (HTTP ${failure.httpStatus}).`;
    else if (failure.status === "timeout") detail = `Ø§Ù†ØªÙ‡Øª Ù…Ù‡Ù„Ø© Ø§Ù„Ø§ØªØµØ§Ù„ Ø¨Ù€${provider}.`;
    else if (failure.status === "request_rejected") detail = `Ø±ÙØ¶ ${provider} Ø§Ù„Ø·Ù„Ø¨ (HTTP ${failure.httpStatus})Ø› Ø±Ø§Ø¬Ø¹ Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ø®Ø¯Ù…Ø© ÙˆØ§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©.`;
    else if (failure.status === "provider_error") detail = `Ø£Ø¹Ø§Ø¯ ${provider} Ø±Ø¯Ù‹Ø§ ØºÙŠØ± ØµØ§Ù„Ø­ Ø£Ùˆ Ø®Ø·Ø£Ù‹ ÙÙŠ Ø§Ù„Ø·Ù„Ø¨.`;
    else detail = `ØªØ¹Ø°Ø± Ø§Ù„ÙˆØµÙˆÙ„ Ø¥Ù„Ù‰ ${provider} Ù…Ù† Ø§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©Ø› ØªØ­Ù‚Ù‚ Ù…Ù† Ø§ØªØµØ§Ù„ Ø§Ù„Ø´Ø¨ÙƒØ© ÙˆØ¹Ù†ÙˆØ§Ù† RPC.`;
    return `âš ï¸ ${detail}\n\nÙ„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯. Ø£Ø¹Ø¯ Ø§Ù„Ù…Ø­Ø§ÙˆÙ„Ø© Ù„Ø§Ø­Ù‚Ù‹Ø§ Ø£Ùˆ ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù….`;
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
            await sendNotice(request.userId, `âš ï¸ ØªØ¹Ø°Ù‘Ø± ØªØ£ÙƒÙŠØ¯ Ø§Ù„Ø¥ÙŠØ¯Ø§Ø¹ ${cryptoMethodLabel(request.method)} Ù„Ù„Ø·Ù„Ø¨ #${request.id}. Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯. Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ© Ø¥Ù„Ù‰ Ø§Ù„Ø¯Ø¹Ù… @${supportUsername} Ù„Ù„Ù…Ø±Ø§Ø¬Ø¹Ø©.`);
        }
    }
    catch (error) {
        const failure = classifyProviderError(error);
        console.warn(`ØªØ¹Ø°Ø± Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø¥ÙŠØ¯Ø§Ø¹ ${request.method} (${failure.status}${failure.httpStatus ? ` HTTP ${failure.httpStatus}` : ""}).`);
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
    if (method === "binance_pay") return "ğŸ§¾ Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ© (Transaction ID) Ù…Ù† Ø³Ø¬Ù„ Binance Pay ÙÙ‚Ø·ØŒ ÙˆÙ„ÙŠØ³ ØµÙˆØ±Ø© Ø§Ù„Ø³Ù†Ø¯. Ø³ÙŠØªØ­Ù‚Ù‚ Ø§Ù„Ø¨ÙˆØª ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ù…Ù† Ø§Ù„Ù…Ø³ØªÙ„Ù… ÙˆØ§Ù„Ù…Ø¨Ù„Øº ÙˆØ§Ù„Ø¹Ù…Ù„Ø© ÙˆÙˆÙ‚Øª Ø§Ù„ØªØ­ÙˆÙŠÙ„ Ù‚Ø¨Ù„ Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø±ØµÙŠØ¯.";
    if (method === "binance") return "ğŸ§¾ Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ© ÙÙ‚Ø· (Transaction ID / TxID) Ù…Ù† Binance Ø£Ùˆ Ù…Ù† Ø³Ø¬Ù„ Ø§Ù„Ø´Ø¨ÙƒØ© Ø§Ù„Ù…Ø³ØªØ®Ø¯Ù…Ø©. Ù„Ø§ ØªØ±Ø³Ù„ ØµÙˆØ±Ø© Ø³Ù†Ø¯. Ø³ÙŠØªØ¹Ø±Ù Ø§Ù„Ø¨ÙˆØª ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ø¹Ù„Ù‰ Ø·Ø±ÙŠÙ‚Ø© Ø§Ù„ØªØ­ÙˆÙŠÙ„ ÙˆÙŠØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ù…Ø³ØªÙ„Ù… ÙˆØ§Ù„Ø´Ø¨ÙƒØ© ÙˆØ§Ù„Ù…Ø¨Ù„Øº Ù‚Ø¨Ù„ Ø¥Ø¶Ø§ÙØ© Ø§Ù„Ø±ØµÙŠØ¯.";
    const chain = method === "trc20" ? "TRON (TRC20)" : "BNB Smart Chain (BEP20)";
    return `ğŸ§¾ Ø§Ù„ØµÙ‚ Ø±Ù‚Ù… Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© Ø§Ù„Ø®Ø§Øµ Ø¨Ùƒ (TxID) Ø¹Ù„Ù‰ Ø´Ø¨ÙƒØ© ${chain}.\n\nÙ‡Ø°Ø§ Ø§Ù„Ø¥Ø¬Ø±Ø§Ø¡ Ø¥Ù„Ø²Ø§Ù…ÙŠ. Ø§Ù†Ø³Ø® Ø±Ù‚Ù… Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© Ù…Ù† Ù…Ø­ÙØ¸ØªÙƒ Ø£Ùˆ Ù…Ù† Ù…Ø³ØªÙƒØ´Ù Ø§Ù„Ø´Ø¨ÙƒØ©.\n\nâŒ› Ø³Ù†ØªØ­Ù‚Ù‚ Ù…Ù† Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ø§Ø³ØªÙ„Ø§Ù…ØŒ ÙˆØ§Ù„Ø´Ø¨ÙƒØ©ØŒ ÙˆØ§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ø¯Ù‚ÙŠÙ‚ØŒ ÙˆÙˆÙ‚Øª Ø§Ù„ØªØ­ÙˆÙŠÙ„ØŒ ÙˆØ§Ù„ØªØ£ÙƒÙŠØ¯Ø§Øª Ù‚Ø¨Ù„ Ø´Ø­Ù† Ø§Ù„Ø±ØµÙŠØ¯.`;
}
async function submitChainTransaction(chatId, userId, session, txHash) {
    const method = session.method;
    const duplicate = existingCryptoTransaction(method, txHash);
    if (duplicate) {
        rechargeSessions.delete(userId);
        if (duplicate.userId === userId && duplicate.status === "approved") return send(chatId, `âœ… Ø³Ø¨Ù‚ Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ù‡Ø°Ù‡ Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© ÙˆØ´Ø­Ù† Ø§Ù„Ø±ØµÙŠØ¯.\nğŸ§¾ Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨: #${duplicate.id}`, rechargeCancelKeyboard());
        if (duplicate.userId === userId && duplicate.status === "pending_confirmation") return send(chatId, `â³ Ù‡Ø°Ù‡ Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© Ù‚ÙŠØ¯ Ø§Ù†ØªØ¸Ø§Ø± Ø§Ù„ØªØ£ÙƒÙŠØ¯Ø§Øª. Ø³ÙŠÙØ¶Ø§Ù Ø§Ù„Ø±ØµÙŠØ¯ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ø¨Ø¹Ø¯ Ø§ÙƒØªÙ…Ø§Ù„Ù‡Ø§.\nğŸ§¾ Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨: #${duplicate.id}`, rechargeCancelKeyboard());
        return send(chatId, "âš ï¸ Ø§Ø³ØªÙØ®Ø¯Ù… Ø±Ù‚Ù… Ù‡Ø°Ù‡ Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© Ù…Ù† Ù‚Ø¨Ù„Ø› Ù„Ø§ ÙŠÙ…ÙƒÙ† Ø§Ø­ØªØ³Ø§Ø¨Ù‡ Ù…Ø±ØªÙŠÙ†.", rechargeCancelKeyboard());
    }
    if (Date.now() > Number(session.expiresAtMs)) { rechargeSessions.delete(userId); return send(chatId, "âŒ› Ø§Ù†ØªÙ‡Øª Ù…Ù‡Ù„Ø© Ø§Ù„Ø¥ÙŠØ¯Ø§Ø¹. Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯Ø› Ø§Ø¨Ø¯Ø£ Ø¹Ù…Ù„ÙŠØ© Ø¥ÙŠØ¯Ø§Ø¹ Ø¬Ø¯ÙŠØ¯Ø©.", rechargeCancelKeyboard()); }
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
    if (result.status === "not_found") return send(chatId, "âš ï¸ Ù„Ù… ØªØ¸Ù‡Ø± Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© Ø¨Ø¹Ø¯. ØªØ£ÙƒØ¯ Ù…Ù† Ø±Ù‚Ù… TxIDØŒ Ø«Ù… Ø£Ø¹Ø¯ Ø¥Ø±Ø³Ø§Ù„Ù‡ Ø¨Ø¹Ø¯ ØªØ£ÙƒÙŠØ¯ Ø¨Ø« Ø§Ù„ØªØ­ÙˆÙŠÙ„.", rechargeCancelKeyboard());
    if (result.status === "failed") return send(chatId, "âŒ Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© ÙØ§Ø´Ù„Ø© Ø¹Ù„Ù‰ Ø§Ù„Ø´Ø¨ÙƒØ©Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.", rechargeCancelKeyboard());
    if (result.status === "outside_time_window") return send(chatId, "âŒ› Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© Ø®Ø§Ø±Ø¬ Ù…Ù‡Ù„Ø© Ø§Ù„Ø¥ÙŠØ¯Ø§Ø¹ Ø§Ù„Ù…Ø­Ø¯Ø¯Ø©Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯. ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù… Ù„Ù„Ù…Ø±Ø§Ø¬Ø¹Ø©.", rechargeCancelKeyboard());
    if (result.status === "amount_mismatch") return send(chatId, `âš ï¸ Ø§Ù„Ù…Ø¨Ù„Øº Ø§Ù„Ù…Ø­ÙˆÙ‘Ù„ Ù„Ø§ ÙŠØ·Ø§Ø¨Ù‚ Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ (${Number(session.amount).toFixed(2)} USDT). Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯Ø› ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù… Ù„Ù„Ù…Ø±Ø§Ø¬Ø¹Ø©.`, rechargeCancelKeyboard());
    if (result.status === "no_matching_transfer") return send(chatId, `âš ï¸ Ù„Ù… Ø£Ø¬Ø¯ ØªØ­ÙˆÙŠÙ„ USDT Ø¥Ù„Ù‰ Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ø§Ø³ØªÙ„Ø§Ù… Ø§Ù„ØµØ­ÙŠØ­ Ø¹Ù„Ù‰ ${method === "trc20" ? "TRC20" : "BEP20"}. ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ø¹Ù…Ù„Ø© ÙˆØ§Ù„Ø´Ø¨ÙƒØ© ÙˆØ§Ù„Ø¹Ù†ÙˆØ§Ù†.`, rechargeCancelKeyboard());
    if (result.status === "wrong_chain") return send(chatId, "âš ï¸ Ø±Ù‚Ù… Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© Ù„ÙŠØ³ Ø¹Ù„Ù‰ Ø´Ø¨ÙƒØ© BNB Smart Chain (BEP20). Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.", rechargeCancelKeyboard());
    if (result.status === "invalid_configuration") return send(chatId, method === "trc20" ? "âš ï¸ Ø¥Ø¹Ø¯Ø§Ø¯ TRON ØºÙŠØ± ØµØ­ÙŠØ­. Ø±Ø§Ø¬Ø¹ Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ø§Ø³ØªÙ„Ø§Ù… ÙˆØ¥Ø¹Ø¯Ø§Ø¯Ø§Øª Ø´Ø¨ÙƒØ© TRON Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ Ø£Ùˆ Ø§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©. Ù…ÙØªØ§Ø­ TronGrid Ø§Ø®ØªÙŠØ§Ø±ÙŠ Ø¹Ù†Ø¯ Ø§Ø³ØªØ®Ø¯Ø§Ù… Ø§Ù„Ù†Ù‚Ø·Ø© Ø§Ù„Ø¹Ø§Ù…Ø©." : "âš ï¸ Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª BNB Smart Chain ØºÙŠØ± ØµØ­ÙŠØ­Ø©. Ø±Ø§Ø¬Ø¹ Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ø§Ø³ØªÙ„Ø§Ù… ÙˆØ±Ø§Ø¨Ø· RPC Ù„Ø´Ø¨ÙƒØ© BEP20 Ù…Ù† Ù„ÙˆØ­Ø© Ø§Ù„Ù…Ø§Ù„Ùƒ Ø£Ùˆ Ø§Ù„Ø§Ø³ØªØ¶Ø§ÙØ©.", rechargeCancelKeyboard());
    if (result.status !== "confirmed" && result.status !== "confirming") return send(chatId, "âš ï¸ ØªØ¹Ø°Ø± Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø©. Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯Ø› Ø­Ø§ÙˆÙ„ Ù…Ø±Ø© Ø£Ø®Ø±Ù‰ Ø£Ùˆ ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù….", rechargeCancelKeyboard());
    if (existingCryptoTransaction(method, txHash)) return send(chatId, "âš ï¸ Ø³Ø¨Ù‚ ØªØ³Ø¬ÙŠÙ„ Ø±Ù‚Ù… Ù‡Ø°Ù‡ Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© ÙˆÙ„Ø§ ÙŠÙ…ÙƒÙ† Ø§Ø­ØªØ³Ø§Ø¨Ù‡Ø§ Ù…Ø±ØªÙŠÙ†.", rechargeCancelKeyboard());
    store.depositRequests.push(request);
    rechargeSessions.delete(userId);
    if (result.status === "confirmed") return creditVerifiedCryptoDeposit(request, result.confirmations);
    save();
    await send(chatId, `âœ… ØªÙ…Øª Ù…Ø·Ø§Ø¨Ù‚Ø© Ù…Ø¨Ù„Øº ${Number(request.amount).toFixed(2)} USDT Ù…Ø¹ Ø¹Ù†ÙˆØ§Ù† Ø§Ù„Ø§Ø³ØªÙ„Ø§Ù….\n\nâ³ Ø¨Ø§Ù†ØªØ¸Ø§Ø± ${method === "trc20" ? TRON_REQUIRED_CONFIRMATIONS : BSC_REQUIRED_CONFIRMATIONS} ØªØ£ÙƒÙŠØ¯Ø§ØªØ› Ø³ÙŠÙØ¶Ø§Ù Ø§Ù„Ø±ØµÙŠØ¯ ØªÙ„Ù‚Ø§Ø¦ÙŠÙ‹Ø§ Ø¹Ù†Ø¯ Ø§ÙƒØªÙ…Ø§Ù„Ù‡Ø§.\nğŸ§¾ Ø±Ù‚Ù… Ø·Ù„Ø¨ Ø§Ù„Ø´Ø­Ù†: #${request.id}`, rechargeCancelKeyboard());
    void verifyPendingChainDeposit(request);
}
async function submitCryptoTransaction(chatId, userId, session, rawValue) {
    if (session.method === "binance") {
        const routedMethod = detectBinanceTransactionMethod(rawValue);
        if (!routedMethod) return send(chatId, "âš ï¸ Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ© ÙÙ‚Ø· ÙƒÙ…Ø§ ÙŠØ¸Ù‡Ø± ÙÙŠ Binance Ø£Ùˆ Ù…Ø³ØªÙƒØ´Ù Ø§Ù„Ø´Ø¨ÙƒØ©.", rechargeCancelKeyboard());
        if (routedMethod === "binance_pay") {
            session.method = "binance_pay";
            return submitCryptoTransaction(chatId, userId, session, rawValue);
        }
        const txHash = routedMethod === "trc20" ? extractTronTransactionHash(rawValue) : extractBscTransactionHash(rawValue);
        if (!txHash) return send(chatId, `âš ï¸ ØªØ¹Ø°Ø± Ù‚Ø±Ø§Ø¡Ø© TxID Ø¹Ù„Ù‰ Ø´Ø¨ÙƒØ© ${routedMethod === "trc20" ? "TRON (TRC20)" : "BNB Smart Chain (BEP20)"}. Ø£Ø±Ø³Ù„ Ø±Ù‚Ù… Ø§Ù„Ù…Ø¹Ø§Ù…Ù„Ø© Ø§Ù„ÙƒØ§Ù…Ù„ Ø£Ùˆ Ø±Ø§Ø¨Ø·Ù‡Ø§ Ù…Ù† Ø§Ù„Ù…Ø³ØªÙƒØ´Ù.`, rechargeCancelKeyboard());
        session.method = routedMethod;
        return submitChainTransaction(chatId, userId, session, txHash);
    }
    if (session.method === "binance_pay") {
        const transactionId = String(rawValue ?? "").trim();
        if (!/^[A-Za-z0-9_.-]{5,128}$/.test(transactionId))
            return send(chatId, "âš ï¸ Ø±Ù‚Ù… Binance Pay ØºÙŠØ± ØµØ§Ù„Ø­. Ø£Ø±Ø³Ù„ Transaction ID ÙƒÙ…Ø§ ÙŠØ¸Ù‡Ø± ÙÙŠ Ø³Ø¬Ù„ Ø§Ù„Ø¹Ù…Ù„ÙŠØ©.", rechargeCancelKeyboard());
        if (Date.now() > Number(session.expiresAtMs)) {
            rechargeSessions.delete(userId);
            return send(chatId, "âŒ› Ø§Ù†ØªÙ‡Øª Ù…Ù‡Ù„Ø© Ø§Ù„Ø¥ÙŠØ¯Ø§Ø¹. Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯Ø› Ø§Ø¨Ø¯Ø£ Ø¹Ù…Ù„ÙŠØ© Ø¬Ø¯ÙŠØ¯Ø©.", rechargeCancelKeyboard());
        }
        const duplicate = existingCryptoTransaction("binance_pay", transactionId);
        if (duplicate) {
            rechargeSessions.delete(userId);
            if (duplicate.userId === userId && duplicate.status === "approved")
                return send(chatId, `âœ… Ø³Ø¨Ù‚ Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ù‡Ø°Ù‡ Ø§Ù„Ø¹Ù…Ù„ÙŠØ© ÙˆØ´Ø­Ù† Ø§Ù„Ø±ØµÙŠØ¯.\nğŸ§¾ Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨: #${duplicate.id}`, rechargeCancelKeyboard());
            if (duplicate.userId === userId && duplicate.status === "pending_confirmation")
                return send(chatId, `â³ Ù‡Ø°Ù‡ Ø§Ù„Ø¹Ù…Ù„ÙŠØ© Ù…Ø³Ø¬Ù„Ø© ÙˆØªÙ†ØªØ¸Ø± Ø§Ù„ØªØ­Ù‚Ù‚.\nğŸ§¾ Ø±Ù‚Ù… Ø§Ù„Ø·Ù„Ø¨: #${duplicate.id}`, rechargeCancelKeyboard());
            return send(chatId, "âš ï¸ Ø§Ø³ØªÙØ®Ø¯Ù… Ø±Ù‚Ù… Ù‡Ø°Ù‡ Ø§Ù„Ø¹Ù…Ù„ÙŠØ© Ù…Ù† Ù‚Ø¨Ù„Ø› Ù„Ø§ ÙŠÙ…ÙƒÙ† Ø§Ø­ØªØ³Ø§Ø¨Ù‡Ø§ Ù…Ø±ØªÙŠÙ†.", rechargeCancelKeyboard());
        }
        const credentials = activeBinancePayCredentials();
        if (!credentials)
            return send(chatId, "âš ï¸ Ø§Ù„ØªØ­Ù‚Ù‚ Ø§Ù„ØªÙ„Ù‚Ø§Ø¦ÙŠ Ù…Ù† Binance Pay ØºÙŠØ± Ù…Ù‡ÙŠØ£ Ø¨Ø¹Ø¯. Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯Ø› Ø£Ø¨Ù„Øº Ø§Ù„Ø¥Ø¯Ø§Ø±Ø© Ù„ØªØ¶ÙŠÙ Ù…ÙØ§ØªÙŠØ­ API Ø¨ØµÙ„Ø§Ø­ÙŠØ© Ù‚Ø±Ø§Ø¡Ø© Ø³Ø¬Ù„ Pay ÙÙ‚Ø· ÙˆØªØ®ØªØ¨Ø± Ø§Ù„Ø§ØªØµØ§Ù„ Ù‚Ø¨Ù„ Ø¥Ø¹Ø§Ø¯Ø© Ø§Ù„Ù…Ø­Ø§ÙˆÙ„Ø©.", rechargeCancelKeyboard());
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
            return send(chatId, "âš ï¸ Ù„Ù… ÙŠØ¸Ù‡Ø± Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ© ÙÙŠ Ø³Ø¬Ù„ Binance Pay Ø¨Ø¹Ø¯. ØªØ£ÙƒØ¯ Ù…Ù† Transaction ID ÙˆØ§Ù†ØªØ¸Ø± Ù‚Ù„ÙŠÙ„Ù‹Ø§ Ø«Ù… Ø£Ø¹Ø¯ Ø¥Ø±Ø³Ø§Ù„Ù‡. Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.", rechargeCancelKeyboard());
        if (result.status === "expired") {
            rechargeSessions.delete(userId);
            return send(chatId, "âŒ› Ø§Ù†ØªÙ‡Øª Ù…Ù‡Ù„Ø© Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø¹Ù…Ù„ÙŠØ© Binance Pay. Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯Ø› Ø§Ø¨Ø¯Ø£ Ø¹Ù…Ù„ÙŠØ© Ø¥ÙŠØ¯Ø§Ø¹ Ø¬Ø¯ÙŠØ¯Ø©.", rechargeCancelKeyboard());
        }
        const validationMessages = {
            invalid_configuration: "Ø¥Ø¹Ø¯Ø§Ø¯ Ø§Ù„ØªØ­Ù‚Ù‚ Ø§Ù„ØªÙ„Ù‚Ø§Ø¦ÙŠ Ø£Ùˆ Ù…Ø¹Ø±Ù‘Ù Ø§Ù„Ù…Ø³ØªÙ„Ù… ØºÙŠØ± ØµØ§Ù„Ø­Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯. Ø£Ø¨Ù„Øº Ø§Ù„Ø¥Ø¯Ø§Ø±Ø© Ù„Ù…Ø±Ø§Ø¬Ø¹Ø© Ø¥Ø¹Ø¯Ø§Ø¯ Binance Pay.",
            invalid_request: "Ø±Ù‚Ù… Ø§Ù„Ø¹Ù…Ù„ÙŠØ© Ø£Ùˆ Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø·Ù„Ø¨ ØºÙŠØ± ØµØ§Ù„Ø­Ø©Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.",
            wrong_type: "Ø§Ù„Ø¹Ù…Ù„ÙŠØ© Ù„ÙŠØ³Øª ØªØ­ÙˆÙŠÙ„ Binance Pay Ù…Ø¤Ù‡Ù„Ù‹Ø§Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.",
            outside_time_window: "ÙˆÙ‚Øª Ø§Ù„Ø¹Ù…Ù„ÙŠØ© Ø®Ø§Ø±Ø¬ Ù…Ù‡Ù„Ø© Ø§Ù„Ø¥ÙŠØ¯Ø§Ø¹Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.",
            recipient_mismatch: "Ø§Ù„Ø¹Ù…Ù„ÙŠØ© Ù„Ù… ØªØµÙ„ Ø¥Ù„Ù‰ Ù…Ø¹Ø±Ù‘Ù Binance Pay Ø§Ù„Ø®Ø§Øµ Ø¨Ø§Ù„Ø¨ÙˆØªØ› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.",
            not_incoming: "Ù„Ù… ÙŠØ³Ø¬Ù„ Binance Ø§Ù„Ø¹Ù…Ù„ÙŠØ© ÙƒØ¯ÙØ¹Ø© ÙˆØ§Ø±Ø¯Ø©Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.",
            amount_mismatch: `Ø§Ù„Ù…Ø¨Ù„Øº Ø£Ùˆ Ø§Ù„Ø¹Ù…Ù„Ø© Ù„Ø§ ÙŠØ·Ø§Ø¨Ù‚Ø§Ù† Ø§Ù„Ù…Ø·Ù„ÙˆØ¨ (${Number(session.amount).toFixed(2)} USDT)Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯.`,
        };
        if (result.status !== "confirmed")
            return send(chatId, `âš ï¸ ${validationMessages[result.status] ?? "ØªØ¹Ø°Ø± Ø§Ù„ØªØ­Ù‚Ù‚ Ù…Ù† Ø§Ù„Ø¹Ù…Ù„ÙŠØ©Ø› Ù„Ù… ÙŠÙØ¶Ù Ø£ÙŠ Ø±ØµÙŠØ¯. Ø­Ø§ÙˆÙ„ Ù„Ø§Ø­Ù‚Ù‹Ø§ Ø£Ùˆ ØªÙˆØ§ØµÙ„ Ù…Ø¹ Ø§Ù„Ø¯Ø¹Ù…."}`, rechargeCancelKeyboard());
        if (existingCryptoTransaction("binance_pay", transactionId))
            return send(chatId, "âš ï¸ Ø³Ø¨Ù‚ ØªØ³Ø¬ÙŠÙ„ Ø±Ù‚Ù… Ù‡Ø°Ù‡ Ø§Ù„Ø¹Ù…Ù„ÙŠØ© ÙˆÙ„Ø§ ÙŠÙ…ÙƒÙ† Ø§Ø­ØªØ³Ø§Ø¨Ù‡Ø§ Ù…Ø±ØªÙŠÙ†.", rechargeCancelKeyboard());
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
           ×½<ñ¼­zÊ&ŠÛ^wŠRŠRq¹q»fbœƒfbÛffƒbŸfbÇffƒb£bçb¼ƒbŸbÏb«fbŸfƒbÇfbÈƒbŸfb«fbçf+fb0ƒf#f+ffbäƒbŸbÏb«b»b¿bŸffƒff(ƒbf(ƒfbÓbŸbÜƒfb»bŸff¹q¹q»Â~GŠ7Šr#¾â<ƒffbŸbÏb«fbÏbŸbÇbŸb¨ƒb«f#bŸb×fƒfbäƒbŸfb¿bçfƒbŸffff( ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€ì)½¹ÍĞÕÉÉ•¹å¡½¥•Ì€ôìÕÉÉ•¹å}å•µ•¹}¹½ÉÑ èì½‘”è€‰eI}9=IQ ˆ°±…‰•°è€‹bÇf+bŸfƒf+fff(€¼ƒbÓfbŸfƒÂ~ûÂ~¨ˆ°Íåµ‰½°è€‹¾ŞóbĞˆô°ÕÉÉ•¹å}å•µ•¹}Í½ÕÑ èì½‘”è€‰eI}M=UQ ˆ°±…‰•°è€‹bÇf+bŸfƒf+fff(€¼ƒb³ff#b ƒÂ~ûÂ~¨ˆ°Íåµ‰½°è€‹¾Şób°ˆô°ÕÉÉ•¹å}Í…Èèì½‘”è€‰MHˆ°±…‰•°è€‹bÇf+bŸfƒbÏbçf#b¿f(ƒÂ~ãÂ~˜ˆ°Íåµ‰½°è€‹bÄ»bÌˆô°ÕÉÉ•¹å}ÕÍèì½‘”è€‰UMˆ°±…‰•°è€‹bŸfb¿f#fbŸbÄƒbŸfbfbÇf+ff(ƒÂ~ëÂ~àˆ°Íåµ‰½°è€ˆˆôôì)½¹ÍĞÉ•Á±¥•Ì€ôì¹•İ}½É‘•Èè€‹Â~øƒbŸb»b«bÄƒff#bäƒbŸfb»b¿fb¤ƒbŸffbßff#b£b¤¸ˆ°Ù¥ÉÑÕ…±}¹Õµ‰•ÉÌè€‹Â~R‹¾âgfbœƒb«f#b³b¼ƒbbÇfbŸfƒf#fff+b¤ƒb·bŸff+f/bœ¸ˆ°…µ•Ìè€‹Â~:¸ƒbŸfb«b ƒbŸbÏfƒbŸffbçb£b¤ƒf#bŸfb»b¿fb¤ƒbŸffbßff#b£b¤¸ˆ°™…Ù½É¥Ñ•Ìè€‹Šr ƒfbœƒb«f#b³b¼ƒb»b¿fbŸb¨ƒffbÛfb¤ƒfbÛbŸfb¤ƒb·b«f$ƒbŸfb‹f¸ˆ°Ñ½Á}ÕÀè€‹Â~JÌƒbŸfb«b ƒfb£fbèƒbŸfbÓb·fƒbŸffbßff#b ¸ˆ°…É‘}Ñ½Á}ÕÀè€‹Â~:|ƒbŸfb«b ƒff#bäƒbŸffbÇb¨ƒf#bŸfff+fb¤ƒbŸffbßff#b£b¤¸ˆ°Ñ•±•É…µ}…½Õ¹ÑÌè€‹Â~NÇ¾âgfbœƒb«f#b³b¼ƒbbÇfbŸfƒb·bÏbŸb£bŸb¨ƒb«f+ff+b³bÇbŸfƒb·bŸff+f/bœ¸ˆ°ÍÑ½É”è€‹Â~n4ƒbŸfb«b ƒb«fbŸb×f+fƒbŸfb£f+bäƒbf ƒbŸfbÓbÇbŸb„¸ˆ°…Á¥}­•äè€‹Â~2@ƒbbÇbÏf€½…Á¤ƒfb—b×b¿bŸbÄƒffb«bŸb´A$ƒbŸfb»bŸbÔƒb£f¸ˆ°É•™Õ¹è€‹Â~RƒbbÇbÏfƒbÇffƒbŸfbßfb ƒbf ƒbÇbŸb£bßf¸ˆ°ÑÉ…¹Í™•Èè€‹ŠS¾â<ƒbbÇbÏfƒb‹f+b¿f(ƒbŸffbÏb«b»b¿fƒf#bŸffb£fbèƒbŸffbßff#b ƒb«b·f#f+ff¸ˆ°Í•ÑÑ¥¹Ìè€‹Šjg¾â<ƒbŸb»b«bÄƒbŸfb—bçb¿bŸb¼ƒbŸfbÃf(ƒb«bÇf+b¼ƒb«bëf+f+bÇf¸ˆ°ÍÕÁÁ½ÉĞè€‹Â~:œƒbbÇbÏfƒfbÓffb«fƒbf ƒbŸbÏb«fbÏbŸbÇfƒff(ƒbÇbÏbŸfb¤ƒf#bŸb·b¿b¤¸ˆôì)™Õ¹Ñ¥½¸±•…É%¹Ñ•É…Ñ¥Ù•M•ÍÍ¥½¹Ì¡ÕÍ•É%°ÁÉ•Í•ÉÙ•MÑ½É”€ô¹Õ±°¤ì(€€€½¹ÍĞÁÉ•Í•ÉÙ•‘MÑ½É•Ì€ôÉÉ…ä¹¥ÍÉÉ…ä¡ÁÉ•Í•ÉÙ•MÑ½É”¤€üÁÉ•Í•ÉÙ•MÑ½É”€èmÁÉ•Í•ÉÙ•MÑ½É•tì(€€€™½È€¡½¹ÍĞÍ•ÍÍ¥½¹Ì½˜¥¹Ñ•É…Ñ¥Ù•M•ÍÍ¥½¹MÑ½É•Ì¤ì(€€€€€€€¥˜€ …ÁÉ•Í•ÉÙ•‘MÑ½É•Ì¹¥¹±Õ‘•Ì¡Í•ÍÍ¥½¹Ì¤¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¹Ì€ôôô‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¤ì(€€€€€€€€€€€€€€€½¹ÍĞÁ•¹‘¥¹É•‘•¹Ñ¥…±Ì€ôÍ•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€¥˜€¡Á•¹‘¥¹É•‘•¹Ñ¥…±Ì¤Á•¹‘¥¹É•‘•¹Ñ¥…±Ì¹…Á¥-•ä€ô€ˆˆì(€€€€€€€€€€€ô(€€€€€€€€€€€Í•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€ô(€€€ô(€€€…ÍÍ¥ÍÑ…¹ÑQ•áÑ!¥ÍÑ½Éä¹‘•±•Ñ”¡ÕÍ•É%¤ì)ô)…Íå¹Œ™Õ¹Ñ¥½¸‘•±•Ñ•M•¹Í¥Ñ¥Ù•É•‘•¹Ñ¥…±5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%¤ì(€€€ÑÉäìÉ•ÑÕÉ¸	½½±•…¸ ¡…İ…¥Ğ…±° ‰‘•±•Ñ•5•ÍÍ…”ˆ°ì¡…Ñ}¥è¡…Ñ%°µ•ÍÍ…•}¥èµ•ÍÍ…•%ô¤¤¹½¬¤ìô(€€€…Ñ ìÉ•ÑÕÉ¸™…±Í”ìô)ô)™Õ¹Ñ¥½¸É•‘•¹Ñ¥…±5•ÍÍ…••±•Ñ¥½¹9½Ñ”¡‘•±•Ñ•¤ì(€€€É•ÑÕÉ¸‘•±•Ñ•€ü€ˆˆ€è€‰q¹q»Šjƒ¾â<ƒffƒbb«fffƒffƒb·bÃfƒbÇbÏbŸfb«fƒb«ffbŸb›f+f/bŸblƒbŸb·bÃfƒbÇbÏbŸfb¤ƒbŸfffb«bŸb´ƒf+b¿f#f+f/bœƒffƒfbÃfƒbŸffb·bŸb¿b¯b¤¸ˆì)ô)™Õ¹Ñ¥½¸Í•ÍÍ¥½¹MÑ½É•½É…±±‰…¬¡‘…Ñ„¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰½¹Ñ•ÍÑ|ˆ¤¤É•ÑÕÉ¸m½¹Ñ•ÍÑ¹ÑÉåM•ÍÍ¥½¹Ì°½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ítì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‘•Á½Í¥Ñ}…µ½Õ¹Ñ}É•Ù¥•İ}…¹•±|ˆ¤¤É•ÑÕÉ¸‘•Á½Í¥Ñµ½Õ¹ÑI•Ù¥•İM•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹™¥Éµ}ÁÉ½Ù¥‘•É}½É‘•Èˆñğ‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Í•ÉÙ¥•}¥¹ÍÑÉÕÑ¥½¹Í|ˆ¤¤É•ÑÕÉ¸½É‘•ÉM•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}É•‘¥Ñ}ÕÉÉ•¹å|ˆ¤¤É•ÑÕÉ¸…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}½¹™¥Éµ|ˆ¤ñğ‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}…¹•±|ˆ¤¤É•ÑÕÉ¸µ…¹Õ…±¥M•ÉÙ¥••±•Ñ•M•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}ÍÑ½­}‘•±•Ñ•}½¹™¥Éµ|ˆ¤ñğ‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}ÍÑ½­}‘•±•Ñ•}…¹•±|ˆ¤¤É•ÑÕÉ¸µ…¹Õ…±MÑ½­•±•Ñ•M•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Ñ½½±}½¹™¥Éµ|ˆ¤¤É•ÑÕÉ¸Ñ½½±AÕÉ¡…Í•M•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÑÉ…¹Í™•É}ÕÉÉ•¹å|ˆ¤¤É•ÑÕÉ¸ÑÉ…¹Í™•ÉM•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„€ôôô€‰É•™Õ¹‘}½¹™¥É´ˆ¤É•ÑÕÉ¸É•™Õ¹‘M•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}Í•Ğˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}…¹•°ˆ¤É•ÑÕÉ¸‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ìì(€€€¥˜€¡l‰•µ¥¹¥}…Á¥}Í•Ğˆ°€‰•µ¥¹¥}…Á¥}…¹•°‰t¹¥¹±Õ‘•Ì¡‘…Ñ„¤¤É•ÑÕÉ¸•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}‘•ÍÑ¥¹…Ñ¥½¹}…¹•°ˆ¤É•ÑÕÉ¸Á…åµ•¹Ñ½Õ¹Ñ‘¥ÑM•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}Í•Ñ}­•äˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}Í•Ñ}ÉÁŒˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}…¹•°ˆ(€€€€€€€ñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰Í}Í•Ñ}ÉÁŒˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰Í}…¹•°ˆ¤É•ÑÕÉ¸¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ìì(€€€¥˜€¡‘…Ñ„€ôôô€‰­ÕÉ…¥µ¥}•¹Ñ•É}…µ½Õ¹Ğˆñğ‘…Ñ„€ôôô€‰­ÕÉ…¥µ¥}Á…¥ˆñğ‘…Ñ„€ôôô€‰¥É…Å}Á…¥ˆñğ‘…Ñ„€ôôô€‰‰…Í¡}ÍåÉ¥…}Á…¥ˆñğ‘…Ñ„€ôôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•É}Á…¥ˆñğ‘…Ñ„€ôôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•É}¡½½Í•}•á¡…¹”ˆñğ€½yÍ½ÕÑ¡}•á¡…¹•}q¬¼¹Ñ•ÍĞ¡‘…Ñ„¤ñğ‘…Ñ„€ôôô€‰‰¥¹…¹•}Á…¥ˆñğ‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Á…åµ•¹Ñ}Ñá¥‘|ˆ¤¤É•ÑÕÉ¸É•¡…É•M•ÍÍ¥½¹Ìì(€€€É•ÑÕÉ¸¹Õ±°ì)ô)…Íå¹Œ™Õ¹Ñ¥½¸¡…¹‘±”¡ÕÁ‘…Ñ”¤ì(€€€€¼¼ƒffbÓf#bÇbŸb¨ƒbŸfffbŸb¤ƒbŸfbçbŸb¿f+b¤ƒff+bÏb¨ƒfbÓbŸbÇfbŸb¨ƒfbÏbŸb£fb§blƒbŸffbÓbŸbÇfb¤ƒfbœƒb«f?fbÓbŒƒb—fbœ(€€€€¼¼ƒffƒb»fbŸfÁÕ‰±¥Í¡½¹Ñ•ÍÑ¹ÑÉäƒb£bçb¼ƒbÛbëbÜƒbŸffbÏb«b»b¿fƒbçff$ƒbËbÄƒbŸffbÏbŸb£fb¤ƒff(ƒbŸfb£f#b¨¸(€€€¥˜€¡ÕÁ‘…Ñ”¹¡…¹¹•±}Á½ÍĞñğÕÁ‘…Ñ”¹•‘¥Ñ•‘}¡…¹¹•±}Á½ÍĞ¤É•ÑÕÉ¸ì(€€€¥˜€¡ÕÁ‘…Ñ”¹µ•ÍÍ…”€˜˜€¡ÕÁ‘…Ñ”¹µ•ÍÍ…”¹Ñ•áĞñğÕÁ‘…Ñ”¹µ•ÍÍ…”¹½¹Ñ…ĞñğÕÁ‘…Ñ”¹µ•ÍÍ…”¹‘½Õµ•¹ĞñğÕÁ‘…Ñ”¹µ•ÍÍ…”¹Á¡½Ñ¼¤¤ì(€€€€€€€½¹ÍĞµ•ÍÍ…”€ôÕÁ‘…Ñ”¹µ•ÍÍ…”ì(€€€€€€€½¹ÍĞ¡…Ñ%€ô9Õµ‰•È¡µ•ÍÍ…”¹¡…Ğ¹¥¤ì(€€€€€€€½¹ÍĞÕÍ•É%€ô9Õµ‰•È¡µ•ÍÍ…”¹™É½´ü¹¥€üü¡…Ñ%¤ì(€€€€€€€½¹ÍĞÑ•áĞ€ôÑåÁ•½˜µ•ÍÍ…”¹Ñ•áĞ€ôôô€‰ÍÑÉ¥¹œˆ€üµ•ÍÍ…”¹Ñ•áĞ¹ÑÉ¥´ ¤€èÑåÁ•½˜µ•ÍÍ…”¹…ÁÑ¥½¸€ôôô€‰ÍÑÉ¥¹œˆ€üµ•ÍÍ…”¹…ÁÑ¥½¸¹ÑÉ¥´ ¤€è€ˆˆì(€€€€€€€¥˜€¡½É‘•ÉÍ¡…¹¹•±5•ÍÍ…•M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤ñğ9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤ì(€€€€€€€€€€€€€€€½É‘•ÉÍ¡…¹¹•±5•ÍÍ…•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Â~RHƒb—bÇbÏbŸfƒbŸfbÇbÏbŸb›fƒfffbŸb¤ƒbŸfbßfb£f+bŸb¨ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffƒbŸfb»bŸbÔƒffbÜ¸ˆ¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€ ½yp½…¹•° üémqİt¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì(€€€€€€€€€€€€€€€½É‘•ÉÍ¡…¹¹•±5•ÍÍ…•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šrƒb«fƒb—fbëbŸb„ƒb—bÇbÏbŸfƒbŸfbÇbÏbŸfb¤¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡Ñ•áĞ¹ÍÑ…ÉÑÍ]¥Ñ  ˆ¼ˆ¤¤½É‘•ÉÍ¡…¹¹•±5•ÍÍ…•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€¥˜€ …Ñ•áĞ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbÇbÏbŸfb¤ƒfb×f+b¤¸ƒbbÇbÏf€½…¹•°ƒffb—fbëbŸb„¸ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ø€ĞÀäØ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfbÇbÏbŸfb¤ƒbbßf#fƒffƒb·b¼ƒb«f+ff+b³bÇbŸf€ ĞÀäØƒb·bÇff/bœ¤¸ƒbŸb»b«b×bÇfbœƒb¯fƒbbçb¼ƒbŸfb—bÇbÏbŸfb0ƒbf €½…¹•°ƒffb—fbëbŸb„¸ˆ¤ì(€€€€€€€€€€€€€€€¥˜€ …½É‘•ÉÍ¡…¹¹•±%¤ì(€€€€€€€€€€€€€€€€€€€½É‘•ÉÍ¡…¹¹•±5•ÍÍ…•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffbŸb¤ƒbŸfbßfb£f+bŸb¨ƒbëf+bÄƒffbçfGfb¤ƒbf ƒbëf+bÄƒfbÛb£f#bßb¤¸ƒbŸbÛb£bßfbœƒffƒb—bçb¿bŸb¼ƒffbŸb¤ƒbŸfbßfb£bŸb¨ƒbf#ff/bœ¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€½É‘•ÉÍ¡…¹¹•±5•ÍÍ…•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥Ğ…±° ‰Í•¹‘5•ÍÍ…”ˆ°ì¡…Ñ}¥è½É‘•ÉÍ¡…¹¹•±%°Ñ•áĞ°±¥¹­}ÁÉ•Ù¥•İ}½ÁÑ¥½¹Ìèì¥Í}‘¥Í…‰±•èÑÉÕ”ôô¤ì(€€€€€€€€€€€€€€€¥˜€ …É•ÍÕ±Ğ¹½¬¤ì(€€€€€€€€€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰5…¹Õ…°½É‘•ÉÌµ¡…¹¹•°µ•ÍÍ…”™…¥±•èˆ°É•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠv0ƒffƒb«f?bÇbÏfƒbŸfbÇbÏbŸfb¤ƒb—ff$ƒffbŸb¤ƒbŸfbßfb£f+bŸb¨¸ƒbÇb¼ƒb«f+ff+b³bÇbŸfè€‘í•Í…Á•!Ñµ°¡É•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‹bëf+bÄƒfbçbÇf#fˆ¥õ€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒbf?bÇbÏfb¨ƒbÇbÏbŸfb«fƒb—ff$ƒffbŸb¤ƒbŸfbßfb£f+bŸb¨€ñ½‘”ø‘í•Í…Á•!Ñµ°¡½É‘•ÉÍ¡…¹¹•±Q…É•Ğ¥ôğ½½‘”øƒffbÜ¹€¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€¥˜€¡…ÍÍ¥ÍÑ…¹ÑQ•áÑM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤€˜˜€½yp½…¹•° üéqÜ¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì…ÍÍ¥ÍÑ…¹ÑQ•áÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì…ÍÍ¥ÍÑ…¹ÑQ•áÑ!¥ÍÑ½Éä¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹ŠrƒbŸfb«fb¨ƒfb·bŸb¿b¯b¤ƒbŸffbÏbŸbçb¼¸ƒf+ffffƒfb«b·fƒfb³b¿b¿f/bœƒffƒbËbÄƒ
¯fbÏbŸbçb¿fƒbŸfbÃff+
ì¸ˆ¤ìô(€€€€€€€¥˜€¡•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤€˜˜€½yp½…¹•° üéqÜ¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šrƒb«fƒb—fbëbŸb„ƒb—b¿b»bŸfƒffb«bŸb´•µ¥¹¤¸ˆ°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ìô(€€€€€€€¥˜€¡…ÍÍ¥ÍÑ…¹ÑQ•áÑM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤€˜˜Ñ•áĞ€˜˜€…Ñ•áĞ¹ÍÑ…ÉÑÍ]¥Ñ  ˆ¼ˆ¤¤É•ÑÕÉ¸…¹Íİ•ÉÍÍ¥ÍÑ…¹ÑQ•áĞ¡¡…Ñ%°ÕÍ•É%°Ñ•áĞ¤ì(€€€€€€€¥˜€¡ÕÉÉ•¹å‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤€˜˜€½yp½…¹•° üéqÜ¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ìÕÉÉ•¹å‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹b«fƒb—fbëbŸb„ƒb«bçb¿f+fƒbŸfbçffb¤¸ˆ°ÕÍÑ½µÕÉÉ•¹¥•Í‘µ¥¹-•å‰½…É ¤¤ìô(€€€€€€€¥˜€¡ÕÉÉ•¹å‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€ …¥Í‘µ¥¸¡ÕÍ•É%¤ñğ¡…Ñ%€„ôôÕÍ•É%¤ìÕÉÉ•¹å‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹b—b¿bŸbÇb¤ƒbŸfbçffbŸb¨ƒfb«bŸb·b¤ƒfffbÓbÇff+fƒbçb£bÄƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ìô(€€€€€€€€€€€½¹ÍĞmÉ…İ½‘”°É…İ1…‰•°°É…İMåµ‰½°°É…İI…Ñ•t€ôÑ•áĞ¹ÍÁ±¥Ğ ‰ğˆ¤¹µ…À¡Á…ÉĞ€ôøÁ…ÉĞ¹ÑÉ¥´ ¤¤ì(€€€€€€€€€€€½¹ÍĞ½‘”€ôMÑÉ¥¹œ¡É…İ½‘”€üü€ˆˆ¤¹Ñ½UÁÁ•É…Í” ¤ì½¹ÍĞÕÍ‘I…Ñ”€ô9Õµ‰•È¡É…İI…Ñ”¤ì(€€€€€€€€€€€½¹ÍĞÉ•Í•ÉÙ•€ô¹•ÜM•Ğ¡l‰UMˆ°€‰MHˆ°€‰eI}9=IQ ˆ°€‰eI}M=UQ ‰t¤ì(€€€€€€€€€€€¥˜€ „½ymµhÀ´å}uìÌ°ÄÁô¼¹Ñ•ÍĞ¡½‘”¤ñğÉ•Í•ÉÙ•¹¡…Ì¡½‘”¤ñğ€…É…İ1…‰•°ñğÉ…İ1…‰•°¹±•¹Ñ €ø€ÌÈñğ€…É…İMåµ‰½°ñğÉ…İMåµ‰½°¹±•¹Ñ €ø€àñğ€…9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÕÍ‘I…Ñ”¤ñğÕÍ‘I…Ñ”€ğô€ÀñğÕÍ‘I…Ñ”€ø€Å”ä¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹bŸfb£f+bŸfbŸb¨ƒbëf+bÄƒb×b·f+b·b¤¸ƒbbÇbÏfèƒbÇfbÈƒbŸfbçffb¤ğƒbŸbÏfƒbŸfbçffb¤ğƒbŸfbÇfbÈğƒbçb¿b¼ƒbŸff#b·b¿bŸb¨ƒffbŸb£fƒb¿f#fbŸbÄƒf#bŸb·b¼¸ƒfb¯bŸfèğƒb¿bÇffƒb—fbŸbÇbŸb«f(ğƒb¼»b”ğ€Ì¸ØÜˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÕÉÉ•¹å}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€€€€€€€€€½¹ÍĞ•á¥ÍÑ¥¹œ€ôÍÑ½É”¹ÕÍÑ½µÕÉÉ•¹¥•Ì¹™¥¹¡¥Ñ•´€ôøMÑÉ¥¹œ¡¥Ñ•´¹½‘”¤¹Ñ½UÁÁ•É…Í” ¤€ôôô½‘”¤ì(€€€€€€€€€€€½¹ÍĞ•¹ÑÉä€ôì½‘”°±…‰•°èÉ…İ1…‰•°°Íåµ‰½°èÉ…İMåµ‰½°°ÕÍ‘I…Ñ”ôì(€€€€€€€€€€€¥˜€¡•á¥ÍÑ¥¹œ¤=‰©•Ğ¹…ÍÍ¥¸¡•á¥ÍÑ¥¹œ°•¹ÑÉä¤ì•±Í”ÍÑ½É”¹ÕÍÑ½µÕÉÉ•¹¥•Ì¹ÁÕÍ ¡•¹ÑÉä¤ì(€€€€€€€€€€€ÕÉÉ•¹å‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÍ…Ù” ¤ì(€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒb«fƒb·fbà€‘í•¹ÑÉä¹±…‰•±ôèƒff€Äƒb¿f#fbŸbÄ€ô€‘í™½Éµ…Ñ9Õµ‰•È¡ÕÍ‘I…Ñ”°€Ğ¥ô€‘í•¹ÑÉä¹Íåµ‰½±ô¹€°ÕÍÑ½µÕÉÉ•¹¥•Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€½¹ÍĞİ…Í½¹Ñ•ÍÑM•ÍÍ¥½¸€ô½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤ñğ½¹Ñ•ÍÑ¹ÑÉåM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤ì(€€€€€€€¥˜€¡Ñ•áĞ¹ÍÑ…ÉÑÍ]¥Ñ  ˆ¼ˆ¤¤±•…É%¹Ñ•É…Ñ¥Ù•M•ÍÍ¥½¹Ì¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞÕÉÉ•¹ÑUÍ•È€ô•ÑUÍ•È¡ÕÍ•É%°µ•ÍÍ…”¹™É½´¤ì(€€€€€€€¥˜€¡ÍÕÁÁ½ÉÑ‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€ …¥Í‘µ¥¸¡ÕÍ•É%¤ñğ¡…Ñ%€„ôôÕÍ•É%¤ìÍÕÁÁ½ÉÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹b«bçb¿f+fƒb·bÏbŸb ƒbŸfb¿bçfƒfb«bŸb´ƒfffbÓbÇff+fƒbçb£bÄƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ìô(€€€€€€€€€€€¥˜€ ½yp½…¹•° üéqÜ¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ìÍÕÁÁ½ÉÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹b«fƒb—fbëbŸb„ƒb«bçb¿f+fƒb·bÏbŸb ƒbŸfb¿bçf¸ˆ¤ìô(€€€€€€€€€€€½¹ÍĞ…¹‘¥‘…Ñ”€ôÑ•áĞ¹É•Á±…” ½y ¼°€ˆˆ¤¹ÑÉ¥´ ¤ì(€€€€€€€€€€€¥˜€ „½ymµi„µèÀ´å}uìÔ°ÌÉô¼¹Ñ•ÍĞ¡…¹‘¥‘…Ñ”¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹bbÇbÏfƒbŸbÏfƒfbÏb«b»b¿fƒb«f+ff+b³bÇbŸfƒb×b·f+b·f/bœ€£ff€Ôƒb—ff$€ÌÈƒb·bÇff/bœƒbf ƒbÇfff/bœƒbf ƒbÓbÇbßb¤ƒbÏfff+b¤¤¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕÁÁ½ÉÑ}…½Õ¹Ñ}…¹•°ˆõutô¤ì(€€€€€€€€€€€ÍÕÁÁ½ÉÑUÍ•É¹…µ”€ô…¹‘¥‘…Ñ”ìÍÕÁÁ½ÉÑUÉ°€ô¡ÑÑÁÌè¼½Ğ¹µ”¼‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€ì…•ÍÍ½¹™¥œ¹ÍÕÁÁ½ÉÑUÍ•É¹…µ”€ô…¹‘¥‘…Ñ”ìİÉ¥Ñ•¥±•Må¹Œ¡…•ÍÍ½¹™¥A…Ñ °€‘í)M=8¹ÍÑÉ¥¹¥™ä¡…•ÍÍ½¹™¥œ°¹Õ±°°€È¥õq¹€°€‰ÕÑ˜àˆ¤ìÍÕÁÁ½ÉÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒb«fƒb·fbàƒb·bÏbŸb ƒbŸfb¿bçfè ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€¤ì(€€€€€€€ô(€€€€€€€¥˜€ ½yp½…¹•° üéqÜ¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤€˜˜İ…Í½¹Ñ•ÍÑM•ÍÍ¥½¸¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šrƒb«fƒb—fbëbŸb„ƒb³fbÏb¤ƒbŸffbÏbŸb£fb¤¸ˆ°½¹Ñ•ÍÑUÍ•É-•å‰½…É ¤¤ì(€€€€€€€¥˜€ ½yp¼ üé…Á¥ñ…Á¥­•åñ…Á¥}­•ä¤ üéqÜ¬¤ü üéqÍğ¤½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì(€€€€€€€€€€€¥˜€¡…•ÍÍ½¹™¥œ¹±½¥¸ü¹•¹…‰±•€ôôô™…±Í”€˜˜€…¥Í‘µ¥¸¡ÕÍ•É%¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Â~j¬ƒb«bÏb³f+fƒbŸfb¿b»f#fƒb—ff$ƒbŸfb£f#b¨ƒfbëffƒb·bŸff+f/bœ¸ˆ¤ì(€€€€€€€€€€€¥˜€ „¡…İ…¥Ğ¥ÍMÕ‰ÍÉ¥‰•¡ÕÍ•É%¤¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°ÍÕ‰ÍÉ¥ÁÑ¥½¹5•ÍÍ…” ¤°µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹-•å‰½…É ¤¤ì(€€€€€€€€€€€¥˜€¡É•ÅÕ¥É•A¡½¹•=¹1½¥¸€˜˜€…ÕÉÉ•¹ÑUÍ•È¹Á¡½¹•Y•É¥™¥•¤ì(€€€€€€€€€€€€€€€½¹ÍĞ•áÁ•Ñ•€ôMÑÉ¥¹œ¡5…Ñ ¹™±½½È¡5…Ñ ¹É…¹‘½´ ¤€¨€Ô¤€¬€Ä¤ì(€€€€€€€€€€€€€€€Á•¹‘¥¹A¡½¹•Y•É¥™¥…Ñ¥½¸¹Í•Ğ¡ÕÍ•É%°ìÁ…å±½…è¹Õ±°°•áÁ•Ñ•ô¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°Á¡½¹•Y•É¥™¥…Ñ¥½¹5•ÍÍ…”¡•áÁ•Ñ•¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€É•ÑÕÉ¸Í¡½İM•±™M•ÉÙ¥•I•Í•±±•ÉÁ¥-•ä¡¡…Ñ%°ÕÍ•É%¤ì(€€€€€€€ô(€€€€€€€¥˜€¡½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …¥Í‘µ¥¸¡ÕÍ•É%¤¤ì½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸ìô(€€€€€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbfffƒb—bçb¿bŸb¼ƒbŸffbÏbŸb£fb¤ƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ¤ì(€€€€€€€€€€€¥˜€ …Ñ•áĞ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸffbÔƒbŸffbßff#b ƒbf ƒbfbëf@ƒbŸfbçfff+b¤ƒffƒbŸfbËbÄ¸ˆ¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰¡…¹¹•°ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ğ€ôÁ…ÉÍ•½¹Ñ•ÍÑ¡…¹¹•±Q…É•Ğ¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€¥˜€ …Ñ…É•Ğ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb×f+bëb¤ƒbŸfffbŸb¤ƒbëf+bÄƒb×b·f+b·b¤¸ƒffbŸb¤ƒbçbŸfb¤è¡…¹¹•°ƒbf ¡ÑÑÁÌè¼½Ğ¹µ”½¡…¹¹•°¸ƒffbŸb¤ƒb»bŸb×b¤è€´ÄÀÀÄÈÌĞÔØÜàäÀğ¡ÑÑÁÌè¼½Ğ¹µ”¼­¥¹Ù¥Ñ•1¥¹¬ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€€€€€€€€€€€€€¥˜€¡ÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ¹±•¹Ñ €˜˜Ñ…É•Ğ¹¡…¹¹•±%€„ôôÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±%¤ì½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb«f#b³b¼ƒfb«bŸb›b°ƒfb·ff#bãb¤ƒff(ƒbŸffbÏbŸb£fb¤ƒbŸfb·bŸff+b¤¸ƒbŸb£b¿bŒƒfbÏbŸb£fb¤ƒb³b¿f+b¿b¤ƒf#b×ffGbÄƒbŸffb«bŸb›b°ƒbf#ff/bœƒfb£fƒb«bëf+f+bÄƒbŸfffbŸb¤¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ìô(€€€€€€€€€€€€€€€½¹ÍĞÁÉ•Ù¥½ÕÌ€ôì¡…¹¹•±%èÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±%°¡…¹¹•±UÉ°èÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±UÉ°°¡…¹¹•±9Õµ•É¥%èÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±9Õµ•É¥%°…Ñ¥Ù”èÍÑ½É”¹½¹Ñ•ÍĞ¹…Ñ¥Ù”ôì(€€€€€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±%€ôÑ…É•Ğ¹¡…¹¹•±%ì(€€€€€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±UÉ°€ôÑ…É•Ğ¹¡…¹¹•±UÉ°ì(€€€€€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±9Õµ•É¥%€ô¹Õ±°ì(€€€€€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹…Ñ¥Ù”€ô™…±Í”ì(€€€€€€€€€€€€€€€ÑÉäìÍ…Ù” ¤ìô(€€€€€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€€€€€=‰©•Ğ¹…ÍÍ¥¸¡ÍÑ½É”¹½¹Ñ•ÍĞ°ÁÉ•Ù¥½ÕÌ¤ì(€€€€€€€€€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰½¹Ñ•ÍĞ¡…¹¹•°Í•ÑÑ¥¹Ì½Õ±¹½Ğ‰”Í…Ù•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰ÍÑ½É…”•ÉÉ½Èˆ¤ì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šv0ƒb«bçbÃbÄƒb·fbàƒb—bçb¿bŸb¼ƒbŸfffbŸb¤¸ƒb·bŸf#fƒfbÇb¤ƒbb»bÇf$¸ˆ¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«fƒb·fbàƒffbŸb¤ƒbŸffbÏbŸb£fb¤è€‘í•Í…Á•!Ñµ°¡Ñ…É•Ğ¹¡…¹¹•±%¥õq¹q»bbÛfƒbŸfb£f#b¨ƒfbÓbÇff/bœƒb£b×fbŸb·f+b¤ƒfbÓbÄƒbŸfbÇbÏbŸb›fƒb¯fƒbŸbÛbëbÜƒ
¯b«bÓbëf+fƒbŸffbÏbŸb£fb§
ì¹€°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰Ñ¥Ñ±”ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÌñğÑ•áĞ¹±•¹Ñ €ø€ØÀñğ€½mqÉq¹t¼¹Ñ•ÍĞ¡Ñ•áĞ¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏff/bœƒff€Ìƒb—ff$€ØÀƒb·bÇff/bœƒff(ƒbÏbßbÄƒf#bŸb·b¼¸ˆ¤ì(€€€€€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹Ñ¥Ñ±”€ôÑ•áĞì(€€€€€€€€€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šrƒb«fƒb«b·b¿f+b¬ƒbŸbÏfƒbŸffbÏbŸb£fb¤¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÁÉ¥é”ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ø€ÌÀÀ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒf+b³b ƒbfbœƒf+b«b³bŸf#bÈƒf#b×fƒbŸfb³bŸb›bËb¤€ÌÀÀƒb·bÇf¸ˆ¤ì(€€€€€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹ÁÉ¥é•Q•áĞ€ô€½x üëb£b¿f#fófbœƒf+f#b³b½ñ¹½¹•ñ¹¼¤½¤¹Ñ•ÍĞ¡Ñ•áĞ¤€ü€ˆˆ€èÑ•áĞì(€€€€€€€€€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«f€‘íÍÑ½É”¹½¹Ñ•ÍĞ¹ÁÉ¥é•Q•áĞ€ü€‹b·fbàˆ€è€‹b—bËbŸfb¤‰ôƒf#b×fƒbŸfb³bŸb›bËb¤¹€°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰‘•±•Ñ•}¹…µ”ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ¹••‘±”€ô¹½Éµ…±¥é•½¹Ñ•ÍÑ9…µ”¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€¥˜€¡¹••‘±”¹±•¹Ñ €ğ€È¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfb«b ƒb·bÇff+fƒbçff$ƒbŸfbffƒffƒbŸbÏfƒbŸffb«bÏbŸb£f¸ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞµ…Ñ¡•Ì€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ¹™¥±Ñ•È¡¥Ñ•´€ôø¹½Éµ…±¥é•½¹Ñ•ÍÑ9…µ”¡¥Ñ•´¹¹…µ”¤¹¥¹±Õ‘•Ì¡¹••‘±”¤¤ì(€€€€€€€€€€€€€€€¥˜€ …µ…Ñ¡•Ì¹±•¹Ñ ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šv0ƒffƒbb³b¼ƒfb«bÏbŸb£ff/bœƒb£fbÃbœƒbŸfbŸbÏf¸ƒb³bÇfGb ƒfb«bŸb£b¤ƒbŸfbŸbÏfƒfbŸfff/bœƒbf ƒb³bËb‡f/bœƒfff+bËf/bœƒfff¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞ•á…Ğ€ôµ…Ñ¡•Ì¹™¥±Ñ•È¡¥Ñ•´€ôø¹½Éµ…±¥é•½¹Ñ•ÍÑ9…µ”¡¥Ñ•´¹¹…µ”¤€ôôô¹••‘±”¤ì(€€€€€€€€€€€€€€€¥˜€¡•á…Ğ¹±•¹Ñ €ôôô€Ä¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁ…ÉÑ¥¥Á…¹Ğ€ô•á…ÑlÁtì(€€€€€€€€€€€€€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰‘•±•Ñ•}½¹™¥É´ˆ°Á…ÉÑ¥¥Á…¹Ñ%èÁ…ÉÑ¥¥Á…¹Ğ¹¥°Á…ÉÑ¥¥Á…¹ÑUÍ•É%èÁ…ÉÑ¥¥Á…¹Ğ¹ÕÍ•É%°É•…Ñ•‘ĞèÁ…ÉÑ¥¥Á…¹Ğ¹É•…Ñ•‘Ğô¤ì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒb«bff+b¼ƒb·bÃfƒbŸffb«bÏbŸb£fb}q¹q»Â~FƒbŸfbŸbÏfè€‘í•Í…Á•!Ñµ°¡Á…ÉÑ¥¥Á…¹Ğ¹¹…µ”¥õq»Â~PƒbÇffƒbŸffbÓbŸbÇfb¤è€Œ‘íÁ…ÉÑ¥¥Á…¹Ğ¹¥‘õq»Â~F4ƒbŸfbb×f#bŸb¨è€‘í9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ğ¹Ù½Ñ•Ì¤ñğ€Áõq¹q»bÏf+f?b·bÃfƒffƒbŸffbŸb›fb§b0ƒf#b«b£ff$ƒbb×f#bŸb«fƒbëf+bÄƒfb·b«bÏb£b¤¸ƒbb×b·bŸb ƒbŸfbb×f#bŸb¨ƒbŸfbÏbŸb£fb¤ƒffƒf+bÏb«bßf+bçf#bœƒb—bçbŸb¿b¤ƒbŸfb«b×f#f+b¨¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~^Dƒb«bff+b¼ƒbŸfb·bÃfˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}‘•±•Ñ•}‘¼ˆõt°mìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰‘•±•Ñ•}Á¥¬ˆì(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹µ…Ñ¡¥¹%‘Ì€ôµ…Ñ¡•Ì¹Í±¥” À°€ÈÀ¤¹µ…À¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞ‰ÕÑÑ½¹Ì€ôµ…Ñ¡•Ì¹Í±¥” À°€ÈÀ¤¹µ…À¡¥Ñ•´€ôømìÑ•áĞè€Œ‘í¥Ñ•´¹¥‘ô€‘íMÑÉ¥¹œ¡¥Ñ•´¹¹…µ”¤¹Í±¥” À°€ÌØ¥ôƒŠP€‘í9Õµ‰•È¡¥Ñ•´¹Ù½Ñ•Ì¤ñğ€Áôƒb×f#b©€°…±±‰…­}‘…Ñ„è½¹Ñ•ÍÑ}…‘µ¥¹}‘•±•Ñ•}Í•±•Ñ|‘í¥Ñ•´¹¥‘õ€õt¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒÂ~R8ƒf#b³b¿b¨€‘íµ…Ñ¡•Ì¹±•¹Ñ¡ôƒfb«f+b³b¤‘íµ…Ñ¡•Ì¹±•¹Ñ €ø€ÈÀ€ü€ˆ€£bf#f€ÈÀ¤ˆ€è€ˆ‰ô¸ƒbŸb»b«bÄƒbŸffb«bÏbŸb£fƒbŸfffb×f#b¼ƒb£bŸfbŸbÏfƒf#bçb¿b¼ƒbb×f#bŸb«fé€°ì¥¹±¥¹•}­•å‰½…Éèl¸¸¹‰ÕÑÑ½¹Ì°mìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€ô(€€€€€€€¥˜€¡½¹Ñ•ÍÑ¹ÑÉåM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏfƒbŸffbÓbŸbÇfb¤ƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ¤ì(€€€€€€€€€€€¥˜€ …Ñ•áĞ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏff/bœƒfb×f+f/bœƒfffbÓbŸbÇfb¤¸ˆ¤ì(€€€€€€€€€€€¥˜€ …ÍÑ½É”¹½¹Ñ•ÍĞ¹…Ñ¥Ù”¤ì½¹Ñ•ÍÑ¹ÑÉåM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Š>àƒbŸffbÏbŸb£fb¤ƒfb«f#ffb¤ƒb·bŸff+f/bŸb0ƒffƒb«f?bÇbÏfƒbŸffbÓbŸbÇfb¤¸ˆ°½¹Ñ•ÍÑUÍ•É-•å‰½…É¡™…±Í”¤¤ìô(€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹±•¹Ñ €ø€ÔÀñğ€½mqÉq¹t¼¹Ñ•ÍĞ¡Ñ•áĞ¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏff/bœƒffƒb·bÇff+fƒb—ff$€ÔÀƒb·bÇff/bœƒff(ƒbÏbßbÄƒf#bŸb·b¼¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…¹•±}•¹ÑÉäˆõutô¤ì(€€€€€€€€€€€¥˜€ „¡…İ…¥Ğ¥ÍMÕ‰ÍÉ¥‰•¡ÕÍ•É%¤¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°ÍÕ‰ÍÉ¥ÁÑ¥½¹5•ÍÍ…” ¤°µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹-•å‰½…É ¤¤ì(€€€€€€€€€€€½¹ÍĞµ•µ‰•ÉÍ¡¥À€ô…İ…¥Ğ½¹Ñ•ÍÑ5•µ‰•ÉÍ¡¥ÁMÑ…ÑÕÌ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …µ•µ‰•ÉÍ¡¥À¹½¬ñğ€…µ•µ‰•ÉÍ¡¥À¹©½¥¹•¤ì(€€€€€€€€€€€€€€€½¹Ñ•ÍÑ¹ÑÉåM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒÂ~Nˆƒf+b³b ƒbfƒb«b£ff$ƒfbÓb«bÇff/bœƒff(ƒffbŸb¤ƒbŸffbÏbŸb£fb¤ƒb·b«f$ƒb«f?bÏb³fƒbŸffbÓbŸbÇfb¤¸‘íµ•µ‰•ÉÍ¡¥À¹‘•ÍÉ¥ÁÑ¥½¸€üq¹q¸‘í•Í…Á•!Ñµ°¡µ•µ‰•ÉÍ¡¥À¹‘•ÍÉ¥ÁÑ¥½¸¥õ€€è€ˆ‰õ€°½¹Ñ•ÍÑ)½¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÁÕ‰±¥Í¡½¹Ñ•ÍÑ¹ÑÉä¡ÕÍ•É%°Ñ•áĞ¹ÑÉ¥´ ¤¤ì(€€€€€€€€€€€½¹Ñ•ÍÑ¹ÑÉåM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …É•ÍÕ±Ğ¹½¬¤ì(€€€€€€€€€€€€€€€¥˜€¡É•ÍÕ±Ğ¹•á¥ÍÑ¥¹œ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÕÉ°€ô½¹Ñ•ÍÑA…ÉÑ¥¥Á…¹ÑA•Éµ…±¥¹¬¡ÍÑ½É”¹½¹Ñ•ÍĞ°É•ÍÕ±Ğ¹Á…ÉÑ¥¥Á…¹Ğü¹µ•ÍÍ…•%¤ì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒbfb¨ƒfbÏb³fƒb£bŸffbçfƒb£bŸbÏf€‘í•Í…Á•!Ñµ°¡É•ÍÕ±Ğ¹Á…ÉÑ¥¥Á…¹Ğü¹¹…µ”€üü€‹fbÓbŸbÇfˆ¥ô¸‘íÕÉ°€üq»Â~R\ƒbÇbŸb£bÜƒfbÓbŸbÇfb«fè€‘íÕÉ±õ€€è€ˆ‰õ€°½¹Ñ•ÍÑUÍ•É-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠv0ƒb«bçbÃbÄƒfbÓbÄƒfbÓbŸbÇfb«f¹q¹q¸‘í•Í…Á•!Ñµ°¡É•ÍÕ±Ğ¹•ÉÉ½È€üü€‹b»bßbŒƒbëf+bÄƒfbçbÇf#fˆ¥õ€°½¹Ñ•ÍÑUÍ•É-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒÂ~:$ƒb«fƒb«bÏb³f+ffƒff(ƒfbÏbŸb£fb¤€‘í•Í…Á•!Ñµ°¡ÍÑ½É”¹½¹Ñ•ÍĞ¹Ñ¥Ñ±”¥ôƒb£bŸbÏfè€‘í•Í…Á•!Ñµ°¡É•ÍÕ±Ğ¹Á…ÉÑ¥¥Á…¹Ğ¹¹…µ”¥ô¸‘íÉ•ÍÕ±Ğ¹±¥¹¬€üq¹q»Â~R\ƒbÇbŸb£bÜƒffbÓf#bÇfƒffbÓbŸbÇfb«fƒfbäƒbb×b¿fbŸb›féq¸‘íÉ•ÍÕ±Ğ¹±¥¹­õ€€è€ˆ‰õq¹q»f+fffƒfffƒfbÏb«b»b¿fƒbŸfb«b×f#f+b¨ƒfbÇb¤ƒf#bŸb·b¿b¤ƒffbÜ¹€°ì¥¹±¥¹•}­•å‰½…Éèl¸¸¸¡É•ÍÕ±Ğ¹±¥¹¬€ümmìÑ•áĞè€‹Â~NŒƒfb«b´ƒffbÓf#bÄƒbŸffbÓbŸbÇfb¤ˆ°ÕÉ°èÉ•ÍÕ±Ğ¹±¥¹¬õut€èmt¤°mìÑ•áĞè€‹Â~N(ƒfbŸb›fb¤ƒbŸffb«b×b¿bÇf+fˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}±•…‘•É‰½…Éˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€€€€€ô(€€€€€€€¥˜€¡‘•Á½Í¥Ñµ½Õ¹ÑI•Ù¥•İM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô‘•Á½Í¥Ñµ½Õ¹ÑI•Ù¥•İM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …¥Í‘µ¥¸¡ÕÍ•É%¤¤ì‘•Á½Í¥Ñµ½Õ¹ÑI•Ù¥•İM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸ìô(€€€€€€€€€€€¥˜€¡¡…Ñ%€„ôôÍ•ÍÍ¥½¸¹¡…Ñ%¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfb£fbèƒbŸfbÏfb¼ƒff(ƒffbÌƒfb·bŸb¿b¯b¤ƒfbÇbŸb³bçb¤ƒbßfb ƒbŸfbÓb·f¸ˆ¤ì(€€€€€€€€€€€½¹ÍĞÉ•ÅÕ•ÍĞ€ôÍÑ½É”¹‘•Á½Í¥ÑI•ÅÕ•ÍÑÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôô9Õµ‰•È¡Í•ÍÍ¥½¸¹É•ÅÕ•ÍÑ%¤¤ì(€€€€€€€€€€€¥˜€ …É•ÅÕ•ÍĞñğÉ•ÅÕ•ÍĞ¹ÍÑ…ÑÕÌ€„ôô€‰Á•¹‘¥¹œˆ¤ì(€€€€€€€€€€€€€€€‘•Á½Í¥Ñµ½Õ¹ÑI•Ù¥•İM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡Í•ÍÍ¥½¸¹¡…Ñ%°Í•ÍÍ¥½¸¹µ•ÍÍ…•%°€‹Šç¾â<ƒffƒf+bçb¼ƒbßfb ƒbŸfbÓb·fƒb£bŸfb«bãbŸbÄƒbŸffbÇbŸb³bçb§blƒffƒf+f?ffbÀƒbŸbçb«fbŸb¼ƒb³b¿f+b¼¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€½¹ÍĞÉ••¥ÁÑµ½Õ¹Ğ€ôÁ…ÉÍ•I••¥ÁÑµ½Õ¹Ğ¡Ñ•áĞ¤ì(€€€€€€€€€€€¥˜€¡É••¥ÁÑµ½Õ¹Ğ€ôôô¹Õ±°¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffƒbfffƒbŸffb£fbè¸ƒbbÇbÏfƒbŸfbÇffƒbŸfbãbŸfbÄƒff(ƒbŸfbÏfb¼ƒffbßb0ƒfb¯f€ÄÀÀƒbf €ÄÀÀ¸ÔÀ¸ƒf+ffffƒb—b¿b»bŸfƒbbÇfbŸfƒbçbÇb£f+b¤ƒbf+bÛf/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ƒbŸfb«b·ffˆ°…±±‰…­}‘…Ñ„è‘•Á½Í¥Ñ}…µ½Õ¹Ñ}É•Ù¥•İ}…¹•±|‘íÉ•ÅÕ•ÍĞ¹¥‘õ€õutô¤ì(€€€€€€€€€€€½¹ÍĞ½µÁ…É¥Í½¸€ô½µÁ…É•I••¥ÁÑµ½Õ¹Ğ¡É•ÅÕ•ÍĞ¹…µ½Õ¹Ğ°É••¥ÁÑµ½Õ¹Ğ¤ì(€€€€€€€€€€€‘•Á½Í¥Ñµ½Õ¹ÑI•Ù¥•İM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÅÕ•ÍĞ¹É••¥ÁÑµ½Õ¹Ğ€ô½µÁ…É¥Í½¸¹É••¥ÁÑµ½Õ¹Ğì(€€€€€€€€€€€É•ÅÕ•ÍĞ¹É••¥ÁÑµ½Õ¹ÑY•É¥™¥•€ô½µÁ…É¥Í½¸¹µ…Ñ¡•Ìì(€€€€€€€€€€€É•ÅÕ•ÍĞ¹É••¥ÁÑµ½Õ¹ÑY•É¥™¥•‘	ä€ôÕÍ•É%ì(€€€€€€€€€€€É•ÅÕ•ÍĞ¹É••¥ÁÑµ½Õ¹ÑY•É¥™¥•‘Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€€€€€¥˜€ …½µÁ…É¥Í½¸¹µ…Ñ¡•Ì¤ì(€€€€€€€€€€€€€€€É•ÅÕ•ÍĞ¹ÍÑ…ÑÕÌ€ô€‰É•©•Ñ•ˆì(€€€€€€€€€€€€€€€É•ÅÕ•ÍĞ¹É•Ù¥•İ•‘Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€€€€€€€€€É•ÅÕ•ÍĞ¹É•Ù¥•İ•‘	ä€ôÕÍ•É%ì(€€€€€€€€€€€€€€€É•ÅÕ•ÍĞ¹É•©•Ñ¥½¹I•…Í½¸€ô€‰…µ½Õ¹Ñ}µ¥Íµ…Ñ ˆì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÕÉÉ•¹åMåµ‰½°€ôÉ•ÅÕ•ÍĞ¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€ˆˆì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡É•ÅÕ•ÍĞ¹ÕÍ•É%°ƒŠv0ƒb«fƒbÇfbØƒbßfb ƒbÓb·fƒbŸfbÇb×f+b¼€Œ‘íÉ•ÅÕ•ÍĞ¹¥‘ôƒb£bÏb£b ƒb»bßbŒƒff(ƒbŸffb£fbèƒbŸffbÇbÏf¹q¹q»bŸffb£fbèƒbŸffbßff#b è€‘í™½Éµ…Ñ9Õµ‰•È¡½µÁ…É¥Í½¸¹•áÁ•Ñ•‘µ½Õ¹Ğ°€Ğ¥ô‘íÕÉÉ•¹åMåµ‰½±õq»bŸffb£fbèƒbŸfbãbŸfbÄƒff(ƒbŸfbÏfb¼è€‘í™½Éµ…Ñ9Õµ‰•È¡½µÁ…É¥Í½¸¹É••¥ÁÑµ½Õ¹Ğ°€Ğ¥ô‘íÕÉÉ•¹åMåµ‰½±õq¹q»ffƒf+f?bÛfƒbf(ƒbÇb×f+b¼¸ƒb—bÃbœƒfbŸfƒffbŸfƒb»bßbŒƒff(ƒfbÇbŸb‡b¤ƒbŸfbÏfb¿b0ƒbbÇbÏfƒbßfb ƒbÓb·fƒb³b¿f+b¿f/bœƒb£bÏfb¼ƒf#bŸbÛb´¹€¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡Í•ÍÍ¥½¸¹¡…Ñ%°Í•ÍÍ¥½¸¹µ•ÍÍ…•%°ƒŠv0ƒbÇf?fbØƒbßfb ƒbŸfbÓb·f€Œ‘íÉ•ÅÕ•ÍĞ¹¥‘ôƒb«ffbŸb›f+f/bœƒfbŸb»b«fbŸfƒbŸffb£fbè¹q»bŸffbßff#b è€‘í™½Éµ…Ñ9Õµ‰•È¡½µÁ…É¥Í½¸¹•áÁ•Ñ•‘µ½Õ¹Ğ°€Ğ¥ô‘íÕÉÉ•¹åMåµ‰½±õq»bŸfbãbŸfbÄƒff(ƒbŸfbÏfb¼è€‘í™½Éµ…Ñ9Õµ‰•È¡½µÁ…É¥Í½¸¹É••¥ÁÑµ½Õ¹Ğ°€Ğ¥ô‘íÕÉÉ•¹åMåµ‰½±õq»ffƒf+f?bÛfƒbf(ƒbÇb×f+b¼¹€°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€É•ÑÕÉ¸¡…¹‘±••Á½Í¥Ñ•¥Í¥½¸¡Í•ÍÍ¥½¸¹¡…Ñ%°Í•ÍÍ¥½¸¹µ•ÍÍ…•%°ÕÍ•É%°É•ÅÕ•ÍĞ¹¥°ÑÉÕ”¤ì(€€€€€€€ô(€€€€€€€¥˜€¡‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤ìÍ•ÍÍ¥½¸¹…Á¥-•ä€ô€ˆˆì‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸ìô(€€€€€€€€€€€¥˜€¡µ•ÍÍ…”¹¡…Ğü¹ÑåÁ”€„ôô€‰ÁÉ¥Ù…Ñ”ˆ¤ìÍ•ÍÍ¥½¸¹…Á¥-•ä€ô€ˆˆì‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb—bçb¿bŸb¼ƒffbŸb«f+b´	¥¹…¹”ƒfb«bŸb´ƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ìô(€€€€€€€€€€€¥˜€ …Ñ•áĞ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸfffb«bŸb´ƒffbÔƒffbÜ¸ƒf+ffffƒbŸfb—fbëbŸb„ƒffƒbŸfbËbÄƒbf ƒb£b—bÇbÏbŸf€½…¹•°¸ˆ¤ì(€€€€€€€€€€€½¹ÍĞ‘•±•Ñ•€ô…İ…¥Ğ‘•±•Ñ•M•¹Í¥Ñ¥Ù•É•‘•¹Ñ¥…±5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…”¹µ•ÍÍ…•}¥¤ì(€€€€€€€€€€€½¹ÍĞ‘•±•Ñ¥½¹9½Ñ”€ôÉ•‘•¹Ñ¥…±5•ÍÍ…••±•Ñ¥½¹9½Ñ”¡‘•±•Ñ•¤ì(€€€€€€€€€€€¥˜€ „½ymqàÈÄµqàİuìÄØ°ÈÔÙô¼¹Ñ•ÍĞ¡Ñ•áĞ¤¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒb×f+bëb¤ƒbŸfb—b¿b»bŸfƒbëf+bÄƒffb£f#fb¤¸ƒbbÇbÏfƒff+fb¤ƒfb×f+b¤ƒf#bŸb·b¿b¤ƒb£bßf#f€ÄØƒb—ff$€ÈÔØƒbÇfbËf/bŸb0ƒb¿f#fƒfbÏbŸfbŸb¨¸‘í‘•±•Ñ¥½¹9½Ñ•õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}…¹•°ˆõutô¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰…Á¥}­•äˆ¤ì(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹…Á¥-•ä€ôÑ•áĞì(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰…Á¥}Í•É•Ğˆì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒbŸbÏb«ffb¨ƒffb«bŸb´A$¸ƒbbÇbÏfƒbŸfb‹fA$M•É•Ğƒff(ƒbÇbÏbŸfb¤ƒfffb×fb¤¸ƒfbœƒb«bÇbÏfƒb×fbŸb·f+b¤ƒbÏb·b ƒbf ƒb«b¿bŸf#fblƒbŸbÏb«b»b¿fƒfbÇbŸb‡b¤ƒbÏb³f	¥¹…¹”A…äƒffbÜ¸‘í‘•±•Ñ¥½¹9½Ñ•õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}…¹•°ˆõutô¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰…Á¥}Í•É•Ğˆñğ€…Í•ÍÍ¥½¸¹…Á¥-•ä¤ìÍ•ÍÍ¥½¸¹…Á¥-•ä€ô€ˆˆì‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒbŸfb—bçb¿bŸb¼¸ƒbbçb¼ƒfb«b´ƒbÇb£bÜ	¥¹…¹”ƒffƒff#b·b¤ƒbŸffbŸff¸ˆ¤ìô(€€€€€€€€€€€½¹ÍĞÁÉ•Ù¥½ÕÍI•½É€ôÍÑ½É”¹‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í¹ÉåÁÑ•ì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€ÍÑ½É”¹‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í¹ÉåÁÑ•€ô•¹ÉåÁÑM•É•Ñ=‰©•Ğ¡ì…Á¥-•äèÍ•ÍÍ¥½¸¹…Á¥-•ä°…Á¥M•É•ĞèÑ•áĞô°É•‘•¹Ñ¥…±¹ÉåÁÑ¥½¹-•ä¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€…Ñ ì(€€€€€€€€€€€€€€€¥˜€¡ÁÉ•Ù¥½ÕÍI•½É€ôôôÕ¹‘•™¥¹•¤‘•±•Ñ”ÍÑ½É”¹‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í¹ÉåÁÑ•ì(€€€€€€€€€€€€€€€•±Í”ÍÑ½É”¹‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í¹ÉåÁÑ•€ôÁÉ•Ù¥½ÕÍI•½Éì(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹…Á¥-•ä€ô€ˆˆì(€€€€€€€€€€€€€€€‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒb«bçbÃbÄƒb·fbàƒb—bçb¿bŸb¼	¥¹…¹”ƒb£bfbŸf¸ƒffƒbbçbÇbØƒbŸfffb«bŸb·blƒb·bŸf#fƒfb³b¿b¿f/bœƒbf ƒbŸbÏb«b»b¿fƒb—bçb¿bŸb¿bŸb¨ƒbŸfbŸbÏb«bÛbŸfb¤¸‘í‘•±•Ñ¥½¹9½Ñ•õ€¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€Í•ÍÍ¥½¸¹…Á¥-•ä€ô€ˆˆì(€€€€€€€€€€€‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«fƒb·fbàƒffb«bŸb·f(	¥¹…¹”ƒfbÓffGbÇf+f¸ƒb«f?bÏb«b»b¿fƒffbŸb«f+b´ƒbŸffbÇbŸb‡b¤ƒffb«b·ffƒb«ffbŸb›f+f/bœƒffƒbŸfb«b·f#f+fbŸb¨ƒb—ff$	¥¹…¹”A…ä%blƒfbœƒb«f?bÏb«b»b¿fƒffbÏb·b ƒbf ƒbŸfb«b¿bŸf#f¸ƒffƒb«f?bçbÇbØƒbŸfffbŸb«f+b´ƒbf ƒb«f?bÇbÏfƒb—ff$ƒffbŸb¤¸‘í‘•±•Ñ¥½¹9½Ñ•õ€°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤ì•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸ìô(€€€€€€€€€€€¥˜€¡µ•ÍÍ…”¹¡…Ğü¹ÑåÁ”€„ôô€‰ÁÉ¥Ù…Ñ”ˆ¤ì•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffb«bŸb´•µ¥¹¤ƒfb«bŸb´ƒffb—b¿b»bŸfƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ìô(€€€€€€€€€€€¥˜€ …Ñ•áĞ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒffb«bŸb´•µ¥¹¤ƒffbÔƒfffbÇb¼¸ƒf+ffffƒbŸfb—fbëbŸb„ƒb£bËbÄƒbŸfb—fbëbŸb„ƒbf ƒb£bŸfbfbÄ€½…¹•°¸ˆ¤ì(€€€€€€€€€€€½¹ÍĞ‘•±•Ñ•€ô…İ…¥Ğ‘•±•Ñ•M•¹Í¥Ñ¥Ù•É•‘•¹Ñ¥…±5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…”¹µ•ÍÍ…•}¥¤ì(€€€€€€€€€€€½¹ÍĞ‘•±•Ñ¥½¹9½Ñ”€ôÉ•‘•¹Ñ¥…±5•ÍÍ…••±•Ñ¥½¹9½Ñ”¡‘•±•Ñ•¤ì(€€€€€€€€€€€¥˜€ ½yp½…¹•° üéqÜ¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šrƒb«fƒb—fbëbŸb„ƒb—b¿b»bŸfƒffb«bŸb´•µ¥¹¤¸ˆ°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ìô(€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÈÀñğÑ•áĞ¹±•¹Ñ €ø€ÈÔØñğ€½qÌ¼¹Ñ•ÍĞ¡Ñ•áĞ¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒb×f+bëb¤ƒbŸfffb«bŸb´ƒbëf+bÄƒffb£f#fb¤¸ƒbbÇbÏfƒffb«bŸb´•µ¥¹¤ƒfbŸfff/bœƒb¿f#fƒfbÏbŸfbŸb¨¸‘í‘•±•Ñ¥½¹9½Ñ•õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰•µ¥¹¥}…Á¥}…¹•°ˆõutô¤ì(€€€€€€€€€€€ÑÉäìÍÑ½É••µ¥¹¥Á¥-•ä¡Ñ•áĞ¤ìô(€€€€€€€€€€€…Ñ ì•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒb«bçbÃbÄƒb·fbàƒbŸfffb«bŸb´ƒfbÓffGbÇf/bœ¸ƒffƒf+b«fƒb«bÏb³f+fƒff+fb«fblƒbbçb¼ƒbŸffb·bŸf#fb¤ƒffƒff#b·b¤ƒbŸffbŸff¸‘í‘•±•Ñ¥½¹9½Ñ•õ€°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ìô(€€€€€€€€€€€•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«fƒb·fbàƒffb«bŸb´•µ¥¹¤ƒfbÓffGbÇf/bœ¸ƒfbœƒf+bãfbÄƒbŸfffb«bŸb´ƒff(ƒbŸfff#b·b¤ƒbf ƒbŸfbÏb³fbŸb¨¸‘í‘•±•Ñ¥½¹9½Ñ•ô‘í‘•±•Ñ•€ü€ˆˆ€è€‰q¹q»bŸb·bÃfƒbÇbÏbŸfb¤ƒbŸfffb«bŸb´ƒf+b¿f#f+f/bœƒffƒbŸffb·bŸb¿b¯b¤¸‰õ€°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤ì¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸ìô(€€€€€€€€€€€¥˜€¡µ•ÍÍ…”¹¡…Ğü¹ÑåÁ”€„ôô€‰ÁÉ¥Ù…Ñ”ˆ¤ì¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb—bçb¿bŸb¿bŸb¨ƒbŸfbÓb£fbŸb¨ƒfb«bŸb·b¤ƒfffbŸffƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ìô(€€€€€€€€€€€¥˜€ …Ñ•áĞ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒff+fb¤ƒf#bŸb·b¿b¤ƒffbÔ¸ƒf+ffffƒbŸfb—fbëbŸb„ƒb£bËbÄƒbŸfb—fbëbŸb„ƒbf ƒb£bŸfbfbÄ€½…¹•°¸ˆ¤ì(€€€€€€€€€€€½¹ÍĞ‘•±•Ñ•€ô…İ…¥Ğ‘•±•Ñ•M•¹Í¥Ñ¥Ù•É•‘•¹Ñ¥…±5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…”¹µ•ÍÍ…•}¥¤ì(€€€€€€€€€€€½¹ÍĞ‘•±•Ñ¥½¹9½Ñ”€ôÉ•‘•¹Ñ¥…±5•ÍÍ…••±•Ñ¥½¹9½Ñ”¡‘•±•Ñ•¤ì(€€€€€€€€€€€½¹ÍĞÙ…±¥‘-•ä€ô€½ymµi„µèÀ´å|µuìà°ÈÔÙô¼¹Ñ•ÍĞ¡Ñ•áĞ¤ì(€€€€€€€€€€€±•ĞÉÁUÉ°€ô¹Õ±°ì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€½¹ÍĞÁ…ÉÍ•€ô¹•ÜUI0¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ¡½ÍÑ%Í%Á1¥Ñ•É…°€ô€½yq‘ìÄ°Íô üép¹q‘ìÄ°Íô¥ìÍô¼¹Ñ•ÍĞ¡Á…ÉÍ•¹¡½ÍÑ¹…µ”¤ñğÁ…ÉÍ•¹¡½ÍÑ¹…µ”¹¥¹±Õ‘•Ì ˆèˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Á…ÉÍ•¹ÁÉ½Ñ½½°€ôôô€‰¡ÑÑÁÌèˆ€˜˜Á…ÉÍ•¹¡½ÍÑ¹…µ”€˜˜€…Á…ÉÍ•¹ÕÍ•É¹…µ”€˜˜€…Á…ÉÍ•¹Á…ÍÍİ½É€˜˜€…Á…ÉÍ•¹¡…Í €˜˜€…¡½ÍÑ%Í%Á1¥Ñ•É…°€˜˜Ñ•áĞ¹±•¹Ñ €ğô€ÈÀĞà¤ÉÁUÉ°€ôÁ…ÉÍ•¹Ñ½MÑÉ¥¹œ ¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€…Ñ ì€¼¨¥¹ÁÕĞ¥Ì¹½Ğ„Ù…±¥UI0€¨¼ô(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹™¥•±€ôôô€‰…Á¥-•äˆ€˜˜€…Ù…±¥‘-•ä¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒb×f+bëb¤ƒffb«bŸb´QÉ½¹É¥ƒbëf+bÄƒffb£f#fb¤¸ƒbbÇbÏfƒffb«bŸb·f/bœƒfb×f+f/bœƒff€àƒb—ff$€ÈÔØƒbÇfbËf/bœ¸‘í‘•±•Ñ¥½¹9½Ñ•õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}…¹•°ˆõutô¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹™¥•±€ôôô€‰ÉÁUÉ°ˆ€˜˜€…ÉÁUÉ°¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbbÇbÏfƒbÇbŸb£bÜIAƒf+b£b¿bŒƒb£f ¡ÑÑÁÌè¼¿b0ƒb¿f#fƒb£f+bŸfbŸb¨ƒfbÏb«b»b¿fƒff(ƒbŸfbÇbŸb£bÜƒbf ƒbçff#bŸf%@ƒfb£bŸbÓbÄ¸ƒbŸfbÇf#bŸb£bÜƒbŸfb«f(ƒb«b·b«f#f(ƒffb«bŸb´ƒfbËf#b¼ƒbÏb«f?b·fbàƒfbÓffGbÇb¤¸‘í‘•±•Ñ¥½¹9½Ñ•õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‘íÍ•ÍÍ¥½¸¹¹•Ñİ½É¬€ôôô€‰ÑÉ½¸ˆ€ü€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¸ˆ€è€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰ÍŒ‰õ}…¹•±€õutô¤ì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹¹•Ñİ½É¬€ôôô€‰ÑÉ½¸ˆ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ•á¥ÍÑ¥¹œ€ôÍÑ½É•‘QÉ½¹9•Ñİ½É­M•ÑÑ¥¹Ì ¤€üüíôì(€€€€€€€€€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹™¥•±€ôôô€‰…Á¥-•äˆ¤ÍÑ½É•QÉ½¹9•Ñİ½É­M•ÑÑ¥¹Ì¡ì€¸¸¹•á¥ÍÑ¥¹œ°…Á¥-•äèÑ•áĞô¤ì(€€€€€€€€€€€€€€€€€€€•±Í”ÍÑ½É•QÉ½¹9•Ñİ½É­M•ÑÑ¥¹Ì¡ì€¸¸¹•á¥ÍÑ¥¹œ°ÉÁUÉ°ô¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€ÍÑ½É•	Í9•Ñİ½É­M•ÑÑ¥¹Ì¡ìÉÁUÉ°ô¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€…Ñ ì(€€€€€€€€€€€€€€€¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒb«bçbÃbÄƒb·fbàƒb—bçb¿bŸb¼ƒbŸfbÓb£fb¤ƒb£bfbŸf¸ƒffƒf+b«fƒbçbÇbØƒbŸfff+fb¤ƒbf ƒb«bÏb³f+ffbŸblƒbbçb¼ƒbŸffb·bŸf#fb¤ƒffƒff#b·b¤ƒbŸffbŸff¸‘í‘•±•Ñ¥½¹9½Ñ•õ€¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€½¹ÍĞ­•å‰½…É€ôÍ•ÍÍ¥½¸¹¹•Ñİ½É¬€ôôô€‰ÑÉ½¸ˆ€üÑÉ½¹9•Ñİ½É­‘µ¥¹-•å‰½…É ¤€è‰Í9•Ñİ½É­‘µ¥¹-•å‰½…É ¤ì(€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«fƒb·fbàƒb—bçb¿bŸb¼€‘íÍ•ÍÍ¥½¸¹¹•Ñİ½É¬€ôôô€‰ÑÉ½¸ˆ€ü€‰QI=8ˆ€è€‰	@ÈÀ‰ôƒfbÓffGbÇf/bœƒb£bÓffƒfbÏb«ff¸ƒffƒb«bãfbÄƒbŸfff+fb¤ƒff(ƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ƒbf ƒbŸfbÏb³fbŸb¨¸‘í‘•±•Ñ¥½¹9½Ñ•õ€°­•å‰½…É¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜‰ÕÑÑ½¹‘¥ÑM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤€˜˜Ñ•áĞ€˜˜€…Ñ•áĞ¹ÍÑ…ÉÑÍ]¥Ñ  ˆ¼ˆ¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô‰ÕÑÑ½¹‘¥ÑM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹¥€˜˜Ñ•áĞ¹±•¹Ñ €ğô€àÀ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÕÉÉ•¹Ğ€ôÍÁ±¥Ñ	ÕÑÑ½¹1…‰•°¡‰ÕÑÑ½¹1…‰•°¡Í•ÍÍ¥½¸¹¥¤¤ì(€€€€€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹µ½‘”€ôôô€‰•µ½©¤ˆ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÕÍÑ½µµ½©¥%€ôÕÍÑ½µµ½©¥%‘É½µ5•ÍÍ…”¡µ•ÍÍ…”¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¹Õµ•É¥%€ôÑ•áĞ¹µ…Ñ  ½yq‘ìà°ÌÁô¼¤ü¹lÁtì(€€€€€€€€€€€€€€€€€€€¥˜€¡ÕÍÑ½µµ½©¥%ñğ¹Õµ•É¥%¤ì(€€€€€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹‰ÕÑÑ½¹%½¹ÍmÍ•ÍÍ¥½¸¹¥‘t€ôÕÍÑ½µµ½©¥%€üü¹Õµ•É¥%ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ™…±±‰…­µ½©¤€ôÕÍÑ½µµ½©¥%€ü€¡Ñ•áĞ¹µ…Ñ  ½x¡qÁíáÑ•¹‘•‘}A¥Ñ½É…Á¡¥ô üéqÕÁñqÔÈÀÁqÁíáÑ•¹‘•‘}A¥Ñ½É…Á¡¥ô¤¨¤½Ô¤ü¹lÅt€üüÕÉÉ•¹Ğ¹•µ½©¤¤€èÕÉÉ•¹Ğ¹•µ½©¤ì(€€€€€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹‰ÕÑÑ½¹1…‰•±ÍmÍ•ÍÍ¥½¸¹¥‘t€ô€‘í™…±±‰…­µ½©¤€ü€‘í™…±±‰…­µ½©¥ô€€è€ˆ‰ô‘íÕÉÉ•¹Ğ¹¹…µ•õ€¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€€€€€‰ÕÑÑ½¹‘¥ÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fb¨ƒb—bÛbŸfb¤ƒbf+ff#fb¤Q•±•É…´ƒbŸffb»b×b×b¤ƒffbËbÄl‘íÍ•ÍÍ¥½¸¹¥‘õuq¹q»Â~PÕÍÑ½´µ½©¤%è€‘íÍÑ½É”¹‰ÕÑÑ½¹%½¹ÍmÍ•ÍÍ¥½¸¹¥‘uõq»Â~R`ƒbŸfbËbÄè€‘í‰ÕÑÑ½¹1…‰•°¡Í•ÍÍ¥½¸¹¥¥õq¹q»Šjƒ¾â<ƒff+f#b¼Q•±•É…´èƒbf+ff#fb¤ƒbŸfb—f+ff#b³f(ƒbŸffb»b×bÔƒff(ƒbŸfbbËbÇbŸbÄƒb«bçffƒffbÜƒb—bÃbœƒbŸbÓb«bÇf$ƒbŸfb£f#b¨ƒbŸbÏfƒfbÏb«b»b¿fƒb—bÛbŸff+f/bœƒbçb£bÄÉ…µ•¹Ób0ƒbf ƒfbŸfƒfbŸffƒbŸfb£f#b¨ƒfbÓb«bÇff/bœƒff(Q•±•É…´AÉ•µ¥Õ´¸ƒb—bÃbœƒffƒf+b«b·ffƒbÃffƒbÏf+bÇfbØQ•±•É…´ƒbŸfbf+ff#fb¤ƒf#f+bÏb«b»b¿fƒbŸfb—f+ff#b³f(ƒbŸfbçbŸb¿f(ƒb«ffbŸb›f+f/bœ¹q¹q»Â~:{¾â<ƒb—bÃbœƒbãfbÇb¨ƒbŸfb·bÇfb¤ƒbçff$ƒb³fbŸbÈƒb¿f#fƒb‹b»bÇb0ƒb·b¿fGb¬Q•±•É…´ƒf#b«b·ffƒffM•ÑÑ¥¹Ì€øA½İ•ÈM…Ù¥¹œ€ø¹¥µ…Ñ¥½¹Ì…¹™™•ÑÏblƒffb¼ƒb«ffbäƒb—bçb¿bŸb¿bŸb¨ƒb«f#ff+bÄƒbŸfbßbŸfb¤ƒbŸfb·bÇfb§b0ƒffbœƒfb¼ƒb«b»b«ffƒbßbÇf+fb¤ƒbŸfbçbÇbØƒb·bÏb ƒb—b×b¿bŸbÄƒbŸfb«bßb£f+fƒf#bŸfb³fbŸbÈ¹€°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€½¹ÍĞ•µ½©¤€ôÑ•áĞ¹µ…Ñ  ½x¡qÁíáÑ•¹‘•‘}A¥Ñ½É…Á¡¥ô üéqÕÁñqÔÈÀÁqÁíáÑ•¹‘•‘}A¥Ñ½É…Á¡¥ô¤¨¤½Ô¤ü¹lÅtì(€€€€€€€€€€€€€€€€€€€¥˜€ …•µ½©¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒb—f+ff#b³f(ƒffbßb0ƒfb¯fèƒÂ~:¼ƒbf ƒÂ~j ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäˆ°…±±‰…­}‘…Ñ„è€‰‰ÕÑÑ½¹}±…‰•±Í}…‘µ¥¸ˆõutô¤ì(€€€€€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€‘•±•Ñ”ÍÑ½É”¹‰ÕÑÑ½¹%½¹ÍmÍ•ÍÍ¥½¸¹¥‘tì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹‰ÕÑÑ½¹1…‰•±ÍmÍ•ÍÍ¥½¸¹¥‘t€ô€‘í•µ½©¥ô€‘íÕÉÉ•¹Ğ¹¹…µ•õ€¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€ ½{bŸfb«bÇbŸbÛf(½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤‘•±•Ñ”ÍÑ½É”¹‰ÕÑÑ½¹1…‰•±ÍmÍ•ÍÍ¥½¸¹¥‘tì(€€€€€€€€€€€€€€€•±Í”ÍÑ½É”¹‰ÕÑÑ½¹1…‰•±ÍmÍ•ÍÍ¥½¸¹¥‘t€ô€‘íÕÉÉ•¹Ğ¹•µ½©¤€ü€‘íÕÉÉ•¹Ğ¹•µ½©¥ô€€è€ˆ‰ô‘íÑ•áÑõ€¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€‰ÕÑÑ½¹‘¥ÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb«b·b¿f+b¬ƒbŸfbËbÄl‘íÍ•ÍÍ¥½¸¹¥‘õtƒb—ff$éq¸‘í‰ÕÑÑ½¹1…‰•°¡Í•ÍÍ¥½¸¹¥¥õq¹q»bÏf+bãfbÄƒbŸfbŸbÏfƒf#bŸfb—f+ff#b³f(ƒbŸfb³b¿f+b¿bŸfƒbçfb¼ƒfb«b´ƒbŸffbŸb›fb¤ƒfbÇb¤ƒbb»bÇf$¹€°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏfƒbŸfbËbÄƒfbäƒbŸfb—f+ff#b³f(ƒff(ƒbÇbÏbŸfb¤ƒf#bŸb·b¿b§b0ƒb£b·b¼ƒbfb×f$€àÀƒb·bÇff/bœ¸ˆ°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€ô(€€€€€€€¥˜€¡ÕÉÉ•¹ÑUÍ•È¹‰…¹¹•€˜˜€…¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~j¬ƒb«fƒb·bãbÄƒb·bÏbŸb£fƒffƒfb£fƒbŸfb—b¿bŸbÇb¤¹q»Šjƒ¾â<ƒfbœƒf+ffffƒbŸbÏb«b»b¿bŸfƒbŸfb£f#b¨ƒb·bŸff+f/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~N¤ƒbŸfb«f#bŸb×fƒfbäƒbŸfb—b¿bŸbÇb¤ˆ°ÕÉ°èÍÕÁÁ½ÉÑUÉ°õutô¤ì(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€ô(€€€€€€€¥˜€¡ÍÑ½É”¹µ…¥¹Ñ•¹…¹•5½‘”€˜˜€…¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‹Â~n€ƒbŸfb£f#b¨ƒfb«f#ffƒfb“fb«f/bœƒffb×f+bŸfb¤¹q»f+bÇb³f$ƒbŸffb·bŸf#fb¤ƒfbŸb·ff/bœ¸ˆ¤ì(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€ô(€€€€€€€¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜Á…åµ•¹Ñ½Õ¹Ñ‘¥ÑM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤€˜˜Ñ•áĞ€˜˜€…Ñ•áĞ¹ÍÑ…ÉÑÍ]¥Ñ  ˆ¼ˆ¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÁ…åµ•¹Ñ½Õ¹Ñ‘¥ÑM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÑåÁ”€ôôô€‰Á…åµ•¹Ñ}‘•ÍÑ¥¹…Ñ¥½¸ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÙ…±¥‘…Ñ½ÉÌ€ôì(€€€€€€€€€€€€€€€€€€€‰¥¹…¹•A…å%è€½yq‘ìØ°ÈÁô¼°(€€€€€€€€€€€€€€€€€€€ÑÉŒÈÁ‘‘É•ÍÌè€½yQlÄ´åµ!(µ9@µi„µ­´µéuìÌÍô¼°(€€€€€€€€€€€€€€€€€€€‰•ÀÈÁ‘‘É•ÍÌè€½xÁám„µ™µÀ´åuìĞÁô¼°(€€€€€€€€€€€€€€€ôì(€€€€€€€€€€€€€€€¥˜€ …Ù…±¥‘…Ñ½ÉÍmÍ•ÍÍ¥½¸¹™¥•±‘tü¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¡¥¹Ğ€ôÍ•ÍÍ¥½¸¹™¥•±€ôôô€‰‰¥¹…¹•A…å%ˆ€ü€‹bbÇbÏf	¥¹…¹”A…ä%ƒfff#fGff/bœƒff€Øƒb—ff$€ÈÀƒbÇfff/bœ¸ˆ€èÍ•ÍÍ¥½¸¹™¥•±€ôôô€‰ÑÉŒÈÁ‘‘É•ÍÌˆ€ü€‹bbÇbÏfƒbçff#bŸfQIÈÀƒb×b·f+b·f/bœƒf+b£b¿bŒƒb£b·bÇfP¸ˆ€è€‹bbÇbÏfƒbçff#bŸf	@ÈÀƒf+b£b¿bŒƒb£f €Áàƒf#f+b«b£bçf€ĞÀƒbÇfbËf/bœƒbÏb¿bŸbÏf+f/bœ¸ˆì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<€‘í¡¥¹Ñõ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰Á…åµ•¹Ñ}‘•ÍÑ¥¹…Ñ¥½¹}…¹•°ˆõutô¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ÍÑ½É”¹‰¥¹…¹•A…åµ•¹Ñ•ÍÑ¥¹…Ñ¥½¹Ì€ôì€¸¸¹Á…åµ•¹Ñ•ÍÑ¥¹…Ñ¥½¹Ì ¤°mÍ•ÍÍ¥½¸¹™¥•±‘tèÑ•áĞôì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€Á…åµ•¹Ñ½Õ¹Ñ‘¥ÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šrƒb«fƒb«b·b¿f+b¬ƒbçff#bŸfƒbŸfb¿fbä¸ƒbÏf+bãfbÄƒbŸfbçff#bŸfƒbŸfb³b¿f+b¼ƒff(ƒbßfb£bŸb¨	¥¹…¹”ƒbŸffbŸb¿fb¤¸ˆ°Á…åµ•¹Ñ•ÍÑ¥¹…Ñ¥½¹Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€ „½yq‘ìØ°ÈÁô¼¹Ñ•ÍĞ¡Ñ•áĞ¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbÇffƒbŸfb·bÏbŸb ƒffbßb0ƒff€Øƒb—ff$€ÈÀƒbÇfff/bœ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€¡=‰©•Ğ¹¡…Í=İ¸¡­ÕÉ…¥µ¥½Õ¹ÑÌ°Í•ÍÍ¥½¸¹­•ä¤¤­ÕÉ…¥µ¥½Õ¹ÑÍmÍ•ÍÍ¥½¸¹­•åt€ôÑ•áĞì(€€€€€€€€€€€•±Í”Á…åµ•¹Ñ½µµ½¹½Õ¹ÑÍmÍ•ÍÍ¥½¸¹­•åt€ôÑ•áĞì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€Á…åµ•¹Ñ½Õ¹Ñ‘¥ÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«fƒb«b·b¿f+b¬ƒb·bÏbŸb ƒbŸfb¿fbäƒb—ff$è€ñ½‘”ø‘íÑ•áÑôğ½½‘”ù€°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¥Í=İ¹•È¡ÕÍ•É%¤€˜˜Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤€˜˜Ñ•áĞ€˜˜€…Ñ•áĞ¹ÍÑ…ÉÑÍ]¥Ñ  ˆ¼ˆ¤¤ì(€€€€€€€€€€€½¹ÍĞµ…Ñ €ôÑ•áĞ¹ÑÉ¥´ ¤¹µ…Ñ  ½x ¹ìÈ°ÔÉô¥qÌ©qñqÌ¨¡q‘ìÌ°ÌÉô¤½Ô¤ì(€€€€€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏfƒbŸfb£ffƒbf ƒbŸfb×bÇbŸfƒf#bÇffƒbŸfb·bÏbŸb ƒb£fbÃbœƒbŸfbÓfféq¹q»bŸbÏfƒbŸfb£ffğ€ÄÈÌĞÔØÜàäˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰Í½ÕÑ¡}Á…åµ•¹Ñ}…¹•°ˆõutô¤ì(€€€€€€€€€€€½¹ÍĞ‰…Í”€ôÍÑ½É”¹Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½€üüì•¹…‰±•èÑÉÕ”°¹…µ”è€‹bßbÇfƒbŸfb¿fbäƒffƒbŸfb³ff#b ˆ°ÕÉÉ•¹äè€‰MHˆ°É•¥Á¥•¹Ñ9…µ”è€‹bŸffbÏb«ff+b¼ˆ°¹½Ñ¥”è€‹bŸfb¿fbäƒb£bŸfbÇf+bŸfƒbŸfbÏbçf#b¿f(ƒffbÜƒÂ~ãÂ~˜ˆ°É••¥ÁÑ%¹ÍÑÉÕÑ¥½¸è€‹b£bçb¼ƒbŸfb«b·f#f+fƒbbÇbÏfƒb—bÓbçbŸbÄƒbŸfb«b·f#f+fƒffb«bff+b¼¸ˆ°…½Õ¹ÑÌèmtôì(€€€€€€€€€€€½¹ÍĞ…½Õ¹ÑÌ€ôl¸¸¸¡‰…Í”¹…½Õ¹ÑÌ€üümt¤°ì¹…µ”èµ…Ñ¡lÅt¹ÑÉ¥´ ¤°…½Õ¹Ğèµ…Ñ¡lÉtõtì(€€€€€€€€€€€ÍÑ½É”¹Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½€ôì€¸¸¹‰…Í”°•¹…‰±•èÑÉÕ”°…½Õ¹ÑÌôì(€€€€€€€€€€€Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½€ô¹½Éµ…±¥é•M½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½¡ÍÑ½É”¹Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šrƒb«fb¨ƒb—bÛbŸfb¤ƒbŸfb·bÏbŸb£b0ƒf#bÏf+bãfbÄƒfffbÏb«b»b¿ff+fƒbÛffƒbßbÇfƒbŸfbÓb·f¸ˆ°Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€ô(€€€€€€€½¹ÍĞÉ•¡…É•M•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€¡É•¡…É•M•ÍÍ¥½¸¤ì(€€€€€€€€€€€½¹ÍĞ¡…ÍI••¥ÁĞ€ô	½½±•…¸¡µ•ÍÍ…”¹Á¡½Ñ¼ü¹±•¹Ñ ñğµ•ÍÍ…”¹‘½Õµ•¹Ğü¹™¥±•}¥¤ì(€€€€€€€€€€€¥˜€¡É•¡…É•M•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰…µ½Õ¹Ğˆ¤ì(€€€€€€€€€€€½¹ÍĞ…µ½Õ¹ÑQ•áĞ€ôÑ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ½Õ¹ÑÉå5•Ñ¡½€ôl‰©½É‘…¸ˆ°€‰…±•É¥„ˆ°€‰±•‰…¹½¸‰t¹¥¹±Õ‘•Ì¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½¤€üÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€è¹Õ±°ì(€€€€€€€€€€€€€€€¥˜€¡½Õ¹ÑÉå5•Ñ¡½¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¥¹ÁÕÑ½‘”€ôMÑÉ¥¹œ¡É•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹äü¹½‘”€üü€‰UMˆ¤¹Ñ½UÁÁ•É…Í” ¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡¥¹ÁÕÑ½‘”€ôôô€‰iˆ€ü€„½yq¬¼¹Ñ•ÍĞ¡…µ½Õ¹ÑQ•áĞ¤€è€„½yq¬ üép¹q‘ìÄ°Éô¤ü¼¹Ñ•ÍĞ¡…µ½Õ¹ÑQ•áĞ¤¤(€€€€€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°¥¹ÁÕÑ½‘”€ôôô€‰iˆ€ü€‹Šjƒ¾â<ƒbbÇbÏfƒfb£fbèƒbŸfb¿f+fbŸbÄƒbŸfb³bËbŸb›bÇf(ƒbÇfff/bœƒb×b·f+b·f/bœƒb¿f#fƒfbÏf#bÄ¸ˆ€è€‹Šjƒ¾â<ƒbbÇbÏfƒfb£fbëf/bœƒb×b·f+b·f/bŸb0ƒfb¯f€Äƒbf €Ô¸ÔÀ¸ˆ°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ•¹Ñ•É•‘µ½Õ¹Ğ€ô9Õµ‰•È¡…µ½Õ¹ÑQ•áĞ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÉ…Ñ”€ô½Õ¹ÑÉå5•Ñ¡½€ôôô€‰©½É‘…¸ˆ€ü€À¸à€è½Õ¹ÑÉå5•Ñ¡½€ôôô€‰…±•É¥„ˆ€ü€ÈØÔ€è€Äì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¥¹ÁÕÑ%Í1½…°€ô€¡½Õ¹ÑÉå5•Ñ¡½€ôôô€‰©½É‘…¸ˆ€˜˜¥¹ÁÕÑ½‘”€ôôô€‰)=ˆ¤ñğ€¡½Õ¹ÑÉå5•Ñ¡½€ôôô€‰…±•É¥„ˆ€˜˜¥¹ÁÕÑ½‘”€ôôô€‰iˆ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞµ¥¹¥µÕ´€ô¥¹ÁÕÑ%Í1½…°€üÉ…Ñ”€è€Äì(€€€€€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡•¹Ñ•É•‘µ½Õ¹Ğ¤ñğ•¹Ñ•É•‘µ½Õ¹Ğ€ğµ¥¹¥µÕ´¤(€€€€€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbŸfb·b¼ƒbŸfbb¿ff$ƒff €‘í™½Éµ…Ñ9Õµ‰•È¡µ¥¹¥µÕ´°¥¹ÁÕÑ½‘”€ôôô€‰iˆ€ü€À€è€È¥ô€‘í¥¹ÁÕÑ½‘”€ôôô€‰)=ˆ€ü€‹b¼»bŒˆ€è¥¹ÁÕÑ½‘”€ôôô€‰iˆ€ü€‹b¿b°ˆ€è€‰UM‰ô¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÕÍ‘µ½Õ¹Ğ€ô¥¹ÁÕÑ%Í1½…°€ü•¹Ñ•É•‘µ½Õ¹Ğ€¼É…Ñ”€è•¹Ñ•É•‘µ½Õ¹Ğì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ±½…±µ½Õ¹Ğ€ô½Õ¹ÑÉå5•Ñ¡½€ôôô€‰©½É‘…¸ˆ€ü€¡¥¹ÁÕÑ%Í1½…°€ü•¹Ñ•É•‘µ½Õ¹Ğ€è5…Ñ ¹É½Õ¹¡ÕÍ‘µ½Õ¹Ğ€¨É…Ñ”€¨€ÄÀÀ¤€¼€ÄÀÀ¤(€€€€€€€€€€€€€€€€€€€€€€€€è½Õ¹ÑÉå5•Ñ¡½€ôôô€‰…±•É¥„ˆ€ü€¡¥¹ÁÕÑ%Í1½…°€ü•¹Ñ•É•‘µ½Õ¹Ğ€è5…Ñ ¹É½Õ¹¡ÕÍ‘µ½Õ¹Ğ€¨É…Ñ”¤¤(€€€€€€€€€€€€€€€€€€€€€€€€€€€€èÕÍ‘µ½Õ¹Ğì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ½Õ¹ÑÉåÕÉÉ•¹ä€ô½Õ¹ÑÉå5•Ñ¡½€ôôô€‰©½É‘…¸ˆ(€€€€€€€€€€€€€€€€€€€€€€€€üì½‘”è€‰)=ˆ°±…‰•°è€‹b¿f+fbŸbÄƒbbÇb¿ff(ƒÂ~¿Â~Ğˆ°Íåµ‰½°è€‹b¼»bŒˆô(€€€€€€€€€€€€€€€€€€€€€€€€è½Õ¹ÑÉå5•Ñ¡½€ôôô€‰…±•É¥„ˆ(€€€€€€€€€€€€€€€€€€€€€€€€€€€€üì½‘”è€‰iˆ°±…‰•°è€‹b¿f+fbŸbÄƒb³bËbŸb›bÇf(ƒÂ~§Â~üˆ°Íåµ‰½°è€‹b¿b°ˆô(€€€€€€€€€€€€€€€€€€€€€€€€€€€€èì½‘”è€‰UMˆ°±…‰•°è€‹bŸfb¿f#fbŸbÄƒbŸfbfbÇf+ff(ƒÂ~ÇÂ~œˆ°Íåµ‰½°è€ˆˆôì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹…µ½Õ¹ÑUÍ€ôÕÍ‘µ½Õ¹Ğì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹…µ½Õ¹Ğ€ô±½…±µ½Õ¹Ğì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹ä€ô½Õ¹ÑÉåÕÉÉ•¹äì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹‰…Í•µ½Õ¹Ğ€ô‰…Í•µ½Õ¹ÑÉ½µÕÉÉ•¹ä¡ÕÍ‘µ½Õ¹Ğ°¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰UMˆô¤¤ì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹ÍÑ•À€ô€‰Á…åµ•¹Ñ}½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°½Õ¹ÑÉåA…åµ•¹Ñ%¹™¼¡½Õ¹ÑÉå5•Ñ¡½°ÕÍ‘µ½Õ¹Ğ°±½…±µ½Õ¹Ğ¤°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒb«fƒbŸfb¿fbä€£b—bÇbÏbŸfƒbŸfb—f+b×bŸf¤ˆ°…±±‰…­}‘…Ñ„è€‰­ÕÉ…¥µ¥}Á…¥ˆõt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfbßbÇfƒbŸfbÓb·fˆ°…±±‰…­}‘…Ñ„è€‰Ñ½Á}ÕÀˆõutô¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€½¹ÍĞ¥ÍÉåÁÑ½µ½Õ¹Ğ€ô¥ÍÉåÁÑ½µ½Õ¹Ñ5•Ñ¡½¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½¤ì(€€€€€€€€€€€€€€€½¹ÍĞ¥ÍM½ÕÑ¡QÉ…¹Í™•È€ôÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•Èˆì(€€€€€€€€€€€€€€€½¹ÍĞ¥Í	…Í¡MåÉ¥„€ôÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰‰…Í¡}ÍåÉ¥„ˆì(€€€€€€€€€€€€€€€½¹ÍĞ¥Í%É…ÅA…åµ•¹Ğ€ôl‰¥É…Å}é…¥¹}…Í ˆ°€‰¥É…Å}µ…ÍÑ•É…É‰t¹¥¹±Õ‘•Ì¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½¤ì(€€€€€€€€€€€€€€€½¹ÍĞ¥Í%É…Å¥¥¹…È€ô¥Í%É…ÅA…åµ•¹Ğ€˜˜MÑÉ¥¹œ¡É•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹äü¹½‘”¤¹Ñ½UÁÁ•É…Í” ¤€ôôô€‰%Eˆì(€€€€€€€€€€€€€€€½¹ÍĞÍ•±•Ñ•‘ÕÉÉ•¹ä€ô¥ÍÉåÁÑ½µ½Õ¹Ğñğ¥Í	…Í¡MåÉ¥„€ü¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰UMˆô¤€è¥ÍM½ÕÑ¡QÉ…¹Í™•È€ü¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰MHˆô¤€è¥Í%É…ÅA…åµ•¹Ğ€ü¥É…ÅA…åµ•¹ÑÕÉÉ•¹ä¡É•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹äü¹½‘”€üü€‰UMˆ¤€è¹½Éµ…±¥é•ÕÉÉ•¹ä¡É•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹ä€üüÕÉÉ•¹ÑUÍ•È¹ÕÉÉ•¹ä¤ì(€€€€€€€€€€€€€€€½¹ÍĞµ¥¹¥µÕµµ½Õ¹Ğ€ô¥Í%É…Å¥¥¹…È€ü¥É…ÅA…åµ•¹Ñ5¥¹¥µÕµµ½Õ¹Ğ ‰%Eˆ¤€è¥Í%É…ÅA…åµ•¹Ğ€ü¥É…ÅA…åµ•¹Ñ5¥¹¥µÕµµ½Õ¹Ğ ‰UMˆ¤€èµ¥¹¥µÕµI•¡…É•µ½Õ¹Ğ¡Í•±•Ñ•‘ÕÉÉ•¹ä¤ì(€€€€€€€€€€€€€€€½¹ÍĞµ¥¹¥µÕµ1…‰•°€ô¥Í%É…Å¥¥¹…È€ü€‘í™½Éµ…Ñ9Õµ‰•È¡µ¥¹¥µÕµµ½Õ¹Ğ°€À¥ôƒb¼»bå€€è¥Í%É…ÅA…åµ•¹Ğ€ü€‘í™½Éµ…Ñ9Õµ‰•È¡µ¥¹¥µÕµµ½Õ¹Ğ°€À¥ôUM€€èµ¥¹¥µÕµI•¡…É•1…‰•°¡Í•±•Ñ•‘ÕÉÉ•¹ä¤ì(€€€€€€€€€€€€€€€¥˜€¡¥Í%É…Å¥¥¹…È€˜˜€„½yq¬¼¹Ñ•ÍĞ¡…µ½Õ¹ÑQ•áĞ¤¤(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbb¿b»fƒfb£fbèƒbŸfb¿f+fbŸbÄƒbŸfbçbÇbŸff(ƒfbÇffƒb×b·f+b´ƒb¿f#fƒff#bŸb×fƒbf ƒfbÏf#bÇb0ƒfb¯fè€ÄäÀÀƒbf €ÌàÀÀ¸ˆ°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€¥˜€ ¡¥ÍÉåÁÑ½µ½Õ¹Ğñğ¥ÍM½ÕÑ¡QÉ…¹Í™•Èñğ¥Í	…Í¡MåÉ¥„¤€˜˜€„½yq¬ üép¹q‘ìÄ°Éô¤ü¼¹Ñ•ÍĞ¡…µ½Õ¹ÑQ•áĞ¤¤(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbbÇbÏfƒfb£fbëf/bœƒb×b·f+b·f/bœƒb£bçffb¤€‘íÍ•±•Ñ•‘ÕÉÉ•¹ä¹±…‰•±÷b0ƒf#bŸfb·b¼ƒbŸfbb¿ff$€‘íµ¥¹¥µÕµ1…‰•±ô¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞ…µ½Õ¹Ğ€ô9Õµ‰•È¡…µ½Õ¹ÑQ•áĞ¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡…µ½Õ¹Ğ¤ñğ…µ½Õ¹Ğ€ğµ¥¹¥µÕµµ½Õ¹Ğ¤(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbŸfb·b¼ƒbŸfbb¿ff$ƒffbÓb·fƒb£bçffb¤€‘íÍ•±•Ñ•‘ÕÉÉ•¹ä¹±…‰•±ôƒff €‘íµ¥¹¥µÕµ1…‰•±ô¸ƒbbÇbÏfƒfb£fbëf/bœƒfbÏbŸf#f+f/bœƒffb·b¼ƒbf ƒbfb£bÄ¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹…µ½Õ¹Ğ€ô…µ½Õ¹Ğì(€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹ä€ôÍ•±•Ñ•‘ÕÉÉ•¹äì(€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹‰…Í•µ½Õ¹Ğ€ô¥Í%É…ÅA…åµ•¹Ğ(€€€€€€€€€€€€€€€€€€€€ü‰…Í•µ½Õ¹ÑÉ½µÕÉÉ•¹ä¡¥É…ÅA…åµ•¹ÑUÍ‘ÅÕ¥Ù…±•¹Ğ¡…µ½Õ¹Ğ°Í•±•Ñ•‘ÕÉÉ•¹ä¹½‘”¤°¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰UMˆô¤¤(€€€€€€€€€€€€€€€€€€€€è‰…Í•µ½Õ¹ÑÉ½µÕÉÉ•¹ä¡…µ½Õ¹Ğ°Í•±•Ñ•‘ÕÉÉ•¹ä¤ì(€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹ÍÑ•À€ô€‰Á…åµ•¹Ñ}½¹™¥É´ˆì(€€€€€€€€€€€€€€€¥˜€¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰‰¥¹…¹”ˆ¤ì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹‘•ÍÑ¥¹…Ñ¥½¹Ì€ôÁ…åµ•¹Ñ•ÍÑ¥¹…Ñ¥½¹Ì ¤ì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹É•…Ñ•‘Ñ5Ì€ô…Ñ”¹¹½Ü ¤ì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹•áÁ¥É•ÍÑ5Ì€ôÉ•¡…É•M•ÍÍ¥½¸¹É•…Ñ•‘Ñ5Ì€¬IeAQ=}Ae59Q}QQ1}5Lì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°‰¥¹…¹•É•…Ñ•A…åµ•¹Ñ5•ÍÍ…”¡É•¡…É•M•ÍÍ¥½¸¤°‰¥¹…¹•É•…Ñ•A…åµ•¹Ñ-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€¥˜€¡¥ÍÉåÁÑ½µ½Õ¹Ğ¤ì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹É•…Ñ•‘Ñ5Ì€ô…Ñ”¹¹½Ü ¤ì(€€€€€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¸¹•áÁ¥É•ÍÑ5Ì€ôÉ•¡…É•M•ÍÍ¥½¸¹É•…Ñ•‘Ñ5Ì€¬IeAQ=}Ae59Q}QQ1}5Lì(€€€€€€€€€€€€€€€€€€€¥˜€¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰‰¥¹…¹•}Á…äˆ¤(€€€€€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°‰¥¹…¹•A…åÕÑ½µ…Ñ¥A…åµ•¹Ñ5•ÍÍ…”¡É•¡…É•M•ÍÍ¥½¸¤°‰¥¹…¹•A…åÕÑ½µ…Ñ¥A…åµ•¹Ñ-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞµ•Ñ¡½€ôÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰‰¥¹…¹”ˆ€ü€‰‰•ÀÈÀˆ€èÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ÉåÁÑ½A…åµ•¹Ñ5•ÍÍ…”¡µ•Ñ¡½°É•¡…É•M•ÍÍ¥½¸¤°ÉåÁÑ½A…åµ•¹Ñ-•å‰½…É¡µ•Ñ¡½¤¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡µ•Ñ¡½€„ôô€‰‰¥¹…¹•}Á…äˆ¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ¹•Ñİ½É¬€ôµ•Ñ¡½€ôôô€‰ÑÉŒÈÀˆ€ü€‰QIÈÀˆ€è€‰	@ÈÀˆì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÅÈ€ô…İ…¥Ğ…±° ‰Í•¹‘A¡½Ñ¼ˆ°ì¡…Ñ}¥è¡…Ñ%°Á¡½Ñ¼èÁ…åµ•¹ÑEÉ%µ…•UÉ°¡µ•Ñ¡½¤°…ÁÑ¥½¸èƒÂ~NÜƒbÇfbÈEHƒfbçff#bŸfƒbŸfbŸbÏb«fbŸfƒbçff$ƒbÓb£fb¤€‘í¹•Ñİ½É­ô¸ƒbb¿b»fƒbŸffb£fbèƒbŸffbßff#b ƒf+b¿f#f+f/bœè€‘í9Õµ‰•È¡…µ½Õ¹Ğ¤¹Ñ½¥á• È¥ôUMP¹€ô¤ì(€€€€€€€€€€€€€€€€€€€€€€€¥˜€ …ÅÈ¹½¬¤½¹Í½±”¹İ…É¸ ‰A…åµ•¹Ğ…‘‘É•ÍÌEH½Õ±¹½Ğ‰”Í•¹Ğì½Áäµ…‘‘É•ÍÌ‰ÕÑÑ½¸É•µ…¥¹Ì…Ù…¥±…‰±”¸ˆ¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€¥˜€¡¥ÍM½ÕÑ¡QÉ…¹Í™•È¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁ…åµ•¹Ñ5•ÍÍ…”€ôÍ½ÕÑ¡QÉ…¹Í™•ÉA…åµ•¹Ñ5•ÍÍ…”¡…µ½Õ¹Ğ°¹Õ±°¤ì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°Á…åµ•¹Ñ5•ÍÍ…”°Í½ÕÑ¡QÉ…¹Í™•ÉA…åµ•¹Ñ-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€¥˜€¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰¥É…Å}é…¥¹}…Í ˆñğÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰¥É…Å}µ…ÍÑ•É…Éˆ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁ…åµ•¹Ñ5•ÍÍ…”€ô‰Õ¥±‘%É…ÅA…åµ•¹Ñ5•ÍÍ…”¡ì…µ½Õ¹Ğ°ÕÉÉ•¹äèÍ•±•Ñ•‘ÕÉÉ•¹ä°µ•Ñ¡½èÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½°…½Õ¹ĞèÁ…åµ•¹Ñ½µµ½¹½Õ¹ÑÍmÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½‘t°™½Éµ…Ñµ½Õ¹ĞèÙ…±Õ”€ôø™½Éµ…Ñ9Õµ‰•È¡Ù…±Õ”°€Ğ¤ô¤ì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°Á…åµ•¹Ñ5•ÍÍ…”°¥É…ÅA…åµ•¹Ñ½¹™¥Éµ-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€½¹ÍĞÁ…åµ•¹Ñ5•ÍÍ…”€ôl‰½¹•…Í ˆ°€‰©…İ…±¤ˆ°€‰©••ˆˆ°€‰…Í ˆ°€‰¹½ÉÑ¡}ÑÉ…¹Í™•Èˆ°€‰‰…Í¡}ÍåÉ¥„‰t¹¥¹±Õ‘•Ì¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½¤€üİ…±±•ÑA…åµ•¹Ñ5•ÍÍ…”¡…µ½Õ¹Ğ°Í•±•Ñ•‘ÕÉÉ•¹ä°É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½¤€è­ÕÉ…¥µ¥A…åµ•¹Ñ5•ÍÍ…”¡…µ½Õ¹Ğ°Í•±•Ñ•‘ÕÉÉ•¹ä¤ì(€€€€€€€€€€€€€€€¥˜€¡¥Í	…Í¡MåÉ¥„€˜˜•á¥ÍÑÍMå¹Œ¡	M!}MeI%}EI}AQ ¤¤(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸…±° ‰Í•¹‘A¡½Ñ¼ˆ°ì¡…Ñ}¥è¡…Ñ%°Á¡½Ñ¼è	M!}MeI%}EI}AQ °…ÁÑ¥½¸èÁ…åµ•¹Ñ5•ÍÍ…”°Á…ÉÍ•}µ½‘”è€‰!Q50ˆ°É•Á±å}µ…É­ÕÀèì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒb«fƒbŸfb¿fbä€£b—bÇbÏbŸfƒb—b¯b£bŸb¨¤ˆ°…±±‰…­}‘…Ñ„è€‰‰…Í¡}ÍåÉ¥…}Á…¥ˆõt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfbßbÇfƒbŸfbÓb·fˆ°…±±‰…­}‘…Ñ„è€‰Ñ½Á}ÕÀˆõutôô¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°Á…åµ•¹Ñ5•ÍÍ…”°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒb«fƒbŸfb¿fbä€£b—bÇbÏbŸfƒb—b¯b£bŸb¨¤ˆ°…±±‰…­}‘…Ñ„è€‰­ÕÉ…¥µ¥}Á…¥ˆõt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfbßbÇfƒbŸfbÓb·fˆ°…±±‰…­}‘…Ñ„è€‰Ñ½Á}ÕÀˆõutô¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡É•¡…É•M•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰Á…åµ•¹Ñ}½¹™¥É´ˆ¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€…¥ÍÉåÁÑ½µ½Õ¹Ñ5•Ñ¡½¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½¤€ü€‹Šjƒ¾â<ƒbŸbÛbëbÜƒbf#ff/bœƒbçff$ƒbËbÄƒ
¯Šrƒb«fƒbŸfb¿fbä€£b—bÇbÏbŸfƒb—b¯b£bŸb¨§
ìƒb¯fƒbbÇbÏfƒb×f#bÇb¤ƒbŸfbÏfb¼¸ˆ€è€‹Šjƒ¾â<ƒbŸbÛbëbÜƒbf#ff/bœƒbçff$ƒbËbÄƒ
¯Šrƒb«fƒbŸfb¿fbä€£bbÇbÏfƒbÇffƒbŸfbçfff+b¤§
ìƒb¯fƒbbÇbÏfƒbÇffƒbŸffbçbŸffb¤¸ˆ°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€€€€€€€€€¥˜€¡É•¡…É•M•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÑÉ…¹Í…Ñ¥½¹}±¥¹¬ˆ¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸ÍÕ‰µ¥ÑÉåÁÑ½QÉ…¹Í…Ñ¥½¸¡¡…Ñ%°ÕÍ•É%°É•¡…É•M•ÍÍ¥½¸°Ñ•áĞ¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡É•¡…É•M•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰É••¥ÁĞˆ¤ì(€€€€€€€€€€€€€€€¥˜€ …¡…ÍI••¥ÁĞ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒb×f#bÇb¤ƒbf ƒfffƒbÏfb¼ƒbŸfb«b·f#f+fƒffbÜ¸ˆ°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞ‘ÕÁ±¥…Ñ•A•¹‘¥¹œ€ôÍÑ½É”¹‘•Á½Í¥ÑI•ÅÕ•ÍÑÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹ÕÍ•É%€ôôôÕÍ•É%€˜˜¥Ñ•´¹ÍÑ…ÑÕÌ€ôôô€‰Á•¹‘¥¹œˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡‘ÕÁ±¥…Ñ•A•¹‘¥¹œ¤ìÉ•¡…É•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠç¾â<ƒfb¿f+fƒbÏfb¼ƒb£bŸfb«bãbŸbÄƒfbÇbŸb³bçb¤ƒbŸfbb¿ffƒb£bÇff€Œ‘í‘ÕÁ±¥…Ñ•A•¹‘¥¹œ¹¥‘ô¹€¤ìô(€€€€€€€€€€€€€€€½¹ÍĞÉ•ÅÕ•ÍÑÕÉÉ•¹ä€ôl‰©½É‘…¸ˆ°€‰…±•É¥„ˆ°€‰±•‰…¹½¸‰t¹¥¹±Õ‘•Ì¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½¤(€€€€€€€€€€€€€€€€€€€€üÉ•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹ä(€€€€€€€€€€€€€€€€€€€€èl‰¥É…Å}é…¥¹}…Í ˆ°€‰¥É…Å}µ…ÍÑ•É…É‰t¹¥¹±Õ‘•Ì¡É•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½¤(€€€€€€€€€€€€€€€€€€€€€€€€ü¥É…ÅA…åµ•¹ÑÕÉÉ•¹ä¡É•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹äü¹½‘”€üü€‰UMˆ¤(€€€€€€€€€€€€€€€€€€€€€€€€è¹½Éµ…±¥é•ÕÉÉ•¹ä¡É•¡…É•M•ÍÍ¥½¸¹ÕÉÉ•¹ä€üüÕÉÉ•¹ÑUÍ•È¹ÕÉÉ•¹ä¤ì(€€€€€€€€€€€€€€€½¹ÍĞÉ•ÅÕ•ÍĞ€ôì¥è€¡ÍÑ½É”¹‘•Á½Í¥ÑI•ÅÕ•ÍÑÌ¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä°ÕÍ•É%°…µ½Õ¹ĞèÉ•¡…É•M•ÍÍ¥½¸¹…µ½Õ¹Ğ°‰…Í•µ½Õ¹ĞèÉ•¡…É•M•ÍÍ¥½¸¹‰…Í•µ½Õ¹Ğ°ÕÉÉ•¹äèÉ•ÅÕ•ÍÑÕÉÉ•¹ä°µ•Ñ¡½èÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€üü€‰­ÕÉ…¥µ¤ˆ°Á…åµ•¹Ñ=ÁÑ¥½¸èÉ•¡…É•M•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•Èˆ€ü€¡Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½ü¹…½Õ¹ÑÌü¹mÉ•¡…É•M•ÍÍ¥½¸¹Í½ÕÑ¡½Õ¹Ñ%¹‘•átü¹¹…µ”€üü¹Õ±°¤€è¹Õ±°°ÍÑ…ÑÕÌè€‰Á•¹‘¥¹œˆ°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€€€€€€€€€ÍÑ½É”¹‘•Á½Í¥ÑI•ÅÕ•ÍÑÌ¹ÁÕÍ ¡É•ÅÕ•ÍĞ¤ì(€€€€€€€€€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€…İ…¥Ğ¹½Ñ¥™å•Á½Í¥Ñ‘µ¥¸¡É•ÅÕ•ÍĞ°µ•ÍÍ…”¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒÂ~N ƒb«fƒbŸbÏb«fbŸfƒbÏfb¼ƒbŸfb«b·f#f+fƒf#b—bÇbÏbŸffƒfffbÇbŸb³bçb¤¹q¹q»Â~øƒbÇffƒbŸfbßfb è€Œ‘íÉ•ÅÕ•ÍĞ¹¥‘õq»Â~JÀƒbŸffb£fbèè€‘í™½Éµ…Ñ9Õµ‰•È¡É•ÅÕ•ÍĞ¹…µ½Õ¹Ğ°€Ğ¥ô‘íÉ•ÅÕ•ÍĞ¹ÕÉÉ•¹ä¹Íåµ‰½±õq¹q»bÏf+f?bÛbŸfƒbŸfbÇb×f+b¼ƒb«ffbŸb›f+f/bœƒb£bçffb¤ƒb·bÏbŸb£fƒb£bçb¼ƒfbßbŸb£fb¤ƒbŸffb£fbèƒbŸfbãbŸfbÄƒff(ƒbŸfbÏfb¼¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€¥˜€ ½yp½•µ½©¥¥ üémyqÍt¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹ŠnPƒbb¿bŸb¤ƒbŸbÏb«b»bÇbŸb°ƒfbçbÇfGfƒbŸfb—f+ff#b³f(ƒfb»b×b×b¤ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ì(€€€€€€€€€€€¥˜€¡µ•ÍÍ…”¹¡…Ğü¹ÑåÁ”€„ôô€‰ÁÉ¥Ù…Ñ”ˆ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹bŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfbŸbÏb«b»bÇbŸb°ƒfbçbÇfGfƒbŸfb—f+ff#b³f(ƒb£bfbŸf¸ˆ¤ì(€€€€€€€€€€€•µ½©¥%‘M•ÍÍ¥½¹Ì¹…‘¡ÕÍ•É%¤ì(€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~PƒbbÇbÏfƒbŸfb‹fƒbŸfb—f+ff#b³f(ƒbŸffb»b×bÔƒffƒb·bËfb¤Q•±•É…´ƒfb£bŸbÓbÇb§b0ƒf#ff+bÌƒbÇfbËf/bœƒbçbŸb¿f+f/bœ¹q¹q»bÏbbçf+b¼ƒffÕÍÑ½´µ½©¤%ƒb«ffbŸb›f+f/bœ¸ˆ¤ì(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€ô(€€€€€€€¥˜€¡•µ½©¥%‘M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤€˜˜Ñ•áĞ€˜˜€…Ñ•áĞ¹ÍÑ…ÉÑÍ]¥Ñ  ˆ¼ˆ¤¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤ì•µ½©¥%‘M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹ŠnPƒbb¿bŸb¤ƒbŸbÏb«b»bÇbŸb°ƒfbçbÇfGfƒbŸfb—f+ff#b³f(ƒfb»b×b×b¤ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ìô(€€€€€€€€€€€½¹ÍĞÕÍÑ½µµ½©¥%€ôÕÍÑ½µµ½©¥%‘É½µ5•ÍÍ…”¡µ•ÍÍ…”¤ì(€€€€€€€€€€€½¹ÍĞ¹Õµ•É¥%€ôÑ•áĞ¹µ…Ñ  ½yq‘ìà°ÌÁô¼¤ü¹lÁtì(€€€€€€€€€€€•µ½©¥%‘M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡ÕÍÑ½µµ½©¥%ñğ¹Õµ•É¥%¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒbŸbÏb«b»bÇbŸb°ÕÍÑ½´µ½©¤%éq¹q¸ñ½‘”ø‘íÕÍÑ½µµ½©¥%€üü¹Õµ•É¥%‘ôğ½½‘”ùq¹q»bŸfbÏb¸ƒbŸfbÇffƒf#bŸbÏb«b»b¿ffƒff(ƒb«bçb¿f+fƒbf+ff#fb¤ƒbŸfbËbÄ¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šv0ƒffƒbb³b¼ÕÍÑ½´µ½©¤%¸ƒbŸfbÇfbÈƒbŸffbÇbÏfƒf+b£b¿f ƒb—f+ff#b³f+f/bœƒbçbŸb¿f+f/bœ¸ƒbbÇbÏfƒbŸfb—f+ff#b³f(ƒfb£bŸbÓbÇb¤ƒffƒb·bËfb¤Q•±•É…·b0ƒbf ƒbbÇbÏfƒbŸfbÇffƒb—bÃbœƒfbŸfƒfb¿f+f¸ˆ¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€ô(€€€€€€€¥˜€ ½yp½Ñ•ÍÑ¹•İÕÍ•ÉÍ¡…¹¹•° üémyqÍt¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹ŠnPƒfbÃbœƒbŸfbfbÄƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ì(€€€€€€€€€€€¥˜€ …¹•İUÍ•ÉÍ¡…Ñ%¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šv0ƒffƒb«f?bÛb£bÜƒf#b³fb¤ƒb—bÓbçbŸbÄƒbŸffbÏb«b»b¿ff+fƒbŸfb³b¿b¼¸ƒbbÇbÏf€½Í•Ñ¹•İÕÍ•ÉÍ¡…¹¹•°ƒb¿bŸb»fƒbŸffb³ff#bçb¤ƒbŸffbßff#b£b§b0ƒbf ƒbŸbÛb£bÜ9]}UMIM}!Q}%ƒff(ƒb—bçb¿bŸb¿bŸb¨ƒbŸfbŸbÏb«bÛbŸfb¤¸ƒbÇbŸb£bÜƒbŸfb¿bçf#b¤ƒf#b·b¿fƒfbœƒf+fff(¸ˆ¤ì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥Ğ…±° ‰Í•¹‘5•ÍÍ…”ˆ°ì¡…Ñ}¥è¹•İUÍ•ÉÍ¡…Ñ%°Ñ•áĞè€‹Â~¨€ñˆûbŸb»b«b£bŸbÄƒffbŸb¤ƒbŸfb—bÓbçbŸbÇbŸb¨ğ½ˆùq¹q»ŠrƒbÏb«b×fƒb—ff$ƒfbÃfƒbŸffb³ff#bçb¤¿bŸfffbŸb¤ƒb—bÓbçbŸbÇbŸb¨ƒb«bÏb³f+fƒbŸffbÏb«b»b¿ff+fƒf#bßfb£bŸb¨ƒbŸfb»b¿fbŸb¨ƒbŸfb³b¿f+b¿b¤ƒf#bŸfffb«ffb¤ƒf#bŸfffbëbŸb¤¸ˆ°Á…ÉÍ•}µ½‘”è€‰!Q50ˆô¤ì(€€€€€€€€€€€€€€€¥˜€ …É•ÍÕ±Ğ¹½¬¤ì(€€€€€€€€€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰9•ÜµÕÍ•È¹½Ñ¥™¥…Ñ¥½¸Ñ•ÍĞ™…¥±•èˆ°É•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠv0ƒfbÓfƒb—bÇbÏbŸfƒbŸfbŸb»b«b£bŸbÄƒb—ff$€ñ½‘”ø‘í•Í…Á•!Ñµ°¡¹•İUÍ•ÉÍ¡…Ñ%¥ôğ½½‘”ø¹q»bÏb£b Q•±•É…´è€‘í•Í…Á•!Ñµ°¡É•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‹bëf+bÄƒfbçbÇf#fˆ¥õq¹q»b«b·ffƒffƒb—bÛbŸfb¤ƒbŸfb£f#b¨ƒf#ffb·fƒb×fbŸb·f+b¤ƒb—bÇbÏbŸfƒbŸfbÇbÏbŸb›f¹€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒfb³b´ƒbŸb»b«b£bŸbÄƒffbŸb¤ƒbŸfb—bÓbçbŸbÇbŸb¨ƒb—ff$€ñ½‘”ø‘í•Í…Á•!Ñµ°¡¹•İUÍ•ÉÍ¡…Ñ%¥ôğ½½‘”ø¸ƒbÏb«b×fƒb—ff+fbœƒbf+bÛf/bœƒb—bÓbçbŸbÇbŸb¨ƒb·bŸfbŸb¨ƒbŸfbßfb£bŸb¨¹€¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰9•ÜµÕÍ•È¹½Ñ¥™¥…Ñ¥½¸Ñ•ÍĞÉ•ÅÕ•ÍĞ™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šv0ƒb«bçbÃbÄƒbŸfbŸb«b×bŸfƒb£f#bŸb³fb¤Q•±•É…´ƒbb¯fbŸb„ƒbŸb»b«b£bŸbÄƒbŸfb—bÓbçbŸbÄ¸ƒb«b·ffƒffƒbŸb«b×bŸfƒbŸfb£f#b¨ƒb¯fƒbbçb¼ƒbŸffb·bŸf#fb¤¸ˆ¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€¥˜€ ½yp½Í•Ñ¹•İÕÍ•ÉÍ¡…¹¹•° üémyqÍt¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹ŠnPƒfbÃbœƒbŸfbfbÄƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ¤ì(€€€€€€€€€€€¥˜€ …lÉ½ÕÀœ°€ÍÕÁ•ÉÉ½ÕÀt¹¥¹±Õ‘•Ì¡µ•ÍÍ…”¹¡…Ğü¹ÑåÁ”¤¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Â~NˆƒbbÛfƒbŸfb£f#b¨ƒb—ff$ƒbŸffb³ff#bçb¤ƒbŸfb«f(ƒb«bÇf+b¼ƒbŸbÏb«fb£bŸfƒbŸfb«fb£f+fbŸb¨ƒff+fbŸb0ƒb¯fƒbbÇbÏfƒfbÃbœƒbŸfbfbÄƒb¿bŸb»ffbœéq¹q¸ñ½‘”ø½Í•Ñ¹•İÕÍ•ÉÍ¡…¹¹•°ğ½½‘”øˆ¤ì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€‰¥¹‘9•İUÍ•ÉÍ9½Ñ¥™¥…Ñ¥½¹É½ÕÀ¡¡…Ñ%¤ì(€€€€€€€€€€€€€€€½¹ÍĞ½İ¹•ÉÉ½ÕÁM½Á”€ô‰Õ¥±‘=İ¹•É=¹±å½µµ…¹‘I•ÅÕ•ÍÑÌ¡=]9I}%°ÕÍ•É	½Ñ½µµ…¹‘Ì°½İ¹•É=¹±å	½Ñ½µµ…¹‘Ì°¡…Ñ%¤¹™¥¹¡É•ÅÕ•ÍĞ€ôøÉ•ÅÕ•ÍĞ¹Í½Á”¹ÑåÁ”€ôôô€‰¡…Ñ}µ•µ‰•Èˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡½İ¹•ÉÉ½ÕÁM½Á”¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ½µµ…¹‘I•ÍÕ±Ğ€ô…İ…¥Ğ…±° ‰Í•Ñ5å½µµ…¹‘Ìˆ°½İ¹•ÉÉ½ÕÁM½Á”¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ …½µµ…¹‘I•ÍÕ±Ğ¹½¬¤½¹Í½±”¹İ…É¸ ‰=İ¹•Èµ½¹±äÉ½ÕÀ½µµ…¹Í½Á”Í•ÑÕÀ™…¥±•èˆ°½µµ…¹‘I•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«fƒbÇb£bÜƒfbÃfƒbŸffb³ff#bçb¤ƒb£ffbŸb¤ƒbŸfb—bÓbçbŸbÇbŸb¨¹q¹q»Â~P¡…Ğ%è€ñ½‘”ø‘í•Í…Á•!Ñµ°¡¡…Ñ%¥ôğ½½‘”ùq¹q»bÏb«b×fƒffbœƒb—bÓbçbŸbÇbŸb¨ƒbŸfb«bÏb³f+fƒbŸfb³b¿f+b¼ƒf#bßfb£bŸb¨ƒbŸfb»b¿fbŸb¨ƒbŸfb³b¿f+b¿b¤ƒf#bŸfffb«ffb¤ƒf#bŸfffbëbŸb¤¸ƒffƒfbÇbÏfƒb—bÓbçbŸbÇbŸb¨ƒb«bÏb³f+fƒb³fbŸbçf+b¤ƒfffbÏb«b»b¿ff+fƒbŸfbÏbŸb£ff+f¹€¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰½Õ±¹½ĞÍ…Ù”Ñ¡”¹•ÜµÕÍ•È¹½Ñ¥™¥…Ñ¥½¸‘•ÍÑ¥¹…Ñ¥½¸èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb«bçbÃbÄƒb·fbàƒb—bçb¿bŸb¿bŸb¨ƒbŸffb³ff#bçb¤¸ƒb«bfb¼ƒbfƒfffbŸb¨ƒbŸfb£f#b¨ƒfbŸb£fb¤ƒfffb«bŸb£b¤ƒbf ƒbŸbÏb«b»b¿f9]}UMIM}!Q}%ƒff(ƒfb«bëf+bÇbŸb¨ƒbŸfbŸbÏb«bÛbŸfb¤¸ˆ¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€½¹ÍĞÍÑ…ÉÑ5…Ñ €ôÑ•áĞ¹µ…Ñ  ½yp¼¡ÍÑ…ÉÑñµ•¹Ô¤ üémyqÍt¬¤ü üéqÌ¬ ¸¬¤¤ü½¤¤ì(€€€€€€€¥˜€¡ÍÑ…ÉÑ5…Ñ ¤ì(€€€€€€€€€€€¥˜€¡…•ÍÍ½¹™¥œ¹±½¥¸ü¹•¹…‰±•€ôôô™…±Í”€˜˜€…¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~j¬ƒb«bÏb³f+fƒbŸfb¿b»f#fƒb—ff$ƒbŸfb£f#b¨ƒfbëffƒb·bŸff+f/bœ¸ˆ¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€ô(€€€€€€€€€€€½¹ÍĞ¹½Ü€ô…Ñ”¹¹½Ü ¤ì(€€€€€€€€€€€½¹ÍĞ±…ÍÑMÑ…ÉĞ€ôÉ••¹ÑMÑ…ÉÑI•ÍÁ½¹Í•Ì¹•Ğ¡ÕÍ•É%¤€üü€Àì(€€€€€€€€€€€¥˜€¡¹½Ü€´±…ÍÑMÑ…ÉĞ€ğ€ÔÀÀÀ¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€É••¹ÑMÑ…ÉÑI•ÍÁ½¹Í•Ì¹Í•Ğ¡ÕÍ•É%°¹½Ü¤ì(€€€€€€€€€€€±•…É%¹Ñ•É…Ñ¥Ù•M•ÍÍ¥½¹Ì¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Á•¹‘¥¹A¡½¹•Y•É¥™¥…Ñ¥½¸¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°Á¡½¹•Y•É¥™¥…Ñ¥½¹5•ÍÍ…”¡Á•¹‘¥¹A¡½¹•Y•É¥™¥…Ñ¥½¸¹•Ğ¡ÕÍ•É%¤¹•áÁ•Ñ•¤¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€ „¡…İ…¥Ğ¥ÍMÕ‰ÍÉ¥‰•¡ÕÍ•É%¤¤¤ì(€€€€€€€€€€€€€€€Á•¹‘¥¹MÑ…ÉÑA…å±½…‘Ì¹Í•Ğ¡ÕÍ•É%°ÍÑ…ÉÑ5…Ñ¡lÉt¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÉ•µ½Ù•	½ÑÑ½µ-•å‰½…É¡¡…Ñ%¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ÍÕ‰ÍÉ¥ÁÑ¥½¹5•ÍÍ…” ¤°µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€ô(€€€€€€€€€€€½¹ÍĞÁ…å±½…€ôÍÑ…ÉÑ5…Ñ¡lÉtì(€€€€€€€€€€€¥˜€ ¡É•ÅÕ¥É•A¡½¹•=¹1½¥¸ñğÁ…å±½…ü¹µ…Ñ  ½x üé5añA1UL¤´¡q¬¤½¤¤¤€˜˜€…ÕÉÉ•¹ÑUÍ•È¹Á¡½¹•Y•É¥™¥•¤ì(€€€€€€€€€€€€€€€½¹ÍĞ•áÁ•Ñ•€ôMÑÉ¥¹œ¡5…Ñ ¹™±½½È¡5…Ñ ¹É…¹‘½´ ¤€¨€Ô¤€¬€Ä¤ì(€€€€€€€€€€€€€€€Á•¹‘¥¹A¡½¹•Y•É¥™¥…Ñ¥½¸¹Í•Ğ¡ÕÍ•É%°ìÁ…å±½…°•áÁ•Ñ•ô¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°Á¡½¹•Y•É¥™¥…Ñ¥½¹5•ÍÍ…”¡•áÁ•Ñ•¤¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€ô(€€€€€€€€€€€…İ…¥ĞÉ•µ½Ù•	½ÑÑ½µ-•å‰½…É¡¡…Ñ%¤ì(€€€€€€€€€€€…İ…¥Ğ½µÁ±•Ñ•MÑ…ÉĞ¡¡…Ñ%°ÕÍ•É%°Á…å±½…°ÑÉÕ”¤ì(€€€€€€€ô(€€€€€€€•±Í”¥˜€ ½yp½…¹•° üémyqÍt¬¤ü½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì(€€€€€€€€€€€½É‘•ÉÍ¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šrƒb«fƒb—fbëbŸb„ƒbŸfbçfff+b¤ƒbŸfb·bŸff+b¤¸ˆ°¥Í‘µ¥¸¡ÕÍ•É%¤€ü…‘µ¥¹-•å‰½…É€è¥¹±¥¹•-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤ñğ9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤ì…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹b—bçb¿bŸb¼ƒffbŸb¤ƒbŸfb«fbçf+fbŸb¨ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜƒbçb£bÄƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤¸ˆ°…‘µ¥¹-•å‰½…É¤ìô(€€€€€€€€€€€½¹ÍĞ¹½Éµ…±¥é•‘Q…É•Ğ€ô¹½Éµ…±¥é•Q•±•É…µ¡…ÑQ…É•Ğ¡Ñ•áĞ¹ÑÉ¥´ ¤¤ì(€€€€€€€€€€€¥˜€ …¹½Éµ…±¥é•‘Q…É•Ğ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‰%¹Ù…±¥¡…¹¹•°¸M•¹ÕÍ•É¹…µ”°„¹Õµ•É¥Œ%ÍÕ …Ì€´ÄÀÀÄÈÌĞÔØÜàäÀ°½È„Ù…±¥Ğ¹µ”±¥¹¬¸ˆ¤ì(€€€€€€€€€€€…•ÍÍ½¹™¥œ¹…Ñ¥Ù…Ñ¥½¹¡…¹¹•°€ôì¡…¹¹•°è¹½Éµ…±¥é•‘Q…É•Ğ°•¹…‰±•èÑÉÕ”ôì(€€€€€€€€€€€ÑÉäìİÉ¥Ñ•¥±•Må¹Œ¡…•ÍÍ½¹™¥A…Ñ °€‘í)M=8¹ÍÑÉ¥¹¥™ä¡…•ÍÍ½¹™¥œ°¹Õ±°°€È¥õq¹€°ì•¹½‘¥¹œè€‰ÕÑ˜àˆ°µ½‘”è€Á¼ØÀÀô¤ì…Ñ¥Ù…Ñ¥½¹¡…¹¹•±Q…É•Ğ€ô¹½Éµ…±¥é•‘Q…É•Ğì…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%€ô¹½Éµ…±¥é•Q•±•É…µ¡…ÑQ…É•Ğ¡¹½Éµ…±¥é•‘Q…É•Ğ¤ì…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒb«fƒb·fbàƒffbŸb¤ƒbŸfb«fbçf+fbŸb¨è€ñ½‘”ø‘í•Í…Á•!Ñµ°¡¹½Éµ…±¥é•‘Q…É•Ğ¥ôğ½½‘”ø¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ìô(€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì½¹Í½±”¹•ÉÉ½È ‰½Õ±¹½ĞÍ…Ù”…Ñ¥Ù…Ñ¥½¸¡…¹¹•°èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰ÍÑ½É…”•ÉÉ½Èˆ¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‰½Õ±¹½ĞÍ…Ù”Ñ¡”…Ñ¥Ù…Ñ¥½¸¡…¹¹•°¸¡•¬İÉ¥Ñ”…•ÍÌ…¹ÑÉä……¥¸¸ˆ¤ìô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡½É‘•ÉÍ¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤ñğ9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤ì(€€€€€€€€€€€€€€€½É‘•ÉÍ¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Â~RHƒbb¿b»fƒb—bçb¿bŸb¼ƒffbŸb¤ƒbŸfbßfb£bŸb¨ƒffƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒfbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€½¹ÍĞ¹½Éµ…±¥é•‘Q…É•Ğ€ô¹½Éµ…±¥é•Q•±•É…µ¡…ÑQ…É•Ğ¡Ñ•áĞ¹ÑÉ¥´ ¤¤ì(€€€€€€€€€€€¥˜€ …¹½Éµ…±¥é•‘Q…É•Ğ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb×f+bëb¤ƒbŸfffbŸb¤ƒbëf+bÄƒb×bŸfb·b¤¸ƒbbÇbÏfÕÍ•É¹…µ”ƒbf ƒfbçbÇfGff/bœƒfb¯f€ñ½‘”ø´ÄÀÀÄÈÌĞÔØÜàäÀğ½½‘”øƒbf ƒbÇbŸb£bÜƒffbŸb¤ƒb×b·f+b·f/bœ¸ƒbbÇbÏf€½…¹•°ƒffb—fbëbŸb„¸ˆ¤ì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€Í…Ù•=É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Ì¡¹½Éµ…±¥é•‘Q…É•Ğ°ÑÉÕ”¤ì(€€€€€€€€€€€€€€€½É‘•ÉÍ¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«fƒb·fbàƒffbŸb¤ƒbŸfbßfb£bŸb¨ƒf#b«fbçf+ffbœè€ñ½‘”ø‘í•Í…Á•!Ñµ°¡¹½Éµ…±¥é•‘Q…É•Ğ¥ôğ½½‘”ùq¹q»b«bfb¼ƒffƒb—bÛbŸfb¤ƒbŸfb£f#b¨ƒffffbŸb¤ƒf#ffb·fƒb×fbŸb·f+b¤ƒbŸffbÓbÄ¹€°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰½Õ±¹½ĞÍ…Ù”½É‘•ÉÌ¡…¹¹•°Í•ÑÑ¥¹Ìèˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰ÍÑ½É…”•ÉÉ½Èˆ¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šv0ƒb«bçbÃbÄƒb·fbàƒb—bçb¿bŸb¼ƒffbŸb¤ƒbŸfbßfb£bŸb¨¸ƒb«b·ffƒffƒb×fbŸb·f+b¤ƒbŸffb«bŸb£b¤ƒb¯fƒbbçb¼ƒbŸffb·bŸf#fb¤¸ˆ¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡l‰É…Í¡Äˆ°€‰…É‘Ìˆ°€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ°€‰…¤‰t¹¥¹±Õ‘•Ì¡Ñ•áĞ¹µ…Ñ  ½yp¼¡m„µét¬¤ üémyqÍt¬¤ü½¤¤ü¹lÅtü¹Ñ½1½İ•É…Í” ¤€üü€ˆˆ¤¤ì(€€€€€€€€€€€½¹ÍĞ½µµ…¹€ôÑ•áĞ¹µ…Ñ  ½yp¼¡m„µét¬¤ üémyqÍt¬¤ü½¤¥lÅt¹Ñ½1½İ•É…Í” ¤ì(€€€€€€€€€€€±•…É%¹Ñ•É…Ñ¥Ù•M•ÍÍ¥½¹Ì¡ÕÍ•É%¤ì(€€€€€€€€€€€…İ…¥ĞÉ•µ½Ù•	½ÑÑ½µ-•å‰½…É¡¡…Ñ%¤ì(€€€€€€€€€€€¥˜€¡½µµ…¹€ôôô€‰É…Í¡Äˆ¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~N¾âgfbÏfƒbŸfbÇbÓf	q¹q»bŸb»b«bÄƒbŸfffb×b¤ƒbŸfb«f(ƒb«bÇf+b¼ƒbßfb ƒbŸfb»b¿fb¤ƒfffbœèˆ°Í•ÉÙ¥•Í-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡½µµ…¹€ôôô€‰…É‘Ìˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…É‘…Ñ•½É¥•Í-•å‰½…É¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡½µµ…¹€ôôô€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…±±MÕ‰ÍÉ¥ÁÑ¥½¹Í-•å‰½…É¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…¥Ñ¥Ù…Ñ¥½¹-•å‰½…É¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡Á•¹‘¥¹A¡½¹•Y•É¥™¥…Ñ¥½¸¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞ¡…±±•¹”€ôÁ•¹‘¥¹A¡½¹•Y•É¥™¥…Ñ¥½¸¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Ñ•áĞ¹ÑÉ¥´ ¤€„ôô¡…±±•¹”¹•áÁ•Ñ•¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠv0ƒbŸfbÇffƒbëf+bÄƒfbßbŸb£f¸ƒb·bŸf#fƒfbÇb¤ƒbb»bÇf$ƒf#bŸfb«b ƒbŸfbÇffƒbŸffbçbÇf#bØè€‘í¡…±±•¹”¹•áÁ•Ñ•‘õ€¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€ô(€€€€€€€€€€€Á•¹‘¥¹A¡½¹•Y•É¥™¥…Ñ¥½¸¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€½¹ÍĞÙ•É¥™¥•‘UÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€Ù•É¥™¥•‘UÍ•È¹Á¡½¹•Y•É¥™¥•€ôÑÉÕ”ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‹Šrƒb«fƒbŸfb«b·ffƒb£fb³bŸb´¸ˆ¤ì(€€€€€€€€€€€…İ…¥Ğ½µÁ±•Ñ•MÑ…ÉĞ¡¡…Ñ%°ÕÍ•É%°¡…±±•¹”¹Á…å±½…°	½½±•…¸¡¡…±±•¹”¹Á…å±½…¤¤ì(€€€€€€€ô(€€€€€€€•±Í”¥˜€ ¡Ñ•áĞ€ôôô€ˆ½…‘µ¥¸ˆñğÑ•áĞ€ôôô€ˆ½­´ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€€€€€±•…É%¹Ñ•É…Ñ¥Ù•M•ÍÍ¥½¹Ì¡ÕÍ•É%¤ì(€€€€€€€€€€€…İ…¥ĞÍ•¹‘‘µ¥¹5•¹Ô¡¡…Ñ%¤ì(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡É•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤ñğ¡…Ñ%€„ôôÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Â~RHƒb—b¿bŸbÇb¤ƒffbŸb«f+b´A$ƒfb«bŸb·b¤ƒfffbŸffƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒffbÜ¸ˆ¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€ …Ñ•áĞ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒff+fb¤ƒfb×f+b¤ƒffbßb0ƒbf €½…¹•°ƒffb—fbëbŸb„¸ˆ¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰±¥•¹Ñ}ÕÍ•É}¥ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ñ%€ô9Õµ‰•È¡Ñ•áĞ¹ÑÉ¥´ ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ğ€ôÍÑ½É”¹ÕÍ•ÉÍmMÑÉ¥¹œ¡Ñ…É•Ñ%¥tì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥ÍM…™•%¹Ñ••È¡Ñ…É•Ñ%¤ñğÑ…É•Ñ%€ğô€Àñğ€…Ñ…É•ĞñğÑ…É•Ğ¹‰…¹¹•¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒf+b³b ƒbfƒf+ff#fƒbŸffbÏb«b»b¿fƒfb¼ƒb£b¿bŒƒbŸfb£f#b«b0ƒf#bfƒf+ff#fƒb·bÏbŸb£fƒbëf+bÄƒfb·bãf#bÄ¸ƒbbÇbÏfQ•±•É…´%ƒb×b·f+b·f/bœ¸ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ•á¥ÍÑ¥¹œ€ôÍÑ½É”¹É•Í•±±•ÉÁ¥±¥•¹ÑÌ¹™¥¹¡±¥•¹Ğ€ôø9Õµ‰•È¡±¥•¹Ğ¹ÕÍ•É%¤€ôôôÑ…É•Ñ%¤ì(€€€€€€€€€€€€€€€¥˜€¡•á¥ÍÑ¥¹œ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠç¾â<ƒfbÃbœƒbŸfb·bÏbŸb ƒfbÇb«b£bÜƒfbÏb£ff/bœƒb£ffb«bŸb´€Œ‘í•á¥ÍÑ¥¹œ¹¥‘ô€ ‘í•á¥ÍÑ¥¹œ¹…Ñ¥Ù”€ü€‹ffbçfGfˆ€è€‹ff#ff#f‰ô¤¸ƒbŸfb«b´ƒbÏb³ffGfƒfb—bçbŸb¿b¤ƒbŸfb«fbçf+fƒbf ƒb«b¿f#f+bÄƒbŸfffb«bŸb´¹€¤ì(€€€€€€€€€€€€€€€½¹ÍĞÉ•‘•¹Ñ¥…°€ôÉ•…Ñ•I•Í•±±•ÉÁ¥É•‘•¹Ñ¥…° ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ±¥•¹Ğ€ôì¥è€¡ÍÑ½É”¹É•Í•±±•ÉÁ¥±¥•¹ÑÌ¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä°ÕÍ•É%èÑ…É•Ñ%°­•å!…Í èÉ•‘•¹Ñ¥…°¹­•å!…Í °­•åAÉ•™¥àèÉ•‘•¹Ñ¥…°¹­•åAÉ•™¥à°…Ñ¥Ù”èÑÉÕ”°µ…É­ÕÁA•É•¹Ğè€À°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€€€€€€€€€ÍÑ½É”¹É•Í•±±•ÉÁ¥±¥•¹ÑÌ¹ÁÕÍ ¡±¥•¹Ğ¤ì(€€€€€€€€€€€€€€€É•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb—b×b¿bŸbÄƒffb«bŸb´A$ƒfffbÏb«b»b¿f€‘íÑ…É•Ğ¹‘¥ÍÁ±…å9…µ”€ü•Í…Á•!Ñµ°¡Ñ…É•Ğ¹‘¥ÍÁ±…å9…µ”¤€èÑ…É•Ñ%‘ô¹q¹q»Â~RDƒbŸfffb«bŸb´€£f+bãfbÄƒfbÇb¤ƒf#bŸb·b¿b¤ƒffbÜ¤éq¸ñ½‘”ø‘íÉ•‘•¹Ñ¥…°¹­•åôğ½½‘”ùq¹q»bbÇbÏffƒffbçff+fƒbçb£bÄƒffbŸb¤ƒb‹ffb¤¸ƒfbœƒf+f?b·fbàƒbŸfffb«bŸb´ƒbŸffbŸffƒff(ƒfbŸbçb¿b¤ƒbŸfb£f+bŸfbŸb«blƒb»bËfGfƒfbÏb»b¤ƒfb¿f$ƒbŸfbçff+fƒbŸfb‹f¹q¹q»bŸfbÇb×f+b¼ƒf+f?b¿bŸbÄƒffƒb·bÏbŸb ƒbŸffbÏb«b»b¿fƒbŸfb·bŸff(¸ƒf+ffffƒb«bçb¿f+fƒfbŸfbĞƒbŸfbÏbçbÄƒffƒff#b·b¤A$¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~2@ƒb—b¿bŸbÇb¤ƒff#bËbçf(A$ˆ°…±±‰…­}‘…Ñ„è€‰É•Í•±±•É}…Á¥}…‘µ¥¸ˆõutô¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰µ…É­ÕÀˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ±¥•¹Ğ€ôÉ•Í•±±•ÉÁ¥±¥•¹Ñ	å%¡Í•ÍÍ¥½¸¹±¥•¹Ñ%¤ì(€€€€€€€€€€€€€€€½¹ÍĞÙ…±Õ”€ô9Õµ‰•È¡Ñ•áĞ¹ÑÉ¥´ ¤¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€¥˜€ …±¥•¹Ğ¤ìÉ•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffƒbb³b¼ƒbÏb³fƒbŸfff#bËfGbä¸ˆ°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ìô(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡Ù…±Õ”¤ñğÙ…±Õ”€ğ€ÀñğÙ…±Õ”€ø€ÔÀÀ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfbÏb£b¤ƒff€Àƒb—ff$€ÔÀÃb0ƒfb¯f€ÄÔƒbf €ÈÔ¸Ô¸ˆ¤ì(€€€€€€€€€€€€€€€±¥•¹Ğ¹µ…É­ÕÁA•É•¹Ğ€ô9Õµ‰•È¡Ù…±Õ”¹Ñ½¥á• È¤¤ì(€€€€€€€€€€€€€€€±¥•¹Ğ¹ÕÁ‘…Ñ•‘Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€€€€€€€€€É•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒŠrƒb«fƒbÛb£bÜƒfbŸfbĞƒbŸfff#bËfGbä€Œ‘í±¥•¹Ğ¹¥‘ôƒbçff$€‘í™½Éµ…Ñ9Õµ‰•È¡±¥•¹Ğ¹µ…É­ÕÁA•É•¹Ğ°€È¥ô”¹€°É•Í•±±•ÉÁ¥±¥•¹Ñ-•å‰½…É¡±¥•¹Ğ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€É•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒb—b¿bŸbÇb¤A'blƒbŸfb«b´ƒbŸfff#b·b¤ƒf#bŸb£b¿bŒƒffƒb³b¿f+b¼¸ˆ°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í=İ¹•È¡ÕÍ•É%¤€˜˜…‘µ¥¹5…¹…•µ•¹ÑM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô…‘µ¥¹5…¹…•µ•¹ÑM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€½¹ÍĞ…‘µ¥¹%€ô9Õµ‰•È¡Ñ•áĞ¹ÑÉ¥´ ¤¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰…‘ˆñğ€…9Õµ‰•È¹¥ÍM…™•%¹Ñ••È¡…‘µ¥¹%¤ñğ…‘µ¥¹%€ğô€Àñğ…‘µ¥¹%€ôôô=]9I}%¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfQ•±•É…´%ƒb×b·f+b·f/bœƒffbÓbÇfƒb‹b»bÇb0ƒf#fbœƒf+fffƒb—bÛbŸfb¤ƒbŸffbŸffƒffbÓbÇfƒb—bÛbŸff(¸ˆ°…‘µ¥¹5…¹…•µ•¹Ñ-•å‰½…É ¤¤ì(€€€€€€€€€€€•±Í”¥˜€¡ÍÑ½É”¹…‘µ¥¹%‘Ì¹¥¹±Õ‘•Ì¡…‘µ¥¹%¤¤ì(€€€€€€€€€€€€€€€…‘µ¥¹5…¹…•µ•¹ÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šç¾â<ƒfbÃbœƒbŸfb·bÏbŸb ƒfbÓbÇfƒb£bŸffbçf¸ˆ°…‘µ¥¹5…¹…•µ•¹Ñ-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€ÍÑ½É”¹…‘µ¥¹%‘Ì¹ÁÕÍ ¡…‘µ¥¹%¤ì(€€€€€€€€€€€€€€€…‘µ¥¹5…¹…•µ•¹ÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fb¨ƒb—bÛbŸfb¤ƒbŸffbÓbÇfƒb£fb³bŸb´¹q¹q»Â~PQ•±•É…´%è€‘í…‘µ¥¹%‘õq¹q»f+ffffƒbŸfb‹fƒb—bÇbÏbŸf€½…‘µ¥¸ƒbf €½­´ƒfb—b¿bŸbÇb¤ƒbŸfb£f#b¨¹€°…‘µ¥¹5…¹…•µ•¹Ñ-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞ±½½­ÕÀ€ô…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡±½½­ÕÀ¹­¥¹€ôôô€‰ÕÍ•Èˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ñ%€ô…½Õ¹Ñ%‘É½µ½‘”¡Ñ•áĞ¤€üü9Õµ‰•È¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥ÍM…™•%¹Ñ••È¡Ñ…É•Ñ%¤ñğÑ…É•Ñ%€ğô€Àñğ€…ÍÑ½É”¹ÕÍ•ÉÍmMÑÉ¥¹œ¡Ñ…É•Ñ%¥t¤ì(€€€€€€€€€€€€€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffƒf+b«fƒbŸfbçb¯f#bÄƒbçff$ƒfbÏb«b»b¿fƒb£fbÃbœ%ƒbf ƒbŸfff#b¼¸ƒb«fƒb—fbëbŸb„ƒbçfff+b¤ƒbŸfb£b·b¯b0ƒbŸb»b«bÄƒbŸfbçfff+b¤ƒbŸffbßff#b£b¤ƒffƒbŸffbŸb›fb¤¸ˆ°…‘µ¥¹UÍ•ÉÍ-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°…‘µ¥¹UÍ•ÉQ•áĞ¡Ñ…É•Ñ%¤°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹ŠzTƒb—bÛbŸfb¤ƒbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„è€‰…½Õ¹Ñ}…‘ˆô°ìÑ•áĞè€‹ŠzXƒb»b×fƒbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„è€‰…½Õ¹Ñ}İ¥Ñ¡‘É…Üˆõt°mìÑ•áĞè€‹Â~j¬ƒb·bãbÄˆ°…±±‰…­}‘…Ñ„è€‰…½Õ¹Ñ}‰…¸ˆô°ìÑ•áĞè€‹ŠrƒffƒbŸfb·bãbÄˆ°…±±‰…­}‘…Ñ„è€‰…½Õ¹Ñ}Õ¹‰…¸ˆõt°mìÑ•áĞè€‹Â~Rdƒb—b¿bŸbÇb¤ƒbŸffbÏb«b»b¿ff+fˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}ÕÍ•ÉÌˆõutô¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€½¹ÍĞ½É‘•É%€ô9Õµ‰•È¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ½É‘•È€ôÍÑ½É”¹½É‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô½É‘•É%¤ì(€€€€€€€€€€€€€€€¥˜€ …½É‘•È¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffƒf+b«fƒbŸfbçb¯f#bÄƒbçff$ƒbßfb ƒb£fbÃbœƒbŸfbÇff¸ˆ°…‘µ¥¹=É‘•ÉÍ-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°…‘µ¥¹=É‘•ÉQ•áĞ¡½É‘•È¤°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rƒb«b·b¿f+b¬ƒbŸfb·bŸfb¤ˆ°…±±‰…­}‘…Ñ„è…‘µ¥¹}½É‘•É}É•™É•Í¡|‘í½É‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Â~nDƒb—fbëbŸb„ƒfb¿f$ƒbŸffbËf#fGb¼ˆ°…±±‰…­}‘…Ñ„è…‘µ¥¹}½É‘•É}…¹•±|‘í½É‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~Rdƒb—b¿bŸbÇb¤ƒbŸfbßfb£bŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}½É‘•ÉÌˆõutô¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰Ñ…É•Ğˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ñ%€ô…½Õ¹Ñ%‘É½µ½‘”¡Ñ•áĞ¤€üü9Õµ‰•È¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥ÍM…™•%¹Ñ••È¡Ñ…É•Ñ%¤ñğÑ…É•Ñ%€ğô€ÀñğÑ…É•Ñ%€ôôô=]9I}%ñğ€¡Í•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ€˜˜Ñ…É•Ñ%€„ôô=]9I}%€˜˜€…ÍÑ½É”¹ÕÍ•ÉÍmMÑÉ¥¹œ¡Ñ…É•Ñ%¥t¤¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffƒbb³b¼ƒb·bÏbŸb£f/bœƒfbÏb³ff/bœƒb£fbÃbœƒbŸfbÇffƒbf ƒbŸfff#b¼¸ƒb«bfb¼ƒffƒb£f+bŸfbŸb¨ƒbŸfb·bÏbŸb£b0ƒf#f+b³b ƒbfƒf+ff#fƒbŸffbÏb«b»b¿fƒfb¼ƒb£b¿bŒƒbŸfb£f#b¨ƒbf#ff/bœ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹Ñ…É•Ñ%€ôÑ…É•Ñ%ì(€€€€€€€€€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰‰…¸ˆñğÍ•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰Õ¹‰…¸ˆ¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ğ€ô•ÑUÍ•È¡Ñ…É•Ñ%¤ì(€€€€€€€€€€€€€€€€€€€€€€€Ñ…É•Ğ¹‰…¹¹•€ôÍ•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰‰…¸ˆì(€€€€€€€€€€€€€€€€€€€€€€€…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰‰…¸ˆ¤(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡Ñ…É•Ñ%°€‹Â~j¬ƒb«fƒb·bãbÄƒb·bÏbŸb£fƒffƒfb£fƒbŸfb—b¿bŸbÇb¤¹q»Šjƒ¾â<ƒfbœƒf+ffffƒbŸbÏb«b»b¿bŸfƒbŸfb£f#b¨ƒb·bŸff+f/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~N¤ƒbŸfb«f#bŸb×fƒfbäƒbŸfb—b¿bŸbÇb¤ˆ°ÕÉ°èÍÕÁÁ½ÉÑUÉ°õutô¤ì(€€€€€€€€€€€€€€€€€€€€€€€•±Í”(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡Ñ…É•Ñ%°€‹Šrƒb«fƒffƒb·bãbÄƒb·bÏbŸb£fƒffƒfb£fƒbŸfb—b¿bŸbÇb¤¹q»f+ffffƒbŸfb‹fƒbŸbÏb«b»b¿bŸfƒbŸfb£f#b¨ƒb£bÓffƒbßb£f+bçf(¸ˆ¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‘íÍ•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰‰…¸ˆ€ü€‹Â~j¬ƒb«fƒb·bãbÄˆ€è€‹Šrƒb«fƒffƒb·bãbÄ‰ôƒbŸfb·bÏbŸb €‘í…½Õ¹Ñ½‘”¡Ñ…É•Ñ%¥ôƒb£fb³bŸb´¹€¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘‘µ¥¹5•¹Ô¡¡…Ñ%¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÕÉÉ•¹äˆì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÍ•±•Ñ•‘½Õ¹Ñ5•ÍÍ…”€ô…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒŠrƒb«fƒb«b·b¿f+b¼ƒbŸfb·bÏbŸb è€‘í…½Õ¹Ñ½‘”¡Ñ…É•Ñ%¥ô¹€¤ì(€€€€€€€€€€€€€€€€€€€€€€€É•µ•µ‰•ÉM•ÍÍ¥½¹5•ÍÍ…”¡Í•ÍÍ¥½¸°Í•±•Ñ•‘½Õ¹Ñ5•ÍÍ…”¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÕÉÉ•¹å5•ÍÍ…”€ô…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~JÄƒbŸb»b«bÄƒbçffb¤ƒbŸffb£fbèƒbŸfbÃf(ƒbŸbÏb«ffb«fƒffƒbŸffbÏb«b»b¿fèˆ°…‘µ¥¹É•‘¥ÑÕÉÉ•¹å-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€É•µ•µ‰•ÉM•ÍÍ¥½¹5•ÍÍ…”¡Í•ÍÍ¥½¸°ÕÉÉ•¹å5•ÍÍ…”¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰…µ½Õ¹Ğˆì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ğ€ô•ÑUÍ•È¡Ñ…É•Ñ%¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfbÏb·b ƒffb·bÏbŸb €‘í…½Õ¹Ñ½‘”¡Ñ…É•Ñ%¥ôƒb£bçffb¤ƒb·bÏbŸb£f€ ‘íÑ…É•Ğ¹ÕÉÉ•¹äü¹±…‰•°€üü€‹f+fff(€¼ƒb³ff#b ƒÂ~ûÂ~¨‰ô¤¹€¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÕÉÉ•¹äˆ¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸb»b«bÄƒbŸfbçffb¤ƒffƒbŸfbbËbÇbŸbÄƒbf#ff/bœ¸ˆ°…‘µ¥¹É•‘¥ÑÕÉÉ•¹å-•å‰½…É¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€½¹ÍĞ…µ½Õ¹Ğ€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ñ%€ôÍ•ÍÍ¥½¸¹Ñ…É•Ñ%ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ğ€ôÑ…É•Ñ%€˜˜€¡Ñ…É•Ñ%€ôôô=]9I}%ñğÍÑ½É”¹ÕÍ•ÉÍmMÑÉ¥¹œ¡Ñ…É•Ñ%¥t¤€ü•ÑUÍ•È¡Ñ…É•Ñ%¤€è¹Õ±°ì(€€€€€€€€€€€€€€€½¹ÍĞ‰…Í•µ½Õ¹Ğ€ôÍ•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ€ü‰…Í•µ½Õ¹ÑÉ½µÕÉÉ•¹ä¡…µ½Õ¹Ğ°Í•ÍÍ¥½¸¹ÕÉÉ•¹ä¤€è‰…Í•µ½Õ¹ÑÉ½µÕÉÉ•¹ä¡…µ½Õ¹Ğ°Ñ…É•Ğü¹ÕÉÉ•¹ä¤ì(€€€€€€€€€€€€€€€¥˜€ …Ñ…É•Ğ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb·bÏbŸb ƒbŸffbÏb«b»b¿fƒbëf+bÄƒff#b³f#b¼ƒff(ƒfbŸbçb¿b¤ƒb£f+bŸfbŸb¨ƒbŸfb£f#b¨¸ƒb«bfb¼ƒff%ƒbf ƒff#b¼ƒbŸfb·bÏbŸb£b0ƒf#bŸbßfb ƒffƒbŸffbÏb«b»b¿fƒb£b¿b„ƒbŸfb£f#b¨ƒbf#ff/bœ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡…µ½Õ¹Ğ¤ñğ…µ½Õ¹Ğ€ğô€À¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸffb£fbèƒbëf+bÄƒb×bŸfb´¸ƒbbÇbÏfƒbÇfff/bœƒbfb£bÄƒffƒb×fbÇb0ƒfb¯fè€Äƒbf €ÄÀ¸ÔÀ€£b£bŸfbbÇfbŸfƒbŸfb—fb³ff+bËf+b¤¤¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰İ¥Ñ¡‘É…Üˆ€˜˜Ñ…É•Ğ¹‰…±…¹”€ğ‰…Í•µ½Õ¹Ğ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¼ƒbŸfb·bÏbŸb ƒbëf+bÄƒfbŸff4¸ƒbŸfbÇb×f+b¼ƒbŸfb·bŸff(è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Ñ…É•Ğ¹‰…±…¹”°Ñ…É•Ğ¤°€Ğ¥ô‘íÑ…É•Ğ¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Ñ…É•Ğ¹‰…±…¹”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡Ñ…É•Ğ¹‰…±…¹”€¬€¡Í•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ€ü‰…Í•µ½Õ¹Ğ€è€µ‰…Í•µ½Õ¹Ğ¤¤ì(€€€€€€€€€€€€€€€€€€€±½	…±…¹”¡Ñ…É•Ñ%°‰…Í•µ½Õ¹Ğ°Í•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ€ü€‰É•‘¥Ğˆ€è€‰‘•‰¥Ğˆ°Í•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ€ü€‹b—bÛbŸfb¤ƒbÇb×f+b¼ƒf+b¿f#f(ƒffƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ€è€‹b»b×fƒbÇb×f+b¼ƒf+b¿f#f(ƒffƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥Ğ‘•±•Ñ•M•ÍÍ¥½¹5•ÍÍ…•Ì¡¡…Ñ%°Í•ÍÍ¥½¸¤ì(€€€€€€€€€€€€€€€€€€€…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‘íÍ•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ€ü€‹Šrƒb«fb¨ƒb—bÛbŸfb¤ˆ€è€‹Šrƒb«fƒb»b×f‰ô€‘í™½Éµ…Ñ9Õµ‰•È¡…µ½Õ¹Ğ°€Ğ¥ô‘íÍ•ÍÍ¥½¸¹ÕÉÉ•¹äü¹Íåµ‰½°€üüÑ…É•Ğ¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ô€‘íÍ•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ€ü€‹b—ff$ˆ€è€‹ff‰ôƒbŸfb·bÏbŸb €‘í…½Õ¹Ñ½‘”¡Ñ…É•Ñ%¥ô¹q»Â~JÀƒbŸfbÇb×f+b¼ƒbŸfb³b¿f+b¼è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Ñ…É•Ğ¹‰…±…¹”°Ñ…É•Ğ¤°€Ğ¥ô‘íÑ…É•Ğ¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘‘µ¥¹5•¹Ô¡¡…Ñ%¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁÉ•Ù¥½ÕÍ5•¹Õ%€ô•ÑUÍ•È¡Ñ…É•Ñ%¤¹µ•¹Õ5•ÍÍ…•%€üü±…ÍÑUÍ•É5•¹Õ5•ÍÍ…”¹•Ğ¡Ñ…É•Ñ%¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡ÁÉ•Ù¥½ÕÍ5•¹Õ%¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥Ğ…±° ‰‘•±•Ñ•5•ÍÍ…”ˆ°ì¡…Ñ}¥èÑ…É•Ñ%°µ•ÍÍ…•}¥èÁÉ•Ù¥½ÕÍ5•¹Õ%ô¤ì(€€€€€€€€€€€€€€€€€€€€€€€±…ÍÑUÍ•É5•¹Õ5•ÍÍ…”¹‘•±•Ñ”¡Ñ…É•Ñ%¤ì(€€€€€€€€€€€€€€€€€€€€€€€•ÑUÍ•È¡Ñ…É•Ñ%¤¹µ•¹Õ5•ÍÍ…•%€ôÕ¹‘•™¥¹•ì(€€€€€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡Ñ…É•Ñ%°€‘íÍ•ÍÍ¥½¸¹…Ñ¥½¸€ôôô€‰…‘ˆ€üƒŠrƒb«fƒbÓb·fƒb·bÏbŸb£fƒb£fb³bŸb´¹q»Â~JÀƒbŸffb£fbèƒbŸffbÛbŸfè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡‰…Í•µ½Õ¹Ğ°Ñ…É•Ğ¤°€Ğ¥ô‘íÑ…É•Ğ¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€€èƒŠrƒb«fƒb»b×fƒbŸffb£fbèƒffƒb·bÏbŸb£f¹q»Â~JàƒbŸffb£fbèƒbŸffb»b×f#fè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡‰…Í•µ½Õ¹Ğ°Ñ…É•Ğ¤°€Ğ¥ô‘íÑ…É•Ğ¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õõq»Â~JÌƒbÇb×f+b¿fƒbŸfb³b¿f+b¼è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Ñ…É•Ğ¹‰…±…¹”°Ñ…É•Ğ¤°€Ğ¥ô‘íÑ…É•Ğ¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡ÑÉ…¹Í™•ÉM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÑÉ…¹Í™•ÉM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰Ñ…É•Ğˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ñ%€ô…½Õ¹Ñ%‘É½µ½‘”¡Ñ•áĞ¤€üü9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ½qÌ¬½œ°€ˆˆ¤¤ì(€€€€€€€€€€€€€€€¥˜€ …Ñ…É•Ñ%ñğÑ…É•Ñ%€ôôôÕÍ•É%¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒff#b¼ƒbŸfb·bÏbŸb 	=P´ÀÁ	ÄÈƒbf %ƒbŸffbÏb«b»b¿fƒbŸfbÇfff+b0ƒf#f+b³b ƒbfƒf+ff#fƒfb»b«fff/bœƒbçfƒb·bÏbŸb£f¸ˆ°ÑÉ…¹Í™•É-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÕÉÉ•¹äˆì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹Ñ…É•Ñ%€ôÑ…É•Ñ%ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~JÄƒbŸb»b«bÄƒbŸfbçffb¤ƒbŸfb«f(ƒb«bÇf+b¼ƒb—b¿b»bŸfƒfb£fbèƒbŸfb«b·f#f+fƒb£fbœèˆ°ÑÉ…¹Í™•ÉÕÉÉ•¹å-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰…µ½Õ¹Ğˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ…µ½Õ¹Ğ€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ñ%€ôÍ•ÍÍ¥½¸¹Ñ…É•Ñ%ì(€€€€€€€€€€€€€€€½¹ÍĞÍ½ÕÉ”€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ…É•Ğ€ôÑ…É•Ñ%€˜˜€¡Ñ…É•Ñ%€ôôô=]9I}%ñğÍÑ½É”¹ÕÍ•ÉÍmMÑÉ¥¹œ¡Ñ…É•Ñ%¥t¤€ü•ÑUÍ•È¡Ñ…É•Ñ%¤€è¹Õ±°ì(€€€€€€€€€€€€€€€½¹ÍĞÑÉ…¹Í™•ÉÕÉÉ•¹ä€ôÍ•ÍÍ¥½¸¹ÕÉÉ•¹ä€üüÍ½ÕÉ”¹ÕÉÉ•¹äì(€€€€€€€€€€€€€€€½¹ÍĞ‰…Í•µ½Õ¹Ğ€ô‰…Í•µ½Õ¹ÑÉ½µÕÉÉ•¹ä¡…µ½Õ¹Ğ°ÑÉ…¹Í™•ÉÕÉÉ•¹ä¤ì(€€€€€€€€€€€€€€€¥˜€ …Ñ…É•Ñ%ñğ€…Ñ…É•Ğ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb·bÏbŸb ƒbŸffbÏb«ffƒbëf+bÄƒff#b³f#b¼ƒbf ƒffƒf+b£b¿bŒƒbŸfb£f#b¨ƒb£bçb¼¸ƒb«bfb¼ƒffƒff#b¼ƒbŸfb·bÏbŸb ƒbf ƒbŸbßfb ƒfffƒb—bÇbÏbŸf€½ÍÑ…ÉĞ¸ˆ°ÑÉ…¹Í™•É-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡…µ½Õ¹Ğ¤ñğ…µ½Õ¹Ğ€ğô€À¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbbÇbÏfƒbŸfbÇffƒffbÜƒb¿f#fƒfb«bŸb£b¤ƒbŸbÏfƒbŸfbçffb¤¸ƒfb¯bŸfè€ÄÀƒbf €ÄÀ¸ÔÀ€‘í¹½Éµ…±¥é•ÕÉÉ•¹ä¡ÑÉ…¹Í™•ÉÕÉÉ•¹ä¤¹Íåµ‰½±ô¹€°ÑÉ…¹Í™•É-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”¥˜€¡…µ½Õ¹Ğ€ğµ¥¹¥µÕµI•¡…É•µ½Õ¹Ğ¡ÑÉ…¹Í™•ÉÕÉÉ•¹ä¤¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbŸffb£fbèƒbffƒffƒbŸfb·b¼ƒbŸfbb¿ff$ƒffb«b·f#f+fƒb£bçffb¤€‘í¹½Éµ…±¥é•ÕÉÉ•¹ä¡ÑÉ…¹Í™•ÉÕÉÉ•¹ä¤¹±…‰•±÷b0ƒf#ff €‘íµ¥¹¥µÕµI•¡…É•1…‰•°¡ÑÉ…¹Í™•ÉÕÉÉ•¹ä¥ô¹€°ÑÉ…¹Í™•É-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”¥˜€¡Í½ÕÉ”¹‰…±…¹”€ğ‰…Í•µ½Õ¹Ğ¤ì(€€€€€€€€€€€€€€€€€€€ÑÉ…¹Í™•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒfb«fff+bÀƒbŸfb«b·f#f+f¹q»bÇb×f+b¿fƒbŸfb·bŸff(è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í½ÕÉ”¹‰…±…¹”°Í½ÕÉ”¤°€Ğ¥ô‘íÍ½ÕÉ”¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í½ÕÉ”¹‰…±…¹”€ôÉ½Õ¹‘5½¹•ä¡Í½ÕÉ”¹‰…±…¹”€´‰…Í•µ½Õ¹Ğ¤ì(€€€€€€€€€€€€€€€€€€€Ñ…É•Ğ¹‰…±…¹”€ôÉ½Õ¹‘5½¹•ä¡Ñ…É•Ğ¹‰…±…¹”€¬‰…Í•µ½Õ¹Ğ¤ì(€€€€€€€€€€€€€€€€€€€±½	…±…¹”¡ÕÍ•É%°‰…Í•µ½Õ¹Ğ°€‰‘•‰¥Ğˆ°ƒb«b·f#f+fƒbÇb×f+b¼ƒb—ff$€‘í…½Õ¹Ñ½‘”¡Ñ…É•Ñ%¥õ€°ÕÍ•É%°™…±Í”¤ì(€€€€€€€€€€€€€€€€€€€±½	…±…¹”¡Ñ…É•Ñ%°‰…Í•µ½Õ¹Ğ°€‰É•‘¥Ğˆ°ƒb«b·f#f+fƒbÇb×f+b¼ƒff€‘í…½Õ¹Ñ½‘”¡ÕÍ•É%¥õ€°ÕÍ•É%°™…±Í”¤ì(€€€€€€€€€€€€€€€€€€€ÑÉ…¹Í™•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒŠrƒb«fƒb«b·f#f+f€‘í™½Éµ…Ñ9Õµ‰•È¡…µ½Õ¹Ğ°€Ğ¥ô‘íÑÉ…¹Í™•ÉÕÉÉ•¹ä¹Íåµ‰½±ôƒb—ff$ƒb·bÏbŸb ƒbŸffbÏb«b»b¿f€‘í…½Õ¹Ñ½‘”¡Ñ…É•Ñ%¥ôƒb£fb³bŸb´¹€¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡Ñ…É•Ñ%°ƒÂ~JÀƒb«fƒbŸbÏb«fbŸfƒfbœƒf+bçbŸb¿f€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡‰…Í•µ½Õ¹Ğ°Ñ…É•Ğ¤°€Ğ¥ô‘íÑ…É•Ğ¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ôƒffƒb·bÏbŸb €‘í…½Õ¹Ñ½‘”¡ÕÍ•É%¥ô¹€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡É•™Õ¹‘M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹±•¹Ñ €ø€ÈÀÀ¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbÇffƒbŸfbßfb ƒbf ƒbÇbŸb£bßfƒb£bÓffƒb×b·f+b´¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€É•™Õ¹‘M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì½É‘•ÈèÑ•áĞô¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~R¾âgb«bff+b¼ƒbßfb ƒbŸfb«bçf#f+bÙq¹q»bÇffƒbŸfbßfb ƒbf ƒbŸfbÇbŸb£bÜéq¸‘íÑ•áÑõq¹q»bŸbÛbëbÜƒb«bff+b¼ƒfb—bÇbÏbŸfƒbŸfbßfb ƒb—ff$ƒbŸfb—b¿bŸbÇb¤¹€°É•™Õ¹‘-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡½É‘•É1½½­ÕÁM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½É‘•É1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€½¹ÍĞ½É‘•È€ôÍÑ½É”¹½É‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹ÕÍ•É%€ôôôÕÍ•É%€˜˜¥Ñ•´¹¥€ôôô9Õµ‰•È¡Ñ•áĞ¤¤ì(€€€€€€€€€€€¥˜€ …½É‘•È¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~R7¾âgfb«f+b³b¤ƒfbÓfƒbŸfbßfb¡q¹q»bÇffƒbŸfbßfb è€‘íÑ•áÑõq¹q»fbœƒb«f#b³b¼ƒb£f+bŸfbŸb¨ƒbßfb ƒb£fbÃbœƒbŸfbÇff¹€¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÁÉ½Ù¥‘•É=É‘•ÉMÑ…ÑÕÌ¡½É‘•È¤ì(€€€€€€€€€€€€€€€€€€€½É‘•È¹ÍÑ…ÑÕÌ€ôMÑÉ¥¹œ¡É•ÍÕ±Ğü¹ÍÑ…ÑÕÌ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹ÍÑ…ÑÕÌ€üü½É‘•È¹ÍÑ…ÑÕÌ¤ì(€€€€€€€€€€€€€€€€€€€½É‘•È¹É•µ…¥¹Ì€ô9Õµ‰•È¡É•ÍÕ±Ğü¹É•µ…¥¹Ì€üüÉ•ÍÕ±Ğü¹É•µ…¥¹¥¹œ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹É•µ…¥¹Ì€üü½É‘•È¹É•µ…¥¹Ì€üü½É‘•È¹ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥Ğµ…å‰•I•™Õ¹‘…¥±•‘=É‘•È¡½É‘•È¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ½É‘•ÉM•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô½É‘•È¹Í•ÉÙ¥•%¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡½É‘•ÉM•ÉÙ¥”€˜˜¥Í½µÁ±•Ñ•‘MÑ…ÑÕÌ¡½É‘•È¹ÍÑ…ÑÕÌ¤¤…İ…¥Ğ¹½Ñ¥™å½µÁ±•Ñ•‘=É‘•É=¹”¡½É‘•È°½É‘•ÉM•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~R7¾âgfbÓfƒbŸfbßfb¡q¹q»bÇffƒbŸfbßfb è€‘í½É‘•È¹¥‘õq»bÇffƒbŸffbËf#fGb¼è€‘í½É‘•È¹ÁÉ½Ù¥‘•É=É‘•É%‘õq»bŸfb·bŸfb¤è€‘í½É‘•È¹ÍÑ…ÑÕÍõq»bŸffff+b¤è€‘í½É‘•È¹ÅÕ…¹Ñ¥Ñåõq»bŸfb«fffb¤è€‘í™½Éµ…Ñ9Õµ‰•È¡½É‘•È¹½ÍĞ°€Ğ¥õ€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒb«bçbÃbÄƒb³fb ƒb·bŸfb¤ƒbŸfbßfb éq¸‘í•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#f‰õ€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜¡¥Í‘µ¥¸¡ÕÍ•É%¤˜™™É••Q½½±‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¥í½¹ÍĞÍ•ÍÍ¥½¸õ™É••Q½½±‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤í¥˜¡Í•ÍÍ¥½¸¹ÍÑ•Àôôô¹…µ”œ¥íÍ•ÍÍ¥½¸¹¹…µ”õÑ•áĞ¹ÑÉ¥´ ¤íÍ•ÍÍ¥½¸¹ÍÑ•Àô‘•ÍÉ¥ÁÑ¥½¸œí…İ…¥ĞÍ•¹¡¡…Ñ%°ŸÂ~NtƒbbÇbÏfƒf#b×fƒbŸfbb¿bŸb¤¸œ±‰…­-•å‰½…É¤íõ•±Í”¥˜¡Í•ÍÍ¥½¸¹ÍÑ•Àôôô‘•ÍÉ¥ÁÑ¥½¸œ¥íÍ•ÍÍ¥½¸¹‘•ÍÉ¥ÁÑ¥½¸õÑ•áĞ¹ÑÉ¥´ ¤íÍ•ÍÍ¥½¸¹ÍÑ•ÀôÉ•Í½ÕÉ”œí…İ…¥ĞÍ•¹¡¡…Ñ%°ŸÂ~N8ƒbbÇbÏfƒffff/bœƒbf ƒbÇbŸb£bßf/bœƒf+b£b¿bŒƒb£f ¡ÑÑÁÌè¼¼œ±‰…­-•å‰½…É¤íõ•±Í”¥˜¡Í•ÍÍ¥½¸¹ÍÑ•ÀôôôÉ•Í½ÕÉ”œ¥í½¹ÍĞ‘½Œõµ•ÍÍ…”¹‘½Õµ•¹Ğí½¹ÍĞÕÉ°ô½y¡ÑÑÁÌüép½p¼½¤¹Ñ•ÍĞ¡Ñ•áĞ¹ÑÉ¥´ ¤¤ıÑ•áĞ¹ÑÉ¥´ ¤èœœí¥˜ …‘½Œü¹™¥±•}¥˜˜…ÕÉ°¥…İ…¥ĞÍ•¹¡¡…Ñ%°ŸŠjƒ¾â<ƒbbÇbÏfƒffff/bœƒbf ƒbÇbŸb£bßf/bœƒb×b·f+b·f/bœ¸œ±‰…­-•å‰½…É¤í•±Í•í½¹ÍĞÑ½½°õí¥è¡ÍÑ½É”¹™É••Q½½±Ì¹…Ğ ´Ä¤ü¹¥üüÀ¤¬Ä±¹…µ”éÍ•ÍÍ¥½¸¹¹…µ”±‘•ÍÉ¥ÁÑ¥½¸éÍ•ÍÍ¥½¸¹‘•ÍÉ¥ÁÑ¥½¸°¸¸¸¡‘½Œü¹™¥±•}¥ıí™¥±•%é‘½Œ¹™¥±•}¥‘ôéíÕÉ±ô¤±…Ñ¥Ù”éÑÉÕ”±É•…Ñ•‘Ğé¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¥ôíÍÑ½É”¹™É••Q½½±Ì¹ÁÕÍ ¡Ñ½½°¤í™É••Q½½±‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤íÍ…Ù” ¤í…İ…¥ĞÍ•¹¡¡…Ñ%°ŸŠrƒb«fb¨ƒb—bÛbŸfb¤ƒbŸfbb¿bŸb¤ƒbŸffb³bŸff+b¤¸œ±™É••Q½½±Í‘µ¥¹-•å‰½…É ¤¤íõõô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜Ñ½½±‘µ¥¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÑ½½±‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰¹…µ”ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹±•¹Ñ €ø€àÀ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏfƒbŸfbb¿bŸb¤ƒb£f+fƒb·bÇff+fƒf àÀƒb·bÇff/bœ¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹¹…µ”€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÁÉ¥”ˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~JÀƒbbÇbÏfƒbÏbçbÄƒbŸfbb¿bŸb¤ƒb£bŸfb¿f#fbŸbÄƒbŸfbfbÇf+ff+b0ƒfb¯fè€ÄÀ¸ÔÀˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÁÉ¥”ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÁÉ¥”€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÁÉ¥”¤ñğÁÉ¥”€ğ€À¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbÏbçbÇf/bœƒb×b·f+b·f/bœƒbfb£bÄƒffƒbf ƒf+bÏbŸf#f(ƒb×fbÄ¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€¼¼ƒfb·fbàƒbŸfbÇb×f+b¼ƒb¿bŸb»ff+f/bœƒb£fbŸbçb¿b¤ƒbŸfbÇf+bŸfƒbŸfb³ff#b£f+b0ƒfffƒbŸfb—b¿b»bŸfƒbŸfb—b¿bŸbÇf(ƒb£bŸfb¿f#fbŸbÄ¸(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÁÉ¥”€ôÉ½Õ¹‘5½¹•ä¡ÁÉ¥”€¨M=UQ!}eI}AI}UM¤ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰‘•ÍÉ¥ÁÑ¥½¸ˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~NtƒbbÇbÏfƒf#b×fƒbŸfbb¿bŸb¤ƒbŸfbÃf(ƒbÏf+bãfbÄƒfffbÏb«b»b¿f¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰‘•ÍÉ¥ÁÑ¥½¸ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹±•¹Ñ €ø€ØÀÀ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒf#b×ff/bœƒb£f+fƒb·bÇff+fƒf ØÀÀƒb·bÇf¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹‘•ÍÉ¥ÁÑ¥½¸€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰™¥±”ˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~N8ƒbbÇbÏfƒfffƒbŸfbb¿bŸb¤ƒbŸfb‹fƒff+b«fƒb—bÇbÏbŸffƒfffbÓb«bÇf(ƒb£bçb¼ƒbŸfb¿fbä¹q¹q»b—bÃbœƒfbŸfb¨ƒbŸfbb¿bŸb¤ƒfb«f#fbÇb¤ƒbçfb¼ƒbŸfbßfb ƒffbßb0ƒbbÇbÏfèƒfbœƒf+f#b³b¼ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰™¥±”ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ‘½Õµ•¹Ğ€ôµ•ÍÍ…”¹‘½Õµ•¹Ğì(€€€€€€€€€€€€€€€¥˜€¡‘½Õµ•¹Ğü¹™¥±•}¥¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÑ½½°€ôì¥è€¡ÍÑ½É”¹Ñ½½±Ì¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä°¹…µ”èÍ•ÍÍ¥½¸¹¹…µ”°ÁÉ¥”èÍ•ÍÍ¥½¸¹ÁÉ¥”°‘•ÍÉ¥ÁÑ¥½¸èÍ•ÍÍ¥½¸¹‘•ÍÉ¥ÁÑ¥½¸°™¥±•%è‘½Õµ•¹Ğ¹™¥±•}¥°™¥±•9…µ”è‘½Õµ•¹Ğ¹™¥±•}¹…µ”€üü€‰Ñ½½±}™¥±”ˆ°µ¥µ•QåÁ”è‘½Õµ•¹Ğ¹µ¥µ•}ÑåÁ”€üü€‰…ÁÁ±¥…Ñ¥½¸½½Ñ•ĞµÍÑÉ•…´ˆ°…Ñ¥Ù”èÑÉÕ”°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹Ñ½½±Ì¹ÁÕÍ ¡Ñ½½°¤ì(€€€€€€€€€€€€€€€€€€€Ñ½½±‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fb¨ƒb—bÛbŸfb¤ƒbŸfbb¿bŸb¤ƒfbäƒbŸffffƒb£fb³bŸb´¹q¹q»Â~nƒ¾â<ƒbŸfbŸbÏfè€‘í•Í…Á•!Ñµ°¡Ñ½½°¹¹…µ”¥õq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡Ñ½½°¹ÁÉ¥”€¼M=UQ!}eI}AI}UM¥õq»Â~N˜ƒbÏf+b«fƒb—bÇbÏbŸfƒbŸffffƒb«ffbŸb›f+f/bœƒb£bçb¼ƒb«bff+b¼ƒbŸfbÓbÇbŸb„¹€°Ñ½½±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€ ½x üëfbófbœƒf+f#b³b½ób£b¿f#fñ¹½¹•ñ¹¼¤½¤¹Ñ•ÍĞ¡Ñ•áĞ¤¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÑ½½°€ôì¥è€¡ÍÑ½É”¹Ñ½½±Ì¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä°¹…µ”èÍ•ÍÍ¥½¸¹¹…µ”°ÁÉ¥”èÍ•ÍÍ¥½¸¹ÁÉ¥”°‘•ÍÉ¥ÁÑ¥½¸èÍ•ÍÍ¥½¸¹‘•ÍÉ¥ÁÑ¥½¸°…Ñ¥Ù”èÑÉÕ”°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹Ñ½½±Ì¹ÁÕÍ ¡Ñ½½°¤ì(€€€€€€€€€€€€€€€€€€€Ñ½½±‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fb¨ƒb—bÛbŸfb¤ƒbŸfbb¿bŸb¤ƒb£b¿f#fƒfff¹q¹q»Â~nƒ¾â<ƒbŸfbŸbÏfè€‘í•Í…Á•!Ñµ°¡Ñ½½°¹¹…µ”¥õq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡Ñ½½°¹ÁÉ¥”€¼M=UQ!}eI}AI}UM¥õq»Â~N0ƒbŸfb·bŸfb¤èƒfb«f#fbÄƒbçfb¼ƒbŸfbßfb¡€°Ñ½½±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒffff/bœƒffbÏb«fb¿b0ƒbf ƒbbÇbÏfèƒfbœƒf+f#b³b¼ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôµ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰¡…¹¹•°ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÙ…±Õ”€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€½¹ÍĞµ…Ñ €ôÙ…±Õ”¹µ…Ñ  ½x üé¡ÑÑÁÌüép½p¼¤ü üéİİİp¸¤ıÑp¹µ•p¼¡mµi„µèÀ´å}uìĞ±ô¥p¼ü½¤¤ñğÙ…±Õ”¹µ…Ñ  ½y ü¡mµi„µèÀ´å}uìĞ±ô¤¼¤ì(€€€€€€€€€€€€€€€¥˜€ …µ…Ñ ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbÇbŸb£bÜƒffbŸb¤ƒbçbŸfb¤ƒb×b·f+b·f/bŸb0ƒfb¯féq¹¡ÑÑÁÌè¼½Ğ¹µ”½µå}¡…¹¹•±q¹q»bÇf#bŸb£bÜƒbŸfb¿bçf#b¤ƒbŸfb»bŸb×b¤ƒbŸfb«f(ƒb«b·b«f#f(ƒbçff$€¬ƒfbœƒf+fffƒbŸfb«b·ffƒfffbœƒb«ffbŸb›f+f/bœƒbçb£bÄQ•±•É…´¸ˆ°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¡…¹¹•°€ô ‘íµ…Ñ¡lÅuõ€ì(€€€€€€€€€€€€€€€€€€€¥˜€ …É•ÅÕ¥É•‘¡…¹¹•±Ì¹¥¹±Õ‘•Ì¡¡…¹¹•°¤¤É•ÅÕ¥É•‘¡…¹¹•±Ì¹ÁÕÍ ¡¡…¹¹•°¤ì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹É•ÅÕ¥É•‘¡…¹¹•±Ì€ôÉ•ÅÕ¥É•‘¡…¹¹•±Ìì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹¹…‰±•€ôÑÉÕ”ì(€€€€€€€€€€€€€€€€€€€™½É•MÕ‰ÍÉ¥ÁÑ¥½¸€ôÑÉÕ”ì(€€€€€€€€€€€€€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fb¨ƒb—bÛbŸfb¤ƒbŸfffbŸb¤ƒf#b«fbçf+fƒbŸfbŸbÓb«bÇbŸfƒbŸfb—b³b£bŸbÇf(éq¹q¸‘í¡…¹¹•±õ€°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰µ•ÍÍ…”ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹ÑÉ¥´ ¤¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹ÑÉ¥´ ¤¹±•¹Ñ €ø€ÔÀÀ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfb×f/bœƒb£f+fƒb·bÇff+fƒf ÔÀÀƒb·bÇf¸ˆ°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹Q•áĞ€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šrƒb«fƒb«b·b¿f+b¬ƒfbÔƒbÇbÏbŸfb¤ƒbŸfbŸbÓb«bÇbŸfƒbŸfb—b³b£bŸbÇf(¸ˆ°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰©½¥¹}±…‰•°ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹ÑÉ¥´ ¤¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹ÑÉ¥´ ¤¹±•¹Ñ €ø€ÌÀ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfbÔƒbŸfbËbÄƒb£f+fƒb·bÇff+fƒf ÌÀƒb·bÇff/bœ¸ˆ°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹µ…¹‘…Ñ½Éå)½¥¹	ÕÑÑ½¹Q•áĞ€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šrƒb«fƒb«b·b¿f+b¬ƒfbÔƒbËbÄƒbŸfbŸfbÛfbŸf¸ˆ°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰Ù•É¥™å}±…‰•°ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹ÑÉ¥´ ¤¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹ÑÉ¥´ ¤¹±•¹Ñ €ø€ĞÀ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfbÔƒbŸfbËbÄƒb£f+fƒb·bÇff+fƒf ĞÀƒb·bÇff/bœ¸ˆ°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹µ…¹‘…Ñ½ÉåY•É¥™å	ÕÑÑ½¹Q•áĞ€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šrƒb«fƒb«b·b¿f+b¬ƒfbÔƒbËbÄƒbŸfb«b·ff¸ˆ°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜İ…¥Ñ¥¹½É	É½…‘…ÍĞ¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€İ…¥Ñ¥¹½É	É½…‘…ÍĞ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …Ñ•áĞñğÑ•áĞ¹±•¹Ñ €ğ€È¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfb«b ƒfbÔƒbŸfb—bÓbçbŸbÄƒbf#ff/bœ¸ˆ¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€±•ĞÍ•¹Ğ€ô€Àì(€€€€€€€€€€€€€€€±•Ğ™…¥±•€ô€Àì(€€€€€€€€€€€€€€€™½È€¡½¹ÍĞ¥½˜=‰©•Ğ¹­•åÌ¡ÍÑ½É”¹ÕÍ•ÉÌ¤¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÍ•¹‘9½Ñ¥”¡9Õµ‰•È¡¥¤°Ñ•áĞ¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡É•ÍÕ±Ğ¹½¬¤(€€€€€€€€€€€€€€€€€€€€€€€Í•¹Ğ¬¬ì(€€€€€€€€€€€€€€€€€€€•±Í”(€€€€€€€€€€€€€€€€€€€€€€€™…¥±•¬¬ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒÂ~Nˆƒb«fƒb—bÇbÏbŸfƒbŸfb—bÓbçbŸbÄƒbŸfbçbŸf¹q»Šrƒfb³b´ƒbŸfb—bÇbÏbŸfè€‘íÍ•¹Ñõq»Šv0ƒfbÓfƒbŸfb—bÇbÏbŸfè€‘í™…¥±•‘õ€¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘‘µ¥¹5•¹Ô¡¡…Ñ%¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜İ…¥Ñ¥¹½É…µ•5…É­ÕÀ¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞµ…É­ÕÀ€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡µ…É­ÕÀ¤ñğµ…É­ÕÀ€ğ€Àñğµ…É­ÕÀ€ø€ÄÀÀÀÀ¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfbÏb£b¤ƒb×b·f+b·b¤ƒb£f+f€Àƒf ÄÀÀÀÃb0ƒfb¯fè€Ì¸Ôˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€ÍÑ½É”¹…µ•5…É­ÕÁA•É•¹Ğ€ô9Õµ‰•È¡µ…É­ÕÀ¹Ñ½¥á• È¤¤ì(€€€€€€€€€€€€€€€±•ĞÕÁ‘…Ñ•€ô€Àì(€€€€€€€€€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%ñğÍ•ÉÙ¥”¹ÁÉ¥•1½­•ñğÍ•ÉÙ¥”¹É…Ñ”€ôôôÕ¹‘•™¥¹•ñğÍ•ÉÙ¥”¹Á±…Ñ™½É´€„ôô€‰…µ•Ìˆ¤½¹Ñ¥¹Õ”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”€üüÍ•ÉÙ¥”¹É…Ñ”¤€¨€ Ä€¬ÍÑ½É”¹…µ•5…É­ÕÁA•É•¹Ğ€¼€ÄÀÀ¤¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€€€€€€€€€€€€€ÕÁ‘…Ñ•¬¬ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€İ…¥Ñ¥¹½É…µ•5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…Õ‘¥ÑM•ÉÙ¥•5…É¥¹Ì ¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒbÛb£bÜƒfbÏb£b¤ƒbŸfbfbçbŸb ƒbçff$€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹…µ•5…É­ÕÁA•É•¹Ğ°€È¥ô”¸(+Â~N0ƒb«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄ€‘íÕÁ‘…Ñ•‘ôƒfbçb£b¤ƒffbÜ¸+Â~j¬ƒffƒb«b«bëf+bÄƒbbÏbçbŸbÄƒbŸfbÇbÓfƒbf ƒbŸfb£bßbŸfbŸb¨ƒbf ƒbŸfbŸbÓb«bÇbŸfbŸb¨¹€°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜İ…¥Ñ¥¹½É¥¥Ñ…±5…É­ÕÀ¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞµ…É­ÕÀ€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡µ…É­ÕÀ¤ñğµ…É­ÕÀ€ğ€Àñğµ…É­ÕÀ€ø€ÄÀÀÀÀ¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfbÏb£b¤ƒb×b·f+b·b¤ƒb£f+f€Àƒf ÄÀÀÀÃb0ƒfb¯fè€ÈÔˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€ÍÑ½É”¹‘¥¥Ñ…±5…É­ÕÁA•É•¹Ğ€ô9Õµ‰•È¡µ…É­ÕÀ¹Ñ½¥á• È¤¤ì(€€€€€€€€€€€€€€€±•ĞÕÁ‘…Ñ•€ô€Àì(€€€€€€€€€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%ñğÍ•ÉÙ¥”¹ÁÉ¥•1½­•ñğÍ•ÉÙ¥”¹É…Ñ”€ôôôÕ¹‘•™¥¹•ñğ€…l‰…É‘Ìˆ°€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ì‰t¹¥¹±Õ‘•Ì¡Í•ÉÙ¥”¹Á±…Ñ™½É´¤ñğ¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤½¹Ñ¥¹Õ”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”€üüÍ•ÉÙ¥”¹É…Ñ”¤€¨€ Ä€¬ÍÑ½É”¹‘¥¥Ñ…±5…É­ÕÁA•É•¹Ğ€¼€ÄÀÀ¤¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€€€€€€€€€€€€€ÕÁ‘…Ñ•¬¬ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€İ…¥Ñ¥¹½É¥¥Ñ…±5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…Õ‘¥ÑM•ÉÙ¥•5…É¥¹Ì ¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb«b¯b£f+b¨ƒfbÏb£b¤ƒbŸfb£bßbŸfbŸb¨ƒf#bŸfbŸbÓb«bÇbŸfbŸb¨ƒff#fƒbÏbçbÄƒbŸffbËf#fGb¼¹q¹q»Â~N0ƒb«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄ€‘íÕÁ‘…Ñ•‘ôƒb»b¿fb¤¹q¹q»Â~RHƒbŸfbbÏbçbŸbÄƒbŸffbçb¿fb¤ƒf+b¿f#f+f/bœƒfbœƒb«b«bëf+bÄ¹€°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜İ…¥Ñ¥¹½É¥5…É­ÕÀ¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞµ…É­ÕÀ€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡µ…É­ÕÀ¤ñğµ…É­ÕÀ€ğ€Àñğµ…É­ÕÀ€ø€ÄÀÀÀÀ¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfbÏb£b¤ƒb×b·f+b·b¤ƒb£f+f€Àƒf ÄÀÀÀÃb0ƒfb¯fè€Ì¸Ôˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€ÍÑ½É”¹…¥5…É­ÕÁA•É•¹Ğ€ô9Õµ‰•È¡µ…É­ÕÀ¹Ñ½¥á• È¤¤ì(€€€€€€€€€€€€€€€±•ĞÕÁ‘…Ñ•€ô€Àì(€€€€€€€€€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%ñğÍ•ÉÙ¥”¹ÁÉ¥•1½­•ñğÍ•ÉÙ¥”¹É…Ñ”€ôôôÕ¹‘•™¥¹•ñğ€…¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤½¹Ñ¥¹Õ”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”€üüÍ•ÉÙ¥”¹É…Ñ”¤€¨€ Ä€¬ÍÑ½É”¹…¥5…É­ÕÁA•É•¹Ğ€¼€ÄÀÀ¤¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€€€€€€€€€€€€€ÕÁ‘…Ñ•¬¬ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€İ…¥Ñ¥¹½É¥5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…Õ‘¥ÑM•ÉÙ¥•5…É¥¹Ì ¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒbÛb£bÜƒfbÏb£b¤ƒb«fbçf+fƒbŸfbÃfbŸb„ƒbŸfbŸb×bßfbŸbçf(ƒbçff$€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹…¥5…É­ÕÁA•É•¹Ğ°€È¥ô”¹q¹q»Â~N0ƒb«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄ€‘íÕÁ‘…Ñ•‘ôƒb»b¿fb¤ƒbÃfbŸb„ƒffbÜ¹q»Â~j¬ƒffƒb«b«bëf+bÄƒbbÏbçbŸbÄƒbŸfbÇbÓfƒbf ƒbŸfbfbçbŸb ƒbf ƒbŸfb£bßbŸfbŸb¨ƒbf ƒbŸbÓb«bÇbŸfbŸb¨ƒbŸfb£bÇbŸfb°¹€°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜İ…¥Ñ¥¹½É5…É­ÕÀ¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞµ…É­ÕÀ€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡µ…É­ÕÀ¤ñğµ…É­ÕÀ€ğ€Àñğµ…É­ÕÀ€ø€ÄÀÀÀÀ¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfbÏb£b¤ƒb×b·f+b·b¤ƒb£f+f€Àƒf ÄÀÀÀÃb0ƒfb¯fè€ÈÔˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€ÍÑ½É”¹µ…É­ÕÁA•É•¹Ğ€ô9Õµ‰•È¡µ…É­ÕÀ¹Ñ½¥á• È¤¤ì(€€€€€€€€€€€€€€€±•ĞÕÁ‘…Ñ•€ô€Àì(€€€€€€€€€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%ñğÍ•ÉÙ¥”¹ÁÉ¥•1½­•ñğÍ•ÉÙ¥”¹É…Ñ”€ôôôÕ¹‘•™¥¹•ñğ€…¥ÍM½¥…±I…Í¡ÅM•ÉÙ¥”¡Í•ÉÙ¥”¤¤(€€€€€€€€€€€€€€€€€€€€€€€½¹Ñ¥¹Õ”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”€üüÍ•ÉÙ¥”¹É…Ñ”¤€¨€ Ä€¬ÍÑ½É”¹µ…É­ÕÁA•É•¹Ğ€¼€ÄÀÀ¤¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€€€€€€€€€€€€€ÕÁ‘…Ñ•¬¬ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€İ…¥Ñ¥¹½É5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…Õ‘¥ÑM•ÉÙ¥•5…É¥¹Ì ¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒbÛb£bÜƒfbÏb£b¤ƒbÇb£b·fƒbçff$€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹µ…É­ÕÁA•É•¹Ğ°€È¥ô”ƒfff€ÄÀÀÀƒf#b·b¿b¤¹q¹q»Â~N0ƒb«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄ€‘íÕÁ‘…Ñ•‘ôƒb»b¿fb¤ƒfb³ff#b£b¤ƒff#bÇf/bœ¹q»Â~JÀƒbÏbçbÄƒbŸfb£f+bä€ôƒbÏbçbÄƒbŸffbËf#fGb¼€¬ƒbŸffbÏb£b¤¹q¹q»Â~RHƒbŸfbbÏbçbŸbÄƒbŸffbçb¿fb¤ƒf+b¿f#f+f/bœƒfbœƒb«b«bëf+bÄ¹€°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜İ…¥Ñ¥¹½ÉI•İ…É¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÉ•İ…É€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€½¹ÍĞ¹½Éµ…±¥é•‘I•İ…É€ô9Õµ‰•È¹¥Í¥¹¥Ñ”¡É•İ…É¤€ü9Õµ‰•È¡É•İ…É¹Ñ½¥á• È¤¤€è9Õµ‰•È¹9…8ì(€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡É•İ…É¤ñğÉ•İ…É€ğ€ÀñğÉ•İ…É€øô€Äñğ¹½Éµ…±¥é•‘I•İ…É€øô€Ä¤(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒff+fb¤ƒb£bŸfb¿f#fbŸbÄƒff€Àƒb—ff$ƒbffƒff€Çb0ƒfb¯fè€À¸ÈÔƒbf €Àˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€ÍÑ½É”¹É•İ…É‘UÍ€ô¹½Éµ…±¥é•‘I•İ…Éì(€€€€€€€€€€€€€€€ÍÑ½É”¹É•İ…É€ôÍÑ½É”¹É•İ…É‘UÍ€¨M=UQ!}eI}AI}UMì(€€€€€€€€€€€€€€€İ…¥Ñ¥¹½ÉI•İ…É¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒbÛb£bÜƒffbŸfbb¤ƒbŸfb¿bçf#b¤ƒb—ff$€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹É•İ…É‘UÍ°€È¥ô¸+Â~JÄƒbÏb«f?bçbÇbØƒf#b«f?bÛbŸfƒb«ffbŸb›f+f/bœƒb£bçffb¤ƒb·bÏbŸb ƒbŸfb¿bŸbçf(¹€¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡…É‘M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô…É‘M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹É½±”€ôôô€‰…‘µ¥¸ˆ€˜˜Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰…µ½Õ¹Ğˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ…µ½Õ¹Ğ€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡…µ½Õ¹Ğ¤ñğ…µ½Õ¹Ğ€ğô€À¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒff+fb¤ƒb×b·f+b·b¤ƒbfb£bÄƒffƒb×fbÇb0ƒfb¯fè€ÔÀˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ½‘”€ôA1UL´‘í…Ñ”¹¹½Ü ¤¹Ñ½MÑÉ¥¹œ ÌØ¤¹Ñ½UÁÁ•É…Í” ¥õ€ì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹¥™Ñ…É‘Ím½‘•t€ôì‰…±…¹”è9Õµ‰•È¡…µ½Õ¹Ğ¹Ñ½¥á• È¤¤°É•…Ñ•‘	äèÕÍ•É%ôì(€€€€€€€€€€€€€€€€€€€…É‘M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠr¾âgb«fƒb—fbÓbŸb„ƒfbÇb¨ƒbÓb·fƒb£fb³bŸbµq¹q»Â~JÃ¾âgbŸfff+fb¤è€‘í™½Éµ…Ñ9Õµ‰•È¡…µ½Õ¹Ğ°€Ğ¥õq»Â~:¾âgbÇfbÈƒbŸffbÇb¨éq¸ñ½‘”ø‘í½‘•ôğ½½‘”ùq¹q»Â~NƒbbÇbÏfƒfbÃbœƒbŸfbÇfbÈƒfffbÏb«b»b¿fb0ƒf#f+ffffƒbŸfbÛbëbÜƒbçff$ƒ
¯Â~:|ƒbÓb·fƒfbÇb«
ìƒf#b—b¿b»bŸffƒfbÇb¤ƒf#bŸb·b¿b¤¹€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰½‘”ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ½‘”€ôÑ•áĞ¹ÑÉ¥´ ¤¹Ñ½UÁÁ•É…Í” ¤ì(€€€€€€€€€€€€€€€¥˜€ „½ymµhÀ´å|µuìĞ°ØÑô¼¹Ñ•ÍĞ¡½‘”¤¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒff#b¿f/bœƒb×b·f+b·f/bœƒff€Ğƒb—ff$€ØĞƒbÇfbËf/bœ¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹É½±”€ôôô€‰ÕÍ•Èˆ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ…É€ôÍÑ½É”¹¥™Ñ…É‘Ím½‘•tì(€€€€€€€€€€€€€€€€€€€¥˜€ ……É¤ì(€€€€€€€€€€€€€€€€€€€€€€€…É‘M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‹Šv0ƒff#b¼ƒbŸfb£bßbŸfb¤ƒbëf+bÄƒb×b·f+b´¸ˆ¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”¥˜€¡…É¹ÕÍ•‘	ä¤ì(€€€€€€€€€€€€€€€€€€€€€€€…É‘M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‹Šv0ƒfbÃfƒbŸfb£bßbŸfb¤ƒfbÏb«b»b¿fb¤ƒffƒfb£f¸ˆ¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€ÕÍ•È¹‰…±…¹”€¬ô…É¹‰…±…¹”ì(€€€€€€€€€€€€€€€€€€€€€€€…É¹ÕÍ•‘	ä€ôÕÍ•É%ì(€€€€€€€€€€€€€€€€€€€€€€€…É¹ÕÍ•‘Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€€€€€€€€€€€€€€€€€…É‘M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒŠrƒb«fƒbÓb·f€‘í™½Éµ…Ñ9Õµ‰•È¡…É¹‰…±…¹”°€Ğ¥ôƒb—ff$ƒbÇb×f+b¿fƒb£fb³bŸb´¹€¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹½‘”€ô½‘”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰…µ½Õ¹Ğˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~JÀƒbbÇbÏfƒff+fb¤ƒbŸfbÇb×f+b¼ƒffb£bßbŸfb§b0ƒfb¯fè€ÔÀˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€½¹ÍĞ…µ½Õ¹Ğ€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡…µ½Õ¹Ğ¤ñğ…µ½Õ¹Ğ€ğô€À¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒff+fb¤ƒb×b·f+b·b¤ƒbfb£bÄƒffƒb×fbÄ¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ½‘”€ôÍ•ÍÍ¥½¸¹½‘”ì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹¥™Ñ…É‘Ím½‘•t€ôì‰…±…¹”è9Õµ‰•È¡…µ½Õ¹Ğ¹Ñ½¥á• È¤¤°É•…Ñ•‘	äèÕÍ•É%ôì(€€€€€€€€€€€€€€€€€€€…É‘M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb—fbÓbŸb„ƒb£bßbŸfb¤ƒbÓb·fƒb£fb³bŸb´¹q¹q»bŸfff#b¼è€ñ½‘”ø‘í½‘•ôğ½½‘”ùq»bŸfff+fb¤è€‘í™½Éµ…Ñ9Õµ‰•È¡…µ½Õ¹Ğ°€Ğ¥õ€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡½É‘•ÉM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô½É‘•ÉM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÍÍ¥½¸¹Í•ÉÙ¥•%€˜˜¥Ñ•´¹…Ñ¥Ù”¤ì(€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒfb«bŸb·b¤ƒb·bŸff+f/bœ¸ˆ°¥¹±¥¹•-•å‰½…É ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰±¥¹¬ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ­¥¹€ôÍ•ÉÙ¥•%¹ÁÕÑ-¥¹¡Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€¥˜€ …Ù…±¥‘M•ÉÙ¥•%¹ÁÕĞ¡Í•ÉÙ¥”°Ñ•áĞ¤¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbŸfb£f+bŸfbŸb¨ƒbëf+bÄƒb×b·f+b·b¤¹q¹q¸‘íÍ•ÉÙ¥•%¹ÁÕÑAÉ½µÁĞ¡Í•ÉÙ¥”¥õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹±¥¹¬€ôÑ•áĞì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÁÉ½Ù¥‘•É¥•±‘Ì€ôÁ…ÉÍ•AÉ½Ù¥‘•É¥•±‘Ì¡Í•ÉÙ¥”°Ñ•áĞ¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤€˜˜Í•ÉÙ¥•%¹ÁÕÑ-¥¹¡Í•ÉÙ¥”¤€ôôô€‰±¥ÍĞˆ¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ¥Ñ•µÌ€ô±¥ÍÑM•ÉÙ¥•%¹ÁÕÑÌ¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô¥Ñ•µÌ¹±•¹Ñ ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ±¥ÍÑUÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€€€€€€€€€¥˜€¡½ÍĞ€ø±¥ÍÑUÍ•È¹‰…±…¹”¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸffbŸb›fb¤¹q¹q»Â~N,ƒbçb¿b¼ƒbŸfbçfbŸb×bÄè€‘íÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸfbÏbçbÄƒfffƒbçfb×bÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•U¹¥ÑAÉ¥•%¹	…Í”¡Í•ÉÙ¥”°€Ä¤°±¥ÍÑUÍ•È¤°€Ğ¥ô‘í±¥ÍÑUÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq»Â~JÔƒbŸfb—b³fbŸff(è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°±¥ÍÑUÍ•È¤°€Ğ¥ô‘í±¥ÍÑUÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥Ñäì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹½ÍĞ€ô½ÍĞì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~û¾âgb«bff+b¼ƒbßfb ƒbŸfb«fbçf+fq¹q»Â~€ƒbŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~N,ƒbçb¿b¼ƒbŸfbçfbŸb×bÄè€‘íÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸfbÏbçbÄƒfffƒbçfb×bÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•U¹¥ÑAÉ¥•%¹	…Í”¡Í•ÉÙ¥”°€Ä¤°±¥ÍÑUÍ•È¤°€Ğ¥ô‘í±¥ÍÑUÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq»Â~JÔƒbŸfb—b³fbŸff(è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°±¥ÍÑUÍ•È¤°€Ğ¥ô‘í±¥ÍÑUÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq¹q»bÏf+b«fƒb—bÇbÏbŸfƒbŸffbŸb›fb¤ƒfbŸffb¤ƒffb—b¿bŸbÇb¤ƒfb«fff+bÃfbœ¹q¹q»ffƒb«bÇf+b¼ƒb«bff+b¼ƒbŸfbßfb£b}€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒb«bff+b¼ƒf#b—bÇbÏbŸfƒbŸfbßfb ˆ°…±±‰…­}‘…Ñ„è€‰½¹™¥Éµ}ÁÉ½Ù¥‘•É}½É‘•Èˆõt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤õutô¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€üÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤€èÕ¹‘•™¥¹•ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¥Í5•…Ñ•…µ”€ô­¥¹€ôôô€‰…µ•}¥ˆ€˜˜€¡ÁÉ½Ù¥‘•Èü¹…Á¥MÑå±”€ôôô€‰µ•…Ñ•}‰…Í¥Œˆñğ€½µ•…Ñ•Œµ•¹Ñ•Ép¹½´½¤¹Ñ•ÍĞ¡ÁÉ½Ù¥‘•Èü¹ÕÉ°€üü€ˆˆ¤¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡­¥¹€ôôô€‰…µ•}¥ˆ€˜˜€…¥Í5•…Ñ•…µ”¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~R7¾âgb³bŸbÇf4ƒbŸfb«b·ffƒffƒbŸbÏfƒbŸffbŸbçb ƒbçb£bÄƒbŸffbËf#fGb¼¸¸¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€€€€€€€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÙ•É¥™¥•€ô…İ…¥ĞÙ•É¥™å…µ•A±…å•È¡Í•ÉÙ¥”°Í•ÍÍ¥½¸¹±¥¹¬¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹Á±…å•É9¥­¹…µ”€ôÙ•É¥™¥•¹¹¥­¹…µ”ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô…µ•A…­…•EÕ…¹Ñ¥Ñä¡Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€¥˜€¡½ÍĞ€øÕÍ•È¹‰…±…¹”¤(€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸfb£bŸfb¤¹q¹q»Â~FƒbŸbÏfƒbŸffbŸbçb è€‘íÙ•É¥™¥•¹¹¥­¹…µ•õq»Â~N˜ƒbŸffff+b¤è€‘íÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥Ñäì(€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹½ÍĞ€ô½ÍĞì(€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠr¾âgb«fƒbŸfb«b·ffƒffƒbŸffbŸbçb¡q¹q»Â~FƒbŸbÏfƒbŸffbŸbçb è€‘íÙ•É¥™¥•¹¹¥­¹…µ•õq»Â~PƒfbçbÇfƒbŸffbŸbçb è€‘íÍ•ÍÍ¥½¸¹±¥¹­õq¹q»Â~û¾âgb«bff+b¼ƒbÓb·fƒbŸfb»b¿fb¥q»bŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~N˜ƒbŸffff+b¤è€‘íÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ô‘íÁÉ½Ù¥‘•É•ÍÉ¥ÁÑ¥½¹	±½¬¡Í•ÉÙ¥”¥õq¹q»ffƒb«bÇf+b¼ƒb—bÇbÏbŸfƒbŸfbßfb£b}€°½É‘•É½¹™¥Éµ-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰±¥¹¬ˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠv3¾âgb«bçbÃbÄƒbŸfb«b·ffƒffƒbŸbÏfƒbŸffbŸbçb ¹q¹q»bŸfbÏb£b è€‘í•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹bŸffbçbÇfƒbëf+bÄƒb×b·f+b´ƒbf ƒbŸffbËf#fGb¼ƒfbœƒf+b¿bçfƒbŸfb«b·ff‰õq¹q»b«bfb¼ƒffƒfbçbÇfƒbŸffbŸbçb ƒf#b·bŸf#fƒfbÇb¤ƒbb»bÇf$¹€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”¥˜€¡¥Í5•…Ñ•…µ”¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô…µ•A…­…•EÕ…¹Ñ¥Ñä¡Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€€€€€€€€€¥˜€¡½ÍĞ€øÕÍ•È¹‰…±…¹”¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸfb£bŸfb¤¹q¹q»Â~PƒfbçbÇfƒbŸffbŸbçb è€‘íÍ•ÍÍ¥½¸¹±¥¹­õq»Â~N˜ƒbŸffff+b¤è€‘íÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥ÑäìÍ•ÍÍ¥½¸¹½ÍĞ€ô½ÍĞìÍ•ÍÍ¥½¸¹ÍÑ•À€ô€‰½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~û¾âgb«bff+b¼ƒbÓb·fƒbŸfb»b¿fb¥q¹q»Â~PƒfbçbÇfƒbŸffbŸbçb è€‘íÍ•ÍÍ¥½¸¹±¥¹­õq»bŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~N˜ƒbŸffff+b¤è€‘íÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ô‘íÁÉ½Ù¥‘•É•ÍÉ¥ÁÑ¥½¹	±½¬¡Í•ÉÙ¥”¥õq¹q»bÏf+b«fƒbŸfb«b·ffƒffƒb×b·b¤ƒbŸffbçbÇfƒfb¿f$ƒbŸffbËf#fGb¼ƒbb¯fbŸb„ƒb«fff+bÀƒbŸfbßfb ¹€°½É‘•É½¹™¥Éµ-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”¥˜€¡¥ÍQ•±•É…µA…­…•M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô€Äì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€€€€€€€€€¥˜€¡½ÍĞ€øÕÍ•È¹‰…±…¹”¤(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸfb£bŸfb¤¹q¹q»Š¶C¾âgbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~JÃ¾âgbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥ÑäìÍ•ÍÍ¥½¸¹½ÍĞ€ô½ÍĞìÍ•ÍÍ¥½¸¹ÍÑ•À€ô€‰½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~û¾âgb«bff+b¼ƒbßfb ƒb»b¿fb¤ƒb«f+ff+b³bÇbŸfq¹q»Š¶C¾âgbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~N/¾âgbŸfb£f+bŸfbŸb¨è€‘íÍ•ÍÍ¥½¸¹±¥¹­õq»Â~JÃ¾âgbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ô‘íÁÉ½Ù¥‘•É•ÍÉ¥ÁÑ¥½¹	±½¬¡Í•ÉÙ¥”¥õq¹q»bÏf+b«fƒb—bÇbÏbŸfƒbŸfbßfb ƒb—ff$ƒbŸffbËf#b¼ƒb·bÏb ƒbŸfb»b¿fb¤ƒbŸfb«f(ƒb³fb£fbœ¹€°½É‘•É½¹™¥Éµ-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”¥˜€¡¥Í…É‘M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô€Äì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€€€€€€€€€¥˜€¡½ÍĞ€øÕÍ•È¹‰…±…¹”¤ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸfb£bßbŸfb¤¹q¹q»Â~JÌƒbŸfb£bßbŸfb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹±¥¹¬€ô€‰‘¥¥Ñ…±}…Éˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÁÉ½Ù¥‘•É¥•±‘Ì€ôíôì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥ÑäìÍ•ÍÍ¥½¸¹½ÍĞ€ô½ÍĞìÍ•ÍÍ¥½¸¹ÍÑ•À€ô€‰½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°…É‘½¹™¥Éµ…Ñ¥½¹5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤°…É‘=É‘•É½¹™¥Éµ-•å‰½…É¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”¥˜€¡¥ÍMÕ‰ÍÉ¥ÁÑ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤€˜˜€…¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô€Äì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€€€€€€€€€¥˜€¡½ÍĞ€øÕÍ•È¹‰…±…¹”¤(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸfb£bŸfb¤¹q¹q»Â~’XƒbŸfb£bÇfbŸfb°è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥ÑäìÍ•ÍÍ¥½¸¹½ÍĞ€ô½ÍĞìÍ•ÍÍ¥½¸¹ÍÑ•À€ô€‰½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~û¾âgb«bff+b¼ƒbßfb ƒbŸfb»b¿fb¥q¹q»Â~’XƒbŸfb£bÇfbŸfb°è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~N/¾âgb£f+bŸfbŸb¨ƒbŸfbßfb è€‘íÍ•ÍÍ¥½¸¹±¥¹­õq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ô‘íÁÉ½Ù¥‘•É•ÍÉ¥ÁÑ¥½¹	±½¬¡Í•ÉÙ¥”¥õq¹q»bÏf+b«fƒb—bÇbÏbŸfƒbŸfbßfb ƒb—ff$ƒbŸffbËf#b¼ƒb·bÏb ƒfb«bßfb£bŸb¨ƒfbÃfƒbŸfb»b¿fb¤¹€°ÍÕ‰ÍÉ¥ÁÑ¥½¹½¹™¥Éµ…Ñ¥½¹-•å‰½…É¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”¥˜€¡Í•ÉÙ¥•	¥±±¥¹5½‘”¡Í•ÉÙ¥”¤€ôôô€‰™¥á•ˆ¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô€Äì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€€€€€€€€€¥˜€¡½ÍĞ€øÕÍ•È¹‰…±…¹”¤(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸfb»b¿fb¤¹q¹q»Â~n4ƒbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~JÀƒbŸfbÏbçbÄƒbŸffbŸffè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥ÑäìÍ•ÍÍ¥½¸¹½ÍĞ€ô½ÍĞìÍ•ÍÍ¥½¸¹ÍÑ•À€ô€‰½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~û¾âgb«bff+b¼ƒbßfb ƒbŸfb»b¿fb¥q¹q»Â~n4ƒbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~N/¾âgb£f+bŸfbŸb¨ƒbŸfbßfb è€‘íÍ•ÍÍ¥½¸¹±¥¹­õq»Â~JÀƒbŸfbÏbçbÄƒbŸffbŸffè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ô‘íÁÉ½Ù¥‘•É•ÍÉ¥ÁÑ¥½¹	±½¬¡Í•ÉÙ¥”¥õq¹q»bÏf+b«fƒb—bÇbÏbŸfƒbßfb ƒf#bŸb·b¼ƒfffbËf#fGb¼ƒb·bÏb ƒbÏbçbÄƒbŸfb»b¿fb¤ƒbŸffbËbŸff¹€°½É‘•É½¹™¥Éµ-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”¥˜€¡¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÅÕ…¹Ñ¥Ñäˆì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°…¥EÕ…¹Ñ¥Ñå5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÅÕ…¹Ñ¥Ñäˆì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ…™™½É‘…‰±”€ô…™™½É‘…‰±•EÕ…¹Ñ¥Ñä¡Í•ÉÙ¥”°ÕÍ•È¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞµ½‘”€ôÍ•ÉÙ¥•	¥±±¥¹5½‘”¡Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÕ¹¥ÑAÉ¥”€ôµ½‘”€ôôô€‰Á•É|ÄÀÀÀˆ€ü‘¥ÍÁ±…åAÉ¥”¡Í•ÉÙ¥”°ÕÍ•È¤€¼€ÄÀÀÀ€è‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•U¹¥ÑAÉ¥•%¹	…Í”¡Í•ÉÙ¥”°€Ä¤°ÕÍ•È¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÕ¹¥Ñ1…‰•°€ôµ½‘”€ôôô€‰Á•É|ÄÀÀÀˆ€ü€‹bÏbçbÄƒbŸff#b·b¿b¤€£fb·bÏf#b ƒffƒbÏbçbÄƒff€ÄÀÀÀ¤ˆ€è€‹bÏbçbÄƒbŸff#b·b¿b¤ˆì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠbG¾â?¾âgbbÇbÏfƒbŸfbçb¿b½q¹q»Â~N+¾âgbŸfb·b¼ƒbŸfbb¿ff$è€‘íÍ•ÉÙ¥”¹µ¥¸€üü€Åõq»Â~N'¾âgbŸfb·b¼ƒbŸfbfb×f$è€‘íÍ•ÉÙ¥”¹µ…àñğ€‹bëf+bÄƒfb·b¿b¼‰õq»Â~JÃ¾âd‘íÕ¹¥Ñ1…‰•±ôè€‘í™½Éµ…Ñ9Õµ‰•È¡Õ¹¥ÑAÉ¥”°€Ô¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq»Â~>ß¾âgff#bäƒbŸfb£f+bŸfbŸb¨ƒbŸfffb£f#fè€‘í­¥¹€ôôô€‰•µ…¥°ˆ€ü€‹b£bÇf+b¼ƒb—ffb«bÇf#ff(ˆ€è­¥¹€ôôô€‰…½Õ¹Ğˆ€ü€‹b£f+bŸfbŸb¨ƒb·bÏbŸb ˆ€è€‹bÇbŸb£bÜƒbf ƒfbçbÇf‰õq»Â~>¾âgf+ffffƒbßfb €‘í5…Ñ ¹µ¥¸¡Í•ÉÙ¥”¹µ…àñğ…™™½É‘…‰±”°…™™½É‘…‰±”¤¹Ñ½1½…±•MÑÉ¥¹œ ‰•¸µULˆ¥ôƒf#b·b¿b¤ƒb·bÏb ƒbÇb×f+b¿fƒÂ~®	€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÅÕ…¹Ñ¥Ñäˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô9Õµ‰•È¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ…¥M•ÉÙ¥”€ô¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€½¹ÍĞµ¥¸€ô…¥M•ÉÙ¥”€ü€Ä€è€¡Í•ÉÙ¥”¹µ¥¸€üü€Ä¤ì(€€€€€€€€€€€€€€€½¹ÍĞÍÑ½­1¥µ¥Ğ€ô9Õµ‰•È¡Í•ÉÙ¥”¹ÍÑ½¬¤ì(€€€€€€€€€€€€€€€½¹ÍĞµ…à€ô…¥M•ÉÙ¥”€˜˜Í•ÉÙ¥”¹ÍÑ½­-¹½İ¸€„ôô™…±Í”€˜˜9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÍÑ½­1¥µ¥Ğ¤€üÍÑ½­1¥µ¥Ğ€è€¡Í•ÉÙ¥”¹µ…àñğ9Õµ‰•È¹5a}M}%9QH¤ì(€€€€€€€€€€€€€€€½¹ÍĞÅÕ½Ñ…I•µ…¥¹¥¹œõ¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤ı™É••EÕ½Ñ…I•µ…¥¹¥¹œ¡•ÑUÍ•È¡ÕÍ•É%¤¤é9Õµ‰•È¹5a}M}%9QHì(€€€€€€€€€€€€€€€½¹ÍĞ•™™•Ñ¥Ù•5…àõ¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤ı5…Ñ ¹µ¥¸¡µ…à±ÅÕ½Ñ…I•µ…¥¹¥¹œ¤éµ…àì(€€€€€€€€€€€€€€€½¹ÍĞ½ÍĞ€ô¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤€ü€À€èÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€½¹ÍĞ‘¥ÍÁ±…å½ÍĞ€ô‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°•ÑUÍ•È¡ÕÍ•É%¤¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í%¹Ñ••È¡ÅÕ…¹Ñ¥Ñä¤ñğÅÕ…¹Ñ¥Ñä€ğµ¥¸ñğÅÕ…¹Ñ¥Ñä€ø•™™•Ñ¥Ù•5…à¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbŸffff+b¤ƒf+b³b ƒbfƒb«ff#fƒbÇfff/bœƒb×b·f+b·f/bœƒb£f+f€‘íµ¥¹ôƒf ‘íµ…à€ôôô9Õµ‰•È¹5a}M}%9QH€ü€‹bŸfb·b¼ƒbŸfbfb×f$ˆ€èµ…áô¹q»Â~N˜ƒbŸffb»bËf#fƒbŸffb«bŸb´ƒb·bŸff+f/bœè€‘íµ…à€ôôô9Õµ‰•È¹5a}M}%9QH€ü€‹bëf+bÄƒfb·b¿b¼ˆ€èµ…áõ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”¥˜€ …¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤€˜˜½ÍĞ€ø•ÑUÍ•È¡ÕÍ•É%¤¹‰…±…¹”¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4¸ƒbfb×f$ƒfff+b¤ƒb·bÏb ƒbÇb×f+b¿fè€‘í…™™½É‘…‰±•EÕ…¹Ñ¥Ñä¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤¹Ñ½1½…±•MÑÉ¥¹œ ‰•¸µULˆ¥õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥Ñäì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹½ÍĞ€ô½ÍĞì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰½¹™¥É´ˆì(€€€€€€€€€€€€€€€€€€€¥˜€¡Í•ÉÙ¥”¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÕ¹¥ÑAÉ¥”€ô™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•U¹¥ÑAÉ¥•%¹	…Í”¡Í•ÉÙ¥”°ÅÕ…¹Ñ¥Ñä¤°ÕÍ•È¤¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~û¾âgb«bff+b¼ƒbŸfbÓbÇbŸb…q¹q»Â~€ƒbŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~NtƒbŸff#b×fè€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹‘•ÍÉ¥ÁÑ¥½¸€üü€‹fbœƒf+f#b³b¼ƒf#b×fˆ¥õq»Â~N˜ƒbŸffff+b¤è€‘íÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸfbÏbçbÄƒfffƒb«fbçf+fè€‘íÕ¹¥ÑAÉ¥•ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq»Â~JÔƒbŸfb—b³fbŸff(è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…å½ÍĞ°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq¹q»ffƒb«bÇf+b¼ƒb«bff+b¼ƒbŸfbÓbÇbŸb‡b}€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒb«bff+b¼ƒbŸfbÓbÇbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹™¥Éµ}ÁÉ½Ù¥‘•É}½É‘•Èˆõt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäˆ°…±±‰…­}‘…Ñ„èµ…¹Õ…±}…¥}‰Õå|‘íÍ•ÉÙ¥”¹¥‘õ€õt°mìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆõutô¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒÂ~û¾âgb«bff+b¼ƒbŸfbßfb¡q¹q»bŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq¸‘íÍ•ÉÙ¥•%¹ÁÕÑ-¥¹¡Í•ÉÙ¥”¤€ôôô€‰…½Õ¹Ğˆ€ü€‹b£f+bŸfbŸb¨ƒbŸfbßfb ˆ€è€‹bŸfbÇbŸb£bÜ‰ôè€‘íÍ•ÍÍ¥½¸¹±¥¹­õq»bŸffff+b¤è€‘íÅÕ…¹Ñ¥Ñåõq»bŸfb«fffb¤è€‘í¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤€ü€‹fb³bŸff(ƒÂ~:ˆ€è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…å½ÍĞ°€Ğ¥ô‘í•ÑUÍ•È¡ÕÍ•É%¤¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õô‘í¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤€ü€ˆˆ€èÁÉ½Ù¥‘•É•ÍÉ¥ÁÑ¥½¹	±½¬¡Í•ÉÙ¥”¥õq¹q»ffƒb«bÇf+b¼ƒb—bÇbÏbŸfƒbŸfbßfb£b}€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤€ü€‹Â~:ƒb«bff+b¼ƒbŸfbßfb ƒbŸffb³bŸff(ˆ€è€‹Šrƒb«bff+b¼ƒf#b—bÇbÏbŸfƒbŸfbßfb ˆ°…±±‰…­}‘…Ñ„è€‰½¹™¥Éµ}ÁÉ½Ù¥‘•É}½É‘•Èˆõt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤õutô¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€½¹ÍĞ¥ÍM…‘…€ôÍ•ÍÍ¥½¸¹­¥¹€ôôô€‰Í…‘…ˆì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰±½İ}‰…±…¹•}Ñ¡É•Í¡½±ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ‘¥¥ÑÌ€ôÑ•áĞ¹É•Á±…” ½of€·f¥t½œ°‘¥¥Ğ€ôøMÑÉ¥¹œ ‹fƒf‡f‹ff“f—f›fŸf£f¤ˆ¹¥¹‘•á=˜¡‘¥¥Ğ¤¤¤¹É•Á±…” ½onÀ·nåt½œ°‘¥¥Ğ€ôøMÑÉ¥¹œ ‹nÃnÇnËnÏnÓn×nÛnßnãnäˆ¹¥¹‘•á=˜¡‘¥¥Ğ¤¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞÑ¡É•Í¡½±€ô9Õµ‰•È¡‘¥¥ÑÌ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¹ÑÉ¥´ ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôô9Õµ‰•È¡Í•ÍÍ¥½¸¹ÁÉ½Ù¥‘•É%¤¤ì(€€€€€€€€€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤ì(€€€€€€€€€€€€€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡Ñ¡É•Í¡½±¤ñğÑ¡É•Í¡½±€ğ€ÀñğÑ¡É•Í¡½±€ø€Å”ÄÈ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfb£fbëf/bœƒb×b·f+b·f/bœƒb£bçffb¤ƒbŸffbËf#fGb¿b0ƒbf ƒbbÇbÏf€Àƒfb—f+fbŸfƒbŸfb«fb£f+f¸ˆ°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•È¹¥¤¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€ÁÉ½Ù¥‘•È¹±½İ	…±…¹•Q¡É•Í¡½±€ôÑ¡É•Í¡½±ì(€€€€€€€€€€€€€€€€€€€ÁÉ½Ù¥‘•È¹±½İ	…±…¹•±•ÉÑÑ¥Ù”€ô™…±Í”ì(€€€€€€€€€€€€€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°Ñ¡É•Í¡½±€ôôô€À€üƒŠrƒb«fƒb—f+fbŸfƒb«fb£f+fƒbŸfb»fbŸbØƒbŸfbÇb×f+b¼ƒfffbËf#fGb¼€‘íÁÉ½Ù¥‘•È¹¹…µ•ô¹€€èƒŠrƒb«fƒbÛb£bÜƒb·b¼ƒbŸfb«fb£f+fƒfffbËf#fGb¼€‘íÁÉ½Ù¥‘•È¹¹…µ•ôƒbçfb¼€‘í™½Éµ…Ñ9Õµ‰•È¡Ñ¡É•Í¡½±°€Ğ¥ô€‘íÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€ˆ‰ô¹€°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•È¹¥¤¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰¹…µ”ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹±•¹Ñ €ø€ÄÀÀ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏfƒbŸffbËf#fGb¼ƒb£bÓffƒb×b·f+b´¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹¹…µ”€ôÑ•áĞì(€€€€€€€€€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹­¥¹€ôôô€‰‘¡ÉÔˆ¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÕÉ°€ô€‰¡ÑÑÁÌè¼½Í´µÑ•…´¹½´½…Á¤½¥¹‘•à¹Á¡Àˆì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹¥Í¡ÉÔ€ôÑÉÕ”ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÕÍ•É¹…µ”ˆì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€ˆË¾â?ŠŒƒbbÇbÏfƒbŸbÏfƒbŸffbÏb«b»b¿fƒbŸfb»bŸbÔƒb£b·bÏbŸb M4µQ•…´€¼!ITA$¹q¹q»b«fƒbÛb£bÜƒfbÏbŸbÄA$ƒbŸfb×b·f+b´ƒb«ffbŸb›f+f/bœè¡ÑÑÁÌè¼½Í´µÑ•…´¹½´½…Á¤½¥¹‘•à¹Á¡Àˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÕÉ°ˆì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€ˆË¾â?ŠŒƒbbÇbÏfƒbÇbŸb£bÜA$ƒfffbËf#fGb¿b0ƒfb¯féq¹¡ÑÑÁÌè¼½µ•…Ñ•Œµ•¹Ñ•È¹½´½…Á¤½É•ÍĞ¹Á¡Àˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÕÉ°ˆ¤ì(€€€€€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ø€ÈÀĞà¤(€€€€€€€€€€€€€€€€€€€€€€€Ñ¡É½Ü¹•ÜÉÉ½È ‰ÕÉ°Ñ½¼±½¹œˆ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁ…ÉÍ•€ô¹•ÜUI0¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ „½y¡ÑÑÁÌüè¼¹Ñ•ÍĞ¡Á…ÉÍ•¹ÁÉ½Ñ½½°¤ñğÁ…ÉÍ•¹ÕÍ•É¹…µ”ñğÁ…ÉÍ•¹Á…ÍÍİ½É¤(€€€€€€€€€€€€€€€€€€€€€€€Ñ¡É½Ü¹•ÜÉÉ½È ‰¥¹Ù…±¥ÁÉ½Ñ½½°ˆ¤ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÕÉ°€ô¹½Éµ…±¥é•-¹½İ¹AÉ½Ù¥‘•ÉÁ¥UÉ°¡Á…ÉÍ•¹Ñ½MÑÉ¥¹œ ¤¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¥Í¡ÉÕUÉ°€ô€¼ üép½Í•ÑÑ¥¹Íp½…Á¥ñp½…Á¥p½¥¹‘•áp¹Á¡Áñ‘¡ÉÕñÍ´µÑ•…µp¹½´¤½¤¹Ñ•ÍĞ¡Í•ÍÍ¥½¸¹ÕÉ°¤ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹¥Í¡ÉÔ€ô¥Í¡ÉÕUÉ°ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ôÍ•ÍÍ¥½¸¹­¥¹€ôôô€‰µ•…Ñ•Œˆñğ¥Í¡ÉÕUÉ°€ü€‰ÕÍ•É¹…µ”ˆ€è¥ÍM…‘…€ü€‰¥Àˆ€è€‰­•äˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°Í•ÍÍ¥½¸¹­¥¹€ôôô€‰µ•…Ñ•Œˆñğ¥Í¡ÉÕUÉ°€ü€ˆÏ¾â?ŠŒƒbbÇbÏfƒbŸbÏfƒbŸffbÏb«b»b¿fƒbŸfb»bŸbÔƒb£f !ITA$¸ˆ€è¥ÍM…‘…€ü€‹Â~2@ƒbbÇbÏf%@ƒbŸfb»b¿fb§b0ƒfb¯fè€ÄàÔ¸ÄÄ¸à¸ÄÈÈˆ€è€ˆÏ¾â?ŠŒƒbbÇbÏfƒffb«bŸb´A$ƒbf Q½­•¸ƒfffbËf#fGb¼¸ƒbÏf+b«fƒb³fb ƒbbÏfbŸb„ƒbŸfb»b¿fbŸb¨ƒf#bbÏbçbŸbÇfbœƒfb£bŸbÓbÇb¤ƒffƒbŸffA$¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€…Ñ ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbÇbŸb£bßf/bœƒb×b·f+b·f/bœƒf+b£b¿bŒƒb£f ¡ÑÑÁÌè¼¼ƒbf ¡ÑÑÀè¼¿b0ƒfb¯fè¡ÑÑÁÌè¼½•á…µÁ±”¹½´½…Á¤½ØÈˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÕÍ•É¹…µ”ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€È¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏfƒfbÏb«b»b¿fA$ƒb£bÓffƒb×b·f+b´¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÕÍ•É¹…µ”€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰­•äˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€ˆÓ¾â?ŠŒƒbbÇbÏfƒffb«bŸb´A$€¼Q½­•¸ƒbŸfb»bŸbÔƒb£bŸffbËf#fGb¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰¥Àˆ¤ì(€€€€€€€€€€€€€€€¥˜€ „½x üè üèÈÕlÀ´ÕuğÉlÀ´Ñuq‘ğÄıqıq¤ üép¹ğ¤¥ìÑô¼¹Ñ•ÍĞ¡Ñ•áĞ¤¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbçff#bŸf%@ƒb×b·f+b·f/bŸb0ƒfb¯fè€ÄàÔ¸ÄÄ¸à¸ÄÈÈˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹¥À€ôÑ•áĞì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÑåÁ”ˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~>ÜƒbbÇbÏfƒff#bäƒbŸfb»b¿fb§b0ƒfb¯fèé…İ…‘É…Í¥‘…¬ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÑåÁ”ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€È¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒff#bäƒbŸfb»b¿fb¤ƒb£bÓffƒb×b·f+b´¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÑåÁ”€ôÑ•áĞì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰­•äˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~RDƒbbÇbÏfƒffb«bŸb´A$ƒbf Q½­•¸ƒfffbËf#fGb¼¸ƒb—bÃbœƒfbŸfƒbŸffbãbŸfƒfbœƒf+b·b«bŸb°ƒffb«bŸb·f/bœƒbbÇbÏfè¹½¹”ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€½¹ÍĞ…Á¥-•ä€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€¥˜€ ……Á¥-•äñğ…Á¥-•ä¹±•¹Ñ €ø€ÔÄÈ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffb«bŸb´A$ƒfbœƒf+fffƒbfƒf+ff#fƒfbŸbÇbëf/bœ¸ƒb—bÃbœƒffƒf+ffƒfbßff#b£f/bœƒbbÇbÏfè¹½¹”ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ•á¥ÍÑ¥¹œ€ô¥ÍM…‘…€üÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹ÑåÁ”€ôôô€‰é…İ…‘É…Í¥‘…¬ˆñğ¥Ñ•´¹¹…µ”€ôôô€‹fbŸb£f+fb¤ƒbÏb¿bŸb¼ˆ¤€èÕ¹‘•™¥¹•ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¥€ô•á¥ÍÑ¥¹œü¹¥€üü€ ¡ÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ô•á¥ÍÑ¥¹œ€üüì¥°¹…µ”èÍ•ÍÍ¥½¸¹¹…µ”°ÕÉ°èÍ•ÍÍ¥½¸¹ÕÉ°°…Á¥-•äè…Á¥-•ä€ôôô€‰¹½¹”ˆ€ü€‰¹½¹”ˆ€è…Á¥-•ä°…Ñ¥Ù”èÑÉÕ”°Í½Á”èÍ•ÍÍ¥½¸¹Í½Á”€üü€‰…±°ˆôì(€€€€€€€€€€€€€€€€€€€=‰©•Ğ¹…ÍÍ¥¸¡ÁÉ½Ù¥‘•È°ì¹…µ”èÍ•ÍÍ¥½¸¹¹…µ”°ÕÉ°èÍ•ÍÍ¥½¸¹ÕÉ°°Í•ÉÙ¥•ÍUÉ°èÍ•ÍÍ¥½¸¹­¥¹€ôôô€‰µ•…Ñ•Œˆ€ü€¡Í•ÍÍ¥½¸¹Í•ÉÙ¥•ÍUÉ°€üü€‰¡ÑÑÁÌè¼½µ•…Ñ•Œµ•¹Ñ•È¹½´½±±M•ÉÙ¥•Ì¹Á¡Àˆ¤€èÁÉ½Ù¥‘•È¹Í•ÉÙ¥•ÍUÉ°°¥ÀèÍ•ÍÍ¥½¸¹¥À°ÑåÁ”èÍ•ÍÍ¥½¸¹ÑåÁ”°…Á¥-•äè…Á¥-•ä€ôôô€‰¹½¹”ˆ€ü€‰¹½¹”ˆ€è…Á¥-•ä°…Ñ¥Ù”èÑÉÕ”°Í½Á”èÍ•ÍÍ¥½¸¹Í½Á”€üüÁÉ½Ù¥‘•È¹Í½Á”€üü€‰…±°ˆ°™É••M•ÉÙ¥•ÌèÍ•ÍÍ¥½¸¹™É••M•ÉÙ¥•Ì€ôôôÑÉÕ”ñğÁÉ½Ù¥‘•È¹™É••M•ÉÙ¥•Ì€ôôôÑÉÕ”°ÕÉÉ•¹äèÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä°…Á¥MÑå±”èÍ•ÍÍ¥½¸¹­¥¹€ôôô€‰µ•…Ñ•Œˆñğ€½µ•…Ñ•Œµ•¹Ñ•Ép¹½´½¤¹Ñ•ÍĞ¡Í•ÍÍ¥½¸¹ÕÉ°¤€ü€‰µ•…Ñ•}‰…Í¥Œˆ€èÍ•ÍÍ¥½¸¹¥Í¡ÉÔñğ€¼ üép½Í•ÑÑ¥¹Íp½…Á¥ñp½…Á¥p½¥¹‘•áp¹Á¡Áñ‘¡ÉÕñÍ´µÑ•…µp¹½´¤½¤¹Ñ•ÍĞ¡Í•ÍÍ¥½¸¹ÕÉ°¤€ü€‰‘¡ÉÕ}™ÕÍ¥½¸ˆ€è€½…­Õ¹‘¥¹p¹Í¡½À½¤¹Ñ•ÍĞ¡Í•ÍÍ¥½¸¹ÕÉ°¤€ü€‰…­Õ¹‘¥¹}‰•…É•Èˆ€è€½Á…¹‘½É…‘¥¥Ñ…±p¹Í¡½À½¤¹Ñ•ÍĞ¡Í•ÍÍ¥½¸¹ÕÉ°¤€ü€‰Á…¹‘½É…}‰•…É•Èˆ€è€¡ÁÉ½Ù¥‘•È¹…Á¥MÑå±”€üü€‰•¹•É¥Œˆ¤°ÕÍ•É¹…µ”èÍ•ÍÍ¥½¸¹­¥¹€ôôô€‰µ•…Ñ•ŒˆñğÍ•ÍÍ¥½¸¹¥Í¡ÉÔ€ü€¡Í•ÍÍ¥½¸¹ÕÍ•É¹…µ”€üü€ˆˆ¤€èÁÉ½Ù¥‘•È¹ÕÍ•É¹…µ”ô¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ …•á¥ÍÑ¥¹œ¤(€€€€€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹ÁÕÍ ¡ÁÉ½Ù¥‘•È¤ì(€€€€€€€€€€€€€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÍå¹AÉ½Ù¥‘•È¡¥¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb·fbàƒbŸffbËf#fGb¼ƒf#fbËbŸffb¤ƒbŸfb»b¿fbŸb¨ƒb«ffbŸb›f+f/bœ¹q¹q»bŸfbŸbÏfè€‘íÍ•ÍÍ¥½¸¹¹…µ•õq»bŸfbÇbŸb£bÜè€‘íÍ•ÍÍ¥½¸¹ÕÉ±õq»bŸfb»b¿fbŸb¨ƒbŸffbÛbŸfb¤è€‘íÉ•ÍÕ±Ğ¹…‘‘•‘õ€°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€€€€€€€€€ÁÉ½Ù¥‘•È¹±…ÍÑÉÉ½È€ô•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#fˆì(€€€€€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb·fbàƒb£f+bŸfbŸb¨ƒbŸffbËf#fGb¿b0ƒfffƒb«bçbÃbÇb¨ƒbŸffbËbŸffb¤ƒbŸfb«ffbŸb›f+b¤¹q¹q»bŸfbÏb£b è€‘íÁÉ½Ù¥‘•È¹±…ÍÑÉÉ½Éõ€°¥ÍM…‘…€üÁÉ½Ù¥‘•É	…­-•å‰½…É€è…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”¥˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹¡…Ì¡ÕÍ•É%¤¤ì(€€€€€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÍ•ÉÙ¥•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹µ½‘”€ôôô€‰…¥}…Ñ¥Ù…Ñ¥½¸ˆ¤ì(€€€€€€€€€€€€€€€¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰¹…µ”ˆ¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹±•¹Ñ €ø€àÀ¤(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸbÏfƒbŸfb»b¿fb¤ƒb£f+fƒb·bÇff+fƒf àÀƒb·bÇff/bœ¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹¹…µ”€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰‘•ÍÉ¥ÁÑ¥½¸ˆì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~NtƒbbÇbÏfƒf#b×fƒbŸfb»b¿fb¤ƒbŸfbÃf(ƒbÏf+bãfbÄƒfffbÏb«b»b¿f¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰‘•ÍÉ¥ÁÑ¥½¸ˆ¤ì(€€€€€€€€€€€€€€€€€€€¥˜€¡Ñ•áĞ¹±•¹Ñ €ğ€ÈñğÑ•áĞ¹±•¹Ñ €ø€ÜÀÀ¤(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒf#b×ff/bœƒb£f+fƒb·bÇff+fƒf ÜÀÀƒb·bÇf¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹‘•ÍÉ¥ÁÑ¥½¸€ôÑ•áĞ¹ÑÉ¥´ ¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÁÉ¥”ˆì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~JÀƒbbÇbÏfƒbÏbçbÄƒffƒb«fbçf+fƒb£bŸfb¿f#fbŸbÇb0ƒfb¯fè€ÄÀ¸ÔÀˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÁÉ¥”ˆ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁÉ¥”€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÁÉ¥”¤ñğÁÉ¥”€ğ€À¤(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbÏbçbÇf/bœƒb×b·f+b·f/bœƒbfb£bÄƒffƒbf ƒf+bÏbŸf#f(ƒb×fbÄ¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÁÉ¥”€ôÁÉ¥”ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰¥¹Ù•¹Ñ½Éäˆì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‘íµ…¹Õ…±%¹Ù•¹Ñ½Éå%¹ÁÕÑAÉ½µÁĞ¡Í•ÍÍ¥½¸¹¹…µ”¥õq¹q»bŸfb·b¼ƒbŸfbfb×f$€ÄÀÀƒbçfb×bÄƒff(ƒbŸfbÇbÏbŸfb¤¹€°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰¥¹Ù•¹Ñ½Éäˆ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÍÑ½­%Ñ•µÌ€ôÁ…ÉÍ•5…¹Õ…±%¹Ù•¹Ñ½Éå%Ñ•µÌ¡Í•ÍÍ¥½¸¹¹…µ”°Ñ•áĞ¤ì(€€€€€€€€€€€€€€€€€€€¥˜€ …ÍÑ½­%Ñ•µÌ¤(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°¥Í½½±•½Õ¹ÑM•ÉÙ¥”¡Í•ÍÍ¥½¸¹¹…µ”¤€ü€‹Šjƒ¾â<ƒffƒbb«bçbÇfƒbçff$ƒb£f+bŸfbŸb¨ƒbŸfb·bÏbŸb£bŸb¨¸ƒbbÇbÏfƒffƒb·bÏbŸb ƒff(ƒbÏbßbÄƒb£fbÃbœƒbŸfbÓfféq¹•µ…¥±µ…¥°¹½´ğƒfffb¤ƒbŸffbÇf#bÅq¹q»b«bfb¼ƒffƒb×b·b¤ƒbŸfb—f+ff+fƒf#b—bÛbŸfb¤ƒfffb¤ƒbŸffbÇf#bÄƒb£bçb¼ƒbçfbŸfb¤ğ¸ˆ€è€‹Šjƒ¾â<ƒbbÇbÏfƒff€Äƒb—ff$€ÄÀÀƒbçfb×bÇb0ƒffƒbçfb×bÄƒff(ƒbÏbßbÄƒfbÏb«ffb0ƒf#f+ff#fƒbßf#fƒffƒbçfb×bÄƒb£f+fƒb·bÇff+fƒf ÄÀÀÀƒb·bÇf¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞ¥€ô€¡ÍÑ½É”¹Í•ÉÙ¥•Ì¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Äì(€€€€€€€€€€€€€€€€€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôì¥°Á±…Ñ™½É´è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ°Í•ÉÙ¥•QåÁ”è€‰…¥}…Ñ¥Ù…Ñ¥½¸ˆ°¹…µ”èÍ•ÍÍ¥½¸¹¹…µ”°‘•ÍÉ¥ÁÑ¥½¸èÍ•ÍÍ¥½¸¹‘•ÍÉ¥ÁÑ¥½¸°ÅÕ…¹Ñ¥Ñäè€Ä°µ¥¸è€Ä°µ…àèÍÑ½­%Ñ•µÌ¹±•¹Ñ °ÁÉ¥”èÁÉ½Ù¥‘•ÉUÍ‘Q½	…Í”¡Í•ÍÍ¥½¸¹ÁÉ¥”¤°ÁÉ¥•	…Í”èÁÉ½Ù¥‘•ÉUÍ‘Q½	…Í”¡Í•ÍÍ¥½¸¹ÁÉ¥”¤°ÕÉÉ•¹äè€‰UMˆ°É•ÅÕ¥É•‘¥•±‘Ìèmt°¥¹ÁÕÑ5½‘”è€‰¥¹Ù•¹Ñ½Éäˆ°¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹ĞèÑÉÕ”°ÍÑ½­%Ñ•µÌ°ÍÑ½¬èÍÑ½­%Ñ•µÌ¹±•¹Ñ °…Ñ¥Ù”èÑÉÕ”°µ…¹Õ…±Ñ¥Ù…Ñ¥½¸èÑÉÕ”°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹Í•ÉÙ¥•Ì¹ÁÕÍ ¡Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fb¨ƒb—bÛbŸfb¤ƒb«fbçf+fƒbŸfbÃfbŸb„ƒb£fb³bŸb´¹q¹q»Â~€ƒbŸfbŸbÏfè€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~JÀƒbŸfbÏbçbÄƒfffƒb«fbçf+fè€‘í™½Éµ…Ñ9Õµ‰•È¡Í•ÍÍ¥½¸¹ÁÉ¥”°€Ğ¥õq»Â~NtƒbŸff#b×fè€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹‘•ÍÉ¥ÁÑ¥½¸¥õq»Â~N˜ƒbŸffb»bËf#fè€‘íÍÑ½­%Ñ•µÌ¹±•¹Ñ¡ôƒb«fbçf+fq¹q»bÏf+bãfbÄƒb¿bŸb»fƒfbÏfƒ
¯b«fbçf+fƒbŸfbÃfbŸb„ƒbŸfbŸb×bßfbŸbçf+
ì¸ƒf+b»b«bŸbÄƒbŸffbÏb«b»b¿fƒbŸffff+b§b0ƒb¯fƒb«f?bÇbÏfƒffƒb£f+bŸfbŸb¨ƒbŸfb«fbçf+fbŸb¨ƒb£bçb¼ƒb«bff+b¼ƒbŸfbÓbÇbŸb„¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~^Dƒb·bÃfƒbŸfb»b¿fb¤ƒbŸfb«f(ƒbbÛfb«fbœˆ°…±±‰…­}‘…Ñ„èµ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}Í•±•Ñ|‘íÍ•ÉÙ¥”¹¥‘õ|Á€õt°mìÑ•áĞè€‹Â~N,ƒb—b¿bŸbÇb¤¿b·bÃfƒbŸfb«fbçf+fbŸb¨ƒbŸff+b¿f#f+b¤ˆ°…±±‰…­}‘…Ñ„è€‰µ…¹Õ…±}…¥}Í•ÉÙ¥•Í}‘•±•Ñ•}±¥ÍĞˆõt°mìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€€€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰µ…¹Õ…±}…¥}ÍÑ½­}…‘ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÍÍ¥½¸¹¥€˜˜¥Ñ•´¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ…‘‘•‘%Ñ•µÌ€ôÍ•ÉÙ¥”€üÁ…ÉÍ•5…¹Õ…±%¹Ù•¹Ñ½Éå%Ñ•µÌ¡Í•ÉÙ¥”°Ñ•áĞ¤€è¹Õ±°ì(€€€€€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb»b¿fb¤ƒbŸfb«fbçf+fƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€ ……‘‘•‘%Ñ•µÌ¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°¥Í½½±•½Õ¹ÑM•ÉÙ¥”¡Í•ÉÙ¥”¤€ü€‹Šjƒ¾â<ƒbbÇbÏfƒffƒb·bÏbŸb ƒff(ƒbÏbßbÄƒb£fbÃbœƒbŸfbÓfféq¹•µ…¥±µ…¥°¹½´ğƒfffb¤ƒbŸffbÇf#bÅq¹q»b«bfb¼ƒffƒb×b·b¤ƒbŸfb—f+ff+fƒf#b—bÛbŸfb¤ƒfffb¤ƒbŸffbÇf#bÄƒb£bçb¼ƒbçfbŸfb¤ğ€£b·b«f$€ÄÀÀƒb·bÏbŸb ƒff(ƒbŸfbÇbÏbŸfb¤¤¸ˆ€è€‹Šjƒ¾â<ƒbbÇbÏfƒff€Äƒb—ff$€ÄÀÀƒbçfb×bÇb0ƒffƒbçfb×bÄƒff(ƒbÏbßbÄƒfbÏb«ffb0ƒf#f+ff#fƒbßf#fƒffƒbçfb×bÄƒb£f+fƒb·bÇff+fƒf ÄÀÀÀƒb·bÇf¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ€ôl¸¸¸¡ÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ€èmt¤°€¸¸¹…‘‘•‘%Ñ•µÍtì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÍÑ½¬€ôÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¹±•¹Ñ ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹µ…à€ôÍ•ÉÙ¥”¹ÍÑ½¬ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fb¨ƒb—bÛbŸfb¤€‘í…‘‘•‘%Ñ•µÌ¹±•¹Ñ¡ôƒb«fbçf+fƒb—ff$ƒbŸffb»bËf#f¹q¹q»Â~€ƒbŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~N˜ƒbŸffb»bËf#fƒbŸfb·bŸff(è€‘íÍ•ÉÙ¥”¹ÍÑ½­õ€°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÁÉ½Ù¥‘•É}•‘¥Ñ}ÁÉ¥”ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÁÉ¥”€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÍÍ¥½¸¹¥€˜˜¥Ñ•´¹ÁÉ½Ù¥‘•É%€ôôôÍ•ÍÍ¥½¸¹ÁÉ½Ù¥‘•É%¤ì(€€€€€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍ•ÉÙ¥”ü¹ÁÉ½Ù¥‘•É%€üÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤€èÕ¹‘•™¥¹•ì(€€€€€€€€€€€€€€€½¹ÍĞÕÉÉ•¹ä€ôÍ•ÉÙ¥”ü¹ÁÉ½Ù¥‘•ÉÕÉÉ•¹ä€üüÁÉ½Ù¥‘•Èü¹ÕÉÉ•¹ä€üü€‰UMˆì(€€€€€€€€€€€€€€€½¹ÍĞµ¥¹¥µÕµAÉ¥”€ô9Õµ‰•È¡Í•ÉÙ¥”ü¹É…Ñ”€üü€À¤ì(€€€€€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÁÉ¥”¤ñğÁÉ¥”€ğµ¥¹¥µÕµAÉ¥”¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbŸfbÏbçbÄƒf+b³b ƒbfbœƒf+ffƒbçfƒb«fffb¤ƒbŸffbËf#b¼è€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡µ¥¹¥µÕµAÉ¥”¥ô€‘íÕÉÉ•¹åô¹€°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÁÉ¥•	…Í”€ôÁÉ½Ù¥‘•ÉI…Ñ•Q½	…Í”¡ÁÉ¥”°ìÕÉÉ•¹äô¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡ÁÉ¥•	…Í”¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÍ•ÉÙ¥”¹ÁÉ¥”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•1½­•€ôÑÉÕ”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ôÑÉÕ”ì(€€€€€€€€€€€€€€€€€€€•¹™½É•M•ÉÙ¥•5…É¥¹Õ…É¡Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb«bçb¿f+fƒbÏbçbÄƒbŸfb»b¿fb¤ƒf+b¿f#f+f/bq¹q»Â~n4ƒbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~JÔƒbŸfbÏbçbÄƒbŸfb³b¿f+b¼è€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡ÁÉ¥”¥ô€‘íÕÉÉ•¹åõq¹q»Â~RHƒbÏf+b£ff$ƒbŸfbÏbçbÄƒfb·ff#bãf/bœƒf#ffƒb«bÏb«b£b¿ffƒbŸffbËbŸffb¤ƒbŸfb«ffbŸb›f+b¤¹€°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰•‘¥Ñ}ÁÉ¥”ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÁÉ¥”€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍ•ÍÍ¥½¸¹¥€üÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÍÍ¥½¸¹¥¤€èÕ¹‘•™¥¹•ì(€€€€€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍ•ÉÙ¥”ü¹ÁÉ½Ù¥‘•É%€üÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤€èÕ¹‘•™¥¹•ì(€€€€€€€€€€€€€€€½¹ÍĞµ¥¹¥µÕµAÉ¥”€ôÍ•ÉÙ¥”ü¹ÁÉ½Ù¥‘•É%€üÍ•ÉÙ¥”¹É…Ñ”€üüÍ•ÉÙ¥”¹ÁÉ¥”€è€Àì(€€€€€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€•±Í”¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÁÉ¥”¤ñğÁÉ¥”€ğ€¡Í•ÉÙ¥”ü¹ÁÉ½Ù¥‘•É%€üµ¥¹¥µÕµAÉ¥”€è€À¤¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒbŸfbÏbçbÄƒf+b³b ƒbfbœƒf+ffƒbçfƒb«fffb¤ƒbŸffbËf#fGb¼è€‘í™½Éµ…Ñ9Õµ‰•È¡µ¥¹¥µÕµAÉ¥”°€Ğ¥ô€‘íÁÉ½Ù¥‘•Èü¹ÕÉÉ•¹ä€üü€‰UM‰ô¹€°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€üÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡ÁÉ½Ù¥‘•ÉI…Ñ•Q½	…Í”¡ÁÉ¥”°ÁÉ½Ù¥‘•È¤¤€èÁÉ½Ù¥‘•ÉUÍ‘Q½	…Í”¡ÁÉ¥”¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÍ•ÉÙ¥”¹ÁÉ¥”ì(€€€€€€€€€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤Í•ÉÙ¥”¹ÕÉÉ•¹ä€ô€‰UMˆì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•1½­•€ôÑÉÕ”ì(€€€€€€€€€€€€€€€€€€€•¹™½É•M•ÉÙ¥•5…É¥¹Õ…É¡Í•ÉÙ¥”¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ…‘µ¥¸€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞÍ¡½İ¹AÉ¥”€ô€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•AÉ¥•½É¥ÍÁ±…å%¹	…Í”¡Í•ÉÙ¥”¤°…‘µ¥¸¤¥ô‘í…‘µ¥¸¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb«bçb¿f+fƒbÏbçbÄƒbŸfb»b¿fb¤€Œ‘íÍ•ÉÙ¥”¹¥‘õq¹q»bŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»bŸfbÏbçbÄƒbŸfb³b¿f+b¼è€‘íÍ¡½İ¹AÉ¥•ô€‘íÍ•ÉÙ¥•AÉ¥•U¹¥ÑQ•áĞ¡Í•ÉÙ¥”¥õq¹q»Â~RHƒbÏf+b£ff$ƒbŸfbÏbçbÄƒfb·ff#bãf/bœƒf#ffƒb«bÏb«b£b¿ffƒbŸffbËbŸffb¤ƒbŸfb«ffbŸb›f+b¤¹€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰‘•±•Ñ”ˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€½¹ÍĞ¥¹‘•à€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹‘%¹‘•à¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹¥€ôôô¥¤ì(€€€€€€€€€€€€€€€¥˜€¡¥¹‘•à€ğ€À¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbÇffƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¼¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞmÉ•µ½Ù•‘t€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹ÍÁ±¥”¡¥¹‘•à°€Ä¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fƒb·bÃfƒbŸfb»b¿fb¤€Œ‘íÉ•µ½Ù•¹¥‘ôè€‘íÉ•µ½Ù•¹¹…µ•õ€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰Á±…Ñ™½É´ˆ¤ì(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹Á±…Ñ™½É´€ô±…ÍÍ¥™åAÉ½Ù¥‘•ÉM•ÉÙ¥”¡ìÁ±…Ñ™½É´èÑ•áĞô¤ì(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰¹…µ”ˆì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~NtƒbbÇbÏfƒbŸbÏfƒbŸfb»b¿fb§b0ƒfb¯fèƒfb«bŸb£bçf+fƒbçbÇb ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰¹…µ”ˆ¤ì(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹¹…µ”€ôÑ•áĞì(€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÅÕ…¹Ñ¥Ñäˆì(€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~N˜ƒbbÇbÏfƒbŸffff+b§b0ƒfb¯fè€ÄÀÀÀˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”¥˜€¡Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰ÅÕ…¹Ñ¥Ñäˆ¤ì(€€€€€€€€€€€€€€€½¹ÍĞÅÕ…¹Ñ¥Ñä€ô9Õµ‰•È¡Ñ•áĞ¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í%¹Ñ••È¡ÅÕ…¹Ñ¥Ñä¤ñğÅÕ…¹Ñ¥Ñä€ğ€Ä¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒfff+b¤ƒb×b·f+b·b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ôÅÕ…¹Ñ¥Ñäì(€€€€€€€€€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÁÉ¥”ˆì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Â~JÀƒbbÇbÏfƒbŸfbÏbçbÄƒb£bŸfb¿f#fbŸbÄƒfff€ÄÀÀÃb0ƒfb¯fè€Ô¸ÔÀˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€½¹ÍĞÁÉ¥”€ô9Õµ‰•È¡Ñ•áĞ¹É•Á±…” ˆ°ˆ°€ˆ¸ˆ¤¤ì(€€€€€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÁÉ¥”¤ñğÁÉ¥”€ğ€À¤(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbbÇbÏfƒbÏbçbÇf/bœƒb×b·f+b·f/bœ¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€€€€€€€€€•±Í”ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ¥€ô€¡ÍÑ½É”¹Í•ÉÙ¥•Ì¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Äì(€€€€€€€€€€€€€€€€€€€ÍÑ½É”¹Í•ÉÙ¥•Ì¹ÁÕÍ ¡ì¥°Á±…Ñ™½É´èÍ•ÍÍ¥½¸¹Á±…Ñ™½É´°¹…µ”èÍ•ÍÍ¥½¸¹¹…µ”°ÅÕ…¹Ñ¥ÑäèÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä°ÁÉ¥”èÁÉ½Ù¥‘•ÉUÍ‘Q½	…Í”¡ÁÉ¥”¤°ÕÉÉ•¹äè€‰UMˆ°…Ñ¥Ù”èÑÉÕ”ô¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°ƒŠrƒb«fb¨ƒb—bÛbŸfb¤ƒbŸfb»b¿fb¤€Œ‘í¥‘õq¹q»bŸfffb×b¤è€‘íÍ•ÍÍ¥½¸¹Á±…Ñ™½Éµõq»bŸfb»b¿fb¤è€‘íÍ•ÍÍ¥½¸¹¹…µ•õq»bŸffff+b¤è€‘íÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñåõq»bŸfbÏbçbÄè€‘í™½Éµ…Ñ9Õµ‰•È¡ÁÉ¥”°€Ğ¥ôƒfff€ÄÀÀÁ€¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€•±Í”(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€ô(€€€½¹ÍĞÅÕ•Éä€ôÕÁ‘…Ñ”¹…±±‰…­}ÅÕ•Éäì(€€€¥˜€ …ÅÕ•Éäü¹¥ñğ€…ÅÕ•Éä¹µ•ÍÍ…”ü¹¡…Ğü¹¥¤(€€€€€€€É•ÑÕÉ¸ì(€€€½¹ÍĞÕ¹…Ù…¥±…‰±•M•Ñ¥½¹…±±‰…­Ì€ô¹•ÜM•Ğ¡l‰¹•İ}½É‘•Èˆ°€‰ÁÉ½É…µµ¥¹}Ñ½½±Ìˆ°€‰‘¥¥Ñ…±}Í•ÉÙ¥•Ìˆ°€‰Ñ•±•É…µ}…½Õ¹ÑÌˆ°€‰½¹Ñ•ÍÑ}µ…¥¸ˆ°€‰‘¥¥Ñ…±}ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ°€‰™…Ù½É¥Ñ•Ìˆ°€‰…É‘}Ñ½Á}ÕÀˆ°€‰Ñ½Á}ÕÀˆ°€‰™É••}‰…±…¹”ˆ°€‰É•™Õ¹ˆ°€‰…½Õ¹Ñ}¡¥ÍÑ½Éäˆ°€‰ÑÉ…¹Í™•Èˆ°€‰ÕÉÉ•¹äˆ°€‰Í•ÑÑ¥¹Ìˆ°€‰ÍÕÁÁ½ÉĞ‰t¤ì(€€€½¹ÍĞ…±±‰…­…Ñ„€ôMÑÉ¥¹œ¡ÅÕ•Éä¹‘…Ñ„¤ì(€€€½¹ÍĞ…±±‰…­M•Ñ¥½¹%‘Ì€ôì¹•İ}½É‘•Èè€‰µ…¥¹}É…Í¡Äˆ°ÁÉ½É…µµ¥¹}Ñ½½±Ìè€‰µ…¥¹}Ñ½½±Ìˆ°‘¥¥Ñ…±}Í•ÉÙ¥•Ìè€‰µ…¥¹}…µ•Ìˆ°Ñ•±•É…µ}…½Õ¹ÑÌè€‰µ…¥¹}Ñ•±•É…´ˆ°½¹Ñ•ÍÑ}µ…¥¸è€‰µ…¥¹}½¹Ñ•ÍĞˆ°‘¥¥Ñ…±}ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìè€‰µ…¥¹}ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ°™…Ù½É¥Ñ•Ìè€‰µ…¥¹}™…Ù½É¥Ñ•Ìˆ°…É‘}Ñ½Á}ÕÀè€‰µ…¥¹}…É‘}Ñ½ÁÕÀˆ°Ñ½Á}ÕÀè€‰µ…¥¹}Ñ½ÁÕÀˆ°™É••}‰…±…¹”è€‰µ…¥¹}É•™•ÉÉ…°ˆ°É•™Õ¹è€‰µ…¥¹}É•™Õ¹ˆ°…½Õ¹Ñ}¡¥ÍÑ½Éäè€‰µ…¥¹}¡¥ÍÑ½Éäˆ°ÁÉ½™¥±”è€‰µ…¥¹}¡¥ÍÑ½Éäˆ°ÑÉ…¹Í™•Èè€‰µ…¥¹}ÑÉ…¹Í™•Èˆ°ÕÉÉ•¹äè€‰µ…¥¹}ÕÉÉ•¹äˆ°Í•ÑÑ¥¹Ìè€‰µ…¥¹}Í•ÑÑ¥¹Ìˆ°ÍÕÁÁ½ÉĞè€‰µ…¥¹}ÍÕÁÁ½ÉĞˆôì(€€€½¹ÍĞ…±±‰…­M•Ñ¥½¹%€ô…±±‰…­M•Ñ¥½¹%‘Ím…±±‰…­…Ñ…tì(€€€½¹ÍĞ…±±‰…­UÍ•É%€ô9Õµ‰•È¡ÅÕ•Éä¹™É½´ü¹¥€üüÅÕ•Éä¹µ•ÍÍ…”¹¡…Ğ¹¥¤ì(€€€½¹ÍĞ¥ÍMÑ½ÁÁ•‘5…¥¹M•Ñ¥½¸€ôÕ¹…Ù…¥±…‰±•M•Ñ¥½¹…±±‰…­Ì¹¡…Ì¡…±±‰…­…Ñ„¤€˜˜…±±‰…­M•Ñ¥½¹%€˜˜€…µ…¥¹5•¹Õ¹…‰±•¡…±±‰…­M•Ñ¥½¹%¤€˜˜€…¥Í‘µ¥¸¡…±±‰…­UÍ•É%¤ì(€€€¥˜€¡…±±‰…­…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰½¹Ñ•ÍÑ}Ù½Ñ•|ˆ¤¤ì(€€€€€€€½¹ÍĞÁ…ÉÑ¥¥Á…¹Ñ%€ô9Õµ‰•È¡…±±‰…­…Ñ„¹Í±¥” ‰½¹Ñ•ÍÑ}Ù½Ñ•|ˆ¹±•¹Ñ ¤¤ì(€€€€€€€É•ÑÕÉ¸¡…¹‘±•½¹Ñ•ÍÑY½Ñ”¡ÅÕ•Éä°…±±‰…­UÍ•É%°Á…ÉÑ¥¥Á…¹Ñ%¤ì(€€€ô(€€€¥˜€¡…±±‰…­…Ñ„€ôôô€‰½¹Ñ•ÍÑ}Á…ÉÑ¥¥Á…Ñ”ˆ€˜˜ÅÕ•Éä¹µ•ÍÍ…”¹¡…Ğ¹ÑåÁ”€„ôô€‰ÁÉ¥Ù…Ñ”ˆ¤(€€€€€€€É•ÑÕÉ¸¡…¹‘±•½¹Ñ•ÍÑA…ÉÑ¥¥Á…Ñ¥½¹É½µ¡…¹¹•°¡ÅÕ•Éä°…±±‰…­UÍ•É%¤ì(€€€…İ…¥Ğ…¹Íİ•É…±±‰…¬¡ÅÕ•Éä¹¥°¥ÍMÑ½ÁÁ•‘5…¥¹M•Ñ¥½¸€ü€‹Â~j¬ƒb«fƒb—f+fbŸfƒfbÃbœƒbŸffbÏfƒffƒfb£fƒbŸfb—b¿bŸbÇb¥q»Š>ÌƒbÏf+fb«b´ƒfbÇf+b£f/bœƒb£b—bÃfƒbŸfffˆ€èÕ¹‘•™¥¹•¤ì(€€€½¹ÍĞ¡…Ñ%€ô9Õµ‰•È¡ÅÕ•Éä¹µ•ÍÍ…”¹¡…Ğ¹¥¤ì(€€€½¹ÍĞµ•ÍÍ…•%€ô9Õµ‰•È¡ÅÕ•Éä¹µ•ÍÍ…”¹µ•ÍÍ…•}¥¤ì(€€€½¹ÍĞ‘…Ñ„€ôMÑÉ¥¹œ¡ÅÕ•Éä¹‘…Ñ„¤ì(€€€½¹ÍĞÕÍ•É%€ô9Õµ‰•È¡ÅÕ•Éä¹™É½´ü¹¥€üü¡…Ñ%¤ì(€€€±•…É%¹Ñ•É…Ñ¥Ù•M•ÍÍ¥½¹Ì¡ÕÍ•É%°Í•ÍÍ¥½¹MÑ½É•½É…±±‰…¬¡‘…Ñ„¤¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‘•Á½Í¥Ñ}…µ½Õ¹Ñ}É•Ù¥•İ}…¹•±|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€‘•Á½Í¥Ñµ½Õ¹ÑI•Ù¥•İM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹b«fƒb—fbëbŸb„ƒfbßbŸb£fb¤ƒbŸffb£fbè¸ƒb£ff(ƒbßfb ƒbŸfbÓb·fƒb£bŸfb«bãbŸbÄƒbŸffbÇbŸb³bçb¤ƒf#ffƒf+f?bÛfƒbf(ƒbÇb×f+b¼¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‘•Á½Í¥Ñ}…ÁÁÉ½Ù•|ˆ¤ñğ‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‘•Á½Í¥Ñ}É•©•Ñ|ˆ¤¤ì(€€€€€€€¥˜€ …¥Í‘µ¥¸¡ÕÍ•É%¤¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞ…ÁÁÉ½Ù”€ô‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‘•Á½Í¥Ñ}…ÁÁÉ½Ù•|ˆ¤ì(€€€€€€€½¹ÍĞÉ•ÅÕ•ÍÑ%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…”¡…ÁÁÉ½Ù”€ü€‰‘•Á½Í¥Ñ}…ÁÁÉ½Ù•|ˆ€è€‰‘•Á½Í¥Ñ}É•©•Ñ|ˆ°€ˆˆ¤¤ì(€€€€€€€¥˜€¡…ÁÁÉ½Ù”¤ì(€€€€€€€€€€€½¹ÍĞÉ•ÅÕ•ÍĞ€ôÍÑ½É”¹‘•Á½Í¥ÑI•ÅÕ•ÍÑÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÉ•ÅÕ•ÍÑ%¤ì(€€€€€€€€€€€¥˜€¡É•ÅÕ•ÍĞü¹É••¥ÁÑµ½Õ¹ÑY•É¥™¥•€ôôôÑÉÕ”¤É•ÑÕÉ¸¡…¹‘±••Á½Í¥Ñ•¥Í¥½¸¡¡…Ñ%°µ•ÍÍ…•%°ÕÍ•É%°É•ÅÕ•ÍÑ%°ÑÉÕ”¤ì(€€€€€€€€€€€É•ÑÕÉ¸‰•¥¹•Á½Í¥Ñµ½Õ¹ÑI•Ù¥•Ü¡¡…Ñ%°µ•ÍÍ…•%°ÕÍ•É%°É•ÅÕ•ÍÑ%¤ì(€€€€€€€ô(€€€€€€€É•ÑÕÉ¸¡…¹‘±••Á½Í¥Ñ•¥Í¥½¸¡¡…Ñ%°µ•ÍÍ…•%°ÕÍ•É%°É•ÅÕ•ÍÑ%°…ÁÁÉ½Ù”¤ì(€€€ô(€€€¥˜€ …¥Í‘µ¥¸¡ÕÍ•É%¤€˜˜ÅÕ•Éä¹µ•ÍÍ…”¹¡…Ğ¹ÑåÁ”€ôôô€‰ÁÉ¥Ù…Ñ”ˆ¤ì(€€€€€€€±…ÍÑUÍ•É5•¹Õ5•ÍÍ…”¹Í•Ğ¡ÕÍ•É%°µ•ÍÍ…•%¤ì(€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%°ÅÕ•Éä¹™É½´¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡ÕÍ•È¹µ•¹Õ5•ÍÍ…•%¤€„ôôµ•ÍÍ…•%¤ì(€€€€€€€€€€€ÕÍ•È¹µ•¹Õ5•ÍÍ…•%€ôµ•ÍÍ…•%ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡•ÑUÍ•È¡ÕÍ•É%¤¹‰…¹¹•€˜˜€…¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~j¬ƒb«fƒb·bãbÄƒb·bÏbŸb£fƒffƒfb£fƒbŸfb—b¿bŸbÇb¤¹q»Šjƒ¾â<ƒfbœƒf+ffffƒbŸbÏb«b»b¿bŸfƒbŸfb£f#b¨ƒb·bŸff+f/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~N¤ƒbŸfb«f#bŸb×fƒfbäƒbŸfb—b¿bŸbÇb¤ˆ°ÕÉ°èÍÕÁÁ½ÉÑUÉ°õutô¤ì(€€€¥˜€¡ÍÑ½É”¹µ…¥¹Ñ•¹…¹•5½‘”€˜˜€…¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~n€ƒbŸfb£f#b¨ƒfb«f#ffƒfb“fb«f/bœƒffb×f+bŸfb¤¹q»f+bÇb³f$ƒbŸffb·bŸf#fb¤ƒfbŸb·ff/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰Ù•É¥™å}ÍÕ‰ÍÉ¥ÁÑ¥½¸ˆ¤ì(€€€€€€€¥˜€ „¡…İ…¥Ğ¥ÍMÕ‰ÍÉ¥‰•¡ÕÍ•É%¤¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÍÕ‰ÍÉ¥ÁÑ¥½¹5•ÍÍ…” ¤€¬€‰q¹q»Šv3¾âgffƒf+fb«ffƒbŸfbŸbÓb«bÇbŸfƒff(ƒb³ff+bäƒbŸffff#bŸb¨ƒb£bçb¼¸ˆ°µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞÁ…å±½…€ôÁ•¹‘¥¹MÑ…ÉÑA…å±½…‘Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€Á•¹‘¥¹MÑ…ÉÑA…å±½…‘Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€¥˜€ ¡É•ÅÕ¥É•A¡½¹•=¹1½¥¸ñğÁ…å±½…ü¹µ…Ñ  ½x üé5añA1UL¤´¡q¬¤½¤¤¤€˜˜€…•ÑUÍ•È¡ÕÍ•É%¤¹Á¡½¹•Y•É¥™¥•¤ì(€€€€€€€€€€€½¹ÍĞ•áÁ•Ñ•€ôMÑÉ¥¹œ¡5…Ñ ¹™±½½È¡5…Ñ ¹É…¹‘½´ ¤€¨€Ô¤€¬€Ä¤ì(€€€€€€€€€€€Á•¹‘¥¹A¡½¹•Y•É¥™¥…Ñ¥½¸¹Í•Ğ¡ÕÍ•É%°ìÁ…å±½…°•áÁ•Ñ•ô¤ì(€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°Á¡½¹•Y•É¥™¥…Ñ¥½¹5•ÍÍ…”¡•áÁ•Ñ•¤¤ì(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€ô(€€€€€€€…İ…¥Ğ±•…É%¹±¥¹•-•å‰½…É¡¡…Ñ%°µ•ÍÍ…•%¤ì(€€€€€€€É•ÑÕÉ¸½µÁ±•Ñ•MÑ…ÉĞ¡¡…Ñ%°ÕÍ•É%°Á…å±½…°ÑÉÕ”¤ì(€€€ô(€€€¥˜€ „¡…İ…¥Ğ¥ÍMÕ‰ÍÉ¥‰•¡ÕÍ•É%¤¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÍÕ‰ÍÉ¥ÁÑ¥½¹5•ÍÍ…” ¤°µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹-•å‰½…É ¤¤ì(€€€½¹ÍĞµ…¥¹M•Ñ¥½¹½É…±±‰…¬€ôì¹•İ}½É‘•Èè€‰µ…¥¹}É…Í¡Äˆ°ÁÉ½É…µµ¥¹}Ñ½½±Ìè€‰µ…¥¹}Ñ½½±Ìˆ°‘¥¥Ñ…±}Í•ÉÙ¥•Ìè€‰µ…¥¹}…µ•Ìˆ°Ñ•±•É…µ}…½Õ¹ÑÌè€‰µ…¥¹}Ñ•±•É…´ˆ°½¹Ñ•ÍÑ}µ…¥¸è€‰µ…¥¹}½¹Ñ•ÍĞˆ°‘¥¥Ñ…±}ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìè€‰µ…¥¹}ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ°™…Ù½É¥Ñ•Ìè€‰µ…¥¹}™…Ù½É¥Ñ•Ìˆ°…É‘}Ñ½Á}ÕÀè€‰µ…¥¹}…É‘}Ñ½ÁÕÀˆ°Ñ½Á}ÕÀè€‰µ…¥¹}Ñ½ÁÕÀˆ°™É••}‰…±…¹”è€‰µ…¥¹}É•™•ÉÉ…°ˆ°É•™Õ¹è€‰µ…¥¹}É•™Õ¹ˆ°…½Õ¹Ñ}¡¥ÍÑ½Éäè€‰µ…¥¹}¡¥ÍÑ½Éäˆ°ÁÉ½™¥±”è€‰µ…¥¹}¡¥ÍÑ½Éäˆ°ÑÉ…¹Í™•Èè€‰µ…¥¹}ÑÉ…¹Í™•Èˆ°ÕÉÉ•¹äè€‰µ…¥¹}ÕÉÉ•¹äˆ°Í•ÑÑ¥¹Ìè€‰µ…¥¹}Í•ÑÑ¥¹Ìˆ°ÍÕÁÁ½ÉĞè€‰µ…¥¹}ÍÕÁÁ½ÉĞˆôì(€€€½¹ÍĞÉ•ÅÕ•ÍÑ•‘5…¥¹M•Ñ¥½¸€ôµ…¥¹M•Ñ¥½¹½É…±±‰…­m‘…Ñ…tì(€€€¥˜€¡É•ÅÕ•ÍÑ•‘5…¥¹M•Ñ¥½¸€˜˜€…µ…¥¹5•¹Õ¹…‰±•¡É•ÅÕ•ÍÑ•‘5…¥¹M•Ñ¥½¸¤€˜˜€…¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸ì(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}µ…¥¸ˆ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°½¹Ñ•ÍÑ5…¥¹Q•áĞ ¤°½¹Ñ•ÍÑUÍ•É-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}±•…‘•É‰½…Éˆñğ‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}±•…‘•É‰½…É‘}É•™É•Í ˆ¤ì(€€€€€€€½¹ÍĞ±•…‘•É‰½…É€ô½¹Ñ•ÍÑ1•…‘•É‰½…É‘Y¥•Ü ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°±•…‘•É‰½…É¹Ñ•áĞ°±•…‘•É‰½…É¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}Á…ÉÑ¥¥Á…Ñ”ˆ¤É•ÑÕÉ¸ÍÑ…ÉÑ½¹Ñ•ÍÑA…ÉÑ¥¥Á…Ñ¥½¸¡¡…Ñ%°µ•ÍÍ…•%°ÕÍ•É%¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}Ù•É¥™å}©½¥¸ˆ¤ì(€€€€€€€¥˜€ …ÍÑ½É”¹½¹Ñ•ÍĞ¹…Ñ¥Ù”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°½¹Ñ•ÍÑ5…¥¹Q•áĞ ¤°½¹Ñ•ÍÑUÍ•É-•å‰½…É¡™…±Í”¤¤ì(€€€€€€€½¹ÍĞµ•µ‰•ÉÍ¡¥À€ô…İ…¥Ğ½¹Ñ•ÍÑ5•µ‰•ÉÍ¡¥ÁMÑ…ÑÕÌ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …µ•µ‰•ÉÍ¡¥À¹½¬¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒffƒbbÏb«bßbäƒbŸfb«b·ffƒffƒbŸbÓb«bÇbŸff¸ƒb«bfb¼ƒffƒbfƒbŸfb£f#b¨ƒfbÓbÇfƒff(ƒffbŸb¤ƒbŸffbÏbŸb£fb¤¹q¹q¸‘í•Í…Á•!Ñµ°¡µ•µ‰•ÉÍ¡¥À¹‘•ÍÉ¥ÁÑ¥½¸¥õ€°½¹Ñ•ÍÑ)½¥¹-•å‰½…É ¤¤ì(€€€€€€€¥˜€ …µ•µ‰•ÉÍ¡¥À¹©½¥¹•¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šv0ƒffƒf+bãfbÄƒbŸbÓb«bÇbŸffƒb£bçb¼¸ƒbŸfbÛfƒffffbŸb¤ƒb¯fƒbŸbÛbëbÜƒ
¯b«b·ffGfƒffƒbŸfbŸbÓb«bÇbŸf
ì¸ƒb—bÃbœƒbŸfbÛffb¨ƒffb«f#b0ƒbŸfb«bãbÄƒfff+ff/bœƒf#bbçb¼ƒbŸffb·bŸf#fb¤¸ˆ°½¹Ñ•ÍÑ)½¥¹-•å‰½…É ¤¤ì(€€€€€€€É•ÑÕÉ¸½¹Ñ•ÍÑAÉ½µÁÑ½É9…µ”¡¡…Ñ%°µ•ÍÍ…•%°ÕÍ•É%¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…¹•±}•¹ÑÉäˆ¤ì(€€€€€€€½¹Ñ•ÍÑ¹ÑÉåM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb«bÏb³f+fƒbŸffbÓbŸbÇfb¤¸ˆ°½¹Ñ•ÍÑUÍ•É-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…Á¥}­•äˆ¤É•ÑÕÉ¸Í¡½İM•±™M•ÉÙ¥•I•Í•±±•ÉÁ¥-•ä¡¡…Ñ%°ÕÍ•É%°µ•ÍÍ…•%¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰É•Í•±±•É}…Á¥}Í•±™}É½Ñ…Ñ•}½¹™¥É´ˆ¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R@ƒbŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfb«b¿f#f+bÄƒffb«bŸb´A$ƒb£bfbŸf¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€½¹ÍĞ±¥•¹Ğ€ôÉ•Í•±±•ÉÁ¥±¥•¹Ñ½ÉUÍ•È¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …±¥•¹Ğñğ±¥•¹Ğ¹…Ñ¥Ù”€„ôôÑÉÕ”¤É•ÑÕÉ¸Í¡½İM•±™M•ÉÙ¥•I•Í•±±•ÉÁ¥-•ä¡¡…Ñ%°ÕÍ•É%°µ•ÍÍ…•%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbÏf+f?b£bßfƒbŸfffb«bŸb´ƒbŸfb·bŸff(ƒff#bÄƒb—b×b¿bŸbÄƒbŸfb£b¿f+f¸ƒb·b¿fGb¬ƒb—bçb¿bŸb¿bŸb¨ƒb£f#b«fƒbf ƒb«bßb£f+ffƒb£bŸfffb«bŸb´ƒbŸfb³b¿f+b¼ƒfb£bŸbÓbÇb¤¸ƒffƒb«bÇf+b¼ƒbŸffb«bŸb£bçb§b|ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒb—b×b¿bŸbÄƒffb«bŸb´ƒb³b¿f+b¼ˆ°…±±‰…­}‘…Ñ„è€‰É•Í•±±•É}…Á¥}Í•±™}É½Ñ…Ñ•}‘¼ˆõt°mìÑ•áĞè€‹b—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰É•Í•±±•É}…Á¥}Í•±™}É½Ñ…Ñ•}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰É•Í•±±•É}…Á¥}Í•±™}É½Ñ…Ñ•}…¹•°ˆ¤É•ÑÕÉ¸Í¡½İM•±™M•ÉÙ¥•I•Í•±±•ÉÁ¥-•ä¡¡…Ñ%°ÕÍ•É%°µ•ÍÍ…•%¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰É•Í•±±•É}…Á¥}Í•±™}É½Ñ…Ñ•}‘¼ˆ¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R@ƒbŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfb«b¿f#f+bÄƒffb«bŸb´A$ƒb£bfbŸf¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ½Ñ…Ñ•€ôÉ½Ñ…Ñ•M•±™I•¥ÍÑ•É•‘I•Í•±±•ÉÁ¥-•ä¡ÕÍ•É%¤ì(€€€€€€€€€€€¥˜€ …É½Ñ…Ñ•¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠnPƒffb«bŸb´A$ƒbëf+bÄƒffbçfGf¸ƒb«f#bŸb×fƒfbäƒfbŸffƒbŸfb£f#b¨¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb—b×b¿bŸbÄƒffb«bŸb´ƒb³b¿f+b¼ƒf#b—b£bßbŸfƒbŸffb¿f+f¹q¹q»Â~N4ƒbŸffbÏbŸbÄè€ñ½‘”ùA=MP¡ÑÑÁÌè¼½e=UHµ=5%8½…Á¤½ØÈğ½½‘”ùq»Â~RDƒbŸfffb«bŸb´ƒbŸfb³b¿f+b¼€£f+bãfbÄƒfbÇb¤ƒf#bŸb·b¿b¤ƒffbÜ¤éq¸ñ½‘”ø‘íÉ½Ñ…Ñ•¹­•åôğ½½‘”ùq¹q»Â~JÀƒbŸfbbÏbçbŸbÄƒff(ƒbbÏbçbŸbÄƒbŸfb£f#b¨ƒb·bÏb ƒb—bçb¿bŸb¼ƒb·bÏbŸb£f¸ƒbŸfbßfb£bŸb¨ƒb«b»b×fƒffƒbÇb×f+b¿fƒbŸfb·bŸff(¹€°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰M•±˜µÍ•ÉÙ¥”A$­•äÉ½Ñ…Ñ¥½¸™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰ÍÑ½É…”•ÉÉ½Èˆ¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb«bçbÃbÄƒb«b¿f#f+bÄƒbŸfffb«bŸb´ƒbŸfb‹f¸ƒffƒf+b«fƒb—b£bßbŸfƒbŸfffb«bŸb´ƒbŸffb¿f+fblƒb·bŸf#fƒfbŸb·ff/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰É•Í•±±•É}…Á¥}…‘µ¥¸ˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—b¿bŸbÇb¤ƒffbŸb«f+b´A$ƒfb«bŸb·b¤ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½¹ÍĞ•¹‘Á½¥¹Ğ€ô€‰A=MP€½…Á¤½ØÈˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~2@ƒb—b¿bŸbÇb¤A$ƒbŸfff#bËfGbçf+fq¹q»bŸfffbßb¤è€‘í•¹‘Á½¥¹Ñõq»bŸfbçffbŸb„è€‘íÍÑ½É”¹É•Í•±±•ÉÁ¥±¥•¹ÑÌ¹±•¹Ñ¡õq»bŸfbßfb£bŸb¨ƒbçb£bÄA$è€‘íÍÑ½É”¹½É‘•ÉÌ¹™¥±Ñ•È¡½É‘•È€ôø½É‘•È¹…Á¥±¥•¹Ñ%¤¹±•¹Ñ¡õq¹q»f+bÇb«b£bÜƒffƒffb«bŸb´ƒb£b·bÏbŸb ƒb«f+ff+b³bÇbŸfƒff#b³f#b¼ƒf#f+bÏb«b»b¿fƒbÇb×f+b¿fƒf#bÏb³fƒbßfb£bŸb«fƒbŸfb·bŸff(¸ƒbËfCb¼ƒbŸfbÇb×f+b¼ƒffƒb—b¿bŸbÇb¤ƒbŸffbÏb«b»b¿ff+fblƒf#bŸffbŸfbĞƒf+bÛb£bÜƒfffƒffb«bŸb´¸ƒbŸfffb«bŸb´ƒbŸffbŸffƒf+bãfbÄƒfbÇb¤ƒf#bŸb·b¿b¤ƒbçfb¼ƒb—b×b¿bŸbÇfƒbf ƒb«b¿f#f+bÇf¹€°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰É•Í•±±•É}…Á¥}…‘ˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒfbÃbœƒbŸfb—b³bÇbŸb„ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«b´ƒff#b·b¤ƒbŸffbŸffƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfb£fƒb—b×b¿bŸbÄƒffb«bŸb´ƒbÏbÇf(¸ˆ°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€É•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰±¥•¹Ñ}ÕÍ•É}¥ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒb—b×b¿bŸbÄƒffb«bŸb´A$ƒfff#bËfGbåq¹q»bbÇbÏfQ•±•É…´%ƒffbÏb«b»b¿fƒb£b¿bŒƒbŸfb£f#b¨ƒb£bŸffbçf¸ƒbÏf+bÏb«b»b¿fƒbŸfffb«bŸb´ƒbÇb×f+b¼ƒb·bÏbŸb£fƒbŸfb·bŸff(¸ƒb£bçb¼ƒbŸfb—fbÓbŸb„ƒf+bãfbÄƒbŸfffb«bŸb´ƒfbÇb¤ƒf#bŸb·b¿b¤ƒffbÜ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰É•Í•±±•É}…Á¥}…‘µ¥¸ˆõutô¤ì(€€€ô(€€€½¹ÍĞÉ•Í•±±•ÉA…•5…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÉ•Í•±±•É}…Á¥}Á…•|¡q¬¤¼¤ì(€€€¥˜€¡É•Í•±±•ÉA…•5…Ñ ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—b¿bŸbÇb¤ƒffbŸb«f+b´A$ƒfb«bŸb·b¤ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~2@ƒb—b¿bŸbÇb¤A$ƒbŸfff#bËfGbçf+fq¹q»bŸfffbßb¤èA=MP€½…Á¤½ØÉq»bŸfbçffbŸb„è€‘íÍÑ½É”¹É•Í•±±•ÉÁ¥±¥•¹ÑÌ¹±•¹Ñ¡õq»bŸfbßfb£bŸb¨ƒbçb£bÄA$è€‘íÍÑ½É”¹½É‘•ÉÌ¹™¥±Ñ•È¡½É‘•È€ôø½É‘•È¹…Á¥±¥•¹Ñ%¤¹±•¹Ñ¡õq¹q»fffƒffb«bŸb´ƒbÇb×f+b¼ƒb·bÏbŸb ƒb«f+ff+b³bÇbŸfƒbŸffbÇb«b£bÜƒf#fbŸfbĞƒbÏbçbÄƒfffb×f¹€°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É¡9Õµ‰•È¡É•Í•±±•ÉA…•5…Ñ¡lÅt¤¤¤ì(€€€ô(€€€½¹ÍĞÉ•Í•±±•É±¥•¹Ñ5…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÉ•Í•±±•É}…Á¥}±¥•¹Ñ|¡q¬¤¼¤ì(€€€¥˜€¡É•Í•±±•É±¥•¹Ñ5…Ñ ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb£f+bŸfbŸb¨ƒbŸfff#bËbçf+fƒfb«bŸb·b¤ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½¹ÍĞ±¥•¹Ğ€ôÉ•Í•±±•ÉÁ¥±¥•¹Ñ	å%¡É•Í•±±•É±¥•¹Ñ5…Ñ¡lÅt¤ì(€€€€€€€¥˜€ …±¥•¹Ğ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒbb³b¼ƒbÏb³fƒbŸfff#bËfGbä¸ˆ°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•Í•±±•ÉÁ¥±¥•¹ÑQ•áĞ¡±¥•¹Ğ¤°É•Í•±±•ÉÁ¥±¥•¹Ñ-•å‰½…É¡±¥•¹Ğ¤¤ì(€€€ô(€€€½¹ÍĞÉ•Í•±±•É=É‘•ÉÍ5…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÉ•Í•±±•É}…Á¥}½É‘•ÉÍ|¡q¬¤¼¤ì(€€€¥˜€¡É•Í•±±•É=É‘•ÉÍ5…Ñ ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒbÏb³fƒbßfb£bŸb¨ƒbŸfff#bËbçf+fƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½¹ÍĞ±¥•¹Ğ€ôÉ•Í•±±•ÉÁ¥±¥•¹Ñ	å%¡É•Í•±±•É=É‘•ÉÍ5…Ñ¡lÅt¤ì(€€€€€€€¥˜€ …±¥•¹Ğ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒbb³b¼ƒbÏb³fƒbŸfff#bËfGbä¸ˆ°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞ½É‘•ÉÌ€ôÍÑ½É”¹½É‘•ÉÌ¹™¥±Ñ•È¡½É‘•È€ôø9Õµ‰•È¡½É‘•È¹…Á¥±¥•¹Ñ%¤€ôôô9Õµ‰•È¡±¥•¹Ğ¹¥¤¤¹Í±¥” ´ÈÀ¤¹É•Ù•ÉÍ” ¤ì(€€€€€€€½¹ÍĞÉ½İÌ€ô½É‘•ÉÌ¹µ…À¡½É‘•È€ôømìÑ•áĞè€Œ‘í½É‘•È¹¥‘ôƒ
Ü€‘íMÑÉ¥¹œ¡½É‘•È¹ÍÑ…ÑÕÌ¤¹Í±¥” À°€ÈĞ¥ôƒ
Ü€‘íMÑÉ¥¹œ¡ÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô½É‘•È¹Í•ÉÙ¥•%¤ü¹¹…µ”€üü€‹b»b¿fb¤ˆ¤¹Í±¥” À°€ÈĞ¥õ€°…±±‰…­}‘…Ñ„è…‘µ¥¹}½É‘•É|‘í½É‘•È¹¥‘õ€õt¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N,ƒbßfb£bŸb¨ƒff#bËfGbäA$€Œ‘í±¥•¹Ğ¹¥‘õq¹q»bçb¿b¼ƒbŸfbßfb£bŸb¨è€‘íÍÑ½É”¹½É‘•ÉÌ¹™¥±Ñ•È¡½É‘•È€ôø9Õµ‰•È¡½É‘•È¹…Á¥±¥•¹Ñ%¤€ôôô9Õµ‰•È¡±¥•¹Ğ¹¥¤¤¹±•¹Ñ¡õq»b«bãfbÄƒbb·b¿b¬€ÈÀƒbçfff+b¤¸ƒbŸbÛbëbÜƒbçff$ƒbßfb ƒfbçbÇbØƒb«fbŸb×f+ff¹€°ì¥¹±¥¹•}­•å‰½…Éèl¸¸¹É½İÌ°mìÑ•áĞè€‹Â~Rdƒb«fbŸb×f+fƒbŸfff#bËfGbäˆ°…±±‰…­}‘…Ñ„èÉ•Í•±±•É}…Á¥}±¥•¹Ñ|‘í±¥•¹Ğ¹¥‘õ€õutô¤ì(€€€ô(€€€½¹ÍĞÉ•Í•±±•É5…É­ÕÁ5…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÉ•Í•±±•É}…Á¥}µ…É­ÕÁ|¡q¬¤¼¤ì(€€€¥˜€¡É•Í•±±•É5…É­ÕÁ5…Ñ ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb«bçb¿f+fƒbbÏbçbŸbÄƒbŸfff#bËbçf+fƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½¹ÍĞ±¥•¹Ğ€ôÉ•Í•±±•ÉÁ¥±¥•¹Ñ	å%¡É•Í•±±•É5…É­ÕÁ5…Ñ¡lÅt¤ì(€€€€€€€¥˜€ …±¥•¹Ğ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒbb³b¼ƒbÏb³fƒbŸfff#bËfGbä¸ˆ°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€É•Í•±±•ÉÁ¥‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰µ…É­ÕÀˆ°±¥•¹Ñ%è9Õµ‰•È¡±¥•¹Ğ¹¥¤ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N ƒbbÇbÏfƒfbÏb£b¤ƒbŸffbŸfbĞƒffff#bËfGbä€Œ‘í±¥•¹Ğ¹¥‘ôƒff€Àƒb—ff$€ÔÀÀ¹q¹q¸À”€ôƒbbÏbçbŸbÄƒbŸfb£f#b¨ƒbŸfb·bŸff+b¤¸ƒb«f?bÛbŸfƒbŸffbÏb£b¤ƒb—ff$ƒbÏbçbÄƒbŸfb»b¿fb§b0ƒf#f+f?ffbäƒb«fff+bÀƒbŸfbßfb ƒb—fƒffƒb«bëbßf@ƒb«fffb¤ƒbŸffbËf#fGb¼¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„èÉ•Í•±±•É}…Á¥}±¥•¹Ñ|‘í±¥•¹Ğ¹¥‘õ€õutô¤ì(€€€ô(€€€½¹ÍĞÉ•Í•±±•ÉQ½±•5…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÉ•Í•±±•É}…Á¥}Ñ½±•|¡q¬¤¼¤ì(€€€¥˜€¡É•Í•±±•ÉQ½±•5…Ñ ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—b¿bŸbÇb¤ƒffbŸb«f+b´A$ƒfb«bŸb·b¤ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½¹ÍĞ±¥•¹Ğ€ôÉ•Í•±±•ÉÁ¥±¥•¹Ñ	å%¡É•Í•±±•ÉQ½±•5…Ñ¡lÅt¤ì(€€€€€€€¥˜€ …±¥•¹Ğ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒbb³b¼ƒbÏb³fƒbŸfff#bËfGbä¸ˆ°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€±¥•¹Ğ¹…Ñ¥Ù”€ô€…±¥•¹Ğ¹…Ñ¥Ù”ì(€€€€€€€±¥•¹Ğ¹ÕÁ‘…Ñ•‘Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠr€‘í±¥•¹Ğ¹…Ñ¥Ù”€ü€‹b«fƒb«fbçf+fˆ€è€‹b«fƒb—f+fbŸf‰ôƒffb«bŸb´ƒbŸfff#bËfGbä€Œ‘í±¥•¹Ğ¹¥‘ô¹€°É•Í•±±•ÉÁ¥±¥•¹Ñ-•å‰½…É¡±¥•¹Ğ¤¤ì(€€€ô(€€€½¹ÍĞÉ•Í•±±•ÉI½Ñ…Ñ•5…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÉ•Í•±±•É}…Á¥}É½Ñ…Ñ•|¡q¬¤¼¤ì(€€€¥˜€¡É•Í•±±•ÉI½Ñ…Ñ•5…Ñ ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb«b¿f#f+bÄƒffbŸb«f+b´A$ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfbœƒf+fffƒbçbÇbØƒffb«bŸb´ƒb³b¿f+b¼ƒff(ƒfb³ff#bçb¤¸ƒbŸfb«b´ƒff#b·b¤ƒbŸffbŸffƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½¹ÍĞ±¥•¹Ğ€ôÉ•Í•±±•ÉÁ¥±¥•¹Ñ	å%¡É•Í•±±•ÉI½Ñ…Ñ•5…Ñ¡lÅt¤ì(€€€€€€€¥˜€ …±¥•¹Ğ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒbb³b¼ƒbÏb³fƒbŸfff#bËfGbä¸ˆ°É•Í•±±•ÉÁ¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞÉ•‘•¹Ñ¥…°€ôÉ•…Ñ•I•Í•±±•ÉÁ¥É•‘•¹Ñ¥…° ¤ì(€€€€€€€±¥•¹Ğ¹­•å!…Í €ôÉ•‘•¹Ñ¥…°¹­•å!…Í ì(€€€€€€€±¥•¹Ğ¹­•åAÉ•™¥à€ôÉ•‘•¹Ñ¥…°¹­•åAÉ•™¥àì(€€€€€€€±¥•¹Ğ¹ÕÁ‘…Ñ•‘Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb«b¿f#f+bÄƒffb«bŸb´ƒbŸfff#bËfGbä€Œ‘í±¥•¹Ğ¹¥‘ô¸ƒbb×b£b´ƒbŸfffb«bŸb´ƒbŸffb¿f+fƒbëf+bÄƒb×bŸfb´¹€°É•Í•±±•ÉÁ¥±¥•¹Ñ-•å‰½…É¡±¥•¹Ğ¤¤ì(€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒÂ~RDƒbŸfffb«bŸb´ƒbŸfb³b¿f+b¼ƒffff#bËfGbä€Œ‘í±¥•¹Ğ¹¥‘ô€£f+bãfbÄƒfbÇb¤ƒf#bŸb·b¿b¤¤éq¸ñ½‘”ø‘íÉ•‘•¹Ñ¥…°¹­•åôğ½½‘”ùq¹q»bbÇbÏffƒffbçff+fƒbçb£bÄƒffbŸb¤ƒb‹ffb¤¸ƒfbœƒb«bÛbçfƒff(ƒbÇbŸb£bÜUI0ƒbf ƒbÏb³fƒbçbŸf¹€¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}µ…¹…”ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ…‘µ¥¹Ì€ôÍÑ½É”¹…‘µ¥¹%‘Ì¹±•¹Ñ €üÍÑ½É”¹…‘µ¥¹%‘Ì¹µ…À¡¥€ôøƒÂ~n‡¾â<€‘í¥‘õ€¤¹©½¥¸ ‰q¸ˆ¤€è€‹fbœƒf+f#b³b¼ƒfbÓbÇff#fƒb—bÛbŸff+f#fƒb·bŸff+f/bœ¸ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~FDƒb—b¿bŸbÇb¤ƒbŸffbÓbÇff+fq¹q»bŸffbŸffƒbŸfbbÏbŸbÏf(è€‘í=]9I}%õq¹q»bŸffbÓbÇff#fƒbŸfb—bÛbŸff+f#féq¸‘í…‘µ¥¹Íõq¹q»bŸbÛbëbÜƒbçff$ƒbŸbÏfƒbŸffbÓbÇfƒfb·bÃffb0ƒbf ƒbŸb»b«bÄƒb—bÛbŸfb¤ƒfbÓbÇfƒb³b¿f+b¼¹€°…‘µ¥¹5…¹…•µ•¹Ñ-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}…‘‘}ÍÑ…ÉĞˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì(€€€€€€€…‘µ¥¹5…¹…•µ•¹ÑM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…‘ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒb—bÛbŸfb¤ƒfbÓbÇfƒb³b¿f+b½q¹q»bbÇbÏfQ•±•É…´%ƒffb·bÏbŸb ƒbŸfb¯bŸff(ƒffbÜ¹q¹q»f+fffƒfbçbÇfb¤ƒbŸff %ƒffƒbŸfb£f#b¨ÕÍ•É¥¹™½‰½Ğ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb—b¿bŸbÇb¤ƒbŸffbÓbÇff+fˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}µ…¹…”ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}É•µ½Ù•|ˆ¤€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ…‘µ¥¹%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰…‘µ¥¹}É•µ½Ù•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞ‰•™½É”€ôÍÑ½É”¹…‘µ¥¹%‘Ì¹±•¹Ñ ì(€€€€€€€ÍÑ½É”¹…‘µ¥¹%‘Ì€ôÍÑ½É”¹…‘µ¥¹%‘Ì¹™¥±Ñ•È¡¥€ôø¥€„ôô…‘µ¥¹%¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°‰•™½É”€ôôôÍÑ½É”¹…‘µ¥¹%‘Ì¹±•¹Ñ €ü€‹Šjƒ¾â<ƒbŸffbÓbÇfƒbëf+bÄƒff#b³f#b¼¸ˆ€èƒŠrƒb«fƒb·bÃfƒb×fbŸb·f+bŸb¨ƒbŸffbÓbÇf€‘í…‘µ¥¹%‘ô¹€°…‘µ¥¹5…¹…•µ•¹Ñ-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÌˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹MÑ…ÑÍQ•áĞ ¤°…‘µ¥¹MÑ…ÑÍ-•å‰½…É¡ÕÍ•É%¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}É•Í•Ğˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<€ñˆûb«bff+b¼ƒb—bçbŸb¿b¤ƒb«bçf+f+fƒbŸfb—b·b×bŸb›f+bŸb«b|ğ½ˆùq¹q»bÏf+f?b·bÃfƒbÏb³fƒbŸfbßfb£bŸb¨ƒffƒfbŸbçb¿b¤ƒbŸfb«bÓbëf+fƒf#b«f?b×ffGbÄƒbbÇfbŸfƒbŸfb—b·b×bŸb›f+bŸb¨ƒf#bŸfb«fbŸbÇf+bÄ¹q¹q»ŠrƒbbÇb×b¿b¤ƒbŸffbÏb«b»b¿ff+fƒf#bÏb³fƒb·bÇfbŸb¨ƒbŸfbÇb×f+b¼ƒffƒb«b«bëf+bÄ¹q»Šjƒ¾â<ƒfbœƒf+fffƒbŸbÏb«bçbŸb¿b¤ƒbŸfbßfb£bŸb¨ƒffƒb¿bŸb»fƒbŸfb£f#b¨ƒb£bçb¼ƒbŸfb«bff+b¿blƒf#fb¼ƒb«b£ff$ƒfbÏb»b¤ƒbŸfbŸbÏb«bÇb¿bŸb¼ƒbŸfb‹ff+b¤ƒf#ffƒb¿f#bÇb¤ƒbŸffbÏb¸ƒbŸfbŸb·b«f+bŸbßf(¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒb«bff+b¼ƒb·bÃfƒbŸfbßfb£bŸb¨ƒf#bŸfb«b×ff+bÄˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}ÍÑ…ÑÍ}É•Í•Ñ}½¹™¥É´ˆõt°mìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}ÍÑ…ÑÍ}É•Í•Ñ}…¹•°ˆõutô¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}É•Í•Ñ}…¹•°ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹MÑ…ÑÍQ•áĞ ¤°…‘µ¥¹MÑ…ÑÍ-•å‰½…É¡ÕÍ•É%¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}É•Í•Ñ}½¹™¥É´ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì(€€€€€€€É•Í•Ñ=É‘•ÉMÑ…Ñ¥ÍÑ¥Ì¡ÍÑ½É”°¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒbÏb³fƒbŸfbßfb£bŸb¨ƒbŸffbÓbÜƒf#b—bçbŸb¿b¤ƒb«bçf+f+fƒbŸfb—b·b×bŸb›f+bŸb¨¹q¹q»bbÇb×b¿b¤ƒbŸffbÏb«b»b¿ff+fƒf#bÏb³fƒb·bÇfbŸb¨ƒbŸfbÇb×f+b¼ƒfb·ff#bãbŸfƒffbœƒffbœ¹q¹q¸‘í…‘µ¥¹MÑ…ÑÍQ•áĞ ¥õ€°…‘µ¥¹MÑ…ÑÍ-•å‰½…É¡ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}±¥Ù”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹¥¹…¹•…Í¡‰½…É‘Q•áĞ ¤°…‘µ¥¹¥¹…¹•…Í¡‰½…É‘-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½Ù¥‘•É}¡•…±Ñ¡}¡•¬ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ìƒb³bŸbÇf4ƒfb·bÔƒbŸb«b×bŸfƒbŸffbËf#fGb¿f+fƒf#fbÇbŸb‡b¤ƒbŸfbbÇb×b¿b¤¸¸¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€…İ…¥Ğ¡•­±±AÉ½Ù¥‘•É!•…±Ñ  ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹¥¹…¹•…Í¡‰½…É‘Q•áĞ ¤°…‘µ¥¹¥¹…¹•…Í¡‰½…É‘-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}µ½¹Ñ¡±å}É•Á½ÉĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÉ•Á½ÉÑ…Ñ”€ô¹•Ü…Ñ” ¤ì(€€€€€€€½¹ÍĞµ½¹Ñ¡-•ä€ôµ½¹Ñ¡-•å½É…Ñ”¡É•Á½ÉÑ…Ñ”¤ì(€€€€€€€½¹ÍĞµ½¹Ñ¡1…‰•°€ô¹•Ü%¹Ñ°¹…Ñ•Q¥µ•½Éµ…Ğ ‰…ÈµMˆ°ìÑ¥µ•i½¹”è€‰Í¥„½I¥å…‘ ˆ°å•…Èè€‰¹Õµ•É¥Œˆ°µ½¹Ñ è€‰±½¹œˆô¤¹™½Éµ…Ğ¡É•Á½ÉÑ…Ñ”¤ì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠ>Ìƒb³bŸbÇf4ƒb«b³ff+bÈƒbŸfb«fbÇf+bÄƒbŸfbÓfbÇf(AƒfbÓfbÄ€‘íµ½¹Ñ¡1…‰•±ô¸¸¹€°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ•Á½ÉĞ€ô‰Õ¥±‘5½¹Ñ¡±åI•Á½ÉÑ…Ñ„¡ì½É‘•ÉÌè…‘µ¥¹MÑ…ÑÍ=É‘•ÉÌ ¤°Í•ÉÙ¥•ÌèÍÑ½É”¹Í•ÉÙ¥•Ì°ÁÉ½Ù¥‘•ÉÌèÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ°µ½¹Ñ¡-•ä°•ÑAÉ½Ù¥‘•É½ÍĞè…‘µ¥¹MÑ…ÑÍAÉ½Ù¥‘•É½ÍĞ°Ñ¥µ•i½¹”è€‰Í¥„½I¥å…‘ ˆô¤ì(€€€€€€€€€€€½¹ÍĞÕÉÉ•¹ä€ô¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”èÍÑ½É”¹…‘µ¥¹MÑ…ÑÍÕÉÉ•¹ä€üü€‰eI}M=UQ ˆô¤ì(€€€€€€€€€€€½¹ÍĞÁ‘˜€ô…İ…¥Ğ•¹•É…Ñ•5½¹Ñ¡±åI•Á½ÉÑA‘˜¡É•Á½ÉĞ°ìÕÉÉ•¹äèÕÉÉ•¹ä¹Íåµ‰½°°½¹Ù•ÉÑµ½Õ¹ĞèÙ…±Õ”€ôø‘¥ÍÁ±…åµ½Õ¹Ğ¡Ù…±Õ”°ìÕÉÉ•¹äô¤ô¤ì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÍ•¹‘A‘™½Õµ•¹Ğ¡¡…Ñ%°µ½¹Ñ¡±äµÉ•Á½ÉĞ´‘íµ½¹Ñ¡-•åô¹Á‘™€°Á‘˜°ƒbŸfb«fbÇf+bÄƒbŸfbÓfbÇf(ƒffb£f#b¨ƒŠP€‘íµ½¹Ñ¡1…‰•±õ€¤ì(€€€€€€€€€€€¥˜€ …É•ÍÕ±Ğ¹½¬¤Ñ¡É½Ü¹•ÜÉÉ½È¡É•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‹b«bçbÃfGbÄƒb—bÇbÏbŸfƒfffAˆ¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb—fbÓbŸb„ƒf#b—bÇbÏbŸfƒbŸfb«fbÇf+bÄƒbŸfbÓfbÇf(AƒfbÓfbÄ€‘íµ½¹Ñ¡1…‰•±ô¹q¹q»f+bÓffƒffb»b×f/bœƒbçbŸff/bœƒf#b×fb·b¤ƒb«fb×f+ff+b¤ƒfffƒfbËf#fGb¿b0ƒfbäƒbŸfbßfb£bŸb¨ƒf#bŸffb£f+bçbŸb¨ƒf#b«fffb¤ƒbŸffbËf#fGb¼ƒf#bŸfbÇb£b´ƒbŸfb«fb¿f+bÇf(¹€°…‘µ¥¹MÑ…ÑÍ-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰5½¹Ñ¡±äAÉ•Á½ÉĞ•¹•É…Ñ¥½¸½È‘•±¥Ù•Éä™…¥±•èˆ°•ÉÉ½È¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0ƒb«bçbÃfGbÄƒb—fbÓbŸb„ƒbŸfb«fbÇf+bÄƒbŸfbÓfbÇf(ƒbf ƒb—bÇbÏbŸff¹q¹q¸‘í•Í…Á•!Ñµ°¡•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#fˆ¥õ€°…‘µ¥¹MÑ…ÑÍ-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}É•¡…É•}É•Á½ÉĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÉ•Á½ÉĞ€ô…‘µ¥¹I•¡…É•I•Á½ÉĞ¡µ½¹Ñ¡-•å½É…Ñ”¡¹•Ü…Ñ” ¤°€‰Í¥„½I¥å…‘ ˆ¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹I•¡…É•I•Á½ÉÑQ•áĞ¡É•Á½ÉĞ°€À¤°…‘µ¥¹I•¡…É•I•Á½ÉÑ-•å‰½…É¡É•Á½ÉĞ°€‰µ½¹Ñ ˆ°€À¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}É•¡…É•}…±°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÉ•Á½ÉĞ€ô…‘µ¥¹I•¡…É•I•Á½ÉĞ ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹I•¡…É•I•Á½ÉÑQ•áĞ¡É•Á½ÉĞ°€À¤°…‘µ¥¹I•¡…É•I•Á½ÉÑ-•å‰½…É¡É•Á½ÉĞ°€‰…±°ˆ°€À¤¤ì(€€€ô(€€€½¹ÍĞÉ•¡…É•A…•5…Ñ €ôÑåÁ•½˜‘…Ñ„€ôôô€‰ÍÑÉ¥¹œˆ€ü€½y…‘µ¥¹}ÍÑ…ÑÍ}É•¡…É•}Á…•|¡µ½¹Ñ¡ñ…±°¥|¡q¬¤¼¹•á•Œ¡‘…Ñ„¤€è¹Õ±°ì(€€€¥˜€¡É•¡…É•A…•5…Ñ €˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ½Á”€ôÉ•¡…É•A…•5…Ñ¡lÅtì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡É•¡…É•A…•5…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞµ½¹Ñ¡-•ä€ôÍ½Á”€ôôô€‰µ½¹Ñ ˆ€üµ½¹Ñ¡-•å½É…Ñ”¡¹•Ü…Ñ” ¤°€‰Í¥„½I¥å…‘ ˆ¤€è¹Õ±°ì(€€€€€€€½¹ÍĞÉ•Á½ÉĞ€ô…‘µ¥¹I•¡…É•I•Á½ÉĞ¡µ½¹Ñ¡-•ä¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹I•¡…É•I•Á½ÉÑQ•áĞ¡É•Á½ÉĞ°Á…”¤°…‘µ¥¹I•¡…É•I•Á½ÉÑ-•å‰½…É¡É•Á½ÉĞ°Í½Á”°Á…”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}Í•Ñ¥½¹Ìˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~Nƒb—b·b×bŸb›f+bŸb¨ƒbŸfbfbÏbŸfq¹q»bŸb»b«bÄƒbŸffbÏfƒfbçbÇbØƒbŸfffb«ffb¤ƒf#bŸfffbëbŸb¤ƒf#bŸfb«fffb¤ƒf#bŸfbÇb£b´ƒbŸfb«fb¿f+bÇf(èˆ°…‘µ¥¹MÑ…ÑÍM•Ñ¥½¹Í-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}ÍÑ…ÑÍ}Í•Ñ¥½¹|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€±•ĞÁ±…Ñ™½É´ì(€€€€€€€ÑÉäìÁ±…Ñ™½É´€ô‘•½‘•UI%½µÁ½¹•¹Ğ¡‘…Ñ„¹Í±¥” ‰…‘µ¥¹}ÍÑ…ÑÍ}Í•Ñ¥½¹|ˆ¹±•¹Ñ ¤¤ìô…Ñ ìÉ•ÑÕÉ¸ìô(€€€€€€€½¹ÍĞÙ…±¥‘A±…Ñ™½ÉµÌ€ô¹•ÜM•Ğ¡l¸¸¹ÍÑ½É”¹Í•ÉÙ¥•Ì¹µ…À¡Í•ÉÙ¥”€ôøMÑÉ¥¹œ¡Í•ÉÙ¥”¹Á±…Ñ™½É´€üü€‰½Ñ¡•Èˆ¤¤°€¸¸¹ÍÑ½É”¹½É‘•ÉÌ¹µ…À¡½É‘•È€ôøMÑÉ¥¹œ¡½É‘•È¹Á±…Ñ™½É´€üüÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡Í•ÉÙ¥”€ôøMÑÉ¥¹œ¡Í•ÉÙ¥”¹¥¤€ôôôMÑÉ¥¹œ¡½É‘•È¹Í•ÉÙ¥•%¤¤ü¹Á±…Ñ™½É´€üü€‰½Ñ¡•Èˆ¤¥t¤ì(€€€€€€€¥˜€ …Ù…±¥‘A±…Ñ™½ÉµÌ¹¡…Ì¡Á±…Ñ™½É´¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbÏfƒbëf+bÄƒff#b³f#b¼¸ˆ°…‘µ¥¹MÑ…ÑÍM•Ñ¥½¹Í-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞÍÑ…ÑÌ€ô…‘µ¥¹MÑ…ÑÍ…Ñ„ ¤¹Í•Ñ¥½¹Ì¹•Ğ¡Á±…Ñ™½É´¤€üüÍÕµµ…É¥é•=É‘•ÉÌ¡mt°mt°…‘µ¥¹MÑ…ÑÍAÉ½Ù¥‘•É½ÍĞ¤¹Ñ½Ñ…°ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•ÉÌ€ôÍÑ…ÑÌ¹ÁÉ½Ù¥‘•É½Õ¹Ğì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‘í…‘µ¥¹MÑ…ÑÍ•Ñ…¥±Q•áĞ¡ƒb—b·b×bŸb›f+bŸb¨ƒbŸffbÏfè€‘íÍ•ÉÙ¥•A±…Ñ™½Éµ1…‰•°¡Á±…Ñ™½É´¥õ€°ÍÑ…ÑÌ¥õq»Â~¤ƒbçb¿b¼ƒbŸffbËf#fGb¿f+fƒffbÃbœƒbŸffbÏfè€‘íÁÉ½Ù¥‘•ÉÍõ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbŸfbfbÏbŸfˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}ÍÑ…ÑÍ}Í•Ñ¥½¹Ìˆõt°mìÑ•áĞè€‹Â~RdƒbŸfb—b·b×bŸb›f+bŸb¨ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}ÍÑ…ÑÌˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}ÁÉ½Ù¥‘•ÉÌˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~¤ƒb«fbŸb×f+fƒbŸffbËf#fGb¿f+fq¹q»bçb¿b¼ƒbŸffbËf#fGb¿f+fè€‘íÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹±•¹Ñ¡õq»bŸb»b«bÄƒfbËf#fGb¿f/bœƒfbçbÇbØƒbßfb£bŸb«fƒbŸfffb«ffb¤ƒf#bŸfffbëbŸb¤ƒf#b«fffb«fƒf#bÇb£b·fƒbŸfb«fb¿f+bÇf(é€°…‘µ¥¹MÑ…ÑÍAÉ½Ù¥‘•ÉÍ-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}ÍÑ…ÑÍ}ÁÉ½Ù¥‘•ÉÍ}Á…•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡‘…Ñ„¹Í±¥” ‰…‘µ¥¹}ÍÑ…ÑÍ}ÁÉ½Ù¥‘•ÉÍ}Á…•|ˆ¹±•¹Ñ ¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~¤ƒb«fbŸb×f+fƒbŸffbËf#fGb¿f+fq¹q»bçb¿b¼ƒbŸffbËf#fGb¿f+fè€‘íÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹±•¹Ñ¡õq»bŸfb×fb·b¤è€‘íÁ…”€¬€Åõq»bŸb»b«bÄƒfbËf#fGb¿f/bœé€°…‘µ¥¹MÑ…ÑÍAÉ½Ù¥‘•ÉÍ-•å‰½…É¡Á…”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}ÍÑ…ÑÍ}ÁÉ½Ù¥‘•É|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô‘…Ñ„¹Í±¥” ‰…‘µ¥¹}ÍÑ…ÑÍ}ÁÉ½Ù¥‘•É|ˆ¹±•¹Ñ ¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôøMÑÉ¥¹œ¡¥Ñ•´¹¥¤€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°…‘µ¥¹MÑ…ÑÍAÉ½Ù¥‘•ÉÍ-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞÍÑ…ÑÌ€ô…‘µ¥¹MÑ…ÑÍ…Ñ„ ¤¹ÁÉ½Ù¥‘•ÉÌ¹•Ğ¡ÁÉ½Ù¥‘•É%¤€üüÍÕµµ…É¥é•=É‘•ÉÌ¡mt°mt°…‘µ¥¹MÑ…ÑÍAÉ½Ù¥‘•É½ÍĞ¤¹Ñ½Ñ…°ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•Ì€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøMÑÉ¥¹œ¡Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€½¹ÍĞ…Ñ¥Ù•M•ÉÙ¥•Ì€ôÍ•ÉÙ¥•Ì¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹…Ñ¥Ù”€„ôô™…±Í”¤¹±•¹Ñ ì(€€€€€€€½¹ÍĞÑ¥Ñ±”€ôƒb«fbŸb×f+fƒbŸffbËf#fGb¼è€‘íÁÉ½Ù¥‘•È¹¹…µ”€üü€Œ‘íÁÉ½Ù¥‘•É%‘õõ€ì(€€€€€€€½¹ÍĞ‰½‘ä€ô€‘í…‘µ¥¹MÑ…ÑÍ•Ñ…¥±Q•áĞ¡Ñ¥Ñ±”°ÍÑ…ÑÌ¥õq¹q»Â~nƒ¾â<ƒbŸfb»b¿fbŸb¨ƒbŸffbÏb³fb¤è€‘íÍ•ÉÙ¥•Ì¹±•¹Ñ¡õq»ŠrƒbŸfb»b¿fbŸb¨ƒbŸfffbçfGfb¤è€‘í…Ñ¥Ù•M•ÉÙ¥•Íõq»Â~JÄƒbçffb¤ƒbŸffbËf#fGb¼è€‘í•Í…Á•!Ñµ°¡MÑÉ¥¹œ¡ÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€‹bëf+bÄƒfb·b¿b¿b¤ˆ¤¥õ€ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°‰½‘ä°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒfbŸb›fb¤ƒbŸffbËf#fGb¿f+fˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}ÍÑ…ÑÍ}ÁÉ½Ù¥‘•ÉÌˆõt°mìÑ•áĞè€‹Â~RdƒbŸfb—b·b×bŸb›f+bŸb¨ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}ÍÑ…ÑÌˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÍÑ…ÑÍ}ÕÉÉ•¹äˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~JÄƒbŸb»b«bÄƒbŸfbçffb¤ƒbŸfb«f(ƒb«bÇf+b¼ƒbçbÇbØƒb—b·b×bŸb›f+bŸb¨ƒff#b·b¤ƒbŸfb«b·ffƒb£fbœèˆ°…‘µ¥¹MÑ…ÑÍÕÉÉ•¹å-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}ÍÑ…ÑÍ}ÕÉÉ•¹å|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ½‘”€ô‘…Ñ„¹É•Á±…” ‰…‘µ¥¹}ÍÑ…ÑÍ}ÕÉÉ•¹å|ˆ°€ˆˆ¤ì(€€€€€€€¥˜€ …l‰eI}M=UQ ˆ°€‰eI}9=IQ ˆ°€‰MHˆ°€‰UM‰t¹¥¹±Õ‘•Ì¡½‘”¤¤É•ÑÕÉ¸ì(€€€€€€€ÍÑ½É”¹…‘µ¥¹MÑ…ÑÍÕÉÉ•¹ä€ô½‘”ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹MÑ…ÑÍQ•áĞ ¤°…‘µ¥¹MÑ…ÑÍ-•å‰½…É¡ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}ÕÍ•ÉÌˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~F”ƒb—b¿bŸbÇb¤ƒbŸffbÏb«b»b¿ff+fq¹q»bŸb»b«bÄƒbŸfbçfff+b¤ƒbŸffbßff#b£b¤èˆ°…‘µ¥¹UÍ•ÉÍ-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}½É‘•ÉÌˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N,ƒb—b¿bŸbÇb¤ƒbŸfbßfb£bŸb©q¹q»b—b³fbŸff(ƒbŸfbßfb£bŸb¨è€‘íÍÑ½É”¹½É‘•ÉÌ¹±•¹Ñ¡õ€°…‘µ¥¹=É‘•ÉÍ-•å‰½…É¤ì(€€€¥˜€¡l‰…‘µ¥¹}ÕÍ•É}Í•…É ˆ°€‰…‘µ¥¹}‰…±…¹•}Í•…É ‰t¹¥¹±Õ‘•Ì¡‘…Ñ„¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­¥¹è€‰ÕÍ•Èˆ°ÍÑ•Àè€‰ÅÕ•Éäˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R8ƒbbÇbÏf%ƒbŸffbÏb«b»b¿fƒbf ƒff#b¼ƒbŸfb·bÏbŸb ƒfb¯f	=P´ÀÁ	ÄÈ¸ˆ°…‘µ¥¹UÍ•ÉÍ-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}‰…±…¹•}±½œˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ±½Ì€ôÍÑ½É”¹‰…±…¹•1½Ì¹Í±¥” ´ÌÀ¤¹É•Ù•ÉÍ” ¤ì(€€€€€€€½¹ÍĞÑ•áĞ€ô±½Ì¹±•¹Ñ €üƒÂ~øƒbÏb³fƒbçfff+bŸb¨ƒbŸfbÇb×f+b½q¹q¸‘í±½Ì¹µ…À¡±½œ€ôø€‘í±½œ¹‘¥É•Ñ¥½¸€ôôô€‰É•‘¥Ğˆ€ü€‹ŠzTˆ€è€‹ŠzX‰ô€Œ‘í±½œ¹¥‘ô€‘í…½Õ¹Ñ½‘”¡±½œ¹ÕÍ•É%¥ôğ€‘í™½Éµ…Ñ9Õµ‰•È¡±½œ¹…µ½Õ¹Ğ°€Ğ¥ôğ€‘í±½œ¹É•…Í½¹õq»Â~F¸€‘í±½œ¹…‘µ¥¹%‘ôğ€‘í±½œ¹É•…Ñ•‘Ñõ€¤¹©½¥¸ ‰q¹q¸ˆ¥õ€€è€‹Â~øƒfbœƒb«f#b³b¼ƒbçfff+bŸb¨ƒbÇb×f+b¼ƒfbÏb³fb¤¸ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ñ•áĞ°…‘µ¥¹UÍ•ÉÍ-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}½É‘•É}Í•…É ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­¥¹è€‰½É‘•Èˆ°ÍÑ•Àè€‰ÅÕ•Éäˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R8ƒbbÇbÏfƒbÇffƒbŸfbßfb ¸ˆ°…‘µ¥¹=É‘•ÉÍ-•å‰½…É¤ì(€€€ô(€€€¥˜€¡l‰…‘µ¥¹}½É‘•ÉÍ}Á•¹‘¥¹œˆ°€‰…‘µ¥¹}½É‘•ÉÍ}½µÁ±•Ñ•ˆ°€‰…‘µ¥¹}½É‘•ÉÍ}™…¥±•‰t¹¥¹±Õ‘•Ì¡‘…Ñ„¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÉ½İÌ€ôÍÑ½É”¹½É‘•ÉÌ¹™¥±Ñ•È¡½É‘•È€ôø‘…Ñ„¹•¹‘Í]¥Ñ  ‰Á•¹‘¥¹œˆ¤€ül‰Á•¹‘¥¹œˆ°€‰ÁÉ½•ÍÍ¥¹œˆ°€‰¥¹}ÁÉ½É•ÍÌ‰t¹¥¹±Õ‘•Ì¡MÑÉ¥¹œ¡½É‘•È¹ÍÑ…ÑÕÌ¤¹Ñ½1½İ•É…Í” ¤¤€è‘…Ñ„¹•¹‘Í]¥Ñ  ‰½µÁ±•Ñ•ˆ¤€ü¥Í½µÁ±•Ñ•‘=É‘•È¡½É‘•È¤€è¥Í…¥±•‘=É‘•È¡½É‘•È¤ñğ¥Í…¹•±±•‘=É‘•È¡½É‘•È¤¤¹Í±¥” ´ÌÀ¤¹É•Ù•ÉÍ” ¤ì(€€€€€€€½¹ÍĞÑ•áĞ€ôÉ½İÌ¹±•¹Ñ €üƒÂ~N,ƒbŸfbßfb£bŸb©q¹q¸‘íÉ½İÌ¹µ…À¡½É‘•È€ôø€Œ‘í½É‘•È¹¥‘ôğ€‘í…½Õ¹Ñ½‘”¡½É‘•È¹ÕÍ•É%¥ôğ€‘í½É‘•È¹ÍÑ…ÑÕÍôğ€‘í™½Éµ…Ñ9Õµ‰•È¡½É‘•È¹½ÍĞ°€Ğ¥õ€¤¹©½¥¸ ‰q¸ˆ¥õ€€è€‹fbœƒb«f#b³b¼ƒbßfb£bŸb¨ƒff(ƒfbÃfƒbŸfb·bŸfb¤¸ˆì(€€€€€€€½¹ÍĞ‰ÕÑÑ½¹Ì€ôÉ½İÌ¹µ…À¡½É‘•È€ôømìÑ•áĞèƒÂ~N,ƒbŸfbßfb €Œ‘í½É‘•È¹¥‘õ€°…±±‰…­}‘…Ñ„è…‘µ¥¹}½É‘•É|‘í½É‘•È¹¥‘õ€õt¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ñ•áĞ°ì¥¹±¥¹•}­•å‰½…Éèl¸¸¹‰ÕÑÑ½¹Ì°mìÑ•áĞè€‹Â~Rdƒb—b¿bŸbÇb¤ƒbŸfbßfb£bŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}½É‘•ÉÌˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}½É‘•É|ˆ¤€˜˜€…‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}½É‘•É}É•™É•Í¡|ˆ¤€˜˜€…‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}½É‘•É}…¹•±|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ½É‘•È€ôÍÑ½É”¹½É‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰…‘µ¥¹}½É‘•É|ˆ°€ˆˆ¤¤¤ì(€€€€€€€¥˜€ …½É‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbßfb ƒbëf+bÄƒff#b³f#b¼¸ˆ°…‘µ¥¹=É‘•ÉÍ-•å‰½…É¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹=É‘•ÉQ•áĞ¡½É‘•È¤°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rƒb«b·b¿f+b¬ƒbŸfb·bŸfb¤ˆ°…±±‰…­}‘…Ñ„è…‘µ¥¹}½É‘•É}É•™É•Í¡|‘í½É‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Â~nDƒb—fbëbŸb„ƒfb¿f$ƒbŸffbËf#fGb¼ˆ°…±±‰…­}‘…Ñ„è…‘µ¥¹}½É‘•É}…¹•±|‘í½É‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~Rdƒb—b¿bŸbÇb¤ƒbŸfbßfb£bŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}½É‘•ÉÌˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}½É‘•É}É•™É•Í¡|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ½É‘•È€ôÍÑ½É”¹½É‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰…‘µ¥¹}½É‘•É}É•™É•Í¡|ˆ°€ˆˆ¤¤¤ì(€€€€€€€¥˜€ …½É‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbßfb ƒbëf+bÄƒff#b³f#b¼¸ˆ°…‘µ¥¹=É‘•ÉÍ-•å‰½…É¤ì(€€€€€€€½¹ÍĞ…‘µ¥¹=É‘•É-•å‰½…É€ôì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rƒb«b·b¿f+b¬ƒbŸfb·bŸfb¤ˆ°…±±‰…­}‘…Ñ„è…‘µ¥¹}½É‘•É}É•™É•Í¡|‘í½É‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Â~nDƒb—fbëbŸb„ƒfb¿f$ƒbŸffbËf#fGb¼ˆ°…±±‰…­}‘…Ñ„è…‘µ¥¹}½É‘•É}…¹•±|‘í½É‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~Rdƒb—b¿bŸbÇb¤ƒbŸfbßfb£bŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}½É‘•ÉÌˆõutôì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‘í…‘µ¥¹=É‘•ÉQ•áĞ¡½É‘•È¥õq¹q»Â~R¾âgb³bŸbÇf4ƒb³fb ƒb‹b»bÄƒb·bŸfb¤ƒffƒbŸffbËf#fGb¼ƒff(ƒbŸfb»fff+b¤¸¸¹€°…‘µ¥¹=É‘•É-•å‰½…É¤ì(€€€€€€€Ù½¥€¡…Íå¹Œ€ ¤€ôøì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÁÉ½Ù¥‘•É=É‘•ÉMÑ…ÑÕÌ¡½É‘•È¤ì(€€€€€€€€€€€½É‘•È¹ÍÑ…ÑÕÌ€ôMÑÉ¥¹œ¡É•ÍÕ±Ğü¹ÍÑ…ÑÕÌ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹ÍÑ…ÑÕÌ€üü½É‘•È¹ÍÑ…ÑÕÌ¤ì(€€€€€€€€€€€½É‘•È¹É•µ…¥¹Ì€ô9Õµ‰•È¡É•ÍÕ±Ğü¹É•µ…¥¹Ì€üüÉ•ÍÕ±Ğü¹É•µ…¥¹¥¹œ€üü½É‘•È¹É•µ…¥¹Ì€üü½É‘•È¹ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€…İ…¥Ğµ…å‰•I•™Õ¹‘…¥±•‘=É‘•È¡½É‘•È¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€½¹ÍĞ½µÁ±•Ñ•€ô¥Í½µÁ±•Ñ•‘MÑ…ÑÕÌ¡½É‘•È¹ÍÑ…ÑÕÌ¤ì(€€€€€€€€€€€¥˜€¡½µÁ±•Ñ•¤…İ…¥Ğ¹½Ñ¥™å½µÁ±•Ñ•‘=É‘•É=¹”¡½É‘•È°ÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô½É‘•È¹Í•ÉÙ¥•%¤¤ì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ñ-•å‰½…É€ô½µÁ±•Ñ•€üì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹ŠrƒbŸfbßfb ƒffb«ffˆ°…±±‰…­}‘…Ñ„è€‰½É‘•É}½µÁ±•Ñ•ˆõt°mìÑ•áĞè€‹Â~Rdƒb—b¿bŸbÇb¤ƒbŸfbßfb£bŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}½É‘•ÉÌˆõutô€è…‘µ¥¹=É‘•É-•å‰½…Éì(€€€€€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…‘µ¥¹=É‘•ÉQ•áĞ¡½É‘•È¤°É•ÍÕ±Ñ-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰	…­É½Õ¹…‘µ¥¸½É‘•ÈÉ•™É•Í ™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è•ÉÉ½È¤ì(€€€€€€€€€€€ô(€€€€€€€ô¤ ¤ì(€€€€€€€É•ÑÕÉ¸ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}½É‘•É}…¹•±|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ½É‘•È€ôÍÑ½É”¹½É‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰…‘µ¥¹}½É‘•É}…¹•±|ˆ°€ˆˆ¤¤¤ì(€€€€€€€¥˜€ …½É‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbßfb ƒbëf+bÄƒff#b³f#b¼¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€…İ…¥Ğ…¹•±AÉ½Ù¥‘•É=É‘•È¡½É‘•È¤ì(€€€€€€€€€€€½É‘•È¹ÍÑ…ÑÕÌ€ô€‰…¹•±•ˆì(€€€€€€€€€€€…İ…¥Ğµ…å‰•I•™Õ¹‘…¥±•‘=É‘•È¡½É‘•È¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒbßfb ƒb—fbëbŸb„ƒbŸfbßfb €Œ‘í½É‘•È¹¥‘ôƒffƒbŸffbËf#fGb¼¹q¹q¸‘í…‘µ¥¹=É‘•ÉQ•áĞ¡½É‘•È¥õ€°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0ƒb«bçbÃbÄƒb—fbëbŸb„ƒbŸfbßfb ƒfb¿f$ƒbŸffbËf#fGb¼éq¸‘í•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#f‰õ€°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‰É½…‘…ÍÑ}ÍÑ…ÉĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€İ…¥Ñ¥¹½É	É½…‘…ÍĞ¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~NˆƒbbÇbÏfƒfbÔƒbŸfb—bÓbçbŸbÄƒbŸfbçbŸfƒbŸfbÃf(ƒb«bÇf+b¼ƒb—bÇbÏbŸffƒfb³ff+bäƒbŸffbÏb«b»b¿ff+f¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb«b·ffˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¥¹Ñ•¹…¹•}½¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹µ…¥¹Ñ•¹…¹•5½‘”€ô™…±Í”ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‹Â~Rlƒb«fƒb«bÓbëf+fƒbŸfb£f#b¨ƒf#bb×b£b´ƒfb«bŸb·f/bœƒfffbÏb«b»b¿ff+f¸ˆ¤ì(€€€€€€€É•ÑÕÉ¸Í•¹‘‘µ¥¹5•¹Ô¡¡…Ñ%¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¥¹Ñ•¹…¹•}½™˜ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹µ…¥¹Ñ•¹…¹•5½‘”€ôÑÉÕ”ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‹Â~n€ƒb«fƒb—f+fbŸfƒbŸfb£f#b¨ƒfb“fb«f/bœƒf#f#bÛbçfƒb«b·b¨ƒbŸfb×f+bŸfb¤ƒfffbÏb«b»b¿ff+f¸ˆ¤ì(€€€€€€€É•ÑÕÉ¸Í•¹‘‘µ¥¹5•¹Ô¡¡…Ñ%¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¥¹Ñ•¹…¹•}Ñ½±”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹µ…¥¹Ñ•¹…¹•5½‘”€ô€…ÍÑ½É”¹µ…¥¹Ñ•¹…¹•5½‘”ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ÍÑ½É”¹µ…¥¹Ñ•¹…¹•5½‘”€ü€‹Â~n€ƒb«fƒb—f+fbŸfƒbŸfb£f#b¨ƒfb“fb«f/bœƒf#f#bÛbçfƒb«b·b¨ƒbŸfb×f+bŸfb¤ƒfffbÏb«b»b¿ff+f¸ˆ€è€‹Â~Rlƒb«fƒb«bÓbëf+fƒbŸfb£f#b¨ƒfb³b¿b¿f/bœƒf#bb×b£b´ƒfb«bŸb·f/bœƒfffbÏb«b»b¿ff+f¸ˆ¤ì(€€€€€€€É•ÑÕÉ¸Í•¹‘‘µ¥¹5•¹Ô¡¡…Ñ%¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½É‘•ÉÍ}¡…¹¹•±}µ•ÍÍ…•}ÍÑ…ÉĞˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒbŸfb—bÇbÏbŸfƒb—ff$ƒffbŸb¤ƒbŸfbßfb£f+bŸb¨ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbbÇbÏfƒbŸfbÇbÏbŸfb¤ƒffƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€¥˜€ …½É‘•ÉÍ¡…¹¹•±%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffbŸb¤ƒbŸfbßfb£f+bŸb¨ƒbëf+bÄƒffbçfGfb¤ƒbf ƒbëf+bÄƒfbÛb£f#bßb¤¸ƒbŸbÛb£bßfbœƒbf#ff/bœ¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€€€€€½É‘•ÉÍ¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€½É‘•ÉÍ¡…¹¹•±5•ÍÍ…•M•ÍÍ¥½¹Ì¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠr'¾â<ƒbbÇbÏfƒbŸffbÔƒbŸfbÃf(ƒb«bÇf+b¼ƒfbÓbÇfƒff(ƒffbŸb¤ƒbŸfbßfb£f+bŸb¨€ñ½‘”ø‘í•Í…Á•!Ñµ°¡½É‘•ÉÍ¡…¹¹•±Q…É•Ğ¥ôğ½½‘”ø¹q¹q»bÏf+f?bÇbÏfƒb—ff$ƒfbÃfƒbŸfffbŸb¤ƒffbßb0ƒf#ffƒf+f?bÇbÏfƒfffbŸb¤ƒbŸfb—bÓbçbŸbÇbŸb¨ƒbf ƒfffbÏb«b»b¿ff+f¸ƒbbÇbÏf€½…¹•°ƒffb—fbëbŸb„¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½É‘•ÉÍ}¡…¹¹•±}µ•ÍÍ…•}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½É‘•ÉÍ}¡…¹¹•±}µ•ÍÍ…•}…¹•°ˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒfbÃbœƒbŸfb»f+bŸbÄƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½É‘•ÉÍ¡…¹¹•±5•ÍÍ…•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb—bÇbÏbŸfƒbŸfbÇbÏbŸfb¤¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…Ñ¥Ù…Ñ¥½¹}¡…¹¹•±}…‘µ¥¸ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~€ƒffbŸb¤ƒbŸfb«fbçf+fbŸb©q¹q»bŸfffbŸb¤ƒbŸfb·bŸff+b¤è€‘í•Í…Á•!Ñµ°¡…Ñ¥Ù…Ñ¥½¹¡…¹¹•±Q…É•Ğñğ€‹bëf+bÄƒfb·b¿b¿b¤ˆ¥õq»bŸfb·bŸfb¤è€‘í…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%€ü€‹ffbçfGfb¤ˆ€è€‹fb«f#ffb¤€¼ƒb«f?bÏb«b»b¿fƒffbŸb¤ƒbŸfbßfb£bŸb¨‰õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹ŠzTƒb—bÛbŸfb¤ƒbf ƒb«bëf+f+bÄƒffbŸb¤ƒbŸfb«fbçf+fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰…Ñ¥Ù…Ñ¥½¹}¡…¹¹•±}Í•Ğˆõt°mìÑ•áĞè€‹Â~^Dƒb·bÃfƒffbŸb¤ƒbŸfb«fbçf+fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰…Ñ¥Ù…Ñ¥½¹}¡…¹¹•±}‘•±•Ñ”ˆõt°mìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…Ñ¥Ù…Ñ¥½¹}¡…¹¹•±}Í•Ğˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹bŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfbÛb£bÜƒbŸfffbŸb¤¸ˆ°…‘µ¥¹-•å‰½…É¤ì…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹…‘¡ÕÍ•É%¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹bbÇbÏfƒbŸbÏfƒffbŸb¤ƒbŸfb«fbçf+fbŸb¨ÕÍ•É¹…µ”ƒbf ƒb‹f+b¿f(ƒbŸffb·bŸb¿b¯b¤ƒbŸfbÇfff(ƒbf ƒbÇbŸb£bÜĞ¹µ”¸ƒbbÛfƒbŸfb£f#b¨ƒfbÓbÇff/bœƒfbäƒb×fbŸb·f+b¤ƒbŸffbÓbÄ¸ƒbbÇbÏf€½…¹•°ƒffb—fbëbŸb„¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰…Ñ¥Ù…Ñ¥½¹}¡…¹¹•±}…¹•°ˆõutô¤ìô(€€€¥˜€¡‘…Ñ„€ôôô€‰…Ñ¥Ù…Ñ¥½¹}¡…¹¹•±}…¹•°ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹b«fƒb—fbëbŸb„ƒb«bçb¿f+fƒffbŸb¤ƒbŸfb«fbçf+fbŸb¨¸ˆ°…‘µ¥¹-•å‰½…É¤ìô(€€€¥˜€¡‘…Ñ„€ôôô€‰…Ñ¥Ù…Ñ¥½¹}¡…¹¹•±}‘•±•Ñ”ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì‘•±•Ñ”…•ÍÍ½¹™¥œ¹…Ñ¥Ù…Ñ¥½¹¡…¹¹•°ìİÉ¥Ñ•¥±•Må¹Œ¡…•ÍÍ½¹™¥A…Ñ °€‘í)M=8¹ÍÑÉ¥¹¥™ä¡…•ÍÍ½¹™¥œ°¹Õ±°°€È¥õq¹€°€‰ÕÑ˜àˆ¤ì…Ñ¥Ù…Ñ¥½¹¡…¹¹•±Q…É•Ğ€ô€ˆˆì…Ñ¥Ù…Ñ¥½¹¡…¹¹•±%€ô€ˆˆìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹b«fƒb·bÃfƒffbŸb¤ƒbŸfb«fbçf+fbŸb¨¸ƒbÏb«f?bÇbÏfƒb—bÓbçbŸbÇbŸb¨ƒbŸfb«fbçf+fƒb—ff$ƒffbŸb¤ƒbŸfbßfb£bŸb¨¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ìô(€€€¥˜€¡‘…Ñ„€ôôô€‰½É‘•ÉÍ}¡…¹¹•±}…‘µ¥¸ˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼ƒffbŸb¤ƒbŸfbßfb£bŸb¨ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbb¿bÄƒffbŸb¤ƒbŸfbßfb£bŸb¨ƒffƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½É‘•ÉÍ¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹ÍQ•áĞ ¤°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½É‘•ÉÍ}¡…¹¹•±}Í•Ğˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼ƒffbŸb¤ƒbŸfbßfb£bŸb¨ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbbÇbÏfƒfbçbÇfGfƒbŸfffbŸb¤ƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€€€€€½É‘•ÉÍ¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~N ƒbbÇbÏfÕÍ•É¹…µ”ƒbf ƒfbçbÇfGfƒbŸfffbŸb¤ƒfb¯f€ñ½‘”ø´ÄÀÀÄÈÌĞÔØÜàäÀğ½½‘”øƒbf ƒbÇbŸb£bßfbœ¹q¹q»b«bfb¼ƒbfƒbŸfb£f#b¨ƒfbÛbŸfƒffffbŸb¤ƒf#fbÏff#b´ƒffƒb£bŸffbÓbÄ¸ƒbbÇbÏf€½…¹•°ƒffb—fbëbŸb„¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½É‘•ÉÍ}¡…¹¹•±}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½É‘•ÉÍ}¡…¹¹•±}…¹•°ˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒfbÃbœƒbŸfb—bçb¿bŸb¼ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½É‘•ÉÍ¡…¹¹•±%¹ÁÕÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb«bçb¿f+fƒffbŸb¤ƒbŸfbßfb£bŸb¨¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½É‘•ÉÍ}¡…¹¹•±}Ñ½±”ˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼ƒffbŸb¤ƒbŸfbßfb£bŸb¨ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbb¿bÄƒffbŸb¤ƒbŸfbßfb£bŸb¨ƒffƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€½¹ÍĞ¹½Éµ…±¥é•‘Q…É•Ğ€ô¹½Éµ…±¥é•Q•±•É…µ¡…ÑQ…É•Ğ¡½É‘•ÉÍ¡…¹¹•±Q…É•Ğ¤ì(€€€€€€€¥˜€¡½É‘•ÉÍ¡…¹¹•±¹…‰±•¤ì(€€€€€€€€€€€ÑÉäìÍ…Ù•=É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Ì¡¹½Éµ…±¥é•‘Q…É•Ğñğ½É‘•ÉÍ¡…¹¹•±Q…É•Ğ°™…±Í”¤ìô(€€€€€€€€€€€…Ñ ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šv0ƒb«bçbÃbÄƒb·fbàƒb—bçb¿bŸb¼ƒb—f+fbŸfƒffbŸb¤ƒbŸfbßfb£bŸb¨¸ƒb«b·ffƒffƒb×fbŸb·f+b¤ƒbŸffb«bŸb£b¤¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ìô(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>ã¾â<ƒb«fƒb—f+fbŸfƒb—bÓbçbŸbÇbŸb¨ƒbŸfbÓbÇbŸb„ƒbŸffb»b«b×bÄƒb—ff$ƒffbŸb¤ƒbŸfbßfb£bŸb¨¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€¥˜€ …¹½Éµ…±¥é•‘Q…É•Ğ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfbçbÇfGfƒbŸfffbŸb¤ƒbëf+bÄƒb×bŸfb´¸ƒbbÛfƒbŸfffbŸb¤ƒffƒbŸfb»f+bŸbÄƒbŸffb»b×bÔƒbf#fbŸf,¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€€€€€ÑÉäìÍ…Ù•=É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Ì¡¹½Éµ…±¥é•‘Q…É•Ğ°ÑÉÕ”¤ìô(€€€€€€€…Ñ ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šv0ƒb«bçbÃbÄƒb·fbàƒb—bçb¿bŸb¼ƒb«bÓbëf+fƒffbŸb¤ƒbŸfbßfb£bŸb¨¸ƒb«b·ffƒffƒb×fbŸb·f+b¤ƒbŸffb«bŸb£b¤¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ìô(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb«bÓbëf+fƒb—bÓbçbŸbÇbŸb¨ƒbŸfbÓbÇbŸb„ƒbŸffb»b«b×bÄƒb—ff$ƒffbŸb¤ƒbŸfbßfb£bŸb¨¸ˆ°½É‘•ÉÍ¡…¹¹•±M•ÑÑ¥¹Í-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}Á…¹•°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~n€ƒff#b·b¤ƒbŸfb«b·ffƒbŸffb»ff+b¥q¹q»ffbŸfbb¤ƒbŸfb¿bçf#b¤ƒbŸfb·bŸff+b¤è€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹É•İ…É‘UÍ°€È¥õq»bçb¿b¼ƒbŸfb»b¿fbŸb¨è€‘íÍÑ½É”¹Í•ÉÙ¥•Ì¹±•¹Ñ¡õ€°…‘µ¥¹-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°½¹Ñ•ÍÑ‘µ¥¹Q•áĞ ¤°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}¡…¹¹•°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbbÇbÏfƒb—bçb¿bŸb¼ƒffbŸb¤ƒbŸffbÏbŸb£fb¤ƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰¡…¹¹•°ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~NˆƒbbÇbÏfƒffbŸb¤ƒbŸffbÏbŸb£fb¤ƒbŸfbçbŸfb¤ƒb£b×f+bëb¤¡…¹¹•°ƒbf ¡ÑÑÁÌè¼½Ğ¹µ”½¡…¹¹•°¹q¹q»ffffbŸb¤ƒbŸfb»bŸb×b¤ƒbbÇbÏfè€ñ½‘”ø´ÄÀÀÄÈÌĞÔØÜàäÀğ¡ÑÑÁÌè¼½Ğ¹µ”¼­¥¹Ù¥Ñ•1¥¹¬ğ½½‘”ùq¹q»f+b³b ƒbfƒf+ff#fƒbŸfb£f#b¨ƒfbÓbÇff/bœƒff(ƒbŸfffbŸb¤ƒfbäƒb×fbŸb·f+b¤ƒfbÓbÄƒbŸfbÇbÏbŸb›f¸ƒbbÇbÏf€½…¹•°ƒffb—fbëbŸb„¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}Ñ¥Ñ±”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbëf+fGbÄƒbŸbÏfƒbŸffbÏbŸb£fb¤ƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰Ñ¥Ñ±”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šr?¾â<ƒbbÇbÏfƒbŸbÏfƒbŸffbÏbŸb£fb¤ƒbŸfb³b¿f+b¼€ Ìƒb—ff$€ØÀƒb·bÇff/bœ¤¸ƒbbÇbÏf€½…¹•°ƒffb—fbëbŸb„¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}ÁÉ¥é”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb·b¿fGb¼ƒbŸfb³bŸb›bËb¤ƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰ÁÉ¥é”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~:ƒbbÇbÏfƒf#b×fƒbŸfb³bŸb›bËb¤ƒbŸfbÃf(ƒbÏf+bãfbÄƒff(ƒffbÓf#bÄƒffƒfbÓbŸbÇf€£b·b«f$€ÌÀÀƒb·bÇf¤¸ƒfb—bËbŸfb¤ƒbŸfb³bŸb›bËb¤ƒbbÇbÏfèƒb£b¿f#f¸ƒbbÇbÏf€½…¹•°ƒffb—fbëbŸb„¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb«bçb¿f+fƒbŸffbÏbŸb£fb¤¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}Ñ½±”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡ÍÑ½É”¹½¹Ñ•ÍĞ¹…Ñ¥Ù”¤ì(€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹…Ñ¥Ù”€ô™…±Í”ì(€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹ÍÑ½ÁÁ•‘Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>àƒb«fƒb—f+fbŸfƒbŸffbÏbŸb£fb¤¸ƒb«f#ffb¨ƒbŸffbÓbŸbÇfbŸb¨ƒf#bŸfb«b×f#f+b«b0ƒf#b£ff+b¨ƒbŸffb«bŸb›b°ƒfb·ff#bãb¤ƒffbçbÇbØ¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€¥˜€ …ÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbbÛfƒffbŸb¤ƒbŸffbÏbŸb£fb¤ƒbf#ff/bœ¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞÁ•Éµ¥ÍÍ¥½¸€ô…İ…¥Ğ½¹Ñ•ÍÑ	½Ñ¡…¹¹•±A•Éµ¥ÍÍ¥½¸ ¤ì(€€€€€€€¥˜€ …Á•Éµ¥ÍÍ¥½¸¹½¬¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0€‘í•Í…Á•!Ñµ°¡Á•Éµ¥ÍÍ¥½¸¹•ÉÉ½È¥õ€°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±9Õµ•É¥%€ôÁ•Éµ¥ÍÍ¥½¸¹¡…¹¹•±9Õµ•É¥%ì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹…Ñ¥Ù”€ôÑÉÕ”ì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹ÍÑ…ÉÑ•‘Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb«bÓbëf+fƒbŸffbÏbŸb£fb¤¸ƒf+bÏb«bßf+bäƒbŸffbÏb«b»b¿ff#fƒbŸfbŸbÓb«bÇbŸfƒf#b—bÇbÏbŸfƒbbÏfbŸb›ffb0ƒf#bb×b£b´ƒbŸfb«b×f#f+b¨ƒffb«f#b·f/bœ¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}¹•İ}½¹™¥É´ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb£b¿b„ƒfbÏbŸb£fb¤ƒb³b¿f+b¿b¤ƒbÏf+f#ffƒbŸfb·bŸff+b¤ƒf#f+b·bÃfƒbŸffbÓbŸbÇff+fƒf#bŸfbb×f#bŸb¨ƒffƒfbŸb›fb¤ƒbŸffb«bŸb›b°¸ƒfbœƒf+fffƒbŸbÏb«bçbŸb¿b¤ƒbŸffb«bŸb›b°ƒffƒb¿bŸb»fƒbŸfb£f#b¨¸ƒffƒb«bÇf+b¼ƒbŸffb«bŸb£bçb§b|ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Tƒb«bff+b¼ƒb£b¿b„ƒfbÏbŸb£fb¤ƒb³b¿f+b¿b¤ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}¹•İ}‘¼ˆõt°mìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¸ˆõutô¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}¹•İ}‘¼ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹…Ñ¥Ù”€ô™…±Í”ì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ€ômtì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹Ù½Ñ•ÉÌ€ôíôì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹Ù½Ñ••Ñ…¥±Ì€ôíôì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹É•©•Ñ•‘Y½Ñ•ÉÌ€ôíôì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹É•µ½Ù•‘A…ÉÑ¥¥Á…¹ÑÌ€ômtì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹¹•áÑA…ÉÑ¥¥Á…¹Ñ%€ô€Äì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±9Õµ•É¥%€ô¹Õ±°ì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹ÍÑ…ÉÑ•‘Ğ€ô€ˆˆì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹ÍÑ½ÁÁ•‘Ğ€ô€ˆˆì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbÓbŸb„ƒfbÏbŸb£fb¤ƒb³b¿f+b¿b¤ƒf#b«b×ff+bÄƒbŸffbÓbŸbÇff+fƒf#bŸfbb×f#bŸb¨¸ƒbŸbÛb£bÜƒbŸfffbŸb¤ƒb—fƒfbËfb0ƒb¯fƒbÓbëfGfƒbŸffbÏbŸb£fb¤¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}‘•±•Ñ•}ÍÑ…ÉĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb£b·b¬ƒbçfƒbŸffb«bÏbŸb£fƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰‘•±•Ñ•}¹…µ”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~^DƒbbÇbÏfƒbŸbÏfƒbŸffb«bÏbŸb£fƒfbŸfff/bœƒbf ƒb³bËb‡f/bœƒfff+bËf/bœƒfff¸ƒbÏbbçbÇbØƒbŸffb«bŸb›b°ƒfb«b»b«bŸbÄƒbŸfbŸbÏfƒbŸfb×b·f+b·b0ƒb¯fƒbbßfb ƒb«bff+b¼ƒbŸfb·bÃf¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰½¹Ñ•ÍÑ}…‘µ¥¹}‘•±•Ñ•}Í•±•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ…ÉÑ¥¥Á…¹Ñ%€ô9Õµ‰•È¡‘…Ñ„¹Í±¥” ‰½¹Ñ•ÍÑ}…‘µ¥¹}‘•±•Ñ•}Í•±•Ñ|ˆ¹±•¹Ñ ¤¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞÁ…ÉÑ¥¥Á…¹Ğ€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôôÁ…ÉÑ¥¥Á…¹Ñ%¤ì(€€€€€€€¥˜€¡Í•ÍÍ¥½¸ü¹ÍÑ•À€„ôô€‰‘•±•Ñ•}Á¥¬ˆñğ€…Í•ÍÍ¥½¸¹µ…Ñ¡¥¹%‘Ìü¹¥¹±Õ‘•Ì¡Á…ÉÑ¥¥Á…¹Ñ%¤ñğ€…Á…ÉÑ¥¥Á…¹Ğ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒfb«bŸb›b°ƒbŸfb£b·b¬¸ƒbŸb£b¿bŒƒbŸfb£b·b¬ƒbçfƒbŸfbŸbÏfƒfbÇb¤ƒbb»bÇf$¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰‘•±•Ñ•}½¹™¥É´ˆ°Á…ÉÑ¥¥Á…¹Ñ%èÁ…ÉÑ¥¥Á…¹Ğ¹¥°Á…ÉÑ¥¥Á…¹ÑUÍ•É%èÁ…ÉÑ¥¥Á…¹Ğ¹ÕÍ•É%°É•…Ñ•‘ĞèÁ…ÉÑ¥¥Á…¹Ğ¹É•…Ñ•‘Ğô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒb«bff+b¼ƒb·bÃfƒbŸffb«bÏbŸb£fb}q¹q»Â~FƒbŸfbŸbÏfè€‘í•Í…Á•!Ñµ°¡Á…ÉÑ¥¥Á…¹Ğ¹¹…µ”¥õq»Â~PƒbÇffƒbŸffbÓbŸbÇfb¤è€Œ‘íÁ…ÉÑ¥¥Á…¹Ğ¹¥‘õq»Â~F4ƒbŸfbb×f#bŸb¨è€‘í9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ğ¹Ù½Ñ•Ì¤ñğ€Áõq¹q»bÏf+f?b·bÃfƒffƒbŸffbŸb›fb¤ƒf#bŸfffbÓf#bÇb0ƒf#b«b£ff$ƒbb×f#bŸb«fƒbëf+bÄƒfb·b«bÏb£b¤¸ƒbb×b·bŸb ƒbŸfbb×f#bŸb¨ƒbŸfbÏbŸb£fb¤ƒffƒf+bÏb«bßf+bçf#bœƒb—bçbŸb¿b¤ƒbŸfb«b×f#f+b¨¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~^Dƒb«bff+b¼ƒbŸfb·bÃfˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}‘•±•Ñ•}‘¼ˆõt°mìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}‘•±•Ñ•}‘¼ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ¹™¥¹‘%¹‘•à¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôô9Õµ‰•È¡Í•ÍÍ¥½¸ü¹Á…ÉÑ¥¥Á…¹Ñ%¤€˜˜9Õµ‰•È¡¥Ñ•´¹ÕÍ•É%¤€ôôô9Õµ‰•È¡Í•ÍÍ¥½¸ü¹Á…ÉÑ¥¥Á…¹ÑUÍ•É%¤€˜˜¥Ñ•´¹É•…Ñ•‘Ğ€ôôôÍ•ÍÍ¥½¸ü¹É•…Ñ•‘Ğ¤ì(€€€€€€€¥˜€¡Í•ÍÍ¥½¸ü¹ÍÑ•À€„ôô€‰‘•±•Ñ•}½¹™¥É´ˆñğ¥¹‘•à€ğ€À¤ì(€€€€€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb×fbŸb·f+b¤ƒb«bff+b¼ƒbŸfb·bÃfblƒffƒf+f?b·bÃfƒbf(ƒfb«bÏbŸb£f¸ƒbŸb£b·b¬ƒbçfƒbŸfbŸbÏfƒfb³b¿b¿f/bœ¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€½¹ÍĞmÁ…ÉÑ¥¥Á…¹Ñt€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ¹ÍÁ±¥”¡¥¹‘•à°€Ä¤ì(€€€€€€€½¹ÍĞÉ•µ½Ù•‘I•½É€ôì¥èÁ…ÉÑ¥¥Á…¹Ğ¹¥°ÕÍ•É%èÁ…ÉÑ¥¥Á…¹Ğ¹ÕÍ•É%°¹…µ”èÁ…ÉÑ¥¥Á…¹Ğ¹¹…µ”°Ù½Ñ•Ìè9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ğ¹Ù½Ñ•Ì¤ñğ€À°‘•±•Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹É•µ½Ù•‘A…ÉÑ¥¥Á…¹ÑÌ¹ÁÕÍ ¡É•µ½Ù•‘I•½É¤ì(€€€€€€€ÑÉäìÍ…Ù” ¤ìô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ¹ÍÁ±¥”¡¥¹‘•à°€À°Á…ÉÑ¥¥Á…¹Ğ¤ì(€€€€€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹É•µ½Ù•‘A…ÉÑ¥¥Á…¹ÑÌ¹Á½À ¤ì(€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰½¹Ñ•ÍĞÁ…ÉÑ¥¥Á…¹Ğ‘•±•Ñ¥½¸½Õ±¹½Ğ‰”Í…Ù•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰ÍÑ½É…”•ÉÉ½Èˆ¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šv0ƒb«bçbÃbÄƒb·fbàƒbŸfb·bÃfblƒb£ff(ƒbŸffb«bÏbŸb£fƒff(ƒbŸffbŸb›fb¤¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€±•ĞÁ½ÍÑ•±•Ñ•€ô€…Á…ÉÑ¥¥Á…¹Ğ¹µ•ÍÍ…•%ì(€€€€€€€¥˜€¡Á…ÉÑ¥¥Á…¹Ğ¹µ•ÍÍ…•%€˜˜ÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±%¤ì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥Ğ…±° ‰‘•±•Ñ•5•ÍÍ…”ˆ°ì¡…Ñ}¥èÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±%°µ•ÍÍ…•}¥è9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ğ¹µ•ÍÍ…•%¤ô¤ì(€€€€€€€€€€€€€€€Á½ÍÑ•±•Ñ•€ô	½½±•…¸¡É•ÍÕ±Ğ¹½¬¤ì(€€€€€€€€€€€€€€€¥˜€ …Á½ÍÑ•±•Ñ•¤…İ…¥Ğ…±° ‰•‘¥Ñ5•ÍÍ…•I•Á±å5…É­ÕÀˆ°ì¡…Ñ}¥èÍÑ½É”¹½¹Ñ•ÍĞ¹¡…¹¹•±%°µ•ÍÍ…•}¥è9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ğ¹µ•ÍÍ…•%¤°É•Á±å}µ…É­ÕÀèì¥¹±¥¹•}­•å‰½…Éèmtôô¤ì(€€€€€€€€€€€ô…Ñ ìÁ½ÍÑ•±•Ñ•€ô™…±Í”ìô(€€€€€€€ô(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒbŸffb«bÏbŸb£fƒ
¬‘í•Í…Á•!Ñµ°¡Á…ÉÑ¥¥Á…¹Ğ¹¹…µ”¥÷
ìƒf#b—bËbŸfb¤€‘íÉ•µ½Ù•‘I•½É¹Ù½Ñ•Íôƒb×f#b«f/bœƒffƒbŸfb«bÇb«f+b ¸‘íÁ½ÍÑ•±•Ñ•€ü€ˆƒb·f?bÃfƒffbÓf#bÇfƒffƒbŸfffbŸb¤¸ˆ€è€ˆƒb«bçbÃbÄƒb·bÃfƒffbÓf#bÇfƒffƒbŸfffbŸb§blƒbÇfbØƒbŸfb£f#b¨ƒbb×f#bŸb«fƒbŸfb³b¿f+b¿b¤ƒbÇbëfƒb£fbŸb„ƒbŸfffbÓf#bÄ¸‰õ€°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}Ù½Ñ•Ìˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÙ¥•Ü€ô½¹Ñ•ÍÑY½Ñ•I•Ù¥•İ%¹‘•à ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ù¥•Ü¹Ñ•áĞ°Ù¥•Ü¹­•å‰½…É¤ì(€€€ô(€€€½¹ÍĞ½¹Ñ•ÍÑI•Ù¥•İ5…Ñ €ô‘…Ñ„¹µ…Ñ  ½y½¹Ñ•ÍÑ}…‘µ¥¹}É•Ù¥•İ|¡q¬¥|¡q¬¤¼¤ì(€€€¥˜€¡½¹Ñ•ÍÑI•Ù¥•İ5…Ñ €˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÙ¥•Ü€ô½¹Ñ•ÍÑY½Ñ•I•Ù¥•İY¥•Ü¡9Õµ‰•È¡½¹Ñ•ÍÑI•Ù¥•İ5…Ñ¡lÅt¤°9Õµ‰•È¡½¹Ñ•ÍÑI•Ù¥•İ5…Ñ¡lÉt¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ù¥•Ü¹Ñ•áĞ°Ù¥•Ü¹­•å‰½…É¤ì(€€€ô(€€€½¹ÍĞÉ•µ½Ù•Y½Ñ•5…Ñ €ô‘…Ñ„¹µ…Ñ  ½y½¹Ñ•ÍÑ}…‘µ¥¹}Ù½Ñ•}É•µ½Ù•|¡q¬¤¼¤ì(€€€¥˜€¡É•µ½Ù•Y½Ñ•5…Ñ €˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÙ½Ñ•É%€ôÉ•µ½Ù•Y½Ñ•5…Ñ¡lÅtì(€€€€€€€½¹ÍĞÁ…ÉÑ¥¥Á…¹Ñ%€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Ù½Ñ•ÉÌü¹mÙ½Ñ•É%‘tì(€€€€€€€½¹ÍĞÁ…ÉÑ¥¥Á…¹Ğ€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôô9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ñ%¤¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡ÍÑ½É”¹½¹Ñ•ÍĞ¹Ù½Ñ•ÉÌ€üüíô°Ù½Ñ•É%¤ñğ€…Á…ÉÑ¥¥Á…¹Ğ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒf+bçb¼ƒfbÃbœƒbŸfb«b×f#f+b¨ƒff#b³f#b¿f/bœƒff(ƒbŸffbÏbŸb£fb¤¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞ‘•Ñ…¥±Ì€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Ù½Ñ••Ñ…¥±Ìü¹mÙ½Ñ•É%‘t€üüíôì(€€€€€€€½¹ÍĞ±…‰•°€ôm‘•Ñ…¥±Ì¹™¥ÉÍÑ9…µ”°‘•Ñ…¥±Ì¹ÕÍ•É¹…µ”€ü ‘í‘•Ñ…¥±Ì¹ÕÍ•É¹…µ•õ€€è%€‘íÙ½Ñ•É%‘õt¹™¥±Ñ•È¡	½½±•…¸¤¹©½¥¸ ˆ€¼€ˆ¤ì(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰Ù½Ñ•}½¹™¥É´ˆ°Ù½Ñ•É%°Á…ÉÑ¥¥Á…¹Ñ%èÁ…ÉÑ¥¥Á…¹Ğ¹¥ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒffƒb«bÇf+b¼ƒbÇfbØƒfbÃbœƒbŸfb«b×f#f+b«b}q¹q»Â~FƒbŸffb×f#fGb¨è€‘í•Í…Á•!Ñµ°¡±…‰•°¥õq»Â~>ƒbŸffb«bÏbŸb£fè€‘í•Í…Á•!Ñµ°¡Á…ÉÑ¥¥Á…¹Ğ¹¹…µ”¥õq¹q»bÏf+f?b»b×fƒbŸfb×f#b¨ƒf#f+f?ffbäƒb·bÏbŸb ƒbŸffb×f#fGb¨ƒffƒbŸfb«b×f#f+b¨ƒfbÇb¤ƒbb»bÇf$ƒff(ƒfbÃfƒbŸffbÏbŸb£fb¤¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~j¬ƒb«bff+b¼ƒbÇfbØƒbŸfb×f#b¨ˆ°…±±‰…­}‘…Ñ„è€‰½¹Ñ•ÍÑ}…‘µ¥¹}Ù½Ñ•}‘¼ˆõt°mìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è½¹Ñ•ÍÑ}…‘µ¥¹}É•Ù¥•İ|‘íÁ…ÉÑ¥¥Á…¹Ğ¹¥‘õ|Á€õutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ñ•ÍÑ}…‘µ¥¹}Ù½Ñ•}‘¼ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞÙ½Ñ•É%€ôMÑÉ¥¹œ¡Í•ÍÍ¥½¸ü¹Ù½Ñ•É%€üü€ˆˆ¤ì(€€€€€€€½¹ÍĞÁ…ÉÑ¥¥Á…¹Ñ%€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Ù½Ñ•ÉÌü¹mÙ½Ñ•É%‘tì(€€€€€€€½¹ÍĞÁ…ÉÑ¥¥Á…¹Ğ€ôÍÑ½É”¹½¹Ñ•ÍĞ¹Á…ÉÑ¥¥Á…¹ÑÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôô9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ñ%¤¤ì(€€€€€€€¥˜€¡Í•ÍÍ¥½¸ü¹ÍÑ•À€„ôô€‰Ù½Ñ•}½¹™¥É´ˆñğ€…Á…ÉÑ¥¥Á…¹Ğñğ9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ğ¹¥¤€„ôô9Õµ‰•È¡Í•ÍÍ¥½¸¹Á…ÉÑ¥¥Á…¹Ñ%¤¤ì(€€€€€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb×fbŸb·f+b¤ƒfbÇbŸb³bçb¤ƒfbÃbœƒbŸfb×f#b«blƒffƒf+f?b·bÃfƒbf(ƒb«b×f#f+b¨¸ˆ°½¹Ñ•ÍÑ‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€Á…ÉÑ¥¥Á…¹Ğ¹Ù½Ñ•Ì€ô5…Ñ ¹µ…à À°5…Ñ ¹™±½½È¡9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ğ¹Ù½Ñ•Ì¤ñğ€À¤€´€Ä¤ì(€€€€€€€‘•±•Ñ”ÍÑ½É”¹½¹Ñ•ÍĞ¹Ù½Ñ•ÉÍmÙ½Ñ•É%‘tì(€€€€€€€‘•±•Ñ”ÍÑ½É”¹½¹Ñ•ÍĞ¹Ù½Ñ••Ñ…¥±ÍmÙ½Ñ•É%‘tì(€€€€€€€ÍÑ½É”¹½¹Ñ•ÍĞ¹É•©•Ñ•‘Y½Ñ•ÉÍmÙ½Ñ•É%‘t€ôìÉ•…Í½¸è€‰…‘µ¥¹}É•©•Ñ•ˆ°Á…ÉÑ¥¥Á…¹Ñ%è9Õµ‰•È¡Á…ÉÑ¥¥Á…¹Ğ¹¥¤°É•©•Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€Í…Ù” ¤ì(€€€€€€€½¹Ñ•ÍÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒbÇf?fbØƒb×f#b¨ƒbŸfb·bÏbŸb €‘í•Í…Á•!Ñµ°¡Ù½Ñ•É%¥ôƒf#b·f?bÃfƒffƒfb«f+b³b¤ƒ
¬‘í•Í…Á•!Ñµ°¡Á…ÉÑ¥¥Á…¹Ğ¹¹…µ”¥÷
ì¸ƒffƒf+bÏb«bßf+bäƒfbÃbœƒbŸfb·bÏbŸb ƒbŸfb«b×f#f+b¨ƒfb³b¿b¿f/bœ¹€°½¹Ñ•ÍÑY½Ñ•I•Ù¥•İY¥•Ü¡Á…ÉÑ¥¥Á…¹Ğ¹¥°€À¤¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í½ÕÑ¡}Á…åµ•¹Ñ}…‘µ¥¸ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~JÌƒb—b¿bŸbÇb¤ƒb·bÏbŸb£bŸb¨ƒb¿fbäƒbŸfb³ff#b¡q¹q»bbÛfƒb·bÏbŸb£f/bœƒb³b¿f+b¿f/bœƒbf ƒbŸb·bÃfƒb·bÏbŸb£f/bœƒffƒbŸffbŸb›fb¤¸ƒb—bÃbœƒffƒb«f#b³b¼ƒb·bÏbŸb£bŸb«b0ƒffƒb«bãfbÄƒbßbÇf+fb¤ƒbŸfb¿fbäƒfffbÏb«b»b¿ff+f¸ˆ°Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í½ÕÑ¡}Á…åµ•¹Ñ}…‘ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfb—bÛbŸfb¤ƒbŸfb·bÏbŸb ¸ˆ°Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ÑÉÕ”¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒbbÇbÏfƒbŸbÏfƒbŸfb£ffƒbf ƒbŸfb×bÇbŸfƒf#bÇffƒbŸfb·bÏbŸb ƒb£fbÃbœƒbŸfbÓfféq¹q»bŸbÏfƒbŸfb£ffğ€ÄÈÌĞÔØÜàäˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰Í½ÕÑ¡}Á…åµ•¹Ñ}…¹•°ˆõutô¤ì(€€€ô(€€€½¹ÍĞÍ½ÕÑ¡I•µ½Ù•5…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÍ½ÕÑ¡}Á…åµ•¹Ñ}É•µ½Ù•|¡q¬¤¼¤ì(€€€¥˜€¡Í½ÕÑ¡I•µ½Ù•5…Ñ €˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ô9Õµ‰•È¡Í½ÕÑ¡I•µ½Ù•5…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞ…½Õ¹ÑÌ€ôl¸¸¸¡ÍÑ½É”¹Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½ü¹…½Õ¹ÑÌ€üümt¥tì(€€€€€€€¥˜€ ……½Õ¹ÑÍm¥¹‘•át¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb·bÏbŸb ƒffƒf+bçb¼ƒff#b³f#b¿f/bœ¸ƒb·b¿fGb¬ƒbŸffbŸb›fb¤ƒf#b·bŸf#fƒfbÇb¤ƒbb»bÇf$¸ˆ°Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€…½Õ¹ÑÌ¹ÍÁ±¥”¡¥¹‘•à°€Ä¤ì(€€€€€€€ÍÑ½É”¹Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½€ô…½Õ¹ÑÌ¹±•¹Ñ €üì€¸¸¹ÍÑ½É”¹Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½°…½Õ¹ÑÌô€è¹Õ±°ì(€€€€€€€Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½€ô¹½Éµ…±¥é•M½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½¡ÍÑ½É”¹Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…½Õ¹ÑÌ¹±•¹Ñ €ü€‹Šrƒb«fƒb·bÃfƒbŸfb·bÏbŸb ¸ˆ€è€‹Šrƒb«fƒb·bÃfƒb‹b»bÄƒb·bÏbŸb ƒf#b—b»fbŸb„ƒbßbÇf+fb¤ƒb¿fbäƒbŸfb³ff#b ƒbçfƒbŸffbÏb«b»b¿ff+f¸ˆ°Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í½ÕÑ¡}Á…åµ•¹Ñ}…¹•°ˆ€˜˜¥Í=İ¹•È¡ÕÍ•É%¤¤ì(€€€€€€€Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb—bÛbŸfb¤ƒbŸfb·bÏbŸb ¸ˆ°Í½ÕÑ¡A…åµ•¹Ñ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹ÑÍ}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¹½Ñ”€ô¥Í=İ¹•È¡ÕÍ•É%¤€ü€‰q¹q»Â~R@ƒbëf+fGbÄ	¥¹…¹”A…ä%ƒbf ƒbçfbŸf#f+fƒbŸffb·bŸfbàƒffƒbŸfbËbÄƒbŸffb»b×bÔ¸ƒffbŸb«f+b´	¥¹…¹”A$ƒb«f?bÏb«b»b¿fƒffb«b·ffƒbŸfb«ffbŸb›f(ƒffbÜ¸ˆ€è€‰q¹q»Šjƒ¾â<ƒfbœƒb«bÇbÏfƒffbŸb«f+b´ƒbÏbÇf+b¤ƒff(ƒfbÃfƒbŸffbŸb›fb¤¸ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÌƒb—b¿bŸbÇb¤ƒb·bÏbŸb£bŸb¨ƒbŸfb¿fbåq¹q»bŸb»b«bÄƒbŸfb·bÏbŸb ƒbŸfbÃf(ƒb«bÇf+b¼ƒb«bëf+f+bÇf¸‘í¹½Ñ•õ€°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}‘•ÍÑ¥¹…Ñ¥½¹Í}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb«bçb¿f+fƒbçfbŸf#f+f	¥¹…¹”ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šr?¾â<ƒb«bçb¿f+f	¥¹…¹”A…ä%ƒf#bçfbŸf#f+fƒbŸffb·bŸfbáq¹q»bŸb»b«bÄƒbŸfbçfb×bÄƒbŸfbÃf(ƒb«bÇf+b¼ƒb«bëf+f+bÇf¸ƒfbÃfƒbŸfbçfbŸf#f+fƒbÏb«f?bçbÇbØƒfbçf/bœƒb«b·b¨ƒbËbÄ	¥¹…¹”ƒfffbÏb«b»b¿ff+f¸ˆ°Á…åµ•¹Ñ•ÍÑ¥¹…Ñ¥½¹Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€½¹ÍĞ‘•ÍÑ¥¹…Ñ¥½¹‘¥Ğ€ô‘…Ñ„¹µ…Ñ  ½yÁ…åµ•¹Ñ}‘•ÍÑ¥¹…Ñ¥½¹}•‘¥Ñ|¡‰¥¹…¹•A…å%‘ñÑÉŒÈÁ‘‘É•ÍÍñ‰•ÀÈÁ‘‘É•ÍÌ¤¼¤ì(€€€¥˜€¡‘•ÍÑ¥¹…Ñ¥½¹‘¥Ğ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb«bçb¿f+fƒbçfbŸf#f+f	¥¹…¹”ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfb«bëf+f+bÄƒbŸfbçff#bŸf¸ˆ°Á…åµ•¹Ñ•ÍÑ¥¹…Ñ¥½¹Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞ™¥•±€ô‘•ÍÑ¥¹…Ñ¥½¹‘¥ÑlÅtì(€€€€€€€Á…åµ•¹Ñ½Õ¹Ñ‘¥ÑM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÑåÁ”è€‰Á…åµ•¹Ñ}‘•ÍÑ¥¹…Ñ¥½¸ˆ°™¥•±ô¤ì(€€€€€€€½¹ÍĞÁÉ½µÁĞ€ô™¥•±€ôôô€‰‰¥¹…¹•A…å%ˆ€ü€‹bbÇbÏf	¥¹…¹”A…ä%ƒbŸfb³b¿f+b¼€£ff€Øƒb—ff$€ÈÀƒbÇfff/bœ¤¸ˆ€è™¥•±€ôôô€‰ÑÉŒÈÁ‘‘É•ÍÌˆ€ü€‹bbÇbÏfƒbçff#bŸfƒbŸfbŸbÏb«fb£bŸfƒbŸfb³b¿f+b¼ƒfbÓb£fb¤QIÈÀ€£f+b£b¿bŒƒb£b·bÇfP¤¸ˆ€è€‹bbÇbÏfƒbçff#bŸfƒbŸfbŸbÏb«fb£bŸfƒbŸfb³b¿f+b¼ƒfbÓb£fb¤	@ÈÀ€ Áàƒb¯f€ĞÀƒbÇfbËf/bœƒbÏb¿bŸbÏf+f/bœ¤¸ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠr?¾â<€‘íÁÉ½µÁÑõq¹q»bÏf+f?bßb£fGfƒbŸfb«bëf+f+bÄƒbçff$ƒbßfb£bŸb¨ƒbŸfbÓb·fƒbŸfb³b¿f+b¿b¤ƒffbÜ¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰Á…åµ•¹Ñ}‘•ÍÑ¥¹…Ñ¥½¹}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}‘•ÍÑ¥¹…Ñ¥½¹}…¹•°ˆ¤ì(€€€€€€€Á…åµ•¹Ñ½Õ¹Ñ‘¥ÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb«bçb¿f+fƒbŸfbçff#bŸf¸ˆ°Á…åµ•¹Ñ•ÍÑ¥¹…Ñ¥½¹Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼QI=8ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~RÜƒb—bçb¿bŸb¼ƒbÓb£fb¤QI=8€¡QIÈÀ¥q¹q»bŸfb·bŸfb¤è€‘íÑÉ½¹9•Ñİ½É­M•ÑÑ¥¹ÍM½ÕÉ” ¥õq¹q»ffb«bŸb´QÉ½¹É¥ƒbŸb»b«f+bŸbÇf+blƒf+fffƒbŸfb«b·ffƒbçb£bÄƒbŸfffbßb¤ƒbŸfbçbŸfb¤ƒb¿f#ff¸ƒf#f+fffƒbÛb£bÜƒbÇbŸb£bÜIAƒfb«f#bŸffƒfbäƒf#bŸb³fbŸb¨QI=8¸ƒffƒb—bçb¿bŸb¼ƒffbÃfƒbŸfbÓb£fb¤ƒfffb×fƒf#fbÓffGbÇb0ƒf#fbœƒf+bãfbÄƒbŸfffb«bŸb´ƒbf ƒbŸfbÇbŸb£bÜƒff(ƒbŸfbÓbŸbÓb¤ƒbf ƒbŸfbÏb³fbŸb¨¹€°ÑÉ½¹9•Ñİ½É­‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰ÍŒˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼	@ÈÀƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~~ ƒb—bçb¿bŸb¼ƒbÓb£fb¤	9Mµ…ÉĞ¡…¥¸€¡	@ÈÀ¥q¹q»bŸfb·bŸfb¤è€‘í‰Í9•Ñİ½É­M•ÑÑ¥¹ÍM½ÕÉ” ¥õq¹q»fbœƒf+b·b«bŸb°	@ÈÀƒbçbŸb¿b§f,ƒffb«bŸb´A$ƒfbÏb«fff/bŸblƒbbÛfƒbÇbŸb£bÜIAƒfb»b×b×f/bœƒffbÜƒb—bÃbœƒbbÇb¿b¨ƒfbËf#fGb¿f/bœƒb‹b»bÄ¸ƒfb¼ƒf+b·b«f#f(ƒbŸfbÇbŸb£bÜƒbçff$ƒffb«bŸb´ƒf#b×f#fb0ƒfbÃffƒf+f?b·fbàƒfbÓffGbÇf/bœƒf#fbœƒf+bãfbÄƒff(ƒbŸfbÓbŸbÓb¤ƒbf ƒbŸfbÏb³fbŸb¨¸ƒf+b³b ƒbfƒf+ff#fƒbŸfbÇbŸb£bÜ!QQALƒf#bçff$ƒbÓb£fb¤	9Mµ…ÉĞ¡…¥¸¹€°‰Í9•Ñİ½É­‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}Í•Ñ}­•äˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}Í•Ñ}ÉÁŒˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰Í}Í•Ñ}ÉÁŒˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼ƒffbŸb«f+b´ƒbŸfbÓb£fbŸb¨ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfb—bÛbŸfb¤ƒbŸfb—bçb¿bŸb¿blƒfbœƒb«bÇbÏfƒffb«bŸb·f/bœƒbf ƒbÇbŸb£bßf/bœƒbÏbÇf+f/bœƒff(ƒfb³ff#bçb¤¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¹•Ñİ½É¬€ô‘…Ñ„¹¥¹±Õ‘•Ì ‰}ÑÉ½¹|ˆ¤€ü€‰ÑÉ½¸ˆ€è€‰‰ÍŒˆì(€€€€€€€½¹ÍĞ™¥•±€ô‘…Ñ„¹•¹‘Í]¥Ñ  ‰Í•Ñ}­•äˆ¤€ü€‰…Á¥-•äˆ€è€‰ÉÁUÉ°ˆì(€€€€€€€¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì¹•Ñİ½É¬°™¥•±ô¤ì(€€€€€€€½¹ÍĞÁÉ½µÁĞ€ô™¥•±€ôôô€‰…Á¥-•äˆ(€€€€€€€€€€€€ü€‹Â~RDƒbbÇbÏfƒffb«bŸb´QÉ½¹É¥ƒbŸfb‹fƒb£bÇbÏbŸfb¤ƒfb×f+b¤ƒfffbÇb¿b¤¸ƒbÏf+b·bŸf#fƒbŸfb£f#b¨ƒb·bÃfƒbŸfbÇbÏbŸfb¤ƒb«ffbŸb›f+f/bŸb0ƒb¯fƒf+b»bËfƒbŸfffb«bŸb´ƒfbÓffGbÇf/bœ¸ƒbŸfffb«bŸb´ƒbŸb»b«f+bŸbÇf+blƒbŸfbŸb«b×bŸfƒbŸfbçbŸfƒf+b£ff$ƒfb«bŸb·f/bœƒb¿f#fƒffb«bŸb´¸ˆ(€€€€€€€€€€€€èƒÂ~2@ƒbbÇbÏfƒbÇbŸb£bÜIAƒbçb£bÄ!QQALƒfbÓb£fb¤€‘í¹•Ñİ½É¬€ôôô€‰ÑÉ½¸ˆ€ü€‰QI=8ˆ€è€‰	9Mµ…ÉĞ¡…¥¸‰ô¸ƒbÏf+b·bŸf#fƒbŸfb£f#b¨ƒb·bÃfƒbŸfbÇbÏbŸfb¤ƒb«ffbŸb›f+f/bœƒf#f+b»bËfƒbŸfbÇbŸb£bÜƒfbÓffGbÇf/bŸblƒb—bÃbœƒfbŸfƒbŸfbÇbŸb£bÜƒf+b«bÛffƒffb«bŸb´ƒfbËf#b¼ƒfbÏf+bãfƒfb»ff+f/bœ¹€ì(€€€€€€€½¹ÍĞ…¹•±…Ñ„€ô¹•Ñİ½É¬€ôôô€‰ÑÉ½¸ˆ€ü€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}…¹•°ˆ€è€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰Í}…¹•°ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‘íÁÉ½µÁÑõq¹q»f+ffffƒbŸfb—fbëbŸb„ƒb£bËbÄƒbŸfb—fbëbŸb„ƒbf ƒb£bŸfbfbÄ€½…¹•°¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è…¹•±…Ñ„õutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}Ñ•ÍĞˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰Í}Ñ•ÍĞˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒbŸb»b«b£bŸbÄƒbŸfbÓb£fbŸb¨ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfffGbÀƒbŸfbŸb»b«b£bŸbÄƒffƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥ÍQÉ½¸€ô‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}Ñ•ÍĞˆì(€€€€€€€½¹ÍĞ­•å‰½…É€ô¥ÍQÉ½¸€üÑÉ½¹9•Ñİ½É­‘µ¥¹-•å‰½…É ¤€è‰Í9•Ñİ½É­‘µ¥¹-•å‰½…É ¤ì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠ>Ìƒb³bŸbÇf4ƒbŸb»b«b£bŸbÄƒbŸb«b×bŸf€‘í¥ÍQÉ½¸€ü€‰QI=8ˆ€è€‰	9Mµ…ÉĞ¡…¥¸‰ôƒfffbÇbŸb‡b¤ƒffbßŠ™€°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô¥ÍQÉ½¸(€€€€€€€€€€€€ü…İ…¥ĞÑ•ÍÑQÉ½¹IÁ½¹¹•Ñ¥½¸¡ìÉÁUÉ°è…Ñ¥Ù•QÉ½¹IÁUÉ° ¤°…Á¥-•äè…Ñ¥Ù•QÉ½¹Á¥-•ä ¤ô¤(€€€€€€€€€€€€è…İ…¥ĞÑ•ÍÑ	ÍIÁ½¹¹•Ñ¥½¸¡ìÉÁUÉ°è…Ñ¥Ù•	ÍIÁUÉ° ¤ô¤ì(€€€€€€€½¹ÍĞ±…‰•±Ì€ôì(€€€€€€€€€€€½¹¹•Ñ•èƒŠrƒbŸb«b×bŸf€‘í¥ÍQÉ½¸€ü€‰QI=8ˆ€è€‰	9Mµ…ÉĞ¡…¥¸‰ôƒfbŸb³b·bl€‘í¥ÍQÉ½¸€ü€‹b«fb¨ƒfbÇbŸb‡b¤ƒfb«fb¤ƒfb“fb¿b¤ˆ€è€‹b«bfb¼ƒbŸfb£f#b¨ƒff¡…¥¸%ƒfbÓb£fb¤	9Mµ…ÉĞ¡…¥¸‰ô¸ƒffƒf+f?bÇbÏfƒbf(ƒb«b·f#f+fƒf#ffƒf+f?bÛfƒbÇb×f+b¼¹€°(€€€€€€€€€€€İÉ½¹}¡…¥¸è€‹Šv0ƒbÇbŸb£bÜIAƒfb«b×fƒffffƒfbœƒf+bÓf+bÄƒb—ff$ƒbÓb£fb¤	9Mµ…ÉĞ¡…¥¸€¡¡…¥¸%€ÔØ¤¸ƒffƒf+f?bÇbÏfƒbf(ƒb«b·f#f+f¸ˆ°(€€€€€€€€€€€¥¹Ù…±¥‘}½¹™¥ÕÉ…Ñ¥½¸è€‹Šjƒ¾â<ƒb—bçb¿bŸb¼ƒbçff#bŸfIAƒbëf+bÄƒb×bŸfb·blƒbŸbÏb«b»b¿fƒbÇbŸb£bÜ!QQALƒb×bŸfb·f/bœ¸ˆ°(€€€€€€€€€€€Õ¹…ÕÑ¡½É¥é•è€‹Šv0ƒbÇfbØƒfbËf#b¼IAƒffb«bŸb´ƒbŸff#b×f#f€ ĞÀÄ¤¸ƒbÇbŸb³bäƒffb«bŸb´ƒbŸffbËf#b¼¸ˆ°(€€€€€€€€€€€™½É‰¥‘‘•¸è€‹Šv0ƒbÇfbØƒfbËf#b¼IAƒbŸff#b×f#f€ ĞÀÌ¤¸ƒbÇbŸb³bäƒbŸfb×fbŸb·f+bŸb¨ƒbf ƒff+f#b¼ƒbçff#bŸf%@¸ˆ°(€€€€€€€€€€€É…Ñ•}±¥µ¥Ñ•è€‹Š>Ìƒb«b³bŸf#bÈƒfbËf#b¼IAƒb·b¼ƒbŸfbßfb£bŸb¨€ ĞÈä¤¸ƒbŸfb«bãbÄƒfff+ff/bœƒbf ƒbŸbÏb«b»b¿fƒffb«bŸb´ƒbŸffbËf#b¼¸ˆ°(€€€€€€€€€€€Í•ÉÙ¥•}Õ¹…Ù…¥±…‰±”è€‹Šjƒ¾â<ƒfbËf#b¼IAƒbëf+bÄƒfb«bŸb´ƒb·bŸff+f/bŸblƒbbçb¼ƒbŸfbŸb»b«b£bŸbÄƒfbŸb·ff/bœ¸ˆ°(€€€€€€€€€€€Ñ¥µ•½ÕĞè€‹Š2lƒbŸfb«fb¨ƒfffb¤ƒbŸb«b×bŸfIAblƒb«b·ffƒffƒbŸfbŸbÏb«bÛbŸfb¤ƒbf ƒb³bÇfGb ƒfbËf#b¿f/bœƒb‹b»bÄ¸ˆ°(€€€€€€€€€€€¹•Ñİ½É­}•ÉÉ½Èè€‹Šjƒ¾â<ƒb«bçbÃbÄƒbŸff#b×f#fƒb—ff$ƒffbßb¤IAƒffƒbŸfbŸbÏb«bÛbŸfb¤¸ˆ°(€€€€€€€€€€€¥¹Ù…±¥‘}É•ÍÁ½¹Í”è€‹Šjƒ¾â<ƒbÇb¼ƒfbËf#b¼QI=8ƒbëf+bÄƒffb«ffƒbf ƒbëf+bÄƒfb«f#fbä¸ˆ°(€€€€€€€ôì(€€€€€€€½¹ÍĞÉ•ÍÕ±ÑQ•áĞ€ôÉ•ÍÕ±Ğ¹ÍÑ…ÑÕÌ€ôôô€‰É•ÅÕ•ÍÑ}É•©•Ñ•ˆ€üƒŠv0ƒbÇfbØƒfbËf#b¼IAƒbŸfbßfb €¡!QQ@€‘íÉ•ÍÕ±Ğ¹¡ÑÑÁMÑ…ÑÕÍô¤¸ƒbÇbŸb³bäƒbŸfbÇbŸb£bÜƒf#bŸfb×fbŸb·f+b¤¹€€è€¡±…‰•±ÍmÉ•ÍÕ±Ğ¹ÍÑ…ÑÕÍt€üü€‹Šjƒ¾â<ƒb«bçbÃbÄƒbŸb»b«b£bŸbÄƒffbßb¤IA¸ˆ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~R8ƒfb«f+b³b¤ƒbŸb»b«b£bŸbÄ€‘í¥ÍQÉ½¸€ü€‰QI=8€¡QIÈÀ¤ˆ€è€‰	@ÈÀ‰õq¹q¸‘íÉ•ÍÕ±ÑQ•áÑõ€°­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}…¹•°ˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰Í}…¹•°ˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒfbÃbœƒbŸfb—bçb¿bŸb¼ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€¹•Ñİ½É­É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ¥ÍQÉ½¸€ô‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}…¹•°ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb—b¿b»bŸfƒb—bçb¿bŸb¼ƒbŸfbÓb£fb¤ƒf#b·bÃfƒbŸfb³fbÏb¤ƒbŸffb“fb«b¤¸ˆ°¥ÍQÉ½¸€üÑÉ½¹9•Ñİ½É­‘µ¥¹-•å‰½…É ¤€è‰Í9•Ñİ½É­‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}‘•±•Ñ”ˆñğ‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰Í}‘•±•Ñ”ˆ¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb·bÃfƒb—bçb¿bŸb¼ƒbŸfbÓb£fb¤ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥ÍQÉ½¸€ô‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}ÑÉ½¹}‘•±•Ñ”ˆì(€€€€€€€¥˜€¡¥ÍQÉ½¸¤‘•±•Ñ”ÍÑ½É”¹ÑÉ½¹9•Ñİ½É­M•ÑÑ¥¹Í¹ÉåÁÑ•ì(€€€€€€€•±Í”‘•±•Ñ”ÍÑ½É”¹‰Í9•Ñİ½É­M•ÑÑ¥¹Í¹ÉåÁÑ•ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€½¹ÍĞ•¹Ù¥É½¹µ•¹Ñ½¹™¥ÕÉ•€ô¥ÍQÉ½¸(€€€€€€€€€€€€ü	½½±•…¸¡MÑÉ¥¹œ¡ÁÉ½•ÍÌ¹•¹Ø¹QI=9I%}A%}-d€üü€ˆˆ¤¹ÑÉ¥´ ¤ñğMÑÉ¥¹œ¡ÁÉ½•ÍÌ¹•¹Ø¹QI=9}IA}UI0€üü€ˆˆ¤¹ÑÉ¥´ ¤¤(€€€€€€€€€€€€è	½½±•…¸¡MÑÉ¥¹œ¡ÁÉ½•ÍÌ¹•¹Ø¹	M}IA}UI0€üü€ˆˆ¤¹ÑÉ¥´ ¤¤ì(€€€€€€€½¹ÍĞ™…±±‰…¬€ô¥ÍQÉ½¸€ü€‹bŸfffbßb¤ƒbŸfbçbŸfb¤ƒbŸfbŸfb«bÇbŸbÛf+b¤ˆ€è€‹ffbßb¤	9Mµ…ÉĞ¡…¥¸ƒbŸfbçbŸfb¤ƒbŸfbŸfb«bÇbŸbÛf+b¤ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~^Dƒb«fƒb·bÃfƒb—bçb¿bŸb¼€‘í¥ÍQÉ½¸€ü€‰QI=8ˆ€è€‰	@ÈÀ‰ôƒbŸffb·ff#bàƒffƒff#b·b¤ƒbŸffbŸff¸‘í•¹Ù¥É½¹µ•¹Ñ½¹™¥ÕÉ•€ü€‰q¹q»b«b£ff$ƒb—bçb¿bŸb¿bŸb¨ƒbŸfbŸbÏb«bÛbŸfb¤ƒffbçfGfb¤ƒb—fƒf#f?b³b¿b¨¸ˆ€èq¹q»bÏf+bçf#b¼ƒbŸfb£f#b¨ƒb—ff$€‘í™…±±‰…­ô¹õ€°¥ÍQÉ½¸€üÑÉ½¹9•Ñİ½É­‘µ¥¹-•å‰½…É ¤€è‰Í9•Ñİ½É­‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰•µ¥¹¥}…Á¥}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼ƒffb«bŸb´•µ¥¹¤ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~’Xƒb—bçb¿bŸb¼ƒfbÏbŸbçb¼•µ¥¹¥q¹q»b·bŸfb¤ƒbŸfffb«bŸb´è€‘í•µ¥¹¥Á¥-•åM½ÕÉ” ¥õq¹q»bbÛfƒbŸfffb«bŸb´ƒffbœƒb£bÇbÏbŸfb¤ƒb»bŸb×b§blƒbÏf+b·bŸf#fƒbŸfb£f#b¨ƒb·bÃfƒbÇbÏbŸfb¤ƒbŸfffb«bŸb´ƒb¯fƒf+b»bËfGffƒfbÓffGbÇf/bœƒb£bŸbÏb«b»b¿bŸfƒb«f#ffƒbŸfb£f#b¨¸ƒffƒf+bçbÇbÛfƒfbÇb¤ƒbb»bÇf$¸ƒbŸb·b«fbàƒb£fbŸbçb¿b¤ƒbŸfb£f+bŸfbŸb¨ƒffbœƒff+b0ƒf#bbçb¼ƒb—b¿b»bŸfƒbŸfffb«bŸb´ƒb—bÃbœƒbëf+fGbÇb¨ƒb«f#ffƒbŸfb£f#b¨¹q¹q»bÇbŸb£bÜ!QQALƒbŸfbçbŸfƒfff#bŸb³fb¤ƒbŸfb×f#b«f+b¤ƒf+f?bÛb£bÜƒfbÇb¤ƒf#bŸb·b¿b¤ƒff(ƒbŸfbŸbÏb«bÛbŸfb¤ƒbçb£bÄAU	1%}	M}UI0¹€°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰•µ¥¹¥}…Á¥}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bÛbŸfb¤ƒffb«bŸb´•µ¥¹¤ƒfb«bŸb·b¤ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfb—bÛbŸfb¤ƒbŸfffb«bŸb·blƒfbœƒb«bÇbÏffƒff(ƒfb³ff#bçb¤¸ˆ°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RDƒbbÇbÏfƒffb«bŸb´•µ¥¹¤ƒbŸfb‹fƒb£bÇbÏbŸfb¤ƒfb×f+b¤ƒfffbÇb¿b¤¸ƒbÏf+b·bŸf#fƒbŸfb£f#b¨ƒb·bÃfƒbŸfbÇbÏbŸfb¤ƒff#bÄƒbŸbÏb«fbŸffbœƒb¯fƒf+b·fbàƒbŸfffb«bŸb´ƒfbÓffGbÇf/bŸblƒfbœƒb«bÇbÏffƒfbf(ƒbÓb»bÔƒb‹b»bÄ¸ƒbbÇbÏf€½…¹•°ƒbf ƒbŸbÛbëbÜƒb—fbëbŸb„ƒffb«bÇbŸb³bä¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰•µ¥¹¥}…Á¥}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰•µ¥¹¥}…Á¥}…¹•°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒfbÃbœƒbŸfb»f+bŸbÄƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€•µ¥¹¥É•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb—b¿b»bŸfƒffb«bŸb´•µ¥¹¤¸ˆ°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰•µ¥¹¥}…Á¥}‘•±•Ñ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb·bÃfƒffb«bŸb´•µ¥¹¤ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€‘•±•Ñ”ÍÑ½É”¹•µ¥¹¥Á¥É•‘•¹Ñ¥…±Í¹ÉåÁÑ•ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€½¹ÍĞ•¹Ù…±±‰…¬€ô	½½±•…¸¡MÑÉ¥¹œ¡ÁÉ½•ÍÌ¹•¹Ø¹5%9%}A%}-d€üü€ˆˆ¤¹ÑÉ¥´ ¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~^Dƒb«fƒb·bÃfƒffb«bŸb´•µ¥¹¤ƒbŸffb·ff#bàƒffƒff#b·b¤ƒbŸffbŸff¸‘í•¹Ù…±±‰…¬€ü€‰q¹q»fbœƒbËbŸfƒbŸfffb«bŸb´ƒbŸffbÛb£f#bÜƒffƒbŸfbŸbÏb«bÛbŸfb¤ƒfbÏb«b»b¿ff/bœ¸ˆ€è€‰q¹q»bb×b£b´ƒbŸffbÏbŸbçb¼ƒbëf+bÄƒfb«bŸb´ƒb·b«f$ƒb—bÛbŸfb¤ƒffb«bŸb´ƒb³b¿f+b¼¸‰õ€°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰•µ¥¹¥}…Á¥}Ñ•ÍĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒbŸb»b«b£bŸbÄƒffb«bŸb´•µ¥¹¤ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°…‘µ¥¹-•å‰½…É¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb»b«b£bÄƒbŸfffb«bŸb´ƒff(ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞ…Á¥-•ä€ô…Ñ¥Ù••µ¥¹¥Á¥-•ä ¤ì(€€€€€€€¥˜€ ……Á¥-•ä¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒb«b«fƒb—bÛbŸfb¤ƒffb«bŸb´•µ¥¹¤ƒb£bçb¼¸ˆ°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ìƒb³bŸbÇf4ƒbŸb»b«b£bŸbÄƒffb«bŸb´•µ¥¹§Š˜ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ•ÍÁ½¹Í”€ô…İ…¥ĞÉ•ÅÕ•ÍÑ•Ñ  ‰¡ÑÑÁÌè¼½•¹•É…Ñ¥Ù•±…¹Õ…”¹½½±•…Á¥Ì¹½´½ØÅ‰•Ñ„½µ½‘•±Ì½•µ¥¹¤´È¸Ôµ™±…Í é•¹•É…Ñ•½¹Ñ•¹Ğˆ°ìµ•Ñ¡½è€‰A=MPˆ°¡•…‘•ÉÌèì€‰½¹Ñ•¹ĞµÑåÁ”ˆè€‰…ÁÁ±¥…Ñ¥½¸½©Í½¸ˆ°€‰àµ½½œµ…Á¤µ­•äˆè…Á¥-•äô°‰½‘äè)M=8¹ÍÑÉ¥¹¥™ä¡ì½¹Ñ•¹ÑÌèmìÉ½±”è€‰ÕÍ•Èˆ°Á…ÉÑÌèmìÑ•áĞè€‰I•Á±ä½¹±äİ¥Ñ =,¸ˆõtõt°•¹•É…Ñ¥½¹½¹™¥œèìµ…á=ÕÑÁÕÑQ½­•¹Ìè€àôô¤ô¤ì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÉ•ÍÁ½¹Í”¹©Í½¸ ¤¹…Ñ   ¤€ôø€¡íô¤¤ì(€€€€€€€€€€€¥˜€ …É•ÍÁ½¹Í”¹½¬ñğ€…É•ÍÕ±Ğ¹…¹‘¥‘…Ñ•Ìü¹±•¹Ñ ¤Ñ¡É½Ü¹•ÜÉÉ½È¡MÑÉ¥¹œ¡É•ÍÕ±Ğ¹•ÉÉ½Èü¹µ•ÍÍ…”€üü!QQ@€‘íÉ•ÍÁ½¹Í”¹ÍÑ…ÑÕÍõ€¤¹Í±¥” À°€ÄÈÀ¤¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒffb«bŸb´•µ¥¹¤ƒf+bçffƒfbäƒf#bŸb³fb¤ƒbŸffbÔ¸ƒf+b«bßfb ƒbŸfbŸb«b×bŸfƒbŸfb×f#b«f(ƒbf+bÛf/bœƒb«fbçf+fƒb×fbŸb·f+b¤1¥Ù”A$ƒbçff$ƒb·bÏbŸb ½½±”¸ˆ°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹Í½±”¹İ…É¸ ‰•µ¥¹¤A$­•äÑ•ÍĞ™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šv0ƒb«bçbÃbÄƒbŸb»b«b£bŸbÄƒffb«bŸb´•µ¥¹¤¸ƒb«bfb¼ƒffƒb×b·b¤ƒbŸfffb«bŸb´ƒf#b«fbçf+f•µ¥¹¤A$ƒff(ƒfbÓbÇf#bä½½±”¸ˆ°•µ¥¹¥Á¥‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼ƒffbŸb«f+b´	¥¹…¹”ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍÑ…ÑÕÌ€ô‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±ÍM½ÕÉ” ¤ì(€€€€€€€½¹ÍĞ•¹ÉåÁÑ•‘MÑ½É•€ô	½½±•…¸¡ÍÑ½É”¹‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í¹ÉåÁÑ•¤ì(€€€€€€€½¹ÍĞÉ•‘•¹Ñ¥…±ÍI•…‘ä€ô	½½±•…¸¡…Ñ¥Ù•	¥¹…¹•A…åÉ•‘•¹Ñ¥…±Ì ¤¤ì(€€€€€€€½¹ÍĞÉ•¥Á¥•¹Ñ%€ô‰¥¹…¹•A…åI•¥Á¥•¹Ñ% ¤ì(€€€€€€€½¹ÍĞ­•å9½Ñ”€ô•¹ÉåÁÑ•‘MÑ½É•€ü€‹f+ffffƒbŸbÏb«b£b¿bŸfƒbŸfffbŸb«f+b´ƒb¿f#fƒbçbÇbØƒbŸfb·bŸff+b¤ƒbf ƒb·bÃffbœ¸ˆ€è€‹fbÃfƒbŸfffbŸb«f+b´ƒfbßff#b£b¤ƒfb«fbçf+fƒbŸfb«b·ffƒbŸfb«ffbŸb›f(ƒff	¥¹…¹”A…ä¸ƒbŸbÏb«b»b¿fƒb×fbŸb·f+b¤ƒfbÇbŸb‡b¤ƒbÏb³fA…äƒffbßblƒfbœƒb«fbçfGfƒbŸfbÏb·b ƒbf ƒbŸfb«b¿bŸf#f¸ˆì(€€€€€€€½¹ÍĞÉ•…‘¥¹•ÍÌ€ôÉ•‘•¹Ñ¥…±ÍI•…‘ä€ü€‹Â~~„ƒbŸfffbŸb«f+b´ƒff#b³f#b¿b§blƒbŸbÛbëbÜƒ
¯bŸb»b«b£bŸbÄƒbŸb«b×bŸf	¥¹…¹”A…ç
ìƒffb«bfb¼ƒffƒbfƒfbÃbœƒbŸfbÏf+bÇfbÄƒf+bÏb«bßf+bäƒfbÇbŸb‡b¤ƒbÏb³fA…ä¸ˆ€è€‹Â~RĞƒbŸfb«b·ffƒbŸfb«ffbŸb›f(ƒbëf+bÄƒb³bŸfbÈƒb·b«f$ƒb—bÛbŸfb¤A$-•äƒf!A$M•É•Ğƒf#bŸb»b«b£bŸbÇffbœ¸ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~R@ƒb—bçb¿bŸb¼	¥¹…¹”A…äA$ƒffb«b·ffƒbŸfb«ffbŸb›f)q¹q»b·bŸfb¤ƒb·fbàƒbŸfffbŸb«f+b´è€‘íÍÑ…ÑÕÍõq»b·bŸfb¤ƒbŸfb«bÓbëf+fè€‘íÉ•…‘¥¹•ÍÍõq»fbçbÇfGf	¥¹…¹”A…äƒbŸfbÃf(ƒf+bÏb«fb£ffƒbŸfb£f#b¨è€ñ½‘”ø‘í•Í…Á•!Ñµ°¡É•¥Á¥•¹Ñ%ñğ€‹bëf+bÄƒfbÛb£f#bÜˆ¥ôğ½½‘”ùq¹q¸‘í­•å9½Ñ•õq¹q»bŸb»b«b£bŸbÄƒbŸfbŸb«b×bŸfƒf+b»b«b£bÄƒfbÇbŸb‡b¤	¥¹…¹”ƒffbßb0ƒf#fbœƒf+bÛf+fƒbÇb×f+b¿f/bœ¸ƒb«f?bÓffGbÄƒbŸfffbŸb«f+b´ƒfb£fƒb·fbãfbœƒb£bŸbÏb«b»b¿bŸfƒb«f#ffƒbŸfb£f#b«b0ƒf#fbœƒb«bãfbÄƒff(ƒbŸfbÓbŸbÓb¤ƒbf ƒbŸfbÏb³fbŸb¨¸ƒb—bÃbœƒb«bëf+fGbÄƒb«f#ffƒbŸfb£f#b«b0ƒbbçb¼ƒb—b¿b»bŸfƒffbŸb«f+b´	¥¹…¹”¹€°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}Ñ•ÍĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒbŸb»b«b£bŸbÄ	¥¹…¹”ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfffGbÀƒbŸfbŸb»b«b£bŸbÄƒffƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÉ•‘•¹Ñ¥…±Ì€ô…Ñ¥Ù•	¥¹…¹•A…åÉ•‘•¹Ñ¥…±Ì ¤ì(€€€€€€€¥˜€ …É•‘•¹Ñ¥…±Ì¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒb«f?bÛfA$-•äƒf!A$M•É•Ğƒb£bçb¿blƒffƒf+bçffƒbŸfb«b·ffƒbŸfb«ffbŸb›f(ƒff	¥¹…¹”A…äƒb·b«f$ƒb—bÛbŸfb«ffbœƒf#bŸb»b«b£bŸbÄƒbŸfbŸb«b×bŸf¸ƒbŸbÏb«b»b¿fƒb×fbŸb·f+b¤ƒfbÇbŸb‡b¤ƒbÏb³fA…äƒffbÜ¸ˆ°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞ¹½Ü€ô…Ñ”¹¹½Ü ¤ì(€€€€€€€¥˜€¡¹½Ü€´±…ÍÑ	¥¹…¹•A…åEÕ•ÉåĞ€ğ€ÌÅ|ÀÀÀ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ìƒb«fƒbŸbÏb«b»b¿bŸfƒbŸbÏb«bçfbŸfƒbÏb³f	¥¹…¹”ƒfb“b»bÇf/bœ¸ƒbŸfb«bãbÄ€ÌÄƒb¯bŸff+b¤ƒb¯fƒbbçb¼ƒbŸfbŸb»b«b£bŸbÄƒfb«b³fb ƒb·b¿fDƒbŸfbßfb£bŸb¨¸ˆ°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€±…ÍÑ	¥¹…¹•A…åEÕ•ÉåĞ€ô¹½Üì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ìƒb³bŸbÇf4ƒbŸb»b«b£bŸbÄƒb×fbŸb·f+b¤ƒfbÇbŸb‡b¤ƒbÏb³f	¥¹…¹”A…äƒffbßŠ˜ƒfbœƒb«f?fffGbÀƒfbÃfƒbŸfbçfff+b¤ƒbf(ƒb—f+b¿bŸbäƒbf ƒb—bÛbŸfb¤ƒbÇb×f+b¼¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÑ•ÍÑ	¥¹…¹•A…åÉ•‘•¹Ñ¥…±Ì¡É•‘•¹Ñ¥…±Ì¤ì(€€€€€€€½¹ÍĞµ•ÍÍ…•Ì€ôì(€€€€€€€€€€€½¹¹•Ñ•è€‹ŠrƒbŸfbŸb«b×bŸfƒfbŸb³b´ƒf#ffb«bŸb´A$ƒf+bÏb«bßf+bäƒfbÇbŸb‡b¤ƒbÏb³f	¥¹…¹”A…ä¸ƒffƒf+f?fffGbÀƒbf(ƒb«b·f#f+fƒf#ffƒf+f?bÛfƒbÇb×f+b¼¸ˆ°(€€€€€€€€€€€¥¹Ù…±¥‘}½¹™¥ÕÉ…Ñ¥½¸è€‹Šjƒ¾â<ƒb£f+bŸfbŸb¨ƒbŸfbÇb£bÜƒbëf+bÄƒffb«ffb§blƒbb¿b»fA$-•äƒf!A$M•É•Ğƒffƒb³b¿f+b¼¸ˆ°(€€€€€€€€€€€¥¹Ù…±¥‘}Í¥¹…ÑÕÉ”è€‹Šv0ƒbÇfbÈƒbŸfb«f#ff+bä€´ÄÀÈÈèƒbŸff A$M•É•Ğƒfbœƒf+bßbŸb£fƒfbÃbœƒbŸff A$-•äƒbëbŸfb£f/bœ¸ƒbŸb·bÃfƒbŸfbÇb£bÜƒf#bbçb¼ƒb—b¿b»bŸfƒbŸfffb«bŸb´ƒf#bŸfbÏbÄƒbŸffbÇb«b£bßf+fƒb£b£bçbÛffbœ¸ˆ°(€€€€€€€€€€€¥¹Ù…±¥‘}Ñ¥µ•ÍÑ…µÀè€‹Š2hƒbÇfbÈƒbŸff#fb¨€´ÄÀÈÄ¼´ÄÄÌÄèƒbÏbŸbçb¤ƒbŸfbÏf+bÇfbÄƒbëf+bÄƒfb«bËbŸffb¤ƒbf ƒfbŸfbÃb¤ƒbŸfbßfb ƒbëf+bÄƒb×b·f+b·b¤¸ƒb·b¿fGb¬ƒf#fb¨ƒbŸfbŸbÏb«bÛbŸfb¤ƒb¯fƒbbçb¼ƒbŸfbŸb»b«b£bŸbÄ¸ˆ°(€€€€€€€€€€€¥¹Ù…±¥‘}…Á¥}­•äè€‹Â~RDƒbÇfbÈƒbŸfffb«bŸb´€´ÈÀÄĞ¼´ÈÀÄÔèƒb«b·ffƒffƒb×b·b¤ƒbŸff A$-•çb0ƒf#b×fbŸb·f+b¤ƒbŸffbÇbŸb‡b§b0ƒf#bçff#bŸf%@ƒbŸffbÏff#b´ƒff(ƒb—bçb¿bŸb¿bŸb¨	¥¹…¹”¸ˆ°(€€€€€€€€€€€É•ÍÑÉ¥Ñ•‘}±½…Ñ¥½¸è€‹ŠnP	¥¹…¹”ƒbbçbŸb¼!QQ@€ĞÔÇb0ƒfbœƒf+bçff(ƒbfƒbŸff#b×f#fƒb—ff$ƒfbÃfƒbŸfb»b¿fb¤ƒfff+fGb¼ƒb£b·bÏb ƒbŸfff#fbä¿bŸfbfff+b¤¸ƒbëbŸfb£f/bœƒf+b«bçffƒb£bçff#bŸfƒb»bÇf#b°ƒbŸfbŸbÏb«bÛbŸfb¤ƒbf ƒbfff+b¤ƒbŸfffbßfb§b0ƒf#ff+bÌƒb£bÇffƒbŸfbçfff+b¤¸ƒfbœƒb«bëf+fGbÄƒbŸfffb«bŸb´ƒfb£fƒbŸfb«b·ffblƒbÇbŸb³bä	¥¹…¹”ƒb£bÓbfƒbfff+b¤ƒb£fb¼ƒbŸfb·bÏbŸb ƒf#ffbßfb¤ƒbŸfbŸb«b×bŸf¸ƒb—bÃbœƒfbŸfb¨ƒbŸfb»b¿fb¤ƒbëf+bÄƒfb«bŸb·b¤ƒfbãbŸff+f/bŸb0ƒbŸbÏb«b»b¿fƒbßbÇf+fb¤ƒb¿fbäƒbb»bÇf$ƒfb«bŸb·b¤ƒf#fbœƒb«b·bŸf#fƒb«b³bŸf#bÈƒbŸfff+f#b¼¸ˆ°(€€€€€€€€€€€Õ¹…ÕÑ¡½É¥é•è€‹Šv0	¥¹…¹”ƒbÇfbØƒffb«bŸb´A$€ ĞÀÄ¤¸ƒb«bfb¼ƒbfƒbŸfffb«bŸb´ƒb×b·f+b´ƒf#bëf+bÄƒffbëf$¸ˆ°(€€€€€€€€€€€™½É‰¥‘‘•¸è€‹Šv0	¥¹…¹”ƒbÇfbØƒbŸfb×fbŸb·f+b¤ƒbf ƒbçff#bŸf%@€ ĞÀÌ¤¸ƒfbçfGfƒfbÇbŸb‡b¤ƒbÏb³fA…äƒffbßb0ƒf#bÇbŸb³bäƒb«ff+f+b¼%@ƒff(	¥¹…¹”¸ˆ°(€€€€€€€€€€€É…Ñ•}±¥µ¥Ñ•è€‹Š>Ì	¥¹…¹”ƒbÇfbØƒbŸfbßfb ƒb£bÏb£b ƒb·b¿fDƒbŸfbŸbÏb«b»b¿bŸf€ ĞÈä¤¸ƒbŸfb«bãbÄƒfff+ff/bœƒb¯fƒbbçb¼ƒbŸfbŸb»b«b£bŸbÄ¸ˆ°(€€€€€€€€€€€Í•ÉÙ¥•}Õ¹…Ù…¥±…‰±”è€‹Šjƒ¾â<ƒb»b¿fb¤	¥¹…¹”ƒbëf+bÄƒfb«bŸb·b¤ƒfb“fb«f/bœ¸ƒbbçb¼ƒbŸfbŸb»b«b£bŸbÄƒfbŸb·ff/bœ¸ˆ°(€€€€€€€€€€€Ñ¥µ•½ÕĞè€‹Š2lƒbŸfb«fb¨ƒfffb¤ƒbŸfbŸb«b×bŸfƒb£f 	¥¹…¹”¸ƒb«b·ffƒffƒbŸb«b×bŸfƒbŸfbŸbÏb«bÛbŸfb¤ƒb¯fƒbbçb¼ƒbŸfbŸb»b«b£bŸbÄ¸ˆ°(€€€€€€€€€€€¹•Ñİ½É­}•ÉÉ½Èè€‹Šjƒ¾â<ƒb«bçbÃbÄƒbŸff#b×f#fƒb—ff$	¥¹…¹”ƒffƒbŸfbŸbÏb«bÛbŸfb¤¸ƒb«b·ffƒffƒbŸb«b×bŸfƒbŸfb—fb«bÇfb¨¿bŸfb³b¿bŸbÄƒbŸffbŸbÇf(ƒb¯fƒbbçb¼ƒbŸfbŸb»b«b£bŸbÄ¸ˆ°(€€€€€€€€€€€¥¹Ù…±¥‘}É•ÍÁ½¹Í”è€‹Šjƒ¾â<ƒf#b×fƒbÇb¼ƒbëf+bÄƒfb«f#fbäƒff	¥¹…¹”¸ƒbÇbŸb³bäƒb×fbŸb·f+bŸb¨A…äƒf#b—bçb¿bŸb¼ƒbŸfffb«bŸb·b0ƒb¯fƒbbçb¼ƒbŸfbŸb»b«b£bŸbÄ¸ˆ°(€€€€€€€ôì(€€€€€€€½¹ÍĞÉ•ÍÕ±ÑQ•áĞ€ôÉ•ÍÕ±Ğ¹ÍÑ…ÑÕÌ€ôôô€‰É•ÅÕ•ÍÑ}É•©•Ñ•ˆ€üƒŠv0	¥¹…¹”ƒbÇfbØƒbŸfbßfb €¡!QQ@€‘íÉ•ÍÕ±Ğ¹¡ÑÑÁMÑ…ÑÕÍô‘íÉ•ÍÕ±Ğ¹‰¥¹…¹•½‘”€üƒb0ƒbÇfbÈ€‘í•Í…Á•!Ñµ°¡É•ÍÕ±Ğ¹‰¥¹…¹•½‘”¥õ€€è€ˆ‰ô¤¸€‘íÉ•ÍÕ±Ğ¹‰¥¹…¹•5•ÍÍ…”€ü€‘í•Í…Á•!Ñµ°¡É•ÍÕ±Ğ¹‰¥¹…¹•5•ÍÍ…”¥ô¸€€è€ˆ‰÷bÇbŸb³bäƒb×fbŸb·f+b¤ƒfbÇbŸb‡b¤ƒbÏb³fA…äƒf#b«ff+f+b¼%@ƒf#f#fb¨ƒbŸffbãbŸf¹€€è€¡µ•ÍÍ…•ÍmÉ•ÍÕ±Ğ¹ÍÑ…ÑÕÍt€üü€‹Šjƒ¾â<ƒb«bçbÃbÄƒbŸb»b«b£bŸbÄƒb£f+bŸfbŸb¨	¥¹…¹”¸ƒffƒf+f?ffbÀƒbf(ƒb—f+b¿bŸbä¸ˆ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~R8ƒfb«f+b³b¤ƒbŸb»b«b£bŸbÄ	¥¹…¹”A…åq¹q¸‘íÉ•ÍÕ±ÑQ•áÑõ€°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}‰…±…¹”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒfbÇbŸb‡b¤ƒbÇb×f+b¼	¥¹…¹”ƒfb«bŸb·b¤ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbÇbŒƒbŸfbÇb×f+b¼ƒffƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞÉ•‘•¹Ñ¥…±Ì€ô…Ñ¥Ù•	¥¹…¹•A…åÉ•‘•¹Ñ¥…±Ì ¤ì(€€€€€€€¥˜€ …É•‘•¹Ñ¥…±Ì¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffbŸb«f+b´	¥¹…¹”ƒbëf+bÄƒfff+bb¤¸ƒbbÛfA$-•äƒf!A$M•É•Ğƒb£b×fbŸb·f+b¤ƒfbÇbŸb‡b¤ƒffbÜƒb¯fƒbbçb¼ƒbŸffb·bŸf#fb¤¸ˆ°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞ¹½Ü€ô…Ñ”¹¹½Ü ¤ì(€€€€€€€¥˜€¡¹½Ü€´±…ÍÑ	¥¹…¹•A…åEÕ•ÉåĞ€ğ€ÌÅ|ÀÀÀ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ìƒb«fƒbŸbÏb«b»b¿bŸfƒbŸb«b×bŸf	¥¹…¹”ƒfb“b»bÇf/bœ¸ƒbŸfb«bãbÄ€ÌÄƒb¯bŸff+b¤ƒb¯fƒbbçb¼ƒbŸffb·bŸf#fb¤¸ˆ°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€±…ÍÑ	¥¹…¹•A…åEÕ•ÉåĞ€ô¹½Üì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ìƒb³bŸbÇf4ƒfbÇbŸb‡b¤ƒbÇb×f+b¼Õ¹‘¥¹œ]…±±•Ğƒff	¥¹…¹—Š˜ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞ‰…±…¹•Ì€ô…İ…¥Ğ•Ñ	¥¹…¹•Õ¹‘¥¹	…±…¹•Ì¡É•‘•¹Ñ¥…±Ì¤ì(€€€€€€€€€€€½¹ÍĞÙ¥Í¥‰±”€ô‰…±…¹•Ì¹™¥±Ñ•È¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹™É•”¤€„ôô€Àñğ9Õµ‰•È¡¥Ñ•´¹±½­•¤€„ôô€À¤ì(€€€€€€€€€€€½¹ÍĞ±¥¹•Ì€ôÙ¥Í¥‰±”¹±•¹Ñ (€€€€€€€€€€€€€€€€üÙ¥Í¥‰±”¹µ…À¡¥Ñ•´€ôøƒŠˆ€ñˆø‘í•Í…Á•!Ñµ°¡¥Ñ•´¹…ÍÍ•Ğ¥ôğ½ˆøèƒfb«bŸb´€‘í•Í…Á•!Ñµ°¡¥Ñ•´¹™É•”¥ôğƒffff€‘í•Í…Á•!Ñµ°¡¥Ñ•´¹±½­•¥õ€¤¹©½¥¸ ‰q¸ˆ¤(€€€€€€€€€€€€€€€€è€‹fbœƒf+f#b³b¼ƒbÇb×f+b¼ƒbãbŸfbÄƒff(Õ¹‘¥¹œ]…±±•Ğ¸ˆì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒbÇb×f+b¼	¥¹…¹”A…ä€¼Õ¹‘¥¹œ]…±±•Ñq¹q¸‘í±¥¹•Íõq¹q»Šç¾â<ƒfbÃbœƒbÇb×f+b¼	¥¹…¹”ƒbŸfb»bŸbÇb³f+b0ƒf#ff+bÌƒbÇb×f+b¼ƒbŸffbÏb«b»b¿ff+fƒb¿bŸb»fƒbŸfb£f#b¨¹€°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹ÍĞ™…¥±ÕÉ”€ô±…ÍÍ¥™åAÉ½Ù¥‘•ÉÉÉ½È¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹ÍĞ‘•Ñ…¥°€ô™…¥±ÕÉ”¹ÍÑ…ÑÕÌ€ôôô€‰…•ÍÍ}‘•¹¥•ˆ€ü€‹b«b·ffƒffƒb×fbŸb·f+b¤ƒfbÇbŸb‡b¤ƒbŸfbÇb×f+b¼ƒbf ƒff+f#b¼%@¸ˆ€è™…¥±ÕÉ”¹ÍÑ…ÑÕÌ€ôôô€‰É•ÍÑÉ¥Ñ•‘}±½…Ñ¥½¸ˆ€ü€‹bŸff#b×f#fƒfff+fGb¼ƒb·bÏb ƒffbßfb¤ƒbŸfbŸbÏb«bÛbŸfb¤¸ˆ€è™…¥±ÕÉ”¹ÍÑ…ÑÕÌ€ôôô€‰É…Ñ•}±¥µ¥Ñ•ˆ€ü€‹bŸfb«bãbÄƒfff+ff/bœƒb£bÏb£b ƒb·b¼ƒbŸfbßfb£bŸb¨¸ˆ€è€‹b«bçbÃbÄƒfbÇbŸb‡b¤ƒbÇb×f+b¼	¥¹…¹”ƒb·bŸff+f/bœ¸ˆì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0€‘í‘•Ñ…¥±õq¹q»ffƒf+b«fƒbçbÇbØƒbf(ƒffb«bŸb´ƒbf ƒbÏbÄ¹€°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}ÍÑ…ÑÕÌˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒfb·bÔƒb»b¿fb¤	¥¹…¹”ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb·bÔƒbŸfb»b¿fb¤ƒffƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒffbÜ¸ˆ°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ìƒb³bŸbÇf4ƒfb·bÔƒb·bŸfb¤ƒb»b¿fb¤	¥¹…¹—Š˜ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÑ•ÍÑ	¥¹…¹•M•ÉÙ¥•MÑ…ÑÕÌ ¤ì(€€€€€€€€€€€½¹ÍĞµ•ÍÍ…”€ôÉ•ÍÕ±Ğ¹ÍÑ…ÑÕÌ€ôôô€À(€€€€€€€€€€€€€€€€ü€‹Šrƒb»b¿fb¤	¥¹…¹”ƒb«bçffƒb·bŸff+f/bœƒf#f+fffƒbŸff#b×f#fƒb—ff+fbœƒffƒbŸfbŸbÏb«bÛbŸfb¤¸ˆ(€€€€€€€€€€€€€€€€èƒŠjƒ¾â<ƒb»b¿fb¤	¥¹…¹”ƒbÇb¿fGb¨ƒb£b·bŸfb¤ƒbëf+bÄƒbßb£f+bçf+b¤€ ‘íÉ•ÍÕ±Ğ¹ÍÑ…ÑÕÍô¤¸‘íÉ•ÍÕ±Ğ¹µÍœ€üq¸‘í•Í…Á•!Ñµ°¡É•ÍÕ±Ğ¹µÍœ¥õ€€è€ˆ‰õ€ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N„ƒb·bŸfb¤ƒb»b¿fb¤	¥¹…¹•q¹q¸‘íµ•ÍÍ…•õq¹q»Šç¾â<ƒfbÃbœƒbŸffb·bÔƒf+b»b«b£bÄƒbŸfb»b¿fb¤ƒffbßb0ƒf#fbœƒf+fb·bÔA$-•äƒf#fbœƒf+fbÇbŒƒbŸfbÇb×f+b¼¹€°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹ÍĞ™…¥±ÕÉ”€ô±…ÍÍ¥™åAÉ½Ù¥‘•ÉÉÉ½È¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹ÍĞ‘•Ñ…¥°€ô™…¥±ÕÉ”¹ÍÑ…ÑÕÌ€ôôô€‰É•ÍÑÉ¥Ñ•‘}±½…Ñ¥½¸ˆ€ü€‹ŠnPƒbŸff#b×f#fƒfff+fGb¼ƒffƒffbßfb¤ƒbŸfbŸbÏb«bÛbŸfb¤¸ˆ€è™…¥±ÕÉ”¹ÍÑ…ÑÕÌ€ôôô€‰Ñ¥µ•½ÕĞˆ€ü€‹Š2lƒbŸfb«fb¨ƒfffb¤ƒbŸfbŸb«b×bŸf¸ˆ€è€‹Šv0ƒfbœƒf+fffƒbŸff#b×f#fƒb—ff$ƒb»b¿fb¤	¥¹…¹”ƒb·bŸff+f/bœ¸ˆì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N„ƒb·bŸfb¤ƒb»b¿fb¤	¥¹…¹•q¹q¸‘í‘•Ñ…¥±õq¹q»ffƒf+b«fƒb«bëf+f+bÄƒbf(ƒb—bçb¿bŸb¼ƒbf ƒb«fff+bÀƒbf(ƒbçfff+b¤¹€°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb—bçb¿bŸb¼ƒffbŸb«f+b´	¥¹…¹”ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡¡…Ñ%€„ôôÕÍ•É%¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒb¯fƒbbçb¼ƒfb·bŸf#fb¤ƒbÇb£bÜ	¥¹…¹—blƒfbœƒb«f?b¿b»fƒbŸfffbŸb«f+b´ƒff(ƒfb³ff#bçb¤¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…Á¥}­•äˆ°…Á¥-•äè€ˆˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R@ƒb—bÛbŸfb¤ƒffbŸb«f+b´	¥¹…¹”A…äƒffb«b·ffƒbŸfb«ffbŸb›f)q¹q»bbÇbÏf	¥¹…¹”A$-•äƒbŸfb‹fƒffbÔƒff(ƒfbÃfƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤¸ƒf+b·b«bŸb°ƒbŸfb£f#b¨ƒb×fbŸb·f+b¤ƒfbÇbŸb‡b¤ƒbÏb³fA…äƒffbÜƒffb«b·ffƒffƒbÇffƒbŸfbçfff+b§blƒfbœƒb«bÏb«b»b¿fƒffb«bŸb·f/bœƒf+b«f+b´ƒbŸfbÏb·b ƒbf ƒbŸfb«b¿bŸf#f¸ƒbÏf+b·bÃfƒbŸfb£f#b¨ƒbÇbÏbŸfb¤ƒbŸfb—b¿b»bŸfƒb«ffbŸb›f+f/bœƒfb¿bÄƒbŸfb—ffbŸfb0ƒf#ffƒf+bçbÇbØƒbŸfffb«bŸb´ƒbf ƒf+bÇbÏffƒb—ff$ƒffbŸb¤¹q¹q»f+ffffƒbŸfb—fbëbŸb„ƒb£bËbÄƒbŸfb—fbëbŸb„ƒbf ƒb£bŸfbfbÄ€½…¹•°¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}…¹•°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒfbÃbœƒbŸfb—bçb¿bŸb¼ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€¡Í•ÍÍ¥½¸¤Í•ÍÍ¥½¸¹…Á¥-•ä€ô€ˆˆì(€€€€€€€‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—fbëbŸb„ƒb—b¿b»bŸfƒffbŸb«f+b´	¥¹…¹”ƒf#b·bÃfƒbŸfb£f+bŸfbŸb¨ƒbŸffb“fb«b¤ƒffƒbŸfb³fbÏb¤¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…åµ•¹Ñ}…½Õ¹Ñ}‰¥¹…¹•}‘•±•Ñ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€ …¥Í=İ¹•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~RHƒb·bÃfƒffbŸb«f+b´	¥¹…¹”ƒfb«bŸb´ƒffbŸffƒbŸfb£f#b¨ƒffbÜ¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€‘•±•Ñ”ÍÑ½É”¹‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í¹ÉåÁÑ•ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~^Dƒb«fƒb·bÃfƒbŸfffbŸb«f+b´ƒbŸffb·ff#bãb¤ƒffƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤¸‘íMÑÉ¥¹œ¡ÁÉ½•ÍÌ¹•¹Ø¹	%99}A%}-d€üü€ˆˆ¤¹ÑÉ¥´ ¤€˜˜MÑÉ¥¹œ¡ÁÉ½•ÍÌ¹•¹Ø¹	%99}A%}MIP€üü€ˆˆ¤¹ÑÉ¥´ ¤€ü€‰q¹q»fbœƒbËbŸfb¨ƒffbŸb«f+b´ƒbŸfbŸbÏb«bÛbŸfb¤ƒffbçfGfb¤ƒb—fƒfbŸfb¨ƒfbÛb£f#bßb¤¸ˆ€è€‰q¹q»bb×b£b´ƒbŸfb«b·ffƒbŸfb‹ff(ƒbëf+bÄƒffbçfGfƒb·b«f$ƒb—bÛbŸfb¤ƒffbŸb«f+b´ƒb³b¿f+b¿b¤¸‰õ€°‰¥¹…¹•A…åÉ•‘•¹Ñ¥…±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Á…åµ•¹Ñ}…½Õ¹Ñ}•‘¥Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ­•ä€ô‘…Ñ„¹É•Á±…” ‰Á…åµ•¹Ñ}…½Õ¹Ñ}•‘¥Ñ|ˆ°€ˆˆ¤ì(€€€€€€€½¹ÍĞÙ…±¥€ô=‰©•Ğ¹¡…Í=İ¸¡­ÕÉ…¥µ¥½Õ¹ÑÌ°­•ä¤ñğ=‰©•Ğ¹¡…Í=İ¸¡Á…åµ•¹Ñ½µµ½¹½Õ¹ÑÌ°­•ä¤ì(€€€€€€€¥˜€ …Ù…±¥¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb·bÏbŸb ƒbëf+bÄƒfbçbÇf#f¸ˆ°Á…åµ•¹Ñ½Õ¹ÑÍ‘µ¥¹-•å‰½…É¡ÕÍ•É%¤¤ì(€€€€€€€Á…åµ•¹Ñ½Õ¹Ñ‘¥ÑM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­•äô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠr?¾â<ƒbbÇbÏfƒbŸfbÇffƒbŸfb³b¿f+b¼ƒffb·bÏbŸb l‘í­•åõtƒffbÜ¹q¹q»bŸfff+fb¤ƒbŸfb·bŸff+b¤è€ñ½‘”ø‘í=‰©•Ğ¹¡…Í=İ¸¡­ÕÉ…¥µ¥½Õ¹ÑÌ°­•ä¤€ü­ÕÉ…¥µ¥½Õ¹ÑÍm­•åt€èÁ…åµ•¹Ñ½µµ½¹½Õ¹ÑÍm­•åuôğ½½‘”ù€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäˆ°…±±‰…­}‘…Ñ„è€‰Á…åµ•¹Ñ}…½Õ¹ÑÍ}…‘µ¥¸ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¥¹}µ•¹Õ}Í•Ñ¥½¹Í}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~¤ƒb—b¿bŸbÇb¤ƒbbËbÇbŸbÄƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ƒffbİq¹q»fbÃbœƒbŸfb«b·ffƒf+f#ffƒbf ƒf+bÓbëfGfƒbbËbÇbŸbÄƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ƒffbÜ¹q»fbœƒf+b“b¯bÄƒbçff$ƒbŸfb»b¿fbŸb¨ƒbŸffbÇb¿f+b¤ƒbf ƒb»b¿fbŸb¨ƒbŸffbËf#fGb¿f+fƒbf ƒbŸfbfbÏbŸfƒbŸfb¿bŸb»ff+b¤¹q¹q»fbÏfƒbb¿f#bŸb¨ƒbŸfb£bÇfb³b¤ƒf+b£ff$ƒffb«f#b·f/bœƒb¿bŸb›ff/bŸb0ƒf#f+bçbÇbØƒ
¯fbœƒb«f#b³b¼ƒb»b¿fbŸb«
ìƒb—ff$ƒbfƒb«f?bÛbŸfƒbŸfbb¿f#bŸb¨ƒbf ƒb«f?bËbŸff;fƒb»b¿fbŸb¨ƒbŸffbËf#fGb¼¹q»ŠrƒbŸfbËbÄƒbãbŸfbÄƒf#f+bçffq»Š>ÌƒbŸfbËbÄƒbŸffb«f#ffƒf+bãfbÄƒffƒb—bÓbçbŸbÄƒ
¯bÏf+fb«b´ƒfbÇf+b£f/bŸ
ì¹q¹q»f+b«fƒb·fbàƒbŸfb«bëf+f+bÇbŸb¨ƒb«ffbŸb›f+f/bœƒff(ƒfbŸbçb¿b¤ƒbŸfb£f+bŸfbŸb¨¸ˆ°µ…¥¹5•¹ÕM•Ñ¥½¹Í‘µ¥¹-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¥¹}µ•¹Õ}Í•Ñ¥½¹}Ñ½±•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô‘…Ñ„¹É•Á±…” ‰µ…¥¹}µ•¹Õ}Í•Ñ¥½¹}Ñ½±•|ˆ°€ˆˆ¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡µ…¥¹5•¹Õ•™…Õ±ÑÌ°¥¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbÏfƒbëf+bÄƒfbçbÇf#f¸ˆ°µ…¥¹5•¹ÕM•Ñ¥½¹Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€¥˜€¡¥€ôôô€‰µ…¥¹}Ñ½½±Ìˆ¤ì(€€€€€€€€€€€ÍÑ½É”¹µ…¥¹5•¹ÕM•Ñ¥½¹Ím¥‘t€ôÑÉÕ”ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠrƒfbÏfƒbb¿f#bŸb¨ƒbŸfb£bÇfb³b¤ƒfb«bŸb´ƒb¿bŸb›ff/bœ¸ƒb—bÃbœƒffƒb«f?bÛfƒb»b¿fbŸb¨ƒb£bçb¿b0ƒbÏf+fb«b´ƒbŸffbÏfƒf#f+bçbÇbØƒbÇbÏbŸfb¤ƒb«ff+b¼ƒb£bçb¿fƒf#b³f#b¼ƒb»b¿fbŸb¨¸ˆ°µ…¥¹5•¹ÕM•Ñ¥½¹Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€ÍÑ½É”¹µ…¥¹5•¹ÕM•Ñ¥½¹Ím¥‘t€ô€…µ…¥¹5•¹Õ¹…‰±•¡¥¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«f€‘íµ…¥¹5•¹Õ¹…‰±•¡¥¤€ü€‹b«bÓbëf+fˆ€è€‹b—f+fbŸf‰ôƒfbÏfƒ
¬‘í‰ÕÑÑ½¹1…‰•°¡¥¥÷
ì¹q¸‘íµ…¥¹5•¹Õ¹…‰±•¡¥¤€ü€‹bÏf+bãfbÄƒbŸfb‹fƒff(ƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤¸ˆ€è€‹bÏf+bãfbÄƒfffbÏb«b»b¿fƒb—bÓbçbŸbÄƒfbÇb«b ƒb£bffƒbÏf+fb«b´ƒfbÇf+b£f/bœ¸‰õ€°µ…¥¹5•¹ÕM•Ñ¥½¹Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‰ÕÑÑ½¹}ÍÑå±•}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~: ƒbff#bŸfƒbbËbÇbŸbÄƒb«f+ff+b³bÇbŸfq¹q»bŸfff#fƒbŸfbçbŸfƒbŸfb·bŸff(è€‘í‰ÕÑÑ½¹MÑå±•1…‰•±ÍmÍÑ½É”¹‰ÕÑÑ½¹MÑå±”ñğ€‰‘•™…Õ±Ğ‰uõq¹q»bŸb»b«bÄƒff#ff/bœƒbŸfb«bÇbŸbÛf+f/bœƒfb£ff+b¤ƒbŸfbbËbÇbŸbÄ¸ƒf#f+ffffƒb«bçf+f+fƒff#fƒfbÏb«ffƒfbf(ƒbËbÄƒbçb£bÄƒ
¯b«bçb¿f+fƒbbÏfbŸb„ƒf#b—f+ff#b³f+bŸb¨ƒbŸfbbËbÇbŸbÇ
ìƒb¯fƒbŸb»b«f+bŸbÄƒbŸfbËbÄƒf#
¯b«bëf+f+bÄƒff#fƒfbÃbœƒbŸfbËbÇ
ì¸ƒbŸfbff#bŸfƒbŸffb«bŸb·b¤ƒf+b·b¿b¿fbœƒb«f+ff+b³bÇbŸfblƒfbœƒf+b¿bçfƒff#f!`ƒfb»b×bÔ¹€°‰ÕÑÑ½¹MÑå±•¡½¥•-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}ÍÑå±•}Í•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•±•Ñ•‘MÑå±”€ô‘…Ñ„¹Í±¥” ‰‰ÕÑÑ½¹}ÍÑå±•}Í•Ñ|ˆ¹±•¹Ñ ¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡‰ÕÑÑ½¹MÑå±•1…‰•±Ì°Í•±•Ñ•‘MÑå±”¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfff#fƒbëf+bÄƒfbçbÇf#f¸ˆ°‰ÕÑÑ½¹MÑå±•¡½¥•-•å‰½…É ¤¤ì(€€€€€€€ÍÑ½É”¹‰ÕÑÑ½¹MÑå±”€ôÍ•±•Ñ•‘MÑå±”€ôôô€‰‘•™…Õ±Ğˆ€ü€ˆˆ€èÍ•±•Ñ•‘MÑå±”ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·fbàƒff#fƒbŸfbbËbÇbŸbÄè€‘í‰ÕÑÑ½¹MÑå±•1…‰•±ÍmÍ•±•Ñ•‘MÑå±•uô¹q¹q»bÏf+bãfbÄƒbŸfff#fƒbçff$ƒbŸfbbËbÇbŸbÄƒbŸfb«f(ƒf+bÇbÏffbœƒbŸfb£f#b¨ƒbf ƒf+b·b¿fGb¯fbœƒffƒbŸfb‹fƒfb×bŸbçb¿f/bœ¹€°‰ÕÑÑ½¹MÑå±•¡½¥•-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÍÕ‰}‰ÕÑÑ½¹}ÍÑå±•Í}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~: ƒbff#bŸfƒbŸfbbËbÇbŸbÄƒbŸffbÇbçf+b¥q¹q»bŸb»b«bÄƒff#bäƒbŸfbËbÄƒbŸfbÃf(ƒb«bÇf+b¼ƒb«bëf+f+bÄƒff#ff¸ƒffƒff#bäƒf+fffƒb«b»b×f+b×fƒb£bÓffƒfbÏb«ffblƒf#bŸb»b«f+bŸbÄƒ
¯bŸbÏb«b»b¿fƒbŸfff#fƒbŸfbçbŸf
ìƒf+fbëf(ƒb«b»b×f+b×f¸ˆ°ÍÕ‰	ÕÑÑ½¹MÑå±•Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÍÕ‰}‰ÕÑÑ½¹}ÍÑå±•}Í•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ…ÉÑÌ€ô‘…Ñ„¹Í±¥” ‰ÍÕ‰}‰ÕÑÑ½¹}ÍÑå±•}Í•Ñ|ˆ¹±•¹Ñ ¤¹ÍÁ±¥Ğ ‰|ˆ¤ì(€€€€€€€½¹ÍĞÍ•±•Ñ•‘MÑå±”€ôÁ…ÉÑÌ¹Á½À ¤ì(€€€€€€€½¹ÍĞ…Ñ•½Éä€ôÁ…ÉÑÌ¹©½¥¸ ‰|ˆ¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡ÍÕ‰	ÕÑÑ½¹…Ñ•½Éå1…‰•±Ì°…Ñ•½Éä¤ñğ€…=‰©•Ğ¹¡…Í=İ¸¡‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±Ì°Í•±•Ñ•‘MÑå±”¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒff#bäƒbŸfbËbÄƒbf ƒbŸfff#fƒbëf+bÄƒfbçbÇf#f¸ˆ°ÍÕ‰	ÕÑÑ½¹MÑå±•Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€¥˜€¡Í•±•Ñ•‘MÑå±”€ôôô€‰¥¹¡•É¥Ğˆ¤‘•±•Ñ”ÍÑ½É”¹ÍÕ‰	ÕÑÑ½¹MÑå±•Ím…Ñ•½Éåtì(€€€€€€€•±Í”ÍÑ½É”¹ÍÕ‰	ÕÑÑ½¹MÑå±•Ím…Ñ•½Éåt€ôÍ•±•Ñ•‘MÑå±”ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€½¹ÍĞÍ•±•Ñ•‘1…‰•°€ô‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±ÍmÍ•±•Ñ•‘MÑå±•tì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·fbàƒff#fƒ
¬‘íÍÕ‰	ÕÑÑ½¹…Ñ•½Éå1…‰•±Ím…Ñ•½Éåu÷
ìè€‘íÍ•±•Ñ•‘1…‰•±ô¹€°ÍÕ‰	ÕÑÑ½¹MÑå±•¡½¥•-•å‰½…É¡…Ñ•½Éä¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÍÕ‰}‰ÕÑÑ½¹}ÍÑå±•}…Ñ•½Éå|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ…Ñ•½Éä€ô‘…Ñ„¹Í±¥” ‰ÍÕ‰}‰ÕÑÑ½¹}ÍÑå±•}…Ñ•½Éå|ˆ¹±•¹Ñ ¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡ÍÕ‰	ÕÑÑ½¹…Ñ•½Éå1…‰•±Ì°…Ñ•½Éä¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒff#bäƒbŸfbËbÄƒbëf+bÄƒfbçbÇf#f¸ˆ°ÍÕ‰	ÕÑÑ½¹MÑå±•Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞÍÑå±”€ôÍÑ½É”¹ÍÕ‰	ÕÑÑ½¹MÑå±•Ím…Ñ•½Éåt€üü€‰¥¹¡•É¥Ğˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~: €‘íÍÕ‰	ÕÑÑ½¹…Ñ•½Éå1…‰•±Ím…Ñ•½Éåuõq¹q»bŸfff#fƒbŸfb·bŸff(è€‘í‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±ÍmÍÑå±•t€üü‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±Ì¹¥¹¡•É¥Ñõq¹q»bŸb»b«bÄƒbŸfff#f¹€°ÍÕ‰	ÕÑÑ½¹MÑå±•¡½¥•-•å‰½…É¡…Ñ•½Éä¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÕÍ•É}‰ÕÑÑ½¹}½±½ÉÍ}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~: ƒbff#bŸfƒbbËbÇbŸbÄƒf#bŸb³fb¤ƒbŸffbÏb«b»b¿fq¹q»bŸb»b«bÄƒbŸffbÏfb0ƒb¯fƒbŸb»b«bÄƒbŸfbËbÄƒf#bŸfff#fƒfb£bŸbÓbÇb¤ƒffƒff#bŸb›fƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤¸ƒffƒf+bãfbÄƒbËbÄƒbf ƒb»f+bŸbÄƒbff#bŸfƒff(ƒf#bŸb³fb¤ƒbŸffbÏb«b»b¿f¸ˆ°ÕÍ•É	ÕÑÑ½¹½±½ÉM•Ñ¥½¹Í-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÕÍ•É}‰ÕÑÑ½¹}½±½É}Í•Ñ¥½¹|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•Ñ¥½¸€ô‘…Ñ„¹Í±¥” ‰ÕÍ•É}‰ÕÑÑ½¹}½±½É}Í•Ñ¥½¹|ˆ¹±•¹Ñ ¤ì(€€€€€€€½¹ÍĞÁÉ•Ù¥•Ü€ôÕÍ•É	ÕÑÑ½¹½±½ÉAÉ•Ù¥•Ü¡Í•Ñ¥½¸°ÕÍ•É%¤ì(€€€€€€€¥˜€ …ÁÉ•Ù¥•Ü¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfbÏfƒbŸfbff#bŸfƒbëf+bÄƒfbçbÇf#f¸ˆ°ÕÍ•É	ÕÑÑ½¹½±½ÉM•Ñ¥½¹Í-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞÍÉ••¸€ô‰ÕÑÑ½¹MÉ••¹•™¥¹¥Ñ¥½¸¡ÁÉ•Ù¥•Ü¹­•å‰½…É°ÁÉ•Ù¥•Ü¹Ñ•áĞ¤ì(€€€€€€€¥˜€ …ÍÉ••¸¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfbœƒb«f#b³b¼ƒbbËbÇbŸbÄƒfbŸb£fb¤ƒffb«ff#f+fƒff(ƒfbÃbœƒbŸffbÏf¸ˆ°ÕÍ•É	ÕÑÑ½¹½±½ÉM•Ñ¥½¹Í-•å‰½…É ¤¤ì(€€€€€€€¥˜€¡Í•Ñ¥½¸€ôôô€‰É•¡…É”ˆ¤ì(€€€€€€€€€€€‰ÕÑÑ½¹MÉ••¹A¥­•É%¹‘¥•Ì¹Í•Ğ¡ÍÉ••¸¹¥°ÍÉ••¸¹‰ÕÑÑ½¹Ì¹™¥±Ñ•È¡‰ÕÑÑ½¸€ôø‰ÕÑÑ½¸¹¥‘•¹Ñ¥Ñä€ôôô€‰É•¡…É•}¡•±Àˆñğ‰ÕÑÑ½¸¹¥‘•¹Ñ¥Ñä€ôôô€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆ¤¹µ…À¡‰ÕÑÑ½¸€ôø‰ÕÑÑ½¸¹¥¹‘•à¤¤ì(€€€€€€€ô•±Í”ì(€€€€€€€€€€€‰ÕÑÑ½¹MÉ••¹A¥­•É%¹‘¥•Ì¹‘•±•Ñ”¡ÍÉ••¸¹¥¤ì(€€€€€€€ô(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~: €‘íÕÍ•É	ÕÑÑ½¹½±½ÉM•Ñ¥½¹1…‰•±ÍmÍ•Ñ¥½¹uõq¹q»bŸb»b«bÄƒbŸfbËbÄƒbŸfbÃf(ƒb«bÇf+b¼ƒb«bëf+f+bÄƒff#ff¸ƒb«bãfbÄƒbŸfbbËbÇbŸbÄƒb£ffbÌƒb«bÇb«f+b£fbœƒff(ƒf#bŸb³fb¤ƒbŸffbÏb«b»b¿fb0ƒf#f+fffƒb«bëf+f+bÄƒff#fƒffƒbËbÄƒfffbÇb¿f/bœ¸ƒfbÃfƒbŸffbŸb›fb¤ƒb»bŸb×b¤ƒb£ff#b·b¤ƒbŸfb—b¿bŸbÇb¤¹€°‰ÕÑÑ½¹MÉ••¹½±½É1¥ÍÑ-•å‰½…É¡ÍÉ••¸¹¥¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}ÍÉ••¹}½Á•¹|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍÉ••¹%€ô‘…Ñ„¹Í±¥” ‰‰ÕÑÑ½¹}ÍÉ••¹}½Á•¹|ˆ¹±•¹Ñ ¤ì(€€€€€€€¥˜€ „½ym„µ˜À´åuìÄÁô¼¹Ñ•ÍĞ¡ÍÉ••¹%¤ñğ€…‰ÕÑÑ½¹MÉ••¹…Ñ…±½œ¹¡…Ì¡ÍÉ••¹%¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb×fbŸb·f+b¤ƒfbŸb›fb¤ƒbŸfbbËbÇbŸbÄ¸ƒbŸfb«b´ƒ
¯bff#bŸfƒbbËbÇbŸbÄƒf#bŸb³fb¤ƒbŸffbÏb«b»b¿f
ìƒffƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ƒfb³b¿b¿f/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~: ƒbŸb»b«bÄƒbŸfbËbÄƒbŸfbÃf(ƒb«bÇf+b¼ƒb«bëf+f+bÄƒff#ffƒff(ƒfbÃfƒbŸffbŸb›fb¤¸ƒff#fƒffƒbËbÄƒfbÏb«ffƒbçfƒb£ff+b¤ƒbŸfff#bŸb›f¸ˆ°‰ÕÑÑ½¹MÉ••¹½±½É1¥ÍÑ-•å‰½…É¡ÍÉ••¹%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}ÍÉ••¹}Á…•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ…ÉÑÌ€ô‘…Ñ„¹Í±¥” ‰‰ÕÑÑ½¹}ÍÉ••¹}Á…•|ˆ¹±•¹Ñ ¤¹ÍÁ±¥Ğ ‰|ˆ¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡Á…ÉÑÌ¹Á½À ¤¤ì(€€€€€€€½¹ÍĞÍÉ••¹%€ôÁ…ÉÑÌ¹©½¥¸ ‰|ˆ¤ì(€€€€€€€¥˜€ „½ym„µ˜À´åuìÄÁô¼¹Ñ•ÍĞ¡ÍÉ••¹%¤ñğ€…‰ÕÑÑ½¹MÉ••¹…Ñ…±½œ¹¡…Ì¡ÍÉ••¹%¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb×fbŸb·f+b¤ƒfbŸb›fb¤ƒbŸfbbËbÇbŸbÄ¸ƒbŸfb«b·fbœƒffƒbŸffbÏfƒfbÇb¤ƒbb»bÇf$¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~: ƒbŸb»b«bÄƒbŸfbËbÄƒbŸfbÃf(ƒb«bÇf+b¼ƒb«bëf+f+bÄƒff#ffƒff(ƒfbÃfƒbŸffbŸb›fb¤¸ˆ°‰ÕÑÑ½¹MÉ••¹½±½É1¥ÍÑ-•å‰½…É¡ÍÉ••¹%°Á…”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}ÍÉ••¹}¥Ñ•µ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ…ÉÑÌ€ô‘…Ñ„¹Í±¥” ‰‰ÕÑÑ½¹}ÍÉ••¹}¥Ñ•µ|ˆ¹±•¹Ñ ¤¹ÍÁ±¥Ğ ‰|ˆ¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ô9Õµ‰•È¡Á…ÉÑÌ¹Á½À ¤¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡Á…ÉÑÌ¹Á½À ¤¤ì(€€€€€€€½¹ÍĞÍÉ••¹%€ôÁ…ÉÑÌ¹©½¥¸ ‰|ˆ¤ì(€€€€€€€½¹ÍĞ‰ÕÑÑ½¸€ô‰ÕÑÑ½¹MÉ••¹…Ñ…±½œ¹•Ğ¡ÍÉ••¹%¤ü¹‰ÕÑÑ½¹Ím¥¹‘•átì(€€€€€€€¥˜€ …‰ÕÑÑ½¸ñğ€…9Õµ‰•È¹¥Í%¹Ñ••È¡Á…”¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffƒbbçb¼ƒbb³b¼ƒfbÃbœƒbŸfbËbÄ¸ƒbŸfb«b´ƒbŸffbÏfƒfbÇb¤ƒbb»bÇf$¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€€€€€½¹ÍĞÍ•±•Ñ•€ôÍÑ½É”¹‰ÕÑÑ½¹MÉ••¹½±½ÉÌü¹mÍÉ••¹%‘tü¹m¥¹‘•át€üü€‰¥¹¡•É¥Ğˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~: ƒff#fƒfbÃbœƒbŸfbËbÄƒffbİq¹q¸‘í‰ÕÑÑ½¸¹±…‰•±õq¹q»bŸfff#fƒbŸfb·bŸff(è€‘í‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±ÍmÍ•±•Ñ•‘t€üü‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±Ì¹¥¹¡•É¥Ñõ€°‰ÕÑÑ½¹MÉ••¹MÑå±•-•å‰½…É¡ÍÉ••¹%°Á…”°¥¹‘•à¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}ÍÉ••¹}Í•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ…ÉÑÌ€ô‘…Ñ„¹Í±¥” ‰‰ÕÑÑ½¹}ÍÉ••¹}Í•Ñ|ˆ¹±•¹Ñ ¤¹ÍÁ±¥Ğ ‰|ˆ¤ì(€€€€€€€½¹ÍĞÍÑå±”€ôÁ…ÉÑÌ¹Á½À ¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ô9Õµ‰•È¡Á…ÉÑÌ¹Á½À ¤¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡Á…ÉÑÌ¹Á½À ¤¤ì(€€€€€€€½¹ÍĞÍÉ••¹%€ôÁ…ÉÑÌ¹©½¥¸ ‰|ˆ¤ì(€€€€€€€½¹ÍĞ‰ÕÑÑ½¸€ô‰ÕÑÑ½¹MÉ••¹…Ñ…±½œ¹•Ğ¡ÍÉ••¹%¤ü¹‰ÕÑÑ½¹Ím¥¹‘•átì(€€€€€€€¥˜€ …‰ÕÑÑ½¸ñğ€…9Õµ‰•È¹¥Í%¹Ñ••È¡Á…”¤ñğ€…=‰©•Ğ¹¡…Í=İ¸¡‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±Ì°ÍÑå±”¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbËbÄƒbf ƒbŸfff#fƒbëf+bÄƒfbçbÇf#f¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€€€€€¥˜€¡ÍÑå±”€ôôô€‰¥¹¡•É¥Ğˆ¤ì(€€€€€€€€€€€¥˜€¡ÍÑ½É”¹‰ÕÑÑ½¹MÉ••¹½±½ÉÍmÍÉ••¹%‘t¤ì(€€€€€€€€€€€€€€€‘•±•Ñ”ÍÑ½É”¹‰ÕÑÑ½¹MÉ••¹½±½ÉÍmÍÉ••¹%‘um¥¹‘•átì(€€€€€€€€€€€€€€€¥˜€ …=‰©•Ğ¹­•åÌ¡ÍÑ½É”¹‰ÕÑÑ½¹MÉ••¹½±½ÉÍmÍÉ••¹%‘t¤¹±•¹Ñ ¤‘•±•Ñ”ÍÑ½É”¹‰ÕÑÑ½¹MÉ••¹½±½ÉÍmÍÉ••¹%‘tì(€€€€€€€€€€€ô(€€€€€€€ô•±Í”ì(€€€€€€€€€€€ÍÑ½É”¹‰ÕÑÑ½¹MÉ••¹½±½ÉÍmÍÉ••¹%‘t€üüôíôì(€€€€€€€€€€€ÍÑ½É”¹‰ÕÑÑ½¹MÉ••¹½±½ÉÍmÍÉ••¹%‘um¥¹‘•át€ôÍÑå±”ì(€€€€€€€ô(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·fbàƒff#fƒfbÃbœƒbŸfbËbÄƒffbÜéq¸‘í‰ÕÑÑ½¸¹±…‰•±õq¹q¸‘í‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±ÍmÍÑå±•uõ€°‰ÕÑÑ½¹MÉ••¹MÑå±•-•å‰½…É¡ÍÉ••¹%°Á…”°¥¹‘•à¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}½±½É}Í•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ…ÉÑÌ€ô‘…Ñ„¹Í±¥” ‰‰ÕÑÑ½¹}½±½É}Í•Ñ|ˆ¹±•¹Ñ ¤¹ÍÁ±¥Ğ ‰|ˆ¤ì(€€€€€€€½¹ÍĞÍ•±•Ñ•‘MÑå±”€ôÁ…ÉÑÌ¹Á½À ¤ì(€€€€€€€½¹ÍĞ¥€ôÁ…ÉÑÌ¹©½¥¸ ‰|ˆ¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡‰ÕÑÑ½¹•™…Õ±ÑÌ°¥¤ñğ€…=‰©•Ğ¹¡…Í=İ¸¡‰ÕÑÑ½¹%¹‘¥Ù¥‘Õ…±MÑå±•1…‰•±Ì°Í•±•Ñ•‘MÑå±”¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbËbÄƒbf ƒbŸfff#fƒbëf+bÄƒfbçbÇf#f¸ˆ°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€¥˜€¡Í•±•Ñ•‘MÑå±”€ôôô€‰¥¹¡•É¥Ğˆ¤‘•±•Ñ”ÍÑ½É”¹‰ÕÑÑ½¹MÑå±•Ím¥‘tì(€€€€€€€•±Í”ÍÑ½É”¹‰ÕÑÑ½¹MÑå±•Ím¥‘t€ôÍ•±•Ñ•‘MÑå±”ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€½¹ÍĞ•™™•Ñ¥Ù•MÑå±”€ôÍÑ½É”¹‰ÕÑÑ½¹MÑå±•Ím¥‘t€ôôô€‰‘•™…Õ±Ğˆ€ü€‹bŸfb«bÇbŸbÛf(ƒb«f+ff+b³bÇbŸfˆ€è‰ÕÑÑ½¹MÑå±•1…‰•±ÍmÍÑ½É”¹‰ÕÑÑ½¹MÑå±•Ím¥‘ut€üü‰ÕÑÑ½¹MÑå±•1…‰•±ÍmÍÑ½É”¹‰ÕÑÑ½¹MÑå±”ñğ€‰‘•™…Õ±Ğ‰tì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·fbàƒff#fƒ
¬‘í‰ÕÑÑ½¹1…‰•°¡¥¥÷
ìè€‘í•™™•Ñ¥Ù•MÑå±•ô¹€°‰ÕÑÑ½¹½±½É¡½¥•-•å‰½…É¡¥¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}½±½É|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô‘…Ñ„¹Í±¥” ‰‰ÕÑÑ½¹}½±½É|ˆ¹±•¹Ñ ¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡‰ÕÑÑ½¹•™…Õ±ÑÌ°¥¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbËbÄƒbëf+bÄƒfbçbÇf#f¸ˆ°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞ½Ù•ÉÉ¥‘”€ôÍÑ½É”¹‰ÕÑÑ½¹MÑå±•Ím¥‘tì(€€€€€€€½¹ÍĞ•™™•Ñ¥Ù•MÑå±”€ô½Ù•ÉÉ¥‘”€ôôô€‰‘•™…Õ±Ğˆ€ü€‹bŸfb«bÇbŸbÛf(ƒb«f+ff+b³bÇbŸfˆ€è‰ÕÑÑ½¹MÑå±•1…‰•±Ím½Ù•ÉÉ¥‘•t€üü‰ÕÑÑ½¹MÑå±•1…‰•±ÍmÍÑ½É”¹‰ÕÑÑ½¹MÑå±”ñğ€‰‘•™…Õ±Ğ‰tì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~: ƒff#fƒbŸfbËbÄƒ
¬‘í‰ÕÑÑ½¹1…‰•°¡¥¥÷
íq¹q»bŸfff#fƒbŸfb·bŸff(è€‘í•™™•Ñ¥Ù•MÑå±•õq¹q»bŸb»b«bÄƒff#ff/bœƒfbÏb«fff/bœƒffbÃbœƒbŸfbËbÄƒbf ƒbŸb³bçffƒf+b«b£bäƒbŸfff#fƒbŸfbçbŸf¹€°‰ÕÑÑ½¹½±½É¡½¥•-•å‰½…É¡¥¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‰ÕÑÑ½¹}±…‰•±Í}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€‰ÕÑÑ½¹‘¥ÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šr?¾â<ƒb«bçb¿f+fƒbbÏfbŸb„ƒf#b—f+ff#b³f+bŸb¨ƒbbËbÇbŸbÄƒbŸfbfbÏbŸfq¹q»bŸb»b«bÄƒbŸfbËbÄƒb£bŸffbçbÇfGfƒbŸfb¯bŸb£b¨ƒbŸfb»bŸbÔƒb£fb0ƒf#b£bçb¿fbœƒbŸb»b«bÄƒb£ffbÏféq¹q»Šr?¾â<ƒb«bçb¿f+fƒbŸbÏfƒbŸfbËbÄƒffbİq»Â~b ƒb«bçb¿f+fƒbŸfb—f+ff#b³f(ƒffbİq¹q»f+ffffƒb—bÇbÏbŸfƒb—f+ff#b³f(ƒffƒb·bËfb¤Q•±•É…´ƒfb£bŸbÓbÇb¤ƒbf ƒb—bÇbÏbŸfÕÍÑ½´µ½©¤%¸ˆ°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}•‘¥Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô‘…Ñ„¹É•Á±…” ‰‰ÕÑÑ½¹}•‘¥Ñ|ˆ°€ˆˆ¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡‰ÕÑÑ½¹•™…Õ±ÑÌ°¥¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfbçbÇfGfƒbŸfbËbÄƒbëf+bÄƒff#b³f#b¼¸ˆ°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠr?¾â<ƒbŸb»b«bÄƒff#bäƒbŸfb«bçb¿f+fƒffbËbÄl‘í¥‘õuq¹q»bŸfff+fb¤ƒbŸfb·bŸff+b¤éq¸‘í‰ÕÑÑ½¹1…‰•°¡¥¥õ€°‰ÕÑÑ½¹‘¥Ñ¡½¥•-•å‰½…É¡¥¤¤ì(€€€ô(€€€¥˜€ ¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}¹…µ•|ˆ¤ñğ‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}•µ½©¥|ˆ¤¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ½‘”€ô‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰‰ÕÑÑ½¹}¹…µ•|ˆ¤€ü€‰¹…µ”ˆ€è€‰•µ½©¤ˆì(€€€€€€€½¹ÍĞ¥€ô‘…Ñ„¹É•Á±…”¡µ½‘”€ôôô€‰¹…µ”ˆ€ü€‰‰ÕÑÑ½¹}¹…µ•|ˆ€è€‰‰ÕÑÑ½¹}•µ½©¥|ˆ°€ˆˆ¤ì(€€€€€€€¥˜€ …=‰©•Ğ¹¡…Í=İ¸¡‰ÕÑÑ½¹•™…Õ±ÑÌ°¥¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfbçbÇfGfƒbŸfbËbÄƒbëf+bÄƒff#b³f#b¼¸ˆ°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€‰ÕÑÑ½¹‘¥ÑM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì¥°µ½‘”ô¤ì(€€€€€€€½¹ÍĞÁÉ½µÁĞ€ôµ½‘”€ôôô€‰¹…µ”ˆ€ü€‹Šr?¾â<ƒbbÇbÏfƒbŸbÏfƒbŸfbËbÄƒbŸfb³b¿f+b¼ƒffbÜ¹q¹q»bÏf+b£ff$ƒbŸfb—f+ff#b³f(ƒbŸfb·bŸff(ƒffbœƒff ¸ˆ€è€‹Â~b ƒbbÇbÏfƒbŸfb—f+ff#b³f(ƒbŸfb³b¿f+b¼ƒffbßb0ƒfb¯fèƒÂ~:½q¹q»fb—bãfbŸbÄƒbŸfb—f+ff#b³f(ƒbŸffb«b·bÇfƒbŸffb»b×b×b0ƒf+b³b ƒbfƒf+ff#fƒfbŸffƒbŸfb£f#b¨ƒfbÓb«bÇff/bœƒff(Q•±•É…´AÉ•µ¥Õ´ƒbf ƒbfƒf+ff#fƒbŸfb£f#b¨ƒfb“fff/bœƒbçb£bÄÉ…µ•¹Ób0ƒf#bfƒf+ff#fƒb«bßb£f+fƒbŸffbÏb«b»b¿fƒb·b¿f+b¯f/bœ¸ƒb—bÃbœƒbÇfbØQ•±•É…´ƒbŸfbf+ff#fb¤ƒbŸffb»b×b×b¤ƒbÏf+bÇb³bäƒbŸfb£f#b¨ƒb«ffbŸb›f+f/bœƒffb—f+ff#b³f(ƒbŸfbçbŸb¿f(ƒb£b¿fƒbŸb»b«fbŸb„ƒbŸfbÇfbÈ¸ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒbŸfbËbÄl‘í¥‘õuq¹q¸‘íÁÉ½µÁÑõ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰‰ÕÑÑ½¹}±…‰•±Í}…‘µ¥¸ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‰ÕÑÑ½¹}É•Í•Ñ}…±°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹‰ÕÑÑ½¹1…‰•±Ì€ôíôì(€€€€€€€ÍÑ½É”¹‰ÕÑÑ½¹%½¹Ì€ôíôì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb—bÇb³bŸbäƒbbÏfbŸb„ƒf#b—f+ff#b³f+bŸb¨ƒbbËbÇbŸbÄƒbŸfbfbÏbŸfƒb—ff$ƒbŸfb—bçb¿bŸb¿bŸb¨ƒbŸfbŸfb«bÇbŸbÛf+b¤¸ˆ°‰ÕÑÑ½¹1…‰•±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¹‘…Ñ½Éå}¡…¹¹•±Ìˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~Nˆƒb—b¿bŸbÇb¤ƒfff#bŸb¨ƒbŸfbŸbÓb«bÇbŸfƒbŸfb—b³b£bŸbÇf)q¹q»bŸfb·bŸfb¤è€‘í™½É•MÕ‰ÍÉ¥ÁÑ¥½¸€ü€‹ffbçfGfƒŠrˆ€è€‹fb«f#ffƒŠ>ã¾â<‰õq»bçb¿b¼ƒbŸffff#bŸb¨è€‘íÉ•ÅÕ¥É•‘¡…¹¹•±Ì¹±•¹Ñ¡õq¹q»Â~NtƒfbÔƒbŸfbÇbÏbŸfb¤éq¸‘í•Í…Á•!Ñµ°¡ÍÑ½É”¹µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹Q•áĞ¥õq¹q»Â~R`ƒfbÔƒbËbÄƒbŸfbŸfbÛfbŸfè€‘í•Í…Á•!Ñµ°¡ÍÑ½É”¹µ…¹‘…Ñ½Éå)½¥¹	ÕÑÑ½¹Q•áĞ¥õ€°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¹‘…Ñ½Éå}Ñ½±”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€™½É•MÕ‰ÍÉ¥ÁÑ¥½¸€ô€…™½É•MÕ‰ÍÉ¥ÁÑ¥½¸ì(€€€€€€€ÍÑ½É”¹µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹¹…‰±•€ô™½É•MÕ‰ÍÉ¥ÁÑ¥½¸ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«f€‘í™½É•MÕ‰ÍÉ¥ÁÑ¥½¸€ü€‹b«fbçf+fˆ€è€‹b—f+fbŸf‰ôƒbŸfbŸbÓb«bÇbŸfƒbŸfb—b³b£bŸbÇf(¹€°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¹‘…Ñ½Éå}¡…¹¹•±}…‘ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰¡…¹¹•°ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒb—bÛbŸfb¤ƒffbŸb¤ƒbŸbÓb«bÇbŸfƒb—b³b£bŸbÇf)q¹q»bbÇbÏfƒbÇbŸb£bÜƒbŸfffbŸb¤ƒbŸfbçbŸfb§b0ƒfb¯féq¹¡ÑÑÁÌè¼½Ğ¹µ”½µå}¡…¹¹•°ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¹‘…Ñ½Éå}µ•ÍÍ…•}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰µ•ÍÍ…”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠr?¾â<ƒbbÇbÏfƒfbÔƒbŸfbÇbÏbŸfb¤ƒbŸfb³b¿f+b¼¹q¹q»bŸffbÔƒbŸfb·bŸff(éq¸‘í•Í…Á•!Ñµ°¡ÍÑ½É”¹µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹Q•áĞ¥õ€°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¹‘…Ñ½Éå}©½¥¹}±…‰•±}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰©½¥¹}±…‰•°ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠr?¾â<ƒbbÇbÏfƒfbÔƒbËbÄƒbŸfbŸfbÛfbŸfƒbŸfb³b¿f+b¼¹q¹q»bŸffbÔƒbŸfb·bŸff(è€‘í•Í…Á•!Ñµ°¡ÍÑ½É”¹µ…¹‘…Ñ½Éå)½¥¹	ÕÑÑ½¹Q•áĞ¥õ€°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¹‘…Ñ½Éå}Ù•É¥™å}±…‰•±}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰Ù•É¥™å}±…‰•°ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠr?¾â<ƒbbÇbÏfƒfbÔƒbËbÄƒbŸfb«b·ffƒbŸfb³b¿f+b¼¹q¹q»bŸffbÔƒbŸfb·bŸff(è€‘í•Í…Á•!Ñµ°¡ÍÑ½É”¹µ…¹‘…Ñ½ÉåY•É¥™å	ÕÑÑ½¹Q•áĞ¥õ€°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹‘…Ñ½Éå}¡…¹¹•±}‘•±•Ñ•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹‘…Ñ½Éå}¡…¹¹•±}‘•±•Ñ•|ˆ°€ˆˆ¤¤ì(€€€€€€€¥˜€ …9Õµ‰•È¹¥Í%¹Ñ••È¡¥¹‘•à¤ñğ¥¹‘•à€ğ€Àñğ¥¹‘•à€øôÉ•ÅÕ¥É•‘¡…¹¹•±Ì¹±•¹Ñ ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfffbŸb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€€€€€½¹ÍĞmÉ•µ½Ù•‘t€ôÉ•ÅÕ¥É•‘¡…¹¹•±Ì¹ÍÁ±¥”¡¥¹‘•à°€Ä¤ì(€€€€€€€ÍÑ½É”¹É•ÅÕ¥É•‘¡…¹¹•±Ì€ôÉ•ÅÕ¥É•‘¡…¹¹•±Ìì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒbŸfffbŸb¤€‘íÉ•µ½Ù•‘ôƒffƒbŸfbŸbÓb«bÇbŸfƒbŸfb—b³b£bŸbÇf(¹€°µ…¹‘…Ñ½Éå¡…¹¹•±Í-•å‰½…É ¤¤ì(€€€ô(€€€¥˜¡‘…Ñ„ôôô™É••}Ñ½½±Í}…‘µ¥¸œ˜™¥Í‘µ¥¸¡ÕÍ•É%¤¥É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%±ƒÂ~:ƒb—b¿bŸbÇb¤ƒbŸfbb¿f#bŸb¨ƒbŸffb³bŸff+b¥q¹q»bçb¿b¼ƒbŸfbb¿f#bŸb¨è€‘íÍÑ½É”¹™É••Q½½±Ì¹±•¹Ñ¡õ€±™É••Q½½±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€¥˜¡‘…Ñ„ôôô™É••}Ñ½½±}…‘µ¥¹}…‘œ˜™¥Í‘µ¥¸¡ÕÍ•É%¤¥í™É••Q½½±‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%±íÍÑ•Àè¹…µ”ô¤íÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°ŸŠzTƒbbÇbÏfƒbŸbÏfƒbŸfbb¿bŸb¤ƒbŸffb³bŸff+b¤¸œ±‰…­-•å‰½…É¤íô(€€€¥˜¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ™É••}Ñ½½±}…‘µ¥¹}¥¹™½|œ¤˜™¥Í‘µ¥¸¡ÕÍ•É%¤¥í½¹ÍĞÑ½½°õÍÑ½É”¹™É••Q½½±Ì¹™¥¹¡àôùà¹¥ôôõ9Õµ‰•È¡‘…Ñ„¹É•Á±…” ™É••}Ñ½½±}…‘µ¥¹}¥¹™½|œ°œœ¤¤¤íÉ•ÑÕÉ¸Ñ½½°ı•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%±™É••Q½½±•Ñ…¥±ÍQ•áĞ¡Ñ½½°¤±™É••Q½½±Í‘µ¥¹-•å‰½…É ¤¤é•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°ŸŠjƒ¾â<ƒbŸfbb¿bŸb¤ƒbëf+bÄƒff#b³f#b¿b¤¸œ±™É••Q½½±Í‘µ¥¹-•å‰½…É ¤¤íô(€€€¥˜¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ™É••}Ñ½½±}…‘µ¥¹}‘•±•Ñ•|œ¤˜™¥Í‘µ¥¸¡ÕÍ•É%¤¥í½¹ÍĞ¥õ9Õµ‰•È¡‘…Ñ„¹É•Á±…” ™É••}Ñ½½±}…‘µ¥¹}‘•±•Ñ•|œ°œœ¤¤íÍÑ½É”¹™É••Q½½±ÌõÍÑ½É”¹™É••Q½½±Ì¹™¥±Ñ•È¡àôùà¹¥„ôõ¥¤íÍ…Ù” ¤íÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°ŸŠrƒb«fƒb·bÃfƒbŸfbb¿bŸb¤¸œ±™É••Q½½±Í‘µ¥¹-•å‰½…É ¤¤íô(€€€¥˜€¡‘…Ñ„€ôôô€‰Ñ½½±Í}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~nƒ¾â<ƒb—b¿bŸbÇb¤ƒbb¿f#bŸb¨ƒbŸfb£bÇfb³b¥q¹q»bçb¿b¼ƒbŸfbb¿f#bŸb¨è€‘íÍÑ½É”¹Ñ½½±Ì¹±•¹Ñ¡õq¹q»b«f?bÛbŸfƒbŸfbb¿f#bŸb¨ƒf+b¿f#f+f/bœƒb£bŸfbŸbÏfƒf#bŸfbÏbçbÄƒf#bŸff#b×fb0ƒf#fbœƒb«bÇb«b£bÜƒb£bf(ƒfbËf#fGb¼¹€°Ñ½½±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰Ñ½½±}…‘µ¥¹}…‘ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€Ñ½½±‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰¹…µ”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒb—bÛbŸfb¤ƒbb¿bŸb¤ƒb£bÇfb³f+b¥q¹q»bbÇbÏfƒbŸbÏfƒbŸfbb¿bŸb¤ƒffbßb0ƒfb¯féq¹q¹¥á]¡…ÑÍÁÀˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Ñ½½±}…‘µ¥¹}¥¹™½|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÑ½½°€ôÍÑ½É”¹Ñ½½±Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Ñ½½±}…‘µ¥¹}¥¹™½|ˆ°€ˆˆ¤¤¤ì(€€€€€€€¥˜€ …Ñ½½°¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbb¿bŸb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Ñ½½±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~nƒ¾â<€‘í•Í…Á•!Ñµ°¡Ñ½½°¹¹…µ”¥õq¹q»Â~NtƒbŸff#b×fè€‘í•Í…Á•!Ñµ°¡Ñ½½°¹‘•ÍÉ¥ÁÑ¥½¸¥õq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡Ñ½½°¹ÁÉ¥”€¼M=UQ!}eI}AI}UM¥õq»Â~N0ƒbŸfb·bŸfb¤è€‘íÑ½½°¹…Ñ¥Ù”€ôôô™…±Í”€ü€‹fb«f#ffb¤ˆ€èÑ½½°¹™¥±•%€ü€‹fffƒf+f?bÇbÏfƒb£bçb¼ƒbŸfbÓbÇbŸb„ˆ€è€‹fb«f#fbÄƒbçfb¼ƒbŸfbßfb ‰õ€°Ñ½½±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Ñ½½±}…‘µ¥¹}‘•±•Ñ•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Ñ½½±}…‘µ¥¹}‘•±•Ñ•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞ‰•™½É”€ôÍÑ½É”¹Ñ½½±Ì¹±•¹Ñ ì(€€€€€€€ÍÑ½É”¹Ñ½½±Ì€ôÍÑ½É”¹Ñ½½±Ì¹™¥±Ñ•È¡¥Ñ•´€ôø¥Ñ•´¹¥€„ôô¥¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°‰•™½É”€ôôôÍÑ½É”¹Ñ½½±Ì¹±•¹Ñ €ü€‹Šjƒ¾â<ƒbŸfbb¿bŸb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ€è€‹Šrƒb«fƒb·bÃfƒbŸfbb¿bŸb¤¸ˆ°Ñ½½±Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í…‘…‘}Í•ÑÕÀˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹ÑåÁ”€ôôô€‰é…İ…‘É…Í¥‘…¬ˆñğ¥Ñ•´¹¹…µ”€ôôô€‹fbŸb£f+fb¤ƒbÏb¿bŸb¼ˆ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~>›¾âgf#bŸb³fb¤A$ƒfbŸb£f+fb¤ƒbÏb¿bŸb½q¹q»bŸfb·bŸfb¤è€‘íÁÉ½Ù¥‘•Èü¹…Ñ¥Ù”€ü€‹ffbçfGfb¤ˆ€è€‹bëf+bÄƒfbÛbŸfb¤‰õq»bŸfbÇbŸb£bÜè€‘íÁÉ½Ù¥‘•Èü¹ÕÉ°€üü€‹bëf+bÄƒfbÛbŸf‰õq¹%@è€‘íÁÉ½Ù¥‘•Èü¹¥À€üü€‹bëf+bÄƒfbÛbŸf‰õq»bŸfff#bäè€‘íÁÉ½Ù¥‘•Èü¹ÑåÁ”€üü€‹bëf+bÄƒfbÛbŸf‰õq»b‹b»bÄƒb»bßbŒè€‘íÁÉ½Ù¥‘•Èü¹±…ÍÑÉÉ½È€üü€‹fbœƒf+f#b³b¼‰õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šr?¾â<ƒb—b¿b»bŸfƒbf ƒb«bçb¿f+fƒbŸfb£f+bŸfbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰Í…‘…‘}•‘¥Ğˆõt°€¸¸¸¡ÁÉ½Ù¥‘•È€ümmìÑ•áĞè€‹Â~¨ƒbŸb»b«b£bŸbÄƒbŸfbŸb«b×bŸfˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Ñ•ÍÑ|‘íÁÉ½Ù¥‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Â~RƒfbËbŸffb¤ƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Íå¹|‘íÁÉ½Ù¥‘•È¹¥‘õ€õut€èmt¤°mìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb«b·ffˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í…‘…‘}•‘¥Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­¥¹è€‰Í…‘…ˆ°ÍÑ•Àè€‰¹…µ”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~>›¾âgb—bçb¿bŸb¼ƒf#bŸb³fb¤A$ƒfbŸb£f+fb¤ƒbÏb¿bŸb½q¹q»bbÇbÏfƒbŸbÏfƒbŸfb»b¿fb¤¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡l‰…½Õ¹Ñ}…‘ˆ°€‰…‘µ¥¹}…‘‘}‰…±…¹”ˆ°€‰…½Õ¹Ñ}İ¥Ñ¡‘É…Üˆ°€‰…‘µ¥¹}İ¥Ñ¡‘É…İ}‰…±…¹”ˆ°€‰…½Õ¹Ñ}‰…¸ˆ°€‰…‘µ¥¹}‰…¸ˆ°€‰…½Õ¹Ñ}Õ¹‰…¸ˆ°€‰…‘µ¥¹}Õ¹‰…¸‰t¹¥¹±Õ‘•Ì¡‘…Ñ„¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ…Ñ¥½¸€ô‘…Ñ„¹¥¹±Õ‘•Ì ‰…‘ˆ¤€ü€‰…‘ˆ€è‘…Ñ„¹¥¹±Õ‘•Ì ‰İ¥Ñ¡‘É…Üˆ¤€ü€‰İ¥Ñ¡‘É…Üˆ€è‘…Ñ„¹¥¹±Õ‘•Ì ‰‰…¸ˆ¤€˜˜€…‘…Ñ„¹¥¹±Õ‘•Ì ‰Õ¹‰…¸ˆ¤€ü€‰‰…¸ˆ€è€‰Õ¹‰…¸ˆì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôì…Ñ¥½¸°ÍÑ•Àè€‰Ñ…É•Ğˆ°µ•ÍÍ…•%‘Ìèmtôì(€€€€€€€…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°Í•ÍÍ¥½¸¤ì(€€€€€€€…İ…¥Ğ…±° ‰‘•±•Ñ•5•ÍÍ…”ˆ°ì¡…Ñ}¥è¡…Ñ%°µ•ÍÍ…•}¥èµ•ÍÍ…•%ô¤ì(€€€€€€€½¹ÍĞÁÉ½µÁĞ€ô…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°€‘í…Ñ¥½¸€ôôô€‰…‘ˆ€ü€‹ŠzTƒb—bÛbŸfb¤ƒbÇb×f+b¼ˆ€è…Ñ¥½¸€ôôô€‰İ¥Ñ¡‘É…Üˆ€ü€‹ŠzXƒbÏb·b ƒbÇb×f+b¼ˆ€è…Ñ¥½¸€ôôô€‰‰…¸ˆ€ü€‹Â~j¬ƒb·bãbÄƒb·bÏbŸb ˆ€è€‹Šrƒffƒb·bãbÄƒb·bÏbŸb ‰õq¹q»bbÇbÏfƒbÇffƒbŸfb·bÏbŸb ƒbf ƒff#b¼ƒbŸfb·bÏbŸb£b0ƒfb¯féq¹q¹	=P´ÀÁ	ÄÉq»bf ƒbbÇbÏf%ƒbŸffbÏb«b»b¿fƒbŸfbÇfff(¹€¤ì(€€€€€€€É•µ•µ‰•ÉM•ÍÍ¥½¹5•ÍÍ…”¡Í•ÍÍ¥½¸°ÁÉ½µÁĞ¤ì(€€€€€€€É•ÑÕÉ¸ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…‘µ¥¹}É•‘¥Ñ}ÕÉÉ•¹å|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ­•ä€ô‘…Ñ„¹É•Á±…” ‰…‘µ¥¹}É•‘¥Ñ}ÕÉÉ•¹å|ˆ°€ˆˆ¤ì(€€€€€€€½¹ÍĞÕÉÉ•¹å	å-•ä€ôìå•µ•¹}Í½ÕÑ èì±…‰•°è€‹f+fff(€¼ƒb³ff#b ƒÂ~ûÂ~¨ˆ°Íåµ‰½°è€‹¾Şób°ˆô°å•µ•¹}¹½ÉÑ èì±…‰•°è€‹f+fff(€¼ƒbÓfbŸfƒÂ~ûÂ~¨ˆ°Íåµ‰½°è€‹¾ŞóbĞˆô°Í…Èèì±…‰•°è€‹bÇf+bŸfƒbÏbçf#b¿f(ƒÂ~ãÂ~˜ˆ°Íåµ‰½°è€‹bÄ»bÌˆô°ÕÍèì±…‰•°è€‹bŸfb¿f#fbŸbÄƒbŸfbfbÇf+ff(ƒÂ~ëÂ~àˆ°Íåµ‰½°è€ˆˆôôì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹…Ñ¥½¸€„ôô€‰…‘ˆñğ€…ÕÉÉ•¹å	å-•åm­•åt¤ì(€€€€€€€€€€€…İ…¥Ğ±•…É%¹±¥¹•-•å‰½…É¡¡…Ñ%°µ•ÍÍ…•%¤ì(€€€€€€€€€€€…İ…¥ĞÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒb—bÛbŸfb¤ƒbŸfbÇb×f+b¼¸ˆ¤ì(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€ô(€€€€€€€Í•ÍÍ¥½¸¹ÕÉÉ•¹ä€ôÕÉÉ•¹å	å-•åm­•åtì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰…µ½Õ¹Ğˆì(€€€€€€€…İ…¥Ğ±•…É%¹±¥¹•-•å‰½…É¡¡…Ñ%°µ•ÍÍ…•%¤ì(€€€€€€€½¹ÍĞ…µ½Õ¹Ñ5•ÍÍ…”€ô…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfb—bÛbŸfb¤ƒb£bçffb¤€‘íÍ•ÍÍ¥½¸¹ÕÉÉ•¹ä¹±…‰•±ô¹q¹q»fb¯bŸfè€ÄÀÁ€¤ì(€€€€€€€É•µ•µ‰•ÉM•ÍÍ¥½¹5•ÍÍ…”¡Í•ÍÍ¥½¸°…µ½Õ¹Ñ5•ÍÍ…”¤ì(€€€€€€€É•ÑÕÉ¸ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½Ù¥‘•É}±¥ÍĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ½Á•1…‰•°€ôÍ½Á”€ôøÍ½Á”ü¹ÍÑ…ÉÑÍ]¥Ñ ü¸ ‰Á±…Ñ™½Éµ|ˆ¤€üƒÂ~Nƒb»bŸbÔƒb£f ‘íÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Í½Á”¹Í±¥” ‰Á±…Ñ™½Éµ|ˆ¹±•¹Ñ ¤¥õ€€è€¡ìÉ…Í¡Äè€‹Â~NŒƒb»bŸbÔƒb£bŸfbÇbÓfˆ°™É••}É…Í¡Äè€‹Â~:ƒb»bŸbÔƒb£bŸfbÇbÓfƒbŸffb³bŸff(ˆ°‘¥¥Ñ…°è€‹Â~:¸ƒb»bŸbÔƒb£bŸfbfbçbŸb ƒf#bŸfb£bßbŸfbŸb¨ƒf#bŸfbŸbÓb«bÇbŸfbŸb¨ˆ°…¥}…Ñ¥Ù…Ñ¥½¸è€‹Â~€ƒb»bŸbÔƒb£b«fbçf+fƒbŸfbÃfbŸb„ƒbŸfbŸb×bßfbŸbçf(ˆ°…±°è€‹Â~2@ƒbÓbŸffƒffƒbŸfbfbÏbŸfˆõmÍ½Á•t€üü€‹Â~2@ƒbÓbŸffƒffƒbŸfbfbÏbŸfˆ¤ì(€€€€€€€½¹ÍĞÉ½İÌ€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™±…Ñ5…À¡ÁÉ½Ù¥‘•È€ôøì(€€€€€€€€€€€¥˜€¡¥Í¡ÉÕAÉ½Ù¥‘•È¡ÁÉ½Ù¥‘•È¤¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸mmìÑ•áĞèƒÂ~R\€‘íÁÉ½Ù¥‘•È¹¹…µ•ô€Œ‘íÁÉ½Ù¥‘•È¹¥‘ô€¡!IT¥€°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}¥¹™½|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞèÍ½Á•1…‰•°¡ÁÉ½Ù¥‘•È¹Í½Á”¤°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~¨ƒfb·bÔƒbŸfbŸb«b×bŸfˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Ñ•ÍÑ|‘íÁÉ½Ù¥‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Â~JÀƒb«b·b¿f+b¬ƒbŸfbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}‰…±…¹•|‘íÁÉ½Ù¥‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Šjƒ¾â<ƒb·b¼ƒb«fb£f+fƒbŸfbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}…±•ÉÑ}Ñ¡É•Í¡½±‘|‘íÁÉ½Ù¥‘•È¹¥‘õ€õutì(€€€€€€€€€€€ô(€€€€€€€€€€€½¹ÍĞÍ•ÉÙ¥•=¹±ä€ôÁÉ½Ù¥‘•È¹…Á¥MÑå±”€ôôô€‰µ•…Ñ•}‰…Í¥Œˆñğ€½µ•…Ñ•Œµ•¹Ñ•Ép¹½´½¤¹Ñ•ÍĞ¡ÁÉ½Ù¥‘•È¹ÕÉ°€üü€ˆˆ¤ì(€€€€€€€€€€€É•ÑÕÉ¸Í•ÉÙ¥•=¹±ä(€€€€€€€€€€€€€€€€ümmìÑ•áĞèƒÂ~R\€‘íÁÉ½Ù¥‘•È¹¹…µ•ô€Œ‘íÁÉ½Ù¥‘•È¹¥‘õ€°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}¥¹™½|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~ÀƒbŸb»b«f+bŸbÄƒb»b¿fbŸb¨ƒbŸffbËf#b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞèÍ½Á•1…‰•°¡ÁÉ½Ù¥‘•È¹Í½Á”¤°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~¨ƒfb·bÔƒbŸfbŸb«b×bŸfƒf#fbÇbŸb‡b¤ƒbŸfbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Ñ•ÍÑ|‘íÁÉ½Ù¥‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Â~JÀƒfbÇbŸb‡b¤ƒbŸfbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}‰…±…¹•|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Šjƒ¾â<ƒb·b¼ƒb«fb£f+fƒbŸfbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}…±•ÉÑ}Ñ¡É•Í¡½±‘|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~Rƒb³fb ƒbŸfb»b¿fbŸb¨ƒf#bŸfbbÏbçbŸbÄˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Íå¹|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~^Dƒb·bÃfˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}‘•±•Ñ•|‘íÁÉ½Ù¥‘•È¹¥‘õ€õut(€€€€€€€€€€€€€€€€èmmìÑ•áĞèƒÂ~R\€‘íÁÉ½Ù¥‘•È¹¹…µ•ô€Œ‘íÁÉ½Ù¥‘•È¹¥‘õ€°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}¥¹™½|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~ÀƒbŸb»b«f+bŸbÄƒb»b¿fbŸb¨ƒbŸffbËf#b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞèÍ½Á•1…‰•°¡ÁÉ½Ù¥‘•È¹Í½Á”¤°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~¨ƒbŸb»b«b£bŸbÄƒbŸb«b×bŸfˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Ñ•ÍÑ|‘íÁÉ½Ù¥‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Â~RƒfbËbŸffb¤ƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Íå¹|‘íÁÉ½Ù¥‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~JÀƒb«b·b¿f+b¬ƒbŸfbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}‰…±…¹•|‘íÁÉ½Ù¥‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Šjƒ¾â<ƒb·b¼ƒb«fb£f+fƒbŸfbÇb×f+b¼ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}…±•ÉÑ}Ñ¡É•Í¡½±‘|‘íÁÉ½Ù¥‘•È¹¥‘õ€ô°ìÑ•áĞè€‹Â~^Dƒb·bÃfˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}‘•±•Ñ•|‘íÁÉ½Ù¥‘•È¹¥‘õ€õutì(€€€€€€€ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~R\ƒb—b¿bŸbÇb¤ƒbŸffbËf#fGb¿f+fq¹q»bçb¿b¼ƒbŸffbËf#fGb¿f+fè€‘íÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹±•¹Ñ¡õq¹q»bbÛfƒbfb¯bÄƒffƒff#fbçb0ƒf#ffƒffb«bŸb´ƒfb·ff#bàƒbçff$ƒbŸfb»bŸb¿fƒf#fbœƒf+bãfbÄƒfffbÏb«b»b¿f¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹ŠzTƒb—bÛbŸfb¤ƒfbËf#fGb¼ƒb³b¿f+b¼ˆ°…±±‰…­}‘…Ñ„è€‰ÁÉ½Ù¥‘•É}…‘ˆõt°€¸¸¹É½İÌ°mìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb«b·ffˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í|ˆ¤€˜˜€…‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}Í•Ñ¥½¹|ˆ¤€˜˜€…‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}Ñ½±•}Í•Ñ¥½¹|ˆ¤€˜˜€…‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}ÁÉ¥•}Í•Ñ¥½¹|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~ÀƒbŸb»b«f+bŸbÄƒb»b¿fbŸb¨ƒfbËf#b¼è€‘íÁÉ½Ù¥‘•È¹¹…µ•õq¹q»bŸb»b«bÄƒbŸffbÏfƒbŸfbÃf(ƒb«bÇf+b¼ƒfbÇbŸb³bçb¤ƒb»b¿fbŸb«fb0ƒb¯fƒfbçfGfƒbf ƒbçbßfGfƒffƒb»b¿fb¤ƒb£bËbÄƒŠr¿Šv0é€°ÁÉ½Ù¥‘•ÉM•Ñ¥½¹Í-•å‰½…É¡ÁÉ½Ù¥‘•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Á…•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}Á…•|¡q¬¥| ¸¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ô‘•½‘•UI%½µÁ½¹•¹Ğ¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞ½Õ¹Ğ€ôÁÉ½Ù¥‘•ÉM½Á•‘M•ÉÙ¥•Ì¡ÁÉ½Ù¥‘•É%¤¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøÁ±…Ñ™½É´€ôôô€‰…±°ˆñğMÑÉ¥¹œ¡Í•ÉÙ¥”¹Á±…Ñ™½É´€üü€‰½Ñ¡•Èˆ¤€ôôôÁ±…Ñ™½É´¤¹±•¹Ñ ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~À€‘íÁÉ½Ù¥‘•È¹¹…µ•õq»Â~NƒbŸffbÏfè€‘íÁ±…Ñ™½É´€ôôô€‰…±°ˆ€ü€‹ffƒbŸfbfbÏbŸfˆ€èÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Á±…Ñ™½É´¥õq»Â~N(ƒbçb¿b¼ƒbŸfb»b¿fbŸb¨è€‘í½Õ¹Ñõq¹q»bŸb»b«bÄƒb»b¿fb¤ƒfb«fbçf+ffbœƒbf ƒb«bçbßf+ffbœé€°ÁÉ½Ù¥‘•ÉM•ÉÙ¥•Í-•å‰½…É¡ÁÉ½Ù¥‘•É%°Á±…Ñ™½É´°9Õµ‰•È¹¥Í¥¹¥Ñ”¡Á…”¤€üÁ…”€è€À¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}ÁÉ¥•Ìˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}ÁÉ¥•Í|¡q¬¤ üé|¡q¬¤¤ü¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÉt€üü€À¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞ½Õ¹Ğ€ôÁÉ½Ù¥‘•ÉM½Á•‘M•ÉÙ¥•Ì¡ÁÉ½Ù¥‘•É%¤¹±•¹Ñ ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒb«bçb¿f+fƒbbÏbçbŸbÄƒb»b¿fbŸb¨ƒbŸffbËf#b¼è€‘íÁÉ½Ù¥‘•È¹¹…µ•õq¹q»Â~N(ƒbçb¿b¼ƒbŸfb»b¿fbŸb¨è€‘í½Õ¹Ñõq¹q»bŸb»b«bÄƒbŸfb»b¿fb¤ƒb£bŸfbÛbëbÜƒbçff$ƒbËbÄƒÂ~JÈƒb£b³bŸfb ƒbŸbÏffbœé€°ÁÉ½Ù¥‘•ÉAÉ¥•Í-•å‰½…É¡ÁÉ½Ù¥‘•É%°9Õµ‰•È¹¥Í¥¹¥Ñ”¡Á…”¤€üÁ…”€è€À¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}Ñ½±•}Í•Ñ¥½¹|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}Ñ½±•}Í•Ñ¥½¹|¡q¬¥| ¸¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ô‘•½‘•UI%½µÁ½¹•¹Ğ¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~Rlƒb«bÓbëf+f€¼ƒb—fbëbŸb„ƒb»b¿fbŸb¨€‘íÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Á±…Ñ™½É´¥õq¹q»bŸbÛbëbÜƒbçff$ƒbŸfb»b¿fb¤ƒfb«fbçf+ffbœƒbf ƒb«bçbßf+ffbœé€°ÁÉ½Ù¥‘•ÉM•ÉÙ¥•Í-•å‰½…É¡ÁÉ½Ù¥‘•É%°Á±…Ñ™½É´°9Õµ‰•È¹¥Í¥¹¥Ñ”¡Á…”¤€üÁ…”€è€À¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}ÁÉ¥•}Í•Ñ¥½¹|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}ÁÉ¥•}Í•Ñ¥½¹|¡q¬¥| ¸¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ô‘•½‘•UI%½µÁ½¹•¹Ğ¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒb«bçb¿f+fƒbbÏbçbŸbÄ€‘íÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Á±…Ñ™½É´¥õq¹q»bŸb»b«bÄƒbŸfb»b¿fb§b0ƒf#bÏf+bãfbÄƒbŸbÏffbœƒf#bÏbçbÇfbœƒbŸfb·bŸff(ƒb£b³bŸfb ƒbËbÄƒÂ~JÈé€°ÁÉ½Ù¥‘•ÉM•Ñ¥½¹AÉ¥•Í-•å‰½…É¡ÁÉ½Ù¥‘•É%°Á±…Ñ™½É´°9Õµ‰•È¹¥Í¥¹¥Ñ”¡Á…”¤€üÁ…”€è€À¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}Í•Ñ¥½¹|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}Í•Ñ¥½¹|¡q¬¥| ¸¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ô‘•½‘•UI%½µÁ½¹•¹Ğ¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞ½Õ¹Ğ€ôÁÉ½Ù¥‘•ÉM½Á•‘M•ÉÙ¥•Ì¡ÁÉ½Ù¥‘•É%¤¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøÁ±…Ñ™½É´€ôôô€‰…±°ˆñğMÑÉ¥¹œ¡Í•ÉÙ¥”¹Á±…Ñ™½É´€üü€‰½Ñ¡•Èˆ¤€ôôôÁ±…Ñ™½É´¤¹±•¹Ñ ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~À€‘íÁÉ½Ù¥‘•È¹¹…µ•õq»Â~NƒbŸffbÏfè€‘íÁ±…Ñ™½É´€ôôô€‰…±°ˆ€ü€‹ffƒbŸfbfbÏbŸfˆ€èÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Á±…Ñ™½É´¥õq»Â~N(ƒbçb¿b¼ƒbŸfb»b¿fbŸb¨è€‘í½Õ¹Ñõq¹q»bŸb»b«bÄƒbŸfbçfff+b¤ƒbŸffbßff#b£b¤é€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rlƒb«fbçf+fƒbf ƒb«bçbßf+fƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}Ñ½±•}Í•Ñ¥½¹|‘íÁÉ½Ù¥‘•É%‘õ|‘í•¹½‘•UI%½µÁ½¹•¹Ğ¡Á±…Ñ™½É´¥õ|‘íÁ…•õ€õt°mìÑ•áĞè€‹Â~JÀƒb«bçb¿f+fƒbŸfbbÏbçbŸbÄˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í}ÁÉ¥•}Í•Ñ¥½¹|‘íÁÉ½Ù¥‘•É%‘õ|‘í•¹½‘•UI%½µÁ½¹•¹Ğ¡Á±…Ñ™½É´¥õ|‘íÁ…•õ€õt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒffbfbÏbŸfˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í•ÉÙ¥•Í|‘íÁÉ½Ù¥‘•É%‘õ€õutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•Ñ¥½¹}ÁÉ¥•}Í•±•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}Í•Ñ¥½¹}ÁÉ¥•}Í•±•Ñ|¡q¬¥|¡q¬¥| ¸¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ô‘•½‘•UI%½µÁ½¹•¹Ğ¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÑt¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥•%€˜˜¥Ñ•´¹ÁÉ½Ù¥‘•É%€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•Èñğ€…Í•ÉÙ¥”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#b¼ƒbf ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰ÁÉ½Ù¥‘•É}•‘¥Ñ}ÁÉ¥”ˆ°¥èÍ•ÉÙ¥•%°ÁÉ½Ù¥‘•É%°Á…”°Í•Ñ¥½¹A±…Ñ™½É´èÁ±…Ñ™½É´°™É½µM•Ñ¥½¹AÉ¥•1¥ÍĞèÑÉÕ”ô¤ì(€€€€€€€½¹ÍĞÕÉÉ•¹ä€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉÕÉÉ•¹ä€üüÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€‰UMˆì(€€€€€€€½¹ÍĞÕÉÉ•¹ÑAÉ¥”€ô9Õµ‰•È¹¥Í¥¹¥Ñ”¡9Õµ‰•È¡Í•ÉÙ¥”¹ÁÉ¥”¤¤€ü‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥”¹ÁÉ¥”°•ÑUÍ•È¡=]9I}%¤¤€è€Àì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒb«bçb¿f+fƒbÏbçbÄƒb»b¿fb¤ƒbŸffbËf#b½q¹q»Â~n4ƒbŸbÏfƒbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~JÔƒbŸfbÏbçbÄƒbŸfb·bŸff(è€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡ÕÉÉ•¹ÑAÉ¥”¥ô‘í•ÑUÍ•È¡=]9I}%¤¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq¹q»bbÇbÏfƒbŸfbÏbçbÄƒbŸfb³b¿f+b¼ƒb£ffbÌƒbçffb¤ƒbŸffbËf#b¼€ ‘íÕÉÉ•¹åô¤¹€°ÁÉ½Ù¥‘•ÉAÉ¥•‘¥Ñ-•å‰½…É¡ÁÉ½Ù¥‘•É%°Í•ÉÙ¥”°Á…”°ÑÉÕ”°Á±…Ñ™½É´¤¤ì(€€€ô(€€€¥˜€ ¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•}ÁÉ¥•|ˆ¤ñğ‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}ÁÉ¥•}Í•±•Ñ|ˆ¤¤€˜˜€…‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•}ÁÉ¥•}É•Í•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ™É½µAÉ¥•1¥ÍĞ€ô‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}ÁÉ¥•}Í•±•Ñ|ˆ¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½x üéÁÉ½Ù¥‘•É}Í•ÉÙ¥•}ÁÉ¥•ñÁÉ½Ù¥‘•É}ÁÉ¥•}Í•±•Ğ¥|¡q¬¥|¡q¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥•%€˜˜¥Ñ•´¹ÁÉ½Ù¥‘•É%€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•Èñğ€…Í•ÉÙ¥”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#b¼ƒbf ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰ÁÉ½Ù¥‘•É}•‘¥Ñ}ÁÉ¥”ˆ°¥èÍ•ÉÙ¥•%°ÁÉ½Ù¥‘•É%°Á…”ô¤ì(€€€€€€€½¹ÍĞÕÉÉ•¹ä€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉÕÉÉ•¹ä€üüÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€‰UMˆì(€€€€€€€½¹ÍĞÕÉÉ•¹ÑAÉ¥”€ô9Õµ‰•È¹¥Í¥¹¥Ñ”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ”¤¤€üÍ•ÉÙ¥”¹É…Ñ”€èÍ•ÉÙ¥”¹ÁÉ¥”ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒb«bçb¿f+fƒbÏbçbÄƒb»b¿fb¤ƒbŸffbËf#b½q¹q»Â~n4ƒbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~JÔƒbŸfbÏbçbÄƒbŸfb·bŸff(è€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡ÕÉÉ•¹ÑAÉ¥”¥ô€‘íÕÉÉ•¹åõq¹q»bbÇbÏfƒbŸfbÏbçbÄƒbŸfb³b¿f+b¼ƒb£ffbÌƒbçffb¤ƒbŸffbËf#b¼€ ‘íÕÉÉ•¹åô¤¹q»fb¯bŸfè€È¸ÔÁ€°ÁÉ½Ù¥‘•ÉAÉ¥•‘¥Ñ-•å‰½…É¡ÁÉ½Ù¥‘•É%°Í•ÉÙ¥”°Á…”°™É½µAÉ¥•1¥ÍĞ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•}ÁÉ¥•}É•Í•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}Í•ÉÙ¥•}ÁÉ¥•}É•Í•Ñ|¡q¬¥|¡q¬¥|¡q¬¥|¡ÁÉ¥•ÍñÍ•ÉÙ¥•Ì¤ üé| ¸¬¤¤ü¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞ™É½µAÉ¥•1¥ÍĞ€ôµ…Ñ¡lÑt€ôôô€‰ÁÉ¥•Ìˆì(€€€€€€€½¹ÍĞÍ•Ñ¥½¹Q½­•¸€ôµ…Ñ¡lÕt€ü‘•½‘•UI%½µÁ½¹•¹Ğ¡µ…Ñ¡lÕt¤€è€ˆˆì(€€€€€€€½¹ÍĞÍ•Ñ¥½¹A±…Ñ™½É´€ôÍ•Ñ¥½¹Q½­•¸€ôôô€‰„ˆ€ü€‰…±°ˆ€èÍ•Ñ¥½¹Q½­•¸€ôôô€‰Ìˆ€üMÑÉ¥¹œ¡ÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡µ…Ñ¡lÉt¤€˜˜¥Ñ•´¹ÁÉ½Ù¥‘•É%€ôôô9Õµ‰•È¡µ…Ñ¡lÅt¤¤ü¹Á±…Ñ™½É´€üü€‰½Ñ¡•Èˆ¤€èÍ•Ñ¥½¹Q½­•¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥•%€˜˜¥Ñ•´¹ÁÉ½Ù¥‘•É%€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•Èñğ€…Í•ÉÙ¥”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#b¼ƒbf ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞÉ…Ñ•	…Í”€ô9Õµ‰•È¹¥Í¥¹¥Ñ”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”¤¤€ü9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”¤€èÁÉ½Ù¥‘•ÉI…Ñ•Q½	…Í”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ”€üüÍ•ÉÙ¥”¹ÁÉ¥”€üü€À¤°ìÕÉÉ•¹äèÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉÕÉÉ•¹ä€üüÁÉ½Ù¥‘•È¹ÕÉÉ•¹äô¤ì(€€€€€€€Í•ÉÙ¥”¹É…Ñ•	…Í”€ôÉ…Ñ•	…Í”ì(€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡É…Ñ•	…Í”¤ì(€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁA•É•¹Ğ€ô€Àì(€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•1½­•€ô™…±Í”ì(€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€•¹™½É•M•ÉÙ¥•5…É¥¹Õ…É¡Í•ÉÙ¥”¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€½¹ÍĞÕÉÉ•¹ä€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉÕÉÉ•¹ä€üüÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€‰UMˆì(€€€€€€€½¹ÍĞÉ•ÍÑ½É•‘AÉ¥”€ô9Õµ‰•È¹¥Í¥¹¥Ñ”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ”¤¤€üÍ•ÉÙ¥”¹É…Ñ”€è€Àì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fb¨ƒb—bçbŸb¿b¤ƒbŸfbÏbçbÄƒb—ff$ƒbÏbçbÄƒbŸffbËf#b½q¹q»Â~n4ƒbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Â~JÔƒbŸfbÏbçbÄƒbŸfb·bŸff(è€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡É•ÍÑ½É•‘AÉ¥”¥ô€‘íÕÉÉ•¹åõq¹q»bbÇbÏfƒbÏbçbÇf/bœƒb³b¿f+b¿f/bœƒb—bÃbœƒbbÇb¿b¨ƒb«bçb¿f+ffƒf+b¿f#f+f/bœ¹€°ÁÉ½Ù¥‘•ÉAÉ¥•‘¥Ñ-•å‰½…É¡ÁÉ½Ù¥‘•É%°Í•ÉÙ¥”°Á…”°™É½µAÉ¥•1¥ÍĞ°Í•Ñ¥½¹A±…Ñ™½É´¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í•ÉÙ¥•}Ñ½±•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}Í•ÉÙ¥•}Ñ½±•|¡q¬¥|¡q¬¥| ¸¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ô‘•½‘•UI%½µÁ½¹•¹Ğ¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÑt¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥•%€˜˜¥Ñ•´¹ÁÉ½Ù¥‘•É%€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•Èñğ€…Í•ÉÙ¥”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#b¼ƒbf ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞÉ•ÅÕ•ÍÑ•‘Ñ¥Ù”€ô€…Í•ÉÙ¥”¹…Ñ¥Ù”ì(€€€€€€€Í•ÉÙ¥”¹…Ñ¥Ù”€ôÉ•ÅÕ•ÍÑ•‘Ñ¥Ù”ì(€€€€€€€Í•ÉÙ¥”¹µ…¹Õ…±¥Í…‰±•€ô€…Í•ÉÙ¥”¹…Ñ¥Ù”ì(€€€€€€€½¹ÍĞ‰±½­•‘	å5…É¥¸€ôÉ•ÅÕ•ÍÑ•‘Ñ¥Ù”€˜˜•¹™½É•M•ÉÙ¥•5…É¥¹Õ…É¡Í•ÉÙ¥”¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€¥˜€¡‰±½­•‘	å5…É¥¸¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~nDƒffƒb«f?fbçfGfƒbŸfb»b¿fb¤ƒ
¬‘íÍ•ÉÙ¥”¹¹…µ•÷
ìƒfbfƒbÏbçbÇfbœƒbffƒffƒb«fffb¤ƒbŸffbËf#fGb¼ƒf#fbœƒf+f#b³b¼ƒfbËf#fGb¼ƒb£b¿f+fƒfbßbŸb£fƒfbÇb£b´¸ƒbçb¿fGfƒbŸfbÏbçbÄƒb¯fƒb·bŸf#fƒfbÇb¤ƒbb»bÇf$¹€°ÁÉ½Ù¥‘•ÉM•ÉÙ¥•Í-•å‰½…É¡ÁÉ½Ù¥‘•É%°Á±…Ñ™½É´°9Õµ‰•È¹¥Í¥¹¥Ñ”¡Á…”¤€üÁ…”€è€À¤¤ì(€€€€€€€½¹ÍĞ½Õ¹Ğ€ôÁÉ½Ù¥‘•ÉM½Á•‘M•ÉÙ¥•Ì¡ÁÉ½Ù¥‘•É%¤¹™¥±Ñ•È¡¥Ñ•´€ôøÁ±…Ñ™½É´€ôôô€‰…±°ˆñğMÑÉ¥¹œ¡¥Ñ•´¹Á±…Ñ™½É´€üü€‰½Ñ¡•Èˆ¤€ôôôÁ±…Ñ™½É´¤¹±•¹Ñ ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~À€‘íÁÉ½Ù¥‘•È¹¹…µ•õq»Â~NƒbŸffbÏfè€‘íÁ±…Ñ™½É´€ôôô€‰…±°ˆ€ü€‹ffƒbŸfbfbÏbŸfˆ€èÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Á±…Ñ™½É´¥õq»Â~N(ƒbçb¿b¼ƒbŸfb»b¿fbŸb¨è€‘í½Õ¹Ñõq¹q»b«f€‘íÍ•ÉÙ¥”¹…Ñ¥Ù”€ü€‹b«fbçf+fˆ€è€‹b«bçbßf+f‰ôƒbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»Šr¿Šv0ƒffb«fbçf+fƒf#bŸfb—fbëbŸb„ƒŠPƒÂ~JÀƒfb«bçb¿f+fƒbŸfbÏbçbÄé€°ÁÉ½Ù¥‘•ÉM•ÉÙ¥•Í-•å‰½…É¡ÁÉ½Ù¥‘•É%°Á±…Ñ™½É´°9Õµ‰•È¹¥Í¥¹¥Ñ”¡Á…”¤€üÁ…”€è€À¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í½Á•|ˆ¤€˜˜€…‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}Í½Á•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½ÉµÌ€ôl‰İ¡…ÑÍ…ÁÀˆ°€‰Ñ•±•É…´ˆ°€‰¥¹ÍÑ…É…´ˆ°€‰å½ÕÑÕ‰”ˆ°€‰Ñİ¥ÑÑ•Èˆ°€‰™…•‰½½¬ˆ°€‰Ñ¥­Ñ½¬ˆ°€‰Ñ¡É•…‘Ìˆ°€‰Í¹…Á¡…Ğˆ°€‰½Ñ¡•È‰tì(€€€€€€€½¹ÍĞÁ±…Ñ™½ÉµI½İÌ€ômtì(€€€€€€€™½È€¡±•Ğ¥¹‘•à€ô€Àì¥¹‘•à€ğÁ±…Ñ™½ÉµÌ¹±•¹Ñ ì¥¹‘•à€¬ô€È¤Á±…Ñ™½ÉµI½İÌ¹ÁÕÍ ¡Á±…Ñ™½ÉµÌ¹Í±¥”¡¥¹‘•à°¥¹‘•à€¬€È¤¹µ…À¡Á±…Ñ™½É´€ôø€¡ìÑ•áĞèƒÂ~N€‘íÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Á±…Ñ™½É´¥ôƒffbİ€°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|‘í¥‘õ}Á±…Ñ™½Éµ|‘íÁ±…Ñ™½Éµõ€ô¤¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~R\€‘íÁÉ½Ù¥‘•È¹¹…µ•õq¹q»bŸb»b«bÄƒbŸffbÏfƒbŸfbÃf(ƒf+b»b¿ffƒfbÃbœƒbŸffbËf#fGb¼ƒffbÜé€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~NŒƒffƒb»b¿fbŸb¨ƒbŸfbÇbÓfˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|‘í¥‘õ}É…Í¡Å€õt°mìÑ•áĞè€‹Â~:ƒffƒbŸfbÇbÓfƒbŸffb³bŸff(ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|‘í¥‘õ}™É••}É…Í¡Å€õt°€¸¸¹Á±…Ñ™½ÉµI½İÌ°mìÑ•áĞè€‹Â~:¸ƒbfbçbŸb ƒf#b£bßbŸfbŸb¨ƒf#bŸbÓb«bÇbŸfbŸb¨ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|‘í¥‘õ}‘¥¥Ñ…±€õt°mìÑ•áĞè€‹Â~€ƒb«fbçf+fƒbŸfbÃfbŸb„ƒbŸfbŸb×bßfbŸbçf(ˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|‘í¥‘õ}…¥}…Ñ¥Ù…Ñ¥½¹€õt°mìÑ•áĞè€‹Â~2@ƒbÓbŸffƒffƒbŸfbfbÏbŸfˆ°…±±‰…­}‘…Ñ„èÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|‘í¥‘õ}…±±€õt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfffbËf#fGb¿f+fˆ°…±±‰…­}‘…Ñ„è€‰ÁÉ½Ù¥‘•É}±¥ÍĞˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁÉ½Ù¥‘•É}Í½Á•}Í•Ñ|¡q¬¥|¡É…Í¡Åñ™É••}É…Í¡Åñ‘¥¥Ñ…±ñ…¥}…Ñ¥Ù…Ñ¥½¹ñ…±±ñÁ±…Ñ™½Éµ}m„µèÀ´å}t¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡µ…Ñ¡lÅt¤¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€¥˜€¡ÁÉ½Ù¥‘•È¹Í½Á”€ôôô€‰™É••}É…Í¡Äˆ¤ÁÉ½Ù¥‘•È¹™É••M•ÉÙ¥•Ì€ôÑÉÕ”ì(€€€€€€€ÁÉ½Ù¥‘•È¹Í½Á”€ôµ…Ñ¡lÉtì(€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥±Ñ•È¡¥Ñ•´€ôø¥Ñ•´¹ÁÉ½Ù¥‘•É%€ôôôÁÉ½Ù¥‘•È¹¥¤¤ì(€€€€€€€€€€€Í•ÉÙ¥”¹Í½Á•¥Í…‰±•€ô€…ÁÉ½Ù¥‘•ÉM•ÉÙ¥•%¹M½Á”¡Í•ÉÙ¥”°ÁÉ½Ù¥‘•È¤ì(€€€€€€€€€€€¥˜€¡Í•ÉÙ¥”¹Í½Á•¥Í…‰±•¤Í•ÉÙ¥”¹…Ñ¥Ù”€ô™…±Í”ì(€€€€€€€€€€€•±Í”¥˜€¡Í•ÉÙ¥”¹µ…¹Õ…±¥Í…‰±•€„ôôÑÉÕ”€˜˜Í•ÉÙ¥”¹±½ÍÍAÉ½Ñ•Ñ¥½¹	±½­•€„ôôÑÉÕ”¤Í•ÉÙ¥”¹…Ñ¥Ù”€ôÑÉÕ”ì(€€€€€€€ô(€€€€€€€Í…Ù” ¤ì(€€€€€€€½¹ÍĞÍ•±•Ñ•‘M½Á”€ôµ…Ñ¡lÉtì(€€€€€€€½¹ÍĞÍ•±•Ñ•‘1…‰•°€ôÍ•±•Ñ•‘M½Á”¹ÍÑ…ÉÑÍ]¥Ñ  ‰Á±…Ñ™½Éµ|ˆ¤€ü€‘íÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Í•±•Ñ•‘M½Á”¹Í±¥” ‰Á±…Ñ™½Éµ|ˆ¹±•¹Ñ ¤¥ôƒffbİ€€èÍ•±•Ñ•‘M½Á”€ôôô€‰‘¥¥Ñ…°ˆ€ü€‹bŸfbfbçbŸb ƒf#bŸfb£bßbŸfbŸb¨ƒf#bŸfbŸbÓb«bÇbŸfbŸb¨ˆ€èÍ•±•Ñ•‘M½Á”€ôôô€‰…¥}…Ñ¥Ù…Ñ¥½¸ˆ€ü€‹b«fbçf+fƒbŸfbÃfbŸb„ƒbŸfbŸb×bßfbŸbçf(ˆ€èÍ•±•Ñ•‘M½Á”€ôôô€‰™É••}É…Í¡Äˆ€ü€‹bŸfbÇbÓfƒbŸffb³bŸff(ˆ€èÍ•±•Ñ•‘M½Á”€ôôô€‰É…Í¡Äˆ€ü€‹bŸfbÇbÓfˆ€è€‹ffƒbŸfbfbÏbŸfˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb«b»b×f+bÔƒbŸffbËf#fGb¼ƒ
¬‘íÁÉ½Ù¥‘•È¹¹…µ•÷
ìƒb—ff$ƒfbÏf€‘íÍ•±•Ñ•‘1…‰•±ô¹q¹q»ffƒb«bãfbÄƒfffbËf#fGb¼ƒb»b¿fbŸb¨ƒbŸfbfbÏbŸfƒbŸfbb»bÇf$¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~R\ƒb—b¿bŸbÇb¤ƒbŸffbËf#fGb¿f+fˆ°…±±‰…­}‘…Ñ„è€‰ÁÉ½Ù¥‘•É}±¥ÍĞˆõt°mìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb«b·ffˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½Ù¥‘•É}…‘‘}µ•…Ñ•Œˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÍ•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€İ…¥Ñ¥¹½ÉI•İ…É¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É…µ•5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É¥¥Ñ…±5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É¥5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É	É½…‘…ÍĞ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­¥¹è€‰µ•…Ñ•Œˆ°ÍÑ•Àè€‰¹…µ”ˆ°Í•ÉÙ¥•ÍUÉ°è€‰¡ÑÑÁÌè¼½µ•…Ñ•Œµ•¹Ñ•È¹½´½±±M•ÉÙ¥•Ì¹Á¡Àˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒb—bÛbŸfb¤ƒfbËf#b¼ƒb³b¿f+b½q¹q¸Ç¾â?ŠŒƒbbÇbÏfƒbŸbÏfƒbŸffbËf#b¿b0ƒfb¯fè5•…•¹Ñ•Èˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½Ù¥‘•É}…‘‘}…¤ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÍ•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€İ…¥Ñ¥¹½ÉI•İ…É¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É…µ•5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É¥¥Ñ…±5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É¥5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É	É½…‘…ÍĞ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­¥¹è€‰…¤ˆ°Í½Á”è€‰…±°ˆ°ÍÑ•Àè€‰¹…µ”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒb—bÛbŸfb¤ƒfbËf#b¼ƒbÓbŸffƒfffƒbŸfbfbÏbŸfq¹q¸Ç¾â?ŠŒƒbbÇbÏfƒbŸbÏfƒbŸffbËf#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½Ù¥‘•É}…‘‘}™É••}É…Í¡Äˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÍ•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€İ…¥Ñ¥¹½ÉI•İ…É¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É…µ•5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É¥¥Ñ…±5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É¥5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É	É½…‘…ÍĞ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­¥¹è€‰™É••}É…Í¡Äˆ°Í½Á”è€‰™É••}É…Í¡Äˆ°™É••M•ÉÙ¥•ÌèÑÉÕ”°ÍÑ•Àè€‰¹…µ”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~:ƒb—bÛbŸfb¤ƒfbËf#b¼ƒbÇbÓfƒfb³bŸff(ƒb»bŸbÕq¹q»b«f?b×ffGfƒffƒb»b¿fb¤ƒff(ƒfbÏfƒffb×b«fbœƒb«ffbŸb›f+f/bŸb0ƒf#fbœƒb«bãfbÄƒbŸfffb×b¤ƒfffbÏb«b»b¿ff+fƒb—fbœƒbçfb¼ƒf#b³f#b¼ƒb»b¿fbŸb¨ƒffbçfGfb¤ƒff+fbœ¹q¹q¸Ç¾â?ŠŒƒbbÇbÏfƒbŸbÏfƒbŸffbËf#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}…‘‘}Í½Á•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ½Á”€ô‘…Ñ„¹Í±¥” ‰ÁÉ½Ù¥‘•É}…‘‘}Í½Á•|ˆ¹±•¹Ñ ¤ì(€€€€€€€¥˜€ …l‰É…Í¡Äˆ°€‰™É••}É…Í¡Äˆ°€‰‘¥¥Ñ…°ˆ°€‰…¥}…Ñ¥Ù…Ñ¥½¸ˆ°€‰…±°‰t¹¥¹±Õ‘•Ì¡Í½Á”¤€˜˜€„½yÁ±…Ñ™½Éµ}m„µèÀ´å}t¬¼¹Ñ•ÍĞ¡Í½Á”¤¤É•ÑÕÉ¸ì(€€€€€€€µ…¹‘…Ñ½ÉåMÕ‰ÍÉ¥ÁÑ¥½¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…‘µ¥¹1½½­ÕÁM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì…½Õ¹Ñ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÍ•ÉÙ¥•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€İ…¥Ñ¥¹½ÉI•İ…É¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É…µ•5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É¥¥Ñ…±5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É¥5…É­ÕÀ¹‘•±•Ñ”¡ÕÍ•É%¤ìİ…¥Ñ¥¹½É	É½…‘…ÍĞ¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­¥¹è€‰ÁÉ½Ù¥‘•Èˆ°Í½Á”°™É••M•ÉÙ¥•ÌèÍ½Á”€ôôô€‰™É••}É…Í¡Äˆ°ÍÑ•Àè€‰¹…µ”ˆô¤ì(€€€€€€€½¹ÍĞÍ½Á•1…‰•°€ôÍ½Á”¹ÍÑ…ÉÑÍ]¥Ñ  ‰Á±…Ñ™½Éµ|ˆ¤€ü€‘íÁÉ½Ù¥‘•ÉM•Ñ¥½¹1…‰•°¡Í½Á”¹Í±¥” ‰Á±…Ñ™½Éµ|ˆ¹±•¹Ñ ¤¥ôƒffbİ€€èÍ½Á”€ôôô€‰‘¥¥Ñ…°ˆ€ü€‹bŸfbfbçbŸb ƒf#bŸfb£bßbŸfbŸb¨ƒf#bŸfbŸbÓb«bÇbŸfbŸb¨ˆ€èÍ½Á”€ôôô€‰…¥}…Ñ¥Ù…Ñ¥½¸ˆ€ü€‹b«fbçf+fƒbŸfbÃfbŸb„ƒbŸfbŸb×bßfbŸbçf(ˆ€èÍ½Á”€ôôô€‰™É••}É…Í¡Äˆ€ü€‹bŸfbÇbÓfƒbŸffb³bŸff(ˆ€èÍ½Á”€ôôô€‰É…Í¡Äˆ€ü€‹bŸfbÇbÓfˆ€è€‹ffƒbŸfbfbÏbŸfˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠzTƒb—bÛbŸfb¤ƒfbËf#b¼ƒŠP€‘íÍ½Á•1…‰•±õq¹q¸Ç¾â?ŠŒƒbbÇbÏfƒbŸbÏfƒbŸffbËf#b¼¹€°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½Ù¥‘•É}…‘ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒbŸb»b«bÄƒbŸffbÏfƒbŸfbÃf(ƒbÏf+b»b¿ffƒbŸffbËf#fGb¼¸ƒbÏf+bãfbÄƒffbÜƒff(ƒbŸffbÏfƒbŸffb·b¿b¿b0ƒf#f+ffffƒbŸb»b«f+bŸbÄƒbŸffbËf#b¼ƒbŸfbÓbŸffƒb—bÃbœƒfbŸfƒf+b»b¿fƒffƒbŸfbfbÏbŸf¸ˆ°ÁÉ½Ù¥‘•É‘‘M½Á•-•å‰½…É¡™…±Í”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}‘•±•Ñ•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}‘•±•Ñ•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞ‰•™½É”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹±•¹Ñ ì(€€€€€€€ÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥±Ñ•È¡ÁÉ½Ù¥‘•È€ôøÁÉ½Ù¥‘•È¹¥€„ôô¥¤ì(€€€€€€€ÍÑ½É”¹Í•ÉÙ¥•Ì€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€„ôô¥¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒbŸffbËf#fGb¼ƒf#b·bÃf€‘í‰•™½É”€´ÍÑ½É”¹Í•ÉÙ¥•Ì¹±•¹Ñ¡ôƒb»b¿fb¤ƒfbÇb«b£bßb¤ƒb£f¹€°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Ñ•ÍÑ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}Ñ•ÍÑ|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÑ•ÍÑAÉ½Ù¥‘•È¡ÁÉ½Ù¥‘•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹‰…±…¹•U¹…Ù…¥±…‰±”€ü€‹ŠrƒbŸfbŸb«b×bŸfƒb£bŸffbËf#fGb¼ƒfbŸb³b´ƒbçb£bÄƒbŸb»b«b£bŸbÄƒbŸfb»b¿fbŸb«b0ƒfffƒf#bŸb³fb«fƒfbœƒb«b¿bçfƒfbÇbŸb‡b¤ƒbŸfbÇb×f+b¼¸ˆ€è€‹ŠrƒbŸb«b×bŸfA$ƒfbŸb³b´ƒf#b«fb¨ƒfbÇbŸb‡b¤ƒbŸfbÇb×f+b¼¸ˆ°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•É%¤¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹ÍĞµ•ÍÍ…”€ôMÑÉ¥¹œ¡•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#fˆ¤ì(€€€€€€€€€€€½¹ÍĞÍ…™•5•ÍÍ…”€ômÁÉ½Ù¥‘•Èü¹…Á¥-•ä°ÁÉ½Ù¥‘•Èü¹ÕÍ•É¹…µ•t¹™¥±Ñ•È¡	½½±•…¸¤¹É•‘Õ” ¡Ñ•áĞ°Í•É•Ğ¤€ôøÑ•áĞ¹ÍÁ±¥Ğ¡MÑÉ¥¹œ¡Í•É•Ğ¤¤¹©½¥¸ ‰ofb»ff)tˆ¤°µ•ÍÍ…”¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0ƒfbÓfƒbŸb»b«b£bŸbÄƒbŸfbŸb«b×bŸféq¸‘í•Í…Á•!Ñµ°¡Í…™•5•ÍÍ…”¥õ€°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•É%¤¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}Íå¹|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}Íå¹|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÍå¹AÉ½Ù¥‘•È¡ÁÉ½Ù¥‘•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fb¨ƒfbËbŸffb¤ƒbŸfb»b¿fbŸb¨ƒf#bŸfbbÏbçbŸbÄƒf#bŸffb»bËf#fƒb£fb³bŸb´¹q¹q»bŸfb—b³fbŸff(è€‘íÉ•ÍÕ±Ğ¹Ñ½Ñ…±õq»bŸffbÛbŸfb¤è€‘íÉ•ÍÕ±Ğ¹…‘‘•‘õq»bŸffb·b¿b¯b¤è€‘íÉ•ÍÕ±Ğ¹ÕÁ‘…Ñ•‘õq»Â~N˜ƒfb»bËf#fbŸb¨ƒb«fƒb«b·b¿f+b¯fbœè€‘íÉ•ÍÕ±Ğ¹ÍÑ½­UÁ‘…Ñ•€üü€Áõq»bŸffbçbßfb¤ƒbŸfb³b¿f+b¿b¤è€‘íÉ•ÍÕ±Ğ¹‘¥Í…‰±•‘9•Ü€üü€Áõq¹q»Â~JÀƒbÏbçbÄƒffƒb»b¿fb¤ƒf+f?b³fb ƒffƒbŸffbËf#fGb¼ƒbŸffbÇb«b£bßb¤ƒb£fƒfbäƒfbŸfbĞƒbŸffbÏfƒbŸfb·bŸff+blƒf#bŸfbÏbçbÄƒbŸffbçb¿fGfƒf+b¿f#f+f/bœƒf+b£ff$ƒffff#ff/bœƒb·b«f$ƒbŸbÏb«bçbŸb¿b«fƒffƒbÏbçbÄƒbŸffbËf#fGb¼¹q»Šjƒ¾â<ƒbŸfb»b¿fbŸb¨ƒbŸfb³b¿f+b¿b¤ƒbbÛf+fb¨ƒb£b·bŸfb¤ƒŠv0ƒfffbÇbŸb³bçb¤¸ƒbŸfb«b´ƒ
¯bŸb»b«f+bŸbÄƒb»b¿fbŸb¨ƒbŸffbËf#fGb¿
ìƒffbÃbœƒbŸffbËf#fGb¼ƒb¯fƒfbçfGfƒbŸfb»b¿fb¤ƒbŸffbßff#b£b¤¹q»Â~N0ƒbŸfb»b¿fb¤ƒbŸfb«f(ƒb«b·ffƒbŸfbŸbÏfƒffbÏfƒffƒfbËf#fGb¼ƒb‹b»bÄƒb«b£ff$ƒfbÏb»b¤ƒfbÏb«ffb§b0ƒf#f+bãfbÄƒbŸbÏfƒfbËf#fGb¿fbœƒff(ƒfbŸb›fb¤ƒbŸfb«fbçf+fbŸb¨¹€°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹ÍĞµ•ÍÍ…”€ôMÑÉ¥¹œ¡•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#fˆ¤ì(€€€€€€€€€€€½¹ÍĞÍ…™•5•ÍÍ…”€ômÁÉ½Ù¥‘•Èü¹…Á¥-•ä°ÁÉ½Ù¥‘•Èü¹ÕÍ•É¹…µ•t¹™¥±Ñ•È¡	½½±•…¸¤¹É•‘Õ” ¡Ñ•áĞ°Í•É•Ğ¤€ôøÑ•áĞ¹ÍÁ±¥Ğ¡MÑÉ¥¹œ¡Í•É•Ğ¤¤¹©½¥¸ ‰ofb»ff)tˆ¤°µ•ÍÍ…”¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0ƒfbÓfb¨ƒbŸffbËbŸffb¤éq¸‘í•Í…Á•!Ñµ°¡Í…™•5•ÍÍ…”¥õ€°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•É%¤¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}‰…±…¹•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÁÉ½Ù¥‘•É=ÉQ¡É½Ü¡9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}‰…±…¹•|ˆ°€ˆˆ¤¤¤ì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÑ•ÍÑAÉ½Ù¥‘•È¡ÁÉ½Ù¥‘•È¹¥¤ì(€€€€€€€€€€€¥˜€¡É•ÍÕ±Ğ¹‰…±…¹•U¹…Ù…¥±…‰±”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒbŸfbŸb«b×bŸfƒb£f ‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹¹…µ”¥ôƒfbŸb³b·b0ƒfffA$ƒfbœƒf+b¿bçfƒfbÇbŸb‡b¤ƒbŸfbÇb×f+b¼¹€°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•È¹¥¤¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒbÇb×f+b¼€‘íÁÉ½Ù¥‘•È¹¹…µ•ôè€‘í™½Éµ…Ñ9Õµ‰•È¡¹Õµ‰•ÉY…±Õ”¡É•ÍÕ±Ğü¹‰…±…¹”€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹‰…±…¹”°ÁÉ½Ù¥‘•È¹‰…±…¹”¤°€Ğ¥ô€‘íÉ•ÍÕ±Ğü¹ÕÉÉ•¹ä€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹ÕÉÉ•¹ä€üüÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€ˆ‰õ€°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•È¹¥¤¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}‰…±…¹•|ˆ°€ˆˆ¤¤ì(€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€€€€€½¹ÍĞµ•ÍÍ…”€ôMÑÉ¥¹œ¡•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#fˆ¤ì(€€€€€€€€€€€½¹ÍĞÍ…™•5•ÍÍ…”€ômÁÉ½Ù¥‘•Èü¹…Á¥-•ä°ÁÉ½Ù¥‘•Èü¹ÕÍ•É¹…µ•t¹™¥±Ñ•È¡	½½±•…¸¤¹É•‘Õ” ¡Ñ•áĞ°Í•É•Ğ¤€ôøÑ•áĞ¹ÍÁ±¥Ğ¡MÑÉ¥¹œ¡Í•É•Ğ¤¤¹©½¥¸ ‰ofb»ff)tˆ¤°µ•ÍÍ…”¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0ƒb«bçbÃbÄƒb«b·b¿f+b¬ƒbŸfbÇb×f+b¼éq¸‘í•Í…Á•!Ñµ°¡Í…™•5•ÍÍ…”¥õ€°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•É%¤¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}…±•ÉÑ}Ñ¡É•Í¡½±‘|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}…±•ÉÑ}Ñ¡É•Í¡½±‘|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø9Õµ‰•È¡¥Ñ•´¹¥¤€ôôôÁÉ½Ù¥‘•É%¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€ÁÉ½Ù¥‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì­¥¹è€‰ÁÉ½Ù¥‘•É}…±•ÉÑ}Ñ¡É•Í¡½±ˆ°ÍÑ•Àè€‰±½İ}‰…±…¹•}Ñ¡É•Í¡½±ˆ°ÁÉ½Ù¥‘•É%ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒb«fb£f+fƒbŸfb»fbŸbØƒbÇb×f+b¼ƒbŸffbËf#fGb¼ƒ
¬‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹¹…µ”¥÷
íq¹q»bŸfbÇb×f+b¼ƒbŸfb·bŸff(è€‘íÁÉ½Ù¥‘•È¹‰…±…¹”€üü€‹bëf+bÄƒfbçbÇf#f‰ô€‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€ˆˆ¥õq»b·b¼ƒbŸfb«fb£f+fƒbŸfb·bŸff(è€‘í9Õµ‰•È¡ÁÉ½Ù¥‘•È¹±½İ	…±…¹•Q¡É•Í¡½±¤€ø€À€ü€‘íÁÉ½Ù¥‘•È¹±½İ	…±…¹•Q¡É•Í¡½±‘ô€‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€ˆˆ¥õ€€è€‹bëf+bÄƒffbçfGf‰õq¹q»bbÇbÏfƒb·b¼ƒbŸfb«fb£f+fƒb£bçffb¤ƒbŸffbËf#fGb¼€£fb¯bŸfè€Ô¤¸ƒbbÇbÏf€Àƒfb—f+fbŸfƒbŸfb«fb£f+f¹€°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½Ù¥‘•É}¥¹™½|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÁÉ½Ù¥‘•É}¥¹™½|ˆ°€ˆˆ¤¤¤ì(€€€€€€€¥˜€ …ÁÉ½Ù¥‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸffbËf#fGb¼ƒbëf+bÄƒff#b³f#b¼¸ˆ°ÁÉ½Ù¥‘•É	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞ¡•…±Ñ €ôÁÉ½Ù¥‘•È¹¡•…±Ñ¡MÑ…ÑÕÌ€ôôô€‰¡•…±Ñ¡äˆ€ü€‹fb«b×fˆ€èÁÉ½Ù¥‘•È¹¡•…±Ñ¡MÑ…ÑÕÌ€ôôô€‰Õ¹…Ù…¥±…‰±”ˆ€ü€‹bëf+bÄƒfb«bŸb´ˆ€è€‹ffƒf+f?fb·bÔƒb£bçb¼ˆì(€€€€€€€½¹ÍĞ•Í…Á•‘ÉÉ½È€ôÁÉ½Ù¥‘•È¹¡•…±Ñ¡1…ÍÑÉÉ½È€ü•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹¡•…±Ñ¡1…ÍÑÉÉ½È¤€è€ˆˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~R\€‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹¹…µ”¥õq¹q»bŸfbÇbŸb£bÜè€‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹ÕÉ°¥õq»bŸfff#bäè€‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹…Á¥MÑå±”€üü€‹bçbŸfˆ¥õq»bŸfffb«bŸb´èƒfb·ff#báq»bŸfb·bŸfb¤è€‘íÁÉ½Ù¥‘•È¹…Ñ¥Ù”€„ôô™…±Í”€ü€‹ffbçfGfˆ€è€‹fb«f#ff‰õq»b×b·b¤ƒbŸfbŸb«b×bŸfè€‘í¡•…±Ñ¡ô‘íÁÉ½Ù¥‘•È¹¡•…±Ñ¡AÉ½‰”€ü€€£b£f#bŸbÏbßb¤€‘íÁÉ½Ù¥‘•È¹¡•…±Ñ¡AÉ½‰”€ôôô€‰‰…±…¹”ˆ€ü€‹fbÇbŸb‡b¤ƒbŸfbÇb×f+b¼ˆ€è€‹fbŸb›fb¤ƒbŸfb»b¿fbŸb¨‰ô¥€€è€ˆ‰õq»bŸfbÇb×f+b¼è€‘íÁÉ½Ù¥‘•È¹‰…±…¹”€üü€‹bëf+bÄƒfbçbÇf#f‰ô€‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€ˆˆ¥õq»b·b¼ƒbŸfb«fb£f+fè€‘í9Õµ‰•È¡ÁÉ½Ù¥‘•È¹±½İ	…±…¹•Q¡É•Í¡½±¤€ø€À€ü€‘íÁÉ½Ù¥‘•È¹±½İ	…±…¹•Q¡É•Í¡½±‘ô€‘í•Í…Á•!Ñµ°¡ÁÉ½Ù¥‘•È¹ÕÉÉ•¹ä€üü€ˆˆ¥õ€€è€‹bëf+bÄƒffbçfGf‰õq»b‹b»bÄƒfb·bÔƒb×b·b¤è€‘íÁÉ½Ù¥‘•È¹¡•…±Ñ¡¡•­•‘Ğ€üü€‹ffƒf+b«f‰õq»b‹b»bÄƒfbËbŸffb¤è€‘íÁÉ½Ù¥‘•È¹±…ÍÑMå¹Ğ€üü€‹ffƒb«b«f‰ô‘í•Í…Á•‘ÉÉ½È€üq»b‹b»bÄƒb»bßbŒè€‘í•Í…Á•‘ÉÉ½Éõ€€è€ˆ‰õ€°ÁÉ½Ù¥‘•É%¹™½-•å‰½…É¡ÁÉ½Ù¥‘•È¹¥¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰É…Í¡Å}…‘ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzW¾âgbŸb»b«bÄƒbŸfffb×b¤ƒbŸfb«f(ƒb«bÇf+b¼ƒb—bÛbŸfb¤ƒb»b¿fbŸb¨ƒffbœèˆ°É…Í¡Å‘µ¥¹-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…¥}…Ñ¥Ù…Ñ¥½¹}…‘ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìµ½‘”è€‰…¥}…Ñ¥Ù…Ñ¥½¸ˆ°ÍÑ•Àè€‰¹…µ”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~ƒ¾âgb—bÛbŸfb¤ƒb«fbçf+fƒbÃfbŸb„ƒbŸb×bßfbŸbçf)q¹q»Â~NtƒbbÇbÏfƒbŸbÏfƒbŸfb»b¿fb§b0ƒfb¯féq¹q»b«fbçf+f•µ¥¹¤AÉ¼ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰É…Í¡Å}Á±…Ñ™½Éµ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ô±…ÍÍ¥™åAÉ½Ù¥‘•ÉM•ÉÙ¥”¡ìÁ±…Ñ™½É´è‘…Ñ„¹É•Á±…” ‰É…Í¡Å}Á±…Ñ™½Éµ|ˆ°€ˆˆ¤ô¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰¹…µ”ˆ°Á±…Ñ™½É´ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠzW¾âgb—bÛbŸfb¤ƒb»b¿fb¤ƒfffb×b¤€‘íÁ±…Ñ™½Éµõq¹q»Â~NtƒbbÇbÏfƒbŸbÏfƒbŸfb»b¿fb§b0ƒfb¯fèƒfb«bŸb£bçf+fƒbçbÇb¡€°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í•ÉÙ¥•}…‘ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰Á±…Ñ™½É´ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠzTƒbbÇbÏfƒbŸbÏfƒbŸfffb×b§b0ƒfb¯fèƒb«f+ff+b³bÇbŸfƒbf ƒf#bŸb«bÏbŸb ƒbf ƒbŸfbÏb«fbÇbŸf¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í•ÉÙ¥•}±¥ÍĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÑ•áĞ€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹±•¹Ñ €üÍÑ½É”¹Í•ÉÙ¥•Ì¹µ…À¡Í•ÉÙ¥”€ôøì(€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€üÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôøMÑÉ¥¹œ¡¥Ñ•´¹¥¤€ôôôMÑÉ¥¹œ¡Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤¤€èÕ¹‘•™¥¹•ì(€€€€€€€€€€€½¹ÍĞ…‘µ¥¸€ô•ÑUÍ•È¡=]9I}%¤ì(€€€€€€€€€€€½¹ÍĞÍ…±•AÉ¥”€ô€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•AÉ¥•½É¥ÍÁ±…å%¹	…Í”¡Í•ÉÙ¥”¤°…‘µ¥¸¤¥ô‘í…‘µ¥¸¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€ì(€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•ÉI…Ñ”€ô9Õµ‰•È¡Í•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉAÉ¥”€üüÍ•ÉÙ¥”¹É…Ñ”¤ì(€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•ÉAÉ¥•Q•áĞ€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€˜˜9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÁÉ½Ù¥‘•ÉI…Ñ”¤€ü€ğƒb«fffb¤ƒbŸffbËf#b¼è€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡ÁÉ½Ù¥‘•ÉI…Ñ”¥ô€‘íÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉÕÉÉ•¹ä€üüÁÉ½Ù¥‘•Èü¹ÕÉÉ•¹ä€üü€‰UM‰ô€‘íÍ•ÉÙ¥•AÉ¥•U¹¥ÑQ•áĞ¡Í•ÉÙ¥”¥õ€€è€ˆˆì(€€€€€€€€€€€½¹ÍĞ…µ½Õ¹ÑQ•áĞ€ôÍ•ÉÙ¥”¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ€üƒbŸffb»bËf#fè€‘íÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¹±•¹Ñ €è€Áõ€€èƒbŸffff+b¤è€‘íÍ•ÉÙ¥”¹ÅÕ…¹Ñ¥Ñä€üü€Åõ€ì(€€€€€€€€€€€É•ÑÕÉ¸€Œ‘íÍ•ÉÙ¥”¹¥‘ôƒŠP€‘íÍ•ÉÙ¥”¹Á±…Ñ™½ÉµôƒŠP€‘íÍ•ÉÙ¥”¹¹…µ•õq¸‘í…µ½Õ¹ÑQ•áÑôğƒbÏbçbÄƒbŸfb£f+bäè€‘íÍ…±•AÉ¥•ô€‘íÍ•ÉÙ¥•AÉ¥•U¹¥ÑQ•áĞ¡Í•ÉÙ¥”¥ô‘íÁÉ½Ù¥‘•ÉAÉ¥•Q•áÑõ€ì(€€€€€€€ô¤¹©½¥¸ ‰q¹q¸ˆ¤€è€‹fbœƒb«f#b³b¼ƒb»b¿fbŸb¨ƒfbÛbŸfb¤ƒb·bŸff+f/bœ¸ˆì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•	ÕÑÑ½¹Ì€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™±…Ñ5…À¡Í•ÉÙ¥”€ôømmìÑ•áĞèƒŠjg¾â<€‘íÍ•ÉÙ¥”¹Á±…Ñ™½Éµôğ€‘íÍ•ÉÙ¥”¹¹…µ•ô€Œ‘íÍ•ÉÙ¥”¹¥‘õ€°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}¥¹™½|‘íÍ•ÉÙ¥”¹¥‘õ€õt°mìÑ•áĞè€‹ŠzTƒb—bÛbŸfb¤ƒb»b¿fb¤ƒbb»bÇf$ˆ°…±±‰…­}‘…Ñ„è€‰É…Í¡Å}…‘ˆô°ìÑ•áĞè€‹Â~^Dƒb·bÃfƒfbÃfƒbŸfb»b¿fb¤ˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}‘•±•Ñ•|‘íÍ•ÉÙ¥”¹¥‘õ€õut¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N,ƒfbŸb›fb¤ƒbŸfb»b¿fbŸb©q¹q¸‘íÑ•áÑõ€°ì¥¹±¥¹•}­•å‰½…Éèl¸¸¹Í•ÉÙ¥•	ÕÑÑ½¹Ì°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfff#b·b¤ƒbŸfb«b·ffˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…¹Õ…±}…¥}Í•ÉÙ¥•Í}‘•±•Ñ•}±¥ÍĞˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€µ…¹Õ…±¥M•ÉÙ¥••±•Ñ•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•Ì€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹µ…¹Õ…±Ñ¥Ù…Ñ¥½¸€ôôôÑÉÕ”€˜˜¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥•Ì¹±•¹Ñ ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹fbœƒb«f#b³b¼ƒb»b¿fbŸb¨ƒb«fbçf+fƒbÃfbŸb„ƒf+b¿f#f+b¤ƒfb·bÃffbœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~€ƒb—bÛbŸfb¤ƒb«fbçf+fƒbÃfbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰…¥}…Ñ¥Ù…Ñ¥½¹}…‘ˆõt°mìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~^Dƒb·bÃfƒb»b¿fb¤ƒb«fbçf+fƒbÃfbŸb„ƒf+b¿f#f+b¥q¹q»bŸb»b«bÄƒbŸfb»b¿fb¤ƒbŸfb«f(ƒb«bÇf+b¼ƒb·bÃffbœ¸ƒfbÃfƒbŸffbŸb›fb¤ƒb«bçbÇbØƒbŸfb»b¿fbŸb¨ƒbŸff+b¿f#f+b¤ƒffbÜ¹€°µ…¹Õ…±¥M•ÉÙ¥•Í•±•Ñ•-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•Í}‘•±•Ñ•}Á…•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•Í}‘•±•Ñ•}Á…•|ˆ°€ˆˆ¤¤ì(€€€€€€€¥˜€ …9Õµ‰•È¹¥Í%¹Ñ••È¡Á…”¤ñğÁ…”€ğ€À¤É•ÑÕÉ¸ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~^DƒbŸb»b«bÄƒb»b¿fb¤ƒb«fbçf+fƒbŸfbÃfbŸb„ƒbŸff+b¿f#f+b¤ƒbŸfb«f(ƒb«bÇf+b¼ƒb·bÃffbœèˆ°µ…¹Õ…±¥M•ÉÙ¥•Í•±•Ñ•-•å‰½…É¡Á…”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}Í•±•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yµ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}Í•±•Ñ|¡q¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥•%€˜˜¥Ñ•´¹µ…¹Õ…±Ñ¥Ù…Ñ¥½¸€ôôôÑÉÕ”€˜˜¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡¥Ñ•´¤¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbŸff+b¿f#f+b¤ƒbëf+bÄƒff#b³f#b¿b¤ƒbf ƒb·f?bÃfb¨ƒfbÏb£ff/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb»b¿fbŸb¨ƒbŸfb«fbçf+fƒbŸff+b¿f#f+b¤ˆ°…±±‰…­}‘…Ñ„è€‰µ…¹Õ…±}…¥}Í•ÉÙ¥•Í}‘•±•Ñ•}±¥ÍĞˆõutô¤ì(€€€€€€€µ…¹Õ…±¥M•ÉÙ¥••±•Ñ•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%°Á…”ô¤ì(€€€€€€€½¹ÍĞÍÑ½¬€ôÍ•ÉÙ¥”¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ€˜˜ÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üq»Â~N˜ƒfb»bËf#fƒbŸfb·bÏbŸb£bŸb¨è€‘íÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¹±•¹Ñ¡õ€€è€ˆˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒb«bff+b¼ƒb·bÃfƒb»b¿fb¤ƒf+b¿f#f+b¥q¹q»bŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥ô‘íÍÑ½­õq¹q»bÏf+b“b¿f(ƒbŸfb«bff+b¼ƒb—ff$ƒb·bÃfƒbŸfb»b¿fb¤ƒfbŸffb§f,ƒffƒbŸffb«b³bÄƒf#bŸffb»bËf#fb0ƒf#ffƒb«b«bb¯bÄƒbŸfb»b¿fbŸb¨ƒbŸfbb»bÇf$¸ƒffƒb«bÇf+b¼ƒbŸffb«bŸb£bçb§b}€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒfbçfb0ƒbŸb·bÃfƒbŸfb»b¿fb¤ˆ°…±±‰…­}‘…Ñ„èµ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}½¹™¥Éµ|‘íÍ•ÉÙ¥•%‘õ€õt°mìÑ•áĞè€‹Â~Rdƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„èµ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}…¹•±|‘íÍ•ÉÙ¥•%‘õ€õutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}…¹•±|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}…¹•±|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁ•¹‘¥¹œ€ôµ…¹Õ…±¥M•ÉÙ¥••±•Ñ•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€¡Á•¹‘¥¹œü¹Í•ÉÙ¥•%€ôôôÍ•ÉÙ¥•%¤µ…¹Õ…±¥M•ÉÙ¥••±•Ñ•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹b«fƒb—fbëbŸb„ƒbŸfb·bÃf¸ƒbŸb»b«bÄƒb»b¿fb¤ƒf+b¿f#f+b¤ƒbb»bÇf$ƒbf ƒbŸbÇb³bäƒfff#b·b¤ƒbŸfb—b¿bŸbÇb¤¸ˆ°µ…¹Õ…±¥M•ÉÙ¥•Í•±•Ñ•-•å‰½…É¡Á•¹‘¥¹œü¹Á…”€üü€À¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}½¹™¥Éµ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹Õ…±}…¥}Í•ÉÙ¥•}‘•±•Ñ•}½¹™¥Éµ|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁ•¹‘¥¹œ€ôµ…¹Õ…±¥M•ÉÙ¥••±•Ñ•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Á•¹‘¥¹œñğÁ•¹‘¥¹œ¹Í•ÉÙ¥•%€„ôôÍ•ÉÙ¥•%¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒbŸfb·bÃf¸ƒbŸfb«b´ƒfbŸb›fb¤ƒbŸfb»b¿fbŸb¨ƒbŸff+b¿f#f+b¤ƒf#b·bŸf#fƒfbÇb¤ƒbb»bÇf$¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb»b¿fbŸb¨ƒbŸfb«fbçf+fƒbŸff+b¿f#f+b¤ˆ°…±±‰…­}‘…Ñ„è€‰µ…¹Õ…±}…¥}Í•ÉÙ¥•Í}‘•±•Ñ•}±¥ÍĞˆõutô¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹‘%¹‘•à¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹¥€ôôôÍ•ÉÙ¥•%€˜˜Í•ÉÙ¥”¹µ…¹Õ…±Ñ¥Ù…Ñ¥½¸€ôôôÑÉÕ”€˜˜¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€¥˜€¡¥¹‘•à€ğ€À¤ì(€€€€€€€€€€€µ…¹Õ…±¥M•ÉÙ¥••±•Ñ•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbŸff+b¿f#f+b¤ƒbëf+bÄƒff#b³f#b¿b¤ƒbf ƒb·f?bÃfb¨ƒfbÏb£ff/bœ¸ˆ°µ…¹Õ…±¥M•ÉÙ¥•Í•±•Ñ•-•å‰½…É¡Á•¹‘¥¹œ¹Á…”¤¤ì(€€€€€€€ô(€€€€€€€½¹ÍĞmÉ•µ½Ù•‘t€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹ÍÁ±¥”¡¥¹‘•à°€Ä¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½Áå¥±•Må¹Œ¡ÍÑ½É•A…Ñ °ÍÑ½É•	…­ÕÁA…Ñ ¤ì(€€€€€€€€€€€¡µ½‘Må¹Œ¡ÍÑ½É•	…­ÕÁA…Ñ °€Á¼ØÀÀ¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹Í½±”¹İ…É¸ ‹b«bçbÃbÄƒb«b·b¿f+b¬ƒbŸffbÏb»b¤ƒbŸfbŸb·b«f+bŸbßf+b¤ƒb£bçb¼ƒb·bÃfƒb»b¿fb¤ƒbŸfb«fbçf+fƒbŸff+b¿f#f+b¤èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è•ÉÉ½È¤ì(€€€€€€€ô(€€€€€€€µ…¹Õ…±¥M•ÉÙ¥••±•Ñ•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞÉ•µ…¥¹¥¹œ€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹µ…¹Õ…±Ñ¥Ù…Ñ¥½¸€ôôôÑÉÕ”€˜˜¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€½¹ÍĞÁ…”€ô5…Ñ ¹µ¥¸¡Á•¹‘¥¹œ¹Á…”°5…Ñ ¹µ…à À°5…Ñ ¹•¥°¡É•µ…¥¹¥¹œ¹±•¹Ñ €¼€ÄÀ¤€´€Ä¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒb»b¿fb¤ƒbŸfb«fbçf+fƒbŸff+b¿f#f+b¤ƒ
¬‘í•Í…Á•!Ñµ°¡É•µ½Ù•¹¹…µ”¥÷
ìƒfbŸffb§f,¹€°µ…¹Õ…±¥M•ÉÙ¥•Í•±•Ñ•-•å‰½…É¡Á…”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Í•ÉÙ¥•}™É••}Ñ½±•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì½¹ÍĞ¥õ9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Í•ÉÙ¥•}™É••}Ñ½±•|ˆ°ˆˆ¤¤ì½¹ÍĞÍ•ÉÙ¥”õÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡àôùà¹¥ôôõ¥¤ì¥˜ …Í•ÉÙ¥•ñğ…¥ÍM½¥…±I…Í¡ÅM•ÉÙ¥”¡Í•ÉÙ¥”¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°‹Šjƒ¾â<ƒfbÃfƒff+bÏb¨ƒb»b¿fb¤ƒbÇbÓf¸ˆ±Í•ÉÙ¥•‘µ¥¹	…¬¤ìÍ•ÉÙ¥”¹™É••M•ÉÙ¥”õÍ•ÉÙ¥”¹™É••M•ÉÙ¥”„ôõÑÉÕ”ìÍ…Ù” ¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%±ƒŠrƒb«f€‘íÍ•ÉÙ¥”¹™É••M•ÉÙ¥”üŸb«fbçf+fœèŸb—f+fbŸfôƒfb³bŸff+b¤ƒbŸfb»b¿fb¤¹€±í¥¹±¥¹•}­•å‰½…ÉémmíÑ•áĞèŸŠjg¾â<ƒb«fbŸb×f+fƒbŸfb»b¿fb¤œ±…±±‰…­}‘…Ñ„éÍ•ÉÙ¥•}¥¹™½|‘í¥‘õõt±míÑ•áĞèŸÂ~N,ƒfbŸb›fb¤ƒbŸfb»b¿fbŸb¨œ±…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}±¥ÍĞõuuô¤ìô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Í•ÉÙ¥•}‘•±•Ñ•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Í•ÉÙ¥•}‘•±•Ñ•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹‘%¹‘•à¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹¥€ôôô¥¤ì(€€€€€€€¥˜€¡¥¹‘•à€ğ€À¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€½¹ÍĞmÉ•µ½Ù•‘t€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹ÍÁ±¥”¡¥¹‘•à°€Ä¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒbŸfb»b¿fb¤€Œ‘íÉ•µ½Ù•¹¥‘ôè€‘íÉ•µ½Ù•¹¹…µ•õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~N,ƒbŸfbçf#b¿b¤ƒffbŸb›fb¤ƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰Í•ÉÙ¥•}±¥ÍĞˆõt°mìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb«b·ffˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Í•ÉÙ¥•}¥¹™½|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Í•ÉÙ¥•}¥¹™½|ˆ°€ˆˆ¤¤¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•È€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€üÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôøMÑÉ¥¹œ¡¥Ñ•´¹¥¤€ôôôMÑÉ¥¹œ¡Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤¤€èÕ¹‘•™¥¹•ì(€€€€€€€½¹ÍĞ…‘µ¥¸€ô•ÑUÍ•È¡=]9I}%¤ì(€€€€€€€½¹ÍĞÍ…±•AÉ¥”€ô€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•AÉ¥•½É¥ÍÁ±…å%¹	…Í”¡Í•ÉÙ¥”¤°…‘µ¥¸¤¥ô‘í…‘µ¥¸¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•ÉI…Ñ”€ô9Õµ‰•È¡Í•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉAÉ¥”€üüÍ•ÉÙ¥”¹É…Ñ”¤ì(€€€€€€€½¹ÍĞÁÉ½Ù¥‘•ÉAÉ¥•Q•áĞ€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€˜˜9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÁÉ½Ù¥‘•ÉI…Ñ”¤€ü€ğƒb«fffb¤ƒbŸffbËf#b¼è€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡ÁÉ½Ù¥‘•ÉI…Ñ”¥ô€‘íÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉÕÉÉ•¹ä€üüÁÉ½Ù¥‘•Èü¹ÕÉÉ•¹ä€üü€‰UM‰õ€€è€ˆˆì(€€€€€€€½¹ÍĞÍ¡½İ¹AÉ¥”€ôƒbÏbçbÄƒbŸfb£f+bäè€‘íÍ…±•AÉ¥•ô‘íÁÉ½Ù¥‘•ÉAÉ¥•Q•áÑô€‘íÍ•ÉÙ¥•AÉ¥•U¹¥ÑQ•áĞ¡Í•ÉÙ¥”¥õ€ì(€€€€€€€¥˜€¡Í•ÉÙ¥”¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjg¾â<€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq¹q»bŸfffb×b¤è€‘íÍ•ÉÙ¥”¹Á±…Ñ™½Éµõq»bŸffb»bËf#fƒbŸfb·bŸff(è€‘íÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¹±•¹Ñ €è€Áôƒb«fbçf+fq¸‘íÍ¡½İ¹AÉ¥•õq»bŸff#b×fè€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹‘•ÍÉ¥ÁÑ¥½¸€üü€‹fbœƒf+f#b³b¼ƒf#b×fˆ¥õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~N˜ƒb—bÛbŸfb¤ƒb«fbçf+fbŸb¨ƒfffb»bËf#fˆ°…±±‰…­}‘…Ñ„èµ…¹Õ…±}…¥}ÍÑ½­}…‘‘|‘íÍ•ÉÙ¥”¹¥‘õ€õt°mìÑ•áĞè€‹Â~^Dƒb·bÃfƒb·bÏbŸb ƒf#bŸb·b¼ƒffƒbŸffb»bËf#fˆ°…±±‰…­}‘…Ñ„èµ…¹Õ…±}…¥}ÍÑ½­}µ…¹…•|‘íÍ•ÉÙ¥”¹¥‘õ€õt°mìÑ•áĞè€‹Â~JÀƒb«bçb¿f+fƒbŸfbÏbçbÄˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}ÁÉ¥•|‘íÍ•ÉÙ¥”¹¥‘õ€ô°ìÑ•áĞèÍ•ÉÙ¥”¹™É••M•ÉÙ¥”€ü€‹Â~j¬ƒb—fbëbŸb„ƒbŸffb³bŸff+b¤ˆ€è€‹Â~:ƒb³bçffbœƒfb³bŸff+b¤ˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}™É••}Ñ½±•|‘íÍ•ÉÙ¥”¹¥‘õ€ô°ìÑ•áĞè€‹Â~^Dƒb·bÃfƒbŸfb»b¿fb¤ˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}‘•±•Ñ•|‘íÍ•ÉÙ¥”¹¥‘õ€õt°mìÑ•áĞè€‹Â~N,ƒfbŸb›fb¤ƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰Í•ÉÙ¥•}±¥ÍĞˆõutô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjg¾â<€‘íÍ•ÉÙ¥”¹¹…µ•õq¹q»bŸfffb×b¤è€‘íÍ•ÉÙ¥”¹Á±…Ñ™½Éµõq»bŸffff+b¤è€‘íÍ•ÉÙ¥”¹ÅÕ…¹Ñ¥Ñåõq¸‘íÍ•ÉÙ¥”¹™É••M•ÉÙ¥”€ü€‹Â~:ƒffbçfGfb¤ƒbÛffƒbŸfb»b¿fbŸb¨ƒbŸffb³bŸff+b¤ˆ€èÍ¡½İ¹AÉ¥•ô‘íÍ•ÉÙ¥”¹ÁÉ¥•1½­•€ü€‰q»Â~RHƒbŸfbÏbçbÄƒfbçb¿fƒf+b¿f#f+f/bœˆ€è€‰q»Â~RƒbŸfbÏbçbÄƒffƒbŸffbËf#fGb¼‰õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~JÀƒb«bçb¿f+fƒbŸfbÏbçbÄˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}ÁÉ¥•|‘íÍ•ÉÙ¥”¹¥‘õ€ô°ìÑ•áĞèÍ•ÉÙ¥”¹™É••M•ÉÙ¥”€ü€‹Â~j¬ƒb—fbëbŸb„ƒbŸffb³bŸff+b¤ˆ€è€‹Â~:ƒb³bçffbœƒfb³bŸff+b¤ˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}™É••}Ñ½±•|‘íÍ•ÉÙ¥”¹¥‘õ€ô°ìÑ•áĞè€‹Â~^Dƒb·bÃfƒbŸfb»b¿fb¤ˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}‘•±•Ñ•|‘íÍ•ÉÙ¥”¹¥‘õ€õt°mìÑ•áĞè€‹Â~N,ƒfbŸb›fb¤ƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰Í•ÉÙ¥•}±¥ÍĞˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}ÍÑ½­}…‘‘|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹Õ…±}…¥}ÍÑ½­}…‘‘|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb»b¿fb¤ƒbŸfb«fbçf+fƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰µ…¹Õ…±}…¥}ÍÑ½­}…‘ˆ°¥ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N˜ƒb—bÛbŸfb¤ƒb«fbçf+fbŸb¨ƒfffb»bËf#fq¹q»bŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»bŸffb»bËf#fƒbŸfb·bŸff(è€‘íÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¹±•¹Ñ €è€Áõq¹q¸‘íµ…¹Õ…±%¹Ù•¹Ñ½Éå%¹ÁÕÑAÉ½µÁĞ¡Í•ÉÙ¥”¥õ€°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}ÍÑ½­}µ…¹…•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹Õ…±}…¥}ÍÑ½­}µ…¹…•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb»b¿fb¤ƒbŸfb«fbçf+fƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€½¹ÍĞ½Õ¹Ğ€ôÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¹±•¹Ñ €è€Àì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~^Dƒb·bÃfƒb·bÏbŸb ƒf#bŸb·b¼ƒffƒbŸffb»bËf#fq¹q»bŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»bŸffb»bËf#fƒbŸfb·bŸff(è€‘í½Õ¹Ñõq¹q»bŸb»b«bÄƒbŸfbçfb×bÄƒbŸffbÇbŸb¼ƒb·bÃff¸ƒb«bãfbÄƒbçfbŸf#f+fƒbŸfb—f+ff+fƒfb»ff+b§b0ƒf#fbœƒb«bãfbÄƒfffbŸb¨ƒbŸffbÇf#bÄ¹€°µ…¹Õ…±%¹Ù•¹Ñ½Éå‘µ¥¹-•å‰½…É¡Í•ÉÙ¥”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}ÍÑ½­}Á…•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yµ…¹Õ…±}…¥}ÍÑ½­}Á…•|¡q¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb»b¿fb¤ƒbŸfb«fbçf+fƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~^Dƒb·bÃfƒb·bÏbŸb ƒf#bŸb·b¼ƒffƒbŸffb»bËf#fq¹q»bŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»bŸffb»bËf#fƒbŸfb·bŸff(è€‘íÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌü¹±•¹Ñ €üü€Áõq¹q»bŸb»b«bÄƒbŸfbçfb×bÄƒbŸffbÇbŸb¼ƒb·bÃff¹€°µ…¹Õ…±%¹Ù•¹Ñ½Éå‘µ¥¹-•å‰½…É¡Í•ÉÙ¥”°Á…”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}ÍÑ½­}Í•±•Ñ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞµ…Ñ €ô‘…Ñ„¹µ…Ñ  ½yµ…¹Õ…±}…¥}ÍÑ½­}Í•±•Ñ|¡q¬¥|¡q¬¥|¡q¬¤¼¤ì(€€€€€€€¥˜€ …µ…Ñ ¤É•ÑÕÉ¸ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡µ…Ñ¡lÅt¤ì(€€€€€€€½¹ÍĞ¥Ñ•µ%¹‘•à€ô9Õµ‰•È¡µ…Ñ¡lÉt¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡µ…Ñ¡lÍt¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥•%€˜˜¥Ñ•´¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€½¹ÍĞ¥Ñ•´€ôÍ•ÉÙ¥”ü¹ÍÑ½­%Ñ•µÌü¹m¥Ñ•µ%¹‘•átì(€€€€€€€¥˜€ …Í•ÉÙ¥”ñğ¥Ñ•´€ôôôÕ¹‘•™¥¹•¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb«bëf+fGbÄƒbŸffb»bËf#f¸ƒb·b¿fGb¬ƒbŸffbŸb›fb¤ƒf#bŸb»b«bÄƒbŸfbçfb×bÄƒfbÇb¤ƒbb»bÇf$¸ˆ°Í•ÉÙ¥”€üµ…¹Õ…±%¹Ù•¹Ñ½Éå‘µ¥¹-•å‰½…É¡Í•ÉÙ¥”°Á…”¤€èÍ•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€µ…¹Õ…±MÑ½­•±•Ñ•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%°¥Ñ•µ%¹‘•à°¥Ñ•´°Á…”ô¤ì(€€€€€€€½¹ÍĞ±…‰•°€ôµ…Í­•‘%¹Ù•¹Ñ½Éå%Ñ•µ1…‰•°¡¥Ñ•´°¥Ñ•µ%¹‘•à¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒb«bff+b¼ƒb·bÃfƒffƒbŸffb»bËf#fq¹q»bŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»bŸfbçfb×bÄè€‘í•Í…Á•!Ñµ°¡±…‰•°¥õq¹q»bÏf+f?b·bÃfƒfbÃbœƒbŸfb·bÏbŸb ƒffbŸb›f+f/bœƒffƒbŸffb»bËf#f¸ƒfffb¤ƒbŸffbÇf#bÄƒfb»ff+b¤¸ƒffƒb«bÇf+b¼ƒbŸffb«bŸb£bçb§b}€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šrƒfbçfb0ƒbŸb·bÃfƒfbÃbœƒbŸfb·bÏbŸb ˆ°…±±‰…­}‘…Ñ„èµ…¹Õ…±}…¥}ÍÑ½­}‘•±•Ñ•}½¹™¥Éµ|‘íÍ•ÉÙ¥•%‘õ€õt°mìÑ•áĞè€‹Â~Rdƒb—fbëbŸb„ƒf#bŸfbçf#b¿b¤ƒfffb»bËf#fˆ°…±±‰…­}‘…Ñ„èµ…¹Õ…±}…¥}ÍÑ½­}‘•±•Ñ•}…¹•±|‘íÍ•ÉÙ¥•%‘õ€õutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}ÍÑ½­}‘•±•Ñ•}…¹•±|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹Õ…±}…¥}ÍÑ½­}‘•±•Ñ•}…¹•±|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁ•¹‘¥¹œ€ôµ…¹Õ…±MÑ½­•±•Ñ•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€¡Á•¹‘¥¹œü¹Í•ÉÙ¥•%€ôôôÍ•ÉÙ¥•%¤µ…¹Õ…±MÑ½­•±•Ñ•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥•%€˜˜¥Ñ•´¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€É•ÑÕÉ¸Í•ÉÙ¥”€ü•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~^Dƒb·bÃfƒb·bÏbŸb ƒf#bŸb·b¼ƒffƒbŸffb»bËf#fq¹q»bŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»bŸffb»bËf#fƒbŸfb·bŸff(è€‘íÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌü¹±•¹Ñ €üü€Áõq¹q»bŸb»b«bÄƒbŸfbçfb×bÄƒbŸffbÇbŸb¼ƒb·bÃff¹€°µ…¹Õ…±%¹Ù•¹Ñ½Éå‘µ¥¹-•å‰½…É¡Í•ÉÙ¥”°Á•¹‘¥¹œü¹Á…”€üü€À¤¤€è•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb»b¿fb¤ƒbŸfb«fbçf+fƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}ÍÑ½­}‘•±•Ñ•}½¹™¥Éµ|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹Õ…±}…¥}ÍÑ½­}‘•±•Ñ•}½¹™¥Éµ|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÁ•¹‘¥¹œ€ôµ…¹Õ…±MÑ½­•±•Ñ•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Á•¹‘¥¹œñğÁ•¹‘¥¹œ¹Í•ÉÙ¥•%€„ôôÍ•ÉÙ¥•%¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒbŸfb·bÃf¸ƒbŸfb«b´ƒb—b¿bŸbÇb¤ƒbŸffb»bËf#fƒffƒb³b¿f+b¼¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb«fbŸb×f+fƒbŸfb»b¿fb¤ˆ°…±±‰…­}‘…Ñ„èÍ•ÉÙ¥•}¥¹™½|‘íÍ•ÉÙ¥•%‘õ€õutô¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥•%€˜˜¥Ñ•´¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤ì(€€€€€€€€€€€µ…¹Õ…±MÑ½­•±•Ñ•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb»b¿fb¤ƒbŸfb«fbçf+fƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€ô(€€€€€€€½¹ÍĞ¥Ñ•µÌ€ôÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ€èmtì(€€€€€€€½¹ÍĞÕÉÉ•¹Ñ%¹‘•à€ôÁ•¹‘¥¹œ¹¥Ñ•´€˜˜ÑåÁ•½˜Á•¹‘¥¹œ¹¥Ñ•´€ôôô€‰½‰©•Ğˆ€ü¥Ñ•µÌ¹¥¹‘•á=˜¡Á•¹‘¥¹œ¹¥Ñ•´¤€è€¡¥Ñ•µÍmÁ•¹‘¥¹œ¹¥Ñ•µ%¹‘•át€ôôôÁ•¹‘¥¹œ¹¥Ñ•´€üÁ•¹‘¥¹œ¹¥Ñ•µ%¹‘•à€è€´Ä¤ì(€€€€€€€¥˜€¡ÕÉÉ•¹Ñ%¹‘•à€ğ€À¤ì(€€€€€€€€€€€µ…¹Õ…±MÑ½­•±•Ñ•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒb«bëf+fGbÄƒbŸffb»bËf#fƒffbÀƒbŸb»b«f+bŸbÄƒbŸfb·bÏbŸb ¸ƒffƒf+f?b·bÃfƒbÓf+b‡blƒb·b¿fGb¬ƒbŸffbŸb›fb¤ƒf#b·bŸf#fƒfb³b¿b¿f/bœ¸ˆ°µ…¹Õ…±%¹Ù•¹Ñ½Éå‘µ¥¹-•å‰½…É¡Í•ÉÙ¥”°Á•¹‘¥¹œ¹Á…”¤¤ì(€€€€€€€ô(€€€€€€€¥Ñ•µÌ¹ÍÁ±¥”¡ÕÉÉ•¹Ñ%¹‘•à°€Ä¤ì(€€€€€€€Í•ÉÙ¥”¹ÍÑ½¬€ô¥Ñ•µÌ¹±•¹Ñ ì(€€€€€€€Í•ÉÙ¥”¹µ…à€ô¥Ñ•µÌ¹±•¹Ñ ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½Áå¥±•Må¹Œ¡ÍÑ½É•A…Ñ °ÍÑ½É•	…­ÕÁA…Ñ ¤ì(€€€€€€€€€€€¡µ½‘Må¹Œ¡ÍÑ½É•	…­ÕÁA…Ñ °€Á¼ØÀÀ¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€½¹Í½±”¹İ…É¸ ‹b«bçbÃbÄƒb«b·b¿f+b¬ƒbŸffbÏb»b¤ƒbŸfbŸb·b«f+bŸbßf+b¤ƒb£bçb¼ƒb·bÃfƒbçfb×bÄƒbŸffb»bËf#fèˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è•ÉÉ½È¤ì(€€€€€€€ô(€€€€€€€µ…¹Õ…±MÑ½­•±•Ñ•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞÁ…”€ô5…Ñ ¹µ¥¸¡Á•¹‘¥¹œ¹Á…”°5…Ñ ¹µ…à À°5…Ñ ¹•¥°¡¥Ñ•µÌ¹±•¹Ñ €¼€ÄÀ¤€´€Ä¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒbçfb×bÄƒf#bŸb·b¼ƒffƒfb»bËf#fƒ
¬‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥÷
ì¹q¹q»Â~N˜ƒbŸffb»bËf#fƒbŸffb«b£ff(è€‘í¥Ñ•µÌ¹±•¹Ñ¡õ€°µ…¹Õ…±%¹Ù•¹Ñ½Éå‘µ¥¹-•å‰½…É¡Í•ÉÙ¥”°Á…”¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Í•ÉÙ¥•}ÁÉ¥•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Í•ÉÙ¥•}ÁÉ¥•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰•‘¥Ñ}ÁÉ¥”ˆ°¥ô¤ì(€€€€€€€½¹ÍĞ…‘µ¥¸€ô•ÑUÍ•È¡=]9I}%¤ì(€€€€€€€½¹ÍĞÍ¡½İ¹AÉ¥”€ô€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•AÉ¥•½É¥ÍÁ±…å%¹	…Í”¡Í•ÉÙ¥”¤°…‘µ¥¸¤¥ô‘í…‘µ¥¸¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒb«bçb¿f+fƒbÏbçbÄƒbŸfb»b¿fb¥q¹q»bŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”¹¹…µ•õq»bŸfbÏbçbÄƒbŸfb·bŸff(è€‘íÍ¡½İ¹AÉ¥•ô€‘íÍ•ÉÙ¥•AÉ¥•U¹¥ÑQ•áĞ¡Í•ÉÙ¥”¥õq¹q»bbÇbÏfƒbŸfbÏbçbÄƒbŸfb³b¿f+b¼ƒb£bŸfb¿f#fbŸbÄ€‘íÍ•ÉÙ¥•AÉ¥•U¹¥ÑQ•áĞ¡Í•ÉÙ¥”¥ôé€°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í•ÉÙ¥•}‘•±•Ñ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€Í•ÉÙ¥•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰‘•±•Ñ”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~^DƒbbÇbÏfƒbÇffƒbŸfb»b¿fb¤ƒbŸffbÇbŸb¼ƒb·bÃffbœ¸ˆ°Í•ÉÙ¥•‘µ¥¹	…¬¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÕÉÉ•¹äˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~JÄƒbŸb»b«bÄƒbŸfbçffb¤ƒbŸffbßff#b£b¤ƒfb·bÏbŸb£fèˆ°ÕÉÉ•¹å-•å‰½…É‘½ÉUÍ•È ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰ÍÕÁÁ½ÉÑ}…½Õ¹Ñ}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~Fƒb·bÏbŸb ƒbŸfb¿bçfq¹q»bŸfb·bÏbŸb ƒbŸfb·bŸff(è€‘íÍÕÁÁ½ÉÑUÍ•É¹…µ”€ü ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€€è€‹bëf+bÄƒfb·b¿b¼‰õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹ŠzTƒb—bÛbŸfb¤ƒbf ƒb«bëf+f+bÄƒb·bÏbŸb ƒbŸfb¿bçfˆ°…±±‰…­}‘…Ñ„è€‰ÍÕÁÁ½ÉÑ}…½Õ¹Ñ}Í•Ğˆõt°mìÑ•áĞè€‹Â~^Dƒb·bÃfƒb·bÏbŸb ƒbŸfb¿bçfˆ°…±±‰…­}‘…Ñ„è€‰ÍÕÁÁ½ÉÑ}…½Õ¹Ñ}‘•±•Ñ”ˆõt°mìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰ÍÕÁÁ½ÉÑ}…½Õ¹Ñ}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ìÍÕÁÁ½ÉÑ‘µ¥¹M•ÍÍ¥½¹Ì¹…‘¡ÕÍ•É%¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‰M•¹Ñ¡”Q•±•É…´ÕÍ•É¹…µ”°İ¥Ñ ½Èİ¥Ñ¡½ÕĞ ¸M•¹€½…¹•°Ñ¼ÍÑ½À¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕÁÁ½ÉÑ}…½Õ¹Ñ}…¹•°ˆõutô¤ìô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÍÕÁÁ½ÉÑ}…½Õ¹Ñ}‘•±•Ñ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì…•ÍÍ½¹™¥œ¹ÍÕÁÁ½ÉÑUÍ•É¹…µ”€ô€ˆˆìÍÕÁÁ½ÉÑUÍ•É¹…µ”€ô€ˆˆìÍÕÁÁ½ÉÑUÉ°€ô€ˆˆìİÉ¥Ñ•¥±•Må¹Œ¡…•ÍÍ½¹™¥A…Ñ °€‘í)M=8¹ÍÑÉ¥¹¥™ä¡…•ÍÍ½¹™¥œ°¹Õ±°°€È¥õq¹€°€‰ÕÑ˜àˆ¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹b«fƒb·bÃfƒb·bÏbŸb ƒbŸfb¿bçf¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ìô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÍÕÁÁ½ÉÑ}…½Õ¹Ñ}…¹•°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ìÍÕÁÁ½ÉÑ‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹b«fƒb—fbëbŸb„ƒb«bçb¿f+fƒb·bÏbŸb ƒbŸfb¿bçf¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤ˆ°…±±‰…­}‘…Ñ„è€‰…‘µ¥¹}Á…¹•°ˆõutô¤ìô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÕÉÉ•¹å}…‘µ¥¸ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÄƒb—b¿bŸbÇb¤ƒbŸfbçffbŸb¨ƒf#bbÏbçbŸbÄƒbŸfb×bÇfq¹q»bÏbçbÄƒbŸfb×bÇfèƒbçb¿b¼ƒf#b·b¿bŸb¨ƒbŸfbçffb¤ƒffbŸb£fƒb¿f#fbŸbÄƒbfbÇf+ff(ƒf#bŸb·b¼¹q»fb¯bŸfèğƒb¿bÇffƒb—fbŸbÇbŸb«f(ğƒb¼»b”ğ€Ì¸Øİq¹q»bçb¿b¼ƒbŸfbçffbŸb¨ƒbŸffbÛbŸfb¤è€‘íÍÑ½É”¹ÕÍÑ½µÕÉÉ•¹¥•Ì¹±•¹Ñ¡õ€°ÕÍÑ½µÕÉÉ•¹¥•Í‘µ¥¹-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰ÕÉÉ•¹å}…‘µ¥¹}…‘ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€¥˜€¡9Õµ‰•È¡¡…Ñ%¤€„ôô9Õµ‰•È¡ÕÍ•É%¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹bŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb»bŸb×b¤ƒfbäƒbŸfb£f#b¨ƒfb—bÛbŸfb¤ƒbŸfbçffb¤¸ˆ°ÕÍÑ½µÕÉÉ•¹¥•Í‘µ¥¹-•å‰½…É ¤¤ì(€€€€€€€ÕÉÉ•¹å‘µ¥¹M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…‘ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹bbÇbÏfƒbÏbßbÇf/bœƒb£fbÃbœƒbŸfb«fbÏf+féq¸ñ½‘”ù=ğƒbŸbÏfƒbŸfbçffb¤ğƒbŸfbÇfbÈğƒbŸff#b·b¿bŸb¨ƒffbŸb£fƒb¿f#fbŸbÄğ½½‘”ùq»fb¯bŸfè€ñ½‘”ùğƒb¿bÇffƒb—fbŸbÇbŸb«f(ğƒb¼»b”ğ€Ì¸ØÜğ½½‘”øˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÕÉÉ•¹å}…‘µ¥¹}…¹•°ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÕÉÉ•¹å}…‘µ¥¹}…¹•°ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ìÕÉÉ•¹å‘µ¥¹M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹b«fƒb—fbëbŸb„ƒb«bçb¿f+fƒbŸfbçffb¤¸ˆ°ÕÍÑ½µÕÉÉ•¹¥•Í‘µ¥¹-•å‰½…É ¤¤ìô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÕÉÉ•¹å}…‘µ¥¹}‘•±•Ñ•|ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞ½‘”€ô‘…Ñ„¹Í±¥” ‰ÕÉÉ•¹å}…‘µ¥¹}‘•±•Ñ•|ˆ¹±•¹Ñ ¤¹Ñ½UÁÁ•É…Í” ¤ì(€€€€€€€½¹ÍĞÉ•µ½Ù•€ôÍÑ½É”¹ÕÍÑ½µÕÉÉ•¹¥•Ì¹™¥¹¡¥Ñ•´€ôøMÑÉ¥¹œ¡¥Ñ•´¹½‘”¤¹Ñ½UÁÁ•É…Í” ¤€ôôô½‘”¤ì(€€€€€€€ÍÑ½É”¹ÕÍÑ½µÕÉÉ•¹¥•Ì€ôÍÑ½É”¹ÕÍÑ½µÕÉÉ•¹¥•Ì¹™¥±Ñ•È¡¥Ñ•´€ôøMÑÉ¥¹œ¡¥Ñ•´¹½‘”¤¹Ñ½UÁÁ•É…Í” ¤€„ôô½‘”¤ì(€€€€€€€¥˜€¡É•µ½Ù•¤ì™½È€¡½¹ÍĞÕÍ•È½˜=‰©•Ğ¹Ù…±Õ•Ì¡ÍÑ½É”¹ÕÍ•ÉÌ¤¤¥˜€¡MÑÉ¥¹œ¡ÕÍ•È¹ÕÉÉ•¹äü¹½‘”¤¹Ñ½UÁÁ•É…Í” ¤€ôôô½‘”¤ÕÍ•È¹ÕÉÉ•¹ä€ô¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰UMˆô¤ìÍ…Ù” ¤ìô(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•µ½Ù•€üƒb«fƒb·bÃf€‘í•Í…Á•!Ñµ°¡É•µ½Ù•¹±…‰•°¥ô€ ‘í½‘•ô¤¹€€è€‹bŸfbçffb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°ÕÍÑ½µÕÉÉ•¹¥•Í‘µ¥¹-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÕÉÉ•¹å}ÕÍÑ½µ|ˆ¤¤ì(€€€€€€€½¹ÍĞ½‘”€ô‘…Ñ„¹Í±¥” ‰ÕÉÉ•¹å}ÕÍÑ½µ|ˆ¹±•¹Ñ ¤¹Ñ½UÁÁ•É…Í” ¤ì(€€€€€€€½¹ÍĞÕÍÑ½´€ôÍÑ½É”¹ÕÍÑ½µÕÉÉ•¹¥•Ì¹™¥¹¡¥Ñ•´€ôøMÑÉ¥¹œ¡¥Ñ•´¹½‘”¤¹Ñ½UÁÁ•É…Í” ¤€ôôô½‘”¤ì(€€€€€€€¥˜€ …ÕÍÑ½´¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹fbÃfƒbŸfbçffb¤ƒffƒb«bçb¼ƒfb«bŸb·b¤¸ˆ°ÕÉÉ•¹å-•å‰½…É‘½ÉUÍ•È ¤¤ì(€€€€€€€•ÑUÍ•È¡ÕÍ•É%¤¹ÕÉÉ•¹ä€ô¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”ô¤ìÍ…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb«bëf+f+bÄƒbŸfbçffb¤ƒb—ff$€‘í•Í…Á•!Ñµ°¡ÕÍÑ½´¹±…‰•°¥ô¸ƒbÏbçbÄƒbŸfb×bÇfèƒff€Äƒb¿f#fbŸbÄ€ô€‘í™½Éµ…Ñ9Õµ‰•È¡ÕÍÑ½´¹ÕÍ‘I…Ñ”°€Ğ¥ô€‘í•Í…Á•!Ñµ°¡ÕÍÑ½´¹Íåµ‰½°¥ô¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfffbŸb›fb¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…‘µ¥¹}É•…Ñ•}…Éˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€…É‘M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÉ½±”è€‰…‘µ¥¸ˆ°ÍÑ•Àè€‰…µ½Õ¹Ğˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~:¾âgb—fbÓbŸb„ƒfbÇb¨ƒbÓb·fƒb³b¿f+b½q¹q»Â~JÀƒbbÇbÏfƒff+fb¤ƒbŸffbÇb¨ƒffbßb0ƒfb¯féq¹q¸ÔÀˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰É•‘••µ}…Éˆ¤ì(€€€€€€€…É‘M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÉ½±”è€‰ÕÍ•Èˆ°ÍÑ•Àè€‰½‘”ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~:|ƒbbÇbÏfƒff#b¼ƒb£bßbŸfb¤ƒbŸfbÓb·fƒfbŸbÏb«bÇb¿bŸb¿fbœ¸ˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…¥}…ÍÍ¥ÍÑ…¹Ğˆ¤ì(€€€€€€€½¹ÍĞÉ½İÌ€ômmìÑ•áĞè€‹Šr7¾â<ƒfb·bŸb¿b¯b¤ƒfb«bŸb£f+b¤ˆ°…±±‰…­}‘…Ñ„è€‰…ÍÍ¥ÍÑ…¹Ñ}Ñ•áÑ}ÍÑ…ÉĞˆõutì(€€€€€€€¥˜€¡ÅÕ•Éä¹µ•ÍÍ…”¹¡…Ğ¹ÑåÁ”€ôôô€‰ÁÉ¥Ù…Ñ”ˆ€˜˜ÁÕ‰±¥	…Í•UÉ°¹ÍÑ…ÉÑÍ]¥Ñ  ‰¡ÑÑÁÌè¼¼ˆ¤€˜˜…Ñ¥Ù••µ¥¹¥Á¥-•ä ¤¤É½İÌ¹ÁÕÍ ¡mìÑ•áĞè€‹Â~:g¾â<ƒfb·bŸb¿b¯b¤ƒb×f#b«f+b¤ƒfb£bŸbÓbÇb¤ˆ°İ•‰}…ÁÀèìÕÉ°è€‘íÁÕ‰±¥	…Í•UÉ±ô½…ÍÍ¥ÍÑ…¹Ñ€ôõt¤ì(€€€€€€€•±Í”É½İÌ¹ÁÕÍ ¡mìÑ•áĞè€‹Â~:g¾â<ƒbŸfb×f#b¨ƒf+b·b«bŸb°ƒb—bçb¿bŸb¼ƒbÇbŸb£bÜ!QQALƒf#ffb«bŸb´•µ¥¹¤ƒff(ƒbŸfbŸbÏb«bÛbŸfb¤ˆ°…±±‰…­}‘…Ñ„è€‰…ÍÍ¥ÍÑ…¹Ñ}Í•ÑÕÁ}¥¹™¼ˆõt¤ì(€€€€€€€É½İÌ¹ÁÕÍ ¡mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõt¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~€ƒfbÏbŸbçb¿fƒbŸfbÃff)q¹q»b«b·b¿b¬ƒfbçfƒfb«bŸb£b§f/b0ƒbf ƒbŸfb«b´ƒbŸffb·bŸb¿b¯b¤ƒbŸfb×f#b«f+b¤ƒbŸffb£bŸbÓbÇb¤ƒffƒbŸfbËbÄƒbb¿fbŸf¸ƒf+ffffƒbfƒb«bßfb ƒfb«b´ƒfbÏfƒbf ƒb«bÏbfƒbçfƒbßbÇf+fb¤ƒbŸbÏb«b»b¿bŸfƒbŸfb£f#b¨¸ƒfbœƒf+fffGbÀƒbŸffbÏbŸbçb¼ƒbçfff+bŸb¨ƒbÓbÇbŸb„ƒbf ƒb»b×fƒbÇb×f+b¼ƒb¿f#fƒb«bff+b¿fƒffƒbbËbÇbŸbÄƒbŸfb£f#b¨¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèÉ½İÌô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…ÍÍ¥ÍÑ…¹Ñ}Í•ÑÕÁ}¥¹™¼ˆ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Â~:g¾â<ƒbŸffb·bŸb¿b¯b¤ƒbŸfb×f#b«f+b¤ƒbŸffb£bŸbÓbÇb¤ƒbëf+bÄƒfff+bb¤ƒb£bçb¼¸ƒf+fbËfƒb—bÛbŸfb¤ƒffb«bŸb´•µ¥¹¤ƒf#bÇbŸb£bÜ!QQALƒbŸfbçbŸfƒff(ƒb—bçb¿bŸb¿bŸb¨ƒbŸfbŸbÏb«bÛbŸfb¤¸ˆ¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…ÍÍ¥ÍÑ…¹Ñ}Ñ•áÑ}ÍÑ…ÉĞˆ¤ì…ÍÍ¥ÍÑ…¹ÑQ•áÑM•ÍÍ¥½¹Ì¹…‘¡ÕÍ•É%¤ì…ÍÍ¥ÍÑ…¹ÑQ•áÑ!¥ÍÑ½Éä¹Í•Ğ¡ÕÍ•É%°mt¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šr7¾â<ƒb£b¿bb¨ƒbŸffb·bŸb¿b¯b¤ƒbŸffb«bŸb£f+b¤ƒfbäƒbŸffbÏbŸbçb¼¸ƒbbÇbÏfƒbÏb“bŸffƒffbœ¹q»fb—ffbŸb›fbœƒbbÇbÏf€½…¹•°¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rhƒb—ffbŸb„ƒbŸffb·bŸb¿b¯b¤ˆ°…±±‰…­}‘…Ñ„è€‰…ÍÍ¥ÍÑ…¹Ñ}Ñ•áÑ}ÍÑ½Àˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ìô(€€€¥˜€¡‘…Ñ„€ôôô€‰…ÍÍ¥ÍÑ…¹Ñ}Ñ•áÑ}ÍÑ½Àˆ¤ì…ÍÍ¥ÍÑ…¹ÑQ•áÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì…ÍÍ¥ÍÑ…¹ÑQ•áÑ!¥ÍÑ½Éä¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠrƒbŸfb«fb¨ƒfb·bŸb¿b¯b¤ƒbŸffbÏbŸbçb¼¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~€ƒfb«b´ƒbŸffbÏbŸbçb¼ˆ°…±±‰…­}‘…Ñ„è€‰…¥}…ÍÍ¥ÍÑ…¹Ğˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ìô(€€€¥˜€¡‘…Ñ„€ôôô€‰¹•İ}½É‘•Èˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ffƒb£bËf+bŸb¿b¤ƒfb«bŸb£bçf+fƒb·bÏbŸb£bŸb«fƒffƒffbœƒÂ~f/Â~>ïŠ7Šf	q¹q»Â~’[¾âgb—b»b«bÄƒfbŸf+fbŸbÏb£fƒffƒbŸfbbÏffƒb0ƒffƒfbÏfƒf+b·b«f#f(ƒbçff$ƒbçb¿b¤ƒb»b¿fbŸb¨€ ƒfb«bŸb£bçf+fƒÂ~F”€´ƒfbÓbŸfb¿bŸb¨ƒÂ~F€´ƒfbŸf+fbŸb¨ƒÂ~F4€¤ƒf#b»b¿fbŸb¨ƒbb»bÇf$ƒÂ~R”¸ˆ°Í•ÉÙ¥•Í-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰™…Ù½É¥Ñ•Ìˆ¤ì(€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ™…Ù½É¥Ñ•Ì€ôÕÍ•È¹™…Ù½É¥Ñ•Ì¹µ…À¡¥€ôøÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹¥€ôôô¥€˜˜Í•ÉÙ¥”¹…Ñ¥Ù”¤¤¹™¥±Ñ•È¡	½½±•…¸¤ì(€€€€€€€ÕÍ•È¹™…Ù½É¥Ñ•Ì€ô™…Ù½É¥Ñ•Ì¹µ…À¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹¥¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€¥˜€ …™…Ù½É¥Ñ•Ì¹±•¹Ñ ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š¶C¾âgfbœƒb«f#b³b¼ƒb»b¿fbŸb¨ƒffbÛfb¤ƒb·b«f$ƒbŸfb‹f¹q¹q»bŸfb«b´ƒbf(ƒb»b¿fb¤ƒf#bŸbÛbëbÜƒ
¯b—bÛbŸfb¤ƒffffbÛfb§
ìƒfb·fbãfbœƒffbœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~øƒb«b×fb´ƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰¹•İ}½É‘•Èˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€€€€€½¹ÍĞÉ½İÌ€ô™…Ù½É¥Ñ•Ì¹µ…À¡Í•ÉÙ¥”€ôømìÑ•áĞèÍ•ÉÙ¥•	ÕÑÑ½¹1…‰•°¡Í•ÉÙ¥”°ÕÍ•È¤°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}Í•ÉÙ¥•|ˆ€¬Í•ÉÙ¥”¹¥õt¤ì(€€€€€€€½¹ÍĞÉ•µ½Ù•I½İÌ€ô™…Ù½É¥Ñ•Ì¹µ…À¡Í•ÉÙ¥”€ôømìÑ•áĞè€‹Šv0ƒb—bËbŸfb¤€ˆ€¬½µÁ…ÑM•ÉÙ¥•9…µ”¡Í•ÉÙ¥”¹¹…µ”¤¹Í±¥” À°€Èà¤°…±±‰…­}‘…Ñ„è€‰™…Ù½É¥Ñ•}É•µ½Ù•|ˆ€¬Í•ÉÙ¥”¹¥õt¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š¶C¾âgb»b¿fbŸb«f(ƒbŸfffbÛfb¥q¹q»bŸb»b«bÄƒb»b¿fb¤ƒfbçbÇbØƒb«fbŸb×f+ffbœƒbf ƒbŸb£b¿bŒƒbŸfbßfb ƒfb£bŸbÓbÇb¤èˆ°ì¥¹±¥¹•}­•å‰½…Éèl¸¸¹É½İÌ°€¸¸¹É•µ½Ù•I½İÌ°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á½ÁÕ±…É}Í•ÉÙ¥•Ìˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R—¾âgbŸfb»b¿fbŸb¨ƒbŸfbfb¯bÄƒbßfb£f/bq¹q»bŸb»b«bÄƒbŸfffb×b¤ƒbŸfb«f(ƒb«bÇf+b¼ƒbßfb ƒb»b¿fb«fbœƒffƒbŸffbŸb›fb¤ƒb£bŸfbbÏffƒÂ~Fˆ°Í•ÉÙ¥•Í-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰‘¥¥Ñ…±}Í•ÉÙ¥•Ìˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~:»¾âgbŸfbfbçbŸb ƒf#bŸfb£bßbŸfbŸb©q¹q»bŸb»b«bÄƒbŸffbÏfƒbŸffbßff#b ƒÂ~Fˆ°‘¥¥Ñ…±M•ÉÙ¥•Í-•å‰½…É ¤¤ì(€€€¥˜¡‘…Ñ„ôôô™É••}Í•ÉÙ¥•Ìœ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°ŸÂ~:¾âgbŸfb»b¿fbŸb¨ƒbŸffb³bŸff+b¥q¹q»bŸb»b«bÄƒbŸffbÏfƒbŸffbßff#b ƒÂ~Fœ±™É••M•ÉÙ¥•Í-•å‰½…É ¤¤ì(€€€¥˜¡‘…Ñ„ôôô™É••}™½±±½İ•ÉÌœ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°ŸÂ~F—¾âgb«bËf#f+b¼ƒfb«bŸb£bçf+fƒfb³bŸff)q¹q»bŸfb·b¼ƒbŸfb—b³fbŸff(è€ÄÀÀƒf#b·b¿b¤ƒff€ÈĞƒbÏbŸbçb¤¹q»bŸb»b«bÄƒbŸfffb×b¤ƒÂ~Fœ±™É••½±±½İ•ÉA±…Ñ™½ÉµÍ-•å‰½…É ¤¤ì(€€€¥˜¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ™É••}™½±±½İ•ÉÍ}Á±…Ñ™½Éµ|œ¤¥í½¹ÍĞÁ±…Ñ™½É´õ‘•½‘•UI%½µÁ½¹•¹Ğ¡‘…Ñ„¹Í±¥” ÈĞ¤¤íÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%±ƒÂ~F—¾âgbŸfb»b¿fbŸb¨ƒbŸffb³bŸff+b¤ƒŠP€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥•A±…Ñ™½Éµ1…‰•°¡Á±…Ñ™½É´¤¥õ€±™É••½±±½İ•ÉM•ÉÙ¥•Í-•å‰½…É¡Á±…Ñ™½É´¤¤íô(€€€¥˜¡‘…Ñ„ôôô™É••}ÁÉ½É…µµ¥¹}Ñ½½±Ìœ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°ŸÂ~nƒ¾â?¾âgbb¿f#bŸb¨ƒbŸfb£bÇfb³b¤ƒbŸffb³bŸff+b¥q¹q»bŸb»b«bÄƒbŸfbb¿bŸb¤ƒbŸffbßff#b£b¤ƒÂ~Fœ±™É••Q½½±Í-•å‰½…É ¤¤ì(€€€¥˜¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ™É••}Ñ½½±}¥¹™½|œ¤¥í½¹ÍĞÑ½½°õÍÑ½É”¹™É••Q½½±Ì¹™¥¹¡àôùà¹¥ôôõ9Õµ‰•È¡‘…Ñ„¹É•Á±…” ™É••}Ñ½½±}¥¹™½|œ°œœ¤¤˜™à¹…Ñ¥Ù”„ôõ™…±Í”¤íÉ•ÑÕÉ¸Ñ½½°ı•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%±™É••Q½½±•Ñ…¥±ÍQ•áĞ¡Ñ½½°¤±™É••Q½½±-•å‰½…É¡Ñ½½°¹¥¤¤é•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°ŸŠjƒ¾â<ƒbŸfbb¿bŸb¤ƒbëf+bÄƒfb«f#fbÇb¤¸œ±™É••Q½½±Í-•å‰½…É ¤¤íô(€€€¥˜¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ™É••}Ñ½½±}½¹™¥Éµ|œ¤¥í½¹ÍĞÑ½½°õÍÑ½É”¹™É••Q½½±Ì¹™¥¹¡àôùà¹¥ôôõ9Õµ‰•È¡‘…Ñ„¹É•Á±…” ™É••}Ñ½½±}½¹™¥Éµ|œ°œœ¤¤˜™à¹…Ñ¥Ù”„ôõ™…±Í”¤í¥˜ …Ñ½½°¥É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%°ŸŠjƒ¾â<ƒbŸfbb¿bŸb¤ƒbëf+bÄƒfb«f#fbÇb¤¸œ±™É••Q½½±Í-•å‰½…É ¤¤í½¹ÍĞ½É‘•Èõí¥è¡ÍÑ½É”¹Ñ½½±=É‘•ÉÌ¹…Ğ ´Ä¤ü¹¥üüÀ¤¬Ä±ÕÍ•É%±Ñ½½±%éÑ½½°¹¥±Ñ½½±9…µ”éÑ½½°¹¹…µ”±½ÍĞèÀ±™É••M•ÉÙ¥”éÑÉÕ”±ÍÑ…ÑÕÌè½µÁ±•Ñ•œ±É•…Ñ•‘Ğé¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¥ôíÍÑ½É”¹Ñ½½±=É‘•ÉÌ¹ÁÕÍ ¡½É‘•È¤íÍ…Ù” ¤íÙ½¥¹½Ñ¥™åÉ••Q½½±¡…¹¹•°¡½É‘•È±Ñ½½°¤í¥˜¡Ñ½½°¹™¥±•%¥…İ…¥Ğ…±° Í•¹‘½Õµ•¹Ğœ±í¡…Ñ}¥é¡…Ñ%±‘½Õµ•¹ĞéÑ½½°¹™¥±•%±…ÁÑ¥½¸éƒÂ~LƒfffƒbŸfbb¿bŸb¤è€‘íÑ½½°¹¹…µ•õq»Â~øƒbÇffƒbŸfbçfff+b¤è€Œ‘í½É‘•È¹¥‘õô¤íÉ•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%±µ•ÍÍ…•%±ƒŠrƒb«fƒb«bff+b¼ƒbŸfbßfb ƒf#b«f#ff+bÄƒbŸfbb¿bŸb¤ƒfb³bŸff/bœ¹q¹q»Â~nƒ¾â<€‘í•Í…Á•!Ñµ°¡Ñ½½°¹¹…µ”¥ô‘íÑ½½°¹ÕÉ°ıq»Â~R\€‘í•Í…Á•!Ñµ°¡Ñ½½°¹ÕÉ°¥õ€èœõ€±í¥¹±¥¹•}­•å‰½…ÉémmíÑ•áĞèŸÂ~RdƒbŸfbb¿f#bŸb¨ƒbŸffb³bŸff+b¤œ±…±±‰…­}‘…Ñ„è™É••}ÁÉ½É…µµ¥¹}Ñ½½±Ìõuuô¤íô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½É…µµ¥¹}Ñ½½±Ìˆ¤ì(€€€€€€€½¹ÍĞ¡…Í1½…±Q½½±Ì€ôÍÑ½É”¹Ñ½½±Ì¹Í½µ”¡Ñ½½°€ôøÑ½½°¹…Ñ¥Ù”€„ôô™…±Í”¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÁÉ½É…µµ¥¹Q½½±ÍQ•áĞ ¤€¬€¡¡…Í1½…±Q½½±Ì€ü€ˆˆ€è€‰q¹q»Šjƒ¾â<ƒfbœƒb«f#b³b¼ƒbb¿f#bŸb¨ƒfbÛbŸfb¤ƒb·bŸff+f/bœ¸ƒbÏb«bãfbÄƒbŸfbb¿f#bŸb¨ƒb£bçb¼ƒb—bÛbŸfb«fbœƒf+b¿f#f+f/bœƒffƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤¸ˆ¤°ÁÉ½É…µµ¥¹Q½½±Í-•å‰½…É¡•ÑUÍ•È¡ÕÍ•É%¤¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÁÉ½É…µµ¥¹}…Ñ•½Éå|ˆ¤¤ì(€€€€€€€½¹ÍĞ…Ñ•½Éä€ô‘…Ñ„¹Í±¥” ‰ÁÉ½É…µµ¥¹}…Ñ•½Éå|ˆ¹±•¹Ñ ¤ì(€€€€€€€½¹ÍĞ…±±½İ•€ô¹•ÜM•Ğ¡l‰¥µ•¥}Í•ÉÙ•Èˆ°€‰Í•ÉÙ•É}Ñ½½±Ìˆ°€‰Í¡…É•}Ñ½½±Ìˆ°€‰½Ñ¡•Èˆ°€‰µ…¹Õ…°‰t¤ì(€€€€€€€¥˜€ ……±±½İ•¹¡…Ì¡…Ñ•½Éä¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÁÉ½É…µµ¥¹Q½½±ÍQ•áĞ ¤°ÁÉ½É…µµ¥¹Q½½±Í-•å‰½…É¡•ÑUÍ•È¡ÕÍ•É%¤¤¤ì(€€€€€€€½¹ÍĞÑ¥Ñ±”€ô…Ñ•½Éä€ôôô€‰µ…¹Õ…°ˆ€ü€‹Â~Àƒbb¿f#bŸb¨ƒfbÛbŸfb¤ƒf+b¿f#f+f/bœˆ€èÁÉ½É…µµ¥¹…Ñ•½Éå1…‰•°¡…Ñ•½Éä¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‘íÑ¥Ñ±•õq¹q»Šrƒf+b«fƒb³fb ƒbŸfb»b¿fbŸb¨ƒf#bŸfbbÏbçbŸbÄƒb«ffbŸb›f+f/bœƒffƒfbËf#b¼!IT¹q»Â~NtƒbŸb»b«bÄƒbŸfb»b¿fb§b0ƒf#bÏf+bßfb ƒfffƒbŸfb£f#b¨ƒbŸfb£f+bŸfbŸb¨ƒbŸffbßff#b£b¤ƒb·bÏb ƒb«bçbÇf+fƒbŸffbËf#b¼¹€°ÁÉ½É…µµ¥¹…Ñ•½Éå-•å‰½…É¡…Ñ•½Éä°•ÑUÍ•È¡ÕÍ•É%¤¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½É…µµ¥¹}…Ñ¥Ù…Ñ¥½¹Ìˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÁÉ½É…µµ¥¹Ñ¥Ù…Ñ¥½¹ÍQ•áĞ ¤°ÁÉ½É…µµ¥¹Ñ¥Ù…Ñ¥½¹Í-•å‰½…É¡•ÑUÍ•È¡ÕÍ•É%¤¤¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Ñ½½±}¥¹™½|ˆ¤¤ì(€€€€€€€½¹ÍĞÑ½½°€ôÍÑ½É”¹Ñ½½±Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Ñ½½±}¥¹™½|ˆ°€ˆˆ¤¤€˜˜¥Ñ•´¹…Ñ¥Ù”€„ôô™…±Í”¤ì(€€€€€€€¥˜€ …Ñ½½°¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbb¿bŸb¤ƒbëf+bÄƒfb«f#fbÇb¤ƒb·bŸff+f/bœ¸ˆ°ÁÉ½É…µµ¥¹Q½½±Í-•å‰½…É¡•ÑUÍ•È¡ÕÍ•É%¤¤¤ì(€€€€€€€Ñ½½±AÕÉ¡…Í•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÑ½½±%èÑ½½°¹¥ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ñ½½±•Ñ…¥±ÍQ•áĞ¡Ñ½½°°•ÑUÍ•È¡ÕÍ•É%¤¤°Ñ½½±AÕÉ¡…Í•-•å‰½…É¡Ñ½½°¹¥¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Ñ½½±}…¹•°ˆ¤ì(€€€€€€€Ñ½½±AÕÉ¡…Í•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÁÉ½É…µµ¥¹Q½½±ÍQ•áĞ ¤°ÁÉ½É…µµ¥¹Q½½±Í-•å‰½…É¡•ÑUÍ•È¡ÕÍ•É%¤¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Ñ½½±}½¹™¥Éµ|ˆ¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Ñ½½±}½¹™¥Éµ|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÑ½½°€ôÍÑ½É”¹Ñ½½±Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹…Ñ¥Ù”€„ôô™…±Í”¤ì(€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Ñ½½°¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbb¿bŸb¤ƒbëf+bÄƒfb«f#fbÇb¤ƒb·bŸff+f/bœ¸ˆ°ÁÉ½É…µµ¥¹Q½½±Í-•å‰½…É¡ÕÍ•È¤¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÑ½½±AÕÉ¡…Í•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹Ñ½½±%€„ôô¥¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒbŸfbÓbÇbŸb„¸ƒbŸb»b«bÄƒbŸfbb¿bŸb¤ƒffƒb³b¿f+b¼¸ˆ°ÁÉ½É…µµ¥¹Q½½±Í-•å‰½…É¡ÕÍ•È¤¤ì(€€€€€€€¥˜€¡ÕÍ•È¹‰…±…¹”€ğÑ½½°¹ÁÉ¥”¤ì(€€€€€€€€€€€Ñ½½±AÕÉ¡…Í•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒfbÓbÇbŸb„ƒbŸfbb¿bŸb¤¹q¹q»bŸfbÏbçbÄè€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Ñ½½°¹ÁÉ¥”°ÕÍ•È¤¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°ÁÉ½É…µµ¥¹Q½½±Í-•å‰½…É¡ÕÍ•È¤¤ì(€€€€€€€ô(€€€€€€€ÕÍ•È¹‰…±…¹”€´ôÑ½½°¹ÁÉ¥”ì(€€€€€€€ÕÍ•È¹ÍÁ•¹‘¥¹œ€¬ôÑ½½°¹ÁÉ¥”ì(€€€€€€€½¹ÍĞ½É‘•È€ôì¥è€¡ÍÑ½É”¹Ñ½½±=É‘•ÉÌ¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä°ÕÍ•É%°Ñ½½±%èÑ½½°¹¥°Ñ½½±9…µ”èÑ½½°¹¹…µ”°½ÍĞèÑ½½°¹ÁÉ¥”°ÍÑ…ÑÕÌè€‰Á•¹‘¥¹}…Ñ¥Ù…Ñ¥½¸ˆ°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€ÍÑ½É”¹Ñ½½±=É‘•ÉÌ¹ÁÕÍ ¡½É‘•È¤ì(€€€€€€€±½	…±…¹”¡ÕÍ•É%°Ñ½½°¹ÁÉ¥”°€‰‘•‰¥Ğˆ°ƒbÓbÇbŸb„ƒbb¿bŸb¤ƒb£bÇfb³f+b¤è€‘íÑ½½°¹¹…µ•õ€°ÕÍ•É%¤ì(€€€€€€€Ñ½½±AÕÉ¡…Í•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€Ù½¥¹½Ñ¥™å9•İQ½½±=É‘•È¡½É‘•È°Ñ½½°¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒbŸbÏb«fbŸfƒbßfb ƒbÓbÇbŸb„ƒbb¿bŸb¤ƒbŸfb£bÇfb³b¤ƒb£fb³bŸb´¹q»ŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRŠRq»Â~nƒ¾â<ƒbŸfbb¿bŸb¤è€‘í•Í…Á•!Ñµ°¡Ñ½½°¹¹…µ”¥õq»Â~JÀƒbŸffb£fbèƒbŸffb¿ff#bäè€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Ñ½½°¹ÁÉ¥”°ÕÍ•È¤¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq»Â~øƒbÇffƒbŸfbßfb è€Œ‘í½É‘•È¹¥‘õq»Â~N0ƒbŸfb·bŸfb¤è€‘íÑ½½°¹™¥±•%€ü€‹bÏf+b«fƒb—bÇbÏbŸfƒbŸffffƒbŸfb‹fˆ€è€‹b£bŸfb«bãbŸbÄƒbŸfb«fbçf+fƒbŸff+b¿f#f(‰õq¹q»Â~N¤ƒfb—ffbŸfƒbŸfb«fbçf+fb0ƒb«f#bŸb×fƒfbäƒfbÇf+fƒbŸfb¿bçfƒf#bbÇbÏfƒbÇffƒbŸfbßfb éq»Â~J° ‘í•Í…Á•!Ñµ°¡ÍÕÁÁ½ÉÑUÍ•É¹…µ”¥õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~J°ƒbŸfb«f#bŸb×fƒfbäƒfbÇf+fƒbŸfb¿bçfˆ°ÕÉ°èÍÕÁÁ½ÉÑUÉ°õt°mìÑ•áĞè€‹Â~Rdƒbb¿f#bŸb¨ƒbŸfb£bÇfb³b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÁÉ½É…µµ¥¹}Ñ½½±Ìˆõutô¤ì(€€€€€€€¥˜€¡Ñ½½°¹™¥±•%¤(€€€€€€€€€€€…İ…¥Ğ…±° ‰Í•¹‘½Õµ•¹Ğˆ°ì¡…Ñ}¥è¡…Ñ%°‘½Õµ•¹ĞèÑ½½°¹™¥±•%°…ÁÑ¥½¸èƒÂ~N˜ƒfffƒbŸfbb¿bŸb¤è€‘íÑ½½°¹¹…µ•õq»Â~øƒbÇffƒbŸfbßfb è€Œ‘í½É‘•È¹¥‘õq¹q»Â~Rœƒffb«fbçf+fƒbf ƒbŸffbÏbŸbçb¿b¤ƒb«f#bŸb×fƒfbäƒfbÇf+fƒbŸfb¿bçf ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€ô¤ì(€€€€€€€É•ÑÕÉ¸É•ÍÕ±Ğì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…µ•Ìˆ¤ì(€€€€€€€½¹ÍĞ…µ•ÍY¥•Ü€ô…µ•Í…Ñ…±½Y¥•Ü ¤ì(€€€€€€€¥˜€ ……µ•ÍY¥•Ü¹­•å‰½…É¹¥¹±¥¹•}­•å‰½…É¹Í½µ”¡É½Ü€ôøÉ½Ü¹Í½µ”¡‰ÕÑÑ½¸€ôø‰ÕÑÑ½¸¹…±±‰…­}‘…Ñ„ü¹ÍÑ…ÉÑÍ]¥Ñ  ‰…µ•|ˆ¤¤¤¤(€€€€€€€€€€€É•ÑÕÉ¸Í¡½İU¹…Ù…¥±…‰±•¥¥Ñ…±M•Ñ¥½¸¡¡…Ñ%°µ•ÍÍ…•%°€‰…µ•Ìˆ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…µ•ÍY¥•Ü¹Ñ•áĞ°…µ•ÍY¥•Ü¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…É‘Ìˆ¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…É‘…Ñ•½É¥•Í-•å‰½…É¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…É‘}…Ñ•½Éå|ˆ¤¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ô9Õµ‰•È¡‘…Ñ„¹Í±¥” ‰…É‘}…Ñ•½Éå|ˆ¹±•¹Ñ ¤¤ì(€€€€€€€½¹ÍĞ±…‰•°€ô…É‘…Ñ•½Éå=É‘•Ém¥¹‘•átì(€€€€€€€¥˜€ …±…‰•°¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfb›b¤ƒbŸfb£bßbŸfb¤ƒbëf+bÄƒff#b³f#b¿b¤¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒffb£bßbŸfbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰…É‘Ìˆõutô¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…É‘A…­…•Í-•å‰½…É¡±…‰•°°ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…µ•|ˆ¤€˜˜€…‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…µ•}µ…É­ÕÁ|ˆ¤¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…µ•M•ÉÙ¥•Í-•å‰½…É¡‘…Ñ„¹Í±¥” Ô¤°ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Ù¥ÉÑÕ…±}¹Õµ‰•ÉÌˆñğ‘…Ñ„€ôôô€‰Ñ•±•É…µ}…½Õ¹ÑÌˆ¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•Ì€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹…Ñ¥Ù”€˜˜Í•ÉÙ¥•	•±½¹ÍQ½A±…Ñ™½É´¡Í•ÉÙ¥”°‘…Ñ„¤¤ì(€€€€€€€½¹ÍĞÑ•áĞ€ôÍ•ÉÙ¥•Ì¹±•¹Ñ €üÁ±…Ñ™½ÉµM•ÉÙ¥•ÍQ¥Ñ±”¡‘…Ñ„¤€èƒŠr¾âgb«fƒbŸb»b«f+bŸbÄƒbŸffbÏf¸(+fbœƒb«f#b³b¼ƒb»b¿fbŸb¨ƒfbÛbŸfb¤ƒffbÃbœƒbŸffbÏfƒb·bŸff+f/bœ¹€ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ñ•áĞ°Í•ÉÙ¥•Ì¹±•¹Ñ €üÕÍ•ÉM•ÉÙ¥•Í-•å‰½…É¡‘…Ñ„°€À°ÕÍ•É%¤€èÍ•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‘¥¥Ñ…±}ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…±±MÕ‰ÍÉ¥ÁÑ¥½¹Í-•å‰½…É¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆ¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…¥Ñ¥Ù…Ñ¥½¹-•å‰½…É¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}Í½™Ñİ…É”ˆ¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô‘¥¥Ñ…±…Ñ•½Éå-•å‰½…É ‰…ÁÁÌˆ°ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‘¥¥Ñ…±}…ÁÁÌˆñğ‘…Ñ„€ôôô€‰…¥}ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô‘¥¥Ñ…±…Ñ•½Éå-•å‰½…É ‰…ÁÁÌˆ°ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‘¥¥Ñ…±}¡…Ğˆñğ‘…Ñ„€ôôô€‰‘¥¥Ñ…±}ÍÑÉ•…µ¥¹œˆñğ‘…Ñ„€ôôô€‰‘¥¥Ñ…±}½Ñ¡•Èˆ¤ì(€€€€€€€½¹ÍĞ…Ñ•½Éä€ôì‘¥¥Ñ…±}¡…Ğè€‰¡…Ğˆ°‘¥¥Ñ…±}ÍÑÉ•…µ¥¹œè€‰ÍÑÉ•…µ¥¹œˆ°‘¥¥Ñ…±}½Ñ¡•Èè€‰½Ñ¡•Èˆõm‘…Ñ…tì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô‘¥¥Ñ…±…Ñ•½Éå-•å‰½…É¡…Ñ•½Éä°ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í…‘…‘}…‰¥¸ˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~>›¾âgfbŸb£f+fb¤ƒbÏb¿bŸb½q¹q»b»b¿fb¤ƒbËf#b¼ƒbÇb×f+b¿fƒfb»b¿fbŸb¨ƒbŸfb¿fbäƒbŸfb—ffb«bÇf#ff(ƒbçff$ƒfbÏb«f#f$ƒbŸff+ff¹q¹q»Â~N0ƒbÏf+b«fƒb«bÓbëf+fƒbŸfb»b¿fb¤ƒb£bçb¼ƒb—bÛbŸfb¤ƒb£f+bŸfbŸb«fbœƒf+b¿f#f+f/bœƒffƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤¹q»Â~Nxƒb»b¿fb¤ƒbŸfbçffbŸb„è€ÜÜàÔäÜĞÄÁq¹q»f+fffƒb«b·ff+fƒbŸfb«bßb£f+fƒffƒbŸfbËbÄƒb£bŸfbbÏff¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~NÄƒb«b·ff+fƒb«bßb£f+fƒfbŸb£f+fb¤ƒbÏb¿bŸb¼ˆ°ÕÉ°è€‰¡ÑÑÁÌè¼½Á±…ä¹½½±”¹½´½ÍÑ½É”½…ÁÁÌ½‘•Ñ…¥±Ìı¥õé…İ…‘É…Í¥‘…¬¹Í…‘…ˆõt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰Í•ÉÙ¥•}¡•…‘•Èˆ¤(€€€€€€€É•ÑÕÉ¸ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰™…Ù½É¥Ñ•}É•µ½Ù•|ˆ¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰™…Ù½É¥Ñ•}É•µ½Ù•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€ÕÍ•È¹™…Ù½É¥Ñ•Ì€ôÕÍ•È¹™…Ù½É¥Ñ•Ì¹™¥±Ñ•È¡¥Ñ•´€ôø¥Ñ•´€„ôô¥¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šrƒb«fƒb·bÃfƒbŸfb»b¿fb¤ƒffƒbŸfffbÛfb¤¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Š¶@ƒbçbÇbØƒb»b¿fbŸb«f(ƒbŸfffbÛfb¤ˆ°…±±‰…­}‘…Ñ„è€‰™…Ù½É¥Ñ•Ìˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰™…Ù½É¥Ñ•}Ñ½±•|ˆ¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰™…Ù½É¥Ñ•}Ñ½±•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹…Ñ¥Ù”¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤ƒb·bŸff+f/bœ¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ôÕÍ•È¹™…Ù½É¥Ñ•Ì¹¥¹‘•á=˜¡¥¤ì(€€€€€€€¥˜€¡¥¹‘•à€øô€À¤ì(€€€€€€€€€€€ÕÍ•È¹™…Ù½É¥Ñ•Ì¹ÍÁ±¥”¡¥¹‘•à°€Ä¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~JPƒb«fƒb·bÃfƒbŸfb»b¿fb¤ƒffƒbŸfffbÛfb¤¸ˆ°Í•ÉÙ¥••Ñ…¥±Í-•å‰½…É¡Í•ÉÙ¥”°ÕÍ•É%¤¤ì(€€€€€€€ô(€€€€€€€ÕÍ•È¹™…Ù½É¥Ñ•Ì¹ÁÕÍ ¡¥¤ì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š¶@ƒb«fƒb—bÛbŸfb¤ƒbŸfb»b¿fb¤ƒb—ff$ƒbŸfffbÛfb¤¸ˆ°Í•ÉÙ¥••Ñ…¥±Í-•å‰½…É¡Í•ÉÙ¥”°ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Á±…Ñ™½Éµ}Á…•|ˆ¤¤ì(€€€€€€€½¹ÍĞÁ…ÉÑÌ€ô‘…Ñ„¹ÍÁ±¥Ğ ‰|ˆ¤ì(€€€€€€€½¹ÍĞÁ…”€ô9Õµ‰•È¡Á…ÉÑÌ¹Á½À ¤¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ôÁ…ÉÑÌ¹Í±¥” È¤¹©½¥¸ ‰|ˆ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Á±…Ñ™½ÉµM•ÉÙ¥•ÍQ¥Ñ±”¡Á±…Ñ™½É´¤°ÕÍ•ÉM•ÉÙ¥•Í-•å‰½…É¡Á±…Ñ™½É´°9Õµ‰•È¹¥Í¥¹¥Ñ”¡Á…”¤€üÁ…”€è€À°ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Á±…Ñ™½Éµ|ˆ¤¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ô‘…Ñ„¹É•Á±…” ‰Á±…Ñ™½Éµ|ˆ°€ˆˆ¤ì(€€€€€€€¥˜€¡Á±…Ñ™½É´€ôôô€‰½Ñ¡•Èˆ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šv0ƒfbœƒb«f#b³b¼ƒb»b¿fbŸb¨ƒfb«bŸb·b¤ƒb·bŸff+bŸf,¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäˆ°…±±‰…­}‘…Ñ„è€‰¹•İ}½É‘•Èˆõutô¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥•Ì€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥±Ñ•È¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹…Ñ¥Ù”€˜˜Í•ÉÙ¥•	•±½¹ÍQ½A±…Ñ™½É´¡Í•ÉÙ¥”°Á±…Ñ™½É´¤¤ì(€€€€€€€½¹ÍĞÑ•áĞ€ôÍ•ÉÙ¥•Ì¹±•¹Ñ €üÁ±…Ñ™½ÉµM•ÉÙ¥•ÍQ¥Ñ±”¡Á±…Ñ™½É´¤€èƒŠr¾âgb«fƒbŸb»b«f+bŸbÄƒffb×b¤€‘íÁ±…Ñ™½Éµô¹q¹q»fbœƒb«f#b³b¼ƒb»b¿fbŸb¨ƒfbÛbŸfb¤ƒffbÃfƒbŸfffb×b¤ƒb·bŸff+f/bœ¹€ì(€€€€€€€¥˜€¡Í•ÉÙ¥•Ì¹±•¹Ñ ¤(€€€€€€€€€€€…İ…¥ĞÍ•¹‘A±…Ñ™½Éµ1½¼¡¡…Ñ%°Á±…Ñ™½É´¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ñ•áĞ°Í•ÉÙ¥•Ì¹±•¹Ñ €üÕÍ•ÉM•ÉÙ¥•Í-•å‰½…É¡Á±…Ñ™½É´°€À°ÕÍ•É%¤€èÍ•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}É½ÕÁ|ˆ¤¤ì(€€€€€€€½¹ÍĞ­•ä€ô‘…Ñ„¹Í±¥” ‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}É½ÕÁ|ˆ¹±•¹Ñ ¤ì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ôÍÕ‰ÍÉ¥ÁÑ¥½¹É½ÕÁ-•å‰½…É¡­•ä°ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•ÍÕ±Ğ¹Ñ•áĞ°É•ÍÕ±Ğ¹­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰µ…¹Õ…±}…¥}‰Õå|ˆ¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰µ…¹Õ…±}…¥}‰Õå|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹…Ñ¥Ù”€˜˜¥Ñ•´¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€½¹ÍĞÍÑ½¬€ôÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”ü¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¹±•¹Ñ €è€Àì(€€€€€€€¥˜€ …Í•ÉÙ¥”ñğÍÑ½¬€ğ€Ä¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffb¼ƒfb»bËf#fƒfbÃbœƒbŸfb«fbçf+fƒb·bŸff+f/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfb«fbçf+fbŸb¨ƒbŸfbÃfbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆõutô¤ì(€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰ÅÕ…¹Ñ¥Ñäˆ°±¥¹¬è€‰µ…¹Õ…±}¥¹Ù•¹Ñ½Éäˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~nK¾âgbÓbÇbŸb„€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq¹q»Â~JÀƒbŸfbÏbçbÄƒfffƒb«fbçf+fè€‘í™½Éµ…ÑM•ÉÙ¥•AÉ¥”¡‘¥ÍÁ±…åµ½Õ¹Ğ¡Í•ÉÙ¥•AÉ¥•%¹	…Í”¡Í•ÉÙ¥”¤°•ÑUÍ•È¡ÕÍ•É%¤¤¥ô‘í•ÑUÍ•È¡ÕÍ•É%¤¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq»Â~N˜ƒbŸffb»bËf#fƒbŸffb«bŸb´è€‘íÍÑ½­õq¹q»bbÇbÏfƒbŸffff+b¤ƒbŸffbßff#b£b¤€£ff€Äƒb—ff$€‘íÍÑ½­ô¤¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfb«fbŸb×f+fƒbŸfb»b¿fb¤ˆ°…±±‰…­}‘…Ñ„èÕÍ•É}Í•ÉÙ¥•|‘í¥‘õ€õt°mìÑ•áĞè€‹Šv0ƒb—fbëbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Í•ÉÙ¥•}¥¹ÍÑÉÕÑ¥½¹Í|ˆ¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰Í•ÉÙ¥•}¥¹ÍÑÉÕÑ¥½¹Í|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹…Ñ¥Ù”¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤ƒb·bŸff+f/bœ¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞ…É€ô¥Í…É‘M•ÉÙ¥”¡Í•ÉÙ¥”¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô½É‘•ÉM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ¡…Í½¹™¥Éµ…Ñ¥½¸€ôÍ•ÍÍ¥½¸ü¹Í•ÉÙ¥•%€ôôô¥€˜˜Í•ÍÍ¥½¸¹ÍÑ•À€ôôô€‰½¹™¥É´ˆì(€€€€€€€½¹ÍĞÍÕ‰ÍÉ¥ÁÑ¥½¸€ô¥ÍMÕ‰ÍÉ¥ÁÑ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤ì(€€€€€€€½¹ÍĞ­•å‰½…É€ô…É€˜˜¡…Í½¹™¥Éµ…Ñ¥½¸€ü…É‘½¹™¥Éµ…Ñ¥½¹-•å‰½…É ¤€èÍÕ‰ÍÉ¥ÁÑ¥½¸€˜˜¡…Í½¹™¥Éµ…Ñ¥½¸€üÍÕ‰ÍÉ¥ÁÑ¥½¹½¹™¥Éµ…Ñ¥½¹-•å‰½…É¡Í•ÉÙ¥”¤€è¡…Í½¹™¥Éµ…Ñ¥½¸€ü½É‘•É½¹™¥Éµ-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤€èÍ•ÉÙ¥•%¹ÍÑÉÕÑ¥½¹-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N[¾âgb«bçff+fbŸb¨ƒbŸbÏb«b»b¿bŸfƒbŸfb»b¿fb¥q¹q»Â~JÏ¾âgbŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq¹q¸‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥•UÍ…•%¹ÍÑÉÕÑ¥½¹Ì¡Í•ÉÙ¥”¤¥õq¹q»Šjƒ¾â<ƒbŸfbÇbŒƒbŸfb«bçff+fbŸb¨ƒb¯fƒbŸbÛbëbÜƒbËbÄƒbŸfb«bff+b¼ƒfb—bÇbÏbŸfƒbŸfbßfb ¹€°­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÕÍ•É}Í•ÉÙ¥•|ˆ¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÕÍ•É}Í•ÉÙ¥•|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹…Ñ¥Ù”¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤ƒb·bŸff+f/bœ¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€¥˜€¡Í•ÉÙ¥”¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€€€€€½¹ÍĞÍÑ½¬€ôÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¹±•¹Ñ €è€Àì(€€€€€€€€€€€¥˜€¡ÍÑ½¬€ğ€Ä¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒffb¼ƒfb»bËf#fƒfbÃbœƒbŸfb«fbçf+fƒb·bŸff+f/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfb«fbçf+fbŸb¨ƒbŸfbÃfbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆõutô¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°µ…¹Õ…±Ñ¥Ù…Ñ¥½¹•Ñ…¥±Í5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤°µ…¹Õ…±Ñ¥Ù…Ñ¥½¹•Ñ…¥±Í-•å‰½…É¡Í•ÉÙ¥”¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¥ÍQ•±•É…µA…­…•M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰±¥¹¬ˆô¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ñ•±•É…µA…­…•=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤°Í•ÉÙ¥•%¹ÍÑÉÕÑ¥½¹-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¥Í…É‘M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°€Ä¤ì(€€€€€€€€€€€¥˜€¡½ÍĞ€ø•ÑUÍ•È¡ÕÍ•É%¤¹‰…±…¹”¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸfb£bßbŸfb¤¹q¹q»Â~JÌƒbŸfb£bßbŸfb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°•ÑUÍ•È¡ÕÍ•É%¤¤°€Ğ¥ô‘í•ÑUÍ•È¡ÕÍ•É%¤¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰½¹™¥É´ˆ°±¥¹¬è€‰‘¥¥Ñ…±}…Éˆ°ÁÉ½Ù¥‘•É¥•±‘Ìèíô°ÅÕ…¹Ñ¥Ñäè€Ä°½ÍĞô¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…É‘½¹™¥Éµ…Ñ¥½¹5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤°…É‘½¹™¥Éµ…Ñ¥½¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€¥˜€¡É•ÅÕ¥É•‘AÉ½Ù¥‘•É¥•±‘Ì¡Í•ÉÙ¥”¤¹±•¹Ñ €ôôô€À¤ì(€€€€€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰ÅÕ…¹Ñ¥Ñäˆ°±¥¹¬è€‰…¥}…Ñ¥Ù…Ñ¥½¸ˆô¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…¥EÕ…¹Ñ¥Ñå5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfb«fbçf+fbŸb¨ƒbŸfbÃfbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆõutô¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰±¥¹¬ˆô¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~ƒ¾âgbßfb ƒb«fbçf+f€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq¹q»Â~NtƒbbÇbÏfƒb£f+bŸfbŸb¨ƒbŸfb«fbçf+fƒbŸffbßff#b£b¤ƒbf#ff/bœéq¸‘íÍ•ÉÙ¥•%¹ÁÕÑAÉ½µÁĞ¡Í•ÉÙ¥”¥õq¹q»b£bçb¼ƒb—b¿b»bŸfƒbŸfb£f+bŸfbŸb¨ƒbÏf+bßfb ƒfffƒbŸfb£f#b¨ƒbŸffff+b¤ƒb«ffbŸb›f+f/bœ¹€°Í•ÉÙ¥•%¹ÍÑÉÕÑ¥½¹-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¥ÍMÕ‰ÍÉ¥ÁÑ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤€˜˜É•ÅÕ¥É•‘AÉ½Ù¥‘•É¥•±‘Ì¡Í•ÉÙ¥”¤¹±•¹Ñ €ôôô€À¤ì(€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°€Ä¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰½¹™¥É´ˆ°±¥¹¬è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¸ˆ°ÅÕ…¹Ñ¥Ñäè€Ä°½ÍĞô¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÍÕ‰ÍÉ¥ÁÑ¥½¹½¹™¥Éµ…Ñ¥½¹5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤°ÍÕ‰ÍÉ¥ÁÑ¥½¹½¹™¥Éµ…Ñ¥½¹-•å‰½…É¡Í•ÉÙ¥”¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¥Í…µ•M•ÉÙ¥”¡Í•ÉÙ¥”¤ñğ¥Í…É‘M•ÉÙ¥”¡Í•ÉÙ¥”¤ñğ¥ÍMÕ‰ÍÉ¥ÁÑ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰±¥¹¬ˆô¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°¥Í…µ•M•ÉÙ¥”¡Í•ÉÙ¥”¤€ü…µ•=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤€è¥Í…É‘M•ÉÙ¥”¡Í•ÉÙ¥”¤€ü…É‘=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤€èÍÕ‰ÍÉ¥ÁÑ¥½¹=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤°Í•ÉÙ¥•%¹ÍÑÉÕÑ¥½¹-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€€€€€ô(€€€€€€€¥˜€¡Í•ÉÙ¥•	¥±±¥¹5½‘”¡Í•ÉÙ¥”¤€ôôô€‰™¥á•ˆ¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰±¥¹¬ˆô¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÁÉ½Ù¥‘•É=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°•ÑUÍ•È¡ÕÍ•É%¤¤°Í•ÉÙ¥•%¹ÍÑÉÕÑ¥½¹-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€€€€€ô(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Í•ÉÙ¥••Ñ…¥±Ì¡Í•ÉÙ¥”°ÕÍ•É%¤°Í•ÉÙ¥••Ñ…¥±Í-•å‰½…É¡Í•ÉÙ¥”°ÕÍ•É%¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÍÑ…ÉÑ}½É‘•É|ˆ¤¤ì(€€€€€€€½¹ÍĞ¥€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÍÑ…ÉÑ}½É‘•É|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô¥€˜˜¥Ñ•´¹…Ñ¥Ù”¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒff#b³f#b¿b¤ƒb·bŸff+f/bœ¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€¥˜€¡¥Í…É‘M•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì(€€€€€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€½¹ÍĞ½ÍĞ€ôÍ•ÉÙ¥•½ÍÑ%¹	…Í”¡Í•ÉÙ¥”°€Ä¤ì(€€€€€€€€€€€¥˜€¡½ÍĞ€øÕÍ•È¹‰…±…¹”¤(€€€€€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒffbÃfƒbŸfb£bßbŸfb¤¹q¹q»Â~JÌƒbŸfb£bßbŸfb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õ€°½É‘•É	…­-•å‰½…É¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰½¹™¥É´ˆ°±¥¹¬è€‰‘¥¥Ñ…±}…Éˆ°ÁÉ½Ù¥‘•É¥•±‘Ìèíô°ÅÕ…¹Ñ¥Ñäè€Ä°½ÍĞô¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…É‘½¹™¥Éµ…Ñ¥½¹5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤°…É‘½¹™¥Éµ…Ñ¥½¹-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍ•ÉÙ¥•%è¥°ÍÑ•Àè€‰±¥¹¬ˆô¤ì(€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ½É‘•É5•ÍÍ…”€ô¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤€ü™É••½±±½İ•É=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤€è¥Í…µ•M•ÉÙ¥”¡Í•ÉÙ¥”¤€ü…µ•=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤€è¥Í…É‘M•ÉÙ¥”¡Í•ÉÙ¥”¤€ü…É‘=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤€è¥ÍMÕ‰ÍÉ¥ÁÑ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤€üÍÕ‰ÍÉ¥ÁÑ¥½¹=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤€è¥ÍQ•±•É…µA…­…•M•ÉÙ¥”¡Í•ÉÙ¥”¤€üÑ•±•É…µA…­…•=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤€èÁÉ½Ù¥‘•É=É‘•É5•ÍÍ…”¡Í•ÉÙ¥”°ÕÍ•È¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°½É‘•É5•ÍÍ…”°Í•ÉÙ¥•%¹ÍÑÉÕÑ¥½¹-•å‰½…É¡Í•ÉÙ¥”°Í•ÉÙ¥•	…­…±±‰…¬¡Í•ÉÙ¥”¤¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…¹•±}É…Í¡Äˆ¤ì(€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šv3¾âgb«fƒb—fbëbŸb„ƒbŸfbßfb ¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹™¥Éµ}ÁÉ½Ù¥‘•É}½É‘•Èˆ¤ì(€€€€€€€¥˜€¡…Ñ¥Ù•AÉ½Ù¥‘•É=É‘•ÉUÍ•ÉÌ¹¡…Ì¡9Õµ‰•È¡ÕÍ•É%¤¤¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ìƒf+f#b³b¼ƒbßfb ƒb‹b»bÄƒff+b¼ƒbŸfb—bÇbÏbŸfƒffbÃbœƒbŸfb·bÏbŸb ¸ƒbŸfb«bãbÄƒfb·bãbŸb¨ƒb¯fƒb·bŸf#fƒfb³b¿b¿f/bœ¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ô½É‘•ÉM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ôÍ•ÍÍ¥½¸€˜˜ÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÍÍ¥½¸¹Í•ÉÙ¥•%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰½¹™¥É´ˆñğ€…Í•ÉÙ¥”ñğ€…Í•ÍÍ¥½¸¹±¥¹¬ñğ€…Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥ÑäñğÍ•ÍÍ¥½¸¹½ÍĞ€ôôôÕ¹‘•™¥¹•¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb£f+bŸfbŸb¨ƒbŸfbßfb ¸ƒbŸb£b¿bŒƒffƒb³b¿f+b¼¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€¥˜€¡Í•ÉÙ¥”¹…Ñ¥Ù”€„ôôÑÉÕ”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Í•ÉÙ¥”¹±½ÍÍAÉ½Ñ•Ñ¥½¹	±½­•€ü€‹Â~nDƒb«fƒb—f+fbŸfƒfbÃfƒbŸfb»b¿fb¤ƒb«ffbŸb›f+f/bœƒfbfƒbÏbçbÇfbœƒbffƒffƒb«fffb¤ƒbŸffbËf#fGb¼ƒf#fbœƒf+f#b³b¼ƒb£b¿f+fƒfbßbŸb£fƒfbÇb£b´¸ƒffƒf+f?b»b×fƒbf(ƒbÇb×f+b¼¸ˆ€è€‹Šjƒ¾â<ƒbŸfb»b¿fb¤ƒbëf+bÄƒfb«bŸb·b¤ƒb·bŸff+f/bœ¸ƒffƒf+f?b»b×fƒbf(ƒbÇb×f+b¼¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÉÙ¥”¹™É••M•ÉÙ¥”€˜˜ÕÍ•È¹‰…±…¹”€ğÍ•ÍÍ¥½¸¹½ÍĞ¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbÇb×f+b¿fƒbëf+bÄƒfbŸff4ƒfb«fff+bÀƒbŸfbßfb ¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€ô(€€€€€€€¥˜€¡Í•ÉÙ¥”¹¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹Ğ¤ì(€€€€€€€€€€€½¹ÍĞÍÑ½­%Ñ•µÌ€ôÉÉ…ä¹¥ÍÉÉ…ä¡Í•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ¤€üÍ•ÉÙ¥”¹ÍÑ½­%Ñ•µÌ€èmtì(€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í%¹Ñ••È¡Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä¤ñğÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä€ğ€ÄñğÍÑ½­%Ñ•µÌ¹±•¹Ñ €ğÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÍÑ½¬€ôÍÑ½­%Ñ•µÌ¹±•¹Ñ ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒbŸffff+b¤ƒbŸffbßff#b£b¤ƒbëf+bÄƒfb«f#fbÇb¤¸ƒbŸffb»bËf#fƒbŸfb·bŸff(è€‘íÍÑ½­%Ñ•µÌ¹±•¹Ñ¡ôƒb«fbçf+f¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfb«fbçf+fbŸb¨ƒbŸfbÃfbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆõutô¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€½¹ÍĞ‘•±¥Ù•É•‘%Ñ•µÌ€ôÍÑ½­%Ñ•µÌ¹ÍÁ±¥” À°Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÍÑ½¬€ôÍÑ½­%Ñ•µÌ¹±•¹Ñ ì(€€€€€€€€€€€Í•ÉÙ¥”¹µ…à€ôÍÑ½­%Ñ•µÌ¹±•¹Ñ ì(€€€€€€€€€€€ÕÍ•È¹‰…±…¹”€´ôÍ•ÍÍ¥½¸¹½ÍĞì(€€€€€€€€€€€ÕÍ•È¹ÍÁ•¹‘¥¹œ€¬ôÍ•ÍÍ¥½¸¹½ÍĞì(€€€€€€€€€€€½¹ÍĞ½É‘•È€ôì¥è€¡ÍÑ½É”¹½É‘•ÉÌ¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä°ÕÍ•É%°Í•ÉÙ¥•%èÍ•ÉÙ¥”¹¥°Á±…Ñ™½É´èÍ•ÉÙ¥”¹Á±…Ñ™½É´°ÁÉ½Ù¥‘•É%è¹Õ±°°ÁÉ½Ù¥‘•É=É‘•É%è¹Õ±°°±¥¹¬è€‰µ…¹Õ…±}¥¹Ù•¹Ñ½Éäˆ°ÅÕ…¹Ñ¥ÑäèÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä°½ÍĞèÍ•ÍÍ¥½¸¹½ÍĞ°ÁÉ½Ù¥‘•É½ÍĞè€À°ÍÑ…ÑÕÌè€‰½µÁ±•Ñ•ˆ°É•µ…¥¹Ìè€À°µ…¹Õ…±Ñ¥Ù…Ñ¥½¸èÑÉÕ”°¥¹Ù•¹Ñ½ÉåÕ±™¥±±µ•¹ĞèÑÉÕ”°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤°½µÁ±•Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€€€€€ÍÑ½É”¹½É‘•ÉÌ¹ÁÕÍ ¡½É‘•È¤ì(€€€€€€€€€€€±½	…±…¹”¡ÕÍ•É%°Í•ÍÍ¥½¸¹½ÍĞ°€‰‘•‰¥Ğˆ°ƒbÓbÇbŸb„ƒb«fbçf+fƒbÃfbŸb„ƒf+b¿f#f(è€‘íÍ•ÉÙ¥”¹¹…µ•õ€°ÕÍ•É%¤ì(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€Ù½¥¹½Ñ¥™å9•İ=É‘•È¡½É‘•È°Í•ÉÙ¥”¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰5…¹Õ…°¥¹Ù•¹Ñ½Éä½É‘•È¹½Ñ¥™¥…Ñ¥½¸™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹½Ñ¥™¥…Ñ¥½¸•ÉÉ½Èˆ¤¤ì(€€€€€€€€€€€Ù½¥¹½Ñ¥™åAÕÉ¡…Í•¡…¹¹•±=É‘•È¡½É‘•È°Í•ÉÙ¥”¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰5…¹Õ…°¥¹Ù•¹Ñ½ÉäÁÕÉ¡…Í”¹½Ñ¥™¥…Ñ¥½¸™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹½Ñ¥™¥…Ñ¥½¸•ÉÉ½Èˆ¤¤ì(€€€€€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb«bff+b¼ƒbŸfbÓbÇbŸb„ƒf#b«bÏff+fƒbŸfb«fbçf+fƒb£fb³bŸb´¹q¹q»Â~€ƒbŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~øƒbÇffƒbŸfbßfb è€Œ‘í½É‘•È¹¥‘õq»Â~N˜ƒbŸffff+b¤è€‘í½É‘•È¹ÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸffb£fbèè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½É‘•È¹½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq¹q»bbÇbÏffbœƒb£f+bŸfbŸb¨ƒbŸfb«fbçf+fƒff(ƒbŸfbÇbÏbŸfb¤ƒbŸfb«bŸff+b¤¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb«fbçf+fbŸb¨ƒbŸfbÃfbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€€€€€€€€€±•Ğ‘•±¥Ù•Éå¡Õ¹¬€ô€ˆˆì(€€€€€€€€€€€™½È€¡±•Ğ¥¹‘•à€ô€Àì¥¹‘•à€ğ‘•±¥Ù•É•‘%Ñ•µÌ¹±•¹Ñ ì¥¹‘•à¬¬¤ì(€€€€€€€€€€€€€€€½¹ÍĞ‰±½¬€ôµ…¹Õ…±%¹Ù•¹Ñ½Éå•±¥Ù•Éå	±½¬¡‘•±¥Ù•É•‘%Ñ•µÍm¥¹‘•át°¥¹‘•à¤ì(€€€€€€€€€€€€€€€¥˜€¡‘•±¥Ù•Éå¡Õ¹¬€˜˜‘•±¥Ù•Éå¡Õ¹¬¹±•¹Ñ €¬‰±½¬¹±•¹Ñ €¬€È€ø€ÌÔÀÀ¤ì(€€€€€€€€€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒÂ~N˜ƒb£f+bŸfbŸb¨ƒbŸfb«fbçf+fƒffbßfb €Œ‘í½É‘•È¹¥‘õq¹q¸‘í‘•±¥Ù•Éå¡Õ¹­õ€¤ì(€€€€€€€€€€€€€€€€€€€‘•±¥Ù•Éå¡Õ¹¬€ô€ˆˆì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€€€€€‘•±¥Ù•Éå¡Õ¹¬€¬ô€‘í‘•±¥Ù•Éå¡Õ¹¬€ü€‰q¹q¸ˆ€è€ˆ‰ô‘í‰±½­õ€ì(€€€€€€€€€€€ô(€€€€€€€€€€€¥˜€¡‘•±¥Ù•Éå¡Õ¹¬¤…İ…¥ĞÍ•¹‘9½Ñ¥”¡¡…Ñ%°ƒÂ~N˜ƒb£f+bŸfbŸb¨ƒbŸfb«fbçf+fƒffbßfb €Œ‘í½É‘•È¹¥‘õq¹q¸‘í‘•±¥Ù•Éå¡Õ¹­õ€¤ì(€€€€€€€€€€€É•ÑÕÉ¸ì(€€€€€€€ô(€€€€€€€¥˜€¡¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤€˜˜€…Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤ì(€€€€€€€€€€€…Ñ¥Ù•AÉ½Ù¥‘•É=É‘•ÉUÍ•ÉÌ¹…‘¡9Õµ‰•È¡ÕÍ•É%¤¤ì(€€€€€€€€€€€±•Ğ½É‘•Èì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ï¾âgb³bŸbÇf4ƒb«bÏb³f+fƒbßfb ƒbŸfb«fbçf+fƒf#b—bÇbÏbŸffƒb—ff$ƒbŸfb—b¿bŸbÇb¤¸¸¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€€€€€€€€€ÕÍ•È¹‰…±…¹”€´ôÍ•ÍÍ¥½¸¹½ÍĞì(€€€€€€€€€€€€€€€ÕÍ•È¹ÍÁ•¹‘¥¹œ€¬ôÍ•ÍÍ¥½¸¹½ÍĞì(€€€€€€€€€€€€€€€½É‘•È€ôì¥è€¡ÍÑ½É”¹½É‘•ÉÌ¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä°ÕÍ•É%°Í•ÉÙ¥•%èÍ•ÉÙ¥”¹¥°Á±…Ñ™½É´èÍ•ÉÙ¥”¹Á±…Ñ™½É´°ÁÉ½Ù¥‘•É%è¹Õ±°°ÁÉ½Ù¥‘•É=É‘•É%è¹Õ±°°±¥¹¬èÍ•ÍÍ¥½¸¹±¥¹¬°ÅÕ…¹Ñ¥ÑäèÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä°½ÍĞèÍ•ÍÍ¥½¸¹½ÍĞ°ÁÉ½Ù¥‘•É½ÍĞè€À°ÍÑ…ÑÕÌè€‰Á•¹‘¥¹}…Ñ¥Ù…Ñ¥½¸ˆ°É•µ…¥¹ÌèÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤°µ…¹Õ…±Ñ¥Ù…Ñ¥½¸èÑÉÕ”ôì(€€€€€€€€€€€€€€€ÍÑ½É”¹½É‘•ÉÌ¹ÁÕÍ ¡½É‘•È¤ì(€€€€€€€€€€€€€€€±½	…±…¹”¡ÕÍ•É%°Í•ÍÍ¥½¸¹½ÍĞ°€‰‘•‰¥Ğˆ°ƒbÓbÇbŸb„ƒb«fbçf+fƒbÃfbŸb„ƒf+b¿f#f(è€‘íÍ•ÉÙ¥”¹¹…µ•õ€°ÕÍ•É%¤ì(€€€€€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€€€€€Ù½¥¹½Ñ¥™å9•İ=É‘•È¡½É‘•È°Í•ÉÙ¥”¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰5…¹Õ…°…Ñ¥Ù…Ñ¥½¸½É‘•È¹½Ñ¥™¥…Ñ¥½¸™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹½Ñ¥™¥…Ñ¥½¸•ÉÉ½Èˆ¤¤ì(€€€€€€€€€€€€€€€Ù½¥¹½Ñ¥™åAÕÉ¡…Í•¡…¹¹•±=É‘•È¡½É‘•È°Í•ÉÙ¥”¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰5…¹Õ…°…Ñ¥Ù…Ñ¥½¸ÁÕÉ¡…Í”¹½Ñ¥™¥…Ñ¥½¸™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹½Ñ¥™¥…Ñ¥½¸•ÉÉ½Èˆ¤¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€™¥¹…±±äì…Ñ¥Ù•AÉ½Ù¥‘•É=É‘•ÉUÍ•ÉÌ¹‘•±•Ñ”¡9Õµ‰•È¡ÕÍ•É%¤¤ìô(€€€€€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡=]9I}%°ƒÂ~ƒ¾âgbßfb ƒb«fbçf+fƒbÃfbŸb„ƒb³b¿f+b½q¹q»Â~øƒbÇffƒbŸfbßfb è€Œ‘í½É‘•È¹¥‘õq»Â~FƒbŸfb·bÏbŸb è€‘í…½Õ¹Ñ½‘”¡ÕÍ•É%¥õq»Â~P%è€‘íÕÍ•É%‘õq»Â~n4ƒbŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~N”ƒbŸfb£f+bŸfbŸb¨è€ñ½‘”ø‘í•Í…Á•!Ñµ°¡Í•ÍÍ¥½¸¹±¥¹¬¥ôğ½½‘”ùq»Â~N˜ƒbŸffff+b¤è€‘íÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñåõq»Â~JÀƒbŸfbÏbçbÄè€‘í™½Éµ…Ñ9Õµ‰•È¡Í•ÍÍ¥½¸¹½ÍĞ°€Ğ¥÷¾Şób±q¹q»Šjƒ¾â<ƒf+bÇb³f$ƒb«fff+bÀƒbŸfb«fbçf+fƒf+b¿f#f+f/bœƒb¯fƒb«b·b¿f+b¬ƒb·bŸfb¤ƒbŸfbßfb ¹€¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb«bÏb³f+fƒbßfb ƒbŸfb«fbçf+fƒb£fb³bŸb´¹q¹q»Â~€ƒbŸfb»b¿fb¤è€‘í•Í…Á•!Ñµ°¡Í•ÉÙ¥”¹¹…µ”¥õq»Â~øƒbÇffƒbŸfbßfb è€Œ‘í½É‘•È¹¥‘õq»Â~JÀƒbŸffb£fbèè€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½É‘•È¹½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰õq¹q»bÏf+b«fƒb«fff+bÀƒbŸfb«fbçf+fƒf+b¿f#f+f/bœƒb£bçb¼ƒfbÇbŸb³bçb¤ƒbŸfb—b¿bŸbÇb¤¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rdƒb«fbçf+fbŸb¨ƒbŸfbÃfbŸb„ˆ°…±±‰…­}‘…Ñ„è€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹}…¥}…Ñ¥Ù…Ñ¥½¸ˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€€€€€ô(€€€€€€€¥˜€¡¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤€˜˜Í•ÉÙ¥”¹ÍÑ½­-¹½İ¸€„ôô™…±Í”¤ì(€€€€€€€€€€€½¹ÍĞÍÑ½¬€ô9Õµ‰•È¡Í•ÉÙ¥”¹ÍÑ½¬¤ì(€€€€€€€€€€€¥˜€ …9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÍÑ½¬¤ñğÍÑ½¬€ğÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â<ƒbŸffff+b¤ƒbŸffbßff#b£b¤ƒbfb£bÄƒffƒbŸffb»bËf#fƒbŸffb«f#fbÄƒb·bŸff+f/bœ€ ‘í9Õµ‰•È¹¥Í¥¹¥Ñ”¡ÍÑ½¬¤€˜˜ÍÑ½¬€ø€À€ü5…Ñ ¹™±½½È¡ÍÑ½¬¤€è€Áôƒff#b¼¤¹q¹q»Â~Rƒb·b¿fGb¬ƒfbŸb›fb¤ƒbŸfb»b¿fbŸb¨ƒb¯fƒb·bŸf#fƒfbÇb¤ƒbb»bÇf$¹€°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€ô(€€€€€€€…Ñ¥Ù•AÉ½Ù¥‘•É=É‘•ÉUÍ•ÉÌ¹…‘¡9Õµ‰•È¡ÕÍ•É%¤¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Š>Ï¾âgb³bŸbÇf4ƒb—bÇbÏbŸfƒbßfb£fƒb—ff$ƒbŸffbËf#fGb¼¸¸¹q¹q»f+bÇb³f$ƒbŸfbŸfb«bãbŸbÄƒfff+ff/bœƒb·b«f$ƒf+b«fƒbŸbÏb«fbŸfƒbÇffƒbŸfbßfb ¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÉ•…Ñ•AÉ½Ù¥‘•É=É‘•É]¥Ñ¡…±±‰…¬¡Í•ÉÙ¥”°Í•ÍÍ¥½¸¹±¥¹¬°Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä°Í•ÍÍ¥½¸¹ÁÉ½Ù¥‘•É¥•±‘Ì€üüíô°Í•ÍÍ¥½¸¹½ÍĞ¤ì(€€€€€€€€€€€¥˜€¡¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤¤ì½¹ÍĞÅÕ½Ñ„õ™É••EÕ½Ñ…MÑ…Ñ”¡ÕÍ•È¤ìÅÕ½Ñ„¹ÕÍ•õ9Õµ‰•È¡ÅÕ½Ñ„¹ÕÍ•‘ñğÀ¤­Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñäìô•±Í”ìÕÍ•È¹‰…±…¹”´õÍ•ÍÍ¥½¸¹½ÍĞìÕÍ•È¹ÍÁ•¹‘¥¹œ¬õÍ•ÍÍ¥½¸¹½ÍĞì±½	…±…¹”¡ÕÍ•É%±Í•ÍÍ¥½¸¹½ÍĞ°‰‘•‰¥Ğˆ±ƒb»b×fƒb«fffb¤ƒbŸfbßfb €Œ‘ì¡ÍÑ½É”¹½É‘•ÉÌ¹…Ğ ´Ä¤ü¹¥üüÀ¤¬Åõ€±ÕÍ•É%¤ìô(€€€€€€€€€€€½¹ÍĞ½É‘•ÉM•ÉÙ¥”€ôÉ•ÍÕ±Ğ¹Í•ÉÙ¥•UÍ•€üüÍ•ÉÙ¥”ì(€€€€€€€€€€€½¹ÍĞÁÉ½Ù¥‘•É½ÍĞ€ôÁÉ½Ù¥‘•É½ÍÑ½ÉM•ÉÙ¥”¡½É‘•ÉM•ÉÙ¥”°Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€½¹ÍĞ½É‘•È€ôì¥è€¡ÍÑ½É”¹½É‘•ÉÌ¹…Ğ ´Ä¤ü¹¥€üü€À¤€¬€Ä°ÕÍ•É%°Í•ÉÙ¥•%èÍ•ÉÙ¥”¹¥°Í•ÉÙ¥•9…µ”èÍ•ÉÙ¥”¹¹…µ”°™É••M•ÉÙ¥”è¥ÍÉ••½±±½İ•ÉM•ÉÙ¥”¡Í•ÉÙ¥”¤°Á±…Ñ™½É´èÍ•ÉÙ¥”¹Á±…Ñ™½É´°ÁÉ½Ù¥‘•É%èÉ•ÍÕ±Ğ¹ÁÉ½Ù¥‘•Èü¹¥€üüÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%°ÁÉ½Ù¥‘•ÉM•ÉÙ¥•%è½É‘•ÉM•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉM•ÉÙ¥•%°ÁÉ½Ù¥‘•ÉY…É¥…¹Ñ%è½É‘•ÉM•ÉÙ¥”¹ÁÉ½Ù¥‘•ÉY…É¥…¹Ñ%€üü€ˆˆ°ÁÉ½Ù¥‘•É=É‘•É%èÉ•ÍÕ±Ğ¹É•µ½Ñ•=É‘•É%°™…±±‰…­É½µAÉ½Ù¥‘•É%èÉ•ÍÕ±Ğ¹™…±±‰…­UÍ•€üÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€è¹Õ±°°‘•±¥Ù•Éå½‘”è•áÑÉ…ÑAÉ½Ù¥‘•É•±¥Ù•Éå½‘”¡É•ÍÕ±Ğ¹É•ÍÁ½¹Í”¤°‘•±¥Ù•Éå%Ñ•µÌè•áÑÉ…ÑAÉ½Ù¥‘•É•±¥Ù•Éå%Ñ•µÌ¡É•ÍÕ±Ğ¹É•ÍÁ½¹Í”¤°±¥¹¬èÍ•ÍÍ¥½¸¹±¥¹¬°ÅÕ…¹Ñ¥ÑäèÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä°½ÍĞèÍ•ÍÍ¥½¸¹½ÍĞ°ÁÉ½Ù¥‘•É½ÍĞ°ÍÑ…ÑÕÌè€‰Á•¹‘¥¹œˆ°É•µ…¥¹ÌèÍ•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä°É•…Ñ•‘Ğè¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ôì(€€€€€€€€€€€ÍÑ½É”¹½É‘•ÉÌ¹ÁÕÍ ¡½É‘•È¤ì(€€€€€€€€€€€¥˜€¡¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤€˜˜Í•ÉÙ¥”¹ÍÑ½­-¹½İ¸€„ôô™…±Í”¤ì(€€€€€€€€€€€€€€€Í•ÉÙ¥”¹ÍÑ½¬€ô5…Ñ ¹µ…à À°5…Ñ ¹™±½½È¡9Õµ‰•È¡Í•ÉÙ¥”¹ÍÑ½¬¤€´Í•ÍÍ¥½¸¹ÅÕ…¹Ñ¥Ñä¤¤ì(€€€€€€€€€€€€€€€¥˜€¡Í•ÉÙ¥”¹ÍÑ½¬€ôôô€À¤ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹…Ñ¥Ù”€ô™…±Í”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹µ…à€ô€Àì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹±½İMÑ½­±•ÉÑM•¹Ğ€ôÑÉÕ”ì(€€€€€€€€€€€€€€€€€€€Í•ÉÙ¥”¹½ÕÑ=™MÑ½­±•ÉÑM•¹Ğ€ôÑÉÕ”ì(€€€€€€€€€€€€€€€€€€€½¹ÍĞ…Ñ¥Ù…Ñ¥½¹AÉ½Ù¥‘•È€ôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%€üÍÑ½É”¹ÁÉ½Ù¥‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôôÍ•ÉÙ¥”¹ÁÉ½Ù¥‘•É%¤€èÕ¹‘•™¥¹•ì(€€€€€€€€€€€€€€€€€€€¥˜€¡…Ñ¥Ù…Ñ¥½¹AÉ½Ù¥‘•È¤Ù½¥¹½Ñ¥™å1½İMÑ½¬¡…Ñ¥Ù…Ñ¥½¹AÉ½Ù¥‘•È°Í•ÉÙ¥”°€À°ÑÉÕ”¤ì(€€€€€€€€€€€€€€€ô(€€€€€€€€€€€ô(€€€€€€€€€€€½É‘•ÉM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€Ù½¥¹½Ñ¥™å9•İ=É‘•È¡½É‘•È°Í•ÉÙ¥”¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰9•Ü½É‘•È¹½Ñ¥™¥…Ñ¥½¸™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹½Ñ¥™¥…Ñ¥½¸•ÉÉ½Èˆ¤¤ì(€€€€€€€€€€€Ù½¥¹½Ñ¥™åAÕÉ¡…Í•¡…¹¹•±=É‘•È¡½É‘•È°Í•ÉÙ¥”¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰AÕÉ¡…Í”¡…¹¹•°¹½Ñ¥™¥…Ñ¥½¸™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹½Ñ¥™¥…Ñ¥½¸•ÉÉ½Èˆ¤¤ì(€€€€€€€€€€€…İ…¥Ğ¹½Ñ¥™åAÉ½Ù¥‘•É•±¥Ù•Éå=¹”¡½É‘•È°Í•ÉÙ¥”¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°½É‘•ÉMÑ…ÑÕÍQ•áĞ¡½É‘•È°Í•ÉÙ¥”¤°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šfï¾â<ƒb«b·b¿f+b¬ƒbŸfb·bŸfb¤ˆ°…±±‰…­}‘…Ñ„è½É‘•É}É•™É•Í¡|‘í½É‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~RdƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰¹•İ}½É‘•Èˆõutô¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0ƒfbÓfƒb—bÇbÏbŸfƒbŸfbßfb éq¸‘í•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#f‰õ€°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€ô(€€€€€€€™¥¹…±±äì…Ñ¥Ù•AÉ½Ù¥‘•É=É‘•ÉUÍ•ÉÌ¹‘•±•Ñ”¡9Õµ‰•È¡ÕÍ•É%¤¤ìô(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰½É‘•É}É•™É•Í¡|ˆ¤¤ì(€€€€€€€½¹ÍĞ½É‘•É%€ô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰½É‘•É}É•™É•Í¡|ˆ°€ˆˆ¤¤ì(€€€€€€€½¹ÍĞ½É‘•È€ôÍÑ½É”¹½É‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô½É‘•É%€˜˜€¡¥Í‘µ¥¸¡ÕÍ•É%¤ñğ¥Ñ•´¹ÕÍ•É%€ôôôÕÍ•É%¤¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ô½É‘•È€˜˜ÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô½É‘•È¹Í•ÉÙ¥•%¤ì(€€€€€€€¥˜€ …½É‘•Èñğ€…Í•ÉÙ¥”¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbßfb ƒbëf+bÄƒff#b³f#b¼¸ˆ°Í•ÉÙ¥•Í	…­-•å‰½…É¤ì(€€€€€€€½¹ÍĞ½É‘•É-•å‰½…É€ôì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Šfï¾â<ƒb«b·b¿f+b¬ƒbŸfb·bŸfb¤ˆ°…±±‰…­}‘…Ñ„è½É‘•É}É•™É•Í¡|‘í½É‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~RdƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰¹•İ}½É‘•Èˆõutôì(€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‘í½É‘•ÉMÑ…ÑÕÍQ•áĞ¡½É‘•È°Í•ÉÙ¥”¥õq¹q»Â~R¾âgb³bŸbÇf4ƒb³fb ƒb‹b»bÄƒb·bŸfb¤ƒffƒbŸffbËf#fGb¼ƒff(ƒbŸfb»fff+b¤¸¸¹€°½É‘•É-•å‰½…É¤ì(€€€€€€€Ù½¥€¡…Íå¹Œ€ ¤€ôøì(€€€€€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÁÉ½Ù¥‘•É=É‘•ÉMÑ…ÑÕÌ¡½É‘•È¤ì(€€€€€€€€€€€½É‘•È¹ÍÑ…ÑÕÌ€ôMÑÉ¥¹œ¡É•ÍÕ±Ğü¹ÍÑ…ÑÕÌ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹ÍÑ…ÑÕÌ€üü½É‘•È¹ÍÑ…ÑÕÌ¤ì(€€€€€€€€€€€½É‘•È¹É•µ…¥¹Ì€ô9Õµ‰•È¡É•ÍÕ±Ğü¹É•µ…¥¹Ì€üüÉ•ÍÕ±Ğü¹É•µ…¥¹¥¹œ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹É•µ…¥¹Ì€üü½É‘•È¹É•µ…¥¹Ì€üü½É‘•È¹ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€½É‘•È¹ÍÑ…ÉÑ½Õ¹Ğ€ô9Õµ‰•È¡É•ÍÕ±Ğü¹ÍÑ…ÉÑ}½Õ¹Ğ€üüÉ•ÍÕ±Ğü¹ÍÑ…ÉĞ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹ÍÑ…ÉÑ}½Õ¹Ğ€üü½É‘•È¹ÍÑ…ÉÑ½Õ¹Ğ€üü€À¤ì(€€€€€€€€€€€…İ…¥Ğµ…å‰•I•™Õ¹‘…¥±•‘=É‘•È¡½É‘•È¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€¥˜€¡¥Í½µÁ±•Ñ•‘MÑ…ÑÕÌ¡½É‘•È¹ÍÑ…ÑÕÌ¤¤(€€€€€€€€€€€€€€€…İ…¥Ğ¹½Ñ¥™å½µÁ±•Ñ•‘=É‘•É=¹”¡½É‘•È°Í•ÉÙ¥”¤ì(€€€€€€€€€€€½¹ÍĞ½µÁ±•Ñ•€ô¥Í½µÁ±•Ñ•‘MÑ…ÑÕÌ¡½É‘•È¹ÍÑ…ÑÕÌ¤ì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ñ-•å‰½…É€ô½µÁ±•Ñ•€üì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹ŠrƒbŸfbßfb ƒffb«ffˆ°…±±‰…­}‘…Ñ„è€‰½É‘•É}½µÁ±•Ñ•ˆõt°mìÑ•áĞè€‹Â~RdƒbŸfb»b¿fbŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰¹•İ}½É‘•Èˆõutô€è½É‘•É-•å‰½…Éì(€€€€€€€€€€€…İ…¥Ğ•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°½É‘•ÉMÑ…ÑÕÍQ•áĞ¡½É‘•È°Í•ÉÙ¥”¤°É•ÍÕ±Ñ-•å‰½…É¤ì(€€€€€€€€€€€ô(€€€€€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€€€€€½¹Í½±”¹•ÉÉ½È ‰	…­É½Õ¹½É‘•ÈÉ•™É•Í ™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è•ÉÉ½È¤ì(€€€€€€€€€€€ô(€€€€€€€ô¤ ¤ì(€€€€€€€É•ÑÕÉ¸ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰½É‘•É}½µÁ±•Ñ•ˆ¤(€€€€€€€É•ÑÕÉ¸ì(€€€¥˜€¡‘…Ñ„€ôôô€‰Í•ÑÑ¥¹Ìˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjg¾â?¾âgbŸffbËf+b¼ƒf#bŸfb—bçb¿bŸb¿bŸb©q¹q»bŸb»b«bÄƒbŸfb»b¿fb¤ƒbf ƒbŸffbÏfƒbŸffbßff#b èˆ°Í•ÑÑ¥¹Í-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰©•İ•±Ìˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°©•İ•±Í5•ÍÍ…”¡ÕÍ•É%¤°©•İ•±Í-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰½¹Ù•ÉÑ}©•İ•±Ìˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~J;¾âgfbœƒf+fffƒbŸfb«b·f#f+fƒb·bŸff+f/bŸb0ƒf+b³b ƒbfƒb«fff€Ôƒb³f#bŸfbÄƒbçff$ƒbŸfbff¸ˆ°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰½É‘•ÉÍ}¡…¹¹•°ˆñğ‘…Ñ„€ôôô€‰½™™¥¥…±}¡…¹¹•°ˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~N‹¾âgffƒf+b«fƒb«bçf+f+fƒffbŸb¤ƒbŸfb£f#b¨ƒb£bçb¼¸ˆ°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…½Õ¹Ñ}¡¥ÍÑ½Éäˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°…½Õ¹Ñ!¥ÍÑ½ÉåQ•áĞ¡ÕÍ•É%¤°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rƒb«b·b¿f+b¬ƒbŸfbÏb³fˆ°…±±‰…­}‘…Ñ„è€‰…½Õ¹Ñ}¡¥ÍÑ½Éäˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰ÁÉ½™¥±”ˆ¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÁÉ½™¥±•Q•áĞ¡ÕÍ•É%¤°ÁÉ½™¥±•-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰µå}½É‘•ÉÌˆ¤ì(€€€€€€€½¹ÍĞ½É‘•ÉÌ€ôÍÑ½É”¹½É‘•ÉÌ¹™¥±Ñ•È¡½É‘•È€ôø½É‘•È¹ÕÍ•É%€ôôôÕÍ•É%¤¹Í±¥” ´ÈÀ¤¹É•Ù•ÉÍ” ¤ì(€€€€€€€¥˜€ …½É‘•ÉÌ¹±•¹Ñ ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R¾âgfbœƒb«f#b³b¼ƒbßfb£bŸb¨ƒfbÏb³fb¤ƒff(ƒb·bÏbŸb£fƒb·bŸff+f/bœ¸ˆ°½É‘•ÉÍ-•å‰½…É¤ì(€€€€€€€½¹ÍĞÑ•áĞ€ôƒÂ~N,ƒbßfb£bŸb«fƒbŸfbb»f+bÇb¥q¹q¸‘í½É‘•ÉÌ¹µ…À¡½É‘•È€ôø€Œ‘í½É‘•È¹¥‘ôğ€‘í½É‘•È¹ÍÑ…ÑÕÍôğ€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½É‘•È¹½ÍĞ°•ÑUÍ•È¡ÕÍ•É%¤¤°€Ğ¥ô‘í•ÑUÍ•È¡ÕÍ•É%¤¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ô‘í½É‘•È¹É•™Õ¹‘•‘Ğ€ü€ˆğƒŠ§¾â<ƒfbÏb«bÇb³bäˆ€è€ˆ‰õ€¤¹©½¥¸ ‰q¸ˆ¥õ€ì(€€€€€€€½¹ÍĞ‰ÕÑÑ½¹Ì€ô½É‘•ÉÌ¹™±…Ñ5…À¡½É‘•È€ôøl(€€€€€€€€€€€mìÑ•áĞèƒÂ~R4ƒbŸfb«b·ffƒffƒb·bŸfb¤ƒbŸfbßfb €Œ‘í½É‘•È¹¥‘õ€°…±±‰…­}‘…Ñ„èÕÍ•É}½É‘•É}ÍÑ…ÑÕÍ|‘í½É‘•È¹¥‘õ€õt°(€€€€€€€€€€€€¸¸¸¡l‰Á•¹‘¥¹œˆ°€‰ÁÉ½•ÍÍ¥¹œˆ°€‰¥¹}ÁÉ½É•ÍÌ‰t¹¥¹±Õ‘•Ì¡MÑÉ¥¹œ¡½É‘•È¹ÍÑ…ÑÕÌ¤¹Ñ½1½İ•É…Í” ¤¤€˜˜€…½É‘•È¹É•™Õ¹‘•‘Ğ€ümmìÑ•áĞèƒŠv0ƒb—fbëbŸb„€Œ‘í½É‘•È¹¥‘ôƒf#bŸbÏb«bÇb³bŸbäƒbŸfbÇb×f+b½€°…±±‰…­}‘…Ñ„èÕÍ•É}…¹•±}½É‘•É|‘í½É‘•È¹¥‘õ€õut€èmt¤°(€€€€€€€t¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‘íÑ•áÑõq¹q»Šjƒ¾â<ƒbÏf+b«fƒb³fb ƒbŸfb·bŸfb¤ƒfb£bŸbÓbÇb¤ƒffƒbŸffbËf#fGb¼ƒbçfb¼ƒbŸfbÛbëbÜƒbçff$ƒbËbÄƒbŸfb«b·ff¹q»Šjƒ¾â<ƒbçfb¼ƒbŸfb—fbëbŸb‡b0ƒffƒf+f?bçbŸb¼ƒbŸfbÇb×f+b¼ƒb—fbœƒb£bçb¼ƒfb³bŸb´ƒbŸfb—fbëbŸb„ƒfb¿f$ƒbŸffbËf#fGb¼¹€°ì¥¹±¥¹•}­•å‰½…Éèl¸¸¹‰ÕÑÑ½¹Ì°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒffb—bçb¿bŸb¿bŸb¨ˆ°…±±‰…­}‘…Ñ„è€‰Í•ÑÑ¥¹Ìˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÕÍ•É}½É‘•É}ÍÑ…ÑÕÍ|ˆ¤¤ì(€€€€€€€½¹ÍĞ½É‘•È€ôÍÑ½É”¹½É‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÕÍ•É}½É‘•É}ÍÑ…ÑÕÍ|ˆ°€ˆˆ¤¤€˜˜¥Ñ•´¹ÕÍ•É%€ôôôÕÍ•É%¤ì(€€€€€€€½¹ÍĞÍ•ÉÙ¥”€ô½É‘•È€˜˜ÍÑ½É”¹Í•ÉÙ¥•Ì¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô½É‘•È¹Í•ÉÙ¥•%¤ì(€€€€€€€¥˜€ …½É‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbßfb ƒbëf+bÄƒff#b³f#b¼ƒff(ƒb·bÏbŸb£f¸ˆ°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥ĞÁÉ½Ù¥‘•É=É‘•ÉMÑ…ÑÕÌ¡½É‘•È¤ì(€€€€€€€€€€€½É‘•È¹ÍÑ…ÑÕÌ€ôMÑÉ¥¹œ¡É•ÍÕ±Ğü¹ÍÑ…ÑÕÌ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹ÍÑ…ÑÕÌ€üü½É‘•È¹ÍÑ…ÑÕÌ¤ì(€€€€€€€€€€€½É‘•È¹É•µ…¥¹Ì€ô9Õµ‰•È¡É•ÍÕ±Ğü¹É•µ…¥¹Ì€üüÉ•ÍÕ±Ğü¹É•µ…¥¹¥¹œ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹É•µ…¥¹Ì€üü½É‘•È¹É•µ…¥¹Ì€üü½É‘•È¹ÅÕ…¹Ñ¥Ñä¤ì(€€€€€€€€€€€½É‘•È¹ÍÑ…ÉÑ½Õ¹Ğ€ô9Õµ‰•È¡É•ÍÕ±Ğü¹ÍÑ…ÉÑ}½Õ¹Ğ€üüÉ•ÍÕ±Ğü¹ÍÑ…ÉĞ€üüÉ•ÍÕ±Ğü¹‘…Ñ„ü¹ÍÑ…ÉÑ}½Õ¹Ğ€üü½É‘•È¹ÍÑ…ÉÑ½Õ¹Ğ€üü€À¤ì(€€€€€€€€€€€½É‘•È¹±…ÍÑAÉ½Ù¥‘•É¡•­Ğ€ô¹•Ü…Ñ” ¤¹Ñ½%M=MÑÉ¥¹œ ¤ì(€€€€€€€€€€€½¹ÍĞÉ•™Õ¹‘•€ô…İ…¥Ğµ…å‰•I•™Õ¹‘…¥±•‘=É‘•È¡½É‘•È¤ì(€€€€€€€€€€€Í…Ù” ¤ì(€€€€€€€€€€€¥˜€¡Í•ÉÙ¥”€˜˜¥Í½µÁ±•Ñ•‘MÑ…ÑÕÌ¡½É‘•È¹ÍÑ…ÑÕÌ¤¤…İ…¥Ğ¹½Ñ¥™å½µÁ±•Ñ•‘=É‘•É=¹”¡½É‘•È°Í•ÉÙ¥”¤ì(€€€€€€€€€€€½¹ÍĞÕÍ•È€ô•ÑUÍ•È¡ÕÍ•É%¤ì(€€€€€€€€€€€½¹ÍĞÍÑ…ÑÕÍQ•áĞ€ôƒÂ~R4ƒb·bŸfb¤ƒbŸfbßfb €Œ‘í½É‘•È¹¥‘õq¹q»Â~N0ƒbŸfb»b¿fb¤è€‘íÍ•ÉÙ¥”ü¹¹…µ”€üü€‹bëf+bÄƒfbçbÇf#fb¤‰õq»Â~N˜ƒbŸffff+b¤è€‘í½É‘•È¹ÅÕ…¹Ñ¥Ñåõq»Â~N$ƒbŸffb«b£ff(è€‘í9Õµ‰•È¹¥Í¥¹¥Ñ”¡½É‘•È¹É•µ…¥¹Ì¤€ü½É‘•È¹É•µ…¥¹Ì€è€‹bëf+bÄƒfb«f#fbÄ‰õq»Â~N4ƒbŸfb·bŸfb¤è€‘í½É‘•È¹ÍÑ…ÑÕÍõq»Â~JÀƒbŸfb«fffb¤è€‘í™½Éµ…ÑÕÉÉ•¹ä¡‘¥ÍÁ±…åµ½Õ¹Ğ¡½É‘•È¹½ÍĞ°ÕÍ•È¤°€Ğ¥ô‘íÕÍ•È¹ÕÉÉ•¹äü¹Íåµ‰½°€üü€‹¾Şób°‰ô‘í½É‘•È¹É•™Õ¹‘•‘Ğ€ü€‰q»Š§¾â<ƒb«fƒbŸbÏb«bÇb³bŸbäƒbŸffb£fbèˆ€è€ˆ‰ô‘íÉ•™Õ¹‘•€ü€‰q¹q»Šrƒb«fƒbŸfb«bçf#f+bØƒb«ffbŸb›f+f/bœƒfbfƒbŸfbßfb ƒffƒf+fb«ff¸ˆ€è€ˆ‰õ€ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÍÑ…ÑÕÍQ•áĞ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~Rƒb«b·b¿f+b¬ƒbŸfb·bŸfb¤ƒfbÇb¤ƒbb»bÇf$ˆ°…±±‰…­}‘…Ñ„èÕÍ•É}½É‘•É}ÍÑ…ÑÕÍ|‘í½É‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~Rdƒbßfb£bŸb«f(ˆ°…±±‰…­}‘…Ñ„è€‰µå}½É‘•ÉÌˆõutô¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0ƒb«bçbÃbÄƒbŸfb«b·ffƒffƒb·bŸfb¤ƒbŸfbßfb €Œ‘í½É‘•È¹¥‘ôƒb·bŸff+f/bœ¹q¹q»bŸfbÏb£b è€‘í•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#f‰õ€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RƒbŸffb·bŸf#fb¤ƒfbÇb¤ƒbb»bÇf$ˆ°…±±‰…­}‘…Ñ„èÕÍ•É}½É‘•É}ÍÑ…ÑÕÍ|‘í½É‘•È¹¥‘õ€õt°mìÑ•áĞè€‹Â~Rdƒbßfb£bŸb«f(ˆ°…±±‰…­}‘…Ñ„è€‰µå}½É‘•ÉÌˆõutô¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÕÍ•É}…¹•±}½É‘•É|ˆ¤¤ì(€€€€€€€½¹ÍĞ½É‘•È€ôÍÑ½É”¹½É‘•ÉÌ¹™¥¹¡¥Ñ•´€ôø¥Ñ•´¹¥€ôôô9Õµ‰•È¡‘…Ñ„¹É•Á±…” ‰ÕÍ•É}…¹•±}½É‘•É|ˆ°€ˆˆ¤¤€˜˜¥Ñ•´¹ÕÍ•É%€ôôôÕÍ•É%¤ì(€€€€€€€¥˜€ …½É‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfbßfb ƒbëf+bÄƒff#b³f#b¼¸ˆ°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€€€€€¥˜€ „¡l‰Á•¹‘¥¹œˆ°€‰ÁÉ½•ÍÍ¥¹œˆ°€‰¥¹}ÁÉ½É•ÍÌ‰t¹¥¹±Õ‘•Ì¡MÑÉ¥¹œ¡½É‘•È¹ÍÑ…ÑÕÌ¤¹Ñ½1½İ•É…Í” ¤¤¤ñğ½É‘•È¹É•™Õ¹‘•‘Ğ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfbœƒf+fffƒb—fbëbŸb„ƒfbÃbœƒbŸfbßfb ƒbf ƒb«fƒbŸbÏb«bÇb³bŸbçfƒfbÏb£ff/bœ¸ˆ°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€…İ…¥Ğ…¹•±AÉ½Ù¥‘•É=É‘•È¡½É‘•È¤ì(€€€€€€€€€€€½É‘•È¹ÍÑ…ÑÕÌ€ô€‰…¹•±•‘}‰å}ÕÍ•Èˆì(€€€€€€€€€€€…İ…¥ĞÉ•™Õ¹‘=É‘•É1½…±±ä¡½É‘•È°€‹bŸbÏb«bÇb³bŸbäƒb£bçb¼ƒb—fbëbŸb„ƒbŸfbßfb ƒfb¿f$ƒbŸffbËf#fGb¼ƒb£bßfb ƒbŸffbÏb«b»b¿fˆ°ƒŠ§¾â<ƒb«fƒb—fbëbŸb„ƒbŸfbßfb €Œ‘í½É‘•È¹¥‘ôƒfb¿f$ƒbŸffbËf#fGb¼ƒf#b—bÇb³bŸbäƒb«fffb«fƒb—ff$ƒbÇb×f+b¿f¹q»Â~JÀƒbŸffb£fbèƒbŸffbÏb«bÇb³bäè€‘í™½Éµ…Ñ9Õµ‰•È¡½É‘•È¹½ÍĞ°€Ğ¥õ€¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb—fbëbŸb„ƒbŸfbßfb €Œ‘í½É‘•È¹¥‘ôƒfb¿f$ƒbŸffbËf#fGb¼ƒb£fb³bŸb´¹q»Š§¾â<ƒbf?bçf+b¼ƒbŸffb£fbèƒb—ff$ƒbÇb×f+b¿fƒb¿bŸb»fƒbŸfff#fbä¹€°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€€€€€ô(€€€€€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠv0ƒffƒf+b«fƒb—fbëbŸb„ƒbŸfbßfb ƒfb¿f$ƒbŸffbËf#fGb¿b0ƒfbÃffƒffƒf+b«fƒb—bÇb³bŸbäƒbŸfbÇb×f+b¼¹q¹q»bŸfbÏb£b è€‘í•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‹b»bßbŒƒbëf+bÄƒfbçbÇf#f‰õ€°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€€€€€ô(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…¹•±}½É‘•Èˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šç¾â<ƒbŸfb«b´ƒ
¯bßfb ƒb«bçf#f+bØƒfb³ff+bäƒbßfb£bŸb«f+
ìƒfbçbÇbØƒbŸfbßfb£bŸb¨ƒbŸffbŸb£fb¤ƒffb—fbëbŸb„ƒf#bŸbÏb«bÇb³bŸbäƒbŸfbÇb×f+b¼ƒfb·ff+f/bœ¸ˆ°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰±½½­ÕÁ}½É‘•Èˆ¤ì(€€€€€€€½É‘•É1½½­ÕÁM•ÍÍ¥½¹Ì¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R7¾âgfbÓfƒbŸfbßfb¡q¹q»Â~Nw¾âgbbÇbÏfƒbÇffƒbŸfbßfb €£bÇffƒbŸfb«bÏfbÏf¤ƒbŸfbÃf(ƒb«bÇf+b¼ƒbŸfb£b·b¬ƒbçfféq¹q»fb¯bŸfè€Äˆ°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Ñ•ÉµÌˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Ñ•ÉµÍ5•ÍÍ…”°Í•ÑÑ¥¹Í	…­-•å‰½…É¤ì(€€€¥˜€¡ÕÉÉ•¹å¡½¥•Ím‘…Ñ…t¤ì(€€€€€€€•ÑUÍ•È¡ÕÍ•É%¤¹ÕÉÉ•¹ä€ôÕÉÉ•¹å¡½¥•Ím‘…Ñ…tì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb«bëf+f+bÄƒbŸfbçffb¤ƒb—ff$€‘íÕÉÉ•¹å¡½¥•Ím‘…Ñ…t¹±…‰•±ô¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfffbŸb›fb¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÑÉ…¹Í™•Èˆ¤ì(€€€€€€€ÑÉ…¹Í™•ÉM•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰Ñ…É•Ğˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹ŠS¾â<ƒb«b·f#f+fƒb—ff$ƒfbÏb«b»b¿fq¹q»bbÇbÏfƒff#b¼ƒb·bÏbŸb ƒbŸffbÏb«b»b¿fƒbf %ƒbŸffbÏb«b»b¿fƒbŸfbÇfff+b0ƒfb¯féq¹q¹	=P´ÀÁ	ÄÉq»bf è€ÄÈÌĞÔØÜàäˆ°ÑÉ…¹Í™•É-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰ÑÉ…¹Í™•É}ÕÉÉ•¹å|ˆ¤¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÑÉ…¹Í™•ÉM•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ½‘”€ô‘…Ñ„¹É•Á±…” ‰ÑÉ…¹Í™•É}ÕÉÉ•¹å|ˆ°€ˆˆ¤ì(€€€€€€€½¹ÍĞÕÉÉ•¹ä€ôÑÉ…¹Í™•ÉÕÉÉ•¹å¡½¥•Ím½‘•tì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰ÕÉÉ•¹äˆñğ€…ÕÉÉ•¹ä¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒbŸfb«b·f#f+f¸ƒbŸb£b¿bŒƒbŸfb«b·f#f+fƒffƒb³b¿f+b¼¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹ÕÉÉ•¹ä€ôÕÉÉ•¹äì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰…µ½Õ¹Ğˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfb«b·f#f+fƒbÇfff/bœƒffbÜƒb£bçffb¤€‘íÕÉÉ•¹ä¹±…‰•±÷b0ƒb¿f#fƒfb«bŸb£b¤ƒbŸbÏfƒbŸfbçffb¤¹q»bŸfb·b¼ƒbŸfbb¿ff$è€‘íµ¥¹¥µÕµI•¡…É•1…‰•°¡ÕÉÉ•¹ä¥ô¸ƒfb¯bŸfè€ÄÁ€°ÑÉ…¹Í™•É-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰É•™Õ¹ˆ¤ì(€€€€€€€É•™Õ¹‘M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ì½É‘•Èè€ˆˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~R¾âgbbÇbÏfƒbÇffƒbŸfbßfb ƒbf ƒbÇbŸb£bÜƒbŸfbßfb ƒbŸfbÃf(ƒb«bÇf+b¼ƒbßfb ƒb«bçf#f+bÛf¸ˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰É•™Õ¹‘}½¹™¥É´ˆ¤ì(€€€€€€€½¹ÍĞÉ•™Õ¹€ôÉ•™Õ¹‘M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …É•™Õ¹ü¹½É‘•È¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb£f+bŸfbŸb¨ƒbŸfbßfb ¸ƒbŸbÛbëbÜƒbÇb³f#bäƒb¯fƒbŸb£b¿bŒƒffƒb³b¿f+b¼¸ˆ°‰…­-•å‰½…É¤ì(€€€€€€€É•™Õ¹‘M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€…İ…¥ĞÍ•¹‘9½Ñ¥”¡=]9I}%°ƒÂ~N—¾âgbßfb ƒb«bçf#f+bØƒb³b¿f+b½q¹q»bŸffbÏb«b»b¿fè€‘í…½Õ¹Ñ½‘”¡ÕÍ•É%¥õq»bÇffƒbŸffbÏb«b»b¿fè€‘íÕÍ•É%‘õq»bŸfbßfb è€‘íÉ•™Õ¹¹½É‘•Éõ€¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šr¾âgb«fƒb—bÇbÏbŸfƒbßfb ƒbŸfb«bçf#f+bØƒb—ff$ƒbŸfb—b¿bŸbÇb¤ƒf#bÏf+b«fƒfbÇbŸb³bçb«fƒfbÇf+b£f/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰™É••}‰…±…¹”ˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•™•ÉÉ…±5•ÍÍ…”¡ÕÍ•É%¤°É•™•ÉÉ…±-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰Ñ½Á}ÕÀˆ¤ì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸ÅÕ•Éä¹µ•ÍÍ…”¹Á¡½Ñ¼ü¹±•¹Ñ (€€€€€€€€€€€€ü•‘¥Ñ5•ÍÍ…•…ÁÑ¥½¸¡¡…Ñ%°µ•ÍÍ…•%°É•¡…É•5•ÍÍ…”¡ÕÍ•É%¤°É•¡…É•-•å‰½…É ¤¤(€€€€€€€€€€€€è•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•¡…É•5•ÍÍ…”¡ÕÍ•É%¤°É•¡…É•-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…É‘}Ñ½Á}ÕÀˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~:¾âgbÓb·fƒfbÇb©q¹q»bŸb»b«bÄƒbßbÇf+fb¤ƒbÓb·fƒbŸffbÇb¨ƒffƒbŸfbËbÄƒb£bŸfbbÏff¸ˆ°…É‘I•¡…É•-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰…É‘|ˆ¤€˜˜‘…Ñ„€„ôô€‰…É‘}Ñ½Á}ÕÀˆ€˜˜‘…Ñ„€„ôô€‰…É‘}¡•±Àˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~:¾âgb«fƒbŸb»b«f+bŸbÄ€‘í‘…Ñ„¹É•Á±…” ‰…É‘|ˆ°€ˆˆ¥õqq¹qq»bbÇbÏfƒff+fb¤ƒbŸffbÇb¨ƒbŸffbßff#b£b¤ƒb—ff$ƒbŸfb¿bçf ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•ôƒfb—ffbŸfƒbŸfbÓb·f¹€°…É‘	…­-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…É‘}¡•±Àˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~J³¾âgfffbÏbŸbçb¿b¤ƒff(ƒbÓb·fƒbŸffbÇf#b¨ƒb«f#bŸb×fƒfbäƒbŸfb¿bçféq¹q¹ ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€°…É‘	…­-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰ÍÕÁÁ½ÉĞˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠjƒ¾â?¾âgbßfb ƒbŸffbÏbŸbçb¿b¥q¹q»b—bÃbœƒf#bŸb³fb¨ƒfbÓffb¤ƒbf ƒfb¿f+fƒbŸbÏb«fbÏbŸbÇb0ƒbŸbÛbëbÜƒbŸfbËbÄƒbb¿fbŸfƒffb«f#bŸb×fƒfbäƒbŸfb¿bçfƒfb£bŸbÓbÇb¤éq¹q¹ ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€°ÍÕÁÁ½ÉÑ-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰É•¡…É•}¡•±Àˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~Ã¾âgfffbÏbŸbçb¿b¤ƒbf ƒbŸfbŸbÏb«fbÏbŸbÄƒbçfƒbŸfbÓb·fƒb«f#bŸb×fƒfbäƒbŸfb¿bçféq¹q¹ ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€°É•¡…É•	…­-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}Í½ÕÑ¡}ÑÉ…¹Í™•Èˆ¤ì(€€€€€€€¥˜€ …Í½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbßbÇf+fb¤ƒb¿fbäƒbŸfb³ff#b ƒbëf+bÄƒfff+bb¤ƒff(ƒb—bçb¿bŸb¿bŸb¨ƒbŸfb£f#b¨¸ˆ°É•¡…É•-•å‰½…É ¤¤ì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…µ½Õ¹Ğˆ°µ•Ñ¡½è€‰Í½ÕÑ¡}ÑÉ…¹Í™•Èˆ°ÕÉÉ•¹äè¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰MHˆô¤ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfbÓb·fƒb£bŸfbÇf+bŸfƒbŸfbÏbçf#b¿f(ƒffbÜƒÂ~ãÂ~˜¸ƒbŸfb·b¼ƒbŸfbb¿ff$€‘íµ¥¹¥µÕµI•¡…É•1…‰•°¡ì½‘”è€‰MHˆô¥÷b0ƒfb¯fè€Ôƒbf €ÄÀ¸ÔÀ¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€½¹ÍĞÍ½ÕÑ¡á¡…¹•M•±•Ñ¥½¸€ô‘…Ñ„¹µ…Ñ  ½yÍ½ÕÑ¡}•á¡…¹•|¡q¬¤¼¤ì(€€€¥˜€¡Í½ÕÑ¡á¡…¹•M•±•Ñ¥½¸¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€½¹ÍĞ¥¹‘•à€ô9Õµ‰•È¡Í½ÕÑ¡á¡…¹•M•±•Ñ¥½¹lÅt¤ì(€€€€€€€½¹ÍĞ…½Õ¹Ğ€ôÍ½ÕÑ¡A…åµ•¹Ñ5•Ñ¡½ü¹…½Õ¹ÑÌü¹m¥¹‘•átì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹µ•Ñ¡½€„ôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•ÈˆñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰Í½ÕÑ¡}•á¡…¹”ˆñğ€……½Õ¹Ğ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒb¿fbäƒbŸfb³ff#b ƒbf ƒffƒf+bçb¼ƒbŸfb×bÇbŸfƒfb«bŸb·f/bœ¸ƒbŸb£b¿bŒƒffƒb³b¿f+b¼ƒffƒbßbÇfƒbŸfbÓb·f¸ˆ°É•¡…É•	…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹Í½ÕÑ¡½Õ¹Ñ%¹‘•à€ô¥¹‘•àì(€€€€€€€Í•ÍÍ¥½¸¹ÕÉÉ•¹ä€ô¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰MHˆô¤ì(€€€€€€€¥˜€¡9Õµ‰•È¹¥Í¥¹¥Ñ”¡9Õµ‰•È¡Í•ÍÍ¥½¸¹…µ½Õ¹Ğ¤¤€˜˜9Õµ‰•È¡Í•ÍÍ¥½¸¹…µ½Õ¹Ğ¤€ø€À¤ì(€€€€€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰Á…åµ•¹Ñ}½¹™¥É´ˆì(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Í½ÕÑ¡QÉ…¹Í™•ÉA…åµ•¹Ñ5•ÍÍ…”¡Í•ÍÍ¥½¸¹…µ½Õ¹Ğ°¥¹‘•à¤°Í½ÕÑ¡QÉ…¹Í™•ÉA…åµ•¹Ñ-•å‰½…É ¤¤ì(€€€€€€€ô(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰…µ½Õ¹Ğˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Í½ÕÑ¡QÉ…¹Í™•ÉA…åµ•¹Ñ5•ÍÍ…”¡¹Õ±°°¥¹‘•à¤°Í½ÕÑ¡QÉ…¹Í™•É½Õ¹ÑAÉ½µÁÑ-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•É}¡½½Í•}•á¡…¹”ˆ¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹µ•Ñ¡½€„ôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•ÈˆñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰Á…åµ•¹Ñ}½¹™¥É´ˆ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒfbœƒb«f#b³b¼ƒbçfff+b¤ƒb¿fbäƒb³ff#b ƒb³bŸfbËb¤ƒfb«bëf+f+bÄƒbŸfb×bÇbŸf¸ˆ°É•¡…É•	…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰Í½ÕÑ¡}•á¡…¹”ˆì(€€€€€€€‘•±•Ñ”Í•ÍÍ¥½¸¹Í½ÕÑ¡½Õ¹Ñ%¹‘•àì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~JÌƒb¿fbäƒbŸfb³ff#b ƒÂ~ûÂ~©q¹q»bŸb»b«bÄƒbŸfb£ffƒbf ƒbÓbÇfb¤ƒbŸfb×bÇbŸfb¤ƒbŸfb«f(ƒbÏb«b·f#fGfƒb—ff+fbœ¸ƒbŸfb¿fbäƒb£bŸfbÇf+bŸfƒbŸfbÏbçf#b¿f(ƒffbÜƒÂ~ãÂ~˜ˆ°Í½ÕÑ¡A…åµ•¹Ñ½Õ¹ÑÍ-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}å•µ•¸ˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~ûÂ~¨ƒbßbÇf+fb¤ƒbŸfb¿fbäƒffƒbŸff+ffq¹q»bŸb»b«bÄƒb³fb¤ƒbŸfb«b·f#f+fèˆ°å•µ•¹A…åµ•¹Ñ-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}å•µ•¹}¹½ÉÑ ˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~ûÂ~¨ƒbßbÇf+fb¤ƒbŸfb¿fbäƒbÓfbŸfq¹q»bŸb»b«bÄƒbŸfb£ffƒbf ƒbŸffb·fbãb¤ƒbŸfffbŸbÏb£b¤èˆ°å•µ•¹9½ÉÑ¡A…åµ•¹Ñ-•å‰½…É ¤¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}å•µ•¹}Í½ÕÑ ˆ¤ì(€€€€€€€½¹ÍĞÍ½ÕÑ¡I½İÌ€ômmìÑ•áĞè€‹Â~JÌƒbßbÇf+fb¤ƒb¿fbäƒbŸfb³ff#b ˆ°…±±‰…­}‘…Ñ„è€‰Á…å}Í½ÕÑ¡}ÑÉ…¹Í™•Èˆõt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfbßbÇfƒbŸfb¿fbäƒffƒbŸff+ffˆ°…±±‰…­}‘…Ñ„è€‰Á…å}å•µ•¸ˆõutì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~ûÂ~¨ƒbßbÇf+fb¤ƒbŸfb¿fbäƒb³ff#b¡q¹q»bŸb»b«bÄƒbßbÇf+fb¤ƒbŸfb¿fbäƒbŸfffbŸbÏb£b¤èˆ°ì¥¹±¥¹•}­•å‰½…ÉèÍ½ÕÑ¡I½İÌô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}¥É…Äˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~»Â~ØƒbßbÇf+fb¤ƒbŸfb¿fbäƒffƒbŸfbçbÇbŸf	q¹q»bŸb»b«bÄƒbßbÇf+fb¤ƒbŸfb¿fbäƒbŸfffbŸbÏb£b¤èˆ°¥É…ÅA…åµ•¹Ñ=ÁÑ¥½¹Í-•å‰½…É ¤¤ì(€€€½¹ÍĞ½Õ¹ÑÉåA…åµ•¹Ñ5…Ñ €ô‘…Ñ„¹µ…Ñ  ½yÁ…å|¡©½É‘…¹ñ…±•É¥…ñ±•‰…¹½¸¤¼¤ì(€€€¥˜€¡½Õ¹ÑÉåA…åµ•¹Ñ5…Ñ ¤ì(€€€€€€€½¹ÍĞµ•Ñ¡½€ô½Õ¹ÑÉåA…åµ•¹Ñ5…Ñ¡lÅtì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°½Õ¹ÑÉåA…åµ•¹Ñ%¹™¼¡µ•Ñ¡½¤°½Õ¹ÑÉåA…åµ•¹Ñ%¹ÑÉ½-•å‰½…É¡µ•Ñ¡½¤¤ì(€€€ô(€€€½¹ÍĞ½Õ¹ÑÉå5•Ñ¡½‘M•±•Ñ¥½¸€ô‘…Ñ„¹µ…Ñ  ½yÁ…å|¡©½É‘…¹}½É…¹•ñ…±•É¥…}‰…É¥‘¥ñ±•‰…¹½¹}İ¡¥Í ¤¼¤ì(€€€¥˜€¡½Õ¹ÑÉå5•Ñ¡½‘M•±•Ñ¥½¸¤ì(€€€€€€€½¹ÍĞµ•Ñ¡½€ô½Õ¹ÑÉå5•Ñ¡½‘M•±•Ñ¥½¹lÅt¹ÍÁ±¥Ğ ‰|ˆ¥lÁtì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÄƒbŸb»b«bÄƒbŸfbçffb¤ƒbŸfb«f(ƒb«bÇf+b¼ƒbŸfb¿fbäƒb£fbœƒbçb£bÄ€‘íµ•Ñ¡½€ôôô€‰©½É‘…¸ˆ€ü€‰=É…¹”5½¹•äˆ€èµ•Ñ¡½€ôôô€‰…±•É¥„ˆ€ü€‰	…É¥‘¥5½ˆˆ€è€‰]¡¥Í 5½¹•ä‰ôé€°½Õ¹ÑÉåA…åµ•¹ÑÕÉÉ•¹å-•å‰½…É¡µ•Ñ¡½¤¤ì(€€€ô(€€€½¹ÍĞ½Õ¹ÑÉåÕÉÉ•¹åM•±•Ñ¥½¸€ô‘…Ñ„¹µ…Ñ  ½y½Õ¹ÑÉå}ÕÉÉ•¹å|¡©½É‘…¹ñ…±•É¥…ñ±•‰…¹½¸¥|¡UMñ)=ñi¤¼¤ì(€€€¥˜€¡½Õ¹ÑÉåÕÉÉ•¹åM•±•Ñ¥½¸¤ì(€€€€€€€½¹ÍĞl°µ•Ñ¡½°½‘•t€ô½Õ¹ÑÉåÕÉÉ•¹åM•±•Ñ¥½¸ì(€€€€€€€½¹ÍĞÕÉÉ•¹ä€ô½‘”€ôôô€‰)=ˆ€üì½‘”°±…‰•°è€‹bŸfb¿f+fbŸbÄƒbŸfbbÇb¿ff(ƒÂ~¿Â~Ğˆ°Íåµ‰½°è€‹b¼»bŒˆô(€€€€€€€€€€€€è½‘”€ôôô€‰iˆ€üì½‘”°±…‰•°è€‹bŸfb¿f+fbŸbÄƒbŸfb³bËbŸb›bÇf(ƒÂ~§Â~üˆ°Íåµ‰½°è€‹b¿b°ˆô(€€€€€€€€€€€€€€€€è¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰UMˆô¤ì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…µ½Õ¹Ğˆ°µ•Ñ¡½°ÕÉÉ•¹äô¤ì(€€€€€€€½¹ÍĞÁÉ½µÁÑÕÉÉ•¹ä€ô½‘”€ôôô€‰UMˆ€ü€‹bŸfb¿f#fbŸbÄƒbŸfbfbÇf+ff(€¡UM¤ˆ€è½‘”€ôôô€‰)=ˆ€ü€‹bŸfb¿f+fbŸbÄƒbŸfbbÇb¿ff(ˆ€è€‹bŸfb¿f+fbŸbÄƒbŸfb³bËbŸb›bÇf(ˆì(€€€€€€€½¹ÍĞµ¥¹¥µÕ´€ô½‘”€ôôô€‰)=ˆ€ü€ˆÀ¸àÀƒb¼»bŒˆ€è½‘”€ôôô€‰iˆ€ü€ˆÈØÔƒb¿b°ˆ€è€ˆÄUMˆì(€€€€€€€½¹ÍĞ¥¹Ñ••É9½Ñ”€ô½‘”€ôôô€‰iˆ€ü€ˆƒbbÇbÏfƒbŸffb£fbèƒbÇfff/bœƒb×b·f+b·f/bœƒb¿f#fƒfbÏf#bÄ¸ˆ€è€ˆˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfbÓb·fƒb£bçffb¤€‘íÁÉ½µÁÑÕÉÉ•¹åô¹q¹q»bŸfb·b¼ƒbŸfbb¿ff$è€‘íµ¥¹¥µÕµô¸‘í¥¹Ñ••É9½Ñ•õ€°Á…åµ•¹Ñµ½Õ¹Ñ-•å‰½…É¡µ•Ñ¡½¤¤ì(€€€ô(€€€½¹ÍĞ¥É…ÅA…åµ•¹ÑM•±•Ñ¥½¸€ô‘…Ñ„¹µ…Ñ  ½yÁ…å|¡¥É…Å}é…¥¹}…Í¡ñ¥É…Å}µ…ÍÑ•É…É¤¼¤ì(€€€¥˜€¡¥É…ÅA…åµ•¹ÑM•±•Ñ¥½¸¤ì(€€€€€€€½¹ÍĞµ•Ñ¡½€ô¥É…ÅA…åµ•¹ÑM•±•Ñ¥½¹lÅtì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰ÕÉÉ•¹äˆ°µ•Ñ¡½ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~»Â~Û¾âgbŸfb¿fbäƒffƒbŸfbçbÇbŸfƒbçb£bÄ€‘íµ•Ñ¡½€ôôô€‰¥É…Å}é…¥¹}…Í ˆ€ü€‹bËf+fƒfbŸbĞˆ€è€‹fbŸbÏb«bÄƒfbŸbÇb¼‰õq¹q»Â~N(ƒbÏbçbÄƒbŸfb×bÇfƒbŸffbçb«fb¼è€ÄUM€ô€Ä°äÀÀƒb¿f+fbŸbÄƒbçbÇbŸff(¹q»bŸb»b«bÄƒbŸfbçffb¤ƒbŸfb«f(ƒbÏb«b¿fbäƒb£fbœé€°¥É…ÅA…åµ•¹ÑÕÉÉ•¹å-•å‰½…É¡µ•Ñ¡½¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}­ÕÉ…¥µ¤ˆ¤ì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰ÕÉÉ•¹äˆ°µ•Ñ¡½è€‰­ÕÉ…¥µ¤ˆô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~>›¾âgbŸb»b«bÄƒbŸfbçffb¤ƒbŸfb«f(ƒb«bÇf+b¼ƒbŸfbÓb·fƒb£fbœƒbf#ff/bœèˆ°­ÕÉ…¥µ¥ÕÉÉ•¹å-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}‰¥¹…¹”ˆñğ‘…Ñ„€ôôô€‰Á…å}‰¥¹…¹•}Á…äˆ¤ì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…µ½Õ¹Ğˆ°µ•Ñ¡½è€‰‰¥¹…¹”ˆ°ÕÉÉ•¹äè¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰UMˆô¤ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfbÓb·fƒb£bŸfb¿f#fbŸbÄƒbŸfbfbÇf+ff(€¡UM¤¸ƒbŸfb·b¼ƒbŸfbb¿ff$€‘íµ¥¹¥µÕµI•¡…É•1…‰•°¡ì½‘”è€‰UMˆô¥ô¸ƒb£bçb¼ƒbŸfb«b·f#f+fƒb—ff$ƒbb·b¼ƒbŸfbçfbŸf#f+fƒbŸffbçbÇf#bÛb¤ƒbbÇbÏfƒbÇffƒbŸfbçfff+b¤ƒffb«b·ffƒbŸfb«ffbŸb›f(¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}‰…Í¡}ÍåÉ¥„ˆ¤ì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…µ½Õ¹Ğˆ°µ•Ñ¡½è€‰‰…Í¡}ÍåÉ¥„ˆ°ÕÉÉ•¹äè¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰UMˆô¤ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfbÓb·fƒb£bŸfb¿f#fbŸbÄƒbŸfbfbÇf+ff(€¡UM¤¸ƒbŸfb·b¼ƒbŸfbb¿ff$€‘íµ¥¹¥µÕµI•¡…É•1…‰•°¡ì½‘”è€‰UMˆô¥÷b0ƒfb¯fè€Äƒbf €ÄÀ¸ÔÀ¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€½¹ÍĞÉåÁÑ½A…åµ•¹ÑM•±•Ñ¥½¸€ô‘…Ñ„¹µ…Ñ  ½yÁ…å|¡‰•ÀÈÁñÑÉŒÈÀ¤¼¤ì(€€€¥˜€¡ÉåÁÑ½A…åµ•¹ÑM•±•Ñ¥½¸¤ì(€€€€€€€½¹ÍĞµ•Ñ¡½€ôÉåÁÑ½A…åµ•¹ÑM•±•Ñ¥½¹lÅtì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…µ½Õ¹Ğˆ°µ•Ñ¡½°ÕÉÉ•¹äè¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”è€‰UMˆô¤ô¤ì(€€€€€€€½¹ÍĞÁÉ½µÁĞ€ôƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfb—f+b¿bŸbäƒb£bçffb¤UMPƒbçb£bÄ€‘íµ•Ñ¡½€ôôô€‰‰•ÀÈÀˆ€ü€‹bÓb£fb¤	@ÈÀˆ€è€‹bÓb£fb¤QIÈÀ‰ô¹q¹q»bŸfb·b¼ƒbŸfbb¿ff$€‘íµ¥¹¥µÕµI•¡…É•1…‰•°¡ì½‘”è€‰UMˆô¥÷b0ƒf#fbœƒf+b«b³bŸf#bÈƒffbËfb«f+fƒbçbÓbÇf+b«f+fb0ƒfb¯fè€Äƒbf €Ô¸àÜ¹€ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÁÉ½µÁĞ°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€½¹ÍĞ½É‘•É•‘A…åµ•¹Ñ5•Ñ¡½‘Ì€ôl‰½¹•…Í ˆ°€‰©…İ…±¤ˆ°€‰©••ˆˆ°€‰…Í ˆ°€‰¹½ÉÑ¡}ÑÉ…¹Í™•È‰tì(€€€¥˜€¡½É‘•É•‘A…åµ•¹Ñ5•Ñ¡½‘Ì¹Í½µ”¡µ•Ñ¡½€ôø‘…Ñ„€ôôôÁ…å|‘íµ•Ñ¡½‘õ€¤¤ì(€€€€€€€½¹ÍĞµ•Ñ¡½€ô‘…Ñ„¹É•Á±…” ‰Á…å|ˆ°€ˆˆ¤ì(€€€€€€€½¹ÍĞÑ¥Ñ±”€ôµ•Ñ¡½€ôôô€‰‰¥¹…¹”ˆ€ü€ˆƒbçb£bÄ	¥¹…¹”ˆ€è€ˆˆì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰ÕÉÉ•¹äˆ°µ•Ñ¡½ô¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÇ¾âgbŸb»b«bÄƒbŸfbçffb¤ƒbŸfb«f(ƒb«bÇf+b¼ƒbŸfbÓb·fƒb£fbœƒbf#ff/bœ‘íÑ¥Ñ±•ôé€°Á…åµ•¹ÑÕÉÉ•¹å-•å‰½…É¡µ•Ñ¡½¤¤ì(€€€ô(€€€½¹ÍĞÉ•Õ±…ÉÕÉÉ•¹åM•±•Ñ¥½¸€ô‘…Ñ„¹µ…Ñ  ½x¡­ÕÉ…¥µ¥ñ‰¥¹…¹•ñ½¹•…Í¡ñ©…İ…±¥ñ©••‰ñ…Í¡ñ¹½ÉÑ¡}ÑÉ…¹Í™•È¥}ÕÉÉ•¹å|¡UMñMIñeI}9=IQ!ñeI}M=UQ ¤¼¤ì(€€€½¹ÍĞ¥É…ÅÕÉÉ•¹åM•±•Ñ¥½¸€ô‘…Ñ„¹µ…Ñ  ½x¡¥É…Å}é…¥¹}…Í¡ñ¥É…Å}µ…ÍÑ•É…É¥}ÕÉÉ•¹å|¡UMñ%E¤¼¤ì(€€€½¹ÍĞÕÉÉ•¹åM•±•Ñ¥½¸€ôÉ•Õ±…ÉÕÉÉ•¹åM•±•Ñ¥½¸€üü¥É…ÅÕÉÉ•¹åM•±•Ñ¥½¸ì(€€€¥˜€¡ÕÉÉ•¹åM•±•Ñ¥½¸¤ì(€€€€€€€½¹ÍĞl°µ•Ñ¡½°½‘•t€ôÕÉÉ•¹åM•±•Ñ¥½¸ì(€€€€€€€½¹ÍĞÕÉÉ•¹ä€ôµ•Ñ¡½¹ÍÑ…ÉÑÍ]¥Ñ  ‰¥É…Å|ˆ¤€ü¥É…ÅA…åµ•¹ÑÕÉÉ•¹ä¡½‘”¤€è¹½Éµ…±¥é•ÕÉÉ•¹ä¡ì½‘”ô¤ì(€€€€€€€É•¡…É•M•ÍÍ¥½¹Ì¹Í•Ğ¡ÕÍ•É%°ìÍÑ•Àè€‰…µ½Õ¹Ğˆ°µ•Ñ¡½°ÕÉÉ•¹äô¤ì(€€€€€€€…İ…¥Ğ±•…É%¹±¥¹•-•å‰½…É¡¡…Ñ%°µ•ÍÍ…•%¤ì(€€€€€€€½¹ÍĞµ¥¹¥µÕ´€ôµ•Ñ¡½¹ÍÑ…ÉÑÍ]¥Ñ  ‰¥É…Å|ˆ¤€ü¥É…ÅA…åµ•¹Ñ5¥¹¥µÕµµ½Õ¹Ğ¡½‘”¤€èµ¥¹¥µÕµI•¡…É•µ½Õ¹Ğ¡ÕÉÉ•¹ä¤ì(€€€€€€€½¹ÍĞµ¥¹¥µÕµ1…‰•°€ô½‘”€ôôô€‰%Eˆ€ü€‘í™½Éµ…Ñ9Õµ‰•È¡µ¥¹¥µÕ´°€À¥ôƒb¼»bå€€èµ•Ñ¡½¹ÍÑ…ÉÑÍ]¥Ñ  ‰¥É…Å|ˆ¤€ü€‘í™½Éµ…Ñ9Õµ‰•È¡µ¥¹¥µÕ´°€À¥ôUM€€èµ¥¹¥µÕµI•¡…É•1…‰•°¡ÕÉÉ•¹ä¤ì(€€€€€€€½¹ÍĞ¥¹Ñ••É9½Ñ”€ô½‘”€ôôô€‰%Eˆ€ü€‰q»bbÇbÏfƒbŸfb¿f+fbŸbÄƒfbÇffƒb×b·f+b´ƒb¿f#fƒfbÏf#bÄ¸ˆ€è€ˆˆì(€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°ƒÂ~JÀƒbbÇbÏfƒbŸffb£fbèƒbŸfbÃf(ƒb«bÇf+b¼ƒbÓb·ffƒff(ƒbŸfb£f#b¨ƒb£bçffb¤€‘íÕÉÉ•¹ä¹±…‰•±ô¹q¹q»bŸfb·b¼ƒbŸfbb¿ff$è€‘íµ¥¹¥µÕµ1…‰•±ô¸‘í¥¹Ñ••É9½Ñ•õ€°Á…åµ•¹Ñµ½Õ¹Ñ-•å‰½…É¡µ•Ñ¡½¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰­ÕÉ…¥µ¥}•¹Ñ•É}…µ½Õ¹Ğˆ¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ü¹ÕÉÉ•¹ä¤É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb»b«bÄƒbŸfbçffb¤ƒbf#ff/bœ¸ˆ°­ÕÉ…¥µ¥ÕÉÉ•¹å-•å‰½…É ¤¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÀƒbbÇbÏfƒfb£fbèƒbŸfb«b·f#f+fƒb£bçffb¤€‘íÍ•ÍÍ¥½¸¹ÕÉÉ•¹ä¹±…‰•±ô¸ƒbŸfb·b¼ƒbŸfbb¿ff$€‘íµ¥¹¥µÕµI•¡…É•1…‰•°¡Í•ÍÍ¥½¸¹ÕÉÉ•¹ä¥÷b0ƒfb¯fè€‘íµ¥¹¥µÕµI•¡…É•1…‰•°¡Í•ÍÍ¥½¸¹ÕÉÉ•¹ä¥ôƒbf ƒbfb¯bÄ¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€½¹ÍĞÁ…¥‘ÉåÁÑ¼€ô‘…Ñ„¹µ…Ñ  ½yÁ…åµ•¹Ñ}Ñá¥‘|¡‰¥¹…¹•ñ‰¥¹…¹•}Á…åñ‰•ÀÈÁñÑÉŒÈÀ¤¼¤ì(€€€¥˜€¡Á…¥‘ÉåÁÑ¼¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰Á…åµ•¹Ñ}½¹™¥É´ˆñğÍ•ÍÍ¥½¸¹µ•Ñ¡½€„ôôÁ…¥‘ÉåÁÑ½lÅt¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸfb«fb¨ƒb³fbÏb¤ƒbŸfb—f+b¿bŸbä¸ƒbŸb£b¿bŒƒffƒb³b¿f+b¼ƒffƒfbÏfƒbÓb·fƒbŸfbÇb×f+b¼¸ˆ°É•¡…É•	…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÑÉ…¹Í…Ñ¥½¹}±¥¹¬ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÑÉ…¹Í…Ñ¥½¹AÉ½µÁĞ¡Í•ÍÍ¥½¸¹µ•Ñ¡½¤°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•É}Á…¥ˆ¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹µ•Ñ¡½€„ôô€‰Í½ÕÑ¡}ÑÉ…¹Í™•ÈˆñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰Á…åµ•¹Ñ}½¹™¥É´ˆ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb£b¿bŒƒbßfb ƒbÓb·fƒb³b¿f+b¼ƒf#bŸb»b«bÄƒbßbÇf+fb¤ƒb¿fbäƒbŸfb³ff#b ¸ˆ°É•¡…É•	…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰É••¥ÁĞˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~Zó¾â<ƒbbÇbÏfƒb×f#bÇb¤ƒbf ƒfffƒb—bÓbçbŸbÄƒbŸfb«b·f#f+fƒb£bŸfbÇf+bŸfƒbŸfbÏbçf#b¿f+b0ƒfbäƒf#bÛf#b´ƒbŸffb£fbèƒf#bŸbÏfƒbŸffbÏb«ff+b¼¸ˆ°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰¥É…Å}Á…¥ˆ¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğ€…l‰¥É…Å}é…¥¹}…Í ˆ°€‰¥É…Å}µ…ÍÑ•É…É‰t¹¥¹±Õ‘•Ì¡Í•ÍÍ¥½¸¹µ•Ñ¡½¤ñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰Á…åµ•¹Ñ}½¹™¥É´ˆ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb£b¿bŒƒbßfb ƒbÓb·fƒb³b¿f+b¿f/bœƒf#bŸb»b«bÄƒbŸfb¿fbäƒffƒbŸfbçbÇbŸfƒf#bb¿b»fƒbŸffb£fbèƒbf#ff/bœ¸ˆ°É•¡…É•	…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰É••¥ÁĞˆì(€€€€€€€½¹ÍĞµ•Ñ¡½‘9…µ”€ôÍ•ÍÍ¥½¸¹µ•Ñ¡½€ôôô€‰¥É…Å}é…¥¹}…Í ˆ€ü€‹bËf+fƒfbŸbĞˆ€è€‹fbŸbÏb«bÄƒfbŸbÇb¼ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~Zó¾â<ƒbbÇbÏfƒb×f#bÇb¤ƒbf ƒfffƒb—bÓbçbŸbÄƒbŸfb«b·f#f+fƒbçb£bÄ€‘íµ•Ñ¡½‘9…µ•ô¹q¹q»Â~JÀƒf+b³b ƒbfƒf+bãfbÄƒff(ƒbŸfbÏfb¼ƒbŸffb£fbèƒbŸffb·f#fGfƒb£f#bÛf#b´¸ƒbÏf+bßbŸb£fƒbŸfbb¿ffƒbŸffb£fbèƒfb£fƒb—bÛbŸfb¤ƒbŸfbÇb×f+b¼¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‰¥¹…¹•}Á…¥ˆ¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹µ•Ñ¡½€„ôô€‰‰¥¹…¹”ˆñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰Á…åµ•¹Ñ}½¹™¥É´ˆ¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb£b¿bŒƒbßfb ƒbÓb·f	¥¹…¹”ƒb³b¿f+b¿f/bœƒf#bb¿b»fƒbŸffb£fbèƒb£bŸfb¿f#fbŸbÄƒbf#ff/bœ¸ˆ°É•¡…É•	…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰ÑÉ…¹Í…Ñ¥½¹}±¥¹¬ˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ÑÉ…¹Í…Ñ¥½¹AÉ½µÁĞ ‰‰¥¹…¹”ˆ¤°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‰…Í¡}ÍåÉ¥…}Á…¥ˆ¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹µ•Ñ¡½€„ôô€‰‰…Í¡}ÍåÉ¥„ˆñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰Á…åµ•¹Ñ}½¹™¥É´ˆ¤(€€€€€€€€€€€É•ÑÕÉ¸ÅÕ•Éä¹µ•ÍÍ…”¹Á¡½Ñ¼ü¹±•¹Ñ (€€€€€€€€€€€€€€€€ü•‘¥Ñ5•ÍÍ…•…ÁÑ¥½¸¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb£b¿bŒƒbßfb ƒbÓb·fƒb£f(ƒfbŸbĞƒb³b¿f+b¿f/bœƒf#bb¿b»fƒbŸffb£fbèƒb£bŸfb¿f#fbŸbÄƒbf#ff/bœ¸ˆ°É•¡…É•	…­-•å‰½…É¤(€€€€€€€€€€€€€€€€è•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb£b¿bŒƒbßfb ƒbÓb·fƒb£f(ƒfbŸbĞƒb³b¿f+b¿f/bœƒf#bb¿b»fƒbŸffb£fbèƒb£bŸfb¿f#fbŸbÄƒbf#ff/bœ¸ˆ°É•¡…É•	…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰É••¥ÁĞˆì(€€€€€€€É•ÑÕÉ¸ÅÕ•Éä¹µ•ÍÍ…”¹Á¡½Ñ¼ü¹±•¹Ñ (€€€€€€€€€€€€ü•‘¥Ñ5•ÍÍ…•…ÁÑ¥½¸¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~Zó¾â<ƒbbÇbÏfƒb×f#bÇb¤ƒbf ƒfffƒb—bÓbçbŸbÄƒbŸfb«b·f#f+fƒb—ff$ƒb£f(ƒfbŸbĞ¹q¹q»Â~JÔƒf+b³b ƒbfƒf+bãfbÄƒff(ƒbŸfbÏfb¼ƒfb£fbè€‘í™½Éµ…Ñ9Õµ‰•È¡Í•ÍÍ¥½¸¹…µ½Õ¹Ğ°€È¥ôUMƒb£f#bÛf#b´¸ƒb£bçb¼ƒbŸffbßbŸb£fb¤ƒbÏf+f?bÛbŸfƒbŸfbÇb×f+b¼ƒb«ffbŸb›f+f/bœƒb£bçffb¤ƒb·bÏbŸb£f¹€°É•¡…É•…¹•±-•å‰½…É ¤¤(€€€€€€€€€€€€è•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~Zó¾â<ƒbbÇbÏfƒb×f#bÇb¤ƒbf ƒfffƒb—bÓbçbŸbÄƒbŸfb«b·f#f+fƒb—ff$ƒb£f(ƒfbŸbĞ¹q¹q»Â~JÔƒf+b³b ƒbfƒf+bãfbÄƒff(ƒbŸfbÏfb¼ƒfb£fbè€‘í™½Éµ…Ñ9Õµ‰•È¡Í•ÍÍ¥½¸¹…µ½Õ¹Ğ°€È¥ôUMƒb£f#bÛf#b´¸ƒb£bçb¼ƒbŸffbßbŸb£fb¤ƒbÏf+f?bÛbŸfƒbŸfbÇb×f+b¼ƒb«ffbŸb›f+f/bœƒb£bçffb¤ƒb·bÏbŸb£f¹€°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰­ÕÉ…¥µ¥}Á…¥ˆ¤ì(€€€€€€€½¹ÍĞÍ•ÍÍ¥½¸€ôÉ•¡…É•M•ÍÍ¥½¹Ì¹•Ğ¡ÕÍ•É%¤ì(€€€€€€€¥˜€ …Í•ÍÍ¥½¸ñğÍ•ÍÍ¥½¸¹ÍÑ•À€„ôô€‰Á…åµ•¹Ñ}½¹™¥É´ˆñğl‰‰¥¹…¹”ˆ°€‰‰¥¹…¹•}Á…äˆ°€‰‰•ÀÈÀˆ°€‰ÑÉŒÈÀ‰t¹¥¹±Õ‘•Ì¡Í•ÍÍ¥½¸¹µ•Ñ¡½¤¤(€€€€€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šjƒ¾â<ƒbŸb£b¿bŒƒbßfb ƒbÓb·fƒb³b¿f+b¼ƒb¯fƒbŸb»b«bÄƒbßbÇf+fb¤ƒbŸfb¿fbäƒf#bb¿b»fƒbŸffb£fbè¸ˆ°É•¡…É•	…­-•å‰½…É¤ì(€€€€€€€Í•ÍÍ¥½¸¹ÍÑ•À€ô€‰É••¥ÁĞˆì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~Zó¾â<ƒbbÇbÏfƒb×f#bÇb¤ƒbf ƒfffƒbÏfb¼ƒbŸfb«b·f#f+f¹q¹q»Šjƒ¾â<ƒf+b³b ƒbfƒf+bãfbÄƒff(ƒbŸfbÏfb¼ƒbŸffb£fbèƒbŸffb·f#fGfƒb£f#bÛf#b´¸ƒbÏf+bßbŸb£fƒbŸfbb¿ffƒbŸffb£fbèƒbŸfbãbŸfbÄƒff(ƒbŸfbÏfb¼ƒfbäƒfb£fbèƒbŸfbßfb ƒfb£fƒfb£f#fƒbŸfbÓb·f¸ˆ°É•¡…É•…¹•±-•å‰½…É ¤¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰Á…å}¥¹Ñ•É¹…Ñ¥½¹…°ˆ¤ì(€€€€€€€½¹ÍĞµ•Ñ¡½€ô‘…Ñ„¹É•Á±…” ‰Á…å|ˆ°€ˆˆ¤ì(€€€€€€€½¹ÍĞ­•å‰½…É€ôµ•Ñ¡½€ôôô€‰¥¹Ñ•É¹…Ñ¥½¹…°ˆ€üì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞèƒÂ~J°ƒb«f#bŸb×fƒfbäƒbŸfb¿bçf ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•õ€°ÕÉ°èÍÕÁÁ½ÉÑUÉ°õt°mìÑ•áĞè€‹Â~RdƒbÇb³f#bäƒfbßbÇfƒbŸfbÓb·fˆ°…±±‰…­}‘…Ñ„è€‰Ñ½Á}ÕÀˆõutô€èÉ•¡…É•	…­-•å‰½…Éì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°Á…åµ•¹Ñ5•Ñ¡½‘5•ÍÍ…”¡µ•Ñ¡½¤°­•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„¹ÍÑ…ÉÑÍ]¥Ñ  ‰Á…å|ˆ¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~JÏ¾âgb«fƒbŸb»b«f+bŸbÄƒbßbÇf+fb¤ƒbŸfb¿fbäè€‘í‘…Ñ„¹É•Á±…” ‰Á…å|ˆ°€ˆˆ¤¹Ñ½UÁÁ•É…Í” ¥õq¹q»bbÇbÏfƒbŸffb£fbèƒbŸffbßff#b ƒbÓb·ffƒb—ff$ƒbŸfb¿bçf ‘íÍÕÁÁ½ÉÑUÍ•É¹…µ•÷b0ƒf#bÏf+b«fƒb«bËf#f+b¿fƒb£b«fbŸb×f+fƒbŸfb¿fbäƒbŸfffbŸbÏb£b¤¹€°É•¡…É•	…­-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰É•™•ÉÉ…±}…ˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~’Xƒbf#fƒf#bfbÛfƒb£f#b¨ƒff(ƒbŸfb«ff+b³bÇbŸfƒfb»b¿fbŸb¨ƒb«bçbËf+bÈƒf ƒbËf+bŸb¿b¤ƒbŸffb«bŸb£bçf+fƒf#bŸffbÓbŸfb¿bŸb¨ƒfb³ff+bäƒff#bŸfbäƒbŸfb«f#bŸb×fƒbŸfb—b³b«fbŸbçf(ƒÂ~2Â~j ¹q¹q»Šj‡¾â<ƒbÏbÇf+bäƒÂ~JÀƒfb³bŸff(ƒÂ~j ƒbÛfbŸfƒÂ~>ƒb³f#b¿b¥q»Â~Fƒb³bÇb ƒfb³bŸfbŸf,ƒbŸfb‹fƒÂ~F¹q¹q»Â~R_¾âgbÇbŸb£bÜƒbŸfb¿bçf#b¤è¡ÑÑÁÌè¼½Ğ¹µ”¼‘í‰½ÑUÍ•É¹…µ•ôıÍÑ…ÉĞõA1UL´‘íÕÍ•É%‘õq»Â~:¾âgbŸb·b×fƒbçff$€‘íÉ•™•ÉÉ…±I•İ…É‘Q•áĞ¡•ÑUÍ•È¡ÕÍ•É%¤¥ôƒfffƒbÓb»bÔƒf+b¿b»fƒbçb£bÄƒbÇbŸb£bßfƒŠbG¾â=€°‰…­-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰É•İ…É‘}Ù…±Õ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N(ƒffbŸfbb¤ƒbŸfb¿bçf#b¤ƒbŸfb·bŸff+b¤è€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹É•İ…É‘UÍ°€È¥õq»Â~JÄƒb«f?b·f#fGfƒb·bÏb ƒbçffb¤ƒb·bÏbŸb ƒbŸfb¿bŸbçf)q»Â~N0ƒbŸfb·b¼ƒbŸffbÏff#b´èƒff€Àƒb—ff$ƒbffƒff€Å€°…‘µ¥¹-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰É•İ…É‘}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€İ…¥Ñ¥¹½ÉI•İ…É¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Šr?¾â<ƒbbÇbÏfƒff+fb¤ƒffbŸfbb¤ƒbŸfb¿bçf#b¤ƒb£bŸfb¿f#fbŸbÄƒffbßb0ƒff€Àƒb—ff$ƒbffƒff€Äéq¹q»fb¯bŸfè€À¸ÈÕq»f#fb—f+fbŸfƒff+fb¤ƒbŸfffbŸfbb¤ƒbŸbÇbÏfè€Àˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…µ•}µ…É­ÕÁ}Ù…±Õ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N(ƒfbÏb£b¤ƒbŸfbfbçbŸb ƒbŸfb·bŸff+b¤è€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹…µ•5…É­ÕÁA•É•¹Ğ°€È¥ô•€°…‘µ¥¹-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…µ•}µ…É­ÕÁ}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€İ…¥Ñ¥¹½É…µ•5…É­ÕÀ¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~:¸ƒbbÇbÏfƒfbÏb£b¤ƒbŸfbfbçbŸb ƒffbßb0ƒfb¯féq¹q¸Ì¸Õq¹q»bÏf+b«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄƒbŸfbfbçbŸb ƒb¿f#fƒb«bëf+f+bÄƒbbÏbçbŸbÄƒbŸfbÇbÓfƒbf ƒbŸfb£bßbŸfbŸb¨ƒbf ƒbŸfbŸbÓb«bÇbŸfbŸb¨¸ˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…µ•}µ…É­ÕÁ}‘•±•Ñ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹…µ•5…É­ÕÁA•É•¹Ğ€ô€Àì(€€€€€€€±•ĞÕÁ‘…Ñ•€ô€Àì(€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¤ì(€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%ñğÍ•ÉÙ¥”¹ÁÉ¥•1½­•ñğÍ•ÉÙ¥”¹É…Ñ”€ôôôÕ¹‘•™¥¹•ñğÍ•ÉÙ¥”¹Á±…Ñ™½É´€„ôô€‰…µ•Ìˆ¤½¹Ñ¥¹Õ”ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”€üüÍ•ÉÙ¥”¹É…Ñ”¤¤ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€€€€€ÕÁ‘…Ñ•¬¬ì(€€€€€€€ô(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒfbÏb£b¤ƒbŸfbfbçbŸb ¹q¹q»Â~N(ƒbŸffbÏb£b¤ƒbŸfb·bŸff+b¤è€À•q»Â~JÀƒb«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄ€‘íÕÁ‘…Ñ•‘ôƒfbçb£b¤ƒb—ff$ƒbÏbçbÄƒbŸffbËf#b¼¹€°…‘µ¥¹-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‘¥¥Ñ…±}µ…É­ÕÁ}Ù…±Õ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N(ƒfbÏb£b¤ƒbŸfb£bßbŸfbŸb¨ƒf#bŸfbŸbÓb«bÇbŸfbŸb¨ƒbŸfb·bŸff+b¤è€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹‘¥¥Ñ…±5…É­ÕÁA•É•¹Ğ°€È¥ô•€°…‘µ¥¹-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰‘¥¥Ñ…±}µ…É­ÕÁ}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€İ…¥Ñ¥¹½É¥¥Ñ…±5…É­ÕÀ¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~JÌƒbbÇbÏfƒfbÏb£b¤ƒbŸfb£bßbŸfbŸb¨ƒf#bŸfbŸbÓb«bÇbŸfbŸb¨ƒffbßb0ƒfb¯féq¹q¸Ì¸Õq¹q»fb¯bŸfèƒbÏbçbÄƒbŸffbËf#fGb¼€ÄÀƒfbäƒbÇb£b´€Ì¸Ô”ƒf+b×b£b´ƒbÏbçbÄƒbŸffbÏb«b»b¿f€ÄÀ¸ÌÔ¸ˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰‘¥¥Ñ…±}µ…É­ÕÁ}‘•±•Ñ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹‘¥¥Ñ…±5…É­ÕÁA•É•¹Ğ€ô€Àì(€€€€€€€±•ĞÕÁ‘…Ñ•€ô€Àì(€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¤ì(€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%ñğÍ•ÉÙ¥”¹ÁÉ¥•1½­•ñğÍ•ÉÙ¥”¹É…Ñ”€ôôôÕ¹‘•™¥¹•ñğ€…l‰…É‘Ìˆ°€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ì‰t¹¥¹±Õ‘•Ì¡Í•ÉÙ¥”¹Á±…Ñ™½É´¤ñğ¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤½¹Ñ¥¹Õ”ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”€üüÍ•ÉÙ¥”¹É…Ñ”¤¤ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€€€€€ÕÁ‘…Ñ•¬¬ì(€€€€€€€ô(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒfbÏb£b¤ƒbbÇb£bŸb´ƒbŸfbfbçbŸb ƒf#bŸfb»b¿fbŸb¨ƒbŸfbÇfff+b¤¹q¹q»Â~N(ƒbŸffbÏb£b¤ƒbŸfb·bŸff+b¤è€À•q»Â~JÀƒb«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄ€‘íÕÁ‘…Ñ•‘ôƒb»b¿fb¤ƒb—ff$ƒbÏbçbÄƒbŸffbËf#fGb¼ƒbŸfbb×ff(¹€°…‘µ¥¹-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…¥}µ…É­ÕÁ}Ù…±Õ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N(ƒfbÏb£b¤ƒb«fbçf+fƒbŸfbÃfbŸb„ƒbŸfbŸb×bßfbŸbçf(ƒbŸfb·bŸff+b¤è€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹…¥5…É­ÕÁA•É•¹Ğ°€È¥ô•€°…‘µ¥¹-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰…¥}µ…É­ÕÁ}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€İ…¥Ñ¥¹½É¥5…É­ÕÀ¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~€ƒbbÇbÏfƒfbÏb£b¤ƒbbÇb£bŸb´ƒb«fbçf+fƒbŸfbÃfbŸb„ƒbŸfbŸb×bßfbŸbçf(ƒffbßb0ƒfb¯féq¹q¸Ì¸Õq¹q»bÏf+b«fƒb«bßb£f+ffbœƒbçff$ƒb»b¿fbŸb¨ƒfbËf#b¼ƒbŸfbÃfbŸb„ƒffbÜ¸ˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰…¥}µ…É­ÕÁ}‘•±•Ñ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹…¥5…É­ÕÁA•É•¹Ğ€ô€Àì(€€€€€€€±•ĞÕÁ‘…Ñ•€ô€Àì(€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¤ì(€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%ñğÍ•ÉÙ¥”¹ÁÉ¥•1½­•ñğÍ•ÉÙ¥”¹É…Ñ”€ôôôÕ¹‘•™¥¹•ñğ€…¥Í¥Ñ¥Ù…Ñ¥½¹M•ÉÙ¥”¡Í•ÉÙ¥”¤¤½¹Ñ¥¹Õ”ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”€üüÍ•ÉÙ¥”¹É…Ñ”¤¤ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€€€€€ÕÁ‘…Ñ•¬¬ì(€€€€€€€ô(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒfbÏb£b¤ƒb«fbçf+fƒbŸfbÃfbŸb„¹q¹q»Â~N(ƒbŸffbÏb£b¤ƒbŸfb·bŸff+b¤è€À•q»Â~JÀƒb«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄ€‘íÕÁ‘…Ñ•‘ôƒb»b¿fb¤ƒb—ff$ƒbÏbçbÄƒbŸffbËf#b¼¹€°…‘µ¥¹-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…É­ÕÁ}Ù…±Õ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒÂ~N(ƒbËf+bŸb¿b¤ƒbbÏbçbŸbÄƒbŸfb»b¿fbŸb¨ƒbŸfb·bŸff+b¤è€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹µ…É­ÕÁA•É•¹Ğ°€È¥ô•€°…‘µ¥¹-•å‰½…É¤ì(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…É­ÕÁ}Í•Ğˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€İ…¥Ñ¥¹½É5…É­ÕÀ¹…‘¡ÕÍ•É%¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°€‹Â~N ƒbbÇbÏfƒfbÏb£b¤ƒbŸfbËf+bŸb¿b¤ƒbçff$ƒbÏbçbÄƒbŸffbËf#fGb¼ƒffbßb0ƒfb¯féq¹q¸ÈÕq¹q»fb¯bŸfèƒbÏbçbÄƒbŸffbËf#fGb¼€ÄÀƒfbäƒbËf+bŸb¿b¤€ÈÔ”ƒf+b×b£b´ƒbÏbçbÄƒbŸffbÏb«b»b¿f€ÄÈ¸ÔÀ¸ˆ°‰…­-•å‰½…É¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰µ…É­ÕÁ}‘•±•Ñ”ˆ€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹µ…É­ÕÁA•É•¹Ğ€ô€Àì(€€€€€€€±•ĞÕÁ‘…Ñ•€ô€Àì(€€€€€€€™½È€¡½¹ÍĞÍ•ÉÙ¥”½˜ÍÑ½É”¹Í•ÉÙ¥•Ì¤ì(€€€€€€€€€€€¥˜€ …Í•ÉÙ¥”¹ÁÉ½Ù¥‘•É%ñğÍ•ÉÙ¥”¹ÁÉ¥•1½­•ñğÍ•ÉÙ¥”¹É…Ñ”€ôôôÕ¹‘•™¥¹•ñğ€…¥ÍM½¥…±I…Í¡ÅM•ÉÙ¥”¡Í•ÉÙ¥”¤¤(€€€€€€€€€€€€€€€½¹Ñ¥¹Õ”ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥•	…Í”€ôÉ½Õ¹‘M•ÉÙ¥•AÉ¥”¡9Õµ‰•È¡Í•ÉÙ¥”¹É…Ñ•	…Í”€üüÍ•ÉÙ¥”¹É…Ñ”¤¤ì(€€€€€€€€€€€Í•ÉÙ¥”¹ÁÉ¥”€ôÍ•ÉÙ¥”¹ÁÉ¥•	…Í”ì(€€€€€€€€€€€Í•ÉÙ¥”¹µ…É­ÕÁ1½­•€ô™…±Í”ì(€€€€€€€€€€€ÕÁ‘…Ñ•¬¬ì(€€€€€€€ô(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb·bÃfƒfbÏb£b¤ƒbŸfbËf+bŸb¿b¤ƒf#b«b·b¿f+b¬ƒbŸfbbÏbçbŸbÄƒb«ffbŸb›f+f/bœ¹q¹q»Â~N(ƒbŸffbÏb£b¤ƒbŸfb·bŸff+b¤è€À•q»Â~JÀƒb«fƒb«b·b¿f+b¬ƒbbÏbçbŸbÄ€‘íÕÁ‘…Ñ•‘ôƒb»b¿fb¤ƒb—ff$ƒbÏbçbÄƒbŸffbËf#fGb¼ƒbŸfbb×ff(¹q»Â~N0ƒfbœƒb«bëf+fGbÄƒfbÃfƒbŸfbçfff+b¤ƒbbÇb×b¿b¤ƒbŸffbÏb«b»b¿ff+fb0ƒf#fbœƒb«b“b¯bÄƒbçff$ƒbŸfbbÏbçbŸbÄƒbŸffbçb¿fb¤ƒf+b¿f#f+f/bœ¹€°…‘µ¥¹-•å‰½…É¤ì(€€€ô(€€€¥˜€ ¡‘…Ñ„€ôôô€‰É•İ…É‘}ÕÀˆñğ‘…Ñ„€ôôô€‰É•İ…É‘}‘½İ¸ˆ¤€˜˜¥Í‘µ¥¸¡ÕÍ•É%¤¤ì(€€€€€€€ÍÑ½É”¹É•İ…É‘UÍ€ô5…Ñ ¹µ¥¸ À¸ää°5…Ñ ¹µ…à À°9Õµ‰•È ¡ÍÑ½É”¹É•İ…É‘UÍ€¬€¡‘…Ñ„€ôôô€‰É•İ…É‘}ÕÀˆ€ü€À¸ÀÄ€è€´À¸ÀÄ¤¤¹Ñ½¥á• È¤¤¤¤ì(€€€€€€€ÍÑ½É”¹É•İ…É€ôÍÑ½É”¹É•İ…É‘UÍ€¨M=UQ!}eI}AI}UMì(€€€€€€€Í…Ù” ¤ì(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°ƒŠrƒb«fƒb«b·b¿f+b¬ƒffbŸfbb¤ƒbŸfb¿bçf#b¤ƒb—ff$€‘í™½Éµ…Ñ9Õµ‰•È¡ÍÑ½É”¹É•İ…É‘UÍ°€È¥õq»Â~JÄƒb«f?b·f#fGfƒb«ffbŸb›f+f/bœƒb·bÏb ƒbçffb¤ƒbŸfb·bÏbŸb ¹€°ì¥¹±¥¹•}­•å‰½…Éèmtô¤ì(€€€ô(€€€¥˜€¡‘…Ñ„€ôôô€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆñğ‘…Ñ„€ôôô€‰µ…¥¹}µ•¹Ôˆ¤(€€€€€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°İ•±½µ•5•ÍÍ…”¡ÕÍ•É%¤°¥¹±¥¹•-•å‰½…É ¤¤ì(€€€É•ÑÕÉ¸•‘¥Ñ5•ÍÍ…”¡¡…Ñ%°µ•ÍÍ…•%°É•Á±¥•Ím‘…Ñ…t€üü€‹b«fƒbŸb»b«f+bŸbÄƒbŸfbËbÄ¸ˆ°‰…­-•å‰½…É¤ì)ô)™Õ¹Ñ¥½¸…ÍÍ¥ÍÑ…¹ÑI•ÅÕ•ÍÑ•‘M•Ñ¥½¸¡Ñ•áĞ¤ì(€€€½¹ÍĞÙ…±Õ”€ôMÑÉ¥¹œ¡Ñ•áĞ€üü€ˆˆ¤¹¹½Éµ…±¥é” ‰9-ˆ¤¹Ñ½1½İ•É…Í” ¤ì(€€€¥˜€ ¿bŸfbÏb©ób—fbÏb©ñ¥¹ÍÑ…É…´¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰¥¹ÍÑ…É…´ˆì(€€€¥˜€ ¿b«f+fqÌ«b«f#fób«f+fb«f#fñÑ¥­Ñ½¬¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰Ñ¥­Ñ½¬ˆì(€€€¥˜€ ¿f+f#b«f+f#b¡ñå½ÕÑÕ‰”¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰å½ÕÑÕ‰”ˆì(€€€¥˜€ ¿ff+bÍñ™…•‰½½¬¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰™…•‰½½¬ˆì(€€€¥˜€ ¿bÏfbŸb¡ñÍ¹…Á¡…Ğ¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰Í¹…Á¡…Ğˆì(€€€¥˜€ ¿f#bŸb«bÏbŸb¡ñİ¡…ÑÍ…ÁÀ¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰İ¡…ÑÍ…ÁÀˆì(€€€¥˜€ ¿b«f#f+b«bÅñÑİ¥ÑÑ•ÉóbŸfbÍób—fbÌ¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰Ñİ¥ÑÑ•Èˆì(€€€¥˜€ ¿b¯bÇf+b¿bÉñÑ¡É•…‘Ì¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰Ñ¡É•…‘Ìˆì(€€€¥˜€ ¿b«f+ff+b³bÇbŸfób«ff+b³bÇbŸfñÑ•±•É…´¼¹Ñ•ÍĞ¡Ù…±Õ”¤€˜˜€¼£bŸfb«bµóbÇf#bµóbŸfb«ffófbÏf¤¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰Ñ•±•É…´ˆì(€€€¥˜€ ¿bŸfbçbŸb¡óbfbçbŸb¡ób£bßbŸfbŸb©ñ…µ•Ì¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰…µ•Ìˆì(€€€¥˜€ ¿bŸbÓb«bÇbŸfóbŸbÓb«bÇbŸfbŸb©ñÍÕ‰ÍÉ¥ÁÑ¥½¹Ì¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆì(€€€¥˜€ ¿bŸb¿f#bŸb©óbb¿f#bŸb©ñÑ½½±Ì¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰Ñ½½±Ìˆì(€€€¥˜€ ¿ffbÛfñ™…Ù½É¥Ñ•Ì¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰™…Ù½É¥Ñ•Ìˆì(€€€¥˜€ ¿bÇb×f+b½óbŸbÓb·fóbÓb·fñ‰…±…¹”¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰‰…±…¹”ˆì(€€€¥˜€ ¿bßfb£bŸb«f)óbŸfbÏb³fñ½É‘•ÉÍñ¡¥ÍÑ½Éä¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰½É‘•ÉÌˆì(€€€¥˜€ ¿b¿bçfófbÏbŸbçb¿b¥ñÍÕÁÁ½ÉĞ¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰ÍÕÁÁ½ÉĞˆì(€€€¥˜€ ¿bÇbÓf	ób»b¿fbŸb¨ƒbŸfb«f#bŸb×f¼¹Ñ•ÍĞ¡Ù…±Õ”¤¤É•ÑÕÉ¸€‰É…Í¡Äˆì(€€€É•ÑÕÉ¸¹Õ±°ì)ô)…Íå¹Œ™Õ¹Ñ¥½¸½Á•¹ÍÍ¥ÍÑ…¹ÑM•Ñ¥½¹½ÉUÍ•È¡ÕÍ•É%°Í•Ñ¥½¸¤ì(€€€½¹ÍĞ¡…Ñ%€ô9Õµ‰•È¡ÕÍ•É%¤ì(€€€¥˜€ …9Õµ‰•È¹¥ÍM…™•%¹Ñ••È¡¡…Ñ%¤ñğ¡…Ñ%€ğô€À¤Ñ¡É½Ü¹•ÜÉÉ½È ‰¥¹Ù…±¥‘}ÕÍ•Èˆ¤ì(€€€½¹ÍĞÁ±…Ñ™½Éµ5…À€ôìÑ•±•É…´è€‰Ñ•±•É…´ˆ°¥¹ÍÑ…É…´è€‰¥¹ÍÑ…É…´ˆ°å½ÕÑÕ‰”è€‰å½ÕÑÕ‰”ˆ°Ñ¥­Ñ½¬è€‰Ñ¥­Ñ½¬ˆ°™…•‰½½¬è€‰™…•‰½½¬ˆ°Í¹…Á¡…Ğè€‰Í¹…Á¡…Ğˆ°İ¡…ÑÍ…ÁÀè€‰İ¡…ÑÍ…ÁÀˆ°Ñİ¥ÑÑ•Èè€‰Ñİ¥ÑÑ•Èˆ°Ñ¡É•…‘Ìè€‰Ñ¡É•…‘Ìˆôì(€€€¥˜€¡Í•Ñ¥½¸€ôôô€‰É…Í¡Äˆ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Â~NƒbŸb»b«bÄƒffb×b¤ƒb»b¿fbŸb¨ƒbŸfbÇbÓfèˆ°Í•ÉÙ¥•Í-•å‰½…É ¤¤ì(€€€¥˜€¡Á±…Ñ™½Éµ5…ÁmÍ•Ñ¥½¹t¤ì(€€€€€€€½¹ÍĞÁ±…Ñ™½É´€ôÁ±…Ñ™½Éµ5…ÁmÍ•Ñ¥½¹tì(€€€€€€€½¹ÍĞ…Ù…¥±…‰±”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹Í½µ”¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹…Ñ¥Ù”€˜˜Í•ÉÙ¥”¹Á±…Ñ™½É´€ôôôÁ±…Ñ™½É´¤ì(€€€€€€€É•ÑÕÉ¸…Ù…¥±…‰±”€üÍ•¹¡¡…Ñ%°Á±…Ñ™½ÉµM•ÉÙ¥•ÍQ¥Ñ±”¡Á±…Ñ™½É´¤°ÕÍ•ÉM•ÉÙ¥•Í-•å‰½…É¡Á±…Ñ™½É´°€À°¡…Ñ%¤¤€èÍ•¹¡¡…Ñ%°ƒŠjƒ¾â<ƒfbœƒb«f#b³b¼ƒb»b¿fbŸb¨ƒfb«bŸb·b¤ƒb·bŸff+f/bœƒff(ƒfbÏf€‘íÍ•ÉÙ¥•A±…Ñ™½Éµ1…‰•°¡Á±…Ñ™½É´¥ô¹€°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~øƒbçbÇbØƒbfbÏbŸfƒbŸfbÇbÓfˆ°…±±‰…­}‘…Ñ„è€‰¹•İ}½É‘•Èˆõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€ô(€€€¥˜€¡Í•Ñ¥½¸€ôôô€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ¤ì(€€€€€€€½¹ÍĞ…Ù…¥±…‰±”€ôÍÑ½É”¹Í•ÉÙ¥•Ì¹Í½µ”¡Í•ÉÙ¥”€ôøÍ•ÉÙ¥”¹…Ñ¥Ù”€˜˜Í•ÉÙ¥”¹Á±…Ñ™½É´€ôôô€‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ¤ì(€€€€€€€É•ÑÕÉ¸…Ù…¥±…‰±”€üÍ•¹¡¡…Ñ%°Á±…Ñ™½ÉµM•ÉÙ¥•ÍQ¥Ñ±” ‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ¤°ÕÍ•ÉM•ÉÙ¥•Í-•å‰½…É ‰ÍÕ‰ÍÉ¥ÁÑ¥½¹Ìˆ°€À°¡…Ñ%¤¤€èÍ•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒfbœƒb«f#b³b¼ƒbŸbÓb«bÇbŸfbŸb¨ƒfb«bŸb·b¤ƒb·bŸff+f/bœ¸ˆ°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì(€€€ô(€€€¥˜€¡Í•Ñ¥½¸€ôôô€‰Ñ½½±Ìˆ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°ÁÉ½É…µµ¥¹Q½½±ÍQ•áĞ ¤°ÁÉ½É…µµ¥¹Q½½±Í-•å‰½…É¡•ÑUÍ•È¡¡…Ñ%¤¤¤ì(€€€¥˜€¡Í•Ñ¥½¸€ôôô€‰…µ•Ìˆ¤É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Â~:¸ƒbŸfbfbçbŸb ƒf#bŸfb£bßbŸfbŸb¨ƒŠPƒbŸb»b«bÄƒbŸffbÏfèˆ°‘¥¥Ñ…±M•ÉÙ¥•Í-•å‰½…É ¤¤ì(€€€½¹ÍĞÉ½ÕÑ”€ôì™…Ù½É¥Ñ•Ìèl‹Š¶@ƒb»b¿fbŸb«f(ƒbŸfffbÛfb¤ˆ°€‰™…Ù½É¥Ñ•Ì‰t°‰…±…¹”èl‹Â~JÌƒbŸbÓb·fƒb·bÏbŸb£fˆ°€‰Ñ½Á}ÕÀ‰t°½É‘•ÉÌèl‹Â~øƒbÏb³fƒbŸfb·bÏbŸb ˆ°€‰…½Õ¹Ñ}¡¥ÍÑ½Éä‰t°ÍÕÁÁ½ÉĞèl‹Šjƒ¾â<ƒbßfb ƒbŸffbÏbŸbçb¿b¤ˆ°€‰ÍÕÁÁ½ÉĞ‰t°µ…¥¸èl‹Â~>€ƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°€‰ÕÍ•É}µ…¥¹}µ•¹Ô‰tõmÍ•Ñ¥½¹tì(€€€¥˜€ …É½ÕÑ”¤Ñ¡É½Ü¹•ÜÉÉ½È ‰Í•Ñ¥½¹}¹½Ñ}…±±½İ•ˆ¤ì(€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°É½ÕÑ•lÁt°ì¥¹±¥¹•}­•å‰½…ÉèmmìÑ•áĞèÉ½ÕÑ•lÁt°…±±‰…­}‘…Ñ„èÉ½ÕÑ•lÅtõt°mìÑ•áĞè€‹Â~RdƒbŸffbŸb›fb¤ƒbŸfbÇb›f+bÏf+b¤ˆ°…±±‰…­}‘…Ñ„è€‰ÕÍ•É}µ…¥¹}µ•¹Ôˆõutô¤ì)ô)…Íå¹Œ™Õ¹Ñ¥½¸…¹Íİ•ÉÍÍ¥ÍÑ…¹ÑQ•áĞ¡¡…Ñ%°ÕÍ•É%°Ñ•áĞ¤ì(€€€½¹ÍĞ…Á¥-•ä€ô…Ñ¥Ù••µ¥¹¥Á¥-•ä ¤ì(€€€¥˜€ ……Á¥-•ä¤ì…ÍÍ¥ÍÑ…¹ÑQ•áÑM•ÍÍ¥½¹Ì¹‘•±•Ñ”¡ÕÍ•É%¤ìÉ•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒffƒf+fb«ffƒb—bçb¿bŸb¼•µ¥¹¤¸ƒbbÛfƒbŸfffb«bŸb´ƒffƒff#b·b¤ƒbŸfb—b¿bŸbÇb¤¸ˆ¤ìô(€€€½¹ÍĞÉ•ÅÕ•ÍÑ•€ô…ÍÍ¥ÍÑ…¹ÑI•ÅÕ•ÍÑ•‘M•Ñ¥½¸¡Ñ•áĞ¤ì(€€€¥˜€¡É•ÅÕ•ÍÑ•¤ì(€€€€€€€…İ…¥Ğ½Á•¹ÍÍ¥ÍÑ…¹ÑM•Ñ¥½¹½ÉUÍ•È¡ÕÍ•É%°É•ÅÕ•ÍÑ•¤ì(€€€€€€€½¹ÍĞ¡¥ÍÑ½Éä€ô…ÍÍ¥ÍÑ…¹ÑQ•áÑ!¥ÍÑ½Éä¹•Ğ¡ÕÍ•É%¤€üümtì(€€€€€€€¡¥ÍÑ½Éä¹ÁÕÍ ¡ìÉ½±”è€‰ÕÍ•Èˆ°Á…ÉÑÌèmìÑ•áĞõtô°ìÉ½±”è€‰µ½‘•°ˆ°Á…ÉÑÌèmìÑ•áĞè€‹b«fƒbçbÇbØƒbŸffbÏfƒbŸffbßff#b ƒff(ƒfb·bŸb¿b¯b«fƒfbäƒbŸfb£f#b¨¸ˆõtô¤ì(€€€€€€€…ÍÍ¥ÍÑ…¹ÑQ•áÑ!¥ÍÑ½Éä¹Í•Ğ¡ÕÍ•É%°¡¥ÍÑ½Éä¹Í±¥” ´ÄÀ¤¤ì(€€€€€€€É•ÑÕÉ¸ì(€€€ô(€€€½¹ÍĞ¡¥ÍÑ½Éä€ô…ÍÍ¥ÍÑ…¹ÑQ•áÑ!¥ÍÑ½Éä¹•Ğ¡ÕÍ•É%¤€üümtì(€€€½¹ÍĞ½¹Ñ•¹ÑÌ€ôl¸¸¹¡¥ÍÑ½Éä°ìÉ½±”è€‰ÕÍ•Èˆ°Á…ÉÑÌèmìÑ•áĞèÑ•áĞ¹Í±¥” À°€ĞÀÀÀ¤õtõtì(€€€ÑÉäì(€€€€€€€½¹ÍĞÉ•ÍÁ½¹Í”€ô…İ…¥ĞÉ•ÅÕ•ÍÑ•Ñ ¡¡ÑÑÁÌè¼½•¹•É…Ñ¥Ù•±…¹Õ…”¹½½±•…Á¥Ì¹½´½ØÅ‰•Ñ„½µ½‘•±Ì½•µ¥¹¤´È¸Ôµ™±…Í é•¹•É…Ñ•½¹Ñ•¹Ñ€°ìµ•Ñ¡½è€‰A=MPˆ°¡•…‘•ÉÌèì€‰½¹Ñ•¹ĞµÑåÁ”ˆè€‰…ÁÁ±¥…Ñ¥½¸½©Í½¸ˆ°€‰àµ½½œµ…Á¤µ­•äˆè…Á¥-•äô°‰½‘äè)M=8¹ÍÑÉ¥¹¥™ä¡ìÍåÍÑ•µ%¹ÍÑÉÕÑ¥½¸èìÁ…ÉÑÌèmìÑ•áĞè€‹bfb¨ƒfbÏbŸbçb¼ƒbçbÇb£f(ƒff#b³bÈƒfb£f#b¨ƒfb·bßbŸfƒb£fbÌƒfb»b¿fbŸb¨ƒbŸfbÇbÓfƒf#bŸfbŸbÓb«bÇbŸfbŸb¨¸ƒbŸbÓbÇb´ƒbŸbÏb«bçfbŸfƒbŸfff#bŸb›fƒffbÜƒf#fbœƒb«b»b«bÇbäƒbbÏbçbŸbÇf/bœƒbf ƒb»b¿fbŸb¨¸ƒfbœƒb«b¿fGbçf@ƒfb«b´ƒfbÏfƒb£ffbÏfblƒb—bÃbœƒbßfb ƒbŸffbÏb«b»b¿fƒfb«b´ƒfbÏfƒfbŸbÓbÇb´ƒffƒbfƒf+ff#fƒbÃffƒb£f#bÛf#b´ƒbf ƒf+bÛbëbÜƒbËbÄƒbŸffbÏf¸ƒfbœƒb«ffbÀƒbÓbÇbŸb‡f,ƒbf ƒb»b×ff/bœƒbf ƒb«b·f#f+ff/bœƒbf ƒb—fbëbŸb‡f,¸ƒfbœƒb«bßfb ƒfffbŸb¨ƒfbÇf#bÄƒbf ƒffbŸb«f+b´A$ƒbf ƒb£f+bŸfbŸb¨ƒb¿fbä¸ƒbb³b ƒffbÔƒbçbŸb¿f(ƒffƒb¿f#f!Q50¸ˆõtô°½¹Ñ•¹ÑÌ°•¹•É…Ñ¥½¹½¹™¥œèìÑ•µÁ•É…ÑÕÉ”è€À¸Ô°µ…á=ÕÑÁÕÑQ½­•¹Ìè€ĞÔÀôô¤ô¤ì(€€€€€€€½¹ÍĞ‘…Ñ„€ô…İ…¥ĞÉ•ÍÁ½¹Í”¹©Í½¸ ¤ì(€€€€€€€¥˜€ …É•ÍÁ½¹Í”¹½¬¤Ñ¡É½Ü¹•ÜÉÉ½È¡MÑÉ¥¹œ¡‘…Ñ„¹•ÉÉ½Èü¹µ•ÍÍ…”€üü€‰•µ¥¹¤É•ÅÕ•ÍĞ™…¥±•ˆ¤¹Í±¥” À°€ÄØÀ¤¤ì(€€€€€€€½¹ÍĞ…¹Íİ•È€ô€¡‘…Ñ„¹…¹‘¥‘…Ñ•Ìü¹lÁtü¹½¹Ñ•¹Ğü¹Á…ÉÑÌ€üümt¤¹µ…À¡Á…ÉĞ€ôøÁ…ÉĞ¹Ñ•áĞ€üü€ˆˆ¤¹©½¥¸ ˆ€ˆ¤¹ÑÉ¥´ ¤ñğ€‹bçbÃbÇf/bŸb0ƒffƒbb«fffƒffƒb«ff#f+fƒbÇb¼ƒffbŸbÏb ¸ˆì(€€€€€€€¡¥ÍÑ½Éä¹ÁÕÍ ¡ìÉ½±”è€‰ÕÍ•Èˆ°Á…ÉÑÌèmìÑ•áĞèÑ•áĞ¹Í±¥” À°€ĞÀÀÀ¤õtô°ìÉ½±”è€‰µ½‘•°ˆ°Á…ÉÑÌèmìÑ•áĞè…¹Íİ•Èõtô¤ì(€€€€€€€…ÍÍ¥ÍÑ…¹ÑQ•áÑ!¥ÍÑ½Éä¹Í•Ğ¡ÕÍ•É%°¡¥ÍÑ½Éä¹Í±¥” ´ÄÀ¤¤ì(€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°•Í…Á•!Ñµ°¡…¹Íİ•È¤¤ì(€€€ô…Ñ €¡•ÉÉ½È¤ì(€€€€€€€½¹Í½±”¹•ÉÉ½È ‰•µ¥¹¤Ñ•áĞ…ÍÍ¥ÍÑ…¹Ğ™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€€€€€É•ÑÕÉ¸Í•¹¡¡…Ñ%°€‹Šjƒ¾â<ƒb«bçbÃbÄƒbŸfbŸb«b×bŸfƒb£fbÏbŸbçb¼•µ¥¹¤ƒbŸfb‹f¸ƒb·bŸf#fƒfbÇb¤ƒbb»bÇf$ƒb£bçb¼ƒfff+f¸ˆ¤ì(€€€ô)ô)…Íå¹Œ™Õ¹Ñ¥½¸µ…¥¸ ¤ì(€€€±•Ğµ”ì(€€€±•Ğ±…ÍÑ½¹¹•Ñ¥½¹ÉÉ½Èì(€€€™½È€¡±•Ğ…ÑÑ•µÁĞ€ô€Àì…ÑÑ•µÁĞ€ğ€Ğì…ÑÑ•µÁĞ¬¬¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€µ”€ô…İ…¥Ğ…±° ‰•Ñ5”ˆ¤ì(€€€€€€€€€€€¥˜€¡µ”¹½¬¤‰É•…¬ì(€€€€€€€€€€€±…ÍÑ½¹¹•Ñ¥½¹ÉÉ½È€ô¹•ÜÉÉ½È¡µ”¹‘•ÍÉ¥ÁÑ¥½¸€üü€‰Q•±•É…´…ÕÑ¡•¹Ñ¥…Ñ¥½¸™…¥±•ˆ¤ì(€€€€€€€ô…Ñ €¡•ÉÉ½È¤ì±…ÍÑ½¹¹•Ñ¥½¹ÉÉ½È€ô•ÉÉ½Èìô(€€€€€€€¥˜€¡…ÑÑ•µÁĞ€ğ€Ì¤…İ…¥Ğ¹•ÜAÉ½µ¥Í”¡É•Í½±Ù”€ôøÍ•ÑQ¥µ•½ÕĞ¡É•Í½±Ù”°€ÄÀÀÀ€¨€¡…ÑÑ•µÁĞ€¬€Ä¤¤¤ì(€€€ô(€€€¥˜€ …µ”ü¹½¬¤Ñ¡É½Ü¹•ÜÉÉ½È¡±…ÍÑ½¹¹•Ñ¥½¹ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü±…ÍÑ½¹¹•Ñ¥½¹ÉÉ½È¹µ•ÍÍ…”€è€‰Q•±•É…´…ÕÑ¡•¹Ñ¥…Ñ¥½¸™…¥±•ˆ¤ì(€€€‰½ÑUÍ•É¹…µ”€ôµ”¹É•ÍÕ±Ğü¹ÕÍ•É¹…µ”€üü€ˆˆì(€€€™½È€¡½¹ÍĞ½µµ…¹‘I•ÅÕ•ÍĞ½˜‰Õ¥±‘=İ¹•É=¹±å½µµ…¹‘I•ÅÕ•ÍÑÌ¡=]9I}%°ÕÍ•É	½Ñ½µµ…¹‘Ì°½İ¹•É=¹±å	½Ñ½µµ…¹‘Ì°¹•İUÍ•ÉÍ¡…Ñ%¤¤ì(€€€€€€€ÑÉäì(€€€€€€€€€€€½¹ÍĞ½µµ…¹‘I•ÍÕ±Ğ€ô…İ…¥Ğ…±° ‰Í•Ñ5å½µµ…¹‘Ìˆ°½µµ…¹‘I•ÅÕ•ÍĞ¤ì(€€€€€€€€€€€¥˜€ …½µµ…¹‘I•ÍÕ±Ğ¹½¬¤½¹Í½±”¹İ…É¸¡Q•±•É…´½µµ…¹‘ÌÍ•ÑÕÀ™…¥±•€ ‘í½µµ…¹‘I•ÅÕ•ÍĞ¹Í½Á”¹ÑåÁ•ô¤é€°½µµ…¹‘I•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€€€€€ô…Ñ €¡•ÉÉ½È¤ì½¹Í½±”¹İ…É¸¡Q•±•É…´½µµ…¹Í•ÑÕÀÑ•µÁ½É…É¥±ä™…¥±•€ ‘í½µµ…¹‘I•ÅÕ•ÍĞ¹Í½Á”¹ÑåÁ•ô¤é€°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹•Ñİ½É¬•ÉÉ½Èˆ¤ìô(€€€ô(€€€ÑÉäì(€€€€€€€½¹ÍĞİ•‰¡½½­I•ÍÕ±Ğ€ô…İ…¥Ğ…±° ‰‘•±•Ñ•]•‰¡½½¬ˆ°ì‘É½Á}Á•¹‘¥¹}ÕÁ‘…Ñ•ÌèÑÉÕ”ô¤ì(€€€€€€€¥˜€ …İ•‰¡½½­I•ÍÕ±Ğ¹½¬¤½¹Í½±”¹İ…É¸ ‰½Õ±¹½Ğ±•…ÈQ•±•É…´İ•‰¡½½¬‰•™½É”Á½±±¥¹œèˆ°İ•‰¡½½­I•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‰Õ¹­¹½İ¸•ÉÉ½Èˆ¤ì(€€€ô…Ñ €¡•ÉÉ½È¤ì½¹Í½±”¹İ…É¸ ‰½Õ±¹½Ğ±•…ÈQ•±•É…´İ•‰¡½½¬‰•™½É”Á½±±¥¹œèˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹•Ñİ½É¬•ÉÉ½Èˆ¤ìô(€€€½¹Í½±”¹±½œ ‰Q•±•É…´‰½Ğ½¹¹•Ñ•İ¥Ñ É•™•ÉÉ…±Ì°½µµ…¹‘Ì°…¹%¹±¥¹”-•å‰½…É¸ˆ¤ì(€€€¥˜€ …¹•İUÍ•ÉÍ¡…Ñ%¤½¹Í½±”¹İ…É¸ ‰9•ÜµÕÍ•È¹½Ñ¥™¥…Ñ¥½¹Ì¡…Ù”¹¼Q•±•É…´¡…Ğ%ìÑ¡”¥¹Ù¥Ñ”UI0…¹¹½ĞÉ••¥Ù”µ•ÍÍ…•Ì¸=İ¹•ÈµÕÍĞÉÕ¸€½Í•Ñ¹•İÕÍ•ÉÍ¡…¹¹•°¥¹Í¥‘”Ñ¡”Ñ…É•ĞÉ½ÕÀ°Ñ¡•¸€½Ñ•ÍÑ¹•İÕÍ•ÉÍ¡…¹¹•°¸ˆ¤ì(€€€…Õ‘¥ÑM•ÉÙ¥•5…É¥¹Ì ¤ì(€€€ÑÉäì…İ…¥ĞÍå¹±±AÉ½Ù¥‘•ÉÌ ¤ìô…Ñ €¡•ÉÉ½È¤ì½¹Í½±”¹İ…É¸ ‰%¹¥Ñ¥…°ÁÉ½Ù¥‘•ÈÍå¹Œ™…¥±•ìÑ¡”‰½Ğİ¥±°É•ÑÉä¥¸Ñ¡”‰…­É½Õ¹èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹•Ñİ½É¬•ÉÉ½Èˆ¤ìô(€€€Ù½¥¡•­±±AÉ½Ù¥‘•É!•…±Ñ  ¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰%¹¥Ñ¥…°ÁÉ½Ù¥‘•È¡•…±Ñ ¡•¬™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹•Ñİ½É¬•ÉÉ½Èˆ¤¤ì(€€€ÑÉäì…İ…¥ĞÍå¹A•¹‘¥¹=É‘•ÉÌ ¤ìô…Ñ €¡•ÉÉ½È¤ì½¹Í½±”¹İ…É¸ ‰%¹¥Ñ¥…°½É‘•ÈÉ•™É•Í ™…¥±•ìÑ¡”‰½Ğİ¥±°É•ÑÉäèˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹•Ñİ½É¬•ÉÉ½Èˆ¤ìô(€€€½¹ÍĞÍå¹%¹Ñ•ÉÙ…±5Ì€ô5…Ñ ¹µ…à ØÁ|ÀÀÀ°9Õµ‰•È¡ÁÉ½•ÍÌ¹•¹Ø¹AI=Y%I}Me9}%9QIY1}5L€üü€ØÀÁ|ÀÀÀ¤¤ì(€€€½¹ÍĞ¡•…±Ñ¡%¹Ñ•ÉÙ…±5Ì€ô5…Ñ ¹µ…à ÌÀÁ|ÀÀÀ°9Õµ‰•È¡ÁÉ½•ÍÌ¹•¹Ø¹AI=Y%I}!1Q!}!-}%9QIY1}5L€üü€ØÀÁ|ÀÀÀ¤¤ì(€€€½¹ÍĞ½É‘•É¡•­%¹Ñ•ÉÙ…±5Ì€ô5…Ñ ¹µ…à ÌÁ|ÀÀÀ°9Õµ‰•È¡ÁÉ½•ÍÌ¹•¹Ø¹=II}MQQUM}!-}%9QIY1}5L€üü€ÄÈÁ|ÀÀÀ¤¤ì(€€€Í•Ñ%¹Ñ•ÉÙ…°  ¤€ôøìÙ½¥Íå¹±±AÉ½Ù¥‘•ÉÌ ¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰	…­É½Õ¹ÁÉ½Ù¥‘•ÈÍå¹Œ™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹•Ñİ½É¬•ÉÉ½Èˆ¤¤ìô°Íå¹%¹Ñ•ÉÙ…±5Ì¤ì(€€€Í•Ñ%¹Ñ•ÉÙ…°  ¤€ôøìÙ½¥¡•­±±AÉ½Ù¥‘•É!•…±Ñ  ¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰	…­É½Õ¹ÁÉ½Ù¥‘•È¡•…±Ñ ¡•¬™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹•Ñİ½É¬•ÉÉ½Èˆ¤¤ìô°¡•…±Ñ¡%¹Ñ•ÉÙ…±5Ì¤ì(€€€Í•Ñ%¹Ñ•ÉÙ…°  ¤€ôøìÙ½¥Íå¹A•¹‘¥¹=É‘•ÉÌ ¤¹…Ñ ¡•ÉÉ½È€ôø½¹Í½±”¹İ…É¸ ‰	…­É½Õ¹½É‘•ÈÉ•™É•Í ™…¥±•èˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è€‰¹•Ñİ½É¬•ÉÉ½Èˆ¤¤ìô°½É‘•É¡•­%¹Ñ•ÉÙ…±5Ì¤ì(€€€İ¡¥±”€¡ÑÉÕ”¤ì(€€€ÑÉäì(€€€€€€€½¹ÍĞÉ•ÍÕ±Ğ€ô…İ…¥Ğ…±° ‰•ÑUÁ‘…Ñ•Ìˆ°ì½™™Í•Ğ°Ñ¥µ•½ÕĞè€ÈÔ°…±±½İ•‘}ÕÁ‘…Ñ•Ìèl‰µ•ÍÍ…”ˆ°€‰…±±‰…­}ÅÕ•Éä‰tô¤ì(€€€€€€€¥˜€ …É•ÍÕ±Ğ¹½¬¤(€€€€€€€€€€€Ñ¡É½Ü¹•ÜÉÉ½È¡É•ÍÕ±Ğ¹‘•ÍÉ¥ÁÑ¥½¸€üü€‰•ÑUÁ‘…Ñ•Ì™…¥±•ˆ¤ì(€€€€€€€™½È€¡½¹ÍĞÕÁ‘…Ñ”½˜É•ÍÕ±Ğ¹É•ÍÕ±Ğ€üümt¤ì(€€€€€€€€€€€½™™Í•Ğ€ô9Õµ‰•È¡ÕÁ‘…Ñ”¹ÕÁ‘…Ñ•}¥¤€¬€Äì(€€€€€€€€€€€…İ…¥Ğ¡…¹‘±”¡ÕÁ‘…Ñ”¤ì(€€€€€€€ô(€€€ô(€€€…Ñ €¡•ÉÉ½È¤ì(€€€€€€€½¹Í½±”¹•ÉÉ½È ‰A½±±¥¹œ•ÉÉ½Èèˆ°•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è•ÉÉ½È¤ì(€€€€€€€…İ…¥Ğ¹•ÜAÉ½µ¥Í”¡É•Í½±Ù”€ôøÍ•ÑQ¥µ•½ÕĞ¡É•Í½±Ù”°€ÌÀÀÀ¤¤ì(€€€ô)ôô)Ù½¥µ…¥¸ ¤¹…Ñ ¡•ÉÉ½È€ôøì½¹Í½±”¹•ÉÉ½È¡•ÉÉ½È¥¹ÍÑ…¹•½˜ÉÉ½È€ü•ÉÉ½È¹µ•ÍÍ…”€è•ÉÉ½È¤ìÁÉ½•ÍÌ¹•á¥Ğ Ä¤ìô¤ì