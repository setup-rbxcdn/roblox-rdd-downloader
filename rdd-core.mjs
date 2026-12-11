// rdd-core.mjs
//
// Shared logic for downloading Roblox binaries the way rdd does, minus
// the browser. Supports all four binaryTypes: WindowsPlayer,
// WindowsStudio64, MacPlayer, MacStudio.
//
// Windows types: manifest-assembled (rbxPkgManifest.txt + N package zips,
//   each extracted to a mapped root folder).
// Mac types: NOT manifest-assembled — rdd downloads a single zip directly
//   per arch and hands it straight to the user. We do the same: fetch it
//   and write straight to disk, unmodified.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import JSZip from "jszip";
import { binaryTypes as STATIC_BINARY_TYPES } from "./rdd-studio.static-tables.mjs";

const execFileAsync = promisify(execFile);
const TAR_EXE =
  process.platform === "win32"
    ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
    : null;

export const CDN_HOSTS = [
  "https://setup.rbxcdn.com",
  "https://setup-aws.rbxcdn.com",
  "https://setup-ak.rbxcdn.com",
];
export const S3_FALLBACK_HOST = "https://s3.amazonaws.com/setup.roblox.com";
export const CLIENTSETTINGS_HOSTS = [
  "https://clientsettingscdn.roblox.com",
  "https://clientsettings.roblox.com",
];

const DEFAULT_TEXT_TIMEOUT_MS = 20_000;
const DEFAULT_BINARY_TIMEOUT_MS = 120_000;
const DEFAULT_WINDOWS_CONCURRENCY = 4;
const DEFAULT_RETRIES = 3;

function normalizeHosts(hosts) {
  if (!Array.isArray(hosts) || !hosts.length) return CDN_HOSTS;
  const cleaned = hosts.map((h) => String(h).trim().replace(/\/+$/, "")).filter(Boolean);
  return cleaned.length ? cleaned : CDN_HOSTS;
}

function cdnUrlsFor(versionPath, suffix, hosts) {
  const full = `${versionPath}${suffix}`;
  try {
    const parsed = new URL(full);
    const origin = parsed.origin;
    const rest = `${parsed.pathname}${parsed.search}`;
    if (Array.isArray(hosts) && hosts.length) {
      const normalized = normalizeHosts(hosts);
      const list = normalized.includes(origin) ? normalized : [origin, ...normalized];
      return list.map((h) => `${h}${rest}`);
    }
    if (CDN_HOSTS.includes(origin)) {
      return CDN_HOSTS.map((h) => `${h}${rest}`);
    }
    return [full];
  } catch {
    return [full];
  }
}

function cdnFallbackUrlsFor(versionPath, suffix, customHosts) {
  if (Array.isArray(customHosts) && customHosts.length) return [];
  try {
    const parsed = new URL(`${versionPath}${suffix}`);
    if (!CDN_HOSTS.includes(parsed.origin)) return [];
    return [`${S3_FALLBACK_HOST}${parsed.pathname}${parsed.search}`];
  } catch {
    return [];
  }
}

export async function fetchWithRetry(
  urlOrUrls,
  {
    responseType = "buffer",
    timeoutMs = DEFAULT_BINARY_TIMEOUT_MS,
    retries = DEFAULT_RETRIES,
    startIndex = 0,
    fallbackUrls = [],
    verify,
    fetchImpl = fetch,
  } = {},
) {
  const urls = Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls];
  if (!urls.length) throw new Error("No URLs provided");
  const attempts = Math.max(1, retries, urls.length);
  const queue = Array.from(
    { length: attempts },
    (_, attempt) => urls[(startIndex + attempt) % urls.length],
  );
  if (Array.isArray(fallbackUrls) && fallbackUrls.length) {
    queue.push(...fallbackUrls);
  }
  let lastError;
  for (const url of queue) {
    try {
      const init = timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : undefined;
      const res = await fetchImpl(url, init);
      if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
      const data =
        responseType === "text"
          ? await res.text()
          : Buffer.from(await res.arrayBuffer());
      if (verify) await verify(data);
      return data;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

export async function fetchText(url, options) {
  return fetchWithRetry(url, {
    responseType: "text",
    timeoutMs: DEFAULT_TEXT_TIMEOUT_MS,
    ...options,
  });
}

export async function fetchBuffer(url, options) {
  return fetchWithRetry(url, {
    responseType: "buffer",
    timeoutMs: DEFAULT_BINARY_TIMEOUT_MS,
    ...options,
  });
}

export function parseArgs(argv) {
  const args = {
    channel: "LIVE",
    out: null,
    binaryType: "WindowsStudio64",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--channel") args.channel = argv[++i];
    else if (a === "--version") args.version = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--binaryType") args.binaryType = argv[++i];
    else if (a === "--arch") args.arch = argv[++i];
    else if (a === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (a === "--hosts")
      args.hosts = String(argv[++i] || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (a === "--no-tar") args.useTar = false;
    else if (a === "--quiet") args.quiet = true;
    else if (a === "--help" || a === "-h") args.help = true;
  }
  if (!args.out) args.out = `./${args.binaryType}`;
  return args;
}

export const HELP_TEXT = `Usage:
  node rdd-download.mjs --binaryType <TYPE> [options]

Binary Types:
  * WindowsPlayer
  * WindowsStudio64
  * MacPlayer
  * MacStudio
  * WebClientApp

Options:
  --channel <name>    Deploy channel (default: LIVE)
  --version <hash>    Pin an exact version instead of resolving latest
                       (accepts with or without the "version-" prefix)
  --arch <arch>       Mac only: "arm64" (default) or "x86-64"
  --out <path>        Output directory (default: ./<binaryType>)
  --concurrency <n>   Parallel download workers for Windows/Web (default: 4 / 16)
  --hosts <list>      Comma-separated CDN base URLs for load balancing/failover
  --no-tar            Disable native tar.exe extraction on Windows (use JSZip)
  --quiet             Suppress progress logs

Windows types are downloaded and extracted package-by-package (manifest
assembly). Mac types are downloaded as a single pre-built zip, matching
how rdd itself handles them — there's no manifest to assemble for Mac.
WebClientApp is downloaded file-by-file from WebClient.fsindex.txt (or WebClient.metadata.json on older builds).
`;

/** Normalize a version string the way rdd does: lowercase, "version-" prefixed. */
export function normalizeVersion(version) {
  let v = version.toLowerCase();
  if (!v.startsWith("version-")) v = "version-" + v;
  return v;
}

function normalizeChannel(channel) {
  const c = String(channel || "").trim().toLowerCase();
  return !c || c === "live" || c === "production" ? "LIVE" : c;
}

/** Resolve the current version hash for a channel + binary type via clientsettings. */
export async function resolveVersion(
  channel,
  binaryType,
  { fetchImpl = fetch, timeoutMs = DEFAULT_TEXT_TIMEOUT_MS } = {},
) {
  const channelNorm = normalizeChannel(channel);
  const channelSeg = channelNorm !== "LIVE" ? `/channel/${channelNorm}` : "";
  const primaryUrls = CLIENTSETTINGS_HOSTS.map(
    (host) => `${host}/v2/client-version/${binaryType}${channelSeg}`,
  );

  try {
    const json = JSON.parse(
      await fetchText(primaryUrls, {
        fetchImpl,
        timeoutMs,
        retries: primaryUrls.length,
      }),
    );
    return json.clientVersionUpload;
  } catch (err) {
    if (!channelSeg) throw err;
    console.warn(
      `  channel-specific lookup failed (${err.message}), falling back to common channel...`,
    );
    const fallbackUrls = CLIENTSETTINGS_HOSTS.map(
      (host) => `${host}/v2/client-version/${binaryType}/channel/common`,
    );
    const json = JSON.parse(
      await fetchText(fallbackUrls, {
        fetchImpl,
        timeoutMs,
        retries: fallbackUrls.length,
      }),
    );
    return json.clientVersionUpload;
  }
}

/**
 * Compute channelPath + blobDir + versionPath the same way rdd's
 * fetchManifest() does, including the arch -> blobDir lookup and the
 * channel/common fallback baked into resolveVersion above.
 */
export function buildVersionPath({
  channel,
  binaryTypeConfig,
  arch,
  version,
  hostPath = CDN_HOSTS[0],
}) {
  const channelNorm = normalizeChannel(channel);
  const channelPrefix =
    channelNorm === "LIVE" ? "" : `/channel/${channelNorm}`;
  const cleanHost = String(hostPath || CDN_HOSTS[0]).replace(/\/+$/, "");
  const channelPath = `${cleanHost}${channelPrefix}`;

  const resolvedArch =
    arch ||
    binaryTypeConfig.defaultArch ||
    Object.keys(binaryTypeConfig.blobDirs)[0];
  const blobDir = binaryTypeConfig.blobDirs[resolvedArch];
  if (!blobDir)
    throw new Error(`No blobDir for arch "${resolvedArch}" on this binaryType`);

  const relativePath = `${channelPrefix}${blobDir}${version}-`;
  return {
    channelPath,
    blobDir,
    relativePath,
    versionPath: `${channelPath}${blobDir}${version}-`,
    resolvedArch,
  };
}

// ---- Windows: manifest-assembled path ----

export function parsePkgManifest(text) {
  const rawLines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (rawLines[0] !== "v0") {
    throw new Error(
      `unknown rbxPkgManifest format version; expected "v0", got "${rawLines[0]}"`,
    );
  }

  const packages = [];
  const packageHashes = {};
  const entries = [];
  for (let i = 1; i < rawLines.length; ) {
    const name = rawLines[i];
    const maybeMd5 = rawLines[i + 1];
    const maybePacked = rawLines[i + 2];
    const maybeSize = rawLines[i + 3];
    if (
      maybeMd5 &&
      /^[a-f0-9]{32}$/i.test(maybeMd5) &&
      /^\d+$/.test(maybePacked || "") &&
      /^\d+$/.test(maybeSize || "")
    ) {
      const md5 = maybeMd5.toLowerCase();
      entries.push({
        name,
        md5,
        packedSize: Number(maybePacked),
        size: Number(maybeSize),
      });
      if (name.endsWith(".zip")) {
        packages.push(name);
        packageHashes[name] = md5;
      }
      i += 4;
    } else {
      if (name.endsWith(".zip")) packages.push(name);
      i += 1;
    }
  }

  return { rawLines, packages, packageHashes, entries };
}

export async function getPackageManifest(
  versionPath,
  channel,
  binaryTypeConfig,
  arch,
  version,
  {
    hosts,
    customHosts = hosts,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TEXT_TIMEOUT_MS,
    retries = DEFAULT_RETRIES,
  } = {},
) {
  let text;
  const primaryUrls = cdnUrlsFor(versionPath, "rbxPkgManifest.txt", hosts);
  const primaryFallbacks = cdnFallbackUrlsFor(versionPath, "rbxPkgManifest.txt", customHosts);
  try {
    text = await fetchText(primaryUrls, {
      fetchImpl,
      timeoutMs,
      retries,
      fallbackUrls: primaryFallbacks,
    });
  } catch (err) {
    // Same "just try channel/common" fallback rdd's browser code does.
    const hostBase = hosts?.length ? normalizeHosts(hosts)[0] : CDN_HOSTS[0];
    const fallback = buildVersionPath({
      channel: "common",
      binaryTypeConfig,
      arch,
      version,
      hostPath: hostBase,
    });
    console.warn(
      `  manifest fetch failed on requested channel (${err.message}), retrying on channel/common...`,
    );
    const fallbackUrls = cdnUrlsFor(fallback.versionPath, "rbxPkgManifest.txt", hosts);
    const s3Fallbacks = cdnFallbackUrlsFor(fallback.versionPath, "rbxPkgManifest.txt", customHosts);
    text = await fetchText(fallbackUrls, {
      fetchImpl,
      timeoutMs,
      retries,
      fallbackUrls: s3Fallbacks,
    });
    versionPath = fallback.versionPath;
  }

  const { rawLines, packages, packageHashes, entries } = parsePkgManifest(text);

  // Same category sniff rdd does: presence of RobloxApp.zip vs
  // RobloxStudio.zip in the manifest determines player vs studio, and is
  // cross-checked against the requested binaryType.
  let category;
  if (rawLines.includes("RobloxApp.zip")) {
    category = "player";
    if (binaryTypeConfig.category !== "player") {
      throw new Error(
        `binaryType expects category "${binaryTypeConfig.category}", but manifest contains "RobloxApp.zip" (player)`,
      );
    }
  } else if (rawLines.includes("RobloxStudio.zip")) {
    category = "studio";
    if (binaryTypeConfig.category !== "studio") {
      throw new Error(
        `binaryType expects category "${binaryTypeConfig.category}", but manifest contains "RobloxStudio.zip" (studio)`,
      );
    }
  } else {
    throw new Error(
      "bad/unrecognized rbxPkgManifest: no RobloxApp.zip or RobloxStudio.zip entry found",
    );
  }

  return { packages, packageHashes, entries, category, versionPath };
}

async function writeAppSettings(outDir) {
  await writeFile(
    path.join(outDir, "AppSettings.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<Settings>\n\t<ContentFolder>content</ContentFolder>\n\t<BaseUrl>http://www.roblox.com</BaseUrl>\n</Settings>\n`,
  );
}

async function extractWithJsZip(buf, destRoot) {
  const zip = await JSZip.loadAsync(buf);
  const resolvedRoot = path.resolve(destRoot);

  for (const entry of Object.values(zip.files)) {
    // rdd normalizes backslashes in zip entry paths before writing.
    const fixedName = entry.name.replace(/\\/g, "/");
    const destPath = path.resolve(resolvedRoot, fixedName);
    if (
      destPath !== resolvedRoot &&
      !destPath.startsWith(resolvedRoot + path.sep)
    ) {
      throw new Error(`refusing zip entry outside target dir: ${entry.name}`);
    }
    if (entry.dir) {
      await mkdir(destPath, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(destPath), { recursive: true });
    const content = await entry.async("nodebuffer");
    await writeFile(destPath, content);
  }
}

async function extractPackageBuffer(
  buf,
  pkgName,
  destRoot,
  { tmpDir, useTar = true, extractZip } = {},
) {
  await mkdir(destRoot, { recursive: true });
  if (typeof extractZip === "function") {
    const zipPath = path.join(tmpDir, `${Date.now()}-${Math.random().toString(16).slice(2)}-${pkgName}`);
    await writeFile(zipPath, buf);
    try {
      await extractZip(zipPath, destRoot);
    } finally {
      await rm(zipPath, { force: true }).catch(() => {});
    }
    return "custom extractor";
  }
  if (useTar && TAR_EXE && existsSync(TAR_EXE)) {
    const zipPath = path.join(tmpDir, `${Date.now()}-${Math.random().toString(16).slice(2)}-${pkgName}`);
    await writeFile(zipPath, buf);
    try {
      await execFileAsync(TAR_EXE, ["-xf", zipPath, "-C", destRoot]);
      return "tar.exe";
    } catch {
      // Fall back to JSZip if bsdtar fails on an archive.
    } finally {
      await rm(zipPath, { force: true }).catch(() => {});
    }
  }
  await extractWithJsZip(buf, destRoot);
  return "JSZip";
}

function verifyMd5(buf, expectedMd5, pkgName) {
  if (!expectedMd5) return;
  const actual = createHash("md5").update(buf).digest("hex");
  if (actual !== expectedMd5) {
    throw new Error(`MD5 mismatch for ${pkgName}: expected ${expectedMd5}, got ${actual}`);
  }
}

async function downloadAndExtractPackage(
  versionPath,
  pkgName,
  extractRoot,
  outDir,
  {
    pkgIndex = 0,
    expectedMd5,
    hosts,
    customHosts,
    retries = DEFAULT_RETRIES,
    timeoutMs = DEFAULT_BINARY_TIMEOUT_MS,
    fetchImpl = fetch,
    tmpDir,
    useTar = true,
    extractZip,
  } = {},
) {
  const urls = cdnUrlsFor(versionPath, pkgName, hosts);
  const fallbackUrls = cdnFallbackUrlsFor(versionPath, pkgName, customHosts);
  const buf = await fetchBuffer(urls, {
    startIndex: pkgIndex,
    retries,
    timeoutMs,
    fallbackUrls,
    fetchImpl,
    verify: expectedMd5 ? (data) => verifyMd5(data, expectedMd5, pkgName) : undefined,
  });
  const destRoot = path.join(outDir, extractRoot);
  return extractPackageBuffer(buf, pkgName, destRoot, { tmpDir, useTar, extractZip });
}

export async function downloadWindows({
  args,
  extractRootsTable,
  binaryTypeConfig,
  fetchImpl = fetch,
  extractZip,
}) {
  const outDir = path.resolve(args.out);
  await mkdir(outDir, { recursive: true });
  const quiet = Boolean(args.quiet);
  const log = quiet ? () => {} : (...m) => console.log(...m);
  const hosts = normalizeHosts(args.hosts);
  const retries = Math.max(1, Number(args.retries) || DEFAULT_RETRIES);
  const concurrency = Math.max(1, Number(args.concurrency) || DEFAULT_WINDOWS_CONCURRENCY);
  const useTar = args.useTar !== false;

  log(`Resolving ${args.binaryType} version...`);
  const version = args.version
    ? normalizeVersion(args.version)
    : await resolveVersion(args.channel, args.binaryType, { fetchImpl });
  log(`  version: ${version}`);

  const { versionPath: initialVersionPath } = buildVersionPath({
    channel: args.channel,
    binaryTypeConfig,
    arch: args.arch,
    version,
    hostPath: hosts[0],
  });

  log(`Fetching package manifest...`);
  const { packages, packageHashes, category, versionPath } = await getPackageManifest(
    initialVersionPath,
    args.channel,
    binaryTypeConfig,
    args.arch,
    version,
    {
      hosts,
      customHosts: args.hosts,
      fetchImpl,
      retries,
      timeoutMs: args.manifestTimeoutMs || DEFAULT_TEXT_TIMEOUT_MS,
    },
  );
  log(`  ${packages.length} packages listed (category: ${category})`);

  const roots = extractRootsTable[category];
  if (!roots)
    throw new Error(`No extract-root table for category "${category}"`);

  const tmpDir = await mkdtemp(path.join(tmpdir(), "rdd-"));
  try {
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, Math.max(1, packages.length));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < packages.length) {
          const idx = nextIndex++;
          const pkgName = packages[idx];
          const expectedMd5 = packageHashes[pkgName];
          const extractRoot = roots[pkgName];
          if (extractRoot === undefined) {
            // Matches rdd's own behavior: unknown packages aren't dropped, they
            // get placed at the root of the output so nothing is silently lost.
            if (!quiet) {
              console.warn(
                `  ! "${pkgName}" not in extract-root table — placing at output root, same as rdd does for unknown packages`,
              );
            }
            const buf = await fetchBuffer(cdnUrlsFor(versionPath, pkgName, hosts), {
              startIndex: idx,
              retries,
              timeoutMs: args.timeoutMs || DEFAULT_BINARY_TIMEOUT_MS,
              fallbackUrls: cdnFallbackUrlsFor(versionPath, pkgName, args.hosts),
              fetchImpl,
              verify: expectedMd5 ? (data) => verifyMd5(data, expectedMd5, pkgName) : undefined,
            });
            await writeFile(path.join(outDir, pkgName), buf);
            continue;
          }
          const extractor = await downloadAndExtractPackage(versionPath, pkgName, extractRoot, outDir, {
            pkgIndex: idx,
            expectedMd5,
            hosts,
            customHosts: args.hosts,
            retries,
            timeoutMs: args.timeoutMs || DEFAULT_BINARY_TIMEOUT_MS,
            fetchImpl,
            tmpDir,
            useTar,
            extractZip,
          });
          log(`  -> ${pkgName}  (extracted into ${extractRoot || "."} with ${extractor})`);
        }
      }),
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  log("Writing AppSettings.xml...");
  await writeAppSettings(outDir);

  const exePath = path.join(
    outDir,
    category === "studio" ? "RobloxStudioBeta.exe" : "RobloxPlayerBeta.exe",
  );
  log(`\nDone. Extracted to: ${outDir}`);
  if (existsSync(exePath)) log(`Executable: ${exePath}`);
}

// ---- Mac: single direct zip, no manifest ----

export async function downloadMac({ args, binaryTypeConfig, fetchImpl = fetch }) {
  const outDir = path.resolve(args.out);
  await mkdir(outDir, { recursive: true });
  const quiet = Boolean(args.quiet);
  const log = quiet ? () => {} : (...m) => console.log(...m);
  const hosts = normalizeHosts(args.hosts);
  const retries = Math.max(1, Number(args.retries) || DEFAULT_RETRIES);

  log(`Resolving ${args.binaryType} version...`);
  const version = args.version
    ? normalizeVersion(args.version)
    : await resolveVersion(args.channel, args.binaryType, { fetchImpl });
  log(`  version: ${version}`);

  const { versionPath, resolvedArch } = buildVersionPath({
    channel: args.channel,
    binaryTypeConfig,
    arch: args.arch,
    version,
    hostPath: hosts[0],
  });
  log(`  arch: ${resolvedArch}`);

  const zipFileName = binaryTypeConfig.zipFileName;
  const urls = cdnUrlsFor(versionPath, zipFileName, hosts);
  log(`Downloading ${zipFileName}...`);
  const buf = await fetchBuffer(urls, {
    retries,
    timeoutMs: args.timeoutMs || DEFAULT_BINARY_TIMEOUT_MS,
    fallbackUrls: cdnFallbackUrlsFor(versionPath, zipFileName, args.hosts),
    fetchImpl,
  });

  const outFileName = `${args.channel}-${args.binaryType}-${version}.zip`;
  const outPath = path.join(outDir, outFileName);
  await writeFile(outPath, buf);

  log(`\nDone. Saved: ${outPath}`);
  log(
    `(Mac builds ship as a single pre-assembled zip — rdd doesn't do package-by-package extraction for these, and neither do we. Unzip it directly.)`,
  );
}

// ---- Web: WebClient.fsindex.txt (or legacy WebClient.metadata.json) file list ----

const WEB_ROOT_FILES = ["WasmPlayer.js", "WebClient.js", "WebClient.wasm"];
const WEB_OPTIONAL_FILES = ["audio-processor-fast.js", "WebFlags.json"];
const WEB_CONCURRENCY = 16;

export function parseFsIndex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const header = "rbxfsindex 1\n";
  if (buf.subarray(0, header.length).toString("utf8") !== header) {
    throw new Error("WebClient.fsindex.txt: unsupported header");
  }

  const entries = [];
  let prev = Buffer.alloc(0);
  let pos = header.length;

  while (pos < buf.length) {
    const t1 = buf.indexOf(9, pos);
    const t2 = t1 >= 0 ? buf.indexOf(9, t1 + 1) : -1;
    const nl = t2 >= 0 ? buf.indexOf(10, t2 + 1) : -1;
    if (t1 < 0 || t2 < 0 || nl < 0) {
      throw new Error("WebClient.fsindex.txt: truncated line");
    }

    const prefixStr = buf.subarray(pos, t1).toString("utf8");
    const suffix = buf.subarray(t1 + 1, t2);
    const sizeStr = buf.subarray(t2 + 1, nl).toString("utf8");
    if (!/^[0-9]+$/.test(prefixStr) || !/^[0-9]+$/.test(sizeStr) || suffix.includes(10)) {
      throw new Error("WebClient.fsindex.txt: malformed line");
    }

    const prefixLen = Number(prefixStr);
    if (prefixLen > prev.length) {
      throw new Error("WebClient.fsindex.txt: malformed line");
    }

    const full = Buffer.concat([prev.subarray(0, prefixLen), suffix]);
    entries.push({ path: full.toString("utf8"), size: Number(sizeStr) });
    prev = full;
    pos = nl + 1;
  }

  return entries;
}

export async function downloadWeb({ args, binaryTypeConfig, fetchImpl = fetch }) {
  const outDir = path.resolve(args.out);
  await mkdir(outDir, { recursive: true });
  const quiet = Boolean(args.quiet);
  const log = quiet ? () => {} : (...m) => console.log(...m);
  const hosts = normalizeHosts(args.hosts);
  const retries = Math.max(1, Number(args.retries) || DEFAULT_RETRIES);
  const concurrency = Math.max(1, Number(args.concurrency) || WEB_CONCURRENCY);

  log(`Resolving ${args.binaryType} version...`);
  const version = args.version
    ? normalizeVersion(args.version)
    : await resolveVersion(args.channel, args.binaryType, { fetchImpl });
  log(`  version: ${version}`);

  const { versionPath } = buildVersionPath({
    channel: args.channel,
    binaryTypeConfig,
    arch: args.arch,
    version,
    hostPath: hosts[0],
  });
  const base = `${versionPath}RobloxWebClient`;

  let indexFileName = "WebClient.fsindex.txt";
  let indexRaw;
  let metadata;

  log("Fetching WebClient.fsindex.txt...");
  try {
    indexRaw = await fetchBuffer(cdnUrlsFor(base, "/WebClient.fsindex.txt", hosts), {
      retries,
      timeoutMs: args.manifestTimeoutMs || DEFAULT_TEXT_TIMEOUT_MS,
      fallbackUrls: cdnFallbackUrlsFor(base, "/WebClient.fsindex.txt", args.hosts),
      fetchImpl,
    });
    metadata = parseFsIndex(indexRaw);
  } catch (err) {
    if (!quiet) {
      console.warn(`  WebClient.fsindex.txt failed (${err.message}), trying WebClient.metadata.json...`);
    }
    indexFileName = "WebClient.metadata.json";
    const metadataText = await fetchText(cdnUrlsFor(base, "/WebClient.metadata.json", hosts), {
      retries,
      timeoutMs: args.manifestTimeoutMs || DEFAULT_TEXT_TIMEOUT_MS,
      fallbackUrls: cdnFallbackUrlsFor(base, "/WebClient.metadata.json", args.hosts),
      fetchImpl,
    });
    indexRaw = metadataText;
    metadata = JSON.parse(metadataText);
  }
  log(`  ${metadata.length} files listed`);

  const jobs = [
    ...WEB_ROOT_FILES.map((name) => ({ rel: `/${name}`, optional: false })),
    ...WEB_OPTIONAL_FILES.map((name) => ({ rel: `/${name}`, optional: true })),
    ...metadata.map((f) => ({ rel: f.path, optional: true })),
  ];

  await writeFile(path.join(outDir, indexFileName), indexRaw);

  let done = 0;
  const failed = [];
  let next = 0;
  async function worker() {
    while (next < jobs.length) {
      const idx = next++;
      const { rel, optional } = jobs[idx];
      const destPath = path.resolve(outDir, "." + rel);
      if (!destPath.startsWith(outDir + path.sep)) {
        throw new Error(`refusing path outside output dir: ${rel}`);
      }
      try {
        const buf = await fetchBuffer(cdnUrlsFor(base, rel, hosts), {
          startIndex: idx,
          retries,
          timeoutMs: args.timeoutMs || DEFAULT_BINARY_TIMEOUT_MS,
          fallbackUrls: cdnFallbackUrlsFor(base, rel, args.hosts),
          fetchImpl,
        });
        await mkdir(path.dirname(destPath), { recursive: true });
        await writeFile(destPath, buf);
      } catch (err) {
        if (!optional) throw err;
        failed.push({ path: rel, error: err.message });
      }
      if (++done % 200 === 0) log(`  ${done}/${jobs.length}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, jobs.length)) }, worker));

  // Optional top-level files aren't in the metadata and may be absent;
  // WebFlags.json returned 403 on every live version tested.
  const optionalRoot = new Set(WEB_OPTIONAL_FILES.map((n) => `/${n}`));
  const missing = failed.filter((f) => !optionalRoot.has(f.path));
  await writeFile(
    path.join(outDir, "download-report.json"),
    JSON.stringify(
      {
        version,
        status: missing.length ? "partial" : "complete",
        metadataFiles: metadata.length,
        failures: missing,
      },
      null,
      2,
    ),
  );

  if (missing.length && !quiet) {
    console.warn(`\n${missing.length} file(s) failed (see download-report.json):`);
    for (const f of missing.slice(0, 20)) console.warn(`  ${f.path} (${f.error})`);
  }
  log(`\nDone. Saved to: ${outDir}`);
}

export async function run({ args, extractRootsTable, binaryTypesTable, fetchImpl = fetch, extractZip }) {
  const binaryTypeConfig = (binaryTypesTable || STATIC_BINARY_TYPES)[
    args.binaryType
  ];
  if (!binaryTypeConfig) {
    throw new Error(
      `Unknown binaryType "${args.binaryType}". Supported: ${Object.keys(STATIC_BINARY_TYPES).join(", ")}`,
    );
  }

  if (binaryTypeConfig.platform === "mac") {
    await downloadMac({ args, binaryTypeConfig, fetchImpl });
  } else if (binaryTypeConfig.platform === "web") {
    await downloadWeb({ args, binaryTypeConfig, fetchImpl });
  } else {
    await downloadWindows({ args, extractRootsTable, binaryTypeConfig, fetchImpl, extractZip });
  }
}
