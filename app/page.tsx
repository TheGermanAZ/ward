import { WarRoom } from "./_components/war-room";

/**
 * The war-room lives at `/`. An investigation's session id rides in `?s=` so a reload
 * re-attaches to the Commander mid-stream (the client writes it with `replaceState`).
 */
export default async function Page({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const raw = params.s;
  const sessionId = typeof raw === "string" && raw.length > 0 ? raw : undefined;

  return <WarRoom key={sessionId ?? "new"} initialSessionId={sessionId} />;
}
