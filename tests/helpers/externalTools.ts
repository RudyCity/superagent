import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

type SkipContext = { skip: (note?: string) => void };

const executableCache = new Map<string, boolean>();
const pythonModuleCache = new Map<string, boolean>();
let officeEngineCache: boolean | undefined;

const LIBRE_OFFICE_PATHS = [
  "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
  "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
];

// The product resolves OpenSSL with a Git-for-Windows fallback on Windows
// (`pdfSigning.ts`), so a machine with Git but no OpenSSL on PATH is fully
// functional. Mirroring that here keeps the guard from hiding real coverage there.
const GIT_OPENSSL_PATH = "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe";

const INSTALL_HINTS: Record<string, string> = {
  ffmpeg: "install FFmpeg and put it on PATH (Windows: winget install Gyan.FFmpeg, choco install ffmpeg, or scoop install ffmpeg)",
  tesseract: "install Tesseract OCR and put it on PATH",
  openssl: "install OpenSSL; on Windows Git for Windows already ships one at " + GIT_OPENSSL_PATH,
};

/**
 * `SUPERAGENT_REQUIRE_HOST_TOOLS` turns a missing-tool skip into a failure so a CI
 * runner cannot silently lose coverage. It accepts `1`/`true`/`*` for every tool, or
 * a comma-separated list such as `ffmpeg,openssl` to enforce only the tools the
 * runner is known to provide.
 */
export function hostToolsRequired(tools: string[] = []): boolean {
  const raw = process.env.SUPERAGENT_REQUIRE_HOST_TOOLS?.trim().toLowerCase();
  if (!raw) return false;
  if (["1", "true", "yes", "*"].includes(raw)) return true;
  const required = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
  return tools.some((tool) => required.includes(tool.toLowerCase()));
}

function skipOrFail(ctx: SkipContext, reason: string, tools: string[]): void {
  if (hostToolsRequired(tools)) {
    throw new Error(`SUPERAGENT_REQUIRE_HOST_TOOLS: ${reason}`);
  }
  ctx.skip(reason);
}

function describeMissing(names: string[]): string {
  return names
    .map((name) => `${name} (${INSTALL_HINTS[name] ?? `install ${name} and put it on PATH`})`)
    .join("; ");
}

function isMissingBinary(error: Error): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function hasExecutable(name: string): boolean {
  const cached = executableCache.get(name);
  if (cached !== undefined) return cached;
  let present = false;
  for (const flag of ["-version", "--version"]) {
    const result = spawnSync(name, [flag], { stdio: "ignore", windowsHide: true, timeout: 15000 });
    if (!result.error) {
      present = true;
      break;
    }
    if (!isMissingBinary(result.error)) {
      present = true;
      break;
    }
  }
  executableCache.set(name, present);
  return present;
}

export function hasPythonModule(moduleName: string): boolean {
  const cached = pythonModuleCache.get(moduleName);
  if (cached !== undefined) return cached;
  const probe = `import importlib.util,sys;sys.exit(0 if importlib.util.find_spec(${JSON.stringify(moduleName)}) else 1)`;
  const result = spawnSync("python", ["-c", probe], { stdio: "ignore", windowsHide: true, timeout: 20000 });
  const present = !result.error && result.status === 0;
  pythonModuleCache.set(moduleName, present);
  return present;
}

/**
 * OpenSSL as the product resolves it: `openssl.exe` on PATH, then Git for Windows'
 * copy on Windows; `openssl` elsewhere. Fixtures should spawn this, never the bare
 * name, so a Git-only machine does not lose signing coverage.
 */
export function opensslExecutable(): string {
  if (process.platform !== "win32") return "openssl";
  return hasExecutable("openssl.exe") ? "openssl.exe" : GIT_OPENSSL_PATH;
}

export function hasOpenssl(): boolean {
  return hasExecutable(opensslExecutable());
}

export function skipIfMissing(ctx: SkipContext, names: string[]): void {
  const missing = names.filter((name) => !hasExecutable(name));
  if (missing.length > 0) {
    skipOrFail(ctx, `missing external executable(s): ${describeMissing(missing)}`, missing);
  }
}

export function skipIfMissingOpenssl(ctx: SkipContext): void {
  if (!hasOpenssl()) {
    skipOrFail(ctx, `missing OpenSSL: ${describeMissing(["openssl"])}`, ["openssl"]);
  }
}

export function skipIfMissingPythonModules(ctx: SkipContext, modules: string[]): void {
  const missing = modules.filter((name) => !hasPythonModule(name));
  if (missing.length > 0) {
    skipOrFail(ctx, `missing host Python module(s): ${missing.join(", ")} (pip install the matching package)`, missing);
  }
}

/**
 * An office engine converts DOCX/XLSX/PPTX to PDF and rasterises pages. Mirror the
 * product's own gate (`mediaPlanner`): a LibreOffice `soffice` binary, or on Windows
 * a registered MS Office COM server reachable through pywin32 (`win32com`). Probing
 * the registry alone is not enough — `mediaEngine` needs the Python bridge too.
 */
export function hasOfficeEngine(): boolean {
  if (officeEngineCache !== undefined) return officeEngineCache;
  let present =
    hasExecutable("soffice") ||
    hasExecutable("soffice.com") ||
    LIBRE_OFFICE_PATHS.some((candidate) => existsSync(candidate));
  if (!present && process.platform === "win32" && hasPythonModule("win32com")) {
    for (const progId of ["Excel.Application", "Word.Application"]) {
      const result = spawnSync("reg", ["query", `HKCR\\${progId}\\CLSID`], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 15000,
      });
      if (!result.error && result.status === 0) {
        present = true;
        break;
      }
    }
  }
  officeEngineCache = present;
  return present;
}

export function skipIfMissingOfficeEngine(ctx: SkipContext): void {
  if (!hasOfficeEngine()) {
    skipOrFail(
      ctx,
      "no office engine: install LibreOffice (soffice on PATH or in its standard install directory), or on Windows install pywin32 and a registered MS Office COM server",
      ["soffice"],
    );
  }
}
