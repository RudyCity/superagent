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

export function skipIfMissing(ctx: SkipContext, names: string[]): void {
  const missing = names.filter((name) => !hasExecutable(name));
  if (missing.length > 0) {
    ctx.skip(`missing external executable(s): ${missing.join(", ")}`);
  }
}

export function skipIfMissingPythonModules(ctx: SkipContext, modules: string[]): void {
  const missing = modules.filter((name) => !hasPythonModule(name));
  if (missing.length > 0) {
    ctx.skip(`missing host Python module(s): ${missing.join(", ")}`);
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
    ctx.skip("no office engine: neither LibreOffice (soffice) nor a registered MS Office COM server is available");
  }
}
