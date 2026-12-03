import { getEnv } from "./env";

/**
 * Admin email allowlist, from comma-separated `ADMIN_EMAILS`. No default:
 * unset means nobody is an admin.
 */
export function getAdminEmails(): string[] {
  return (getEnv().ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return getAdminEmails().includes(email.trim().toLowerCase());
}

/**
 * An admin is an allowlisted address the user has proven they own. Without
 * the verification check, anyone could sign up with an admin's address.
 */
export function isAdminUser(user: { email?: string | null; emailVerified?: boolean | null } | null | undefined): boolean {
  return user?.emailVerified === true && isAdminEmail(user.email);
}
