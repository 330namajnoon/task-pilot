import {
  applySetCookies,
  cookieHeader,
  loadSession,
  saveSession,
  type JiraSession,
} from "./session.js";

export class JiraAuthError extends Error {}

type Query = Record<string, string | number | boolean | undefined>;

export interface JiraUser {
  name: string;
  key?: string;
  displayName: string;
  emailAddress?: string;
}

export interface JiraWorklog {
  id: string;
  author: JiraUser;
  started: string;
  timeSpentSeconds: number;
  comment?: string;
}

export interface JiraIssue {
  key: string;
  fields: Record<string, unknown> & {
    summary?: string;
    description?: string | null;
    status?: { name: string };
    issuetype?: { name: string };
    priority?: { name: string } | null;
    assignee?: JiraUser | null;
    reporter?: JiraUser | null;
    labels?: string[];
    timeoriginalestimate?: number | null;
    timespent?: number | null;
    comment?: { comments: { author: JiraUser; created: string; body: string }[]; total: number };
  };
}

export interface JiraTransition {
  id: string;
  name: string;
  to: { name: string };
}

export type FetchLike = typeof fetch;

/**
 * Jira Server / Data Center REST client authenticated with the browser cookies saved by
 * jira_login. Renewed cookies (JSESSIONID re-issued through "remember my login") are persisted.
 */
export class JiraClient {
  constructor(
    readonly session: JiraSession,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly persist: (s: JiraSession) => void = saveSession,
  ) {}

  static fromStore(fetchImpl?: FetchLike): JiraClient {
    const session = loadSession();
    if (!session?.cookies.length) {
      throw new JiraAuthError("Not logged in to Jira. Run jira_login first.");
    }
    return new JiraClient(session, fetchImpl);
  }

  async request<T>(
    method: string,
    path: string,
    { query, body }: { query?: Query; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(path.replace(/^\//, ""), `${this.session.baseUrl}/`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      Cookie: cookieHeader(this.session),
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    // Jira's XSRF check rejects cookie-authenticated writes without this header.
    if (method !== "GET") headers["X-Atlassian-Token"] = "no-check";

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });

    if (applySetCookies(this.session, res.headers.getSetCookie?.() ?? [])) {
      this.persist(this.session);
    }

    const loginReason = res.headers.get("x-seraph-loginreason") ?? "";
    if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
      throw new JiraAuthError("Jira session expired or invalid. Run jira_login again.");
    }
    if (res.status === 403 && loginReason.includes("AUTHENTICATION_DENIED")) {
      throw new JiraAuthError(
        "Jira denied the login (too many attempts, CAPTCHA required). Log in once in the browser, then run jira_login.",
      );
    }
    const text = await res.text();
    if (!res.ok)
      throw new Error(`Jira ${method} ${url.pathname} → ${res.status}: ${errorText(text)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  myself(): Promise<JiraUser> {
    return this.request("GET", "rest/api/2/myself");
  }

  search(jql: string, fields: string[], maxResults = 20, startAt = 0) {
    return this.request<{ total: number; issues: JiraIssue[] }>("POST", "rest/api/2/search", {
      body: { jql, fields, maxResults, startAt },
    });
  }

  issue(key: string, fields?: string[]): Promise<JiraIssue> {
    return this.request("GET", `rest/api/2/issue/${encodeURIComponent(key)}`, {
      query: { fields: fields?.join(",") },
    });
  }

  addComment(key: string, body: string): Promise<{ id: string }> {
    return this.request("POST", `rest/api/2/issue/${encodeURIComponent(key)}/comment`, {
      body: { body },
    });
  }

  async transitions(key: string): Promise<JiraTransition[]> {
    const res = await this.request<{ transitions: JiraTransition[] }>(
      "GET",
      `rest/api/2/issue/${encodeURIComponent(key)}/transitions`,
    );
    return res.transitions;
  }

  transition(key: string, id: string, comment?: string): Promise<void> {
    return this.request("POST", `rest/api/2/issue/${encodeURIComponent(key)}/transitions`, {
      body: {
        transition: { id },
        ...(comment ? { update: { comment: [{ add: { body: comment } }] } } : {}),
      },
    });
  }

  updateFields(key: string, fields: Record<string, unknown>): Promise<void> {
    return this.request("PUT", `rest/api/2/issue/${encodeURIComponent(key)}`, { body: { fields } });
  }

  async worklogs(key: string): Promise<JiraWorklog[]> {
    const res = await this.request<{ worklogs: JiraWorklog[] }>(
      "GET",
      `rest/api/2/issue/${encodeURIComponent(key)}/worklog`,
    );
    return res.worklogs;
  }

  addWorklog(
    key: string,
    log: { started: Date; minutes: number; comment?: string },
  ): Promise<JiraWorklog> {
    return this.request("POST", `rest/api/2/issue/${encodeURIComponent(key)}/worklog`, {
      query: { adjustEstimate: "auto" },
      body: {
        started: jiraDateTime(log.started),
        timeSpentSeconds: log.minutes * 60,
        ...(log.comment ? { comment: log.comment } : {}),
      },
    });
  }

  deleteWorklog(key: string, id: string): Promise<void> {
    return this.request(
      "DELETE",
      `rest/api/2/issue/${encodeURIComponent(key)}/worklog/${encodeURIComponent(id)}`,
      { query: { adjustEstimate: "auto" } },
    );
  }
}

function errorText(text: string): string {
  try {
    const json = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> };
    const parts = [
      ...(json.errorMessages ?? []),
      ...Object.entries(json.errors ?? {}).map(([k, v]) => `${k}: ${v}`),
    ];
    if (parts.length) return parts.join("; ");
  } catch {
    // not JSON
  }
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** Local time as Jira expects it: 2026-11-20T09:00:00.000+0100 */
export function jiraDateTime(date: Date): string {
  const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`
  );
}

/** Local YYYY-MM-DD of a Jira timestamp such as 2026-11-20T09:00:00.000+0100. */
export function jiraLocalDay(started: string): string {
  const d = new Date(started.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
