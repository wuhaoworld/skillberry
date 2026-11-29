export const attachmentCountLimit = 5;
export const attachmentTotalLimit = 3 * 1024 * 1024;
export const attachmentTextLimit = 64 * 1024;

export const attachmentImageTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export const attachmentMediaTypes = [...attachmentImageTypes, "text/plain"] as const;
export type AttachmentMediaType = typeof attachmentMediaTypes[number];
export type ChatAttachment = { filename: string; mediaType: AttachmentMediaType; data: string };

const textExtensions = [".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".yaml", ".yml", ".xml", ".log"];
export const attachmentAccept = [...attachmentImageTypes, "text/*", ...textExtensions].join(",");
export const attachmentLimitMessage = "每条消息最多添加 5 个附件，共 3 MB。文本文件每个最多 64 KB。";
export const attachmentTypeMessage = "请选择 PNG、JPEG、WebP、GIF 图片或 UTF-8 文本文件。";

export function attachmentMediaType(file: File): AttachmentMediaType | undefined {
  const image = attachmentImageTypes.find(type => type === file.type);
  if (image) return image;
  if (file.type.startsWith("text/") || textExtensions.some(extension => file.name.toLowerCase().endsWith(extension))) {
    return "text/plain";
  }
}
