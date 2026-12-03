import { describe, it, expect, afterEach } from "vitest";
import os from "os";
import path from "path";
import {
  isAllowedExtensionOrigin,
  isFilesystemRootPath,
  isLocalExtensionRequest,
} from "../src/core/utils/serverSecurity.js";

const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";

function extensionRequest(origin: string) {
  return {
    headers: { origin, "x-client-mode": "chrome-extension" },
    socket: { remoteAddress: "127.0.0.1" },
  } as any;
}

afterEach(() => {
  delete process.env.SUPERAGENT_EXTENSION_ALLOWLIST;
});

describe("extension origin allowlist", () => {
  it("keeps local extension requests working when no allowlist is configured", () => {
    expect(isAllowedExtensionOrigin(`chrome-extension://${EXTENSION_ID}`)).toBe(true);
    expect(isLocalExtensionRequest(extensionRequest(`chrome-extension://${EXTENSION_ID}`))).toBe(true);
  });

  it("rejects an origin that is not in the configured allowlist", () => {
    process.env.SUPERAGENT_EXTENSION_ALLOWLIST = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    expect(isAllowedExtensionOrigin(`chrome-extension://${EXTENSION_ID}`)).toBe(false);
    expect(isLocalExtensionRequest(extensionRequest(`chrome-extension://${EXTENSION_ID}`))).toBe(false);
  });

  it("accepts a listed origin regardless of case", () => {
    process.env.SUPERAGENT_EXTENSION_ALLOWLIST = EXTENSION_ID.toUpperCase();
    expect(isAllowedExtensionOrigin(`chrome-extension://${EXTENSION_ID}`)).toBe(true);
  });

  it("always rejects non-extension origins", () => {
    expect(isAllowedExtensionOrigin("https://example.com")).toBe(false);
    expect(isAllowedExtensionOrigin("")).toBe(false);
  });
});

describe("filesystem root rejection", () => {
  it("detects drive and POSIX roots", () => {
    expect(isFilesystemRootPath(path.parse(process.cwd()).root)).toBe(true);
    if (process.platform !== "win32") expect(isFilesystemRootPath("/")).toBe(true);
  });

  it("accepts a normal directory", () => {
    expect(isFilesystemRootPath(path.join(os.tmpdir(), "superagent-workspace"))).toBe(false);
  });
});
