import { formatDisplayName, initials } from "../users.js";

/** Lines like "AL  Ada Lovelace (admin)" for every admin. */
export function listAdmins(users) {
  return users
    .filter((u) => u.role === "admin")
    .map((u) => `${initials(u).padEnd(3)} ${formatDisplayName(u)} (admin)`);
}
