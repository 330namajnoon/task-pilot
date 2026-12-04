import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../store/paths.js";
import { cookieHeader, matchesHost, type JiraCookie, type JiraSession } from "./session.js";

/** Chromium-based browsers that accept --remote-debugging-port, in order of preference. */
const BROWSERS: Record<string, string[]> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ],
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ],
};

export function findBrowser(): string {
  const fromEnv = process.env.TASK_PILOT_JIRA_BROWSER;
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`TASK_PILOT_JIRA_BROWSER not found: ${fromEnv}`);
    return fromEnv;
  }
  const found = (BROWSERS[process.platform] ?? []).find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      "No Chrome, Edge, Brave or Chromium found. Set TASK_PILOT_JIRA_BROWSER to a Chromium-based browser executable.",
    );
  }
  return found;
}

/** Minimal Chrome DevTools Protocol client over the global WebSocket (Node 22+). */
class Cdp {
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  closed = false;

  private constructor(private ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id === undefined) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const w of this.pending.values()) w.reject(new Error("Browser connection closed."));
      this.pending.clear();
    });
  }

  static connect(url: string): Promise<Cdp> {
    if (typeof WebSocket === "undefined") {
      return Promise.reject(new Error("jira_login needs Node.js 22 or later (global WebSocket)."));
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new Cdp(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error(`Cannot connect to ${url}`)), {
        once: true,
      });
    });
  }

  send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Browser connection closed."));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForDebugEndpoint(profile: string, child: ChildProcess, timeoutMs: number) {
  const file = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        "The browser exited right away. Close any window that uses the task-pilot Jira profile and try again.",
      );
    }
    if (existsSync(file)) {
      const [port, path] = readFileSync(file, "utf8").trim().split("\n");
      if (port && path) return `ws://127.0.0.1:${port}${path}`;
    }
    await sleep(250);
  }
  throw new Error("The browser did not open its debugging endpoint in time.");
}

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
}

export type MyselfProbe = (
  session: JiraSession,
) => Promise<{ name: string; displayName: string } | undefined>;

export interface LoginOptions {
  baseUrl: string;
  timeoutMs: number;
  /** Checks whether some cookies are a logged-in session; returns the user if so. */
  probe: MyselfProbe;
}

/**
 * Opens the Jira login page in a dedicated browser profile, waits until the user has
 * logged in (the cookies authenticate /rest/api/2/myself) and returns those cookies.
 * The profile is kept, so the next login may already be remembered by Jira.
 */
export async function browserLogin({
  baseUrl,
  timeoutMs,
  probe,
}: LoginOptions): Promise<JiraSession> {
  const profile = paths.jiraBrowserProfile();
  mkdirSync(profile, { recursive: true });
  rmSync(join(profile, "DevToolsActivePort"), { force: true });

  const loginUrl = `${baseUrl}/login.jsp?os_destination=${encodeURIComponent("/secure/Dashboard.jspa")}`;
  const child = spawn(
    findBrowser(),
    [
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      loginUrl,
    ],
    { stdio: "ignore" },
  );
  child.on("error", () => {});

  let cdp: Cdp | undefined;
  try {
    cdp = await Cdp.connect(await waitForDebugEndpoint(profile, child, 20_000));
    const host = new URL(baseUrl).hostname;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(2000);
      if (cdp.closed) throw new Error("The browser was closed before the login finished.");
      const { cookies } = await cdp.send<{ cookies: CdpCookie[] }>("Storage.getCookies");
      const jiraCookies: JiraCookie[] = cookies
        .filter((c) => matchesHost(c.domain, host))
        .map(({ name, value, domain, path, expires }) => ({
          name,
          value,
          domain,
          path,
          expires: expires > 0 ? Math.floor(expires) : undefined,
        }));
      if (!jiraCookies.some((c) => c.name === "JSESSIONID" || c.name.startsWith("seraph.")))
        continue;
      const session: JiraSession = {
        baseUrl,
        cookies: jiraCookies,
        savedAt: new Date().toISOString(),
      };
      if (!cookieHeader(session)) continue;
      const user = await probe(session).catch(() => undefined);
      if (user) {
        await cdp.send("Browser.close").catch(() => {});
        return { ...session, user };
      }
    }
    throw new Error(`Login not completed within ${Math.round(timeoutMs / 60000)} min.`);
  } finally {
    cdp?.close();
    setTimeout(() => {
      if (child.exitCode === null) child.kill();
    }, 3000).unref();
  }
}
