import type { FileUIPart } from "ai";
import { FileText, X } from "lucide-react";
import {
  Attachment, AttachmentAction, AttachmentActions, AttachmentContent, AttachmentMedia, AttachmentTitle,
} from "@/components/ui/attachment";

export function ChatAttachmentCard({ file, onRemove }: { file: FileUIPart; onRemove?: () => void }) {
  const image = file.mediaType.startsWith("image/");
  const filename = file.filename ?? "附件";
  return (
    <Attachment orientation="vertical" title={filename}
      className="size-25 flex-nowrap gap-0 rounded-xl p-0 has-data-[slot=attachment-content]:size-25 has-data-[slot=attachment-content]:p-0 has-data-[slot=attachment-media]:p-0">
      {image ? (
        <AttachmentMedia variant="image" className="h-full rounded-[inherit]">
          {/* Local data URLs and private thumbnails are already served at their source size. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={file.url} alt={filename} loading={onRemove ? "eager" : "lazy"} />
        </AttachmentMedia>
      ) : (
        <>
          <AttachmentMedia className="h-17 flex-1 rounded-none rounded-t-[inherit] bg-muted/45 text-muted-foreground">
            <FileText className="size-7" aria-hidden="true" />
          </AttachmentMedia>
          <AttachmentContent className="flex-none px-2! py-1.5">
            <AttachmentTitle>{filename}</AttachmentTitle>
          </AttachmentContent>
        </>
      )}
      {onRemove && (
        <AttachmentActions className="pointer-events-none opacity-0 transition-opacity group-hover/attachment:pointer-events-auto group-hover/attachment:opacity-100 group-focus-within/attachment:pointer-events-auto group-focus-within/attachment:opacity-100 group-data-[orientation=vertical]/attachment:-top-1 group-data-[orientation=vertical]/attachment:-right-1 motion-reduce:transition-none [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
          <AttachmentAction type="button" variant="default" aria-label={`移除 ${filename}`} onClick={onRemove}
            className="size-5 rounded-full bg-[#191d21] text-white ring-2 ring-card hover:bg-[#434a52]">
            <X className="size-2.75" />
          </AttachmentAction>
        </AttachmentActions>
      )}
    </Attachment>
  );
}
