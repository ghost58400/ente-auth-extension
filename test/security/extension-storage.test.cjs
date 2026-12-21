const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createLoader } = require("./load-typescript.cjs");

// A Map-backed stand-in for the extension's IndexedDB
const fakeDb = ({ broken = false } = {}) => {
    const data = new Map();
    const guard = () => {
        if (broken) throw new Error("IndexedDB unavailable");
    };
    return {
        data,
        extensionDb: {
            get: async (key) => (guard(), data.get(key)),
            set: async (key, value) => (guard(), void data.set(key, value)),
            remove: async (keys) => {
                guard();
                for (const key of [].concat(keys)) data.delete(key);
            },
            keys: async () => (guard(), [...data.keys()]),
            clear: async () => (guard(), data.clear()),
            addMissing: async (entries) => {
                guard();
                for (const [key, value] of Object.entries(entries)) if (!data.has(key)) data.set(key, value);
            },
        },
    };
};

// storage.local and storage.session as the browser exposes them
const fakeBrowser = (localItems = {}) => {
    const local = new Map(Object.entries(localItems));
    const session = new Map();
    const area = (map) => ({
        get: async (key) =>
            key === null ? Object.fromEntries(map) : map.has(key) ? { [key]: map.get(key) } : {},
        set: async (items) => {
            for (const [key, value] of Object.entries(items)) map.set(key, value);
        },
        remove: async (keys) => {
            for (const key of [].concat(keys)) map.delete(key);
        },
        clear: async () => map.clear(),
    });
    return { local, session, browser: { storage: { local: area(local), session: area(session) } } };
};

const loadStorage = (db, browserMock) =>
    createLoader({
        "@shared/browser": { browser: browserMock.browser },
        "./extension-db": { extensionDb: db.extensionDb },
    })("src/background/storage.ts");

test("existing data moves out of storage.local into the extension database", async () => {
    const db = fakeDb();
    const b = fakeBrowser({ authToken: "dummy-token", masterKey: "dummy-key", settings: { theme: "dark" } });
    const storage = loadStorage(db, b);

    assert.equal(await storage.authStorage.getToken(), "dummy-token");
    assert.equal(await storage.authStorage.getMasterKey(), "dummy-key");
    assert.equal(b.local.size, 0, "nothing is left where content scripts can read it");
    assert.equal(db.data.get("authToken"), "dummy-token");
    assert.deepEqual(db.data.get("settings"), { theme: "dark" });
});

test("a value already in the extension database wins over a leftover one", async () => {
    const db = fakeDb();
    db.data.set("authToken", "dummy-new");
    const b = fakeBrowser({ authToken: "dummy-old" });
    const storage = loadStorage(db, b);

    assert.equal(await storage.authStorage.getToken(), "dummy-new");
    assert.equal(b.local.size, 0);
});

test("new writes never reach storage.local", async () => {
    const db = fakeDb();
    const b = fakeBrowser();
    const storage = loadStorage(db, b);

    await storage.authStorage.setToken("dummy-token");
    await storage.settingsStorage.setSettings({ vaultTimeout: "never" });
    await storage.authStorage.setMasterKey("dummy-key");
    await storage.pinStorage.setPinData("dummy-box", "dummy-nonce", "dummy-salt");
    await storage.customMappingsStorage.addMapping({ domain: "example.com", issuer: "Example" });

    assert.equal(b.local.size, 0);
    assert.equal(db.data.get("masterKey"), "dummy-key");
    assert.equal(db.data.get("pinEncryptedData"), "dummy-box");
});

test("logout clears account data from the extension database and keeps settings", async () => {
    const db = fakeDb();
    const b = fakeBrowser();
    const storage = loadStorage(db, b);

    await storage.settingsStorage.setSettings({ theme: "dark" });
    await storage.authStorage.setToken("dummy-token");
    await storage.authStorage.setMasterKey("dummy-key");
    await storage.clearAccountData();

    assert.deepEqual([...db.data.keys()], ["settings"]);
    assert.equal(await storage.authStorage.getMasterKey(), undefined);
});

test("without IndexedDB the extension keeps working from storage.local", async () => {
    const db = fakeDb({ broken: true });
    const b = fakeBrowser({ authToken: "dummy-token" });
    const storage = loadStorage(db, b);

    assert.equal(await storage.authStorage.getToken(), "dummy-token");
    await storage.authStorage.setEmail("a@example.invalid");
    assert.equal(b.local.get("email"), "a@example.invalid");
});

test("session copies older versions left in storage.local are deleted after the move", async () => {
    const db = fakeDb();
    const b = fakeBrowser({ session_masterKeySession: "dummy-key", session_codesCache: [], authToken: "dummy-token" });
    const storage = loadStorage(db, b);

    await storage.removeLegacySessionCopies();

    assert.equal(b.local.size, 0);
    assert.deepEqual([...db.data.keys()], ["authToken"]);
});

test("storage.local is shut to content scripts where the browser allows it", async () => {
    const b = fakeBrowser();
    const calls = [];
    b.browser.storage.local.setAccessLevel = async (details) => void calls.push(details.accessLevel);
    await loadStorage(fakeDb(), b).restrictStorageLocal();
    assert.deepEqual(calls, ["TRUSTED_CONTEXTS"]);
});

test("browsers that can't restrict storage.local keep working", async () => {
    const missing = fakeBrowser();
    await loadStorage(fakeDb(), missing).restrictStorageLocal();
    const refused = fakeBrowser();
    refused.browser.storage.local.setAccessLevel = async () => {
        throw new Error("Only supported for session storage");
    };
    await loadStorage(fakeDb(), refused).restrictStorageLocal();
});
