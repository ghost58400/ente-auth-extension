/**
 * Domain matching utilities for matching websites to stored auth codes.
 */
import type { Code, CustomDomainMapping, DomainMatch } from "./types";
import KNOWN_DOMAIN_MAPPINGS from "../data/domain-mappings.json";

/**
 * Runtime storage for custom domain mappings.
 * These are set by the background script from user preferences.
 */
let customMappings: CustomDomainMapping[] = [];

/**
 * Set custom domain mappings for use in matching.
 * Custom mappings take priority over built-in mappings.
 */
export const setCustomMappings = (mappings: CustomDomainMapping[]): void => {
    customMappings = mappings;
};

/**
 * Get the current custom mappings (for testing/debugging).
 */
export const getCustomMappings = (): CustomDomainMapping[] => {
    return customMappings;
};

/**
 * Get the built-in domain mappings (for display in settings).
 */
export const getBuiltInMappings = (): Record<string, string[]> => {
    return KNOWN_DOMAIN_MAPPINGS;
};

/**
 * Suffixes under which unrelated parties register names. An issuer that is
 * only such a suffix ("github.io", "co.uk") would match every tenant under it,
 * so it never authorizes a site by itself; use a custom mapping instead.
 */
const SHARED_HOSTING_SUFFIXES = new Set([
    "github.io", "gitlab.io", "herokuapp.com", "vercel.app", "netlify.app", "pages.dev",
    "workers.dev", "web.app", "firebaseapp.com", "blogspot.com", "appspot.com",
    "azurewebsites.net", "cloudfront.net", "amazonaws.com", "onrender.com", "fly.dev",
    // Anyone can make a blog here; the service itself signs in on wordpress.com
    "wordpress.com",
]);
const COUNTRY_SECOND_LEVELS = new Set([
    "co", "com", "org", "net", "edu", "gov", "ac", "ne", "or", "go", "gen", "firm", "ind", "ltd", "me", "asso",
]);

const isPublicSuffix = (domain: string): boolean => {
    if (SHARED_HOSTING_SUFFIXES.has(domain)) return true;
    const parts = domain.split(".");
    return parts.length === 2 && parts[1]!.length === 2 && COUNTRY_SECOND_LEVELS.has(parts[0]!);
};

/**
 * The name a site registered, without subdomains or suffix:
 * "vault.vaultwarden.org" -> "vaultwarden", "login.acme.co.uk" -> "acme".
 * Undefined on shared hosting, where anyone can pick the name.
 */
const getSiteName = (hostname: string): string | undefined => {
    const parts = hostname.split(".");
    for (let i = 0; i < parts.length; i++) {
        if (SHARED_HOSTING_SUFFIXES.has(parts.slice(i).join("."))) return undefined;
    }
    if (parts.length === 1) return hostname;
    const suffixLength = isPublicSuffix(parts.slice(-2).join(".")) ? 2 : 1;
    return parts[parts.length - suffixLength - 1];
};

/**
 * Normalize issuer name for comparison.
 */
const normalizeIssuer = (issuer: string): string => {
    return issuer
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .trim();
};

/**
 * Reduce user input for a custom mapping to a bare hostname, so pasting a
 * full URL works: "https://accounts.example.com/2fa" -> "accounts.example.com".
 * Also strips credentials, port, a leading "*." wildcard and a trailing dot.
 */
export const normalizeMappingDomain = (input: string): string => {
    let value = input.trim().toLowerCase();
    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    value = value.split(/[/?#]/)[0] ?? "";
    value = value.replace(/^.*@/, "");
    value = value.replace(/:\d*$/, "");
    value = value.replace(/^\*\./, "").replace(/\.$/, "");
    return value;
};

/**
 * Check if a hostname matches a domain (exact or subdomain).
 */
const domainMatches = (hostname: string, domain: string): boolean => {
    return hostname === domain || hostname.endsWith(`.${domain}`);
};

/**
 * Strict minimum confidence threshold required for any autofill suggestion.
 */
export const MIN_MATCH_CONFIDENCE = 0.8;

/**
 * Custom mappings that cover the hostname, narrowed to the ones with the
 * longest (most specific) mapping domain.
 */
const mostSpecificMappings = (hostname: string): CustomDomainMapping[] => {
    let bestLength = 0;
    let best: CustomDomainMapping[] = [];
    for (const mapping of customMappings) {
        // Normalize here too, so mappings saved as full URLs before
        // input was normalized still match
        const mappingDomain = normalizeMappingDomain(mapping.domain);
        if (mappingDomain === "" || !domainMatches(hostname, mappingDomain)) {
            continue;
        }
        if (mappingDomain.length > bestLength) {
            bestLength = mappingDomain.length;
            best = [mapping];
        } else if (mappingDomain.length === bestLength) {
            best.push(mapping);
        }
    }
    return best;
};

/**
 * Match codes to a domain.
 *
 * @param codes The list of codes to search.
 * @param domain The domain to match against.
 * @param options.matchByName Also match codes named like the site.
 * @param options.addedSitesOnly Match only through custom mappings.
 * @returns Sorted list of matches with confidence scores.
 */
export const matchCodesToDomain = (
    codes: Code[],
    domain: string,
    { matchByName = false, addedSitesOnly = false }: { matchByName?: boolean; addedSitesOnly?: boolean } = {}
): DomainMatch[] => {
    const hostname = domain.toLowerCase();
    // No site (about:blank, data:, file: frames, which any page can make):
    // nothing matches, or a code with an empty issuer would match exactly
    if (!hostname) return [];
    const matches: DomainMatch[] = [];
    const siteName = matchByName ? normalizeIssuer(getSiteName(hostname) ?? "") : "";
    const specificMappings = mostSpecificMappings(hostname);

    for (const code of codes) {
        const issuer = code.issuer.toLowerCase();
        const normalizedIssuer = normalizeIssuer(code.issuer);
        let confidence = 0;

        // 0. Check custom mappings FIRST (confidence: 0.99, just below exact match)
        // Only the most specific mapping domain covering this host counts, so
        // a mapping for login.example.com wins over one for example.com.
        if (
            specificMappings.some(
                (mapping) =>
                    normalizedIssuer === normalizeIssuer(mapping.issuer) ||
                    issuer === mapping.issuer.toLowerCase()
            )
        ) {
            confidence = 0.99;
        }

        if (confidence === 0 && addedSitesOnly) continue;

        // 1. Exact match (confidence: 1.0)
        if (confidence === 0) {
            if (issuer === hostname) {
                confidence = 1.0;
            } else if (issuer.includes(".") && !isPublicSuffix(issuer) && domainMatches(hostname, issuer)) {
                // If issuer itself is a domain (e.g., "example.com") and hostname is a subdomain
                confidence = 0.95;
            }
        }

        // 2. Check known mappings
        if (confidence === 0) {
            // First try exact match on normalized issuer
            let knownDomains = KNOWN_DOMAIN_MAPPINGS[normalizedIssuer as keyof typeof KNOWN_DOMAIN_MAPPINGS];

            // If no exact match, check if issuer contains any known key as a whole word
            // This handles cases like "AWS - Adam" or "Adam's AWS Account"
            // but avoids false matches like "paws" matching "aws"
            if (!knownDomains) {
                const lowerIssuer = code.issuer.toLowerCase();
                for (const [key, domains] of Object.entries(KNOWN_DOMAIN_MAPPINGS)) {
                    // Use word boundary regex to match the key as a whole word
                    const wordBoundaryRegex = new RegExp(`\\b${key}\\b`, "i");
                    if (wordBoundaryRegex.test(lowerIssuer)) {
                        knownDomains = domains;
                        break;
                    }
                }
            }

            if (knownDomains) {
                for (const knownDomain of knownDomains) {
                    const matchesExact = hostname === knownDomain;
                    // Not on shared hosting, where subdomains belong to anyone
                    const matchesSubdomain =
                        !SHARED_HOSTING_SUFFIXES.has(knownDomain) && hostname.endsWith(`.${knownDomain}`);
                    if (matchesExact || matchesSubdomain) {
                        confidence = 0.95;
                        break;
                    }
                }

                // If an issuer has known domains in KNOWN_DOMAIN_MAPPINGS, and the page
                // hostname does not match any of them, DO NOT fall through to substring
                // or fuzzy matching!
                if (confidence === 0) {
                    continue;
                }
            }
        }

        // 3. Same name as the site (confidence: 0.85), e.g. "Vaultwarden" on
        // vaultwarden.org. Off with the matchByName setting, since a look-alike
        // site under another suffix can share the name.
        if (confidence === 0 && siteName.length >= 3 && normalizedIssuer === siteName) {
            confidence = 0.85;
        }

        // Require a strict minimum confidence threshold (>= 0.8) for any autofill suggestion
        if (confidence >= MIN_MATCH_CONFIDENCE) {
            // Boost pinned codes slightly within their tier
            const pinnedBoost = code.codeDisplay?.pinned ? 0.001 : 0;
            matches.push({ code, confidence: confidence + pinnedBoost });
        }
    }

    // Sort by confidence descending
    matches.sort((a, b) => b.confidence - a.confidence);

    return matches;
};

/**
 * Get the best matching code for a domain.
 */
export const getBestMatch = (
    codes: Code[],
    domain: string
): DomainMatch | undefined => {
    const matches = matchCodesToDomain(codes, domain);
    return matches[0];
};

/**
 * Filter codes matching a search query.
 */
export const searchCodes = (codes: Code[], query: string): Code[] => {
    if (!query.trim()) return codes;

    const lowerQuery = query.toLowerCase().trim();

    return codes.filter((code) => {
        const issuerMatch = code.issuer.toLowerCase().includes(lowerQuery);
        const accountMatch = code.account?.toLowerCase().includes(lowerQuery);
        const noteMatch = code.codeDisplay?.note
            ?.toLowerCase()
            .includes(lowerQuery);

        return issuerMatch || accountMatch || noteMatch;
    });
};
