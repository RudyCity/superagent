import { describe, expect, it } from 'vitest';
import {
  isStudioAgentSessionId,
  resolveStudioAgentProfile,
  validateStudioAgentSessionRequest,
} from '../src/core/studio/studioAgentProfile';
import { studioChatToolset, superagentToolset } from '../src/core/tools/toolsets';
import { STUDIO_AGENT_SYSTEM_PROMPT } from '../src/core/prompts';

const STUDIO_TOOL_NAMES = [
  'studio_generate',
  'studio_revise',
  'studio_status',
  'studio_upscale',
  'studio_list_projects',
  'studio_inspect_project',
  'studio_edit_project',
  'studio_clip_edit',
  'studio_desktop_focus',
];

describe('Studio agent profile', () => {
  it('resolves only the dedicated studio profile', () => {
    expect(resolveStudioAgentProfile('studio')).toBe('studio');
    expect(resolveStudioAgentProfile(' STUDIO ')).toBe('studio');
    expect(resolveStudioAgentProfile('single')).toBeUndefined();
    expect(resolveStudioAgentProfile('')).toBeUndefined();
    expect(resolveStudioAgentProfile(undefined)).toBeUndefined();
  });

  it('requires a studio-prefixed session id and rejects foreign ids', () => {
    expect(isStudioAgentSessionId('studio-8f14e45f-ceea')).toBe(true);
    expect(isStudioAgentSessionId('sess_123')).toBe(false);
    expect(isStudioAgentSessionId('studio-')).toBe(false);
    expect(validateStudioAgentSessionRequest('studio', 'studio-8f14e45f-ceea')).toBeNull();
    expect(validateStudioAgentSessionRequest('studio', 'chat-1234567')).toMatch(/studio-/);
    expect(validateStudioAgentSessionRequest(undefined, 'chat-1234567')).toBeNull();
  });

  it('ships exactly the Studio tool family, leaving the general chat untouched', () => {
    expect(studioChatToolset.map(tool => tool.name)).toEqual(STUDIO_TOOL_NAMES);
    expect(studioChatToolset.every(tool => tool.name.startsWith('studio_'))).toBe(true);

    const general = superagentToolset.map(tool => tool.name);
    expect(general).toContain('run_command');
    expect(general).toContain('write_to_file');
    expect(general).toContain('studio_edit_project');
  });

  it('keeps the editor prompt on the canonical revisioned workflow', () => {
    expect(STUDIO_AGENT_SYSTEM_PROMPT).toContain('studio_inspect_project');
    expect(STUDIO_AGENT_SYSTEM_PROMPT).toContain('expectedRevision');
    expect(STUDIO_AGENT_SYSTEM_PROMPT).toContain('studio_clip_edit');
    expect(STUDIO_AGENT_SYSTEM_PROMPT).toContain('studio_desktop_focus');
    expect(STUDIO_AGENT_SYSTEM_PROMPT).toMatch(/no shell/i);
    expect(STUDIO_AGENT_SYSTEM_PROMPT.length).toBeLessThan(5000);
  });
});
