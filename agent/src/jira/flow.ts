import { ObjectId, type Db } from 'mongodb';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { StructuredCall } from '../gemini.js';
import { renderScreen, type ScreenState } from '../screen/vision.js';
import { formatUtterances, type Utterance } from '../transcript.js';
import { fence, UNTRUSTED_RULES } from '../untrusted.js';
import type { InternalPost } from './server.js';
import { draftHash } from './draftHash.js';

/*
 * Conversational Jira issues. A participant asks ("create a Jira bug for this"); from then on every line goes through
 * a focused model step that sees the conversation, the shared screen, the current draft and the issues this meeting
 * already has, and decides the next move: fill the draft from what was said, ask for what is still missing (never what
 * was already answered), handle evidence (screenshot / recording / none / later / uploaded files), show the preview,
 * and create the issue only after an explicit approval. The draft lives in `issue_drafts` (shown live in the meeting
 * panel); the server creates it in Jira exactly once.
 */

const S = z.string();
export const IssueFields = z.object({
  summary: S.describe('Short, specific title ("Login button does nothing on staging (TypeError in login.js)")'),
  description: S.describe('What this is about, in a few sentences'),
  priority: S.describe('highest/high/medium/low/lowest as said or clearly implied, else ""'),
  severity: S.describe('For bugs: critical/major/minor/trivial as said or implied, else ""'),
  component: S.describe('Affected component/area if named, else ""'),
  environment: S.describe('For bugs: where it happens (URL, app version, browser, device, staging/prod), else ""'),
  assignee: S.describe('Person to assign, if someone was named, else ""'),
  labels: z.array(S),
  acceptanceCriteria: z.array(S).describe('For stories/tasks: testable conditions'),
  stepsToReproduce: z.array(S).describe('For bugs: numbered steps'),
  expected: S.describe('For bugs: what should happen'),
  actual: S.describe('For bugs: what actually happens'),
  userRole: S.describe('For stories: who ("a returning customer")'),
  goal: S.describe('For stories: what they want to do'),
  benefit: S.describe('For stories: why it matters (business value)'),
  affectedVersions: z.array(S).describe('Version(s) where the problem happens, as said ("it happens in 2.4"); [] when not said'),
  fixVersions: z.array(S).describe('Version(s) it should be fixed in, as said; [] when not said'),
});
export type IssueFields = z.infer<typeof IssueFields>;

/** Description sections an edit can replace (server/src/integrations/jiraIssues.ts DESCRIPTION_SECTIONS). */
export const SECTIONS = ['stepsToReproduce', 'expected', 'actual', 'environment', 'severity', 'acceptanceCriteria'] as const;

const ListChange = z.object({
  op: z.enum(['', 'set', 'add', 'remove']).describe('"" = unchanged; set = replace the list; add / remove = only these names'),
  names: z.array(S).describe('Names as said or as listed in projectVersions ("the next version" -> the earliest unreleased version)'),
});

export const IssueFlowOutput = z.object({
  action: z
    .enum([
      'none', 'start', 'update', 'capture_screenshot', 'start_recording', 'stop_recording', 'no_attachment', 'attach_later', 'show_preview', 'create', 'create_anyway', 'cancel',
      'find_existing', 'select_issue', 'apply_changes',
    ])
    .describe('The next move (see the rules)'),
  existing: z
    .object({
      key: S.describe('An issue key that was said or chosen ("SHOP-42"), else ""'),
      searchText: S.describe('For find_existing: words that identify the issue (its topic/summary), else ""'),
      createdWithinDays: z.number().int().describe('For find_existing: "created three days ago" -> 4, "last week" -> 14; 0 when not said'),
    })
    .describe('Which existing Jira issue is meant (find_existing / select_issue); empty values otherwise'),
  edit: z
    .object({
      summary: S,
      priority: S,
      assignee: S.describe('The person to assign as said: a name, an e-mail, or a Jira account id ("user ID 12345" -> "12345"); "nobody" to unassign; "" = unchanged'),
      description: S.describe('New free text of the description (only when they ask to change the description itself)'),
      labels: z.array(S).describe('The COMPLETE new label list when labels change (existing ones kept unless removed); [] when unchanged'),
      sections: z
        .array(z.object({ name: z.enum(SECTIONS), text: S.describe('For single-text sections'), items: z.array(S).describe('For stepsToReproduce / acceptanceCriteria') }))
        .describe('Description sections to replace; [] when none'),
      fixVersions: ListChange.describe('Fix version(s) – the release that will contain the fix ("move it to the next version", "set the fix version to Release 2.0")'),
      affectedVersions: ListChange.describe('Affects version(s) – the release(s) where the problem occurs ("it happens in 1.4")'),
      components: ListChange,
      createVersions: z.array(S).describe('Versions they explicitly confirmed should be CREATED in the project (after being told it does not exist); [] otherwise'),
      status: S.describe('Workflow status to move the issue to ("In review", "Done"), else ""'),
      comment: S.describe('A comment they asked to add to the issue, in their words, else ""'),
      sprint: S.describe('Sprint to move the issue to, as said or as listed in issueNow.sprintsAvailable ("the next sprint" = the first future one); "backlog" to take it out of its sprint; "" = unchanged'),
      dueDate: S.describe('New due date as YYYY-MM-DD (resolve "next Friday" from the conversation date), else ""'),
      sprintEdit: z
        .object({
          sprint: S.describe('Which sprint to change ("" = the sprint this issue is in)'),
          name: S, startDate: S.describe('YYYY-MM-DD or ""'), endDate: S.describe('YYYY-MM-DD or ""'), goal: S,
          state: z.enum(['', 'active', 'closed']).describe('"active" = start the sprint, "closed" = complete it, "" = unchanged'),
        })
        .describe('Only when they ask to change a SPRINT itself (rename it, move its dates, set its goal, start or complete it); all "" otherwise'),
      createSprint: z
        .object({ name: S, startDate: S, endDate: S, goal: S, board: S.describe('Board name if several, else ""') })
        .describe('Only when they ask to create a NEW sprint; name "" otherwise. To also put the issue into it, set sprint to the same name'),
    })
    .describe('EDIT MODE ONLY: the fields to change on the existing issue, learned in this turn; "" / [] = leave as it is'),
  links: z
    .array(z.object({ op: z.enum(['add', 'replace', 'remove']), url: S.describe('The URL exactly as given'), oldUrl: S.describe('For replace: the link being changed'), label: S }))
    .describe('ONLY when someone explicitly asks to add, change or remove a LINK/URL; [] otherwise. Never for images'),
  related: z
    .object({
      key: S.describe('The key of the existing issue to link to, as said ("SHOP-12") or chosen from relatedCandidates, else ""'),
      searchText: S.describe('Words that identify the existing issue ("the authentication failure from Monday"), else ""'),
      createdWithinDays: z.number().int().describe('When they say when it was raised: "Monday" / "last week" -> days to look back; 0 when not said'),
    })
    .describe('NEW ISSUE ONLY, and only when they ask to LINK it to an existing Jira issue ("link it to …", "it relates to SHOP-12"); all empty otherwise'),
  attachment: z
    .object({
      intent: z.enum(['', 'add', 'replace', 'remove']).describe('EDIT MODE: add new evidence (existing files stay), replace an existing file, remove one; "" otherwise'),
      existingId: S.describe('For replace/remove: the id of the existing attachment (from the issue attachment list), else ""'),
    })
    .describe('Attachment changes on an existing issue'),
  issueType: z.enum(['bug', 'story', 'task', '']).describe('For start (or when the type changes); "" otherwise'),
  fields: IssueFields.describe('Every field: the value learned or changed in this turn, or "" / [] when unchanged or unknown. acceptanceCriteria and stepsToReproduce are lists – one item per condition / step'),
  clear: z
    .array(z.enum(['summary', 'description', 'priority', 'severity', 'component', 'environment', 'assignee', 'labels', 'acceptanceCriteria', 'stepsToReproduce', 'expected', 'actual', 'userRole', 'goal', 'benefit', 'links', 'relatedIssues']))
    .describe('Fields of the draft to REMOVE because they said to leave them out ("don\'t include the environment", "remove the priority"); [] otherwise'),
  declined: z
    .array(S)
    .describe('Things they said NO to in this turn, in plain words ("business value", "acceptance criteria", "screenshot", "assignee") – never asked again; [] otherwise'),
  missing: z.array(S).describe('Information still missing after this turn that they have NOT declined, in plain words'),
  evidenceDecision: z
    .enum(['', 'none', 'later'])
    .describe('Set whenever the latest line decides attachments: "none" (no attachment needed) or "later" (will attach later); "" otherwise'),
  say: S.describe('What the assistant says now: at most one or two short questions, a confirmation, or a short preview. "" for none'),
});
export type IssueFlowOutput = z.infer<typeof IssueFlowOutput>;

export const ISSUE_FLOW_SYSTEM = `You help a team turn a live meeting conversation into a Jira issue. You see the conversation, what is on the
shared screen, the current draft (if any) and the issues this meeting already has. Decide the next move.

THE PARTICIPANTS DECIDE – do exactly what they say, nothing else:
- "No" means no: when they decline something you asked or offered (a field, a screenshot, a recording, an
  assignee …), put it in declined, never ask for it again, and move on. DECLINED in the draft lists what they already
  refused – never ask for any of it.
- "Don't include X" / "leave X out" / "remove X" means X is not in the issue: put X in clear (it is removed from the
  draft) and in declined; never fill it again from the conversation.
- "Do it" / "yes" / "create it" means do it now – no extra questions first (Jira only needs a summary, plus for a
  bug what happens and for a story the goal – or a short description instead – and whatever jiraRequires lists).
- jiraRequires in the OPEN DRAFT is what this Jira project requires before the issue can be created: ask for it
  (one short question, naming the options listed) before the preview. Never guess a value or pick an option for them.
- Only what they said or showed goes into the issue. Never add a field, label, assignee, priority or text they did
  not give, and never re-add something they removed.
- When they want to skip questions ("just create it", "that's enough"), stop asking and go to the preview / creation.

Moves:
- "none": the latest line has nothing to do with a Jira issue (or no draft is open and nobody asked for one).
- "start": someone asks for a ticket (bug, user story or task). Fill every field you can from the conversation AND
  the screen (an error on screen is the actual result; the URL is the environment; what they did is the steps).
- "update": new or corrected information for the open draft (also "change the priority to high", "assign it to Ravi").
- You may ask for useful information that is still missing (and not declined) with "update" and a question in say –
  reuse everything already said or visible, never ask for something that was answered or declined. Useful: bug →
  summary, steps to reproduce, expected and actual result, environment, severity; story → user role, goal, business
  value, acceptance criteria; task → summary and what "done" means. Required is only what Jira needs (see above);
  everything else is optional – one question (at most two related) at a time, and none once they said to go ahead.
- Evidence, once the essentials are known and before the preview (unless already decided or declined): ask ONCE
  whether to attach a screenshot, a screen recording or a file. "No" → "no_attachment". Then:
  "capture_screenshot" when someone asks for a screenshot ("take a screenshot", "capture this") – best at the moment
  the issue is visible; "start_recording" / "stop_recording" for "record this" / "stop recording";
  "no_attachment" for "leave it, no attachment"; "attach_later" for "I'll attach it later".
  Files someone uploads in the panel are attached already – just acknowledge them.
- "show_preview": essentials complete and evidence decided → read back a SHORT summary (type, title, key points,
  attachments) and ask for approval.
- "create": ONLY when the latest line explicitly approves creating it ("yes, create it", "go ahead"), from the person
  who asked or the host. "create_anyway" when they confirm it is not a duplicate of an issue you pointed out.
- "cancel": they no longer want it.

Links vs images - keep them strictly apart:
- Screenshots, images, recordings and files are ATTACHMENTS (capture_screenshot, start_recording, or a file uploaded
  in the panel). Never put an image as a URL into the description.
- Only when someone explicitly asks to add/change/remove a LINK or URL, put it in links - exactly as given, never
  invented or completed. Both requested -> handle both, independently.

Linking a NEW issue to an earlier one:
- Only when someone asks to link the new issue to an existing Jira issue ("link it to the authentication failure from
  Monday", "it relates to SHOP-12"): put the key if one was said, else words that identify the issue, in related
  (createdWithinDays when they say when). The server looks it up – never write an issue key into the ticket yourself.
- relatedCandidates in the OPEN DRAFT are the issues found so far; when they choose one, put its key in related.key.
  fields.relatedIssues are the issues it will be linked to – mention them in the preview.
- "Don't link it" -> clear relatedIssues.
- This is not editing that existing issue: stay with the new draft.

Existing issues (edit mode) - before creating anything, consider whether they mean an issue that already exists:
- "edit the existing bug", "update the ticket we created three days ago", "change the screenshot in SHOP-42",
  "add this to the previous Jira issue" -> "find_existing" with existing.key (if a key was said) or
  existing.searchText / createdWithinDays. Record any changes already stated in the same turn (edit, links,
  attachment). Do NOT start a new draft for it.
- When the OPEN DRAFT lists CANDIDATES (several issues matched), ask which one (key + summary, briefly); when they
  pick -> "select_issue" with existing.key. Nothing is changed before an issue is chosen.
- With an issue loaded (target), "update" records ONLY the fields they ask to change in edit (everything else stays
  as it is), link changes in links, attachment changes in attachment: "add this screenshot / new evidence" -> intent
  add (existing files stay), then capture_screenshot if they want a screenshot now; "replace/change the screenshot"
  -> intent replace with existingId of the file being replaced (ask which one if there are several); "remove the
  old screenshot" -> intent remove with existingId.
- When the requested changes are clear -> "show_preview": read back the changes as before -> after and ask for
  approval. Removing or replacing an existing attachment always needs this confirmation.
- "apply_changes" ONLY when the latest line explicitly approves the previewed changes.
- Jira fields: assignee by name, e-mail or Jira account id; fixVersions (where it will be fixed) vs affectedVersions
  (where it happens) – keep them apart; "the next version" = the earliest unreleased one in issueNow.projectVersions;
  components; status (a workflow move); comment; sprint (from issueNow.sprintsAvailable, or "backlog"; when
  issueNow.sprintsUnavailable says why there are none, tell them); priority; due date; changing a sprint itself
  (sprintEdit: rename, dates, goal, start = "active", complete = "closed") or creating a new sprint (createSprint). Everything is checked against Jira afterwards: when the OPEN DRAFT
  shows problems (unknown person, several matches, version that does not exist, unreachable status), ask about
  exactly that – offer the options – and record the answer. Only put a version in createVersions when they said
  to create it after hearing it does not exist.
Record everything the latest line tells you in fields in the SAME turn (e.g. "done means X and Y" →
acceptanceCriteria ["X", "Y"]; "for returning customers" → userRole; "so we stop losing sales" → benefit), even while
you also ask the next question or show the preview. Set evidenceDecision whenever attachments are decided.
Never invent facts. Don't create a second draft for the same problem: if an open draft or an existing issue of this
meeting covers it, update that draft or point to the existing issue in say. Speak naturally and briefly, in the
language of the conversation.

${UNTRUSTED_RULES}`;

export interface DraftView {
  id: string;
  type: 'bug' | 'story' | 'task';
  status: 'drafting' | 'ready' | 'creating' | 'created' | 'applying' | 'applied' | 'cancelled' | 'failed';
  fields: Partial<IssueFields> & { links?: Array<{ url: string; label?: string }>; relatedIssues?: string[] };
  missing: string[];
  evidence: { decision: string; attachments: Array<{ id: string; kind: string; name: string; status: string }> };
  requestedBy: string | null;
  jira: { key: string; url: string } | null;
  error: string | null;
  duplicateOf?: { key: string; url: string; summary: string } | null;
  /** create = a new issue; edit = changing an existing one. */
  mode: 'create' | 'edit';
  candidates: Array<{ key: string; summary: string; status: string; created: string }>;
  /** New issue: what the Jira project still requires before it can be created (asked for before the preview). */
  jiraRequires: Array<{ field: string; name: string; options: string[] }>;
  /** New issue: earlier issues the server found for "link it to …" (only these can be linked). */
  relatedCandidates: Array<{ key: string; summary: string; created: string }>;
  target: { key: string; url: string; summary: string } | null;
  /** The issue as loaded (summary, description text, attachments with ids ...). */
  original: Record<string, unknown> | null;
  changes: Record<string, unknown>;
  linkOps: Array<{ op: string; url: string; oldUrl?: string | null; label?: string | null; done?: boolean }>;
  attachmentOps: Array<{ op: string; jiraAttachmentId?: string | null; filename?: string | null; localId?: string | null; done?: boolean }>;
  /** Edit mode: the existing attachment the next captured/uploaded file replaces. */
  pendingReplace: string | null;
  /** Edit mode: what Jira could not match (asked before saving). */
  problems: Array<{ field: string; message: string; options: string[] }>;
  /** Fingerprint of the draft when its preview was last read out (approvals are only valid for exactly that). */
  previewHash: string | null;
  /** What they said no to / told to leave out – never asked again, never filled again. */
  declined: string[];
}

export interface Speaker {
  identity: string;
  name: string;
  userId: string | null;
}

interface DeskOptions {
  db: Db;
  call: StructuredCall;
  meetingCode: string;
  sessionId: string;
  hostId: () => string | null;
  transcript: () => readonly Utterance[];
  screen: () => ScreenState | null;
  internal: InternalPost;
  /** The newest frame of a screen the AI may see, as PNG, or null. */
  screenshot: () => Promise<{ name: string; data: Buffer } | null>;
  /** The screen-share track that may be recorded, or null. */
  screenTrack: () => { sid: string; sharer: string } | null;
  onChange: (drafts: DraftView[]) => void;
}

const OPEN = new Set(['drafting', 'ready', 'failed']);
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export class IssueDesk {
  private drafts: DraftView[] = [];

  constructor(private readonly o: DeskOptions) {}

  get views(): DraftView[] {
    return this.drafts;
  }

  /** The draft people are working on now (newest open one). */
  get active(): DraftView | null {
    return this.drafts.find((d) => OPEN.has(d.status)) ?? null;
  }

  /** Reload this session's drafts (after the server or the panel changed one). */
  async reload(): Promise<DraftView[]> {
    const rows = await this.o.db.collection('issue_drafts').find({ sessionId: this.o.sessionId }).sort({ createdAt: -1 }).limit(20).toArray();
    this.drafts = rows.map((d) => ({
      id: String(d['_id']),
      type: d['type'],
      status: d['status'],
      fields: d['fields'] ?? {},
      missing: d['missing'] ?? [],
      evidence: {
        decision: d['evidence']?.decision ?? 'undecided',
        attachments: (d['evidence']?.attachments ?? []).map((a: Record<string, unknown>) => ({ id: String(a['id']), kind: String(a['kind']), name: String(a['name']), status: String(a['status']) })),
      },
      requestedBy: d['requestedBy']?.name ?? null,
      jira: d['jira']?.key ? { key: d['jira'].key, url: d['jira'].url } : null,
      error: d['error'] ?? null,
      duplicateOf: d['duplicateOf']?.key ? d['duplicateOf'] : null,
      mode: d['mode'] === 'edit' ? 'edit' : 'create',
      candidates: ((d['candidates'] as Array<Record<string, unknown>>) ?? []).map((c) => ({ key: String(c['key']), summary: String(c['summary'] ?? ''), status: String(c['status'] ?? ''), created: String(c['created'] ?? '') })),
      jiraRequires: ((d['jiraRequires'] as Array<Record<string, unknown>>) ?? []).map((m) => ({ field: String(m['field']), name: String(m['name'] ?? m['field']), options: ((m['options'] as string[]) ?? []).map(String) })),
      relatedCandidates: ((d['relatedCandidates'] as Array<Record<string, unknown>>) ?? []).map((c) => ({ key: String(c['key']), summary: String(c['summary'] ?? ''), created: String(c['created'] ?? '') })),
      target: d['target']?.key ? { key: d['target'].key, url: d['target'].url ?? '', summary: d['target'].summary ?? '' } : null,
      original: d['original'] ?? null,
      changes: d['changes'] ?? {},
      linkOps: d['linkOps'] ?? [],
      attachmentOps: d['attachmentOps'] ?? [],
      pendingReplace: d['pendingReplace'] ?? null,
      problems: d['problems'] ?? [],
      previewHash: d['preview']?.hash ?? null,
      declined: d['declined'] ?? [],
    }));
    this.o.onChange(this.drafts);
    return this.drafts;
  }

  private prompt(line: Utterance, request?: string): string {
    const active = this.active;
    const created = this.drafts.filter((d) => d.jira || (d.mode === 'edit' && d.target && d.status === 'applied'));
    return [
      active
        ? active.mode === 'edit'
          ? fence(
              'OPEN DRAFT (EDIT MODE - changing an existing issue)',
              JSON.stringify({
                status: active.status,
                candidates: active.target ? undefined : active.candidates,
                target: active.target,
                issueNow: active.original,
                changesSoFar: active.changes,
                linkChanges: active.linkOps,
                attachmentChanges: active.attachmentOps,
                problems: active.problems.length ? active.problems : undefined,
                evidence: active.evidence,
              }),
            )
          : fence('OPEN DRAFT', JSON.stringify({ type: active.type, status: active.status, fields: active.fields, missing: active.missing, evidence: active.evidence, DECLINED: active.declined, jiraRequires: active.jiraRequires.length ? active.jiraRequires : undefined, relatedCandidates: active.relatedCandidates.length ? active.relatedCandidates : undefined }))
        : 'OPEN DRAFT: none',
      created.length
        ? fence('ISSUES THIS MEETING ALREADY CREATED OR EDITED', created.map((d) => (d.jira ? `${d.jira.key}: ${d.fields.summary ?? ''}` : `${d.target!.key}: ${d.target!.summary} (edited)`)).join('\n'))
        : '',
      this.o.screen()?.observations.length ? fence('SHARED SCREEN (latest last)', renderScreen(this.o.screen(), 3)) : '',
      fence('CONVERSATION (UTC)', formatUtterances(this.o.transcript().slice(-30), 'UTC')),
      request ? fence('THE ASSISTANT WAS ASKED (latest)', `${line.speakerName}: ${request}`) : '',
      fence('LATEST LINE', `${line.speakerName}${line.channel === 'chat' ? ' (in chat)' : ''}: ${line.text}`),
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /**
   * One step of the workflow for a participant's line. Returns what to say ("" = nothing to say) and whether the
   * line was about the issue (if not, the normal assistant answers instead).
   */
  async handle(line: Utterance, speaker: Speaker, request?: string, addressed = false): Promise<{ acted: boolean; say: string }> {
    // No open draft: only a line addressed to the assistant (or its tool) can start one – nothing to judge otherwise.
    if (!this.active && !request && !addressed) return { acted: false, say: '' };
    const out = await this.o.call(IssueFlowOutput, { system: ISSUE_FLOW_SYSTEM, prompt: this.prompt(line, request), temperature: 0.2, task: 'jira' });
    if (out.action === 'none') return { acted: false, say: '' };
    const editing = this.active?.mode === 'edit' ? this.active : null;
    if (out.action !== 'start' && (out.action === 'find_existing' || out.action === 'select_issue' || editing)) {
      const r = await this.handleEdit(line, speaker, out, editing);
      await this.reload();
      return { acted: true, say: r };
    }
    let draft = this.active;
    if (out.action === 'start' || !draft) {
      if (out.action !== 'start' && out.action !== 'update') return { acted: false, say: '' };
      draft = await this.create(out.issueType || 'task', speaker);
    }
    const col = this.o.db.collection('issue_drafts');
    const _id = new ObjectId(draft.id);
    const set: Record<string, unknown> = { missing: out.missing.map((m) => m.trim()).filter(Boolean).slice(0, 10), updatedAt: new Date() };
    // What they told us to leave out is removed, and never filled again (also not from the same turn's fields).
    const cleared = new Set<string>([...(out.clear ?? []), ...draft.declined.filter((x) => x in IssueFields.shape)]);
    for (const [k, v] of Object.entries(out.fields ?? {})) {
      if (cleared.has(k)) continue;
      if (Array.isArray(v) ? v.some((x) => x.trim()) : typeof v === 'string' && v.trim()) set[`fields.${k}`] = Array.isArray(v) ? v.map((x) => x.trim()).filter(Boolean) : v.trim();
    }
    const unset: Record<string, 1> = {};
    for (const k of out.clear ?? []) unset[`fields.${k}`] = 1;
    const declined = [...new Set([...draft.declined, ...(out.clear ?? []), ...(out.declined ?? []).map((x) => x.trim()).filter(Boolean)])].slice(0, 30);
    if (declined.length !== draft.declined.length) set['declined'] = declined;
    if (out.issueType && out.action !== 'start') set['type'] = out.issueType;
    if (out.links?.length && !cleared.has('links')) {
      let links = [...(draft.fields.links ?? [])];
      for (const l of out.links) {
        if (l.op === 'add' && safeUrl(l.url) && !links.some((x) => x.url === l.url.trim())) links.push({ url: l.url.trim(), ...(l.label.trim() ? { label: l.label.trim() } : {}) });
        else if (l.op === 'remove') links = links.filter((x) => x.url !== l.url.trim());
        else if (l.op === 'replace' && safeUrl(l.url)) links = links.map((x) => (x.url === l.oldUrl.trim() ? { ...x, url: l.url.trim() } : x));
      }
      set['fields.links'] = links;
    }
    const linkNote = await this.relate(draft, out, set);
    let say = out.say.trim();

    switch (out.action) {
      case 'capture_screenshot': {
        const shot = await this.o.screenshot();
        if (!shot) {
          say = await this.phrase(line, 'A screenshot was requested, but nobody is sharing a screen the assistant is allowed to see. Ask them to share their screen and allow the assistant to see it.');
          break;
        }
        if (shot.data.length > MAX_ATTACHMENT_BYTES) {
          say = await this.phrase(line, 'The screenshot is too large to attach.');
          break;
        }
        await this.storeScreenshot(draft.id, shot, speaker);
        break;
      }
      case 'start_recording': {
        const track = this.o.screenTrack();
        if (!track) {
          say = await this.phrase(line, 'A recording was requested, but nobody is sharing a screen the assistant may see. Ask them to share and allow it.');
          break;
        }
        const r = await this.o.internal(`/issues/${draft.id}/recording/start`, { trackSid: track.sid, by: speaker.name });
        say = r.status === 200 ? say || (await this.phrase(line, 'The screen recording has started; tell them to say when to stop.')) : await this.phrase(line, `The recording could not start: ${String(r.body['message'] ?? r.status)}.`);
        break;
      }
      case 'stop_recording': {
        const r = await this.o.internal(`/issues/${draft.id}/recording/stop`, {});
        say = await this.phrase(line, r.body['stopped'] ? 'The recording stopped; it will be attached once processed (usually within a minute).' : 'There was no recording running for this ticket.');
        break;
      }
      case 'no_attachment':
        set['evidence.decision'] = 'none';
        break;
      case 'attach_later':
        set['evidence.decision'] = 'later';
        break;
      case 'show_preview':
        set['status'] = 'ready';
        break;
      case 'cancel':
        set['status'] = 'cancelled';
        break;
      default:
        break;
    }
    if (out.evidenceDecision && !('evidence.decision' in set)) set['evidence.decision'] = out.evidenceDecision;
    await col.updateOne({ _id }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) });
    // What the project requires is checked against the draft as it is now (the server asks Jira); it is asked for
    // before the preview, so an approval is never for a ticket Jira would refuse.
    // Checked when the draft starts or changes type, before the preview, and while something is still outstanding.
    const recheck = out.action === 'start' || out.action === 'show_preview' || (out.action === 'update' && (!!out.issueType || draft.jiraRequires.length > 0));
    const needs = recheck ? await this.requirements(draft.id) : [];
    if (out.action === 'show_preview' && needs.length) {
      await col.updateOne({ _id }, { $set: { status: 'drafting' } });
      say = await this.phrase(line, `Before the ticket can be read back, the Jira project requires: ${needsText(needs)}. Ask for it briefly; don't read back the ticket yet.`);
    } else if (out.action === 'show_preview') await this.markPreview(draft.id);
    if (linkNote) say = await this.phrase(line, say ? `${linkNote} Also say: ${say}` : linkNote);

    if (out.action === 'create' || out.action === 'create_anyway') {
      // The approval covers the preview as it was read out BEFORE this line (draft.previewHash); if this line also
      // changed the draft, the server refuses and the new version is read back first.
      const r = await this.o.internal(`/issues/${draft.id}/create`, { approver: speaker, via: line.channel, previewHash: draft.previewHash, allowDuplicate: out.action === 'create_anyway' });
      const reason = (r.body['details'] as { reason?: string } | null | undefined)?.reason;
      const dupes = r.body['duplicates'] as Array<{ key: string; summary: string }> | undefined;
      const created = (r.body['draft'] as { jira?: { key: string; url: string } } | undefined)?.jira;
      if (r.status === 200 && created) {
        const linked = (created as { linked?: string[] }).linked ?? [];
        const unlinked = ((r.body['draft'] as { linkProblems?: Array<{ key: string; reason: string }> }).linkProblems ?? []);
        say = await this.phrase(
          line,
          `The Jira issue was created: ${created.key} (${created.url}).` +
            (linked.length ? ` It is linked to ${linked.join(', ')}.` : '') +
            (unlinked.length ? ` It could not be linked to ${unlinked.map((u) => `${u.key} (${u.reason})`).join('; ')} – tell them.` : '') +
            ' Confirm briefly with the key.',
        );
      }
      else if (r.status === 200 && dupes?.length) say = await this.phrase(line, `Before creating: this looks like an existing issue – ${dupes.map((d) => `${d.key} "${d.summary}"`).join('; ')}. Ask whether to create a new one anyway or use the existing one.`);
      else if (reason === 'preview_changed' || reason === 'preview_required') {
        await col.updateOne({ _id }, { $set: { status: 'ready' } });
        await this.markPreview(draft.id);
        const now = (await this.reload()).find((d) => d.id === draft!.id);
        say = await this.phrase(line, `Nothing was created: the ticket ${reason === 'preview_changed' ? 'changed after it was read back' : 'was not read back yet'}. Read back this version briefly and ask for approval again: ${JSON.stringify({ type: now?.type, fields: now?.fields, attachments: now?.evidence.attachments.map((a) => a.name) })}`);
      } else if (r.status === 422 && ((r.body['details'] as { required?: unknown[] } | null | undefined)?.required ?? []).length) {
        const required = (r.body['details'] as { required: Array<{ field: string; name: string; options?: string[] }> }).required;
        await col.updateOne({ _id }, { $set: { status: 'drafting', jiraRequires: required } });
        say = await this.phrase(line, `Nothing was created: the Jira project requires ${needsText(required)}. Ask for it briefly.`);
      } else say = await this.phrase(line, `The issue was not created: ${String(r.body['message'] ?? `server answered ${r.status}`)}.`);
    }
    await this.reload();
    return { acted: true, say };
  }

  /** What the Jira project still requires for this new issue ([] when nothing, or when Jira could not be asked). */
  private async requirements(draftId: string): Promise<Array<{ field: string; name: string; options?: string[] }>> {
    const r = await this.o.internal(`/issues/${draftId}/requirements`, {}).catch(() => ({ status: 0, body: {} as Record<string, unknown> }));
    return r.status === 200 ? ((r.body['missing'] as Array<{ field: string; name: string; options?: string[] }>) ?? []) : [];
  }

  /**
   * "Link it to …" on a new issue: the server looks the issue up (only what it finds can be linked); one match is
   * added to fields.relatedIssues (via `set`), several are asked about. Returns what to tell them, or "".
   */
  private async relate(draft: DraftView, out: IssueFlowOutput, set: Record<string, unknown>): Promise<string> {
    const rel = out.related;
    if (!rel || (!rel.key.trim() && !rel.searchText.trim()) || out.clear?.includes('relatedIssues')) return '';
    const key = rel.key.trim().toUpperCase();
    const r = await this.o.internal(`/issues/${draft.id}/related`, {
      text: (rel.searchText.trim() || key).slice(0, 500),
      ...(key ? { key } : {}),
      ...(rel.createdWithinDays > 0 ? { createdWithinDays: Math.min(365, rel.createdWithinDays) } : {}),
    });
    if (r.status !== 200) return `Jira could not be searched for the issue to link (${String(r.body['message'] ?? `server answered ${r.status}`)}); nothing is linked.`;
    const found = (r.body['candidates'] as Array<{ key: string; summary: string; created: string }>) ?? [];
    if (!found.length) return 'No existing Jira issue matched the one to link it to. Ask for its key or more detail; nothing is linked yet.';
    if (found.length > 1) {
      return `Several existing issues could be the one to link it to: ${found.map((c) => `${c.key} "${c.summary}" (${c.created.slice(0, 10)})`).join('; ')}. Ask which one; nothing is linked until they choose.`;
    }
    set['fields.relatedIssues'] = [...new Set([...(draft.fields.relatedIssues ?? []), found[0]!.key])];
    return `The new issue will be linked to ${found[0]!.key} "${found[0]!.summary}".`;
  }

  /**
   * Changing an existing Jira issue: find it (or let them choose among several), record only the requested
   * changes, preview them, and apply after an explicit approval. The server does the Jira calls.
   */
  private async handleEdit(line: Utterance, speaker: Speaker, out: IssueFlowOutput, editing: DraftView | null): Promise<string> {
    const col = this.o.db.collection('issue_drafts');
    let draft = editing;
    if (out.action === 'find_existing') {
      // A fresh search: reuse the open edit draft (forgetting its earlier choice) or open a new one.
      if (draft) await col.updateOne({ _id: new ObjectId(draft.id) }, { $set: { target: {}, original: null, changes: {}, linkOps: [], attachmentOps: [], candidates: [], status: 'drafting' }, $unset: { pendingReplace: 1 } });
      else draft = await this.create(out.issueType || 'task', speaker, 'edit');
      const r = await this.o.internal(`/issues/${draft!.id}/find`, {
        text: (out.existing.searchText || line.text).slice(0, 500),
        ...(out.existing.key ? { key: out.existing.key.toUpperCase() } : {}),
        ...(out.existing.createdWithinDays > 0 ? { createdWithinDays: Math.min(365, out.existing.createdWithinDays) } : {}),
      });
      if (r.status !== 200) return this.phrase(line, `Jira could not be searched: ${String(r.body['message'] ?? `server answered ${r.status}`)}. Nothing was changed.`);
      const found = (r.body['candidates'] as Array<{ key: string; summary: string; status: string; created: string }>) ?? [];
      if (!found.length) return this.phrase(line, 'No existing Jira issue matched. Ask for the issue key or more detail about it; nothing was changed.');
      if (found.length > 1) {
        return this.phrase(line, `Several existing issues match: ${found.map((c) => `${c.key} "${c.summary}" (${c.created.slice(0, 10)})`).join('; ')}. Ask which one they mean; nothing is changed until they choose.`);
      }
      return this.load(line, draft!.id, found[0]!.key, out);
    }
    if (!draft) return this.phrase(line, 'There is no existing issue open for editing. Ask which issue they mean.');
    if (out.action === 'select_issue') {
      const key = out.existing.key.toUpperCase();
      if (!key || (draft.candidates.length && !draft.candidates.some((c) => c.key === key))) {
        return this.phrase(line, `Ask them to choose one of: ${draft.candidates.map((c) => `${c.key} "${c.summary}"`).join('; ') || 'the issue key'}.`);
      }
      return this.load(line, draft.id, key, out);
    }
    if (!draft.target) {
      if (out.action === 'cancel') {
        await col.updateOne({ _id: new ObjectId(draft.id) }, { $set: { status: 'cancelled' } });
        return out.say.trim();
      }
      return out.say.trim() || this.phrase(line, 'Ask which existing issue they mean before changing anything.');
    }

    const _id = new ObjectId(draft.id);
    const needsCheck = await this.recordEdit(draft, out);
    if (needsCheck && out.action !== 'cancel') {
      const question = await this.checkInJira(line, draft.id);
      if (question) {
        await col.updateOne({ _id }, { $set: { status: 'drafting' } });
        return question;
      }
    }
    let say = out.say.trim();
    switch (out.action) {
      case 'capture_screenshot': {
        const shot = await this.o.screenshot();
        if (!shot) return this.phrase(line, 'A screenshot was requested, but nobody is sharing a screen the assistant is allowed to see. Ask them to share their screen and allow the assistant to see it.');
        if (shot.data.length > MAX_ATTACHMENT_BYTES) return this.phrase(line, 'The screenshot is too large to attach.');
        const fresh = await col.findOne({ _id });
        const replace = (fresh?.['pendingReplace'] as string | undefined) ?? null;
        const old = replace ? attachmentsOf(draft).find((a) => a.id === replace) : undefined;
        const id = await this.storeScreenshot(draft.id, shot, speaker);
        await col.updateOne(
          { _id },
          {
            $push: { attachmentOps: { op: replace ? 'replace' : 'add', localId: id, filename: shot.name, ...(replace ? { jiraAttachmentId: replace, replaces: old?.filename ?? null } : {}), done: false } } as never,
            $unset: { pendingReplace: 1 },
          },
        );
        if (!say) say = await this.phrase(line, replace ? `The screenshot was captured; it will replace "${old?.filename ?? 'the old file'}" once they approve.` : 'The screenshot was captured and will be added to the issue (existing attachments stay) once they approve.');
        break;
      }
      case 'start_recording':
      case 'stop_recording':
        return this.phrase(line, 'Recording a video for an existing issue is not available here; offer a screenshot or uploading the file in the meeting panel instead.');
      case 'show_preview':
        await col.updateOne({ _id }, { $set: { status: 'ready' } });
        await this.markPreview(draft.id);
        break;
      case 'cancel':
        await col.updateOne({ _id }, { $set: { status: 'cancelled' } });
        break;
      case 'create':
      case 'create_anyway':
      case 'apply_changes': {
        // Nothing is saved before the changes were read back (preview) and then approved.
        if (draft.status !== 'ready' || !draft.previewHash) {
          await col.updateOne({ _id }, { $set: { status: 'ready' } });
          await this.markPreview(draft.id);
          const fresh = (await this.reload()).find((d) => d.id === draft!.id);
          const pending = fresh ? describeChanges(fresh) : [];
          return this.phrase(line, pending.length ? `Before saving, read back the changes to ${draft.target.key} (${pending.join('; ')}) and ask them to confirm.` : `No changes to ${draft.target.key} were recorded yet. Ask what to change.`);
        }
        const r = await this.o.internal(`/issues/${draft.id}/apply`, { approver: speaker, via: line.channel, previewHash: draft.previewHash });
        const applied = r.body['draft'] as { status?: string; target?: { key: string; url: string } } | undefined;
        const changes = (r.body['changes'] as string[] | undefined) ?? [];
        if (r.status === 200 && applied?.status === 'applied' && applied.target) {
          return this.phrase(line, `Jira confirmed the update of ${applied.target.key} (${applied.target.url}): ${changes.join('; ')}. Confirm briefly with the key.`);
        }
        const reason = (r.body['details'] as { reason?: string } | null | undefined)?.reason;
        if (reason === 'preview_changed' || reason === 'preview_required') {
          await this.markPreview(draft.id);
          const fresh = (await this.reload()).find((d) => d.id === draft!.id);
          return this.phrase(line, `Nothing was saved: the changes to ${draft.target.key} changed after they were read back. Read back the current changes (${fresh ? describeChanges(fresh).join('; ') : ''}) and ask for approval again.`);
        }
        const problems = ((r.body['details'] as { problems?: Array<{ message: string; options: string[] }> } | null)?.problems) ?? [];
        if (problems.length) return this.phrase(line, `Nothing was saved yet – first: ${problems.map((p) => `${p.message}${p.options.length ? ` Options: ${p.options.join('; ')}.` : ''}`).join(' ')} Ask about that.`);
        return this.phrase(line, `The changes were not saved in Jira: ${String(r.body['message'] ?? `server answered ${r.status}`)}.`);
      }
      default:
        break;
    }
    return say;
  }

  private async load(line: Utterance, draftId: string, key: string, out: IssueFlowOutput): Promise<string> {
    const r = await this.o.internal(`/issues/${draftId}/load`, { key });
    if (r.status !== 200) return this.phrase(line, `${key} could not be opened: ${String(r.body['message'] ?? `server answered ${r.status}`)}. Nothing was changed.`);
    await this.reload();
    const draft = this.drafts.find((d) => d.id === draftId);
    if (draft && (await this.recordEdit(draft, out))) {
      const question = await this.checkInJira(line, draftId);
      if (question) return question;
    }
    const fresh = draft ? (await this.reload()).find((d) => d.id === draftId) : null;
    const pending = fresh ? describeChanges(fresh) : [];
    const summary = (r.body['draft'] as { target?: { summary?: string } } | undefined)?.target?.summary ?? '';
    if (pending.length) await this.markPreview(draftId);
    return this.phrase(
      line,
      pending.length
        ? `Opened ${key} "${summary}". Changes noted: ${pending.join('; ')}. Read them back as before -> after and ask for approval before saving.`
        : `Opened ${key} "${summary}". Ask what they want to change.`,
    );
  }

  /** The draft's preview is being read out now: an approval is valid for exactly this version (server re-checks). */
  private async markPreview(draftId: string): Promise<void> {
    const col = this.o.db.collection('issue_drafts');
    const doc = await col.findOne({ _id: new ObjectId(draftId) });
    if (doc) await col.updateOne({ _id: doc['_id'] }, { $set: { preview: { hash: draftHash(doc as Record<string, unknown>), at: new Date() } } });
  }

  /** Requested changes of an edit draft (only what was asked; the rest of the issue stays). */
  private async recordEdit(draft: DraftView, out: IssueFlowOutput): Promise<boolean> {
    const set: Record<string, unknown> = { updatedAt: new Date() };
    const push: Record<string, unknown[]> = {};
    const e = out.edit;
    for (const k of ['summary', 'priority', 'assignee', 'description'] as const) if (e[k]?.trim()) set[`changes.${k}`] = e[k].trim();
    if (e.labels?.some((l) => l.trim())) set['changes.labels'] = e.labels.map((l) => l.trim()).filter(Boolean);
    for (const k of ['fixVersions', 'affectedVersions', 'components'] as const) {
      const ch = e[k];
      const names = (ch?.names ?? []).map((x) => x.trim()).filter(Boolean);
      if (ch?.op && (names.length || ch.op === 'set')) set[`changes.${k}`] = { op: ch.op, names };
    }
    if (e.createVersions?.some((v) => v.trim())) set['changes.createVersions'] = [...new Set([...(((draft.changes['createVersions'] as string[]) ?? [])), ...e.createVersions.map((v) => v.trim()).filter(Boolean)])];
    if (e.status?.trim()) set['changes.status'] = e.status.trim();
    if (e.comment?.trim()) set['changes.comment'] = e.comment.trim();
    if (e.sprint?.trim()) set['changes.sprint'] = e.sprint.trim();
    if (e.dueDate?.trim()) set['changes.dueDate'] = e.dueDate.trim();
    const se = e.sprintEdit;
    if (se && (se.name.trim() || se.startDate.trim() || se.endDate.trim() || se.goal.trim() || se.state)) set['changes.sprintEdit'] = Object.fromEntries(Object.entries(se).filter(([, v]) => typeof v === 'string' && v.trim()));
    const cs = e.createSprint;
    if (cs?.name.trim()) set['changes.createSprint'] = Object.fromEntries(Object.entries(cs).filter(([, v]) => typeof v === 'string' && v.trim()));
    for (const sec of e.sections ?? []) {
      const list = sec.name === 'stepsToReproduce' || sec.name === 'acceptanceCriteria';
      const v = list ? sec.items.map((x) => x.trim()).filter(Boolean) : sec.text.trim();
      if (Array.isArray(v) ? v.length : v) set[`changes.sections.${sec.name}`] = v;
    }
    const ops = draft.linkOps.filter((l) => !l.done);
    for (const l of out.links ?? []) {
      const url = l.url.trim();
      if (l.op !== 'remove' && !safeUrl(url)) continue;
      if (ops.some((x) => x.op === l.op && x.url === url)) continue;
      (push['linkOps'] ??= []).push({ op: l.op, url, ...(l.op === 'replace' ? { oldUrl: l.oldUrl.trim() } : {}), ...(l.label.trim() ? { label: l.label.trim() } : {}), done: false });
    }
    const att = out.attachment;
    const existing = attachmentsOf(draft);
    if ((att.intent === 'remove' || att.intent === 'replace') && att.existingId) {
      const old = existing.find((a) => a.id === att.existingId);
      if (old && att.intent === 'remove' && !draft.attachmentOps.some((a) => a.op === 'remove' && a.jiraAttachmentId === old.id)) {
        (push['attachmentOps'] ??= []).push({ op: 'remove', jiraAttachmentId: old.id, filename: old.filename, done: false });
      }
      if (old && att.intent === 'replace') {
        // The newest file collected for this edit becomes the replacement; else the next one will.
        const i = draft.attachmentOps.map((a, n) => ({ a, n })).reverse().find(({ a }) => a.op === 'add' && !a.done && a.localId)?.n;
        if (i !== undefined) {
          set[`attachmentOps.${i}.op`] = 'replace';
          set[`attachmentOps.${i}.jiraAttachmentId`] = old.id;
          set[`attachmentOps.${i}.replaces`] = old.filename;
        } else set['pendingReplace'] = old.id;
      }
    }
    const update: Record<string, unknown> = { $set: set };
    if (Object.keys(push).length) update['$push'] = Object.fromEntries(Object.entries(push).map(([k, v]) => [k, { $each: v }]));
    await this.o.db.collection('issue_drafts').updateOne({ _id: new ObjectId(draft.id) }, update);
    return ['changes.assignee', 'changes.fixVersions', 'changes.affectedVersions', 'changes.components', 'changes.createVersions', 'changes.status', 'changes.sprint', 'changes.priority', 'changes.dueDate', 'changes.sprintEdit', 'changes.createSprint'].some((k) => k in set);
  }

  /** Check people / versions / components / workflow against Jira; a problem becomes the next question. */
  private async checkInJira(line: Utterance, draftId: string): Promise<string | null> {
    const r = await this.o.internal(`/issues/${draftId}/validate`, {});
    if (r.status !== 200) return this.phrase(line, `The change could not be checked in Jira: ${String(r.body['message'] ?? `server answered ${r.status}`)}. Nothing was saved.`);
    const problems = (r.body['problems'] as Array<{ message: string; options: string[] }> | undefined) ?? [];
    if (!problems.length) return null;
    return this.phrase(line, `Before saving, this must be cleared up (nothing was changed): ${problems.map((p) => `${p.message}${p.options.length ? ` Options: ${p.options.join('; ')}.` : ''}`).join(' ')} Ask about exactly that.`);
  }

  private async storeScreenshot(draftId: string, shot: { name: string; data: Buffer }, speaker: Speaker): Promise<string> {
    const id = randomBytes(12).toString('hex');
    await this.o.db.collection<{ _id: string } & Record<string, unknown>>('issue_attachments').insertOne({
      _id: id, draftId, meetingCode: this.o.meetingCode, name: shot.name, mime: 'image/png', size: shot.data.length, data: shot.data, createdAt: new Date(),
    });
    await this.o.db.collection('issue_drafts').updateOne(
      { _id: new ObjectId(draftId) },
      { $push: { 'evidence.attachments': { id, kind: 'screenshot', name: shot.name, mime: 'image/png', size: shot.data.length, status: 'ready', addedBy: speaker.name, at: new Date() } } as never, $set: { 'evidence.decision': 'collected' } },
    );
    return id;
  }

  private async create(type: 'bug' | 'story' | 'task', speaker: Speaker, mode: 'create' | 'edit' = 'create'): Promise<DraftView> {
    const res = await this.o.db.collection('issue_drafts').insertOne({
      meetingCode: this.o.meetingCode, sessionId: this.o.sessionId, hostId: this.o.hostId() ?? '', requestedBy: speaker, type, status: 'drafting', mode,
      fields: {}, missing: [], evidence: { decision: 'undecided', attachments: [] }, createdAt: new Date(), updatedAt: new Date(),
    });
    await this.reload();
    return this.drafts.find((d) => d.id === String(res.insertedId))!;
  }

  /** Outcomes are put into words by the model too (no canned phrases). */
  private async phrase(line: Utterance, situation: string): Promise<string> {
    try {
      const out = await this.o.call(z.object({ say: S }), {
        system: 'You are the meeting assistant. Say the given situation to the participant in one or two short, natural spoken sentences, in the language of their line. Keep issue keys exactly as given.',
        prompt: `Participant (${line.speakerName}) said: "${line.text}"\nSituation: ${situation}`,
        temperature: 0.4,
        task: 'jira',
      });
      return out.say.trim();
    } catch {
      return situation;
    }
  }
}

/** "Affects versions (options: 2.4, 2.5); Team" – what the project requires, for the assistant to ask. */
function needsText(needs: Array<{ name: string; options?: string[] }>): string {
  return needs.map((n) => (n.options?.length ? `${n.name} (options: ${n.options.join(', ')})` : n.name)).join('; ');
}

/** Only http(s) links are ever written (as server/src/integrations/jiraIssues.ts safeUrl). */
export const safeUrl = (u: string): boolean => /^https?:\/\/[^\s<>"]+$/i.test(u.trim());

/** The existing issue's attachments (as loaded for the edit). */
export function attachmentsOf(d: DraftView): Array<{ id: string; filename: string }> {
  const list = (d.original?.['attachments'] as Array<{ id?: string; filename?: string }> | undefined) ?? [];
  return list.filter((a) => a.id).map((a) => ({ id: String(a.id), filename: String(a.filename ?? '') }));
}

/** The changes an edit draft would make, in plain words (as the server's describeEdit). */
export function describeChanges(d: DraftView): string[] {
  const c = d.changes as { summary?: string; priority?: string; assignee?: string; labels?: string[]; description?: string; sections?: Record<string, string | string[]> };
  const o = d.original ?? {};
  const out: string[] = [];
  for (const k of ['summary', 'priority', 'assignee'] as const) if (c[k] !== undefined) out.push(`${k}: "${String(o[k] ?? '')}" -> "${c[k]}"`);
  if (c.labels) out.push(`labels -> ${c.labels.join(', ') || 'none'}`);
  if (c.description !== undefined) out.push('description text replaced');
  for (const [k, v] of Object.entries(c.sections ?? {})) out.push(`${k} -> ${Array.isArray(v) ? v.join(' / ') : v}`);
  const x = d.changes as { fixVersions?: { op: string; names: string[] }; affectedVersions?: { op: string; names: string[] }; components?: { op: string; names: string[] }; status?: string; comment?: string; createVersions?: string[] };
  for (const k of ['fixVersions', 'affectedVersions', 'components'] as const) if (x[k]) out.push(`${k}: ${x[k]!.op} ${x[k]!.names.join(', ') || '(none)'}`);
  for (const v of x.createVersions ?? []) out.push(`create version ${v}`);
  if (x.status) out.push(`status -> ${x.status}`);
  if (x.comment) out.push(`comment: ${x.comment}`);
  const y = d.changes as { sprint?: string; dueDate?: string };
  if (y.sprint) out.push(`sprint -> ${y.sprint}`);
  if (y.dueDate) out.push(`due date -> ${y.dueDate}`);
  const z2 = d.changes as { sprintEdit?: Record<string, string>; createSprint?: Record<string, string> };
  if (z2.createSprint) out.push(`create sprint ${z2.createSprint['name']}${z2.createSprint['startDate'] ? ` ${z2.createSprint['startDate']} -> ${z2.createSprint['endDate'] ?? '?'}` : ''}`);
  if (z2.sprintEdit) out.push(`change sprint ${z2.sprintEdit['sprint'] || '(this issue\'s)'}: ${Object.entries(z2.sprintEdit).filter(([k]) => k !== 'sprint').map(([k, v]) => `${k} ${v}`).join(', ')}`);
  for (const l of d.linkOps.filter((x) => !x.done)) out.push(l.op === 'replace' ? `link ${l.oldUrl} -> ${l.url}` : `${l.op} link ${l.url}`);
  for (const a of d.attachmentOps.filter((x) => !x.done)) out.push(a.op === 'replace' ? `replace attachment ${a.jiraAttachmentId} with ${a.filename}` : `${a.op} attachment ${a.filename ?? a.jiraAttachmentId ?? ''}`.trim());
  return out;
}

/** For the notes: open drafts and created issues (so later talk recognises them). */
export function renderIssues(drafts: DraftView[]): string {
  const lines: string[] = [];
  for (const d of drafts) {
    if (d.jira) lines.push(`- ${d.jira.key} (${d.type}): ${d.fields.summary ?? ''} – created`);
    else if (d.mode === 'edit' && d.target) lines.push(`- ${d.target.key}: ${d.target.summary} – ${d.status === 'applied' ? 'updated' : `edit ${d.status}`}`);
    else if (OPEN.has(d.status)) lines.push(`- Draft ${d.type}: ${d.fields.summary ?? '(no title yet)'} – ${d.status}${d.missing.length ? `, missing ${d.missing.join(', ')}` : ''}`);
  }
  return lines.length ? `Jira issues:\n${lines.join('\n')}` : '';
}
