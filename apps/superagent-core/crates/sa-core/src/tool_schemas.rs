// Tool catalog: static schemas, permission descriptions, catalog text
// for list/describe tools, and subagent role tables.
use serde_json::Value;

/// Static tool catalog. Building it allocates every description string, and
/// the provider loop asks for it once per round, so it is built once and
/// cloned from the cache afterwards.
pub(crate) fn tool_schemas() -> Value {
    static CACHE: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    CACHE.get_or_init(build_tool_schemas).clone()
}

fn build_tool_schemas() -> Value {
    let mut schemas = serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "run_command",
                "description": "Run a shell command in the session workspace and return its output.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string"},
                        "cwd": {"type": "string"},
                        "timeout": {"type": "number", "description": "Timeout in milliseconds (default 120000; max 3600000)"}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read one or more text files (paths relative to the workspace or absolute).",
                "parameters": {
                    "type": "object",
                    "properties": {"filePaths": {"type": "array", "items": {"type": "string"}}},
                    "required": ["filePaths"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "Write text content to one or more files, creating parent directories.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "files": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "path": {"type": "string"},
                                    "content": {"type": "string"}
                                },
                                "required": ["path", "content"]
                            }
                        }
                    },
                    "required": ["files"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "ask_question",
                "description": "Ask the user a question and wait for their answer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "question": {"type": "string"},
                        "options": {"type": "array", "items": {"type": "string"}},
                        "isMultiSelect": {"type": "boolean"},
                        "type": {"type": "string", "enum": ["select", "text", "password"]}
                    },
                    "required": ["question"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "ripgrep_search",
                "description": "Search file contents in the workspace with ripgrep regex semantics (smart-case, respects .gitignore/hidden files, skips node_modules/dist/.git). Results are paged: use offset/limit to continue beyond the first 200 matches.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": {"type": "string", "description": "Regex pattern; smart-case (lowercase-only patterns are case-insensitive)"},
                        "path": {"type": "string", "description": "Optional subpath to search within"},
                        "offset": {"type": "number", "description": "Zero-based offset into the match list (default 0)"},
                        "limit": {"type": "number", "description": "Maximum matches in this page (default 200, max 200)"}
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_directory",
                "description": "List entries of a workspace directory.",
                "parameters": {
                    "type": "object",
                    "properties": {"path": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "git_action",
                "description": "Execute a structured Git action (status, log, diff, commit, add, restore, clean).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["status", "diff", "commit", "log", "add", "restore", "clean"]},
                        "message": {"type": "string"},
                        "limit": {"type": "number"},
                        "files": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "replace_file_content",
                "description": "Batch-edit contiguous file blocks. Use the 'edits' array even when modifying one file (singular {filePath,targetContent,replacementContent} shapes are auto-wrapped). startLine/endLine are optional: omit them to search the whole file.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "edits": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 100,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "filePath": {"type": "string"},
                                    "targetContent": {"type": "string"},
                                    "replacementContent": {"type": "string"},
                                    "startLine": {"type": "number"},
                                    "endLine": {"type": "number"},
                                    "allowMultiple": {"type": "boolean"}
                                },
                                "required": ["filePath", "targetContent", "replacementContent"]
                            }
                        }
                    },
                    "required": ["edits"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "multi_replace_file_content",
                "description": "Perform multiple non-contiguous edits in a file. PREFER 'files' array to batch multi-chunk edits across files in ONE call (singular {filePath,chunks} shapes are auto-wrapped). Chunk startLine/endLine are optional: omit them to search the whole file.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "files": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 50,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "filePath": {"type": "string"},
                                    "chunks": {
                                        "type": "array",
                                        "items": {
                                            "type": "object",
                                            "properties": {
                                                "targetContent": {"type": "string"},
                                                "replacementContent": {"type": "string"},
                                                "startLine": {"type": "number"},
                                                "endLine": {"type": "number"},
                                                "allowMultiple": {"type": "boolean"}
                                            },
                                            "required": ["targetContent", "replacementContent"]
                                        }
                                    }
                                },
                                "required": ["filePath", "chunks"]
                            }
                        }
                    },
                    "required": ["files"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "apply_patch",
                "description": "Apply patches to files concurrently. REQUIRED: use patches array even when patching only one file; single-file invocation is disabled in both single and multi modes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "patches": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 50,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "filePath": {"type": "string"},
                                    "patchContent": {"type": "string"}
                                },
                                "required": ["filePath", "patchContent"]
                            }
                        }
                    },
                    "required": ["patches"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_tools",
                "description": "List available tools (optionally filtered by a short keyword in query, or a short natural-language task in intent for capability ranking). Omit both to list all tools.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "intent": {"type": "string"},
                        "limit": {"type": "number", "minimum": 1, "maximum": 20}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "describe_tool",
                "description": "Describe one or more tools by name: returns their full parameter schemas. Call this in ONE turn to unlock schemas for tools that are not pre-exposed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "names": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["names"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "glob",
                "description": "Find files by glob pattern (** crosses directories, * within a segment, ? single char).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": {"type": "string"},
                        "path": {"type": "string"}
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "define_subagent",
                "description": "Define a new subagent type with a specialized role and system prompt.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "description": {"type": "string"},
                        "systemPrompt": {"type": "string"},
                        "toolset": {"type": "string", "enum": ["coder", "researcher", "reviewer", "software-tester", "security-engineer", "chrome-agent", "docs-writer", "data-analyst", "general", "full"]},
                        "baseType": {"type": "string"},
                        "enableWriteTools": {"type": "boolean"}
                    },
                    "required": ["name", "description", "systemPrompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "invoke_subagent",
                "description": "Invoke an instance of a defined subagent to run a background task.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "typeName": {"type": "string"},
                        "role": {"type": "string"},
                        "prompt": {"type": "string"},
                        "wait": {"type": "boolean"},
                        "mode": {"type": "string", "enum": ["inline", "background"]},
                        "timeoutMs": {"type": "integer"},
                        "inheritContext": {"type": "boolean"},
                        "acceptance": {"type": "array", "items": {"type": "string"}},
                        "context": {"type": "string"},
                        "fileScope": {"type": "array", "items": {"type": "string"}},
                        "teamId": {"type": "string", "description": "Optional team board id; when bound, the worker joins the team and claims a task."},
                        "taskId": {"type": "string", "description": "Optional specific board task to claim (defaults to the oldest ready pending task)."},
                        "reportTo": {"type": "string", "enum": ["lead", "team"], "description": "Where the final report lands; defaults to team when team-bound, otherwise lead."}
                    },
                    "required": ["typeName", "prompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_subagents",
                "description": "Manage subagent instances: action 'list' or 'report'.",
                "parameters": {
                    "type": "object",
                    "properties": {"action": {"type": "string", "enum": ["list", "report"]}},
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "send_message",
                "description": "Send a message to a running subagent instance.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "subagentId": {"type": "string"},
                        "message": {"type": "string"}
                    },
                    "required": ["message"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "inspect_session",
                "description": "Inspect, read, and track another terminal session's progress given a session identifier. Retrieves its working directory, metadata, and recent activity.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "session": {"type": "string"},
                        "include_messages": {"type": "boolean"},
                        "message_limit": {"type": "number"}
                    },
                    "required": ["session"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_history",
                "description": "Search conversation history for a query string. By default searches current workspace sessions; set cross_session=true to search ALL sessions across all projects.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "cross_session": {"type": "boolean"},
                        "debug": {"type": "boolean"}
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "load_pinned_session",
                "description": "Load and study the full conversation history from a past session that has pinned messages. Use this to learn from previous sessions' context, decisions, and implementations. Use search_history(cross_session=true) first to find relevant sessions, or check the pinned knowledge in your system prompt.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "session_path": {"type": "string", "description": "Absolute path to the session JSON file to load. You can find these paths from pinned knowledge entries or search_history results."},
                        "max_chars": {"type": "number", "description": "Maximum characters to return from the session transcript. Default: 30000."}
                    },
                    "required": ["session_path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_pinned_knowledge",
                "description": "Search the global pinned knowledge base — important messages pinned across ALL sessions and projects. Returns pinned content with metadata (agent tags, session paths). Use load_pinned_session with the returned session_path to read full conversation history.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Search query to find relevant pinned knowledge entries."},
                        "working_directory": {"type": "string", "description": "Optional: filter results to only entries from this working directory/project."},
                        "tag": {"type": "string", "description": "Optional: filter results to only entries with this specific tag."},
                        "limit": {"type": "number", "description": "Maximum number of results to return. Default: 20."}
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "get_skills",
                "description": "List installed skills relevant to a specific task or query. Always provide a descriptive query so the AI can return the most relevant skills. If no query is given, returns all skills available in the current mode.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Descriptive query of the task you need skills for. Be specific: include the task type (e.g. 'debug', 'test', 'deploy', 'refactor'), the technology (e.g. 'React', 'TypeScript', 'PostgreSQL'), and the goal (e.g. 'fix failing test', 'deploy to Vercel', 'optimize database queries'). More context = better results."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "use_skill",
                "description": "Activate and load the instructions for a specific skill. Provide either the exact skill name (e.g. 'systematic-debugging') or the absolute path to the skill's SKILL.md file. This returns the complete contents of the skill's instructions so you can follow them.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "skillName": {"type": "string", "description": "The name of the skill to use (e.g., 'systematic-debugging', 'test-driven-development-tdd', 'getting-started-with-skills')."},
                        "path": {"type": "string", "description": "The absolute path to the skill's SKILL.md file, if known."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "switch_mode",
                "description": "Switch the agent's active operational mode. When in 'ask' mode (or other restricted modes) and the task requires modifying files, running commands, or fixing bugs (due to classifier misclassification or user request), call this tool immediately to switch to 'implement', 'debug', 'research', 'review', 'ask', 'assist', or 'plan'. Switching to 'implement' or 'debug' immediately unlocks all file modification tools (write_to_file, replace_file_content) and terminal execution tools (run_command, bash).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "mode": {"type": "string", "enum": ["implement", "debug", "research", "review", "ask", "assist", "plan"], "description": "Target mode to switch to. 'implement' unlocks all file write and shell tools for writing code and completing tasks; 'debug' unlocks all tools for fixing errors; 'research' for read-only exploration; 'review' for code quality review; 'ask' for Q&A; 'assist' for writing/creative/productivity assistance; 'plan' for plan-first work before any modification."},
                        "reason": {"type": "string", "description": "Reason for switching mode (e.g. 'Classifier mistakenly chose ask mode; user requested file modifications')."}
                    },
                    "required": ["mode"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "schedule",
                "description": "Schedule a one-shot timer or recurring notification in the background. Optionally wait for it synchronously.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string", "description": "The message prompt to display when triggered"},
                        "durationSeconds": {"type": "number", "description": "Wait duration in seconds before triggering (for one-shot)"},
                        "cronExpression": {"type": "string", "description": "Simple interval (e.g. '1s' for 1 second, '5m' for 5 minutes, '1h' for 1 hour) for recurring checks"},
                        "wait": {"type": "boolean", "description": "Whether the tool should block and wait synchronously for the duration before returning control to the agent"}
                    },
                    "required": ["prompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "git_worktree",
                "description": "Manage Git worktrees (list, add, remove, prune) to inspect or clean up isolated workspaces.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["list", "add", "remove", "prune"], "description": "The action to perform: 'list' (list worktrees), 'add' (create a worktree), 'remove' (remove a worktree), 'prune' (prune stale worktree metadata)"},
                        "path": {"type": "string", "description": "Path for the worktree directory (required for add and remove)"},
                        "branch": {"type": "string", "description": "Branch name or commit hash to check out (optional/required for add)"},
                        "force": {"type": "boolean", "description": "Force remove the worktree (optional for remove)"}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_running_chrome",
                "description": "List currently running Google Chrome browser processes: PID, profile directory + display name, start time, EVERY visible window per browser (full top-level enumeration via EnumWindows, not just the main window), and best-effort tab titles per window (UI Automation; titles only, no URLs; reported as unavailable when inaccessible). One browser process per open profile. All scans run under strict timeouts and never hang.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "close_chrome_profile",
                "description": "Terminate the Chrome browser process whose command line carries exactly --profile-directory=\"<profileName>\" (e.g. \"Profile 1\"; \"Profile 1\" will NOT match \"Profile 10\"). WARNING: Chrome hosts every profile of one instance in a SINGLE shared browser process -- terminating it closes EVERY visible window of EVERY profile using that process, not just the named profile. To close one window gracefully, use close_chrome_window instead.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "profileName": {"type": "string", "description": "Directory name of the Chrome profile to close (e.g. \"Profile 1\"). Must match exactly."}
                    },
                    "required": ["profileName"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "close_chrome_window",
                "description": "Gracefully close ONE Chrome window via WM_CLOSE (the window closes normally; the browser process and all other windows stay alive). Identify the window by HWND (from list_running_chrome) or by a title substring. Safer than close_chrome_profile, which terminates the whole shared browser process. Windows only.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "hwnd": {"type": "number", "description": "Window handle (HWND) from list_running_chrome output. Exact match; must belong to a scanned Chrome window."},
                        "titleSubstring": {"type": "string", "description": "Case-insensitive substring of the window title. Must match exactly ONE window; zero or ambiguous matches are rejected without action."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_chrome_profiles",
                "description": "Detect and list all local Google Chrome profiles installed on the system (Windows, macOS, Linux) with directory paths and user accounts.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "customUserDataPath": {"type": "string", "description": "Optional custom Chrome User Data directory path to inspect."},
                        "strictLocalState": {"type": "boolean", "description": "When true, only Local State profiles are returned (no directory fallback)."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "launch_chrome_profile",
                "description": "Launch Google Chrome with a specific user profile (e.g. 'Default', 'Profile 1'), optional target URL, and optional remote debugging port for CDP automation (e.g. 9222). Note: When remoteDebuggingPort is provided, an isolated user-data-dir is used automatically so Chrome opens with CDP enabled without conflicting with or killing any already-running Chrome windows.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "profileName": {"type": "string", "description": "Directory name of the Chrome profile to launch (e.g. 'Default', 'Profile 1'). Defaults to 'Default'."},
                        "url": {"type": "string", "description": "Optional URL to open on Chrome launch."},
                        "managedCdp": {"type": "boolean", "description": "Explicitly launch an isolated Managed Chrome CDP instance. Defaults to debugging port 9222 when no remoteDebuggingPort is supplied."},
                        "remoteDebuggingPort": {"type": "integer", "description": "Optional remote debugging port to enable CDP automation (e.g. 9222). When provided, launches Chrome with --remote-debugging-port=<port> and an isolated debug profile."},
                        "userDataDir": {"type": "string", "description": "Optional custom Chrome user-data-dir path. Defaults to ~/.superagent-r/chrome-debug-profile when remoteDebuggingPort is provided to avoid singleton conflict."},
                        "isolated": {"type": "boolean", "description": "Whether to launch in an isolated user-data-dir (default true when remoteDebuggingPort is specified)."},
                        "autoSelectDesktopCaptureSource": {"type": "string", "description": "Optional title or 'Entire screen' to automatically select and confirm screen sharing without prompting."},
                        "useFakeMediaUi": {"type": "boolean", "description": "Whether to bypass screen sharing and webcam/mic prompts with fake media UI (default true when remoteDebuggingPort is specified)."},
                        "enableLocalHumanTakeover": {"type": "boolean", "description": "Linux virtual-display only: explicitly start locally password-protected VNC + noVNC for manual human takeover (disabled by default; remote access remains disabled)."},
                        "mode": {"type": "string", "enum": ["auto", "headless", "headed", "virtual-display"], "description": "Browser execution mode: 'auto' (default; selects headless on displayless Linux, headed on desktop), 'headless' (Chromium --headless=new with CDP), 'headed' (visible browser window; requires DISPLAY/Wayland on Linux), or 'virtual-display' (reserved for Milestone M2)."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "playwright_screenshot",
                "description": "Capture a web page screenshot using Playwright CLI (bun x playwright screenshot). Supports custom viewports, full page scroll, browser engine, wait timeout, color scheme, and element selectors.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": {"type": "string", "description": "The web page URL to capture (e.g., 'https://example.com' or 'http://localhost:3000')."},
                        "outputPath": {"type": "string", "description": "Optional output file path or filename for the screenshot PNG/JPEG. Defaults to 'screenshots/playwright_screenshot_<timestamp>.png' in current workspace."},
                        "fullPage": {"type": "boolean", "description": "Whether to capture full scrollable page. Defaults to false."},
                        "viewportWidth": {"type": "number", "description": "Viewport width in pixels (e.g. 1280 or 1920). Defaults to 1280."},
                        "viewportHeight": {"type": "number", "description": "Viewport height in pixels (e.g. 720 or 1080). Defaults to 720."},
                        "waitMs": {"type": "number", "description": "Wait time in milliseconds before taking screenshot (e.g. 2000). Defaults to 0."},
                        "waitForSelector": {"type": "string", "description": "Wait for a specific CSS selector to appear before taking screenshot."},
                        "browser": {"type": "string", "enum": ["chromium", "firefox", "webkit"], "description": "Browser engine to use. Defaults to 'chromium'."},
                        "colorScheme": {"type": "string", "enum": ["light", "dark"], "description": "Emulate color scheme. Defaults to 'light'."},
                        "ignoreHttpsErrors": {"type": "boolean", "description": "Ignore HTTPS/SSL certificate errors. Defaults to false."}
                    },
                    "required": ["url"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_superagent_tray",
                "description": "Inspect or start the SuperAgent Tray companion app (Windows only). 'status' reports the resolved executable, installed release count, live tray owner and whether autostart is gated. 'start' launches the tray now as an explicit request, which ignores the saved autostart preference. The tray is a GUI companion: it owns no agent, Core, or MCP runtime, and a successful call only proves the launch was requested, not that the OS kept the process alive.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["status", "start"], "description": "status: read-only report. start: request an immediate tray launch."}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_mcp",
                "description": "Manage MCP (Model Context Protocol) servers. Use this to list, add, remove, or reload MCP servers so they can expose new tools to you.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["list", "add", "remove", "reload", "refresh", "reconnect", "stats"], "description": "The action to perform: 'list' configured servers and status; 'add' a new server; 'remove' a server; 'reload' all connections, or 'refresh' tools in-place, or 'reconnect' one server."},
                        "name": {"type": "string", "description": "The unique name of the MCP server. Required for 'add' and 'remove'."},
                        "transport": {"type": "string", "enum": ["stdio", "http", "streamable-http"], "description": "Transport to use when adding a server. Defaults to stdio."},
                        "url": {"type": "string", "description": "Remote Streamable HTTP MCP endpoint URL. Required when transport is http."},
                        "headersFromEnv": {"type": "object", "description": "HTTP header name -> environment variable name. Do not place raw tokens in model-config.json."},
                        "oauth": {"type": "boolean", "description": "Enable OAuth 2.1 browser login for remote HTTP MCP servers."},
                        "command": {"type": "string", "description": "The command to run the MCP server (e.g., 'bunx' or an external server's required executable). Required for 'add'."},
                        "args": {"type": "array", "items": {"type": "string"}, "description": "Arguments to pass to the MCP server command. Optional for 'add'."},
                        "autoReconnect": {"type": "boolean", "description": "Reconnect after unexpected disconnect (default on; OAuth requires explicit opt-in)."},
                        "env": {"type": "object", "description": "Environment variables to pass to the MCP server. Optional for 'add'."}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_journal",
                "description": "Search academic journals using Semantic Scholar, ArXiv, OpenAlex, Crossref, and CORE APIs, with fallback to Google/DuckDuckGo.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Academic search query"},
                        "provider": {"type": "string", "enum": ["openalex", "arxiv", "semanticscholar", "crossref", "core", "auto"], "default": "auto", "description": "Preferred academic engine: openalex, arxiv, semanticscholar, crossref, core, or auto"},
                        "limit": {"type": "number", "default": 5, "description": "Maximum number of search results to return (default is 5)"}
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Search the web using DuckDuckGo HTML search.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "The search query"}
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "fetch_url",
                "description": "Fetch content from a URL and return a clean text representation.",
                "parameters": {
                    "type": "object",
                    "properties": {"url": {"type": "string"}},
                    "required": ["url"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "run_background_process",
                "description": "Run a shell command in the background. Returns a process ID.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string"},
                        "cwd": {"type": "string"}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "inspect_background_log",
                "description": "Inspect, slice, tail, head, grep, or search background process output logs. Specify processId or direct logPath.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["grep", "search", "tail", "head", "read", "slice", "list_logs"]},
                        "processId": {"type": "string"},
                        "logPath": {"type": "string"},
                        "query": {"type": "string"},
                        "contextLines": {"type": "number"},
                        "offset": {"type": "number"},
                        "limit": {"type": "number"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_tool_archive",
                "description": "Read the full original output of a truncated tool result. Use the archive id shown in the truncated result marker ('/compact tool <id> [offset] to inspect original'). Pages through the archived output with offset/pageSize.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string", "description": "24-char hex archive id from the truncated result marker"},
                        "offset": {"type": "number", "description": "Character offset into the archived output (default 0)"},
                        "pageSize": {"type": "number", "description": "Max characters to return (default 3000)"}
                    },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_background_process",
                "description": "Manage background processes: list them, inspect/grep/tail logs, send input, wait for completion, or kill them.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["list", "status", "logs", "log", "send_input", "kill", "wait", "stream", "grep", "search", "tail", "head", "read", "slice", "list_logs"], "description": "Action to perform: 'status'/'logs' for recent output; 'grep'/'search' to find matching lines; 'tail' for last N lines; 'head' for first N lines; 'read'/'slice' for a line range; 'list_logs' to list log files on disk; 'wait' to block until process exits; 'kill' to terminate."},
                        "processId": {"type": "string", "description": "The background process ID (e.g. returned by run_background_process)"},
                        "logPath": {"type": "string", "description": "Direct path to a .log file on disk (optional alternative to processId)"},
                        "query": {"type": "string", "description": "Search string or regex pattern (for 'grep' or 'search')"},
                        "contextLines": {"type": "number", "description": "Number of context lines before/after matches in grep (default 2)"},
                        "offset": {"type": "number", "description": "Starting line number, 1-indexed (for 'read'/'slice')"},
                        "limit": {"type": "number", "description": "Max lines or matches to return (default 100 for slice/read, 50 for grep/tail)"},
                        "lines": {"type": "number", "description": "Number of lines for tail/head (default 50)"},
                        "caseSensitive": {"type": "boolean", "description": "Case-sensitive search for grep (default false)"},
                        "isRegex": {"type": "boolean", "description": "Treat query as regular expression (default false)"},
                        "input": {"type": "string", "description": "The input string to send (required for send_input)"},
                        "timeout": {"type": "number", "description": "Timeout in milliseconds to wait for the process (default 600000 / 10 minutes)"}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "inspect_port",
                "description": "Inspect a TCP port to discover which process is listening on it, including PID, process name, full command line, and whether it is a Superagent background task.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "port": {"type": "integer", "description": "The TCP port number to inspect (1-65535), e.g. 7001, 7101, 3000."}
                    },
                    "required": ["port"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "free_port",
                "description": "Safely terminate the specific process occupying a TCP port and its process tree, preventing port conflicts (EADDRINUSE) without mass-killing other development servers.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "port": {"type": "integer", "description": "The TCP port number to release, e.g. 7001, 7101, 3000."},
                        "force": {"type": "boolean", "description": "Whether to force-kill if graceful termination does not release the port within 2s (default: true)."}
                    },
                    "required": ["port"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "find_process",
                "description": "Search active system processes or Superagent tasks by port number, process name (e.g. 'bun', 'vite'), or command line substring.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Port number (e.g. '7001'), process name (e.g. 'bun'), or command line substring to search for."},
                        "limit": {"type": "integer", "description": "Maximum number of process matches to return (default: 10)."}
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "kill_process",
                "description": "Safely terminate a specific process by its PID and its child process tree, verifying against critical operating system processes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pid": {"type": "integer"},
                        "force": {"type": "boolean"}
                    },
                    "required": ["pid"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_mcp_tools",
                "description": "List tools exposed by a configured MCP server (connects on first use).",
                "parameters": {
                    "type": "object",
                    "properties": {"server": {"type": "string"}},
                    "required": ["server"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "call_mcp_tool",
                "description": "Call a tool on a configured MCP server and return its text output.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "server": {"type": "string"},
                        "tool": {"type": "string"},
                        "arguments": {"type": "object"}
                    },
                    "required": ["server", "tool"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "present_plan",
                "description": "Present an implementation plan and wait for explicit approval before editing files. Use this whenever the active mode is plan (design/architecture/refactor requests) or before a multi-file change the user has not yet authorised. The call blocks until the user approves or rejects.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "plan": {"type": "string"},
                        "title": {"type": "string"}
                    },
                    "required": ["plan"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "save_shared_memory",
                "description": "Save a key finding, API change, or crucial codebase fact to shared memory so other parallel Superagents/Subagents can see it. Specify scope as 'project' (default, workspace-specific) or 'global' (universal preference) to optimize token usage.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": {"type": "string"},
                        "value": {"type": "string"},
                        "scope": {"type": "string", "enum": ["project", "global", "team"]}
                    },
                    "required": ["key", "value"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_shared_memory",
                "description": "Read shared memory entries. Returns entries matching the current project scope or global scope.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "scope": {"type": "string", "enum": ["all", "project", "global", "team"]}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "unlock_file",
                "description": "Manually unlock a locked file across terminal sessions. By default, the unlock only succeeds when the calling session owns the lock. To force-override a lock held by a different session, set `force: true` and provide a non-empty `reason`. Force-override is audit-logged and visible to the lock owner.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filePath": {"type": "string"},
                        "force": {"type": "boolean"},
                        "reason": {"type": "string"}
                    },
                    "required": ["filePath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "get_lock_stats",
                "description": "Get lock health dashboard statistics, active locks, and terminal breakdown.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "resolve_lock_conflict",
                "description": "Interactive 3-way merge conflict resolver for blocked file edits across multi-terminal sessions.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filePath": {"type": "string"},
                        "resolutionStrategy": {"type": "string", "enum": ["force_override", "take_ours", "take_theirs", "merge_adjacent"]},
                        "reason": {"type": "string"}
                    },
                    "required": ["filePath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "generate_lock_report",
                "description": "Generate a markdown lock health and audit analytics report.",
                "parameters": {
                    "type": "object",
                    "properties": {"targetFile": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_create",
                "description": "Create a team with one shared goal and an empty shared task board. Lead only. Returns the team id.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "objective": {"type": "string"},
                        "acceptance": {"type": "array", "items": {"type": "string"}},
                        "nonGoals": {"type": "array", "items": {"type": "string"}},
                        "constraints": {"type": "array", "items": {"type": "string"}},
                        "teamId": {"type": "string"}
                    },
                    "required": ["objective"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_goal",
                "description": "Read the shared goal (all members) or amend it (lead only, with expectedRevision to avoid overwriting).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["get", "amend"]},
                        "teamId": {"type": "string"},
                        "expectedRevision": {"type": "integer"},
                        "objective": {"type": "string"},
                        "acceptance": {"type": "array", "items": {"type": "string"}},
                        "nonGoals": {"type": "array", "items": {"type": "string"}},
                        "constraints": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_task",
                "description": "Shared task board. Lead: add, add_bulk, remove, list, update, release. Worker: list, claim, update (own task), release (own task).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["add", "add_bulk", "list", "claim", "update", "release", "remove"]},
                        "teamId": {"type": "string"},
                        "taskId": {"type": "string"},
                        "taskIds": {"type": "array", "items": {"type": "string"}},
                        "title": {"type": "string"},
                        "description": {"type": "string"},
                        "tasks": {"type": "array", "items": {"type": "object"}},
                        "status": {"type": "string", "enum": ["pending", "claimed", "in_progress", "blocked", "review", "done", "cancelled"]},
                        "dependsOn": {"type": "array", "items": {"type": "string"}},
                        "fileScope": {"type": "array", "items": {"type": "string"}},
                        "acceptance": {"type": "array", "items": {"type": "string"}},
                        "evidence": {"type": "array", "items": {"type": "string"}},
                        "addEvidence": {"type": "array", "items": {"type": "string"}},
                        "blockers": {"type": "array", "items": {"type": "string"}},
                        "addBlockers": {"type": "array", "items": {"type": "string"}},
                        "expectedRevision": {"type": "integer"}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_status",
                "description": "Read the shared board: goal, members, tasks, progress, and stale claims.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "teamId": {"type": "string"},
                        "detail": {"type": "string", "enum": ["summary", "board", "full", "timeline"]},
                        "allTeams": {"type": "boolean"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_message",
                "description": "Post a non-blocking note/blocker/handoff/question to the team log. Never waits for a reply.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "teamId": {"type": "string"},
                        "to": {"type": "string"},
                        "kind": {"type": "string", "enum": ["note", "blocker", "handoff", "question"]},
                        "message": {"type": "string"}
                    },
                    "required": ["message"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_inbox",
                "description": "Read team events newer than your cursor and advance it. Non-blocking.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "teamId": {"type": "string"},
                        "since": {"type": "integer"},
                        "max": {"type": "integer"},
                        "all": {"type": "boolean"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_leave",
                "description": "Leave the team and release every task you hold back to pending. Ephemeral workers must call this before finishing.",
                "parameters": {
                    "type": "object",
                    "properties": {"teamId": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_close",
                "description": "Close the team (lead only) after checking the shared goal's acceptance list. Board becomes read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "teamId": {"type": "string"},
                        "outcome": {"type": "string", "enum": ["completed", "aborted"]}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_pause",
                "description": "Pause the team board (lead only). Claims and leases are preserved; spawning, claiming and board mutations are rejected until team_resume.",
                "parameters": {
                    "type": "object",
                    "properties": {"teamId": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_resume",
                "description": "Resume a paused team board (lead only), returning it to open so spawning and claiming work again.",
                "parameters": {
                    "type": "object",
                    "properties": {"teamId": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_start",
                "description": "Start/resume a paused team board (lead only). Alias of team_resume: returns the board to open.",
                "parameters": {
                    "type": "object",
                    "properties": {"teamId": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "browser_runtime_status",
                "description": "Inspect active Chromium/Chrome browser runtime health, listening CDP port, process ownership PID, and target count.",
                "parameters": {
                    "type": "object",
                    "properties": {"port": {"type": "integer"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_chrome_cdp",
                "description": "Control the user's real Chrome via CDP (--remote-debugging-port, default 9222 or $SUPERAGENT_CDP_PORT); no extension required. Slice subset: list_targets, new_tab, close_tab, activate, navigate, evaluate, snapshot, read_page, read_workspace, click, type, wait_for, extract_links, select_option, check_form, pdf, emulate_device, drag_and_drop, move_cursor, hover_cursor, click_cursor, show_cursor, hide_cursor, get_cursor, scroll_cursor, read_accessibility_tree, capture_dom_snapshot, inspect_frames, verify_action, highlight_target, clear_highlight, page_audit, accessibility_audit, seo_audit, responsive_audit, performance_metrics, inspect_media_devices, mock_display_media, handle_screen_share, list_file_inputs, upload_file, verify_upload, handle_file_chooser, get_dialogs, handle_dialog, start_debug_capture, read_debug_capture, stop_debug_capture, clear_debug_capture, inspect_qualified_frames, frame_read, frame_highlight, frame_click, frame_snapshot, frame_type, frame_scroll, claim_target, release_target, recover_session, recover_target, list_sessions, coordinator_status, transport_status, heartbeat_session, pause_target, resume_target, share_target, stop_sharing, invite_agent, join_target, leave_target, revoke_agent, handover_target, session_participants, shared_snapshot, record_start, record_stop, record_status, record_export, replay_preview, replay_cursor, replay_prepare_click, replay_execute_click, workflow_start, workflow_status, workflow_skip, read_terminal, read_terminal_delta, write_terminal, send_terminal_key, list_terminal_sessions, clear_terminal_sessions, monitor_terminal_agents, watch_terminal, execute_terminal, recover_terminal, record_session_start, record_session_stop, record_session_status, screenshot, get_cookies. Arguments can be passed at top level or inside payload.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "enum": ["list_targets", "new_tab", "close_tab", "activate", "navigate", "evaluate", "snapshot", "read_page", "click", "type", "wait_for", "extract_links", "select_option", "check_form", "pdf", "emulate_device", "drag_and_drop", "move_cursor", "hover_cursor", "click_cursor", "show_cursor", "hide_cursor", "get_cursor", "scroll_cursor", "read_accessibility_tree", "capture_dom_snapshot", "inspect_frames", "verify_action", "highlight_target", "clear_highlight", "page_audit", "accessibility_audit", "seo_audit", "responsive_audit", "performance_metrics", "inspect_media_devices", "mock_display_media", "handle_screen_share", "list_file_inputs", "upload_file", "verify_upload", "handle_file_chooser", "get_dialogs", "handle_dialog", "screenshot", "get_cookies"]},
                        "payload": {"type": ["object", "string"]},
                        "url": {"type": "string"},
                        "debug_port": {"type": "number"},
                        "targetId": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "fullPage": {"type": "boolean"},
                        "preset": {"type": "string", "description": "Optional device preset for emulate_device ('mobile', 'tablet', 'desktop', 'android', 'laptop', 'reset')."},
                        "device": {"type": "string", "description": "Alias for preset in emulate_device."},
                        "orientation": {"type": "string", "enum": ["portrait", "landscape"], "description": "Optional screen orientation for emulate_device."},
                        "width": {"type": "number"},
                        "height": {"type": "number"},
                        "scale": {"type": "number"},
                        "touch": {"type": "boolean"},
                        "userAgent": {"type": "string"},
                        "source": {"description": "Optional source selector, {x,y}, or index for drag_and_drop."},
                        "target": {"description": "Optional target selector, {x,y}, or index for drag_and_drop."},
                        "mode": {"type": "string", "enum": ["mouse", "html5", "both"]},
                        "includeBase64": {"type": "boolean"}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_document",
                "description": "Read and extract text from PDF, Excel (.xlsx, .xls), Word (.docx), and common text/document formats including Markdown, TXT, CSV, JSON, YAML, XML, HTML, logs, and source-code text files. Uses officecli when available for office/PDF formats, with local parser and OCR fallbacks.",
                "parameters": {
                    "type": "object",
                    "properties": {"filePath": {"type": "string"}},
                    "required": ["filePath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "office_cli",
                "description": "Execute officecli commands to create, modify, inspect, or convert Word (.docx), Excel (.xlsx), and PowerPoint (.pptx) documents.",
                "parameters": {
                    "type": "object",
                    "properties": {"command": {"type": "string"}},
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_inspect",
                "description": "Read PDF page dimensions/rotation, metadata, AcroForm field names/types/readonly/required flags and bounded allowed choices, plus conservative signature state. Read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {"inputPath": {"type": "string"}},
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_extract",
                "description": "Extract selectable PDF text from selected 1-based pages. For scanned PDFs use read_document's conditional OCR fallback.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "pages": {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 1},
                        "maxChars": {"type": "integer", "minimum": 1, "maximum": 200000}
                    },
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_sign",
                "description": "Sign a new PDF with an authorized local PKCS#12 certificate; uses host-only SUPERAGENT_PDF_P12_PASSWORD, explicit confirmSign, source SHA-256, and independent OpenSSL CMS verification. Does not establish certificate trust/revocation/qualified PAdES.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string", "description": "PDF path inside the active authorized project root."},
                        "outputPath": {"type": "string"},
                        "certificatePath": {"type": "string", "description": "PKCS#12 .p12/.pfx inside authorized project; never pass private keys through tool text."},
                        "expectedInputSha256": {"type": "string"},
                        "expectedCertificateSha256": {"type": "string"},
                        "confirmSign": {"type": "boolean"},
                        "signerName": {"type": "string"},
                        "location": {"type": "string"},
                        "reason": {"type": "string"},
                        "passwordEnv": {"type": "string", "enum": ["SUPERAGENT_PDF_P12_PASSWORD"]}
                    },
                    "required": ["inputPath", "outputPath", "certificatePath", "expectedInputSha256", "confirmSign"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_verify_signature",
                "description": "Verify PDF signatures locally. Default path validates one detached CMS/ByteRange with OpenSSL; optional verifyTrustedChain and verifyOfflineCrl use ONLY operator trust files. Optional verifyIndependentPades runs pinned pyHanko 0.38.1 offline over embedded signatures, explicit operator CA roots, embedded DSS revocation evidence, optional operator SUPERAGENT_PDF_OCSP_RESPONSE (DER), and RFC3161 timestamp tokens. It never fetches AIA/OCSP/CRL/TSA URLs. Full structural PAdES B-B/B-T/B-LT/B-LTA conformance is NOT certified.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string", "description": "PDF path inside the active authorized project root."},
                        "verifyTrustedChain": {"type": "boolean", "description": "Check operator SUPERAGENT_PDF_CA_BUNDLE trust anchors, not tool-provided CA."},
                        "verifyOfflineCrl": {"type": "boolean", "description": "Offline only: requires SUPERAGENT_PDF_CA_BUNDLE and SUPERAGENT_PDF_CA_CRL_BUNDLE, both operator-configured. No network or prompt-supplied trust/CRL."},
                        "verifyIndependentPades": {"type": "boolean", "description": "Run pinned pyHanko offline validator using operator SUPERAGENT_PDF_CA_BUNDLE, optional SUPERAGENT_PDF_TSA_CA_BUNDLE, optional offline SUPERAGENT_PDF_OCSP_RESPONSE DER, plus embedded timestamp/revocation evidence. No network; not structural PAdES certification."}
                    },
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_edit_vector_exact",
                "description": "CONSTRAINED exact original PDF text edit, not a general layout/reflow engine. Default standard14 policy permits one unique ASCII Tj, bounded fragmented TJ, or strictly consecutive multi-Tj sequence. fontPolicy=embedded_subset supports one uniquely mapped Type0/Identity-H Latin ID/EN Tj/TJ run using existing glyphs, including simple sequential ToUnicode bfrange mappings and pages with untouched Image XObjects. Optional fitBounds explicitly approves a bounded page region for wider replacement text; baseline is preserved and horizontal scale will never drop below 65%. Form/unknown XObjects, missing glyphs, unsupported mappings and embedded-font redaction fail closed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "page": {"type": "integer", "minimum": 1, "maximum": 500},
                        "expectedInputSha256": {"type": "string"},
                        "mode": {"type": "string", "enum": ["replace_exact", "redact_exact"]},
                        "fontPolicy": {"type": "string", "enum": ["standard14", "embedded_subset"]},
                        "fitBounds": {"type": "object", "properties": {"x0": {"type": "number"}, "y0": {"type": "number"}, "x1": {"type": "number"}, "y1": {"type": "number"}}, "required": ["x0", "y0", "x1", "y1"], "additionalProperties": false},
                        "targetText": {"type": "string", "maxLength": 200},
                        "replacementText": {"type": "string", "maxLength": 200},
                        "confirmRedact": {"type": "boolean"}
                    },
                    "required": ["inputPath", "outputPath", "expectedInputSha256", "page", "mode", "targetText"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_ocr_searchable",
                "description": "Create a NEW searchable scanned PDF with an invisible selectable text layer generated by offline pretrained RapidOCR (tiny/small/medium) or Tesseract eng+ind. Requires write permission, exact inspected source SHA-256, no existing signatures, strict image-pixel parity and independent extracted-text verification. This is NOT privacy redaction or original text replacement.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "expectedInputSha256": {"type": "string"},
                        "pages": {"type": "array", "items": {"type": "integer"}},
                        "engine": {"type": "string", "enum": ["auto", "tiny", "small", "medium", "tesseract"]},
                        "language": {"type": "string", "enum": ["auto", "id", "en"]}
                    },
                    "required": ["inputPath", "outputPath", "expectedInputSha256"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "get_active_browser_tabs",
                "description": "List all active Chrome browser instances and open tabs connected via the Superagent Chrome Extension. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "chrome_extension_status",
                "description": "Inspect Superagent Chrome Extension connection status and active instances.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_chrome_bookmarks",
                "description": "Read and search bookmarks from a local Chrome profile (`Bookmarks` file).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "profileName": {"type": "string"},
                        "userDataPath": {"type": "string"},
                        "searchQuery": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "stop_browser_runtime",
                "description": "Gracefully terminate an owned Chromium/Chrome browser runtime instance on a given CDP port after verifying process ownership.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "port": {"type": "integer"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "extract_page_content_markdown",
                "description": "Extract text/Markdown content from the user's currently active Chrome tab. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "instanceId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "capture_tab_fullpage_pdf",
                "description": "Capture visual screenshot or HTML content of the active browser tab. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "mode": {"type": "string", "enum": ["screenshot", "html"]},
                        "instanceId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_browser_cookies_storage",
                "description": "Read or clear cookies, localStorage, or sessionStorage on active Chrome tab domain. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["get", "clear"]},
                        "targetType": {"type": "string", "enum": ["cookies", "localStorage", "sessionStorage", "all"]},
                        "instanceId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "set_browser_emulation",
                "description": "Configure browser viewport emulation (device metrics, user-agent, touch mode). Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "device": {"type": "string", "enum": ["desktop", "mobile_iphone", "mobile_android", "tablet_ipad", "custom"]},
                        "width": {"type": "number"},
                        "height": {"type": "number"},
                        "userAgent": {"type": "string"},
                        "instanceId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "set_network_conditions",
                "description": "Configure network throttling conditions or resource blocking (e.g. images, ads). Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "throttling": {"type": "string", "enum": ["online", "fast_3g", "slow_3g", "offline"]},
                        "blockImages": {"type": "boolean"},
                        "blockAds": {"type": "boolean"},
                        "instanceId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "get_browser_console_logs",
                "description": "Retrieve JavaScript console output, errors, and warnings from the active Chrome tab.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "instanceId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "get_browser_network_logs",
                "description": "Retrieve network requests/responses and XHR traffic from the active Chrome tab.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filterPattern": {"type": "string"},
                        "instanceId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "kill_background_process",
                "description": "Terminate a background process by ID.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "processId": {"type": "string"}
                    },
                    "required": ["processId"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "view_background_processes",
                "description": "List running background processes and show their recent output logs.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "processId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "get_remote_service_status",
                "description": "Inspect the real-time operational status of /muse tunnel (Cloudflare quick tunnels & WebSocket bridge), MCP (MCP servers exposed via tunnel/HTTP and connected client MCPs), and Telegram (Muse Telegram watcher, fallback watcher, and Gateway Telegram channel). Returns live endpoints, ports, PIDs, uptimes, and connection status.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "service": {"type": "string", "enum": ["all", "tunnel", "mcp", "telegram"]},
                        "detailed": {"type": "boolean"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "get_muse_direct_chat_readiness",
                "description": "Report whether direct two-way chat with Muse is ready right now. Requires an active Muse watcher, websocket transport, and a live connection so reply_to correlation can work.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "detailed": {"type": "boolean"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "plugin_scaffold",
                "description": "Create a new plugin folder under plugins/.staging/ with a v2 manifest, entrypoint, fixtures and docs. Does not enable it.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "description": {"type": "string"},
                        "kinds": {"type": "array", "items": {"type": "string", "enum": ["tool", "command", "event", "prompt", "skill"]}}
                    },
                    "required": ["id", "description"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "plugin_validate",
                "description": "Validate a staged or installed plugin: manifest schema, contribution conflicts, permission declarations and static entrypoint checks.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"}
                    },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "plugin_test",
                "description": "Dry-run one plugin contribution in a restricted subprocess (sanitized env, 10s timeout, no activation).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "contribution": {"type": "string"},
                        "payload": {"type": "object"}
                    },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "plugin_diff",
                "description": "Show what a plugin declares versus what its entrypoint appears to need: permissions, contributions and prompt slots.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"}
                    },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "plugin_enable",
                "description": "Validate, promote and activate a staged plugin for this project, then hot-reload the runtime so its tools become callable in this session. Refuses plugins with validation errors.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"}
                    },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "plugin_status",
                "description": "Report the plugin runtime: armed tools, event hooks and prompt slots for this workspace, plus quarantine diagnostics.",
                "parameters": {
                    "type": "object",
                    "properties": {}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "request_human_takeover",
                "description": "Pauses an automated browser task and requests secure human-in-the-loop takeover on a specific Chrome CDP target tab (e.g. when encountering CAPTCHAs, OTP verification, Google sign-in, or manual approval). Automatically installs a verified human hold on the CDP target before issuing an invitation, fencing all agent mutations until explicit Return to Agent.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "targetId": {"type": "string"},
                        "reason": {"type": "string"},
                        "port": {"type": "integer"},
                        "targetUrl": {"type": "string"}
                    },
                    "required": ["targetId", "reason"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "takeover_status",
                "description": "Inspects the status, state machine phase, and verification details of human takeover sessions.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "sessionId": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "return_to_agent",
                "description": "Completes the human takeover handoff: revokes remote input, revalidates live browser identity and tab generation, and if verified, releases the human hold and resumes agent automation.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "sessionId": {"type": "string"},
                        "actor": {"type": "string"},
                        "notes": {"type": "string"}
                    },
                    "required": ["sessionId"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_chrome_extensions",
                "description": "Scan installed extensions in a Chrome profile directory.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "profileName": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_chrome_downloads",
                "description": "Read recent downloads from local Chrome profile data directory.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "profileName": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_chrome_history",
                "description": "Read or search browsing history from Chrome profile via browser extension or local data. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "maxResults": {"type": "number"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "run_headless_browser",
                "description": "Execute background headless browser operations (navigation, content extraction, or background form interaction) without taking over physical window focus. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": {"type": "string"},
                        "action": {"type": "string", "enum": ["navigate", "extract_text", "extract_html", "eval_script"]},
                        "script": {"type": "string"}
                    },
                    "required": ["url", "action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "simulate_virtual_cursor",
                "description": "Simulate multi-cursor virtual caret movements, clicks, and text typing without disturbing the OS physical mouse or keyboard. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "targetSelector": {"type": "string"},
                        "action": {"type": "string", "enum": ["click_caret", "type_virtual", "hover_virtual"]},
                        "textValue": {"type": "string"}
                    },
                    "required": ["targetSelector", "action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_isolated_cdp",
                "description": "Route low-level Chrome DevTools Protocol (CDP) commands directly to isolated background tab targets. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "enum": ["Input.insertText", "Input.dispatchKeyEvent", "Page.printToPDF", "Network.clearBrowserCache"]},
                        "payload": {"type": "string"},
                        "targetSelector": {"type": "string"}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_browser_tab",
                "description": "Automate browser actions on the user's active Chrome tab (requires the extension to be open).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string"},
                        "target": {"type": "string"},
                        "value": {"type": "string"},
                        "instanceId": {"type": "string"}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_browser_macro_save",
                "description": "Save a reusable browser control macro preset. A macro is a named sequence of browser actions (navigate, type, click, wait, etc.) that can be executed later in one call. Steps support: {{param}} placeholders, per-step onError policy (stop/skip/retry), maxRetries, and optional label. Version and timestamps are managed automatically.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "description": {"type": "string"},
                        "params": {"type": "object"},
                        "steps": {"type": "array", "items": {"type": "object"}},
                        "delete": {"type": "boolean"}
                    },
                    "required": ["name"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_browser_macro_run",
                "description": "Execute a saved browser macro preset by name. Replaces {{param}} placeholders in each step with 'args' values. Respects per-step onError policy (stop/skip/retry). Use dryRun=true to preview resolved steps without executing. Use name='list' to see all saved macros. On failure, returns a REPAIR HINT to guide updating the macro.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "args": {"type": "object"},
                        "dryRun": {"type": "boolean"},
                        "instanceId": {"type": "string"}
                    },
                    "required": ["name"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "lan_support",
                "description": "Discover, pair, and support Windows laptops or Android phones on the same private physical LAN. Pair and session require target approval and Full YOLO. Windows: bounded non-admin PowerShell. Android: read-only diagnostics (android.memory, android.network_details, android.sensors, etc.) plus owner-approved actions (android.action.open_wifi_settings, android.action.open_bluetooth_settings, android.action.volume_up/down). EVERY Android action needs a separate on-phone approval; Settings opens locally on the phone and disconnects sharing. Android sandbox shell is available through android_shell only, requiring physical approval for every command and disabled remote screen/input. No root, ADB or unattended access. Actions include terminal_start/read/input/stop and terminal_fleet_open/close/start/read/input/stop for 2–8 individually approved devices; Android fleet starts are separately approved one-shot sandbox shell commands.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["discover", "list", "pair", "open", "exec", "terminal_start", "terminal_read", "terminal_input", "terminal_stop", "terminal_fleet_open", "terminal_fleet_close", "terminal_fleet_start", "terminal_fleet_read", "terminal_fleet_input", "terminal_fleet_key", "terminal_fleet_resize", "terminal_fleet_stop", "android_shell", "close", "revoke"]},
                        "segment": {"type": "string"},
                        "host": {"type": "string"},
                        "port": {"type": "integer"},
                        "code": {"type": "string"},
                        "fingerprint": {"type": "string"},
                        "controller": {"type": "string"},
                        "deviceId": {"type": "string"},
                        "command": {"type": "string"},
                        "jobId": {"type": "string"},
                        "cursor": {"type": "integer"},
                        "text": {"type": "string"},
                        "appendNewline": {"type": "boolean"},
                        "targets": {"type": "array", "items": {"type": "object"}}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "request_parent_approval",
                "description": "Subagents only: ask the parent agent for approval when a call is blocked by delegated fileScope or a needed tool is missing from your toolset. Provide a concrete reason, the exact requestedPaths / requestedTools / requestedShellPatterns, and an honest riskTier. The parent may approve fully, partially (subset), or deny. Max 3 requests per subagent; identical repeats are deduped. Never request paths outside the workspace, .env/secret or model-config files, root-recursive wildcards, or shell patterns with metacharacters. After approval, retry your original blocked call yourself. On denied/timeout, report the block in your final report — do not retry blindly or spam requests.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "reason": {"type": "string"},
                        "requestedPaths": {"type": "array", "items": {"type": "string"}},
                        "requestedTools": {"type": "array", "items": {"type": "string"}},
                        "requestedShellPatterns": {"type": "array", "items": {"type": "string"}},
                        "riskTier": {"type": "string", "enum": ["read", "shell", "write"]}
                    },
                    "required": ["reason", "riskTier"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "transfer_ssh_file",
                "description": "Transfer/copy files between the local session history/scratch directory and the remote SSH workspace. Use this to upload helper/scratch code to the remote workspace, or download results/files from the remote workspace to the local session scratch directory.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["upload", "download"]},
                        "localPath": {"type": "string"},
                        "remotePath": {"type": "string"}
                    },
                    "required": ["action", "localPath", "remotePath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_core",
                "description": "Manage supervised SuperAgent development/API Core: status, plan, restart, rollback, drain. Safe blue-green restart after code changes; MCP/Telegram/Muse stay connected. Unsupervised Core cannot be restarted. Build dist before rolling a compiled worker. Mutations require confirm=true.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["status", "plan", "restart", "rollback", "drain"]},
                        "port": {"type": "integer", "minimum": 1024, "maximum": 65535},
                        "confirm": {"type": "boolean"},
                        "targetAction": {"type": "string", "enum": ["restart", "rollback", "drain"]},
                        "operationId": {"type": "string"},
                        "expectedBuildDigest": {"type": "string"}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "android_cli",
                "description": "Execute an Android CLI command (e.g., 'sdk list', 'emulator list', 'run'). Returns the output.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string"}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_services",
                "description": "Unified control of SuperAgent services: inventory/status/doctor across Core, MCP, Transport, Channel Host, Muse, Telegram, Vision, Guardian, daemon, Tray, external tunnels and process supervisor. Use action=plan first for independently guarded Core cold start, supervised restart/rollback/drain or Reloadable MCP backend reload. Mutations require confirm=true and the returned operationId/expected identity. Legacy Cloudflare Quick Tunnel URL is never changed. Sidecar start/stop/restart requires exact owner plan and no public ingress. Vision, Guardian and Tray start/stop/restart require verified independent owner and explicit confirmation; legacy instances are never adopted.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["inventory", "status", "owner_status", "doctor", "health", "dashboard", "logs", "profile", "configure", "reconcile", "watchdog", "plan", "start", "stop", "restart", "rollback", "drain", "reload", "upgrade", "recycle"]},
                        "service": {"type": "string", "enum": ["all", "core", "mcp", "transport", "channel_host", "muse", "telegram", "vision", "guardian", "daemon", "tray", "rest_tunnel", "muse_tunnel", "process_supervisor"]},
                        "port": {"type": "integer", "minimum": 1024, "maximum": 65535},
                        "targetAction": {"type": "string", "enum": ["start", "stop", "restart", "rollback", "drain", "reload", "upgrade", "recycle"]},
                        "confirm": {"type": "boolean"},
                        "operationId": {"type": "string", "minLength": 16, "maxLength": 128},
                        "expectedBuildDigest": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                        "expectedReleaseRevision": {"type": "string", "pattern": "^[a-f0-9]{24}$"},
                        "expectedCurrentDigest": {"type": ["string", "null"], "pattern": "^[a-f0-9]{64}$", "description": "Previous installed Tray digest from release plan (nullable)."},
                        "revision": {"type": "string", "description": "Optimistic profile revision returned by action=profile."},
                        "autoRecover": {"type": "boolean", "description": "Explicit opt-in guarded recovery; default off."},
                        "startOnBoot": {"type": "boolean", "description": "Explicit opt-in, never for MCP or public tunnels."},
                        "failureThreshold": {"type": "integer", "minimum": 2, "maximum": 12},
                        "maxRestartsPerHour": {"type": "integer", "minimum": 0, "maximum": 6},
                        "intervalSeconds": {"type": "integer", "minimum": 10, "maximum": 300},
                        "reviewed": {"type": "boolean", "description": "Operator confirmed uncertain operation outcome, requires no owner present."},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 200},
                        "expectedOwnerPid": {"type": "integer", "minimum": 0},
                        "expectedProcessIdentity": {"type": "string", "description": "Exact process birth identity from a Core recycle plan."},
                        "expectedLegacyCommandDigest": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                        "clientMode": {"type": "string", "enum": ["tline", "chrome-extension"]},
                        "expectedExecutablePath": {"type": "string", "description": "Exact executable path for Tray legacy recycle."},
                        "expectedPublicUrl": {"type": "string"},
                        "expectedInstanceId": {"type": "string", "description": "Required for Guardian, Vision and sidecar lifecycle mutations. Copy the exact plan field, including 'absent' when starting."},
                        "expectedSupervisorPid": {"type": "integer", "minimum": 1, "description": "Supervisor PID from Guardian plan; must match existing authenticated Core."},
                        "expectedWorkerPid": {"type": "integer", "minimum": 1, "description": "Exact Core daemon worker PID from plan."},
                        "expectedRunning": {"type": "boolean", "description": "Scheduler running state from daemon plan."},
                        "noActiveJobs": {"type": "boolean", "description": "Must be true: no scheduled job in progress."},
                        "noCoreShutdown": {"type": "boolean", "description": "Required true for Guardian: watchdog lifecycle never stops/restarts Core."},
                        "noPublicIngress": {"type": "boolean", "description": "Must be true for sidecar lifecycle; stop refused if public tunnel attached."},
                        "corePort": {"type": "integer", "minimum": 1024, "maximum": 65535},
                        "channelMode": {"type": "string", "enum": ["idle", "muse-ws", "telegram-fallback"]},
                        "wsPort": {"type": "integer", "minimum": 1024, "maximum": 65535},
                        "expectedLocalUrl": {"type": "string", "description": "Exact local origin in owner-verified tunnel plan."},
                        "allowPublicDisruption": {"type": "boolean", "description": "EXPLICIT acknowledgment: stopping Quick Tunnel disconnects clients and URL may change."}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_chrome_vision",
                "description": "Vision-Based Chrome CDP Perception & Automation via local UI-DETR-1 AI (no manual DOM selectors needed). Provides Set-of-Mark (SoM) visual perception, ID-based coordinate clicking, typing, before/after visual state verification, and automated layout defect auditing. PRIMARY COMMANDS: 1. 'perceive_page': Takes screenshot, overlays Set-of-Mark [1, 2, 3...] tags, and embeds the visual image for direct LLM multimodal inspection. 2. 'click_id': Clicks perceived element by ID (e.g. payload: {\"id\": 1, \"verify\": true}). 3. 'type_id': Clicks element by ID and types text (e.g. payload: {\"id\": 2, \"text\": \"my-email\"}). 4. 'verify_visual_state': Takes post-action screenshot and calculates visual diff ratio to confirm UI transition. 5. 'audit_layout': Visually audits overlapping elements, tiny touch targets (<24px), and missing labels. 6. 'click_label' / 'type_label': Fuzzy matching by label text. 7. 'status' / 'setup': Daemon health check and weight verification. 'setup' reports readiness and offers the one-time ~510 MB weight download; pass download=true only after the user approves. ENGINES: 'dom' (default) reads the live DOM/Accessibility tree - instant, no model, real selectors and labels; 'ui-detr' uses the local visual model for canvas/WebGL pages; 'auto' prefers DOM and falls back to UI-DETR when the DOM yields fewer than 2 targets or canvas covers most of the viewport.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "enum": ["perceive_page", "click_id", "type_id", "verify_visual_state", "audit_layout", "parse_screenshot", "click_label", "type_label", "status", "setup"], "description": "Vision command to execute."},
                        "transport": {"type": "string", "enum": ["managed", "delegate", "auto"], "description": "Vision browser transport. Omitted remains managed."},
                        "engine": {"type": "string", "enum": ["auto", "dom", "ui-detr"], "description": "Perception engine. 'auto' (default) prefers the live DOM/AX pass and falls back to UI-DETR for canvas-heavy or DOM-empty pages; 'dom' forces the dependency-free DOM engine; 'ui-detr' forces the local vision model."},
                        "delegateClientId": {"type": "string", "description": "Connected Delegate Chrome profile ID."},
                        "download": {"type": "boolean", "description": "For command='setup' only. true approves the one-time ~510 MB UI-DETR-1 weight download; omit it to receive a readiness report plus a user-facing download offer."},
                        "delegateTabId": {"type": "number", "description": "Explicit Delegate Chrome tab ID."},
                        "connectionId": {"type": "string", "description": "Optional backend connection ID; Delegate uses clientId."},
                        "targetId": {"type": "string", "description": "Managed or backend-qualified Delegate target ID."},
                        "agentId": {"type": "string", "description": "Stable browser session owner ID."},
                        "sessionToken": {"type": "string", "description": "Capability returned by claim_target when the tab is claimed."},
                        "payload": {"type": "string", "description": "JSON string. perceive_page: {\"threshold\": 0.35, \"targetId\": \"...\" (optional)}. click_id: {\"id\": 1, \"verify\": true, \"targetId\": \"...\" (optional)}. type_id: {\"id\": 2, \"text\": \"hello\", \"targetId\": \"...\" (optional)}. verify_visual_state: {\"targetId\": \"...\" (optional)}. audit_layout: {\"targetId\": \"...\" (optional)}. click_label: {\"label\": \"Submit\", \"targetId\": \"...\" (optional)}. type_label: {\"label\": \"Username\", \"text\": \"admin\"}. status / setup: none."}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "vision_to_code",
                "description": "Turn one rendered-UI screenshot into text a non-vision model can code from: a measured UI brief, named design tokens, an accessibility audit and a React+Tailwind scaffold. Local and offline (UI-DETR-1 boxes + pinned PP-OCRv6 text). Use when the user attaches a screenshot, mockup, wireframe or design image and asks for a component, page or CSS. Do not use it for photos of screens (ask for an export), for image compression/conversion (use media tools), or when the user already has HTML/Figma source. Read-only by default; pass outputPath (inside the workspace) to also write GeneratedScreen.tsx, ui-spec.md, theme.css and assets/. Reply is evidence, not truth: token classes need theme.css, audit errors must be fixed, and copy/radii/spacing are pixel estimates. Render and compare before claiming fidelity; never call it twice for the same image set and never claim pixel-perfect output.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "imagePath": {"type": "string", "description": "Rendered-UI screenshot (png, jpg/jpeg, webp, bmp). Relative paths resolve against the workspace; symlinks are rejected."},
                        "outputPath": {"type": "string", "description": "Optional .tsx path inside the workspace. Writes the scaffold plus ui-spec.md (brief+audit), theme.css and assets/ next to it. Omit for a read-only text reply."},
                        "threshold": {"type": "number", "minimum": 0.1, "maximum": 0.9, "description": "UI-DETR-1 confidence threshold, default 0.3. Raise it to drop noisy detections; lower it when controls are missed."},
                        "skipOcr": {"type": "boolean", "description": "Skip text recognition when only colour, layout and geometry matter (faster, no copy)."},
                        "imagePaths": {"type": "array", "items": {"type": "string"}, "description": "Up to 3 extra screenshots of the same UI (light/dark, desktop/mobile). The first image stays the layout source; extras only add [data-theme] token variants."}
                    },
                    "required": ["imagePath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "screenshot",
                "description": "Capture current desktop screenshot to debug visual compose UI.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "motion_generate",
                "description": "Create an editable SuperAgent Studio scene and render MP4 from a normal natural-language prompt with the SuperAgent AI planner. No project ID, JSON, or manual supervisor required. Supports attached workspace image and WAV audio assets, but not automated image/music generation or TTS.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string", "description": "Describe the short motion graphic in Indonesian or English. 1-2000 characters."},
                        "width": {"type": "integer", "description": "Output width in pixels (even number 160-3840, default 640, supports 1080p, 2K, and 4K UHD)."},
                        "aspectRatio": {"type": "string", "enum": ["16:9", "1:1", "9:16"], "description": "Optional landscape, square or portrait composition for new motions."},
                        "sceneImageAssetIds": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 3, "description": "Optional one to three pre-uploaded image IDs, assigned in order to storyboard scenes. Cannot combine with imageAssetId."},
                        "audioLoop": {"type": "boolean", "description": "Repeat a selected WAV soundtrack to the video's end."},
                        "autoNarrateScenes": {"type": "boolean", "description": "Use offline Piper for a single combined voiceover based on validated storyboard narration; requires local model."},
                        "voiceoverText": {"type": "string", "description": "Optional 1–220 character spoken narration, only if local Piper voice engine is configured."},
                        "voiceoverGain": {"type": "number", "description": "Optional TTS volume gain 0-2, requires voiceoverText."},
                        "imageAssetId": {"type": "string", "description": "Optional ID of an already uploaded workspace Motion image/logo asset (asset-<sha256>)."},
                        "audioAssetId": {"type": "string", "description": "Optional ID of an already uploaded PCM16 WAV workspace asset (audio-<sha256>)."},
                        "audioGain": {"type": "number", "description": "Optional audio gain from 0 to 2, only with audioAssetId."}
                    },
                    "required": ["prompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_generate",
                "description": "Create an editable SuperAgent Studio scene and render MP4 from a normal natural-language prompt with the SuperAgent AI planner. No project ID, JSON, or manual supervisor required. Supports attached workspace image and WAV audio assets, but not automated image/music generation or TTS.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string", "description": "Describe the short motion graphic in Indonesian or English. 1-2000 characters."},
                        "width": {"type": "integer", "description": "Output width in pixels (even number 160-3840, default 640, supports 1080p, 2K, and 4K UHD)."},
                        "aspectRatio": {"type": "string", "enum": ["16:9", "1:1", "9:16"], "description": "Optional landscape, square or portrait composition for new motions."},
                        "sceneImageAssetIds": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 3, "description": "Optional one to three pre-uploaded image IDs, assigned in order to storyboard scenes. Cannot combine with imageAssetId."},
                        "audioLoop": {"type": "boolean", "description": "Repeat a selected WAV soundtrack to the video's end."},
                        "autoNarrateScenes": {"type": "boolean", "description": "Use offline Piper for a single combined voiceover based on validated storyboard narration; requires local model."},
                        "voiceoverText": {"type": "string", "description": "Optional 1–220 character spoken narration, only if local Piper voice engine is configured."},
                        "voiceoverGain": {"type": "number", "description": "Optional TTS volume gain 0-2, requires voiceoverText."},
                        "imageAssetId": {"type": "string", "description": "Optional ID of an already uploaded workspace Motion image/logo asset (asset-<sha256>)."},
                        "audioAssetId": {"type": "string", "description": "Optional ID of an already uploaded PCM16 WAV workspace asset (audio-<sha256>)."},
                        "audioGain": {"type": "number", "description": "Optional audio gain from 0 to 2, only with audioAssetId."}
                    },
                    "required": ["prompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "motion_revise",
                "description": "Modify an existing SuperAgent Studio project from a conversational change request, preserving unrelated scene content, then start its revised MP4 render. Requires Motion project ID from previous generation.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string", "description": "Describe the short motion graphic in Indonesian or English. 1-2000 characters."},
                        "width": {"type": "integer", "description": "Output width in pixels (even number 160-3840, default 640, supports 1080p, 2K, and 4K UHD)."},
                        "aspectRatio": {"type": "string", "enum": ["16:9", "1:1", "9:16"], "description": "Optional landscape, square or portrait composition for new motions."},
                        "sceneImageAssetIds": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 3, "description": "Optional one to three pre-uploaded image IDs, assigned in order to storyboard scenes. Cannot combine with imageAssetId."},
                        "audioLoop": {"type": "boolean", "description": "Repeat a selected WAV soundtrack to the video's end."},
                        "autoNarrateScenes": {"type": "boolean", "description": "Use offline Piper for a single combined voiceover based on validated storyboard narration; requires local model."},
                        "voiceoverText": {"type": "string", "description": "Optional 1–220 character spoken narration, only if local Piper voice engine is configured."},
                        "voiceoverGain": {"type": "number", "description": "Optional TTS volume gain 0-2, requires voiceoverText."},
                        "imageAssetId": {"type": "string", "description": "Optional ID of an already uploaded workspace Motion image/logo asset (asset-<sha256>)."},
                        "audioAssetId": {"type": "string", "description": "Optional ID of an already uploaded PCM16 WAV workspace asset (audio-<sha256>)."},
                        "audioGain": {"type": "number", "description": "Optional audio gain from 0 to 2, only with audioAssetId."},
                        "motionId": {"type": "string", "description": "Existing editable SuperAgent Studio project ID."}
                    },
                    "required": ["motionId", "prompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_revise",
                "description": "Modify an existing SuperAgent Studio project from a conversational change request, preserving unrelated scene content, then start its revised MP4 render. Requires Motion project ID from previous generation.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string", "description": "Describe the short motion graphic in Indonesian or English. 1-2000 characters."},
                        "width": {"type": "integer", "description": "Output width in pixels (even number 160-3840, default 640, supports 1080p, 2K, and 4K UHD)."},
                        "aspectRatio": {"type": "string", "enum": ["16:9", "1:1", "9:16"], "description": "Optional landscape, square or portrait composition for new motions."},
                        "sceneImageAssetIds": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 3, "description": "Optional one to three pre-uploaded image IDs, assigned in order to storyboard scenes. Cannot combine with imageAssetId."},
                        "audioLoop": {"type": "boolean", "description": "Repeat a selected WAV soundtrack to the video's end."},
                        "autoNarrateScenes": {"type": "boolean", "description": "Use offline Piper for a single combined voiceover based on validated storyboard narration; requires local model."},
                        "voiceoverText": {"type": "string", "description": "Optional 1–220 character spoken narration, only if local Piper voice engine is configured."},
                        "voiceoverGain": {"type": "number", "description": "Optional TTS volume gain 0-2, requires voiceoverText."},
                        "imageAssetId": {"type": "string", "description": "Optional ID of an already uploaded workspace Motion image/logo asset (asset-<sha256>)."},
                        "audioAssetId": {"type": "string", "description": "Optional ID of an already uploaded PCM16 WAV workspace asset (audio-<sha256>)."},
                        "audioGain": {"type": "number", "description": "Optional audio gain from 0 to 2, only with audioAssetId."},
                        "studioId": {"type": "string", "description": "Existing SuperAgent Studio project ID"}
                    },
                    "required": ["studioId", "prompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "motion_status",
                "description": "Read SuperAgent Studio render progress and final MP4 artifact path from a job ID returned by motion_generate or motion_revise. Read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "jobId": {"type": "string", "description": "Motion render job ID."}
                    },
                    "required": ["jobId"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_status",
                "description": "Read SuperAgent Studio render progress and final video artifact for a Studio job",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "jobId": {"type": "string", "description": "Motion render job ID."}
                    },
                    "required": ["jobId"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "motion_upscale",
                "description": "Upscale a SuperAgent Studio motion project or rendered video artifact to higher resolutions (1080p, 2K, 4K UHD, or 2x-4x factor) with vector coordinate scaling or FFmpeg Lanczos/sharp filtering.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "motionId": {"type": "string", "description": "Optional project ID to upscale vector composition and keyframe coordinates."},
                        "jobId": {"type": "string", "description": "Optional completed render job ID to upscale the resulting MP4 video artifact."},
                        "scale": {"type": "number", "description": "Optional scaling factor (e.g. 1.5, 2, 4)."},
                        "target": {"type": "string", "enum": ["1080p", "2k", "4k"], "description": "Standard resolution target preset (1080p FHD, 2K QHD, 4K UHD)."},
                        "targetWidth": {"type": "integer", "description": "Custom output width (even number 160-3840)."},
                        "mode": {"type": "string", "enum": ["vector", "lanczos", "sharp", "spline", "superres"], "description": "Upscale algorithm/mode (default: sharp for video, vector for project)."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_upscale",
                "description": "Upscale a SuperAgent Studio motion project or rendered video artifact to higher resolutions (1080p, 2K, 4K UHD, or 2x-4x factor) with vector coordinate scaling or FFmpeg Lanczos/sharp filtering.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "motionId": {"type": "string", "description": "Optional project ID to upscale vector composition and keyframe coordinates."},
                        "jobId": {"type": "string", "description": "Optional completed render job ID to upscale the resulting MP4 video artifact."},
                        "scale": {"type": "number", "description": "Optional scaling factor (e.g. 1.5, 2, 4)."},
                        "target": {"type": "string", "enum": ["1080p", "2k", "4k"], "description": "Standard resolution target preset (1080p FHD, 2K QHD, 4K UHD)."},
                        "targetWidth": {"type": "integer", "description": "Custom output width (even number 160-3840)."},
                        "mode": {"type": "string", "enum": ["vector", "lanczos", "sharp", "spline", "superres"], "description": "Upscale algorithm/mode (default: sharp for video, vector for project)."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_list_projects",
                "description": "List all SuperAgent Studio projects available in the current workspace, including their ID, name, revision, and canvas dimensions.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_inspect_project",
                "description": "Inspect the detailed composition structure of a SuperAgent Studio project: canvas dimensions, framerate, duration, layers, properties, and audio tracks.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "studioId": {"type": "string", "description": "Studio project ID to inspect."},
                        "projectId": {"type": "string", "description": "Alias for studioId."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_edit_project",
                "description": "Apply atomic, revision-guarded edit operations to an existing SuperAgent Studio project (e.g. set-layer-properties, insert-layer, remove-layer, replace-composition, set-tracks, split-clip, trim-clip, move-clip, delete-clip). Returns a verifiable change receipt with before/after revision numbers.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "projectId": {"type": "string", "description": "Studio project ID to edit."},
                        "studioId": {"type": "string", "description": "Alias for projectId."},
                        "expectedRevision": {"type": "integer", "description": "Expected current project revision for optimistic concurrency control."},
                        "edits": {"type": "array", "items": {"type": "object"}, "description": "Array of revisioned edit operations."},
                        "summary": {"type": "string", "description": "Brief summary of the changes performed for receipt attribution."},
                        "operationId": {"type": "string", "description": "Optional client idempotency key to prevent double execution."}
                    },
                    "required": ["expectedRevision", "edits"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_clip_edit",
                "description": "Perform dedicated timeline clip editing (split, trim, move, delete) on a SuperAgent Studio multi-track timeline with optimistic concurrency control and idempotency.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "projectId": {"type": "string", "description": "Studio project ID to edit."},
                        "studioId": {"type": "string", "description": "Alias for projectId."},
                        "expectedRevision": {"type": "integer", "description": "Expected current project revision."},
                        "operation": {
                            "type": "object",
                            "properties": {
                                "type": {"type": "string", "enum": ["split", "trim", "move", "delete"], "description": "Clip operation type."},
                                "trackId": {"type": "string", "description": "Target track ID."},
                                "clipId": {"type": "string", "description": "Target clip ID."},
                                "splitFrame": {"type": "integer", "description": "For split: timeline frame where the clip is divided."},
                                "deltaIn": {"type": "number", "description": "For trim: frames to adjust clip in-point."},
                                "deltaOut": {"type": "number", "description": "For trim: frames to adjust clip out-point."},
                                "fromTrackId": {"type": "string", "description": "For move: source track ID."},
                                "toTrackId": {"type": "string", "description": "For move: destination track ID."},
                                "newStartFrame": {"type": "integer", "description": "For move: new start frame on target track."},
                                "ripple": {"type": "boolean", "description": "For delete: if true, close gap by shifting subsequent clips."}
                            },
                            "required": ["type"]
                        },
                        "summary": {"type": "string", "description": "Summary of the clip edit for receipt attribution."},
                        "operationId": {"type": "string", "description": "Optional client idempotency key."}
                    },
                    "required": ["expectedRevision", "operation"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "studio_desktop_focus",
                "description": "Direct the local T-Line desktop Studio editor to focus a project, seek playhead to a timecode/frame, or highlight a specific layer/clip in the UI without arbitrary shell or DOM commands.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "projectId": {"type": "string", "description": "Project ID to switch to in the Studio tab."},
                        "studioId": {"type": "string", "description": "Alias for projectId."},
                        "workspacePath": {"type": "string", "description": "Optional target workspace path (defaults to current workspace)."},
                        "layerId": {"type": "string", "description": "Optional layer ID to select in the property inspector."},
                        "clipId": {"type": "string", "description": "Optional clip ID to highlight on the timeline."},
                        "frame": {"type": "integer", "description": "Optional frame number to scrub playhead to."},
                        "timeSeconds": {"type": "number", "description": "Optional timecode in seconds to seek to."},
                        "panel": {"type": "string", "enum": ["media", "inspector", "timeline", "effects", "audio"], "description": "Optional editor panel to activate."}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "cli_bridge",
                "description": "Delegate a task to an external AI CLI assistant (Codex, Claude Code, AGY, or any custom binary). Three modes: (1) `delegate` for short synchronous tasks, (2) `delegate.start` plus `delegate.get`/`delegate.tail`/`delegate.cancel` for long-running background jobs and bounded parallel work, (3) `session.*` for interactive multi-turn sessions. Use `list` to discover installed CLIs, `delegate` for short jobs, `delegate.start` or `delegate` with wait=false for long jobs, and `session.*` for interactive dialogs. Long-running MCP support: delegate.start returns a background job id; delegate.jobs lists jobs; delegate.get and delegate.tail poll progress/output; delegate.cancel requests cancellation; delegate.claims inspects bounded output locks read-only; delegate.recovery inspects last recorded owner/child PID signals without reattaching or stopping processes. Multiple jobs can run concurrently. Use delegate for short tasks and delegate.start for builds or lengthy edits so the MCP request does not have to remain open. v1.5.17: `session.create` can auto-send an initial prompt the moment the session is ready, sessions auto-kill after an idle TTL (idleTimeoutMs, default 30 min), stdout/stderr buffers are capped per-session (maxBufferLines, default 2000), live events stream via `session.tail` (with optional `setIdleTimeoutMs` to extend the TTL), and `session.detach` releases a session without killing the child process. v1.5.15: handles interactive TUI prompts (yes/no, password, choice) via session.respond, supports per-CLI profiles (resume, skills, env), plus session.resume, session.export, and profile.list.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["list", "delegate", "delegate.start", "delegate.jobs", "delegate.get", "delegate.tail", "delegate.read", "delegate.cancel", "delegate.claims", "delegate.agents", "delegate.recovery", "delegate.slots", "delegate.recover-slot", "delegate.retry", "delegate.health", "session.create", "session.send", "session.list", "session.kill", "session.get", "session.resume", "session.respond", "session.export", "session.config", "session.tail", "session.read", "session.detach", "profile.list", "role.list", "dag.create", "dag.start", "dag.get", "dag.list", "dag.cancel", "speculative.run", "consensus.review"]},
                        "cli": {"type": "string"},
                        "binary": {"type": "string"},
                        "prompt": {"type": "string"},
                        "message": {"type": "string"},
                        "initialMessage": {"type": "string"},
                        "permissionMode": {"type": "string", "enum": ["accept-edits", "plan", "auto", "full-auto"]},
                        "wait": {"type": "boolean"},
                        "idempotencyKey": {"type": "string"},
                        "sessionId": {"type": "string"},
                        "jobId": {"type": "string"},
                        "args": {"type": "array", "items": {"type": "string"}},
                        "skills": {"type": "array", "items": {"type": "string"}},
                        "skillAutoDetect": {"type": "boolean"},
                        "system": {"type": "string"},
                        "idleTimeoutMs": {"type": "number"},
                        "setIdleTimeoutMs": {"type": "number"},
                        "maxBufferLines": {"type": "number"},
                        "autoSendInitial": {"type": "boolean"},
                        "since": {"type": "number"},
                        "tailLimit": {"type": "number"},
                        "offsetBytes": {"type": "number"},
                        "maxBytes": {"type": "number"},
                        "conversationId": {"type": "string"},
                        "env": {"type": "object"},
                        "cwd": {"type": "string"},
                        "interactive": {"type": "boolean"},
                        "answer": {"type": "string"},
                        "tailLines": {"type": "number"},
                        "expectedArtifacts": {"type": "array", "items": {"type": "string"}},
                        "timeoutMs": {"type": "number"},
                        "slot": {"type": "number"},
                        "priority": {"type": "number"},
                        "resourceClass": {"type": "string", "enum": ["light", "normal", "heavy", "exclusive"]},
                        "role": {"type": "string"},
                        "worktree": {"type": "boolean"},
                        "baseCommitSha": {"type": "string"},
                        "branchName": {"type": "string"},
                        "acceptanceContract": {"type": "object"},
                        "resourceClaims": {"type": "array", "items": {"type": "string"}},
                        "queueIfBusy": {"type": "boolean"},
                        "graphId": {"type": "string"},
                        "dag": {"type": "object"},
                        "candidates": {"type": "array", "items": {"type": "object"}},
                        "reviewers": {"type": "array", "items": {"type": "object"}},
                        "diff": {"type": "string"}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_ui",
                "description": "Perceive and automate native desktop application windows using bounded discovery and accessibility semantics. Commands also expose installed-app inventory, verified Windows app lifecycle, guarded package planning/apply, and read-only security-prompt inspection. The open and inspect_window commands first create an exact-target one-shot session request in Tray Request Center; retry with approvalRequestId after native operator approval. View-only inspection (inspect_window and open with allowInput=false) captures by exact PID/window ID even when the target window is in the background (on Windows via PrintWindow and on macOS via screencapture -l <cgWindowId>); native input (open with allowInput=true and action) requires the target window to be foreground (use focus_window first if in background). pid+nativeId identify the window while title is volatile metadata canonicalized from fresh OS discovery, so renamed live apps remain usable; perception tolerates bounded animation but still fails closed on gross changes, and each action is fenced to the exact semantic element. This does not bypass Host File Policy or permanent host ACL. Lifecycle mutation requires exact host consent; package mutation additionally requires separate host-operator approval bound to the exact operation.",
                "parameters": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "command": {"type": "string", "enum": ["probe", "stats", "list_windows", "get_active_window", "find_window", "list_monitors", "inspect_window", "list_installed_apps", "launch_app", "focus_window", "close_app", "restart_app", "plan_package_change", "apply_package_change", "inspect_security_prompts", "open", "snapshot", "wait_ready", "action", "close"]},
                        "action": {"type": "string", "enum": ["probe", "stats", "list_windows", "get_active_window", "find_window", "list_monitors", "inspect_window", "list_installed_apps", "launch_app", "focus_window", "close_app", "restart_app", "plan_package_change", "apply_package_change", "inspect_security_prompts", "open", "snapshot", "wait_ready", "action", "close", "click", "type", "key", "scroll"]},
                        "subAction": {"type": "string", "enum": ["click", "type", "key", "scroll"]},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                        "query": {"type": "string", "minLength": 1, "maxLength": 256},
                        "pid": {"type": "integer", "minimum": 1},
                        "nativeId": {"type": "string", "minLength": 1, "maxLength": 256},
                        "title": {"type": "string", "maxLength": 512},
                        "allowInput": {"type": "boolean"},
                        "approvalRequestId": {"type": "string", "minLength": 1, "maxLength": 96},
                        "reason": {"type": "string", "minLength": 1, "maxLength": 240},
                        "enableVision": {"type": "boolean"},
                        "visionEndpoint": {"type": "string", "maxLength": 2048},
                        "ttlMs": {"type": "integer", "minimum": 60000, "maximum": 1800000},
                        "timeoutMs": {"type": "integer", "minimum": 500, "maximum": 10000},
                        "sessionToken": {"type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[a-fA-F0-9]{64}$"},
                        "includeScreenshotImage": {"type": "boolean"},
                        "maxImageBytes": {"type": "integer", "minimum": 1, "maximum": 2097152},
                        "expectedRevision": {"type": "integer", "minimum": 1},
                        "expectedHash": {"type": "string", "pattern": "^[a-fA-F0-9]{64}$"},
                        "elementId": {"type": "string", "minLength": 1, "maxLength": 128},
                        "text": {"type": "string", "maxLength": 32768},
                        "key": {"type": "string", "enum": ["ENTER", "TAB", "ESCAPE", "BACKSPACE", "DELETE", "ARROW_UP", "ARROW_DOWN", "ARROW_LEFT", "ARROW_RIGHT", "HOME", "END", "PAGE_UP", "PAGE_DOWN", "SPACE"]},
                        "modifiers": {"type": "array", "maxItems": 4, "uniqueItems": true, "items": {"type": "string", "enum": ["CTRL", "ALT", "SHIFT", "META"]}},
                        "deltaX": {"type": "integer", "minimum": -3, "maximum": 3},
                        "deltaY": {"type": "integer", "minimum": -3, "maximum": 3},
                        "appId": {"type": "string", "minLength": 1, "maxLength": 512},
                        "packageAction": {"type": "string", "enum": ["install", "uninstall", "reinstall", "update"]},
                        "packageId": {"type": "string", "minLength": 1, "maxLength": 128},
                        "source": {"type": "string", "minLength": 1, "maxLength": 64},
                        "version": {"type": "string", "minLength": 1, "maxLength": 128},
                        "operationDigest": {"type": "string", "pattern": "^[a-fA-F0-9]{64}$"},
                        "invocationId": {"type": "string", "minLength": 1, "maxLength": 128}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read",
                "description": "Read file contents concurrently. Use the filePaths array even for one file (singular {filePath}/{path} shapes are auto-wrapped into a batch). Each entry can be a string (uses global offset/limit) or {path, offset?, limit?} for per-file ranges.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filePaths": {"type": "array", "description": "REQUIRED batch input, even when reading one file. Must be a JSON array: [\"path/to/file\"]. Each entry: a string (uses global offset/limit) OR an object {path: string, offset?: number, limit?: number} for per-file ranges.", "minItems": 1, "maxItems": 50, "items": {"anyOf": [{"type": "string"}, {"type": "object", "properties": {"path": {"type": "string"}, "offset": {"type": "number"}, "limit": {"type": "number"}}, "required": ["path"]}]}},
                        "offset": {"type": "number", "description": "Global line number to start from (1-indexed). Overridden by per-file offset."},
                        "limit": {"type": "number", "description": "Global max lines to read (default 800). Overridden by per-file limit."}
                    },
                    "required": ["filePaths"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write",
                "description": "Write content to a file. Creates parent directories if needed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filePath": {"type": "string", "description": "Absolute or relative path to the file"},
                        "content": {"type": "string", "description": "Content to write"}
                    },
                    "required": ["filePath", "content"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "edit",
                "description": "Edit a file by replacing an exact string match (CRLF/LF tolerant). PREFER 'edits' array to batch multiple edits across files in ONE call — never edit files one-by-one.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filePath": {"type": "string", "description": "Path to the file (optional if edits is provided)"},
                        "oldString": {"type": "string", "description": "Exact string to find and replace (optional if edits is provided)"},
                        "newString": {"type": "string", "description": "Replacement string (optional if edits is provided)"},
                        "startLine": {"type": "number", "description": "Optional line number to start searching from (1-indexed)"},
                        "endLine": {"type": "number", "description": "Optional line number to end searching at (1-indexed)"},
                        "edits": {"type": "array", "description": "Optional list of edits to apply across files.", "items": {"type": "object", "properties": {"filePath": {"type": "string", "description": "Path to the file to edit"}, "oldString": {"type": "string", "description": "Exact string to find and replace"}, "newString": {"type": "string", "description": "Replacement string"}, "startLine": {"type": "number", "description": "Optional line number to start searching from (1-indexed)"}, "endLine": {"type": "number", "description": "Optional line number to end searching at (1-indexed)"}}, "required": ["filePath", "oldString", "newString"]}}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "grep",
                "description": "Search file contents using regex. Returns matching lines.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": {"type": "string", "description": "Regex pattern to search for"},
                        "offset": {"type": "number", "description": "Zero-based offset into matching lines (default 0)."},
                        "limit": {"type": "number", "description": "Maximum matches in this page (default 100, max 200)."},
                        "isRegex": {"type": "boolean", "description": "Treat pattern as regex (default true)."},
                        "caseSensitive": {"type": "boolean", "description": "Case-sensitive matching (default false)."},
                        "include": {"type": "string", "description": "File pattern to include (e.g. *.ts)"},
                        "path": {"type": "string", "description": "Directory to search in (default: cwd)"}
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "bash",
                "description": "Execute a shell command with a 120s default timeout (max 1h). Use for git, npm, build tools, etc. Returns stdout+stderr.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "description": "The command to execute"},
                        "timeout": {"type": "number", "description": "Timeout in ms (default 120000)"}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write_to_file",
                "description": "Create or overwrite file contents concurrently. REQUIRED: use files array even for one file; single-file invocation is disabled in single and multi modes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "overwrite": {"type": "boolean", "description": "If true, will overwrite an existing file. If false, will error if the file exists."},
                        "files": {"type": "array", "description": "REQUIRED: list of files to write in bulk, including for one file.", "minItems": 1, "maxItems": 50, "items": {"type": "object", "properties": {"filePath": {"type": "string", "description": "Path to the file to write to"}, "content": {"type": "string", "description": "The complete content to write to the file"}, "overwrite": {"type": "boolean", "description": "If true, will overwrite an existing file. If false, will error if the file exists."}}, "required": ["filePath", "content"]}}
                    },
                    "required": ["files"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_redact_raster",
                "description": "IRREVERSIBLE image-only raster redaction. Reconstructs ALL pages, removes original PDF text/links/forms/metadata and blackens operator-reviewed rectangles. Requires explicit destructive confirmation, exact source SHA-256 AND SHA-256 of EVERY reviewed page preview at scale=1 from pdf_render. Refuses if any preview differs. No claim that all sensitive content was identified.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string", "description": "PDF path inside the active authorized project root."},
                        "outputPath": {"type": "string"},
                        "expectedInputSha256": {"type": "string"},
                        "confirmDestructiveRasterization": {"type": "boolean"},
                        "expectedPreviewHashes": {"type": "object", "description": "REQUIRED: all page-number-to-SHA256 preview PNG hashes from pdf_render at scale=1, reviewed before redaction."},
                        "regions": {"type": "array", "minItems": 1, "maxItems": 100, "items": {"type": "object", "required": ["page", "x", "y", "width", "height"], "properties": {"page": {"type": "integer", "minimum": 1}, "x": {"type": "integer", "minimum": 0}, "y": {"type": "integer", "minimum": 0}, "width": {"type": "integer", "minimum": 1}, "height": {"type": "integer", "minimum": 1}}}}
                    },
                    "required": ["inputPath", "outputPath", "expectedInputSha256", "expectedPreviewHashes", "confirmDestructiveRasterization", "regions"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_render",
                "description": "Render 1-20 PDF pages into new PNG files inside the workspace; creates files. Never overwrites.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string", "description": "PDF path inside the active authorized project root."},
                        "pages": {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 1, "description": "1-based page numbers."},
                        "outputPrefix": {"type": "string"},
                        "scale": {"type": "number", "minimum": 0.5, "maximum": 2.5}
                    },
                    "required": ["inputPath", "outputPrefix"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_ocr",
                "description": "Read native text pages or perform ACTUAL offline pretrained PP-OCRv6 (tiny/small/medium via pinned RapidOCR ONNX) or local Tesseract eng+ind on scanned pages. Returns original 1-based page, text, image-coordinate boxes, exact engine/model hashes, runtime/RSS metrics and truthful OCR provenance. No model training, network upload or automatic download. Missing models fail closed; legacy fallback only by explicit request.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string", "description": "PDF path inside the active authorized project root."},
                        "pages": {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 1, "description": "1-based page numbers."},
                        "engine": {"type": "string", "enum": ["auto", "tiny", "small", "medium", "tesseract", "legacy"], "description": "auto: provisioned small then tiny then Tesseract; legacy: old read_document fallback for compatibility only."},
                        "language": {"type": "string", "enum": ["auto", "id", "en"]},
                        "forceOcr": {"type": "boolean", "description": "Run neural OCR even when PDF has selectable text."},
                        "scale": {"type": "number", "minimum": 1, "maximum": 2.5},
                        "expectedInputSha256": {"type": "string"},
                        "maxChars": {"type": "integer", "minimum": 1, "maximum": 100000}
                    },
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_verify",
                "description": "Reopen PDF, verify structural readability, optional SHA-256 and page count, report verification scope.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "expectedSha256": {"type": "string"},
                        "expectedPageCount": {"type": "integer", "minimum": 1}
                    },
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_edit",
                "description": "Edit PDF pages, stamps/overlays/images, metadata and AcroForms. Creates a new verified PDF; never modifies input or overwrites output. 1-based page numbers. NOT secure redaction or original text replacement. Requires write permission.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "expectedInputSha256": {"type": "string"},
                        "dryRun": {"type": "boolean"},
                        "operations": {"type": "array", "minItems": 1, "maxItems": 100, "items": {"type": "object"}}
                    },
                    "required": ["inputPath", "outputPath", "operations"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_split",
                "description": "Create up to 20 separate PDFs from explicit groups of 1-based page numbers. Does not overwrite input.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "outputPrefix": {"type": "string"},
                        "groups": {"type": "array", "minItems": 1, "maxItems": 20, "items": {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 1}}
                    },
                    "required": ["inputPath", "outputPrefix", "groups"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_inspect",
                "description": "Inspect a local raster image, PDF or Office document; verify file header, byte limit, hash and available geometry. Read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {"inputPath": {"type": "string"}},
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_capabilities",
                "description": "Report installed local conversion engines, document backends, AI dependencies and truthful limitations.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_plan",
                "description": "Read-only conversion route planner: inspect input signatures, determine backend availability, editable/visual fidelity, warnings and supported output format without creating an artifact.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "inputPaths": {"type": "array", "items": {"type": "string"}},
                        "watermarkPath": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "mode": {"type": "string", "enum": ["convert", "transform"]},
                        "operation": {"type": "string"},
                        "quality": {"type": "integer"},
                        "targetBytes": {"type": "integer"},
                        "targetKB": {"type": "integer"}
                    },
                    "required": ["outputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_transform",
                "description": "Create a new raster image: resize, crop, bounded JPEG/WebP/AVIF quality compression or lossless PNG optimization (optional targetBytes/targetKB), rotate, flip, grayscale, image watermark, background removal with a local rembg model or Real-ESRGAN AI upscale. No overwrites or automatic cloud uploads.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "operation": {"type": "string", "enum": ["resize", "crop", "convert", "compress", "rotate", "flip_vertical", "flop_horizontal", "grayscale", "watermark", "remove_background", "upscale_ai"]},
                        "width": {"type": "integer"},
                        "height": {"type": "integer"},
                        "quality": {"type": "integer"},
                        "targetBytes": {"type": "integer"},
                        "targetKB": {"type": "integer"},
                        "page": {"type": "integer"},
                        "allPages": {"type": "boolean"},
                        "dpi": {"type": "integer"},
                        "frame": {"type": "integer"},
                        "left": {"type": "integer"},
                        "top": {"type": "integer"},
                        "fit": {"type": "string", "enum": ["inside", "cover"]},
                        "allowEnlarge": {"type": "boolean"},
                        "model": {"type": "string"},
                        "scale": {"type": "integer"},
                        "degrees": {"type": "number"},
                        "watermarkPath": {"type": "string"},
                        "watermarkWidth": {"type": "integer"}
                    },
                    "required": ["inputPath", "outputPath", "operation"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_convert",
                "description": "Convert images (PNG/JPEG/WebP/etc) to raster/PDF/DOCX/XLSX/PPTX; PDF to image or Office; DOCX/XLSX/PPTX to PDF/image when LibreOffice is provisioned; CSV and XLSX interchange. Editable reconstruction may lose original layout.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "inputPaths": {"type": "array", "items": {"type": "string"}},
                        "outputPath": {"type": "string"},
                        "width": {"type": "integer"},
                        "height": {"type": "integer"},
                        "quality": {"type": "integer"},
                        "targetBytes": {"type": "integer"},
                        "targetKB": {"type": "integer"},
                        "page": {"type": "integer"},
                        "allPages": {"type": "boolean"},
                        "dpi": {"type": "integer"},
                        "frame": {"type": "integer"}
                    },
                    "required": ["outputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_batch",
                "description": "Process 1-20 bounded media_transform/media_convert jobs with per-item successes/failures, cancellation, and optional stopOnError. Requires write permission.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "jobs": {"type": "array", "minItems": 1, "maxItems": 20, "items": {"type": "object"}},
                        "stopOnError": {"type": "boolean"}
                    },
                    "required": ["jobs"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "selfdev_review",
                "description": "Inspect, approve, reject, retire, or edit Self-Dev behavioral lessons for the current workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["list", "inspect", "approve", "reject", "retire", "edit"]},
                        "lessonId": {"type": "string"},
                        "version": {"type": "number"},
                        "status": {"type": "string", "enum": ["candidate", "active", "retired"]},
                        "reason": {"type": "string"},
                        "statement": {"type": "string"},
                        "rationale": {"type": "string"},
                        "tags": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "synthesize_skill",
                "description": "Synthesizes an inactive, versioned skill candidate from a workflow. Candidate is stored outside runtime discovery and requires verified Selfdev task evidence, evaluation, and explicit interactive CLI approval before activation.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "taskDescription": {"type": "string"},
                        "skillName": {"type": "string"},
                        "category": {"type": "string"},
                        "evidenceIds": {"type": "array", "items": {"type": "string"}},
                        "metadata": {"type": "object"}
                    },
                    "required": ["taskDescription"]
                }
            }
        }
    ]);
    if let Some(items) = schemas.as_array_mut() {
        items.extend(crate::remember_tools::remember_tool_schemas());
    }
    schemas
}

pub(crate) fn tool_description(name: &str, args: &Value) -> String {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    match name {
        "run_command" => format!("Run command: {}", get("command")),
        "read_file" => format!("Read file: {}", get("path")),
        "write_file" => format!("Write file: {}", get("path")),
        "read" => "Read files (alias)".to_string(),
        "write" => format!("Write file: {}", get("filePath")),
        "write_to_file" => "Write files (batch alias)".to_string(),
        "edit" => format!("Edit file: {}", get("filePath")),
        "grep" => format!("Grep: {}", get("pattern")),
        "bash" => format!("Run command: {}", get("command")),
        "ask_question" => format!("Ask question: {}", get("question")),
        "ripgrep_search" => {
            let pattern = args
                .get("pattern")
                .or_else(|| args.get("query"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            format!("Search: {pattern}")
        }
        "list_directory" => format!("List directory: {}", get("path")),
        "git_action" => format!("Git {}", get("action")),
        "git_worktree" => format!("Git worktree ({})", get("action")),
        "schedule" => format!("Schedule: {}", get("prompt")),
        "replace_file_content" => {
            let first = args
                .pointer("/edits/0/filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            format!("Edit file: {first}")
        }
        "multi_replace_file_content" => {
            let first = args
                .pointer("/files/0/filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            format!("Edit file: {first}")
        }
        "apply_patch" => {
            let first = args
                .pointer("/patches/0/filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            format!("Patch file: {first}")
        }
        "glob" => format!("Glob: {}", get("pattern")),
        "list_mcp_tools" => format!("List MCP tools: {}", get("server")),
        "present_plan" => {
            let title = get("title");
            if title.is_empty() {
                "Present plan".to_string()
            } else {
                format!("Present plan: {title}")
            }
        }
        "save_shared_memory" => format!("Save shared memory: {}", get("key")),
        "read_shared_memory" => format!("Read shared memory: {}", get("query")),
        "unlock_file" => format!("Unlock file: {}", get("filePath")),
        "get_lock_stats" => "Get lock stats".to_string(),
        "resolve_lock_conflict" => format!("Resolve lock conflict: {}", get("filePath")),
        "generate_lock_report" => format!("Generate lock report: {}", get("targetFile")),
        "team_create" => format!("Create team: {}", get("objective")),
        "team_goal" => format!("Team goal ({})", get("action")),
        "team_task" => format!("Team task ({}): {}", get("action"), get("taskId")),
        "team_status" => "Team status".to_string(),
        "team_message" => "Team message".to_string(),
        "team_inbox" => "Team inbox".to_string(),
        "team_leave" => "Leave team".to_string(),
        "team_close" => "Close team".to_string(),
        "team_pause" => "Pause team".to_string(),
        "team_resume" => "Resume team".to_string(),
        "team_start" => "Start team".to_string(),
        "browser_runtime_status" => {
            let p = get("port");
            if p.is_empty() {
                "Browser runtime status".to_string()
            } else {
                format!("Browser runtime status: {}", p)
            }
        }
        "control_chrome_cdp" => format!("Chrome CDP: {}", get("command")),
        "read_document" => format!("Read document: {}", get("filePath")),
        "office_cli" => format!("OfficeCLI: {}", get("command")),
        "pdf_inspect" => format!("Inspect PDF: {}", get("inputPath")),
        "pdf_extract" => format!("Extract PDF: {}", get("inputPath")),
        "pdf_verify" => format!("Verify PDF: {}", get("inputPath")),
        "pdf_render" => format!("Render PDF: {}", get("inputPath")),
        "pdf_ocr" => format!("OCR PDF: {}", get("inputPath")),
        "pdf_redact_raster" => format!("Redact PDF (raster): {}", get("inputPath")),
        "pdf_sign" => format!("Sign PDF: {}", get("inputPath")),
        "pdf_verify_signature" => format!("Verify PDF signature: {}", get("inputPath")),
        "pdf_edit_vector_exact" => format!("Edit PDF text exactly ({}): {}", get("mode"), get("inputPath")),
        "pdf_ocr_searchable" => format!("Make PDF searchable (OCR): {}", get("inputPath")),
        "get_active_browser_tabs" => "List active browser tabs".to_string(),
        "chrome_extension_status" => "Check Chrome extension status".to_string(),
        "manage_chrome_bookmarks" => format!("Read Chrome bookmarks ({})", get("profileName")),
        "stop_browser_runtime" => format!("Stop browser runtime on port {}", get("port")),
        "extract_page_content_markdown" => "Extract page content as Markdown".to_string(),
        "capture_tab_fullpage_pdf" => format!("Capture tab {} (fullpage PDF)", get("mode")),
        "manage_browser_cookies_storage" => format!("Manage browser cookies/storage ({})", get("action")),
        "set_browser_emulation" => format!("Set browser emulation ({})", get("device")),
        "set_network_conditions" => format!("Set network conditions ({})", get("throttling")),
        "get_browser_console_logs" => "Get browser console logs".to_string(),
        "get_browser_network_logs" => "Get browser network logs".to_string(),
        "kill_background_process" => format!("Kill background process {}", get("processId")),
        "view_background_processes" => "View background processes".to_string(),
        "get_remote_service_status" => format!("Remote service status ({})", get("service")),
        "get_muse_direct_chat_readiness" => "Muse direct chat readiness".to_string(),
        "plugin_scaffold" => format!("Scaffold plugin {}", get("id")),
        "plugin_status" => "Plugin runtime status".to_string(),
        "plugin_validate" => format!("Validate plugin {}", get("id")),
        "plugin_test" => format!("Test plugin {}", get("id")),
        "plugin_diff" => format!("Diff plugin {}", get("id")),
        "plugin_enable" => format!("Enable plugin {}", get("id")),
        "request_human_takeover" => format!("Request human takeover ({})", get("targetId")),
        "takeover_status" => "Inspect takeover sessions".to_string(),
        "return_to_agent" => "Return control to agent".to_string(),
        "list_chrome_extensions" => format!("List Chrome extensions ({})", get("profileName")),
        "manage_chrome_downloads" => "List recent downloads".to_string(),
        "manage_chrome_history" => "Search Chrome history".to_string(),
        "run_headless_browser" => format!("Headless browser ({})", get("action")),
        "simulate_virtual_cursor" => format!("Virtual cursor ({})", get("action")),
        "control_isolated_cdp" => format!("Isolated CDP ({})", get("command")),
        "control_browser_tab" => format!("Browser tab ({})", get("action")),
        "control_browser_macro_save" => format!("Save browser macro {}", get("name")),
        "control_browser_macro_run" => format!("Run browser macro {}", get("name")),
        "lan_support" => format!("LAN support ({})", get("action")),
        "request_parent_approval" => "Request parent approval".to_string(),
        "transfer_ssh_file" => format!("Transfer SSH file ({})", get("action")),
        "manage_core" => format!("Manage core ({})", get("action")),
        "android_cli" => "Run android CLI".to_string(),
        "manage_services" => format!("Manage services ({}/{})", get("action"), get("service")),
        "control_chrome_vision" => format!("Chrome vision ({})", get("command")),
        "vision_to_code" => "Screenshot to code".to_string(),
        "screenshot" => "Capture desktop screenshot".to_string(),
        "motion_generate" | "studio_generate" => "Generate motion".to_string(),
        "motion_revise" | "studio_revise" => "Revise motion".to_string(),
        "motion_status" | "studio_status" => "Motion status".to_string(),
        "motion_upscale" | "studio_upscale" => "Upscale motion".to_string(),
        "studio_list_projects" => "List studio projects".to_string(),
        "studio_inspect_project" => "Inspect studio project".to_string(),
        "studio_edit_project" => "Edit studio project".to_string(),
        "studio_clip_edit" => "Edit studio clip".to_string(),
        "studio_desktop_focus" => "Focus studio desktop".to_string(),
        "cli_bridge" => format!("CLI bridge ({})", get("action")),
        "desktop_ui" => format!("Desktop UI ({})", get("command")),
        "pdf_edit" => format!("Edit PDF: {}", get("inputPath")),
        "pdf_split" => format!("Split PDF: {}", get("inputPath")),
        "media_inspect" => format!("Inspect media: {}", get("inputPath")),
        "media_capabilities" => "Media capabilities".to_string(),
        "media_plan" => format!("Plan media: {}", get("outputPath")),
        "media_transform" => format!("Transform media ({}): {}", get("operation"), get("inputPath")),
        "media_convert" => format!("Convert media: {}", get("outputPath")),
        "media_batch" => "Batch media jobs".to_string(),
        "selfdev_review" => format!("Selfdev review ({})", get("action")),
        "synthesize_skill" => format!("Synthesize skill: {}", get("skillName")),
        "search_pinned_knowledge" => format!("Search pinned knowledge: {}", get("query")),
        "load_pinned_session" => format!("Load pinned session: {}", get("session_path")),
        "get_skills" => format!("Get skills: {}", get("query")),
        "use_skill" => format!("Use skill: {}", get("skillName")),
        "switch_mode" => format!("Switch mode: {}", get("mode")),
        "web_search" => format!("Web search: {}", get("query")),
        "search_journal" => format!("Search journals: {}", get("query")),
        "manage_mcp" => format!("Manage MCP ({})", get("action")),
        "control_superagent_tray" => format!("Tray ({})", get("action")),
        "playwright_screenshot" => format!("Playwright screenshot: {}", get("url")),
        "list_running_chrome" => "List running Chrome".to_string(),
        "close_chrome_profile" => format!("Close Chrome profile: {}", get("profileName")),
        "close_chrome_window" => "Close Chrome window".to_string(),
        "list_chrome_profiles" => "List Chrome profiles".to_string(),
        "launch_chrome_profile" => format!("Launch Chrome profile: {}", get("profileName")),
        "kill_process" => format!("Kill process: {}", get("pid")),
        "inspect_port" => format!("Inspect port: {}", get("port")),
        "free_port" => format!("Free port: {}", get("port")),
        "find_process" => format!("Find process: {}", get("query")),
        "manage_background_process" => format!("Manage background ({})", get("action")),
        "read_tool_archive" => format!("Read tool archive: {}", get("id")),
        "call_mcp_tool" => format!("Call MCP tool: {}/{}", get("server"), get("tool")),
        "list_tools" => "List tools".to_string(),
        "define_subagent" => format!("Define subagent: {}", get("name")),
        "invoke_subagent" => format!("Invoke subagent: {}", get("typeName")),
        "manage_subagents" => format!("Manage subagents: {}", get("action")),
        "send_message" => "Send message to subagent".to_string(),
        "describe_tool" => format!(
            "Describe tools: {}",
            args.get("names")
                .and_then(|v| v.as_array())
                .map(|items| items
                    .iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(", "))
                .unwrap_or_default()
        ),
        "remember_add" => "Save memory".to_string(),
        "remember_recall" => format!("Recall memories: {}", get("query")),
        "remember_recall_multi_hop" => format!("Recall memories (multi-hop): {}", get("query")),
        "remember_list" => "List memories".to_string(),
        "remember_get" => format!("Get memory: {}", get("id")),
        "remember_forget" => format!("Delete memory: {}", get("id")),
        "remember_forget_where" => "Delete memories by filter".to_string(),
        "remember_forget_agent" => format!("Delete memories by agent: {}", get("agent")),
        "remember_clear" => "Clear memories".to_string(),
        "remember_supersede" => format!("Supersede memory: {}", get("old_id")),
        "remember_stats" => "Memory stats".to_string(),
        "remember_audit" => "Memory audit".to_string(),
        "remember_doctor" => "Memory doctor".to_string(),
        "remember_consolidate" => "Consolidate memories".to_string(),
        "remember_reflect" => "Memory maintenance".to_string(),
        other => format!("Call tool {other}"),
    }
}

fn discovery_fuzzy_score(query: &str, target: &str) -> f64 {
    let q: Vec<char> = query.trim().to_lowercase().chars().collect();
    let t: Vec<char> = target.to_lowercase().chars().collect();
    if q.is_empty() || t.is_empty() {
        return 0.0;
    }
    let mut score = 0.0f64;
    let mut ti = 0usize;
    let mut prev: Option<usize> = None;
    for ch in q.iter() {
        let Some(found) = (ti..t.len()).find(|&p| t[p] == *ch) else {
            return 0.0;
        };
        score += 10.0;
        if found == 0 {
            score += 8.0;
        } else if matches!(t[found - 1], '_' | '-' | ' ' | '.') {
            score += 6.0;
        }
        if let Some(p) = prev {
            if found == p + 1 {
                score += 4.0;
            } else {
                score -= ((found - p - 1).min(3)) as f64;
            }
        }
        prev = Some(found);
        ti = found + 1;
    }
    score += (10.0 - (t.len() as f64 - q.len() as f64) * 0.5).max(0.0);
    ((score * 10.0).round() / 10.0).max(1.0)
}

fn discovery_fuzzy_span(query: &str, target: &str) -> i64 {
    let q: Vec<char> = query.chars().collect();
    let t: Vec<char> = target.chars().collect();
    let mut cursor = 0usize;
    let mut first: i64 = -1;
    let mut last: i64 = -1;
    for ch in q {
        let Some(found) = (cursor..t.len()).find(|&p| t[p] == ch) else {
            return -1;
        };
        if first == -1 {
            first = found as i64;
        }
        last = found as i64;
        cursor = found + 1;
    }
    last - first + 1
}

fn discovery_fuzzy_name_score(token: &str, lower_name: &str) -> f64 {
    let token_len = token.chars().count();
    if token_len < 3 {
        return 0.0;
    }
    let span = discovery_fuzzy_span(token, lower_name);
    if span == -1 || span > (token_len * 2) as i64 {
        return 0.0;
    }
    discovery_fuzzy_score(token, lower_name).min(40.0)
}

fn discovery_name_token_score(token: &str, lower_name: &str, segments: &[&str]) -> f64 {
    if lower_name == token {
        100.0
    } else if segments.contains(&token) {
        90.0
    } else if lower_name.starts_with(token) {
        80.0
    } else if lower_name.contains(token) {
        70.0
    } else {
        0.0
    }
}

fn discovery_description_token_score(token: &str, desc_words: &std::collections::HashSet<&str>) -> f64 {
    if desc_words.contains(token) {
        30.0
    } else if token.len() < 4 {
        0.0
    } else if desc_words.iter().any(|w| w.starts_with(token)) {
        28.0
    } else {
        0.0
    }
}

fn discovery_query_tokens(query: &str) -> Vec<&str> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for token in query.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        if !token.is_empty() && seen.insert(token) {
            out.push(token);
        }
    }
    out
}

fn discovery_score_query(name: &str, desc: &str, query: &str) -> f64 {
    let q = query.to_lowercase().trim().to_string();
    if q.is_empty() {
        return 0.0;
    }
    let lower_name = name.to_lowercase();
    let lower_desc = desc.to_lowercase();
    let segments: Vec<&str> = lower_name
        .split(|c| c == '_' || c == '-' || c == '.')
        .filter(|s| !s.is_empty())
        .collect();
    let desc_words: std::collections::HashSet<&str> = lower_desc
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|s| !s.is_empty())
        .collect();
    let raw_tokens = discovery_query_tokens(&q);
    let owned: Vec<String> = raw_tokens
        .iter()
        .filter(|t| t.len() > 1)
        .map(|s| s.to_string())
        .collect();
    let effective: Vec<String> = if owned.is_empty() {
        vec![q.clone()]
    } else {
        owned
    };
    let mut score = if lower_name.contains(&q) || lower_desc.contains(&q) {
        20.0
    } else {
        0.0
    };
    let mut best_name_hit = 0.0f64;
    let mut matched = 0usize;
    for token in &effective {
        let name_hit = {
            let tier = discovery_name_token_score(token, &lower_name, &segments);
            if tier > 0.0 {
                tier
            } else {
                discovery_fuzzy_name_score(token, &lower_name)
            }
        };
        best_name_hit = best_name_hit.max(name_hit);
        let token_score = if name_hit > 0.0 {
            name_hit
        } else {
            discovery_description_token_score(token, &desc_words)
        };
        if token_score == 0.0 {
            continue;
        }
        matched += 1;
        score += token_score;
    }
    if matched == 0 {
        return 0.0;
    }
    if effective.len() > 1 {
        if best_name_hit == 0.0 || matched * 2 < effective.len() {
            return 0.0;
        }
        score += (matched * 10) as f64;
    }
    score
}

fn intent_synonyms(token: &str) -> &'static [&'static str] {
    match token {
        "audit" => &["inspect", "review", "search", "test", "scan", "check"],
        "inspect" => &["read", "view", "list", "search", "grep"],
        "fix" => &["edit", "patch", "replace", "write", "modify"],
        "build" => &["compile", "test", "run", "command"],
        "test" => &["run", "command", "execute", "verify"],
        "commit" => &["git", "stage", "repository"],
        "browse" => &["chrome", "browser", "cdp", "web", "vision"],
        "cdp" => &["chrome", "browser", "cdp", "vision", "web", "tab", "emulate", "cursor"],
        "chrome" => &["cdp", "browser", "web", "tab", "profile", "vision"],
        "browser" => &["chrome", "cdp", "web", "tab", "navigate", "vision"],
        "vision" => &["chrome", "cdp", "som", "visual", "ui_detr"],
        "remember" => &["memory", "history"],
        "project" => &["workspace", "file", "repository"],
        "deploy" => &["git", "ssh", "terminal", "process"],
        "plan" => &["plan", "task", "tasks", "superagent", "invoke", "schedule"],
        "orchestrate" => &["superagent", "invoke", "await", "merge", "run_task", "plan"],
        "delegate" => &["delegate", "superagent", "invoke", "cli_bridge", "chat"],
        "process" => &["process", "port", "services", "core", "inspect", "log"],
        "port" => &["port", "process", "inspect", "services"],
        "service" => &["services", "core", "process", "status"],
        "services" => &["services", "core", "process", "status"],
        "history" => &["history", "session", "delegate", "search", "sync"],
        "session" => &["session", "history", "inspect", "search"],
        "chatgpt" => &["delegate", "chat", "history", "sync"],
        "media" => &["media", "compress", "convert", "inspect", "pdf", "office"],
        "compress" => &["media", "compress", "transform"],
        "convert" => &["media", "convert", "plan", "office", "pdf"],
        "pdf" => &["pdf", "document", "media", "ocr", "verify", "sign"],
        "skill" => &["skill", "skills", "use_skill", "get_skills"],
        "mcp" => &["mcp", "core", "services", "manage"],
        "perbaiki" => &["edit", "patch", "replace", "write", "fix"],
        "ubah" => &["edit", "replace", "write", "patch"],
        "cek" => &["inspect", "read", "search", "grep", "test"],
        "cari" => &["search", "find", "grep", "glob"],
        "jalankan" => &["run", "command", "execute", "process", "run_task"],
        "uji" => &["test", "run", "verify", "command"],
        "baca" => &["read", "view", "file", "document"],
        "simpan" => &["write", "save", "memory"],
        "memori" => &["memory", "history"],
        "jelajah" => &["chrome", "browser", "cdp", "web"],
        "web" => &["browser", "chrome", "cdp", "navigate"],
        "rencana" => &["plan", "task", "tasks", "schedule", "superagent"],
        "kompres" => &["media", "compress", "transform"],
        "dokumen" => &["pdf", "document", "office", "read"],
        "proses" => &["process", "port", "services", "core"],
        "riwayat" => &["history", "session", "delegate", "search"],
        "sesi" => &["session", "history", "inspect"],
        _ => &[],
    }
}

fn discovery_rank_intent(defs: &[(String, String)], intent: &str, limit: usize) -> Vec<(String, String)> {
    let mut tokens: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for word in intent.to_lowercase().split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        if word.len() > 2 && seen.insert(word.to_string()) && tokens.len() < 16 {
            tokens.push(word.to_string());
        }
    }
    if tokens.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<(f64, (String, String))> = Vec::new();
    for (name, desc) in defs {
        let name_l = name.to_lowercase().replace(['_', '-'], " ");
        let desc_l = desc.to_lowercase();
        let mut score = 0.0f64;
        for token in &tokens {
            if name_l.split_whitespace().any(|w| w == token) {
                score += 12.0;
            } else if name_l.contains(token.as_str()) {
                score += 8.0;
            } else if desc_l.contains(token.as_str()) {
                score += 3.0;
            }
            for syn in intent_synonyms(token) {
                if name_l.contains(syn) {
                    score += 5.0;
                } else if desc_l.contains(syn) {
                    score += 1.0;
                }
            }
        }
        if score > 0.0 {
            scored.push((score, (name.clone(), desc.clone())));
        }
    }
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1 .0.cmp(&b.1 .0))
    });
    scored
        .into_iter()
        .take(limit.clamp(1, 20))
        .map(|(_, d)| d)
        .collect()
}

fn discovery_short_description(desc: &str) -> String {
    let first = desc.lines().next().unwrap_or("").trim();
    if first.chars().count() > 70 {
        let prefix: String = first.chars().take(67).collect();
        format!("{prefix}...")
    } else {
        first.to_string()
    }
}

pub(crate) fn tool_discovery_text(
    query: &str,
    intent: &str,
    limit: Option<f64>,
    include_team: bool,
) -> String {
    let schemas = tool_schemas();
    let mut defs: Vec<(String, String)> = Vec::new();
    if let Some(items) = schemas.as_array() {
        for item in items {
            let name = item
                .pointer("/function/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let desc = item
                .pointer("/function/description")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !include_team && name.starts_with("team_") {
                continue;
            }
            defs.push((name.to_string(), desc.to_string()));
        }
    }
    let raw_query = query.trim().to_lowercase();
    let intent_trimmed = intent.trim().chars().take(500).collect::<String>();
    let bounded_limit: Option<usize> = limit.and_then(|n| {
        if n.is_finite() && n > 0.0 {
            Some((n.floor() as i64).clamp(1, 20) as usize)
        } else {
            None
        }
    });
    let mut presented: Vec<(String, String)> = if !intent_trimmed.is_empty() {
        discovery_rank_intent(&defs, &intent_trimmed, bounded_limit.unwrap_or(8))
    } else if !raw_query.is_empty() {
        let mut scored: Vec<(f64, (String, String))> = defs
            .iter()
            .map(|(name, desc)| (discovery_score_query(name, desc, &raw_query), (name.clone(), desc.clone())))
            .filter(|(score, _)| *score > 0.0)
            .collect();
        scored.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.1 .0.cmp(&b.1 .0))
        });
        if let Some(n) = bounded_limit {
            scored.truncate(n);
        }
        scored.into_iter().map(|(_, d)| d).collect()
    } else {
        if let Some(n) = bounded_limit {
            defs.truncate(n);
        }
        defs
    };
    if presented.is_empty() {
        if intent_trimmed.is_empty() {
            return format!("No tools match query \"{query}\".");
        }
        return format!("No tools match intent \"{intent_trimmed}\".");
    }
    let lines: Vec<String> = presented
        .drain(..)
        .map(|(name, desc)| format!("- {name}: {}", discovery_short_description(&desc)))
        .collect();
    lines.join("\n")
}

#[allow(dead_code)]
pub(crate) fn tool_catalog_text(query: &str, include_team: bool) -> String {
    tool_discovery_text(query, "", None, include_team)
}

fn discovery_alias_target(key: &str) -> Option<&'static str> {
    Some(match key {
        "get_remote_service_status" => "get_remote_service_status",
        "get_remote_status" | "remote_status" | "remote_service_status"
        | "check_remote_services" | "get_tunnel_status" | "tunnel_status"
        | "mcp_status" | "telegram_status" => "get_remote_service_status",
        "background_process" | "run_background" | "background" | "bg_process"
        | "run_bg_process" => "run_background_process",
        "manage_background" | "kill_background" => "manage_background_process",
        "inspect_background_log" => "inspect_background_log",
        "grep_background_log" | "tail_background_log" | "search_background_log"
        | "read_background_log" | "view_background_log" => "inspect_background_log",
        "cmd" | "exec" | "shell" | "terminal" => "run_command",
        "read_file" => "read",
        "write_file" => "write_to_file",
        "edit_file" => "edit",
        "check_port" | "port_inspect" | "port_status" | "check_port_status" => "inspect_port",
        "kill_port" | "release_port" | "clear_port" => "free_port",
        "search_process" | "find_processes" | "search_processes" | "ps_search" => "find_process",
        "terminate_process" | "stop_process" => "kill_process",
        "get_tools" | "tools_list" => "list_tools",
        "get_tool" | "describe_tools" | "tools_describe" => "describe_tool",
        "cdp" | "chrome_cdp" | "emulate_device" | "set_device" | "set_viewport"
        | "drag_and_drop" | "select_option" | "select_dropdown" | "check_form"
        | "check_form_readiness" | "mock_display_media" | "mock_screen_share"
        | "bypass_screen_share" | "handle_screen_share" | "accept_screen_share"
        | "dismiss_screen_share" => "control_chrome_cdp",
        "chrome_vision" | "vision_cdp" | "cdp_vision" => "control_chrome_vision",
        "isolated_cdp" | "cdp_isolated" => "control_isolated_cdp",
        "browser_gateway" | "cdp_gateway" | "chrome_gateway" => "superagent_browser_gateway",
        _ => return None,
    })
}

fn discovery_clean_name(name: &str) -> String {
    name.trim()
        .trim_matches(|c| c == '\'' || c == '"' || c == '`')
        .to_string()
}

pub(crate) fn describe_tools_text(names: &[String], include_team: bool) -> String {
    let schemas = tool_schemas();
    let mut defs: Vec<(String, String, Value)> = Vec::new();
    if let Some(items) = schemas.as_array() {
        for item in items {
            let name = item
                .pointer("/function/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let desc = item
                .pointer("/function/description")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !include_team && name.starts_with("team_") {
                continue;
            }
            let params = item
                .pointer("/function/parameters")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            defs.push((name.to_string(), desc.to_string(), params));
        }
    }
    let find_tool = |raw: &str| -> Option<&(String, String, Value)> {
        let clean = discovery_clean_name(raw);
        if clean.is_empty() {
            return None;
        }
        if let Some(found) = defs.iter().find(|d| d.0 == clean) {
            return Some(found);
        }
        let lower = clean.to_lowercase();
        if let Some(found) = defs.iter().find(|d| d.0.to_lowercase() == lower) {
            return Some(found);
        }
        let norm = lower.replace('-', "_");
        if let Some(found) = defs
            .iter()
            .find(|d| d.0.to_lowercase().replace('-', "_") == norm)
        {
            return Some(found);
        }
        let alias = discovery_alias_target(&norm).or_else(|| discovery_alias_target(&lower))?;
        defs.iter().find(|d| d.0 == alias)
    };
    let mut out: Vec<Value> = Vec::new();
    for name in names {
        match find_tool(name) {
            Some((canonical, desc, params)) => out.push(serde_json::json!({
                "name": canonical,
                "description": desc,
                "parameters": params,
            })),
            None => {
                let lower_name = name.to_lowercase();
                let tokens: Vec<&str> = lower_name
                    .split(|c| c == '-' || c == '_' || c == ' ' || c == '\t')
                    .filter(|t| t.len() > 2)
                    .collect();
                let mut scored: Vec<(f64, String)> = defs
                    .iter()
                    .map(|(tool_name, _, _)| {
                        let t_name = tool_name.to_lowercase();
                        let f_score = discovery_fuzzy_score(name, tool_name);
                        let mut token_score = 0.0f64;
                        if t_name.contains(&lower_name) || lower_name.contains(&t_name) {
                            token_score += 50.0;
                        }
                        for token in &tokens {
                            if t_name.contains(token) {
                                token_score += 25.0;
                            }
                        }
                        (f_score.max(token_score), tool_name.clone())
                    })
                    .filter(|(score, _)| *score >= 16.0)
                    .collect();
                scored.sort_by(|a, b| {
                    b.0.partial_cmp(&a.0)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                let suggestions: Vec<String> =
                    scored.into_iter().take(3).map(|(_, name)| name).collect();
                let error = if suggestions.is_empty() {
                    format!("Unknown tool \"{name}\". Use list_tools to see all available tools.")
                } else {
                    format!(
                        "Unknown tool \"{name}\". Did you mean: {}?",
                        suggestions.join(", ")
                    )
                };
                out.push(serde_json::json!({"name": name, "error": error}));
            }
        }
    }
    serde_json::to_string_pretty(&Value::Array(out)).unwrap_or_else(|_| "[]".to_string())
}

pub(crate) fn normalize_sub_role(raw: &str) -> String {
    let lower = raw.to_lowercase();
    match lower.as_str() {
        "researcher" | "reviewer" | "software-tester" | "security-engineer" | "chrome-agent"
        | "docs-writer" | "data-analyst" | "coder" => return lower,
        "general" | "full" => return "coder".to_string(),
        _ => {}
    }
    if lower.contains("research") || lower.contains("architect") {
        "researcher".to_string()
    } else if lower.contains("review") {
        "reviewer".to_string()
    } else if lower.contains("test") {
        "software-tester".to_string()
    } else if lower.contains("security") {
        "security-engineer".to_string()
    } else if lower.contains("chrome") || lower.contains("browser") {
        "chrome-agent".to_string()
    } else if lower.contains("doc") || lower.contains("writ") {
        "docs-writer".to_string()
    } else if lower.contains("data") || lower.contains("analy") {
        "data-analyst".to_string()
    } else {
        "coder".to_string()
    }
}

pub(crate) fn resolve_sub_role(
    type_name: &str,
    toolset_arg: &str,
    base_type: &str,
    enable_write: bool,
) -> String {
    if !toolset_arg.is_empty() {
        return normalize_sub_role(toolset_arg);
    }
    if !base_type.is_empty() {
        return normalize_sub_role(base_type);
    }
    let _ = enable_write;
    normalize_sub_role(type_name)
}

pub(crate) fn role_allowed_tools(role: &str) -> Vec<String> {
    let _read_only = [
        "read_file",
        "ripgrep_search",
        "glob",
        "list_directory",
        "list_tools",
        "describe_tool",
        "ask_question",
    ];
    match role {
        "researcher" | "reviewer" | "security-engineer" | "data-analyst" | "chrome-agent" => [
            "read_file",
            "ripgrep_search",
            "glob",
            "list_directory",
            "list_tools",
            "describe_tool",
            "ask_question",
            "inspect_session",
            "search_history",
            "search_pinned_knowledge",
            "load_pinned_session",
            "get_skills",
            "use_skill",
            "switch_mode",
            "web_search",
            "git_worktree",
            "schedule",
            "inspect_port",
            "free_port",
            "find_process",
            "manage_background_process",
            "read_tool_archive",
            "search_journal",
            "manage_mcp",
            "fetch_url",
            "inspect_background_log",
            "list_mcp_tools",
            "read_shared_memory",
            "get_lock_stats",
            "generate_lock_report",
            "team_goal",
            "team_task",
            "team_status",
            "team_message",
            "team_inbox",
            "team_leave",
            "remember_recall",
            "remember_recall_multi_hop",
            "remember_list",
            "remember_get",
            "remember_stats",
            "remember_audit",
            "remember_doctor",
            "browser_runtime_status",
            "read_document",
            "pdf_inspect",
            "pdf_extract",
            "pdf_verify",
            "pdf_ocr",
            "playwright_screenshot",
            "list_running_chrome",
            "list_chrome_profiles",
            "get_active_browser_tabs",
            "chrome_extension_status",
            "manage_chrome_bookmarks",
            "extract_page_content_markdown",
            "capture_tab_fullpage_pdf",
            "get_browser_console_logs",
            "get_browser_network_logs",
            "view_background_processes",
            "get_remote_service_status",
            "get_muse_direct_chat_readiness",
            "list_chrome_extensions",
            "manage_chrome_downloads",
            "manage_chrome_history",
            "media_inspect",
            "media_capabilities",
            "media_plan",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect(),
        _ => [
            "run_command",
            "read_file",
            "write_file",
            "replace_file_content",
            "multi_replace_file_content",
            "apply_patch",
            "ripgrep_search",
            "glob",
            "list_directory",
            "git_action",
            "list_tools",
            "describe_tool",
            "ask_question",
            "inspect_session",
            "search_history",
            "search_pinned_knowledge",
            "load_pinned_session",
            "get_skills",
            "use_skill",
            "switch_mode",
            "web_search",
            "git_worktree",
            "schedule",
            "inspect_port",
            "free_port",
            "find_process",
            "manage_background_process",
            "read_tool_archive",
            "search_journal",
            "manage_mcp",
            "fetch_url",
            "run_background_process",
            "inspect_background_log",
            "kill_process",
            "list_mcp_tools",
            "call_mcp_tool",
            "present_plan",
            "save_shared_memory",
            "read_shared_memory",
            "unlock_file",
            "get_lock_stats",
            "resolve_lock_conflict",
            "generate_lock_report",
            "team_create",
            "team_goal",
            "team_task",
            "team_status",
            "team_message",
            "team_inbox",
            "team_leave",
            "team_close",
            "team_pause",
            "team_resume",
            "team_start",
            "remember_add",
            "remember_recall",
            "remember_recall_multi_hop",
            "remember_list",
            "remember_get",
            "remember_forget",
            "remember_forget_where",
            "remember_forget_agent",
            "remember_clear",
            "remember_supersede",
            "remember_stats",
            "remember_audit",
            "remember_doctor",
            "remember_consolidate",
            "remember_reflect",
            "kill_background_process",
            "view_background_processes",
            "get_remote_service_status",
            "get_muse_direct_chat_readiness",
            "plugin_scaffold",
            "plugin_validate",
            "plugin_test",
            "plugin_diff",
            "plugin_enable",
            "request_human_takeover",
            "takeover_status",
            "return_to_agent",
            "list_chrome_extensions",
            "manage_chrome_downloads",
            "manage_chrome_history",
            "run_headless_browser",
            "simulate_virtual_cursor",
            "control_isolated_cdp",
            "control_browser_tab",
            "control_browser_macro_save",
            "control_browser_macro_run",
            "lan_support",
            "request_parent_approval",
            "transfer_ssh_file",
            "manage_core",
            "android_cli",
            "manage_services",
            "control_chrome_vision",
            "vision_to_code",
            "screenshot",
            "motion_generate",
            "studio_generate",
            "motion_revise",
            "studio_revise",
            "motion_status",
            "studio_status",
            "motion_upscale",
            "studio_upscale",
            "studio_list_projects",
            "studio_inspect_project",
            "studio_edit_project",
            "studio_clip_edit",
            "studio_desktop_focus",
            "cli_bridge",
            "desktop_ui",
            "read",
            "write",
            "edit",
            "grep",
            "bash",
            "write_to_file",
            "browser_runtime_status",
            "control_chrome_cdp",
            "read_document",
            "office_cli",
            "pdf_inspect",
            "pdf_extract",
            "pdf_verify",
            "pdf_render",
            "pdf_ocr",
            "playwright_screenshot",
            "list_running_chrome",
            "close_chrome_profile",
            "close_chrome_window",
            "list_chrome_profiles",
            "launch_chrome_profile",
            "pdf_redact_raster",
            "pdf_sign",
            "pdf_verify_signature",
            "pdf_edit_vector_exact",
            "pdf_ocr_searchable",
            "get_active_browser_tabs",
            "chrome_extension_status",
            "manage_chrome_bookmarks",
            "stop_browser_runtime",
            "extract_page_content_markdown",
            "capture_tab_fullpage_pdf",
            "manage_browser_cookies_storage",
            "set_browser_emulation",
            "set_network_conditions",
            "get_browser_console_logs",
            "get_browser_network_logs",
            "pdf_edit",
            "pdf_split",
            "media_inspect",
            "media_capabilities",
            "media_plan",
            "media_transform",
            "media_convert",
            "media_batch",
            "selfdev_review",
            "synthesize_skill",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect(),
    }
}

#[cfg(test)]
mod team_gating_tests {
    use super::{describe_tools_text, tool_catalog_text};

    #[test]
    fn team_tools_are_hidden_from_discovery_when_disabled() {
        let disabled = tool_catalog_text("team", false);
        assert!(!disabled.contains("- team_"), "{disabled}");
        let enabled = tool_catalog_text("team", true);
        assert!(enabled.contains("- team_create:"), "{enabled}");

        let names = vec!["team_create".to_string()];
        let described = describe_tools_text(&names, false);
        let parsed: serde_json::Value = serde_json::from_str(&described).unwrap();
        assert!(
            parsed[0]["error"]
                .as_str()
                .unwrap_or("")
                .starts_with("Unknown tool \"team_create\"."),
            "{described}"
        );
        assert!(!described.contains("\"parameters\""), "{described}");
        let described_enabled = describe_tools_text(&names, true);
        assert!(described_enabled.contains("\"parameters\""), "{described_enabled}");
    }
}

#[cfg(test)]
mod discovery_ranking_tests {
    use super::{describe_tools_text, tool_discovery_text};

    #[test]
    fn query_ranking_prefers_name_matches_and_respects_limit() {
        let git = tool_discovery_text("git", "", None, false);
        let first = git.lines().next().unwrap_or("");
        assert!(first.starts_with("- git_action:"), "{git}");
        let limited = tool_discovery_text("", "", Some(3.0), false);
        assert_eq!(limited.lines().count(), 3, "{limited}");
        let no = tool_discovery_text("zzzzzz", "", None, false);
        assert_eq!(no, "No tools match query \"zzzzzz\".");
    }

    #[test]
    fn intent_ranking_uses_synonyms_and_default_limit() {
        let commit = tool_discovery_text("", "commit changes", None, false);
        assert!(commit.contains("- git_action:"), "{commit}");
        assert!(commit.lines().count() <= 8, "{commit}");
        let no = tool_discovery_text("", "qzxqzx", None, false);
        assert!(no.starts_with("No tools match intent"), "{no}");
    }

    #[test]
    fn describe_tool_resolves_aliases_and_suggests_unknown_names() {
        let names = vec!["get_tools".to_string(), "Git_Action".to_string()];
        let described = describe_tools_text(&names, false);
        let parsed: serde_json::Value = serde_json::from_str(&described).unwrap();
        assert_eq!(parsed[0]["name"], "list_tools", "{described}");
        assert_eq!(parsed[1]["name"], "git_action", "{described}");
        assert!(parsed[0].get("parameters").is_some(), "{described}");
        let unknown = describe_tools_text(&["git_acton".to_string()], false);
        let parsed: serde_json::Value = serde_json::from_str(&unknown).unwrap();
        let error = parsed[0]["error"].as_str().unwrap_or("");
        assert!(error.contains("Did you mean:") && error.contains("git_action"), "{unknown}");
    }
}
