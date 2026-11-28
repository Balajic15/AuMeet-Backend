import { Schema, type InferSchemaType } from 'mongoose';
import { connectionFor } from '../db/stores.js';

/*
 * An external MongoDB database a user connects so the AI can draw on it (project records, tickets, CRM, docs …),
 * queried in place (federated) and – only when enabled per collection – synced into AuMeet's memory store.
 * The connection string is encrypted (services/secrets.ts) and never leaves the server: not in API responses,
 * logs or AI prompts. Who may use a source: its owner, plus the emails / email domains the owner lists.
 */

export const PROVIDERS = ['atlas_aws', 'atlas_azure', 'atlas_gcp', 'self_hosted', 'other'] as const;
export const SOURCE_STATUS = ['untested', 'healthy', 'degraded', 'unavailable', 'auth_failed'] as const;

const SourceCollectionSchema = new Schema(
  {
    name: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    /** What is in it, for the AI to decide when to look ("Jira tickets of the web team"). */
    description: { type: String, default: '' },
    /** Fields searched and shown as the record's text. */
    textFields: { type: [String], default: [] },
    titleField: { type: String, default: '' },
    /** When the record was created/changed (sorting, "what is newest", incremental sync). */
    timeField: { type: String, default: '' },
    /** Copy records into AuMeet's memory (semantic search) instead of only querying in place. */
    sync: { type: Boolean, default: false },
    lastSyncValue: { type: Schema.Types.Mixed, default: null },
    lastSyncAt: { type: Date, default: null },
    syncedCount: { type: Number, default: 0 },
  },
  { _id: false },
);

const DataSourceSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    provider: { type: String, enum: PROVIDERS, default: 'other' },
    /** Host(s) only, for display (no credentials). */
    clusterHost: { type: String, default: '' },
    dbName: { type: String, required: true },
    /** Encrypted { uri, fallbackUris[] }. */
    secret: { type: String, required: true },
    /** What this database holds, for the AI to pick it. */
    purpose: { type: String, default: '', maxlength: 1000 },
    collections: { type: [SourceCollectionSchema], default: [] },
    /**
     * Organisation isolation inside a shared (multi-tenant) database: only records whose `orgField` equals
     * `orgValue` are ever read. Required to be set together.
     */
    orgField: { type: String, default: '' },
    orgValue: { type: String, default: '' },
    access: {
      emails: { type: [String], default: [] },
      domains: { type: [String], default: [] },
    },
    enabled: { type: Boolean, default: true },
    /** Whether the credentials can only read (checked on test). */
    readOnly: { type: Boolean, default: null },
    status: { type: String, enum: SOURCE_STATUS, default: 'untested' },
    health: {
      checkedAt: { type: Date, default: null },
      latencyMs: { type: Number, default: null },
      error: { type: String, default: '' },
      failures: { type: Number, default: 0 },
      /** Skipped by queries until then (after repeated failures). */
      coolUntil: { type: Date, default: null },
    },
  },
  { collection: 'data_sources', timestamps: true },
);

export type DataSource = InferSchemaType<typeof DataSourceSchema> & { _id: unknown };
export const DataSourceModel = connectionFor('data_sources').model('DataSource', DataSourceSchema);

/** A record synced from a source into the memory store (only for collections with sync on). */
const ExternalRecordSchema = new Schema(
  {
    sourceId: { type: String, required: true, index: true },
    collectionName: { type: String, required: true },
    recordId: { type: String, required: true },
    title: { type: String, default: '' },
    text: { type: String, required: true },
    timestamp: { type: Date, default: null },
    org: { type: String, default: '' },
    embedding: { type: [Number], default: [] },
    hash: { type: String, required: true },
  },
  { collection: 'external_records', timestamps: true },
);
ExternalRecordSchema.index({ sourceId: 1, collectionName: 1, recordId: 1 }, { unique: true });
export const ExternalRecordModel = connectionFor('external_records').model('ExternalRecord', ExternalRecordSchema);
