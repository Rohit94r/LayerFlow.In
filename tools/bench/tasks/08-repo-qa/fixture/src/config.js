const env = process.env;

export const config = {
  // INVOICE_PORT replaced PORT in v2 so the service can share a host with the API.
  port: Number(env.INVOICE_PORT ?? 7071),
  currency: env.INVOICE_CURRENCY ?? "INR",
  graceDays: Number(env.INVOICE_GRACE_DAYS ?? 3),
};
