import { decryptSecretObject, encryptSecretObject } from "./secret-storage.js";

const PURPOSE = "provider-credentials-v1";

export function hydrateProviderCredentials(providers, masterSecret) {
    if (!Array.isArray(providers)) return 0;
    let hydrated = 0;
    for (const provider of providers) {
        if (!provider || typeof provider !== "object" || !provider.credentialsEncrypted) continue;
        const credentials = decryptSecretObject(provider.credentialsEncrypted, masterSecret, PURPOSE);
        if (!credentials) continue;
        if (typeof credentials.apiKey === "string") provider.apiKey = credentials.apiKey;
        if (typeof credentials.username === "string") provider.username = credentials.username;
        hydrated++;
    }
    return hydrated;
}

export function serializeStoreWithEncryptedProviderCredentials(store, masterSecret) {
    const snapshot = structuredClone(store);
    if (!Array.isArray(snapshot.providers)) return snapshot;
    for (const provider of snapshot.providers) {
        if (!provider || typeof provider !== "object") continue;
        const credentials = {};
        if (typeof provider.apiKey === "string") credentials.apiKey = provider.apiKey;
        if (typeof provider.username === "string") credentials.username = provider.username;
        if (Object.keys(credentials).length) {
            provider.credentialsEncrypted = encryptSecretObject(credentials, masterSecret, PURPOSE);
            delete provider.apiKey;
            delete provider.username;
        }
    }
    return snapshot;
}
