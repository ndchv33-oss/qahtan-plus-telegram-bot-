import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const VERSION = 1;
const ALGORITHM = "aes-256-gcm";
const SALT = Buffer.from("qah-tan-plus/credential-encryption/v1", "utf8");
const DEFAULT_PURPOSE = "binance-pay-api-credentials";

function deriveKey(masterSecret, purpose = DEFAULT_PURPOSE) {
    if (typeof masterSecret !== "string" || masterSecret.length < 16)
        throw new Error("A strong credential-encryption master secret is required");
    if (typeof purpose !== "string" || !/^[a-z0-9-]{1,64}$/.test(purpose))
        throw new TypeError("A valid credential-encryption purpose is required");
    return Buffer.from(hkdfSync("sha256", Buffer.from(masterSecret, "utf8"), SALT, Buffer.from(purpose, "utf8"), 32));
}

export function encryptSecretObject(value, masterSecret, purpose = DEFAULT_PURPOSE) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new TypeError("Secret value must be an object");
    const plaintext = Buffer.from(JSON.stringify(value), "utf8");
    if (plaintext.length > 4096) throw new RangeError("Secret payload is too large");
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, deriveKey(masterSecret, purpose), iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
        version: VERSION,
        algorithm: ALGORITHM,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
    };
}

export function decryptSecretObject(record, masterSecret, purpose = DEFAULT_PURPOSE) {
    if (!record || record.version !== VERSION || record.algorithm !== ALGORITHM
        || typeof record.iv !== "string" || typeof record.tag !== "string" || typeof record.ciphertext !== "string") return null;
    try {
        const iv = Buffer.from(record.iv, "base64");
        const tag = Buffer.from(record.tag, "base64");
        const ciphertext = Buffer.from(record.ciphertext, "base64");
        if (iv.length !== 12 || tag.length !== 16 || ciphertext.length > 4096) return null;
        const decipher = createDecipheriv(ALGORITHM, deriveKey(masterSecret, purpose), iv);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
        const value = JSON.parse(plaintext);
        return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    }
    catch {
        return null;
    }
}
