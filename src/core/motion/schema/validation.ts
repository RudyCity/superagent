import { MOTION_SCHEMA_VERSION } from "./types.js";
import type { MotionEdit, MotionKeyframe, MotionMultiTrack, MotionProject, MotionTrack, MotionTrackClip } from "./types.js";
import { MOTION_FONT_FAMILIES } from "./fontCatalog.js";
import { isAllowedMotionFont } from "../assets/motionFonts.js";

export class MotionValidationError extends Error {
  constructor(public readonly diagnostics: string[]) {
    super("Invalid SuperAgent Studio data: " + diagnostics.join("; "));
    this.name = "MotionValidationError";
  }
}

const color = /^#[0-9a-fA-F]{6}$/;
const id = /^[a-z][a-z0-9-]{1,63}$/;
const clipTrackId = /^[a-zA-Z0-9_-]{1,128}$/;
const propertyNames = new Set(["x", "y", "opacity", "rotation", "scale", "scaleX", "scaleY", "strokeDashoffset"]);
const easingNames = new Set([
  "linear",
  "step",
  "easeInOut",
  "easeOutBack",
  "easeIn",
  "easeOut",
  "bounce",
  "easeOutExpo",
  "easeOutQuart",
  "easeOutCubic",
  "spring",
  "apple",
]);
const fontNames = new Set<string>(MOTION_FONT_FAMILIES);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function allowedKeys(value: Record<string, unknown>, keys: string[], location: string, errors: string[]): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) errors.push(location + ": unsupported field " + key);
  }
}
function finite(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}
function integer(value: unknown, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && finite(value, min, max);
}
function string(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

export function validateStudioInteractionGraph(
  raw: unknown,
  layerIds: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  if (!record(raw)) return ["interactionGraph: expected object"];
  allowedKeys(raw, ["version", "bindings"], "interactionGraph", errors);
  if (raw.version !== 1) errors.push("interactionGraph: expected version 1");
  if (!Array.isArray(raw.bindings) || raw.bindings.length > 12) {
    errors.push("interactionGraph: bindings must be an array of up to 12 entries");
    return errors;
  }
  const names = new Set<string>();
  raw.bindings.forEach((value: unknown, i: number) => {
    const at = "interactionGraph.bindings[" + i + "]";
    if (!record(value)) { errors.push(at + ": expected object"); return; }
    allowedKeys(value, ["id", "event", "action", "target", "layerId", "progress"], at, errors);
    if (!string(value.id, 64) || !id.test(value.id) || names.has(value.id)) {
      errors.push(at + ": invalid or duplicate binding id");
    } else names.add(value.id);
    if (!["ready", "click", "mouseenter", "mouseleave", "focus", "scroll"].includes(String(value.event)))
      errors.push(at + ": unsupported event");
    if (!["play", "pause", "replay", "seek"].includes(String(value.action)))
      errors.push(at + ": unsupported action");
    if (value.target !== "stage" && value.target !== "layer") errors.push(at + ": invalid target");
    if (value.target === "layer" && (!string(value.layerId, 64) || !layerIds.has(String(value.layerId))))
      errors.push(at + ": referenced layer does not exist");
    if (value.target === "stage" && value.layerId !== undefined)
      errors.push(at + ": stage must not specify layerId");
    if (value.event === "ready" && value.target !== "stage")
      errors.push(at + ": ready events must target stage");
    if (value.event === "scroll" &&
        (value.target !== "stage" || value.action !== "seek" || value.progress !== undefined))
      errors.push(at + ": scroll must seek viewport progress on stage");
    if (value.action === "seek" && value.event !== "scroll" && !finite(value.progress, 0, 1))
      errors.push(at + ": seek requires progress between 0 and 1");
    if (value.action !== "seek" && value.progress !== undefined)
      errors.push(at + ": progress is only allowed for seek");
  });
  return errors;
}

export function validateMotionTrack(raw: unknown, durationFrames: number, at = "track"): string[] {
  const errors: string[] = [];
  if (!record(raw)) return [at + ": expected object"];
  allowedKeys(raw, ["property", "keyframes"], at, errors);
  if (!propertyNames.has(String(raw.property))) errors.push(at + ": unsupported property");
  if (!Array.isArray(raw.keyframes) || raw.keyframes.length < 1 || raw.keyframes.length > 1024) {
    errors.push(at + ": keyframes must contain 1-1024 items");
    return errors;
  }
  let previousFrame = -1;
  raw.keyframes.forEach((keyframe: unknown, index: number) => {
    const location = at + ".keyframes[" + index + "]";
    if (!record(keyframe)) { errors.push(location + ": expected object"); return; }
    allowedKeys(keyframe, ["frame", "value", "easing"], location, errors);
    if (!integer(keyframe.frame, 0, durationFrames - 1) || Number(keyframe.frame) <= previousFrame) {
      errors.push(location + ": frames must be integers, increasing and inside composition");
    } else previousFrame = keyframe.frame as number;
    const range = raw.property === "opacity" ? [0, 1] : (raw.property === "scale" || raw.property === "scaleX" || raw.property === "scaleY") ? [0, 100] : raw.property === "rotation" ? [-36000, 36000] : [-100000, 100000];
    if (!finite(keyframe.value, range[0], range[1])) errors.push(location + ": invalid value");
    if (keyframe.easing !== undefined && !easingNames.has(String(keyframe.easing))) errors.push(location + ": invalid easing");
    if ((keyframe.easing === "easeOutBack" || keyframe.easing === "bounce" || keyframe.easing === "spring") && raw.property === "opacity") errors.push(location + ": overshoot easing cannot affect opacity");
  });
  return errors;
}

export function validateMotionAudio(raw: unknown, durationFrames: number): string[] {
  if (!record(raw)) return ["audio: expected object"];
  const errors: string[] = [];
  allowedKeys(raw, ["assetId", "startFrame", "volume", "fadeInFrames", "fadeOutFrames", "loop", "role"], "audio", errors);
  if (typeof raw.assetId !== "string" || !/^audio-[a-f0-9]{64}$/.test(raw.assetId)) errors.push("audio: invalid assetId");
  if (!integer(raw.startFrame, 0, durationFrames - 1)) errors.push("audio: invalid startFrame");
  if (!finite(raw.volume, 0, 2)) errors.push("audio: invalid volume");
  if (raw.loop !== undefined && typeof raw.loop !== "boolean") errors.push("audio: invalid loop");
  if (raw.role !== undefined && raw.role !== "music" && raw.role !== "voiceover") errors.push("audio: invalid role");
  if (raw.fadeInFrames !== undefined && !integer(raw.fadeInFrames, 0, durationFrames)) errors.push("audio: invalid fadeInFrames");
  if (raw.fadeOutFrames !== undefined && !integer(raw.fadeOutFrames, 0, durationFrames)) errors.push("audio: invalid fadeOutFrames");
  return errors;
}

export function validateMotionMultiTracks(raw: unknown, durationFrames: number): string[] {
  const errors: string[] = [];
  if (!Array.isArray(raw)) return ["tracks: expected array"];
  if (raw.length > 32) return ["tracks: maximum 32 tracks allowed"];
  const trackIds = new Set<string>();
  const clipIds = new Set<string>();

  raw.forEach((track: unknown, tIdx: number) => {
    const at = "tracks[" + tIdx + "]";
    if (!record(track)) { errors.push(at + ": expected object"); return; }
    allowedKeys(track, ["id", "name", "kind", "index", "muted", "locked", "clips"], at, errors);
    if (!string(track.id, 128) || !clipTrackId.test(track.id) || trackIds.has(track.id)) {
      errors.push(at + ": invalid or duplicate track id");
    } else trackIds.add(track.id);

    if (!string(track.name, 120)) errors.push(at + ": name must be 1-120 characters");
    if (track.kind !== "video" && track.kind !== "audio") errors.push(at + ": invalid track kind");
    if (track.index !== undefined && !integer(track.index, 0, 100)) errors.push(at + ": invalid track index");
    if (typeof track.muted !== "boolean") errors.push(at + ": muted must be boolean");
    if (typeof track.locked !== "boolean") errors.push(at + ": locked must be boolean");

    if (!Array.isArray(track.clips)) {
      errors.push(at + ": clips must be an array");
      return;
    }
    if (track.clips.length > 200) {
      errors.push(at + ": maximum 200 clips allowed per track");
      return;
    }

    track.clips.forEach((clip: unknown, cIdx: number) => {
      const cAt = at + ".clips[" + cIdx + "]";
      if (!record(clip)) { errors.push(cAt + ": expected object"); return; }
      allowedKeys(clip, [
        "id", "trackId", "layerId", "assetId", "kind", "name",
        "startFrame", "durationFrames", "trimInFrames", "trimOutFrames",
        "volume", "opacity", "speed"
      ], cAt, errors);

      if (!string(clip.id, 128) || !clipTrackId.test(clip.id) || clipIds.has(clip.id)) {
        errors.push(cAt + ": invalid or duplicate clip id");
      } else clipIds.add(clip.id);

      if (!string(clip.trackId, 128) || clip.trackId !== track.id) {
        errors.push(cAt + ": clip trackId must match enclosing track id");
      }
      if (clip.layerId !== undefined && (!string(clip.layerId, 64) || !id.test(clip.layerId))) {
        errors.push(cAt + ": invalid layerId");
      }
      if (clip.assetId !== undefined && typeof clip.assetId !== "string") {
        errors.push(cAt + ": invalid assetId");
      }
      if (!["video", "audio", "text", "image", "graphic"].includes(String(clip.kind))) {
        errors.push(cAt + ": invalid clip kind");
      }
      if (!string(clip.name, 120)) errors.push(cAt + ": name must be 1-120 characters");
      if (!integer(clip.startFrame, 0, 216000)) errors.push(cAt + ": invalid startFrame");
      if (!integer(clip.durationFrames, 1, 216000)) errors.push(cAt + ": invalid durationFrames");
      if (!integer(clip.trimInFrames, 0, 216000)) errors.push(cAt + ": invalid trimInFrames");
      if (!integer(clip.trimOutFrames, 0, 216000)) errors.push(cAt + ": invalid trimOutFrames");
      if (clip.volume !== undefined && !finite(clip.volume, 0, 2)) errors.push(cAt + ": invalid volume");
      if (clip.opacity !== undefined && !finite(clip.opacity, 0, 1)) errors.push(cAt + ": invalid opacity");
      if (clip.speed !== undefined && !finite(clip.speed, 0.1, 10)) errors.push(cAt + ": invalid speed");
    });
  });

  return errors;
}

export function validateMotionProject(raw: unknown): asserts raw is MotionProject {
  const errors: string[] = [];
  if (!record(raw)) throw new MotionValidationError(["project must be an object"]);
  allowedKeys(raw, ["schemaVersion", "id", "workspaceRoot", "name", "revision", "createdAt", "updatedAt", "composition"], "project", errors);
  if (raw.schemaVersion !== MOTION_SCHEMA_VERSION) errors.push("unsupported schemaVersion");
  if (!string(raw.id, 64) || !id.test(raw.id)) errors.push("invalid project id");
  if (!string(raw.workspaceRoot, 4096)) errors.push("workspaceRoot is required");
  if (!string(raw.name, 160)) errors.push("name must be 1-160 characters");
  if (!integer(raw.revision, 1, 2_000_000_000)) errors.push("invalid revision");
  for (const field of ["createdAt", "updatedAt"]) {
    if (!string(raw[field], 64) || !Number.isFinite(Date.parse(raw[field] as string))) errors.push("invalid " + field);
  }
  const c = raw.composition;
  if (!record(c)) {
    errors.push("composition is required");
  } else {
    allowedKeys(c, ["width", "height", "fps", "durationFrames", "background", "layers", "tracks", "trackedLayers", "interactionGraph", "audio", "audioTracks", "effectStack", "stackBase"], "composition", errors);
    if (c.effectStack !== undefined || c.stackBase !== undefined) {
      if (!Array.isArray(c.effectStack) || !record(c.stackBase)) {
        errors.push("effectStack and stackBase must both be present");
      } else {
        if (c.effectStack.length > 24) errors.push("effectStack must have at most 24 entries");
        const seen = new Set<string>();
        c.effectStack.forEach((value: unknown, i: number) => {
          const at = "effectStack[" + i + "]";
          if (!record(value)) { errors.push(at + ": expected object"); return; }
          allowedKeys(value, ["id", "effectId", "enabled", "targetLayerId", "params", "startFrame", "durationFrames"], at, errors);
          if (!string(value.id, 64) || !id.test(value.id) || seen.has(value.id)) errors.push(at + ": invalid/duplicate stack entry id");
          else seen.add(value.id);
          if (!string(value.effectId, 64) || !id.test(value.effectId)) errors.push(at + ": invalid effectId");
          if (typeof value.enabled !== "boolean") errors.push(at + ": enabled must be boolean");
          if (value.targetLayerId !== undefined && (!string(value.targetLayerId, 64) || !id.test(value.targetLayerId))) errors.push(at + ": invalid targetLayerId");
          if (value.startFrame !== undefined && !integer(value.startFrame, 0, Number(c.durationFrames) - 1)) errors.push(at + ": invalid start frame");
          if (value.durationFrames !== undefined && !integer(value.durationFrames, 1, Number(c.durationFrames))) errors.push(at + ": invalid duration");
          if (value.params !== undefined) {
            if (!record(value.params) || Object.keys(value.params).length > 32) errors.push(at + ": invalid params");
            else for (const [key, val] of Object.entries(value.params)) {
              if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) || key.length > 64 || !(typeof val === "boolean" ||
                  (typeof val === "number" && Number.isFinite(val)) ||
                  (typeof val === "string" && val.length <= 256 && !/[<>]/.test(val)))) errors.push(at + ": invalid parameter " + key);
            }
          }
        });
        const rawBase = c.stackBase;
        if (record(rawBase)) {
          if (rawBase.effectStack !== undefined || rawBase.stackBase !== undefined) errors.push("stackBase cannot nest stacks");
          if (rawBase.width !== c.width || rawBase.height !== c.height ||
              rawBase.durationFrames !== c.durationFrames || JSON.stringify(rawBase.fps) !== JSON.stringify(c.fps)) {
            errors.push("stackBase dimensions, duration and fps must match composition");
          }
          try { validateMotionProject({ ...raw, composition: rawBase }); }
          catch (cause) {
            errors.push("stackBase: " + (cause instanceof Error ? cause.message : String(cause)));
          }
        }
      }
    }
    if (!integer(c.width, 16, 8192) || !integer(c.height, 16, 8192)) errors.push("invalid dimensions");
    if (!integer(c.durationFrames, 1, 216000)) errors.push("durationFrames must be 1-216000");
    if (typeof c.background !== "string" || !color.test(c.background)) errors.push("invalid background color");
    if (c.audio !== undefined) errors.push(...validateMotionAudio(c.audio, c.durationFrames as number));
    if (c.audio !== undefined && c.audioTracks !== undefined) errors.push("audio and audioTracks cannot both be present");
    if (c.audioTracks !== undefined) {
      if (!Array.isArray(c.audioTracks) || c.audioTracks.length > 4) errors.push("audioTracks must have at most 4 clips");
      else c.audioTracks.forEach((track: unknown, index: number) =>
        errors.push(...validateMotionAudio(track, c.durationFrames as number).map(issue => "audioTracks[" + index + "]: " + issue)));
    }
    if (c.tracks !== undefined) {
      errors.push(...validateMotionMultiTracks(c.tracks, Number(c.durationFrames) || 216000));
    }
    if (c.trackedLayers !== undefined) {
      if (!Array.isArray(c.trackedLayers) || c.trackedLayers.length > 200) {
        errors.push("trackedLayers must be an array of up to 200 layer ids");
      } else {
        const tracked = new Set<string>();
        c.trackedLayers.forEach((value: unknown, index: number) => {
          if (typeof value !== "string" || !id.test(value) || tracked.has(value)) {
            errors.push("trackedLayers[" + index + "]: invalid or duplicate layer id");
          } else tracked.add(value);
        });
      }
    }
    if (!record(c.fps) || !integer(c.fps.numerator, 1, 240000) || !integer(c.fps.denominator, 1, 1001) ||
      Number(c.fps.numerator) / Number(c.fps.denominator) > 240 || Number(c.fps.numerator) / Number(c.fps.denominator) < 1) {
      errors.push("invalid rational fps");
    } else allowedKeys(c.fps, ["numerator", "denominator"], "fps", errors);
    if (!Array.isArray(c.layers) || c.layers.length > 200) {
      errors.push("layers must be an array of up to 200");
    } else {
      const layerIds = new Set<string>();
      c.layers.forEach((layer: unknown, i) => {
        const at = "layers[" + i + "]";
        if (!record(layer)) { errors.push(at + ": expected object"); return; }
        const kind = layer.kind;
        const common = ["id", "kind", "x", "y", "width", "height", "rotation", "opacity", "fill", "tracks", "scale", "scaleX", "scaleY"];
        allowedKeys(layer, kind === "text" ? [...common, "text", "fontSize", "fontFamily"] :
          kind === "image" ? [...common, "assetId"] :
          kind === "video" ? [...common, "assetId", "startFrame", "trimInSeconds", "trimOutSeconds", "speedMultiplier", "loop"] :
          kind === "rect" ? [...common, "cornerRadius"] :
          kind === "path" ? [...common, "d", "stroke", "strokeWidth", "strokeDasharray", "strokeDashoffset", "fillRule"] : common, at, errors);
        if (kind !== "text" && kind !== "rect" && kind !== "image" && kind !== "video" && kind !== "path") errors.push(at + ": unsupported layer kind");
        if (kind === "path") {
          if (typeof layer.d !== "string" || !layer.d.trim() || layer.d.length > 262144) errors.push(at + ": invalid path data d");
          if (layer.stroke !== undefined && (typeof layer.stroke !== "string" || (!color.test(layer.stroke) && layer.stroke !== "none"))) {
            errors.push(at + ": invalid stroke color");
          }
          if (layer.strokeWidth !== undefined && !finite(layer.strokeWidth, 0, 1000)) errors.push(at + ": invalid strokeWidth");
          if (layer.fillRule !== undefined && layer.fillRule !== "nonzero" && layer.fillRule !== "evenodd") errors.push(at + ": invalid fillRule");
          if (layer.strokeDasharray !== undefined) {
            if (!Array.isArray(layer.strokeDasharray) || layer.strokeDasharray.some(n => !finite(n, 0, 10000))) {
              errors.push(at + ": invalid strokeDasharray");
            }
          }
          if (layer.strokeDashoffset !== undefined && !finite(layer.strokeDashoffset, -100000, 100000)) errors.push(at + ": invalid strokeDashoffset");
        }
        if (kind === "video") {
          if (typeof layer.assetId !== "string" || !/^(?:asset|video)-[a-f0-9]{64}$/.test(layer.assetId)) errors.push(at + ": invalid video assetId");
          if (layer.startFrame !== undefined && !integer(layer.startFrame, 0, 216000)) errors.push(at + ": invalid video startFrame");
          if (layer.trimInSeconds !== undefined && !finite(layer.trimInSeconds, 0, 3600)) errors.push(at + ": invalid video trimInSeconds");
          if (layer.trimOutSeconds !== undefined && !finite(layer.trimOutSeconds, 0, 3600)) errors.push(at + ": invalid video trimOutSeconds");
          if (layer.speedMultiplier !== undefined && !finite(layer.speedMultiplier, 0.1, 10)) errors.push(at + ": invalid video speedMultiplier (0.1 to 10.0)");
          if (layer.trimInSeconds !== undefined && layer.trimOutSeconds !== undefined && Number(layer.trimInSeconds) >= Number(layer.trimOutSeconds)) {
            errors.push(at + ": trimInSeconds must be strictly less than trimOutSeconds");
          }
          if (layer.loop !== undefined && typeof layer.loop !== "boolean") errors.push(at + ": video loop must be boolean");
        }
        if (kind === "rect" && layer.cornerRadius !== undefined &&
            (!finite(layer.cornerRadius, 0, 4096) ||
              !finite(layer.width, 1, 100000) || !finite(layer.height, 1, 100000) ||
              Number(layer.cornerRadius) > Math.min(Number(layer.width), Number(layer.height)) / 2)) {
          errors.push(at + ": invalid cornerRadius");
        }
        if (kind === "image" && (typeof layer.assetId !== "string" || !/^asset-[a-f0-9]{64}$/.test(layer.assetId))) {
          errors.push(at + ": invalid image assetId");
        }
        if (!string(layer.id, 64) || !id.test(layer.id) || layerIds.has(layer.id)) errors.push(at + ": invalid or duplicate layer id");
        else layerIds.add(layer.id);
        if (!finite(layer.x, -100000, 100000) || !finite(layer.y, -100000, 100000) ||
          !finite(layer.width, 1, 100000) || !finite(layer.height, 1, 100000)) errors.push(at + ": invalid geometry");
        if (!finite(layer.rotation, -36000, 36000) || !finite(layer.opacity, 0, 1)) errors.push(at + ": invalid transform/opacity");
        if (layer.scale !== undefined && !finite(layer.scale, 0, 100)) errors.push(at + ": invalid scale");
        if (layer.scaleX !== undefined && !finite(layer.scaleX, 0, 100)) errors.push(at + ": invalid scaleX");
        if (layer.scaleY !== undefined && !finite(layer.scaleY, 0, 100)) errors.push(at + ": invalid scaleY");
        if (typeof layer.fill !== "string" || !(color.test(layer.fill) || (kind === "path" && layer.fill === "none"))) errors.push(at + ": invalid fill");
        if (kind === "text") {
          if (typeof layer.text !== "string" || layer.text.length > 8192) errors.push(at + ": invalid text");
          if (!finite(layer.fontSize, 1, 512) || !isAllowedMotionFont(String(layer.fontFamily))) errors.push(at + ": invalid font");
        }
        if (!Array.isArray(layer.tracks) || layer.tracks.length > 8) errors.push(at + ": invalid tracks");
        else {
          const seen = new Set<string>();
          layer.tracks.forEach((track: unknown, index) => {
            if (record(track) && typeof track.property === "string") {
              if (seen.has(track.property)) errors.push(at + ": duplicate animated property");
              seen.add(track.property);
            }
            if (integer(c.durationFrames, 1, 216000)) errors.push(...validateMotionTrack(track, c.durationFrames as number, at + ".tracks[" + index + "]"));
          });
        }
      });
    }
    if (c.interactionGraph !== undefined && Array.isArray(c.layers)) {
      const ids = new Set(c.layers.filter(record).map(layer => String(layer.id)));
      errors.push(...validateStudioInteractionGraph(c.interactionGraph, ids));
    }
  }
  if (errors.length) throw new MotionValidationError(errors);
}

export function validateMotionEdits(raw: unknown, durationFrames: number): asserts raw is MotionEdit[] {
  const errors: string[] = [];
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 50) throw new MotionValidationError(["edits must contain 1-50 operations"]);
  raw.forEach((edit: unknown, i) => {
    const at = "edits[" + i + "]";
    if (!record(edit)) { errors.push(at + ": expected object"); return; }
    if (edit.type === "add-layer") {
      allowedKeys(edit, ["type", "layer", "index"], at, errors);
      if (!record(edit.layer)) errors.push(at + ": layer must be an object");
      if (edit.index !== undefined && !integer(edit.index, 0, 200)) errors.push(at + ": invalid insertion index");
      return;
    }
    if (edit.type === "set-audio-tracks") {
      allowedKeys(edit, ["type", "audioTracks"], at, errors);
      if (!Array.isArray(edit.audioTracks) || edit.audioTracks.length > 4) errors.push(at + ": audioTracks must have at most 4 clips");
      else edit.audioTracks.forEach((track: unknown, index: number) =>
        errors.push(...validateMotionAudio(track, durationFrames).map(issue => at + ".audioTracks[" + index + "]: " + issue)));
      return;
    }
    if (edit.type === "set-audio") {
      allowedKeys(edit, ["type", "audio"], at, errors);
      if (edit.audio !== null) errors.push(...validateMotionAudio(edit.audio, durationFrames));
      return;
    }
    if (edit.type === "set-interaction-graph") {
      allowedKeys(edit, ["type", "graph"], at, errors);
      if (edit.graph !== null && !record(edit.graph)) errors.push(at + ": invalid graph object");
      return;
    }
    if (edit.type === "replace-composition") {
      allowedKeys(edit, ["type", "composition"], at, errors);
      if (!record(edit.composition)) errors.push(at + ": composition must be an object");
      return;
    }
    if (edit.type === "set-tracks") {
      allowedKeys(edit, ["type", "tracks"], at, errors);
      errors.push(...validateMotionMultiTracks(edit.tracks, durationFrames));
      return;
    }
    if (edit.type === "split-clip") {
      allowedKeys(edit, ["type", "trackId", "clipId", "splitFrame"], at, errors);
      if (!string(edit.trackId, 128) || !clipTrackId.test(edit.trackId)) errors.push(at + ": invalid trackId");
      if (!string(edit.clipId, 128) || !clipTrackId.test(edit.clipId)) errors.push(at + ": invalid clipId");
      if (!integer(edit.splitFrame, 0, durationFrames)) errors.push(at + ": invalid splitFrame");
      return;
    }
    if (edit.type === "trim-clip") {
      allowedKeys(edit, ["type", "trackId", "clipId", "deltaIn", "deltaOut"], at, errors);
      if (!string(edit.trackId, 128) || !clipTrackId.test(edit.trackId)) errors.push(at + ": invalid trackId");
      if (!string(edit.clipId, 128) || !clipTrackId.test(edit.clipId)) errors.push(at + ": invalid clipId");
      if (!finite(edit.deltaIn, -216000, 216000)) errors.push(at + ": invalid deltaIn");
      if (!finite(edit.deltaOut, -216000, 216000)) errors.push(at + ": invalid deltaOut");
      return;
    }
    if (edit.type === "move-clip") {
      allowedKeys(edit, ["type", "fromTrackId", "toTrackId", "clipId", "newStartFrame"], at, errors);
      if (!string(edit.fromTrackId, 128) || !clipTrackId.test(edit.fromTrackId)) errors.push(at + ": invalid fromTrackId");
      if (!string(edit.toTrackId, 128) || !clipTrackId.test(edit.toTrackId)) errors.push(at + ": invalid toTrackId");
      if (!string(edit.clipId, 128) || !clipTrackId.test(edit.clipId)) errors.push(at + ": invalid clipId");
      if (!integer(edit.newStartFrame, 0, 216000)) errors.push(at + ": invalid newStartFrame");
      return;
    }
    if (edit.type === "delete-clip") {
      allowedKeys(edit, ["type", "trackId", "clipId", "ripple"], at, errors);
      if (!string(edit.trackId, 128) || !clipTrackId.test(edit.trackId)) errors.push(at + ": invalid trackId");
      if (!string(edit.clipId, 128) || !clipTrackId.test(edit.clipId)) errors.push(at + ": invalid clipId");
      if (edit.ripple !== undefined && typeof edit.ripple !== "boolean") errors.push(at + ": ripple must be boolean");
      return;
    }
    if (!string(edit.layerId, 64) || !id.test(edit.layerId)) errors.push(at + ": invalid layerId");
    if (edit.type === "remove-layer") {
      allowedKeys(edit, ["type", "layerId"], at, errors);
    } else if (edit.type === "move-layer") {
      allowedKeys(edit, ["type", "layerId", "toIndex"], at, errors);
      if (!integer(edit.toIndex, 0, 199)) errors.push(at + ": invalid target index");
    } else if (edit.type === "set-text") {
      allowedKeys(edit, ["type", "layerId", "text"], at, errors);
      if (typeof edit.text !== "string" || edit.text.length > 8192) errors.push(at + ": invalid text");
    } else if (edit.type === "set-property") {
      allowedKeys(edit, ["type", "layerId", "property", "value"], at, errors);
      const p = String(edit.property);
      if (!propertyNames.has(p)) errors.push(at + ": invalid property");
      const range = p === "opacity" ? [0, 1] : p === "rotation" ? [-36000, 36000] : [-100000, 100000];
      if (!finite(edit.value, range[0], range[1])) errors.push(at + ": invalid value");
    } else if (edit.type === "set-track") {
      allowedKeys(edit, ["type", "layerId", "track"], at, errors);
      errors.push(...validateMotionTrack(edit.track, durationFrames, at + ".track"));
    } else errors.push(at + ": unknown operation");
  });
  if (errors.length) throw new MotionValidationError(errors);
}
