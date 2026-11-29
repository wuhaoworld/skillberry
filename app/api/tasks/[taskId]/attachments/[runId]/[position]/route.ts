import { z } from "zod";
import { attachmentCountLimit, attachmentImageTypes } from "@/lib/chat-attachments";
import { getRunAttachment } from "@/lib/server/store";

const params = z.object({
  taskId: z.uuid(),
  runId: z.uuid(),
  position: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative().lt(attachmentCountLimit)),
});

export async function GET(_: Request, context: RouteContext<"/api/tasks/[taskId]/attachments/[runId]/[position]">) {
  const input = params.safeParse(await context.params);
  if (!input.success) return new Response(null, { status: 404 });
  const { taskId, runId, position } = input.data;
  const file = getRunAttachment(taskId, runId, position);
  if (!file) return new Response(null, { status: 404 });
  const isImage = attachmentImageTypes.some(type => type === file.mediaType);
  return new Response(new Uint8Array(Buffer.from(file.data, "base64")), {
    headers: {
      "Content-Type": file.mediaType,
      "Content-Disposition": `${isImage ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}
