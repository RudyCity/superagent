// Studio/motion project store + tool family (TS slices 66 port).
// Pure file-store logic over the workspace .superagent layout; the
// Director/render pipeline remains fail-closed inside the executors.
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::Value;

use crate::host::{
    hidden_command, ms_to_iso8601, now_ms_i64, sa_uuid, svc_int_of, svc_now_ms, TurnRequest,
};

fn stu_now_iso() -> String {
    ms_to_iso8601(svc_now_ms())
}

pub(crate) fn stu_normalize_path(s: &str) -> String {
    let t = s.replace('\\', "/");
    let t = t.strip_prefix("//?/").unwrap_or(&t).to_string();
    t.trim_end_matches('/').to_string()
}

fn stu_workspace_root(ws: &str) -> Result<String, String> {
    if ws.is_empty() || ws.starts_with("ssh:") || ws.starts_with("chain:") {
        return Err("SuperAgent Studio currently supports local workspaces only".to_string());
    }
    let canon = std::fs::canonicalize(ws).map_err(|e| {
        format!(
            "ENOENT: no such file or directory, realpath '{}' ({})",
            ws, e
        )
    })?;
    if !canon.is_dir() {
        return Err("Studio workspace is not a directory".to_string());
    }
    Ok(stu_normalize_path(&canon.to_string_lossy()))
}

fn stu_id_ok(id: &str) -> bool {
    let mut chars = id.chars();
    match chars.next() {
        Some(c) if c.is_ascii_lowercase() => {}
        _ => return false,
    }
    id.len() >= 2
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn stu_safe_dir(path: &Path, create: bool) -> Result<bool, String> {
    if create {
        match std::fs::create_dir(path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    match std::fs::symlink_metadata(path) {
        Err(_) => Ok(false),
        Ok(meta) => {
            if !meta.is_dir() || meta.file_type().is_symlink() {
                Err("Unsafe Studio storage directory (not a real directory)".to_string())
            } else {
                Ok(true)
            }
        }
    }
}

fn stu_storage_root(root: &str, create: bool) -> Result<PathBuf, String> {
    let home = Path::new(root).join(".superagent");
    let has_home = stu_safe_dir(&home, create)?;
    if !has_home {
        return Ok(home.join("studio"));
    }
    let studio = home.join("studio");
    let legacy = home.join("motion");
    let has_studio = stu_safe_dir(&studio, false)?;
    let has_legacy = stu_safe_dir(&legacy, false)?;
    if has_studio && has_legacy {
        return Err(
            "Both Studio and legacy Motion storage exist; resolve the conflict manually before using either"
                .to_string(),
        );
    }
    let selected = if has_studio {
        studio
    } else if has_legacy {
        legacy
    } else {
        studio
    };
    if create {
        stu_safe_dir(&selected, true)?;
    }
    Ok(selected)
}

fn stu_projects_dir(root: &str, create: bool) -> Result<PathBuf, String> {
    let storage = stu_storage_root(root, create)?;
    let dir = storage.join("projects");
    if create {
        stu_safe_dir(&dir, true)?;
    }
    Ok(dir)
}

fn stu_project_shape_ok(p: &Value) -> bool {
    p.get("schemaVersion").and_then(|v| v.as_i64()) == Some(1)
        && p.get("id").and_then(|v| v.as_str()).is_some()
        && p.get("name").and_then(|v| v.as_str()).is_some()
        && p.get("revision").and_then(|v| svc_int_of(v)).is_some()
        && p.get("composition").map(|c| c.is_object()).unwrap_or(false)
        && p.pointer("/composition/layers").and_then(|v| v.as_array()).is_some()
}

fn stu_read_project(root: &str, id: &str) -> Result<Value, String> {
    if !stu_id_ok(id) {
        return Err("Invalid SuperAgent Studio project id".to_string());
    }
    let dir = stu_projects_dir(root, false)?;
    let file = dir.join(format!("{}.json", id));
    let meta = std::fs::symlink_metadata(&file).map_err(|_| {
        format!(
            "ENOENT: no such file or directory, lstat '{}'",
            file.to_string_lossy().replace('\\', "/")
        )
    })?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 4_000_000 {
        return Err("Invalid motion project file".to_string());
    }
    let text = std::fs::read_to_string(&file)
        .map_err(|_| "Invalid motion project file".to_string())?;
    let project: Value = serde_json::from_str(&text)
        .map_err(|_| "Invalid motion project file".to_string())?;
    if !stu_project_shape_ok(&project) {
        return Err("Invalid motion project file".to_string());
    }
    let owner_root = project
        .get("workspaceRoot")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if stu_normalize_path(owner_root).to_lowercase() != root.to_lowercase() {
        return Err("Motion project is owned by another workspace".to_string());
    }
    if project.get("id").and_then(|v| v.as_str()) != Some(id) {
        return Err("Motion project id mismatch".to_string());
    }
    Ok(project)
}

fn stu_mark_tracked(comp: &mut Value, layer_ids: &[String]) {
    let valid: Vec<String> = layer_ids
        .iter()
        .filter(|s| !s.is_empty())
        .cloned()
        .collect();
    if valid.is_empty() {
        return;
    }
    let mut tracked: Vec<String> = comp
        .get("trackedLayers")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    for id in valid {
        if !tracked.contains(&id) {
            tracked.push(id);
        }
    }
    comp["trackedLayers"] = Value::Array(tracked.into_iter().map(Value::String).collect());
}

fn stu_prune_tracked(comp: &mut Value) {
    let Some(tracked) = comp.get("trackedLayers").and_then(|v| v.as_array()).cloned() else {
        return;
    };
    let existing: Vec<String> = comp
        .pointer("/layers")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|l| l.get("id").and_then(|x| x.as_str()).map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let pruned: Vec<Value> = tracked
        .into_iter()
        .filter(|t| {
            t.as_str()
                .map(|s| existing.iter().any(|e| e == s))
                .unwrap_or(false)
        })
        .collect();
    if pruned.is_empty() {
        if let Some(obj) = comp.as_object_mut() {
            obj.remove("trackedLayers");
        }
    } else {
        comp["trackedLayers"] = Value::Array(pruned);
    }
}

fn stu_track_clips_layer_ids(comp: &Value) -> Vec<String> {
    comp.get("tracks")
        .and_then(|v| v.as_array())
        .map(|tracks| {
            tracks
                .iter()
                .flat_map(|t| {
                    t.get("clips")
                        .and_then(|c| c.as_array())
                        .map(|clips| {
                            clips
                                .iter()
                                .filter_map(|c| {
                                    c.get("layerId")
                                        .and_then(|x| x.as_str())
                                        .map(|s| s.to_string())
                                })
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default()
                })
                .collect()
        })
        .unwrap_or_default()
}

fn stu_num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

fn stu_int(v: &Value) -> i64 {
    v.as_i64().unwrap_or_else(|| v.as_f64().map(|f| f as i64).unwrap_or(0))
}

fn stu_int_field(obj: &Value, key: &str) -> i64 {
    obj.get(key).map(|v| stu_int(v)).unwrap_or(0)
}

fn stu_apply_edits(project: &Value, base_revision: i64, operations: &[Value]) -> Result<Value, String> {
    if !stu_project_shape_ok(project) {
        return Err("Invalid motion project file".to_string());
    }
    let current_revision = project.get("revision").and_then(|v| svc_int_of(v)).unwrap_or(0);
    if base_revision != current_revision {
        return Err(format!(
            "Motion project revision conflict: expected {}, current {}",
            base_revision, current_revision
        ));
    }
    let pre_revision = current_revision;
    let mut next = project.clone();
    let get_tracks = |comp: &Value| -> Result<Vec<Value>, String> {
        match comp.get("tracks") {
            None | Some(Value::Null) => Err("No tracks found in composition".to_string()),
            Some(Value::Array(a)) => Ok(a.clone()),
            Some(_) => Err("No tracks found in composition".to_string()),
        }
    };
    for operation in operations {
        let ty = operation.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let comp = next.get_mut("composition").unwrap();
        match ty {
            "set-audio-tracks" => {
                if let Some(obj) = comp.as_object_mut() {
                    obj.remove("audio");
                }
                comp["audioTracks"] = operation
                    .get("audioTracks")
                    .cloned()
                    .unwrap_or(Value::Null);
                continue;
            }
            "set-audio" => {
                if let Some(obj) = comp.as_object_mut() {
                    obj.remove("audioTracks");
                }
                let audio = operation.get("audio").cloned().unwrap_or(Value::Null);
                if audio.is_null() {
                    if let Some(obj) = comp.as_object_mut() {
                        obj.remove("audio");
                    }
                } else {
                    comp["audio"] = audio;
                }
                continue;
            }
            "set-interaction-graph" => {
                let graph = operation.get("graph").cloned().unwrap_or(Value::Null);
                if graph.is_null() {
                    if let Some(obj) = comp.as_object_mut() {
                        obj.remove("interactionGraph");
                    }
                } else {
                    comp["interactionGraph"] = graph;
                }
                continue;
            }
            "replace-composition" => {
                next["composition"] = operation
                    .get("composition")
                    .cloned()
                    .unwrap_or(Value::Null);
                continue;
            }
            "set-tracks" => {
                let tracks = operation.get("tracks").cloned().unwrap_or(Value::Null);
                next["composition"]["tracks"] = tracks;
                let ids = stu_track_clips_layer_ids(&next["composition"]);
                stu_mark_tracked(next.get_mut("composition").unwrap(), &ids);
                continue;
            }
            "split-clip" | "trim-clip" | "move-clip" | "delete-clip" => {
                let mut tracks = get_tracks(comp)?;
                let find_track = |tracks: &[Value], tid: &str| -> Option<usize> {
                    tracks
                        .iter()
                        .position(|t| t.get("id").and_then(|v| v.as_str()) == Some(tid))
                };
                let clips_of = |track: &Value| -> Vec<Value> {
                    track
                        .get("clips")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default()
                };
                match ty {
                    "split-clip" => {
                        let track_id = operation.get("trackId").and_then(|v| v.as_str()).unwrap_or("");
                        let Some(ti) = find_track(&tracks, track_id) else {
                            return Err(format!("Track not found: {}", track_id));
                        };
                        let clip_id = operation.get("clipId").and_then(|v| v.as_str()).unwrap_or("");
                        let mut clips = clips_of(&tracks[ti]);
                        let Some(ci) = clips.iter().position(|c| c.get("id").and_then(|v| v.as_str()) == Some(clip_id)) else {
                            return Err(format!("Clip not found: {}", clip_id));
                        };
                        let clip = clips[ci].clone();
                        let start = stu_int_field(&clip, "startFrame");
                        let dur = stu_int_field(&clip, "durationFrames");
                        let split_frame = operation.get("splitFrame").map(|v| stu_int(v)).unwrap_or(0);
                        let rel = split_frame - start;
                        if rel <= 0 || rel >= dur {
                            return Err("splitFrame must be strictly inside clip duration".to_string());
                        }
                        let mut first = clip.clone();
                        first["durationFrames"] = Value::from(rel);
                        let trim_in = stu_int_field(&clip, "trimInFrames");
                        let clip_name = clip
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("undefined")
                            .to_string();
                        let mut second = clip.clone();
                        second["id"] = Value::String(format!("{}-s{}", clip_id, pre_revision));
                        second["name"] = Value::String(format!("{} (Part 2)", clip_name));
                        second["startFrame"] = Value::from(split_frame);
                        second["durationFrames"] = Value::from(dur - rel);
                        second["trimInFrames"] = Value::from(trim_in + rel);
                        clips.splice(ci..=ci, [first, second]);
                        tracks[ti]["clips"] = Value::Array(clips);
                    }
                    "trim-clip" => {
                        let track_id = operation.get("trackId").and_then(|v| v.as_str()).unwrap_or("");
                        let Some(ti) = find_track(&tracks, track_id) else {
                            return Err(format!("Track not found: {}", track_id));
                        };
                        let clip_id = operation.get("clipId").and_then(|v| v.as_str()).unwrap_or("");
                        let mut clips = clips_of(&tracks[ti]);
                        let Some(ci) = clips.iter().position(|c| c.get("id").and_then(|v| v.as_str()) == Some(clip_id)) else {
                            return Err(format!("Clip not found: {}", clip_id));
                        };
                        let delta_in = operation.get("deltaIn").map(|v| stu_int(v)).unwrap_or(0);
                        let delta_out = operation.get("deltaOut").map(|v| stu_int(v)).unwrap_or(0);
                        let dur = stu_int_field(&clips[ci], "durationFrames");
                        let new_dur = dur - delta_in + delta_out;
                        if new_dur < 1 {
                            return Err("Trim would result in non-positive duration".to_string());
                        }
                        let start = stu_int_field(&clips[ci], "startFrame");
                        clips[ci]["startFrame"] = Value::from(start + delta_in);
                        clips[ci]["durationFrames"] = Value::from(new_dur);
                        let trim_in = stu_int_field(&clips[ci], "trimInFrames");
                        clips[ci]["trimInFrames"] = Value::from((trim_in + delta_in).max(0));
                        let trim_out = stu_int_field(&clips[ci], "trimOutFrames");
                        clips[ci]["trimOutFrames"] = Value::from((trim_out + delta_out).max(0));
                        tracks[ti]["clips"] = Value::Array(clips);
                    }
                    "move-clip" => {
                        let from_id = operation.get("fromTrackId").and_then(|v| v.as_str()).unwrap_or("");
                        let to_id = operation.get("toTrackId").and_then(|v| v.as_str()).unwrap_or("");
                        let Some(fi) = find_track(&tracks, from_id) else {
                            return Err(format!("Source track not found: {}", from_id));
                        };
                        let Some(ti) = find_track(&tracks, to_id) else {
                            return Err(format!("Destination track not found: {}", to_id));
                        };
                        let clip_id = operation.get("clipId").and_then(|v| v.as_str()).unwrap_or("");
                        let mut from_clips = clips_of(&tracks[fi]);
                        let Some(ci) = from_clips.iter().position(|c| c.get("id").and_then(|v| v.as_str()) == Some(clip_id)) else {
                            return Err(format!("Clip not found: {}", clip_id));
                        };
                        let mut clip = from_clips.remove(ci);
                        clip["trackId"] = Value::String(to_id.to_string());
                        let new_start = operation.get("newStartFrame").map(|v| stu_int(v)).unwrap_or(0);
                        clip["startFrame"] = Value::from(new_start.max(0));
                        tracks[fi]["clips"] = Value::Array(from_clips);
                        let mut to_clips = clips_of(&tracks[ti]);
                        to_clips.push(clip);
                        to_clips.sort_by_key(|c| stu_int_field(c, "startFrame"));
                        tracks[ti]["clips"] = Value::Array(to_clips);
                    }
                    _ => {
                        let track_id = operation.get("trackId").and_then(|v| v.as_str()).unwrap_or("");
                        let Some(ti) = find_track(&tracks, track_id) else {
                            return Err(format!("Track not found: {}", track_id));
                        };
                        let clip_id = operation.get("clipId").and_then(|v| v.as_str()).unwrap_or("");
                        let mut clips = clips_of(&tracks[ti]);
                        let Some(ci) = clips.iter().position(|c| c.get("id").and_then(|v| v.as_str()) == Some(clip_id)) else {
                            return Err(format!("Clip not found: {}", clip_id));
                        };
                        let deleted = clips.remove(ci);
                        let deleted_layer = deleted
                            .get("layerId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        tracks[ti]["clips"] = Value::Array(clips.clone());
                        if operation.get("ripple") == Some(&Value::Bool(true)) {
                            let shift = stu_int_field(&deleted, "durationFrames");
                            let deleted_start = stu_int_field(&deleted, "startFrame");
                            let mut shifted: Vec<Value> = clips
                                .into_iter()
                                .map(|mut c| {
                                    let s = stu_int_field(&c, "startFrame");
                                    if s > deleted_start {
                                        c["startFrame"] = Value::from((s - shift).max(0));
                                    }
                                    c
                                })
                                .collect();
                            let _ = &mut shifted;
                            tracks[ti]["clips"] = Value::Array(shifted);
                        }
                        next["composition"]["tracks"] = Value::Array(tracks);
                        stu_mark_tracked(next.get_mut("composition").unwrap(), &[deleted_layer]);
                        continue;
                    }
                }
                next["composition"]["tracks"] = Value::Array(tracks);
                continue;
            }
            "add-layer" => {
                let layers = comp
                    .pointer("/layers")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let index = operation
                    .get("index")
                    .map(|v| stu_int(v))
                    .unwrap_or(layers.len() as i64);
                if index < 0 || index > layers.len() as i64 {
                    return Err("Motion insertion index outside layer range".to_string());
                }
                let new_layer = operation.get("layer").cloned().unwrap_or(Value::Null);
                let new_id = new_layer.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if layers
                    .iter()
                    .any(|l| l.get("id").and_then(|v| v.as_str()) == Some(new_id.as_str()))
                {
                    return Err("Motion layer id already exists".to_string());
                }
                let mut layers = layers;
                layers.insert(index as usize, new_layer);
                comp["layers"] = Value::Array(layers);
                if let Some(tracked) = comp.get("trackedLayers").and_then(|v| v.as_array()).cloned() {
                    let remaining: Vec<Value> = tracked
                        .into_iter()
                        .filter(|t| t.as_str() != Some(new_id.as_str()))
                        .collect();
                    if remaining.is_empty() {
                        if let Some(obj) = comp.as_object_mut() {
                            obj.remove("trackedLayers");
                        }
                    } else {
                        comp["trackedLayers"] = Value::Array(remaining);
                    }
                }
                continue;
            }
            _ => {}
        }
        // Layer-addressed operations.
        let layer_id = operation.get("layerId").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let layers_now: Vec<Value> = next
            .pointer("/composition/layers")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let Some(li) = layers_now
            .iter()
            .position(|l| l.get("id").and_then(|v| v.as_str()) == Some(layer_id.as_str()))
        else {
            if ["remove-layer", "move-layer", "set-text", "set-property", "set-track"]
                .contains(&ty)
            {
                return Err(format!("Motion layer not found: {}", layer_id));
            }
            return Err(format!("Unsupported Motion edit operation: {}", ty));
        };
        match ty {
            "remove-layer" => {
                let mut layers = layers_now;
                layers.remove(li);
                next["composition"]["layers"] = Value::Array(layers);
            }
            "move-layer" => {
                let to_index = operation.get("toIndex").map(|v| stu_int(v)).unwrap_or(0);
                if to_index < 0 || to_index >= layers_now.len() as i64 {
                    return Err("Motion target index outside layer range".to_string());
                }
                let mut layers = layers_now;
                let layer = layers.remove(li);
                layers.insert(to_index as usize, layer);
                next["composition"]["layers"] = Value::Array(layers);
            }
            "set-text" => {
                let kind = layers_now[li]
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if kind != "text" {
                    return Err("Cannot edit text on a non-text layer".to_string());
                }
                next["composition"]["layers"][li]["text"] =
                    operation.get("text").cloned().unwrap_or(Value::Null);
            }
            "set-property" => {
                let property = operation
                    .get("property")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                next["composition"]["layers"][li][property] =
                    operation.get("value").cloned().unwrap_or(Value::Null);
            }
            "set-track" => {
                let track = operation.get("track").cloned().unwrap_or(Value::Null);
                let prop = track.get("property").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let tracks_arr = next["composition"]["layers"][li]
                    .get("tracks")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut tracks_arr = tracks_arr;
                if let Some(pos) = tracks_arr
                    .iter()
                    .position(|t| t.get("property").and_then(|v| v.as_str()) == Some(prop.as_str()))
                {
                    tracks_arr[pos] = track;
                } else {
                    tracks_arr.push(track);
                }
                next["composition"]["layers"][li]["tracks"] = Value::Array(tracks_arr);
            }
            _ => {
                return Err(format!("Unsupported Motion edit operation: {}", ty));
            }
        }
    }
    let comp = next.get_mut("composition").unwrap();
    let has_tracks = comp
        .get("tracks")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if has_tracks {
        let ids = stu_track_clips_layer_ids(comp);
        stu_mark_tracked(comp, &ids);
    }
    stu_prune_tracked(comp);
    if let Some(obj) = next.as_object_mut() {
        obj.insert(
            "revision".to_string(),
            Value::from(pre_revision + 1),
        );
        obj.insert("updatedAt".to_string(), Value::String(stu_now_iso()));
    }
    Ok(next)
}

fn stu_archive_revision(root: &str, id: &str, before: &Value) -> Result<(), String> {
    let dir = stu_projects_dir(root, true)?.join(format!("{}.history", id));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let revision = before.get("revision").and_then(|v| svc_int_of(v)).unwrap_or(0);
    let file = dir.join(format!("r{:010}.json", revision));
    let encoded = format!(
        "{}\n",
        serde_json::to_string_pretty(before).unwrap_or_default()
    );
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&file) {
        Ok(mut f) => {
            use std::io::Write as _;
            f.write_all(encoded.as_bytes())
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing = stu_read_project(root, id).unwrap_or(before.clone());
            let _ = existing;
            let existing_text = std::fs::read_to_string(&file).unwrap_or_default();
            let equal = serde_json::from_str::<Value>(&existing_text)
                .map(|v| v == *before)
                .unwrap_or(false);
            if equal {
                Ok(())
            } else {
                Err("Motion recovery snapshot conflicts with committed revision".to_string())
            }
        }
        Err(e) => Err(e.to_string()),
    }
}

fn stu_update_project(
    root: &str,
    id: &str,
    base_revision: i64,
    operations: &[Value],
) -> Result<Value, String> {
    if !stu_id_ok(id) {
        return Err("Invalid SuperAgent Studio project id".to_string());
    }
    let dir = stu_projects_dir(root, false)?;
    let file = dir.join(format!("{}.json", id));
    let lock_file = PathBuf::from(format!("{}.lock", file.to_string_lossy()));
    let _lock_guard = StuLockGuard::acquire(&lock_file)?;
    let before = stu_read_project(root, id)?;
    let next = stu_apply_edits(&before, base_revision, operations)?;
    stu_archive_revision(root, id, &before)?;
    let tmp = PathBuf::from(format!(
        "{}.{:016x}.tmp",
        file.to_string_lossy(),
        (svc_now_ms() as u64) ^ ((std::process::id() as u64) << 32)
    ));
    let body = format!(
        "{}\n",
        serde_json::to_string_pretty(&next).unwrap_or_default()
    );
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    let renamed = std::fs::rename(&tmp, &file);
    if renamed.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(renamed.err().unwrap().to_string());
    }
    Ok(next)
}

struct StuLockGuard {
    path: PathBuf,
}

impl StuLockGuard {
    fn acquire(path: &Path) -> Result<Self, String> {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
            Ok(_) => Ok(StuLockGuard {
                path: path.to_path_buf(),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                Err("Motion project is locked by another editor".to_string())
            }
            Err(e) => Err(e.to_string()),
        }
    }
}

impl Drop for StuLockGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn stu_op_cache() -> &'static Mutex<std::collections::HashMap<String, (Value, i64)>> {
    static CACHE: OnceLock<Mutex<std::collections::HashMap<String, (Value, i64)>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn stu_edit_common(
    req: &TurnRequest,
    project_id: &str,
    expected_revision: i64,
    edits: &[Value],
    summary: &str,
    operation_id: Option<String>,
) -> (String, bool) {
    // Prune stale idempotency entries (10 minutes, TS parity).
    {
        let now = svc_now_ms();
        if let Ok(mut cache) = stu_op_cache().lock() {
            cache.retain(|_, (_, ts)| now - *ts < 600_000);
        }
    }
    let op_id = operation_id.unwrap_or_else(|| {
        format!(
            "op-{}-{}",
            svc_now_ms(),
            sa_uuid().replace('-', "").chars().take(5).collect::<String>()
        )
    });
    if let Ok(cache) = stu_op_cache().lock() {
        if let Some((result, _)) = cache.get(&op_id) {
            return (result.to_string(), false);
        }
    }
    let root = match stu_workspace_root(&req.workspace) {
        Ok(r) => r,
        Err(e) => return (e, false),
    };
    match stu_update_project(&root, project_id, expected_revision, edits) {
        Ok(updated) => {
            let revision_before = expected_revision;
            let revision_after = updated
                .get("revision")
                .and_then(|v| svc_int_of(v))
                .unwrap_or(0);
            let receipt = serde_json::json!({
                "operationId": op_id,
                "status": "applied",
                "timestamp": stu_now_iso(),
                "actor": "assistant",
                "projectId": project_id,
                "studioId": project_id,
                "projectName": updated.get("name").cloned().unwrap_or(Value::Null),
                "revision": revision_after,
                "revisionBefore": revision_before,
                "revisionAfter": revision_after,
                "summary": summary,
                "affectedEntities": {
                    "layers": edits.iter().filter_map(|e| e.get("layerId").and_then(|v| v.as_str()).map(|s| s.to_string())).collect::<Vec<_>>(),
                    "tracks": edits.iter().filter_map(|e| e.get("trackId").and_then(|v| v.as_str()).map(|s| s.to_string())).collect::<Vec<_>>(),
                    "clips": edits.iter().filter_map(|e| e.get("clipId").and_then(|v| v.as_str()).map(|s| s.to_string())).collect::<Vec<_>>(),
                },
                "reversible": true,
            });
            let payload = serde_json::json!({
                "success": true,
                "receipt": receipt,
                "projectId": project_id,
                "studioId": project_id,
                "revision": revision_after,
            });
            if let Ok(mut cache) = stu_op_cache().lock() {
                cache.insert(op_id, (payload.clone(), svc_now_ms()));
            }
            (payload.to_string(), false)
        }
        Err(e) => {
            if e.contains("revision conflict") {
                let payload = serde_json::json!({
                    "success": false,
                    "conflict": true,
                    "error": "Revision conflict",
                    "message": e,
                    "expectedRevision": expected_revision,
                    "suggestion": "Inspect the latest project revision to rebase edits on human changes.",
                });
                (payload.to_string(), false)
            } else {
                (e, false)
            }
        }
    }
}

pub(crate) fn execute_studio_list_projects(req: &TurnRequest) -> (String, bool) {
    let work = (|| -> Result<Value, String> {
        let root = stu_workspace_root(&req.workspace)?;
        let dir = stu_projects_dir(&root, false)?;
        let mut projects: Vec<Value> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                names.push(entry.file_name().to_string_lossy().into_owned());
            }
        }
        names.sort();
        for name in names {
            let Some(id) = name.strip_suffix(".json") else {
                continue;
            };
            if !stu_id_ok(id) {
                continue;
            }
            if let Ok(project) = stu_read_project(&root, id) {
                projects.push(serde_json::json!({
                    "studioId": project.get("id").cloned().unwrap_or(Value::Null),
                    "name": project.get("name").cloned().unwrap_or(Value::Null),
                    "revision": project.get("revision").cloned().unwrap_or(Value::Null),
                }));
            }
        }
        Ok(serde_json::json!({"projects": projects}))
    })();
    match work {
        Ok(v) => (v.to_string(), false),
        Err(e) => (e, false),
    }
}

pub(crate) fn execute_studio_inspect_project(req: &TurnRequest, args: &Value) -> (String, bool) {
    let work = (|| -> Result<Value, String> {
        let root = stu_workspace_root(&req.workspace)?;
        let id = args
            .get("projectId")
            .and_then(|v| v.as_str())
            .or_else(|| args.get("studioId").and_then(|v| v.as_str()))
            .unwrap_or("");
        let project = stu_read_project(&root, id)?;
        let comp = project.get("composition").cloned().unwrap_or(Value::Null);
        let layers: Vec<Value> = comp
            .get("layers")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|l| {
                        let kind = l.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        let mut out = serde_json::json!({
                            "id": l.get("id").cloned().unwrap_or(Value::Null),
                            "kind": l.get("kind").cloned().unwrap_or(Value::Null),
                            "x": l.get("x").cloned().unwrap_or(Value::Null),
                            "y": l.get("y").cloned().unwrap_or(Value::Null),
                            "width": l.get("width").cloned().unwrap_or(Value::Null),
                            "height": l.get("height").cloned().unwrap_or(Value::Null),
                            "opacity": l.get("opacity").cloned().unwrap_or(Value::Null),
                            "tracks": l.get("tracks").and_then(|v| v.as_array()).map(|tracks| {
                                tracks.iter().map(|t| serde_json::json!({
                                    "property": t.get("property").cloned().unwrap_or(Value::Null),
                                    "keyframeCount": t.get("keyframes").and_then(|k| k.as_array()).map(|a| a.len()).unwrap_or(0),
                                })).collect::<Vec<_>>()
                            }).unwrap_or_default(),
                        });
                        if kind == "text" {
                            out["text"] = l.get("text").cloned().unwrap_or(Value::Null);
                            out["fontSize"] = l.get("fontSize").cloned().unwrap_or(Value::Null);
                        }
                        out
                    })
                    .collect()
            })
            .unwrap_or_default();
        let audio = comp
            .get("audioTracks")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_else(|| {
                comp.get("audio")
                    .map(|a| vec![a.clone()])
                    .unwrap_or_default()
            });
        let audio_tracks: Vec<Value> = audio
            .iter()
            .map(|a| {
                serde_json::json!({
                    "assetId": a.get("assetId").cloned().unwrap_or(Value::Null),
                    "startFrame": a.get("startFrame").cloned().unwrap_or(Value::Null),
                    "volume": a.get("volume").cloned().unwrap_or(Value::Null),
                    "role": a.get("role").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        Ok(serde_json::json!({
            "projectId": project.get("id").cloned().unwrap_or(Value::Null),
            "studioId": project.get("id").cloned().unwrap_or(Value::Null),
            "name": project.get("name").cloned().unwrap_or(Value::Null),
            "revision": project.get("revision").cloned().unwrap_or(Value::Null),
            "composition": {
                "width": comp.get("width").cloned().unwrap_or(Value::Null),
                "height": comp.get("height").cloned().unwrap_or(Value::Null),
                "fps": comp.get("fps").cloned().unwrap_or(Value::Null),
                "durationFrames": comp.get("durationFrames").cloned().unwrap_or(Value::Null),
                "background": comp.get("background").cloned().unwrap_or(Value::Null),
                "layerCount": layers.len(),
                "layers": layers,
                "tracks": comp.get("tracks").cloned().unwrap_or(Value::Null),
                "audioTracks": audio_tracks,
            },
        }))
    })();
    match work {
        Ok(v) => (v.to_string(), false),
        Err(e) => (e, false),
    }
}

pub(crate) fn execute_studio_edit_project(req: &TurnRequest, args: &Value) -> (String, bool) {
    let project_id = args
        .get("projectId")
        .and_then(|v| v.as_str())
        .or_else(|| args.get("studioId").and_then(|v| v.as_str()))
        .unwrap_or("");
    if project_id.is_empty() {
        return (
            serde_json::json!({"success": false, "error": "Missing projectId or studioId"})
                .to_string(),
            false,
        );
    }
    let expected = args
        .get("expectedRevision")
        .map(|v| stu_int(v))
        .unwrap_or(-1);
    let edits: Vec<Value> = args
        .get("edits")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let summary = args
        .get("summary")
        .and_then(|v| v.as_str())
        .unwrap_or("Applied Studio edits")
        .to_string();
    let operation_id = args
        .get("operationId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    stu_edit_common(req, project_id, expected, &edits, &summary, operation_id)
}

pub(crate) fn execute_studio_clip_edit(req: &TurnRequest, args: &Value) -> (String, bool) {
    let project_id = args
        .get("projectId")
        .and_then(|v| v.as_str())
        .or_else(|| args.get("studioId").and_then(|v| v.as_str()))
        .unwrap_or("");
    if project_id.is_empty() {
        return (
            serde_json::json!({"success": false, "error": "Missing projectId or studioId"})
                .to_string(),
            false,
        );
    }
    let op = args.get("operation").cloned().unwrap_or(Value::Null);
    let op_type = op.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let edit = match op_type {
        "split" => serde_json::json!({
            "type": "split-clip",
            "trackId": op.get("trackId").cloned().unwrap_or(Value::Null),
            "clipId": op.get("clipId").cloned().unwrap_or(Value::Null),
            "splitFrame": op.get("splitFrame").cloned().unwrap_or(Value::Null),
        }),
        "trim" => serde_json::json!({
            "type": "trim-clip",
            "trackId": op.get("trackId").cloned().unwrap_or(Value::Null),
            "clipId": op.get("clipId").cloned().unwrap_or(Value::Null),
            "deltaIn": if op.get("deltaIn").is_some() { op.get("deltaIn").cloned().unwrap() } else { Value::from(0) },
            "deltaOut": if op.get("deltaOut").is_some() { op.get("deltaOut").cloned().unwrap() } else { Value::from(0) },
        }),
        "move" => serde_json::json!({
            "type": "move-clip",
            "fromTrackId": op.get("fromTrackId").cloned().or_else(|| op.get("trackId").cloned()).unwrap_or(Value::Null),
            "toTrackId": op.get("toTrackId").cloned().unwrap_or(Value::Null),
            "clipId": op.get("clipId").cloned().unwrap_or(Value::Null),
            "newStartFrame": op.get("newStartFrame").cloned().unwrap_or(Value::Null),
        }),
        "delete" => serde_json::json!({
            "type": "delete-clip",
            "trackId": op.get("trackId").cloned().unwrap_or(Value::Null),
            "clipId": op.get("clipId").cloned().unwrap_or(Value::Null),
            "ripple": Value::Bool(op.get("ripple") == Some(&Value::Bool(true))),
        }),
        other => {
            return (
                serde_json::json!({"success": false, "error": format!("Unsupported clip operation: {}", other)})
                    .to_string(),
                false,
            )
        }
    };
    let expected = args
        .get("expectedRevision")
        .map(|v| stu_int(v))
        .unwrap_or(-1);
    let summary = args
        .get("summary")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            format!(
                "Clip {} on track {}",
                op_type,
                op.get("trackId")
                    .and_then(|v| v.as_str())
                    .or_else(|| op.get("fromTrackId").and_then(|v| v.as_str()))
                    .unwrap_or("")
            )
        });
    let operation_id = args
        .get("operationId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    stu_edit_common(req, project_id, expected, &[edit], &summary, operation_id)
}

fn stu_job_id_ok(id: &str) -> bool {
    for prefix in ["studiojob-", "motionjob-"] {
        if let Some(rest) = id.strip_prefix(prefix) {
            return rest.len() == 24
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        }
    }
    false
}

fn stu_read_job(root: &str, id: &str) -> Result<Value, String> {
    if !stu_job_id_ok(id) {
        return Err("Invalid Motion job id".to_string());
    }
    let storage = stu_storage_root(root, true)?;
    let jobs_dir = storage.join("jobs");
    let _ = std::fs::create_dir_all(&jobs_dir);
    let file = jobs_dir.join(format!("{}.json", id));
    let meta = std::fs::symlink_metadata(&file).map_err(|_| {
        format!(
            "ENOENT: no such file or directory, lstat '{}'",
            file.to_string_lossy().replace('\\', "/")
        )
    })?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 100_000 {
        return Err("Unsafe Motion job file".to_string());
    }
    let text = std::fs::read_to_string(&file)
        .map_err(|_| "Unsafe Motion job file".to_string())?;
    let job: Value =
        serde_json::from_str(&text).map_err(|_| "Invalid or foreign Motion job record".to_string())?;
    let statuses = [
        "queued", "preparing", "rendering", "validating", "completed", "failed", "cancelled",
        "interrupted",
    ];
    let valid = job.get("schemaVersion").and_then(|v| v.as_i64()) == Some(1)
        && job.get("id").and_then(|v| v.as_str()) == Some(id)
        && job
            .get("workspaceRoot")
            .and_then(|v| v.as_str())
            .map(|w| stu_normalize_path(w).to_lowercase() == root.to_lowercase())
            .unwrap_or(false)
        && job
            .get("projectId")
            .and_then(|v| v.as_str())
            .map(|p| {
                let hex_ok = |s: &str| {
                    s.len() == 20
                        && s.bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                };
                p.strip_prefix("studio-").map(hex_ok).unwrap_or(false)
                    || p.strip_prefix("motion-").map(hex_ok).unwrap_or(false)
            })
            .unwrap_or(false)
        && job.get("revision").and_then(|v| svc_int_of(v)).map(|n| n >= 1).unwrap_or(false)
        && job
            .get("framesCompleted")
            .and_then(|v| svc_int_of(v))
            .map(|n| n >= 0)
            .unwrap_or(false)
        && job
            .get("status")
            .and_then(|v| v.as_str())
            .map(|s| statuses.contains(&s))
            .unwrap_or(false)
        && job
            .pointer("/profile/frameCount")
            .and_then(|v| svc_int_of(v))
            .is_some();
    if !valid {
        return Err("Invalid or foreign Motion job record".to_string());
    }
    Ok(job)
}

pub(crate) fn execute_motion_status(req: &TurnRequest, args: &Value, studio_alias: bool) -> (String, bool) {
    let work = (|| -> Result<Value, String> {
        let root = stu_workspace_root(&req.workspace)?;
        let job_id = args.get("jobId").and_then(|v| v.as_str()).unwrap_or("");
        let job = stu_read_job(&root, job_id)?;
        let project_id = job
            .get("projectId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let current = stu_read_project(&root, &project_id)?;
        let mut out = serde_json::json!({
            "status": job.get("status").cloned().unwrap_or(Value::Null),
            "motionId": job.get("projectId").cloned().unwrap_or(Value::Null),
            "revision": job.get("revision").cloned().unwrap_or(Value::Null),
            "progressFrames": job.get("framesCompleted").cloned().unwrap_or(Value::Null),
            "totalFrames": job.pointer("/profile/frameCount").cloned().unwrap_or(Value::Null),
        });
        if let Some(artifact) = job.get("artifact").filter(|v| !v.is_null()) {
            out["artifact"] = artifact.clone();
        }
        if let Some(error) = job.get("error").filter(|v| !v.is_null()) {
            out["error"] = error.clone();
        }
        let job_revision = job.get("revision").and_then(|v| svc_int_of(v)).unwrap_or(0);
        let current_revision = current
            .get("revision")
            .and_then(|v| svc_int_of(v))
            .unwrap_or(0);
        if current_revision == job_revision {
            out["quality"] = serde_json::json!({
                "frames": current.pointer("/composition/durationFrames").cloned().unwrap_or(Value::Null),
                "layers": current.pointer("/composition/layers").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                "note": "Slice approximation; TS motion quality inspector is not ported.",
            });
        } else {
            out["qualityNote"] =
                Value::String("Job is pinned to an older revision; quality report requires the original snapshot".to_string());
        }
        if studio_alias {
            out["studioId"] = job.get("projectId").cloned().unwrap_or(Value::Null);
        }
        Ok(out)
    })();
    match work {
        Ok(v) => (v.to_string(), false),
        Err(e) => (e, false),
    }
}

fn stu_even_dim(n: f64) -> f64 {
    (n / 2.0).round() * 2.0
}

fn stu_even_at_least16(n: f64) -> f64 {
    stu_even_dim(n).max(16.0)
}

fn stu_clamp(v: f64, lo: f64, hi: f64) -> f64 {
    v.min(hi).max(lo)
}

fn stu_round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn stu_upscale_composition(project: &Value, args: &Value) -> Result<Value, String> {
    let source = project
        .pointer("/composition/stackBase")
        .cloned()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| project.get("composition").cloned().unwrap_or(Value::Null));
    let src_w = source.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let src_h = source.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
    if src_w <= 0.0 || src_h <= 0.0 {
        return Err("Invalid motion project file".to_string());
    }
    let target_widths: std::collections::HashMap<&str, f64> = [
        ("1080p", 1920.0),
        ("2k", 2560.0),
        ("4k", 3840.0),
        ("uhd", 3840.0),
    ]
    .into_iter()
    .collect();
    let target_width: f64;
    if let Some(tw_raw) = args.get("targetWidth").filter(|v| !v.is_null()) {
        let tw = svc_int_of(tw_raw);
        match tw {
            Some(n) if (160..=3840).contains(&n) && n % 2 == 0 => {
                target_width = n as f64;
            }
            _ => {
                return Err(
                    "targetWidth must be an even integer between 160 and 3840".to_string(),
                )
            }
        }
    } else if let Some(target) = args.get("target").and_then(|v| v.as_str()) {
        let Some(&max_dim) = target_widths.get(target) else {
            return Err(format!("Unsupported upscale target: {}", target));
        };
        let is_portrait = src_h > src_w;
        let is_square = (src_w - src_h).abs() < 4.0;
        let aspect = src_w / src_h;
        target_width = if is_square {
            if target == "4k" || target == "uhd" {
                2160.0
            } else if target == "2k" {
                1440.0
            } else {
                1080.0
            }
        } else if is_portrait {
            stu_even_at_least16(max_dim * aspect)
        } else {
            max_dim
        };
    } else {
        let scale = args
            .get("scale")
            .and_then(|v| v.as_f64())
            .unwrap_or(2.0);
        if !(1.0..=8.0).contains(&scale) {
            return Err("scale factor must be between 1 and 8".to_string());
        }
        target_width = stu_even_at_least16(src_w * scale);
    }
    let target_width = target_width.min(3840.0);
    let target_height = stu_even_at_least16(target_width * (src_h / src_w));
    if target_height > 3840.0 {
        return Err("Upscaled height exceeds 3840px limit".to_string());
    }
    let factor = target_width / src_w;
    let layers_in: Vec<Value> = source
        .get("layers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let layers_out: Vec<Value> = layers_in
        .iter()
        .map(|layer| {
            let w = stu_clamp((stu_num(layer.get("width").unwrap_or(&Value::Null)) * factor).round(), 1.0, 100000.0);
            let h = stu_clamp((stu_num(layer.get("height").unwrap_or(&Value::Null)) * factor).round(), 1.0, 100000.0);
            let x = stu_clamp((stu_num(layer.get("x").unwrap_or(&Value::Null)) * factor).round(), -100000.0, 100000.0);
            let y = stu_clamp((stu_num(layer.get("y").unwrap_or(&Value::Null)) * factor).round(), -100000.0, 100000.0);
            let mut out = layer.clone();
            out["x"] = Value::from(x as i64);
            out["y"] = Value::from(y as i64);
            out["width"] = Value::from(w as i64);
            out["height"] = Value::from(h as i64);
            let tracks_in: Vec<Value> = layer
                .get("tracks")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let tracks_out: Vec<Value> = tracks_in
                .iter()
                .map(|t| {
                    let mut t = t.clone();
                    let prop = t.get("property").and_then(|v| v.as_str()).unwrap_or("");
                    if prop == "x" || prop == "y" {
                        if let Some(kfs) = t.get("keyframes").and_then(|v| v.as_array()).cloned() {
                            let scaled: Vec<Value> = kfs
                                .iter()
                                .map(|k| {
                                    let mut k = k.clone();
                                    let val = stu_clamp(
                                        (stu_num(k.get("value").unwrap_or(&Value::Null)) * factor).round(),
                                        -100000.0,
                                        100000.0,
                                    );
                                    k["value"] = Value::from(val as i64);
                                    k
                                })
                                .collect();
                            t["keyframes"] = Value::Array(scaled);
                        }
                    } else if prop == "strokeDashoffset" {
                        if let Some(kfs) = t.get("keyframes").and_then(|v| v.as_array()).cloned() {
                            let scaled: Vec<Value> = kfs
                                .iter()
                                .map(|k| {
                                    let mut k = k.clone();
                                    k["value"] = Value::from(stu_round2(
                                        stu_num(k.get("value").unwrap_or(&Value::Null)) * factor,
                                    ));
                                    k
                                })
                                .collect();
                            t["keyframes"] = Value::Array(scaled);
                        }
                    }
                    t
                })
                .collect();
            out["tracks"] = Value::Array(tracks_out);
            let kind = out.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if kind == "text" {
                let fs = stu_clamp(
                    (stu_num(out.get("fontSize").unwrap_or(&Value::Null)) * factor).round(),
                    1.0,
                    1024.0,
                );
                out["fontSize"] = Value::from(fs as i64);
            }
            if kind == "rect" && out.get("cornerRadius").is_some() {
                let cr = stu_num(out.get("cornerRadius").unwrap()).round() * factor;
                let capped = cr.min(w / 2.0).min(h / 2.0);
                out["cornerRadius"] = Value::from(capped.round() as i64);
            }
            if kind == "path" {
                if out.get("strokeWidth").is_some() {
                    let sw = (stu_num(out.get("strokeWidth").unwrap()) * factor).max(0.1);
                    out["strokeWidth"] = Value::from(stu_round2(sw));
                }
                if let Some(dash) = out.get("strokeDasharray").and_then(|v| v.as_array()).cloned() {
                    if !dash.is_empty() {
                        out["strokeDasharray"] = Value::Array(
                            dash.iter()
                                .map(|d| {
                                    Value::from(stu_round2(stu_num(d).max(0.1 * factor)))
                                })
                                .collect(),
                        );
                    }
                }
                if out.get("strokeDashoffset").is_some() {
                    let so = stu_num(out.get("strokeDashoffset").unwrap()) * factor;
                    out["strokeDashoffset"] = Value::from(stu_round2(so));
                }
                if factor != 1.0 {
                    let sx = out.get("scaleX").and_then(|v| v.as_f64()).unwrap_or(1.0);
                    let sy = out.get("scaleY").and_then(|v| v.as_f64()).unwrap_or(1.0);
                    out["scaleX"] = Value::from(((sx * factor) * 10000.0).round() / 10000.0);
                    out["scaleY"] = Value::from(((sy * factor) * 10000.0).round() / 10000.0);
                }
            }
            out
        })
        .collect();
    let mut base = source.clone();
    base["width"] = Value::from(target_width as i64);
    base["height"] = Value::from(target_height as i64);
    base["layers"] = Value::Array(layers_out);
    if let Some(obj) = base.as_object_mut() {
        obj.remove("effectStack");
        obj.remove("stackBase");
    }
    Ok(base)
}

pub(crate) fn execute_motion_upscale(req: &TurnRequest, args: &Value, studio_alias: bool) -> (String, bool) {
    let work = (|| -> Result<Value, String> {
        let root = stu_workspace_root(&req.workspace)?;
        let motion_id = args
            .get("motionId")
            .and_then(|v| v.as_str())
            .or_else(|| args.get("studioId").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        let job_id = args
            .get("jobId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if motion_id.is_empty() && job_id.is_empty() {
            return Err("Either motionId (to upscale scene composition) or jobId (to upscale rendered video artifact) must be provided.".to_string());
        }
        let mut results = serde_json::json!({});
        if !motion_id.is_empty() {
            let current = stu_read_project(&root, &motion_id)?;
            let composition = stu_upscale_composition(&current, args)?;
            let prev_w = current.pointer("/composition/width").cloned().unwrap_or(Value::Null);
            let prev_h = current.pointer("/composition/height").cloned().unwrap_or(Value::Null);
            let cur_rev = current.get("revision").and_then(|v| svc_int_of(v)).unwrap_or(0);
            let updated = stu_update_project(
                &root,
                &motion_id,
                cur_rev,
                &[serde_json::json!({"type": "replace-composition", "composition": composition})],
            )?;
            let mut project_out = serde_json::json!({
                "motionId": motion_id,
                "previousDimensions": {"width": prev_w, "height": prev_h},
                "upscaledDimensions": {
                    "width": updated.pointer("/composition/width").cloned().unwrap_or(Value::Null),
                    "height": updated.pointer("/composition/height").cloned().unwrap_or(Value::Null),
                },
                "revision": updated.get("revision").cloned().unwrap_or(Value::Null),
            });
            if studio_alias {
                project_out["studioId"] = Value::String(motion_id.clone());
            }
            results["project"] = project_out;
        }
        if !job_id.is_empty() {
            let job = stu_read_job(&root, &job_id)?;
            if job.get("status").and_then(|v| v.as_str()) != Some("completed")
                || job.get("artifact").map(|v| v.is_null()).unwrap_or(true)
            {
                return Err("Motion job artifact not ready for upscaling".to_string());
            }
            let storage = stu_storage_root(&root, true)?;
            let render_dir = storage.join("renders");
            let _ = std::fs::create_dir_all(&render_dir);
            let source = render_dir.join(format!("{}.mp4", job_id));
            let source_s = source.to_string_lossy().replace('\\', "/");
            let artifact_path = job
                .pointer("/artifact/path")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if stu_normalize_path(artifact_path) != stu_normalize_path(&source_s) {
                return Err("Invalid Motion artifact ownership".to_string());
            }
            let artifact_bytes = job.pointer("/artifact/bytes").and_then(|v| v.as_i64()).unwrap_or(-1);
            let meta = std::fs::metadata(&source)
                .map_err(|_| "Invalid Motion artifact file".to_string())?;
            if !meta.is_file() || meta.len() as i64 != artifact_bytes {
                return Err("Invalid Motion artifact file".to_string());
            }
            let fps_parts: Vec<f64> = job
                .pointer("/profile/fps")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .split('/')
                .filter_map(|p| p.trim().parse::<f64>().ok())
                .collect();
            let (fps_num, fps_den) = if fps_parts.len() == 2 {
                (fps_parts[0], fps_parts[1])
            } else {
                (30.0, 1.0)
            };
            let frame_count = job.pointer("/profile/frameCount").and_then(|v| v.as_i64()).unwrap_or(0);
            let duration_seconds = if fps_num != 0.0 {
                frame_count as f64 * fps_den / fps_num
            } else {
                0.0
            };
            let cur_w = job.pointer("/profile/width").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let cur_h = job.pointer("/profile/height").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let target_widths: std::collections::HashMap<&str, f64> = [
                ("1080p", 1920.0),
                ("2k", 2560.0),
                ("4k", 3840.0),
                ("uhd", 3840.0),
            ]
            .into_iter()
            .collect();
            let target_width: f64 = if let Some(target) = args.get("target").and_then(|v| v.as_str()) {
                let max_dim = target_widths.get(target).copied().unwrap_or(1920.0);
                let is_portrait = cur_h > cur_w;
                let is_square = (cur_w - cur_h).abs() < 4.0;
                let aspect = if cur_h != 0.0 { cur_w / cur_h } else { 1.0 };
                if is_square {
                    if target == "4k" || target == "uhd" {
                        2160.0
                    } else if target == "2k" {
                        1440.0
                    } else {
                        1080.0
                    }
                } else if is_portrait {
                    stu_even_at_least16(max_dim * aspect)
                } else {
                    max_dim
                }
            } else {
                let factor = args.get("scale").and_then(|v| v.as_f64()).unwrap_or(2.0);
                stu_even_at_least16(cur_w * factor)
            };
            let target_width = target_width.min(3840.0);
            let target_height = if cur_w != 0.0 {
                stu_even_at_least16(target_width * (cur_h / cur_w))
            } else {
                0.0
            };
            if target_height > 3840.0 {
                return Err("Target upscale dimensions exceed 3840px limit".to_string());
            }
            let mode = args
                .get("mode")
                .and_then(|v| v.as_str())
                .unwrap_or("sharp");
            let filter = match mode {
                "lanczos" => format!("scale={}:{}:flags=lanczos+accurate_rnd", target_width as i64, target_height as i64),
                "spline" => format!("scale={}:{}:flags=spline+accurate_rnd", target_width as i64, target_height as i64),
                "superres" => format!("scale={}:{}:flags=lanczos+accurate_rnd,unsharp=7:7:1.0:7:7:0.0", target_width as i64, target_height as i64),
                _ => format!("scale={}:{}:flags=lanczos+accurate_rnd,unsharp=5:5:0.7:5:5:0.0", target_width as i64, target_height as i64),
            };
            let output = render_dir.join(format!(
                "{}-upscaled-{}x{}.mp4",
                job_id, target_width as i64, target_height as i64
            ));
            let ffmpeg_args: Vec<String> = [
                "-hide_banner",
                "-loglevel", "error",
                "-nostdin",
                "-y",
                "-i", &source_s,
                "-vf", &filter,
                "-c:v", "libx264",
                "-pix_fmt", "yuv420p",
                "-preset", "fast",
                "-crf", "18",
                "-c:a", "copy",
                "-movflags", "+faststart",
                &output.to_string_lossy().replace('\\', "/"),
            ]
            .iter()
            .map(|s| s.to_string())
            .collect();
            let run = hidden_command("ffmpeg")
                .args(&ffmpeg_args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .output();
            match run {
                Ok(out) if out.status.success() => {}
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
                    let tail: String = stderr.chars().rev().take(300).collect::<String>().chars().rev().collect();
                    return Err(format!("FFmpeg upscale failed: {}", tail.trim()));
                }
                Err(e) => return Err(format!("FFmpeg upscale failed: {}", e)),
            }
            let out_bytes = std::fs::read(&output).map_err(|e| e.to_string())?;
            let sha = {
                use sha2::{Digest, Sha256};
                let digest = Sha256::digest(&out_bytes);
                digest.iter().map(|b| format!("{:02x}", b)).collect::<String>()
            };
            results["artifact"] = serde_json::json!({
                "jobId": job_id,
                "sourceFile": source_s,
                "upscaledFile": output.to_string_lossy().replace('\\', "/"),
                "width": target_width as i64,
                "height": target_height as i64,
                "bytes": out_bytes.len(),
                "sha256": sha,
                "durationSeconds": duration_seconds,
            });
        }
        Ok(results)
    })();
    match work {
        Ok(v) => (v.to_string(), false),
        Err(e) => (e, false),
    }
}

fn stu_validate_generate_args(args: &Value, revise: bool) -> Result<(), String> {
    let prompt = args.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
    let trimmed_len = prompt.trim().chars().count();
    if trimmed_len < 1 || trimmed_len > 2000 {
        return Err("Motion prompt must contain 1-2000 characters".to_string());
    }
    if let Some(w) = args.get("width").filter(|v| !v.is_null()) {
        match svc_int_of(w) {
            Some(n) if (160..=3840).contains(&n) && n % 2 == 0 => {}
            _ => {
                return Err(
                    "Motion width must be an even integer between 160 and 3840".to_string(),
                )
            }
        }
    }
    if let Some(ar) = args.get("aspectRatio").and_then(|v| v.as_str()) {
        if !["16:9", "1:1", "9:16"].contains(&ar) {
            return Err("Unsupported Motion aspect ratio".to_string());
        }
    }
    let auto_narrate = args.get("autoNarrateScenes").and_then(|v| v.as_bool());
    if args.get("autoNarrateScenes").is_some() && auto_narrate.is_none() {
        return Err("Invalid automatic narration mode".to_string());
    }
    let voiceover_text = args.get("voiceoverText").and_then(|v| v.as_str());
    if auto_narrate == Some(true) && voiceover_text.is_some() {
        return Err("Choose manual or automatic narration, not both".to_string());
    }
    if let Some(t) = voiceover_text {
        if t.chars().count() > 220 {
            return Err(
                "Automatic narration exceeds 220 characters; shorten scene scripts".to_string(),
            );
        }
    }
    if args.get("voiceoverGain").is_some() && voiceover_text.is_none() {
        return Err("voiceoverGain requires voiceoverText".to_string());
    }
    if let Some(gain) = args.get("audioGain").and_then(|v| v.as_f64()) {
        if !(0.0..=2.0).contains(&gain) {
            return Err("audioGain must be between 0 and 2".to_string());
        }
        if args.get("audioAssetId").and_then(|v| v.as_str()).is_none() {
            return Err("audioGain requires audioAssetId".to_string());
        }
    }
    let single = args.get("imageAssetId").and_then(|v| v.as_str());
    let scenes = args.get("sceneImageAssetIds").and_then(|v| v.as_array());
    if single.is_some() && scenes.is_some() {
        return Err("imageAssetId cannot combine with sceneImageAssetIds".to_string());
    }
    if let Some(arr) = scenes {
        if arr.is_empty() || arr.len() > 3 {
            return Err("sceneImageAssetIds must contain 1-3 image IDs".to_string());
        }
    }
    let _ = revise;
    Ok(())
}

pub(crate) fn execute_motion_generate(req: &TurnRequest, args: &Value) -> (String, bool) {
    let _ = req;
    match stu_validate_generate_args(args, false) {
        Ok(()) => (
            "Motion Director unavailable in slice host: AI planner and render pipeline are not ported; no project or job was created.".to_string(),
            false,
        ),
        Err(e) => (e, false),
    }
}

pub(crate) fn execute_motion_revise(req: &TurnRequest, args: &Value) -> (String, bool) {
    let _ = req;
    let motion_id = args
        .get("motionId")
        .and_then(|v| v.as_str())
        .or_else(|| args.get("studioId").and_then(|v| v.as_str()))
        .unwrap_or("");
    if motion_id.is_empty() {
        return (
            "motionId is required for motion_revise".to_string(),
            false,
        );
    }
    match stu_validate_generate_args(args, true) {
        Ok(()) => (
            "Motion Director unavailable in slice host: AI planner and render pipeline are not ported; no revision or render job was created.".to_string(),
            false,
        ),
        Err(e) => (e, false),
    }
}

pub(crate) fn execute_studio_desktop_focus(req: &TurnRequest, args: &Value) -> (String, bool) {
    let project_id = args
        .get("projectId")
        .and_then(|v| v.as_str())
        .or_else(|| args.get("studioId").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let workspace_path = args
        .get("workspacePath")
        .and_then(|v| v.as_str())
        .unwrap_or(&req.workspace)
        .to_string();
    let mut action = serde_json::json!({});
    let clip_id = args.get("clipId").and_then(|v| v.as_str());
    let layer_id = args.get("layerId").and_then(|v| v.as_str());
    if clip_id.is_some() || layer_id.is_some() {
        action["type"] = Value::String("select_clip".to_string());
        action["workspacePath"] = Value::String(workspace_path.clone());
        action["projectId"] = Value::String(if project_id.is_empty() {
            "active".to_string()
        } else {
            project_id.clone()
        });
        if let Some(c) = clip_id {
            action["clipId"] = Value::String(c.to_string());
        }
        if let Some(l) = layer_id {
            action["layerId"] = Value::String(l.to_string());
        }
    } else if args.get("frame").is_some() || args.get("timeSeconds").is_some() {
        action["type"] = Value::String("seek_timecode".to_string());
        action["workspacePath"] = Value::String(workspace_path.clone());
        action["projectId"] = Value::String(if project_id.is_empty() {
            "active".to_string()
        } else {
            project_id.clone()
        });
        if let Some(f) = args.get("frame") {
            action["frame"] = f.clone();
        }
        if let Some(t) = args.get("timeSeconds") {
            action["timeSeconds"] = t.clone();
        }
    } else if let Some(panel) = args.get("panel").and_then(|v| v.as_str()) {
        action["type"] = Value::String("select_panel".to_string());
        action["workspacePath"] = Value::String(workspace_path.clone());
        action["panel"] = Value::String(panel.to_string());
    } else if !project_id.is_empty() {
        action["type"] = Value::String("open_project".to_string());
        action["workspacePath"] = Value::String(workspace_path.clone());
        action["projectId"] = Value::String(project_id.clone());
    } else {
        action["type"] = Value::String("focus_studio".to_string());
        action["workspacePath"] = Value::String(workspace_path.clone());
        action["projectId"] = Value::Null;
    }
    let mut out = serde_json::json!({
        "success": true,
        "delivery": "queued",
        "workspacePath": workspace_path,
        "action": action,
        "message": format!("Studio desktop action queued for project {}", if project_id.is_empty() { "active" } else { &project_id }),
    });
    if !project_id.is_empty() {
        out["projectId"] = Value::String(project_id.clone());
        out["studioId"] = Value::String(project_id);
    }
    (out.to_string(), false)
}

