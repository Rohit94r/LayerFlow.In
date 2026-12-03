import DeviceApproveClient from "./device-approve-client";

export const metadata = {
  title: "Approve CLI sign-in",
};

/** `lf login --browser` sends people here with `?code=XXXX-XXXX`. */
export default async function DeviceApprovePage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string | string[] }>;
}) {
  const { code } = await searchParams;
  return <DeviceApproveClient initialCode={typeof code === "string" ? code : ""} />;
}
