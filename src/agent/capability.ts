import type { AccessMode } from '../config/permissions';
import type { AgentKind, ProfileConfig } from '../config/profile-schema';
import { BRIDGE_SYSTEM_PROMPT } from './bridge-system-prompt';

export type AgentCapabilityId = AgentKind;
export type AgentSessionKind = 'claude-session' | 'codex-thread' | 'chatpage-task';
export type PromptInjectionMode = 'append-system-prompt' | 'stdin-prefix' | 'none';

export interface AgentCapability<Id extends AgentCapabilityId = AgentCapabilityId> {
  agentId: Id;
  sessionKind: AgentSessionKind;
  promptInjection: PromptInjectionMode;
  systemPrompt: string;
  supportsNativeHistory: boolean;
  callback: {
    marker: '__bridge_cb';
    legacyMarkers: string[];
  };
  permissions: {
    maxAccess: AccessMode;
  };
}

export function claudeCapability(profile?: Pick<ProfileConfig, 'permissions'>): AgentCapability<'claude'> {
  const maxAccess = profile?.permissions.maxAccess ?? 'full';
  return {
    agentId: 'claude',
    sessionKind: 'claude-session',
    promptInjection: 'append-system-prompt',
    systemPrompt: BRIDGE_SYSTEM_PROMPT,
    supportsNativeHistory: true,
    callback: {
      marker: '__bridge_cb',
      legacyMarkers: ['__claude_cb'],
    },
    permissions: {
      maxAccess,
    },
  };
}

export function codexCapability(profile: Pick<ProfileConfig, 'permissions'>): AgentCapability<'codex'> {
  const maxAccess = profile.permissions.maxAccess;
  return {
    agentId: 'codex',
    sessionKind: 'codex-thread',
    promptInjection: 'stdin-prefix',
    systemPrompt: BRIDGE_SYSTEM_PROMPT,
    supportsNativeHistory: false,
    callback: {
      marker: '__bridge_cb',
      legacyMarkers: [],
    },
    permissions: {
      maxAccess,
    },
  };
}

export function capabilityForProfile(profile: Pick<ProfileConfig, 'agentKind' | 'permissions'>): AgentCapability {
  switch (profile.agentKind) {
    case 'claude':
      return claudeCapability(profile);
    case 'codex':
      return codexCapability(profile);
    case 'chatpage':
      return {
        agentId: 'chatpage',
        sessionKind: 'chatpage-task',
        promptInjection: 'none',
        systemPrompt: '',
        supportsNativeHistory: false,
        callback: { marker: '__bridge_cb', legacyMarkers: [] },
        permissions: { maxAccess: 'read-only' },
      };
  }
}
