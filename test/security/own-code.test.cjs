const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createLoader } = require("./load-typescript.cjs");

const code = { id: "a", type: "totp", issuer: "Example", period: 30 };

const loadOwnCode = () =>
    createLoader({
        "./auth": { getAuthState: async () => ({ isLoggedIn: true, isUnlocked: true }) },
        "./sync": { getCodes: async () => [code], getTimeOffset: async () => 0 },
        // The code is 999999 now and 888888 next
        "@shared/otp": { generateOTPs: (_code, timeOffset) => (timeOffset < 0 ? ["777777", "999999"] : ["999999", "888888"]) },
    })("src/background/own-code.ts");

test("a page can't try values faster than a person types codes", async () => {
    const { isOwnCode } = loadOwnCode();
    const start = 1_800_000_000_000;
    assert.equal(await isOwnCode("999999", start), true);
    for (let i = 1; i < 10; i++) assert.equal(await isOwnCode(String(100000 + i), start + i), false);
    assert.equal(await isOwnCode("999999", start + 10), null, "the 11th check in a minute isn't answered");
    assert.equal(await isOwnCode("999999", start + 60_000), true, "checks are answered again a minute later");
});

test("rejected values don't use up checks", async () => {
    const { isOwnCode } = loadOwnCode();
    for (let i = 0; i < 20; i++) assert.equal(await isOwnCode("not a code"), false);
    assert.equal(await isOwnCode("123456"), false);
});
