/*
 * Where a server keeps photos as files, the database answers a photo call with "files" (to send one) or with a marker in place
 * of the picture (to read one); the same call then goes to the bill-files function. Solo and the demo never answer so.
 */

const usesFiles = new WeakSet<object>();

const marked = (v: unknown) => typeof v === 'string' && v.startsWith('file:');

function needsFiles(answer: unknown): boolean {
  const a = answer as { status?: unknown; data?: unknown; rows?: unknown } | null;
  return a?.status === 'files' || marked(a?.data) || (Array.isArray(a?.rows) && a.rows.some((r) => marked((r as { data?: unknown }).data)));
}

/**
 * `server` stands for the connection: once it has said it keeps files, later calls skip the database and go to the function.
 * `refuse` turns the function's "the database said no" into the caller's own error.
 */
export async function photoCall(
  server: object,
  viaDatabase: () => Promise<unknown>,
  viaFunction: () => Promise<unknown>,
  refuse: (reason: string) => Error,
): Promise<unknown> {
  if (!usesFiles.has(server)) {
    const answer = await viaDatabase();
    if (!needsFiles(answer)) return answer;
    usesFiles.add(server);
  }
  const answer = (await viaFunction()) as { rejected?: unknown } | null;
  if (typeof answer?.rejected === 'string') throw refuse(answer.rejected);
  return answer;
}
