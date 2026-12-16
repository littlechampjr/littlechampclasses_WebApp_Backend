import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";

/**
 * LiveKit carries audio/video and fans out class events. It works the same against LiveKit Cloud
 * or a self-hosted server on AWS: only these three variables change.
 */
const url = process.env.LIVEKIT_URL?.trim() ?? "";
const apiKey = process.env.LIVEKIT_API_KEY?.trim() ?? "";
const apiSecret = process.env.LIVEKIT_API_SECRET?.trim() ?? "";

export const LIVEKIT_TOPIC = "class";

export class LiveNotConfiguredError extends Error {
  constructor() {
    super("Live classes are not configured. Set LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET.");
  }
}

function assertConfigured(): void {
  if (!url || !apiKey || !apiSecret) throw new LiveNotConfiguredError();
}

export function livekitClientUrl(): string {
  assertConfigured();
  return url;
}

let client: RoomServiceClient | null = null;
export function rooms(): RoomServiceClient {
  assertConfigured();
  client ??= new RoomServiceClient(url.replace(/^ws/, "http"), apiKey, apiSecret);
  return client;
}

export function roomName(sessionId: string): string {
  return `class_${sessionId}`;
}

export type LiveRole = "teacher" | "student";

/**
 * Nobody gets `canPublishData`: every chat/hand/poll event goes through our API first, so clients
 * cannot forge events and moderation always applies.
 */
export async function mintToken(params: {
  sessionId: string;
  identity: string;
  name: string;
  role: LiveRole;
  canSpeak: boolean;
  ttlSeconds: number;
}): Promise<string> {
  assertConfigured();
  const at = new AccessToken(apiKey, apiSecret, {
    identity: params.identity,
    name: params.name,
    metadata: JSON.stringify({ role: params.role }),
    ttl: params.ttlSeconds,
  });
  at.addGrant({
    roomJoin: true,
    room: roomName(params.sessionId),
    canSubscribe: true,
    canPublishData: false,
    ...(params.role === "teacher"
      ? { canPublish: true }
      : { canPublish: params.canSpeak, canPublishSources: [TrackSource.MICROPHONE] }),
  });
  return at.toJwt();
}

/** Lets a student unmute (or takes the mic back). Students can only ever publish a microphone. */
export async function setStudentCanSpeak(sessionId: string, userId: string, canSpeak: boolean): Promise<void> {
  await rooms().updateParticipant(roomName(sessionId), userId, {
    permission: {
      canSubscribe: true,
      canPublish: canSpeak,
      canPublishData: false,
      canPublishSources: [TrackSource.MICROPHONE],
    },
  });
}
