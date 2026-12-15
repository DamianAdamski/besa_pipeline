/** Rules for the daily ClickUp reminder comments. Pure so they can be tested. */
export type ReminderKind = "send-invoice" | "check-payment";

/** The ClickUp list holding the BESA projects (BESA_CLIENTS_LIST_ID in besa_pipeline's config.py). */
export const BESA_CLIENTS_LIST_ID = "901205091637";

/** ClickUp user ids in the Mapogos workspace. pricing-team is tagged as Damian and Nicole. */
export const CLICKUP_PEOPLE = { dardan: 152482999, damian: 4714367, nicole: 80488867 } as const;
export const TAGS: Record<ReminderKind, number[]> = {
  "send-invoice": [CLICKUP_PEOPLE.damian, CLICKUP_PEOPLE.nicole],
  "check-payment": [CLICKUP_PEOPLE.dardan],
};

/** Every reminder comment ends with this marker so earlier ones can be counted. */
export const MARKERS: Record<ReminderKind, string> = {
  "send-invoice": "(automatic invoice reminder)",
  "check-payment": "(automatic payment check)",
};

/** ClickUp text field where people list the invoices of a task that have been paid,
 *  e.g. "INV-101, INV-104". Only needed when a project has several invoices: moving the
 *  task to Paid Invoice already stops every reminder for it. */
export const PAID_FIELD = "Invoices paid";

/** Matches the field's name loosely (case, outer spaces), the same way everywhere. */
export const isPaidField = (name: string | undefined) => name?.trim().toLowerCase() === PAID_FIELD.toLowerCase();

/** ClickUp's API names for its Short Text and Text area fields - the types whose value is plain text. */
export const PAID_FIELD_TYPES = ["short_text", "text"];

/** The value of the PAID_FIELD custom field on a ClickUp task, or null when empty or missing. */
export function paidFieldText(customFields: { name?: string; value?: unknown }[] | undefined): string | null {
  const field = customFields?.find((f) => isPaidField(f.name));
  return typeof field?.value === "string" && field.value.trim() ? field.value : null;
}

/** "inv 0101" -> ["INV", "101"], so case, spaces, dashes and leading zeros don't matter. */
const codeParts = (s: string) => (s.toUpperCase().match(/[A-Z]+|\d+/g) ?? []).map((t) => t.replace(/^0+(?=\d)/, ""));

/** Whether invoiceCode is written in the paid field. Whole parts must match, so INV-1010 doesn't count as INV-101. */
export function isListedAsPaid(invoiceCode: string, paidField: string | null | undefined): boolean {
  const want = codeParts(invoiceCode), have = codeParts(paidField ?? "");
  if (!want.length) return false;
  for (let i = 0; i + want.length <= have.length; i++) {
    if (want.every((part, j) => have[i + j] === part)) return true;
  }
  return false;
}

export interface ReminderProject { project_id: string; project_name: string | null; project_status: string | null }
export interface ReminderInvoice {
  project_number: string | null; besa_project_id: string | null; document_type: string | null;
  invoice_code: string | null; valid_until: string | null;
}
export interface ReminderRun { project_number: string | null; besa_project_id: string | null }
export interface ReminderCandidate { taskId: string; kind: ReminderKind; projectName: string; invoiceCodes: string[] }

const norm = (s: string | null) => (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const projectKey = (v: string | null) =>
  (v ?? "").trim().toUpperCase().replace(/^PRJ\s*0*/, "").replace(/^0+(?=\d)/, "");

/** Which ClickUp tasks need a reminder today, before the 7-day repeat check.
 *  paidFields: task id -> that task's PAID_FIELD text. A task in Paid Invoice is skipped
 *  before the field is even looked at, so that status always wins. */
export function reminderCandidates(
  projects: ReminderProject[], invoices: ReminderInvoice[], runs: ReminderRun[], today: string,
  paidFields: Map<string, string | null> = new Map(),
): ReminderCandidate[] {
  const taskByNumber = new Map<string, string>();
  for (const run of runs) {
    const key = projectKey(run.project_number);
    if (key && run.besa_project_id) taskByNumber.set(key, run.besa_project_id);
  }
  const byTask = new Map<string, ReminderInvoice[]>();
  for (const inv of invoices) {
    if (inv.document_type !== "invoice" || !inv.invoice_code?.trim()) continue;
    const task = inv.besa_project_id || taskByNumber.get(projectKey(inv.project_number));
    if (!task) continue;
    byTask.set(task, [...(byTask.get(task) ?? []), inv]);
  }
  const out: ReminderCandidate[] = [];
  for (const p of projects) {
    const status = norm(p.project_status);
    if (status === "paid invoice") continue;
    const projectInvoices = byTask.get(p.project_id) ?? [];
    const name = p.project_name?.trim().replace(/\s+/g, " ") || p.project_id;
    if (status === "completed project not paid" && !projectInvoices.length) {
      out.push({ taskId: p.project_id, kind: "send-invoice", projectName: name, invoiceCodes: [] });
    }
    const overdue = projectInvoices.filter((i) =>
      i.valid_until && /^\d{4}-\d{2}-\d{2}$/.test(i.valid_until) && i.valid_until < today
      && !isListedAsPaid(i.invoice_code!, paidFields.get(p.project_id)));
    if (overdue.length) {
      out.push({ taskId: p.project_id, kind: "check-payment", projectName: name, invoiceCodes: overdue.map((i) => i.invoice_code!.trim()) });
    }
  }
  return out;
}

const DAY = 24 * 60 * 60 * 1000;
/** Returns the number of the reminder to post now, or null when the last one was under 7 days ago. */
export function nextReminderNumber(previousCommentTimes: number[], now: number): number | null {
  if (!previousCommentTimes.length) return 1;
  const last = Math.max(...previousCommentTimes);
  // Half a day of slack, so a reminder posted as late as 19:59 still lets next week's first run (from 08:16) post.
  return now - last >= 6.5 * DAY ? previousCommentTimes.length + 1 : null;
}

const ORDINALS = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth", "Tenth"];
export const ordinal = (n: number) => ORDINALS[n - 1] ?? `${n}th`;

export function reminderText(c: ReminderCandidate, n: number): string {
  const label = `${ordinal(n)} reminder`;
  if (c.kind === "send-invoice") {
    return `${label}: ${c.projectName} is completed but has no invoice yet. Please create and send the invoice. ${MARKERS[c.kind]}`;
  }
  const many = c.invoiceCodes.length > 1, codes = c.invoiceCodes.join(", ");
  return `${label}: ${many ? "invoices" : "invoice"} ${codes} for ${c.projectName} ${many ? "are" : "is"} past the due date and not marked paid. Please check whether payment arrived; if not, email the client a reminder. If ${many ? "they have" : "it has"} been paid, move the task to Paid Invoice or add ${codes} to the '${PAID_FIELD}' field. ${MARKERS[c.kind]}`;
}

/** Whether a scheduled run may post: 08:16 to 20:00 UK time, through clock changes. GitHub often
 *  starts scheduled runs hours late or drops them, so the workflow tries hourly and the first run
 *  in this window posts; later runs find today's comment and skip (nextReminderNumber). Ending at
 *  20:00 means nobody is tagged at night, and keeps a week between reminders from falling under
 *  nextReminderNumber's 6.5-day threshold (latest 19:59 to earliest 08:16 is still 6.5 days + 17 min). */
export function isReminderTime(now: Date): boolean {
  const [h, m] = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .format(now).split(":").map(Number);
  const minutes = h * 60 + m;
  return minutes >= 8 * 60 + 16 && minutes < 20 * 60;
}
export const londonDate = (now: Date) => now.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
