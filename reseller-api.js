import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function createResellerApiCredential() {
    const key = `ymx_live_${randomBytes(32).toString("base64url")}`;
    return { key, keyHash: hashResellerApiKey(key), keyPrefix: key.slice(0, 16) };
}

export function hashResellerApiKey(key) {
    return createHash("sha256").update(String(key ?? ""), "utf8").digest("hex");
}

export function findResellerApiClient(clients, key) {
    if (typeof key !== "string" || key.length < 32 || key.length > 128) return null;
    const candidate = Buffer.from(hashResellerApiKey(key), "hex");
    for (const client of Array.isArray(clients) ? clients : []) {
        if (!client?.active || typeof client.keyHash !== "string" || !/^[a-f0-9]{64}$/i.test(client.keyHash)) continue;
        const stored = Buffer.from(client.keyHash, "hex");
        if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) return client;
    }
    return null;
}

export function parseResellerApiBody(raw, contentType = "") {
    const body = String(raw ?? "");
    if (Buffer.byteLength(body, "utf8") > 32 * 1024) throw new Error("Request body is too large");
    if (/^application\/json(?:\s*;|$)/i.test(contentType)) {
        const parsed = JSON.parse(body || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON body must be an object");
        return parsed;
    }
    if (/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(contentType) || !contentType) {
        const result = {};
        for (const [key, value] of new URLSearchParams(body)) {
            if (!(key in result)) result[key] = value;
        }
        return result;
    }
    throw new Error("Unsupported Content-Type");
}

export class FixedWindowRateLimiter {
    constructor({ limit = 60, windowMs = 60_000, now = Date.now, maxKeys = 20_000 } = {}) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.now = now;
        this.maxKeys = maxKeys;
        this.entries = new Map();
    }

    take(key) {
        const now = this.now();
        let entry = this.entries.get(key);
        if (!entry || now >= entry.resetAt) {
            entry = { count: 0, resetAt: now + this.windowMs };
            this.entries.set(key, entry);
        }
        entry.count += 1;
        if (this.entries.size > this.maxKeys) {
            for (const [candidate, value] of this.entries) {
                if (now >= value.resetAt) this.entries.delete(candidate);
            }
            while (this.entries.size > this.maxKeys) this.entries.delete(this.entries.keys().next().value);
        }
        return { allowed: entry.count <= this.limit, remaining: Math.max(0, this.limit - entry.count), resetAt: entry.resetAt };
    }
}

export function resellerApiError(message, code = "invalid_request") {
    return { error: String(message || "Request failed"), code };
}
