import { homedir } from "node:os";
import { join } from "node:path";
import type { TrajectoryListing } from "../../listing.js";
import { listingFromFile, safeReadDir, sortListings } from "../listing-shared.js";

/**
 * Grok Build sessions: `~/.grok/sessions/<escaped-cwd>/<sessionId>/chat_history.jsonl`.
 * Empty logs are skipped because they cannot form a trajectory.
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
      if (listing && (listing.sizeBytes ?? 0) > 0) items.push(listing);
    }
  }
  return sortListings(items);
}
