export interface ClipboardResizeLimits {
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
}
export type ProcessClipboardImage = (
  bytes: Uint8Array,
  mimeType: string,
  options?: {
    autoResizeImages?: boolean;
    resizeOptions?: ClipboardResizeLimits;
  },
) => Promise<
  | { ok: true; mimeType: string; data: string; hints: string[] }
  | { ok: false; message: string }
>;
