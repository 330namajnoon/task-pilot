import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  JiraClient,
  jiraLocalDay,
  type FetchLike,
  type JiraIssue,
  type JiraUser,
} from "../jira/client.js";
import { browserLogin } from "../jira/login.js";
import { loadSession, normalizeBaseUrl, saveSession } from "../jira/session.js";
import { createTask, getTask, listTasks, type Task } from "../store/tasks.js";
import { dayRange, formatMinutes, localDate, parseLocalDate } from "../time/dates.js";
import { summarizeRange } from "../time/queries.js";
import { currentBranch, currentProject, guard } from "./common.js";

/** Swappable in tests. */
export const jiraDeps = {
  fetch: ((...args: Parameters<typeof fetch>) => fetch(...args)) as FetchLike,
  login: browserLogin,
};

const client = () => JiraClient.fromStore(jiraDeps.fetch);

const KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;
const keySchema = z
  .string()
  .transform((k) => k.trim().toUpperCase())
  .refine((k) => KEY_PATTERN.test(k), "expected an issue key such as STORE-6042")
  .describe("Issue key, e.g. STORE-6042.");
const daySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .describe("Day as YYYY-MM-DD.");
const timeSchema = z.string().regex(/^\d{2}:\d{2}$/, "expected HH:MM");

const LIST_FIELDS = ["summary", "status", "assignee", "issuetype", "priority"];

function who(user: JiraUser | null | undefined): string {
  return user ? user.displayName : "unassigned";
}

function issueLine(issue: JiraIssue): string {
  const f = issue.fields;
  return `${issue.key} · ${f.status?.name ?? "?"} · ${f.issuetype?.name ?? "?"} · ${who(f.assignee)} · ${f.summary ?? ""}`;
}

function at(day: string, time: string): Date {
  const date = parseLocalDate(day);
  const [h, m] = time.split(":").map(Number);
  date.setHours(h!, m!, 0, 0);
  return date;
}

/** The Jira issue a task-pilot task books its time to, if any. */
export function jiraKeyOf(task: Task): string | undefined {
  const ref = task.externalRef?.trim().toUpperCase();
  if (ref && KEY_PATTERN.test(ref)) return ref;
  return KEY_PATTERN.test(task.id) ? task.id : undefined;
}

function truncate(text: string, max: number): string {
  return text.length > max
    ? `${text.slice(0, max)}\n… (${text.length - max} more characters)`
    : text;
}

export function registerJiraTools(server: McpServer): void {
  server.registerTool(
    "jira_login",
    {
      title: "Log in to Jira",
      description:
        "Opens the Jira login page in a browser window (a dedicated Chrome/Edge/Brave profile) and waits until the user " +
        "has logged in, then saves the session cookies for the other jira_* tools. Tell the user to log in in that window " +
        "and to tick 'Remember my login' so the session lasts. Run it the first time and whenever a tool says the session expired.",
      inputSchema: {
        baseUrl: z
          .string()
          .optional()
          .describe(
            "Jira URL, e.g. https://jira.example.com. Default: the one of the saved session.",
          ),
        timeoutMin: z
          .number()
          .int()
          .min(1)
          .max(15)
          .optional()
          .describe("Minutes to wait (default 5)."),
      },
    },
    guard(async ({ baseUrl, timeoutMin = 5 }) => {
      const url = baseUrl ?? process.env.TASK_PILOT_JIRA_URL ?? loadSession()?.baseUrl;
      if (!url) throw new Error("Give the Jira URL (baseUrl) for the first login.");
      const session = await jiraDeps.login({
        baseUrl: normalizeBaseUrl(url),
        timeoutMs: timeoutMin * 60_000,
        probe: async (candidate) => {
          const me = await new JiraClient(candidate, jiraDeps.fetch, () => {}).myself();
          return { name: me.name, displayName: me.displayName };
        },
      });
      saveSession(session);
      const remembered = session.cookies.some((c) => c.name.startsWith("seraph.rememberme"));
      return [
        `Logged in to ${session.baseUrl} as ${session.user?.displayName} (${session.user?.name}).`,
        remembered
          ? "'Remember my login' is on: the session renews itself."
          : "'Remember my login' was not ticked: the session ends when Jira's idle timeout expires.",
      ].join("\n");
    }),
  );

  server.registerTool(
    "jira_status",
    {
      title: "Jira session status",
      description: "Says whether the saved Jira session still works and as which user.",
      inputSchema: {},
    },
    guard(async () => {
      const session = loadSession();
      if (!session) return "Not logged in to Jira. Run jira_login.";
      const me = await client().myself();
      return `Logged in to ${session.baseUrl} as ${me.displayName} (${me.name}).`;
    }),
  );

  server.registerTool(
    "jira_search",
    {
      title: "Search Jira issues",
      description:
        "Searches issues with JQL, e.g. 'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC' " +
        "or 'sprint in openSprints() AND project = STORE'.",
      inputSchema: {
        jql: z.string().min(1),
        maxResults: z.number().int().min(1).max(100).optional().describe("Default 20."),
        startAt: z.number().int().min(0).optional(),
      },
    },
    guard(async ({ jql, maxResults = 20, startAt = 0 }) => {
      const res = await client().search(jql, LIST_FIELDS, maxResults, startAt);
      if (!res.issues.length) return `No issues for: ${jql}`;
      const shown = `${startAt + 1}-${startAt + res.issues.length} of ${res.total}`;
      return [`${shown} issues:`, ...res.issues.map(issueLine)].join("\n");
    }),
  );

  server.registerTool(
    "jira_issue",
    {
      title: "Read a Jira issue",
      description:
        "Reads an issue: status, assignee, estimate and time spent, description, the latest comments and the transitions available now.",
      inputSchema: {
        key: keySchema,
        comments: z
          .number()
          .int()
          .min(0)
          .max(50)
          .optional()
          .describe("Latest comments to show (default 5)."),
      },
    },
    guard(async ({ key, comments = 5 }) => {
      const jira = client();
      const [issue, transitions] = await Promise.all([
        jira.issue(key, [
          ...LIST_FIELDS,
          "reporter",
          "labels",
          "description",
          "timeoriginalestimate",
          "timespent",
          "comment",
          "parent",
        ]),
        jira.transitions(key).catch(() => []),
      ]);
      const f = issue.fields;
      const parent = f.parent as { key: string } | undefined;
      const lines = [
        `# ${issue.key} · ${f.summary ?? ""}`,
        `Status: ${f.status?.name ?? "?"} · Type: ${f.issuetype?.name ?? "?"} · Priority: ${f.priority?.name ?? "-"}`,
        `Assignee: ${who(f.assignee)} · Reporter: ${who(f.reporter)}`,
        `Estimate: ${f.timeoriginalestimate ? formatMinutes(f.timeoriginalestimate / 60) : "-"} · Logged: ${f.timespent ? formatMinutes(f.timespent / 60) : "0m"}`,
      ];
      if (parent) lines.push(`Parent: ${parent.key}`);
      if (f.labels?.length) lines.push(`Labels: ${f.labels.join(", ")}`);
      lines.push(`URL: ${jira.session.baseUrl}/browse/${issue.key}`);
      lines.push("", "## Description", f.description ? truncate(f.description, 6000) : "(empty)");
      const all = f.comment?.comments ?? [];
      if (comments && all.length) {
        lines.push("", `## Comments (last ${Math.min(comments, all.length)} of ${all.length})`);
        for (const c of all.slice(-comments)) {
          lines.push(
            `- ${c.created.slice(0, 16).replace("T", " ")} ${who(c.author)}: ${truncate(c.body, 1500)}`,
          );
        }
      }
      if (transitions.length) {
        lines.push(
          "",
          `Transitions: ${transitions.map((t) => `${t.name} → ${t.to.name} (${t.id})`).join(", ")}`,
        );
      }
      return lines.join("\n");
    }),
  );

  server.registerTool(
    "jira_comment",
    {
      title: "Comment on a Jira issue",
      description:
        "Adds a comment (Jira wiki markup) to an issue. Confirm the text with the user before posting.",
      inputSchema: { key: keySchema, body: z.string().min(1) },
    },
    guard(async ({ key, body }) => {
      const res = await client().addComment(key, body);
      return `Comment ${res.id} added to ${key}.`;
    }),
  );

  server.registerTool(
    "jira_transition",
    {
      title: "Move a Jira issue",
      description:
        "Moves an issue through its workflow, by transition name (e.g. 'In Progress', 'Done') or id. " +
        "Without a match it lists the available transitions. " +
        "Load the jira-workflow skill first if you haven't: it says which status goes when (e.g. a sub-task gets its hours logged before going to Listo).",
      inputSchema: {
        key: keySchema,
        to: z.string().min(1).describe("Transition name, target status name or transition id."),
        comment: z.string().optional(),
      },
    },
    guard(async ({ key, to, comment }) => {
      const jira = client();
      const transitions = await jira.transitions(key);
      const want = to.trim().toLowerCase();
      const match =
        transitions.find((t) => t.id === to.trim()) ??
        transitions.find((t) => t.name.toLowerCase() === want) ??
        transitions.find((t) => t.to.name.toLowerCase() === want);
      if (!match) {
        throw new Error(
          `No transition "${to}" for ${key}. Available: ${transitions.map((t) => `${t.name} → ${t.to.name} (${t.id})`).join(", ") || "none"}.`,
        );
      }
      await jira.transition(key, match.id, comment);
      return `${key}: ${match.name} → ${match.to.name}.`;
    }),
  );

  server.registerTool(
    "jira_update",
    {
      title: "Edit a Jira issue",
      description:
        "Edits fields of an issue: summary, description, labels, assignee (Jira username), priority, " +
        'or any other field through `fields` (raw Jira REST v2 values, e.g. {"customfield_10002": 5}).',
      inputSchema: {
        key: keySchema,
        summary: z.string().optional(),
        description: z.string().optional(),
        labels: z.array(z.string()).optional().describe("Replaces all labels."),
        assignee: z.string().optional().describe('Username; "" to unassign.'),
        priority: z.string().optional().describe("Priority name."),
        fields: z.record(z.string(), z.unknown()).optional(),
      },
    },
    guard(async ({ key, summary, description, labels, assignee, priority, fields }) => {
      const update: Record<string, unknown> = { ...fields };
      if (summary !== undefined) update.summary = summary;
      if (description !== undefined) update.description = description;
      if (labels !== undefined) update.labels = labels;
      if (assignee !== undefined) update.assignee = assignee ? { name: assignee } : null;
      if (priority !== undefined) update.priority = { name: priority };
      const names = Object.keys(update);
      if (!names.length) throw new Error("Nothing to update.");
      await client().updateFields(key, update);
      return `${key} updated: ${names.join(", ")}.`;
    }),
  );

  server.registerTool(
    "jira_worklog_add",
    {
      title: "Log work on a Jira issue",
      description:
        "Adds a worklog to an issue. Before calling it, load the jira-workflow skill if you haven't: it has the team's rules for placing worklogs. " +
        "Only use amounts the user gives or that come from jira_sync_time. " +
        "Hours go on sub-tasks, never on the parent task. " +
        "Worklogs must never overlap: first run jira_worklog_list for that day and start 15 min after the end of the last worklog (09:00 if the day is empty). " +
        "Nothing is logged between 14:00 and 15:00: a worklog that would cross 14:00 is split in two calls (until 14:00, then the rest from 15:00). " +
        "Show the user the planned day, issue, start, end and duration and call this only after they agree.",
      inputSchema: {
        key: keySchema,
        minutes: z.number().int().min(1).max(1440),
        date: daySchema.optional().describe("Day of the work (default today)."),
        start: timeSchema.describe(
          "Start time HH:MM. Required, never guess it: 15 min after the end of that day's last worklog (see jira_worklog_list), 09:00 if the day is empty, never between 14:00 and 15:00.",
        ),
        comment: z.string().optional(),
      },
    },
    guard(async ({ key, minutes, date, start, comment }) => {
      const day = date ?? localDate(new Date());
      const log = await client().addWorklog(key, { started: at(day, start), minutes, comment });
      return `Logged ${formatMinutes(minutes)} on ${key} (${day} ${start}), worklog ${log.id}.`;
    }),
  );

  server.registerTool(
    "jira_worklog_list",
    {
      title: "My Jira worklogs",
      description:
        "Lists the current user's worklogs in a date range (default today), per day with totals and each worklog's start–end time, " +
        "or every worklog of one issue when `key` is given. Use it before jira_worklog_add to find where the day's last worklog ends.",
      inputSchema: {
        key: keySchema.optional(),
        from: daySchema.optional(),
        to: daySchema.optional(),
      },
    },
    guard(async ({ key, from, to }) => {
      const jira = client();
      if (key) {
        const logs = await jira.worklogs(key);
        if (!logs.length) return `${key} has no worklogs.`;
        return [
          `${key}: ${logs.length} worklogs`,
          ...logs.map(
            (l) =>
              `- ${l.id} · ${l.started.slice(0, 16).replace("T", " ")} · ${formatMinutes(l.timeSpentSeconds / 60)} · ${who(l.author)}${l.comment ? ` · ${l.comment}` : ""}`,
          ),
        ].join("\n");
      }
      const start = from ?? localDate(new Date());
      const end = to ?? start;
      const mine = await myWorklogs(jira, start, end);
      if (!mine.length) return `No worklogs of yours between ${start} and ${end}.`;
      const lines: string[] = [];
      let total = 0;
      for (const day of dayRange(start, end)) {
        const ofDay = mine.filter((w) => w.day === day);
        if (!ofDay.length) continue;
        const sum = ofDay.reduce((s, w) => s + w.minutes, 0);
        total += sum;
        lines.push(`## ${day} · ${formatMinutes(sum)}`);
        for (const w of ofDay) {
          lines.push(
            `- ${w.time}–${addMinutes(w.time, w.minutes)} · ${w.key} · ${formatMinutes(w.minutes)} · worklog ${w.id}${w.comment ? ` · ${w.comment}` : ""} · ${w.summary}`,
          );
        }
      }
      lines.unshift(`Total ${start}..${end}: ${formatMinutes(total)}`, "");
      return lines.join("\n");
    }),
  );

  server.registerTool(
    "jira_worklog_delete",
    {
      title: "Delete a Jira worklog",
      description: "Deletes one worklog (id from jira_worklog_list). Confirm with the user first.",
      inputSchema: { key: keySchema, worklogId: z.string().min(1) },
    },
    guard(async ({ key, worklogId }) => {
      await client().deleteWorklog(key, worklogId);
      return `Worklog ${worklogId} deleted from ${key}.`;
    }),
  );

  server.registerTool(
    "jira_import",
    {
      title: "Create a task from a Jira issue",
      description:
        "Creates a task-pilot task from a Jira issue (id = issue key, title, description, original estimate). " +
        "It is not started: use task_start, or plan it first with task_plan.",
      inputSchema: {
        key: keySchema,
        type: z
          .string()
          .optional()
          .describe("Task type. Default: bug for Jira bugs, feature otherwise."),
      },
    },
    guard(async ({ key, type }) => {
      if (getTask(key)) throw new Error(`Task ${key} already exists. Use task_resume.`);
      const issue = await client().issue(key, [
        "summary",
        "description",
        "issuetype",
        "timeoriginalestimate",
        "labels",
      ]);
      const f = issue.fields;
      const project = currentProject();
      const task = createTask({
        id: key,
        externalRef: key,
        title: f.summary ?? key,
        type: type ?? (/bug/i.test(f.issuetype?.name ?? "") ? "bug" : "feature"),
        description: f.description ? truncate(f.description, 4000) : undefined,
        estimateMin: f.timeoriginalestimate ? Math.round(f.timeoriginalestimate / 60) : undefined,
        tags: f.labels ?? [],
        project,
        branch: currentBranch(project),
      });
      return `Task ${task.id} created from Jira: ${task.title}${task.estimateMin ? ` (estimate ${formatMinutes(task.estimateMin)})` : ""}.`;
    }),
  );

  server.registerTool(
    "jira_sync_time",
    {
      title: "Upload tracked time to Jira",
      description:
        "Compares the time task-pilot tracked per task and day with the user's own Jira worklogs on the linked issue " +
        "(the task's externalRef, or its id when it is an issue key) and logs the difference. " +
        "Without confirm=true it only shows the plan: use it to know how many minutes are missing per sub-task and day. " +
        "Don't upload with confirm=true: it stacks every worklog from one start time and overlaps what the day already has. " +
        "Upload them one by one with jira_worklog_add, placed as the jira-workflow skill says.",
      inputSchema: {
        from: daySchema.optional().describe("Default today."),
        to: daySchema.optional().describe("Default = from."),
        taskId: z.string().optional().describe("Only this task."),
        minMinutes: z
          .number()
          .int()
          .min(1)
          .max(60)
          .optional()
          .describe("Skip differences smaller than this (default 5)."),
        start: timeSchema
          .optional()
          .describe("Worklogs of each day are stacked from this time (default 09:00)."),
        confirm: z
          .boolean()
          .optional()
          .describe("true uploads the worklogs; default false only shows the plan."),
      },
    },
    guard(async ({ from, to, taskId, minMinutes = 5, start = "09:00", confirm = false }) => {
      const first = from ?? localDate(new Date());
      const last = to ?? first;
      const tasks = new Map(listTasks().map((t) => [t.id, t]));
      const summary = summarizeRange(first, last);

      type Row = {
        day: string;
        task: Task;
        key: string;
        tracked: number;
        logged: number;
        diff: number;
      };
      const rows: Row[] = [];
      const skipped = new Set<string>();
      const jira = client();
      const me = await jira.myself();
      const loggedCache = new Map<string, Map<string, number>>();
      const loggedByDay = async (key: string) => {
        let byDay = loggedCache.get(key);
        if (!byDay) {
          byDay = new Map();
          for (const w of await jira.worklogs(key)) {
            if (w.author?.name !== me.name) continue;
            const d = jiraLocalDay(w.started);
            byDay.set(d, (byDay.get(d) ?? 0) + w.timeSpentSeconds / 60);
          }
          loggedCache.set(key, byDay);
        }
        return byDay;
      };

      for (const day of dayRange(first, last)) {
        for (const [id, minutes] of summary.byDay.get(day)?.byTask ?? []) {
          const task = tasks.get(id);
          if (!task || (taskId && task.id !== taskId.trim().toUpperCase())) continue;
          const key = jiraKeyOf(task);
          if (!key) {
            skipped.add(task.id);
            continue;
          }
          const logged = Math.round((await loggedByDay(key)).get(day) ?? 0);
          const tracked = Math.round(minutes);
          rows.push({ day, task, key, tracked, logged, diff: tracked - logged });
        }
      }

      const toLog = rows.filter((r) => r.diff >= minMinutes);
      const lines = rows.map(
        (r) =>
          `${r.day} · ${r.key}${r.key !== r.task.id ? ` (${r.task.id})` : ""} · tracked ${formatMinutes(r.tracked)} · in Jira ${formatMinutes(r.logged)} · ${r.diff >= minMinutes ? `log ${formatMinutes(r.diff)}` : "ok"}`,
      );
      if (skipped.size) lines.push(`Not linked to a Jira issue: ${[...skipped].join(", ")}.`);
      if (!rows.length)
        return [
          `No tracked time on Jira-linked tasks between ${first} and ${last}.`,
          ...lines,
        ].join("\n");
      if (!toLog.length) return [...lines, "", "Nothing to upload."].join("\n");
      if (!confirm) {
        const total = toLog.reduce((s, r) => s + r.diff, 0);
        return [
          ...lines,
          "",
          `Plan: ${toLog.length} worklogs, ${formatMinutes(total)}. Run again with confirm=true to upload.`,
        ].join("\n");
      }

      const cursor = new Map<string, Date>();
      const done: string[] = [];
      for (const r of toLog) {
        const startAt = cursor.get(r.day) ?? at(r.day, start);
        const log = await jira.addWorklog(r.key, {
          started: startAt,
          minutes: r.diff,
          comment: r.task.title,
        });
        cursor.set(r.day, new Date(startAt.getTime() + r.diff * 60_000));
        done.push(`${r.day} · ${r.key} · ${formatMinutes(r.diff)} · worklog ${log.id}`);
      }
      return [`Uploaded ${done.length} worklogs:`, ...done].join("\n");
    }),
  );
}

function addMinutes(time: string, minutes: number): string {
  const [h, m] = time.split(":").map(Number);
  const total = (h ?? 0) * 60 + (m ?? 0) + Math.round(minutes);
  return `${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

interface MyWorklog {
  key: string;
  summary: string;
  id: string;
  day: string;
  time: string;
  minutes: number;
  comment?: string;
}

async function myWorklogs(jira: JiraClient, from: string, to: string): Promise<MyWorklog[]> {
  const me = await jira.myself();
  const jql = `worklogAuthor = currentUser() AND worklogDate >= "${from}" AND worklogDate <= "${to}"`;
  const res = await jira.search(jql, ["summary"], 100);
  const out: MyWorklog[] = [];
  for (const issue of res.issues) {
    for (const w of await jira.worklogs(issue.key)) {
      const day = jiraLocalDay(w.started);
      if (w.author?.name !== me.name || day < from || day > to) continue;
      out.push({
        key: issue.key,
        summary: issue.fields.summary ?? "",
        id: w.id,
        day,
        time: w.started.slice(11, 16),
        minutes: w.timeSpentSeconds / 60,
        comment: w.comment,
      });
    }
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.time.localeCompare(b.time));
}
