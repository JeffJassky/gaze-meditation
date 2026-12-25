import crypto from 'node:crypto';
import { Schema, model, Types, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { SESSION_STATUS, SESSION_VISIBILITY, SESSION_AUDIENCE, VOICE_ORIGIN, VOICE_STRUCTURE } from '@shared/constants/session.js';

// Re-export so existing server imports keep working.
export { SESSION_STATUS, SESSION_VISIBILITY, SESSION_AUDIENCE, VOICE_ORIGIN, VOICE_STRUCTURE };

/**
 * Sessions are stored as a single document with an embedded `scenes` array.
 *
 * Why embedded?
 *   - Scenes are always loaded/edited together with their session.
 *   - The block editor mutates the full scene array on save (reorders, paste-imports, etc).
 *   - Mongo's 16MB doc cap is comfortably larger than any realistic session payload.
 *
 * Why `Schema.Types.Mixed` for `scene.config`?
 *   - The block editor needs to evolve (new visual/audio/behavior block types, new settings)
 *     without a schema migration each time.
 *   - We still enforce `id`, `type`, and `label` at the top of the subdoc so the editor has
 *     stable keys for drag/drop, undo, and reordering.
 *   - Callers must `markModified('scenes')` when mutating nested `config` fields in-place;
 *     replacing the whole `scenes` array (which is how the editor will save) is fine.
 */

// --- Constants ----------------------------------------------------------------

import { ASSET_KINDS } from '@shared/constants/assets.js';
export { ASSET_KINDS };

// --- Asset subdocument --------------------------------------------------------

/**
 * An asset uploaded by the session author. The `key` is the S3 object key returned
 * by POST /uploads/sign. Scenes reference assets by `id` (not raw URL) so that a
 * re-upload under a new key doesn't break scene wiring.
 */
const assetSchema = new Schema(
  {
    id: { type: String, default: () => crypto.randomUUID() },
    kind: { type: String, enum: ASSET_KINDS, required: true },
    key: { type: String, required: true },
    label: { type: String, default: '' },
    contentType: { type: String, default: '' },
    size: { type: Number, default: 0 },
    meta: { type: Schema.Types.Mixed, default: {} },
  },
  { _id: false },
);

// --- Scene subdocument --------------------------------------------------------

const sceneSchema = new Schema(
  {
    // Stable client-generated id (UUID). Used by the editor for drag/drop, undo,
    // targeting a scene for patch updates, and for scene-level branching/jumps.
    id: { type: String, required: true, default: () => crypto.randomUUID() },
    // e.g. 'scene', 'form', 'intro', 'outro' — free-form string so the editor can
    // introduce new block types without a schema change.
    type: { type: String, required: true, default: 'scene' },
    // Editor-facing display name; does not affect runtime behavior.
    label: { type: String, default: '' },
    // The full scene payload: text, voice, audio, behavior suggestions, theme, etc.
    // Shape tracks the client-side SceneConfig interface and may evolve freely.
    config: { type: Schema.Types.Mixed, default: {} },
    // Time range within the session's master audio track (seconds).
    // Present when voiceStructure === 'session' and the user has aligned scenes.
    region: { type: Schema.Types.Mixed, default: undefined },
  },
  // Keep empty objects: the player and editor read `config` on every scene.
  { _id: false, minimize: false },
);

// --- Session --------------------------------------------------------

const sessionSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    // URL-safe handle, unique per owner so two users can both have /sessions/morning.
    slug: { type: String, required: true, trim: true, lowercase: true },

    title: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: '', maxlength: 4000 },

    status: { type: String, enum: SESSION_STATUS, default: 'draft', index: true },
    visibility: { type: String, enum: SESSION_VISIBILITY, default: 'private', index: true },
    publishedAt: { type: Date, default: null },

    // Categorization
    audience: { type: String, enum: SESSION_AUDIENCE, default: 'unspecified', index: true },
    tags: { type: [String], default: [], index: true },
    isAdult: { type: Boolean, default: false, index: true },

    // Presentation defaults (session-level; individual scenes may override)
    theme: { type: Schema.Types.Mixed, default: {} },
    coverAssetId: { type: String, default: null },

    // Session-level audio config (music track, binaural base, soundboard samples, etc).
    // Kept Mixed so the editor can add new fields without migrations.
    audio: { type: Schema.Types.Mixed, default: {} },

    // Session-level haptics config (patterns, master intensity, behavior responses).
    // Kept Mixed for the same reason as audio.
    haptics: { type: Schema.Types.Mixed, default: undefined },

    // Default ElevenLabs voice id for this session's spoken text.
    // Individual scenes may override via scene.config.elevenlabsVoiceId.
    elevenlabsVoiceId: { type: String, default: null },

    // Voice configuration — two orthogonal axes:
    //   voiceOrigin:    who produced the audio (human recording vs AI-generated)
    //   voiceStructure: how the audio is segmented (one file per session vs per scene)
    voiceOrigin: { type: String, enum: [...VOICE_ORIGIN, null], default: null },
    voiceStructure: { type: String, enum: [...VOICE_STRUCTURE, null], default: null },

    // Pre-recorded master audio track (used when voiceStructure === 'session').
    // Scenes align to time ranges within this single recording.
    masterAudio: { type: Schema.Types.Mixed, default: undefined },

    // All file assets the session references. Scenes link to these by asset.id.
    assets: { type: [assetSchema], default: [] },

    // Ordered scene list.
    scenes: { type: [sceneSchema], default: [] },

    // Freeform extension point for future editor features (e.g. per-session
    // flags, experiment configs) without touching the schema.
    settings: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, minimize: false },
);

// Per-owner slug uniqueness. Two owners can reuse the same slug.
sessionSchema.index({ owner: 1, slug: 1 }, { unique: true });
// Public discovery listings — filter by status+visibility, sort by publishedAt.
sessionSchema.index({ status: 1, visibility: 1, publishedAt: -1 });
// Full-text search across title/description/tags for the public catalog.
sessionSchema.index(
  { title: 'text', description: 'text', tags: 'text' },
  { weights: { title: 10, tags: 5, description: 1 } },
);

export type SessionDoc = HydratedDocument<InferSchemaType<typeof sessionSchema>>;
export const Session = model<SessionDoc>('Session', sessionSchema);

// --- Helpers --------------------------------------------------------

/**
 * The files a session actually uses, as opposed to everything in its asset
 * drawer. Config blobs are free-form, so any string in them that names an asset
 * (by key or by id) counts as a reference.
 */
export function referencedMedia(s: SessionDoc): { keys: Set<string>; assets: SessionDoc['assets'] } {
  const strings = new Set<string>();
  JSON.stringify(
    [s.audio, s.masterAudio, s.theme, s.settings, s.scenes, s.coverAssetId],
    (_k, v) => {
      if (typeof v === 'string') strings.add(v.replace(/^\/+/, ''));
      return v;
    },
  );
  const assets = s.assets.filter(
    (a) => strings.has(a.key) || strings.has(a.id),
  ) as unknown as SessionDoc['assets'];
  const keys = new Set([...strings].filter((v) => v.startsWith('u/')));
  for (const a of assets) keys.add(a.key);
  return { keys, assets };
}

/**
 * Hashes of the lines a session speaks. AI narration is stored by the SHA-256 of
 * its text (`meta.voiceHash`), so sessions never name those files directly.
 * Must match the player: arrays joined with a space, no trimming.
 */
export function spokenHashes(s: SessionDoc): Set<string> {
  const hashes = new Set<string>();
  for (const scene of s.scenes) {
    const voice: unknown = (scene.config as { voice?: unknown } | undefined)?.voice;
    const text = Array.isArray(voice) ? voice.join(' ') : voice;
    if (typeof text !== 'string' || !text.trim()) continue;
    hashes.add(crypto.createHash('sha256').update(text).digest('hex'));
  }
  return hashes;
}

/**
 * Projection of a session for API responses. The owner sees the whole asset
 * drawer; everyone else sees only the files the session uses.
 */
export function publicSession(s: SessionDoc, viewerId: string | null) {
  const isOwner = !!viewerId && String(s.owner) === viewerId;
  return {
    id: s.id,
    owner: s.owner instanceof Types.ObjectId ? s.owner.toString() : s.owner,
    slug: s.slug,
    title: s.title,
    description: s.description,
    status: s.status,
    visibility: s.visibility,
    publishedAt: s.publishedAt,
    audience: s.audience,
    tags: s.tags,
    isAdult: s.isAdult,
    theme: s.theme,
    coverAssetId: s.coverAssetId,
    audio: s.audio,
    haptics: s.haptics,
    elevenlabsVoiceId: s.elevenlabsVoiceId,
    voiceOrigin: s.voiceOrigin,
    voiceStructure: s.voiceStructure,
    masterAudio: s.masterAudio,
    assets: isOwner ? s.assets : referencedMedia(s).assets,
    scenes: s.scenes,
    settings: s.settings,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}
