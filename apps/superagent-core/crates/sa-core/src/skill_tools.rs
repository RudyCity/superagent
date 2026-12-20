// Skills family: installed-skill scan, get_skills/use_skill executors
// and switch_mode session state (TS slices 29/30/71 port).
use std::path::Path;
use serde_json::Value;

use crate::host::{
    current_config, home_dir, load_model_config_json, normalize_cmp_path, TurnRequest,
};
use crate::selfdev_tools::skill_to_kebab;

#[derive(Clone)]
struct InstalledSkillRow {
    name: String,
    description: String,
    path: String,
    author: String,
    mode: String,
}

struct InstalledSkillsCacheEntry {
    fetched_at_ms: i64,
    rows: Vec<InstalledSkillRow>,
}

const INSTALLED_SKILLS_CACHE_TTL_MS: i64 = 5 * 60 * 1000;

static INSTALLED_SKILLS_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, InstalledSkillsCacheEntry>>,
> = std::sync::OnceLock::new();

struct SkillLockMapCacheEntry {
    fetched_at_ms: i64,
    map: std::collections::HashMap<String, String>,
}

const SKILL_LOCKMAP_CACHE_TTL_MS: i64 = 60 * 1000;

static SKILL_LOCKMAP_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, SkillLockMapCacheEntry>>,
> = std::sync::OnceLock::new();

pub(crate) fn clear_skills_cache() {
    if let Some(cache) = INSTALLED_SKILLS_CACHE.get() {
        if let Ok(mut guard) = cache.lock() {
            guard.clear();
        }
    }
}

const SKILL_MULTI_NAMES: &[&str] = &[
    "master-agent-orchestration",
    "dispatching-parallel-agents",
    "subagent-driven-development",
    "testing-skills-with-subagents",
    "parallel-feature-development",
    "parallel-debugging",
    "multi-reviewer-patterns",
    "task-coordination-strategies",
    "team-communication-protocols",
    "team-composition-patterns",
    "team-composition-analysis",
    "review-agent-setup",
    "requesting-code-review",
    "using-git-worktrees",
];

const SKILL_OBRA_NAMES: &[&str] = &[
    "brainstorming-ideas-into-designs",
    "code-review-reception",
    "collision-zone-thinking",
    "condition-based-waiting",
    "defense-in-depth-validation",
    "dispatching-parallel-agents",
    "executing-plans",
    "find-skills",
    "gardening-skills-wiki",
    "getting-started-with-skills",
    "inversion-exercise",
    "meta-pattern-recognition",
    "preserving-productive-tensions",
    "pulling-updates-from-skills-repository",
    "remembering-conversations",
    "requesting-code-review",
    "root-cause-tracing",
    "scale-game",
    "sharing-skills",
    "simplification-cascades",
    "subagent-driven-development",
    "systematic-debugging",
    "test-driven-development-tdd",
    "testing-anti-patterns",
    "testing-skills-with-subagents",
    "tracing-knowledge-lineages",
    "using-git-worktrees",
    "verification-before-completion",
    "when-stuck-problem-solving-dispatch",
    "writing-plans",
    "writing-skills",
];

fn skill_parent_name(p: &str) -> String {
    let cleaned = p.replace('\\', "/");
    let segs: Vec<&str> = cleaned.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() >= 2 {
        segs[segs.len() - 2].to_string()
    } else {
        String::new()
    }
}

fn skill_is_multi(name: &str, path: Option<&str>, mode: &str) -> bool {
    if mode == "multi" {
        return true;
    }
    if mode == "single" {
        return false;
    }
    if SKILL_MULTI_NAMES.contains(&skill_to_kebab(name).as_str()) {
        return true;
    }
    if let Some(p) = path {
        let folder = skill_parent_name(p);
        if SKILL_MULTI_NAMES.contains(&skill_to_kebab(&folder).as_str()) {
            return true;
        }
    }
    false
}

fn skill_lock_author_map(workspace: &str) -> std::collections::HashMap<String, String> {
    let key = workspace.trim_end_matches('/').to_string();
    let now = crate::rune_natives::now_ms_i64();
    let cache = SKILL_LOCKMAP_CACHE
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(entry) = guard.get(&key) {
            if now - entry.fetched_at_ms < SKILL_LOCKMAP_CACHE_TTL_MS {
                return entry.map.clone();
            }
        }
    }
    let map = skill_lock_author_map_uncached(workspace);
    if let Ok(mut guard) = cache.lock() {
        guard.retain(|_, entry| now - entry.fetched_at_ms < SKILL_LOCKMAP_CACHE_TTL_MS);
        guard.insert(
            key,
            SkillLockMapCacheEntry {
                fetched_at_ms: now,
                map: map.clone(),
            },
        );
    }
    map
}

fn skill_lock_author_map_uncached(workspace: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    let lock_path = format!("{}/skills-lock.json", workspace.trim_end_matches('/'));
    let Ok(text) = std::fs::read_to_string(&lock_path) else {
        return map;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return map;
    };
    if let Some(skills) = parsed.get("skills").and_then(|v| v.as_object()) {
        for (k, v) in skills {
            if let Some(source) = v.get("source").and_then(|x| x.as_str()) {
                let author = if source.contains('/') {
                    source.split('/').next().unwrap_or(source)
                } else {
                    source
                }
                .to_string();
                map.insert(skill_to_kebab(k), author.clone());
                if let Some(sp) = v.get("skillPath").and_then(|x| x.as_str()) {
                    let folder = skill_parent_name(sp);
                    map.insert(skill_to_kebab(&folder), author);
                }
            }
        }
    }
    map
}

fn skill_process_file(
    skill_md_path: &str,
    folder_name: &str,
    default_author: &str,
    skills: &mut Vec<InstalledSkillRow>,
    lock_map: &std::collections::HashMap<String, String>,
) {
    let Ok(content) = std::fs::read_to_string(skill_md_path) else {
        return;
    };
    let mut name = folder_name.to_string();
    let mut description = "No description provided.".to_string();
    let mut author = default_author.to_string();
    let mut mode = "all".to_string();
    let mut category = "General".to_string();
    let mut has_author = false;
    let fm_body: Option<String> = (|| {
        let rest = content.strip_prefix("---")?;
        if !rest.starts_with('\n') && !rest.starts_with("\r\n") {
            return None;
        }
        let rest = rest.trim_start_matches(['\r', '\n']);
        let end = rest.find("\n---")?;
        Some(rest[..end].to_string())
    })();
    if let Some(fm) = fm_body {
        for line in fm.lines() {
            let t = line.trim_start();
            let Some((key, val)) = t.split_once(':') else {
                continue;
            };
            let val = val.trim().to_string();
            match key.trim() {
                "name" => name = val,
                "description" => description = val,
                "author" | "provider" | "owner" => {
                    author = val;
                    has_author = true;
                }
                "mode" | "tier" => {
                    let m = val.to_lowercase();
                    if matches!(m.as_str(), "multi" | "multi-agent" | "master" | "superagent") {
                        mode = "multi".to_string();
                    } else if matches!(m.as_str(), "single" | "single-agent") {
                        mode = "single".to_string();
                    }
                }
                "category" | "group" | "type" => category = val,
                _ => {}
            }
        }
    } else {
        for line in content.lines() {
            if line.starts_with('#') {
                name = line.trim_start_matches('#').trim().to_string();
                break;
            }
        }
    }
    if mode == "all" && skill_is_multi(&name, Some(skill_md_path), &mode) {
        mode = "multi".to_string();
        if category == "General" {
            category = "Multi-Agent Orchestration".to_string();
        }
    } else if mode == "multi" && category == "General" {
        category = "Multi-Agent Orchestration".to_string();
    }
    let _ = category;
    if !has_author {
        let folder_kebab = skill_to_kebab(folder_name);
        let name_kebab = skill_to_kebab(&name);
        if let Some(a) = lock_map.get(&folder_kebab).or_else(|| lock_map.get(&name_kebab)) {
            author = a.clone();
        } else if SKILL_OBRA_NAMES.contains(&folder_name) {
            author = "obra".to_string();
        }
    }
    let normalized = normalize_cmp_path(skill_md_path);
    if skills
        .iter()
        .any(|s| normalize_cmp_path(&s.path) == normalized)
    {
        return;
    }
    let entry = InstalledSkillRow {
        name,
        description,
        path: skill_md_path.to_string(),
        author,
        mode,
    };
    if let Some(idx) = skills.iter().position(|s| {
        s.name.eq_ignore_ascii_case(&entry.name)
            && s.author.eq_ignore_ascii_case(&entry.author)
    }) {
        skills[idx] = entry;
    } else {
        skills.push(entry);
    }
}

fn skill_scan_dir(
    dir: &str,
    skills: &mut Vec<InstalledSkillRow>,
    lock_map: &std::collections::HashMap<String, String>,
) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<std::fs::DirEntry> = rd.filter_map(|e| e.ok()).collect();
    items.sort_by_key(|e| e.file_name());
    for item in items {
        let Ok(ft) = item.file_type() else { continue };
        if !ft.is_dir() {
            continue;
        }
        let item_name = item.file_name().to_string_lossy().to_string();
        let skill_dir = format!("{}/{}", dir.trim_end_matches('/'), item_name);
        let flat = format!("{skill_dir}/SKILL.md");
        if Path::new(&flat).exists() {
            skill_process_file(&flat, &item_name, "local", skills, lock_map);
            continue;
        }
        let Ok(sub_rd) = std::fs::read_dir(&skill_dir) else {
            continue;
        };
        let mut subs: Vec<std::fs::DirEntry> = sub_rd.filter_map(|e| e.ok()).collect();
        subs.sort_by_key(|e| e.file_name());
        for sub in subs {
            let Ok(sft) = sub.file_type() else { continue };
            if !sft.is_dir() {
                continue;
            }
            let sub_name = sub.file_name().to_string_lossy().to_string();
            let nested = format!("{skill_dir}/{sub_name}/SKILL.md");
            if Path::new(&nested).exists() {
                skill_process_file(&nested, &sub_name, &item_name, skills, lock_map);
            }
        }
    }
}

fn active_chain_local_skill_dirs(workspace: &str, cfg: &Value) -> Vec<String> {
    let normalized_key = crate::host::resolve_path(workspace)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase();
    let scoped_ids = cfg.get("activeWorkspaceChainIds").and_then(|v| v.as_object());
    let chain_id: Option<String> = match scoped_ids.and_then(|m| m.get(&normalized_key)) {
        Some(value) if value.is_null() => None,
        Some(value) => value.as_str().map(|s| s.to_string()),
        None => cfg
            .get("activeWorkspaceChainId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
    };
    let Some(chain_id) = chain_id else {
        return Vec::new();
    };
    let Some(chains) = cfg.get("workspaceChains").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let Some(chain) = chains
        .iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(chain_id.as_str()))
    else {
        return Vec::new();
    };
    let Some(nodes) = chain.get("nodes").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for node in nodes {
        if node.get("type").and_then(|v| v.as_str()) != Some("local") {
            continue;
        }
        let Some(node_path) = node.get("path").and_then(|v| v.as_str()) else {
            continue;
        };
        let resolved = crate::host::resolve_path(node_path)
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase();
        if resolved == normalized_key {
            continue;
        }
        let base = crate::host::resolve_path(node_path)
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_string();
        dirs.push(format!("{base}/skills"));
        dirs.push(format!("{base}/.superagent/skills"));
        dirs.push(format!("{base}/.agents/skills"));
        dirs.push(format!("{base}/.claude/skills"));
    }
    dirs
}

fn installed_skills(workspace: &str) -> Vec<InstalledSkillRow> {
    let ws = workspace.trim_end_matches('/').to_string();
    let home = home_dir().to_string_lossy().replace('\\', "/");
    let home = home.trim_end_matches('/').to_string();
    let config_dir = current_config().config_dir.trim_end_matches('/').to_string();
    let package_root = crate::rune_natives::sa_package_root();
    let cfg = load_model_config_json();
    let chain_dirs = active_chain_local_skill_dirs(&ws, &cfg);
    let process_cwd = std::env::current_dir()
        .ok()
        .map(|p| p.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_string())
        .unwrap_or_default();
    let mut cwd_dirs: Vec<String> = Vec::new();
    if !process_cwd.is_empty() {
        cwd_dirs.push(format!("{process_cwd}/skills"));
        cwd_dirs.push(format!("{process_cwd}/.superagent/skills"));
        cwd_dirs.push(format!("{process_cwd}/.agents/skills"));
        cwd_dirs.push(format!("{process_cwd}/.claude/skills"));
    }
    let cache_key = format!(
        "{ws}|{home}|{config_dir}|{package_root}|{}|{}",
        chain_dirs.join("|"),
        cwd_dirs.join("|")
    );
    let now = crate::rune_natives::now_ms_i64();
    let cache = INSTALLED_SKILLS_CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(entry) = guard.get(&cache_key) {
            if now - entry.fetched_at_ms < INSTALLED_SKILLS_CACHE_TTL_MS {
                return entry.rows.clone();
            }
        }
    }
    let lock_map = skill_lock_author_map(&ws);
    let mut dirs: Vec<String> = vec![
        format!("{package_root}/.agents/skills"),
        format!("{package_root}/skills"),
        format!("{home}/.agents/skills"),
        format!("{home}/.claude/skills"),
        format!("{home}/.superagent-r/skills"),
        format!("{config_dir}/skills"),
    ];
    let active_hooks: Option<Vec<String>> = cfg
        .get("activeHooks")
        .and_then(|v| v.as_object())
        .and_then(|obj| {
            obj.iter()
                .find(|(k, _)| normalize_cmp_path(k) == normalize_cmp_path(&ws))
                .and_then(|(_, v)| {
                    v.as_array().map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                })
        });
    for root_name in ["plugins", "internal-hooks"] {
        let root = format!("{ws}/{root_name}");
        let Ok(rd) = std::fs::read_dir(&root) else {
            continue;
        };
        let mut items: Vec<std::fs::DirEntry> = rd.filter_map(|e| e.ok()).collect();
        items.sort_by_key(|e| e.file_name());
        for item in items {
            let Ok(ft) = item.file_type() else { continue };
            if !ft.is_dir() {
                continue;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let is_active = match &active_hooks {
                None => true,
                Some(list) => list.contains(&name),
            };
            if !is_active {
                continue;
            }
            for cand in [
                format!("{root}/{name}/.agents/skills"),
                format!("{root}/{name}/skills"),
            ] {
                if Path::new(&cand).exists() {
                    dirs.push(cand);
                }
            }
        }
    }
    dirs.extend(chain_dirs);
    dirs.extend(cwd_dirs);
    dirs.push(format!("{ws}/skills"));
    dirs.push(format!("{ws}/.superagent/skills"));
    dirs.push(format!("{ws}/.agents/skills"));
    dirs.push(format!("{ws}/.claude/skills"));
    let mut skills: Vec<InstalledSkillRow> = Vec::new();
    for d in &dirs {
        skill_scan_dir(d, &mut skills, &lock_map);
    }
    if let Ok(mut guard) = cache.lock() {
        guard.retain(|_, entry| now - entry.fetched_at_ms < INSTALLED_SKILLS_CACHE_TTL_MS);
        guard.insert(
            cache_key,
            InstalledSkillsCacheEntry {
                fetched_at_ms: now,
                rows: skills.clone(),
            },
        );
    }
    skills
}

pub(crate) fn execute_get_skills(req: &TurnRequest, args: &Value) -> (String, bool) {
    let all = installed_skills(&req.workspace);
    let skills: Vec<&InstalledSkillRow> = all
        .iter()
        .filter(|s| !skill_is_multi(&s.name, Some(&s.path), &s.mode))
        .collect();
    let query_raw = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
    let query_trimmed = query_raw.trim().to_lowercase();
    let query: Option<String> = if query_trimmed.is_empty() {
        None
    } else {
        Some(query_trimmed)
    };
    let mut filtered: Vec<&InstalledSkillRow> = skills.clone();
    if let Some(q) = &query {
        let exact: Vec<&InstalledSkillRow> = skills
            .iter()
            .copied()
            .filter(|s| {
                s.name.to_lowercase().contains(q.as_str())
                    || s.description.to_lowercase().contains(q.as_str())
            })
            .collect();
        if !exact.is_empty() {
            filtered = exact;
        } else {
            const STOP_WORDS: &[&str] = &[
                "a", "an", "the", "and", "or", "but", "if", "then", "else", "of", "at", "by",
                "for", "with", "about", "against", "between", "into", "through", "during",
                "before", "after", "above", "below", "to", "from", "up", "down", "in", "out", "on",
                "off", "over", "under", "again", "further", "then", "once", "here", "there",
                "when", "where", "why", "how", "all", "any", "both", "each", "few", "more", "most",
                "other", "some", "such", "no", "nor", "not", "only", "own", "same", "so", "than",
                "too", "very", "can", "will", "just", "should", "now", "use", "using", "your",
                "custom", "skills",
            ];
            let cleaned: String = q
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || c.is_whitespace())
                .collect();
            let keywords: Vec<String> = cleaned
                .split_whitespace()
                .filter(|k| k.chars().count() > 2 && !STOP_WORDS.contains(k))
                .map(|s| s.to_string())
                .collect();
            if keywords.is_empty() {
                filtered = Vec::new();
            } else {
                let n = skills.len() as f64;
                let mut doc_freqs: std::collections::HashMap<String, usize> =
                    std::collections::HashMap::new();
                for kw in &keywords {
                    let count = skills
                        .iter()
                        .filter(|s| {
                            s.name.to_lowercase().contains(kw.as_str())
                                || s.description.to_lowercase().contains(kw.as_str())
                        })
                        .count();
                    doc_freqs.insert(kw.clone(), count);
                }
                let mut scored: Vec<(&InstalledSkillRow, f64)> = Vec::new();
                for s in &skills {
                    let name_lower = s.name.to_lowercase();
                    let desc_lower = s.description.to_lowercase();
                    let mut score = 0.0f64;
                    let mut matched = 0usize;
                    for kw in &keywords {
                        let df = *doc_freqs.get(kw).unwrap_or(&0) as f64;
                        let idf = (n / if df == 0.0 { 1.0 } else { df }).ln() + 1.0;
                        let mut hit = false;
                        if name_lower.contains(kw.as_str()) {
                            score += 3.0 * idf;
                            hit = true;
                        }
                        if desc_lower.contains(kw.as_str()) {
                            score += 1.0 * idf;
                            hit = true;
                        }
                        if hit {
                            matched += 1;
                        }
                    }
                    if matched > 1 {
                        score += matched as f64 * 5.0;
                    }
                    if score > 0.0 {
                        scored.push((s, score));
                    }
                }
                scored.sort_by(|a, b| {
                    b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal)
                });
                scored.truncate(15);
                filtered = scored.into_iter().map(|(s, _)| s).collect();
            }
        }
    }
    if filtered.is_empty() {
        if query.is_some() {
            return (
                format!("No skills found matching query: {query_raw}"),
                false,
            );
        }
        return ("No installed skills found.".to_string(), false);
    }
    let mut output = "Installed Skills:\n".to_string();
    for s in &filtered {
        let author = if s.author.is_empty() { "local" } else { s.author.as_str() };
        output.push_str(&format!("- name: {}\n", s.name));
        output.push_str(&format!("  author: {}\n", author));
        output.push_str(&format!("  description: {}\n", s.description));
        output.push_str(&format!("  path: {}\n", s.path));
        if query.is_some() {
            if let Ok(content) = std::fs::read_to_string(&s.path) {
                let indented = content
                    .split('\n')
                    .map(|line| format!("  {line}"))
                    .collect::<Vec<_>>()
                    .join("\n");
                output.push_str(&format!("  content:\n{indented}\n"));
            }
        }
        output.push('\n');
    }
    (output.trim().to_string(), false)
}

pub(crate) fn execute_use_skill(req: &TurnRequest, args: &Value) -> (String, bool) {
    let skills = installed_skills(&req.workspace);
    let skill_name = args
        .get("skillName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let skill_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if skill_name.is_none() && skill_path.is_none() {
        return (
            "Error: You must provide either 'skillName' or 'path' to use a skill.".to_string(),
            true,
        );
    }
    let mut found: Option<InstalledSkillRow> = None;
    if let Some(sp) = &skill_path {
        if let Some(s) = skills.iter().find(|s| &s.path == sp) {
            found = Some(InstalledSkillRow {
                name: s.name.clone(),
                description: s.description.clone(),
                path: s.path.clone(),
                author: s.author.clone(),
                mode: s.mode.clone(),
            });
        } else if Path::new(sp).exists() {
            found = Some(InstalledSkillRow {
                name: skill_parent_name(sp),
                description: "Custom skill file directly provided via path.".to_string(),
                path: sp.clone(),
                author: "local".to_string(),
                mode: "all".to_string(),
            });
        }
    }
    if found.is_none() {
        if let Some(sn) = &skill_name {
            let q = sn.to_lowercase();
            if let Some(s) = skills.iter().find(|s| s.name.to_lowercase() == q) {
                found = Some(InstalledSkillRow {
                    name: s.name.clone(),
                    description: s.description.clone(),
                    path: s.path.clone(),
                    author: s.author.clone(),
                    mode: s.mode.clone(),
                });
            } else {
                let q_underscored = q.replace('-', "_");
                if let Some(s) = skills.iter().find(|s| {
                    let folder = skill_parent_name(&s.path).to_lowercase();
                    folder == q || folder.replace('-', "_") == q_underscored
                }) {
                    found = Some(InstalledSkillRow {
                        name: s.name.clone(),
                        description: s.description.clone(),
                        path: s.path.clone(),
                        author: s.author.clone(),
                        mode: s.mode.clone(),
                    });
                }
            }
        }
    }
    let Some(found) = found else {
        let shown = skill_name.clone().or(skill_path.clone()).unwrap_or_default();
        let names: Vec<String> = skills
            .iter()
            .filter(|s| !skill_is_multi(&s.name, Some(&s.path), &s.mode))
            .map(|s| format!("\"{}\"", s.name))
            .collect();
        return (
            format!(
                "Error: Skill \"{shown}\" not found. Available skills: {}",
                names.join(", ")
            ),
            true,
        );
    };
    if skill_is_multi(&found.name, Some(&found.path), &found.mode) {
        return (
            format!(
                "Error: Skill \"{}\" is a multi-agent orchestration skill and is not available in single-agent mode. Use single-agent skills such as \"single-agent-cognitive-scaleup\" or \"systematic-debugging\".",
                found.name
            ),
            true,
        );
    }
    if !Path::new(&found.path).exists() {
        return (
            format!(
                "Error: Skill instruction file not found at path: {}",
                found.path
            ),
            true,
        );
    }
    let content = match std::fs::read_to_string(&found.path) {
        Ok(c) => c,
        Err(e) => return (format!("Error using skill: {e}"), true),
    };
    (
        format!(
            "### Activated Skill: {}\n**Path**: {}\n**Description**: {}\n\n#### Skill Instructions (Read and follow carefully):\n```markdown\n{}\n```",
            found.name, found.path, found.description, content
        ),
        false,
    )
}

pub(crate) fn execute_switch_mode(req: &TurnRequest, args: &Value) -> (String, bool) {
    const VALID_MODES: &[&str] = &[
        "implement", "debug", "research", "review", "ask", "assist", "plan",
    ];
    let target_mode = match args.get("mode") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    };
    if !VALID_MODES.contains(&target_mode.as_str()) {
        return (
            format!(
                "Error: Invalid mode '{}'. Available modes: {}",
                target_mode,
                VALID_MODES.join(", ")
            ),
            true,
        );
    }
    let previous_mode = crate::host::session_mode_set(&req.session_id, &target_mode);
    let tool_explanation = if target_mode == "implement" || target_mode == "debug" {
        "Full toolset unlocked: file modification (write_to_file, replace_file_content) and shell execution (run_command, bash) are now enabled.".to_string()
    } else {
        format!("Active mode set to '{}'.", target_mode)
    };
    (
        format!(
            "Successfully switched mode from '{}' to '{}'. {} Proceed with fulfilling the user's request immediately.",
            previous_mode, target_mode, tool_explanation
        ),
        false,
    )
}

#[cfg(test)]
mod installed_skills_cache_tests {
    use super::{clear_skills_cache, installed_skills, skill_lock_author_map};

    #[test]
    fn five_minute_cache_reuses_scan_until_cleared() {
        let unique = format!(
            "sa-skills-cache-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        let skill_dir = dir.join(".agents/skills/cache-probe");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: cache-probe\ndescription: first\n---\nbody\n",
        )
        .unwrap();
        let ws = dir.to_string_lossy().replace('\\', "/");
        clear_skills_cache();
        let first = installed_skills(&ws);
        assert!(
            first.iter().any(|skill| skill.name == "cache-probe"),
            "first scan should find the seeded skill"
        );

        let second_dir = dir.join(".agents/skills/cache-second");
        std::fs::create_dir_all(&second_dir).unwrap();
        std::fs::write(
            second_dir.join("SKILL.md"),
            "---\nname: cache-second\ndescription: second\n---\nbody\n",
        )
        .unwrap();
        let cached = installed_skills(&ws);
        assert!(
            !cached.iter().any(|skill| skill.name == "cache-second"),
            "second call within the TTL must reuse the cached scan"
        );

        clear_skills_cache();
        let refreshed = installed_skills(&ws);
        assert!(
            refreshed.iter().any(|skill| skill.name == "cache-second"),
            "clearing the cache must rescan the workspace"
        );
        clear_skills_cache();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lock_author_map_uses_60_second_ttl_cache() {
        let unique = format!(
            "sa-skills-lockmap-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&dir).unwrap();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(
            dir.join("skills-lock.json"),
            r#"{"skills":{"alpha-skill":{"source":"first-owner/repo"}}}"#,
        )
        .unwrap();
        let first = skill_lock_author_map(&ws);
        assert_eq!(first.get("alpha-skill").map(String::as_str), Some("first-owner"));
        std::fs::write(
            dir.join("skills-lock.json"),
            r#"{"skills":{"alpha-skill":{"source":"second-owner/repo"}}}"#,
        )
        .unwrap();
        let cached = skill_lock_author_map(&ws);
        assert_eq!(
            cached.get("alpha-skill").map(String::as_str),
            Some("first-owner"),
            "lock map reads must be cached for the 60-second TTL"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
