// Run by .github/workflows/clickup-reminders.yml. Usage: bun scripts/clickup-reminders.ts [--check|--dry-run|--any-hour]
import { createClient } from "@supabase/supabase-js";
import {
  BESA_CLIENTS_LIST_ID, MARKERS, PAID_FIELD, PAID_FIELD_TYPES, TAGS, isPaidField, isReminderTime, londonDate,
  nextReminderNumber, paidFieldText, reminderCandidates, reminderText,
  type ReminderInvoice, type ReminderProject, type ReminderRun,
} from "../src/lib/clickupReminders";

const args = new Set(process.argv.slice(2));
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CLICKUP_REMINDERS_TOKEN } = process.env;
for (const [name, value] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CLICKUP_REMINDERS_TOKEN })) {
  if (!value) { console.error(`Missing GitHub secret ${name}`); process.exit(1); }
}
const db = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

async function clickup<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`https://api.clickup.com/api/v2${path}`, {
    ...init, headers: { Authorization: CLICKUP_REMINDERS_TOKEN!, "Content-Type": "application/json" },
  });
  if (!res.ok) throw new Error(`ClickUp ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

async function readAll<T>(table: string, columns: string): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(columns).order(columns.split(",")[0]).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...((data ?? []) as T[]));
    if ((data ?? []).length < 1000) return rows;
  }
}

interface ClickUpTask { id: string; status?: { status?: string }; custom_fields?: { name?: string; value?: unknown }[] }
interface LiveTask { status: string | null; paidField: string | null }

/** The tasks currently in the ClickUp list (archived ones excluded), with their status and
 *  'Invoices paid' field as they are right now. besa_projects keeps projects deleted in ClickUp
 *  if they have pricing runs (see besa_pipeline's prune_deleted_projects); commenting on one
 *  fails and would fail every daily run, so only tasks found here are reminded. */
async function liveTasks(): Promise<Map<string, LiveTask>> {
  const live = new Map<string, LiveTask>();
  for (let page = 0; ; page++) {
    const { tasks, last_page } = await clickup<{ tasks: ClickUpTask[]; last_page?: boolean }>(
      `/list/${BESA_CLIENTS_LIST_ID}/task?page=${page}&include_closed=true`);
    for (const t of tasks) live.set(t.id, { status: t.status?.status ?? null, paidField: paidFieldText(t.custom_fields) });
    if (!tasks.length || (last_page ?? tasks.length < 100)) return live;
  }
}

if (args.has("--check")) {
  const me = await clickup<{ user: { username: string } }>("/user");
  console.log(`ClickUp key OK — comments will post as ${me.user.username}`);
  const { error } = await db.from("invoices").select("id").limit(1);
  if (error) throw new Error(`Supabase key failed: ${error.message}`);
  const { error: rlsError, count } = await db.from("besa_projects").select("project_id", { count: "exact", head: true });
  if (rlsError) throw new Error(`Supabase key failed: ${rlsError.message}`);
  if (!count) throw new Error("Supabase key reads no projects — it is probably the publishable key, not the secret key.");
  console.log(`Supabase key OK — reads ${count} projects`);
  // A misnamed or wrongly typed field would be ignored without a word, and reminders would never stop.
  const { fields } = await clickup<{ fields: { name: string; type: string }[] }>(`/list/${BESA_CLIENTS_LIST_ID}/field`);
  const paid = fields.find((f) => isPaidField(f.name));
  if (!paid) throw new Error(`No '${PAID_FIELD}' field on the BESA Clients list — create it as a Text field in ClickUp.`);
  if (!PAID_FIELD_TYPES.includes(paid.type)) {
    throw new Error(`The '${PAID_FIELD}' field is a ${paid.type} field — it must be a Text field so people can type invoice codes.`);
  }
  console.log(`'${PAID_FIELD}' field OK`);
  process.exit(0);
}

const now = new Date();
if (!args.has("--any-hour") && !args.has("--dry-run") && !isReminderTime(now)) {
  console.log("Outside 08:16–20:00 UK time — skipping this run."); process.exit(0);
}
const dryRun = args.has("--dry-run");
const [projects, invoices, runs] = await Promise.all([
  readAll<ReminderProject>("besa_projects", "project_id,project_name,project_status"),
  readAll<ReminderInvoice>("invoices", "id,project_number,besa_project_id,document_type,invoice_code,valid_until"),
  readAll<ReminderRun>("app_runs", "id,project_number,besa_project_id"),
]);
const live = await liveTasks();
// ClickUp's status right now wins over the copy in besa_projects, which the pipeline last
// refreshed up to an hour ago - so a task moved to Paid Invoice this morning isn't reminded.
const current = projects.map((p) => ({ ...p, project_status: live.get(p.project_id)?.status ?? p.project_status }));
const paidFields = new Map([...live].map(([id, t]) => [id, t.paidField]));
let failed = 0;
for (const c of reminderCandidates(current, invoices, runs, londonDate(now), paidFields)) {
  if (!live.has(c.taskId)) { console.log(`skip  ${c.projectName}: no longer in ClickUp (deleted or archived)`); continue; }
  try {
    const { comments } = await clickup<{ comments: { comment_text: string; date: string }[] }>(`/task/${c.taskId}/comment`);
    const previous = comments.filter((m) => m.comment_text?.includes(MARKERS[c.kind])).map((m) => Number(m.date));
    const n = nextReminderNumber(previous, now.getTime());
    if (n === null) { console.log(`skip  ${c.projectName}: reminded less than 7 days ago`); continue; }
    const text = reminderText(c, n);
    if (!dryRun) {
      const comment = [...TAGS[c.kind].flatMap((id) => [{ type: "tag", user: { id } }, { text: " " }]), { text }];
      await clickup(`/task/${c.taskId}/comment`, { method: "POST", body: JSON.stringify({ comment, notify_all: false }) });
    }
    console.log(`${dryRun ? "would post" : "posted"}  ${text}`);
  } catch (e) {
    failed++; console.error(`FAILED ${c.projectName}:`, e instanceof Error ? e.message : e);
  }
}
if (failed) process.exit(1);
