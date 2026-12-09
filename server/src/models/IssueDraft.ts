import { Schema, type InferSchemaType } from 'mongoose';
import { connectionFor } from '../db/stores.js';

/*
 * A Jira issue the AI is preparing from the conversation (agent/src/jira/flow.ts writes drafts; the server creates
 * them in Jira). It stays a draft until a participant approves it; creation is idempotent (one draft → at most one
 * Jira issue). Attachments live in `issue_attachments` until they are uploaded to Jira.
 */

export const ISSUE_STATUSES = ['drafting', 'ready', 'creating', 'created', 'applying', 'applied', 'cancelled', 'failed'] as const;

const AttachmentRef = new Schema(
  {
    id: { type: String, required: true },
    kind: { type: String, enum: ['screenshot', 'recording', 'file'], required: true },
    name: { type: String, required: true },
    mime: { type: String, required: true },
    size: { type: Number, default: 0 },
    /** pending = recording still running/processing; ready = can be uploaded; uploaded = attached in Jira. */
    status: { type: String, enum: ['pending', 'ready', 'uploading', 'uploaded', 'failed'], default: 'ready' },
    /** Upload attempts (a file that keeps failing is marked failed, not retried forever). */
    attempts: { type: Number, default: 0 },
    recordingId: String,
    addedBy: String,
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

const IssueDraftSchema = new Schema(
  {
    meetingCode: { type: String, required: true, index: true },
    sessionId: { type: String, required: true, index: true },
    hostId: { type: String, required: true },
    requestedBy: { identity: String, name: String, userId: String },
    type: { type: String, enum: ['bug', 'story', 'task'], required: true },
    status: { type: String, enum: ISSUE_STATUSES, default: 'drafting' },
    fields: { type: Schema.Types.Mixed, default: {} },
    /** Mandatory information still missing (as judged by the AI; the server re-checks the essentials). */
    missing: { type: [String], default: [] },
    evidence: {
      decision: { type: String, enum: ['undecided', 'none', 'later', 'collecting', 'collected'], default: 'undecided' },
      attachments: { type: [AttachmentRef], default: [] },
    },
    /** A likely duplicate the participants were told about. */
    duplicateOf: { key: String, url: String, summary: String },
    /** linked: earlier issues the new one was linked to ("relates to"), once each. */
    jira: { key: String, id: String, url: String, linked: { type: [String], default: undefined } },
    /** Earlier issues the server found for "link it to …" (only these may be linked – never an invented key). */
    relatedCandidates: { type: [Schema.Types.Mixed], default: [] },
    /** What the Jira project still requires before this can be created (asked for, with the options Jira has). */
    jiraRequires: { type: [Schema.Types.Mixed], default: [] },
    /** Links that could not be made, with the reason (told to the participants; retried on the next approval). */
    linkProblems: { type: [Schema.Types.Mixed], default: [] },
    error: String,
    approvedBy: String,
    /** The approval that created / applied it: account, how (app / chat / voice), and the preview it covered. */
    approval: { userId: String, via: String, previewHash: String, at: Date },
    /** The preview last read out in the meeting (draftHash of the draft at that moment). */
    preview: { hash: String, at: Date },
    // ---------- editing an existing Jira issue ----------
    /** create = a new issue; edit = change an existing one (only the requested fields). */
    mode: { type: String, enum: ['create', 'edit'], default: 'create' },
    /** Issues the instruction may mean (several → the participants choose before anything changes). */
    candidates: { type: [Schema.Types.Mixed], default: [] },
    /** The issue being edited, and what it looked like when loaded (for the before → after preview). */
    target: { key: String, id: String, url: String, summary: String },
    original: { type: Schema.Types.Mixed, default: null },
    /** Requested field changes: summary, priority, labels, assignee, description (intro) and description sections. */
    changes: { type: Schema.Types.Mixed, default: {} },
    /** Link changes in the description – separate from attachments. */
    linkOps: { type: [Schema.Types.Mixed], default: [] },
    /** Attachment changes: add (a file collected in this draft), remove / replace (an existing Jira attachment). */
    attachmentOps: { type: [Schema.Types.Mixed], default: [] },
    /** Edit mode: the existing Jira attachment the next collected file replaces (after confirmation). */
    pendingReplace: String,
    /** Edit mode: what could not be matched in Jira (unknown person/version, several matches) – asked before saving. */
    problems: { type: [Schema.Types.Mixed], default: [] },
    /** Edit mode: steps already done in Jira (fields saved, version created, transition, comment) – never twice. */
    progress: { type: Schema.Types.Mixed, default: {} },
    /** Edit mode: the issue as Jira holds it after the change. */
    result: { type: Schema.Types.Mixed, default: null },
    appliedAt: Date,
  },
  { collection: 'issue_drafts', timestamps: true },
);

export type IssueDraft = InferSchemaType<typeof IssueDraftSchema> & { _id: unknown };
export const IssueDraftModel = connectionFor('issue_drafts').model('IssueDraft', IssueDraftSchema);

/** Binary evidence until it is uploaded (Mongo documents are limited to 16 MB; we cap well below). */
const IssueAttachmentSchema = new Schema(
  {
    _id: { type: String },
    draftId: { type: String, required: true, index: true },
    meetingCode: { type: String, required: true },
    name: String,
    mime: String,
    size: Number,
    data: Buffer,
  },
  { collection: 'issue_attachments', timestamps: true },
);
export const IssueAttachmentModel = connectionFor('issue_attachments').model('IssueAttachment', IssueAttachmentSchema);

/** Largest attachment kept or uploaded. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
