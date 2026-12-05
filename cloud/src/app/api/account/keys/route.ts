import { z } from 'zod';
import { requireSession } from '@/core/auth';
import { createKey, listKeys, renameKey, revokeKey } from '@/core/keys';
import { errorResponse, json, readJson, requireSameOrigin } from '@/core/http';

export const dynamic = 'force-dynamic';
const keyName = z.string().trim().min(1).max(80);
export async function GET(request: Request) {
  try { const { user } = await requireSession(request.headers); return json({ keys: await listKeys(user.id) }); }
  catch (error) { return errorResponse(error); }
}
export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const { user } = await requireSession(request.headers);
    const value = z.object({ name: keyName, limit: z.string().max(16).nullable().optional() }).strict().parse(await readJson(request));
    return json(await createKey(user.id, value.name, value.limit), 201);
  } catch (error) { return errorResponse(error); }
}
export async function PATCH(request: Request) {
  try {
    requireSameOrigin(request);
    const { user } = await requireSession(request.headers);
    const value = z.object({ id: z.string().uuid(), name: keyName }).strict().parse(await readJson(request));
    return json({ key: await renameKey(user.id, value.id, value.name) });
  } catch (error) { return errorResponse(error); }
}
export async function DELETE(request: Request) {
  try {
    requireSameOrigin(request);
    const { user } = await requireSession(request.headers);
    const value = z.object({ id: z.string().uuid() }).strict().parse(await readJson(request));
    await revokeKey(user.id, value.id);
    return json({ revoked: true });
  } catch (error) { return errorResponse(error); }
}
