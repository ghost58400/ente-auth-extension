/**
 * Options page application component: a sidebar of sections, one shown at a
 * time. The shown section follows the URL hash (#autofill, #lock, ...) so a
 * theme-change reload or a link can land on a given section.
 */
import React, { useEffect, useRef, useState, useMemo } from "react";
import { browser, sendMessage } from "@shared/browser";
import { NEW_ISSUE_URL, REPO_URL, WEBSITE_URL, getReviewUrl } from "@shared/links";
import { applyAccent, useTheme } from "@shared/useTheme";
import { getBuiltInMappings } from "@shared/domain-matcher";
import SITE_NAMES from "../data/site-names.json";
import { biometricLabel, createBiometricCredential, describeBiometricError, isBiometricAvailable } from "@shared/biometric";
import { fieldKey, type RememberedField } from "@shared/remembered-field";
import type { AccentTheme, AuthState, BiometricConfig, Code, CustomDomainMapping, ExtensionSettings, ThemeMode } from "@shared/types";
import { SearchableSelect } from "./SearchableSelect";
import { AccentChooser } from "./AccentPicker";
import { AUTOFILL_QUESTION, AutofillTiles, LockTiles, ModeTiles } from "./controls";

/**
 * Get the extension version from the manifest.
 */
const getExtensionVersion = (): string => {
    try {
        return browser.runtime.getManifest().version;
    } catch {
        return "1.0.0";
    }
};

const WELCOME_URL = browser.runtime.getURL("welcome/index.html");

interface SiteEntry {
    site: string;
    mapping?: CustomDomainMapping;
    fields: RememberedField[];
}

/** Linked codes and remembered fields as one list of sites, newest first */
const groupBySite = (mappings: CustomDomainMapping[], fields: RememberedField[]): SiteEntry[] => {
    const entries = new Map<string, SiteEntry & { latest: number }>();
    const entryFor = (site: string, createdAt: number) => {
        const entry = entries.get(site) ?? { site, fields: [], latest: 0 };
        entry.latest = Math.max(entry.latest, createdAt);
        entries.set(site, entry);
        return entry;
    };
    for (const mapping of mappings) entryFor(mapping.domain, mapping.createdAt).mapping = mapping;
    for (const field of fields) entryFor(field.host, field.createdAt).fields.push(field);
    return [...entries.values()].sort((a, b) => b.latest - a.latest);
};

const fieldLabel = (field: RememberedField): string =>
    field.name ?? field.id ?? field.testId ?? "digit boxes";

const RemoveButton: React.FC<{ label: string; onClick: () => void }> = ({ label, onClick }) => (
    <button className="icon-button danger" onClick={onClick} aria-label={label} title="Remove">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
        </svg>
    </button>
);

type SectionId = "autofill" | "lock" | "sites" | "appearance" | "advanced";

const SECTIONS: { id: SectionId; label: string }[] = [
    { id: "autofill", label: "Autofill" },
    { id: "lock", label: "Security" },
    { id: "sites", label: "Site matching" },
    { id: "appearance", label: "Appearance" },
    { id: "advanced", label: "Advanced" },
];

/** How many built-in sites show before "Show all". */
const BUILTIN_PREVIEW_COUNT = 20;

/** Proper name for a built-in site key, e.g. "github" -> "GitHub". */
const siteDisplayName = (key: string): string =>
    (SITE_NAMES as Record<string, string>)[key] ?? key.charAt(0).toUpperCase() + key.slice(1);

const readHash = (): SectionId | null => {
    const id = window.location.hash.slice(1);
    return SECTIONS.some((s) => s.id === id) ? (id as SectionId) : null;
};

/**
 * "just now", "5 min ago", "3 h ago", "2 days ago".
 */
const formatAgo = (timestamp: number, now: number): string => {
    const minutes = Math.floor((now - timestamp) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.floor(hours / 24);
    return `${days} ${days === 1 ? "day" : "days"} ago`;
};

export const App: React.FC = () => {
    const [settings, setSettings] = useState<ExtensionSettings | null>(null);
    // Follows settings.theme once loaded, so a Mode change applies live and
    // "Match system" keeps tracking the OS
    useTheme(undefined, settings?.theme);
    const [authState, setAuthState] = useState<AuthState | null>(null);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [loggingOut, setLoggingOut] = useState(false);
    const [syncing, setSyncing] = useState(false);
    const [syncError, setSyncError] = useState<string | null>(null);
    const [lastSync, setLastSync] = useState<number | undefined>(undefined);
    const [now, setNow] = useState(Date.now());

    const [hashSection, setHashSection] = useState<SectionId | null>(readHash);
    useEffect(() => {
        const onHash = () => setHashSection(readHash());
        window.addEventListener("hashchange", onHash);
        return () => window.removeEventListener("hashchange", onHash);
    }, []);

    // Keep "synced 2 min ago" current
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30000);
        return () => clearInterval(timer);
    }, []);

    // PIN management state
    const [hasPIN, setHasPIN] = useState(false);
    const [showPinSetup, setShowPinSetup] = useState(false);
    const [pinValue, setPinValue] = useState("");
    const [pinConfirm, setPinConfirm] = useState("");
    const [pinLockOnRestart, setPinLockOnRestart] = useState(true);
    const [pinError, setPinError] = useState<string | null>(null);
    const [pinSaving, setPinSaving] = useState(false);

    // Biometric unlock state
    const [biometric, setBiometric] = useState<BiometricConfig | undefined>(undefined);
    const [biometricAvailable, setBiometricAvailable] = useState(false);
    const [biometricBusy, setBiometricBusy] = useState(false);
    const [biometricError, setBiometricError] = useState<string | null>(null);

    // Domain mappings state
    const [customMappings, setCustomMappings] = useState<CustomDomainMapping[]>([]);
    const [rememberedFields, setRememberedFields] = useState<RememberedField[]>([]);
    const [codes, setCodes] = useState<Code[]>([]);
    const [newMappingDomain, setNewMappingDomain] = useState("");
    const [newMappingIssuer, setNewMappingIssuer] = useState("");
    const [addingMapping, setAddingMapping] = useState(false);
    const [builtInSearch, setBuiltInSearch] = useState("");
    const [expandedBuiltIn, setExpandedBuiltIn] = useState<string | null>(null);
    const [showAllBuiltIn, setShowAllBuiltIn] = useState(false);

    // Sites where "Ask about missed fields" won't ask again
    const [mutedReportSites, setMutedReportSites] = useState(0);
    const [showReportDetails, setShowReportDetails] = useState(false);
    useEffect(() => {
        sendMessage<{ success: boolean; data?: { mutedSites: number } }>({ type: "GET_REPORT_SUGGESTION_STATS" })
            .then((res) => setMutedReportSites(res?.data?.mutedSites ?? 0))
            .catch(() => {});
    }, []);
    const resetReportSuggestions = () => {
        sendMessage({ type: "RESET_REPORT_SUGGESTIONS" })
            .then(() => setMutedReportSites(0))
            .catch(() => {});
    };

    // Load settings, auth state, and mappings on mount
    useEffect(() => {
        const loadData = async () => {
            try {
                const [settingsResponse, authResponse, mappingsResponse, fieldsResponse, codesResponse] = await Promise.all([
                    sendMessage<{ success: boolean; data?: ExtensionSettings }>({
                        type: "GET_SETTINGS",
                    }),
                    sendMessage<{ success: boolean; data?: AuthState }>({
                        type: "GET_AUTH_STATE",
                    }),
                    sendMessage<{ success: boolean; data?: CustomDomainMapping[] }>({
                        type: "GET_CUSTOM_MAPPINGS",
                    }),
                    sendMessage<{ success: boolean; data?: RememberedField[] }>({
                        type: "GET_REMEMBERED_FIELDS",
                    }),
                    sendMessage<{ success: boolean; data?: { codes: Code[]; lastSync?: number } }>({
                        type: "GET_CODES",
                    }),
                ]);

                if (settingsResponse.success && settingsResponse.data) {
                    setSettings(settingsResponse.data);
                }
                if (authResponse.success && authResponse.data) {
                    setAuthState(authResponse.data);
                    setHasPIN(!!authResponse.data.hasPIN);
                    setBiometric(authResponse.data.biometric);
                    if (authResponse.data.pinLockOnRestart !== undefined) {
                        setPinLockOnRestart(authResponse.data.pinLockOnRestart);
                    }
                }
                if (mappingsResponse.success && mappingsResponse.data) {
                    setCustomMappings(mappingsResponse.data);
                }
                if (fieldsResponse.success && fieldsResponse.data) {
                    setRememberedFields(fieldsResponse.data);
                }
                if (codesResponse.success && codesResponse.data?.codes) {
                    setCodes(codesResponse.data.codes);
                    setLastSync(codesResponse.data.lastSync);
                }
            } catch (e) {
                console.error("Failed to load data:", e);
            }
        };

        loadData();
        isBiometricAvailable().then(setBiometricAvailable).catch(() => setBiometricAvailable(false));
    }, []);

    // Turn on biometric unlock: create a credential (device, security key or phone) and wrap the master key with its PRF output
    const handleEnableBiometric = async () => {
        setBiometricError(null);
        setBiometricBusy(true);
        try {
            const { prfOutput, ...config } = await createBiometricCredential(authState?.email ?? "");
            const res = await sendMessage<{ success: boolean; error?: string }>({
                type: "ENABLE_BIOMETRIC",
                ...config,
                prfOutput,
            });
            if (res.success) {
                setBiometric(config);
            } else {
                setBiometricError(res.error || `Couldn't turn on ${biometricLabel(config)}`);
            }
        } catch (e) {
            setBiometricError(describeBiometricError(e));
        } finally {
            setBiometricBusy(false);
        }
    };

    const handleDisableBiometric = async () => {
        setBiometricError(null);
        const res = await sendMessage<{ success: boolean; error?: string }>({ type: "DISABLE_BIOMETRIC" });
        if (res.success) {
            setBiometric(undefined);
        } else {
            setBiometricError(res.error || `Couldn't turn off ${biometricLabel(biometric)}`);
        }
    };

    // Handle logout
    const handleLogout = async () => {
        setLoggingOut(true);
        try {
            await sendMessage({ type: "LOGOUT" });
            // Nothing on this page is useful logged out (it would show cleared
            // account data), so reuse the tab for logging back in
            window.location.replace(browser.runtime.getURL("login/index.html"));
        } catch (e) {
            console.error("Failed to logout:", e);
            setLoggingOut(false);
        }
    };

    // Handle manual sync
    const handleSync = async () => {
        setSyncing(true);
        setSyncError(null);
        try {
            const res = await sendMessage<{ success: boolean; error?: string }>({ type: "SYNC_CODES" });
            if (res && !res.success) {
                setSyncError(res.error || "Sync failed");
            } else {
                setLastSync(Date.now());
                setNow(Date.now());
            }
        } catch (e) {
            console.error("Failed to sync:", e);
            setSyncError(e instanceof Error ? e.message : "Sync failed");
        } finally {
            setSyncing(false);
        }
    };

    // Save settings
    const saveSettings = async (newSettings: Partial<ExtensionSettings>) => {
        setSaving(true);
        setSaved(false);
        setError(null);

        try {
            const response = await sendMessage<{
                success: boolean;
                error?: string;
            }>({
                type: "SET_SETTINGS",
                settings: newSettings,
            });

            if (response.success) {
                setSettings((prev) =>
                    prev ? { ...prev, ...newSettings } : null
                );
                setSaved(true);
                setTimeout(() => setSaved(false), 2000);
            } else {
                setError(response.error || "Couldn't save settings");
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : "Couldn't save settings");
        } finally {
            setSaving(false);
        }
    };

    // Handle toggle change
    const handleToggle = (key: keyof ExtensionSettings) => {
        if (!settings) return;
        const newValue = !settings[key];
        saveSettings({ [key]: newValue });
    };

    // useTheme follows settings.theme, so saving applies it without a reload
    const handleThemeChange = (theme: ThemeMode) => {
        if (settings?.theme === theme) return;
        saveSettings({ theme });
    };

    // Apply accent changes live; save after the user pauses (the color
    // picker fires continuously while dragging)
    const accentSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const handleAccentChange = (accentTheme: AccentTheme, accentCustomColor: string) => {
        applyAccent(accentTheme, accentCustomColor);
        setSettings((prev) => (prev ? { ...prev, accentTheme, accentCustomColor } : null));
        clearTimeout(accentSaveTimer.current);
        accentSaveTimer.current = setTimeout(() => {
            saveSettings({ accentTheme, accentCustomColor });
        }, 400);
    };

    // Add custom mapping
    const handleAddMapping = async () => {
        if (!newMappingDomain.trim() || !newMappingIssuer) return;

        setAddingMapping(true);
        try {
            const response = await sendMessage<{ success: boolean; error?: string }>({
                type: "ADD_CUSTOM_MAPPING",
                mapping: {
                    domain: newMappingDomain.trim().toLowerCase(),
                    issuer: newMappingIssuer,
                },
            });

            if (response.success) {
                // Refresh mappings list
                const mappingsResponse = await sendMessage<{
                    success: boolean;
                    data?: CustomDomainMapping[];
                }>({ type: "GET_CUSTOM_MAPPINGS" });

                if (mappingsResponse.success && mappingsResponse.data) {
                    setCustomMappings(mappingsResponse.data);
                }

                setNewMappingDomain("");
                setNewMappingIssuer("");
            } else {
                setError(response.error || "Couldn't add the site");
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : "Couldn't add the site");
        } finally {
            setAddingMapping(false);
        }
    };

    // Delete custom mapping
    const handleDeleteMapping = async (domain: string) => {
        try {
            const response = await sendMessage<{ success: boolean; error?: string }>({
                type: "DELETE_CUSTOM_MAPPING",
                domain,
            });

            if (response.success) {
                setCustomMappings((prev) =>
                    prev.filter((m) => m.domain.toLowerCase() !== domain.toLowerCase())
                );
            } else {
                setError(response.error || "Couldn't remove the site");
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : "Couldn't remove the site");
        }
    };

    // Forget a remembered field
    const handleDeleteField = async (field: RememberedField) => {
        const key = fieldKey(field);
        try {
            const response = await sendMessage<{ success: boolean; error?: string }>({
                type: "DELETE_REMEMBERED_FIELD",
                host: field.host,
                key,
            });
            if (response.success) {
                setRememberedFields((prev) => prev.filter((f) => f.host !== field.host || fieldKey(f) !== key));
            } else {
                setError(response.error || "Couldn't remove the field");
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : "Couldn't remove the field");
        }
    };

    const siteEntries = groupBySite(customMappings, rememberedFields);

    const openPinSetup = () => {
        setPinValue("");
        setPinConfirm("");
        setPinError(null);
        setShowPinSetup(true);
    };

    const handleSavePin = async () => {
        setPinError(null);
        if (pinValue.length < 4) {
            setPinError("PIN must be at least 4 digits");
            return;
        }
        if (pinValue !== pinConfirm) {
            setPinError("PINs don't match");
            return;
        }
        setPinSaving(true);
        try {
            const res = await sendMessage<{ success: boolean; error?: string }>({
                type: "SET_PIN",
                pin: pinValue,
                lockOnRestart: pinLockOnRestart,
            });
            if (res.success) {
                setHasPIN(true);
                setShowPinSetup(false);
                setPinValue("");
                setPinConfirm("");
            } else {
                setPinError(res.error || "Couldn't set the PIN");
            }
        } finally {
            setPinSaving(false);
        }
    };

    const handlePinLockOnRestart = async (newVal: boolean) => {
        setPinLockOnRestart(newVal);
        const res = await sendMessage<{ success: boolean; error?: string }>({
            type: "SET_PIN_LOCK_ON_RESTART",
            lockOnRestart: newVal,
        });
        if (res && !res.success) {
            setPinLockOnRestart(!newVal);
        }
    };

    // Filter built-in mappings based on search
    const builtInMappings = getBuiltInMappings();
    const filteredBuiltInMappings = useMemo(() => {
        const entries = Object.entries(builtInMappings);
        if (!builtInSearch.trim()) return entries;

        const query = builtInSearch.toLowerCase().trim();
        return entries.filter(([issuer, domains]) => {
            return (
                issuer.includes(query) ||
                siteDisplayName(issuer).toLowerCase().includes(query) ||
                domains.some((d) => d.includes(query))
            );
        });
    }, [builtInMappings, builtInSearch]);

    // Get unique issuers from codes for dropdown
    const uniqueIssuers = useMemo(() => {
        const issuers = new Set<string>();
        codes.forEach((code) => issuers.add(code.issuer));
        return Array.from(issuers).sort((a, b) => a.localeCompare(b));
    }, [codes]);

    if (!settings) {
        return (
            <div className="loading">Loading settings...</div>
        );
    }

    const isLoggedIn = !!authState?.isLoggedIn;
    const section: SectionId = hashSection ?? SECTIONS[0]!.id;
    // Once set up, name what was set up; before, the device's own authenticator (if any) or a security key
    const bioLabel = biometricLabel(biometric);
    const bioTitle = biometric
        ? bioLabel.charAt(0).toUpperCase() + bioLabel.slice(1)
        : bioLabel === "security key"
          ? "Security key"
          : `${bioLabel} or security key`;
    const syncMinutes = settings.syncInterval;

    const navItem = (s: { id: SectionId; label: string }) => (
        <a
            key={s.id}
            href={`#${s.id}`}
            className={`nav-item${section === s.id ? " active" : ""}`}
            aria-current={section === s.id ? "page" : undefined}
        >
            {s.label}
        </a>
    );

    return (
        <div className="options-layout">
            <nav className="options-nav" aria-label="Settings sections">
                <div className="nav-brand">
                    <Logo />
                    <span>Duckey</span>
                </div>
                <div className="nav-items">{SECTIONS.map(navItem)}</div>
                <div className="nav-bottom">
                    <div className="nav-links">
                        <NavLink href={WELCOME_URL} label="Getting started guide" icon={<path d="M4 5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2V5zM4 19a2 2 0 0 1 2-2h12" />} />
                        <NavLink href={NEW_ISSUE_URL} label="Report an issue" icon={<path d="M12 8v5M12 16.5v.5M10.3 3.9L2.6 17.3A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.7L13.7 3.9a2 2 0 0 0-3.4 0z" />} />
                        <NavLink href={WEBSITE_URL} label="Website" icon={<><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z" /></>} />
                        <NavLink href={REPO_URL} label="GitHub" icon={<path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22" />} />
                        <NavLink href={getReviewUrl()} label="Leave a review" icon={<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z" />} />
                    </div>
                    <div className="nav-version">Duckey v{getExtensionVersion()}</div>
                </div>
            </nav>

            <div className="options-body">
            <header className="options-topbar">
                {isLoggedIn && (
                    <AccountMenu
                        email={authState?.email || "Unknown"}
                        syncedText={lastSync ? `Synced ${formatAgo(lastSync, now)}` : "Not synced yet"}
                        syncNote={`Codes sync every ${syncMinutes} ${syncMinutes === 1 ? "minute" : "minutes"} while Duckey is unlocked.`}
                        syncing={syncing}
                        syncError={syncError}
                        loggingOut={loggingOut}
                        onSync={() => handleSync().catch(console.error)}
                        onLogout={() => handleLogout().catch(console.error)}
                    />
                )}
            </header>

            <main className="options-main">

                {section === "autofill" && (
                    <Section title="Autofill" description="How Duckey fills 2FA codes on sites.">
                        <Card>
                            <div className="card-header">
                                <h2>{AUTOFILL_QUESTION}</h2>
                            </div>
                            <AutofillTiles
                                fillForMe={settings.autoFillSingleMatch}
                                onChange={(fillForMe) => saveSettings({ autoFillSingleMatch: fillForMe })}
                            />
                        </Card>
                        <Card>
                            <Row
                                title="Submit after filling"
                                description="Signs you in without a final click, whether Duckey fills the code or you pick it. Turn off to check the site first."
                            >
                                <Switch
                                    label="Submit after filling"
                                    checked={settings.autoSubmit}
                                    onChange={() => handleToggle("autoSubmit")}
                                />
                            </Row>
                            <Row
                                title="Match codes by name"
                                description="Also match a code to a site with the same name. When off, only built-in sites, sites you add and exact domain names match."
                            >
                                <Switch
                                    label="Match codes by name"
                                    checked={settings.matchByName}
                                    onChange={() => handleToggle("matchByName")}
                                />
                            </Row>
                            <Row
                                title="Only use sites I added"
                                description="On other sites, codes stay in the toolbar popup until you pick one with “Remember for this site”."
                            >
                                <Switch
                                    label="Only use sites I added"
                                    checked={settings.addedSitesOnly}
                                    onChange={() => handleToggle("addedSitesOnly")}
                                />
                            </Row>
                            <Row title="Show autofill icon in code fields" description="Click it to pick a code.">
                                <Switch
                                    label="Show autofill icon in code fields"
                                    checked={settings.showAutofillIcon}
                                    onChange={() => handleToggle("showAutofillIcon")}
                                />
                            </Row>
                        </Card>
                    </Section>
                )}

                {section === "lock" && (
                    <Section
                        title="Security"
                        description="When Duckey locks, quicker ways to unlock it, and hiding codes. Your Ente password always works."
                    >
                        <Card>
                            <div className="card-header">
                                <h2>Lock automatically</h2>
                            </div>
                            <LockTiles value={settings.vaultTimeout} onChange={(vaultTimeout) => saveSettings({ vaultTimeout })} />
                        </Card>

                        <h2 className="subsection-title">Quicker ways to unlock</h2>
                        <div className="method-grid">
                            <MethodCard
                                title="PIN"
                                on={hasPIN}
                                icon={<path d="M5 10h14v10H5zM8 10V7a4 4 0 0 1 8 0v3M9 15h.01M12 15h.01M15 15h.01" />}
                                description="4–8 digits instead of your Ente password. Stored only on this device, never sent to Ente."
                            >
                                {!authState?.isUnlocked ? (
                                    <p className="method-note">Unlock Duckey to set up or change a PIN.</p>
                                ) : showPinSetup ? (
                                    <div className="method-form">
                                        <input
                                            type="password"
                                            inputMode="numeric"
                                            className="form-input"
                                            placeholder="PIN (4–8 digits)"
                                            aria-label="PIN"
                                            value={pinValue}
                                            onChange={(e) => setPinValue(e.target.value.replace(/\D/g, "").slice(0, 8))}
                                            autoFocus
                                            autoComplete="new-password"
                                        />
                                        <input
                                            type="password"
                                            inputMode="numeric"
                                            className="form-input"
                                            placeholder="Confirm PIN"
                                            aria-label="Confirm PIN"
                                            value={pinConfirm}
                                            onChange={(e) => setPinConfirm(e.target.value.replace(/\D/g, "").slice(0, 8))}
                                            autoComplete="new-password"
                                        />
                                        {pinError && <p className="method-error">{pinError}</p>}
                                    </div>
                                ) : (
                                    settings.vaultTimeout === "never" &&
                                    hasPIN && (
                                        <p className="method-note">
                                            Lock automatically is Never, so the PIN is only asked for after you lock from the popup.
                                        </p>
                                    )
                                )}
                                {authState?.isUnlocked && (hasPIN || showPinSetup) && (
                                    <label className="method-option">
                                        <span>
                                            Ask for your Ente password after a browser restart
                                            <span className="method-option-hint">Recommended. The PIN then only works until you close the browser.</span>
                                        </span>
                                        <Switch
                                            label="Ask for your Ente password after a browser restart"
                                            checked={pinLockOnRestart}
                                            onChange={() =>
                                                // While the form is open the choice is saved with the PIN
                                                showPinSetup
                                                    ? setPinLockOnRestart(!pinLockOnRestart)
                                                    : handlePinLockOnRestart(!pinLockOnRestart).catch(console.error)
                                            }
                                        />
                                    </label>
                                )}
                                {authState?.isUnlocked && (
                                    <div className="method-actions">
                                        {showPinSetup ? (
                                            <>
                                                <button className="cancel-button" onClick={() => setShowPinSetup(false)}>
                                                    Cancel
                                                </button>
                                                <button className="primary-button" disabled={pinSaving} onClick={handleSavePin}>
                                                    {pinSaving ? "Saving..." : "Save PIN"}
                                                </button>
                                            </>
                                        ) : hasPIN ? (
                                            <>
                                                <button
                                                    className="danger-button"
                                                    onClick={async () => {
                                                        await sendMessage({ type: "REMOVE_PIN" });
                                                        setHasPIN(false);
                                                    }}
                                                >
                                                    Turn off
                                                </button>
                                                <button className="secondary-button" onClick={openPinSetup}>
                                                    Change PIN
                                                </button>
                                            </>
                                        ) : (
                                            <button className="primary-button" onClick={openPinSetup}>
                                                Set up PIN
                                            </button>
                                        )}
                                    </div>
                                )}
                            </MethodCard>

                            <MethodCard
                                title={bioTitle}
                                on={!!biometric}
                                icon={<path d="M12 11v3M8.5 8.5a5 5 0 0 1 8.5 3.5c0 2.5-.5 4.5-1.5 6.5M7 12a5 5 0 0 1 .4-2M7 15c0 1.5-.3 3-1 4.5M12 7a5 5 0 0 0-1 .1M12 14c0 2.5-.6 4.6-1.8 6.5M4 9.5a8.5 8.5 0 0 1 15.5-3" />}
                                description="Uses this device's sign-in, a security key or your phone. Your key never leaves your device and is never sent to Ente."
                            >
                                {/* Turning on needs the unlocked master key; turning off doesn't */}
                                {!biometric && !authState?.isUnlocked && (
                                    <p className="method-note">Unlock Duckey to set it up.</p>
                                )}
                                {!biometric && authState?.isUnlocked && !biometricAvailable && (
                                    <p className="method-note">Not available in this browser or on this device.</p>
                                )}
                                {!biometric && authState?.isUnlocked && biometricAvailable && (
                                    <p className="method-note">
                                        Your browser lets you choose {bioLabel === "security key" ? "a security key or your phone" : `${bioLabel}, a security key or your phone`}. It may ask you to confirm twice while setting up. Security keys need a PIN or fingerprint.
                                    </p>
                                )}
                                {biometricError && <p className="method-error">{biometricError}</p>}
                                {(biometric || (authState?.isUnlocked && biometricAvailable)) && (
                                    <div className="method-actions">
                                        {biometric ? (
                                            <button
                                                className="danger-button"
                                                onClick={() => handleDisableBiometric().catch(console.error)}
                                            >
                                                Turn off
                                            </button>
                                        ) : (
                                            <button
                                                className="primary-button"
                                                disabled={biometricBusy}
                                                onClick={() => handleEnableBiometric().catch(console.error)}
                                            >
                                                {biometricBusy ? "Waiting for your authenticator..." : "Set up"}
                                            </button>
                                        )}
                                    </div>
                                )}
                            </MethodCard>
                        </div>

                        <h2 className="subsection-title">While unlocked</h2>
                        <Card>
                            <Row
                                title="Hide codes"
                                description="Shows dots instead of codes in the toolbar popup and in the list on sign-in pages. Click a code to copy or fill it without showing it, or use the eye icon to show it for 10 seconds."
                            >
                                <Switch
                                    label="Hide codes"
                                    checked={settings.hideCodes}
                                    onChange={() => handleToggle("hideCodes")}
                                />
                            </Row>
                        </Card>
                    </Section>
                )}

                {section === "sites" && (
                    <Section
                        title="Site matching"
                        description="Tell Duckey which code belongs to a site when it can't work it out. A domain covers its subdomains too. Code fields you had Duckey remember are listed here as well."
                    >
                        <Card>
                            <div className="card-header">
                                <h2>
                                    Your sites
                                    {siteEntries.length > 0 && <span className="count-pill">{siteEntries.length}</span>}
                                </h2>
                            </div>
                            <form
                                className="add-site-row"
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    handleAddMapping().catch(console.error);
                                }}
                            >
                                <input
                                    type="text"
                                    placeholder="Site, like mycompany.okta.com"
                                    aria-label="Site"
                                    value={newMappingDomain}
                                    onChange={(e) => setNewMappingDomain(e.target.value)}
                                    className="form-input"
                                />
                                <svg className="add-site-arrow" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                    <path d="M5 12h14M13 6l6 6-6 6" />
                                </svg>
                                <SearchableSelect
                                    options={uniqueIssuers}
                                    value={newMappingIssuer}
                                    onChange={setNewMappingIssuer}
                                    placeholder="Choose a code"
                                />
                                <button
                                    type="submit"
                                    className="primary-button"
                                    disabled={addingMapping || !newMappingDomain.trim() || !newMappingIssuer}
                                >
                                    {addingMapping ? "Adding..." : "Add"}
                                </button>
                            </form>

                            {siteEntries.length === 0 ? (
                                <p className="empty-state">
                                    None yet. Add a site here when Duckey suggests the wrong code there, or none.
                                    If Duckey misses a code field, right-click it, choose <em>Fill code with Duckey</em>{" "}
                                    and tick <em>Always use this field</em>.
                                </p>
                            ) : (
                                <ul className="site-list">
                                    {siteEntries.map(({ site, mapping, fields }) => (
                                        <li key={site} className="site-entry">
                                            <div className="site-item">
                                                <span className="site-item-initial" aria-hidden="true">
                                                    {site.charAt(0).toUpperCase()}
                                                </span>
                                                <span className="site-item-domain">{site}</span>
                                                {mapping && (
                                                    <>
                                                        <svg className="site-item-arrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                                            <path d="M5 12h14M13 6l6 6-6 6" />
                                                        </svg>
                                                        <span className="site-item-issuer">{mapping.issuer}</span>
                                                        <RemoveButton
                                                            label={`Remove ${mapping.domain}`}
                                                            onClick={() => handleDeleteMapping(mapping.domain)}
                                                        />
                                                    </>
                                                )}
                                            </div>
                                            {fields.map((field) => (
                                                <div key={fieldKey(field)} className="site-field">
                                                    <span className="site-field-text">
                                                        Remembered field{" "}
                                                        <code>{fieldLabel(field)}</code>
                                                    </span>
                                                    <RemoveButton
                                                        label={`Forget field ${fieldLabel(field)} on ${site}`}
                                                        onClick={() => handleDeleteField(field)}
                                                    />
                                                </div>
                                            ))}
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </Card>

                        <Card>
                            <div className="card-header">
                                <div>
                                    <h2>
                                        Built-in sites
                                        <span className="count-pill">{Object.keys(builtInMappings).length}</span>
                                    </h2>
                                    <p className="card-header-description">Duckey already knows these. Your sites take priority.</p>
                                </div>
                                <input
                                    type="search"
                                    placeholder="Search"
                                    aria-label="Search built-in sites"
                                    value={builtInSearch}
                                    onChange={(e) => setBuiltInSearch(e.target.value)}
                                    className="form-input builtin-search"
                                />
                            </div>
                            {(() => {
                                const searching = builtInSearch.trim() !== "";
                                const visible =
                                    searching || showAllBuiltIn
                                        ? filteredBuiltInMappings
                                        : filteredBuiltInMappings.slice(0, BUILTIN_PREVIEW_COUNT);
                                const hidden = filteredBuiltInMappings.length - visible.length;
                                return (
                                    <>
                                        {visible.length > 0 ? (
                                            <ul className="builtin-list">
                                                {visible.map(([issuer, domains]) => {
                                                    const isExpanded = expandedBuiltIn === issuer;
                                                    const expandable = domains.length > 2 || domains.join(", ").length > 30;
                                                    const content = (
                                                        <>
                                                            <span className="builtin-name">{siteDisplayName(issuer)}</span>
                                                            <span className="builtin-domains">{domains.join(", ")}</span>
                                                            {expandable && (
                                                                <svg className="builtin-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                                    <path d="M6 9l6 6 6-6" />
                                                                </svg>
                                                            )}
                                                        </>
                                                    );
                                                    return (
                                                        <li key={issuer} className={`builtin-row${isExpanded ? " expanded" : ""}`}>
                                                            {expandable ? (
                                                                <button
                                                                    className="builtin-row-main"
                                                                    onClick={() => setExpandedBuiltIn(isExpanded ? null : issuer)}
                                                                    aria-expanded={isExpanded}
                                                                >
                                                                    {content}
                                                                </button>
                                                            ) : (
                                                                <div className="builtin-row-main">{content}</div>
                                                            )}
                                                        </li>
                                                    );
                                                })}
                                            </ul>
                                        ) : (
                                            <p className="empty-state">No matches.</p>
                                        )}
                                        {!searching && (hidden > 0 || showAllBuiltIn) && (
                                            <div className="builtin-footer">
                                                <button className="link-button" onClick={() => setShowAllBuiltIn(!showAllBuiltIn)}>
                                                    {showAllBuiltIn ? "Show fewer" : `Show all ${filteredBuiltInMappings.length}`}
                                                </button>
                                            </div>
                                        )}
                                    </>
                                );
                            })()}
                        </Card>
                    </Section>
                )}

                {section === "appearance" && (
                    <Section title="Appearance" description="Applies to the popup, the autofill list on sites and this page.">
                        <Card>
                            <div className="card-header">
                                <h2>Mode</h2>
                            </div>
                            <ModeTiles value={settings.theme} onChange={handleThemeChange} />
                        </Card>
                        <Card>
                            <div className="card-header">
                                <h2>Accent color</h2>
                            </div>
                            <AccentChooser
                                accent={settings.accentTheme}
                                customColor={settings.accentCustomColor}
                                onChange={handleAccentChange}
                            />
                        </Card>
                    </Section>
                )}

                {section === "advanced" && (
                    <Section title="Advanced">
                        <Card>
                            <Row
                                title="Ask about missed fields"
                                description="Asks when Duckey seems to miss a code field or pick the wrong one, so you can have it remembered or report it. It checks on your device and sends nothing unless you report."
                            >
                                <Switch
                                    label="Ask about missed fields"
                                    checked={settings.suggestDetectionReports}
                                    onChange={() => handleToggle("suggestDetectionReports")}
                                />
                            </Row>
                            <div className="row-extra">
                                <button
                                    className="link-button"
                                    onClick={() => setShowReportDetails(!showReportDetails)}
                                    aria-expanded={showReportDetails}
                                >
                                    {showReportDetails ? "Hide details" : "Learn more"}
                                </button>
                                {showReportDetails && (
                                    <p className="row-note">
                                        It asks at most 3 times a day. Once you answer, it waits a week before asking on
                                        that site again, or never after you report or choose "Don't ask on this site".
                                    </p>
                                )}
                                {mutedReportSites > 0 && (
                                    <p className="row-note inline">
                                        Muted on {mutedReportSites} {mutedReportSites === 1 ? "site" : "sites"}.
                                        <button className="link-button" onClick={resetReportSuggestions}>
                                            Ask again everywhere
                                        </button>
                                    </p>
                                )}
                            </div>
                        </Card>

                        <h2 className="subsection-title">Self-hosted server</h2>
                        <Card>
                            <Row
                                stacked
                                title="Server URL"
                                description="Leave empty to use Ente Cloud."
                                htmlFor="server-url"
                            >
                                <input
                                    id="server-url"
                                    type="url"
                                    className="form-input"
                                    placeholder="https://api.ente.io"
                                    value={settings.serverUrl || ""}
                                    onChange={(e) => {
                                        const newUrl = e.target.value;
                                        setSettings((prev) => (prev ? { ...prev, serverUrl: newUrl } : null));
                                    }}
                                    onBlur={() => saveSettings({ serverUrl: settings.serverUrl || "" })}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") saveSettings({ serverUrl: settings.serverUrl || "" });
                                    }}
                                />
                            </Row>
                            <Row
                                stacked
                                title="Accounts app URL"
                                description="Used for passkeys. Leave empty to use the one your server provides."
                                htmlFor="accounts-url"
                            >
                                <input
                                    id="accounts-url"
                                    type="url"
                                    className="form-input"
                                    placeholder="Provided by your server"
                                    value={settings.accountsUrl || ""}
                                    onChange={(e) => {
                                        const newUrl = e.target.value;
                                        setSettings((prev) => (prev ? { ...prev, accountsUrl: newUrl } : null));
                                    }}
                                    onBlur={() => saveSettings({ accountsUrl: settings.accountsUrl || "" })}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") saveSettings({ accountsUrl: settings.accountsUrl || "" });
                                    }}
                                />
                            </Row>
                        </Card>
                    </Section>
                )}
            </main>
            </div>

            <div className="status-toast" role="status" aria-live="polite">
                {error ? (
                    <span className="error">{error}</span>
                ) : saving ? (
                    <span className="saving">Saving...</span>
                ) : saved ? (
                    <span className="saved">Saved</span>
                ) : null}
            </div>
        </div>
    );
};

const Section: React.FC<{ title: string; description?: string; children: React.ReactNode }> = ({
    title,
    description,
    children,
}) => (
    <section className="settings-section">
        <header className="section-header">
            <h1>{title}</h1>
            {description && <p>{description}</p>}
        </header>
        {children}
    </section>
);

const Card: React.FC<{ children: React.ReactNode }> = ({ children }) => <div className="settings-card">{children}</div>;

const Row: React.FC<{
    title: string;
    description?: string;
    badge?: string;
    htmlFor?: string;
    stacked?: boolean;
    sub?: boolean;
    children?: React.ReactNode;
}> = ({ title, description, badge, htmlFor, stacked, sub, children }) => (
    <div className={`setting-row${stacked ? " stacked" : ""}${sub ? " sub" : ""}`}>
        <div className="setting-info">
            <div className="setting-title">
                {htmlFor ? <label htmlFor={htmlFor}>{title}</label> : <span>{title}</span>}
                {badge && <span className="badge">{badge}</span>}
            </div>
            {description && <p>{description}</p>}
        </div>
        {children && <div className="setting-control">{children}</div>}
    </div>
);

const Switch: React.FC<{ label: string; checked: boolean; onChange: () => void }> = ({ label, checked, onChange }) => (
    <label className="toggle">
        <input type="checkbox" role="switch" aria-label={label} checked={checked} onChange={onChange} />
        <span className="toggle-slider" aria-hidden="true"></span>
    </label>
);

/**
 * Account button at the top right. Opens a dropdown with who you're logged
 * in as, Sync now (an info icon explains automatic sync) and Log out.
 */
const AccountMenu: React.FC<{
    email: string;
    syncedText: string;
    syncNote: string;
    syncing: boolean;
    syncError: string | null;
    loggingOut: boolean;
    onSync: () => void;
    onLogout: () => void;
}> = ({ email, syncedText, syncNote, syncing, syncError, loggingOut, onSync, onLogout }) => {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const onDown = (e: MouseEvent) => {
            if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") setOpen(false);
        };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("mousedown", onDown);
            document.removeEventListener("keydown", onKey);
        };
    }, [open]);

    const initial = email.charAt(0).toUpperCase() || "?";

    return (
        <div className="account-menu" ref={ref}>
            <button
                className="account-button"
                onClick={() => setOpen(!open)}
                aria-expanded={open}
                aria-haspopup="true"
                aria-controls="account-dropdown"
            >
                <span className="account-avatar" aria-hidden="true">{initial}</span>
                <span className="account-button-email">{email}</span>
                <svg className="account-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M6 9l6 6 6-6" />
                </svg>
            </button>
            {open && (
                <div className="account-dropdown" id="account-dropdown">
                    <div className="account-dropdown-header">
                        <span className="account-avatar large" aria-hidden="true">{initial}</span>
                        <span className="account-dropdown-who">
                            <span className="account-dropdown-label">Logged in as</span>
                            <span className="account-dropdown-email">{email}</span>
                        </span>
                    </div>
                    <div className="account-dropdown-row">
                        <button className="account-dropdown-item" onClick={onSync} disabled={syncing}>
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                <path d="M20 11a8 8 0 0 0-14.9-3.5M4 4v4h4M4 13a8 8 0 0 0 14.9 3.5M20 20v-4h-4" />
                            </svg>
                            <span className="account-dropdown-item-text">
                                {syncing ? "Syncing..." : "Sync now"}
                                <span className="account-dropdown-sub">{syncedText}</span>
                            </span>
                        </button>
                        <span className="info-tip" tabIndex={0} role="img" aria-label={syncNote} data-tip={syncNote}>
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                <circle cx="12" cy="12" r="9" />
                                <path d="M12 11v5M12 8v.5" />
                            </svg>
                        </span>
                    </div>
                    {syncError && <p className="account-dropdown-error">{syncError}</p>}
                    <div className="account-dropdown-divider" />
                    <button className="account-dropdown-item danger" onClick={onLogout} disabled={loggingOut}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                            <path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H4" />
                        </svg>
                        {loggingOut ? "Logging out..." : "Log out"}
                    </button>
                </div>
            )}
        </div>
    );
};

const NavLink: React.FC<{ href: string; label: string; icon: React.ReactNode }> = ({ href, label, icon }) => (
    <a className="nav-link" href={href} target="_blank" rel="noopener noreferrer">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
            {icon}
        </svg>
        {label}
    </a>
);

/**
 * A card for one unlock method: icon, name and On badge, a description, then
 * whatever controls the method needs, with its buttons kept at the bottom.
 */
const MethodCard: React.FC<{
    title: string;
    on: boolean;
    icon: React.ReactNode;
    description: string;
    children?: React.ReactNode;
}> = ({ title, on, icon, description, children }) => (
    <div className="settings-card method-card">
        <div className="method-header">
            <span className="method-icon" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    {icon}
                </svg>
            </span>
            <h3>{title}</h3>
            {on && <span className="badge">On</span>}
        </div>
        <p className="method-description">{description}</p>
        {children}
    </div>
);

// Logo component - Duckey duck-key mark
const Logo: React.FC = () => (
    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect width="24" height="24" rx="5.25" style={{ fill: "var(--accent)" }} />
        <path d="M6.75 10.5C4.13 9.94 1.69 10.5 1.69 12C1.69 13.5 4.13 14.06 6.75 13.5Z" fill="#F7A325" />
        <path d="M11.25 10.31H21A.75.75 0 0 1 21.75 11.06V12.56A.75.75 0 0 1 21 13.31H20.25V15.75A.56.56 0 0 1 19.69 16.31H18.56A.56.56 0 0 1 18 15.75V13.31H16.88V14.81A.56.56 0 0 1 16.31 15.38H15.19A.56.56 0 0 1 14.63 14.81V13.31H11.25Z" fill="#FFF6E0" />
        <circle cx="9" cy="11.81" r="5.06" fill="#FFF6E0" />
        <circle cx="9.38" cy="10.31" r="0.94" fill="#0A5048" />
    </svg>
);
