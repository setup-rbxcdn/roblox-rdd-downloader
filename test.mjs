import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import JSZip from "jszip";
import {
  CDN_HOSTS,
  S3_FALLBACK_HOST,
  CLIENTSETTINGS_HOSTS,
  RDD_SOURCE_URLS,
  buildVersionPath,
  download,
  fetchLiveTables,
  parsePkgManifest,
  resolveVersion,
} from "./index.mjs";

const md5 = (buf) => createHash("md5").update(buf).digest("hex");

async function makeZipBuffer(files) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  return zip.generateAsync({ type: "nodebuffer" });
}

test("CDN_HOSTS, CLIENTSETTINGS_HOSTS, and buildVersionPath shape", () => {
  assert.equal(CDN_HOSTS[0], "https://setup.rbxcdn.com");
  assert.ok(CDN_HOSTS.includes("https://setup-aws.rbxcdn.com"));
  assert.equal(CLIENTSETTINGS_HOSTS[0], "https://clientsettingscdn.roblox.com");
  assert.ok(CLIENTSETTINGS_HOSTS.includes("https://clientsettings.roblox.com"));

  const built = buildVersionPath({
    channel: "LIVE",
    binaryTypeConfig: { blobDirs: { "x86-64": "/" } },
    version: "version-abc123",
  });
  assert.equal(built.channelPath, "https://setup.rbxcdn.com");
  assert.equal(built.blobDir, "/");
  assert.equal(built.versionPath, "https://setup.rbxcdn.com/version-abc123-");
  assert.equal(built.resolvedArch, "x86-64");
});

test("parsePkgManifest extracts packages, MD5 hashes, and ignores non-zip entries", () => {
  const manifest = [
    "v0",
    "RobloxApp.zip",
    "0123456789abcdef0123456789abcdef",
    "10",
    "20",
    "RobloxPlayerInstaller.exe",
    "fedcba9876543210fedcba9876543210",
    "5",
    "5",
  ].join("\n");

  const parsed = parsePkgManifest(manifest);
  assert.deepEqual(parsed.packages, ["RobloxApp.zip"]);
  assert.deepEqual(parsed.packageHashes, {
    "RobloxApp.zip": "0123456789abcdef0123456789abcdef",
  });
  assert.equal(parsed.entries.length, 2);
});

test("resolveVersion fails over across CLIENTSETTINGS_HOSTS", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.startsWith(CLIENTSETTINGS_HOSTS[0])) {
      throw new Error("timeout");
    }
    return new Response(JSON.stringify({ clientVersionUpload: "version-999" }), {
      status: 200,
    });
  };
  const v = await resolveVersion("LIVE", "WindowsPlayer", { fetchImpl });
  assert.equal(v, "version-999");
  assert.equal(seen.length, 2);
  assert.ok(seen[0].startsWith(CLIENTSETTINGS_HOSTS[0]));
  assert.ok(seen[1].startsWith(CLIENTSETTINGS_HOSTS[1]));
});

test("downloadWindows load-balances across CDN hosts, fails over on MD5 mismatch, runs in parallel, and extracts", async (t) => {
  const out = await mkdtemp(path.join(tmpdir(), "rdd-test-"));
  t.after(() => rm(out, { recursive: true, force: true }));

  const appZip = await makeZipBuffer({
    "RobloxPlayerBeta.exe": "exe-bytes",
    "RobloxPlayerBeta.dll": "dll-bytes",
  });
  const cfgZip = await makeZipBuffer({
    "nested\\sub.json": '{"ok":true}',
  });
  const shadersZip = await makeZipBuffer({
    "s.fx": "shader",
  });

  const manifest = [
    "v0",
    "RobloxApp.zip",
    md5(appZip),
    String(appZip.length),
    "20",
    "content-configs.zip",
    md5(cfgZip),
    String(cfgZip.length),
    "20",
    "shaders.zip",
    md5(shadersZip),
    String(shadersZip.length),
    "20",
  ].join("\n");

  let inflight = 0;
  let maxInflight = 0;
  const hostHits = [];
  let corruptedOnce = false;

  const fetchImpl = async (url) => {
    const u = new URL(url);
    hostHits.push(`${u.origin}${u.pathname}`);
    if (u.pathname.endsWith("rbxPkgManifest.txt")) {
      return new Response(manifest, { status: 200 });
    }
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    await new Promise((r) => setTimeout(r, 25));
    inflight--;

    if (u.pathname.endsWith("RobloxApp.zip")) {
      // Simulate transient 502 on cdn1 for package 0
      if (u.origin === "https://cdn1.example") {
        return new Response("bad gateway", { status: 502 });
      }
      return new Response(appZip, { status: 200 });
    }
    if (u.pathname.endsWith("content-configs.zip")) {
      // Simulate corrupted bytes once on first attempt (triggers MD5 mismatch -> failover)
      if (!corruptedOnce) {
        corruptedOnce = true;
        return new Response(Buffer.from("corrupted"), { status: 200 });
      }
      return new Response(cfgZip, { status: 200 });
    }
    if (u.pathname.endsWith("shaders.zip")) {
      return new Response(shadersZip, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const result = await download({
    binaryType: "WindowsPlayer",
    version: "version-abc123",
    out,
    concurrency: 3,
    hosts: ["https://cdn1.example", "https://cdn2.example", "https://cdn3.example"],
    quiet: true,
    fetchImpl,
  });

  assert.equal(result.outDir, out);
  assert.ok(maxInflight >= 2, `expected parallel downloads, got maxInflight=${maxInflight}`);
  // Package 0 started on cdn1 (failed 502) -> failed over to cdn2; package 1 started on cdn2 (MD5 fail) -> cdn3; package 2 started on cdn3
  assert.ok(hostHits.includes("https://cdn1.example/version-abc123-RobloxApp.zip"));
  assert.ok(hostHits.includes("https://cdn2.example/version-abc123-RobloxApp.zip"));
  assert.ok(hostHits.includes("https://cdn2.example/version-abc123-content-configs.zip"));
  assert.ok(hostHits.includes("https://cdn3.example/version-abc123-content-configs.zip"));
  assert.ok(hostHits.includes("https://cdn3.example/version-abc123-shaders.zip"));

  assert.equal(await readFile(path.join(out, "RobloxPlayerBeta.exe"), "utf8"), "exe-bytes");
  assert.equal(await readFile(path.join(out, "content", "configs", "nested", "sub.json"), "utf8"), '{"ok":true}');
  assert.equal(await readFile(path.join(out, "shaders", "s.fx"), "utf8"), "shader");
  assert.equal(existsSync(path.join(out, "AppSettings.xml")), true);
});

test("JSZip fallback rejects zip-slip traversal paths", async (t) => {
  const out = await mkdtemp(path.join(tmpdir(), "rdd-slip-"));
  t.after(() => rm(out, { recursive: true, force: true }));

  const evilZip = await makeZipBuffer({ "../escaped.txt": "bad" });
  const manifest = `v0\nRobloxApp.zip\n${md5(evilZip)}\n${evilZip.length}\n10\n`;

  const fetchImpl = async (url) => {
    if (url.endsWith("rbxPkgManifest.txt")) return new Response(manifest, { status: 200 });
    return new Response(evilZip, { status: 200 });
  };

  await assert.rejects(
    () =>
      download({
        binaryType: "WindowsPlayer",
        version: "version-evil",
        out,
        useTar: false,
        quiet: true,
        hosts: ["https://cdn1.example"],
        retries: 1,
        fetchImpl,
      }),
    /outside target dir/,
  );
});

test("S3_FALLBACK_HOST is not in CDN_HOSTS and is used only after all default CDN hosts fail", async (t) => {
  assert.ok(!CDN_HOSTS.includes(S3_FALLBACK_HOST));
  assert.equal(S3_FALLBACK_HOST, "https://s3.amazonaws.com/setup.roblox.com");

  const out = await mkdtemp(path.join(tmpdir(), "rdd-s3-"));
  t.after(() => rm(out, { recursive: true, force: true }));

  const appZip = await makeZipBuffer({ "RobloxPlayerBeta.exe": "s3-exe" });
  const manifest = `v0\nRobloxApp.zip\n${md5(appZip)}\n${appZip.length}\n10\n`;
  const hits = [];

  const fetchImpl = async (url) => {
    hits.push(url);
    if (url.startsWith(S3_FALLBACK_HOST)) {
      if (url.endsWith("rbxPkgManifest.txt")) return new Response(manifest, { status: 200 });
      return new Response(appZip, { status: 200 });
    }
    if (url.endsWith("rbxPkgManifest.txt")) return new Response(manifest, { status: 200 });
    return new Response("cdn down", { status: 503 });
  };

  await download({
    binaryType: "WindowsPlayer",
    version: "version-s3test",
    out,
    quiet: true,
    fetchImpl,
  });

  const pkgHits = hits.filter((u) => u.endsWith("RobloxApp.zip"));
  assert.deepEqual(pkgHits, [
    "https://setup.rbxcdn.com/version-s3test-RobloxApp.zip",
    "https://setup-aws.rbxcdn.com/version-s3test-RobloxApp.zip",
    "https://setup-ak.rbxcdn.com/version-s3test-RobloxApp.zip",
    "https://s3.amazonaws.com/setup.roblox.com/version-s3test-RobloxApp.zip",
  ]);
  assert.equal(await readFile(path.join(out, "RobloxPlayerBeta.exe"), "utf8"), "s3-exe");
});

test("channel 'production' and 'live' resolve like 'LIVE'", async () => {
  for (const ch of ["production", "PRODUCTION", "live"]) {
    const built = buildVersionPath({
      channel: ch,
      binaryTypeConfig: { blobDirs: { "x86-64": "/" } },
      version: "version-abc123",
    });
    assert.equal(built.channelPath, "https://setup.rbxcdn.com");
    assert.equal(built.versionPath, "https://setup.rbxcdn.com/version-abc123-");
  }

  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return new Response(JSON.stringify({ clientVersionUpload: "version-prod" }), { status: 200 });
  };
  assert.equal(await resolveVersion("production", "WindowsPlayer", { fetchImpl }), "version-prod");
  assert.equal(seen[0], `${CLIENTSETTINGS_HOSTS[0]}/v2/client-version/WindowsPlayer`);
});

test("fetchLiveTables fails over across RDD_SOURCE_URLS and rejects traversal paths", async () => {
  assert.equal(RDD_SOURCE_URLS.length, 3);
  assert.ok(RDD_SOURCE_URLS[0].includes("setup-rbxcdn/roblox-rdd-downloader"));
  assert.ok(RDD_SOURCE_URLS[1].includes("ActualMasterOogway/rdd"));
  assert.ok(RDD_SOURCE_URLS[2].includes("rdd.weao.gg"));

  const seen = [];
  const validSource = [
    "const extractRoots = {",
    "  player: {",
    '    "RobloxApp.zip": "",',
    '    "shaders.zip": "shaders/",',
    "  },",
    "  studio: {",
    '    "RobloxStudio.zip": "",',
    "  },",
    "};",
  ].join("\n");

  const fetchImpl = async (url) => {
    seen.push(url);
    if (url === RDD_SOURCE_URLS[0]) return new Response("not found", { status: 404 });
    if (url === RDD_SOURCE_URLS[1]) {
      return new Response('const extractRoots = {\n  player: { "RobloxApp.zip": "../evil/" },\n  studio: {},\n};', { status: 200 });
    }
    return new Response(validSource, { status: 200 });
  };

  const live = await fetchLiveTables({ fetchImpl });
  assert.deepEqual(seen, RDD_SOURCE_URLS);
  assert.equal(live.extractRoots.player["shaders.zip"], "shaders/");
});
