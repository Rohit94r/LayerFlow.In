/** "First Last" for a user record, or just "First" when there is no last name. */
export function formatDisplayName(user) {
  return user.last ? `${user.first} ${user.last}` : user.first;
}

export function initials(user) {
  return `${user.first[0]}${user.last?.[0] ?? ""}`.toUpperCase();
}
