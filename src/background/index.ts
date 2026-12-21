/**
 * Background script entry point.
 * Handles message passing, alarms, and extension lifecycle.
 */
import type Browser from "webextension-polyfill";
import { browser, isFirefox, createAlarm, onAlarm, onMessage, onIdleStateChange, setIdleDetectionInterval } from "@shared/browser";
import { resolveAccentColor } from "@shared/accent";
import { updateToolbarIcon } from "@shared/icon";
import { matchCodesToDomain, setCustomMappings } from "@shared/domain-matcher";
import { setApiBaseUrl } from "@shared/api";
import type {
    AutofillAuthState,
    ExtensionMessage,
    ExtensionResponse,
} from "@shared/types";
import { getAuthState, login, lock, logout, unlock, setPin, removePin, unlockWithPin, setPinLockOnRestart, enableBiometric, disableBiometric, unlockWithBiometric } from "./auth";
import { settingsStorage, authStorage, codesStorage, customMappingsStorage, welcomeStorage, removeLegacySessionCopies, restrictStorageLocal } from "./storage";
import { getCodes, getTimeOffset, syncCodes, createCode, updateCode, deleteCode } from "./sync";
import { commitVaultWrite, isCurrentVaultSession, vaultGeneration } from "./vault-session";
import { scanQRFromPage } from "./qr-scanner";
import { getProblemReport, startProblemReport } from "./report";
import { isOwnCode } from "./own-code";
import { CONTENT_SCRIPT_MESSAGES, toAutofillCode } from "./autofill-codes";
import { claimPickRequest, clearPickRequest, isClaimedBy, loadPickRequest, savePickRequest } from "./pick-request";
import {
    answerSuggestion,
    canSuggest,
    claimSuggestion,
    countMutedSites,
    resetSuggestions,
} from "./report-suggestions";

/** True when a message came from one of the extension's own pages, not a content script */
const isFromExtensionPage = (sender: Browser.Runtime.MessageSender): boolean =>
    !!sender.url && sender.url.startsWith(browser.runtime.getURL(""));

/** Hostname of the page a content-script message came from */
const senderHostname = (sender: Browser.Runtime.MessageSender): string => {
    try {
        return new URL(sender.url ?? sender.tab?.url ?? "").hostname;
    } catch {
        return "";
    }
};

const SYNC_ALARM_NAME = "ente-auth-sync";

// Messages that change login / lock state; open tabs are told so their
// inline autofill icon updates
const AUTH_CHANGING_MESSAGES = new Set<string>([
    "LOGIN",
    "LOGIN_COMPLETE",
    "UNLOCK",
    "UNLOCK_WITH_PIN",
    "UNLOCK_WITH_BIOMETRIC",
    "LOCK",
    "LOGOUT",
]);

// Messages that change which codes a site gets; open tabs are told so their
// inline autofill icon picks up the change
const SITE_CODES_CHANGING_MESSAGES = new Set<string>([
    "ADD_CUSTOM_MAPPING",
    "DELETE_CUSTOM_MAPPING",
    "PICK_FOR_PAGE",
    "CREATE_CODE",
    "UPDATE_CODE",
    "DELETE_CODE",
    "SET_SETTINGS",
]);

/** Send a notice to the content scripts in every tab */
const broadcastToTabs = async (type: string): Promise<void> => {
    const tabs = await browser.tabs.query({});
    await Promise.all(
        tabs.map((tab) =>
            tab.id === undefined
                ? undefined
                : browser.tabs.sendMessage(tab.id, { type }).catch(() => {
                      // No content script in this tab (chrome:// pages, etc.)
                  })
        )
    );
};

/**
 * Tell content scripts in every tab that auth state changed. This is their only
 * signal: everything persistent lives in the extension's IndexedDB, which
 * content scripts can't see, and the unlocked master key may be in
 * storage.session, whose changes don't reach them either (issue #22).
 */
const broadcastAuthStateChanged = async (): Promise<void> => {
    // Extension pages (e.g. a popped-out popup window) listen on runtime messages
    browser.runtime.sendMessage({ type: "AUTH_STATE_CHANGED" }).catch(() => {
        // No extension page open
    });
    await broadcastToTabs("AUTH_STATE_CHANGED");
};

// Pick-request reads and writes run one at a time, so two popups can't both
// claim the same request
let pickRequestQueue: Promise<unknown> = Promise.resolve();
const withPickRequest = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = pickRequestQueue.then(operation);
    pickRequestQueue = next.catch(() => {});
    return next;
};

/**
 * The tab a toolbar popup is open over, or undefined when the popup runs in
 * its own tab or window (the fallback for when the browser won't open it).
 */
const popupPageTabId = async (sender: Browser.Runtime.MessageSender): Promise<number | undefined> => {
    if (sender.tab) return undefined;
    const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    return tab?.id ?? -1;
};

// Register message listener immediately (synchronously) so it's available
// as soon as the service worker starts. This prevents "Receiving end does not exist"
// errors when the service worker is woken up by a message.
onMessage((message, sender, sendResponse) => {
    handleMessage(message as ExtensionMessage, sender)
        .then((response) => {
            sendResponse(response);
            const type = (message as ExtensionMessage).type;
            const succeeded = !!(response as { success?: boolean })?.success;
            if (AUTH_CHANGING_MESSAGES.has(type) && succeeded) {
                void broadcastAuthStateChanged();
            } else if (SITE_CODES_CHANGING_MESSAGES.has(type) && succeeded) {
                void broadcastToTabs("SITE_CODES_CHANGED");
            }
        })
        .catch((error) => {
            console.error("Message handler error:", error);
            sendResponse({ success: false, error: error.message });
        });
    return true; // Keep message channel open for async response
});

// Register idle listener synchronously so it survives MV3 service-worker wake-ups.
onIdleStateChange((state) => {
    settingsStorage.getSettings().then((settings) => {
        const t = settings.vaultTimeout;
        if (state === "locked" && t !== "never" && t !== "onRestart") {
            // System lock triggers all timeout modes except "never" and "onRestart"
            lock().then(broadcastAuthStateChanged).catch(console.error);
        } else if (state === "idle" && (t === "5" || t === "15" || t === "60" || t === "240")) {
            lock().then(broadcastAuthStateChanged).catch(console.error);
        }
    }).catch(console.error);
});

// Fresh installs lock the vault on browser restart. Existing installs have no
// stored vaultTimeout and keep falling back to "never", so updating doesn't
// change their behavior. Likewise, updating keeps automatic filling and
// submitting on for installs that never saved settings.
browser.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === "install") {
        settingsStorage.setSettings({ vaultTimeout: "onRestart" }).catch(console.error);
    } else if (reason === "update") {
        settingsStorage.keepAutofillOnForUpdate().catch(console.error);
    }
});

// Right-click fallback for fields the MFA detector missed (issue #6): opens the
// in-page code picker on whichever input was right-clicked.
const FILL_MENU_ID = "duckey-fill-code";
// "Report a problem" entries: on a field, and on the toolbar icon for the page
const REPORT_FIELD_MENU_ID = "duckey-report-field";
const REPORT_PAGE_MENU_ID = "duckey-report-page";

const createContextMenu = (): void => {
    browser.contextMenus
        .removeAll()
        .then(() => {
            browser.contextMenus.create({
                id: FILL_MENU_ID,
                title: "Fill code with Duckey",
                contexts: ["editable"],
            });
            browser.contextMenus.create({
                id: REPORT_FIELD_MENU_ID,
                title: "Report a problem with this field",
                contexts: ["editable"],
            });
            browser.contextMenus.create({
                id: REPORT_PAGE_MENU_ID,
                title: "Report a problem on this page",
                // MV2 Firefox calls the toolbar button "browser_action"
                contexts: [isFirefox() ? "browser_action" : "action"] as Browser.Menus.ContextType[],
            });
        })
        .catch(console.error);
};

browser.runtime.onInstalled.addListener(createContextMenu);
browser.runtime.onStartup.addListener(createContextMenu);

browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === REPORT_FIELD_MENU_ID || info.menuItemId === REPORT_PAGE_MENU_ID) {
        startProblemReport(tab, info.menuItemId === REPORT_FIELD_MENU_ID ? "field" : "page", info.frameId).catch(
            console.error
        );
        return;
    }
    if (info.menuItemId !== FILL_MENU_ID || tab?.id === undefined) return;
    browser.tabs
        .sendMessage(tab.id, { type: "OPEN_PICKER_AT_CONTEXT_TARGET" }, { frameId: info.frameId ?? 0 })
        .catch(() => {
            // No content script in that frame (subframes, chrome:// pages, etc.)
        });
});

/**
 * Initialize the background script (async tasks like alarms).
 */
const init = async () => {
    console.log("Duckey background script initialized");

    void restrictStorageLocal();
    removeLegacySessionCopies().catch(console.error);

    // Set up periodic sync alarm and configure API URL
    const settings = await settingsStorage.getSettings();
    await createAlarm(SYNC_ALARM_NAME, settings.syncInterval);
    setApiBaseUrl(settings.serverUrl);

    // Toolbar icon follows the accent color
    updateToolbarIcon(resolveAccentColor(settings.accentTheme, settings.accentCustomColor)).catch(console.error);

    // Configure idle detection interval for minute-based timeouts
    const minuteTimeouts = ["5", "15", "60", "240"] as const;
    if (minuteTimeouts.includes(settings.vaultTimeout as typeof minuteTimeouts[number])) {
        setIdleDetectionInterval(parseInt(settings.vaultTimeout) * 60);
    }

    // Handle alarm events
    onAlarm(async (alarm) => {
        if (alarm.name === SYNC_ALARM_NAME) {
            console.log("Sync alarm triggered");
            try {
                await syncCodes();
            } catch (e) {
                console.error("Sync alarm failed:", e);
            }
        }
    });
};

/**
 * Validate that a message sender is from a trusted extension context.
 */
const isValidSender = (sender: Browser.Runtime.MessageSender): boolean => {
    // Allow messages from extension pages (popup, options, login, background)
    if (sender.id === browser.runtime.id) {
        // Extension's own pages are always trusted
        // Note: In Firefox, sender.url uses a UUID different from browser.runtime.id,
        // so we just check for the extension protocol prefix
        if (sender.url?.startsWith("chrome-extension://") ||
            sender.url?.startsWith("moz-extension://")) {
            return true;
        }
        // Messages from content scripts on other domains (for autofill)
        // These are still from our extension, just injected into pages
        if (sender.tab?.id !== undefined) {
            return true;
        }
    }
    return false;
};

/**
 * Handle incoming messages.
 */
const handleMessage = async (
    message: ExtensionMessage,
    sender: Browser.Runtime.MessageSender
): Promise<ExtensionResponse> => {
    // Validate sender before processing any message
    if (!isValidSender(sender)) {
        console.warn("Rejected message from untrusted sender:", sender.url);
        return { success: false, error: "Unauthorized" };
    }
    // Content scripts run inside web pages: they get only what in-page
    // autofill needs, and never secrets
    if (!isFromExtensionPage(sender) && !CONTENT_SCRIPT_MESSAGES.has(message.type)) {
        console.warn("Rejected message a content script may not send:", message.type);
        return { success: false, error: "Unauthorized" };
    }

    switch (message.type) {
        case "GET_AUTH_STATE": {
            const state = await getAuthState();
            return { success: true, data: state };
        }

        case "LOGIN": {
            try {
                // In a real implementation, this would be called from the auth.ente.io callback
                // For now, we expect token and keyAttributes to be passed directly
                await login(message.token, message.keyAttributes, "");
                return { success: true };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Login failed",
                };
            }
        }

        case "LOGIN_COMPLETE": {
            try {
                await login(message.token, message.keyAttributes, message.email, message.masterKey);

                // Sync codes after successful login
                try {
                    await syncCodes();
                } catch (syncError) {
                    console.error("Failed to sync after login:", syncError);
                }
                return { success: true };
            } catch (e) {
                console.error("Login complete error:", e);
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Login failed",
                };
            }
        }

        case "OPEN_LOGIN_PAGE": {
            try {
                await browser.tabs.create({
                    url: browser.runtime.getURL("login/index.html"),
                });
                return { success: true };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Failed to open login page",
                };
            }
        }

        case "OPEN_POPUP": {
            // "Pick a code for this site" in a page: remember which frame
            // asked, so the code picked in the popup goes to it alone
            if (message.pick && !isFromExtensionPage(sender) && sender.tab?.id !== undefined) {
                const host = senderHostname(sender);
                const tabId = sender.tab.id;
                if (host) {
                    // A fresh, unclaimed request replaces any earlier one
                    await withPickRequest(() => savePickRequest({
                        host,
                        tabId,
                        frameId: sender.frameId ?? 0,
                        documentId: (sender as { documentId?: string }).documentId,
                        createdAt: Date.now(),
                    }));
                }
            }
            try {
                const windowId = sender.tab?.windowId;
                // In Chrome MV3: chrome.action.openPopup
                if (typeof chrome !== "undefined" && chrome.action && typeof chrome.action.openPopup === "function") {
                    if (windowId !== undefined) {
                        await chrome.action.openPopup({ windowId });
                    } else {
                        await chrome.action.openPopup();
                    }
                    return { success: true };
                }
                // In Firefox MV2: browser.browserAction.openPopup
                if (browser.browserAction && typeof (browser.browserAction as { openPopup?: (options?: { windowId?: number }) => Promise<void> }).openPopup === "function") {
                    if (windowId !== undefined) {
                        await (browser.browserAction as { openPopup: (options?: { windowId?: number }) => Promise<void> }).openPopup({ windowId });
                    } else {
                        await (browser.browserAction as { openPopup: () => Promise<void> }).openPopup();
                    }
                    return { success: true };
                }
            } catch (e) {
                console.warn("[Duckey] openPopup failed, falling back to popup tab:", e);
            }

            // Fallback: If openPopup() fails, open popup/index.html in a tab.
            // This immediately renders the Unlock view (PIN or password prompt only) without asking for email!
            try {
                await browser.tabs.create({
                    url: browser.runtime.getURL("popup/index.html"),
                });
                return { success: true };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Failed to open popup",
                };
            }
        }

        case "UNLOCK": {
            try {
                const result = await unlock(message.password);
                if (result === "cancelled") {
                    return { success: false, error: "Vault state changed. Please try again." };
                }
                if (result === "unlocked") {
                    // Sync codes after unlocking (don't block on sync failure)
                    syncCodes().catch((syncError) => {
                        console.error("Failed to sync after unlock:", syncError);
                    });
                    return { success: true };
                }
                return { success: false, error: "Invalid password" };
            } catch (e) {
                return {
                    success: false,
                    error:
                        e instanceof Error ? e.message : "Failed to unlock",
                };
            }
        }

        case "LOGOUT": {
            await logout();
            return { success: true };
        }

        case "LOCK": {
            await lock();
            return { success: true };
        }

        case "GET_CODES": {
            const generation = vaultGeneration();
            const codes = await getCodes(message.forceSync, message.cachedOnly);
            const timeOffset = await getTimeOffset();
            const lastSync = await codesStorage.getSyncTimestamp();
            const authState = await getAuthState();
            if (!isCurrentVaultSession(generation)) {
                return { success: false, error: "Vault state changed" };
            }
            return { success: true, data: { codes, timeOffset, lastSync, authState } };
        }

        case "GET_CODES_FOR_DOMAIN": {
            const generation = vaultGeneration();
            const authState = await getAuthState();
            const codes = await getCodes();
            // Load and set custom mappings before matching
            const customMappings = await customMappingsStorage.getMappings();
            setCustomMappings(customMappings);
            const { matchByName } = await settingsStorage.getSettings();
            const matches = matchCodesToDomain(codes, message.domain, { matchByName });
            const timeOffset = await getTimeOffset();
            if (!isCurrentVaultSession(generation)) {
                return { success: false, error: "Vault state changed" };
            }
            return { success: true, data: { matches, timeOffset, authState } };
        }

        case "GET_AUTOFILL_CODES": {
            // Codes matching the site of the frame that asked
            const generation = vaultGeneration();
            const { isLoggedIn, isUnlocked } = await getAuthState();
            const authState: AutofillAuthState = { isLoggedIn, isUnlocked };
            const codes = await getCodes();
            setCustomMappings(await customMappingsStorage.getMappings());
            const { matchByName } = await settingsStorage.getSettings();
            const matches = matchCodesToDomain(codes, senderHostname(sender), { matchByName });
            const timeOffset = await getTimeOffset();
            if (!isCurrentVaultSession(generation)) {
                return { success: false, error: "Vault state changed" };
            }
            const now = Date.now();
            return {
                success: true,
                data: { codes: matches.map(({ code }) => toAutofillCode(code, timeOffset, now)), authState },
            };
        }

        case "GET_PICK_REQUEST": {
            // The site a page asked the popup to pick a code for, if any. The
            // first popup to ask claims the request; later popups get nothing.
            const popupTabId = await popupPageTabId(sender);
            const host = await withPickRequest(async () => {
                const request = await loadPickRequest();
                const claimed = claimPickRequest(request, Date.now(), popupTabId, message.token);
                if (!claimed) return null;
                if (request?.claimedBy !== claimed.claimedBy) await savePickRequest(claimed);
                return claimed.host;
            });
            return { success: true, data: { host } };
        }

        case "CANCEL_PICK_REQUEST": {
            // Only the popup that claimed it, so an old popup can't cancel a
            // newer request
            await withPickRequest(async () => {
                const request = await loadPickRequest();
                if (request?.claimedBy !== undefined && request.claimedBy === message.token) {
                    await clearPickRequest();
                }
            });
            return { success: true };
        }

        case "PICK_FOR_PAGE": {
            // A code picked in the popup for the page that asked: optionally
            // link it to that page's site, then fill it into that frame only
            const popupTabId = await popupPageTabId(sender);
            // Taken by this popup alone: claimed by it, then removed at once,
            // so it can't be answered twice
            const request = await withPickRequest(async () => {
                const current = await loadPickRequest();
                if (!isClaimedBy(current, Date.now(), popupTabId, message.token)) return undefined;
                await clearPickRequest();
                return current;
            });
            if (!request) {
                return { success: false, error: "The page isn't waiting for a code anymore" };
            }
            const generation = vaultGeneration();
            const code = (await getCodes()).find((c) => c.id === message.id);
            if (!code) return { success: false, error: "Code not found" };
            let remembered = false;
            if (message.remember) {
                try {
                    remembered = await commitVaultWrite(generation, () =>
                        customMappingsStorage.addMapping({ domain: request.host, issuer: code.issuer })
                    );
                } catch (e) {
                    // Still fill the code; the popup says it wasn't saved
                    console.warn("Failed to remember code for site:", e);
                }
            }
            const timeOffset = await getTimeOffset();
            if (!isCurrentVaultSession(generation)) {
                return { success: false, error: "Vault state changed" };
            }
            const { otp } = toAutofillCode(code, timeOffset);
            // The asking document where the browser identifies it, else its
            // frame; the page also checks it's still on the same site
            const target = request.documentId ? { documentId: request.documentId } : { frameId: request.frameId };
            try {
                const filled = (await browser.tabs.sendMessage(
                    request.tabId,
                    { type: "FILL_OTP", code: otp, host: request.host },
                    target as Browser.Tabs.SendMessageOptionsType
                )) as { success?: boolean } | undefined;
                if (!filled?.success) throw new Error("Not filled");
            } catch {
                return {
                    success: false,
                    error: remembered
                        ? "The page has closed or moved on. The code is linked to the site now."
                        : "The page has closed or moved on",
                };
            }
            return { success: true, data: { remembered } };
        }

        case "SYNC_CODES": {
            try {
                const codes = await syncCodes();
                return { success: true, data: { codesCount: codes.length } };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Sync failed",
                };
            }
        }

        case "GET_SETTINGS": {
            const settings = await settingsStorage.getSettings();
            return { success: true, data: settings };
        }

        case "SET_SETTINGS": {
            // If vaultTimeout is changing, migrate the master key between storage locations
            if (message.settings.vaultTimeout !== undefined) {
                const generation = vaultGeneration();
                const committed = await commitVaultWrite(generation, async () => {
                    const currentKey = await authStorage.getMasterKey();
                    await settingsStorage.setSettings(message.settings);
                    if (currentKey) await authStorage.setMasterKey(currentKey);
                });
                if (!committed) return { success: false, error: "Vault state changed" };
            } else {
                await settingsStorage.setSettings(message.settings);
            }
            // Update sync alarm if interval changed
            if (message.settings.syncInterval !== undefined) {
                await createAlarm(SYNC_ALARM_NAME, message.settings.syncInterval);
            }
            // Update API URL if server URL changed
            if (message.settings.serverUrl !== undefined) {
                setApiBaseUrl(message.settings.serverUrl);
            }
            // Recolor the toolbar icon if the accent changed
            if (message.settings.accentTheme !== undefined || message.settings.accentCustomColor !== undefined) {
                const updated = await settingsStorage.getSettings();
                updateToolbarIcon(resolveAccentColor(updated.accentTheme, updated.accentCustomColor)).catch(console.error);
            }
            // Reconfigure idle detection interval if vaultTimeout changed
            if (message.settings.vaultTimeout !== undefined) {
                const minuteTimeouts = ["5", "15", "60", "240"] as const;
                if (minuteTimeouts.includes(message.settings.vaultTimeout as typeof minuteTimeouts[number])) {
                    setIdleDetectionInterval(parseInt(message.settings.vaultTimeout) * 60);
                }
            }
            return { success: true };
        }

        case "GET_CUSTOM_MAPPINGS": {
            const mappings = await customMappingsStorage.getMappings();
            return { success: true, data: mappings };
        }

        case "ADD_CUSTOM_MAPPING": {
            try {
                await customMappingsStorage.addMapping(message.mapping);
                return { success: true };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Failed to add mapping",
                };
            }
        }

        case "DELETE_CUSTOM_MAPPING": {
            try {
                await customMappingsStorage.deleteMapping(message.domain);
                return { success: true };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Failed to delete mapping",
                };
            }
        }

        case "CREATE_CODE": {
            try {
                const result = await createCode(message.code);
                // Re-sync to get the new code in the cache
                await syncCodes();
                return { success: true, data: result };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Failed to create code",
                };
            }
        }

        case "UPDATE_CODE": {
            try {
                await updateCode(message.id, message.code);
                // Re-sync to get the updated code in the cache
                await syncCodes();
                return { success: true };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Failed to update code",
                };
            }
        }

        case "DELETE_CODE": {
            try {
                await deleteCode(message.id);
                // Re-sync to remove the code from the cache
                await syncCodes();
                return { success: true };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : "Failed to delete code",
                };
            }
        }

        case "UNLOCK_WITH_PIN": {
            try {
                const res = await unlockWithPin(message.pin);
                if (res.success) {
                    syncCodes().catch((e) => console.error("Sync after PIN unlock failed:", e));
                    return { success: true };
                }
                return { success: false, error: res.error || "Incorrect PIN", lockedOut: res.lockedOut };
            } catch (e) {
                return { success: false, error: e instanceof Error ? e.message : "Failed to unlock" };
            }
        }

        case "SET_PIN": {
            try {
                await setPin(message.pin, message.lockOnRestart);
                return { success: true };
            } catch (e) {
                return { success: false, error: e instanceof Error ? e.message : "Failed to set PIN" };
            }
        }

        case "SET_PIN_LOCK_ON_RESTART": {
            try {
                await setPinLockOnRestart(message.lockOnRestart);
                return { success: true };
            } catch (e) {
                return { success: false, error: e instanceof Error ? e.message : "Failed to update PIN setting" };
            }
        }

        case "ENABLE_BIOMETRIC": {
            if (!isFromExtensionPage(sender)) return { success: false, error: "Not allowed" };
            try {
                const { credentialId, prfSalt, attachment, transports, prfOutput } = message;
                await enableBiometric({ credentialId, prfSalt, attachment, transports }, prfOutput);
                return { success: true };
            } catch (e) {
                return { success: false, error: e instanceof Error ? e.message : "Failed to turn on biometric unlock" };
            }
        }

        case "DISABLE_BIOMETRIC": {
            if (!isFromExtensionPage(sender)) return { success: false, error: "Not allowed" };
            await disableBiometric();
            return { success: true };
        }

        case "UNLOCK_WITH_BIOMETRIC": {
            if (!isFromExtensionPage(sender)) return { success: false, error: "Not allowed" };
            try {
                const res = await unlockWithBiometric(message.prfOutput);
                if (res.success) {
                    syncCodes().catch((e) => console.error("Sync after biometric unlock failed:", e));
                    return { success: true };
                }
                return { success: false, error: res.error || "Biometric unlock failed" };
            } catch (e) {
                return { success: false, error: e instanceof Error ? e.message : "Failed to unlock" };
            }
        }

        case "REMOVE_PIN": {
            try {
                await removePin();
                return { success: true };
            } catch (e) {
                return { success: false, error: e instanceof Error ? e.message : "Failed to remove PIN" };
            }
        }

        case "IS_OWN_CODE": {
            // Answers only yes / no / can't tell, so secrets stay in the background
            return { success: true, data: { matched: await isOwnCode(message.value) } };
        }

        case "REPORT_DETECTION_PROBLEM": {
            // From a content-script prompt offering to report a field Duckey
            // missed, picked wrongly, or kept filling. Once reported, the
            // site isn't asked again.
            await answerSuggestion(senderHostname(sender), "reported");
            await startProblemReport(sender.tab, message.source, sender.frameId);
            return { success: true };
        }

        case "CAN_SUGGEST_REPORT": {
            return { success: true, data: { allowed: await canSuggest(senderHostname(sender)) } };
        }

        case "CLAIM_REPORT_SUGGESTION": {
            return { success: true, data: { allowed: await claimSuggestion(senderHostname(sender)) } };
        }

        case "ANSWER_REPORT_SUGGESTION": {
            await answerSuggestion(senderHostname(sender), message.answer);
            return { success: true };
        }

        case "GET_REPORT_SUGGESTION_STATS": {
            return { success: true, data: { mutedSites: await countMutedSites() } };
        }

        case "RESET_REPORT_SUGGESTIONS": {
            await resetSuggestions();
            return { success: true };
        }

        case "GET_PROBLEM_REPORT": {
            return { success: true, data: await getProblemReport() };
        }

        case "CLAIM_WELCOME_GUIDE": {
            return { success: true, data: { show: await welcomeStorage.claim() } };
        }

        case "SCAN_QR_FROM_PAGE": {
            const result = await scanQRFromPage();
            if (result.success) {
                return { success: true, data: result.data };
            }
            return { success: false, error: result.error || "Failed to scan QR code" };
        }

        default:
            return { success: false, error: "Unknown message type" };
    }
};

// Initialize when the script loads
init();
