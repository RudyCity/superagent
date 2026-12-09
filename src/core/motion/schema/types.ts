/**
 * Declarative SuperAgent Studio schema v1 & v2. Browser-safe: no filesystem or process dependencies.
 * No arbitrary JavaScript, external URLs, fonts or plugins are permitted in a scene.
 */
export const MOTION_SCHEMA_VERSION = 1 as const;

export type MotionProperty = "x" | "y" | "opacity" | "rotation" | "scale" | "scaleX" | "scaleY" | "strokeDashoffset";
export type MotionEasing =
  | "linear"
  | "step"
  | "easeInOut"
  | "easeOutBack"
  | "easeIn"
  | "easeOut"
  | "bounce"
  | "easeOutExpo"
  | "easeOutQuart"
  | "easeOutCubic"
  | "spring"
  | "apple";

export interface MotionKeyframe {
  frame: number;
  value: number;
  easing?: MotionEasing;
}
export interface MotionTrack {
  property: MotionProperty;
  keyframes: MotionKeyframe[];
}
interface BaseLayer {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  scale?: number;
  scaleX?: number;
  scaleY?: number;
  strokeDashoffset?: number;
  fill: string;
  tracks: MotionTrack[];
}
export interface TextLayer extends BaseLayer {
  kind: "text";
  text: string;
  fontSize: number;
  fontFamily: string;
}
export interface RectLayer extends BaseLayer {
  kind: "rect";
  cornerRadius?: number;
}
export interface ImageLayer extends BaseLayer {
  kind: "image";
  assetId: string;
}
export interface VideoLayer extends BaseLayer {
  kind: "video";
  assetId: string;
  startFrame?: number;
  trimInSeconds?: number;
  trimOutSeconds?: number;
  speedMultiplier?: number;
  loop?: boolean;
}
export interface PathLayer extends BaseLayer {
  kind: "path";
  d: string;
  stroke?: string;
  strokeWidth?: number;
  strokeDasharray?: number[];
  strokeDashoffset?: number;
  fillRule?: "nonzero" | "evenodd";
}
export type MotionLayer = TextLayer | RectLayer | ImageLayer | VideoLayer | PathLayer;

export interface MotionAudioTrack {
  assetId: string;
  startFrame: number;
  volume: number;
  fadeInFrames?: number;
  fadeOutFrames?: number;
  loop?: boolean;
  role?: "music" | "voiceover";
}

/** Canonical NLE multi-track clip representation v2 */
export interface MotionTrackClip {
  id: string;
  trackId: string;
  layerId?: string;
  assetId?: string;
  kind: "video" | "audio" | "text" | "image" | "graphic";
  name: string;
  startFrame: number;
  durationFrames: number;
  trimInFrames: number;
  trimOutFrames: number;
  volume?: number;
  opacity?: number;
  speed?: number;
}

export interface MotionMultiTrack {
  id: string;
  name: string;
  kind: "video" | "audio";
  index: number;
  muted: boolean;
  locked: boolean;
  clips: MotionTrackClip[];
}

export interface MotionStackEntry {
  id: string;
  effectId: string;
  enabled: boolean;
  targetLayerId?: string;
  params?: Record<string, string | number | boolean>;
  startFrame?: number;
  durationFrames?: number;
}
/** Bounded, declarative Interaction Graph v1. No arbitrary JavaScript or URLs. */
export type StudioInteractionEvent = "ready" | "click" | "mouseenter" | "mouseleave" | "focus" | "scroll";
export type StudioInteractionAction = "play" | "pause" | "replay" | "seek";
export interface StudioInteractionBinding {
  id: string;
  event: StudioInteractionEvent;
  action: StudioInteractionAction;
  target: "stage" | "layer";
  layerId?: string;
  /** 0..1 progress; allowed only for seek; scroll uses the viewport instead. */
  progress?: number;
}
export interface StudioInteractionGraph {
  version: 1;
  bindings: StudioInteractionBinding[];
}

export interface MotionComposition {
  width: number;
  height: number;
  fps: { numerator: number; denominator: number };
  durationFrames: number;
  background: string;
  audio?: MotionAudioTrack;
  audioTracks?: MotionAudioTrack[];
  layers: MotionLayer[];
  /** Canonical NLE clip and track layout v2 */
  tracks?: MotionMultiTrack[];
  /**
   * Layer ids that have been placed on the timeline at least once. A tracked
   * layer renders only while an active, unmuted clip covers the frame, so
   * deleting its last clip hides it instead of restoring full-duration fallback.
   */
  trackedLayers?: string[];
  interactionGraph?: StudioInteractionGraph;
  /** Declarative stack; rendered layers are the compiled result. */
  effectStack?: MotionStackEntry[];
  /** Original composition before applying the stack, used to rebuild safely. */
  stackBase?: Omit<MotionComposition, "effectStack" | "stackBase">;
}
export interface MotionProject {
  schemaVersion: typeof MOTION_SCHEMA_VERSION;
  id: string;
  workspaceRoot: string;
  name: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  composition: MotionComposition;
}
export type MotionEdit =
  | { type: "set-text"; layerId: string; text: string }
  | { type: "set-property"; layerId: string; property: MotionProperty; value: number }
  | { type: "set-track"; layerId: string; track: MotionTrack }
  | { type: "add-layer"; layer: MotionLayer; index?: number }
  | { type: "remove-layer"; layerId: string }
  | { type: "move-layer"; layerId: string; toIndex: number }
  | { type: "replace-composition"; composition: MotionProject["composition"] }
  | { type: "set-interaction-graph"; graph: StudioInteractionGraph | null }
  | { type: "set-audio"; audio: MotionAudioTrack | null }
  | { type: "set-audio-tracks"; audioTracks: MotionAudioTrack[] }
  | { type: "set-tracks"; tracks: MotionMultiTrack[] }
  | { type: "split-clip"; trackId: string; clipId: string; splitFrame: number }
  | { type: "trim-clip"; trackId: string; clipId: string; deltaIn: number; deltaOut: number }
  | { type: "move-clip"; fromTrackId: string; toTrackId: string; clipId: string; newStartFrame: number }
  | { type: "delete-clip"; trackId: string; clipId: string; ripple?: boolean };

export interface EvaluatedLayer {
  layer: MotionLayer;
  values: Record<MotionProperty, number>;
}
export interface EvaluatedFrame {
  frame: number;
  width: number;
  height: number;
  background: string;
  layers: EvaluatedLayer[];
}
