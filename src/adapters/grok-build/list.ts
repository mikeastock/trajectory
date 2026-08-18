import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TrajectoryListing } from "../../listing.js";
import { listingFromFile, safeReadDir, sortListings } from "../listing-shared.js";

/**
 * Grok Build sessions: `~/.grok/sessions/<escaped-cwd>/<sessionId>/chat_history.jsonl`.
 * Empty logs and never-started plan stubs (system + injected reminder only)
 * are skipped because they cannot form a trajectory.
 */
export async function listGrokBuildTrajectories(
  root: string | undefined,
): Promise<TrajectoryListing[]> {
  const base = root ?? join(homedir(), ".grok", "sessions");
  const items: TrajectoryListing[] = [];
  for (const project of safeReadDir(base)) {
    if (!project.isDirectory) continue;
    const projectPath = join(base, project.name);
    for (const session of safeReadDir(projectPath)) {
      if (!session.isDirectory) continue;
      const path = join(projectPath, session.name, "chat_history.jsonl");
      const listing = listingFromFile(session.name, path);
      if (!listing || (listing.sizeBytes ?? 0) === 0) continue;
      if (isUnstartedStub(path)) continue;
      items.push(listing);
    }
  }
  return sortListings(items);
}

function isUnstartedStub(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  let hasRealUser = false;
  let hasAssistant = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as { type?: unknown; synthetic_reason?: unknown };
    if (record.type === "assistant") hasAssistant = true;
    if (
      record.type === "user" &&
      !(typeof record.synthetic_reason === "string" && record.synthetic_reason)
    ) {
      hasRealUser = true;
    }
  }
  return !hasRealUser && !hasAssistant;
}
