import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { statSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jiraDateTime, jiraLocalDay } from "../src/jira/client.js";
import {
  applySetCookies,
  cookieHeader,
  loadSession,
  saveSession,
  type JiraSession,
} from "../src/jira/session.js";
import { createServer } from "../src/server.js";
import { paths } from "../src/store/paths.js";
import { createTask, getTask } from "../src/store/tasks.js";
import { appendEntry } from "../src/store/time.js";
import { jiraDeps } from "../src/tools/jira.js";
import { at, useTempHome } from "./helpers.js";

useTempHome();

const BASE = "https://jira.test";
const DAY = "2026-10-09";
const ME = { name: "sina", displayName: "Sina M" };

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

let seen: Seen[];
let worklogs: Record<
  string,
  { id: string; author: typeof ME; started: string; timeSpentSeconds: number }[]
>;
let expired: boolean;
const realFetch = jiraDeps.fetch;
const realLogin = jiraDeps.login;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function fakeJira(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const headers = init?.headers as Record<string, string>;
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  seen.push({ method, path: url.pathname, headers, body });
  if (expired) return json({ errorMessages: ["no"] }, 401);
  const p = url.pathname;
  if (p === "/rest/api/2/myself") {
    return json(ME, 200, { "set-cookie": "JSESSIONID=renewed; Path=/; HttpOnly" });
  }
  if (p === "/rest/api/2/search") {
    return json({
      total: 1,
      issues: [
        { key: "STORE-1", fields: { summary: "Login", status: { name: "Open" }, assignee: ME } },
      ],
    });
  }
  const m = p.match(/^\/rest\/api\/2\/issue\/([^/]+)(\/.*)?$/);
  if (m) {
    const [, key, rest] = m;
    if (!rest) {
      return json({
        key,
        fields: {
          summary: "Login page",
          issuetype: { name: "Bug" },
          timeoriginalestimate: 7200,
          labels: ["web"],
        },
      });
    }
    if (rest === "/transitions" && method === "GET") {
      return json({ transitions: [{ id: "21", name: "Start", to: { name: "In Progress" } }] });
    }
    if (rest === "/transitions") return json(undefined, 204);
    if (rest === "/worklog" && method === "GET") return json({ worklogs: worklogs[key!] ?? [] });
    if (rest === "/worklog") return json({ id: String(100 + seen.length) }, 201);
  }
  return json({ errorMessages: [`unexpected ${method} ${p}`] }, 404);
}

let client: Client;

beforeEach(async () => {
  seen = [];
  worklogs = {};
  expired = false;
  jiraDeps.fetch = fakeJira as typeof fetch;
  saveSession({
    baseUrl: BASE,
    cookies: [
      { name: "JSESSIONID", value: "abc", domain: "jira.test", path: "/" },
      {
        name: "seraph.rememberme.cookie",
        value: "rm",
        domain: "jira.test",
        path: "/",
        expires: 4_000_000_000,
      },
      { name: "other", value: "x", domain: "example.com", path: "/" },
    ],
    savedAt: new Date().toISOString(),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverSide);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
});

afterEach(() => {
  jiraDeps.fetch = realFetch;
  jiraDeps.login = realLogin;
});

async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  const text = result.content.map((c) => c.text).join("\n");
  if (result.isError) throw new Error(text);
  return text;
}

describe("jira session", () => {
  it("sends only the Jira cookies and keeps the file private", () => {
    const session = loadSession()!;
    expect(cookieHeader(session)).toBe("JSESSIONID=abc; seraph.rememberme.cookie=rm");
    expect(statSync(paths.jiraSession()).mode & 0o777).toBe(0o600);
  });

  it("applies renewed and deleted cookies", () => {
    const session: JiraSession = {
      baseUrl: BASE,
      cookies: [{ name: "JSESSIONID", value: "a", domain: "jira.test", path: "/" }],
      savedAt: "",
    };
    expect(applySetCookies(session, ["JSESSIONID=b; Path=/; HttpOnly"])).toBe(true);
    expect(session.cookies[0]!.value).toBe("b");
    expect(applySetCookies(session, ["JSESSIONID=b; Path=/"])).toBe(false);
    expect(applySetCookies(session, ["JSESSIONID=; Path=/; Max-Age=0"])).toBe(true);
    expect(session.cookies).toHaveLength(0);
  });

  it("formats Jira timestamps in local time", () => {
    const started = jiraDateTime(at("09:30", DAY));
    expect(started).toMatch(/^2026-10-09T09:30:00\.000[+-]\d{4}$/);
    expect(jiraLocalDay(started)).toBe(DAY);
  });
});

describe("jira tools", () => {
  it("logs in through the browser and saves the session", async () => {
    jiraDeps.login = async ({ baseUrl, probe }) => {
      const session = {
        baseUrl,
        cookies: [{ name: "JSESSIONID", value: "new", domain: "jira.test", path: "/" }],
        savedAt: "",
      };
      return { ...session, user: await probe(session) };
    };
    const text = await call("jira_login", { baseUrl: "https://jira.test/" });
    expect(text).toContain("as Sina M (sina)");
    expect(text).toContain("was not ticked");
    // The probe's response renewed JSESSIONID, and the saved session keeps the new value.
    expect(loadSession()?.cookies[0]?.value).toBe("renewed");
  });

  it("searches with the cookies and persists a renewed session", async () => {
    const text = await call("jira_search", { jql: "assignee = currentUser()" });
    expect(text).toContain("STORE-1 · Open · ? · Sina M · Login");
    expect(seen[0]?.headers.Cookie).toContain("JSESSIONID=abc");
    await call("jira_status");
    expect(loadSession()?.cookies.find((c) => c.name === "JSESSIONID")?.value).toBe("renewed");
  });

  it("sends the XSRF header on writes and resolves transitions by status name", async () => {
    expect(await call("jira_transition", { key: "store-1", to: "in progress" })).toBe(
      "STORE-1: Start → In Progress.",
    );
    const post = seen.find((s) => s.method === "POST");
    expect(post?.headers["X-Atlassian-Token"]).toBe("no-check");
    expect(post?.body).toEqual({ transition: { id: "21" } });
    await expect(call("jira_transition", { key: "STORE-1", to: "Done" })).rejects.toThrow(
      "Available: Start",
    );
  });

  it("asks to log in again when the session expired", async () => {
    expired = true;
    await expect(call("jira_status")).rejects.toThrow("Run jira_login again");
  });

  it("imports an issue as a task", async () => {
    expect(await call("jira_import", { key: "STORE-7" })).toContain(
      "Task STORE-7 created from Jira",
    );
    const task = getTask("STORE-7")!;
    expect(task).toMatchObject({
      type: "bug",
      estimateMin: 120,
      externalRef: "STORE-7",
      tags: ["web"],
    });
  });

  it("plans and uploads only the time missing in Jira", async () => {
    createTask({ title: "Login", type: "feature", externalRef: "STORE-1" });
    createTask({ title: "Local only", type: "research", id: "T-0001" });
    const hb = (time: string, event: string, taskId: string) =>
      appendEntry({ kind: "hb", ts: at(time, DAY).toISOString(), sessionId: "s1", taskId, event });
    hb("09:00", "UserPromptSubmit", "STORE-1");
    hb("10:30", "Stop", "STORE-1");
    hb("11:00", "UserPromptSubmit", "T-0001");
    hb("11:20", "Stop", "T-0001");
    worklogs["STORE-1"] = [
      { id: "1", author: ME, started: jiraDateTime(at("08:00", DAY)), timeSpentSeconds: 30 * 60 },
      {
        id: "2",
        author: { name: "else", displayName: "X" },
        started: jiraDateTime(at("08:00", DAY)),
        timeSpentSeconds: 3600,
      },
    ];

    const plan = await call("jira_sync_time", { from: DAY });
    expect(plan).toContain("STORE-1 · tracked 1h 30m · in Jira 30m · log 1h");
    expect(plan).toContain("Not linked to a Jira issue: T-0001");
    expect(seen.some((s) => s.method === "POST")).toBe(false);

    const done = await call("jira_sync_time", { from: DAY, confirm: true });
    expect(done).toContain("Uploaded 1 worklogs");
    const post = seen.find((s) => s.method === "POST")!;
    expect(post.path).toBe("/rest/api/2/issue/STORE-1/worklog");
    expect(post.body).toMatchObject({ timeSpentSeconds: 3600, comment: "Login" });
  });
});
