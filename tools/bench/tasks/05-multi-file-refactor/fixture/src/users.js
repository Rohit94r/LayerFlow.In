/** "First Last" for a user record. */
export function getUserName(user) {
  return `${user.first} ${user.last}`;
}

export function initials(user) {
  return `${user.first[0]}${user.last?.[0] ?? ""}`.toUpperCase();
}
