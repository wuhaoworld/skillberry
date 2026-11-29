import type { TextPart, ImagePart, UserModelMessage } from "ai";
import { z } from "zod";
import {
  attachmentCountLimit, attachmentMediaTypes, attachmentTextLimit, attachmentTotalLimit, type ChatAttachment,
} from "@/lib/chat-attachments";

export const chatAttachmentsSchema = z.array(z.object({
  filename: z.string().min(1).max(255).regex(/^[^\x00-\x1f\x7f]+$/u).refine(value => value.isWellFormed()),
  mediaType: z.enum(attachmentMediaTypes),
  data: z.string().max(4 * Math.ceil(attachmentTotalLimit / 3)).pipe(z.base64()),
})).max(attachmentCountLimit).refine(files => {
  let total = 0;
  for (const file of files) {
    const bytes = Buffer.from(file.data, "base64");
    total += bytes.length;
    if ((!bytes.length && file.mediaType !== "text/plain") || total > attachmentTotalLimit) return false;
    if (file.mediaType === "text/plain") {
      if (bytes.length > attachmentTextLimit || bytes.includes(0)) return false;
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return false;
      }
    }
  }
  return true;
});

export function attachmentPrompt(text: string, files: ChatAttachment[]): string | UserModelMessage[] {
  if (!files.length) return text;
  return [{
    role: "user",
    content: [
      { type: "text", text: text || "请查看随附的文件。" },
      ...files.flatMap<TextPart | ImagePart>(file => {
        if (file.mediaType === "text/plain") {
          const content = Buffer.from(file.data, "base64").toString("utf8");
          return [{ type: "text", text: JSON.stringify({ attachment: file.filename, content }) }];
        }
        return [
          { type: "text", text: `Image attachment: ${JSON.stringify(file.filename)}` },
          { type: "image", image: file.data, mediaType: file.mediaType },
        ];
      }),
    ],
  }];
}
