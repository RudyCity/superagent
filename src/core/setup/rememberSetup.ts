import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getGlobalConfigDir } from "../config/paths.js";
import { type DownloadProgressCallback, logSetupDebug } from "../androidSetup.js";

const REMEMBER_RELEASE_API_URL = "https://api.github.com/repos/RudyCity/remember/releases/latest";

let cachedRememberInstalled: boolean | null = null;

export function clearRememberCache(): void {
  cachedRememberInstalled = null;
}

export function getRememberBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "remember.exe" : "remember";
}

export function getRememberAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "win32" && arch === "x64") return "remember-windows-x64.exe";
  if (platform === "linux" && arch === "x64") return "remember-linux-x64";
  if (platform === "darwin" && arch === "arm64") return "remember-darwin-arm64";
  return null;
}

export function getLocalRememberBinDir(): string {
  return path.join(getGlobalConfigDir(), "bin");
}

export function getLocalRememberPath(): string {
  return path.join(getLocalRememberBinDir(), getRememberBinaryName());
}

export function getRememberDataBinPath(): string {
  return path.join(getGlobalConfigDir(), "remember", "bin", getRememberBinaryName());
}

export function resolveExistingRememberPath(): string | null {
  for (const key of ["REMEMBER_BIN", "SUPERAGENT_REMEMBER_BIN"] as const) {
    const raw = process.env[key]?.trim();
    if (raw && fsSync.existsSync(raw)) {
      try {
        if (fsSync.statSync(raw).isFile()) return raw;
      } catch {}
    }
  }
  for (const candidate of [getLocalRememberPath(), getRememberDataBinPath()]) {
    try {
      if (fsSync.existsSync(candidate) && fsSync.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {}
  }
  return null;
}

export function findSiblingRememberBuild(
  repoRoot: string = process.cwd(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  const exe = getRememberBinaryName(platform);
  const candidates = [
    path.resolve(repoRoot, "..", "remember", "target", "release", exe),
    path.resolve(repoRoot, "..", "remember", "target", "debug", exe),
  ];
  for (const candidate of candidates) {
    try {
      if (fsSync.existsSync(candidate) && fsSync.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {}
  }
  return null;
}

export async function isRememberInstalled(): Promise<boolean> {
  if (cachedRememberInstalled !== null) return cachedRememberInstalled;
  const found = resolveExistingRememberPath() !== null;
  cachedRememberInstalled = found;
  return found;
}

function parseSha256ForAsset(sumsText: string, assetName: string): string | null {
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const match = rawLine.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match && match[2].trim() === assetName) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

async function writeBinaryAtomically(targetPath: string, data: Buffer): Promise<void> {
  if (process.platform === "win32" && data.subarray(0, 2).toString("ascii") !== "MZ") {
    throw new Error("Downloaded remember binary is not a valid Windows executable.");
  }
  if (data.length < 100_000) {
    throw new Error(`Downloaded remember binary is unexpectedly small (${data.length} bytes).`);
  }
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, data);
  try {
    if (process.platform !== "win32") {
      await fs.chmod(tempPath, 0o755);
    }
    await fs.rename(tempPath, targetPath);
    if (process.platform !== "win32") {
      await fs.chmod(targetPath, 0o755);
    }
  } catch (err) {
    try {
      await fs.rm(tempPath, { force: true });
    } catch {}
    throw err;
  }
}

export async function ensureRememberInstalled(
  onProgress?: DownloadProgressCallback,
  options?: {
    repoRoot?: string;
    fetchImpl?: typeof fetch;
    releaseApiUrl?: string;
    assetName?: string | null;
  },
): Promise<{ status: "already-installed" | "staged-local" | "downloaded"; path: string }> {
  const existing = resolveExistingRememberPath();
  if (existing) {
    cachedRememberInstalled = true;
    onProgress?.(0, 0, "done");
    return { status: "already-installed", path: existing };
  }

  const targetPath = getLocalRememberPath();

  // Prefer copying a sibling local build when present (dev checkouts).
  const sibling = findSiblingRememberBuild(options?.repoRoot);
  if (sibling) {
    const data = await fs.readFile(sibling);
    await writeBinaryAtomically(targetPath, data);
    cachedRememberInstalled = true;
    await logSetupDebug(`Remember binary staged from local build: ${sibling} -> ${targetPath}`);
    onProgress?.(data.length, data.length, "done");
    return { status: "staged-local", path: targetPath };
  }

  const assetName = options?.assetName === undefined ? getRememberAssetName() : options.assetName;
  if (!assetName) {
    throw new Error(`No prebuilt remember release asset configured for ${process.platform}/${process.arch}.`);
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  const apiUrl = options?.releaseApiUrl ?? REMEMBER_RELEASE_API_URL;
  await logSetupDebug(`Checking latest remember release from ${apiUrl}...`);
  onProgress?.(0, 0, "downloading");

  const metaRes = await fetchFn(apiUrl, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "superagent-setup" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!metaRes.ok) {
    throw new Error(`Failed to fetch remember release metadata: HTTP ${metaRes.status}`);
  }
  const release = (await metaRes.json()) as {
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const binaryAsset = assets.find((a) => a.name === assetName && typeof a.browser_download_url === "string");
  if (!binaryAsset?.browser_download_url) {
    throw new Error(`Release asset "${assetName}" not found in latest RudyCity/remember release.`);
  }

  const sumsAsset = assets.find((a) => a.name === "SHA256SUMS.txt" && typeof a.browser_download_url === "string");
  let expectedSha: string | null = null;
  if (sumsAsset?.browser_download_url) {
    const sumsRes = await fetchFn(sumsAsset.browser_download_url, {
      headers: { "User-Agent": "superagent-setup" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!sumsRes.ok) {
      throw new Error(`Failed to download remember SHA256SUMS.txt: HTTP ${sumsRes.status}`);
    }
    expectedSha = parseSha256ForAsset(await sumsRes.text(), assetName);
    if (!expectedSha) {
      throw new Error(`SHA256SUMS.txt does not contain checksum for "${assetName}".`);
    }
  }

  const binRes = await fetchFn(binaryAsset.browser_download_url, {
    headers: { "User-Agent": "superagent-setup" },
    signal: AbortSignal.timeout(60_000),
  });
  if (!binRes.ok) {
    throw new Error(`Failed to download remember binary: HTTP ${binRes.status}`);
  }

  const totalBytes = parseInt(binRes.headers.get("content-length") || "0", 10) || 0;
  let totalBuffer: Buffer;
  if (binRes.body && typeof (binRes.body as any).getReader === "function") {
    const reader = (binRes.body as any).getReader();
    const chunks: Uint8Array[] = [];
    let downloadedBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        downloadedBytes += value.length;
        onProgress?.(downloadedBytes, totalBytes, "downloading");
      }
    }
    totalBuffer = Buffer.concat(chunks);
  } else {
    totalBuffer = Buffer.from(await binRes.arrayBuffer());
    onProgress?.(totalBuffer.length, totalBytes || totalBuffer.length, "downloading");
  }

  if (expectedSha) {
    const actualSha = crypto.createHash("sha256").update(totalBuffer).digest("hex").toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${assetName}: expected ${expectedSha}, got ${actualSha}`);
    }
  }

  await writeBinaryAtomically(targetPath, totalBuffer);
  cachedRememberInstalled = true;
  await logSetupDebug(`Remember binary downloaded and installed to ${targetPath}`);
  onProgress?.(totalBuffer.length, totalBuffer.length, "done");
  return { status: "downloaded", path: targetPath };
}
