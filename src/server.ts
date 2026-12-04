import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pkg from "../package.json" with { type: "json" };
import { registerAttachmentTools } from "./tools/attachments.js";
import { registerJiraTools } from "./tools/jira.js";
import { registerProgressTools } from "./tools/progress.js";
import { registerTaskTools } from "./tools/tasks.js";
import { registerTimeTools } from "./tools/time.js";

const { version } = pkg;

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "task-pilot", version },
    {
      instructions:
        "Persistent tasks across Claude Code sessions, with automatic time tracking. " +
        "When the user starts a piece of work, create a task (type, plan of steps, estimate) with task_create; " +
        "when they come back to one, load it with task_resume and continue from its checkpoint. " +
        "While working, mark steps with task_plan, log decisions and blockers with task_log, and save the exact state " +
        "with task_checkpoint after each step and before the session ends. " +
        "Attach files that belong to a task or subtask (specs, screenshots, logs) with task_attach. " +
        "Time is tracked automatically on the session's active task; use report for daily/weekly summaries " +
        "and time_adjust only with amounts the user gives. " +
        "The jira_* tools work on a Jira Server / Data Center through the session cookies saved by jira_login " +
        "(run it first, and again whenever a tool says the session expired). jira_import turns an issue into a task; " +
        "jira_sync_time uploads tracked time as worklogs: show its plan and only pass confirm=true after the user agrees. " +
        "Confirm comments, transitions, edits and worklog changes with the user before making them.",
    },
  );
  registerTaskTools(server);
  registerProgressTools(server);
  registerTimeTools(server);
  registerAttachmentTools(server);
  registerJiraTools(server);
  return server;
}
