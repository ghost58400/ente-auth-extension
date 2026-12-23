const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createLoader } = require("./load-typescript.cjs");

const code = (issuer) => ({
    id: issuer, issuer, type: "totp", secret: "JBSWY3DPEHPK3PXP",
    algorithm: "sha1", length: 6, period: 30,
});

test("an unmapped issuer does not authorize either same-label suffix", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    for (const host of ["acmesecure.test", "acmesecure.invalid", "login.acmesecure.test"]) {
        assert.equal(matcher.matchCodesToDomain([code("AcmeSecure")], host).length, 0);
    }
});

test("full-domain issuers authorize only that domain and its subdomains", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    const codes = [code("acmesecure.test")];
    for (const host of ["acmesecure.test", "login.acmesecure.test"]) {
        assert.equal(matcher.matchCodesToDomain(codes, host).length, 1);
    }
    for (const host of ["acmesecure.invalid", "acmesecure.test.evil.invalid", "evilacmesecure.test"]) {
        assert.equal(matcher.matchCodesToDomain(codes, host).length, 0);
    }
});

test("private suffix tenants do not inherit another tenant's issuer", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    assert.equal(matcher.matchCodesToDomain([code("trusted.github.io")], "attacker.github.io").length, 0);
    // A shared suffix as an issuer would match every tenant, so it matches none
    for (const issuer of ["github.io", "co.uk", "com.au"]) {
        assert.equal(matcher.matchCodesToDomain([code(issuer)], `attacker.${issuer}`).length, 0);
    }
    assert.equal(matcher.matchCodesToDomain([code("trusted.co.uk")], "login.trusted.co.uk").length, 1);
});

test("known mappings retain boundary checks and reject phishing suffixes", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    const codes = [code("GitHub")];
    assert.equal(matcher.matchCodesToDomain(codes, "github.com").length, 1);
    assert.equal(matcher.matchCodesToDomain(codes, "login.github.com").length, 1);
    for (const host of ["github.test", "github.com.evil.test", "attacker.github.io"]) {
        assert.equal(matcher.matchCodesToDomain(codes, host).length, 0);
    }
});

test("WordPress codes match wordpress.com but not blogs hosted on it", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    for (const issuer of ["WordPress", "WordPress.com", "wordpress.com"]) {
        const ids = (host) => Array.from(
            matcher.matchCodesToDomain([code(issuer)], host, { matchByName: true }), (m) => m.code.id
        );
        assert.deepEqual(ids("wordpress.com"), [issuer]);
        assert.deepEqual(ids("attacker.wordpress.com"), []);
    }
    // Other built-in services still cover their own subdomains
    assert.equal(matcher.matchCodesToDomain([code("Microsoft")], "login.microsoftonline.com").length, 1);
});

test("custom mappings explicitly authorize an unknown issuer", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    matcher.setCustomMappings([{ domain: "https://login.acme.test/path", issuer: "AcmeSecure", createdAt: 0 }]);
    const codes = [code("AcmeSecure")];
    assert.equal(matcher.matchCodesToDomain(codes, "login.acme.test").length, 1);
    assert.equal(matcher.matchCodesToDomain(codes, "sub.login.acme.test").length, 1);
    assert.equal(matcher.matchCodesToDomain(codes, "login.acme.test.evil.invalid").length, 0);
    assert.equal(matcher.matchCodesToDomain(codes, "acmesecure.test").length, 0);
});

test("the most specific custom mapping wins over a parent-domain mapping", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    const [a, b] = [code("CodeA"), code("CodeB")];
    for (const order of [["example.com", "login.example.com"], ["login.example.com", "example.com"]]) {
        matcher.setCustomMappings(order.map((domain) => ({
            domain, issuer: domain === "example.com" ? "CodeA" : "CodeB", createdAt: 0,
        })));
        const ids = (host) => Array.from(matcher.matchCodesToDomain([a, b], host), (m) => m.code.id);
        assert.deepEqual(ids("login.example.com"), ["CodeB"]);
        assert.deepEqual(ids("sub.login.example.com"), ["CodeB"]);
        assert.deepEqual(ids("example.com"), ["CodeA"]);
        assert.deepEqual(ids("www.example.com"), ["CodeA"]);
    }
    matcher.setCustomMappings([]);
});

test("name matching matches same-name sites only when turned on", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    const codes = [code("Vaultwarden"), code("Acme Corp"), code("GitHub"), code("ab")];
    const ids = (host, matchByName = true) =>
        Array.from(matcher.matchCodesToDomain(codes, host, { matchByName }), (m) => m.code.id);
    for (const host of ["vaultwarden.org", "vault.vaultwarden.org", "vaultwarden.co.uk"]) {
        assert.deepEqual(ids(host), ["Vaultwarden"]);
        assert.deepEqual(ids(host, false), []);
    }
    assert.deepEqual(ids("login.acme-corp.com"), ["Acme Corp"]);
    // Known services still match only their own domains
    assert.deepEqual(ids("github.com"), ["GitHub"]);
    // Too short, only a subdomain, only part of the name, or shared hosting
    for (const host of ["github.test", "ab.com", "vaultwarden.evil.test", "myvaultwarden.org",
        "vaultwarden.github.io", "vaultwarden.pages.dev"]) {
        assert.deepEqual(ids(host), []);
    }
});

test("name matches are listed alongside, and below, stronger matches", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    matcher.setCustomMappings([{ domain: "vaultwarden.org", issuer: "Other", createdAt: 0 }]);
    const matches = matcher.matchCodesToDomain(
        [code("Vaultwarden"), code("Other")], "vaultwarden.org", { matchByName: true }
    );
    assert.deepEqual(Array.from(matches, (m) => m.code.id), ["Other", "Vaultwarden"]);
    matcher.setCustomMappings([]);
});

test("with added sites only, just custom mappings match", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    const codes = [code("GitHub"), code("example.org"), code("Vaultwarden")];
    const ids = (host) => Array.from(
        matcher.matchCodesToDomain(codes, host, { matchByName: true, addedSitesOnly: true }), (m) => m.code.id
    );
    for (const host of ["github.com", "example.org", "vaultwarden.org"]) assert.deepEqual(ids(host), []);
    matcher.setCustomMappings([{ domain: "github.com", issuer: "GitHub", createdAt: 0 }]);
    assert.deepEqual(ids("github.com"), ["GitHub"]);
    assert.deepEqual(ids("example.org"), []);
    matcher.setCustomMappings([]);
});

test("name matching is on by default and can be turned off", async () => {
    for (const [stored, expected] of [[undefined, true], [{}, true], [{ matchByName: false }, false]]) {
        const load = createLoader({ "@shared/browser": { browser: {
            storage: { local: { get: async () => ({ settings: stored }) } },
        } } });
        const settings = await load("src/background/storage.ts").settingsStorage.getSettings();
        assert.equal(settings.matchByName, expected);
    }
});

test("new installs require explicit automatic-fill opt-in", async () => {
    const load = createLoader({ "@shared/browser": { browser: {
        storage: { local: { get: async () => ({ settings: undefined }) } },
    } } });
    const settings = await load("src/background/storage.ts").settingsStorage.getSettings();
    assert.equal(settings.autoFillSingleMatch, false);
    assert.equal(settings.autoSubmit, false);
});

test("updating keeps autofill on for installs that never saved settings", async () => {
    for (const [stored, fill, submit] of [
        [undefined, true, true],
        [{ autoFillSingleMatch: false, autoSubmit: false }, false, false],
        [{ theme: "dark", autoFillSingleMatch: true, autoSubmit: false }, true, false],
    ]) {
        const store = stored === undefined ? {} : { settings: stored };
        const load = createLoader({ "@shared/browser": { browser: { storage: { local: {
            get: async (key) => ({ [key]: store[key] }),
            set: async (items) => Object.assign(store, items),
            remove: async () => {},
        } } } } });
        const { settingsStorage } = load("src/background/storage.ts");
        await settingsStorage.keepAutofillOnForUpdate();
        const settings = await settingsStorage.getSettings();
        assert.equal(settings.autoFillSingleMatch, fill);
        assert.equal(settings.autoSubmit, submit);
        // The vault timeout an old install falls back to is unchanged
        if (stored === undefined) assert.equal(settings.vaultTimeout, "never");
    }
});

test("the legacy autofill opt-in is preserved for automatic filling only", async () => {
    const load = createLoader({ "@shared/browser": { browser: {
        storage: { local: { get: async () => ({ settings: { autofillEnabled: true } }) } },
    } } });
    const settings = await load("src/background/storage.ts").settingsStorage.getSettings();
    assert.equal(settings.autoFillSingleMatch, true);
    assert.equal(settings.autoSubmit, false);
});

test("existing explicit preferences are preserved", async () => {
    const load = createLoader({ "@shared/browser": { browser: {
        storage: { local: { get: async () => ({ settings: { autoFillSingleMatch: true, autoSubmit: true } }) } },
    } } });
    const settings = await load("src/background/storage.ts").settingsStorage.getSettings();
    assert.equal(settings.autoFillSingleMatch, true);
    assert.equal(settings.autoSubmit, true);
});

test("automatic filling requires HTTPS and explicit opt-in", () => {
    const { canAutomaticallyFill } = createLoader()("src/shared/autofill-policy.ts");
    assert.equal(canAutomaticallyFill("https://acme.test", true), true);
    assert.equal(canAutomaticallyFill("https://acme.test"), false);
    for (const url of ["http://acme.test", "file:///fixture.html", "about:blank", "not a URL"]) {
        assert.equal(canAutomaticallyFill(url, true), false);
    }
});

test("linking a site to a code makes that code match it, and only that site", async () => {
    const store = {};
    const load = createLoader({ "@shared/browser": { browser: { storage: { local: {
        get: async (key) => (typeof key === "string" ? { [key]: store[key] } : { ...store }),
        set: async (items) => Object.assign(store, items),
        remove: async () => {},
    } } } } });
    const { customMappingsStorage } = load("src/background/storage.ts");
    const matcher = load("src/shared/domain-matcher.ts");
    const codes = [code("Vaultwarden"), code("Other")];
    matcher.setCustomMappings([]);
    assert.equal(matcher.matchCodesToDomain(codes, "vault.vaultwarden.org").length, 0);

    await customMappingsStorage.addMapping({ domain: "vault.vaultwarden.org", issuer: "Vaultwarden" });
    matcher.setCustomMappings(await customMappingsStorage.getMappings());
    const matches = matcher.matchCodesToDomain(codes, "vault.vaultwarden.org");
    assert.deepEqual(Array.from(matches, (m) => m.code.issuer), ["Vaultwarden"]);
    assert.equal(matcher.matchCodesToDomain(codes, "vaultwarden.org").length, 0);
    assert.equal(matcher.matchCodesToDomain(codes, "vault.vaultwarden.org.evil.test").length, 0);
});

test("frames with no site get no codes, even ones with an empty issuer", () => {
    const matcher = createLoader()("src/shared/domain-matcher.ts");
    const codes = [code(""), code("AcmeSecure")];
    matcher.setCustomMappings([{ domain: "", issuer: "AcmeSecure", createdAt: 0 }]);
    assert.equal(matcher.matchCodesToDomain(codes, "").length, 0);
    assert.equal(matcher.matchCodesToDomain(codes, "", { matchByName: true }).length, 0);
});
