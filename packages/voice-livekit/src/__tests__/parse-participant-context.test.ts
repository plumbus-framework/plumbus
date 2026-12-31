import { describe, expect, it } from 'vitest';
import {
  buildBrainInputFromParticipantContext,
  parseLiveKitParticipantContext,
} from '../runtime/parse-participant-context.js';

describe('parseLiveKitParticipantContext', () => {
  it('reads trusted session fields from participant metadata', () => {
    const context = parseLiveKitParticipantContext({
      roomName: 'session-123',
      participantIdentity: 'lk-participant',
      participantMetadata: JSON.stringify({
        projectId: 'project-1',
        sessionId: 'session-123',
        language: 'he',
        userId: 'user-9',
        tenantId: 'tenant-1',
      }),
    });

    expect(context).toMatchObject({
      projectId: 'project-1',
      sessionId: 'session-123',
      language: 'he',
      userId: 'user-9',
      tenantId: 'tenant-1',
    });
    expect(buildBrainInputFromParticipantContext(context)).toEqual({
      projectId: 'project-1',
      sessionId: 'session-123',
      language: 'he',
    });
  });

  it('falls back to the room name when metadata omits sessionId', () => {
    const context = parseLiveKitParticipantContext({
      roomName: 'room-only',
      participantAttributes: { tenantId: 'tenant-9' },
      participantIdentity: 'lk-participant',
    });

    expect(context.tenantId).toBe('tenant-9');
    expect(context.sessionId).toBe('room-only');
    expect(context.userId).toBe('lk-participant');
  });
});
