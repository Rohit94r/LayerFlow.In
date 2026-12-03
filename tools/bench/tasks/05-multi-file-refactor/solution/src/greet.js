import { formatDisplayName } from "./users.js";

export function greet(user) {
  return `Hello, ${formatDisplayName(user)}!`;
}
