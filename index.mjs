// index.mjs — library entry point.
//
// Usage:
//   import { download } from "roblox-rdd-downloader"; // or "./rdd/index.mjs"
//   await download({ binaryType: "MacStudio", arch: "arm64", out: "./RobloxStudio" });
//
//   import { downloadLive } from "roblox-rdd-downloader";
//   await downloadLive({ binaryType: "WindowsStudio64", channel: "LIVE" });

import path from "node:path";
import {
  run,
  resolveVersion,
  normalizeVersion,
  buildVersionPath,
  parsePkgManifest,
  getPackageManifest,
  downloadWindows,
  downloadMac,
  downloadWeb,
  parseFsIndex,
  fetchWithRetry,
  fetchText,
  fetchBuffer,
  CDN_HOSTS,
  S3_FALLBACK_HOST,
  CLIENTSETTINGS_HOSTS,
} from "./rdd-core.mjs";
import {
  extractRoots as STATIC_EXTRACT_ROOTS,
  binaryTypes as STATIC_BINARY_TYPES,
} from "./rdd-studio.static-tables.mjs";

export const RDD_SOURCE_URLS = [
  "https://raw.githubusercontent.com/setup-rbxcdn/roblox-rdd-downloader/main/rdd-studio.static-tables.mjs",
  "https://raw.githubusercontent.com/ActualMasterOogway/rdd/master/js/rdd.js",
  "https://rdd.weao.gg/js/rdd.js",
];

function parseExtractRoots(src) {
  const extractRootsMatch = src.match(/(?:const|let|var)\s+extractRoots\s*=\s*(\{[\s\S]*?\n\});/);
  if (!extractRootsMatch) throw new Error("could not locate extractRoots object in source");

  const jsonish = extractRootsMatch[1]
    .replace(/\u00a0/g, " ")
    .replace(/^\s*\/\/[^\n]*/gm, "")
    .replace(/([,{]\s*)(player|studio)\s*:/g, '$1"$2":')
    .replace(/,\s*([}\]])/g, "$1");
  const extractRoots = JSON.parse(jsonish);
  if (!extractRoots?.player || !extractRoots?.studio) {
    throw new Error("live table missing player or studio category");
  }
  for (const map of [extractRoots.player, extractRoots.studio]) {
    if (!map || typeof map !== "object" || Array.isArray(map)) {
      throw new Error("invalid extractRoots category map");
    }
    for (const root of Object.values(map)) {
      if (
        typeof root !== "string" ||
        path.isAbsolute(root) ||
        root.startsWith("\\") ||
        root.split(/[\\/]/).includes("..")
      ) {
        throw new Error(`invalid extractRoot path: ${String(root)}`);
      }
    }
  }
  return extractRoots;
}

/** Fill in the same defaults parseArgs() applies for CLI use, for a plain options object. */
function normalizeOptions(options = {}) {
  const binaryType = options.binaryType || "WindowsStudio64";
  return {
    channel: options.channel || "LIVE",
    version: options.version,
    binaryType,
    arch: options.arch,
    out: options.out || `./${binaryType}`,
    concurrency: options.concurrency,
    hosts: options.hosts,
    retries: options.retries,
    timeoutMs: options.timeoutMs,
    manifestTimeoutMs: options.manifestTimeoutMs,
    useTar: options.useTar,
    quiet: options.quiet,
  };
}

/**
 * Download a Roblox binary using the checked-in static extractRoots table.
 * Fast, no dependency on rdd's upstream source being reachable.
 *
 * @param {object} options
 * @param {"WindowsPlayer"|"WindowsStudio64"|"MacPlayer"|"MacStudio"|"WebClientApp"} [options.binaryType="WindowsStudio64"]
 * @param {string} [options.channel="LIVE"]
 * @param {string} [options.version] - pin an exact version hash instead of resolving latest
 * @param {"arm64"|"x86-64"} [options.arch] - Mac only
 * @param {string} [options.out] - output directory, defaults to "./<binaryType>"
 * @param {number} [options.concurrency] - parallel download workers (defaults: 4 Windows, 16 Web)
 * @param {string[]} [options.hosts] - CDN base URLs for load balancing & failover
 * @param {number} [options.retries] - retry attempts across CDN hosts
 * @param {number} [options.timeoutMs] - per-request timeout for packages/files in ms
 * @param {number} [options.manifestTimeoutMs] - per-request timeout for manifests in ms
 * @param {boolean} [options.useTar=true] - use native tar.exe on Windows when available
 * @param {boolean} [options.quiet=false] - suppress progress logs
 * @returns {Promise<{outDir: string}>}
 */
export async function download(options = {}) {
  const args = normalizeOptions(options);
  await run({
    args,
    extractRootsTable: STATIC_EXTRACT_ROOTS,
    binaryTypesTable: STATIC_BINARY_TYPES,
    fetchImpl: options.fetchImpl,
    extractZip: options.extractZip,
  });
  return { outDir: args.out };
}

/**
 * Same as download(), but first tries to pull extractRoots (and, where
 * present, binaryTypes) from latte-soft/rdd's own source at runtime, so
 * it stays in sync automatically if upstream changes the manifest
 * mapping. Falls back to the static table on any fetch/parse failure.
 *
 * @param {object} options - same shape as download()
 * @returns {Promise<{outDir: string, usedLiveTable: boolean}>}
 */
export async function downloadLive(options = {}) {
  const args = normalizeOptions(options);

  let extractRootsTable = STATIC_EXTRACT_ROOTS;
  let binaryTypesTable = STATIC_BINARY_TYPES;
  let usedLiveTable = false;

  try {
    const live = await fetchLiveTables({ fetchImpl: options.fetchImpl });
    if (!live.extractRoots.player || !live.extractRoots.studio) {
      throw new Error("live table missing player or studio category");
    }
    extractRootsTable = live.extractRoots;
    binaryTypesTable = live.binaryTypes;
    usedLiveTable = true;
  } catch {
    // fall back to static table silently for library use; callers who
    // want the console diagnostics can use rdd-download-live.mjs directly
  }

  await run({
    args,
    extractRootsTable,
    binaryTypesTable,
    fetchImpl: options.fetchImpl,
    extractZip: options.extractZip,
  });
  return { outDir: args.out, usedLiveTable };
}

/** Fetch and parse the live extractRoots table from upstream rdd source. Exported for advanced use. */
export async function fetchLiveTables({ fetchImpl = fetch, sourceUrls = RDD_SOURCE_URLS } = {}) {
  let extractRoots;
  await fetchText(sourceUrls, {
    fetchImpl,
    retries: sourceUrls.length,
    verify: (src) => {
      extractRoots = parseExtractRoots(src);
    },
  });

  return { extractRoots, binaryTypes: STATIC_BINARY_TYPES };
}

/**
 * Resolve the latest (or channel-pinned) version hash for a binaryType
 * without downloading anything. Useful for checking "is there an update"
 * before committing to a full download.
 *
 * @param {object} options
 * @param {string} [options.binaryType="WindowsStudio64"]
 * @param {string} [options.channel="LIVE"]
 * @returns {Promise<string>} normalized version string, e.g. "version-abcdef1234567890"
 */
export async function getLatestVersion({ binaryType = "WindowsStudio64", channel = "LIVE" } = {}) {
  return resolveVersion(channel, binaryType);
}

// Re-exported for advanced/lower-level use.
export {
  normalizeVersion,
  resolveVersion,
  buildVersionPath,
  parsePkgManifest,
  getPackageManifest,
  downloadWindows,
  downloadMac,
  downloadWeb,
  parseFsIndex,
  fetchWithRetry,
  fetchText,
  fetchBuffer,
  STATIC_EXTRACT_ROOTS as extractRoots,
  STATIC_BINARY_TYPES as binaryTypes,
  CDN_HOSTS,
  S3_FALLBACK_HOST,
  CLIENTSETTINGS_HOSTS,
};
