/** Non-fatal problems encountered while reading a transcript. */
import { truncate } from '../utils/text.js';

export interface ParseWarning {
  /** 1-based line number within the source file. */
  line: number;
  reason: string;
  /** Short excerpt of the offending line, truncated. */
  rawPreview?: string;
  path?: string;
}

/** Maximum length of `rawPreview`, ellipsis included. */
export const RAW_PREVIEW_LIMIT = 200;

export function makeWarning(
  line: number,
  reason: string,
  raw?: string,
  path?: string,
): ParseWarning {
  const warning: ParseWarning = { line, reason };
  if (raw !== undefined) warning.rawPreview = truncate(raw, RAW_PREVIEW_LIMIT);
  if (path !== undefined) warning.path = path;
  return warning;
}
