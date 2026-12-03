import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getVisionModelStatus,
  handleVisionModelRoute,
  startVisionModelDownload,
} from "../src/core/runtime/visionModelApi.js";
import { visionModelCacheDir } from "../src/core/runtime/visionPythonRuntime.js";

const originalHfHome = process.env.HF_HOME;
const originalCacheDir = process.env.SUPERAGENT_VISION_CACHE_DIR;
const tempRoots: string[] = [];

function tempCache(withWeights: boolean, sizeBytes = 2 * 1024 * 1024): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-api-cache-"));
  tempRoots.push(dir);
  process.env.HF_HOME = dir;
  if (withWeights) {
    const snapshot = path.join(dir, "hub", "models--racineai--UI-DETR-1", "snapshots", "rev1");
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, "model.pth"), Buffer.alloc(sizeBytes, 1));
  }
  return dir;
}

function fakeResponse() {
  return { status: 0, body: undefined as any };
}

afterEach(() => {
  if (originalHfHome === undefined) delete process.env.HF_HOME;
  else process.env.HF_HOME = originalHfHome;
  if (originalCacheDir === undefined) delete process.env.SUPERAGENT_VISION_CACHE_DIR;
  else process.env.SUPERAGENT_VISION_CACHE_DIR = originalCacheDir;
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("vision model status API", () => {
  it("reports missing weights with the one-time download size", async () => {
    tempCache(false);
    const status = await getVisionModelStatus();
    expect(status.weightsReady).toBe(false);
    expect(status.weightsPath).toBeNull();
    expect(status.sizeMb).toBe(510);
    expect(status.domEngineAvailable).toBe(true);
    expect(status.downloading).toBe(false);
    expect(status.cacheDir).toBe(path.resolve(process.env.HF_HOME!));
  });

  it("reports cached weights with their real size", async () => {
    tempCache(true, 3 * 1024 * 1024);
    const status = await getVisionModelStatus();
    expect(status.weightsReady).toBe(true);
    expect(status.weightsPath).toMatch(/model\.pth$/);
    expect(status.sizeMb).toBe(3);
  });

  it("honours SUPERAGENT_VISION_CACHE_DIR when HF_HOME is unset", () => {
    delete process.env.HF_HOME;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-alt-cache-"));
    tempRoots.push(dir);
    process.env.SUPERAGENT_VISION_CACHE_DIR = dir;
    expect(visionModelCacheDir()).toBe(path.resolve(dir));
  });

  it("serves status and refuses to re-download existing weights", async () => {
    tempCache(true);
    const statusRes = fakeResponse();
    const handled = await handleVisionModelRoute(
      { method: "GET" },
      statusRes,
      "/api/browser/vision-model/status",
      (res, code, data) => {
        res.status = code;
        res.body = data;
      }
    );
    expect(handled).toBe(true);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.ok).toBe(true);
    expect(statusRes.body.weightsReady).toBe(true);

    const downloadRes = fakeResponse();
    expect(
      await handleVisionModelRoute(
        { method: "POST" },
        downloadRes,
        "/api/browser/vision-model/download",
        (res, code, data) => {
          res.status = code;
          res.body = data;
        }
      )
    ).toBe(true);
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.body.started).toBe(false);
    expect(downloadRes.body.reason).toBe("already downloaded");
    expect(startVisionModelDownload().alreadyRunning).toBe(false);
  });

  it("ignores unrelated paths so normal routing continues", async () => {
    const res = fakeResponse();
    expect(
      await handleVisionModelRoute({ method: "GET" }, res, "/api/status", () => {
        throw new Error("must not respond");
      })
    ).toBe(false);
  });
});
