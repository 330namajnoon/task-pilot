import { chmodSync } from "node:fs";
import { readJson, writeJsonAtomic } from "../store/fs.js";
import { paths } from "../store/paths.js";

export interface JiraCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds; absent or <= 0 for a session cookie. */
  expires?: number;
}

export interface JiraSession {
  baseUrl: string;
  cookies: JiraCookie[];
  user?: { name: string; displayName: string };
  savedAt: string;
}

/** "https://jira.example.com/jira/" → "https://jira.example.com/jira" */
export function normalizeBaseUrl(url: string): string {
  const parsed = new URL(url.trim());
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Jira URL must be http(s): ${url}`);
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

export function loadSession(): JiraSession | undefined {
  return readJson<JiraSession>(paths.jiraSession());
}

/** The session holds login cookies: keep it readable by the owner only. */
export function saveSession(session: JiraSession): void {
  const file = paths.jiraSession();
  writeJsonAtomic(file, session);
  chmodSync(file, 0o600);
}

export function isExpired(cookie: JiraCookie, now = Date.now()): boolean {
  return cookie.expires !== undefined && cookie.expires > 0 && cookie.expires * 1000 <= now;
}

/** Cookies whose domain matches the Jira host, as a Cookie header value. */
export function cookieHeader(session: JiraSession, now = Date.now()): string {
  const host = new URL(session.baseUrl).hostname;
  return session.cookies
    .filter((c) => matchesHost(c.domain, host) && !isExpired(c, now))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

export function matchesHost(domain: string, host: string): boolean {
  const d = domain.replace(/^\./, "").toLowerCase();
  const h = host.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

/**
 * Applies Set-Cookie headers from a response (Jira renews JSESSIONID through the
 * "remember me" cookie). Returns true when the stored cookies changed.
 */
export function applySetCookies(
  session: JiraSession,
  setCookies: string[],
  now = Date.now(),
): boolean {
  const host = new URL(session.baseUrl).hostname;
  let changed = false;
  for (const header of setCookies) {
    const [pair, ...attrs] = header.split(";");
    const eq = pair?.indexOf("=") ?? -1;
    if (!pair || eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    let domain = host;
    let path = "/";
    let expires: number | undefined;
    for (const attr of attrs) {
      const [rawKey, ...rest] = attr.split("=");
      const key = rawKey?.trim().toLowerCase();
      const val = rest.join("=").trim();
      if (key === "domain" && val) domain = val;
      else if (key === "path" && val) path = val;
      else if (key === "max-age") expires = Math.floor(now / 1000) + Number(val);
      else if (key === "expires" && expires === undefined) {
        const t = Date.parse(val);
        if (!Number.isNaN(t)) expires = Math.floor(t / 1000);
      }
    }
    const index = session.cookies.findIndex((c) => c.name === name && c.path === path);
    const removed = value === "" || (expires !== undefined && expires * 1000 <= now);
    if (removed) {
      if (index >= 0) {
        session.cookies.splice(index, 1);
        changed = true;
      }
      continue;
    }
    const cookie: JiraCookie = { name, value, domain, path, expires };
    if (index >= 0) {
      if (session.cookies[index]!.value === value) continue;
      session.cookies[index] = cookie;
    } else session.cookies.push(cookie);
    changed = true;
  }
  return changed;
}
