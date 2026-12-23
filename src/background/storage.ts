/**
 * Browser storage abstraction.
 * Provides a unified interface for chrome.storage.local and chrome.storage.session.
 */
import { browser } from "@shared/browser";
import { normalizeMappingDomain } from "@shared/domain-matcher";
import { fieldKey, type FieldFingerprint, type RememberedField } from "@shared/remembered-field";
import { extensionDb } from "./extension-db";
import type { BiometricConfig, Code, CustomDomainMapping, ExtensionSettings, KeyAttributes, VaultTimeout } from "@shared/types";

// Storage keys
const KEYS = {
    // Local storage (persists across sessions)
    AUTH_TOKEN: "authToken",
    KEY_ATTRIBUTES: "keyAttributes",
    SETTINGS: "settings",
    SYNC_TIMESTAMP: "syncTimestamp",
    EMAIL: "email",
    CUSTOM_DOMAIN_MAPPINGS: "customDomainMappings",
    REMEMBERED_FIELDS: "rememberedFields",
    // Set once the getting started guide has been shown (kept across logout)
    WELCOME_SHOWN: "welcomeShown",
    // Master key storage location depends on lockOnBrowserClose setting
    MASTER_KEY: "masterKey",
    MASTER_KEY_SESSION: "masterKeySession",
    // PIN-encrypted master key (local, persists)
    PIN_ENCRYPTED_DATA: "pinEncryptedData",
    PIN_NONCE: "pinNonce",
    PIN_SALT: "pinSalt",
    // PIN security hardening (rate limiting and restart isolation)
    PIN_FAILED_ATTEMPTS: "pinFailedAttempts",
    PIN_LOCK_ON_RESTART: "pinLockOnRestart",
    PIN_ENCRYPTED_WRAP: "pinEncryptedWrap",
    PIN_WRAP_NONCE: "pinWrapNonce",
    // Biometric unlock: credential, PRF input and PRF-wrapped master key (local, persists)
    BIOMETRIC: "biometric",
    // Set once storage.local has been moved into the extension's IndexedDB
    MOVED_FROM_STORAGE_LOCAL: "movedFromStorageLocal",
    // Session storage (cleared on browser close)
    CODES_CACHE: "codesCache",
    TIME_OFFSET: "timeOffset",
} as const;

interface PersistentBackend {
    get<T>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    remove(keys: string | string[]): Promise<void>;
    keys(): Promise<string[]>;
    clear(): Promise<void>;
}

/** storage.local, which content scripts can read and write; only a fallback */
const storageLocalBackend: PersistentBackend = {
    async get<T>(key: string): Promise<T | undefined> {
        const result = await browser.storage.local.get(key);
        return result[key] as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
        await browser.storage.local.set({ [key]: value });
    },
    async remove(keys: string | string[]): Promise<void> {
        await browser.storage.local.remove(keys);
    },
    async keys(): Promise<string[]> {
        return Object.keys(await browser.storage.local.get(null));
    },
    async clear(): Promise<void> {
        await browser.storage.local.clear();
    },
};

/**
 * Move everything older versions kept in storage.local into the extension's
 * IndexedDB, then delete it from storage.local. A value already in IndexedDB
 * wins. This happens once: content scripts can write storage.local, so
 * anything found there after the move is deleted without being read. That
 * includes anything saved while IndexedDB was unavailable (see
 * persistentBackend), which can't be told apart from what a web page wrote.
 * Throws only if the move itself fails, and is then safe to run again.
 */
const migrateFromStorageLocal = async (): Promise<void> => {
    if (!(await extensionDb.get(KEYS.MOVED_FROM_STORAGE_LOCAL))) {
        const items = await browser.storage.local.get(null);
        await extensionDb.addMissing({ ...items, [KEYS.MOVED_FROM_STORAGE_LOCAL]: true });
    }
    try {
        await browser.storage.local.clear();
    } catch (e) {
        // Retried on the next start. The data is already moved, so this must not
        // fail the migration: that would make storage.local readable again
        console.error("Failed to clear storage.local:", e);
    }
};

let backendPromise: Promise<PersistentBackend> | null = null;

/**
 * The extension's IndexedDB, once older data is moved into it. If IndexedDB
 * can't be used at all, storage.local keeps the extension working as before.
 */
const persistentBackend = (): Promise<PersistentBackend> => {
    backendPromise ??= (async () => {
        try {
            await extensionDb.keys();
        } catch (e) {
            console.error("Extension IndexedDB unavailable; falling back to storage.local:", e);
            return storageLocalBackend;
        }
        try {
            await migrateFromStorageLocal();
        } catch (e) {
            // Retried on the next start; until then old values stay readable
            // below, so nothing is lost
            console.error("Failed to move data out of storage.local:", e);
            return migrationPendingBackend;
        }
        return extensionDb;
    })();
    return backendPromise;
};

/**
 * Used for the rest of a run whose migration failed: reads fall back to
 * storage.local for anything not moved yet, writes go to IndexedDB only.
 */
const migrationPendingBackend: PersistentBackend = {
    async get<T>(key: string): Promise<T | undefined> {
        const value = await extensionDb.get<T>(key);
        return value !== undefined ? value : storageLocalBackend.get<T>(key);
    },
    async set(key: string, value: unknown): Promise<void> {
        await extensionDb.set(key, value);
        await storageLocalBackend.remove(key);
    },
    async remove(keys: string | string[]): Promise<void> {
        await Promise.all([extensionDb.remove(keys), storageLocalBackend.remove(keys)]);
    },
    async keys(): Promise<string[]> {
        const [db, local] = await Promise.all([extensionDb.keys(), storageLocalBackend.keys()]);
        return [...new Set([...db, ...local])];
    },
    async clear(): Promise<void> {
        await Promise.all([extensionDb.clear(), storageLocalBackend.clear()]);
    },
};

/**
 * Persistent storage, kept in the extension's own IndexedDB so that web pages
 * (and the content scripts running in their processes) can't reach it.
 * Only the background uses this.
 */
export const localStore = {
    async get<T>(key: string): Promise<T | undefined> {
        return (await persistentBackend()).get<T>(key);
    },

    async set(key: string, value: unknown): Promise<void> {
        await (await persistentBackend()).set(key, value);
    },

    async remove(keys: string | string[]): Promise<void> {
        await (await persistentBackend()).remove(keys);
    },

    async keys(): Promise<string[]> {
        return (await persistentBackend()).keys();
    },

    async clear(): Promise<void> {
        await (await persistentBackend()).clear();
    },
};

/**
 * Kept in memory when the browser has no storage.session. Never written to
 * disk instead: this holds the unlocked master key and every code's secret,
 * and storage.local is both persistent and readable by content scripts. The
 * cost is that the vault locks whenever the background unloads. Firefox 115+
 * (the minimum) and Chrome MV3 both have storage.session.
 */
const memorySession = new Map<string, unknown>();

/**
 * Session storage operations (cleared on browser close).
 */
export const sessionStore = {
    async get<T>(key: string): Promise<T | undefined> {
        if (browser.storage.session) {
            const result = await browser.storage.session.get(key);
            return result[key] as T | undefined;
        }
        return memorySession.get(key) as T | undefined;
    },

    async set(key: string, value: unknown): Promise<void> {
        if (browser.storage.session) {
            await browser.storage.session.set({ [key]: value });
        } else {
            memorySession.set(key, value);
        }
    },

    async remove(key: string): Promise<void> {
        if (browser.storage.session) {
            await browser.storage.session.remove(key);
        } else {
            memorySession.delete(key);
        }
    },

    async clear(): Promise<void> {
        if (browser.storage.session) {
            await browser.storage.session.clear();
        } else {
            memorySession.clear();
        }
    },
};

/**
 * Older versions fell back to "session_"-prefixed keys in storage.local when
 * storage.session was missing. Delete any such copies left on disk. Goes
 * through localStore, because the move out of storage.local copies them into
 * the extension's IndexedDB first.
 */
export const removeLegacySessionCopies = async (): Promise<void> => {
    const legacy = (await localStore.keys()).filter((k) => k.startsWith("session_"));
    await localStore.remove(legacy);
};

/**
 * Auth token storage.
 */
export const authStorage = {
    async getToken(): Promise<string | undefined> {
        return localStore.get<string>(KEYS.AUTH_TOKEN);
    },

    async setToken(token: string): Promise<void> {
        await localStore.set(KEYS.AUTH_TOKEN, token);
    },

    async clearToken(): Promise<void> {
        await localStore.remove(KEYS.AUTH_TOKEN);
    },

    async getKeyAttributes(): Promise<KeyAttributes | undefined> {
        return localStore.get<KeyAttributes>(KEYS.KEY_ATTRIBUTES);
    },

    async setKeyAttributes(attrs: KeyAttributes): Promise<void> {
        await localStore.set(KEYS.KEY_ATTRIBUTES, attrs);
    },

    async clearKeyAttributes(): Promise<void> {
        await localStore.remove(KEYS.KEY_ATTRIBUTES);
    },

    async getEmail(): Promise<string | undefined> {
        return localStore.get<string>(KEYS.EMAIL);
    },

    async setEmail(email: string): Promise<void> {
        await localStore.set(KEYS.EMAIL, email);
    },

    async clearEmail(): Promise<void> {
        await localStore.remove(KEYS.EMAIL);
    },

    async getMasterKey(): Promise<string | undefined> {
        // Check session storage first (for lockOnBrowserClose mode)
        const sessionKey = await sessionStore.get<string>(KEYS.MASTER_KEY_SESSION);
        if (sessionKey) {
            return sessionKey;
        }
        // Fall back to local storage (persistent mode)
        return localStore.get<string>(KEYS.MASTER_KEY);
    },

    async setMasterKey(key: string): Promise<void> {
        const [settings, isLockOnRestart] = await Promise.all([
            settingsStorage.getSettings(),
            pinStorage.isLockOnRestart(),
        ]);
        if (settings.vaultTimeout !== "never" || isLockOnRestart) {
            // Any timeout setting or lockOnRestart active: keep the live key in session storage so a
            // browser restart always requires re-unlock (via PIN or password)
            await sessionStore.set(KEYS.MASTER_KEY_SESSION, key);
            await localStore.remove(KEYS.MASTER_KEY);
        } else {
            await localStore.set(KEYS.MASTER_KEY, key);
            await sessionStore.remove(KEYS.MASTER_KEY_SESSION);
        }
    },

    async clearMasterKey(): Promise<void> {
        // Clear from both locations
        await localStore.remove(KEYS.MASTER_KEY);
        await sessionStore.remove(KEYS.MASTER_KEY_SESSION);
    },
};

/**
 * Codes cache storage.
 */
export const codesStorage = {
    async getCodes(): Promise<Code[] | undefined> {
        return sessionStore.get<Code[]>(KEYS.CODES_CACHE);
    },

    async setCodes(codes: Code[]): Promise<void> {
        await sessionStore.set(KEYS.CODES_CACHE, codes);
    },

    async clearCodes(): Promise<void> {
        await sessionStore.remove(KEYS.CODES_CACHE);
    },

    async getTimeOffset(): Promise<number> {
        return (await sessionStore.get<number>(KEYS.TIME_OFFSET)) ?? 0;
    },

    async setTimeOffset(offset: number): Promise<void> {
        await sessionStore.set(KEYS.TIME_OFFSET, offset);
    },

    async getSyncTimestamp(): Promise<number | undefined> {
        return localStore.get<number>(KEYS.SYNC_TIMESTAMP);
    },

    async setSyncTimestamp(timestamp: number): Promise<void> {
        await localStore.set(KEYS.SYNC_TIMESTAMP, timestamp);
    },
};

/**
 * Settings storage.
 */
export const settingsStorage = {
    async getSettings(): Promise<ExtensionSettings> {
        const stored = await localStore.get<Partial<ExtensionSettings> & { lockOnBrowserClose?: boolean }>(
            KEYS.SETTINGS
        );
        // Migrate from old autofillEnabled setting if present
        const legacyAutofill = (stored as Record<string, unknown>)?.autofillEnabled as boolean | undefined;
        const showAutofillIcon = stored?.showAutofillIcon ?? legacyAutofill ?? true;
        const autoFillSingleMatch = stored?.autoFillSingleMatch ?? legacyAutofill ?? false;
        const autoSubmit = stored?.autoSubmit ?? false;

        // Migrate from old lockOnBrowserClose boolean to vaultTimeout
        let vaultTimeout: VaultTimeout = stored?.vaultTimeout ?? "never";
        if (!stored?.vaultTimeout && stored?.lockOnBrowserClose) {
            vaultTimeout = "onRestart";
        }

        return {
            showAutofillIcon,
            autoFillSingleMatch,
            autoSubmit,
            syncInterval: stored?.syncInterval ?? 5,
            theme: stored?.theme ?? "system",
            accentTheme: stored?.accentTheme ?? "duckey",
            accentCustomColor: stored?.accentCustomColor ?? "#2F6FDE",
            vaultTimeout,
            serverUrl: stored?.serverUrl ?? "",
            accountsUrl: stored?.accountsUrl ?? "",
            sortOrder: stored?.sortOrder ?? "issuer",
            suggestDetectionReports: stored?.suggestDetectionReports ?? true,
            matchByName: stored?.matchByName ?? true,
            addedSitesOnly: stored?.addedSitesOnly ?? false,
            hideCodes: stored?.hideCodes ?? false,
        };
    },

    async setSettings(settings: Partial<ExtensionSettings>): Promise<void> {
        const current = await this.getSettings();
        await localStore.set(KEYS.SETTINGS, { ...current, ...settings });
    },

    async clearSettings(): Promise<void> {
        await localStore.remove(KEYS.SETTINGS);
    },

    /**
     * Automatic filling and submitting used to default to on. On an update,
     * an install that never saved its settings keeps them on; only new
     * installs start with them off.
     */
    async keepAutofillOnForUpdate(): Promise<void> {
        if ((await localStore.get(KEYS.SETTINGS)) !== undefined) return;
        await this.setSettings({ autoFillSingleMatch: true, autoSubmit: true });
    },
};

/**
 * PIN-encrypted master key storage.
 */
export const pinStorage = {
    async setPinData(
        encryptedData: string,
        nonce: string,
        salt: string,
        lockOnRestart: boolean = false,
        wrappedPin?: { encryptedData: string; nonce: string }
    ): Promise<void> {
        if (lockOnRestart) {
            // Keep master key decryption payload strictly in session storage (RAM)
            await Promise.all([
                sessionStore.set(KEYS.PIN_ENCRYPTED_DATA, encryptedData),
                sessionStore.set(KEYS.PIN_NONCE, nonce),
                sessionStore.set(KEYS.PIN_SALT, salt),
            ]);

            // Persist restart flag and masterKey-wrapped PIN on disk
            const writes: Promise<void>[] = [
                localStore.set(KEYS.PIN_LOCK_ON_RESTART, true),
                localStore.set(KEYS.PIN_SALT, salt),
                localStore.remove(KEYS.PIN_ENCRYPTED_DATA),
                localStore.remove(KEYS.PIN_NONCE),
                localStore.remove(KEYS.PIN_FAILED_ATTEMPTS),
            ];
            if (wrappedPin) {
                writes.push(
                    localStore.set(KEYS.PIN_ENCRYPTED_WRAP, wrappedPin.encryptedData),
                    localStore.set(KEYS.PIN_WRAP_NONCE, wrappedPin.nonce)
                );
            }
            await Promise.all(writes);
        } else {
            // Standard mode: persist PIN-encrypted master key to disk
            const writes: Promise<void>[] = [
                localStore.set(KEYS.PIN_ENCRYPTED_DATA, encryptedData),
                localStore.set(KEYS.PIN_NONCE, nonce),
                localStore.set(KEYS.PIN_SALT, salt),
                localStore.remove(KEYS.PIN_LOCK_ON_RESTART),
                localStore.remove(KEYS.PIN_FAILED_ATTEMPTS),
                sessionStore.set(KEYS.PIN_ENCRYPTED_DATA, encryptedData),
                sessionStore.set(KEYS.PIN_NONCE, nonce),
                sessionStore.set(KEYS.PIN_SALT, salt),
            ];
            if (wrappedPin) {
                writes.push(
                    localStore.set(KEYS.PIN_ENCRYPTED_WRAP, wrappedPin.encryptedData),
                    localStore.set(KEYS.PIN_WRAP_NONCE, wrappedPin.nonce)
                );
            }
            await Promise.all(writes);
        }
    },

    async setLockOnRestart(lockOnRestart: boolean): Promise<void> {
        const pinData = await this.getPinData();
        if (!pinData) return;

        if (lockOnRestart) {
            await this.setSessionPin(pinData.encryptedData, pinData.nonce, pinData.salt);
            await Promise.all([
                localStore.set(KEYS.PIN_LOCK_ON_RESTART, true),
                localStore.set(KEYS.PIN_SALT, pinData.salt),
                localStore.remove(KEYS.PIN_ENCRYPTED_DATA),
                localStore.remove(KEYS.PIN_NONCE),
            ]);
        } else {
            await Promise.all([
                localStore.set(KEYS.PIN_ENCRYPTED_DATA, pinData.encryptedData),
                localStore.set(KEYS.PIN_NONCE, pinData.nonce),
                localStore.set(KEYS.PIN_SALT, pinData.salt),
                localStore.remove(KEYS.PIN_LOCK_ON_RESTART),
            ]);
        }
    },

    async setSessionPin(encryptedData: string, nonce: string, salt: string): Promise<void> {
        await Promise.all([
            sessionStore.set(KEYS.PIN_ENCRYPTED_DATA, encryptedData),
            sessionStore.set(KEYS.PIN_NONCE, nonce),
            sessionStore.set(KEYS.PIN_SALT, salt),
        ]);
    },

    async getPinData(): Promise<{ encryptedData: string; nonce: string; salt: string } | null> {
        // Check session storage first (used when lockOnRestart is active)
        const [sessionEnc, sessionNonce, sessionSalt] = await Promise.all([
            sessionStore.get<string>(KEYS.PIN_ENCRYPTED_DATA),
            sessionStore.get<string>(KEYS.PIN_NONCE),
            sessionStore.get<string>(KEYS.PIN_SALT),
        ]);
        if (sessionEnc && sessionNonce && sessionSalt) {
            return { encryptedData: sessionEnc, nonce: sessionNonce, salt: sessionSalt };
        }

        // Fall back to local storage
        const [encryptedData, nonce, salt] = await Promise.all([
            localStore.get<string>(KEYS.PIN_ENCRYPTED_DATA),
            localStore.get<string>(KEYS.PIN_NONCE),
            localStore.get<string>(KEYS.PIN_SALT),
        ]);
        if (!encryptedData || !nonce || !salt) return null;
        return { encryptedData, nonce, salt };
    },

    async hasPIN(): Promise<boolean> {
        const [localPin, sessionPin, isLockOnRestart] = await Promise.all([
            localStore.get<string>(KEYS.PIN_ENCRYPTED_DATA),
            sessionStore.get<string>(KEYS.PIN_ENCRYPTED_DATA),
            localStore.get<boolean>(KEYS.PIN_LOCK_ON_RESTART),
        ]);
        return !!localPin || !!sessionPin || !!isLockOnRestart;
    },

    async isLockOnRestart(): Promise<boolean> {
        return !!(await localStore.get<boolean>(KEYS.PIN_LOCK_ON_RESTART));
    },

    async isPinReady(): Promise<boolean> {
        const pinData = await this.getPinData();
        return !!pinData;
    },

    async getWrappedPin(): Promise<{ encryptedData: string; nonce: string; salt: string } | null> {
        const [encryptedData, nonce, salt] = await Promise.all([
            localStore.get<string>(KEYS.PIN_ENCRYPTED_WRAP),
            localStore.get<string>(KEYS.PIN_WRAP_NONCE),
            localStore.get<string>(KEYS.PIN_SALT),
        ]);
        if (!encryptedData || !nonce || !salt) return null;
        return { encryptedData, nonce, salt };
    },

    async getFailedAttempts(): Promise<number> {
        return (await localStore.get<number>(KEYS.PIN_FAILED_ATTEMPTS)) ?? 0;
    },

    async incrementFailedAttempts(): Promise<number> {
        const current = await this.getFailedAttempts();
        const next = current + 1;
        await localStore.set(KEYS.PIN_FAILED_ATTEMPTS, next);
        return next;
    },

    async resetFailedAttempts(): Promise<void> {
        await localStore.remove(KEYS.PIN_FAILED_ATTEMPTS);
    },

    async clearPinData(): Promise<void> {
        await Promise.all([
            localStore.remove(KEYS.PIN_ENCRYPTED_DATA),
            localStore.remove(KEYS.PIN_NONCE),
            localStore.remove(KEYS.PIN_SALT),
            localStore.remove(KEYS.PIN_FAILED_ATTEMPTS),
            localStore.remove(KEYS.PIN_LOCK_ON_RESTART),
            localStore.remove(KEYS.PIN_ENCRYPTED_WRAP),
            localStore.remove(KEYS.PIN_WRAP_NONCE),
            sessionStore.remove(KEYS.PIN_ENCRYPTED_DATA),
            sessionStore.remove(KEYS.PIN_NONCE),
            sessionStore.remove(KEYS.PIN_SALT),
        ]);
    },
};

/**
 * Biometric unlock data. The master key is wrapped with a key derived from the
 * authenticator's PRF output, which only that authenticator (Windows Hello,
 * Touch ID, a security key or a phone) can produce after verifying the user,
 * so it is kept on disk across restarts.
 */
export interface BiometricData extends BiometricConfig {
    encryptedData: string;
    nonce: string;
}

export const biometricStorage = {
    async get(): Promise<BiometricData | undefined> {
        return localStore.get<BiometricData>(KEYS.BIOMETRIC);
    },

    async set(data: BiometricData): Promise<void> {
        await localStore.set(KEYS.BIOMETRIC, data);
    },

    async clear(): Promise<void> {
        await localStore.remove(KEYS.BIOMETRIC);
    },
};

/**
 * Custom domain mappings storage.
 */
export const customMappingsStorage = {
    async getMappings(): Promise<CustomDomainMapping[]> {
        const mappings = await localStore.get<CustomDomainMapping[]>(
            KEYS.CUSTOM_DOMAIN_MAPPINGS
        );
        return mappings ?? [];
    },

    async addMapping(mapping: Omit<CustomDomainMapping, "createdAt">): Promise<void> {
        const domain = normalizeMappingDomain(mapping.domain);
        if (!domain) {
            throw new Error("Enter a domain like example.com");
        }
        const mappings = await this.getMappings();
        // Remove existing mapping for this domain if it exists (update case)
        const filtered = mappings.filter(
            (m) => normalizeMappingDomain(m.domain) !== domain
        );
        // Add new mapping with timestamp
        const newMapping: CustomDomainMapping = {
            ...mapping,
            domain,
            createdAt: Date.now(),
        };
        filtered.push(newMapping);
        await localStore.set(KEYS.CUSTOM_DOMAIN_MAPPINGS, filtered);
    },

    async deleteMapping(domain: string): Promise<void> {
        const mappings = await this.getMappings();
        const filtered = mappings.filter(
            (m) => m.domain.toLowerCase() !== domain.toLowerCase()
        );
        await localStore.set(KEYS.CUSTOM_DOMAIN_MAPPINGS, filtered);
    },

    async clearMappings(): Promise<void> {
        await localStore.remove(KEYS.CUSTOM_DOMAIN_MAPPINGS);
    },
};

/** Fields kept per site; saving another drops the oldest */
const MAX_FIELDS_PER_SITE = 5;

/**
 * Code fields the user told Duckey to remember, each for one exact hostname.
 */
export const rememberedFieldsStorage = {
    async getAll(): Promise<RememberedField[]> {
        return (await localStore.get<RememberedField[]>(KEYS.REMEMBERED_FIELDS)) ?? [];
    },

    /** One site's fields, newest first */
    async getForHost(host: string): Promise<RememberedField[]> {
        const fields = (await this.getAll()).filter((f) => f.host === host);
        return fields.reverse();
    },

    async add(host: string, field: FieldFingerprint): Promise<void> {
        const all = await this.getAll();
        const key = fieldKey(field);
        const site = all.filter((f) => f.host === host && fieldKey(f) !== key);
        await localStore.set(KEYS.REMEMBERED_FIELDS, [
            ...all.filter((f) => f.host !== host),
            ...site.slice(-(MAX_FIELDS_PER_SITE - 1)),
            { ...field, host, createdAt: Date.now() },
        ]);
    },

    async remove(host: string, key: string): Promise<void> {
        const all = await this.getAll();
        await localStore.set(
            KEYS.REMEMBERED_FIELDS,
            all.filter((f) => f.host !== host || fieldKey(f) !== key)
        );
    },
};

/**
 * Getting started guide state.
 */
export const welcomeStorage = {
    /**
     * Returns true the first time it's called on this install, so the guide
     * opens after the first login only.
     */
    async claim(): Promise<boolean> {
        const shown = await localStore.get<boolean>(KEYS.WELCOME_SHOWN);
        if (shown) return false;
        await localStore.set(KEYS.WELCOME_SHOWN, true);
        return true;
    },
};

/**
 * Clear everything tied to the account on logout: credentials, keys, codes,
 * PIN, domain mappings, remembered fields and all session data. Device preferences (settings)
 * survive, so logging out doesn't reset e.g. the vault timeout to "never",
 * and so does the flag that the getting started guide was already shown.
 * Anything not explicitly kept is removed, so new account data is wiped by default.
 */
export const clearAccountData = async (
    options: { keepSiteSetup?: boolean } = {}
): Promise<void> => {
    await sessionStore.clear();
    const keep: string[] = [KEYS.SETTINGS, KEYS.WELCOME_SHOWN, KEYS.MOVED_FROM_STORAGE_LOCAL];
    // Mappings and fields are the user's own configuration, not account secrets: a login
    // replaces the previous account's secrets but must not discard them
    if (options.keepSiteSetup) keep.push(KEYS.CUSTOM_DOMAIN_MAPPINGS, KEYS.REMEMBERED_FIELDS);
    const keysToRemove = (await localStore.keys()).filter((k) => !keep.includes(k));
    await localStore.remove(keysToRemove);
};
