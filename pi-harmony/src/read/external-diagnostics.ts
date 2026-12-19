export const EXTERNAL_DECLINED =
  "External file review ended without approval. No file content was read or shared. Do not retry through another tool or create an artifact that depends on this source.";
export const EXTERNAL_NOT_AVAILABLE =
  "No external read was approved. Use a workspace-relative path, or request one eligible external text file in an interactive Harmony session.";
export const EXTERNAL_UNAVAILABLE =
  "The external file is blocked, unavailable, or not eligible for an exact text review. No file content was shared.";
export const EXTERNAL_TEXT_REQUIRED =
  "External read requires one plain UTF-8 file of at most 8192 bytes, without NUL bytes. No file content was shared.";
export const EXTERNAL_CHANGED =
  "The external file, session, or recipient changed during review. No file content was shared.";
export const READ_INTERRUPTED =
  "File read interrupted before delivery. No file content was shared. Do not retry or continue work that depends on the source without a new request.";
